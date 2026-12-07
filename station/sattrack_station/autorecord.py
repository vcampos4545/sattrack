"""Runs the automatic recording schedule on the station itself.

One thread ticks twice a second: it keeps the plan current, starts a pass's
recording at AOS (minus the lead margin) with that satellite's settings, and
stops it at LOS (plus the trail margin). A second thread keeps orbital
elements fresh, so a slow download never delays a recording.

Rules while the SDR is shared with people (see PROTOCOL.md, "Automatic
recording"):
- Manual tuning: the pass takes over at its start, the center frequency is
  locked until it ends, then the earlier settings come back. FM listening goes
  on: its frequency stays if the pass's band holds it, else moves to the
  center, and may be moved inside the band; it comes back too.
- Manual recording: the pass waits and records whatever is left when the
  manual recording ends, unless ``when_recording`` (or the pass itself) says
  ``take_over``.

When a pass's recording ends, each of its files is queued for decoding on the
Pi (``decode.py``) if the satellite has a SatDump pipeline and decoding is on.
"""

from __future__ import annotations

import logging
import threading
import time
from collections import deque
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Callable

from .decode import Decoder, default_pipeline
from .elements import ElementsStore
from .passes import Pass, find_passes
from .schedule import (
    PASS_ACTIONS,
    Override,
    PlannedPass,
    ScheduleConfig,
    apply_schedule_patch,
    config_from_json,
    config_to_json,
    iso,
    plan,
    remove_satellite,
    upsert_satellite,
)
from .settings import SettingsError
from .station import Station
from .storage import read_json, set_aside, write_json

log = logging.getLogger(__name__)

HORIZON_S = 48 * 3600.0
#: Passes are searched from this far back, so one in progress keeps its AOS.
LOOKBACK_S = 2 * 3600.0
PREDICT_EVERY_S = 600.0
RETRY_S = 3.0
TICK_S = 0.5
MAX_PASSES_SENT = 60
MAX_RECENT = 30

END_OF_PASS = "end of pass"
USER_STOP = "stopped by user"


@dataclass
class Current:
    """The pass whose recording time it is now."""

    planned: PlannedPass
    #: Recording in progress, or None while waiting for the SDR.
    recording: str | None = None
    recordings: list[str] = field(default_factory=list)
    #: Settings before the pass took over, and what it changed.
    before: dict[str, Any] | None = None
    applied: dict[str, Any] = field(default_factory=dict)
    next_try: float = 0.0


class AutoRecorder:
    def __init__(
        self,
        station: Station,
        elements: ElementsStore,
        path: Path,
        *,
        decoder: Decoder | None = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.station = station
        self.elements = elements
        self.path = Path(path)
        self.decoder = decoder
        self._clock = clock
        self._lock = threading.RLock()
        self._closing = threading.Event()
        self._wake = threading.Event()
        self._wake_elements = threading.Event()
        self._threads: list[threading.Thread] = []
        self._stopped: deque[dict[str, Any]] = deque()
        self._config = ScheduleConfig()
        self._recent: list[dict[str, Any]] = []
        self._passes: dict[int, list[Pass]] = {}
        self._predicted_for: dict[int, tuple[Any, ...]] = {}
        self._next_predict = 0.0
        self._planned: list[PlannedPass] = []
        self._current: Current | None = None
        #: Passes whose time is over. New elements can move LOS a little later; they must not start again.
        self._done: list[PlannedPass] = []
        #: Elements arrived: plan again. The state changed: tell clients.
        self._need_plan = False
        self._changed = False
        self._load()
        # Read by the event loop without the lock, which a tick may hold for a while.
        self._snapshot: dict[str, Any] = {}
        with self._lock:
            self._replan(self._clock())
            self._publish(emit=False)
        station.on_recording_stopped = self._recording_stopped
        if decoder is not None:
            decoder.delete_raw = lambda: self._config.delete_raw_after_decode
            decoder.pipeline_for = self.pipeline_for

    # --- persistence -------------------------------------------------------

    def _load(self) -> None:
        raw = read_json(self.path)
        if raw is None:
            return
        try:
            self._config = config_from_json(raw.get("config") if isinstance(raw, dict) else None)
            self._recent = [r for r in raw.get("recent") or [] if isinstance(r, dict)][:MAX_RECENT]
        except (SettingsError, ValueError, TypeError) as exc:
            set_aside(self.path, str(exc))
            self._config = ScheduleConfig()

    def _save(self) -> None:
        write_json(self.path, {"config": config_to_json(self._config), "recent": self._recent})

    # --- state for clients -------------------------------------------------

    def state(self) -> dict[str, Any]:
        return self._snapshot

    def _publish(self, *, emit: bool = True) -> dict[str, Any]:
        c = self._config
        config = config_to_json(c)
        config.pop("overrides")
        for sat in config["satellites"]:
            sat["elements"] = self.elements.info(sat["norad_id"])
        self._snapshot = {
            **config,
            "passes": [p.to_json() for p in self._planned[:MAX_PASSES_SENT]],
            "recent": list(self._recent),
        }
        if emit:
            self.station.on_event({"type": "schedule", "schedule": self._snapshot})
        return self._snapshot

    # --- commands (from clients) -------------------------------------------

    def _change(self, config: ScheduleConfig) -> dict[str, Any]:
        with self._lock:
            before = self._config
            self._config = config
            try:
                self._save()
            except OSError:
                self._config = before
                raise
            self._replan(self._clock())
            snapshot = self._publish()
        self._wake.set()
        self._wake_elements.set()
        return snapshot

    def set_config(self, patch: Any) -> dict[str, Any]:
        with self._lock:
            return self._change(apply_schedule_patch(self._config, patch))

    def put_satellite(self, raw: Any) -> dict[str, Any]:
        with self._lock:
            return self._change(upsert_satellite(self._config, raw))

    def drop_satellite(self, norad_id: int) -> dict[str, Any]:
        with self._lock:
            return self._change(remove_satellite(self._config, norad_id))

    def set_pass_action(self, norad_id: int, aos: str, action: str) -> dict[str, Any]:
        """Skip one pass, let it take over a manual recording, or undo that."""
        if action not in PASS_ACTIONS:
            raise SettingsError("action", f"must be one of {', '.join(PASS_ACTIONS)}")
        with self._lock:
            item = next((p for p in self._planned if p.satellite.norad_id == norad_id and iso(p.pass_.aos) == aos), None)
            if item is None:
                raise SettingsError("aos", "no such pass; the schedule may have been updated")
            p = item.pass_
            return self._change(self._config.with_override(Override(norad_id, p.aos, p.los, action)))

    def pipeline_for(self, pass_info: dict[str, Any]) -> str | None:
        """SatDump pipeline for a recorded pass: its satellite's, else the default for its name."""
        sat = self._config.satellite(pass_info.get("norad_id")) if isinstance(pass_info.get("norad_id"), int) else None
        return (sat.decode_pipeline if sat else None) or default_pipeline(pass_info.get("satellite_name"))

    # --- planning ----------------------------------------------------------

    def _replan(self, now: float) -> None:
        self._need_plan = False
        self._changed = True
        self._done = [d for d in self._done if d.pass_.los > now - LOOKBACK_S]
        c = self._config
        kept = tuple(o for o in c.overrides if o.los > now - LOOKBACK_S)
        if kept != c.overrides:
            c = self._config = replace(c, overrides=kept)
        if now >= self._next_predict:
            self._predicted_for.clear()
            self._next_predict = now + PREDICT_EVERY_S
        passes: dict[int, list[Pass]] = {}
        for sat in c.satellites:
            orbit = self.elements.satrec(sat.norad_id) if sat.enabled and c.observer else None
            if orbit is None or c.observer is None:
                self._predicted_for.pop(sat.norad_id, None)
                continue
            key = (orbit[0], c.observer.observer())
            if self._predicted_for.get(sat.norad_id) != key:
                self._passes[sat.norad_id] = find_passes(orbit[1], key[1], now - LOOKBACK_S, now + HORIZON_S)
                self._predicted_for[sat.norad_id] = key
            done = [d.pass_ for d in self._done if d.satellite.norad_id == sat.norad_id]
            passes[sat.norad_id] = [
                p
                for p in self._passes[sat.norad_id]
                if p.los + c.trail_s > now and not any(p.aos < d.los and d.aos < p.los for d in done)
            ]
        cur = self._current
        running = cur.planned if cur and cur.recording else None
        self._planned = plan(c, passes, running)
        if cur is not None and running is None and now < cur.planned.stop:
            match = next((p for p in self._planned if p.same_pass(cur.planned)), None)
            if match is not None and match.outcome == "scheduled":
                match.outcome, match.reason = "waiting", cur.planned.reason
                cur.planned = match
            else:
                # Skipped, outranked or removed while it was waiting.
                self._finish(now, match.reason if match else "no longer scheduled", log_it=match is None)

    # --- running -----------------------------------------------------------

    def start(self) -> None:
        for target, name in ((self._run, "autorecord"), (self._run_elements, "elements")):
            t = threading.Thread(target=target, name=name, daemon=True)
            t.start()
            self._threads.append(t)

    def close(self) -> None:
        """Stop the threads. A running recording is closed by the station."""
        self._closing.set()
        self._wake.set()
        self._wake_elements.set()
        for t in self._threads:
            t.join(5)

    def _run(self) -> None:
        while not self._closing.is_set():
            self._wake.wait(TICK_S)
            self._wake.clear()
            if self._closing.is_set():
                break
            try:
                self.tick()
            except Exception:  # the schedule must survive any single failure
                log.exception("automatic recording tick failed")

    def _run_elements(self) -> None:
        while not self._closing.is_set():
            for sat in self._config.satellites:
                if self._closing.is_set():
                    break
                if sat.enabled and self.elements.refresh(sat.norad_id):
                    self._need_plan = True
                    self._wake.set()
            self._wake_elements.wait(30)
            self._wake_elements.clear()

    def _recording_stopped(self, status: dict[str, Any]) -> None:
        """Called from the writer thread, possibly while a tick waits for it: only queue."""
        self._stopped.append(status)
        self._wake.set()

    def tick(self) -> None:
        now = self._clock()
        with self._lock:
            before = self._snapshot
            self._handle_stopped(now)
            ended = [p for p in self._planned if p.stop <= now and p.outcome == "skipped"]
            if self._need_plan or now >= self._next_predict or any(p.stop <= now for p in self._planned):
                if self._config.enabled:
                    for p in ended:
                        self._remember(p, "skipped", p.reason, [])
                self._replan(now)
            if self._current is not None:
                self._continue(now)
            if self._current is None and self._config.enabled:
                due = next((p for p in self._planned if p.outcome == "scheduled" and p.start <= now < p.stop), None)
                if due is not None:
                    self._current = Current(due)
                    self._try_start(now)
            if self._changed:
                self._changed = False
                if before != self._publish(emit=False):
                    self._publish()

    def _handle_stopped(self, now: float) -> None:
        while self._stopped:
            status = self._stopped.popleft()
            cur = self._current
            if cur is None or status["name"] != cur.recording:
                continue
            reason = status["stop_reason"] or "stopped"
            cur.recording = None
            self._changed = True
            if reason.startswith("device error"):
                cur.planned.outcome, cur.planned.reason = "waiting", reason
                cur.next_try = now + RETRY_S
                continue
            # Stopped by a person, or by the disk: do not start this pass again.
            p = cur.planned.pass_
            self._config = self._config.with_override(
                Override(cur.planned.satellite.norad_id, p.aos, p.los, "skip", reason)
            )
            self._finish(now, reason)
            self._replan(now)

    def _cancelled(self, planned: PlannedPass) -> str | None:
        """Why the current pass must not (go on to) record, if so."""
        c = self._config
        if not c.enabled:
            return "automatic recording turned off"
        sat = c.satellite(planned.satellite.norad_id)
        if sat is None:
            return "satellite removed from the schedule"
        if not sat.enabled:
            return "satellite turned off in the schedule"
        o = c.override(sat.norad_id, planned.pass_.aos, planned.pass_.los)
        return o.reason if o is not None and o.action == "skip" else None

    def _continue(self, now: float) -> None:
        cur = self._current
        assert cur is not None
        cancelled = self._cancelled(cur.planned)
        if cancelled is None and now < cur.planned.stop:
            if cur.recording is None and now >= cur.next_try:
                self._try_start(now)
            return
        if cur.recording is not None:
            name, cur.recording = cur.recording, None
            status = self.station.recorder.status()
            if status is not None and status["name"] == name:
                self.station.stop_recording(cancelled or END_OF_PASS)
            reason = cancelled or END_OF_PASS
        else:
            reason = cancelled or cur.planned.reason
        self._finish(now, reason)
        self._replan(now)

    def _try_start(self, now: float) -> None:
        cur = self._current
        assert cur is not None
        self._changed = True
        sat, p = cur.planned.satellite, cur.planned.pass_
        try:
            blocked = self._blocked_by(cur)
            if blocked is None:
                patch: dict[str, Any] = {
                    "center_freq_hz": sat.center_freq_hz,
                    "sample_rate_hz": sat.sample_rate_hz,
                    "gain_mode": sat.gain_mode,
                    "gain_db": sat.gain_db,
                    "bias_tee": sat.bias_tee and bool(self.station.device_json().get("supports_bias_tee")),
                }
                info = {
                    "satellite_name": sat.name,
                    "norad_id": sat.norad_id,
                    "aos": iso(p.aos),
                    "los": iso(p.los),
                    "max_elevation_deg": round(p.max_elevation_deg, 1),
                }
                lock = f"{sat.name} is being recorded automatically; stop it to tune"
                before, applied, status = self.station.start_pass_recording(sat.format, patch, info, lock)
                if cur.before is None:
                    cur.before = before.to_json()
                # A retune may carry the FM listening frequency along; it comes back too.
                cur.applied = {k: applied.to_json()[k] for k in (*patch, "vfo_freq_hz")}
                cur.recording = status["name"]
                cur.recordings.append(status["name"])
                cur.planned.outcome, cur.planned.reason = "recording", None
                log.info("automatic recording of %s: %s", sat.name, status["name"])
                return
        except Exception as exc:
            log.warning("could not start the automatic recording of %s: %s", sat.name, exc)
            blocked = f"could not start: {exc}"
        cur.planned.outcome, cur.planned.reason = "waiting", blocked
        cur.next_try = now + RETRY_S

    def _blocked_by(self, cur: Current) -> str | None:
        device = self.station.device_json()
        if not device["connected"]:
            return f"the SDR is not connected ({device['error']})"
        if self.station.recorder.active:
            o = self._config.override(cur.planned.satellite.norad_id, cur.planned.pass_.aos, cur.planned.pass_.los)
            if self._config.when_recording != "take_over" and not (o and o.action == "take_over"):
                return "a manual recording is running"
            self.station.stop_recording(f"automatic recording of {cur.planned.satellite.name} took over")
        return None

    def _restore_settings(self, cur: Current) -> None:
        """Back to the settings before the pass, except what a person changed during it."""
        self.station.tuning_lock = None
        if cur.before is None:
            return
        now = self.station.settings.to_json()
        patch = {k: cur.before[k] for k, v in cur.applied.items() if now[k] == v and cur.before[k] != v}
        cur.before = None
        # If the listening filter was widened during the pass, its old frequency may
        # not fit any more: then it follows the retune instead.
        for attempt in (patch, {k: v for k, v in patch.items() if k != "vfo_freq_hz"}):
            if not attempt:
                return
            try:
                self.station.update(attempt, automatic=True)
                return
            except SettingsError as exc:
                log.warning("could not restore %s: %s", sorted(attempt), exc)
            except Exception:
                log.exception("could not restore the settings from before the pass")
                return

    def _finish(self, now: float, reason: str | None, *, log_it: bool = True) -> None:
        """The current pass is over. ``log_it`` False: its skip is logged when it ends."""
        cur, self._current = self._current, None
        if cur is None:
            return
        self._changed = True
        if now >= cur.planned.stop:
            self._done.append(cur.planned)
        self._restore_settings(cur)
        if cur.recordings:
            self._remember(cur.planned, "recorded", None if reason == END_OF_PASS else reason, cur.recordings)
            self._queue_decode(cur.planned, cur.recordings)
        elif log_it:
            self._remember(cur.planned, "missed", reason, [])

    def _queue_decode(self, planned: PlannedPass, names: list[str]) -> None:
        """Decode the pass's files on the Pi. They are all closed by now."""
        d = self.decoder
        sat = self._config.satellite(planned.satellite.norad_id) or planned.satellite
        if d is None or not self._config.decode_after_pass or not sat.decode_pipeline:
            return
        if not d.check():
            log.warning("not decoding %s: %s", ", ".join(names), d.missing_message())
            return
        for name in names:
            try:
                d.enqueue(name, sat.decode_pipeline, automatic=True)
            except (ValueError, RuntimeError, OSError) as exc:
                log.warning("not decoding %s: %s", name, exc)

    def _remember(self, p: PlannedPass, outcome: str, reason: str | None, recordings: list[str]) -> None:
        aos, norad_id = iso(p.pass_.aos), p.satellite.norad_id
        # A pass stopped by a person comes up again as skipped when it ends.
        if outcome == "skipped" and any(
            r.get("norad_id") == norad_id and r.get("aos", "") <= iso(p.pass_.los) and r.get("los", "") >= aos for r in self._recent
        ):
            return
        entry = {
            "norad_id": norad_id,
            "name": p.satellite.name,
            "aos": aos,
            "los": iso(p.pass_.los),
            "max_elevation_deg": round(p.pass_.max_elevation_deg, 1),
            "outcome": outcome,
            "reason": reason,
            "recordings": list(recordings),
        }
        self._recent = [entry, *self._recent][:MAX_RECENT]
        try:
            self._save()
        except OSError:
            log.exception("could not save the schedule")
