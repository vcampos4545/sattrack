import pytest
from orbits import ISS_EPOCH, ISS_OMM

from sattrack_station.elements import satrec_from_omm
from sattrack_station.passes import LookAngles, Observer, find_passes

BOULDER = Observer(40.015, -105.27, 1655)

# From the web app's predictPasses (satellite.js, its own frame code): the same
# elements and observer with a 0 degree mask. AOS, LOS, max (Unix s), max el, az, az.
REFERENCE = [
    (1559759422.149, 1559759717.753, 1559759569.827, 2.348, 150.674, 94.839),
    (1559765007.613, 1559765637.729, 1559765321.149, 40.640, 215.449, 58.502),
    (1559770819.454, 1559771436.320, 1559771126.612, 25.988, 261.020, 47.042),
    (1559776709.385, 1559777251.655, 1559776979.973, 11.670, 296.621, 51.172),
]


def test_passes_match_the_web_app():
    sat = satrec_from_omm(ISS_OMM)
    found = find_passes(sat, BOULDER, ISS_EPOCH, ISS_EPOCH + 86400)[:4]
    assert len(found) == 4
    for p, (aos, los, peak, el, aos_az, los_az) in zip(found, REFERENCE):
        assert p.aos == pytest.approx(aos, abs=0.2)
        assert p.los == pytest.approx(los, abs=0.2)
        assert p.max_elevation_at == pytest.approx(peak, abs=1.0)
        assert p.max_elevation_deg == pytest.approx(el, abs=0.01)
        assert p.aos_azimuth_deg == pytest.approx(aos_az, abs=0.05)
        assert p.los_azimuth_deg == pytest.approx(los_az, abs=0.05)


def test_elevation_is_zero_at_aos_and_los():
    sat = satrec_from_omm(ISS_OMM)
    p = find_passes(sat, BOULDER, ISS_EPOCH, ISS_EPOCH + 86400)[1]
    el, _ = LookAngles(sat, BOULDER).at([p.aos, p.los, p.max_elevation_at])
    assert el[0] == pytest.approx(0, abs=0.01) and el[1] == pytest.approx(0, abs=0.01) and el[2] > 40


def test_search_start_does_not_move_passes_and_partial_passes_are_left_out():
    sat = satrec_from_omm(ISS_OMM)
    a = find_passes(sat, BOULDER, ISS_EPOCH, ISS_EPOCH + 86400)
    assert find_passes(sat, BOULDER, ISS_EPOCH + 1234.5, ISS_EPOCH + 86400) == a
    mid = (a[1].aos + a[1].los) / 2
    assert find_passes(sat, BOULDER, mid, ISS_EPOCH + 86400) == a[2:]
    assert find_passes(sat, BOULDER, ISS_EPOCH, mid) == a[:1]


def test_a_geostationary_satellite_has_no_passes():
    geo = {**ISS_OMM, "MEAN_MOTION": 1.00271, "INCLINATION": 0.05, "ECCENTRICITY": 0.0001, "BSTAR": 0.0}
    assert find_passes(satrec_from_omm(geo), BOULDER, ISS_EPOCH, ISS_EPOCH + 86400) == []
