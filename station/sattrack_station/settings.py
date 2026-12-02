"""Shared station settings, their limits, and validation of client patches.

Every connected client sees and edits one set of settings. A patch from a
client is validated as a whole: if any field is invalid nothing changes.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass, replace
from typing import Any

# RTL2832U sample rates that work: 225001-300000 and 900001-3200000 S/s.
# Above about 2.56 Msps many dongles drop samples over USB.
RATE_RANGES_HZ = ((225_001, 300_000), (900_001, 3_200_000))
SAMPLE_RATES_HZ = [
    250_000,
    1_024_000,
    1_200_000,
    1_536_000,
    1_800_000,
    1_920_000,
    2_048_000,
    2_400_000,
    2_560_000,
    2_880_000,
    3_200_000,
]
# R820T/R828D tuning range. E4000 differs; the device reports failures.
FREQ_RANGE_HZ = (24_000_000, 1_766_000_000)
PPM_RANGE = (-200, 200)
FFT_SIZES = [256, 512, 1024, 2048, 4096, 8192, 16384]
FRAME_RATE_RANGE_HZ = (1.0, 30.0)
AVERAGING_RANGE = (1, 32)
GAIN_MODES = ("manual", "auto")
AUDIO_RATE_HZ = 48_000
SQUELCH_RANGE_DB = (-120.0, 0.0)


@dataclass(frozen=True)
class DemodMode:
    label: str
    default_bandwidth_hz: int
    bandwidth_range_hz: tuple[int, int]
    deemphasis: bool


# The widest filter must fit the lowest sample rate (225001 S/s).
DEMOD_MODES = {
    # 180 kHz is Carson's rule for mono broadcast: 2 x (75 kHz deviation + 15 kHz audio).
    "wfm": DemodMode("Wideband FM (broadcast)", 180_000, (60_000, 220_000), True),
    "nfm": DemodMode("Narrowband FM", 12_500, (3_000, 60_000), False),
}


class SettingsError(ValueError):
    """A patch field is invalid. ``field`` names it for the client."""

    def __init__(self, field: str, message: str) -> None:
        super().__init__(f"{field}: {message}")
        self.field = field
        self.message = message


@dataclass(frozen=True)
class StationSettings:
    center_freq_hz: int = 137_900_000
    sample_rate_hz: int = 1_024_000
    gain_mode: str = "manual"
    #: Requested manual gain. Snapped to the nearest value the tuner supports.
    gain_db: float = 33.8
    ppm: int = 0
    bias_tee: bool = False
    fft_size: int = 2048
    frame_rate_hz: float = 15.0
    #: FFTs averaged (mean power) into each spectrum frame.
    averaging: int = 4
    #: FM listening frequency (VFO), absolute. Always inside the received band.
    vfo_freq_hz: int = 137_900_000
    demod_mode: str = "nfm"
    demod_bandwidth_hz: int = DEMOD_MODES["nfm"].default_bandwidth_hz
    #: Channel level that opens the squelch, dBFS. None: always open.
    squelch_db: float | None = None

    def to_json(self) -> dict[str, Any]:
        return asdict(self)


def is_valid_rate(hz: int) -> bool:
    return any(lo <= hz <= hi for lo, hi in RATE_RANGES_HZ)


def nearest_gain(requested_db: float, gains_db: list[float]) -> float:
    if not gains_db:
        return float(requested_db)
    return min(gains_db, key=lambda g: (abs(g - requested_db), g))


def _number(field: str, value: Any) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise SettingsError(field, "must be a number")
    if value != value or value in (float("inf"), float("-inf")):
        raise SettingsError(field, "must be finite")
    return float(value)


def apply_patch(
    current: StationSettings,
    patch: dict[str, Any],
    *,
    gains_db: list[float],
    recording: bool,
) -> StationSettings:
    """Validate ``patch`` against ``current`` and return the new settings.

    Unknown fields are rejected so a typo never silently does nothing. The
    sample rate cannot change while recording: a file has one rate.
    """
    if not isinstance(patch, dict) or not patch:
        raise SettingsError("params", "must be a non-empty object")
    known = set(StationSettings.__dataclass_fields__)
    changes: dict[str, Any] = {}
    for field, value in patch.items():
        if field not in known:
            raise SettingsError(field, "unknown setting")
        if field == "center_freq_hz":
            hz = round(_number(field, value))
            lo, hi = FREQ_RANGE_HZ
            if not lo <= hz <= hi:
                raise SettingsError(field, f"must be {lo / 1e6:g} to {hi / 1e6:g} MHz")
            changes[field] = hz
        elif field == "sample_rate_hz":
            hz = round(_number(field, value))
            if not is_valid_rate(hz):
                raise SettingsError(field, "RTL-SDR rates are 225001-300000 or 900001-3200000 S/s")
            if recording and hz != current.sample_rate_hz:
                raise SettingsError(field, "cannot change the sample rate while recording")
            changes[field] = hz
        elif field == "gain_mode":
            if value not in GAIN_MODES:
                raise SettingsError(field, "must be 'manual' or 'auto'")
            changes[field] = value
        elif field == "gain_db":
            db = _number(field, value)
            if not 0 <= db <= 60:
                raise SettingsError(field, "must be 0 to 60 dB")
            changes[field] = nearest_gain(db, gains_db)
        elif field == "ppm":
            v = _number(field, value)
            if v != int(v) or not PPM_RANGE[0] <= v <= PPM_RANGE[1]:
                raise SettingsError(field, f"must be an integer {PPM_RANGE[0]} to {PPM_RANGE[1]}")
            changes[field] = int(v)
        elif field == "bias_tee":
            if not isinstance(value, bool):
                raise SettingsError(field, "must be true or false")
            changes[field] = value
        elif field == "fft_size":
            if isinstance(value, bool) or value not in FFT_SIZES:
                raise SettingsError(field, f"must be one of {FFT_SIZES}")
            changes[field] = int(value)
        elif field == "frame_rate_hz":
            v = _number(field, value)
            lo, hi = FRAME_RATE_RANGE_HZ
            if not lo <= v <= hi:
                raise SettingsError(field, f"must be {lo:g} to {hi:g} Hz")
            changes[field] = v
        elif field == "averaging":
            v = _number(field, value)
            lo, hi = AVERAGING_RANGE
            if v != int(v) or not lo <= v <= hi:
                raise SettingsError(field, f"must be an integer {lo} to {hi}")
            changes[field] = int(v)
        elif field == "vfo_freq_hz":
            changes[field] = round(_number(field, value))
        elif field == "demod_mode":
            if value not in DEMOD_MODES:
                raise SettingsError(field, f"must be one of {sorted(DEMOD_MODES)}")
            changes[field] = value
        elif field == "demod_bandwidth_hz":
            changes[field] = round(_number(field, value))
        elif field == "squelch_db":
            lo, hi = SQUELCH_RANGE_DB
            if value is not None and not lo <= _number(field, value) <= hi:
                raise SettingsError(field, f"must be {lo:g} to {hi:g} dBFS, or null for off")
            changes[field] = None if value is None else float(value)
    return _fit_vfo(replace(current, **changes), changes, current)


def _fit_vfo(new: StationSettings, changes: dict[str, Any], old: StationSettings) -> StationSettings:
    """Settings that depend on each other: bandwidth on mode, VFO on the received band.

    A value the client asked for must fit. One it did not mention follows: a
    mode change resets the bandwidth to the mode's default, and a VFO the new
    band or filter no longer holds moves to the nearest place it fits, or to
    the center if a retune left it outside the band altogether.
    """
    mode = DEMOD_MODES[new.demod_mode]
    if "demod_bandwidth_hz" not in changes and new.demod_mode != old.demod_mode:
        new = replace(new, demod_bandwidth_hz=mode.default_bandwidth_hz)
    lo, hi = mode.bandwidth_range_hz
    if not lo <= new.demod_bandwidth_hz <= hi:
        raise SettingsError("demod_bandwidth_hz", f"must be {lo / 1e3:g} to {hi / 1e3:g} kHz in {new.demod_mode.upper()}")
    offset = new.vfo_freq_hz - new.center_freq_hz
    room = (new.sample_rate_hz - new.demod_bandwidth_hz) // 2
    if abs(offset) <= room:
        return new
    if "vfo_freq_hz" in changes:
        raise SettingsError("vfo_freq_hz", "the filter must lie inside the received band")
    if abs(offset) > new.sample_rate_hz / 2:
        return replace(new, vfo_freq_hz=new.center_freq_hz)
    return replace(new, vfo_freq_hz=new.center_freq_hz + max(-room, min(room, offset)))


def capabilities() -> dict[str, Any]:
    """Static limits sent to clients in ``hello``. Device gains come with device info."""
    return {
        "sample_rates_hz": SAMPLE_RATES_HZ,
        "sample_rate_ranges_hz": [list(r) for r in RATE_RANGES_HZ],
        "freq_range_hz": list(FREQ_RANGE_HZ),
        "ppm_range": list(PPM_RANGE),
        "fft_sizes": FFT_SIZES,
        "frame_rate_range_hz": list(FRAME_RATE_RANGE_HZ),
        "averaging_range": list(AVERAGING_RANGE),
        "gain_modes": list(GAIN_MODES),
        "audio": {
            "sample_rate_hz": AUDIO_RATE_HZ,
            "encoding": "s16le",
            "channels": 1,
            "squelch_range_db": list(SQUELCH_RANGE_DB),
            "modes": [
                {
                    "id": mode_id,
                    "label": m.label,
                    "default_bandwidth_hz": m.default_bandwidth_hz,
                    "bandwidth_range_hz": list(m.bandwidth_range_hz),
                }
                for mode_id, m in DEMOD_MODES.items()
            ],
        },
    }
