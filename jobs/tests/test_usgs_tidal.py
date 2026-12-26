"""The USGS gauges' latest single level reading, beside their hourly means."""

from datetime import datetime, timezone

import pandas as pd

from lhzn_blue_jobs import usgs_tidal as ut

GAUGE = {"id": "TEST", "usgs_id": "1", "name": "Test", "short": "Test", "lat": 41.0, "lon": -73.0, "side": "N",
         "navd88_above_mllw_ft": 4.0, "msl_above_mllw_ft": 3.9, "mhhw_above_mllw_ft": 7.8, "parameters": {"level": "62620"}}
NOW = datetime(2026, 12, 26, 21, 22, tzinfo=timezone.utc)


def _readings(n):
    t = pd.date_range("2026-12-26T19:00Z", periods=n, freq="6min")
    return pd.Series([0.1 * i for i in range(n)], index=t)


def test_the_latest_reading_keeps_its_own_time(monkeypatch):
    monkeypatch.setattr(ut, "load_gauges", lambda: [GAUGE])
    monkeypatch.setattr(ut, "continuous", lambda *a, **k: _readings(23))  # 19:00 to 21:12
    st = ut.live(None, None, NOW)["stations"]["TEST"]
    assert st["level_reading"] == {"time": "2026-12-26T21:12:00Z", "ft": 6.2}
    # The hourly series is unchanged: 21:00 is the mean of its three readings so far.
    assert st["last"]["level_ft"] == {"time": "2026-12-26T21:00:00Z", "value": 6.1}
    assert st["series"]["level_ft"] == [4.45, 5.45, 6.1]


def test_a_failed_refresh_keeps_the_last_reading(monkeypatch):
    monkeypatch.setattr(ut, "load_gauges", lambda: [GAUGE])
    monkeypatch.setattr(ut, "continuous", lambda *a, **k: _readings(23))
    prev = ut.live(None, None, NOW)

    def boom(*a, **k):
        raise RuntimeError("down")

    monkeypatch.setattr(ut, "continuous", boom)
    st = ut.live(prev, None, NOW)["stations"]["TEST"]
    assert st["level_reading"] == prev["stations"]["TEST"]["level_reading"]
    assert st["series"] == prev["stations"]["TEST"]["series"]
