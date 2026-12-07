"""Automatic recording schedule: configuration, its validation, and planning.

Everything here is pure (no threads, no clock): ``autorecord.py`` runs it.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass, field, fields, replace
from datetime import datetime, timezone
from typing import Any, Callable

from .decode import default_pipeline, is_pipeline_id
from .passes import Observer, Pass
from .recording import FORMATS, utc_iso
from .settings import FREQ_RANGE_HZ, GAIN_MODES, SettingsError, is_valid_rate

MAX_SATELLITES = 50
MARGIN_RANGE_S = (0, 300)
PRIORITY_RANGE = (0, 100)
#: Overlap up to this long, and this part of the shorter pass, only shortens the lower ranked one.
MAX_TRIM_S = 60.0
MAX_TRIM_PART = 0.1
#: What happens to a manual recording that is running at AOS.
WHEN_RECORDING = ("wait", "take_over")
PASS_ACTIONS = ("auto", "skip", "take_over")
#: Schedule-wide settings a client may change.
SCHEDULE_SETTINGS = ("enabled", "observer", "lead_s", "trail_s", "when_recording", "decode_after_pass", "delete_raw_after_decode")


@dataclass(frozen=True)
class SatelliteConfig:
    norad_id: int
    name: str
    enabled: bool = True
    #: Higher wins when passes overlap.
    priority: int = 50
    center_freq_hz: int = 137_900_000
    sample_rate_hz: int = 1_024_000
    format: str = "cu8"
    gain_mode: str = "manual"
    gain_db: float = 33.8
    bias_tee: bool = False
    #: Passes that peak lower are not recorded.
    min_elevation_deg: float = 10.0
    #: SatDump pipeline its recordings are decoded with on the Pi; None: not decoded.
    decode_pipeline: str | None = None


@dataclass(frozen=True)
class StationLocation:
    latitude_deg: float
    longitude_deg: float
    altitude_m: float = 0.0
    label: str = ""

    def observer(self) -> Observer:
        return Observer(self.latitude_deg, self.longitude_deg, self.altitude_m)


@dataclass(frozen=True)
class Override:
    """What the user decided for one pass, matched by satellite and overlapping time."""

    norad_id: int
    aos: float
    los: float
    action: str
    reason: str = "skipped by user"


@dataclass(frozen=True)
class ScheduleConfig:
    enabled: bool = False
    observer: StationLocation | None = None
    lead_s: float = 10.0
    trail_s: float = 10.0
    when_recording: str = "wait"
    #: Decode each recorded pass with SatDump on the Pi (satellites with a pipeline).
    decode_after_pass: bool = True
    #: After a successful decode, delete the raw IQ file (the sidecar and images stay).
    delete_raw_after_decode: bool = True
    satellites: tuple[SatelliteConfig, ...] = ()
    overrides: tuple[Override, ...] = ()

    def satellite(self, norad_id: int) -> SatelliteConfig | None:
        return next((s for s in self.satellites if s.norad_id == norad_id), None)

    def override(self, norad_id: int, aos: float, los: float) -> Override | None:
        return next((o for o in self.overrides if o.norad_id == norad_id and o.aos < los and aos < o.los), None)

    def with_override(self, o: Override) -> ScheduleConfig:
        kept = tuple(x for x in self.overrides if not (x.norad_id == o.norad_id and x.aos < o.los and o.aos < x.los))
        return replace(self, overrides=kept + ((o,) if o.action != "auto" else ()))


# --- validation --------------------------------------------------------------


def _num(field_: str, v: Any, lo: float, hi: float) -> float:
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not lo <= v <= hi:
        raise SettingsError(field_, f"must be a number from {lo:g} to {hi:g}")
    return float(v)


def _int(field_: str, v: Any, lo: int, hi: int) -> int:
    n = _num(field_, v, lo, hi)
    if n != int(n):
        raise SettingsError(field_, "must be a whole number")
    return int(n)


def _bool(field_: str, v: Any) -> bool:
    if not isinstance(v, bool):
        raise SettingsError(field_, "must be true or false")
    return v


def _text(field_: str, v: Any) -> str:
    if not isinstance(v, str) or len(v) > 100:
        raise SettingsError(field_, "must be text of at most 100 characters")
    return v.strip()


def _choice(field_: str, v: Any, options: Any) -> Any:
    if not isinstance(v, str) or v not in options:
        raise SettingsError(field_, f"must be one of {', '.join(options)}")
    return v


def _pipeline(field_: str, v: Any) -> str | None:
    if v is None or v == "":
        return None
    if not is_pipeline_id(v):
        raise SettingsError(field_, "must be a SatDump pipeline id such as meteor_m2-x_lrpt, or null")
    return v


def _rate(field_: str, v: Any) -> int:
    hz = _int(field_, v, 1, 10_000_000)
    if not is_valid_rate(hz):
        raise SettingsError(field_, "RTL-SDR rates are 225001-300000 or 900001-3200000 S/s")
    return hz


_SATELLITE_FIELDS: dict[str, Callable[[str, Any], Any]] = {
    "norad_id": lambda f, v: _int(f, v, 1, 999_999_999),
    "name": _text,
    "enabled": _bool,
    "priority": lambda f, v: _int(f, v, *PRIORITY_RANGE),
    "center_freq_hz": lambda f, v: round(_num(f, v, *FREQ_RANGE_HZ)),
    "sample_rate_hz": _rate,
    "format": lambda f, v: _choice(f, v, FORMATS),
    "gain_mode": lambda f, v: _choice(f, v, GAIN_MODES),
    "gain_db": lambda f, v: _num(f, v, 0, 60),
    "bias_tee": _bool,
    "min_elevation_deg": lambda f, v: _num(f, v, 0, 90),
    "decode_pipeline": _pipeline,
}


def _validated(raw: Any, rules: dict[str, Callable[[str, Any], Any]], what: str) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise SettingsError(what, "must be an object")
    for key in raw:
        if key not in rules:
            raise SettingsError(str(key), "unknown setting")
    return {k: rules[k](k, v) for k, v in raw.items()}


def parse_location(raw: Any) -> StationLocation | None:
    if raw is None:
        return None
    values = _validated(
        raw,
        {
            "latitude_deg": lambda f, v: _num(f, v, -90, 90),
            "longitude_deg": lambda f, v: _num(f, v, -180, 180),
            "altitude_m": lambda f, v: _num(f, v, -500, 50_000),
            "label": _text,
        },
        "observer",
    )
    for key in ("latitude_deg", "longitude_deg"):
        if key not in values:
            raise SettingsError(key, "is required")
    return StationLocation(**values)


def apply_schedule_patch(config: ScheduleConfig, patch: Any) -> ScheduleConfig:
    """The schedule-wide settings. Validated as a whole."""
    if not patch:
        raise SettingsError("params", "must be a non-empty object")
    return replace(
        config,
        **_validated(
            patch,
            {
                "enabled": _bool,
                "observer": lambda f, v: parse_location(v),
                "lead_s": lambda f, v: _num(f, v, *MARGIN_RANGE_S),
                "trail_s": lambda f, v: _num(f, v, *MARGIN_RANGE_S),
                "when_recording": lambda f, v: _choice(f, v, WHEN_RECORDING),
                "decode_after_pass": _bool,
                "delete_raw_after_decode": _bool,
            },
            "params",
        ),
    )


def upsert_satellite(config: ScheduleConfig, raw: Any) -> ScheduleConfig:
    """Add a satellite, or change some settings of one already scheduled."""
    values = _validated(raw, _SATELLITE_FIELDS, "satellite")
    if "norad_id" not in values:
        raise SettingsError("norad_id", "is required")
    current = config.satellite(values["norad_id"])
    if current is not None:
        new = replace(current, **values)
        return replace(config, satellites=tuple(new if s is current else s for s in config.satellites))
    if len(config.satellites) >= MAX_SATELLITES:
        raise SettingsError("satellites", f"at most {MAX_SATELLITES} satellites")
    if not values.get("name"):
        values["name"] = f"NORAD {values['norad_id']}"
    if "decode_pipeline" not in values:
        values["decode_pipeline"] = default_pipeline(values["name"])
    return replace(config, satellites=config.satellites + (SatelliteConfig(**values),))


def remove_satellite(config: ScheduleConfig, norad_id: int) -> ScheduleConfig:
    if config.satellite(norad_id) is None:
        raise SettingsError("norad_id", "is not in the schedule")
    return replace(config, satellites=tuple(s for s in config.satellites if s.norad_id != norad_id))


def config_to_json(config: ScheduleConfig) -> dict[str, Any]:
    return asdict(config)


def config_from_json(raw: Any) -> ScheduleConfig:
    """Stored configuration. Raises SettingsError or ValueError if it is not valid."""
    if not isinstance(raw, dict):
        raise ValueError("not an object")
    config = apply_schedule_patch(
        ScheduleConfig(), {k: raw[k] for k in SCHEDULE_SETTINGS if k in raw}
    )
    for sat in raw.get("satellites") or []:
        config = upsert_satellite(config, sat)
    overrides = []
    names = {f.name for f in fields(Override)}
    for o in raw.get("overrides") or []:
        if not isinstance(o, dict) or set(o) != names or o["action"] not in PASS_ACTIONS:
            raise ValueError("bad override")
        overrides.append(
            Override(int(o["norad_id"]), float(o["aos"]), float(o["los"]), str(o["action"]), str(o["reason"]))
        )
    return replace(config, overrides=tuple(overrides))


# --- planning ----------------------------------------------------------------


@dataclass
class PlannedPass:
    satellite: SatelliteConfig
    pass_: Pass
    #: When the recording starts and stops: AOS and LOS plus the margins.
    start: float
    stop: float
    #: "scheduled", "recording", "waiting" or "skipped".
    outcome: str = "scheduled"
    reason: str | None = None
    conflict_with: PlannedPass | None = field(default=None, repr=False)
    action: str = "auto"

    @property
    def key(self) -> tuple[int, float]:
        return (self.satellite.norad_id, self.pass_.aos)

    def same_pass(self, other: PlannedPass) -> bool:
        a, b = self.pass_, other.pass_
        return self.satellite.norad_id == other.satellite.norad_id and a.aos < b.los and b.aos < a.los

    def to_json(self) -> dict[str, Any]:
        p, other = self.pass_, self.conflict_with
        return {
            "norad_id": self.satellite.norad_id,
            "name": self.satellite.name,
            "aos": iso(p.aos),
            "los": iso(p.los),
            "start": iso(self.start),
            "stop": iso(self.stop),
            "max_elevation_at": iso(p.max_elevation_at),
            "max_elevation_deg": round(p.max_elevation_deg, 1),
            "aos_azimuth_deg": round(p.aos_azimuth_deg, 1),
            "los_azimuth_deg": round(p.los_azimuth_deg, 1),
            "outcome": self.outcome,
            "reason": self.reason,
            "conflict_with": other
            and {"norad_id": other.satellite.norad_id, "name": other.satellite.name, "aos": iso(other.pass_.aos)},
            "action": self.action,
        }


def iso(t: float) -> str:
    return utc_iso(datetime.fromtimestamp(t, timezone.utc))


def _overlap_s(a: PlannedPass, b: PlannedPass) -> float:
    return min(a.pass_.los, b.pass_.los) - max(a.pass_.aos, b.pass_.aos)


def _conflict(a: PlannedPass, b: PlannedPass) -> bool:
    shorter = min(a.pass_.los - a.pass_.aos, b.pass_.los - b.pass_.aos)
    return _overlap_s(a, b) > min(MAX_TRIM_S, MAX_TRIM_PART * shorter)


def _rank(i: PlannedPass) -> tuple[float, ...]:
    """Lower wins."""
    return (-i.satellite.priority, -i.pass_.max_elevation_deg, i.pass_.aos, i.satellite.norad_id)


def _fit(before: PlannedPass, after: PlannedPass) -> None:
    """Make two recordings in a row not overlap: first at the cost of margins, then of the lower ranked pass."""
    if before.stop <= after.start:
        return
    over = _overlap_s(before, after)
    if over <= 0:
        before.stop = max(before.pass_.los, min(before.stop, after.start))
        after.start = max(after.start, before.stop)
    elif _rank(before) < _rank(after):
        before.stop = after.start = before.pass_.los
        after.reason = f"starts {over:.0f} s late, after {before.satellite.name}"
    else:
        before.stop = after.start = after.pass_.aos
        before.reason = f"ends {over:.0f} s early for {after.satellite.name}"


def plan(
    config: ScheduleConfig,
    passes: dict[int, list[Pass]],
    running: PlannedPass | None = None,
) -> list[PlannedPass]:
    """Every pass of the enabled satellites in time order, with what will happen to it.

    Overlapping passes: the higher priority records; on a tie the one that
    peaks higher, then the earlier one. ``running`` is being recorded now and
    is never displaced. Only AOS to LOS counts as overlap: margins are
    shortened instead. A few seconds of overlap at the horizon, where there is
    no usable signal, shorten the lower ranked pass instead of costing it.
    """
    everything: list[PlannedPass] = []
    contenders: list[PlannedPass] = []
    for sat in config.satellites:
        if not sat.enabled:
            continue
        for p in passes.get(sat.norad_id, []):
            item = PlannedPass(sat, p, p.aos - config.lead_s, p.los + config.trail_s)
            if running is not None and item.same_pass(running):
                continue
            everything.append(item)
            o = config.override(sat.norad_id, p.aos, p.los)
            if o is not None:
                item.action = o.action
            if o is not None and o.action == "skip":
                item.outcome, item.reason = "skipped", o.reason
            elif p.max_elevation_deg < sat.min_elevation_deg:
                item.outcome = "skipped"
                item.reason = f"peaks at {p.max_elevation_deg:.1f}°, below the minimum of {sat.min_elevation_deg:g}°"
            else:
                contenders.append(item)
    accepted: list[PlannedPass] = []
    if running is not None:
        running.stop = running.pass_.los + config.trail_s
        everything.append(running)
        accepted.append(running)
    contenders.sort(key=_rank)
    for item in contenders:
        rival = next((a for a in accepted if _conflict(a, item)), None)
        if rival is None:
            accepted.append(item)
            continue
        item.outcome, item.conflict_with = "skipped", rival
        if rival is running:
            why = "already recording"
        elif rival.satellite.priority != item.satellite.priority:
            why = f"priority {rival.satellite.priority} over {item.satellite.priority}"
        else:
            why = f"peaks at {rival.pass_.max_elevation_deg:.1f}° over {item.pass_.max_elevation_deg:.1f}°"
        item.reason = f"overlaps {rival.satellite.name} ({why})"
    accepted.sort(key=lambda i: i.pass_.aos)
    for before, after in zip(accepted, accepted[1:]):
        _fit(before, after)
    everything.sort(key=lambda i: (i.pass_.aos, i.satellite.norad_id))
    return everything
