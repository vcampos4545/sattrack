"""A stand-in for SatDump's command line. What it does depends on the pipeline id.

``satdump <pipeline> baseband <input> <output_dir> [--options]``:
- ``fake_ok`` (and ``meteor_m2-x_lrpt``, for end-to-end tests of the app): writes
  two images under the output directory and exits 0.
- ``fake_fail``: logs an error and exits 3.
- ``fake_noimage``: exits 0 without making an image.
- ``fake_slow``: sleeps for a minute (to be cancelled, timed out or interrupted).
Every run writes its arguments to ``<output_dir>/argv.json``.
"""

import json
import struct
import sys
import time
import zlib
from pathlib import Path


def png(width: int = 96, height: int = 64) -> bytes:
    """A small gray gradient, as a valid PNG."""

    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    rows = b"".join(b"\0" + bytes((x * 255 // width + y) % 256 for x in range(width)) for y in range(height))
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 0, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(rows))
        + chunk(b"IEND", b"")
    )


def main() -> int:
    pipeline, level, src, out = sys.argv[1:5]
    out_dir = Path(out)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "argv.json").write_text(json.dumps(sys.argv[1:]))
    print(f"\x1b[32mStarting {pipeline} on {level} {src}\x1b[0m", flush=True)
    if pipeline in ("fake_ok", "meteor_m2-x_lrpt"):
        (out_dir / "MSU-MR").mkdir(exist_ok=True)
        (out_dir / "MSU-MR" / "MSU-MR-1.png").write_bytes(png())
        (out_dir / "MSU-MR" / "msu_mr_rgb_221.png").write_bytes(png())
        print("Done! Goodbye", flush=True)
        return 0
    if pipeline == "fake_fail":
        print("Progress 10%\rProgress 50%\rerror: could not find sync", flush=True)
        return 3
    if pipeline == "fake_noimage":
        print("Done, but nothing was decoded", flush=True)
        return 0
    if pipeline == "fake_slow":
        time.sleep(60)
        return 0
    print(f"unknown pipeline {pipeline}", flush=True)
    return 1


if __name__ == "__main__":
    sys.exit(main())
