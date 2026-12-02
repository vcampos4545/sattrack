import numpy as np
import pytest

from sattrack_station.demod import (
    AUDIO_RATE_HZ,
    Channelizer,
    FmDemodulator,
    decode_audio_frame,
    encode_audio_frame,
)
from sattrack_station.settings import DEMOD_MODES, SAMPLE_RATES_HZ, StationSettings
from sattrack_station.sources import SimulatedSource


def fm_cu8(rate, seconds, *, offset=0.0, tone=1000.0, deviation=3000.0, amp=0.4, noise=0.01, extra=()):
    """Synthetic FM as the dongle would deliver it. ``extra``: (offset_hz, amplitude) carriers."""
    n = int(rate * seconds)
    t = np.arange(n) / rate
    x = amp * np.exp(1j * (2 * np.pi * offset * t + deviation / tone * np.sin(2 * np.pi * tone * t)))
    for off, a in extra:
        x = x + a * np.exp(2j * np.pi * off * t)
    rng = np.random.default_rng(1)
    x = x + noise * (rng.standard_normal(n) + 1j * rng.standard_normal(n))
    out = np.empty(2 * n)
    out[0::2], out[1::2] = x.real, x.imag
    return np.clip(np.round(out * 127.5 + 127.5), 0, 255).astype(np.uint8)


def run(demod, raw, block=65536):
    parts, levels = [], []
    for i in range(0, len(raw), block * 2):
        audio, level = demod.process(raw[i : i + block * 2])
        parts.append(audio)
        if level is not None:
            levels.append(level)
    return np.concatenate(parts), levels


def tone_stats(audio, tone):
    """Frequency and amplitude of the strongest tone after settling, and its ratio to everything else in dB."""
    a = audio[AUDIO_RATE_HZ // 5 :]
    a = a[: len(a) // 4800 * 4800]
    w = np.hanning(len(a))
    spec = np.fft.rfft(a * w)
    power = np.abs(spec) ** 2
    freqs = np.fft.rfftfreq(len(a), 1 / AUDIO_RATE_HZ)
    peak = int(np.argmax(power))
    near = np.abs(freqs - freqs[peak]) < 25
    amplitude = 2 * np.abs(spec[peak]) / w.sum()
    return freqs[peak], amplitude, 10 * np.log10(power[near].sum() / power[~near].sum())


@pytest.mark.parametrize("rate", SAMPLE_RATES_HZ)
def test_nfm_recovers_the_tone_at_every_rate(rate):
    demod = FmDemodulator(rate, "nfm", 12_500, 50_000)
    audio, _ = run(demod, fm_cu8(rate, 0.8, offset=50_000, tone=1000, deviation=3000))
    freq, amp, snr = tone_stats(audio, 1000)
    assert freq == pytest.approx(1000, abs=3)
    # Full scale is half the bandwidth: 3 kHz of 6.25 kHz.
    assert amp == pytest.approx(3000 / 6250, rel=0.05)
    assert snr > 30


@pytest.mark.parametrize("rate", [250_000, 1_024_000, 1_800_000, 2_400_000])
def test_wfm_recovers_the_tone(rate):
    offset = 0 if rate == 250_000 else -200_000
    demod = FmDemodulator(rate, "wfm", 180_000, offset)
    audio, _ = run(demod, fm_cu8(rate, 0.8, offset=offset, tone=400, deviation=60_000))
    freq, amp, snr = tone_stats(audio, 400)
    assert freq == pytest.approx(400, abs=3)
    assert amp == pytest.approx(60_000 / 90_000, rel=0.05)
    assert snr > 35


def test_wfm_deemphasis_and_nfm_flat():
    def amplitude(mode, bandwidth, tone, deviation):
        audio, _ = run(FmDemodulator(1_024_000, mode, bandwidth), fm_cu8(1_024_000, 0.8, tone=tone, deviation=deviation))
        return tone_stats(audio, tone)[1]

    ratio = amplitude("wfm", 180_000, 5000, 40_000) / amplitude("wfm", 180_000, 300, 40_000)
    # 75 us: 1 / sqrt(1 + (2 pi 5000 x 75e-6)^2) = 0.39
    assert ratio == pytest.approx(0.39, abs=0.04)
    # APT's 2.4 kHz subcarrier is not attenuated.
    ratio = amplitude("nfm", 36_000, 2400, 12_000) / amplitude("nfm", 36_000, 300, 12_000)
    assert ratio == pytest.approx(1.0, abs=0.03)


def test_audio_length_matches_real_time():
    rate = 1_024_000
    audio, _ = run(FmDemodulator(rate, "wfm", 180_000), fm_cu8(rate, 2.0), block=32768)
    assert len(audio) == pytest.approx(2.0 * AUDIO_RATE_HZ, abs=AUDIO_RATE_HZ * 0.03)


def test_block_size_does_not_change_the_audio():
    raw = fm_cu8(1_024_000, 0.3, offset=30_000)

    def channel_and_resample(block):
        return run(FmDemodulator(1_024_000, "nfm", 12_500, 30_000), raw, block)[0]

    a, b = channel_and_resample(65536), channel_and_resample(4096)
    n = min(len(a), len(b))
    assert n > 0.25 * AUDIO_RATE_HZ
    # Only the DC tracker depends on block boundaries, and it moves slowly.
    np.testing.assert_allclose(a[4800:n], b[4800:n], atol=0.02)


def test_channelizer_is_continuous_across_windows():
    rate, offset = 1_024_000, 123_456.0
    ch = Channelizer(rate, 12_500, 48_000)
    ch.set_offset(offset)
    n = rate // 2
    y = ch.process(np.exp(2j * np.pi * offset * np.arange(n) / rate).astype(np.complex64))[200:]
    assert np.abs(y) == pytest.approx(1.0, abs=0.01)
    step = np.angle(y[1:] * np.conj(y[:-1]))
    assert np.ptp(step) < 1e-3  # no phase jump where windows meet
    # The rest is the rounding of the shift to an FFT bin, far inside the filter.
    assert abs(step.mean() * ch.out_rate_hz / (2 * np.pi)) < 250


def test_neighbours_are_rejected():
    # A carrier 25 dB stronger, 25 kHz away, outside the 12.5 kHz filter.
    raw = fm_cu8(1_024_000, 0.8, amp=0.04, deviation=3000, extra=[(25_000, 0.7)], noise=0.002)
    audio, levels = run(FmDemodulator(1_024_000, "nfm", 12_500), raw)
    freq, _, snr = tone_stats(audio, 1000)
    assert freq == pytest.approx(1000, abs=3) and snr > 15
    assert levels[-1] == pytest.approx(20 * np.log10(0.04), abs=1)


def test_tuning_error_leaves_no_dc():
    audio, _ = run(FmDemodulator(1_024_000, "nfm", 12_500), fm_cu8(1_024_000, 3.0, offset=1500, deviation=1000))
    assert abs(float(np.mean(audio[-AUDIO_RATE_HZ // 2 :]))) < 0.005


def test_squelch_opens_and_closes_without_clicks():
    demod = FmDemodulator(1_024_000, "nfm", 12_500)
    audio = np.ones(2400, dtype=np.float32)
    assert demod.squelch(audio, -60, -50) is None
    opened = demod.squelch(audio, -40, -50)
    assert opened[0] == 0 and opened[-1] == 1
    assert demod.squelch(audio, -51, -50) is audio  # inside the hysteresis
    closing = demod.squelch(audio, -53, -50)
    assert closing[0] > 0.9 and closing[-1] == 0
    assert demod.squelch(audio, -51, -50) is None
    assert demod.squelch(audio, -120, None) is not None


def test_audio_frame_round_trip():
    pcm = np.array([0, 0.5, -0.5, 2.0], dtype=np.float32)
    data = encode_audio_frame(pcm, count=4, seq=2**32 + 3, freq_hz=137.62e6, level_db=-42.5)
    assert len(data) == 32 + 8
    f = decode_audio_frame(data)
    assert f["seq"] == 3 and f["vfo_freq_hz"] == 137.62e6 and f["sample_rate_hz"] == 48_000 and not f["squelched"]
    assert f["level_db"] == pytest.approx(-42.5)
    np.testing.assert_allclose(f["audio"], [0, 0.5, -0.5, 1.0], atol=1e-4)
    silent = encode_audio_frame(None, count=960, seq=0, freq_hz=1, level_db=-80)
    assert len(silent) == 32
    assert decode_audio_frame(silent)["squelched"] and len(decode_audio_frame(silent)["audio"]) == 960


@pytest.mark.parametrize("freq, mode, tone, amp", [(137_750_000, "nfm", 1000, 3000 / 6250), (138_200_000, "wfm", 440, 50 / 90)])
def test_simulated_signals_demodulate(freq, mode, tone, amp):
    src = SimulatedSource(seed=2)
    s = StationSettings(center_freq_hz=137_900_000)
    src.apply(None, s)
    demod = FmDemodulator(s.sample_rate_hz, mode, DEMOD_MODES[mode].default_bandwidth_hz, freq - s.center_freq_hz)
    audio = np.concatenate([demod.process(src.generate(51200))[0] for _ in range(24)])
    got, level, snr = tone_stats(audio, tone)
    assert got == pytest.approx(tone, abs=3) and level == pytest.approx(amp, rel=0.1) and snr > 20
