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


def test_publish_copies_kv_runs_by_day_and_keeps_the_fuller_copy(tmp_path):
    store, ts = build.Store(str(tmp_path / "kv")), tiles.TileStore(str(tmp_path / "tiles"))
    full = list(range(3, 169, 3))
    store.write_json(fd.KV["hrrr"], {"schema": 1, "source": "HRRR", "units": {"u10": "m/s"},
                                     "cycles": {"2026-11-26T23Z": kv_cycle([1, 2]), "2026-11-27T00Z": kv_cycle([1, 2])}}, max_age=1)
    store.write_json(fd.KV["gfs"], {"schema": 1, "source": "GFS", "grid_encoding": {}, "cycles": {"2026-11-26T18Z": kv_cycle(full, grid=True)}}, max_age=1)
    store.write_json(fd.KV["nwps"], {"schema": 1, "cells": {"WLIS": {"km": 1.0}}, "archived": ["x"],
                                     "runs": {"2026-11-26T12Z": {"steps": [0, 1], "points": {"WLIS": {"hs": [1, 2]}}}}}, max_age=1)
    # NECOFS's file is missing: reported, the others still copied.
    assert fd.publish(ts, store) == ["forecast days necofs"]
    h = json.loads(ts.get(fd.day_path("hrrr", "2026-11-26")))
    assert list(h["cycles"]) == ["2026-11-26T23Z"] and h["day"] == "2026-11-26" and h["units"] == {"u10": "m/s"}
    g = json.loads(ts.get(fd.day_path("gfs", "2026-11-26")))
    assert "grid" not in g["cycles"]["2026-11-26T18Z"] and "grid_encoding" not in g
    n = json.loads(ts.get(fd.day_path("nwps", "2026-11-26")))
    assert n["cells"] == {"WLIS": {"km": 1.0}} and "archived" not in n and n["runs"]["2026-11-26T12Z"]["steps"] == [0, 1]
    index = json.loads(ts.get(fd.INDEX))["days"]
    assert index == {"hrrr": ["2026-11-26", "2026-11-27"], "gfs": ["2026-11-26"], "nwps": ["2026-11-26"]}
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
