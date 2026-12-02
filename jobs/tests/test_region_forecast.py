"""The Piscataqua Region's HRRR at its stations (region.hrrr_forecast): every station read, only complete cycles not
yet held, the Sound's page format, and the held file kept when nothing is new."""

from datetime import datetime, timezone

import pandas as pd

from lhzn_blue_jobs import forecast, region
from lhzn_blue_jobs.build import Store

END = datetime(2026, 12, 1, 14, 20, tzinfo=timezone.utc)
REL = "v1/piscataqua-region/forecast-hrrr.json"


def fake_fetch(calls):
    """Stand-in for forcingkit: rows for every point, leads 1 to 3, u10 = the lead in m/s."""

    def fetch(cycle, pts):
        calls.append((cycle, sorted(pts)))
        rows = [{"issue_time": cycle, "valid_time": cycle + pd.Timedelta(hours=lead), "lead_h": lead, "point": p, "field": f, "value": float(lead)}
                for p in pts for lead in (1, 2, 3) for f in ("u10", "v10")]
        return pd.DataFrame(rows)

    return fetch


def test_points_are_every_station():
    reg = region.load()
    pts = region.forecast_points(reg)
    parts = [reg[p].get("stations", []) if isinstance(reg[p], dict) else reg[p] for p in ("buoys", "shore", "levels", "asos")]
    want = {s["id"] for part in parts for s in part}
    assert set(pts) == want and {"GBB", "CML", "SEAV", "KPSM"} <= want


def test_complete_new_cycles_only(tmp_path):
    store = Store(str(tmp_path))
    calls = []
    done = {pd.Timestamp("2026-12-01T10:00"), pd.Timestamp("2026-12-01T11:00"), pd.Timestamp("2026-12-01T12:00")}
    added = region.hrrr_forecast(store, END, fetch=fake_fetch(calls), complete=lambda c: c in done)
    assert added == ["2026-12-01 10Z", "2026-12-01 11Z", "2026-12-01 12Z"]
    doc = store.read_json(REL)
    assert doc["waterway"] == "piscataqua-region"
    assert sorted(doc["cycles"]) == ["2026-12-01T10Z", "2026-12-01T11Z", "2026-12-01T12Z"]
    c = doc["cycles"]["2026-12-01T12Z"]
    assert c["leads"] == [1, 2, 3] and c["points"]["GBB"]["u10"] == [1.0, 2.0, 3.0]
    assert set(calls[0][1]) == set(region.forecast_points(region.load()))
    # The next run: 13Z is now complete; the held cycles are not read again.
    calls.clear()
    done.add(pd.Timestamp("2026-12-01T13:00"))
    added = region.hrrr_forecast(store, END, fetch=fake_fetch(calls), complete=lambda c: c in done)
    assert added == ["2026-12-01 13Z"] and [c for c, _ in calls] == [pd.Timestamp("2026-12-01T13:00")]
    assert len(store.read_json(REL)["cycles"]) == 4


def test_nothing_new_keeps_the_file(tmp_path):
    store = Store(str(tmp_path))
    region.hrrr_forecast(store, END, fetch=fake_fetch([]), complete=lambda c: c == pd.Timestamp("2026-12-01T12:00"))
    before = store.read_json(REL)
    assert region.hrrr_forecast(store, END, fetch=fake_fetch([]), complete=lambda c: False) == []
    assert store.read_json(REL) == before


def test_key_is_writable():
    from lhzn_blue_jobs import build

    assert build.WRITABLE.fullmatch(REL)
    assert forecast.KEEP_HOURS >= 48
