import json
import sys
import time
from collections import namedtuple
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from sattrack_station.demod import decode_audio_frame
from sattrack_station.autorecord import AutoRecorder
from sattrack_station.decode import Decoder
from sattrack_station.elements import ElementsStore, OfflineError
from sattrack_station.recording import Recorder
from sattrack_station.server import MAX_QUEUED_AUDIO, Client, ProtocolError, ServerConfig, create_app, parse_client_message
from sattrack_station.settings import StationSettings
from sattrack_station.sources import SimulatedSource
from sattrack_station.spectrum import decode_frame
from sattrack_station.station import AudioQueue, SampleRing, Station

Usage = namedtuple("Usage", "total used free")


@pytest.fixture
def make_client(tmp_path):
    clients = []

    def make(schedule=False, satdump=None, **config):
        station = Station(SimulatedSource(seed=5), Recorder(tmp_path, disk_usage=lambda _p: Usage(10**12, 0, 10**12)))
        decoder = None
        if satdump is not None:
            decoder = Decoder(
                tmp_path,
                tmp_path / "state" / "decode-queue.json",
                satdump=satdump,
                active_recording=lambda: (st := station.recorder.status()) and st["name"],
                poll_s=0.05,
            )
        auto = None
        if schedule:
            state = tmp_path / "state"

            def offline(_id):
                raise OfflineError("no network in tests")

            auto = AutoRecorder(station, ElementsStore(state / "elements.json", fetch=offline), state / "schedule.json", decoder=decoder)
        tc = TestClient(create_app(station, ServerConfig(**config), auto=auto, decoder=decoder))
        tc.__enter__()
        clients.append(tc)
        return tc

    yield make
    for tc in clients:
        tc.__exit__(None, None, None)


def recv_until(ws, kind, limit=200):
    """Next JSON message of ``kind``, skipping binary frames and other messages."""
    for _ in range(limit):
        msg = ws.receive()
        if msg.get("text"):
            data = json.loads(msg["text"])
            if data["type"] == kind:
                return data
    raise AssertionError(f"no {kind} message")


def recv_frame(ws, limit=200):
    for _ in range(limit):
        msg = ws.receive()
        if msg.get("bytes"):
            return decode_frame(msg["bytes"])
    raise AssertionError("no spectrum frame")


def wait_connected(ws):
    hello = recv_until(ws, "hello")
    if hello["device"]["connected"]:
        return hello
    recv_until(ws, "device")
    return hello


def test_parse_client_message():
    assert parse_client_message('{"type":"set","id":1,"params":{"fft_size":1024}}')["id"] == 1
    for bad, code in [
        ("nope", "bad_json"),
        ("[]", "bad_message"),
        ('{"type":"set"}', "bad_message"),
        ('{"type":"record_start","format":"mp3"}', "bad_format"),
        ('{"type":"subscribe","spectrum":"yes"}', "bad_message"),
        ('{"type":"subscribe"}', "bad_message"),
        ('{"type":"subscribe","audio":1}', "bad_message"),
        ('{"type":"subscribe","spectrum":true,"audio":null}', "bad_message"),
        ('{"type":"launch"}', "unknown_type"),
        ('{"type":"schedule_set"}', "bad_message"),
        ('{"type":"schedule_remove","norad_id":true}', "bad_message"),
        ('{"type":"schedule_pass","norad_id":1,"aos":"x"}', "bad_message"),
        ('{"type":"decode_recording"}', "bad_message"),
        ('{"type":"decode_recording","name":"a.cu8","pipeline":5}', "bad_message"),
        ('{"type":"decode_cancel","name":true}', "bad_message"),
        ('{"type":"ping","id":true}', "bad_message"),
        ('{"type":"ping","pad":"' + "x" * 20000 + '"}', "too_large"),
    ]:
        with pytest.raises(ProtocolError) as err:
            parse_client_message(bad)
        assert err.value.code == code


def test_hello_spectrum_and_shared_settings(make_client):
    tc = make_client()
    with tc.websocket_connect("/ws") as a, tc.websocket_connect("/ws?spectrum=0") as b:
        hello = wait_connected(a)
        assert hello["protocol"] == 1
        assert {f["id"] for f in hello["capabilities"]["formats"]} == {"cu8", "cs16", "cf32", "wav"}
        assert 2048 in hello["capabilities"]["fft_sizes"]
        recv_until(b, "hello")

        frame = recv_frame(a)
        assert frame["fft_size"] == 2048 and len(frame["db"]) == 2048
        assert frame["center_freq_hz"] == 137_900_000
        # The simulated carrier at 137.5 MHz is the strongest bin, -400 kHz from center.
        peak_hz = frame["center_freq_hz"] + (int(np.argmax(frame["db"])) - 1024) * frame["sample_rate_hz"] / 2048
        assert abs(peak_hz - 137_500_000) < 1500

        a.send_text(json.dumps({"type": "set", "id": 7, "params": {"center_freq_hz": 137_100_000, "fft_size": 1024}}))
        ack = recv_until(a, "ack")
        assert ack["id"] == 7 and ack["settings"]["center_freq_hz"] == 137_100_000
        # The other client sees the change too.
        assert recv_until(b, "settings")["settings"]["fft_size"] == 1024
        later = recv_frame(a)
        while later["fft_size"] != 1024:
            later = recv_frame(a)
        assert later["center_freq_hz"] == 137_100_000


def test_invalid_setting_is_an_error_and_changes_nothing(make_client):
    tc = make_client()
    with tc.websocket_connect("/ws?spectrum=0") as ws:
        wait_connected(ws)
        ws.send_text(json.dumps({"type": "set", "id": "x", "params": {"center_freq_hz": 137e6, "sample_rate_hz": 600_000}}))
        err = recv_until(ws, "error")
        assert err["id"] == "x" and err["code"] == "invalid_setting" and err["field"] == "sample_rate_hz"
        ws.send_text(json.dumps({"type": "ping", "id": 2}))
        recv_until(ws, "pong")
        ws.send_text(json.dumps({"type": "set", "id": 3, "params": {"ppm": 1}}))
        assert recv_until(ws, "ack")["settings"]["center_freq_hz"] == 137_900_000


def test_subscribe_toggles_frames(make_client):
    tc = make_client()
    with tc.websocket_connect("/ws?spectrum=0") as ws:
        wait_connected(ws)
        ws.send_text(json.dumps({"type": "subscribe", "id": 1, "spectrum": True}))
        recv_until(ws, "ack")
        assert recv_frame(ws)["fft_size"] == 2048


def recv_audio(ws, count, limit=400):
    """The next ``count`` audio frames."""
    frames = []
    for _ in range(limit):
        msg = ws.receive()
        if msg.get("bytes") and msg["bytes"][0] == 2:
            frames.append(decode_audio_frame(msg["bytes"]))
            if len(frames) == count:
                return frames
    raise AssertionError("no audio frames")


def test_audio_streams_only_to_clients_that_ask(make_client):
    tc = make_client()
    station = tc.app.state.hub.station
    with tc.websocket_connect("/ws?spectrum=0") as a, tc.websocket_connect("/ws?spectrum=0") as b:
        hello = wait_connected(a)
        audio = hello["capabilities"]["audio"]
        assert audio["sample_rate_hz"] == 48_000 and [m["id"] for m in audio["modes"]] == ["wfm", "nfm"]
        assert hello["settings"]["vfo_freq_hz"] == 137_900_000 and hello["settings"]["squelch_db"] is None
        wait_connected(b)
        assert not station._audio_queue.enabled

        a.send_text(json.dumps({"type": "set", "id": 1, "params": {"vfo_freq_hz": 137_750_000, "demod_mode": "nfm"}}))
        assert recv_until(a, "ack")["settings"]["vfo_freq_hz"] == 137_750_000
        a.send_text(json.dumps({"type": "subscribe", "id": 2, "audio": True}))
        assert recv_until(a, "ack")["id"] == 2
        frames = recv_audio(a, 16)
        assert [f["seq"] for f in frames] == list(range(frames[0]["seq"], frames[0]["seq"] + 16))
        assert all(f["vfo_freq_hz"] == 137_750_000 and not f["squelched"] for f in frames)
        # It is the simulator's 1 kHz tone.
        pcm = np.concatenate([f["audio"] for f in frames[4:]])
        spec = np.abs(np.fft.rfft(pcm * np.hanning(len(pcm))))
        assert np.argmax(spec) * 48_000 / len(pcm) == pytest.approx(1000, abs=5)

        # A squelch above the signal turns frames into bare headers.
        a.send_text(json.dumps({"type": "set", "id": 3, "params": {"squelch_db": 0}}))
        recv_until(a, "ack")
        assert recv_audio(a, 6)[-1]["squelched"]

        # The other client got none of it.
        b.send_text(json.dumps({"type": "ping", "id": 9}))
        while True:
            msg = b.receive()
            assert not msg.get("bytes")
            if json.loads(msg["text"])["type"] == "pong":
                break

        a.send_text(json.dumps({"type": "subscribe", "id": 4, "audio": False}))
        while recv_until(a, "ack")["id"] != 4:
            pass
        assert not station._audio_queue.enabled


def test_audio_stops_when_the_listener_disconnects(make_client):
    tc = make_client()
    station = tc.app.state.hub.station
    with tc.websocket_connect("/ws?spectrum=0") as ws:
        wait_connected(ws)
        ws.send_text(json.dumps({"type": "subscribe", "id": 1, "audio": True}))
        recv_audio(ws, 1)
    deadline = time.monotonic() + 3
    while station._audio_queue.enabled and time.monotonic() < deadline:
        time.sleep(0.02)
    assert not station._audio_queue.enabled


def test_audio_does_not_cost_a_recording_any_samples(make_client, monkeypatch):
    """A demodulator far too slow for real time loses audio, not IQ."""
    from sattrack_station import station as station_module

    class Slow:
        def __init__(self, *args):
            pass

        def set_offset(self, _hz):
            pass

        def process(self, _raw):
            time.sleep(1.0)
            return np.zeros(10, dtype=np.float32), -50.0

        def squelch(self, audio, _level, _threshold):
            return audio

    monkeypatch.setattr(station_module, "FmDemodulator", Slow)
    tc = make_client()
    with tc.websocket_connect("/ws") as ws:
        wait_connected(ws)
        ws.send_text(json.dumps({"type": "subscribe", "id": 1, "audio": True}))
        ws.send_text(json.dumps({"type": "record_start", "id": 2, "format": "cu8"}))
        recv_until(ws, "recording_started")
        time.sleep(2.5)
        ws.send_text(json.dumps({"type": "record_stop", "id": 3}))
        stopped = recv_until(ws, "recording_stopped")["recording"]
        assert stopped["dropped_samples"] == 0
        assert stopped["samples"] > 2 * 1_024_000
        status = recv_until(ws, "status")
        while status["audio"]["dropped_samples"] == 0:
            status = recv_until(ws, "status")


def test_audio_queue_is_bounded_and_drops_the_oldest():
    s = StationSettings(sample_rate_hz=1_000_000)
    q = AudioQueue(max_seconds=0.35)
    blocks = [np.full(200_000, i, dtype=np.uint8) for i in range(5)]  # 0.1 s each
    q.push(blocks[0], s)
    assert q.pop(0) is None  # nobody listens
    q.set_enabled(True)
    for b in blocks:
        q.push(b, s)
    assert q.dropped_samples == 200_000
    assert [int(q.pop(0)[0][0]) for _ in range(3)] == [2, 3, 4]
    assert q.pop(0) is None
    q.push(blocks[0], s)
    q.set_enabled(False)
    assert q.pop(0) is None


def test_slow_client_keeps_only_recent_audio():
    c = Client(ws=None)
    c.offer_audio(b"x")
    assert not c.audio_frames
    c.audio = True
    for i in range(MAX_QUEUED_AUDIO + 5):
        c.offer_audio(bytes([i]))
    assert len(c.audio_frames) == MAX_QUEUED_AUDIO and c.audio_frames[0] == bytes([5])


def test_recording_over_the_protocol_and_http(make_client, tmp_path):
    tc = make_client()
    with tc.websocket_connect("/ws?spectrum=0") as ws:
        wait_connected(ws)
        ws.send_text(json.dumps({"type": "record_start", "id": 1, "format": "cs16"}))
        started = recv_until(ws, "recording_started")["recording"]
        assert recv_until(ws, "ack")["recording"]["name"] == started["name"]
        # Rate cannot change mid-recording.
        ws.send_text(json.dumps({"type": "set", "id": 2, "params": {"sample_rate_hz": 2_048_000}}))
        assert recv_until(ws, "error")["field"] == "sample_rate_hz"
        status = recv_until(ws, "status")
        assert status["recording"]["name"] == started["name"]
        # In progress: no download, no delete.
        assert tc.get(f"/api/recordings/{started['name']}").status_code == 409
        assert tc.delete(f"/api/recordings/{started['name']}").status_code == 409
        time.sleep(0.3)
        ws.send_text(json.dumps({"type": "record_stop", "id": 3}))
        stopped = recv_until(ws, "recording_stopped")["recording"]
        assert stopped["samples"] > 0

        listing = tc.get("/api/recordings").json()
        rec = next(r for r in listing["recordings"] if r["name"] == started["name"])
        assert rec["format"] == "cs16" and rec["sample_count"] == stopped["samples"] and not rec["active"]
        assert listing["disk"]["free_bytes"] > 0

        dl = tc.get(f"/api/recordings/{rec['name']}")
        assert dl.status_code == 200 and len(dl.content) == stopped["samples"] * 4
        assert "attachment" in dl.headers["content-disposition"]
        meta = tc.get(f"/api/recordings/{rec['name']}/meta").json()
        assert meta["global"]["sattrack:sample_count"] == stopped["samples"]

        assert tc.delete(f"/api/recordings/{rec['name']}").json()["deleted"] == [rec["name"], rec["meta_name"]]
        recv_until(ws, "recordings_changed")
        assert tc.get("/api/recordings").json()["recordings"] == []
        assert tc.delete(f"/api/recordings/{rec['name']}").status_code == 404


def test_path_traversal_is_refused(make_client):
    tc = make_client()
    assert tc.get("/api/recordings/..%2F..%2Fetc%2Fpasswd").status_code in (400, 404)
    assert tc.delete("/api/recordings/.hidden").status_code == 400


def test_token_required_when_set(make_client):
    tc = make_client(token="s3cret")
    assert tc.get("/api/health").json()["auth_required"] is True
    assert tc.get("/api/recordings").status_code == 401
    assert tc.get("/api/recordings?token=wrong").status_code == 401
    assert tc.get("/api/recordings", headers={"Authorization": "Bearer s3cret"}).status_code == 200
    assert tc.get("/api/recordings?token=s3cret").status_code == 200
    with tc.websocket_connect("/ws?token=nope") as ws:
        assert recv_until(ws, "error")["code"] == "unauthorized"
        with pytest.raises(WebSocketDisconnect) as closed:
            ws.receive_text()
        assert closed.value.code == 4401
    with tc.websocket_connect("/ws?token=s3cret&spectrum=0") as ws:
        assert recv_until(ws, "hello")["type"] == "hello"


def test_origin_allowlist(make_client):
    tc = make_client(allowed_origins=("http://localhost:5173",))
    with tc.websocket_connect("/ws", headers={"origin": "http://evil.example"}) as ws:
        assert recv_until(ws, "error")["code"] == "forbidden_origin"
        with pytest.raises(WebSocketDisconnect) as closed:
            ws.receive_text()
        assert closed.value.code == 4403
    with tc.websocket_connect("/ws?spectrum=0", headers={"origin": "http://localhost:5173"}) as ws:
        recv_until(ws, "hello")
    cors = tc.options(
        "/api/recordings",
        headers={"origin": "http://localhost:5173", "access-control-request-method": "DELETE"},
    )
    assert cors.headers["access-control-allow-origin"] == "http://localhost:5173"


def test_sample_ring_keeps_newest():
    ring = SampleRing(max_bytes=64)
    for i in range(10):
        ring.push(np.full(16, i, dtype=np.uint8))
    raw, total = ring.latest(4)
    assert total == 80 and list(raw) == [9] * 8
    raw, _ = ring.latest(16)
    assert list(raw) == [8] * 16 + [9] * 16


def test_schedule_over_the_protocol(make_client):
    tc = make_client(schedule=True)
    with tc.websocket_connect("/ws?spectrum=0") as a, tc.websocket_connect("/ws?spectrum=0") as b:
        assert wait_connected(a)["schedule"]["enabled"] is False
        recv_until(b, "hello")
        a.send_text(json.dumps({"type": "schedule_set", "id": 1, "params": {"enabled": True, "observer": {"latitude_deg": 40, "longitude_deg": -105}}}))
        assert recv_until(a, "ack")["schedule"]["enabled"] is True
        assert recv_until(b, "schedule")["schedule"]["observer"]["latitude_deg"] == 40
        a.send_text(json.dumps({"type": "schedule_satellite", "id": 2, "satellite": {"norad_id": 57166, "name": "METEOR-M2 3"}}))
        (sat,) = recv_until(a, "ack")["schedule"]["satellites"]
        assert (sat["center_freq_hz"], sat["sample_rate_hz"], sat["format"]) == (137_900_000, 1_024_000, "cu8")
        # Offline without cached elements: the reason reaches the client.
        while True:
            sats = recv_until(b, "schedule")["schedule"]["satellites"]
            if sats and sats[0]["elements"]:
                break
        assert "no network" in sats[0]["elements"]["error"]
        a.send_text(json.dumps({"type": "schedule_satellite", "id": 3, "satellite": {"norad_id": 57166, "priority": 101}}))
        err = recv_until(a, "error")
        assert (err["code"], err["field"]) == ("invalid_setting", "priority")
        a.send_text(json.dumps({"type": "schedule_pass", "id": 4, "norad_id": 57166, "aos": "x", "action": "skip"}))
        assert recv_until(a, "error")["field"] == "aos"
        a.send_text(json.dumps({"type": "schedule_remove", "id": 5, "norad_id": 57166}))
        assert recv_until(a, "ack")["schedule"]["satellites"] == []


def test_a_station_without_a_schedule_says_so(make_client):
    tc = make_client()
    with tc.websocket_connect("/ws?spectrum=0") as ws:
        assert wait_connected(ws)["schedule"] is None
        ws.send_text(json.dumps({"type": "schedule_set", "id": 1, "params": {"enabled": True}}))
        assert recv_until(ws, "error")["code"] == "unknown_type"


@pytest.fixture
def fake_satdump(tmp_path):
    path = tmp_path / "bin" / "satdump"
    path.parent.mkdir()
    path.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{Path(__file__).with_name("fake_satdump.py")}" "$@"\n')
    path.chmod(0o755)
    return str(path)


def record_a_little(ws):
    ws.send_text(json.dumps({"type": "record_start", "id": 1, "format": "cu8"}))
    name = recv_until(ws, "ack")["recording"]["name"]
    time.sleep(0.3)
    ws.send_text(json.dumps({"type": "record_stop", "id": 2}))
    recv_until(ws, "ack")
    return name


def test_decode_a_recording_over_the_protocol(make_client, fake_satdump):
    tc = make_client(schedule=True, satdump=fake_satdump)
    with tc.websocket_connect("/ws?spectrum=0") as ws:
        hello = wait_connected(ws)
        assert hello["decode"]["available"] is True and hello["decode"]["error"] is None
        assert {"id": "meteor_m2-x_lrpt", "label": "METEOR M2-x LRPT 72k"} in hello["decode"]["pipelines"]
        name = record_a_little(ws)
        # A manual recording has no satellite: it needs a pipeline.
        ws.send_text(json.dumps({"type": "decode_recording", "id": 3, "name": name}))
        assert "choose a SatDump pipeline" in recv_until(ws, "error")["message"]
        ws.send_text(json.dumps({"type": "decode_recording", "id": 4, "name": name, "pipeline": "fake_ok"}))
        ack = recv_until(ws, "ack")
        assert ack["decode"]["queue"][0]["name"] == name or ack["decode"]["running"]["name"] == name
        # The worker runs it; the raw file is deleted after success.
        for _ in range(100):
            listing = tc.get("/api/decodes").json()
            if listing["decodes"] and listing["decodes"][0]["status"] == "succeeded":
                break
            time.sleep(0.05)
        (d,) = listing["decodes"]
        assert d["name"] == name and d["raw_deleted"] is True and len(d["images"]) == 2
        (rec,) = tc.get("/api/recordings").json()["recordings"]
        assert rec["missing_data"] is True
        assert rec["decode"] == {"id": d["id"], "status": "succeeded", "pipeline": "fake_ok", "images": 2, "raw_deleted": True, "error": None}
        img = tc.get(f"/api/decodes/{d['id']}/files/{d['images'][0]}")
        assert img.status_code == 200 and img.headers["content-type"] == "image/png"
        assert "attachment" not in img.headers.get("content-disposition", "")
        dl = tc.get(f"/api/decodes/{d['id']}/files/{d['images'][0]}?download=1")
        assert "attachment" in dl.headers["content-disposition"]
        assert tc.get(f"/api/decodes/{d['id']}/files/satdump.log").status_code == 200
        assert tc.get(f"/api/decodes/{d['id']}/files/..%2F..%2Fstate%2Fdecode-queue.json").status_code == 404
        assert tc.get(f"/api/decodes/{d['id']}/files/argv.json").status_code == 200
        assert tc.get(f"/api/decodes/{d['id']}/files/nope.png").status_code == 404
        # Its raw file is gone: decoding again is refused.
        ws.send_text(json.dumps({"type": "decode_recording", "id": 5, "name": name, "pipeline": "fake_ok"}))
        assert "not on the station" in recv_until(ws, "error")["message"]
        ws.send_text(json.dumps({"type": "decode_cancel", "id": 6, "name": name}))
        assert "not queued" in recv_until(ws, "error")["message"]
        assert tc.delete(f"/api/decodes/{d['id']}").json() == {"deleted": [d["id"]]}
        recv_until(ws, "decodes_changed")
        assert tc.get("/api/decodes").json()["decodes"] == []
        assert tc.delete(f"/api/decodes/{d['id']}").status_code == 404


def test_schedule_carries_the_decode_settings(make_client, fake_satdump):
    tc = make_client(schedule=True, satdump=fake_satdump)
    with tc.websocket_connect("/ws?spectrum=0") as ws:
        schedule = wait_connected(ws)["schedule"]
        assert (schedule["decode_after_pass"], schedule["delete_raw_after_decode"]) == (True, True)
        ws.send_text(json.dumps({"type": "schedule_set", "id": 1, "params": {"delete_raw_after_decode": False}}))
        assert recv_until(ws, "ack")["schedule"]["delete_raw_after_decode"] is False
        ws.send_text(json.dumps({"type": "schedule_satellite", "id": 2, "satellite": {"norad_id": 57166, "name": "METEOR-M2 3"}}))
        (sat,) = recv_until(ws, "ack")["schedule"]["satellites"]
        assert sat["decode_pipeline"] == "meteor_m2-x_lrpt"


def test_a_station_without_satdump_says_so(make_client, tmp_path):
    tc = make_client(schedule=True, satdump=str(tmp_path / "nowhere" / "satdump"))
    with tc.websocket_connect("/ws?spectrum=0") as ws:
        decode = wait_connected(ws)["decode"]
        assert decode["available"] is False and "SatDump not found" in decode["error"]
        name = record_a_little(ws)
        ws.send_text(json.dumps({"type": "decode_recording", "id": 3, "name": name, "pipeline": "meteor_m2-x_lrpt"}))
        err = recv_until(ws, "error")
        assert err["code"] == "failed" and "SatDump not found" in err["message"]
        (rec,) = tc.get("/api/recordings").json()["recordings"]
        assert rec["decode"] is None and rec["missing_data"] is False


def test_a_station_without_a_decoder_says_so(make_client):
    tc = make_client()
    with tc.websocket_connect("/ws?spectrum=0") as ws:
        assert wait_connected(ws)["decode"] is None
        ws.send_text(json.dumps({"type": "decode_recording", "id": 1, "name": "a.cu8"}))
        assert recv_until(ws, "error")["code"] == "unknown_type"
    assert tc.get("/api/decodes").status_code == 404
