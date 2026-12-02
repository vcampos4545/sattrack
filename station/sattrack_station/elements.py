"""Orbital elements for the scheduled satellites, kept current from CelesTrak.

Elements are downloaded per NORAD id as OMM JSON (which has no 5-digit catalog
number limit), cached on disk, and refreshed in the background. CelesTrak
regenerates its data about every 2 hours and asks clients not to download the
same data more often; ``MIN_DOWNLOAD_S`` enforces that for every request that
reached CelesTrak, successful or not, and survives restarts because attempt
times are cached too. With no network the last cached elements stay in use.
"""

from __future__ import annotations

import json
import logging
import math
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from sgp4.api import WGS72, Satrec

from .recording import utc_iso
from .storage import read_json, write_json

log = logging.getLogger(__name__)

CELESTRAK_URL = "https://celestrak.org/NORAD/elements/gp.php?CATNR={norad_id}&FORMAT=json"
#: CelesTrak's minimum time between downloads of the same data.
MIN_DOWNLOAD_S = 2 * 3600.0
#: Elements older than this (since download) are refreshed.
REFRESH_AFTER_S = 6 * 3600.0
#: Wait after a request that never reached CelesTrak (no network).
OFFLINE_RETRY_S = 15 * 60.0
FETCH_TIMEOUT_S = 20.0
_EPOCH_1949 = datetime(1949, 12, 31, tzinfo=timezone.utc)
_NUMERIC = (
    "MEAN_MOTION",
    "ECCENTRICITY",
    "INCLINATION",
    "RA_OF_ASC_NODE",
    "ARG_OF_PERICENTER",
    "MEAN_ANOMALY",
    "BSTAR",
    "MEAN_MOTION_DOT",
    "MEAN_MOTION_DDOT",
)


class ElementsError(Exception):
    """CelesTrak answered, but not with usable elements."""


class OfflineError(Exception):
    """CelesTrak could not be reached."""


def parse_epoch(text: str) -> datetime:
    t = datetime.fromisoformat(text.replace("Z", "+00:00"))
    return t.replace(tzinfo=timezone.utc) if t.tzinfo is None else t.astimezone(timezone.utc)


def validate_omm(omm: Any, norad_id: int) -> dict[str, Any]:
    """The fields used, with numbers as floats. Raises ElementsError."""
    if not isinstance(omm, dict):
        raise ElementsError("CelesTrak returned unexpected data")
    try:
        if int(omm["NORAD_CAT_ID"]) != norad_id:
            raise ElementsError(f"CelesTrak returned object {omm['NORAD_CAT_ID']} instead of {norad_id}")
        out: dict[str, Any] = {k: float(omm[k]) for k in _NUMERIC}
        out["NORAD_CAT_ID"] = norad_id
        out["OBJECT_NAME"] = str(omm.get("OBJECT_NAME") or f"NORAD {norad_id}")
        out["EPOCH"] = str(omm["EPOCH"])
        parse_epoch(out["EPOCH"])
    except (KeyError, TypeError, ValueError) as exc:
        raise ElementsError(f"CelesTrak returned malformed elements ({exc})") from None
    if not all(math.isfinite(out[k]) for k in _NUMERIC):
        raise ElementsError("CelesTrak returned malformed elements")
    satrec_from_omm(out)
    return out


def satrec_from_omm(omm: dict[str, Any]) -> Satrec:
    sat = Satrec()
    rev_day = 2 * math.pi / 1440.0  # rev/day to rad/min
    sat.sgp4init(
        WGS72,
        "i",
        0,  # the catalog number does not affect propagation and may not fit the TLE field
        (parse_epoch(omm["EPOCH"]) - _EPOCH_1949).total_seconds() / 86400.0,
        omm["BSTAR"],
        omm["MEAN_MOTION_DOT"] * rev_day / 1440.0,
        omm["MEAN_MOTION_DDOT"] * rev_day / 1440.0**2,
        omm["ECCENTRICITY"],
        math.radians(omm["ARG_OF_PERICENTER"]),
        math.radians(omm["INCLINATION"]),
        math.radians(omm["MEAN_ANOMALY"]),
        omm["MEAN_MOTION"] * rev_day,
        math.radians(omm["RA_OF_ASC_NODE"]),
    )
    if sat.error:
        raise ElementsError(f"unusable elements (SGP4 error {sat.error})")
    return sat


def fetch_celestrak(norad_id: int) -> Any:
    """One download. Raises OfflineError if CelesTrak was not reached, else ElementsError."""
    req = urllib.request.Request(CELESTRAK_URL.format(norad_id=norad_id), headers={"User-Agent": "sdr-station/1"})
    try:
        with urllib.request.urlopen(req, timeout=FETCH_TIMEOUT_S) as res:
            text = res.read(1024 * 1024).decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        hint = " (it may be rate limiting this address)" if exc.code == 403 else ""
        raise ElementsError(f"CelesTrak answered HTTP {exc.code}{hint}") from None
    except (urllib.error.URLError, OSError) as exc:
        raise OfflineError(f"CelesTrak unreachable: {getattr(exc, 'reason', exc)}") from None
    if "no gp data found" in text.lower():
        raise ElementsError("CelesTrak has no elements for this NORAD id")
    try:
        data = json.loads(text)
    except ValueError:
        raise ElementsError("CelesTrak returned something that is not JSON") from None
    if not isinstance(data, list) or not data:
        raise ElementsError("CelesTrak has no elements for this NORAD id")
    return data[0]


@dataclass
class Entry:
    omm: dict[str, Any] | None = None
    #: When ``omm`` was downloaded, Unix seconds.
    fetched_at: float | None = None
    #: Last attempt that reached CelesTrak, and last attempt that did not.
    last_contact: float | None = None
    last_offline: float | None = None
    error: str | None = None

    def due_at(self, now: float) -> float:
        """Earliest time the next download is allowed and wanted."""

        def past(t: float | None) -> float | None:
            # A clock that was wrong (a Pi without RTC) must not block refreshes forever.
            return None if t is None or t > now + 86400 else t

        due = 0.0
        contact, offline, fetched = past(self.last_contact), past(self.last_offline), past(self.fetched_at)
        if contact is not None:
            due = max(due, contact + MIN_DOWNLOAD_S)
        if offline is not None:
            due = max(due, offline + OFFLINE_RETRY_S)
        if fetched is not None:
            due = max(due, fetched + (REFRESH_AFTER_S if self.error is None else MIN_DOWNLOAD_S))
        return due


class ElementsStore:
    def __init__(
        self,
        path: Path,
        *,
        fetch: Callable[[int], Any] = fetch_celestrak,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.path = Path(path)
        self._fetch = fetch
        self._clock = clock
        self._lock = threading.Lock()
        self._entries: dict[int, Entry] = {}
        self._satrecs: dict[int, tuple[str, Satrec]] = {}
        self._load()

    def _load(self) -> None:
        data = read_json(self.path)
        if not isinstance(data, dict):
            return
        for key, raw in data.items():
            try:
                norad_id = int(key)
                omm = raw.get("omm")
                times = [raw.get(k) for k in ("fetched_at", "last_contact", "last_offline")]
                if any(t is not None and not isinstance(t, (int, float)) for t in times):
                    raise ValueError("bad time")
                entry = Entry(validate_omm(omm, norad_id) if omm is not None else None, *times, raw.get("error"))
            except (ElementsError, AttributeError, TypeError, ValueError) as exc:
                log.warning("ignoring cached elements for %s: %s", key, exc)
                continue
            self._entries[norad_id] = entry

    def _save(self) -> None:
        with self._lock:
            data = {str(k): vars(e).copy() for k, e in self._entries.items()}
        write_json(self.path, data)

    def satrec(self, norad_id: int) -> tuple[str, Satrec] | None:
        """Cached propagator and its epoch, or None without elements."""
        with self._lock:
            e = self._entries.get(norad_id)
            if e is None or e.omm is None:
                return None
            cached = self._satrecs.get(norad_id)
            if cached is None or cached[0] != e.omm["EPOCH"]:
                cached = (e.omm["EPOCH"], satrec_from_omm(e.omm))
                self._satrecs[norad_id] = cached
            return cached

    def name(self, norad_id: int) -> str | None:
        with self._lock:
            e = self._entries.get(norad_id)
            return e.omm["OBJECT_NAME"] if e and e.omm else None

    def info(self, norad_id: int) -> dict[str, Any] | None:
        with self._lock:
            e = self._entries.get(norad_id)
            if e is None:
                return None
            iso = lambda t: None if t is None else utc_iso(datetime.fromtimestamp(t, timezone.utc))  # noqa: E731
            return {
                "epoch": utc_iso(parse_epoch(e.omm["EPOCH"])) if e.omm else None,
                "fetched_at": iso(e.fetched_at),
                "error": e.error,
            }

    def due(self, norad_id: int) -> bool:
        now = self._clock()
        with self._lock:
            e = self._entries.get(norad_id)
            return e is None or now >= e.due_at(now)

    def refresh(self, norad_id: int) -> bool:
        """Download if the rules allow it now. True if anything changed (elements or error)."""
        if not self.due(norad_id):
            return False
        omm, error, offline = None, None, False
        try:
            omm = validate_omm(self._fetch(norad_id), norad_id)
        except OfflineError as exc:
            error, offline = str(exc), True
        except ElementsError as exc:
            error = str(exc)
        except Exception as exc:
            log.exception("fetching elements failed")
            error = f"could not fetch elements: {exc}"
        now = self._clock()
        with self._lock:
            e = self._entries.setdefault(norad_id, Entry())
            if offline:
                e.last_offline = now
            else:
                e.last_contact = now
            e.error = error
            if omm is not None:
                e.omm, e.fetched_at = omm, now
        if error:
            log.warning("elements for %d: %s", norad_id, error)
        else:
            log.info("elements for %d updated, epoch %s", norad_id, omm["EPOCH"])
        try:
            self._save()
        except OSError:
            log.exception("could not save the elements cache")
        return True
