"""Waves over the Northeast U.S. Shelf (shelf_waves.py): direction of travel, the cells kept, and a whole run into a
local tile store with stand-in model reads."""

import io
import json

import numpy as np
import pandas as pd

from lhzn_blue_jobs import shelf_waves as sv
from lhzn_blue_jobs import shelf_wind as sw
from lhzn_blue_jobs import tiles
from lhzn_blue_jobs.build import Store

T = pd.Timestamp


def test_components_point_where_the_waves_travel():
    u, v = sv.components(np.array([2.0, 1.0]), np.array([270.0, 0.0]))  # from the west, from the north
    np.testing.assert_allclose(u, [2.0, 0.0], atol=1e-6)  # toward the east
    np.testing.assert_allclose(v, [0.0, -1.0], atol=1e-6)  # toward the south


def test_key_names_the_atlantic_grid():
    assert sv.key(T("2026-12-08 06:00"), 7) == "noaa-gfs-bdp-pds/gfs.20261208/06/wave/gridded/gfswave.t06z.atlocn.0p16.f007.grib2"


def _fake(monkeypatch, tmp_path, fail=False):
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    lon, lat = np.meshgrid(np.arange(-71.0, -69.0, 0.1), np.arange(40.0, 41.0, 0.1))
    wet = np.ones(lon.shape, bool)
    wet[-2:, :] = False
    buf = io.BytesIO()
    np.savez_compressed(buf, lon=lon.astype(np.float32), lat=lat.astype(np.float32), wet=wet)
    ts.put(sw.GRID, buf.getvalue(), 60)
    reads = []

    def read_messages(cycle, lead, patterns, coords=False, path=None):
        reads.append((cycle, lead, tuple(patterns), path))
        if fail and not coords:
            raise FileNotFoundError("not posted")
        ga, gl = np.arange(39.52, 41.5, 0.16), np.arange(288.5, 291.5, 0.16)  # 0 to 360 east, as the file
        hs = np.full((ga.size, gl.size), 1.5)
        hs[-1, :] = np.nan  # land in the wave grid
        out = {"hs": hs, "dir": np.full(hs.shape, 225.0), "tp": np.full(hs.shape, 8.0)}
        out = {k: out[k] for k in patterns}
        if coords:
            out.update(lat=ga, lon=gl)
        return out

    monkeypatch.setattr(sv.gfs, "read_messages", read_messages)
    return ts, reads


def test_publish_writes_the_cells_and_latest(tmp_path, monkeypatch):
    ts, reads = _fake(monkeypatch, tmp_path)
    failed = sv.publish(Store(str(tmp_path / "out")), T("2026-12-08 12:00", tz="UTC"), ts, has_lead=lambda c, lead: True)
    assert failed == []
    m = json.loads(ts.get(sv.LATEST))["models"]["gfswave"]
    assert m["run"] == "waves/runs/20261208T12Z" and m["wide"] == "waves/runs/20261208T12Z/gfswave.bin"
    assert len(m["times"]) == sw.HOURS_BACK + sw.HOURS_AHEAD + 1
    assert m["cycles"][0] == ["2026-12-07T12Z", 0] and m["cycles"][-1][0] == "2026-12-08T06Z"
    d = tiles.decode(ts.get(f"shelf/v1/{m['wide']}"))
    assert d["elements"] == m["cells"] > 0 and d["verts"] == 4 and d["steps"] == len(m["times"])
    # From the south-west at 1.5 m: toward the north-east, about 1.06 m each way.
    np.testing.assert_allclose(d["u"], 1.06, atol=0.1)
    np.testing.assert_allclose(d["v"], 1.06, atol=0.1)
    np.testing.assert_allclose(tiles.decode_values(ts.get(f"shelf/v1/{m['ts']}"))["tp"], 8.0, atol=0.1)
    assert all(p and "/wave/gridded/gfswave." in p for *_, p in reads)


def test_a_failed_run_keeps_the_previous_entry(tmp_path, monkeypatch):
    ts, _ = _fake(monkeypatch, tmp_path)
    sv.publish(Store(str(tmp_path / "out")), T("2026-12-08 06:00", tz="UTC"), ts, has_lead=lambda c, lead: True)
    ts, _ = _fake(monkeypatch, tmp_path, fail=True)
    failed = sv.publish(Store(str(tmp_path / "out")), T("2026-12-08 12:00", tz="UTC"), ts, has_lead=lambda c, lead: True)
    assert failed and "gfswave" in failed[0]
    m = json.loads(ts.get(sv.LATEST))["models"]["gfswave"]
    assert m["run"] == "waves/runs/20261208T06Z"
    assert ts.get(f"shelf/v1/{m['wide']}") is not None
