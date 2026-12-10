"""forecast_days.py: forecast runs by UTC day of issue, from the KV page files and from our archives."""

import json
from datetime import datetime

import pandas as pd

from lhzn_blue_jobs import build, forecast, forecast_days as fd, tiles


def kv_cycle(leads, v=1.0, grid=False):
    c = {"leads": leads, "points": {"WLIS": {"u10": [v] * len(leads)}}}
    if grid:
        c["grid"] = {"u": "AAAA"}
    return c


def test_publish_copies_kv_runs_by_day_and_keeps_the_fuller_copy(tmp_path, monkeypatch):
    store, ts = build.Store(str(tmp_path / "kv")), tiles.TileStore(str(tmp_path / "tiles"))
    full = list(range(3, 169, 3))
    store.write_json(fd.KV["hrrr"], {"schema": 1, "source": "HRRR", "units": {"u10": "m/s"},
                                     "cycles": {"2026-11-26T23Z": kv_cycle([1, 2]), "2026-11-27T00Z": kv_cycle([1, 2])}}, max_age=1)
    store.write_json(fd.KV["gfs"], {"schema": 1, "source": "GFS", "grid_encoding": {}, "cycles": {"2026-11-26T18Z": kv_cycle(full, grid=True)}}, max_age=1)
    store.write_json(fd.KV["nwps"], {"schema": 1, "cells": {"WLIS": {"km": 1.0}}, "archived": ["x"],
                                     "runs": {"2026-11-26T12Z": {"steps": [0, 1], "points": {"WLIS": {"hs": [1, 2]}}}}}, max_age=1)
    store.write_json(fd.KV["necofs-at-radar"], {"grid": {"nx": 4}, "encoding": {"step_cms": 2}, "source": "NECOFS", "runs": [
        {"issued": "2026-11-26T13:30:00Z", "t0": "2026-11-25T13:00:00Z", "step": 7200, "steps": 2, "cells": [5], "u": "AA==", "v": "AA=="}]}, max_age=1)
    monkeypatch.setattr(fd, "radar_days", lambda ts, first, last: {"written": []})
    monkeypatch.setattr(fd, "hindcast_days", lambda ts, store, first, last: {"written": []})
    # NECOFS's waves file is missing: reported, the others still copied.
    assert fd.publish(ts, store) == ["forecast days necofs"]
    h = json.loads(ts.get(fd.day_path("hrrr", "2026-11-26")))
    assert list(h["cycles"]) == ["2026-11-26T23Z"] and h["day"] == "2026-11-26" and h["units"] == {"u10": "m/s"}
    g = json.loads(ts.get(fd.day_path("gfs", "2026-11-26")))
    assert "grid" not in g["cycles"]["2026-11-26T18Z"] and "grid_encoding" not in g
    n = json.loads(ts.get(fd.day_path("nwps", "2026-11-26")))
    assert n["cells"] == {"WLIS": {"km": 1.0}} and "archived" not in n and n["runs"]["2026-11-26T12Z"]["steps"] == [0, 1]
    r = json.loads(ts.get(fd.day_path("necofs-at-radar", "2026-11-26")))
    assert r["grid"] == {"nx": 4} and r["encoding"] == {"step_cms": 2} and r["runs"]["2026-11-26T13:30:00Z"]["steps"] == 2
    index = json.loads(ts.get(fd.INDEX))["days"]
    assert index == {"hrrr": ["2026-11-26", "2026-11-27"], "gfs": ["2026-11-26"], "nwps": ["2026-11-26"], "necofs-at-radar": ["2026-11-26"]}
    # Later the KV GFS file thins that cycle to the verification leads: the full copy stays.
    store.write_json(fd.KV["gfs"], {"schema": 1, "cycles": {"2026-11-26T18Z": kv_cycle([6, 12, 24], v=9.0)}}, max_age=1)
    fd.publish(ts, store)
    assert json.loads(ts.get(fd.day_path("gfs", "2026-11-26")))["cycles"]["2026-11-26T18Z"]["leads"] == full


def rows(issue, leads, point="WLIS"):
    t = pd.Timestamp(issue)
    return pd.DataFrame([{"issue_time": t, "valid_time": t + pd.Timedelta(hours=lead), "lead_h": lead, "point": point,
                          "field": "u10", "value": float(lead)} for lead in leads])


def test_backfill_hrrr_from_the_csv_archive(tmp_path):
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    root = tmp_path / "arch"
    arch = forecast.Archive(str(root))
    for h in range(24):
        if h == 5:
            continue  # a cycle not archived
        c = pd.Timestamp("2026-09-14") + pd.Timedelta(hours=h)
        (root / arch.name(c)).parent.mkdir(parents=True, exist_ok=True)
        (root / arch.name(c)).write_bytes(forecast.to_csv_gz(rows(c, [1, 2, 3, 6])))
    s = fd.backfill(ts, "hrrr", "2026-09-14", "2026-09-14", str(root))
    assert s["runs_read"] == 23 and s["not_archived"] == ["2026-09-14T05Z"] and s["days_written"] == ["2026-09-14"]
    d = json.loads(ts.get(fd.day_path("hrrr", "2026-09-14")))
    c = d["cycles"]["2026-09-14T00Z"]
    assert c["leads"] == [1, 2, 3, 6] and c["points"]["WLIS"]["u10"] == [1.0, 2.0, 3.0, 6.0]
    assert json.loads(ts.get(fd.INDEX))["days"]["hrrr"] == ["2026-09-14"]
    # Again: only the cycle not archived is tried.
    assert fd.backfill(ts, "hrrr", "2026-09-14", "2026-09-14", str(root))["runs_read"] == 0


def test_backfill_gfs_reads_its_folder_beside_hrrr(tmp_path):
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    root = tmp_path / "arch"
    arch = forecast.Archive(str(root / "gfs"))
    c = pd.Timestamp("2026-09-14T12")
    (root / "gfs" / arch.name(c)).parent.mkdir(parents=True, exist_ok=True)
    (root / "gfs" / arch.name(c)).write_bytes(forecast.to_csv_gz(rows(c, [6, 12, 168])))
    s = fd.backfill(ts, "gfs", "2026-09-14", "2026-09-14", str(root))
    assert s["runs_read"] == 1 and len(s["not_archived"]) == 3
    assert json.loads(ts.get(fd.day_path("gfs", "2026-09-14")))["cycles"]["2026-09-14T12Z"]["leads"] == [6, 12, 168]


class FakeArchive:
    def __init__(self, files):
        self.files = files

    def names(self, months):
        return sorted(n for n in self.files if n[:7] in months)

    def get(self, name):
        return self.files[name]


def test_backfill_nwps_reads_the_buoys_from_each_run(tmp_path, monkeypatch):
    from lhzn_blue_jobs import nwps

    ts = tiles.TileStore(str(tmp_path / "tiles"))
    arch = FakeArchive({"2026/10/okx_nwps_CG1_20261013_0000.grib2": b"a", "2026/10/okx_nwps_CG1_20261013_1200.grib2": b"bad"})
    monkeypatch.setattr(nwps, "Archive", lambda root, **kw: arch)

    def read(data):
        if data == b"bad":
            raise ValueError("damaged")
        return {"steps": [0, 1], "points": {"WLIS": {"hs": [0.5, 0.6]}}, "cells": {"WLIS": {"km": 0.9}}, "grid": {"big": True}}

    s = fd.backfill(ts, "nwps", "2026-10-13", "2026-10-13", "nw", read_nwps=read)
    assert s["runs_read"] == 1 and s["failed"] == ["2026-10-13T12Z"]
    d = json.loads(ts.get(fd.day_path("nwps", "2026-10-13")))
    assert list(d["runs"]) == ["2026-10-13T00Z"] and d["cells"] == {"WLIS": {"km": 0.9}} and "grid" not in d["runs"]["2026-10-13T00Z"]
    assert "archived" not in d and d["source"].startswith("NWS Nearshore")


def test_day_files_go_to_the_tile_store_only():
    assert not build.WRITABLE.fullmatch(fd.day_path("hrrr", "2026-11-26"))
    assert not build.WRITABLE.fullmatch(fd.INDEX)


def radar_ds(day: str, filled: bool = True):
    import numpy as np
    import xarray as xr

    time = pd.date_range(f"{day}T00", periods=24, freq="h")
    u = np.full((24, 2, 2), np.nan)
    v = np.full((24, 2, 2), np.nan)
    if filled:
        u[3:, 0, 1], v[3:, 0, 1] = 0.2, -0.1
    return xr.Dataset({"u": (("time", "lat", "lon"), u), "v": (("time", "lat", "lon"), v)},
                      coords={"time": time, "lat": [40.9, 40.909], "lon": [-73.7, -73.6903]})


def test_radar_days_write_each_day_whole_and_skip_a_day_without_totals(tmp_path):
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    seen = []

    def load(day):
        seen.append(day)
        if day == "2026-11-27":
            raise RuntimeError("server unavailable")
        return radar_ds(day, filled=day != "2026-11-26")

    s = fd.radar_days(ts, "2026-11-25", "2026-11-27", load)
    assert seen == ["2026-11-25", "2026-11-26", "2026-11-27"]
    assert s == {"written": ["2026-11-25"], "no_totals": ["2026-11-26"], "failed": ["2026-11-27"]}
    d = json.loads(ts.get(fd.day_path("hfradar", "2026-11-25")))
    assert d["day"] == "2026-11-25" and d["cells"] == [1] and len(d["frames"]) == 24
    assert d["frames"][3]["valid_time"] == "2026-11-25T03:00:00Z" and d["frames"][3]["n"] == 1 and d["frames"][0]["n"] == 0
    assert ts.get(fd.day_path("hfradar", "2026-11-26")) is None
    assert json.loads(ts.get(fd.INDEX))["days"] == {"hfradar": ["2026-11-25"]}


def test_redo_span_is_today_and_the_two_days_before():
    assert fd._redo_span(datetime(2026, 12, 10, 15)) == ("2026-12-08", "2026-12-10")


def test_hindcast_days_read_only_smasts_own_file_and_skip_a_day_not_posted(tmp_path):
    import base64

    import numpy as np
    import xarray as xr

    from lhzn_blue_jobs import hfradar

    store, ts = build.Store(str(tmp_path / "kv")), tiles.TileStore(str(tmp_path / "tiles"))
    grid = {"lon0": -73.7, "lat0": 40.9, "dlon": 0.01, "dlat": 0.01, "nx": 4, "ny": 3}
    store.write_json("v1/fields/hfradar.json", {"grid": grid, "cells": [5, 11]}, max_age=60)
    asked = []

    def read(url):
        asked.append(url)
        u = np.full((24, 1), 0.30)
        u[2, 0] = np.nan
        return xr.Dataset({"u": (("time", "element"), u), "v": (("time", "element"), np.full((24, 1), -0.04)),
                           "node_lon": ("node", [-73.70, -73.68, -73.69]), "node_lat": ("node", [40.90, 40.90, 40.92]),
                           "triangles": (("element", "vertex"), [[0, 1, 2]])},
                          coords={"time": pd.date_range("2026-11-26T01", periods=24, freq="h")}, attrs={"url": url})

    posted = {hfradar.hindcast_url("2026-11-26")}
    s = fd.hindcast_days(ts, store, "2026-11-25", "2026-11-26", read, lambda u: u in posted)
    assert s == {"written": ["2026-11-26"], "not_posted": ["2026-11-25"], "failed": []}
    assert asked == ["http://www.smast.umassd.edu:8080/thredds/dodsC/models/fvcom/NECOFS/Archive/necofs_history/NECOFS_GOM7_2026_11_27.nc"]
    d = json.loads(ts.get(fd.day_path("necofs-hindcast", "2026-11-26")))
    assert d["t0"] == "2026-11-26T01:00:00Z" and d["step"] == 3600 and d["steps"] == 24 and d["cells"] == [5, 11]
    q = np.frombuffer(base64.b64decode(d["u"]), dtype=np.int8).reshape(24, 2)
    assert q[0].tolist() == [15, -128] and q[2].tolist() == [-128, -128]  # 30 cm/s in 2 cm/s steps; no element at 11
    assert ts.get(fd.day_path("necofs-hindcast", "2026-11-25")) is None
    assert json.loads(ts.get(fd.INDEX))["days"] == {"necofs-hindcast": ["2026-11-26"]}
    # Held days are not read again; a file that is not SMAST's daily history is refused.
    asked.clear()
    posted.add(hfradar.hindcast_url("2026-11-27"))
    s = fd.hindcast_days(ts, store, "2026-11-26", "2026-11-27", lambda u: read(u).assign_attrs(url="rolling forecast"), lambda u: u in posted)
    assert s["failed"] == ["2026-11-27"] and len(asked) == 1
