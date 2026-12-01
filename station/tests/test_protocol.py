import json
import time
from collections import namedtuple

import numpy as np
import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from sattrack_station.recording import Recorder
from sattrack_station.server import ProtocolError, ServerConfig, create_app, parse_client_message
from sattrack_station.sources import SimulatedSource
from sattrack_station.spectrum import decode_frame
from sattrack_station.station import SampleRing, Station

Usage = namedtuple("Usage", "total used free")


@pytest.fixture
def make_client(tmp_path):
    clients = []

    def make(**config):
        station = Station(SimulatedSource(seed=5), Recorder(tmp_path, disk_usage=lambda _p: Usage(10**12, 0, 10**12)))
        tc = TestClient(create_app(station, ServerConfig(**config)))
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
        ('{"type":"launch"}', "unknown_type"),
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
