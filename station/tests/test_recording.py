import json
import wave
from collections import namedtuple
from dataclasses import replace

import numpy as np
import pytest

from sattrack_station.recording import (
    FORMATS,
    Recorder,
    is_safe_name,
    list_recordings,
    recording_basename,
    wav_header,
)
from sattrack_station.settings import StationSettings
from sattrack_station.sources import SimulatedSource

Usage = namedtuple("Usage", "total used free")
PLENTY = lambda _p: Usage(10**12, 0, 10**12)  # noqa: E731


def simulated_blocks(count=4, n=8192, seed=3):
    src = SimulatedSource(seed=seed)
    src.apply(None, StationSettings())
    return [src.generate(n) for _ in range(count)]


def record(tmp_path, fmt, blocks, settings=None, **kw):
    stopped = []
    rec = Recorder(tmp_path, disk_usage=kw.pop("disk_usage", PLENTY), on_stopped=stopped.append, **kw)
    rec.start(fmt, settings or StationSettings(), "Simulated RTL-SDR (R820T)")
    for b in blocks:
        rec.push(b)
    final = rec.stop()
    return rec, final, stopped


def read_samples(path, fmt):
    data = path.read_bytes()
    if fmt == "cu8":
        return np.frombuffer(data, np.uint8)
    if fmt == "cs16":
        return np.frombuffer(data, "<i2")
    if fmt == "cf32":
        return np.frombuffer(data, "<f4")
    if fmt == "wav":
        with wave.open(str(path)) as w:
            assert w.getnchannels() == 2 and w.getsampwidth() == 2 and w.getframerate() == 1_024_000
            return np.frombuffer(w.readframes(w.getnframes()), "<i2")
    raise AssertionError(fmt)


@pytest.mark.parametrize("fmt", sorted(FORMATS))
def test_round_trip_each_format(tmp_path, fmt):
    blocks = simulated_blocks()
    raw = np.concatenate(blocks)
    _, final, stopped = record(tmp_path, fmt, blocks)
    assert final["samples"] == len(raw) // 2
    assert stopped and stopped[0]["stop_reason"] == "stopped by user"

    data_path = tmp_path / final["name"]
    samples = read_samples(data_path, fmt)
    assert len(samples) == len(raw)
    if fmt == "cu8":
        np.testing.assert_array_equal(samples, raw)
    elif fmt in ("cs16", "wav"):
        # Lossless: (u8 - 128) * 256 maps back exactly.
        np.testing.assert_array_equal(samples // 256 + 128, raw)
    else:
        np.testing.assert_allclose(samples, (raw.astype(np.float32) - 127.5) / 127.5, atol=1e-7)

    meta = json.loads((tmp_path / (data_path.stem + ".sigmf-meta")).read_text())
    g = meta["global"]
    assert g["core:datatype"] == FORMATS[fmt].sigmf_datatype
    assert g["core:sample_rate"] == 1_024_000
    assert g["core:dataset"] == data_path.name
    assert g["sattrack:format"] == fmt
    assert g["sattrack:sample_count"] == len(raw) // 2
    assert g["sattrack:gain_db"] == 33.8
    assert g["sattrack:complete"] is True
    assert g["sattrack:start_datetime"].endswith("Z") and g["sattrack:end_datetime"].endswith("Z")
    assert meta["captures"][0]["core:frequency"] == 137_900_000
    assert meta["captures"][0]["core:sample_start"] == 0
    if fmt == "wav":
        assert meta["captures"][0]["core:header_bytes"] == 44
    expected_bytes = len(raw) * FORMATS[fmt].bytes_per_sample // 2 + FORMATS[fmt].header_bytes
    assert data_path.stat().st_size == expected_bytes == final["bytes"]


def test_filename_follows_satdump_convention(tmp_path):
    blocks = simulated_blocks(1)
    _, final, _ = record(tmp_path, "cu8", blocks, replace(StationSettings(), center_freq_hz=137_100_000))
    assert final["name"].endswith("_1024000SPS_137100000Hz.cu8")
    from datetime import datetime, timezone

    assert recording_basename(datetime(2026, 5, 1, 13, 4, 5, tzinfo=timezone.utc), 2_048_000, 137_900_000) == (
        "2026-05-01_13-04-05_2048000SPS_137900000Hz"
    )


def test_retune_and_gain_change_are_in_the_metadata(tmp_path):
    blocks = simulated_blocks(2)
    rec = Recorder(tmp_path, disk_usage=PLENTY)
    s0 = StationSettings()
    s1 = replace(s0, center_freq_hz=137_100_000, gain_db=40.2)
    rec.start("cu8", s0, "test")
    rec.push(blocks[0])
    rec.note_settings(s0, s1)
    rec.push(blocks[1])
    final = rec.stop()
    meta = json.loads((tmp_path / final["name"]).with_suffix(".sigmf-meta").read_text())
    assert [c["core:frequency"] for c in meta["captures"]] == [137_900_000, 137_100_000]
    assert meta["captures"][1]["core:sample_start"] == len(blocks[0]) // 2
    assert any("gain changed to 40.2" in a["core:comment"] for a in meta["annotations"])


def test_stops_when_disk_nearly_full(tmp_path):
    free = {"v": 10**9}
    stopped = []
    rec = Recorder(tmp_path, min_free_bytes=10**6, disk_usage=lambda _p: Usage(10**12, 0, free["v"]), on_stopped=stopped.append)
    rec.start("cu8", StationSettings(), "test")
    rec.push(simulated_blocks(1)[0])
    free["v"] = 10  # the card fills up
    rec._thread.join(3)
    assert not rec.active
    assert stopped[0]["stop_reason"] == "disk nearly full"
    meta = json.loads((tmp_path / stopped[0]["name"]).with_suffix(".sigmf-meta").read_text())
    assert meta["global"]["sattrack:stop_reason"] == "disk nearly full"
    assert meta["global"]["sattrack:complete"] is True


def test_refuses_to_start_without_space(tmp_path):
    rec = Recorder(tmp_path, min_free_bytes=10**6, disk_usage=lambda _p: Usage(10**12, 0, 100))
    with pytest.raises(RuntimeError, match="free disk"):
        rec.start("cu8", StationSettings(), "test")


def test_overflow_drops_are_counted_not_hidden(tmp_path):
    blocks = simulated_blocks(3, n=4096)
    rec = Recorder(tmp_path, disk_usage=PLENTY, max_buffer_bytes=8192)
    rec.start("cu8", StationSettings(), "test")
    # Hold the writer back so the queue fills.
    with rec._lock:
        for b in blocks:
            if rec._queued_bytes + b.nbytes > rec.max_buffer_bytes:
                rec._queue.put(("drop", b.nbytes // 2))
            else:
                rec._queued_bytes += b.nbytes
                rec._queue.put(("data", b))
    final = rec.stop()
    assert final["samples"] == 4096
    assert final["dropped_samples"] == 2 * 4096
    meta = json.loads((tmp_path / final["name"]).with_suffix(".sigmf-meta").read_text())
    drops = [a for a in meta["annotations"] if "sattrack:dropped_samples" in a]
    assert len(drops) == 1 and drops[0]["sattrack:dropped_samples"] == 8192
    assert meta["global"]["sattrack:dropped_samples"] == 8192


def test_one_recording_at_a_time_and_unknown_format(tmp_path):
    rec = Recorder(tmp_path, disk_usage=PLENTY)
    with pytest.raises(ValueError):
        rec.start("mp3", StationSettings(), "test")
    rec.start("cu8", StationSettings(), "test")
    with pytest.raises(RuntimeError):
        rec.start("cu8", StationSettings(), "test")
    rec.stop()


def test_listing(tmp_path):
    blocks = simulated_blocks(1)
    record(tmp_path, "cs16", blocks)
    (tmp_path / "orphan.cu8").write_bytes(b"\x80" * 64)
    (tmp_path / "notes.txt").write_text("ignored")
    items = list_recordings(tmp_path)
    names = {i["name"]: i for i in items}
    assert "orphan.cu8" in names and names["orphan.cu8"]["meta_name"] is None
    rec = next(i for i in items if i["format"] == "cs16")
    assert rec["sample_count"] == len(blocks[0]) // 2
    assert rec["size_bytes"] == len(blocks[0]) * 2
    assert rec["center_freq_hz"] == 137_900_000
    assert "notes.txt" not in names


def test_wav_header_sizes():
    h = wav_header(1_024_000, 400)
    assert len(h) == 44 and h[:4] == b"RIFF" and h[8:16] == b"WAVEfmt "
    assert int.from_bytes(h[4:8], "little") == 436
    assert int.from_bytes(h[40:44], "little") == 400
    big = wav_header(1_024_000, 5 * 1024**3)
    assert int.from_bytes(big[40:44], "little") == 0xFFFFFFFF


@pytest.mark.parametrize("name, ok", [("a.cu8", True), ("../etc/passwd", False), ("x/y.cu8", False), (".hidden", False), ("a..b", False)])
def test_safe_names(name, ok):
    assert is_safe_name(name) is ok
