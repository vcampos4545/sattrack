"""Decoding recordings on the Pi with SatDump's command line.

One worker thread runs one SatDump job at a time, at the lowest CPU and disk
priority, and starts a job only while nothing is being recorded, so decoding
never competes with the SDR, a recording or the next pass. The queue is kept
in ``decode.json`` in the state directory: pending jobs resume after a
restart, and a job cut off by one starts over.

Each job writes into ``<recordings>/decoded/<recording name without
extension>/``: SatDump's products, ``satdump.log`` and ``decode.json`` with the
outcome. A job succeeds when SatDump exits 0 AND at least one image is in that
directory; only then is the raw file deleted (when the setting says so). On
failure the raw file stays and the end of the log is kept. The SigMF sidecar
always stays and gets a ``sattrack:decode`` summary.
"""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
import signal
import subprocess
import threading
import time
from dataclasses import asdict, dataclass, fields
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from .recording import EXTENSIONS, FORMATS, META_SUFFIX, PASS_FIELDS, is_safe_name, utc_iso
from .storage import read_json, write_json

log = logging.getLogger(__name__)

DECODED_DIR = "decoded"
RESULT_FILE = "decode.json"
LOG_FILE = "satdump.log"
IMAGE_SUFFIXES = (".png", ".jpg", ".jpeg")
#: Files of a decode the HTTP API serves.
SERVED_SUFFIXES = (*IMAGE_SUFFIXES, ".log", ".json")
LOG_TAIL_LINES = 30
DEFAULT_TIMEOUT_S = 3600.0
CHECK_BINARY_S = 30.0
MAX_QUEUE = 200

#: SatDump's ``--baseband_format`` for each recording format.
BASEBAND_FORMATS = {"cu8": "cu8", "cs16": "cs16", "cf32": "cf32", "wav": "w16"}
#: Pipelines offered in the app. Any other SatDump pipeline id is accepted too.
PIPELINES: tuple[tuple[str, str], ...] = (
    ("meteor_m2-x_lrpt", "METEOR M2-x LRPT 72k"),
    ("meteor_m2-x_lrpt_80k", "METEOR M2-x LRPT 80k"),
    ("noaa_apt", "NOAA APT"),
    ("meteor_hrpt", "METEOR HRPT"),
    ("noaa_hrpt", "NOAA HRPT"),
    ("metop_ahrpt", "MetOp AHRPT"),
)

_PIPELINE_ID = re.compile(r"^[a-z0-9][a-z0-9_.-]{0,63}$")
_METEOR_M2X = re.compile(r"^METEOR[-\s]?M\s?2[-\s]\d", re.IGNORECASE)
_NAME_RATE_FREQ = re.compile(r"_(\d+)SPS_(\d+)Hz")
_ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")


def is_pipeline_id(v: Any) -> bool:
    return isinstance(v, str) and bool(_PIPELINE_ID.match(v))


def default_pipeline(satellite_name: str | None) -> str | None:
    """SatDump pipeline a satellite starts with: LRPT 72k for Meteor-M2-x, else none."""
    return "meteor_m2-x_lrpt" if satellite_name and _METEOR_M2X.match(satellite_name.strip()) else None


def now_iso() -> str:
    return utc_iso(datetime.now(timezone.utc))


def decode_id(name: str) -> str:
    """A decode is named after its recording without the extension."""
    return Path(name).stem


def find_images(directory: Path) -> list[str]:
    """Image products under ``directory``, relative paths, composites first."""
    if not directory.is_dir():
        return []
    found = [
        p.relative_to(directory).as_posix()
        for p in directory.rglob("*")
        if p.is_file() and p.suffix.lower() in IMAGE_SUFFIXES
    ]
    return sorted(found, key=lambda p: (0 if "rgb" in p.lower() or "composite" in p.lower() else 1, p))


def log_tail(path: Path, lines: int = LOG_TAIL_LINES) -> list[str]:
    """The last lines of a log, without color codes and progress-bar carriage returns."""
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            f.seek(max(0, size - 64 * 1024))
            text = f.read().decode("utf-8", "replace")
    except OSError:
        return []
    out = [_ANSI.sub("", line.split("\r")[-1]).rstrip()[:300] for line in text.splitlines()]
    return [line for line in out if line][-lines:]


def describe_recording(directory: Path, name: str) -> dict[str, Any]:
    """Format, rate, frequency and pass of a recording, from its sidecar or else its name.

    Raises ValueError if the rate or format cannot be known.
    """
    meta_path = directory / (Path(name).stem + META_SUFFIX)
    info: dict[str, Any] = {"format": None, "sample_rate_hz": None, "center_freq_hz": None, "pass": None, "header_bytes": 0}
    meta = read_meta(meta_path)
    if meta is not None:
        g = meta.get("global") or {}
        captures = meta.get("captures") or [{}]
        info["format"] = g.get("sattrack:format")
        info["sample_rate_hz"] = g.get("core:sample_rate")
        info["center_freq_hz"] = captures[0].get("core:frequency")
        if g.get("sattrack:automatic"):
            info["pass"] = {k: g.get(f"sattrack:{k}") for k in PASS_FIELDS}
    ext = EXTENSIONS.get(Path(name).suffix)
    if info["format"] not in FORMATS and ext is not None:
        info["format"] = ext.id
    m = _NAME_RATE_FREQ.search(name)
    if not isinstance(info["sample_rate_hz"], int) and m:
        info["sample_rate_hz"] = int(m.group(1))
    if not isinstance(info["center_freq_hz"], int) and m:
        info["center_freq_hz"] = int(m.group(2))
    if info["format"] not in BASEBAND_FORMATS:
        raise ValueError(f"cannot decode {name}: unknown sample format")
    if not isinstance(info["sample_rate_hz"], int) or info["sample_rate_hz"] <= 0:
        raise ValueError(f"cannot decode {name}: unknown sample rate")
    info["header_bytes"] = FORMATS[info["format"]].header_bytes
    return info


def read_meta(path: Path) -> dict[str, Any] | None:
    try:
        meta = json.loads(path.read_text())
    except (OSError, ValueError):
        return None
    return meta if isinstance(meta, dict) else None


def note_in_sidecar(path: Path, summary: dict[str, Any]) -> None:
    """Record the decode in the recording's SigMF sidecar, if it has one."""
    meta = read_meta(path)
    if meta is None or not isinstance(meta.get("global"), dict):
        return
    meta["global"]["sattrack:decode"] = summary
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(meta, indent=2))
    os.replace(tmp, path)


@dataclass
class Job:
    #: The recording's data file name.
    name: str
    pipeline: str
    format: str
    sample_rate_hz: int
    center_freq_hz: int | None
    #: Queued by the schedule after a pass, rather than by a person.
    automatic: bool
    queued_at: str
    satellite_name: str | None = None
    norad_id: int | None = None

    @property
    def id(self) -> str:
        return decode_id(self.name)

    def to_json(self) -> dict[str, Any]:
        return {"id": self.id, **asdict(self)}

    @classmethod
    def from_json(cls, raw: Any) -> Job | None:
        if not isinstance(raw, dict):
            return None
        names = {f.name for f in fields(cls)}
        try:
            job = cls(**{k: v for k, v in raw.items() if k in names})
        except TypeError:
            return None
        ok = (
            is_safe_name(job.name)
            and is_pipeline_id(job.pipeline)
            and job.format in BASEBAND_FORMATS
            and isinstance(job.sample_rate_hz, int)
        )
        return job if ok else None


class Decoder:
    def __init__(
        self,
        recordings_dir: Path,
        state_path: Path,
        *,
        satdump: str = "satdump",
        timeout_s: float = DEFAULT_TIMEOUT_S,
        low_priority: bool = True,
        active_recording: Callable[[], str | None] = lambda: None,
        which: Callable[[str], str | None] = shutil.which,
        poll_s: float = 2.0,
    ) -> None:
        self.recordings_dir = Path(recordings_dir)
        self.state_path = Path(state_path)
        self.satdump = satdump
        self.timeout_s = timeout_s
        self.low_priority = low_priority
        self.active_recording = active_recording
        self._which = which
        self.poll_s = poll_s
        #: Set by the schedule: whether to delete the raw file after a success.
        self.delete_raw: Callable[[], bool] = lambda: True
        #: Set by the schedule: the pipeline for a recorded pass, from its satellite.
        self.pipeline_for: Callable[[dict[str, Any]], str | None] = lambda p: default_pipeline(p.get("satellite_name"))
        self.on_event: Callable[[dict[str, Any]], None] = lambda e: None
        self._lock = threading.RLock()
        self._wake = threading.Event()
        self._closing = threading.Event()
        self._thread: threading.Thread | None = None
        self._queue: list[Job] = []
        self._running: Job | None = None
        self._started_at: str | None = None
        self._proc: subprocess.Popen | None = None
        self._cancelled: str | None = None
        self._binary: str | None = None
        self._load()
        self.check()

    # --- state -------------------------------------------------------------

    @property
    def products_root(self) -> Path:
        return self.recordings_dir / DECODED_DIR

    def products_dir(self, name: str) -> Path:
        return self.products_root / decode_id(name)

    def check(self) -> bool:
        """Look for the SatDump binary again. True if it is there."""
        found = self._which(self.satdump)
        with self._lock:
            changed = found != self._binary
            self._binary = found
        if changed:
            if found:
                log.info("SatDump found: %s", found)
            else:
                log.warning("%s", self.missing_message())
            self._publish()
        return found is not None

    @property
    def available(self) -> bool:
        return self._binary is not None

    def missing_message(self) -> str:
        return (
            f"SatDump not found ({self.satdump!r} is not an executable on PATH). Passes are not decoded and raw files "
            "are kept. Install SatDump on the Pi (see station/README.md), or point --satdump at it."
        )

    def state(self) -> dict[str, Any]:
        with self._lock:
            running = self._running
            return {
                "available": self._binary is not None,
                "satdump": self._binary,
                "error": None if self._binary else self.missing_message(),
                "running": {**running.to_json(), "started_at": self._started_at} if running else None,
                "queue": [j.to_json() for j in self._queue if j is not running],
                "pipelines": [{"id": i, "label": label} for i, label in PIPELINES],
            }

    def _publish(self) -> None:
        self._emit({"type": "decode", "decode": self.state()})

    def _emit(self, event: dict[str, Any]) -> None:
        try:
            self.on_event(event)
        except Exception:
            log.exception("decode event listener failed")

    def _changed(self, *, recordings: bool = True) -> None:
        self._publish()
        self._emit({"type": "decodes_changed"})
        if recordings:
            self._emit({"type": "recordings_changed"})

    # --- persistence -------------------------------------------------------

    def _load(self) -> None:
        raw = read_json(self.state_path)
        items = raw.get("queue") if isinstance(raw, dict) else None
        self._queue = [j for j in (Job.from_json(x) for x in items or []) if j is not None][:MAX_QUEUE]
        if self._queue:
            log.info("%d decode job(s) pending from before the restart", len(self._queue))

    def _save(self) -> None:
        try:
            write_json(self.state_path, {"queue": [asdict(j) for j in self._queue]})
        except OSError:
            log.exception("could not save the decode queue")

    # --- commands ----------------------------------------------------------

    def enqueue(self, name: str, pipeline: str | None = None, *, automatic: bool = False) -> dict[str, Any]:
        """Queue a recording for decoding. Raises ValueError or RuntimeError with the reason it cannot."""
        if not self.check():
            raise RuntimeError(self.missing_message())
        if not is_safe_name(name):
            raise ValueError("bad recording name")
        data = self.recordings_dir / name
        if not data.is_file():
            raise ValueError(f"{name}: the raw file is not on the station")
        if self.active_recording() == name:
            raise ValueError(f"{name} is still being recorded")
        info = describe_recording(self.recordings_dir, name)
        if data.stat().st_size <= info["header_bytes"]:
            raise ValueError(f"{name} has no samples")
        p = info["pass"]
        if pipeline is None and p is not None:
            pipeline = self.pipeline_for(p)
        if pipeline is None:
            raise ValueError("choose a SatDump pipeline for this recording")
        if not is_pipeline_id(pipeline):
            raise ValueError(f"{pipeline!r} is not a SatDump pipeline id")
        job = Job(
            name=name,
            pipeline=pipeline,
            format=info["format"],
            sample_rate_hz=info["sample_rate_hz"],
            center_freq_hz=info["center_freq_hz"],
            automatic=automatic,
            queued_at=now_iso(),
            satellite_name=p["satellite_name"] if p else None,
            norad_id=p["norad_id"] if p else None,
        )
        with self._lock:
            if any(j.name == name for j in self._queue):
                raise ValueError(f"{name} is already queued for decoding")
            if len(self._queue) >= MAX_QUEUE:
                raise RuntimeError(f"the decode queue is full ({MAX_QUEUE} jobs)")
            self._queue.append(job)
            self._save()
        log.info("queued %s for decoding with %s", name, pipeline)
        self._changed()
        self._wake.set()
        return self.state()

    def cancel(self, name: str) -> dict[str, Any]:
        """Remove a queued job, or stop the running one (its raw file stays)."""
        with self._lock:
            job = next((j for j in self._queue if j.name == name), None)
            if job is None:
                raise ValueError(f"{name} is not queued for decoding")
            if job is self._running:
                self._cancelled = name
                proc = self._proc
            else:
                self._queue.remove(job)
                self._save()
                proc = None
        if proc is not None:
            self._kill(proc)
        else:
            self._changed()
        return self.state()

    def busy_with(self, name: str) -> bool:
        with self._lock:
            return any(j.name == name for j in self._queue)

    def delete(self, decode: str) -> list[str]:
        """Delete a decode's products. Its recording (raw file, sidecar) is not touched."""
        if not is_safe_name(decode):
            raise ValueError("bad decode name")
        with self._lock:
            if any(j.id == decode for j in self._queue):
                raise RuntimeError("cancel the decode first")
            target = self.products_root / decode
            if not target.is_dir():
                raise FileNotFoundError(decode)
            shutil.rmtree(target)
        self._changed()
        return [decode]

    # --- listing -----------------------------------------------------------

    def results(self) -> list[dict[str, Any]]:
        """Every finished or interrupted decode, newest first."""
        out = []
        root = self.products_root
        if not root.is_dir():
            return out
        for d in root.iterdir():
            raw = read_meta(d / RESULT_FILE) if d.is_dir() and is_safe_name(d.name) else None
            if raw is None or not isinstance(raw.get("name"), str):
                continue
            raw["id"] = d.name
            raw["images"] = [i for i in raw.get("images") or [] if isinstance(i, str) and (d / i).is_file()]
            raw["has_log"] = (d / LOG_FILE).is_file()
            out.append(raw)
        with self._lock:
            queued = {j.id: j for j in self._queue}
            running = self._running
        for r in out:
            # A job interrupted by a restart says "running" until it runs again.
            if r.get("status") == "running" and (running is None or running.id != r["id"]):
                r["status"] = "queued" if r["id"] in queued else "interrupted"
        out.sort(key=lambda r: r.get("finished_at") or r.get("started_at") or "", reverse=True)
        return out

    def summaries(self) -> dict[str, dict[str, Any]]:
        """Per recording name: its decode status, for the recordings list."""
        out: dict[str, dict[str, Any]] = {}
        for r in self.results():
            out[r["name"]] = {
                "id": r["id"],
                "status": r.get("status"),
                "pipeline": r.get("pipeline"),
                "images": len(r["images"]),
                "raw_deleted": bool(r.get("raw_deleted")),
                "error": r.get("error"),
            }
        with self._lock:
            for j in self._queue:
                status = "running" if j is self._running else "queued"
                out[j.name] = {"id": j.id, "status": status, "pipeline": j.pipeline, "images": 0, "raw_deleted": False, "error": None}
        return out

    def file_path(self, decode: str, rel: str) -> Path | None:
        """A product file inside a decode's directory, or None if there is no such (servable) file."""
        if not is_safe_name(decode) or not rel or rel.startswith("/") or "\\" in rel:
            return None
        parts = rel.split("/")
        if any(not p or p in (".", "..") or p.startswith(".") for p in parts):
            return None
        base = (self.products_root / decode).resolve()
        path = (base / rel).resolve()
        if base not in path.parents or path.suffix.lower() not in SERVED_SUFFIXES or not path.is_file():
            return None
        return path

    # --- worker ------------------------------------------------------------

    def start(self) -> None:
        self._thread = threading.Thread(target=self._run, name="decoder", daemon=True)
        self._thread.start()

    def close(self) -> None:
        """Stop the worker. A running SatDump is stopped; its job runs again after a restart."""
        self._closing.set()
        self._wake.set()
        with self._lock:
            proc = self._proc
        if proc is not None:
            self._kill(proc)
        if self._thread is not None:
            self._thread.join(10)

    def _run(self) -> None:
        next_check = time.monotonic() + CHECK_BINARY_S
        while not self._closing.is_set():
            self._wake.wait(self.poll_s)
            self._wake.clear()
            if self._closing.is_set():
                break
            try:
                if time.monotonic() >= next_check:
                    next_check = time.monotonic() + CHECK_BINARY_S
                    self.check()
                self.run_next()
            except Exception:  # the worker must survive any single failure
                log.exception("decoding failed")

    def run_next(self) -> bool:
        """Run the first queued job, if one may run now. Blocks until it is done. True if one ran."""
        with self._lock:
            if not self._queue or self._running is not None or self._binary is None:
                return False
            if self.active_recording() is not None:
                return False  # wait: never compete with a recording
            job = self._running = self._queue[0]
            self._started_at = now_iso()
            self._cancelled = None
        try:
            self._execute(job)
        finally:
            with self._lock:
                self._running = None
                self._proc = None
                self._started_at = None
            self._publish()
        return True

    def command(self, job: Job, data: Path, out: Path) -> list[str]:
        """SatDump 1.x offline processing: ``satdump <pipeline> baseband <file> <dir> --options``."""
        cmd = [
            self._binary or self.satdump,
            job.pipeline,
            "baseband",
            str(data),
            str(out),
            "--samplerate",
            str(job.sample_rate_hz),
            "--baseband_format",
            BASEBAND_FORMATS[job.format],
        ]
        if job.center_freq_hz:
            cmd += ["--frequency", str(job.center_freq_hz)]
        prefix: list[str] = []
        if self.low_priority:
            if shutil.which("nice"):
                prefix += ["nice", "-n", "19"]
            if shutil.which("ionice"):
                prefix += ["ionice", "-c", "3"]
        return prefix + cmd

    def _execute(self, job: Job) -> None:
        out = self.products_dir(job.name)
        data = self.recordings_dir / job.name
        if out.exists():
            shutil.rmtree(out)  # a job that runs again starts clean
        out.mkdir(parents=True)
        result: dict[str, Any] = {**asdict(job), "status": "running", "started_at": self._started_at}
        write_json(out / RESULT_FILE, result)
        self._changed(recordings=True)
        log.info("decoding %s with %s", job.name, job.pipeline)
        code: int | None = None
        error: str | None = None
        if not data.is_file():
            error = "the raw file is missing"
        else:
            cmd = self.command(job, data, out)
            try:
                with open(out / LOG_FILE, "wb") as logf:
                    logf.write(("$ " + " ".join(cmd) + "\n").encode())
                    logf.flush()
                    proc = subprocess.Popen(
                        cmd, stdin=subprocess.DEVNULL, stdout=logf, stderr=subprocess.STDOUT, cwd=out, start_new_session=True
                    )
                    with self._lock:
                        self._proc = proc
                    code, error = self._wait(proc, job)
            except OSError as exc:
                error = f"could not start SatDump: {exc.strerror or exc}"
        if error == "station shutting down":
            log.info("decoding %s interrupted; it runs again after the restart", job.name)
            return
        images = find_images(out)
        ok = error is None and code == 0 and bool(images)
        if error is None:
            error = f"SatDump exited with code {code}" if code != 0 else None
        if error is None and not images:
            error = "SatDump finished but made no image (no signal decoded?)"
        raw_deleted = False
        if ok and self.delete_raw() and data.is_file() and self.active_recording() != job.name:
            try:
                data.unlink()
                raw_deleted = True
            except OSError as exc:
                log.warning("decoded %s but could not delete it: %s", job.name, exc)
        result.update(
            status="succeeded" if ok else "failed",
            finished_at=now_iso(),
            exit_code=code,
            error=error,
            images=images,
            raw_deleted=raw_deleted,
            log_tail=log_tail(out / LOG_FILE),
        )
        try:
            write_json(out / RESULT_FILE, result)
        except OSError:
            log.exception("could not write the decode result of %s", job.name)
        try:
            note_in_sidecar(
                self.recordings_dir / (data.stem + META_SUFFIX),
                {k: result[k] for k in ("status", "pipeline", "finished_at", "error", "raw_deleted")}
                | {"products": f"{DECODED_DIR}/{job.id}", "images": len(images)},
            )
        except OSError:
            log.exception("could not note the decode in the sidecar of %s", job.name)
        if ok:
            log.info("decoded %s: %d image(s)%s", job.name, len(images), ", raw file deleted" if raw_deleted else "")
        else:
            log.warning("decoding %s failed: %s", job.name, error)
        with self._lock:
            if job in self._queue:
                self._queue.remove(job)
            self._save()
        self._changed()

    def _wait(self, proc: subprocess.Popen, job: Job) -> tuple[int | None, str | None]:
        deadline = time.monotonic() + self.timeout_s
        while True:
            try:
                code = proc.wait(timeout=0.25)
            except subprocess.TimeoutExpired:
                code = None
            if code is not None:
                # It may have ended because close() or cancel() stopped it.
                if self._closing.is_set():
                    return None, "station shutting down"
                return code, "cancelled" if self._cancelled == job.name else None
            if self._closing.is_set():
                self._kill(proc)
                return None, "station shutting down"
            if self._cancelled == job.name:
                self._kill(proc)
                return None, "cancelled"
            if time.monotonic() >= deadline:
                self._kill(proc)
                return None, f"SatDump took longer than {self.timeout_s / 60:g} min and was stopped"

    @staticmethod
    def _kill(proc: subprocess.Popen) -> None:
        """SatDump and anything it started (it runs in its own process group)."""
        if proc.poll() is not None:
            return
        for sig, wait in ((signal.SIGTERM, 5.0), (signal.SIGKILL, 5.0)):
            try:
                os.killpg(proc.pid, sig)
            except (ProcessLookupError, PermissionError):
                return
            try:
                proc.wait(timeout=wait)
                return
            except subprocess.TimeoutExpired:
                continue
