"""SST over the Northeast U.S. Shelf (shelf_mur.py): the water mask from elevation samples, and a whole run into a
local tile store with stand-in MUR and ETOPO reads."""

import json

import numpy as np
import pandas as pd
import xarray as xr

import pytest
import requests

from lhzn_blue_jobs import coastwatch_guard
from lhzn_blue_jobs import shelf_mur as sm
from lhzn_blue_jobs import tiles
from lhzn_blue_jobs.build import Store

GRID = {"lon0": -71.0, "lat0": 40.0, "dlon": 0.01, "dlat": 0.01, "nx": 4, "ny": 3}


@pytest.fixture(autouse=True)
def answering(monkeypatch):
    """CoastWatch answers the guard's question unless a test says otherwise; no request leaves the machine."""
    coastwatch_guard.reset()
    monkeypatch.setattr(coastwatch_guard, "servers", lambda ids: ["https://cw.example/erddap"])

    class Ok:
        def raise_for_status(self):
            return None

    monkeypatch.setattr(coastwatch_guard.requests, "get", lambda url, **kw: Ok())
    yield
    coastwatch_guard.reset()


def test_water_mask_takes_the_share_of_samples_below_sea_level():
    # Four samples per pixel (two each way); the first column all land, the second half below 0 m, the rest sea.
    lon = -71.0 - 0.0025 + 0.005 * np.arange(8)
    lat = 40.0 - 0.0025 + 0.005 * np.arange(6)
    z = np.full((6, 8), -10.0)
    z[:, 0:2] = 5.0
    z[:, 2] = 5.0  # second column: half its samples on land
    water = sm.water_mask(GRID, lon, lat, z)
    assert water.shape == (3, 4)
    assert not water[:, 0].any()
    assert water[:, 1].all()  # half is enough
    assert water[:, 2:].all()


def test_water_mask_leaves_a_pixel_without_samples_as_land():
    water = sm.water_mask(GRID, np.array([-70.99]), np.array([40.0]), np.array([[-5.0]]))
    assert water.sum() == 1 and water[0, 1]


def _fake(monkeypatch, value_shift=0.0, end="2026-12-09 16:00"):
    lon = -71.0 + 0.01 * np.arange(4)
    lat = 40.0 + 0.01 * np.arange(3)
    value = np.full((3, 4), 12.0 + value_shift, dtype=np.float32)
    value[0, 0] = np.nan  # no analysis
    age = np.full((3, 4), 1.3, dtype=np.float32)

    def composite(ids, bbox, end, days):
        assert days == sm.WINDOW_DAYS
        ds = xr.Dataset({"value": (("lat", "lon"), value, {"units": "degC"}), "age_days": (("lat", "lon"), age)}, coords={"lat": lat, "lon": lon})
        ds.attrs.update(products="sst_mur", attribution="NASA JPL MUR SST, via NOAA CoastWatch (PO.DAAC)")
        return ds

    calls = []

    def etopo(bbox):
        calls.append(bbox)
        elon = -71.0 - 0.0025 + 0.005 * np.arange(8)
        elat = 40.0 - 0.0025 + 0.005 * np.arange(6)
        z = np.full((6, 8), -20.0)
        z[:, 6:] = 3.0  # the last column is land
        return elon, elat, z

    from forcingkit.fetchers import coastwatch

    monkeypatch.setattr(coastwatch, "composite", composite)
    monkeypatch.setattr(sm, "etopo", etopo)
    return calls


def test_publish_writes_the_day_masked_to_water(tmp_path, monkeypatch):
    calls = _fake(monkeypatch)
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    failed = sm.publish(Store(str(tmp_path / "out")), pd.Timestamp("2026-12-09 16:00", tz="UTC"), ts)
    assert failed == []
    latest = json.loads(ts.get(sm.LATEST))
    assert latest["day"] == "2026-12-08" and latest["file"] == "sst/days/20261208/mur.bin"  # 1.3 days before the run
    assert latest["grid"]["nx"] == 4 and latest["grid"]["ny"] == 3 and latest["days"] == ["2026-12-08"]
    v = tiles.decode_values(ts.get(f"shelf/v1/{latest['file']}"))
    sst = np.asarray(v["sst"]).reshape(3, 4)
    assert np.isnan(sst[0, 0])  # no analysis
    assert np.isnan(sst[:, 3]).all()  # land in ETOPO
    np.testing.assert_allclose(sst[1:, :3], 12.0, atol=0.01)
    np.testing.assert_allclose(np.asarray(v["age"]).reshape(3, 4)[1, 1], 1.3, atol=0.05)
    assert len(calls) == 1 and ts.get(f"shelf/v1/{sm.MASK}") is not None


def test_a_day_already_held_writes_nothing_and_the_mask_is_kept(tmp_path, monkeypatch):
    calls = _fake(monkeypatch)
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    store = Store(str(tmp_path / "out"))
    sm.publish(store, pd.Timestamp("2026-12-09 16:00", tz="UTC"), ts)
    before = ts.get(sm.LATEST)
    calls2 = _fake(monkeypatch, value_shift=5.0)
    assert sm.publish(store, pd.Timestamp("2026-12-09 22:00", tz="UTC"), ts) == []  # still the 8th's analysis
    assert ts.get(sm.LATEST) == before
    sm.publish(store, pd.Timestamp("2026-12-10 16:00", tz="UTC"), ts)  # the 9th's
    latest = json.loads(ts.get(sm.LATEST))
    assert latest["days"] == ["2026-12-08", "2026-12-09"]
    assert len(calls) == 1 and calls2 == []  # the mask came from the store


def test_a_source_outage_keeps_the_previous_day(tmp_path, monkeypatch):
    _fake(monkeypatch)
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    store = Store(str(tmp_path / "out"))
    sm.publish(store, pd.Timestamp("2026-12-09 16:00", tz="UTC"), ts)
    from forcingkit.fetchers import coastwatch

    def down(*a, **k):
        raise ConnectionError("ERDDAP down")

    monkeypatch.setattr(coastwatch, "composite", down)
    failed = sm.publish(store, pd.Timestamp("2026-12-10 16:00", tz="UTC"), ts)
    assert failed == []  # an upstream outage: recorded as such, not a fault (outages.record)
    assert json.loads(ts.get(sm.LATEST))["day"] == "2026-12-08"


def test_a_server_not_answering_is_skipped_without_reading_mur(tmp_path, monkeypatch):
    _fake(monkeypatch)
    from forcingkit.fetchers import coastwatch

    reads = []
    monkeypatch.setattr(coastwatch, "composite", lambda *a, **k: reads.append(a))

    def down(url, **kw):
        raise requests.ConnectTimeout("no route")

    monkeypatch.setattr(coastwatch_guard.requests, "get", down)
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    assert sm.publish(Store(str(tmp_path / "out")), pd.Timestamp("2026-12-09 16:00", tz="UTC"), ts) == []  # an outage
    assert reads == [] and ts.get(sm.LATEST) is None


def test_a_read_that_cannot_connect_marks_the_server_down_for_the_run(tmp_path, monkeypatch):
    _fake(monkeypatch)
    from forcingkit.fetchers import coastwatch

    def timeout(*a, **k):
        raise ValueError("ERDDAP: giving up after 3 attempts: https://cw.example/erddap/griddap/x.csv")

    monkeypatch.setattr(coastwatch, "composite", timeout)
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    sm.publish(Store(str(tmp_path / "out")), pd.Timestamp("2026-12-09 16:00", tz="UTC"), ts)
    with pytest.raises(coastwatch_guard.Unreachable):
        coastwatch_guard.require(coastwatch.QUANTITIES["sst"])
