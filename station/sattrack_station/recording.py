"""IQ recording to local disk with a SigMF metadata sidecar.

The reader thread hands raw cu8 blocks to ``Recorder.push``, which only queues
them. A dedicated writer thread converts and writes, so a slow SD card, FFT
work or a slow network client never stalls the SDR reader. If the queue grows
past its memory budget (the disk cannot keep up for many seconds) blocks are
dropped, counted, and the drop is written into the metadata, never hidden.
"""

from __future__ import annotations

import json
import logging
import os
import queue
import re
import shutil
import struct
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

import numpy as np

from . import __version__
from .settings import StationSettings

log = logging.getLogger(__name__)

SIGMF_VERSION = "1.2.0"
META_SUFFIX = ".sigmf-meta"
WAV_HEADER_BYTES = 44
#: What an automatic recording's metadata says about its pass.
PASS_FIELDS = ("satellite_name", "norad_id", "aos", "los", "max_elevation_deg")


@dataclass(frozen=True)
class RecordingFormat:
    id: str
    extension: str
    #: SigMF ``core:datatype`` of the samples.
    sigmf_datatype: str
    bytes_per_sample: int
    header_bytes: int
    label: str

    def to_json(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "extension": self.extension,
            "bytes_per_sample": self.bytes_per_sample,
            "label": self.label,
        }


FORMATS: dict[str, RecordingFormat] = {
    f.id: f
    for f in (
        RecordingFormat("cu8", ".cu8", "cu8", 2, 0, "cu8: 8-bit unsigned I/Q (RTL-SDR native, smallest)"),
        RecordingFormat("cs16", ".cs16", "ci16_le", 4, 0, "cs16: 16-bit signed I/Q"),
        RecordingFormat("cf32", ".cf32", "cf32_le", 8, 0, "cf32: 32-bit float I/Q"),
        RecordingFormat("wav", ".wav", "ci16_le", 4, WAV_HEADER_BYTES, "WAV: 16-bit stereo I/Q (SatDump wav16)"),
    )
}
EXTENSIONS = {f.extension: f for f in FORMATS.values()}


def convert(fmt: RecordingFormat, raw: np.ndarray) -> bytes:
    """Convert interleaved cu8 to the format's sample encoding.

    cs16 and WAV: (u8 - 128) * 256, exact and reversible. cf32: (u8 - 127.5) / 127.5,
    the same scaling as the spectrum and SatDump's RTL-SDR source.
    """
    if fmt.id == "cu8":
        return raw.tobytes()
    if fmt.id in ("cs16", "wav"):
        return ((raw.astype("<i2") - 128) * 256).astype("<i2").tobytes()
    if fmt.id == "cf32":
        return ((raw.astype("<f4") - 127.5) / 127.5).astype("<f4").tobytes()
    raise ValueError(f"unknown format {fmt.id}")


def wav_header(sample_rate: int, data_bytes: int) -> bytes:
    """Canonical 44-byte PCM header, 2 channels (I left, Q right), 16-bit.

    RIFF sizes are 32-bit: past 4 GiB of data they are written as 0xFFFFFFFF,
    the usual "read to end of file" convention. Prefer cs16 (same samples, no
    size limit) for very long recordings.
    """
    channels, bits = 2, 16
    block_align = channels * bits // 8
    data_size = min(data_bytes, 0xFFFFFFFF - 36)
    riff_size = 0xFFFFFFFF if data_bytes > 0xFFFFFFFF - 36 else 36 + data_size
    if riff_size == 0xFFFFFFFF:
        data_size = 0xFFFFFFFF
    return (
        b"RIFF"
        + struct.pack("<I", riff_size)
        + b"WAVE"
        + b"fmt "
        + struct.pack("<IHHIIHH", 16, 1, channels, sample_rate, sample_rate * block_align, block_align, bits)
        + b"data"
        + struct.pack("<I", data_size)
    )


def utc_iso(t: datetime) -> str:
    return t.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def recording_basename(
    start: datetime, sample_rate_hz: int, center_freq_hz: int, pass_info: dict[str, Any] | None = None
) -> str:
    """SatDump's naming (``YYYY-MM-DD_HH-MM-SS_<rate>SPS_<freq>Hz``), in UTC.

    SatDump reads the rate and frequency from such names when a file is opened.
    Automatic pass recordings add the satellite after it: ``_<name>_<NORAD id>``.
    """
    base = f"{start.astimezone(timezone.utc):%Y-%m-%d_%H-%M-%S}_{sample_rate_hz}SPS_{center_freq_hz}Hz"
    if pass_info is not None:
        name = re.sub(r"[^A-Za-z0-9]+", "-", pass_info["satellite_name"]).strip("-")[:40]
        base += f"_{name or 'satellite'}_{pass_info['norad_id']}"
    return base


_SAFE_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$")


def is_safe_name(name: str) -> bool:
    """A bare file name with no path parts, as served by the HTTP API."""
    return bool(_SAFE_NAME.match(name)) and ".." not in name


class Recording:
    """One open recording. Owned by the writer thread once started."""

    def __init__(
        self,
        directory: Path,
        fmt: RecordingFormat,
        settings: StationSettings,
        hw: str,
        now: datetime,
        pass_info: dict[str, Any] | None = None,
    ) -> None:
        self.fmt = fmt
        #: Set for an automatic pass recording: satellite_name, norad_id, aos, los, max_elevation_deg.
        self.pass_info = pass_info
        self.settings = settings
        self.started_at = now
        self.started_mono = time.monotonic()
        base = recording_basename(now, settings.sample_rate_hz, settings.center_freq_hz, pass_info)
        name = base + fmt.extension
        n = 2
        while (directory / name).exists() or (directory / (Path(name).stem + META_SUFFIX)).exists():
            name = f"{base}_{n}{fmt.extension}"
            n += 1
        self.name = name
        self.path = directory / name
        self.meta_path = directory / (self.path.stem + META_SUFFIX)
        self.hw = hw
        self.samples = 0
        self.bytes = 0
        self.dropped_samples = 0
        self.ended_at: datetime | None = None
        self.stop_reason: str | None = None
        self.captures: list[dict[str, Any]] = [
            {"core:sample_start": 0, "core:frequency": settings.center_freq_hz, "core:datetime": utc_iso(now)}
        ]
        if fmt.header_bytes:
            self.captures[0]["core:header_bytes"] = fmt.header_bytes
        self.annotations: list[dict[str, Any]] = []
        self.file = open(self.path, "xb")
        if fmt.id == "wav":
            self.file.write(wav_header(settings.sample_rate_hz, 0))
            self.bytes = WAV_HEADER_BYTES
        self.write_meta()

    def write_block(self, raw: np.ndarray) -> None:
        data = convert(self.fmt, raw)
        self.file.write(data)
        self.samples += len(raw) // 2
        self.bytes += len(data)

    def note(self, old: StationSettings, new: StationSettings) -> None:
        now = utc_iso(datetime.now(timezone.utc))
        if new.center_freq_hz != old.center_freq_hz:
            self.captures.append(
                {"core:sample_start": self.samples, "core:frequency": new.center_freq_hz, "core:datetime": now}
            )
        for key, label in (("gain_mode", "gain mode"), ("gain_db", "gain"), ("ppm", "PPM"), ("bias_tee", "bias-tee")):
            if getattr(old, key) != getattr(new, key):
                self.annotations.append(
                    {"core:sample_start": self.samples, "core:comment": f"{label} changed to {getattr(new, key)} at {now}"}
                )

    def note_drop(self, samples: int) -> None:
        """Consecutive drops at one position merge into one annotation."""
        self.dropped_samples += samples
        last = self.annotations[-1] if self.annotations else None
        if last is not None and last.get("sattrack:dropped_samples") is not None and last["core:sample_start"] == self.samples:
            last["sattrack:dropped_samples"] += samples
        else:
            last = {"core:sample_start": self.samples, "sattrack:dropped_samples": samples}
            self.annotations.append(last)
        last["core:comment"] = f"{last['sattrack:dropped_samples']} samples dropped here: the disk could not keep up"

    def elapsed_s(self) -> float:
        end = self.ended_at
        if end is not None:
            return (end - self.started_at).total_seconds()
        return time.monotonic() - self.started_mono

    def metadata(self) -> dict[str, Any]:
        s = self.settings
        return {
            "global": {
                "core:datatype": self.fmt.sigmf_datatype,
                "core:sample_rate": s.sample_rate_hz,
                "core:version": SIGMF_VERSION,
                "core:num_channels": 1,
                "core:dataset": self.name,
                "core:recorder": f"sattrack-station {__version__}",
                "core:hw": self.hw,
                "core:description": f"Raw IQ at {s.center_freq_hz / 1e6:.6f} MHz, {s.sample_rate_hz} S/s",
                "core:extensions": [{"name": "sattrack", "version": "1.0.0", "optional": True}],
                "sattrack:format": self.fmt.id,
                "sattrack:gain_mode": s.gain_mode,
                "sattrack:gain_db": s.gain_db,
                "sattrack:ppm": s.ppm,
                "sattrack:bias_tee": s.bias_tee,
                "sattrack:start_datetime": utc_iso(self.started_at),
                "sattrack:end_datetime": utc_iso(self.ended_at) if self.ended_at else None,
                "sattrack:sample_count": self.samples,
                "sattrack:dropped_samples": self.dropped_samples,
                "sattrack:complete": self.ended_at is not None,
                "sattrack:stop_reason": self.stop_reason,
                "sattrack:automatic": self.pass_info is not None,
                **{f"sattrack:{k}": v for k, v in (self.pass_info or {}).items()},
            },
            "captures": self.captures,
            "annotations": self.annotations,
        }

    def write_meta(self) -> None:
        tmp = self.meta_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.metadata(), indent=2))
        os.replace(tmp, self.meta_path)

    def finish(self, reason: str) -> None:
        self.ended_at = datetime.now(timezone.utc)
        self.stop_reason = reason
        try:
            if self.fmt.id == "wav":
                self.file.seek(0)
                self.file.write(wav_header(self.settings.sample_rate_hz, self.bytes - WAV_HEADER_BYTES))
            self.file.close()
        finally:
            self.write_meta()

    def status(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "format": self.fmt.id,
            "center_freq_hz": self.captures[-1]["core:frequency"],
            "sample_rate_hz": self.settings.sample_rate_hz,
            "started_at": utc_iso(self.started_at),
            "ended_at": utc_iso(self.ended_at) if self.ended_at else None,
            "elapsed_s": round(self.elapsed_s(), 3),
            "bytes": self.bytes,
            "samples": self.samples,
            "dropped_samples": self.dropped_samples,
            "stop_reason": self.stop_reason,
            "pass": self.pass_info,
        }


class Recorder:
    """Owns at most one active recording and its writer thread."""

    def __init__(
        self,
        directory: Path,
        *,
        min_free_bytes: int = 512 * 1024**2,
        max_buffer_bytes: int = 256 * 1024**2,
        on_stopped: Callable[[dict[str, Any]], None] | None = None,
        disk_usage: Callable[[Path], Any] = shutil.disk_usage,
    ) -> None:
        self.directory = Path(directory)
        self.directory.mkdir(parents=True, exist_ok=True)
        self.min_free_bytes = min_free_bytes
        self.max_buffer_bytes = max_buffer_bytes
        self.on_stopped = on_stopped
        self._disk_usage = disk_usage
        self._lock = threading.Lock()
        self._rec: Recording | None = None
        self._queue: queue.Queue = queue.Queue()
        self._queued_bytes = 0
        self._accepting = False
        self._thread: threading.Thread | None = None
        self._stop_reason = "stopped"
        self._last: dict[str, Any] | None = None

    @property
    def active(self) -> bool:
        with self._lock:
            return self._accepting

    def disk(self) -> dict[str, Any]:
        usage = self._disk_usage(self.directory)
        return {
            "path": str(self.directory),
            "free_bytes": usage.free,
            "total_bytes": usage.total,
            "min_free_bytes": self.min_free_bytes,
        }

    def start(
        self, fmt_id: str, settings: StationSettings, hw: str, pass_info: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        fmt = FORMATS.get(fmt_id)
        if fmt is None:
            raise ValueError(f"unknown format {fmt_id!r}; use one of {sorted(FORMATS)}")
        with self._lock:
            if self._accepting or (self._thread and self._thread.is_alive()):
                raise RuntimeError("a recording is already running")
            if self._disk_usage(self.directory).free <= self.min_free_bytes:
                raise RuntimeError("not enough free disk space to start a recording")
            rec = Recording(self.directory, fmt, settings, hw, datetime.now(timezone.utc), pass_info)
            self._rec = rec
            self._queue = queue.Queue()
            self._queued_bytes = 0
            self._accepting = True
            self._stop_reason = "stopped"
            self._thread = threading.Thread(target=self._writer, args=(rec, self._queue), name="recorder", daemon=True)
            self._thread.start()
            log.info("recording %s started", rec.name)
            return rec.status()

    def push(self, raw: np.ndarray) -> None:
        """Called from the SDR reader thread. Never blocks on disk."""
        with self._lock:
            if not self._accepting:
                return
            if self._queued_bytes + raw.nbytes > self.max_buffer_bytes:
                self._queue.put(("drop", raw.nbytes // 2))
                return
            self._queued_bytes += raw.nbytes
            self._queue.put(("data", raw))

    def note_settings(self, old: StationSettings, new: StationSettings) -> None:
        with self._lock:
            if self._accepting:
                self._queue.put(("settings", (old, new)))

    def stop(self, reason: str = "stopped by user", timeout: float | None = 60.0) -> dict[str, Any] | None:
        """Stop, write everything already queued, finalize the files. Blocks until done."""
        with self._lock:
            thread = self._thread
            if self._accepting:
                self._accepting = False
                self._stop_reason = reason
                self._queue.put(("end", None))
        if thread is not None:
            thread.join(timeout)
        return self._last

    def status(self) -> dict[str, Any] | None:
        with self._lock:
            rec = self._rec
            queued = self._queued_bytes
            accepting = self._accepting
        if rec is None or not accepting:
            return None
        st = rec.status()
        st["buffered_bytes"] = queued
        return st

    def last_finished(self) -> dict[str, Any] | None:
        return self._last

    def _writer(self, rec: Recording, q: queue.Queue) -> None:
        next_disk_check = 0.0
        reason: str | None = None
        try:
            while True:
                try:
                    kind, item = q.get(timeout=0.25)
                except queue.Empty:
                    kind, item = "idle", None
                if kind == "data":
                    with self._lock:
                        self._queued_bytes -= item.nbytes
                    rec.write_block(item)
                elif kind == "drop":
                    rec.note_drop(item)
                elif kind == "settings":
                    rec.note(*item)
                elif kind == "end":
                    break
                now = time.monotonic()
                if now >= next_disk_check:
                    next_disk_check = now + 1.0
                    if self._disk_usage(self.directory).free <= self.min_free_bytes:
                        reason = "disk nearly full"
                        break
        except OSError as exc:
            log.exception("recording write failed")
            reason = f"write error: {exc.strerror or exc}"
        finally:
            with self._lock:
                self._accepting = False
                final_reason = reason or self._stop_reason
                # Anything still queued (only after a disk-full or error stop) is discarded.
                self._queue = queue.Queue()
                self._queued_bytes = 0
            try:
                rec.finish(final_reason)
            except OSError:
                log.exception("could not finalize %s", rec.name)
            self._last = rec.status()
            log.info("recording %s stopped: %s (%d samples)", rec.name, final_reason, rec.samples)
            if self.on_stopped:
                self.on_stopped(self._last)


def list_recordings(directory: Path, active_name: str | None = None) -> list[dict[str, Any]]:
    """Recordings in ``directory``, newest first: each SigMF sidecar with its data file,
    plus data files in a known format that have no sidecar."""
    directory = Path(directory)
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    if not directory.is_dir():
        return out
    for meta_path in directory.glob("*" + META_SUFFIX):
        try:
            meta = json.loads(meta_path.read_text())
            g = meta.get("global", {})
            data_name = g.get("core:dataset") or meta_path.stem + ".sigmf-data"
        except (OSError, ValueError, AttributeError):
            continue
        if not is_safe_name(data_name):
            continue
        data_path = directory / data_name
        seen.add(data_name)
        captures = meta.get("captures") or [{}]
        size = data_path.stat().st_size if data_path.exists() else None
        out.append(
            {
                "name": data_name,
                "meta_name": meta_path.name,
                "format": g.get("sattrack:format"),
                "datatype": g.get("core:datatype"),
                "center_freq_hz": captures[0].get("core:frequency"),
                "sample_rate_hz": g.get("core:sample_rate"),
                "gain_mode": g.get("sattrack:gain_mode"),
                "gain_db": g.get("sattrack:gain_db"),
                "start": g.get("sattrack:start_datetime") or captures[0].get("core:datetime"),
                "end": g.get("sattrack:end_datetime"),
                "sample_count": g.get("sattrack:sample_count"),
                "dropped_samples": g.get("sattrack:dropped_samples", 0),
                "stop_reason": g.get("sattrack:stop_reason"),
                "size_bytes": size,
                "missing_data": size is None,
                "active": data_name == active_name,
                "retunes": max(0, len(captures) - 1),
                "pass": {k: g.get(f"sattrack:{k}") for k in PASS_FIELDS} if g.get("sattrack:automatic") else None,
            }
        )
    for p in directory.iterdir():
        if p.name in seen or p.suffix not in EXTENSIONS or not p.is_file() or not is_safe_name(p.name):
            continue
        st = p.stat()
        out.append(
            {
                "name": p.name,
                "meta_name": None,
                "format": EXTENSIONS[p.suffix].id,
                "datatype": EXTENSIONS[p.suffix].sigmf_datatype,
                "center_freq_hz": None,
                "sample_rate_hz": None,
                "gain_mode": None,
                "gain_db": None,
                "start": utc_iso(datetime.fromtimestamp(st.st_mtime, timezone.utc)),
                "end": None,
                "sample_count": None,
                "dropped_samples": 0,
                "stop_reason": None,
                "size_bytes": st.st_size,
                "missing_data": False,
                "active": p.name == active_name,
                "retunes": 0,
                "pass": None,
            }
        )
    out.sort(key=lambda r: r["start"] or "", reverse=True)
    return out
