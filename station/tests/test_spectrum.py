import numpy as np
import pytest

from sattrack_station.spectrum import (
    FRAME_HEADER,
    bin_frequencies_hz,
    cu8_to_complex,
    decode_frame,
    encode_frame,
    power_spectrum_db,
)


def tone(n, bin_index, fft_size, amplitude=1.0):
    t = np.arange(n)
    return (amplitude * np.exp(2j * np.pi * bin_index * t / fft_size)).astype(np.complex64)


@pytest.mark.parametrize("fft_size", [256, 2048, 16384])
def test_full_scale_tone_reads_zero_dbfs_at_its_bin(fft_size):
    k = fft_size // 8  # positive offset of 1/8 of the sample rate
    db = power_spectrum_db(tone(fft_size * 2, k, fft_size), fft_size, 2)
    assert db.shape == (fft_size,)
    # FFT-shifted: DC is at n/2, so +k lands at n/2 + k.
    assert int(np.argmax(db)) == fft_size // 2 + k
    assert db.max() == pytest.approx(0.0, abs=0.01)


def test_amplitude_maps_to_db():
    db = power_spectrum_db(tone(4096, -100, 1024, amplitude=0.1), 1024, 4)
    assert int(np.argmax(db)) == 512 - 100
    assert db.max() == pytest.approx(-20.0, abs=0.01)


def test_window_sidelobes_stay_low_away_from_the_tone():
    db = power_spectrum_db(tone(2048, 300, 2048), 2048, 1)
    far = np.concatenate([db[: 1024 + 300 - 20], db[1024 + 300 + 20 :]])
    assert far.max() < -90


def test_averaging_reduces_noise_variance():
    rng = np.random.default_rng(1)
    noise = ((rng.standard_normal(64 * 1024) + 1j * rng.standard_normal(64 * 1024)) * 0.01).astype(np.complex64)
    one = power_spectrum_db(noise, 1024, 1)
    many = power_spectrum_db(noise, 1024, 32)
    assert np.std(many) < np.std(one) / 3


def test_noise_floor_per_bin_drops_with_fft_size():
    rng = np.random.default_rng(2)
    noise = ((rng.standard_normal(1 << 16) + 1j * rng.standard_normal(1 << 16)) * 0.01).astype(np.complex64)
    small = np.median(power_spectrum_db(noise, 256, 16))
    large = np.median(power_spectrum_db(noise, 4096, 16))
    assert small - large == pytest.approx(10 * np.log10(16), abs=1.0)


def test_short_input_is_zero_padded():
    db = power_spectrum_db(tone(100, 10, 1024), 1024, 4)
    assert db.shape == (1024,)
    assert np.isfinite(db).all()


def test_rejects_non_power_of_two():
    with pytest.raises(ValueError):
        power_spectrum_db(np.zeros(1000, np.complex64), 1000, 1)


def test_cu8_conversion():
    raw = np.array([0, 255, 127, 128], dtype=np.uint8)
    iq = cu8_to_complex(raw)
    assert iq.dtype == np.complex64
    assert iq[0] == pytest.approx(-1 + 1j)
    assert iq[1].real == pytest.approx(-0.5 / 127.5)
    assert iq[1].imag == pytest.approx(0.5 / 127.5)


def test_bin_frequencies():
    f = bin_frequencies_hz(100e6, 1e6, 4)
    assert list(f) == [99.5e6, 99.75e6, 100e6, 100.25e6]


def test_frame_round_trip():
    db = np.array([-120.004, -50.5, 0.0, 3.21, -500.0], dtype=np.float32)
    frame = encode_frame(db, seq=7, center_freq_hz=137.9e6, sample_rate_hz=1.024e6, timestamp_s=1234.5, fft_size=4)
    assert len(frame) == FRAME_HEADER.size + 2 * len(db)
    out = decode_frame(frame)
    assert out["seq"] == 7
    assert out["center_freq_hz"] == 137.9e6
    assert out["sample_rate_hz"] == 1.024e6
    assert out["timestamp_s"] == 1234.5
    assert out["fft_size"] == 4
    np.testing.assert_allclose(out["db"], [-120.0, -50.5, 0.0, 3.21, -200.0], atol=0.006)
