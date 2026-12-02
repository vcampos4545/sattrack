import pytest

from sattrack_station.passes import Pass
from sattrack_station.schedule import (
    Override,
    PlannedPass,
    ScheduleConfig,
    apply_schedule_patch,
    config_from_json,
    config_to_json,
    plan,
    remove_satellite,
    upsert_satellite,
)
from sattrack_station.settings import SettingsError


def config(*sats, **kw):
    c = ScheduleConfig(enabled=True, **kw)
    for i, s in enumerate(sats, start=1):
        c = upsert_satellite(c, {"norad_id": i, "name": f"S{i}", **s})
    return c


def at(aos, los, peak=45.0):
    return Pass(aos, los, (aos + los) / 2, peak, 10.0, 190.0)


def outcomes(planned):
    return [(p.satellite.name, p.pass_.aos, p.outcome) for p in planned]


def test_all_passes_without_overlap_are_scheduled_with_margins():
    planned = plan(config({}, {}, lead_s=20, trail_s=30), {1: [at(1000, 1600)], 2: [at(5000, 5600)]})
    assert outcomes(planned) == [("S1", 1000, "scheduled"), ("S2", 5000, "scheduled")]
    assert (planned[0].start, planned[0].stop) == (980, 1630)


def test_higher_priority_wins_over_higher_elevation():
    planned = plan(config({"priority": 60}, {"priority": 50}), {1: [at(1000, 1600, 20)], 2: [at(1300, 1900, 80)]})
    assert outcomes(planned) == [("S1", 1000, "scheduled"), ("S2", 1300, "skipped")]
    assert planned[1].conflict_with is planned[0]
    assert planned[1].reason == "overlaps S1 (priority 60 over 50)"


def test_same_priority_the_higher_pass_wins_then_the_earlier():
    planned = plan(config({}, {}), {1: [at(1000, 1600, 20)], 2: [at(1300, 1900, 80)]})
    assert outcomes(planned) == [("S1", 1000, "skipped"), ("S2", 1300, "scheduled")]
    assert planned[0].reason == "overlaps S2 (peaks at 80.0° over 20.0°)"
    planned = plan(config({}, {}), {1: [at(1300, 1900)], 2: [at(1000, 1600)]})
    assert outcomes(planned) == [("S2", 1000, "scheduled"), ("S1", 1300, "skipped")]


def test_a_pass_that_lost_does_not_block_others():
    # S1 beats S2, so S3 (overlapping only S2) records although S2 outranks it.
    planned = plan(
        config({"priority": 90}, {"priority": 80}, {"priority": 10}),
        {1: [at(1000, 1600)], 2: [at(1500, 2100)], 3: [at(2000, 2600)]},
    )
    assert [o for *_, o in outcomes(planned)] == ["scheduled", "skipped", "scheduled"]


def test_margins_are_trimmed_instead_of_costing_a_pass():
    c = config({}, {"priority": 90}, lead_s=60, trail_s=60)
    a, b = plan(c, {1: [at(1000, 1600)], 2: [at(1630, 2200)]})
    assert (a.outcome, b.outcome) == ("scheduled", "scheduled")
    assert a.stop == 1600 and b.start == 1600


def test_a_short_overlap_at_the_horizon_shortens_the_lower_ranked_pass():
    c = config({}, {"priority": 90}, lead_s=10, trail_s=10)
    a, b = plan(c, {1: [at(1000, 1900)], 2: [at(1880, 2700)]})
    assert (a.outcome, b.outcome) == ("scheduled", "scheduled")
    assert (a.stop, b.start) == (1880, 1880) and a.reason == "ends 20 s early for S2"
    c = config({"priority": 90}, {}, lead_s=10, trail_s=10)
    a, b = plan(c, {1: [at(1000, 1900)], 2: [at(1880, 2700)]})
    assert (a.stop, b.start) == (1900, 1900) and b.reason == "starts 20 s late, after S1"
    # The same cut holds while the lower ranked pass is being recorded.
    c = config({}, {"priority": 90}, lead_s=10, trail_s=10)
    running = PlannedPass(c.satellites[0], at(1000, 1900), 990, 1910, "recording")
    a, b = plan(c, {1: [], 2: [at(1880, 2700)]}, running)
    assert (a.stop, b.start) == (1880, 1880)
    # More than 60 s, or much of a short pass, is a conflict.
    assert plan(c, {1: [at(1000, 1900)], 2: [at(1839, 2700)]})[0].outcome == "skipped"
    assert plan(c, {1: [at(1000, 1100)], 2: [at(1080, 2700)]})[0].outcome == "skipped"


def test_minimum_elevation_disabled_satellites_and_user_skips():
    c = config({"min_elevation_deg": 30}, {"enabled": False}, {"priority": 90})
    c = c.with_override(Override(3, 1000, 1600, "skip"))
    planned = plan(c, {1: [at(1100, 1500, 29.9), at(9000, 9600, 30)], 2: [at(50, 60)], 3: [at(1003, 1602)]})
    assert outcomes(planned) == [("S3", 1003, "skipped"), ("S1", 1100, "skipped"), ("S1", 9000, "scheduled")]
    assert planned[0].reason == "skipped by user" and "below the minimum of 30°" in planned[1].reason
    # "auto" removes the override again.
    assert plan(c.with_override(Override(3, 1003, 1602, "auto")), {3: [at(1003, 1602)]})[0].outcome == "scheduled"


def test_a_running_recording_is_never_displaced():
    c = config({"priority": 10}, {"priority": 90})
    running = PlannedPass(c.satellites[0], at(1000, 1600), 990, 1610, "recording")
    planned = plan(c, {1: [at(1001, 1601)], 2: [at(1300, 1900)]}, running)
    assert planned[0] is running and planned[1].outcome == "skipped"
    assert planned[1].reason == "overlaps S1 (already recording)"


def test_satellite_settings_are_validated_and_merged():
    c = upsert_satellite(ScheduleConfig(), {"norad_id": 57166, "name": "METEOR-M2 3"})
    assert c.satellites[0].center_freq_hz == 137_900_000 and c.satellites[0].sample_rate_hz == 1_024_000
    c = upsert_satellite(c, {"norad_id": 57166, "priority": 70, "bias_tee": True})
    assert (c.satellites[0].name, c.satellites[0].priority, c.satellites[0].bias_tee) == ("METEOR-M2 3", 70, True)
    for bad, field in [
        ({"name": "x"}, "norad_id"),
        ({"norad_id": True}, "norad_id"),
        ({"norad_id": 5, "sample_rate_hz": 600_000}, "sample_rate_hz"),
        ({"norad_id": 5, "format": "mp3"}, "format"),
        ({"norad_id": 5, "format": ["cu8"]}, "format"),
        ({"norad_id": 5, "priority": 1.5}, "priority"),
        ({"norad_id": 5, "min_elevation_deg": 91}, "min_elevation_deg"),
        ({"norad_id": 5, "frequency": 1}, "frequency"),
    ]:
        with pytest.raises(SettingsError) as err:
            upsert_satellite(c, bad)
        assert err.value.field == field
    assert remove_satellite(c, 57166).satellites == ()
    with pytest.raises(SettingsError):
        remove_satellite(c, 1)


def test_schedule_settings_and_json_round_trip():
    c = apply_schedule_patch(config({}), {"observer": {"latitude_deg": 40, "longitude_deg": -105}, "lead_s": 5, "when_recording": "take_over"})
    c = c.with_override(Override(1, 10.0, 20.0, "skip"))
    assert config_from_json(config_to_json(c)) == c
    assert apply_schedule_patch(c, {"observer": None}).observer is None
    for bad, field in [
        ({}, "params"),
        ({"observer": {"latitude_deg": 99, "longitude_deg": 0}}, "latitude_deg"),
        ({"observer": {"latitude_deg": 9}}, "longitude_deg"),
        ({"lead_s": 301}, "lead_s"),
        ({"trail_s": float("nan")}, "trail_s"),
        ({"enabled": 1}, "enabled"),
        ({"when_recording": "maybe"}, "when_recording"),
        ({"overrides": []}, "overrides"),
    ]:
        with pytest.raises(SettingsError) as err:
            apply_schedule_patch(c, bad)
        assert err.value.field == field
