"""HTTP + WebSocket API. The protocol is documented in ``PROTOCOL.md``.

Every client gets its own sender task. Control and status messages queue in
order; spectrum frames do not queue: a client that cannot keep up only ever
has the newest frame pending. Audio frames queue up to a short limit, then the
oldest are dropped. So a slow phone on Wi-Fi never delays other clients or the
SDR.
"""

from __future__ import annotations

import asyncio
import hmac
import json
import logging
from collections import deque
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse

from . import PROTOCOL_VERSION, __version__
from .autorecord import AutoRecorder
from .decode import Decoder
from .recording import FORMATS, META_SUFFIX, is_safe_name, list_recordings
from .settings import SettingsError, capabilities
from .station import Station

log = logging.getLogger(__name__)

MAX_MESSAGE_BYTES = 16 * 1024
STATUS_INTERVAL_S = 1.0
#: Audio frames waiting for one client. Frames last about 30 to 60 ms at usual sample rates.
MAX_QUEUED_AUDIO = 16
# WebSocket close codes (4000-4999 are application defined).
CLOSE_UNAUTHORIZED = 4401
CLOSE_FORBIDDEN_ORIGIN = 4403

#: Schedule commands and their required fields.
SCHEDULE_MESSAGES: dict[str, dict[str, type]] = {
    "schedule_set": {"params": dict},
    "schedule_satellite": {"satellite": dict},
    "schedule_remove": {"norad_id": int},
    "schedule_pass": {"norad_id": int, "aos": str, "action": str},
}
#: Decode commands and their required fields.
DECODE_MESSAGES: dict[str, dict[str, type]] = {
    "decode_recording": {"name": str},
    "decode_cancel": {"name": str},
}

DEFAULT_ORIGINS = (
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:4173",
    "http://127.0.0.1:4173",
)


@dataclass
class ServerConfig:
    token: str | None = None
    allowed_origins: tuple[str, ...] = DEFAULT_ORIGINS

    def origin_allowed(self, origin: str | None) -> bool:
        # Non-browser clients (scripts, tests) send no Origin header.
        return origin is None or "*" in self.allowed_origins or origin in self.allowed_origins

    def token_ok(self, given: str | None) -> bool:
        if not self.token:
            return True
        return given is not None and hmac.compare_digest(given.encode(), self.token.encode())


class ProtocolError(ValueError):
    def __init__(self, code: str, message: str, field: str | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.field = field


def parse_client_message(text: str) -> dict[str, Any]:
    """Parse and shape-check one client message. Raises ProtocolError."""
    if len(text) > MAX_MESSAGE_BYTES:
        raise ProtocolError("too_large", "message too large")
    try:
        msg = json.loads(text)
    except ValueError:
        raise ProtocolError("bad_json", "message is not valid JSON") from None
    if not isinstance(msg, dict) or not isinstance(msg.get("type"), str):
        raise ProtocolError("bad_message", "message must be an object with a string 'type'")
    mid = msg.get("id")
    if mid is not None and (isinstance(mid, bool) or not isinstance(mid, (int, str))):
        raise ProtocolError("bad_message", "'id' must be a number or string")
    kind = msg["type"]
    if kind == "set":
        if not isinstance(msg.get("params"), dict):
            raise ProtocolError("bad_message", "'set' needs a 'params' object")
    elif kind == "record_start":
        if msg.get("format") not in FORMATS:
            raise ProtocolError("bad_format", f"'format' must be one of {sorted(FORMATS)}", "format")
    elif kind == "subscribe":
        given = [k for k in ("spectrum", "audio") if k in msg]
        if not given or not all(isinstance(msg[k], bool) for k in given):
            raise ProtocolError("bad_message", "'subscribe' needs a boolean 'spectrum' or 'audio'")
    elif kind in SCHEDULE_MESSAGES or kind in DECODE_MESSAGES:
        for key, types in {**SCHEDULE_MESSAGES, **DECODE_MESSAGES}[kind].items():
            if not isinstance(msg.get(key), types) or isinstance(msg.get(key), bool):
                raise ProtocolError("bad_message", f"{kind!r} needs a valid {key!r}")
        if kind == "decode_recording" and msg.get("pipeline") is not None and not isinstance(msg["pipeline"], str):
            raise ProtocolError("bad_message", "'pipeline' must be a string")
    elif kind not in ("record_stop", "ping"):
        raise ProtocolError("unknown_type", f"unknown message type {kind!r}")
    return msg


@dataclass(eq=False)
class Client:
    ws: WebSocket
    spectrum: bool = True
    texts: deque = field(default_factory=deque)
    frame: bytes | None = None
    audio: bool = False
    audio_frames: deque = field(default_factory=lambda: deque(maxlen=MAX_QUEUED_AUDIO))
    wake: asyncio.Event = field(default_factory=asyncio.Event)
    closed: bool = False

    def send_json(self, msg: dict[str, Any]) -> None:
        if self.closed:
            return
        self.texts.append(json.dumps(msg, separators=(",", ":")))
        self.wake.set()

    def offer_frame(self, frame: bytes) -> None:
        if self.closed or not self.spectrum:
            return
        self.frame = frame  # replaces an unsent older frame
        self.wake.set()

    def offer_audio(self, frame: bytes) -> None:
        if self.closed or not self.audio:
            return
        self.audio_frames.append(frame)  # past the limit the oldest is dropped
        self.wake.set()

    async def run_sender(self) -> None:
        try:
            while not self.closed:
                await self.wake.wait()
                self.wake.clear()
                while self.texts:
                    await self.ws.send_text(self.texts.popleft())
                while self.audio_frames:
                    await self.ws.send_bytes(self.audio_frames.popleft())
                frame, self.frame = self.frame, None
                if frame is not None:
                    await self.ws.send_bytes(frame)
        except Exception:
            self.closed = True


class Hub:
    """Connected clients and the bridge from station threads to the event loop."""

    def __init__(self, station: Station, auto: AutoRecorder | None = None, decoder: Decoder | None = None) -> None:
        self.station = station
        self.auto = auto
        self.decoder = decoder
        self.clients: set[Client] = set()
        self.loop: asyncio.AbstractEventLoop | None = None

    def attach(self, loop: asyncio.AbstractEventLoop) -> None:
        self.loop = loop
        self.station.on_event = lambda e: loop.call_soon_threadsafe(self.broadcast, e)
        if self.decoder is not None:
            self.decoder.on_event = self.station.on_event
        self.station.on_frame = lambda f: loop.call_soon_threadsafe(self.broadcast_frame, f)
        self.station.on_audio = lambda f: loop.call_soon_threadsafe(self.broadcast_audio, f)
        self.station.wants_spectrum = lambda: any(c.spectrum for c in list(self.clients))

    def broadcast(self, msg: dict[str, Any]) -> None:
        for c in list(self.clients):
            c.send_json(msg)

    def broadcast_frame(self, frame: bytes) -> None:
        for c in list(self.clients):
            c.offer_frame(frame)

    def broadcast_audio(self, frame: bytes) -> None:
        for c in list(self.clients):
            c.offer_audio(frame)

    def update_audio_wanted(self) -> None:
        self.station.set_audio_wanted(any(c.audio for c in self.clients))

    def status_message(self) -> dict[str, Any]:
        return {"type": "status", "clients": len(self.clients), **self.station.status()}

    def hello(self) -> dict[str, Any]:
        st = self.station
        return {
            "type": "hello",
            "protocol": PROTOCOL_VERSION,
            "server": f"sattrack-station {__version__}",
            "capabilities": {**capabilities(), "formats": [f.to_json() for f in FORMATS.values()]},
            "settings": st.settings.to_json(),
            "device": st.device_json(),
            "status": self.status_message(),
            "schedule": self.auto.state() if self.auto else None,
            "decode": self.decoder.state() if self.decoder else None,
        }


def create_app(
    station: Station,
    config: ServerConfig | None = None,
    *,
    auto: AutoRecorder | None = None,
    decoder: Decoder | None = None,
    start_station: bool = True,
) -> FastAPI:
    config = config or ServerConfig()
    hub = Hub(station, auto, decoder)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        hub.attach(asyncio.get_running_loop())
        if start_station:
            station.start()
            if auto is not None:
                auto.start()
            if decoder is not None:
                decoder.start()

        async def status_loop() -> None:
            while True:
                await asyncio.sleep(STATUS_INTERVAL_S)
                if hub.clients:
                    hub.broadcast(hub.status_message())

        task = asyncio.create_task(status_loop())
        try:
            yield
        finally:
            task.cancel()
            if auto is not None:
                await asyncio.to_thread(auto.close)
            # A recording is closed first; a cut-off decode runs again after the restart.
            await asyncio.to_thread(station.close)
            if decoder is not None:
                await asyncio.to_thread(decoder.close)

    app = FastAPI(title="sattrack station", version=__version__, lifespan=lifespan)
    app.state.hub = hub
    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(config.allowed_origins),
        allow_methods=["GET", "DELETE"],
        allow_headers=["Authorization"],
        expose_headers=["Content-Disposition", "Content-Length"],
    )

    def require_token(request: Request) -> None:
        given = request.query_params.get("token")
        auth = request.headers.get("authorization", "")
        if auth.lower().startswith("bearer "):
            given = auth[7:].strip()
        if not config.token_ok(given):
            raise HTTPException(401, "missing or wrong token")

    def recordings_dir() -> Path:
        return station.recorder.directory

    def active_name() -> str | None:
        st = station.recorder.status()
        return st["name"] if st else None

    def find(name: str) -> dict[str, Any]:
        if not is_safe_name(name):
            raise HTTPException(400, "bad recording name")
        for rec in list_recordings(recordings_dir(), active_name()):
            if rec["name"] == name:
                return rec
        raise HTTPException(404, "no such recording")

    @app.get("/api/health")
    async def health() -> dict[str, Any]:
        """Unauthenticated, so a client can tell "wrong token" from "not a station"."""
        return {"ok": True, "server": f"sattrack-station {__version__}", "protocol": PROTOCOL_VERSION, "auth_required": bool(config.token)}

    @app.get("/api/recordings")
    async def recordings(request: Request) -> JSONResponse:
        require_token(request)
        def listing() -> list[dict[str, Any]]:
            items = list_recordings(recordings_dir(), active_name())
            decodes = decoder.summaries() if decoder else {}
            for rec in items:
                rec["decode"] = decodes.get(rec["name"])
            return items

        items = await asyncio.to_thread(listing)
        return JSONResponse({"recordings": items, "disk": station.recorder.disk()})

    @app.get("/api/recordings/{name}")
    async def download(name: str, request: Request) -> FileResponse:
        require_token(request)
        rec = find(name)
        if rec["active"]:
            raise HTTPException(409, "recording in progress")
        path = recordings_dir() / rec["name"]
        if not path.is_file():
            raise HTTPException(404, "data file missing")
        return FileResponse(path, filename=rec["name"], media_type="application/octet-stream")

    @app.get("/api/recordings/{name}/meta")
    async def download_meta(name: str, request: Request) -> FileResponse:
        require_token(request)
        rec = find(name)
        if not rec["meta_name"]:
            raise HTTPException(404, "no metadata for this recording")
        return FileResponse(recordings_dir() / rec["meta_name"], filename=rec["meta_name"], media_type="application/json")

    @app.delete("/api/recordings/{name}")
    async def delete(name: str, request: Request) -> dict[str, Any]:
        require_token(request)
        rec = find(name)
        if rec["active"]:
            raise HTTPException(409, "stop the recording before deleting it")
        if decoder is not None and decoder.busy_with(rec["name"]):
            raise HTTPException(409, "cancel its decode before deleting it")
        removed = []
        for fname in (rec["name"], rec["meta_name"]):
            if fname:
                p = recordings_dir() / fname
                if p.exists():
                    p.unlink()
                    removed.append(fname)
        hub.broadcast({"type": "recordings_changed"})
        return {"deleted": removed}

    def need_decoder() -> Decoder:
        if decoder is None:
            raise HTTPException(404, "this station does not decode")
        return decoder

    @app.get("/api/decodes")
    async def decodes(request: Request) -> JSONResponse:
        require_token(request)
        d = need_decoder()
        items = await asyncio.to_thread(d.results)
        return JSONResponse({"decodes": items, "decode": d.state()})

    @app.get("/api/decodes/{decode}/files/{path:path}")
    async def decode_file(decode: str, path: str, request: Request) -> FileResponse:
        require_token(request)
        found = need_decoder().file_path(decode, path)
        if found is None:
            raise HTTPException(404, "no such file")
        media = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".json": "application/json"}.get(
            found.suffix.lower(), "text/plain"
        )
        if request.query_params.get("download"):
            return FileResponse(found, filename=f"{decode}_{found.name}", media_type=media)
        return FileResponse(found, media_type=media)

    @app.delete("/api/decodes/{decode}")
    async def delete_decode(decode: str, request: Request) -> dict[str, Any]:
        require_token(request)
        d = need_decoder()
        try:
            removed = await asyncio.to_thread(d.delete, decode)
        except ValueError:
            raise HTTPException(400, "bad decode name") from None
        except FileNotFoundError:
            raise HTTPException(404, "no such decode") from None
        except RuntimeError as exc:
            raise HTTPException(409, str(exc)) from None
        return {"deleted": removed}

    @app.websocket("/ws")
    async def websocket(ws: WebSocket) -> None:
        # Refusals are sent after accepting: a browser reports a refused
        # handshake only as close code 1006, indistinguishable from "offline".
        origin = ws.headers.get("origin")
        await ws.accept()
        if not config.origin_allowed(origin):
            log.warning("rejected WebSocket from origin %s (allow it with --allow-origin)", origin)
            await ws.send_text(
                json.dumps({"type": "error", "code": "forbidden_origin", "message": f"origin {origin} is not allowed"})
            )
            await ws.close(code=CLOSE_FORBIDDEN_ORIGIN, reason="origin not allowed")
            return
        if not config.token_ok(ws.query_params.get("token")):
            await ws.send_text(json.dumps({"type": "error", "code": "unauthorized", "message": "missing or wrong token"}))
            await ws.close(code=CLOSE_UNAUTHORIZED, reason="unauthorized")
            return
        client = Client(ws, spectrum=ws.query_params.get("spectrum", "1") != "0")
        client.send_json(hub.hello())
        hub.clients.add(client)
        sender = asyncio.create_task(client.run_sender())
        log.info("client connected (%d total)", len(hub.clients))
        try:
            while not client.closed:
                text = await ws.receive_text()
                await handle(client, text)
        except (WebSocketDisconnect, RuntimeError):
            pass
        finally:
            client.closed = True
            client.wake.set()
            hub.clients.discard(client)
            hub.update_audio_wanted()
            sender.cancel()
            log.info("client disconnected (%d left)", len(hub.clients))

    async def handle(client: Client, text: str) -> None:
        mid = None
        try:
            msg = parse_client_message(text)
            mid = msg.get("id")
            kind = msg["type"]
            if kind == "set":
                new = await asyncio.to_thread(station.update, msg["params"])
                client.send_json({"type": "ack", "id": mid, "settings": new.to_json()})
            elif kind == "record_start":
                status = await asyncio.to_thread(station.start_recording, msg["format"])
                client.send_json({"type": "ack", "id": mid, "recording": status})
            elif kind == "record_stop":
                status = await asyncio.to_thread(station.stop_recording)
                client.send_json({"type": "ack", "id": mid, "recording": status})
            elif kind == "subscribe":
                client.spectrum = msg.get("spectrum", client.spectrum)
                if not client.spectrum:
                    client.frame = None
                client.audio = msg.get("audio", client.audio)
                if not client.audio:
                    client.audio_frames.clear()
                hub.update_audio_wanted()
                client.send_json({"type": "ack", "id": mid})
            elif kind in SCHEDULE_MESSAGES:
                if auto is None:
                    raise ProtocolError("unknown_type", "this station has no schedule")
                if kind == "schedule_set":
                    state = await asyncio.to_thread(auto.set_config, msg["params"])
                elif kind == "schedule_satellite":
                    state = await asyncio.to_thread(auto.put_satellite, msg["satellite"])
                elif kind == "schedule_remove":
                    state = await asyncio.to_thread(auto.drop_satellite, msg["norad_id"])
                else:
                    state = await asyncio.to_thread(auto.set_pass_action, msg["norad_id"], msg["aos"], msg["action"])
                client.send_json({"type": "ack", "id": mid, "schedule": state})
            elif kind in DECODE_MESSAGES:
                if decoder is None:
                    raise ProtocolError("unknown_type", "this station does not decode")
                if kind == "decode_recording":
                    state = await asyncio.to_thread(decoder.enqueue, msg["name"], msg.get("pipeline") or None)
                else:
                    state = await asyncio.to_thread(decoder.cancel, msg["name"])
                client.send_json({"type": "ack", "id": mid, "decode": state})
            elif kind == "ping":
                client.send_json({"type": "pong", "id": mid})
        except ProtocolError as exc:
            client.send_json({"type": "error", "id": mid, "code": exc.code, "message": exc.message, "field": exc.field})
        except SettingsError as exc:
            client.send_json({"type": "error", "id": mid, "code": "invalid_setting", "message": exc.message, "field": exc.field})
        except (RuntimeError, ValueError, OSError) as exc:
            client.send_json({"type": "error", "id": mid, "code": "failed", "message": str(exc)})

    return app
