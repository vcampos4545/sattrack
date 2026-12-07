"""Decoding on the Pi: the queue, success and failure, and when the raw file is deleted.

SatDump is replaced by ``fake_satdump.py``, whose behavior is chosen by the pipeline id.
"""

import json
import sys
import threading
import time
from pathlib import Path

import pytest

from sattrack_station.decode import (
    DECODED_DIR,
    LOG_FILE,
    RESULT_FILE,
    Decoder,
    Job,
    default_pipeline,
    describe_recording,
)

NAME = "2026-12-01_16-04-56_1024000SPS_137900000Hz_METEOR-M2-3_57166.cu8"
MANUAL = "2026-12-01_18-00-00_1024000SPS_137100000Hz.cs16"


@pytest.fixture
def satdump(tmp_path):
    """An executable named satdump that runs the fake."""
    path = tmp_path / "bin" / "satdump"
    path.parent.mkdir()
    fake = Path(__file__).with_name("fake_satdump.py")
    path.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{fake}" "$@"\n')
    path.chmod(0o755)
    return str(path)


def make_recording(directory: Path, name: str = NAME, *, automatic: bool = True, size: int = 4096, sidecar: bool = True):
    directory.mkdir(parents=True, exist_ok=True)
    (directory / name).write_bytes(b"\x80" * size)
    if not sidecar:
        return
    g = {
        "core:datatype": "cu8",
        "core:sample_rate": 1_024_000,
        "core:dataset": name,
        "sattrack:format": Path(name).suffix[1:],
        "sattrack:automatic": automatic,
    }
    if automatic:
        g.update({"sattrack:satellite_name": "METEOR-M2 3", "sattrack:norad_id": 57166, "sattrack:aos": "x", "sattrack:los": "y", "sattrack:max_elevation_deg": 40.0})
    meta = {"global": g, "captures": [{"core:sample_start": 0, "core:frequency": 137_900_000}], "annotations": []}
    (directory / (Path(name).stem + ".sigmf-meta")).write_text(json.dumps(meta))


class Rig:
    def __init__(self, tmp_path, satdump):
        self.rec = tmp_path / "rec"
        self.state = tmp_path / "state" / "decode-queue.json"
        self.satdump = satdump
        self.active = None
        self.events = []
        self.rec.mkdir()

    def decoder(self, **kw):
        kw.setdefault("satdump", self.satdump)
        d = Decoder(self.rec, self.state, active_recording=lambda: self.active, **kw)
        d.on_event = self.events.append
        return d

    def result(self, name=NAME):
        return json.loads((self.rec / DECODED_DIR / Path(name).stem / RESULT_FILE).read_text())


@pytest.fixture
def rig(tmp_path, satdump):
    return Rig(tmp_path, satdump)


def test_success_deletes_the_raw_file_and_keeps_the_sidecar_and_images(rig):
    make_recording(rig.rec)
    d = rig.decoder()
    state = d.enqueue(NAME, "fake_ok")
    assert [j["name"] for j in state["queue"]] == [NAME]
    assert d.summaries()[NAME]["status"] == "queued"
    assert d.run_next()
    r = rig.result()
    assert r["status"] == "succeeded" and r["exit_code"] == 0 and r["error"] is None
    assert r["images"] == ["MSU-MR/msu_mr_rgb_221.png", "MSU-MR/MSU-MR-1.png"]  # composites first
    assert r["raw_deleted"] is True
    assert not (rig.rec / NAME).exists()
    meta = json.loads((rig.rec / (Path(NAME).stem + ".sigmf-meta")).read_text())["global"]
    assert meta["sattrack:decode"]["status"] == "succeeded" and meta["sattrack:decode"]["raw_deleted"] is True
    assert meta["sattrack:decode"]["products"] == f"decoded/{Path(NAME).stem}"
    # SatDump got the pipeline, the file, and the rate, format and frequency from the sidecar.
    out = rig.rec / DECODED_DIR / Path(NAME).stem
    argv = json.loads((out / "argv.json").read_text())
    assert argv[:4] == ["fake_ok", "baseband", str(rig.rec / NAME), str(out)]
    assert argv[4:] == ["--samplerate", "1024000", "--baseband_format", "cu8", "--frequency", "137900000"]
    assert (out / LOG_FILE).read_text().startswith("$ ")
    assert d.state()["queue"] == [] and d.state()["running"] is None
    (listed,) = d.results()
    assert listed["id"] == Path(NAME).stem and listed["has_log"] is True
    assert {"decodes_changed"} <= {e["type"] for e in rig.events}
    # The last state clients got says nothing is running any more.
    last = [e for e in rig.events if e["type"] == "decode"][-1]["decode"]
    assert last["running"] is None and last["queue"] == []
    assert d.summaries()[NAME] == {"id": Path(NAME).stem, "status": "succeeded", "pipeline": "fake_ok", "images": 2, "raw_deleted": True, "error": None}


def test_a_failed_run_keeps_the_raw_file_and_the_end_of_the_log(rig):
    make_recording(rig.rec)
    d = rig.decoder()
    d.enqueue(NAME, "fake_fail")
    d.run_next()
    r = rig.result()
    assert r["status"] == "failed" and r["exit_code"] == 3
    assert r["error"] == "SatDump exited with code 3"
    assert r["raw_deleted"] is False and (rig.rec / NAME).exists()
    # Color codes and progress lines overwritten by \r are gone.
    assert r["log_tail"][-1] == "error: could not find sync"
    assert not any("\x1b" in line for line in r["log_tail"])


def test_exit_0_without_an_image_is_a_failure(rig):
    make_recording(rig.rec)
    d = rig.decoder()
    d.enqueue(NAME, "fake_noimage")
    d.run_next()
    r = rig.result()
    assert r["status"] == "failed" and r["exit_code"] == 0 and r["images"] == []
    assert "made no image" in r["error"]
    assert (rig.rec / NAME).exists()


def test_the_raw_file_stays_when_the_setting_says_so(rig):
    make_recording(rig.rec)
    d = rig.decoder()
    d.delete_raw = lambda: False
    d.enqueue(NAME, "fake_ok")
    d.run_next()
    r = rig.result()
    assert r["status"] == "succeeded" and r["raw_deleted"] is False
    assert (rig.rec / NAME).exists()


def test_a_recording_without_sidecar_takes_rate_and_frequency_from_its_name(rig):
    make_recording(rig.rec, MANUAL, sidecar=False)
    info = describe_recording(rig.rec, MANUAL)
    assert (info["format"], info["sample_rate_hz"], info["center_freq_hz"], info["pass"]) == ("cs16", 1_024_000, 137_100_000, None)
    d = rig.decoder()
    with pytest.raises(ValueError, match="choose a SatDump pipeline"):
        d.enqueue(MANUAL)
    d.enqueue(MANUAL, "fake_ok")
    d.run_next()
    argv = json.loads((rig.rec / DECODED_DIR / Path(MANUAL).stem / "argv.json").read_text())
    assert argv[4:] == ["--samplerate", "1024000", "--baseband_format", "cs16", "--frequency", "137100000"]
    assert rig.result(MANUAL)["status"] == "succeeded"


def test_wav_is_decoded_as_satdump_w16(rig):
    name = "2026-12-01_18-00-00_1024000SPS_137100000Hz.wav"
    make_recording(rig.rec, name, automatic=False)
    d = rig.decoder()
    d.enqueue(name, "fake_ok")
    assert d.state()["queue"][0]["format"] == "wav"
    job = Job.from_json(d.state()["queue"][0])
    assert d.command(job, rig.rec / name, rig.rec)[-4:-2] == ["--baseband_format", "w16"]


def test_the_pipeline_of_a_pass_comes_from_its_satellite(rig):
    make_recording(rig.rec)
    d = rig.decoder()
    d.pipeline_for = lambda p: "fake_ok" if p["norad_id"] == 57166 else None
    assert d.enqueue(NAME)["queue"][0]["pipeline"] == "fake_ok"


def test_refuses_what_cannot_be_decoded(rig):
    make_recording(rig.rec)
    make_recording(rig.rec, MANUAL, size=0, automatic=False)
    d = rig.decoder()
    for name, pipeline, why in [
        ("../etc/passwd", "fake_ok", "bad recording name"),
        ("missing.cu8", "fake_ok", "not on the station"),
        (MANUAL, "fake_ok", "no samples"),
        (NAME, "Bad Pipeline!", "not a SatDump pipeline"),
    ]:
        with pytest.raises(ValueError, match=why):
            d.enqueue(name, pipeline)
    rig.active = NAME
    with pytest.raises(ValueError, match="still being recorded"):
        d.enqueue(NAME, "fake_ok")
    rig.active = None
    d.enqueue(NAME, "fake_ok")
    with pytest.raises(ValueError, match="already queued"):
        d.enqueue(NAME, "fake_ok")


def test_jobs_run_one_at_a_time_in_order_and_wait_while_recording(rig):
    names = [f"2026-12-0{i}_10-00-00_1024000SPS_137900000Hz.cu8" for i in (1, 2, 3)]
    for n in names:
        make_recording(rig.rec, n, automatic=False)
    d = rig.decoder()
    for n in names:
        d.enqueue(n, "fake_ok")
    rig.active = "something-else.cu8"
    assert not d.run_next()  # a recording is running: wait
    assert [j["name"] for j in d.state()["queue"]] == names
    rig.active = None
    order = []
    while True:
        before = [j["name"] for j in d.state()["queue"]]
        if not d.run_next():
            break
        after = [j["name"] for j in d.state()["queue"]]
        order += [n for n in before if n not in after]
    assert order == names
    assert all(rig.result(n)["status"] == "succeeded" for n in names)


def test_pending_jobs_survive_a_restart(rig):
    make_recording(rig.rec)
    make_recording(rig.rec, MANUAL, automatic=False)
    d = rig.decoder()
    d.enqueue(NAME, "fake_ok")
    d.enqueue(MANUAL, "fake_fail")
    again = rig.decoder()
    assert [j["name"] for j in again.state()["queue"]] == [NAME, MANUAL]
    again.run_next()
    third = rig.decoder()
    assert [j["name"] for j in third.state()["queue"]] == [MANUAL]


def test_a_job_cut_off_by_shutdown_runs_again_after_the_restart(rig):
    make_recording(rig.rec)
    d = rig.decoder()
    d.enqueue(NAME, "fake_slow")
    worker = threading.Thread(target=d.run_next)
    worker.start()
    wait_for(lambda: d._proc is not None)
    assert d.state()["running"]["name"] == NAME
    assert d.summaries()[NAME]["status"] == "running"
    d.close()
    worker.join(10)
    assert not worker.is_alive()
    assert (rig.rec / NAME).exists()
    again = rig.decoder()
    assert [j["name"] for j in again.state()["queue"]] == [NAME]
    # Until it runs again its result says it was interrupted, and it is queued.
    assert again.results()[0]["status"] == "queued"


def test_cancel_a_queued_or_running_job(rig):
    make_recording(rig.rec)
    make_recording(rig.rec, MANUAL, automatic=False)
    d = rig.decoder()
    d.enqueue(NAME, "fake_slow")
    d.enqueue(MANUAL, "fake_ok")
    d.cancel(MANUAL)
    assert [j["name"] for j in d.state()["queue"]] == [NAME]
    worker = threading.Thread(target=d.run_next)
    worker.start()
    wait_for(lambda: d._proc is not None)
    started = time.monotonic()
    d.cancel(NAME)
    worker.join(10)
    assert time.monotonic() - started < 8
    r = rig.result()
    assert r["status"] == "failed" and r["error"] == "cancelled"
    assert (rig.rec / NAME).exists() and d.state()["queue"] == []
    with pytest.raises(ValueError, match="not queued"):
        d.cancel(NAME)


def test_a_job_that_runs_too_long_is_stopped(rig):
    make_recording(rig.rec)
    d = rig.decoder(timeout_s=0.5)
    d.enqueue(NAME, "fake_slow")
    d.run_next()
    r = rig.result()
    assert r["status"] == "failed" and "took longer than" in r["error"]
    assert (rig.rec / NAME).exists()


def test_missing_satdump_disables_decoding_and_says_why(rig, tmp_path):
    make_recording(rig.rec)
    d = rig.decoder(satdump=str(tmp_path / "nowhere" / "satdump"))
    state = d.state()
    assert state["available"] is False and state["satdump"] is None
    assert "SatDump not found" in state["error"] and "README" in state["error"]
    with pytest.raises(RuntimeError, match="SatDump not found"):
        d.enqueue(NAME, "fake_ok")
    assert not d.run_next()
    assert (rig.rec / NAME).exists()


def test_pending_jobs_wait_while_satdump_is_missing(rig, tmp_path):
    make_recording(rig.rec)
    rig.decoder().enqueue(NAME, "fake_ok")
    d = rig.decoder(satdump=str(tmp_path / "nowhere" / "satdump"))
    assert not d.run_next()
    assert [j["name"] for j in d.state()["queue"]] == [NAME]


def test_serves_only_product_files_inside_the_decode(rig):
    make_recording(rig.rec)
    d = rig.decoder()
    d.delete_raw = lambda: False
    d.enqueue(NAME, "fake_ok")
    d.run_next()
    stem = Path(NAME).stem
    assert d.file_path(stem, "MSU-MR/MSU-MR-1.png") is not None
    assert d.file_path(stem, LOG_FILE) is not None
    for bad in ["../" + NAME, "MSU-MR/../../" + NAME, "/etc/passwd", "MSU-MR/missing.png", "", "a//b.png", ".hidden.png"]:
        assert d.file_path(stem, bad) is None, bad
    assert d.file_path("..", "x.png") is None
    # Deleting a decode removes its products only.
    assert d.delete(stem) == [stem]
    assert not (rig.rec / DECODED_DIR / stem).exists() and (rig.rec / NAME).exists()


def test_default_pipeline():
    assert default_pipeline("METEOR-M2 3") == "meteor_m2-x_lrpt"
    assert default_pipeline("Meteor-M 2-4") == "meteor_m2-x_lrpt"
    assert default_pipeline("ISS (ZARYA)") is None
    assert default_pipeline(None) is None


def wait_for(check, timeout=10.0):
    end = time.monotonic() + timeout
    while not check():
        assert time.monotonic() < end, "timed out"
        time.sleep(0.01)
