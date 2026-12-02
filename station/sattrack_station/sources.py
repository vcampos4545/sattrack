"""SDR sources: the real RTL-SDR and a simulated one.

A source delivers raw cu8 blocks (interleaved unsigned 8-bit I/Q, the RTL-SDR
native format) to a callback from its own reader thread. The callback must be
quick: the station only copies the block and queues it.
"""

from __future__ import annotations

import threading
import time
from dataclasses import dataclass, field
from typing import Callable, Protocol

import numpy as np

from .rtlsdr import RtlSdrDevice, RtlSdrError
from .settings import StationSettings, nearest_gain

BlockCallback = Callable[[np.ndarray], None]

# R820T gain table in dB, used by the simulator so the UI matches a real dongle.
R820T_GAINS_DB = [
    0.0, 0.9, 1.4, 2.7, 3.7, 7.7, 8.7, 12.5, 14.4, 15.7, 16.6, 19.7, 20.7, 22.9, 25.4,
    28.0, 29.7, 32.8, 33.8, 36.4, 37.2, 38.6, 40.2, 42.1, 43.4, 43.9, 44.5, 48.0, 49.6,
]


@dataclass
class DeviceInfo:
    name: str
    tuner: str
    gains_db: list[float]
    supports_bias_tee: bool
    simulated: bool
    extra: dict = field(default_factory=dict)

    def to_json(self) -> dict:
        return {
            "name": self.name,
            "tuner": self.tuner,
            "gains_db": self.gains_db,
            "supports_bias_tee": self.supports_bias_tee,
            "simulated": self.simulated,
        }


class SdrSource(Protocol):
    def open(self) -> DeviceInfo: ...
    def apply(self, old: StationSettings | None, new: StationSettings) -> None: ...
    def run(self, on_block: BlockCallback) -> None: ...
    def stop(self) -> None: ...
    def close(self) -> None: ...


class RtlSdrSource:
    """Real dongle through librtlsdr's async read (its own USB buffer ring)."""

    # 24 buffers of 128 KiB: about 650 ms of slack at 2.4 Msps before librtlsdr
    # drops USB transfers, which covers a Python pause (GC, a slow write).
    BUF_NUM = 24
    BUF_LEN = 128 * 1024

    def __init__(self, device_index: int = 0) -> None:
        self.device_index = device_index
        self._dev: RtlSdrDevice | None = None

    def open(self) -> DeviceInfo:
        self._dev = RtlSdrDevice(self.device_index)
        return DeviceInfo(
            name=self._dev.name,
            tuner=self._dev.tuner,
            gains_db=[g / 10 for g in self._dev.gains_tenth_db],
            supports_bias_tee=self._dev.supports_bias_tee,
            simulated=False,
        )

    def apply(self, old: StationSettings | None, new: StationSettings) -> None:
        dev = self._dev
        if dev is None:
            raise RtlSdrError("device not open")
        if old is None or old.sample_rate_hz != new.sample_rate_hz:
            dev.set_sample_rate(new.sample_rate_hz)
        if old is None or old.ppm != new.ppm:
            dev.set_ppm(new.ppm)
        if old is None or old.center_freq_hz != new.center_freq_hz:
            dev.set_center_freq(new.center_freq_hz)
        if old is None or (old.gain_mode, old.gain_db) != (new.gain_mode, new.gain_db):
            if new.gain_mode == "auto":
                dev.set_agc()
            else:
                dev.set_manual_gain(round(new.gain_db * 10))
        if old is None or old.bias_tee != new.bias_tee:
            dev.set_bias_tee(new.bias_tee)

    def run(self, on_block: BlockCallback) -> None:
        dev = self._dev
        if dev is None:
            raise RtlSdrError("device not open")
        dev.read_async(lambda buf: on_block(np.frombuffer(buf, dtype=np.uint8).copy()), self.BUF_NUM, self.BUF_LEN)

    def stop(self) -> None:
        if self._dev is not None:
            self._dev.cancel_async()

    def close(self) -> None:
        if self._dev is not None:
            self._dev.close()
            self._dev = None


@dataclass(frozen=True)
class SimSignal:
    """A signal at a fixed absolute frequency, so retuning moves it on screen."""

    freq_hz: float
    #: 0 for a carrier, otherwise the width of a flat band of noise.
    bandwidth_hz: float
    #: Power relative to the noise floor's per-sample power, dB.
    level_db: float
    #: FM: the modulating tone and peak deviation. Both 0 for an unmodulated signal.
    fm_tone_hz: float = 0.0
    fm_deviation_hz: float = 0.0


DEFAULT_SIM_SIGNALS = (
    # Meteor-M LRPT-like band at 137.9 MHz (about 120 kHz wide).
    SimSignal(137_900_000, 120_000, 18.0),
    # NOAA-APT-like band at 137.62 MHz.
    SimSignal(137_620_000, 34_000, 14.0),
    # A carrier at 137.5 MHz.
    SimSignal(137_500_000, 0, 24.0),
    # Narrowband FM at 137.75 MHz: a 1 kHz tone, 3 kHz deviation.
    SimSignal(137_750_000, 8_000, 16.0, fm_tone_hz=1_000, fm_deviation_hz=3_000),
    # Broadcast-style wideband FM at 138.2 MHz: a 440 Hz tone, 50 kHz deviation.
    SimSignal(138_200_000, 110_000, 18.0, fm_tone_hz=440, fm_deviation_hz=50_000),
)


class SimulatedSource:
    """Gaussian noise plus test signals, quantized to cu8 and paced in real time.

    Gain scales the input to the 8-bit ADC as on a real dongle, so too little
    gain buries the signals in quantization noise and too much clips. AGC
    picks a level about 15 dB below full scale.
    """

    BLOCK_SECONDS = 0.05

    def __init__(self, signals: tuple[SimSignal, ...] = DEFAULT_SIM_SIGNALS, seed: int | None = None) -> None:
        self.signals = signals
        self._rng = np.random.default_rng(seed)
        self._settings = StationSettings()
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._phase: dict[float, float] = {}
        self._t = 0.0
        self._sample_index = 0

    def open(self) -> DeviceInfo:
        self._stop.clear()
        return DeviceInfo("Simulated RTL-SDR", "R820T (simulated)", list(R820T_GAINS_DB), True, True)

    def apply(self, old: StationSettings | None, new: StationSettings) -> None:
        with self._lock:
            self._settings = new

    def generate(self, n: int) -> np.ndarray:
        """Next ``n`` samples as interleaved cu8 bytes."""
        with self._lock:
            s = self._settings
        rate = float(s.sample_rate_hz)
        # Error of the simulated crystal: a PPM correction of +3 centers it.
        center = s.center_freq_hz * (1 + (s.ppm - 3) * 1e-6)
        noise_sigma = 0.004
        x = (self._rng.standard_normal(n) + 1j * self._rng.standard_normal(n)) * (noise_sigma / np.sqrt(2))
        t = (self._sample_index + np.arange(n)) / rate
        for sig in self.signals:
            offset = sig.freq_hz - center
            half = max(sig.bandwidth_hz, 1.0) / 2
            if abs(offset) - half > rate / 2:
                continue
            # Slow fade so the waterfall shows structure over time.
            fade = 0.75 + 0.25 * np.sin(2 * np.pi * (self._t / 20.0 + sig.freq_hz / 1e5))
            amp = noise_sigma * 10 ** (sig.level_db / 20) * fade
            if sig.bandwidth_hz <= 0 or sig.fm_deviation_hz > 0:
                phase0 = self._phase.get(sig.freq_hz, 0.0)
                phase = phase0 + 2 * np.pi * offset * (t - t[0])
                if sig.fm_deviation_hz > 0:
                    # self._t, unlike t, stays continuous when the sample rate changes.
                    tone = np.sin(2 * np.pi * sig.fm_tone_hz * (self._t + np.arange(n) / rate))
                    phase += sig.fm_deviation_hz / sig.fm_tone_hz * tone
                x += amp * np.exp(1j * phase)
                self._phase[sig.freq_hz] = (phase0 + 2 * np.pi * offset * n / rate) % (2 * np.pi)
            else:
                spec = np.fft.fft(self._rng.standard_normal(n) + 1j * self._rng.standard_normal(n))
                freqs = np.fft.fftfreq(n, 1 / rate)
                spec[np.abs(freqs - offset) > half] = 0
                band = np.fft.ifft(spec)
                band *= amp / max(float(np.sqrt(np.mean(np.abs(band) ** 2))), 1e-12)
                x += band
        if s.gain_mode == "auto":
            rms = float(np.sqrt(np.mean(np.abs(x) ** 2))) or 1e-9
            scale = 0.18 / rms
        else:
            gain_db = nearest_gain(s.gain_db, R820T_GAINS_DB)
            scale = 10 ** ((gain_db - 20) / 20)
        x *= scale
        out = np.empty(2 * n, dtype=np.float64)
        out[0::2] = x.real
        out[1::2] = x.imag
        self._sample_index += n
        self._t += n / rate
        return np.clip(np.round(out * 127.5 + 127.5), 0, 255).astype(np.uint8)

    def run(self, on_block: BlockCallback) -> None:
        next_at = time.monotonic()
        while not self._stop.is_set():
            with self._lock:
                rate = self._settings.sample_rate_hz
            n = max(512, int(rate * self.BLOCK_SECONDS) // 512 * 512)
            on_block(self.generate(n))
            next_at += n / rate
            delay = next_at - time.monotonic()
            if delay > 0:
                self._stop.wait(delay)
            elif delay < -1.0:
                next_at = time.monotonic()  # fell far behind (debugger, sleep): don't burst

    def stop(self) -> None:
        self._stop.set()

    def close(self) -> None:
        self._stop.set()
