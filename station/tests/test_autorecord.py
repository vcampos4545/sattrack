"""The schedule running against the simulated SDR, with a clock the test moves."""

import json
import sys
import time
from collections import namedtuple
from pathlib import Path

import pytest
from orbits import BOULDER, ISS, ISS_EPOCH, ISS_OMM, meteor_omm, seed_elements

from sattrack_station.autorecord import RETRY_S, AutoRecorder
from sattrack_station.decode import Decoder
from sattrack_station.elements import ElementsStore
from sattrack_station.recording import Recorder, list_recordings
from sattrack_station.settings import SettingsError
from sattrack_station.sources import SimulatedSource
from sattrack_station.station import Station

Usage = namedtuple("Usage", "total used free")
FREQ = 137_500_000


class Rig:
    def __init__(self, tmp_path):
        self.tmp = tmp_path
        self.now = ISS_EPOCH
        self.free = 10**12
        self.events = []
        self.source = None
        self.station = None
        seed_elements(tmp_path / "state" / "elements.json", ISS_OMM, meteor_omm(90001, "METEOR-M2 3"), fetched_at=ISS_EPOCH)

    def boot(self, satdump=None):
        self.source = SimulatedSource(seed=3)
        recorder = Recorder(self.tmp / "rec", disk_usage=lambda _p: Usage(10**12, 0, self.free))
        self.station = Station(self.source, recorder, retry_s=0.05)
        self.station.on_event = self.events.append
        self.decoder = None
        if satdump is not None:
            self.decoder = Decoder(
                recorder.directory,
                self.tmp / "state" / "decode-queue.json",
                satdump=satdump,
                active_recording=lambda: (st := recorder.status()) and st["name"],
            )

        def no_network(_id):
            raise AssertionError("tests must not download")

        clock = lambda: self.now  # noqa: E731
        elements = ElementsStore(self.tmp / "state" / "elements.json", fetch=no_network, clock=clock)
        self.auto = AutoRecorder(self.station, elements, self.tmp / "state" / "schedule.json", decoder=self.decoder, clock=clock)
        self.station.start()
        wait_for(lambda: self.station.device_json()["connected"])
        return self

    def shutdown(self):
        if self.station:
            self.auto.close()
            self.station.close()
            self.station = None

    def schedule_iss(self, **kw):
        self.auto.set_config({"enabled": True, "observer": BOULDER, "lead_s": 10, "trail_s": 5})
        return self.auto.put_satellite(
            {"norad_id": ISS, "name": "ISS (ZARYA)", "center_freq_hz": FREQ, "sample_rate_hz": 250_000, "gain_db": 20.7, "bias_tee": True, **kw}
        )

    def at(self, t):
        self.now = t
        self.auto.tick()

    def passes(self):
        return self.auto.state()["passes"]

    def names(self):
        return [r["name"] for r in list_recordings(self.tmp / "rec")]


def wait_for(check, timeout=5.0):
    end = time.monotonic() + timeout
    while not check():
        assert time.monotonic() < end, "timed out"
        time.sleep(0.01)


@pytest.fixture
def rig(tmp_path):
    r = Rig(tmp_path).boot()
    yield r
    r.shutdown()


# The first ISS pass over Boulder that peaks above 10 degrees (see test_passes.py).
AOS, LOS = 1559765007.613, 1559765637.729


def test_records_a_pass_from_aos_to_los_with_its_settings_and_metadata(rig):
    rig.schedule_iss()
    first = rig.passes()[:2]
    assert [p["outcome"] for p in first] == ["skipped", "scheduled"]  # 2.3 degrees, then 40.6
    rig.at(AOS - 11)
    assert not rig.station.recorder.active
    rig.at(AOS - 9.5)
    status = rig.station.recorder.status()
    assert status["pass"]["satellite_name"] == "ISS (ZARYA)"
    assert status["name"].endswith(f"_250000SPS_{FREQ}Hz_ISS-ZARYA_25544.cu8")
    s = rig.station.settings
    assert (s.center_freq_hz, s.sample_rate_hz, s.gain_db, s.bias_tee) == (FREQ, 250_000, 20.7, True)
    assert rig.passes()[0]["outcome"] == "recording"
    wait_for(lambda: rig.station.recorder.status()["samples"] > 0)
    rig.at(LOS + 4)
    assert rig.station.recorder.active
    rig.at(LOS + 5.5)
    assert not rig.station.recorder.active
    # The settings from before the pass are back.
    s = rig.station.settings
    assert (s.center_freq_hz, s.sample_rate_hz, s.gain_db, s.bias_tee) == (137_900_000, 1_024_000, 33.8, False)
    (rec,) = list_recordings(rig.tmp / "rec")
    assert rec["stop_reason"] == "end of pass" and rec["pass"]["norad_id"] == ISS
    meta = json.loads((rig.tmp / "rec" / rec["meta_name"]).read_text())["global"]
    assert meta["sattrack:automatic"] is True and meta["sattrack:satellite_name"] == "ISS (ZARYA)"
    assert meta["sattrack:aos"].startswith("2019-06-05T20:03:27") and meta["sattrack:los"].startswith("2019-06-05T20:13:57")
    assert meta["sattrack:max_elevation_deg"] == 40.6
    recent = rig.auto.state()["recent"]
    assert (recent[0]["outcome"], recent[0]["recordings"]) == ("recorded", [rec["name"]])
    assert recent[1]["outcome"] == "skipped" and "below the minimum" in recent[1]["reason"]
    rig.at(LOS + 8)
    assert not rig.station.recorder.active and len(rig.names()) == 1


def test_off_switch_stops_and_nothing_starts_while_off(rig):
    rig.schedule_iss()
    rig.at(AOS + 1)
    assert rig.station.recorder.active
    rig.auto.set_config({"enabled": False})
    rig.at(AOS + 2)
    assert not rig.station.recorder.active
    assert list_recordings(rig.tmp / "rec")[0]["stop_reason"] == "automatic recording turned off"
    rig.at(AOS + 60)
    assert not rig.station.recorder.active


def test_waits_for_a_manual_recording_then_records_the_rest(rig):
    rig.schedule_iss()
    manual = rig.station.start_recording("cu8")["name"]
    rig.at(AOS)
    assert rig.station.recorder.status()["name"] == manual
    assert rig.passes()[0]["outcome"] == "waiting" and rig.passes()[0]["reason"] == "a manual recording is running"
    assert rig.station.settings.center_freq_hz == 137_900_000
    rig.station.stop_recording()
    rig.at(AOS + RETRY_S + 1)
    assert rig.station.recorder.status()["pass"]["norad_id"] == ISS


def test_a_pass_missed_behind_a_manual_recording_says_so(rig):
    rig.schedule_iss()
    rig.station.start_recording("cu8")
    rig.at(AOS)
    rig.at(LOS + 6)
    assert rig.station.recorder.active  # the manual one goes on
    r = rig.auto.state()["recent"][0]
    assert (r["outcome"], r["reason"]) == ("missed", "a manual recording is running")


@pytest.mark.parametrize("per_pass", [False, True])
def test_takes_over_a_manual_recording_when_told_to(rig, per_pass):
    rig.schedule_iss()
    if per_pass:
        p = rig.passes()[1]
        rig.auto.set_pass_action(ISS, p["aos"], "take_over")
    else:
        rig.auto.set_config({"when_recording": "take_over"})
    manual = rig.station.start_recording("cu8")["name"]
    rig.at(AOS)
    assert rig.station.recorder.status()["pass"]["norad_id"] == ISS
    by_name = {r["name"]: r for r in list_recordings(rig.tmp / "rec")}
    assert by_name[manual]["stop_reason"] == "automatic recording of ISS (ZARYA) took over"


def test_tuning_is_locked_during_a_pass_and_user_changes_survive_it(rig):
    rig.schedule_iss()
    rig.station.update({"center_freq_hz": 100_000_000, "gain_db": 49.6})
    rig.at(AOS)
    with pytest.raises(SettingsError, match="being recorded automatically"):
        rig.station.update({"center_freq_hz": 101_000_000})
    rig.station.update({"gain_db": 40.2})  # gain may still be adjusted
    rig.at(LOS + 6)
    s = rig.station.settings
    assert (s.center_freq_hz, s.gain_db) == (100_000_000, 40.2)
    rig.station.update({"center_freq_hz": 101_000_000})


def test_fm_listening_follows_the_retune_and_comes_back(rig):
    rig.schedule_iss()
    rig.station.update({"center_freq_hz": 100_000_000, "vfo_freq_hz": 100_300_000})
    rig.at(AOS)
    assert rig.station.settings.vfo_freq_hz == FREQ  # outside the pass's band: to its center
    rig.at(LOS + 6)
    s = rig.station.settings
    assert (s.center_freq_hz, s.vfo_freq_hz) == (100_000_000, 100_300_000)


def test_fm_listening_moved_during_a_pass_is_not_moved_back(rig):
    rig.schedule_iss()
    rig.station.update({"center_freq_hz": 137_900_000, "vfo_freq_hz": 138_000_000})
    rig.at(AOS)
    rig.station.update({"vfo_freq_hz": FREQ + 50_000})  # allowed: inside the band being recorded
    rig.at(LOS + 6)
    s = rig.station.settings
    assert (s.center_freq_hz, s.vfo_freq_hz) == (137_900_000, FREQ + 50_000)


def test_settings_come_back_even_if_the_listening_filter_no_longer_fits_there(rig):
    rig.schedule_iss()
    rig.station.update({"center_freq_hz": 100_000_000, "vfo_freq_hz": 100_500_000})
    rig.at(AOS)
    rig.station.update({"demod_mode": "wfm"})
    rig.at(LOS + 6)
    s = rig.station.settings
    assert (s.center_freq_hz, s.sample_rate_hz) == (100_000_000, 1_024_000)


def test_stopping_by_hand_skips_the_rest_until_undone(rig):
    rig.schedule_iss()
    rig.at(AOS + 1)
    rig.station.stop_recording()
    rig.at(AOS + 10)
    assert not rig.station.recorder.active
    p = rig.passes()[0]
    assert (p["outcome"], p["reason"], p["action"]) == ("skipped", "stopped by user", "skip")
    rig.auto.set_pass_action(ISS, p["aos"], "auto")
    rig.at(AOS + 12)
    assert rig.station.recorder.active


def test_resumes_after_the_sdr_comes_back(rig):
    rig.schedule_iss()
    rig.at(AOS + 1)
    first = rig.station.recorder.status()["name"]
    rig.source.stop()  # the stream ends: the station reports a device error and reopens
    wait_for(lambda: not rig.station.recorder.active)
    wait_for(lambda: rig.station.device_json()["connected"])
    rig.at(AOS + 3)
    assert rig.passes()[0]["outcome"] == "waiting" and rig.passes()[0]["reason"].startswith("device error")
    rig.at(AOS + 3 + RETRY_S)
    assert rig.station.recorder.status()["name"] != first
    rig.at(LOS + 6)
    assert len(rig.auto.state()["recent"][0]["recordings"]) == 2
    assert rig.station.settings.center_freq_hz == 137_900_000


def test_a_full_disk_is_not_retried_within_the_pass(rig):
    rig.schedule_iss()
    rig.at(AOS + 1)
    rig.free = 0
    wait_for(lambda: not rig.station.recorder.active)
    rig.free = 10**12
    rig.at(AOS + 60)
    assert not rig.station.recorder.active
    assert rig.auto.state()["recent"][0]["reason"] == "disk nearly full"


def test_schedule_survives_a_restart_in_the_middle_of_a_pass(rig):
    rig.schedule_iss(priority=77)
    rig.at(AOS + 1)
    rig.shutdown()
    (before,) = list_recordings(rig.tmp / "rec")
    assert before["stop_reason"] == "station shutting down"
    rig.boot()
    state = rig.auto.state()
    assert state["enabled"] is True and state["observer"]["label"] == "Boulder"
    assert state["satellites"][0]["priority"] == 77 and state["satellites"][0]["elements"]["epoch"] is not None
    rig.at(AOS + 30)  # no browser involved: the rest of the pass is recorded
    assert rig.station.recorder.status()["pass"]["norad_id"] == ISS


def test_a_skip_survives_a_restart(rig):
    rig.schedule_iss()
    rig.auto.set_pass_action(ISS, rig.passes()[1]["aos"], "skip")
    rig.shutdown()
    rig.boot()
    rig.at(AOS + 1)
    assert not rig.station.recorder.active


def test_damaged_schedule_file_is_set_aside(rig):
    rig.shutdown()
    path = rig.tmp / "state" / "schedule.json"
    path.write_text(json.dumps({"config": {"enabled": "yes"}}))
    rig.boot()
    assert rig.auto.state()["enabled"] is False
    assert path.with_name("schedule.json.bad").exists()


def test_new_elements_that_move_los_do_not_restart_a_finished_pass(rig):
    rig.schedule_iss()
    rig.at(AOS + 1)
    rig.at(LOS + 5.5)
    shifted = {**ISS_OMM, "MEAN_ANOMALY": ISS_OMM["MEAN_ANOMALY"] - 1.0, "EPOCH": "2019-06-05T12:12:58.100000"}
    seed_elements(rig.tmp / "state" / "elements.json", shifted, fetched_at=ISS_EPOCH)
    rig.auto.elements._load()
    rig.auto._need_plan = True
    rig.at(LOS + 6)
    assert not rig.station.recorder.active and len(rig.names()) == 1


def test_conflict_is_resolved_by_priority_while_running(rig):
    rig.schedule_iss(min_elevation_deg=0)
    rig.auto.put_satellite({"norad_id": 90001, "name": "METEOR-M2 3", "priority": 90, "min_elevation_deg": 0})
    passes = rig.passes()
    lost = [p for p in passes if p["conflict_with"]]
    for p in lost:
        assert p["outcome"] == "skipped" and p["name"] == "ISS (ZARYA)" and "priority 90 over 50" in p["reason"]
    kept = [p for p in passes if p["outcome"] == "scheduled"]
    assert kept and all(a["stop"] <= b["start"] for a, b in zip(kept, kept[1:]))


def test_state_is_sent_to_clients_only_when_it_changes(rig):
    rig.schedule_iss()
    rig.at(ISS_EPOCH + 1)
    rig.events.clear()
    for i in range(5):
        rig.at(ISS_EPOCH + 2 + i)
    assert [e for e in rig.events if e["type"] == "schedule"] == []


def test_bad_pass_action(rig):
    rig.schedule_iss()
    with pytest.raises(SettingsError):
        rig.auto.set_pass_action(ISS, rig.passes()[0]["aos"], "explode")
    with pytest.raises(SettingsError):
        rig.auto.set_pass_action(ISS, "2019-01-01T00:00:00.000Z", "skip")


@pytest.fixture
def satdump_rig(tmp_path):
    fake = tmp_path / "bin" / "satdump"
    fake.parent.mkdir()
    fake.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{Path(__file__).with_name("fake_satdump.py")}" "$@"\n')
    fake.chmod(0o755)
    r = Rig(tmp_path).boot(satdump=str(fake))
    yield r
    r.shutdown()


def test_a_recorded_pass_is_decoded_on_the_station_and_its_raw_file_deleted(satdump_rig):
    rig = satdump_rig
    state = rig.schedule_iss(decode_pipeline="fake_ok")
    assert state["decode_after_pass"] is True and state["delete_raw_after_decode"] is True
    assert state["satellites"][0]["decode_pipeline"] == "fake_ok"
    rig.at(AOS - 9.5)
    wait_for(lambda: rig.station.recorder.status()["samples"] > 0)
    # Nothing runs while the pass is being recorded.
    assert not rig.decoder.run_next()
    rig.at(LOS + 5.5)
    (name,) = rig.names()
    queued = rig.decoder.state()["queue"]
    assert [(j["name"], j["pipeline"], j["automatic"], j["norad_id"]) for j in queued] == [(name, "fake_ok", True, ISS)]
    assert queued[0]["sample_rate_hz"] == 250_000 and queued[0]["center_freq_hz"] == FREQ
    assert rig.decoder.run_next()
    (rec,) = list_recordings(rig.tmp / "rec")
    assert rec["missing_data"] is True and rec["meta_name"]  # raw gone, sidecar kept
    (result,) = rig.decoder.results()
    assert result["status"] == "succeeded" and result["raw_deleted"] is True and result["satellite_name"] == "ISS (ZARYA)"


def test_no_decode_without_a_pipeline_or_with_decoding_off(satdump_rig):
    rig = satdump_rig
    state = rig.schedule_iss()
    assert state["satellites"][0]["decode_pipeline"] is None  # ISS has no default pipeline
    rig.auto.set_config({"decode_after_pass": False})
    rig.auto.put_satellite({"norad_id": ISS, "decode_pipeline": "fake_ok"})
    rig.at(AOS - 9.5)
    wait_for(lambda: rig.station.recorder.status()["samples"] > 0)
    rig.at(LOS + 5.5)
    assert len(rig.names()) == 1 and rig.decoder.state()["queue"] == []


def test_a_missing_satdump_keeps_the_raw_file(tmp_path):
    rig = Rig(tmp_path).boot(satdump=str(tmp_path / "nowhere" / "satdump"))
    try:
        rig.schedule_iss(decode_pipeline="fake_ok")
        rig.at(AOS - 9.5)
        wait_for(lambda: rig.station.recorder.status()["samples"] > 0)
        rig.at(LOS + 5.5)
        (rec,) = list_recordings(rig.tmp / "rec")
        assert rec["missing_data"] is False and rig.decoder.state()["queue"] == []
        assert rig.auto.state()["recent"][0]["outcome"] == "recorded"
    finally:
        rig.shutdown()
