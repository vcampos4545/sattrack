"""Command line entry point: ``python -m sattrack_station`` or ``sattrack-station``."""

from __future__ import annotations

import argparse
import logging
import os
from pathlib import Path

from . import __version__
from .autorecord import AutoRecorder
from .decode import DEFAULT_TIMEOUT_S, Decoder
from .elements import ElementsStore
from .recording import Recorder
from .server import DEFAULT_ORIGINS, ServerConfig, create_app
from .settings import SettingsError, StationSettings, apply_patch
from .sources import RtlSdrSource, SimulatedSource
from .station import Station


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="sattrack-station",
        description="RTL-SDR station for sattrack: live spectrum over WebSocket and IQ recording to local disk. "
        "Meant for a trusted home network.",
    )
    p.add_argument("--host", default=os.environ.get("SATTRACK_STATION_HOST", "0.0.0.0"), help="bind address (default 0.0.0.0, all interfaces)")
    p.add_argument("--port", type=int, default=int(os.environ.get("SATTRACK_STATION_PORT", "8765")), help="port (default 8765)")
    p.add_argument("--simulate", action="store_true", help="use a simulated SDR (noise and test signals near 137 MHz)")
    p.add_argument("--device-index", type=int, default=0, help="RTL-SDR device index (default 0)")
    p.add_argument(
        "--recordings-dir",
        type=Path,
        default=Path(os.environ.get("SATTRACK_STATION_RECORDINGS", Path.home() / "sattrack-recordings")),
        help="where recordings are written (default ~/sattrack-recordings)",
    )
    p.add_argument(
        "--state-dir",
        type=Path,
        default=Path(os.environ.get("SATTRACK_STATION_STATE", Path.home() / ".local" / "share" / "sattrack-station")),
        help="where the schedule and cached orbital elements are kept (default ~/.local/share/sattrack-station)",
    )
    p.add_argument(
        "--token",
        default=os.environ.get("SATTRACK_STATION_TOKEN") or None,
        help="shared token clients must send (default: $SATTRACK_STATION_TOKEN; none = open)",
    )
    p.add_argument(
        "--allow-origin",
        action="append",
        default=None,
        metavar="ORIGIN",
        help="web app origin allowed to connect, e.g. http://192.168.1.20:5173 (repeatable; '*' allows any). "
        f"Default: {', '.join(DEFAULT_ORIGINS)}",
    )
    p.add_argument("--min-free-mb", type=int, default=512, help="stop recording when free space drops below this (default 512)")
    p.add_argument("--buffer-mb", type=int, default=256, help="memory for samples waiting to be written (default 256)")
    p.add_argument(
        "--satdump",
        default=os.environ.get("SATTRACK_STATION_SATDUMP", "satdump"),
        help="SatDump command or path, for decoding passes on the Pi (default: satdump on PATH)",
    )
    p.add_argument(
        "--decode-timeout-min",
        type=float,
        default=DEFAULT_TIMEOUT_S / 60,
        help=f"stop a SatDump job that runs longer than this (default {DEFAULT_TIMEOUT_S / 60:g})",
    )
    p.add_argument("--freq", type=float, default=137.9, help="initial center frequency, MHz (default 137.9)")
    p.add_argument("--rate", type=int, default=1_024_000, help="initial sample rate, S/s (default 1024000)")
    p.add_argument("--gain", default="33.8", help="initial gain in dB, or 'auto' (default 33.8)")
    p.add_argument("--log-level", default="info", choices=["debug", "info", "warning", "error"])
    p.add_argument("--version", action="version", version=f"sattrack-station {__version__}")
    return p


def main(argv: list[str] | None = None) -> None:
    args = build_parser().parse_args(argv)
    logging.basicConfig(level=args.log_level.upper(), format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    patch: dict = {"center_freq_hz": args.freq * 1e6, "vfo_freq_hz": args.freq * 1e6, "sample_rate_hz": args.rate}
    if args.gain == "auto":
        patch["gain_mode"] = "auto"
    else:
        patch["gain_db"] = float(args.gain)
    try:
        settings = apply_patch(StationSettings(), patch, gains_db=[], recording=False)
    except SettingsError as exc:
        raise SystemExit(f"invalid initial setting: {exc}") from None
    source = SimulatedSource() if args.simulate else RtlSdrSource(args.device_index)
    recorder = Recorder(
        args.recordings_dir.expanduser(),
        min_free_bytes=args.min_free_mb * 1024**2,
        max_buffer_bytes=args.buffer_mb * 1024**2,
    )
    station = Station(source, recorder, settings)
    state_dir = args.state_dir.expanduser()
    decoder = Decoder(
        recorder.directory,
        state_dir / "decode-queue.json",
        satdump=args.satdump,
        timeout_s=args.decode_timeout_min * 60,
        active_recording=lambda: (st := recorder.status()) and st["name"],
    )
    auto = AutoRecorder(station, ElementsStore(state_dir / "elements.json"), state_dir / "schedule.json", decoder=decoder)
    origins = tuple(args.allow_origin) if args.allow_origin else DEFAULT_ORIGINS
    app = create_app(station, ServerConfig(token=args.token, allowed_origins=origins), auto=auto, decoder=decoder)
    log = logging.getLogger("sattrack_station")
    log.info(
        "sattrack-station %s on %s:%d (%s), recordings in %s, token %s, SatDump %s",
        __version__,
        args.host,
        args.port,
        "simulated SDR" if args.simulate else f"RTL-SDR #{args.device_index}",
        recorder.directory,
        "required" if args.token else "not set",
        decoder.state()["satdump"] or "not found (passes are not decoded)",
    )
    import uvicorn

    uvicorn.run(app, host=args.host, port=args.port, log_level=args.log_level, ws_max_size=64 * 1024)


if __name__ == "__main__":
    main()
