"""Known orbital elements shared by the schedule tests."""

import json
from datetime import datetime, timezone

ISS_OMM = {
    "OBJECT_NAME": "ISS (ZARYA)",
    "EPOCH": "2019-06-05T12:12:58.000031",
    "MEAN_MOTION": 15.51174618,
    "ECCENTRICITY": 0.0008217,
    "INCLINATION": 51.6433,
    "RA_OF_ASC_NODE": 59.2583,
    "ARG_OF_PERICENTER": 16.4489,
    "MEAN_ANOMALY": 347.6017,
    "NORAD_CAT_ID": 25544,
    "BSTAR": 5.9442e-05,
    "MEAN_MOTION_DOT": 3.075e-05,
    "MEAN_MOTION_DDOT": 0.0,
}
ISS = 25544
ISS_EPOCH = datetime(2019, 6, 5, 12, 12, 58, tzinfo=timezone.utc).timestamp()
BOULDER = {"latitude_deg": 40.015, "longitude_deg": -105.27, "altitude_m": 1655, "label": "Boulder"}


def meteor_omm(norad_id: int, name: str, mean_anomaly: float = 307.4769) -> dict:
    """A Meteor-M-like orbit at the ISS epoch; change the anomaly to shift its passes."""
    return {
        **ISS_OMM,
        "OBJECT_NAME": name,
        "NORAD_CAT_ID": norad_id,
        "MEAN_MOTION": 14.24057605,
        "ECCENTRICITY": 0.0004725,
        "INCLINATION": 98.5871,
        "RA_OF_ASC_NODE": 27.648,
        "ARG_OF_PERICENTER": 52.684,
        "MEAN_ANOMALY": mean_anomaly,
        "BSTAR": 9.5149e-06,
        "MEAN_MOTION_DOT": -2.1e-07,
    }


def seed_elements(path, *omms, fetched_at: float) -> None:
    """Write an elements cache, as if downloaded at ``fetched_at``."""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(
            {
                str(o["NORAD_CAT_ID"]): {
                    "omm": o, "fetched_at": fetched_at, "last_contact": fetched_at, "last_offline": None, "error": None,
                }
                for o in omms
            }
        )
    )
