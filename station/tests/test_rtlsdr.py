"""The librtlsdr binding without hardware: a fake library drives the real ctypes callback path."""

import ctypes

import numpy as np
import pytest

from sattrack_station import rtlsdr
from sattrack_station.rtlsdr import READ_ASYNC_CB, RtlSdrDevice, RtlSdrError
from sattrack_station.settings import StationSettings
from sattrack_station.sources import RtlSdrSource


class FakeLib:
    """Stands in for the loaded CDLL: records calls, streams two buffers through the C callback type."""

    def __init__(self, blocks):
        self.blocks = blocks
        self.calls = []

    def __getattr__(self, name):
        if not name.startswith("rtlsdr_"):
            raise AttributeError(name)

        def call(*args):
            self.calls.append((name, args[1:]))
            if name == "rtlsdr_read_async":
                cb = args[1]
                assert isinstance(cb, READ_ASYNC_CB)
                for block in self.blocks:
                    buf = (ctypes.c_ubyte * len(block)).from_buffer_copy(block)
                    cb(ctypes.cast(buf, ctypes.POINTER(ctypes.c_ubyte)), len(block), None)
            return 0

        return call


def fake_device(lib):
    dev = object.__new__(RtlSdrDevice)
    dev._lib = lib
    dev._dev = ctypes.c_void_p(1)
    dev._callback = None
    dev._ppm = 0
    dev.name, dev.tuner, dev.index = "Fake", "R820T", 0
    dev.gains_tenth_db = [0, 338, 496]
    return dev


def test_read_async_copies_each_buffer():
    blocks = [bytes(range(256)) * 2, bytes([7]) * 1024]
    dev = fake_device(FakeLib(blocks))
    src = RtlSdrSource()
    src._dev = dev
    got = []
    src.run(got.append)
    assert [g.tobytes() for g in got] == blocks
    assert all(isinstance(g, np.ndarray) and g.dtype == np.uint8 for g in got)


def test_apply_sends_only_changes():
    lib = FakeLib([])
    src = RtlSdrSource()
    src._dev = fake_device(lib)
    s0 = StationSettings()
    src.apply(None, s0)
    first = [c[0] for c in lib.calls]
    assert first[:3] == ["rtlsdr_set_sample_rate", "rtlsdr_set_center_freq", "rtlsdr_set_agc_mode"]
    assert ("rtlsdr_set_tuner_gain", (338,)) in lib.calls
    lib.calls.clear()
    src.apply(s0, StationSettings(center_freq_hz=137_100_000, gain_mode="auto", ppm=2))
    names = [c[0] for c in lib.calls]
    assert names == ["rtlsdr_set_freq_correction", "rtlsdr_set_center_freq", "rtlsdr_set_tuner_gain_mode", "rtlsdr_set_agc_mode"]
    assert lib.calls[2] == ("rtlsdr_set_tuner_gain_mode", (0,))


def test_errors_are_reported():
    class Failing(FakeLib):
        def __getattr__(self, name):
            return lambda *a: -1

    dev = fake_device(Failing([]))
    with pytest.raises(RtlSdrError, match="set frequency"):
        dev.set_center_freq(137_900_000)


@pytest.fixture
def broken_find_library(monkeypatch):
    """find_library raises as reported from a Pi on Python 3.11; library loading starts fresh, on Linux."""

    def find_library(name):
        raise FileNotFoundError(2, "No such file or directory", f"lib{name}.a".encode())

    monkeypatch.setattr(rtlsdr.ctypes.util, "find_library", find_library)
    monkeypatch.setattr(rtlsdr.sys, "platform", "linux")
    monkeypatch.setattr(rtlsdr, "_lib", None)


@pytest.mark.parametrize("installed", ["librtlsdr.so.2", "librtlsdr.so.0", "librtlsdr.so"])
def test_find_library_error_falls_through_to_sonames(monkeypatch, broken_find_library, installed):
    lib = FakeLib([])

    def cdll(name):
        if name != installed:
            raise OSError(f"{name}: cannot open shared object file")
        return lib

    monkeypatch.setattr(rtlsdr.ctypes, "CDLL", cdll)
    assert rtlsdr.load_library() is lib


def test_find_library_error_keeps_install_advice(monkeypatch, broken_find_library):
    def cdll(name):
        raise OSError("cannot open shared object file")

    monkeypatch.setattr(rtlsdr.ctypes, "CDLL", cdll)
    with pytest.raises(RtlSdrError, match=r"librtlsdr not found.*librtlsdr\.so\.2.*librtlsdr\.so\.0.*librtlsdr\.so:"):
        rtlsdr.load_library()


def test_no_device_message():
    try:
        count = rtlsdr.device_count()
    except RtlSdrError:
        pytest.skip("librtlsdr not installed")
    if count:
        pytest.skip("a real device is plugged in")
    with pytest.raises(RtlSdrError, match="no RTL-SDR device found"):
        RtlSdrDevice(0)
