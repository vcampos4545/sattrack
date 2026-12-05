# sattrack station

A small service for the Raspberry Pi that holds the RTL-SDR. It owns the
dongle, computes the spectrum on the Pi and streams it to the sattrack web
app's **Station** view, and records raw IQ to the Pi's own disk. The browser
only sends commands, draws and plays audio; raw samples never cross the
network while streaming.

- Tuning, sample rate, gain (manual or AGC), PPM correction, bias-tee.
- Spectrum computed on the Pi (windowed FFT, averaged, dBFS), sent as compact
  binary frames at a bounded rate (4 KiB per frame at FFT 2048).
- FM demodulation on the Pi (wideband broadcast and narrowband) at any frequency
  in the received band, streamed as 48 kHz mono PCM while someone listens.
- Recording to cu8, cs16, cf32 or 16-bit stereo WAV (SatDump's `wav16`), each
  with a SigMF `.sigmf-meta` sidecar. SatDump-style file names.
- Automatic recording: the Pi predicts passes itself and records scheduled
  satellites with no browser open (see
  [Automatic recording](#automatic-recording)).
- A separate reader thread, spectrum thread, audio thread and writer thread, so
  FFT work, demodulation, a slow SD card or a slow browser never make the
  reader miss samples.
- Several browsers can connect at once; they share one device state.
- `--simulate` runs without hardware: noise plus test signals at 137.5, 137.62
  and 137.9 MHz, and two FM stations to listen to: narrowband at 137.75 MHz
  (1 kHz tone) and wideband at 138.2 MHz (440 Hz tone).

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

Pi OS points pip at [piwheels](https://www.piwheels.org/), so numpy and sgp4
install as prebuilt wheels. After updating the repo, run `pip install .` again:
a new version may need another package.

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
| `--state-dir` | `~/.local/share/sattrack-station` | Where the schedule and cached orbital elements are kept. |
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

Run the installer from the `station` directory as the user who owns the
checkout (it asks for sudo). It writes
`/etc/systemd/system/sattrack-station.service` from
[`systemd/sattrack-station.service.in`](systemd/sattrack-station.service.in),
filled in with your user name, your home directory and this checkout's
location, then enables and starts the service. Recordings go to that user's
`~/sattrack-recordings`. Run it again after moving the checkout; it is safe to
repeat.

```sh
# Optional, first: token and extra options (the installer never changes this file)
sudo tee /etc/default/sattrack-station <<'EOF'
SATTRACK_STATION_TOKEN=change-me-to-a-long-random-string
SATTRACK_STATION_ARGS=--allow-origin http://192.168.1.20:5173
EOF
systemd/install-service.sh
systemd/install-service.sh --print         # only show the unit it would write
journalctl -u sattrack-station -f          # logs
```

The service retries the dongle every 3 seconds if it is unplugged or busy, so
it can start before the dongle is ready. Stopping the service finishes and
closes a running recording first.

## Listening to FM

In the Station view, set the listening frequency and press **Play audio**.

- **Listening frequency (VFO).** It can be anywhere in the received band and is
  separate from the center frequency. Click the spectrum or waterfall to set
  it, or type it in "Listen at". The amber marker shows it, as wide as the
  filter. **Shift+click centers the receiver instead**; the "Click sets" toggle
  above the spectrum swaps the two, which is also how to center on a touch
  screen. Dragging and the wheel move the center as before, and the listening
  frequency stays put until it would leave the band.
- **WFM** is for broadcast stations: 180 kHz filter, 15 kHz mono audio, 75 us
  de-emphasis (the Americas and South Korea; elsewhere, where broadcasters use
  50 us, treble is slightly dull). **NFM** is for NOAA APT, weather radio and
  ham: 12.5 kHz filter, flat audio. Use about 36 kHz for NOAA APT.
- **Bandwidth** is adjustable: 60 to 220 kHz in WFM, 3 to 60 kHz in NFM.
- **Squelch** silences the audio while the level in the filter is below the
  threshold; the current level is shown next to it.
- Frequency, mode, bandwidth and squelch belong to the station, so every
  browser hears the same thing. Volume and mute are per browser.
- The browser keeps about 0.2 s of audio to ride out network jitter (0.4 s at
  250 ksps, whose USB transfers are long). If the link stalls it buffers again,
  and it skips ahead rather than stay late. Buffer, underruns and lost frames
  are shown while playing.
- An RTL-SDR has a spike exactly at its center frequency. For a weak signal,
  tune the center 100 kHz or so away and listen off-center.

**Secure pages.** Browsers allow the audio player (AudioWorklet) only on
`https://` pages and on `http://localhost` / `http://127.0.0.1`. The station
itself can be anywhere, but run SatTrack on the computer you listen on (its dev
server or `npm run preview`); opened from another computer by IP address, all
of the Station view works except audio, which says why.

## Automatic recording

Set it up in the Station view's **Automatic recording** panel. From then on the
Pi does it alone: no browser needs to be open, and the schedule survives
restarts and power cuts. A pass in progress when the service starts is recorded
from there.

1. **Station location.** "Use SatTrack's observer location" copies the one set
   in the Tracking view.
2. **Satellites.** Add from the catalog search or the Tracked list. Meteor-M2-x
   start with the LRPT preset (137.9 MHz, 1.024 Msps, cu8, 33.8 dB, peak at
   least 15 degrees); others start with the receiver's current tuning. Set frequency,
   rate, format, gain or AGC, bias-tee, priority and minimum peak elevation per
   satellite. If your LNA is powered by the bias-tee, turn it on here too.
3. Turn the switch **on**. The list shows what will be recorded and, for passes
   that will not be, why.

What happens when things collide (details in
[PROTOCOL.md](PROTOCOL.md#automatic-recording)):

- **Two passes at once:** higher priority, then higher peak. A few seconds of
  overlap at the horizon shorten the lower one instead of skipping it.
- **You are tuned elsewhere or listening:** the pass retunes the receiver at its
  start, locks the center frequency, and puts your settings back afterwards. The
  panel counts down to it. *Skip* a pass to keep the receiver, or *Stop* it.
- **You are recording:** the pass waits for you and records what is left. To let
  passes win, choose "stop it and record the pass", or press *Take over* on one.

Orbital elements come from CelesTrak, at most once per 2 hours per satellite
(normally every 6 hours), and are cached, so the Pi keeps going offline. Their
age is shown; after a week offline expect AOS to be some seconds off.

The Pi's clock decides when passes start. Keep NTP on (the Pi OS default). The
panel warns if the Pi's clock differs from your computer's. Disk: a 15 minute
pass at 1.024 Msps in cu8 is about 1.8 GB, and nothing is deleted
automatically.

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

Under `--simulate` the schedule works as on a real Pi: real time, real passes,
simulated samples. Use another `--state-dir` to keep tests apart from a real
schedule.

The station also runs on macOS and Linux desktops (`brew install librtlsdr`
for a real dongle on macOS).

```sh
cd station
python3 -m venv .venv
.venv/bin/pip install -e '.[test]'
.venv/bin/python -m pytest              # spectrum, demodulator, settings, recording formats, protocol, librtlsdr binding, passes, schedule, elements
.venv/bin/sattrack-station --simulate   # then connect from `npm run dev`
```

Layout:

```text
sattrack_station/
  __main__.py   command line, starts uvicorn
  server.py     FastAPI app: HTTP routes, WebSocket, per-client send queues
  station.py    shared state, reader, spectrum and audio threads
  settings.py   settings, limits, patch validation
  spectrum.py   FFT, dBFS scaling, binary frame encoding
  demod.py      FM channel filter, demodulator, resampler, binary audio frame
  passes.py     SGP4 look angles, AOS / LOS search
  elements.py   CelesTrak downloads and their cache
  schedule.py   schedule settings, validation, conflict resolution (pure)
  autorecord.py runs the schedule: starts and stops pass recordings
  storage.py    atomic JSON state files
  recording.py  formats, writer thread, SigMF sidecar, listing
  sources.py    real RTL-SDR source and the simulator
  rtlsdr.py     minimal ctypes binding for librtlsdr
tests/          pytest suites
systemd/        unit template and installer
```
