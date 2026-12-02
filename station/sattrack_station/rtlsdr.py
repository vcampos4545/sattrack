"""Minimal ctypes binding for librtlsdr.

Only the calls the station needs. Written here instead of depending on
pyrtlsdr because current pyrtlsdr releases require symbols (for example
``rtlsdr_set_dithering``) that older librtlsdr builds, such as Debian's 0.6.0,
do not export, and then fail at import. Optional calls (bias-tee) are looked up
at runtime and reported as unsupported when missing.
"""

from __future__ import annotations

import ctypes
import ctypes.util
import sys
from typing import Callable

_c_dev_p = ctypes.c_void_p
READ_ASYNC_CB = ctypes.CFUNCTYPE(None, ctypes.POINTER(ctypes.c_ubyte), ctypes.c_uint32, ctypes.c_void_p)

TUNER_NAMES = {
    0: "unknown",
    1: "E4000",
    2: "FC0012",
    3: "FC0013",
    4: "FC2580",
    5: "R820T",
    6: "R828D",
}


class RtlSdrError(RuntimeError):
    """A librtlsdr call failed or the library could not be loaded."""


_lib: ctypes.CDLL | None = None


def _find_library(name: str) -> str | None:
    """``ctypes.util.find_library`` that returns None instead of raising.

    On Linux some Python versions (seen on 3.11) raise FileNotFoundError
    when gcc's linker trace names a file that does not exist.
    """
    try:
        return ctypes.util.find_library(name)
    except Exception:
        return None


def _candidates() -> list[str]:
    names = [_find_library("rtlsdr")]
    if sys.platform == "darwin":
        names += ["/opt/homebrew/lib/librtlsdr.dylib", "/usr/local/lib/librtlsdr.dylib", "librtlsdr.dylib"]
    elif sys.platform == "win32":
        names += ["rtlsdr.dll", "librtlsdr.dll"]
    else:
        names += ["librtlsdr.so.2", "librtlsdr.so.0", "librtlsdr.so"]
    return [n for n in names if n]


def load_library() -> ctypes.CDLL:
    """Load librtlsdr once. Raises RtlSdrError with install advice if missing."""
    global _lib
    if _lib is not None:
        return _lib
    errors = []
    for name in _candidates():
        try:
            lib = ctypes.CDLL(name)
            break
        except OSError as exc:
            errors.append(f"{name}: {exc}")
    else:
        raise RtlSdrError(
            "librtlsdr not found. On Raspberry Pi OS: sudo apt install rtl-sdr librtlsdr-dev. "
            "On macOS: brew install librtlsdr. Tried: " + "; ".join(errors or ["(no candidates)"])
        )

    def sig(name: str, restype, *argtypes, optional: bool = False) -> None:
        fn = getattr(lib, name, None)
        if fn is None:
            if optional:
                return
            raise RtlSdrError(f"librtlsdr is missing {name}")
        fn.restype = restype
        fn.argtypes = list(argtypes)

    u32, i32 = ctypes.c_uint32, ctypes.c_int
    sig("rtlsdr_get_device_count", u32)
    sig("rtlsdr_get_device_name", ctypes.c_char_p, u32)
    sig("rtlsdr_open", i32, ctypes.POINTER(_c_dev_p), u32)
    sig("rtlsdr_close", i32, _c_dev_p)
    sig("rtlsdr_get_tuner_type", i32, _c_dev_p)
    sig("rtlsdr_set_center_freq", i32, _c_dev_p, u32)
    sig("rtlsdr_get_center_freq", u32, _c_dev_p)
    sig("rtlsdr_set_sample_rate", i32, _c_dev_p, u32)
    sig("rtlsdr_get_sample_rate", u32, _c_dev_p)
    sig("rtlsdr_set_freq_correction", i32, _c_dev_p, i32)
    sig("rtlsdr_get_tuner_gains", i32, _c_dev_p, ctypes.POINTER(i32))
    sig("rtlsdr_set_tuner_gain_mode", i32, _c_dev_p, i32)
    sig("rtlsdr_set_tuner_gain", i32, _c_dev_p, i32)
    sig("rtlsdr_get_tuner_gain", i32, _c_dev_p)
    sig("rtlsdr_set_agc_mode", i32, _c_dev_p, i32)
    sig("rtlsdr_reset_buffer", i32, _c_dev_p)
    sig("rtlsdr_read_async", i32, _c_dev_p, READ_ASYNC_CB, ctypes.c_void_p, u32, u32)
    sig("rtlsdr_cancel_async", i32, _c_dev_p)
    sig("rtlsdr_set_bias_tee", i32, _c_dev_p, i32, optional=True)
    _lib = lib
    return lib


def device_count() -> int:
    return int(load_library().rtlsdr_get_device_count())


class RtlSdrDevice:
    """One opened RTL-SDR dongle. Not thread-safe except where noted.

    librtlsdr allows tuning, gain and rate changes from another thread while
    ``read_async`` is running (rtl_tcp relies on this), so the station calls
    the setters from its control thread while the reader thread streams.
    """

    def __init__(self, index: int = 0) -> None:
        self._lib = load_library()
        count = self._lib.rtlsdr_get_device_count()
        if count == 0:
            raise RtlSdrError("no RTL-SDR device found (is it plugged in, and is the DVB driver blacklisted?)")
        if index >= count:
            raise RtlSdrError(f"device index {index} out of range ({count} device(s) found)")
        self.index = index
        raw_name = self._lib.rtlsdr_get_device_name(index)
        self.name = raw_name.decode(errors="replace") if raw_name else f"RTL-SDR #{index}"
        self._dev = _c_dev_p()
        rc = self._lib.rtlsdr_open(ctypes.byref(self._dev), index)
        if rc < 0:
            raise RtlSdrError(f"rtlsdr_open failed ({rc}); the device may be in use by another program")
        self.tuner = TUNER_NAMES.get(self._lib.rtlsdr_get_tuner_type(self._dev), "unknown")
        self.gains_tenth_db = self._read_gains()
        self._callback: READ_ASYNC_CB | None = None
        self._ppm = 0

    def _check(self, rc: int, what: str) -> None:
        if rc < 0:
            raise RtlSdrError(f"{what} failed ({rc})")

    def _read_gains(self) -> list[int]:
        n = self._lib.rtlsdr_get_tuner_gains(self._dev, None)
        if n <= 0:
            return []
        buf = (ctypes.c_int * n)()
        self._lib.rtlsdr_get_tuner_gains(self._dev, buf)
        return sorted(int(g) for g in buf)

    @property
    def supports_bias_tee(self) -> bool:
        return getattr(self._lib, "rtlsdr_set_bias_tee", None) is not None

    def set_center_freq(self, hz: int) -> None:
        self._check(self._lib.rtlsdr_set_center_freq(self._dev, int(hz)), f"set frequency {hz} Hz")

    def set_sample_rate(self, hz: int) -> None:
        self._check(self._lib.rtlsdr_set_sample_rate(self._dev, int(hz)), f"set sample rate {hz}")

    def set_ppm(self, ppm: int) -> None:
        if ppm == self._ppm:
            return  # librtlsdr returns -2 for an unchanged value
        rc = self._lib.rtlsdr_set_freq_correction(self._dev, int(ppm))
        if rc < 0 and rc != -2:
            raise RtlSdrError(f"set PPM {ppm} failed ({rc})")
        self._ppm = ppm

    def set_agc(self) -> None:
        """Tuner automatic gain (the tuner's own AGC). The RTL2832 digital AGC stays off."""
        self._check(self._lib.rtlsdr_set_tuner_gain_mode(self._dev, 0), "enable tuner AGC")
        self._check(self._lib.rtlsdr_set_agc_mode(self._dev, 0), "disable RTL AGC")

    def set_manual_gain(self, tenth_db: int) -> None:
        self._check(self._lib.rtlsdr_set_agc_mode(self._dev, 0), "disable RTL AGC")
        self._check(self._lib.rtlsdr_set_tuner_gain_mode(self._dev, 1), "enable manual gain")
        self._check(self._lib.rtlsdr_set_tuner_gain(self._dev, int(tenth_db)), f"set gain {tenth_db / 10} dB")

    def set_bias_tee(self, on: bool) -> None:
        if not self.supports_bias_tee:
            if on:
                raise RtlSdrError("this librtlsdr build has no bias-tee support")
            return
        self._check(self._lib.rtlsdr_set_bias_tee(self._dev, int(on)), "set bias-tee")

    def read_async(self, on_bytes: Callable[[ctypes.Array], None], buf_num: int, buf_len: int) -> None:
        """Stream until ``cancel_async``. Blocks the calling thread.

        ``on_bytes`` receives a ctypes view of librtlsdr's buffer, valid only
        during the call: copy it before returning.
        """
        self._check(self._lib.rtlsdr_reset_buffer(self._dev), "reset buffer")

        def trampoline(buf, length, _ctx):
            on_bytes((ctypes.c_ubyte * length).from_address(ctypes.addressof(buf.contents)))

        self._callback = READ_ASYNC_CB(trampoline)  # keep a reference while streaming
        rc = self._lib.rtlsdr_read_async(self._dev, self._callback, None, buf_num, buf_len)
        if rc < 0:
            raise RtlSdrError(f"read_async ended with error {rc} (device unplugged?)")

    def cancel_async(self) -> None:
        """Thread-safe: stops a running ``read_async``."""
        self._lib.rtlsdr_cancel_async(self._dev)

    def close(self) -> None:
        if self._dev:
            self._lib.rtlsdr_close(self._dev)
            self._dev = _c_dev_p()
