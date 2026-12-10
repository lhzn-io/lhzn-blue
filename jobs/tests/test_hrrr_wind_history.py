"""The map's HRRR wind by day (hrrr_grid.publish_days and hrrr_grid.backfill_days), without network access."""

from __future__ import annotations

import json
from types import SimpleNamespace

import numpy as np
import pandas as pd

from lhzn_blue_jobs import build, hrrr_grid as hg

NX, NY = 3, 2
NOW = pd.Timestamp("2026-10-20T12:00")


def vk(t: pd.Timestamp) -> str:
    return f"{t:%Y-%m-%dT%H:%MZ}"


def frame(t: pd.Timestamp, lead: int = 1) -> dict:
    c = t - pd.Timedelta(hours=lead)
    return {"valid_time": vk(t), "cycle": f"{c:%Y-%m-%dT%HZ}", "lead": lead, "u": "AAAAAAAA", "v": "AAAAAAAA"}


def main_file(first: pd.Timestamp, last: pd.Timestamp, version: int = hg.MESH_VERSION) -> dict:
    return {
        "box": list(hg.BOX),
        "encoding": {"type": "int8 base64", "step": hg.STEP},
        "mesh": {"version": version, "nx": NX, "ny": NY, "block": {"row0": 10, "col0": 20}, "centre_lon": [-73.0] * (NX * NY)},
        "frames": [frame(t) for t in pd.date_range(first, last, freq="h")],
    }


def times(doc: dict) -> list[str]:
    return [f["valid_time"] for f in doc["frames"]]


# ---------------------------------------------------------------------------------------------------------------
# The day files (tile store)


def test_publish_days_folds_final_hours_and_never_rewrites(tmp_path):
    from lhzn_blue_jobs import tiles

    store, ts = build.Store(str(tmp_path / "kv")), tiles.TileStore(str(tmp_path / "tiles"))
    main = main_file(NOW - pd.Timedelta(hours=24), NOW + pd.Timedelta(hours=48))
    store.write_json(hg.KEY, main, max_age=600)
    assert hg.publish_days(ts, store, end=NOW) == []
    final = NOW - pd.Timedelta(hours=hg.FINAL_H)
    d1 = json.loads(ts.get(hg.day_path("2026-10-19")))
    d2 = json.loads(ts.get(hg.day_path("2026-10-20")))
    assert times(d1) == [vk(t) for t in pd.date_range(NOW - pd.Timedelta(hours=24), "2026-10-19T23:00", freq="h")]
    assert times(d2) == [vk(t) for t in pd.date_range("2026-10-20T00:00", final, freq="h")]  # nothing newer than final
    assert d2["day"] == "2026-10-20" and "gust" not in d2["frames"][0] and "corner_lon" not in d2["mesh"]
    assert json.loads(ts.get(hg.DAYS_INDEX))["days"] == ["2026-10-19", "2026-10-20"]
    # A later main file with another frame for an hour held: the held frame stays.
    later = main_file(NOW - pd.Timedelta(hours=20), NOW + pd.Timedelta(hours=52))
    later["frames"] = [{**f, "lead": 9} for f in later["frames"]]
    store.write_json(hg.KEY, later, max_age=600)
    hg.publish_days(ts, store, end=NOW + pd.Timedelta(hours=4))
    d2b = json.loads(ts.get(hg.day_path("2026-10-20")))
    by = {f["valid_time"]: f["lead"] for f in d2b["frames"]}
    assert by[vk(final)] == 1 and by[vk(final + pd.Timedelta(hours=4))] == 9


def test_publish_days_leaves_a_day_on_another_grid(tmp_path):
    from lhzn_blue_jobs import tiles

    store, ts = build.Store(str(tmp_path / "kv")), tiles.TileStore(str(tmp_path / "tiles"))
    old = main_file(NOW, NOW, version=hg.MESH_VERSION + 1)
    ts.put(hg.day_path("2026-10-20"), json.dumps({**old, "frames": []}).encode(), max_age=1)
    store.write_json(hg.KEY, main_file(NOW - pd.Timedelta(hours=24), NOW + pd.Timedelta(hours=48)), max_age=600)
    assert hg.publish_days(ts, store, end=NOW) == ["hrrr wind days 2026-10-20: another grid"]
    assert json.loads(ts.get(hg.day_path("2026-10-20")))["frames"] == []
    assert json.loads(ts.get(hg.DAYS_INDEX))["days"] == ["2026-10-19"]


def test_backfill_days_fills_a_span_once(tmp_path, monkeypatch):
    from lhzn_blue_jobs import tiles

    store, ts = build.Store(str(tmp_path / "kv")), tiles.TileStore(str(tmp_path / "tiles"))
    store.write_json(hg.KEY, main_file(NOW - pd.Timedelta(hours=24), NOW + pd.Timedelta(hours=48)), max_age=600)
    held = frame(pd.Timestamp("2026-09-14T05:00"), lead=3)
    hg._write_days(ts, store.read_json(hg.KEY), {"2026-09-14": [held]})
    calls = []
    skip = pd.Timestamp("2026-09-14T08:00")

    def fake_fetch(cycle, lead, block, land, workdir):
        valid = cycle + pd.Timedelta(hours=lead)
        calls.append(valid)
        if valid == skip:
            return None, 0  # no cycle in the 3 h before it
        a = SimpleNamespace(values=np.full((NY, NX), 1.0), attrs={"GRIB_uvRelativeToGrid": 0})
        return {"u10": a, "v10": a}, 10

    monkeypatch.setattr(hg, "_fetch", fake_fetch)
    s = hg.backfill_days(ts, store, "2026-09-14", "2026-09-15", end=NOW)
    assert s["hours_read"] == 47 - 1 and s["not_published"] == ["2026-09-14T08:00Z"] and s["other_grid"] == []
    assert pd.Timestamp("2026-09-14T05:00") not in calls  # an hour held is not read again
    d = json.loads(ts.get(hg.day_path("2026-09-14")))
    assert len(d["frames"]) == 23 and next(f for f in d["frames"] if f["valid_time"] == held["valid_time"])["lead"] == 3
    assert json.loads(ts.get(hg.DAYS_INDEX))["days"] == ["2026-09-14", "2026-09-15"]
    calls.clear()
    assert hg.backfill_days(ts, store, "2026-09-14", "2026-09-15", end=NOW)["hours_read"] == 0
    assert calls == [skip] * hg.BACKFILL_MAX_LEAD  # only the hour not published is tried again
