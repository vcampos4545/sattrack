# sattrack station

A small service for the Raspberry Pi that holds the RTL-SDR. It owns the
dongle, computes the spectrum on the Pi and streams it to the sattrack web
app's **Station** view, and records raw IQ to the Pi's own disk. The browser
only sends commands and draws; raw samples never cross the network while
streaming.

- Tuning, sample rate, gain (manual or AGC), PPM correction, bias-tee.
- Spectrum computed on the Pi (windowed FFT, averaged, dBFS), sent as compact
  binary frames at a bounded rate (4 KiB per frame at FFT 2048).
- Recording to cu8, cs16, cf32 or 16-bit stereo WAV (SatDump's `wav16`), each
  with a SigMF `.sigmf-meta` sidecar. SatDump-style file names.
- A separate reader thread, spectrum thread and writer thread, so FFT work, a
  slow SD card or a slow browser never make the reader miss samples.
- Several browsers can connect at once; they share one device state.
- `--simulate` runs without hardware: noise plus test signals at 137.5,
  137.62 and 137.9 MHz.

The wire protocol is in [PROTOCOL.md](PROTOCOL.md).

> **Trusted network only.** The station speaks plain HTTP and WebSocket. Use
> it on your home LAN, set a token if other people share the network, and do
> not forward its port to the internet.

## Raspberry Pi setup

Tested on Raspberry Pi OS (Debian 12 "Bookworm" and newer, Python 3.11+).
Any Pi 3 or later is enough; a Pi 4 or 5 has headroom for 2.4 Msps.

### 1. Packages

```sh
sudo apt update
sudo apt install -y rtl-sdr librtlsdr-dev python3-venv python3-dev git
```

`rtl-sdr` provides `librtlsdr` and a udev rule that gives the `plugdev` group
access to the dongle (the default `pi` user is in it). For an **RTL-SDR Blog
V4**, build the [rtl-sdr-blog driver](https://github.com/rtlsdrblog/rtl-sdr-blog)
instead: Debian's librtlsdr does not support the V4's R828D tuner setup.

The station loads librtlsdr directly with ctypes and does not need pyrtlsdr.
Bias-tee needs librtlsdr 0.6 or newer; the station reports it as unsupported
otherwise.

### 2. Keep the DVB-T driver off the dongle

Linux claims RTL2832U dongles as TV tuners by default. Blacklist that driver:

```sh
sudo tee /etc/modprobe.d/blacklist-rtlsdr.conf <<'EOF'
blacklist dvb_usb_rtl28xxu
blacklist rtl2832
blacklist rtl2830
blacklist rtl2832_sdr
EOF
sudo modprobe -r dvb_usb_rtl28xxu rtl2832_sdr rtl2832 2>/dev/null; true
```

Unplug and replug the dongle (or reboot), then check:

```sh
rtl_test -t      # should find the device and print its tuner; Ctrl-C to stop
```

If `rtl_test` says "usb_open error -3", the udev rule is missing. Add one and
replug:

```sh
echo 'SUBSYSTEM=="usb", ATTRS{idVendor}=="0bda", ATTRS{idProduct}=="2838", GROUP="plugdev", MODE="0660"' \
  | sudo tee /etc/udev/rules.d/20-rtlsdr.rules
sudo udevadm control --reload-rules
```

### 3. Install the station

```sh
git clone https://github.com/vcampos4545/sattrack.git ~/sattrack
cd ~/sattrack/station
python3 -m venv .venv
.venv/bin/pip install .
```

Pi OS points pip at [piwheels](https://www.piwheels.org/), so numpy installs
as a prebuilt wheel.

### 4. Run it

```sh
.venv/bin/sattrack-station                 # real dongle, port 8765
.venv/bin/sattrack-station --simulate      # no hardware needed
```

Then open sattrack, go to **Station** in the header, enter the Pi's host name
(for example `raspberrypi.local`) or IP, and connect.

Useful options (`--help` lists all):

| Option | Default | Meaning |
|---|---|---|
| `--host` | `0.0.0.0` | Bind address. `127.0.0.1` for local only. |
| `--port` | `8765` | Port. |
| `--recordings-dir` | `~/sattrack-recordings` | Where recordings go. |
| `--token` | `$SATTRACK_STATION_TOKEN` | Shared token clients must send. None means open. |
| `--allow-origin` | `http://localhost:5173` and `:4173` (also `127.0.0.1`) | Web app origin allowed to connect. Repeat for more, `*` for any. |
| `--min-free-mb` | `512` | Recording stops below this much free space and will not start under it. |
| `--buffer-mb` | `256` | Memory for samples waiting to be written. |
| `--freq`, `--rate`, `--gain` | `137.9`, `1024000`, `33.8` | Settings at startup (MHz, S/s, dB or `auto`). |
| `--device-index` | `0` | Which dongle, if several are plugged in. |
| `--simulate` | off | Simulated SDR. |

**Allowed origins.** The browser page that connects must be on the allowlist.
If you open sattrack's dev server from another computer, for example
`http://192.168.1.20:5173`, start the station with
`--allow-origin http://192.168.1.20:5173`. A page served over **https** cannot
open the station's plain `ws://` connection (browsers block mixed content), so
run sattrack from `http://` (the dev server or `npm run preview`) when you use
the Station view.

### 5. Start on boot (systemd)

[`systemd/sattrack-station.service`](systemd/sattrack-station.service) assumes
user `pi` and the repo in `/home/pi/sattrack`; edit `User` and the paths if
yours differ.

```sh
sudo cp systemd/sattrack-station.service /etc/systemd/system/
# Optional: token and extra options
sudo tee /etc/default/sattrack-station <<'EOF'
SATTRACK_STATION_TOKEN=change-me-to-a-long-random-string
SATTRACK_STATION_ARGS=--allow-origin http://192.168.1.20:5173
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now sattrack-station
journalctl -u sattrack-station -f          # logs
```

The service retries the dongle every 3 seconds if it is unplugged or busy, so
it can start before the dongle is ready. Stopping the service finishes and
closes a running recording first.

## Recording notes

- **Formats and size per second** at 1.024 Msps: cu8 2 MB/s, cs16 and WAV
  4 MB/s, cf32 8 MB/s. A 15-minute Meteor pass in cu8 is about 1.8 GB.
- **cu8** is what the dongle produces, so it is the smallest and costs the Pi
  nothing to convert. SatDump reads it directly (baseband format `cu8`).
- **WAV** is SatDump's `wav16`: 16-bit stereo, I left, Q right. Its RIFF
  header is limited to 4 GiB (about 17 minutes at 1.024 Msps); past that the
  sizes read "to end of file". Use cs16 if a tool needs exact sizes.
- **cf32** at high rates writes a lot (19 MB/s at 2.4 Msps); many SD cards
  cannot keep up. Prefer cu8 and convert later, or record to a USB SSD.
- File names follow SatDump's convention in UTC:
  `2026-12-01_16-04-56_1024000SPS_137900000Hz.cu8`. SatDump reads the sample
  rate and frequency from them.
- The `.sigmf-meta` sidecar records frequency, rate, format, gain, PPM,
  bias-tee, start and end time (UTC), sample count, dropped samples and why
  the recording stopped. Retunes during a recording become extra capture
  segments. See [PROTOCOL.md](PROTOCOL.md#recordings-on-disk).
- To decode a Meteor-M LRPT pass in SatDump: Offline processing, pipeline
  "METEOR M2-x LRPT 72k", baseband format `cu8` (or `wav16`), sample rate
  1.024e6, and the downloaded file.

## Development

The station also runs on macOS and Linux desktops (`brew install librtlsdr`
for a real dongle on macOS).

```sh
cd station
python3 -m venv .venv
.venv/bin/pip install -e '.[test]'
.venv/bin/python -m pytest              # spectrum, settings, recording formats, protocol, librtlsdr binding
.venv/bin/sattrack-station --simulate   # then connect from `npm run dev`
```

Layout:

```text
sattrack_station/
  __main__.py   command line, starts uvicorn
  server.py     FastAPI app: HTTP routes, WebSocket, per-client send queues
  station.py    shared state, reader and spectrum threads
  settings.py   settings, limits, patch validation
  spectrum.py   FFT, dBFS scaling, binary frame encoding
  recording.py  formats, writer thread, SigMF sidecar, listing
  sources.py    real RTL-SDR source and the simulator
  rtlsdr.py     minimal ctypes binding for librtlsdr
tests/          pytest suites
systemd/        unit file
```
