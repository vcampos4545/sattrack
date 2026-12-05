#!/bin/sh
# Install the sattrack station as a systemd service for the user running this
# script (the one who called sudo, if run with sudo), using this checkout and
# its .venv. Safe to run again, for example after moving the repo. Never
# touches /etc/default/sattrack-station.
#
#   systemd/install-service.sh               install, enable and (re)start
#   systemd/install-service.sh --user NAME   run the service as NAME instead
#   systemd/install-service.sh --print       only print the unit, change nothing
set -eu

usage() {
    sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'
}

die() {
    echo "install-service: $*" >&2
    exit 1
}

script_dir=$(cd "$(dirname "$0")" && pwd -P)
station_dir=$(dirname "$script_dir")
template="$script_dir/sattrack-station.service.in"
unit_path=/etc/systemd/system/sattrack-station.service

user=""
print_only=0
while [ $# -gt 0 ]; do
    case "$1" in
        --user) [ $# -ge 2 ] || die "--user needs a name"; user=$2; shift 2 ;;
        --user=*) user=${1#--user=}; shift ;;
        --print) print_only=1; shift ;;
        -h|--help) usage; exit 0 ;;
        *) die "unknown option: $1 (see --help)" ;;
    esac
done

if [ -z "$user" ]; then
    user=${SUDO_USER:-$(id -un)}
fi
case "$user" in
    ""|-*|*[!A-Za-z0-9._-]*) die "invalid user name: '$user'" ;;
esac
if [ "$user" = root ] && [ "$print_only" -eq 0 ]; then
    die "refusing to run the service as root; run this as your normal user (it uses sudo) or pass --user NAME"
fi

if command -v getent >/dev/null 2>&1; then
    home=$(getent passwd "$user" | cut -d: -f6)
else
    home=$(eval "echo ~$user")   # user name validated above
fi
case "$home" in
    /*) ;;
    *) die "no such user: $user" ;;
esac

# Values go into the unit inside double quotes or as whole-line settings; keep
# out characters systemd or sed would interpret.
for path in "$station_dir" "$home"; do
    case "$path" in
        *[\"\\\$%\|\&]*) die "path has characters a systemd unit cannot hold safely: $path" ;;
    esac
done

render() {
    sed -e "s|@USER@|$user|g" \
        -e "s|@HOME@|$home|g" \
        -e "s|@STATION_DIR@|$station_dir|g" \
        "$template"
}

if [ "$print_only" -eq 1 ]; then
    render
    exit 0
fi

if [ "$(id -u)" -ne 0 ]; then
    # SUDO_USER then names the invoking user, unless --user was given.
    exec sudo -- "$script_dir/install-service.sh" --user "$user"
fi

[ -x "$station_dir/.venv/bin/sattrack-station" ] ||
    die "$station_dir/.venv/bin/sattrack-station not found; create the venv and pip install first (README step 3)"

if command -v getent >/dev/null 2>&1 && ! getent group plugdev >/dev/null; then
    die "group plugdev does not exist; install the rtl-sdr package first (README step 1)"
fi

tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
render >"$tmp"
install -m 0644 "$tmp" "$unit_path"
echo "wrote $unit_path (User=$user, $station_dir)"

systemctl daemon-reload
systemctl enable sattrack-station
# restart, not start: a running service picks up the new unit.
systemctl restart sattrack-station
systemctl --no-pager --lines=0 status sattrack-station || true
