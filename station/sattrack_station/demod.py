"""FM demodulation: raw cu8 in, 48 kHz mono PCM out, plus the binary audio frame.

Signal path, all numpy, in this order:

1. ``Channelizer``: shifts the listening frequency to 0 Hz, applies the channel
   filter and decimates in one overlap-save FFT, so the work does not grow with
   the filter length.
2. Discriminator: phase change per sample, which is the instantaneous frequency.
3. ``Resampler``: to exactly 48 kHz from whatever the decimated rate is.
4. Audio low-pass, with de-emphasis for broadcast FM.
5. Removal of the DC a small tuning error leaves, then scaling. Full scale is a
   deviation of half the filter bandwidth.

State is kept between calls, so feeding the same samples in different block
sizes gives the same audio.
"""

from __future__ import annotations

import math
import struct

import numpy as np

from .settings import AUDIO_RATE_HZ, DEMOD_MODES
from .spectrum import cu8_to_complex

#: Highest audio frequency kept. Broadcast FM carries a 19 kHz stereo pilot above it.
AUDIO_CUTOFF_HZ = 15_000
#: De-emphasis time constant for broadcast FM: 75 us, as used in the Americas and South Korea.
DEEMPHASIS_S = 75e-6
#: Squelch closes this far below the level that opens it, so it does not chatter.
SQUELCH_HYSTERESIS_DB = 2.0
_FADE_SAMPLES = 240  # 5 ms, so opening and closing the squelch does not click

FRAME_KIND_AUDIO = 2
FRAME_VERSION = 1
# kind u8, version u8, header bytes u16, seq u32, listening frequency f64,
# level dBFS f32, sample rate u32, sample count u32, flags u8, 3 padding.
FRAME_HEADER = struct.Struct("<BBHIdfIIB3x")
assert FRAME_HEADER.size == 32
FLAG_SQUELCHED = 1


def kaiser_lowpass(cutoff: float, transition: float, atten_db: float = 60.0) -> np.ndarray:
    """Odd-length windowed-sinc low-pass with unity DC gain. Frequencies are fractions of the sample rate."""
    n = int(math.ceil((atten_db - 8.0) / (2.285 * 2 * math.pi * transition))) | 1
    t = np.arange(n) - n // 2
    h = np.sinc(2 * cutoff * t) * np.kaiser(n, 0.1102 * (atten_db - 8.7))
    return h / h.sum()


def _largest_smooth(limit: int) -> int:
    """Largest integer up to ``limit`` with no prime factor above 5 (fast FFT sizes)."""
    for n in range(max(1, limit), 1, -1):
        m = n
        for p in (2, 3, 5):
            while m % p == 0:
                m //= p
        if m == 1:
            return n
    return 1


class Channelizer:
    """Shift, filter and decimate by an integer factor with overlap-save FFTs."""

    def __init__(self, rate_hz: float, bandwidth_hz: float, min_out_hz: float) -> None:
        self.rate_hz = rate_hz
        transition = 0.2 * bandwidth_hz
        taps = kaiser_lowpass((bandwidth_hz + transition) / 2 / rate_hz, transition / rate_hz)
        need = max(min_out_hz, bandwidth_hz + 2 * transition)
        d = self.decimation = _largest_smooth(int(rate_hz // need))
        self.out_rate_hz = rate_hz / d
        self._skip = math.ceil((len(taps) - 1) / d)  # decimated outputs spoiled by the FFT's wraparound
        m = 64
        while m < 4 * self._skip:
            m *= 2
        self._m = m
        self._n = n = m * d
        self._hop = n - self._skip * d
        k = np.fft.fftfreq(m, 1 / m).astype(np.int64)
        self._k = k
        self._h = (np.fft.fft(taps, n)[k % n] * (m / n)).astype(np.complex64)
        self._buf = np.zeros(self._skip * d, dtype=np.complex64)
        self._start = 0  # absolute sample index of _buf[0]
        self.set_offset(0.0)

    def set_offset(self, offset_hz: float) -> None:
        """Frequency to bring to 0 Hz, rounded to one FFT bin (a tiny part of the filter's transition band)."""
        self._shift = round(offset_hz * self._n / self.rate_hz)
        self._bins = (self._k + self._shift) % self._n

    def process(self, iq: np.ndarray) -> np.ndarray:
        buf = np.concatenate([self._buf, iq])
        blocks = (len(buf) - self._n) // self._hop + 1 if len(buf) >= self._n else 0
        if blocks <= 0:
            self._buf = buf
            return np.empty(0, dtype=np.complex64)
        windows = np.lib.stride_tricks.sliding_window_view(buf, self._n)[:: self._hop][:blocks]
        y = np.fft.ifft(np.fft.fft(windows, axis=1)[:, self._bins] * self._h, axis=1)[:, self._skip :]
        # The shift restarts at phase 0 in every window: put each back on one continuous oscillator.
        starts = self._start + self._hop * np.arange(blocks, dtype=np.int64)
        turns = (self._shift * starts % self._n) / self._n
        y = y * np.exp(-2j * np.pi * turns)[:, None]
        used = blocks * self._hop
        self._buf = buf[used:].copy()
        self._start += used
        return y.reshape(-1).astype(np.complex64)


class Resampler:
    """Arbitrary-ratio resampler: a windowed sinc evaluated at each output instant."""

    PHASES = 512

    def __init__(self, in_rate_hz: float, out_rate_hz: float = AUDIO_RATE_HZ, passband_hz: float = AUDIO_CUTOFF_HZ) -> None:
        self._step = in_rate_hz / out_rate_hz
        # Images and aliases may fall anywhere the later audio low-pass removes them.
        transition = out_rate_hz - 2 * passband_hz
        cutoff = out_rate_hz / 2 / in_rate_hz
        half = int(math.ceil(52.0 / (2.285 * 2 * math.pi * transition / in_rate_hz) / 2)) + 1
        self._len = 2 * half
        i = np.arange(-half + 1, half + 1)
        t = i[None, :] - (np.arange(self.PHASES) / self.PHASES)[:, None]
        table = np.sinc(2 * cutoff * t) * np.i0(5.653 * np.sqrt(np.maximum(0.0, 1 - (t / half) ** 2)))
        self._table = (table / table.sum(axis=1, keepdims=True)).astype(np.float32)
        self._buf = np.zeros(self._len, dtype=np.float32)
        self._pos = 0.0  # next output instant, in samples from the start of _buf's first window

    def process(self, x: np.ndarray) -> np.ndarray:
        buf = np.concatenate([self._buf, x])
        # Round the instant to a table phase first, so a fraction near 1 carries into the index.
        last = len(buf) - self._len
        n = max(0, int(math.floor((last + 1 - self._pos) / self._step)) + 1)
        ticks = np.round((self._pos + self._step * np.arange(n)) * self.PHASES).astype(np.int64)
        idx, phase = ticks // self.PHASES, ticks % self.PHASES
        keep = int(np.searchsorted(idx, last, side="right"))
        idx, phase = idx[:keep], phase[:keep]
        self._pos += self._step * keep
        if keep:
            windows = np.lib.stride_tricks.sliding_window_view(buf, self._len)[idx]
            out = np.einsum("ij,ij->i", windows, self._table[phase])
        else:
            out = np.empty(0, dtype=np.float32)
        drop = min(len(buf), int(self._pos))
        self._buf = buf[drop:].copy()
        self._pos -= drop
        return out


class FmDemodulator:
    """One FM receiver. ``process`` takes raw cu8 and returns audio and the channel level."""

    def __init__(self, rate_hz: int, mode: str, bandwidth_hz: int, offset_hz: float = 0.0) -> None:
        spec = DEMOD_MODES[mode]
        self.channel = Channelizer(rate_hz, bandwidth_hz, AUDIO_RATE_HZ)
        self.channel.set_offset(offset_hz)
        fi = self.channel.out_rate_hz
        self._scale = fi / (2 * math.pi) / (bandwidth_hz / 2)
        self._prev = np.complex64(1.0)
        self._resampler = Resampler(fi)
        cutoff = min(AUDIO_CUTOFF_HZ, bandwidth_hz / 2)
        fir = kaiser_lowpass((cutoff + 2000) / AUDIO_RATE_HZ, 4000 / AUDIO_RATE_HZ)
        if spec.deemphasis:
            decay = np.exp(-np.arange(48) / (DEEMPHASIS_S * AUDIO_RATE_HZ))
            fir = np.convolve(fir, decay / decay.sum())
        self._fir = fir.astype(np.float32)
        self._fir_tail = np.zeros(len(fir) - 1, dtype=np.float32)
        self._dc = 0.0
        self._open = False

    def set_offset(self, offset_hz: float) -> None:
        self.channel.set_offset(offset_hz)

    def process(self, raw: np.ndarray) -> tuple[np.ndarray, float | None]:
        """Audio as float32 near [-1, 1], and the mean channel power in dBFS (None without output)."""
        iq = self.channel.process(cu8_to_complex(raw))
        if len(iq) == 0:
            return np.empty(0, dtype=np.float32), None
        level = 10 * math.log10(max(float(np.mean(iq.real**2 + iq.imag**2)), 1e-20))
        joined = np.concatenate([[self._prev], iq])
        self._prev = iq[-1]
        freq = np.angle(joined[1:] * np.conj(joined[:-1])).astype(np.float32) * np.float32(self._scale)
        audio = self._resampler.process(freq)
        if len(audio) == 0:
            return audio, level
        joined = np.concatenate([self._fir_tail, audio])
        self._fir_tail = joined[len(audio) :].copy()
        audio = np.convolve(joined, self._fir, mode="valid")
        # Track DC with a 0.3 s time constant, moving along a ramp so the correction itself is inaudible.
        target = self._dc + (float(np.mean(audio)) - self._dc) * (1 - math.exp(-len(audio) / (0.3 * AUDIO_RATE_HZ)))
        audio = audio - np.linspace(self._dc, target, len(audio), dtype=np.float32)
        self._dc = target
        return audio, level

    def squelch(self, audio: np.ndarray, level_db: float, threshold_db: float | None) -> np.ndarray | None:
        """Gate ``audio`` by channel level. Returns None while the squelch is closed."""
        was_open = self._open
        if threshold_db is None:
            self._open = True
            return audio
        self._open = level_db >= threshold_db - (SQUELCH_HYSTERESIS_DB if was_open else 0.0)
        if self._open == was_open:
            return audio if was_open else None
        n = min(_FADE_SAMPLES, len(audio))
        out = audio.copy()
        ramp = np.arange(n, dtype=np.float32) / max(1, n)
        if self._open:
            out[:n] *= ramp
        else:
            out[:n] *= ramp[::-1]
            out[n:] = 0
        return out


def encode_audio_frame(audio: np.ndarray | None, *, count: int, seq: int, freq_hz: float, level_db: float) -> bytes:
    """``audio`` None means ``count`` samples of squelched silence, sent as a header only."""
    header = FRAME_HEADER.pack(
        FRAME_KIND_AUDIO,
        FRAME_VERSION,
        FRAME_HEADER.size,
        seq & 0xFFFFFFFF,
        float(freq_hz),
        float(level_db),
        AUDIO_RATE_HZ,
        count,
        FLAG_SQUELCHED if audio is None else 0,
    )
    if audio is None:
        return header
    return header + np.clip(np.round(audio * 32767), -32768, 32767).astype("<i2").tobytes()


def decode_audio_frame(data: bytes) -> dict:
    """Inverse of ``encode_audio_frame`` (tests and debugging tools)."""
    kind, version, header_bytes, seq, freq, level, rate, count, flags = FRAME_HEADER.unpack_from(data)
    if kind != FRAME_KIND_AUDIO:
        raise ValueError(f"not an audio frame (kind {kind})")
    squelched = bool(flags & FLAG_SQUELCHED)
    pcm = (
        np.zeros(count, dtype=np.float32)
        if squelched
        else np.frombuffer(data, dtype="<i2", count=count, offset=header_bytes).astype(np.float32) / 32767
    )
    return {
        "version": version,
        "seq": seq,
        "vfo_freq_hz": freq,
        "level_db": level,
        "sample_rate_hz": rate,
        "squelched": squelched,
        "audio": pcm,
    }
