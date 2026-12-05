"""Satellite night SST against the shelf models (shelf_sst.py): the pixels kept from a night file, the per-cell
means each model gets, and the archive's files and index entries, with or without the satellite's files out."""

import json
import time

import numpy as np
import pandas as pd
import pytest
import xarray as xr

from lhzn_blue_jobs import shelf, shelf_sst, tiles

from test_shelf import _fake_reads


def _night_file(tmp_path) -> bytes:
    """A 2 x 3 subset as THREDDS's NetCDF subset service returns it: one clear night pixel per kind of rejection."""
    sst = np.array([[[14.0, 15.0, 16.0], [17.0, np.nan, 19.0]]], dtype=np.float32)
    ql = np.array([[[5, 5, 3], [5, 5, 5]]], dtype=np.int8)
    flags = np.array([[[0, 512, 0], [2, 0, 0]]], dtype=np.int16)  # daytime at (0, 1), land at (1, 0)
    dtime = np.full((1, 2, 3), 6 * 3600.0, dtype=np.float32)
    ds = xr.Dataset(
        {
            "sea_surface_temperature": (("time", "lat", "lon"), sst),
            "quality_level": (("time", "lat", "lon"), ql),
            "l2p_flags": (("time", "lat", "lon"), flags),
            "sst_dtime": (("time", "lat", "lon"), dtime, {"units": "seconds"}),
        },
        coords={"time": [np.datetime64("2026-11-17T00:00:00")], "lat": [40.02, 40.0], "lon": [-70.0, -69.98, -69.96]},
    )
    path = tmp_path / "night.nc"
    ds["sst_dtime"].encoding["dtype"] = "float32"
    ds.to_netcdf(path, engine="h5netcdf")
    return path.read_bytes()


def test_read_pixels_keeps_clear_night_water(tmp_path):
    lon, lat, sst, when, water = shelf_sst.read_pixels(_night_file(tmp_path))
    assert water == 5  # the land pixel is not water
    assert sorted(sst.tolist()) == [14.0, 19.0]  # daytime, quality 3, land and the missing value dropped
    assert set(zip(lon.round(2).tolist(), lat.round(2).tolist())) == {(-70.0, 40.02), (-69.96, 40.0)}
    assert (when == pd.Timestamp("2026-11-17 06:00")).all()


def _night_at(wet_lon, wet_lat, sst=11.0, hour="2026-11-17 06:10"):
    """One pixel per DOPPIO water cell, just southeast of its center (inside the stand-in mesh's first triangle)."""
    lon, lat = wet_lon + 0.01, wet_lat - 0.01
    n = lon.size
    return shelf_sst.Night(lon, lat, np.full(n, sst), pd.DatetimeIndex([pd.Timestamp(hour)] * n), ["a_AM_N.nc", "b_PM_N.nc"], 2 * n)


def _brute_containing(nodes, tri, x, y):
    """Point location by barycentric test: the stand-in mesh repeats nodes where its squares touch, which matplotlib's
    finder refuses (a real mesh shares them)."""
    p = np.asarray(nodes)[np.asarray(tri)]  # (m, 3, 2)
    out = np.full(np.shape(x), -1, dtype=np.int64)
    for k, (px, py) in enumerate(zip(np.ravel(x), np.ravel(y))):
        a, b, c = p[:, 0], p[:, 1], p[:, 2]
        d = (b[:, 1] - c[:, 1]) * (a[:, 0] - c[:, 0]) + (c[:, 0] - b[:, 0]) * (a[:, 1] - c[:, 1])
        l1 = ((b[:, 1] - c[:, 1]) * (px - c[:, 0]) + (c[:, 0] - b[:, 0]) * (py - c[:, 1])) / d
        l2 = ((c[:, 1] - a[:, 1]) * (px - c[:, 0]) + (a[:, 0] - c[:, 0]) * (py - c[:, 1])) / d
        hit = np.flatnonzero((l1 >= 0) & (l2 >= 0) & (1 - l1 - l2 >= 0))
        if hit.size:
            out.flat[k] = hit[0]
    return out


def _grid():
    lon, lat = np.meshgrid(-70 + 0.07 * np.arange(8), 40 + 0.06 * np.arange(6))
    wet = np.ones(lon.shape, bool)
    wet[0, :2] = False
    return lon, lat, wet


def test_archive_day_writes_the_night_for_both_models(tmp_path, monkeypatch):
    _fake_reads(monkeypatch)
    monkeypatch.setattr(shelf, "containing", _brute_containing)
    lon, lat, wet = _grid()
    monkeypatch.setattr(shelf_sst, "fetch_night", lambda day, bbox, session=None: _night_at(lon[wet], lat[wet]))
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    entry, failed = shelf.archive_day(ts, "2026-11-17", time.monotonic() + 60)
    assert failed == []
    assert entry["sst"]["files"] == ["a_AM_N.nc", "b_PM_N.nc"] and entry["sst"]["clear"] == int(wet.sum())
    dop, nec = entry["models"]["doppio"]["sst"], entry["models"]["necofs"]["sst"]
    # DOPPIO is 12.0 everywhere: model minus satellite +1.0 in every cell.
    assert dop["cells"] == int(wet.sum()) and dop["bias"] == 1.0 and dop["rms"] == 1.0
    v = tiles.decode_values(ts.get(f"shelf/v1/{dop['wide']}"))
    assert v["steps"] == 1 and np.allclose(v["dsst"][0], 1.0, atol=0.01) and np.allclose(v["sat"][0], 11.0, atol=0.01)
    # NECOFS: each cell's first triangle holds its pixel; its temperature runs 8 to 20 over the elements.
    m = 2 * int(wet.sum())
    temp = np.linspace(8, 20, m)
    assert nec["cells"] == int(wet.sum())
    assert abs(nec["bias"] - (temp[0::2] - 11.0).mean()) < 1e-3
    pack = ts.get(f"shelf/v1/{nec['pack']}")
    for off, length, n in nec["tiles"].values():
        assert n == tiles.decode_values(pack[off : off + length])["elements"]
    vw = tiles.decode_values(ts.get(f"shelf/v1/{nec['wide']}"))
    assert vw["elements"] == entry["models"]["necofs"]["wide_cells"]
    # Each wide cell averages its two triangles by area over those with pixels: the first triangle alone.
    assert np.allclose(np.sort(vw["dsst"][0]), np.sort(temp[0::2] - 11.0), atol=0.06)


def test_a_late_night_is_added_by_a_later_run(tmp_path, monkeypatch):
    _fake_reads(monkeypatch)
    monkeypatch.setattr(shelf, "containing", _brute_containing)
    lon, lat, wet = _grid()
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    monkeypatch.setattr(shelf_sst, "fetch_night", lambda day, bbox, session=None: None)  # not out yet
    entry, failed = shelf.archive_day(ts, "2026-11-17", time.monotonic() + 60)
    assert failed == [] and "sst" not in entry and "sst" not in entry["models"]["doppio"]
    calls = []

    def fetch(day, bbox, session=None):
        calls.append(day)
        return _night_at(lon[wet], lat[wet], sst=12.5)

    monkeypatch.setattr(shelf_sst, "fetch_night", fetch)
    assert shelf.sst_fill(ts, ["2026-11-16", "2026-11-17"], lambda: time.monotonic() + 60) == []
    idx = json.loads(ts.get("shelf/v1/days/2026-11-17/index.json"))
    assert idx["sst"]["clear"] == int(wet.sum()) and idx["models"]["doppio"]["sst"]["bias"] == -0.5
    assert "pack" in idx["models"]["necofs"]["sst"] and idx["complete"]
    assert len(calls) == 1  # 2026-11-16 was never archived
    shelf.sst_fill(ts, ["2026-11-17"], lambda: time.monotonic() + 60)
    assert len(calls) == 1  # already compared: not fetched again


def _wide_counts(ts, day):
    idx = json.loads(ts.get(f"shelf/v1/days/{day}/index.json"))
    n = idx["models"]["necofs"]
    return (
        n["wide_cells"],
        tiles.decode(ts.get(f"shelf/v1/{n['wide']}"))["elements"],
        tiles.decode_values(ts.get(f"shelf/v1/{n['ts']['wide']}"))["elements"],
        tiles.decode_values(ts.get(f"shelf/v1/{n['sst']['wide']}"))["elements"],
    )


def test_redo_rebuilds_necofs_wide_files_written_at_another_count(tmp_path, monkeypatch):
    # An archive whose wide view came out at another element count (other code or libraries): the redo writes the
    # wide currents, temperature and salinity again beside the satellite's wide blob, all at one count.
    _fake_reads(monkeypatch)
    monkeypatch.setattr(shelf, "containing", _brute_containing)
    lon, lat, wet = _grid()
    monkeypatch.setattr(shelf_sst, "fetch_night", lambda day, bbox, session=None: _night_at(lon[wet], lat[wet]))
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    shelf.archive_day(ts, "2026-11-17", time.monotonic() + 60)
    n = _wide_counts(ts, "2026-11-17")[0]
    assert _wide_counts(ts, "2026-11-17") == (n, n, n, n)
    key = "shelf/v1/days/2026-11-17/index.json"
    idx = json.loads(ts.get(key))
    idx["models"]["necofs"]["wide_cells"] = n + 7
    ts.put(key, json.dumps(idx).encode(), 60)
    ts.put(f"shelf/v1/{idx['models']['necofs']['wide']}", b"stale", 60)
    shelf.sst_fill(ts, ["2026-11-17"], lambda: time.monotonic() + 60)
    assert ts.get(f"shelf/v1/{idx['models']['necofs']['wide']}") == b"stale"  # no redo: left alone
    assert shelf.sst_fill(ts, ["2026-11-17"], lambda: time.monotonic() + 60, redo=True) == []
    assert _wide_counts(ts, "2026-11-17") == (n, n, n, n)


def test_redo_refuses_a_mesh_other_than_the_archived_one(tmp_path, monkeypatch):
    _fake_reads(monkeypatch)
    monkeypatch.setattr(shelf, "containing", _brute_containing)
    lon, lat, wet = _grid()
    monkeypatch.setattr(shelf_sst, "fetch_night", lambda day, bbox, session=None: _night_at(lon[wet], lat[wet]))
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    shelf.archive_day(ts, "2026-11-17", time.monotonic() + 60)
    key = "shelf/v1/days/2026-11-17/index.json"
    idx = json.loads(ts.get(key))
    idx["models"]["necofs"]["cells"] += 1
    ts.put(key, json.dumps(idx).encode(), 60)
    failed = shelf.sst_fill(ts, ["2026-11-17"], lambda: time.monotonic() + 60, redo=True)
    assert failed == ["shelf sst 2026-11-17"]
    assert json.loads(ts.get(key)) == idx


def test_add_day_refuses_a_wide_blob_of_another_count(monkeypatch):
    _fake_reads(monkeypatch)
    monkeypatch.setattr(shelf, "containing", _brute_containing)
    lon, lat, wet = _grid()
    nodes, tri, centers, cells, times, _, _, _, _, scal = shelf.necofs_read(lon, lat, wet, None, time.monotonic() + 60, pd.Timestamp("2026-11-17"), 24, 1)
    models = {"necofs": {"wide_cells": 1}}
    nread = ((lon, lat, wet), nodes, tri, centers, cells, times, scal["temp"])
    with pytest.raises(ValueError, match="wide"):
        shelf_sst.add_day(lambda name, blob: None, "days/2026-11-17", models, _night_at(lon[wet], lat[wet]), None, nread)


def test_pixels_far_from_every_model_hour_are_left_out():
    times = pd.date_range("2026-11-17 00:00", periods=24, freq="h")
    when = pd.DatetimeIndex(["2026-11-17 05:40", "2026-11-17 23:50", "2026-11-18 02:00"])
    assert shelf_sst._hours(times, when).tolist() == [6, 23, -1]


def test_an_element_smaller_than_a_pixel_takes_the_pixel_it_lies_in():
    # Two triangles 0.004 degrees across, both inside one 0.02 degree pixel centered at (-70.0, 40.0); the pixel's
    # center lies in neither, so only the pixel-square rule gives them a value. A third triangle lies 0.03 away.
    nodes = np.array([[-69.996, 40.001], [-69.992, 40.001], [-69.992, 40.005], [-69.996, 40.005], [-69.97, 40.03], [-69.966, 40.03], [-69.966, 40.034]])
    tri = np.array([[0, 1, 2], [0, 2, 3], [4, 5, 6]])
    centers = nodes[tri].mean(axis=1)
    times = pd.date_range("2026-11-17 00:00", periods=24, freq="h")
    temp = np.tile(np.array([13.0, 14.0, 15.0]), (24, 1))
    night = shelf_sst.Night(np.array([-70.0]), np.array([40.0]), np.array([12.0]), pd.DatetimeIndex(["2026-11-17 06:00"]), ["x"], 1)
    res = shelf_sst.necofs_compare(night, nodes, tri, times, temp, centers)
    assert res["dsst"][:2].tolist() == [1.0, 2.0] and res["sat"][:2].tolist() == [12.0, 12.0]
    assert np.isnan(res["dsst"][2]) and res["n"].tolist() == [1.0, 1.0, 0.0]
    assert np.isnan(shelf_sst.necofs_compare(night, nodes, tri, times, temp)["dsst"]).all()  # without centers: none


def test_podaac_granules_keep_the_night_files(monkeypatch):
    def item(name):
        return {"umm": {"GranuleUR": name, "RelatedUrls": [{"URL": f"https://archive.example/{name}.nc"}, {"URL": f"https://opendap.earthdata.nasa.gov/c/granules/{name}"}]}}

    class Resp:
        def __init__(self, items):
            self.items = items

        def raise_for_status(self):
            pass

        def json(self):
            return {"items": self.items}

    class Session:
        def get(self, url, params=None, timeout=None):
            o = "AM" if "AM" in params["short_name"] else "PM"
            return Resp([item(f"20220811120000-STAR-L3S_GHRSST-SSTsubskin-LEO_{o}_D-ACSPO"), item(f"20220811120000-STAR-L3S_GHRSST-SSTsubskin-LEO_{o}_N-ACSPO")])

    got = shelf_sst.podaac_granules(Session(), pd.Timestamp("2022-08-11"))
    assert set(got) == {"AM_N", "PM_N"}
    assert all("_N-" in u and u.startswith("https://opendap.earthdata.nasa.gov/") for u in got.values())


def test_index_range_on_either_direction_of_grid():
    lat = np.round(np.arange(89.99, -90.0, -0.02), 2)  # the archive's descending latitudes
    i0, i1 = shelf_sst.index_range(lat, 36.0, 37.0)
    assert lat[i0] > 37.0 and lat[i1] < 36.0 and (lat[i0 + 1] <= 37.0) and (lat[i1 - 1] >= 36.0)
    lon = np.round(np.arange(-179.99, 180.0, 0.02), 2)
    j0, j1 = shelf_sst.index_range(lon, -70.0, -69.0)
    assert lon[j0] < -70.0 and lon[j1] > -69.0


def test_podaac_only_when_coastwatch_has_nothing_and_a_login_exists(monkeypatch):
    called = []
    monkeypatch.setattr(shelf_sst, "file_path", lambda session, day, orbit: None)
    monkeypatch.setattr(shelf_sst, "fetch_night_podaac", lambda day, bbox, session=None: called.append(day) or "podaac")
    monkeypatch.setattr(shelf_sst, "has_earthdata", lambda: False)
    assert shelf_sst.fetch_night("2022-08-11", (-75, 36, -70, 41), session=object()) is None
    monkeypatch.setattr(shelf_sst, "has_earthdata", lambda: True)
    assert shelf_sst.fetch_night("2022-08-11", (-75, 36, -70, 41), session=object()) == "podaac"
    assert len(called) == 1


def test_earthdata_token_from_the_env_file(monkeypatch, tmp_path):
    monkeypatch.delenv("EARTHDATA_TOKEN", raising=False)
    f = tmp_path / "earthdata.env"
    f.write_text("# Earthdata\nexport EARTHDATA_TOKEN='abc.def'\n")
    monkeypatch.setattr(shelf_sst, "EARTHDATA_ENV", str(f))
    assert shelf_sst.earthdata_token() == "abc.def"
    monkeypatch.setattr(shelf_sst, "EARTHDATA_ENV", str(tmp_path / "none.env"))
    assert shelf_sst.earthdata_token() is None
    monkeypatch.setenv("EARTHDATA_TOKEN", "xyz")
    assert shelf_sst.earthdata_token() == "xyz"
