"""waves_days.py: the waves' past and future by day, each hour from the newest run that holds it."""

import base64
import json
from datetime import datetime, timedelta

import numpy as np
import pandas as pd
import xarray as xr

from lhzn_blue_jobs import tiles, waves_days as wd


def grid(steps, hs=1.0, frm=270.0, tp=6.0):
    n = len(steps)
    return {"lat": np.array([41.0, 41.1]), "lon": np.array([-73.0, -72.9]),
            "hs": np.full((n, 2, 2), hs, np.float32), "dir": np.full((n, 2, 2), frm, np.float32), "tp": np.full((n, 2, 2), tp, np.float32)}


def i8(s):
    return np.frombuffer(base64.b64decode(s), np.int8)


class FakeArchive:
    def __init__(self, files):
        self.files = files

    def names(self, months):
        return sorted(n for n in self.files if n[:7] in months)

    def get(self, name):
        return self.files[name]


def test_nwps_frames_encode_travel_direction_and_window():
    issue = datetime(2026, 11, 26, 0)
    steps = list(range(0, 10))
    out = wd.nwps_frames(grid(steps, hs=1.0, frm=270.0), issue, steps, issue + timedelta(hours=2), issue + timedelta(hours=5))
    assert sorted(out) == [f"2026-11-26T0{h}:00Z" for h in range(2, 6)]
    f = out["2026-11-26T02:00Z"]
    assert f["cycle"] == "2026-11-26T00Z" and f["lead"] == 2
    # From the west: travelling east, so u = +hs, v = 0 (steps of 0.05 m).
    assert i8(f["u"])[0] == 20 and i8(f["v"])[0] == 0


def test_merge_keeps_newest_run_per_hour():
    days: dict = {}
    a = {"2026-11-26T03:00Z": {"valid_time": "2026-11-26T03:00Z", "cycle": "2026-11-25T12Z"}}
    b = {"2026-11-26T03:00Z": {"valid_time": "2026-11-26T03:00Z", "cycle": "2026-11-26T00Z"}}
    assert wd.merge(days, b) == {"2026-11-26"}
    assert wd.merge(days, a) == set()  # an older run never replaces a newer one
    assert days["2026-11-26"]["2026-11-26T03:00Z"]["cycle"] == "2026-11-26T00Z"


def necofs(run0="2026-11-26T00:00", before_h=72, after_h=120):
    t = pd.date_range(pd.Timestamp(run0) - pd.Timedelta(hours=before_h), pd.Timestamp(run0) + pd.Timedelta(hours=after_h), freq="1h")
    n = 3
    return xr.Dataset(
        {"hs": (("time", "node"), np.full((len(t), n), 0.6, np.float32)),
         "wdir": (("time", "node"), np.full((len(t), n), 90.0, np.float32)),
         "tpeak": (("time", "node"), np.full((len(t), n), 4.0, np.float32)),
         "node_lon": (("node",), np.array([-73.0, -72.9, -72.95])), "node_lat": (("node",), np.array([41.0, 41.0, 41.1])),
         "triangles": (("nele", "three"), np.array([[0, 1, 2]]))},
        coords={"time": t})


def test_necofs_frames_cycle_is_run_day():
    ds = necofs()
    cycle, out = wd.necofs_frames(ds, datetime(2026, 11, 25), datetime(2026, 11, 25, 2))
    assert cycle == "2026-11-26T00Z"
    assert sorted(out) == ["2026-11-25T00:00Z", "2026-11-25T01:00Z", "2026-11-25T02:00Z"]
    hs = np.frombuffer(base64.b64decode(out["2026-11-25T00:00Z"]["hs"]), np.uint8)
    assert hs[0] == 12  # 0.6 m in steps of 0.05


def test_publish_folds_runs_once_and_prunes(tmp_path, monkeypatch):
    monkeypatch.setattr(wd, "KEEP_DAYS", 30)  # a cap still prunes
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    end = datetime(2026, 11, 28, 6)
    nw = FakeArchive({"2026/11/okx_nwps_CG1_20261127_0000.grib2": b"a", "2026/11/okx_nwps_CG1_20261127_1200.grib2": b"b"})
    nc = FakeArchive({"2026/11/necofs_waves_gom7_20261127_00.nc": b"c"})
    monkeypatch.setattr(wd.nwps, "Archive", lambda root, **kw: nc if "name" in kw else nw)
    monkeypatch.setattr(wd.nwps, "field_mesh", lambda g: {"nx": 1, "ny": 1, "version": 1})
    steps = list(range(0, 145))
    calls = []

    def read(data):
        calls.append(data)
        return {"steps": steps, "grid": grid(steps, hs=1.0 if data == b"a" else 2.0)}

    # An old day file to prune.
    ts.put(wd.day_path("nwps", "2026-10-01"), b"{}", max_age=1)
    ts.put(wd.INDEX, json.dumps({"runs": {"nwps": [], "necofs": []}, "days": {"nwps": ["2026-10-01"], "necofs": []}}).encode(), max_age=1)

    assert wd.publish(ts, "nw", "nc", end=end, read_nwps=read, open_necofs=lambda d: necofs("2026-11-27T00:00")) == []
    assert calls == [b"a", b"b"]
    day = json.loads(ts.get(wd.day_path("nwps", "2026-11-27")))
    by = {f["valid_time"]: f for f in day["frames"]}
    assert by["2026-11-27T11:00Z"]["cycle"] == "2026-11-27T00Z"  # before the 12Z run: the 00Z run
    assert by["2026-11-27T13:00Z"]["cycle"] == "2026-11-27T12Z"  # after it: the newer run
    assert len(day["frames"]) == 24
    last = json.loads(ts.get(wd.day_path("nwps", "2026-12-01")))["frames"][-1]["valid_time"]
    assert last == "2026-12-01T06:00Z"  # AHEAD_H past the step
    assert ts.get(wd.day_path("nwps", "2026-10-01")) is None
    assert json.loads(ts.get(wd.day_path("necofs", "2026-11-25")))["frames"][0]["cycle"] == "2026-11-27T00Z"
    index = json.loads(ts.get(wd.INDEX))
    assert index["runs"]["nwps"] == ["2026-11-27T00Z", "2026-11-27T12Z"] and "2026-10-01" not in index["days"]["nwps"]
    # Again: nothing new is read.
    calls.clear()
    wd.publish(ts, "nw", "nc", end=end, read_nwps=read, open_necofs=lambda d: necofs("2026-11-27T00:00"))
    assert calls == []


def test_publish_keeps_every_day_and_rebuilds_old_days(tmp_path, monkeypatch):
    """KEEP_DAYS = None: nothing pruned, and --since 40 days back keeps the old run's frames (a 30-day cap dropped them)."""
    assert wd.KEEP_DAYS is None
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    end = datetime(2026, 12, 9, 6)
    nw = FakeArchive({"2026/10/okx_nwps_CG1_20261030_0000.grib2": b"a"})
    monkeypatch.setattr(wd.nwps, "Archive", lambda root, **kw: nw)
    monkeypatch.setattr(wd.nwps, "field_mesh", lambda g: {"nx": 1, "ny": 1, "version": 1})
    steps = list(range(0, 49))
    ts.put(wd.day_path("nwps", "2026-10-01"), b"{}", max_age=1)
    ts.put(wd.INDEX, json.dumps({"runs": {"nwps": [], "necofs": []}, "days": {"nwps": ["2026-10-01"], "necofs": []}}).encode(), max_age=1)

    faults = wd.publish(ts, "nw", None, end=end, since=datetime(2026, 10, 29), read_nwps=lambda d: {"steps": steps, "grid": grid(steps)})
    assert faults == []
    assert ts.get(wd.day_path("nwps", "2026-10-01")) == b"{}"  # not pruned
    days = json.loads(ts.get(wd.INDEX))["days"]["nwps"]
    assert days == ["2026-10-01", "2026-10-30", "2026-10-31", "2026-11-01"]
    assert len(json.loads(ts.get(wd.day_path("nwps", "2026-10-30")))["frames"]) == 24
