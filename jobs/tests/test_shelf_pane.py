"""The shelf's 3D boxes (shelf_pane): the drawn layers, DOPPIO's cells as flat tiles, each model's files from a
synthetic read, and the whole mesh's geometry file for the sections."""

import gzip
import json
import struct
from datetime import datetime, timezone

import numpy as np
import pandas as pd
import pytest
import xarray as xr

from lhzn_blue_jobs import lis_pane, shelf, shelf_pane as sp, tiles

END = datetime(2026, 12, 1, 14, 30, tzinfo=timezone.utc)
BOX = sp.Box("test", "Test box", (-71.0, 40.0, -70.9, 40.1), (-70.95, 40.05))


def test_drawn_layers_keep_surface_and_bottom():
    assert sp.drawn_layers(45) == [0, 4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 44]
    assert sp.drawn_layers(40) == [0, 4, 8, 12, 16, 20, 24, 28, 32, 36, 39]
    sig = np.linspace(0, -1, 46)[:, None].repeat(3, axis=1)
    bands = sp.band_levels(sig, sp.drawn_layers(45))
    assert bands.shape == (13, 3)
    assert bands[0, 0] == 0 and bands[-1, 0] == -1  # the surface, then the bed
    assert np.all(np.diff(bands[:, 0]) < 0)


def test_east_north_about_the_origin():
    e, n = sp.east_north([-70.95, -70.85], [40.05, 40.15], BOX.origin)
    assert abs(e[0]) < 1e-6 and abs(n[0]) < 1e-6
    assert 8400 < e[1] < 8600 and 11000 < n[1] < 11200  # 0.1 deg east at 40 N, 0.1 deg north


def test_doppio_cells_are_flat_tiles_of_their_own():
    lon, lat = np.meshgrid(np.linspace(-71, -70.8, 4), np.linspace(40, 40.2, 3))
    wet = np.ones_like(lon, dtype=bool)
    wet[0, 0] = False
    nodes, tri = sp.doppio_cells(lon, lat, wet)
    n = int(wet.sum())
    assert nodes.shape == (4 * n, 2) and tri.shape == (2 * n, 3)
    # Each triangle's nodes belong to one cell (no corner shared), so each cell's bed is one flat depth.
    assert np.all(tri // 4 == (np.arange(2 * n) // 2)[:, None])
    # Clockwise in east and north, as NECOFS's triangles come from forcingkit.
    x, y = nodes[:, 0] * np.cos(np.radians(40.1)), nodes[:, 1]
    a = (x[tri[:, 1]] - x[tri[:, 0]]) * (y[tri[:, 2]] - y[tri[:, 0]]) - (x[tri[:, 2]] - x[tri[:, 0]]) * (y[tri[:, 1]] - y[tri[:, 0]])
    assert np.all(a < 0)
    # The corners are the 2D page's (shelf.quads).
    corners, quad = shelf.quads(lon, lat, wet)
    assert np.allclose(nodes, corners[quad].reshape(-1, 2))


def necofs_volume(times, layers):
    """Two triangles in the box, five levels (four layers), u 0.3 m/s plus a tenth of the layer index."""
    node_lon = np.array([-70.97, -70.93, -70.93, -70.97])
    node_lat = np.array([40.03, 40.03, 40.07, 40.07])
    ks = sorted({k % 4 for k in layers})
    T = len(times)
    u = np.stack([np.full((T, 2), 0.3 + 0.1 * k) for k in ks], axis=1)
    sig = np.linspace(0, -1, 5)
    mid = 0.5 * (sig[:-1] + sig[1:])[ks]
    w = np.stack([np.full((T, 2), 0.001 * (k + 1)) for k in ks], axis=1)  # upward, 1 mm/s per layer index plus one
    return xr.Dataset(
        {
            "u": (("time", "siglay", "element"), u), "v": (("time", "siglay", "element"), -u),
            "ww": (("time", "siglay", "element"), w),
            "siglay": (("siglay", "node"), np.repeat(mid[:, None], 4, axis=1)),
            "zeta": (("time", "node"), np.full((T, 4), 0.2)),
            "h": (("node",), np.array([60.0, 80.0, 120.0, 100.0])),
            "siglev": (("siglev", "node"), np.repeat(sig[:, None], 4, axis=1)),
            "node_lon": (("node",), node_lon), "node_lat": (("node",), node_lat),
            "triangles": (("element", "vertex"), np.array([[0, 2, 1], [0, 3, 2]])),
        },
        coords={"time": pd.DatetimeIndex(times), "layer": ("siglay", np.array(ks))},
        attrs={"url": "forecast"},
    )


def test_necofs_box_files(tmp_path, monkeypatch):
    # Every piece from the forecast, whatever today's date (the archive's files need the network).
    monkeypatch.setattr(shelf, "_necofs_pieces", lambda s, h, now=None: [(t0, n, None) for t0, n in shelf._pieces(s, h)])
    calls = []

    def reader(bbox, start, hours, url=None, variables=None, layers=None):
        calls.append({"hours": hours, "layers": layers, "variables": variables})
        return necofs_volume(pd.date_range(start, periods=hours, freq="h"), layers)

    start, hours = shelf.window(END)
    got = sp.necofs_box(BOX, pd.Timestamp(start), hours, float("inf"), reader)
    assert got["layers"] == [0, 3]  # four layers: the surface and the bottom
    assert all(c["layers"] == [0, 3] for c in calls[1:])
    assert len(got["steps"]) == hours // shelf.STEP_HOURS + 1  # 2-hourly
    assert got["siglev"].shape == (3, 4)  # two bands' tops and the bed, per node
    files = sp.model_files(BOX, "necofs", got, END)
    mesh = json.loads(files["mesh.json"])
    assert mesh["elements"] == 2 and mesh["nodes"] == 4 and mesh["layers"] == 2 and not mesh["sigma_uniform"]
    assert mesh["files"]["siglev"] == "siglev.f32" and mesh["buoy_element"] == -1
    head, steps = lis_pane.decode(files["window.bin"])
    first = steps[min(steps)]
    assert first["u"].shape == (2, 2) and first["zeta"].shape == (4,)
    assert first["u"][1, 0] == round(600 / lis_pane.UV_STEP_MM)  # the bottom layer: 0.6 m/s
    ts = tiles.TileStore(str(tmp_path))
    for name, blob in files.items():
        ts.put(f"{BOX.prefix}necofs/{name}", blob, 60)
    assert (tmp_path / "shelf/v1/3d/test/necofs/nodes.f32").stat().st_size == 4 * 3 * 4
    # The streamlines' data: w per step, layer and element; the layer centers per node.
    assert all(c["variables"] == ["u", "v", "ww", "zeta"] for c in calls[1:])
    assert mesh["files"]["w"] == "w.bin" and mesh["files"]["siglay"] == "siglay.f32"
    whead, w = sp.decode_w(files["w.bin"])
    assert w.shape == (len(steps), 2, 2) and whead["times"] == head["times"]
    assert np.allclose(w[0, :, 0], [0.001, 0.004])  # the surface layer and the bottom (index 3) layer
    lay = np.frombuffer(files["siglay.f32"], dtype="<f4").reshape(2, 4)
    assert np.allclose(lay[:, 0], [-0.125, -0.875])
    assert mesh["stats"]["w_mm_s_max"] == 4.0


def test_necofs_box_archived_period_starts_at_its_first_archived_hour(monkeypatch):
    # The archive lacks the period's first hour: forcingkit names the rolling forecast's file for it.
    from forcingkit.fetchers import necofs as fk

    def pieces(s, h, now=None):
        out = [(t0, n, "archive") for t0, n in shelf._pieces(s + pd.Timedelta(hours=1), h - 1)]
        return [(s, 1, fk.NECOFS_GOM7_URL), *out]

    monkeypatch.setattr(shelf, "_necofs_pieces", pieces)
    urls = []

    def reader(bbox, start, hours, url=None, variables=None, layers=None):
        urls.append(url)
        return necofs_volume(pd.date_range(start, periods=hours, freq="h"), layers)

    start = pd.Timestamp("2026-07-03")
    got = sp.necofs_box(BOX, start, 49, float("inf"), reader, src="hindcast")
    assert fk.NECOFS_GOM7_URL not in urls
    assert min(got["steps"]) == start + pd.Timedelta(hours=2)  # 01 UTC is off the 2-hour grid
    assert len(got["steps"]) == 24


def test_publish_week_writes_both_parts_under_the_week_and_keeps_going(tmp_path, monkeypatch):
    from lhzn_blue_jobs import shelf_obs

    monkeypatch.setattr(shelf, "_necofs_pieces", lambda s, h, now=None: [(t0, n, "archive") for t0, n in shelf._pieces(s, h)])
    urls = []

    def reader(bbox, start, hours, url=None, variables=None, layers=None):
        urls.append(url)
        return necofs_volume(pd.date_range(start, periods=hours, freq="h"), layers)

    def no_doppio(*a, **k):
        raise RuntimeError("THREDDS down")

    monkeypatch.setattr(shelf_obs, "moorings", lambda: [
        {"id": "cp02pmci-x", "name": "Pioneer central inshore profiler mooring", "lon": -70.95, "lat": 40.05,
         "first": "2014-01-01", "last": "2022-11-19"},
        {"id": "cp01cnsm-x", "name": "Pioneer central surface mooring", "lon": -70.95, "lat": 40.05,
         "first": "2015-01-01", "last": "2022-06-16"},
        {"id": "far-x", "name": "Elsewhere", "lon": -60.0, "lat": 40.05, "first": "2014-01-01", "last": "2022-11-19"}])
    asked = []

    def fetch(server, id_, start, end):
        asked.append(id_)
        rows = [(t, float(d), 0.2, -0.1, 0.01) for t in pd.date_range(start.ceil("h"), end, freq="30min", inclusive="left")
                for d in range(14, 61, 4)]
        return pd.DataFrame(rows, columns=["time", "depth", "u", "v", "evl"])

    monkeypatch.setattr(shelf_obs, "fetch", fetch)
    ts = tiles.TileStore(str(tmp_path))
    out = sp.publish_week(ts, BOX, "2022-08-11", 2, {"necofs": reader, "doppio": no_doppio}, server=object())
    assert out["necofs"]["steps"] == 25 and "error" in out["doppio"]  # 49 hours, 2-hourly; DOPPIO failed alone
    assert urls[0] == "archive"  # the first read is the archive's file too, not the rolling forecast
    week = "shelf/v1/3d/test/weeks/2022-08-11/"
    mesh = json.loads((tmp_path / week / "necofs/mesh.json").read_text())
    assert mesh["source"].endswith("SMAST's NECOFS file, 2-hourly") and mesh["files"]["w"] == "w.bin"
    head, steps = lis_pane.decode((tmp_path / week / "necofs/window.bin").read_bytes())
    assert set(head["sources"]) == {"hindcast"}
    assert asked == ["cp02pmci-x"]  # outside the box: not asked; ended before the week: skipped
    doc = json.loads((tmp_path / week / "moorings.json").read_text())
    assert doc["records"] == 49 and doc["t0"] == int(pd.Timestamp("2022-08-11").timestamp()) and doc["step"] == 3600
    m = doc["moorings"][0]
    assert m["id"] == "CP02PMCI" and m["label"] == "Central inshore profiler" and (m["e"], m["n"]) == (0, 0)
    assert doc["skipped"] == {"CP01CNSM": "no record in the span"}
    uv = np.array(m["uv"], dtype=np.int8).reshape(49, len(m["depths"]), 2)
    # deepest bin 58 m, 4 m bins: the screen drops bins above 0.06 * 62 + 4 = 7.7 m, so all of 14 to 58 m are kept
    assert m["depths"][0] == 14 and m["bin_m"] == 4 and (uv[1] == [10, -5]).all()


def test_archive_note_names_the_product_read():
    from forcingkit.fetchers import doppio, necofs

    day = f"{necofs.NECOFS_GOM_ARCHIVE_BASE.rsplit('/', 1)[0]}/necofs_history/NECOFS_GOM7_2026_07_29.nc"
    assert sp.archive_note("necofs", day) == "SMAST's GOM7 daily history"
    assert sp.archive_note("doppio", doppio.REANALYSIS_URL).startswith("the reanalysis ")
    assert sp.archive_note("doppio", doppio.REALTIME_URL).startswith("the real-time forecast system ")
    assert sp.archive_note("doppio", None) == "the archive"


def test_archive_only_boxes_are_found_by_key_but_not_read_daily():
    assert sp.box_for("slope") is sp.SLOPE and sp.box_for("pioneer") is sp.PIONEER and sp.box_for("nowhere") is None
    assert not set(sp.ARCHIVE_BOXES) & set(sp.BOXES)
    with pytest.raises(ValueError, match="1 to 10"):
        sp.publish_week(None, sp.SLOPE, "2026-07-28", 11)


def test_quantise_w_steps_and_limits():
    q = sp.quantise_w(np.array([0.0, 1e-5, -2.5e-4, np.nan, 1.0]))
    assert q.tolist() == [0, 1, -25, 0, 32767]


def test_geometry_round_trip_and_sigma_table():
    rng = np.random.default_rng(1)
    n = 300
    h = np.geomspace(20, 2000, n)
    # GOM7-like: uniform sigma shallower than 225 m; thin fixed layers near the surface deeper down.
    lev = np.linspace(0, -1, 46)
    sig = np.repeat(lev[:, None], n, axis=1)
    deep = h > 225
    sig[1:3, deep] = -(np.array([[5.0], [10.0]]) / h[deep])
    nodes = np.stack([rng.uniform(-71, -70, n), rng.uniform(40, 41, n)], axis=1)
    tri = np.array([[0, 1, 2], [2, 3, 4]])
    blob, digest = sp.geometry_blob(nodes, tri, h, sig)
    g = sp.read_geometry(blob)
    assert g["head"]["hash"] == digest and g["head"]["nodes"] == n and g["head"]["elements"] == 2
    assert np.allclose(g["lonlat"], nodes.astype("<f4"))
    assert np.allclose(g["h_dm"] / 10, h, atol=0.05)
    assert g["tri"].tolist() == tri.tolist()
    sbd = g["head"]["sigma_by_depth"]
    assert len(sbd["depths_m"]) == sp.SIGMA_BINS and len(sbd["levels"][0]) == 46
    assert sbd["max_error_m"] < 1.0
    raw = gzip.decompress(blob)
    assert raw[:4] == b"LHZG" and struct.unpack("<I", raw[4:8])[0] > 0


def test_publish_geometry_only_when_the_mesh_changes(tmp_path):
    ts = tiles.TileStore(str(tmp_path))
    nodes = np.array([[-71.0, 40.0], [-70.9, 40.0], [-70.9, 40.1]])
    tri = np.array([[0, 1, 2]])
    h = np.array([50.0, 60.0, 70.0])
    sig = np.repeat(np.linspace(0, -1, 46)[:, None], 3, axis=1)
    assert sp.publish_geometry(ts, nodes, tri, h, sig)
    assert not sp.publish_geometry(ts, nodes, tri, h, sig)
    assert sp.publish_geometry(ts, nodes, tri, h + 1, sig)
