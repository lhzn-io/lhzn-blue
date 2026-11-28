"""The Piscataqua Region buoys' HRRR stand-in (region.standin): newest missing hours first within the cycle budget,
lead 1 where it can, 2 or 3 h where the 1 h cycle is missing, a held hour replaced only by a shorter lead, and the
window kept to WINDOW_DAYS."""

from datetime import datetime, timezone

import pandas as pd

from lhzn_blue_jobs import hrrr_history, region
from lhzn_blue_jobs.build import Store, decode_frame

END = datetime(2026, 11, 28, 18, 20, tzinfo=timezone.utc)
REL = "v1/piscataqua-region/hrrr-history.json"
IDS = [b["id"] for b in region.load()["buoys"]]


def fake_fetch(calls, missing_cycles=()):
    """Stand-in for forcingkit: a frame per buoy, one row per (cycle, lead) valid hour, wind = the lead in kt."""

    def fetch(cycles, leads, pts):
        calls.append((sorted(cycles), list(leads)))
        out = {}
        for sid in pts:
            rows = []
            for c in cycles:
                if c in missing_cycles:
                    continue
                for lead in leads:
                    rows.append({"t": c + pd.Timedelta(hours=lead), "wind_kt": float(lead), "gust_kt": 1.0, "dir_deg": 90.0,
                                 "air_f": 40.0, "pressure_mb": 1010.0, "lead_h": float(lead)})
            if rows:
                df = pd.DataFrame(rows).set_index("t").sort_values("lead_h")
                out[sid] = df[~df.index.duplicated(keep="first")].sort_index()
        return out

    return fetch


def frame(store, sid):
    return decode_frame(store.read_json(REL)["buoys"][sid])


def test_newest_hours_first_within_the_budget(tmp_path, monkeypatch):
    calls = []
    monkeypatch.setattr(region, "_standin_fetch", fake_fetch(calls))
    store = Store(str(tmp_path))
    region.standin(store, END, max_cycles=24)
    f = frame(store, IDS[0])
    now = pd.Timestamp(END).floor("h")
    assert f["wind_kt"].dropna().index.max() == now and len(f["wind_kt"].dropna()) == 24
    assert (f["lead_h"].dropna() == 1).all()
    # The next run carries on with the next older day, not the same one.
    region.standin(store, END, max_cycles=24)
    assert len(frame(store, IDS[0])["wind_kt"].dropna()) == 48
    assert min(calls[1][0]) < min(calls[0][0])


def test_a_missing_1h_cycle_falls_back_to_2h_then_a_later_1h_replaces_it(tmp_path, monkeypatch):
    now = pd.Timestamp(END).floor("h")
    gone = now - pd.Timedelta(hours=11)  # the 1 h cycle for the hour 10 h ago
    calls = []
    monkeypatch.setattr(region, "_standin_fetch", fake_fetch(calls, missing_cycles={gone}))
    store = Store(str(tmp_path))
    region.standin(store, END, max_cycles=48)
    hour = now - pd.Timedelta(hours=10)
    assert frame(store, IDS[0]).loc[hour, "lead_h"] == 2
    monkeypatch.setattr(region, "_standin_fetch", fake_fetch(calls))  # the cycle turns up
    region.standin(store, END, max_cycles=48)
    assert frame(store, IDS[0]).loc[hour, "lead_h"] == 1


def test_settled_hours_are_not_read_again_and_old_ones_drop_out(tmp_path, monkeypatch):
    calls = []
    monkeypatch.setattr(region, "_standin_fetch", fake_fetch(calls))
    store = Store(str(tmp_path))
    region.standin(store, END, max_cycles=24 * region.WINDOW_DAYS)
    calls.clear()
    region.standin(store, END, max_cycles=24 * region.WINDOW_DAYS)
    assert calls == [] or all(not c for c, _ in calls)
    later = datetime(2026, 11, 30, 18, 20, tzinfo=timezone.utc)
    region.standin(store, later, max_cycles=24 * region.WINDOW_DAYS)
    f = frame(store, IDS[0])
    assert f.index.min() > pd.Timestamp(later) - pd.Timedelta(days=region.WINDOW_DAYS)
    assert set(store.read_json(REL)["buoys"]) == set(IDS)
    assert set(hrrr_history.DECIMALS) <= set(store.read_json(REL)["buoys"][IDS[0]])
