import json

import pytest
from orbits import ISS, ISS_OMM

from sattrack_station.elements import (
    MIN_DOWNLOAD_S,
    OFFLINE_RETRY_S,
    REFRESH_AFTER_S,
    ElementsError,
    ElementsStore,
    OfflineError,
    validate_omm,
)


class Network:
    def __init__(self):
        self.now = 1_800_000_000.0
        self.calls = []
        self.answer = dict(ISS_OMM)

    def fetch(self, norad_id):
        self.calls.append(self.now)
        if isinstance(self.answer, Exception):
            raise self.answer
        return dict(self.answer)

    def store(self, path):
        return ElementsStore(path, fetch=self.fetch, clock=lambda: self.now)


@pytest.fixture
def net():
    return Network()


@pytest.fixture
def path(tmp_path):
    return tmp_path / "state" / "elements.json"


def test_downloads_once_then_only_when_old(net, path):
    store = net.store(path)
    assert store.satrec(ISS) is None
    assert store.refresh(ISS) is True
    assert store.satrec(ISS) is not None and store.name(ISS) == "ISS (ZARYA)"
    for step in (1.0, 60.0, MIN_DOWNLOAD_S, REFRESH_AFTER_S - MIN_DOWNLOAD_S - 62):
        net.now += step
        assert store.refresh(ISS) is False
    net.now += 2
    assert store.refresh(ISS) is True
    assert len(net.calls) == 2


def test_never_asks_celestrak_twice_within_two_hours_even_after_errors_or_a_restart(net, path):
    net.answer = ElementsError("HTTP 403")
    net.store(path).refresh(ISS)
    net.now += MIN_DOWNLOAD_S - 1
    store = net.store(path)  # a restart remembers the attempt
    assert store.refresh(ISS) is False and store.info(ISS)["error"] == "HTTP 403"
    net.now += 1
    net.answer = dict(ISS_OMM)
    assert store.refresh(ISS) is True and store.info(ISS)["error"] is None


def test_offline_keeps_the_cached_elements_and_retries_sooner(net, path):
    net.store(path).refresh(ISS)
    net.now += REFRESH_AFTER_S
    net.answer = OfflineError("CelesTrak unreachable")
    store = net.store(path)
    assert store.refresh(ISS) is True
    assert store.satrec(ISS)[0] == ISS_OMM["EPOCH"] and "unreachable" in store.info(ISS)["error"]
    net.now += OFFLINE_RETRY_S - 1
    assert store.refresh(ISS) is False
    net.now += 1
    net.answer = dict(ISS_OMM)
    assert store.refresh(ISS) is True and store.info(ISS)["error"] is None


def test_a_clock_that_was_wrong_does_not_block_refreshes_forever(net, path):
    net.store(path).refresh(ISS)
    net.now -= 400 * 86400
    assert net.store(path).refresh(ISS) is True


def test_damaged_cache_is_set_aside(net, path):
    path.parent.mkdir()
    path.write_text("{nope")
    assert net.store(path).satrec(ISS) is None
    assert path.with_name("elements.json.bad").exists()
    path.write_text(json.dumps({str(ISS): {"omm": {"NORAD_CAT_ID": ISS}}, "x": 3}))
    assert net.store(path).satrec(ISS) is None


def test_validates_what_celestrak_returns():
    with pytest.raises(ElementsError, match="instead of"):
        validate_omm(ISS_OMM, 1)
    for bad in (None, {}, {**ISS_OMM, "MEAN_MOTION": "x"}, {**ISS_OMM, "BSTAR": float("nan")}, {**ISS_OMM, "ECCENTRICITY": 1.5}):
        with pytest.raises(ElementsError):
            validate_omm(bad, ISS)
    # Catalog numbers past the 5-digit TLE field work.
    assert validate_omm({**ISS_OMM, "NORAD_CAT_ID": 270_000_001}, 270_000_001)["NORAD_CAT_ID"] == 270_000_001
