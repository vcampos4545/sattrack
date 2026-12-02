"""Small JSON state files, written atomically so a power cut never leaves half a file."""

from __future__ import annotations

import json
import logging
import os
from pathlib import Path
from typing import Any

log = logging.getLogger(__name__)


def read_json(path: Path) -> Any | None:
    """Parsed file, or None if it does not exist. A damaged file is kept as ``<name>.bad``."""
    try:
        text = path.read_text()
    except FileNotFoundError:
        return None
    try:
        return json.loads(text)
    except ValueError as exc:
        set_aside(path, str(exc))
        return None


def set_aside(path: Path, why: str) -> None:
    bad = path.with_name(path.name + ".bad")
    log.error("%s is unreadable (%s); moved to %s", path, why, bad)
    os.replace(path, bad)


def write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    with open(tmp, "w") as f:
        json.dump(data, f, indent=2)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)
