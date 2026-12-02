"""Satellite passes over the station: SGP4, the observer's sky, AOS and LOS.

Same model as the sattrack web app: TEME positions rotated by GMST (IAU-82)
into Earth-fixed axes, geometric elevation (no refraction) over a WGS84
observer. AOS and LOS are the horizon crossings (0 degrees).
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
from sgp4.api import Satrec

WGS84_A_KM = 6378.137
WGS84_E2 = 6.69437999014e-3
SCAN_STEP_S = 20.0
CROSSING_TOLERANCE_S = 0.05
_UNIX_EPOCH_JD = 2440587.5


@dataclass(frozen=True)
class Observer:
    latitude_deg: float
    longitude_deg: float
    altitude_m: float = 0.0


@dataclass(frozen=True)
class Pass:
    """Times are Unix seconds."""

    aos: float
    los: float
    max_elevation_at: float
    max_elevation_deg: float
    aos_azimuth_deg: float
    los_azimuth_deg: float


class LookAngles:
    """Elevation and azimuth of one satellite from one observer."""

    def __init__(self, sat: Satrec, observer: Observer) -> None:
        self.sat = sat
        lat, lon = np.radians(observer.latitude_deg), np.radians(observer.longitude_deg)
        h = observer.altitude_m / 1000.0
        n = WGS84_A_KM / np.sqrt(1 - WGS84_E2 * np.sin(lat) ** 2)
        self._pos = np.array(
            [
                (n + h) * np.cos(lat) * np.cos(lon),
                (n + h) * np.cos(lat) * np.sin(lon),
                (n * (1 - WGS84_E2) + h) * np.sin(lat),
            ]
        )
        sl, cl, so, co = np.sin(lat), np.cos(lat), np.sin(lon), np.cos(lon)
        self._enu = np.array([[-so, co, 0], [-sl * co, -sl * so, cl], [cl * co, cl * so, sl]])

    def at(self, t: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """Elevation and azimuth in degrees at Unix times. NaN where SGP4 fails (decayed)."""
        t = np.atleast_1d(np.asarray(t, dtype=float))
        days = t / 86400.0
        jd = np.floor(days) + _UNIX_EPOCH_JD
        fr = days - np.floor(days)
        err, r, _v = self.sat.sgp4_array(jd, fr)
        d = (jd - 2451545.0) + fr
        c = d / 36525.0
        gmst_s = 67310.54841 + (876600.0 * 3600 + 8640184.812866) * c + 0.093104 * c**2 - 6.2e-6 * c**3
        g = np.radians((gmst_s % 86400.0) / 240.0)
        x = np.cos(g) * r[:, 0] + np.sin(g) * r[:, 1]
        y = -np.sin(g) * r[:, 0] + np.cos(g) * r[:, 1]
        enu = (np.stack([x, y, r[:, 2]], axis=1) - self._pos) @ self._enu.T
        el = np.degrees(np.arctan2(enu[:, 2], np.hypot(enu[:, 0], enu[:, 1])))
        az = np.degrees(np.arctan2(enu[:, 0], enu[:, 1])) % 360.0
        bad = err != 0
        el[bad] = np.nan
        return el, az


def find_passes(sat: Satrec, observer: Observer, start: float, end: float) -> list[Pass]:
    """Passes with both AOS and LOS between ``start`` and ``end``, in time order.

    Scans on a grid aligned to absolute time, so overlapping searches refine
    to the same AOS. Objects that never cross the horizon in the window (a
    geostationary satellite) have no passes.
    """
    look = LookAngles(sat, observer)
    first = np.ceil(start / SCAN_STEP_S)
    t = np.arange(first, np.floor(end / SCAN_STEP_S) + 1) * SCAN_STEP_S
    if len(t) < 2:
        return []
    el, _ = look.at(t)
    up = el > 0  # NaN compares false: a decayed object is never up
    edges = np.flatnonzero(up[1:] != up[:-1])
    out: list[Pass] = []
    aos: float | None = None
    for i in edges:
        crossing = _bisect(look, t[i], t[i + 1], rising=bool(up[i + 1]))
        if up[i + 1]:
            aos = crossing
        elif aos is not None:
            out.append(_describe(look, aos, crossing))
            aos = None
    return out


def _bisect(look: LookAngles, lo: float, hi: float, *, rising: bool) -> float:
    while hi - lo > CROSSING_TOLERANCE_S:
        mid = (lo + hi) / 2
        if (look.at(mid)[0][0] > 0) == rising:
            hi = mid
        else:
            lo = mid
    return (lo + hi) / 2


def _describe(look: LookAngles, aos: float, los: float) -> Pass:
    # Elevation is unimodal over a pass: narrow a grid around its best sample.
    lo, hi = aos, los
    while hi - lo > 0.1:
        t = np.linspace(lo, hi, 21)
        i = int(np.nanargmax(look.at(t)[0]))
        lo, hi = t[max(0, i - 1)], t[min(20, i + 1)]
    peak = (lo + hi) / 2
    el, _ = look.at(peak)
    _, az = look.at(np.array([aos, los]))
    return Pass(aos, los, float(peak), float(el[0]), float(az[0]), float(az[1]))
