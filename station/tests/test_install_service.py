"""The systemd installer renders the unit for whoever runs it, not a fixed user."""

import getpass
import os
import shutil
import subprocess
from pathlib import Path

import pytest

STATION_DIR = Path(__file__).resolve().parents[1]
SCRIPT = STATION_DIR / "systemd" / "install-service.sh"

pytestmark = pytest.mark.skipif(shutil.which("sh") is None, reason="needs a POSIX shell")


def run(*args, env=None):
    return subprocess.run(
        ["sh", str(SCRIPT), *args], capture_output=True, text=True, env=env, check=False
    )


def unit_settings(text):
    settings = {}
    for line in text.splitlines():
        if line and not line.startswith(("#", "[")) and "=" in line:
            key, value = line.split("=", 1)
            settings[key] = value
    return settings


def test_print_renders_for_the_invoking_user():
    user = getpass.getuser()
    home = os.path.expanduser(f"~{user}")
    result = run("--print")
    assert result.returncode == 0, result.stderr

    unit = result.stdout
    assert not any(token in unit for token in ("@USER@", "@HOME@", "@STATION_DIR@"))
    assert "/home/pi" not in unit

    settings = unit_settings(unit)
    assert settings["User"] == user
    assert settings["SupplementaryGroups"] == "plugdev"
    assert settings["WorkingDirectory"] == str(STATION_DIR)
    assert settings["EnvironmentFile"] == "-/etc/default/sattrack-station"
    assert settings["ExecStart"] == (
        f'"{STATION_DIR}/.venv/bin/sattrack-station" '
        f'--recordings-dir "{home}/sattrack-recordings" $SATTRACK_STATION_ARGS'
    )


def test_sudo_user_wins_over_the_current_user():
    # Under sudo the service belongs to whoever called sudo, not root.
    env = dict(os.environ, SUDO_USER="root")
    result = run("--print", env=env)
    assert result.returncode == 0, result.stderr
    assert unit_settings(result.stdout)["User"] == "root"


def test_rejects_unsafe_user_names():
    for name in ("a b", "-x", "x;y", "a/b"):
        result = run("--print", "--user", name)
        assert result.returncode != 0
        assert "invalid user name" in result.stderr


def test_rejects_unknown_user():
    result = run("--print", "--user", "sattrack-no-such-user")
    assert result.returncode != 0
    assert "no such user" in result.stderr


def test_refuses_to_install_for_root_before_touching_anything():
    result = run("--user", "root")
    assert result.returncode != 0
    assert "refusing to run the service as root" in result.stderr
