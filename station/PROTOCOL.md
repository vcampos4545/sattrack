# sattrack station protocol, version 1

The station is an HTTP server with one WebSocket endpoint. The WebSocket
carries control commands, status, binary spectrum frames and demodulated FM
audio. Plain HTTP lists,
downloads and deletes recordings and the images decoded from them. Raw IQ
never goes over the network while streaming; it only leaves the Pi when you
download a finished recording.

All clients share one device: a change made by one client is broadcast to all.

Default address: `http://<pi>:8765`, WebSocket `ws://<pi>:8765/ws`.

## Authentication and origins

- **Token.** If the station runs with `--token` (or `SATTRACK_STATION_TOKEN`),
  every request except `GET /api/health` needs it:
  - WebSocket: `?token=<token>` in the URL (browsers cannot set headers on a
    WebSocket).
  - HTTP: `Authorization: Bearer <token>`, or `?token=<token>` (used by
    download links, which cannot send headers).
  The token is compared in constant time. Without `--token` the station is
  open to anyone who can reach it.
- **Origins.** Browsers send an `Origin` header. HTTP requests get CORS
  headers only for allowed origins, and a WebSocket from another origin is
  refused, so a random web page cannot drive the SDR from a browser on your
  network. Default allowed origins: `http://localhost:5173`,
  `http://127.0.0.1:5173`, `http://localhost:4173`, `http://127.0.0.1:4173`.
  Add others with `--allow-origin`. Clients that send no `Origin` (scripts,
  curl) are not affected.

Plain HTTP, no TLS: the station is for a trusted home network. Do not expose
the port to the internet.

## HTTP

| Method and path | Auth | Answer |
|---|---|---|
| `GET /api/health` | no | `{"ok": true, "server": "sattrack-station 0.1.0", "protocol": 1, "auth_required": false}` |
| `GET /api/recordings` | yes | `{"recordings": [Recording...], "disk": Disk}`, newest first |
| `GET /api/recordings/{name}` | yes | The data file as an attachment. `409` while that recording is still being written. |
| `GET /api/recordings/{name}/meta` | yes | The `.sigmf-meta` sidecar (JSON). `404` if the file has none. |
| `DELETE /api/recordings/{name}` | yes | Deletes the data file and its sidecar: `{"deleted": [names]}`. `409` while recording or while its decode is queued or running. Broadcasts `recordings_changed`. Decoded images are not touched. |
| `GET /api/decodes` | yes | `{"decodes": [Decode...], "decode": DecodeState}`, newest first. `404` on a station that does not decode. See [Decoding on the station](#decoding-on-the-station). |
| `GET /api/decodes/{id}/files/{path}` | yes | A file of a decode: an image (`.png`, `.jpg`), `satdump.log` or a `.json`. Inline; with `?download=1` as an attachment. `404` for anything else. |
| `DELETE /api/decodes/{id}` | yes | Deletes a decode's directory (images, log, result): `{"deleted": [id]}`. `409` while it is queued or running. The recording is not touched. |

`{name}` is the data file name exactly as listed. Names with path parts are
refused with `400`. Errors use FastAPI's shape: `{"detail": "message"}` with
`400`, `401`, `404` or `409`.

**Recording** (list entry):

```json
{
  "name": "2026-12-01_16-04-56_1024000SPS_137900000Hz.cu8",
  "meta_name": "2026-12-01_16-04-56_1024000SPS_137900000Hz.sigmf-meta",
  "format": "cu8",
  "datatype": "cu8",
  "center_freq_hz": 137900000,
  "sample_rate_hz": 1024000,
  "gain_mode": "manual",
  "gain_db": 33.8,
  "start": "2026-12-01T16:04:56.324Z",
  "end": "2026-12-01T16:19:02.010Z",
  "sample_count": 866304000,
  "dropped_samples": 0,
  "stop_reason": "stopped by user",
  "size_bytes": 1732608000,
  "missing_data": false,
  "active": false,
  "retunes": 0,
  "pass": null,
  "decode": null
}
```

`decode` is `null` unless the recording was queued for decoding or decoded:
`{"id": "2026-12-01_16-04-56_1024000SPS_137900000Hz", "status": "succeeded",
"pipeline": "meteor_m2-x_lrpt", "images": 12, "raw_deleted": true, "error":
null}` (`status` as in [Decode](#decoding-on-the-station)). After a successful
decode the raw file may be gone: then `missing_data` is `true`,
`size_bytes` is `null` and `decode.raw_deleted` says why.

`pass` is set for automatic recordings: `{"satellite_name": "METEOR-M2 3",
"norad_id": 57166, "aos": "2026-12-01T16:05:06.300Z", "los":
"2026-12-01T16:18:51.900Z", "max_elevation_deg": 61.2}`.

A data file in a known format without a sidecar (copied in by hand) is listed
with `meta_name: null` and most fields `null`. `center_freq_hz` is the
frequency at the start; `retunes` counts later frequency changes (see the
sidecar's `captures`).

**Disk**: `{"path": "/home/station/sattrack-recordings", "free_bytes": 9045270528, "total_bytes": 31268536320, "min_free_bytes": 536870912}`.

## WebSocket

Connect to `/ws`. Query parameters:

- `token`: see above.
- `spectrum=0`: do not send spectrum frames until the client subscribes.
  Default `1`.

Text messages are JSON objects with a `type`. Binary messages are spectrum or
audio frames, told apart by their first byte; ignore kinds you do not know.
Audio is never sent until a client subscribes to it. Client messages larger than 16 KiB are refused.

### Connection refusals

The server accepts the socket, sends one `error` message and closes:

| Close code | Error `code` | Meaning |
|---|---|---|
| 4401 | `unauthorized` | Missing or wrong token |
| 4403 | `forbidden_origin` | The page's origin is not allowed (`--allow-origin`) |

They are sent after accepting because a browser reports a refused handshake
only as close code 1006, which looks the same as "station offline".

### Server to client

**`hello`**, first message after connecting:

```json
{
  "type": "hello",
  "protocol": 1,
  "server": "sattrack-station 0.1.0",
  "capabilities": {
    "sample_rates_hz": [250000, 1024000, 1200000, 1536000, 1800000, 1920000, 2048000, 2400000, 2560000, 2880000, 3200000],
    "sample_rate_ranges_hz": [[225001, 300000], [900001, 3200000]],
    "freq_range_hz": [24000000, 1766000000],
    "ppm_range": [-200, 200],
    "fft_sizes": [256, 512, 1024, 2048, 4096, 8192, 16384],
    "frame_rate_range_hz": [1.0, 30.0],
    "averaging_range": [1, 32],
    "gain_modes": ["manual", "auto"],
    "formats": [
      {"id": "cu8", "extension": ".cu8", "bytes_per_sample": 2, "label": "cu8: 8-bit unsigned I/Q (RTL-SDR native, smallest)"},
      {"id": "cs16", "extension": ".cs16", "bytes_per_sample": 4, "label": "cs16: 16-bit signed I/Q"},
      {"id": "cf32", "extension": ".cf32", "bytes_per_sample": 8, "label": "cf32: 32-bit float I/Q"},
      {"id": "wav", "extension": ".wav", "bytes_per_sample": 4, "label": "WAV: 16-bit stereo I/Q (SatDump wav16)"}
    ],
    "audio": {
      "sample_rate_hz": 48000,
      "encoding": "s16le",
      "channels": 1,
      "squelch_range_db": [-120.0, 0.0],
      "modes": [
        {"id": "wfm", "label": "Wideband FM (broadcast)", "default_bandwidth_hz": 180000, "bandwidth_range_hz": [60000, 220000]},
        {"id": "nfm", "label": "Narrowband FM", "default_bandwidth_hz": 12500, "bandwidth_range_hz": [3000, 60000]}
      ]
    }
  },
  "settings": Settings,
  "device": Device,
  "status": Status,
  "schedule": Schedule or null,
  "decode": DecodeState or null
}
```

A client must check `protocol` and stop if it does not support it. `audio` was
added within protocol 1: a station without it has no `capabilities.audio` and
none of the FM settings below, and refuses an audio subscription. `decode` was
added the same way: `null` or absent on a station that does not decode (see
[Decoding on the station](#decoding-on-the-station)).

**Settings** (the shared state; also sent alone as `{"type": "settings", "settings": Settings}` whenever any client changes it, or when the device reopens):

```json
{
  "center_freq_hz": 137900000,
  "sample_rate_hz": 1024000,
  "gain_mode": "manual",
  "gain_db": 33.8,
  "ppm": 0,
  "bias_tee": false,
  "fft_size": 2048,
  "frame_rate_hz": 15.0,
  "averaging": 4,
  "vfo_freq_hz": 137900000,
  "demod_mode": "nfm",
  "demod_bandwidth_hz": 12500,
  "squelch_db": null
}
```

- `gain_mode`: `"manual"` uses `gain_db`; `"auto"` is the tuner's AGC (the
  RTL2832's digital AGC stays off). `gain_db` is snapped to the nearest value
  in the device's gain list.
- `averaging`: FFTs averaged (mean of power) into each frame.
- `vfo_freq_hz`: the frequency to demodulate, absolute. The whole filter
  (`vfo_freq_hz` +/- half of `demod_bandwidth_hz`) must lie inside the received
  band; a `set` that asks for anything else is an error. When another change
  (center, sample rate, mode, bandwidth) leaves it outside, it moves to the
  nearest place that fits, or to the center if a retune left the VFO itself
  outside the band. Otherwise it stays at its frequency while the center moves.
- `demod_mode`: `"wfm"` (broadcast: 15 kHz audio, 75 us de-emphasis, mono) or
  `"nfm"` (flat audio up to half the bandwidth, at most 15 kHz).
- `demod_bandwidth_hz`: channel filter width, within the mode's
  `bandwidth_range_hz`. Changing `demod_mode` without it sets the mode's
  default.
- `squelch_db`: channel level in dBFS that opens the squelch, or `null` for
  always open. It closes 2 dB lower.

**Device** (also `{"type": "device", "device": Device}` when it changes):

```json
{
  "connected": true,
  "error": null,
  "name": "Generic RTL2832U OEM",
  "tuner": "R820T",
  "gains_db": [0.0, 0.9, 1.4, 2.7, 3.7, 7.7, 8.7, 12.5, 14.4, 15.7, 16.6, 19.7, 20.7, 22.9, 25.4, 28.0, 29.7, 32.8, 33.8, 36.4, 37.2, 38.6, 40.2, 42.1, 43.4, 43.9, 44.5, 48.0, 49.6],
  "supports_bias_tee": true,
  "simulated": false
}
```

When the dongle is missing or fails, `connected` is `false`, `error` says why
and the other fields are absent. The station retries opening it every 3
seconds.

**`status`**, every second, fields at the top level:

```json
{
  "type": "status",
  "clients": 2,
  "time": "2026-12-01T16:04:57.273Z",
  "streaming": true,
  "samples_total": 2048000,
  "audio": {"dropped_samples": 0},
  "recording": RecordingStatus or null,
  "disk": Disk
}
```

`streaming` is true while samples arrived in the last 1.5 s.
`audio.dropped_samples` counts IQ samples the demodulator skipped because the
Pi could not keep up, since a client last started listening. It never affects
recordings.

**RecordingStatus**:

```json
{
  "name": "2026-12-01_16-04-56_1024000SPS_137600000Hz.wav",
  "format": "wav",
  "center_freq_hz": 137600000,
  "sample_rate_hz": 1024000,
  "started_at": "2026-12-01T16:04:56.324Z",
  "ended_at": null,
  "elapsed_s": 12.5,
  "bytes": 51200044,
  "samples": 12800000,
  "dropped_samples": 0,
  "stop_reason": null,
  "buffered_bytes": 0,
  "pass": null
}
```

`pass` is as in the recordings list.

`bytes` includes a WAV header. `buffered_bytes` is data received but not yet
written (it grows if the disk is slower than the stream).

**`recording_started`** `{"recording": RecordingStatus}` and
**`recording_stopped`** `{"recording": RecordingStatus}` are broadcast to every
client. `stop_reason` is `"stopped by user"`, `"disk nearly full"`,
`"write error: ..."`, `"device error: ..."` or `"station shutting down"`.
Automatic recordings also stop with `"end of pass"`, `"automatic recording
turned off"`, `"satellite turned off in the schedule"`, `"satellite removed
from the schedule"` or `"skipped by user"`, and a manual one they displace with
`"automatic recording of <name> took over"`.

**`schedule`** `{"schedule": Schedule}`: the automatic recording schedule
changed (see [Automatic recording](#automatic-recording)).

**`recordings_changed`**: the list changed (started, stopped, deleted, a
decode queued or finished); fetch `GET /api/recordings` again.

**`decode`** `{"decode": DecodeState}`: the decoder's state changed (a job was
queued, started, finished or cancelled; SatDump appeared or went missing).

**`decodes_changed`**: a decode started, finished or was deleted; fetch
`GET /api/decodes` again.

**`ack`** `{"id": <id>, ...}` answers a request. A `set` ack carries
`settings`; `record_start` and `record_stop` acks carry `recording`
(`null` for a stop when nothing was recording); `schedule_*` acks carry
`schedule`; `decode_*` acks carry `decode`.

**`error`** `{"id": <id or null>, "code": "...", "message": "...", "field": "..." or null}`.
Codes: `bad_json`, `bad_message`, `too_large`, `unknown_type`, `bad_format`,
`invalid_setting` (with `field`), `failed` (the device or disk refused),
`unauthorized`, `forbidden_origin`.

**`pong`** `{"id": <id>}` answers `ping`.

### Client to server

Every request may carry an `id` (number or string), echoed in its `ack` or
`error`.

| Message | Effect |
|---|---|
| `{"type": "set", "id": 1, "params": {"center_freq_hz": 137100000}}` | Change any subset of Settings. Validated as a whole: if one field is invalid nothing changes. `sample_rate_hz` cannot change while recording. |
| `{"type": "record_start", "id": 2, "format": "cu8"}` | Start recording in `cu8`, `cs16`, `cf32` or `wav`. Fails if already recording, the SDR is not connected, or free space is below the minimum. |
| `{"type": "record_stop", "id": 3}` | Stop. The ack comes after the file and sidecar are complete. |
| `{"type": "subscribe", "id": 4, "spectrum": false, "audio": true}` | Turn spectrum frames or audio on or off for this client. Either field alone leaves the other as it is. |
| `{"type": "schedule_set", "id": 6, "params": {"enabled": true}}` | Change any subset of `enabled`, `observer`, `lead_s`, `trail_s`, `when_recording`, `decode_after_pass`, `delete_raw_after_decode`. |
| `{"type": "schedule_satellite", "id": 7, "satellite": {"norad_id": 57166, "priority": 60}}` | Add a satellite, or change some settings of a scheduled one. |
| `{"type": "schedule_remove", "id": 8, "norad_id": 57166}` | Remove a satellite. |
| `{"type": "schedule_pass", "id": 9, "norad_id": 57166, "aos": "...", "action": "skip"}` | Decide one pass: `skip`, `take_over` (stop a manual recording) or `auto` (undo). `aos` is the pass's string as sent. |
| `{"type": "decode_recording", "id": 10, "name": "....cu8", "pipeline": "meteor_m2-x_lrpt"}` | Queue a recording for decoding on the station. `pipeline` is optional for an automatic recording (its satellite's pipeline, else the default for its name) and required otherwise. Fails (`failed`) if SatDump is missing, the raw file is gone, it is still recording, or it is already queued. |
| `{"type": "decode_cancel", "id": 11, "name": "....cu8"}` | Remove a queued decode, or stop the running one. The raw file stays. |
| `{"type": "ping", "id": 5}` | Answered with `pong`. |

Retuning during a recording is allowed: the sidecar gets a new capture
segment at that sample (accurate to about one USB transfer, a few tens of
milliseconds). Gain, PPM and bias-tee changes are written as annotations.

### Spectrum frames (binary)

Little-endian. A 40-byte header, then `bin_count` int16 values.

| Offset | Type | Field |
|---|---|---|
| 0 | u8 | kind, `1` = spectrum |
| 1 | u8 | version, `1` |
| 2 | u16 | header bytes (`40`; bins start here) |
| 4 | u32 | sequence number |
| 8 | f64 | center frequency, Hz |
| 16 | f64 | sample rate, Hz |
| 24 | f64 | time the frame was computed, Unix seconds |
| 32 | u32 | FFT size |
| 36 | u32 | bin count |
| 40 | i16[bin count] | power, hundredths of a dB (dBFS x 100), floor -200 dB |

Bins run from the lowest frequency up: bin `i` is centered at
`center + (i - n/2) * rate / n`. Power is dBFS: a full-scale complex tone
centered on a bin reads 0 dB, whatever the FFT size or window
(4-term Blackman-Harris, normalized by its coherent gain). The noise floor
per bin drops as the FFT grows, as in SDR++.

Frames are computed on the Pi at `frame_rate_hz` from the newest samples, and
only while at least one client wants them. Each client has a one-frame slot:
a slow client gets the newest frame and skips the rest, so it never delays
other clients or the SDR. Frame size is `40 + 2 * fft_size` bytes: 4 KiB at
FFT 2048, so about 60 KB/s at 15 fps.

### Audio frames (binary)

Little-endian. A 32-byte header, then `sample_count` signed 16-bit mono PCM
samples.

| Offset | Type | Field |
|---|---|---|
| 0 | u8 | kind, `2` = audio |
| 1 | u8 | version, `1` |
| 2 | u16 | header bytes (`32`; samples start here) |
| 4 | u32 | sequence number |
| 8 | f64 | frequency demodulated, Hz |
| 16 | f32 | mean power in the channel filter, dBFS |
| 20 | u32 | sample rate, Hz (`48000`) |
| 24 | u32 | sample count |
| 28 | u8 | flags: bit 0 = squelched |
| 29 | u8[3] | reserved |
| 32 | i16[sample count] | PCM; absent when squelched |

A squelched frame is the header alone and stands for `sample_count` samples of
silence, so the playback clock keeps running. Full scale is a deviation of half
the filter bandwidth. Level uses the spectrum's scale: a full-scale complex
tone reads 0 dBFS.

There is one demodulator, shared like the rest of the settings. It runs only
while at least one client is subscribed, in its own thread behind a queue of
one second: if it cannot keep up it skips the oldest samples, and neither the
spectrum nor a recording notices. A frame covers one USB transfer: 64 ms at
1.024 Msps, 27 ms at 2.4 Msps, 262 ms at 250 ksps. Audio takes about 96 KB/s
(768 kbit/s), less while squelched. Each client may have 16 frames waiting;
past that the oldest are dropped, which shows as a gap in the sequence numbers.

## Automatic recording

The station predicts passes and records them itself; clients only edit the
schedule. It is stored in `schedule.json` in `--state-dir`. Additive to
protocol 1: an older station sends no `schedule` and answers `unknown_type`.

**Schedule**:

```json
{
  "enabled": true,
  "observer": {"latitude_deg": 40.015, "longitude_deg": -105.27, "altitude_m": 1655, "label": "Boulder"},
  "lead_s": 10, "trail_s": 10,
  "when_recording": "wait",
  "decode_after_pass": true, "delete_raw_after_decode": true,
  "satellites": [
    {
      "norad_id": 57166, "name": "METEOR-M2 3", "enabled": true, "priority": 60,
      "center_freq_hz": 137900000, "sample_rate_hz": 1024000, "format": "cu8",
      "gain_mode": "manual", "gain_db": 33.8, "bias_tee": false, "min_elevation_deg": 15,
      "decode_pipeline": "meteor_m2-x_lrpt",
      "elements": {"epoch": "2026-12-02T12:23:47.156Z", "fetched_at": "2026-12-02T17:33:09.395Z", "error": null}
    }
  ],
  "passes": [
    {
      "norad_id": 57166, "name": "METEOR-M2 3",
      "aos": "...", "los": "...", "start": "...", "stop": "...",
      "max_elevation_at": "...", "max_elevation_deg": 61.2, "aos_azimuth_deg": 10.1, "los_azimuth_deg": 200.4,
      "outcome": "scheduled", "reason": null, "conflict_with": null, "action": "auto"
    }
  ],
  "recent": [
    {"norad_id": 57166, "name": "METEOR-M2 3", "aos": "...", "los": "...", "max_elevation_deg": 61.2, "outcome": "recorded", "reason": null, "recordings": ["....cu8"]}
  ]
}
```

- `observer` is `null` until set; nothing is predicted without it. `elements`
  is `null` until the first download attempt. `lead_s` and `trail_s`: 0 to 300.
  `priority`: 0 to 100. At most 50 satellites.
- `passes`: the next two days, in time order, at most 60. `outcome` is
  `scheduled`, `recording`, `waiting` (its time has come but the SDR is not
  free; `reason` says why) or `skipped` (`reason` says why; `conflict_with`
  names the pass that won). Present also while `enabled` is false: then they
  are what it would record.
- `recent`: the last 30 passes that ended, newest first: `recorded`, `missed`
  (should have been recorded, `reason` says why not) or `skipped`.
- `decode_pipeline`: the SatDump pipeline the satellite's passes are decoded
  with on the station, or `null` for none. A satellite added without one gets
  `meteor_m2-x_lrpt` if its name is a Meteor-M2-x (`METEOR-M2 3`), else `null`.
  Any SatDump pipeline id is accepted (lower case letters, digits, `_`, `-`,
  `.`, at most 64 characters).
- `decode_after_pass` (default `true`): decode each recorded pass of a
  satellite with a pipeline. `delete_raw_after_decode` (default `true`): delete
  the raw IQ file after a successful decode. Both are absent on a station that
  does not decode.

**Passes.** SGP4 from the cached elements, geometric elevation. AOS and LOS are
the horizon crossings. A pass is recorded from `aos - lead_s` to
`los + trail_s` if it peaks at `min_elevation_deg` or higher. Satellites that
never set (geostationary) have no passes.

**Overlapping passes.** The higher `priority` records; on a tie, the pass that
peaks higher; then the earlier one. The loser is skipped, except that an
overlap of at most 60 s (and at most a tenth of the shorter pass), which is at
the horizon where there is no usable signal, only shortens it. Margins are
shortened before anything else. A running recording is never displaced by a
later change of the schedule.

**Sharing the SDR with people:**

- *Manual tuning or listening* does not hold up a pass. At its start the pass
  applies its frequency, rate, gain and bias-tee, and `center_freq_hz` is locked
  (`invalid_setting`) until it ends. Gain, PPM, bias-tee and display settings
  may still be changed. Then the earlier settings come back, except those
  changed meanwhile. FM listening goes on: `vfo_freq_hz` stays if the pass's
  band holds it, else moves to the center; it may be moved within the band; it
  comes back too.
- *A manual recording* is not touched: the pass waits and records whatever is
  left when it ends. With `when_recording: "take_over"`, or `action:
  "take_over"` on the pass, the manual recording is stopped and closed first.
- *Stopping* an automatic recording (`record_stop`) skips the rest of that
  pass; `action: "auto"` resumes it. A pass stopped by a full disk or a write
  error is not retried either.
- If the SDR is unplugged or fails, the pass waits and goes on in a new file.
- Turning the schedule or the satellite off stops its running recording.

**Elements.** Downloaded from CelesTrak per NORAD id (OMM JSON) for enabled
satellites, kept in `elements.json` in `--state-dir`, and refreshed 6 hours
after the last download. No request for an object is made within 2 hours of the
last one that reached CelesTrak, even after an error or a restart. Without a
network the cached elements stay in use and it tries again every 15 minutes.

## Decoding on the station

The station runs SatDump's command line on the Pi, so a pass becomes images
without downloading the raw IQ. Additive to protocol 1: an older station sends
no `decode` in `hello`, answers `unknown_type` to `decode_*` and `404` to
`/api/decodes`.

**When.** After a pass's recording ends, each file of it is queued if
`decode_after_pass` is on and the satellite has a `decode_pipeline`. Any
recording can be queued by hand with `decode_recording`. Jobs run one at a
time, in order, under `nice -n 19` and `ionice -c 3` (idle I/O) where those
exist, and a job starts only while nothing is being recorded, so decoding
never takes samples, disk or the SDR from a recording or the next pass. The
queue is kept in `decode-queue.json` in `--state-dir`: after a restart pending
jobs resume, and one cut off by the restart runs again from the start. A job
that runs longer than `--decode-timeout-min` (default 60) is stopped and
fails.

**Command.** SatDump 1.x offline processing:

```sh
satdump <pipeline> baseband <recording> <recordings>/decoded/<id> \
  --samplerate <rate> --baseband_format <cu8|cs16|cf32|w16> --frequency <hz>
```

Rate, frequency and format come from the sidecar (else the file name and
extension). A `wav` recording is SatDump's `w16`. `<id>` is the recording's
name without its extension.

**Success** means SatDump exited with 0 AND at least one image (`.png`,
`.jpg`, `.jpeg`) is in the output directory. Only then, if
`delete_raw_after_decode` is on, is the raw data file deleted. The SigMF sidecar
is always kept, and gets a `sattrack:decode` entry: `{"status", "pipeline",
"finished_at", "error", "raw_deleted", "products": "decoded/<id>", "images"}`.
On failure, or when the job is cancelled or times out, the raw file stays and
the end of SatDump's output is kept in the result.

**SatDump missing.** The station looks for `--satdump` (default `satdump` on
`PATH`) at startup, every 30 seconds and before queuing. Without it
`DecodeState.available` is `false` and `error` says what to do; passes are not
queued, `decode_recording` fails, raw files are kept, and jobs already queued
wait until it is installed.

**DecodeState**:

```json
{
  "available": true,
  "satdump": "/usr/bin/satdump",
  "error": null,
  "running": Job + {"started_at": "2026-12-01T16:19:12.100Z"} or null,
  "queue": [Job...],
  "pipelines": [{"id": "meteor_m2-x_lrpt", "label": "METEOR M2-x LRPT 72k"}, ...]
}
```

`queue` does not include the running job. `pipelines` are the ones offered in
the app: `meteor_m2-x_lrpt`, `meteor_m2-x_lrpt_80k`, `noaa_apt`,
`meteor_hrpt`, `noaa_hrpt`, `metop_ahrpt`.

**Job**:

```json
{
  "id": "2026-12-01_16-04-56_1024000SPS_137900000Hz_METEOR-M2-3_57166",
  "name": "2026-12-01_16-04-56_1024000SPS_137900000Hz_METEOR-M2-3_57166.cu8",
  "pipeline": "meteor_m2-x_lrpt",
  "format": "cu8",
  "sample_rate_hz": 1024000,
  "center_freq_hz": 137900000,
  "automatic": true,
  "queued_at": "2026-12-01T16:19:02.300Z",
  "satellite_name": "METEOR-M2 3",
  "norad_id": 57166
}
```

`automatic` is true when the schedule queued it after the pass;
`satellite_name` and `norad_id` are `null` for a manual recording.

**Decode** (entry of `GET /api/decodes`): the Job fields, plus

```json
{
  "status": "succeeded",
  "started_at": "2026-12-01T16:19:12.100Z",
  "finished_at": "2026-12-01T16:23:40.512Z",
  "exit_code": 0,
  "error": null,
  "images": ["MSU-MR/msu_mr_rgb_221.png", "MSU-MR/MSU-MR-1.png"],
  "raw_deleted": true,
  "log_tail": ["..."],
  "has_log": true
}
```

- `status`: `running`, `succeeded`, `failed`, `queued` (cut off by a restart,
  waiting to run again) or `interrupted` (cut off and no longer queued).
- `error`: why it failed: `"SatDump exited with code 1"`, `"SatDump finished
  but made no image (no signal decoded?)"`, `"cancelled"`, `"SatDump took
  longer than 60 min and was stopped"`, `"the raw file is missing"`, `"could
  not start SatDump: ..."`.
- `images`: paths relative to the decode, composites (names with `rgb` or
  `composite`) first. Fetch them from `/api/decodes/{id}/files/{path}`.
- `log_tail`: the last 30 lines SatDump printed, without color codes.

On disk: `<recordings>/decoded/<id>/` holds SatDump's output, `satdump.log`
(the command, then everything SatDump printed) and `decode.json` (the Decode
above). Decoded images stay until deleted (`DELETE /api/decodes/{id}`).

## Recordings on disk

- Name: SatDump's convention in UTC, `YYYY-MM-DD_HH-MM-SS_<rate>SPS_<freq>Hz.<ext>`
  (SatDump reads rate and frequency from it), plus `_2`, `_3` if a name is taken.
  Automatic recordings add the satellite after `Hz`:
  `..._137900000Hz_METEOR-M2-3_57166.cu8`.
- Sample encodings, converted from the dongle's native cu8 on the Pi:
  - `cu8`: unsigned 8-bit I/Q as received (SigMF `cu8`).
  - `cs16`: `(u8 - 128) * 256` as signed 16-bit little endian (SigMF `ci16_le`). Lossless.
  - `cf32`: `(u8 - 127.5) / 127.5` as 32-bit float (SigMF `cf32_le`).
  - `wav`: the cs16 samples in a 44-byte PCM WAV, 2 channels (I left, Q
    right), sample rate = SDR rate. This is SatDump's `wav16` baseband format.
    RIFF sizes are 32-bit: past 4 GiB they are written as `0xFFFFFFFF` ("read
    to end of file"). Use `cs16` for longer recordings if your tool needs exact
    sizes.
- Sidecar `<name without extension>.sigmf-meta` (SigMF 1.2.0). It is written
  when recording starts (`sattrack:complete: false`) and rewritten at the end:

```json
{
  "global": {
    "core:datatype": "cu8",
    "core:sample_rate": 1024000,
    "core:version": "1.2.0",
    "core:num_channels": 1,
    "core:dataset": "2026-12-01_16-04-56_1024000SPS_137900000Hz.cu8",
    "core:recorder": "sattrack-station 0.1.0",
    "core:hw": "Generic RTL2832U OEM (R820T)",
    "core:description": "Raw IQ at 137.900000 MHz, 1024000 S/s",
    "core:extensions": [{"name": "sattrack", "version": "1.0.0", "optional": true}],
    "sattrack:format": "cu8",
    "sattrack:gain_mode": "manual",
    "sattrack:gain_db": 33.8,
    "sattrack:ppm": 0,
    "sattrack:bias_tee": false,
    "sattrack:start_datetime": "2026-12-01T16:04:56.324Z",
    "sattrack:end_datetime": "2026-12-01T16:19:02.010Z",
    "sattrack:sample_count": 866304000,
    "sattrack:dropped_samples": 0,
    "sattrack:complete": true,
    "sattrack:stop_reason": "stopped by user",
    "sattrack:automatic": false
  },
  "captures": [
    {"core:sample_start": 0, "core:frequency": 137900000, "core:datetime": "2026-12-01T16:04:56.324Z"}
  ],
  "annotations": []
}
```

  Automatic recordings have `sattrack:automatic: true` and
  `sattrack:satellite_name`, `sattrack:norad_id`, `sattrack:aos`,
  `sattrack:los` and `sattrack:max_elevation_deg`. A decoded recording has
  `sattrack:decode` (see [Decoding on the station](#decoding-on-the-station)).

  The data file keeps its native extension, so the sidecar names it with
  `core:dataset` (SigMF's non-conforming dataset field). A WAV capture also
  has `core:header_bytes: 44`.
- If the disk cannot keep up for longer than the write buffer (`--buffer-mb`,
  default 256 MB, about a minute of cu8 at 2 Msps), blocks are dropped. Drops
  are counted in `dropped_samples` and marked by annotations at the sample
  where they happened; they are never hidden.
- Recording stops by itself when free space falls to `--min-free-mb`
  (default 512 MB) and refuses to start below it.
