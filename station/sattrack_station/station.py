"""The station: one SDR, one shared settings state, the spectrum and the recorder.

Threads:
- reader: opens the device (retrying while it is missing), streams blocks.
  Per block it only copies the block into the spectrum ring and the recorder
  queue, so nothing downstream can make it miss USB transfers.
- spectrum: at the frame rate, FFTs the newest samples and hands a binary
  frame to ``on_frame``. Skips work while no client wants frames.
- audio: demodulates the listening frequency and hands binary audio frames to
  ``on_audio``. Idle while no client listens. It has its own bounded queue: if
  it falls behind it loses audio, never recorded samples or spectrum.
- recorder writer: see ``recording.py``.

``on_event``, ``on_frame`` and ``on_audio`` are called from these threads; the server
moves them onto its event loop.
"""

from __future__ import annotations

import logging
import threading
import time
from collections import deque
from dataclasses import replace
from datetime import datetime, timezone
from typing import Any, Callable

import numpy as np

from .demod import FmDemodulator, encode_audio_frame
from .recording import Recorder, utc_iso
from .settings import SettingsError, StationSettings, apply_patch, nearest_gain
from .sources import DeviceInfo, SdrSource
from .spectrum import cu8_to_complex, encode_frame, power_spectrum_db

log = logging.getLogger(__name__)

Event = dict[str, Any]


class SampleRing:
    """The most recent raw cu8 blocks, for the spectrum thread."""

    def __init__(self, max_bytes: int = 4 * 1024 * 1024) -> None:
        self._blocks: deque[np.ndarray] = deque()
        self._bytes = 0
        self._max = max_bytes
        self._lock = threading.Lock()
        self.total_samples = 0

    def push(self, raw: np.ndarray) -> None:
        with self._lock:
            self._blocks.append(raw)
            self._bytes += raw.nbytes
            self.total_samples += raw.nbytes // 2
            while self._blocks and self._bytes - self._blocks[0].nbytes >= self._max:
                self._bytes -= self._blocks.popleft().nbytes

    def clear(self) -> None:
        with self._lock:
            self._blocks.clear()
            self._bytes = 0

    def latest(self, samples: int) -> tuple[np.ndarray, int]:
        """Up to the last ``samples`` samples as cu8 bytes, and the running sample count."""
        need = samples * 2
        with self._lock:
            parts: list[np.ndarray] = []
            have = 0
            for block in reversed(self._blocks):
                parts.append(block)
                have += block.nbytes
                if have >= need:
                    break
            total = self.total_samples
        if not parts:
            return np.empty(0, dtype=np.uint8), total
        joined = np.concatenate(parts[::-1]) if len(parts) > 1 else parts[0]
        return joined[-need:] if joined.nbytes > need else joined, total


class AudioQueue:
    """Raw blocks waiting for the demodulator, each with the settings it was received under.

    ``push`` never blocks. Past ``max_seconds`` of backlog the oldest blocks
    are discarded and counted, so audio stays close to live.
    """

    def __init__(self, max_seconds: float = 1.0) -> None:
        self._max_seconds = max_seconds
        self._blocks: deque[tuple[np.ndarray, StationSettings]] = deque()
        self._seconds = 0.0
        self._cond = threading.Condition()
        self._enabled = False
        self.dropped_samples = 0

    @staticmethod
    def _duration(item: tuple[np.ndarray, StationSettings]) -> float:
        return item[0].nbytes / 2 / item[1].sample_rate_hz

    @property
    def enabled(self) -> bool:
        return self._enabled

    def set_enabled(self, on: bool) -> None:
        with self._cond:
            if on and not self._enabled:
                self.dropped_samples = 0
            self._enabled = on
            if not on:
                self._blocks.clear()
                self._seconds = 0.0
            self._cond.notify()

    def push(self, raw: np.ndarray, settings: StationSettings) -> None:
        with self._cond:
            if not self._enabled:
                return
            item = (raw, settings)
            self._blocks.append(item)
            self._seconds += self._duration(item)
            while self._seconds > self._max_seconds and len(self._blocks) > 1:
                old = self._blocks.popleft()
                self._seconds -= self._duration(old)
                self.dropped_samples += old[0].nbytes // 2
            self._cond.notify()

    def pop(self, timeout: float) -> tuple[np.ndarray, StationSettings] | None:
        with self._cond:
            if not self._blocks:
                self._cond.wait(timeout)
            if not self._blocks:
                return None
            item = self._blocks.popleft()
            self._seconds -= self._duration(item)
            return item


class Station:
    def __init__(
        self,
        source: SdrSource,
        recorder: Recorder,
        settings: StationSettings | None = None,
        *,
        retry_s: float = 3.0,
    ) -> None:
        self.source = source
        self.recorder = recorder
        recorder.on_stopped = self._recording_stopped
        self._settings = settings or StationSettings()
        self._lock = threading.RLock()
        self._closing = threading.Event()
        self._ring = SampleRing()
        self._audio_queue = AudioQueue()
        self._device: DeviceInfo | None = None
        self._device_error: str | None = "starting"
        self._last_block_mono = 0.0
        self._retry_s = retry_s
        self._threads: list[threading.Thread] = []
        self.on_event: Callable[[Event], None] = lambda e: None
        self.on_frame: Callable[[bytes], None] = lambda f: None
        self.on_audio: Callable[[bytes], None] = lambda f: None
        self.wants_spectrum: Callable[[], bool] = lambda: True
        self.on_recording_stopped: Callable[[dict[str, Any]], None] = lambda status: None
        #: While set, why clients may not retune (an automatic recording is running).
        self.tuning_lock: str | None = None

    # --- state -------------------------------------------------------------

    @property
    def settings(self) -> StationSettings:
        with self._lock:
            return self._settings

    def device_json(self) -> dict[str, Any]:
        with self._lock:
            dev, err = self._device, self._device_error
        return {"connected": dev is not None, "error": err, **(dev.to_json() if dev else {})}

    def status(self) -> dict[str, Any]:
        with self._lock:
            open_ = self._device is not None
        return {
            "time": utc_iso(datetime.now(timezone.utc)),
            "streaming": open_ and time.monotonic() - self._last_block_mono < 1.5,
            "samples_total": self._ring.total_samples,
            "audio": {"dropped_samples": self._audio_queue.dropped_samples},
            "recording": self.recorder.status(),
            "disk": self.recorder.disk(),
        }

    def _emit(self, event: Event) -> None:
        try:
            self.on_event(event)
        except Exception:  # a broken listener must not kill an SDR thread
            log.exception("event listener failed")

    # --- control -----------------------------------------------------------

    def set_audio_wanted(self, on: bool) -> None:
        """Demodulate only while a client listens."""
        self._audio_queue.set_enabled(on)

    def update(self, patch: dict[str, Any], *, automatic: bool = False) -> StationSettings:
        """Validate and apply a settings patch. Raises SettingsError or the device's error.

        ``automatic``: from the schedule, which is not bound by its own tuning lock.
        """
        with self._lock:
            old = self._settings
            lock = self.tuning_lock
            if lock and not automatic and isinstance(patch, dict) and patch.get("center_freq_hz", old.center_freq_hz) != old.center_freq_hz:
                raise SettingsError("center_freq_hz", lock)
            gains = self._device.gains_db if self._device else []
            new = apply_patch(old, patch, gains_db=gains, recording=self.recorder.active)
            if new == old:
                return old
            if self._device is not None:
                try:
                    self.source.apply(old, new)
                except Exception:
                    try:
                        self.source.apply(new, old)
                    except Exception:
                        log.exception("could not restore previous settings")
                    raise
            self._settings = new
            if (old.center_freq_hz, old.sample_rate_hz, old.ppm) != (new.center_freq_hz, new.sample_rate_hz, new.ppm):
                self._ring.clear()
            self.recorder.note_settings(old, new)
        self._emit({"type": "settings", "settings": new.to_json()})
        return new

    def start_recording(self, fmt: str, pass_info: dict[str, Any] | None = None) -> dict[str, Any]:
        with self._lock:
            if self._device is None:
                raise RuntimeError("the SDR is not connected")
            hw = f"{self._device.name} ({self._device.tuner})"
            status = self.recorder.start(fmt, self._settings, hw, pass_info)
        self._emit({"type": "recording_started", "recording": status})
        self._emit({"type": "recordings_changed"})
        return status

    def start_pass_recording(
        self, fmt: str, patch: dict[str, Any], pass_info: dict[str, Any], lock: str
    ) -> tuple[StationSettings, StationSettings, dict[str, Any]]:
        """Apply a pass's settings, lock tuning and record, as one step no client can get between.

        Returns the settings before and after, and the recording status. On
        failure nothing stays changed.
        """
        with self._lock:
            if self._device is None:
                raise RuntimeError("the SDR is not connected")
            if self.recorder.active:
                raise RuntimeError("a recording is already running")
            before = self._settings
            applied = self.update(patch, automatic=True)
            try:
                status = self.start_recording(fmt, pass_info)
            except Exception:
                undo = {k: v for k, v in before.to_json().items() if applied.to_json()[k] != v}
                if undo:
                    self.update(undo, automatic=True)
                raise
            self.tuning_lock = lock
        return before, applied, status

    def stop_recording(self, reason: str = "stopped by user") -> dict[str, Any] | None:
        if not self.recorder.active:
            return None
        return self.recorder.stop(reason)

    def _recording_stopped(self, status: dict[str, Any]) -> None:
        self.on_recording_stopped(status)
        self._emit({"type": "recording_stopped", "recording": status})
        self._emit({"type": "recordings_changed"})

    # --- threads -----------------------------------------------------------

    def start(self) -> None:
        for target, name in ((self._reader, "sdr-reader"), (self._spectrum, "spectrum"), (self._audio, "audio")):
            t = threading.Thread(target=target, name=name, daemon=True)
            t.start()
            self._threads.append(t)

    def close(self) -> None:
        self._closing.set()
        self.stop_recording("station shutting down")
        try:
            self.source.stop()
        except Exception:
            log.exception("stopping the source failed")
        for t in self._threads:
            t.join(5)

    def _on_block(self, raw: np.ndarray) -> None:
        self._last_block_mono = time.monotonic()
        self._ring.push(raw)
        self.recorder.push(raw)
        # A plain attribute read: the reader must not wait for a retune holding the lock.
        self._audio_queue.push(raw, self._settings)

    def _reader(self) -> None:
        while not self._closing.is_set():
            try:
                info = self.source.open()
                with self._lock:
                    s = self._settings
                    self._settings = replace(s, gain_db=nearest_gain(s.gain_db, info.gains_db))
                    if not info.supports_bias_tee and self._settings.bias_tee:
                        self._settings = replace(self._settings, bias_tee=False)
                    self.source.apply(None, self._settings)
                    self._device, self._device_error = info, None
                    settings = self._settings
                log.info("SDR open: %s, %s", info.name, info.tuner)
                self._emit({"type": "device", "device": self.device_json()})
                self._emit({"type": "settings", "settings": settings.to_json()})
                self.source.run(self._on_block)
                if not self._closing.is_set():
                    raise RuntimeError("the SDR stream stopped unexpectedly")
            except Exception as exc:
                if self._closing.is_set():
                    break
                message = str(exc) or exc.__class__.__name__
                with self._lock:
                    was_open = self._device is not None
                    self._device, self._device_error = None, message
                if was_open:
                    log.error("SDR lost: %s", message)
                else:
                    log.warning("SDR unavailable: %s (retrying every %.0f s)", message, self._retry_s)
                self._emit({"type": "device", "device": self.device_json()})
                if self.recorder.active:
                    self.recorder.stop(f"device error: {message}")
            finally:
                with self._lock:
                    self._device = None if self._closing.is_set() else self._device
                try:
                    self.source.close()
                except Exception:
                    log.exception("closing the source failed")
            self._closing.wait(self._retry_s)

    def _spectrum(self) -> None:
        seq = 0
        last_total = -1
        next_at = time.monotonic()
        while not self._closing.is_set():
            s = self.settings
            period = 1.0 / s.frame_rate_hz
            delay = next_at - time.monotonic()
            if delay > 0 and self._closing.wait(delay):
                break
            next_at = max(next_at + period, time.monotonic() - period)
            if not self.wants_spectrum():
                continue
            raw, total = self._ring.latest(s.fft_size * s.averaging)
            if total == last_total or raw.size < 2:
                continue  # no new samples: the device is stalled or missing
            last_total = total
            try:
                db = power_spectrum_db(cu8_to_complex(raw), s.fft_size, s.averaging)
                frame = encode_frame(
                    db,
                    seq=seq,
                    center_freq_hz=s.center_freq_hz,
                    sample_rate_hz=s.sample_rate_hz,
                    timestamp_s=time.time(),
                    fft_size=s.fft_size,
                )
            except Exception:
                log.exception("spectrum computation failed")
                continue
            seq += 1
            try:
                self.on_frame(frame)
            except Exception:
                log.exception("frame listener failed")

    def _audio(self) -> None:
        seq = 0
        demod: FmDemodulator | None = None
        key: tuple | None = None
        while not self._closing.is_set():
            item = self._audio_queue.pop(0.25)
            if item is None:
                if not self._audio_queue.enabled:
                    demod = None  # a later listener starts clean
                continue
            raw, s = item
            try:
                offset = s.vfo_freq_hz - s.center_freq_hz
                wanted = (s.sample_rate_hz, s.demod_mode, s.demod_bandwidth_hz)
                if demod is None or key != wanted:
                    demod, key = FmDemodulator(*wanted, offset), wanted
                else:
                    demod.set_offset(offset)
                audio, level = demod.process(raw)
                if level is None or len(audio) == 0:
                    continue
                gated = demod.squelch(audio, level, s.squelch_db)
                frame = encode_audio_frame(gated, count=len(audio), seq=seq, freq_hz=s.vfo_freq_hz, level_db=level)
            except Exception:
                log.exception("demodulation failed")
                demod = None
                continue
            seq += 1
            try:
                self.on_audio(frame)
            except Exception:
                log.exception("audio listener failed")
