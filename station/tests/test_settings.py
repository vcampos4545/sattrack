import pytest

from sattrack_station.settings import SettingsError, StationSettings, apply_patch, is_valid_rate, nearest_gain

GAINS = [0.0, 9.0, 33.8, 49.6]


def patch(p, current=None, recording=False):
    return apply_patch(current or StationSettings(), p, gains_db=GAINS, recording=recording)


def test_valid_patch_applies_and_snaps_gain():
    s = patch({"center_freq_hz": 137.1e6, "gain_db": 30, "fft_size": 4096})
    assert s.center_freq_hz == 137_100_000
    assert s.gain_db == 33.8
    assert s.fft_size == 4096


@pytest.mark.parametrize(
    "p, field",
    [
        ({"center_freq_hz": 10e6}, "center_freq_hz"),
        ({"center_freq_hz": "137.9"}, "center_freq_hz"),
        ({"sample_rate_hz": 500_000}, "sample_rate_hz"),
        ({"sample_rate_hz": 3_300_000}, "sample_rate_hz"),
        ({"gain_mode": "fast"}, "gain_mode"),
        ({"ppm": 1.5}, "ppm"),
        ({"ppm": 500}, "ppm"),
        ({"bias_tee": 1}, "bias_tee"),
        ({"fft_size": 3000}, "fft_size"),
        ({"fft_size": True}, "fft_size"),
        ({"frame_rate_hz": 60}, "frame_rate_hz"),
        ({"averaging": 0}, "averaging"),
        ({"bogus": 1}, "bogus"),
        ({"center_freq_hz": float("nan")}, "center_freq_hz"),
    ],
)
def test_invalid_fields_are_rejected(p, field):
    with pytest.raises(SettingsError) as err:
        patch(p)
    assert err.value.field == field


def test_invalid_field_rejects_whole_patch():
    current = StationSettings()
    with pytest.raises(SettingsError):
        patch({"center_freq_hz": 137.1e6, "fft_size": 3}, current)
    assert current.center_freq_hz == 137_900_000


def test_rate_is_locked_while_recording():
    with pytest.raises(SettingsError):
        patch({"sample_rate_hz": 2_048_000}, recording=True)
    # Same rate, or other fields, are fine.
    assert patch({"sample_rate_hz": 1_024_000, "center_freq_hz": 137.5e6}, recording=True).center_freq_hz == 137_500_000


def test_rate_ranges():
    assert is_valid_rate(250_000) and is_valid_rate(2_400_000)
    assert not is_valid_rate(225_000) and not is_valid_rate(900_000)


def test_nearest_gain():
    assert nearest_gain(40, GAINS) == 33.8
    assert nearest_gain(45, GAINS) == 49.6
    assert nearest_gain(12, []) == 12


def test_mode_change_resets_bandwidth_unless_given():
    s = patch({"demod_mode": "wfm"})
    assert s.demod_bandwidth_hz == 180_000
    assert patch({"demod_mode": "nfm"}, s).demod_bandwidth_hz == 12_500
    assert patch({"demod_mode": "nfm", "demod_bandwidth_hz": 36_000}, s).demod_bandwidth_hz == 36_000
    assert patch({"demod_mode": "wfm"}, patch({"demod_bandwidth_hz": 150_000}, s)).demod_bandwidth_hz == 150_000


@pytest.mark.parametrize(
    "p, field",
    [
        ({"demod_mode": "am"}, "demod_mode"),
        ({"demod_bandwidth_hz": 180_000}, "demod_bandwidth_hz"),  # too wide for NFM
        ({"demod_mode": "wfm", "demod_bandwidth_hz": 10_000}, "demod_bandwidth_hz"),
        ({"vfo_freq_hz": 139e6}, "vfo_freq_hz"),
        ({"vfo_freq_hz": 137.9e6 + 510_000}, "vfo_freq_hz"),  # the filter sticks out of the band
        ({"vfo_freq_hz": None}, "vfo_freq_hz"),
        ({"squelch_db": 5}, "squelch_db"),
        ({"squelch_db": "off"}, "squelch_db"),
    ],
)
def test_invalid_demod_settings_are_rejected(p, field):
    with pytest.raises(SettingsError) as err:
        patch(p)
    assert err.value.field == field


def test_vfo_stays_put_while_it_fits_and_follows_otherwise():
    s = patch({"vfo_freq_hz": 137.62e6})
    assert patch({"center_freq_hz": 137.8e6}, s).vfo_freq_hz == 137_620_000
    # Retuned away altogether: back to the center.
    assert patch({"center_freq_hz": 100e6}, s).vfo_freq_hz == 100_000_000
    # A wider filter pushes it in from the edge.
    edge = patch({"vfo_freq_hz": 137.9e6 + 500_000})
    assert patch({"demod_mode": "wfm"}, edge).vfo_freq_hz == 137_900_000 + (1_024_000 - 180_000) // 2
    # A lower sample rate that leaves it outside: back to the center.
    assert patch({"sample_rate_hz": 250_000}, edge).vfo_freq_hz == 137_900_000
    assert patch({"squelch_db": -60}).squelch_db == -60
    assert patch({"squelch_db": None}, patch({"squelch_db": -60})).squelch_db is None
