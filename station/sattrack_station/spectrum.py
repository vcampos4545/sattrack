"""Spectrum math and the binary spectrum frame.

Power is in dBFS: a complex full-scale tone (amplitude 1.0 after the cu8 to
float conversion) centered on a bin reads 0 dB, whatever the FFT size or
window, because the FFT is normalized by the window's coherent gain. White
noise reads lower with a larger FFT (less noise per bin), as in SDR++.
"""

from __future__ import annotations

import struct
from functools import lru_cache

import numpy as np

FRAME_KIND_SPECTRUM = 1
FRAME_VERSION = 1
# kind u8, version u8, header bytes u16, seq u32, center f64, rate f64,
# timestamp f64, fft size u32, bin count u32. Little endian, 40 bytes, so the
# int16 bins that follow are 2-byte aligned for a typed-array view.
FRAME_HEADER = struct.Struct("<BBHIdddII")
assert FRAME_HEADER.size == 40
#: Bins are int16 hundredths of a dB.
DB_SCALE = 100.0
MIN_DB = -200.0


def cu8_to_complex(raw: np.ndarray) -> np.ndarray:
    """Interleaved unsigned 8-bit I/Q (RTL-SDR native) to complex64 in [-1, 1]."""
    f = raw.astype(np.float32)
    f -= 127.5
    f /= 127.5
    return f.view(np.complex64)


@lru_cache(maxsize=16)
def blackman_harris(n: int) -> np.ndarray:
    """4-term Blackman-Harris window: -92 dB sidelobes, good for weak signals beside strong ones."""
    k = np.arange(n, dtype=np.float64)
    a0, a1, a2, a3 = 0.35875, 0.48829, 0.14128, 0.01168
    w = a0 - a1 * np.cos(2 * np.pi * k / n) + a2 * np.cos(4 * np.pi * k / n) - a3 * np.cos(6 * np.pi * k / n)
    w.setflags(write=False)
    return w


def power_spectrum_db(iq: np.ndarray, fft_size: int, averaging: int) -> np.ndarray:
    """Averaged power spectrum in dBFS, lowest frequency first (FFT-shifted).

    Uses the last ``fft_size * averaging`` samples of ``iq`` as non-overlapping
    segments and averages their power (not their dB values). With fewer
    samples, it averages the segments that fit, and zero-pads a single short
    segment. Returns float32 of length ``fft_size``.
    """
    if fft_size <= 0 or fft_size & (fft_size - 1):
        raise ValueError("fft_size must be a power of two")
    window = blackman_harris(fft_size)
    segments = max(1, min(averaging, len(iq) // fft_size))
    take = segments * fft_size
    if len(iq) >= take:
        block = iq[len(iq) - take :].reshape(segments, fft_size)
    else:
        block = np.zeros((1, fft_size), dtype=np.complex64)
        block[0, : len(iq)] = iq
    spectra = np.fft.fft(block * window, axis=1)
    power = np.mean(spectra.real**2 + spectra.imag**2, axis=0)
    power /= window.sum() ** 2
    db = 10.0 * np.log10(np.maximum(power, 1e-20))
    return np.fft.fftshift(db).astype(np.float32)


def bin_frequencies_hz(center_hz: float, sample_rate_hz: float, n: int) -> np.ndarray:
    """Center frequency of each FFT-shifted bin: bin i is center + (i - n/2) * rate / n."""
    return center_hz + (np.arange(n) - n // 2) * (sample_rate_hz / n)


def encode_frame(
    db: np.ndarray,
    *,
    seq: int,
    center_freq_hz: float,
    sample_rate_hz: float,
    timestamp_s: float,
    fft_size: int,
) -> bytes:
    bins = np.clip(np.round(np.maximum(db, MIN_DB) * DB_SCALE), -32768, 32767).astype("<i2")
    header = FRAME_HEADER.pack(
        FRAME_KIND_SPECTRUM,
        FRAME_VERSION,
        FRAME_HEADER.size,
        seq & 0xFFFFFFFF,
        float(center_freq_hz),
        float(sample_rate_hz),
        float(timestamp_s),
        fft_size,
        len(bins),
    )
    return header + bins.tobytes()


def decode_frame(data: bytes) -> dict:
    """Inverse of ``encode_frame`` (tests and debugging tools)."""
    kind, version, header_bytes, seq, center, rate, ts, fft_size, count = FRAME_HEADER.unpack_from(data)
    if kind != FRAME_KIND_SPECTRUM:
        raise ValueError(f"not a spectrum frame (kind {kind})")
    bins = np.frombuffer(data, dtype="<i2", count=count, offset=header_bytes).astype(np.float32) / DB_SCALE
    return {
        "version": version,
        "seq": seq,
        "center_freq_hz": center,
        "sample_rate_hz": rate,
        "timestamp_s": ts,
        "fft_size": fft_size,
        "db": bins,
    }
