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

REVISIONS = sm.revisions  # the real CMR query; the autouse fixture stands it in
GRID = {"lon0": -71.0, "lat0": 40.0, "dlon": 0.01, "dlat": 0.01, "nx": 4, "ny": 3}


@pytest.fixture(autouse=True)
def answering(monkeypatch):
    """The satellite server answers the guard's question unless a test says otherwise, with an Earthdata token set
    (MUR is read from PO.DAAC); no request leaves the machine."""
    coastwatch_guard.reset()
    monkeypatch.setenv("EARTHDATA_TOKEN", "test-token")
    monkeypatch.setattr(coastwatch_guard, "servers", lambda ids: ["https://cw.example/erddap"])

    class Ok:
        def raise_for_status(self):
            return None

    monkeypatch.setattr(coastwatch_guard.requests, "get", lambda url, **kw: Ok())
    monkeypatch.setattr(sm, "revisions", lambda first, last: {})  # no CMR unless a test gives revisions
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
        ds.attrs.update(products="sst_mur_podaac", attribution="NASA JPL MUR SST, via NASA PO.DAAC")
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


def test_the_index_lists_each_day_s_extent(tmp_path, monkeypatch):
    _fake(monkeypatch)
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    store = Store(str(tmp_path / "out"))
    sm.publish(store, pd.Timestamp("2026-12-09 16:00", tz="UTC"), ts)
    _fake(monkeypatch, value_shift=2.0)
    sm.publish(store, pd.Timestamp("2026-12-10 16:00", tz="UTC"), ts)
    latest = json.loads(ts.get(sm.LATEST))
    assert latest["extents"] == {"2026-12-08": [12.0, 12.0], "2026-12-09": [14.0, 14.0]}


def test_an_index_without_extents_gets_them_from_the_day_files(tmp_path, monkeypatch):
    _fake(monkeypatch)
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    store = Store(str(tmp_path / "out"))
    sm.publish(store, pd.Timestamp("2026-12-09 16:00", tz="UTC"), ts)
    old = json.loads(ts.get(sm.LATEST))
    del old["extents"]  # as written before extents
    ts.put(sm.LATEST, json.dumps(old).encode(), 300, "application/json")
    assert sm.publish(store, pd.Timestamp("2026-12-09 22:00", tz="UTC"), ts) == []  # the same day
    latest = json.loads(ts.get(sm.LATEST))
    assert latest["extents"] == {"2026-12-08": [12.0, 12.0]} and latest["day"] == "2026-12-08"


def test_backfill_adds_past_days_and_keeps_the_newest(tmp_path, monkeypatch):
    _fake(monkeypatch)
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    store = Store(str(tmp_path / "out"))
    sm.publish(store, pd.Timestamp("2026-12-09 16:00", tz="UTC"), ts)  # the 8th
    before = json.loads(ts.get(sm.LATEST))
    from forcingkit.fetchers import coastwatch

    ends = []
    real = coastwatch.composite

    def composite(ids, bbox, end, days):
        ends.append(pd.Timestamp(end))
        ds = real(ids, bbox, end, days)
        ds["age_days"] = ds["age_days"] * 0 + (pd.Timestamp(end) - pd.Timestamp(end).normalize()).total_seconds() / 86400 - 0.375
        return ds  # the day's own 09:00 analysis

    monkeypatch.setattr(coastwatch, "composite", composite)
    assert sm.backfill(store, "2026-12-05", "2026-12-10", ts) == []  # the 8th and later are not backfilled
    latest = json.loads(ts.get(sm.LATEST))
    assert latest["days"] == ["2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08"]
    assert [f"{e:%Y-%m-%d}" for e in ends] == ["2026-12-05", "2026-12-06", "2026-12-07"]
    assert set(latest["extents"]) == set(latest["days"])
    assert {k: latest[k] for k in ("day", "file", "time", "generated_at")} == {k: before[k] for k in ("day", "file", "time", "generated_at")}
    assert sm.backfill(store, "2026-12-05", "2026-12-07", ts) == [] and ends[3:] == []  # held days are not read again



def test_a_new_grid_starts_the_days_afresh(tmp_path, monkeypatch):
    _fake(monkeypatch)
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    store = Store(str(tmp_path / "out"))
    sm.publish(store, pd.Timestamp("2026-12-09 16:00", tz="UTC"), ts)  # the 8th on the old grid
    from forcingkit.fetchers import coastwatch

    real = coastwatch.composite

    def wider(ids, bbox, end, days):
        ds = real(ids, bbox, end, days)
        return ds.assign_coords(lon=ds["lon"] - 0.01)  # the box grew west by a pixel

    monkeypatch.setattr(coastwatch, "composite", wider)
    assert sm.publish(store, pd.Timestamp("2026-12-10 16:00", tz="UTC"), ts) == []
    latest = json.loads(ts.get(sm.LATEST))
    assert latest["days"] == ["2026-12-09"] and latest["grid"]["lon0"] == pytest.approx(-71.01)
    assert set(latest["extents"]) == {"2026-12-09"}
    assert ts.get("shelf/v1/sst/days/20261208/mur.bin") is None  # the old grid's day is gone
    assert ts.get("shelf/v1/sst/days/20261209/mur.bin") is not None


def test_the_box_is_the_registry_s():
    from lhzn_blue_jobs.build import shelf_bbox

    assert sm.BBOX == shelf_bbox() == [-77.5, 35.0, -63.0, 46.0]
    assert sm.KEEP_DAYS == 731


def test_lake_ontario_is_not_water():
    grid = {"lon0": -76.6, "lat0": 43.5, "dlon": 0.01, "dlat": 0.01, "nx": 2, "ny": 1}
    lon = np.array([-76.6, -76.59])
    lat = np.array([43.5])
    assert not sm.water_mask(grid, lon, lat, np.array([[-50.0, -50.0]])).any()  # the lake's bed below 0 m
    assert sm.water_mask({**grid, "lat0": 38.3, "lon0": -76.3}, lon + 0.3, lat - 5.2, np.array([[-10.0, -10.0]])).all()  # the Chesapeake


def _etopo_nc(lat, lon, z) -> bytes:
    """A stand-in ERDDAP .nc reply: z on (latitude, longitude), latitude descending as ERDDAP serves ETOPO."""
    ds = xr.Dataset({"z": (("latitude", "longitude"), z[::-1])}, coords={"latitude": lat[::-1], "longitude": lon})
    return ds.to_netcdf()


def test_etopo_reads_oceanwatch_on_0_to_360_and_returns_west_longitudes(monkeypatch):
    asked = []

    class Reply:
        def __init__(self, body):
            self.content = body

        def raise_for_status(self):
            pass

    def get(url, headers=None, timeout=None):
        asked.append(url)
        lat = np.array([40.0, 40.01])
        lon = np.array([289.5, 289.51])  # 0 to 360, as OceanWatch's copy runs
        return Reply(_etopo_nc(lat, lon, np.array([[-30.0, 5.0], [-40.0, -1.0]], dtype=np.float32)))

    monkeypatch.setattr(requests, "get", get)
    monkeypatch.setattr(sm, "ETOPO_CHUNK_DEG", 1.0)
    lon, lat, z = sm.etopo([-70.5, 40.0, -70.49, 40.02])
    assert asked[0].startswith("https://oceanwatch.pifsc.noaa.gov/")
    assert "(289.50000):1:(289.51000)" in asked[0]  # the west longitudes asked east of 0
    assert np.allclose(lon, [-70.5, -70.49])
    assert np.allclose(lat, [40.0, 40.01])
    assert z.tolist() == [[-30.0, 5.0], [-40.0, -1.0]]


def test_etopo_falls_back_to_the_next_server(monkeypatch):
    tried = []

    def from_(url, shift, bbox):
        tried.append((url.split("/erddap")[0], shift))
        if "oceanwatch" in url:
            raise ConnectionError("refused")
        return np.array([-70.5]), np.array([40.0]), np.array([[-30.0]], dtype=np.float32)

    monkeypatch.setattr(sm, "_etopo_from", from_)
    lon, _, _ = sm.etopo([-70.5, 40.0, -70.4, 40.1])
    assert tried == [("https://oceanwatch.pifsc.noaa.gov", 360.0), ("https://coastwatch.pfeg.noaa.gov", 0.0)]
    assert lon.tolist() == [-70.5]


def test_etopo_fails_when_every_server_fails(monkeypatch):
    def from_(url, shift, bbox):
        raise ConnectionError("refused")

    monkeypatch.setattr(sm, "_etopo_from", from_)
    with pytest.raises(RuntimeError, match="every server failed"):
        sm.etopo([-70.5, 40.0, -70.4, 40.1])


def _daily(monkeypatch, shift: dict | None = None):
    """MUR read as at a day's 09:00 analysis (age 0), its value 10 C plus the day of the month plus ``shift[day]``;
    returns the days read (YYYYMMDD)."""
    lon = -71.0 + 0.01 * np.arange(4)
    lat = 40.0 + 0.01 * np.arange(3)
    read = []

    def composite(ids, bbox, end, days):
        t = pd.Timestamp(end)
        day = f"{t:%Y%m%d}"
        read.append(day)
        value = np.full((3, 4), 10.0 + t.day + (shift or {}).get(day, 0.0), dtype=np.float32)
        age = np.full((3, 4), (t - t.normalize()).total_seconds() / 86400 - 0.375, dtype=np.float32)  # 0 at 09:00
        ds = xr.Dataset({"value": (("lat", "lon"), value, {"units": "degC"}), "age_days": (("lat", "lon"), age)}, coords={"lat": lat, "lon": lon})
        ds.attrs.update(products="sst_mur_podaac", attribution="NASA JPL MUR SST, via NASA PO.DAAC")
        return ds

    from forcingkit.fetchers import coastwatch

    monkeypatch.setattr(coastwatch, "composite", composite)
    monkeypatch.setattr(sm, "etopo", lambda bbox: (-71.0025 + 0.005 * np.arange(8), 39.9975 + 0.005 * np.arange(6), np.full((6, 8), -20.0)))
    return read


def _sst(ts, file):
    return float(np.nanmean(np.asarray(tiles.decode_values(ts.get(f"shelf/v1/{file}"))["sst"])))


def test_the_newest_day_is_named_by_its_cmr_revision(tmp_path, monkeypatch):
    _daily(monkeypatch)
    monkeypatch.setattr(sm, "revisions", lambda first, last: {"20261210": 2})
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    assert sm.publish(Store(str(tmp_path / "out")), pd.Timestamp("2026-12-10 09:00", tz="UTC"), ts) == []
    latest = json.loads(ts.get(sm.LATEST))
    assert latest["file"] == "sst/days/20261210/mur.r2.bin"
    assert latest["files"] == {"2026-12-10": "sst/days/20261210/mur.r2.bin"} and latest["revisions"] == {"2026-12-10": 2}
    assert ts.get("shelf/v1/sst/days/20261210/mur.bin") is None


def test_a_day_posted_again_is_read_again_and_the_old_file_goes_a_run_later(tmp_path, monkeypatch):
    _daily(monkeypatch)
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    store = Store(str(tmp_path / "out"))
    revs = {"20261210": 2}
    monkeypatch.setattr(sm, "revisions", lambda first, last: dict(revs))
    sm.publish(store, pd.Timestamp("2026-12-10 09:00", tz="UTC"), ts)
    assert _sst(ts, "sst/days/20261210/mur.r2.bin") == pytest.approx(20.0)

    read = _daily(monkeypatch, shift={"20261210": 0.5})  # the 10th's analysis, posted again a day later
    revs.update({"20261210": 4, "20261211": 2})
    assert sm.publish(store, pd.Timestamp("2026-12-11 09:00", tz="UTC"), ts) == []
    assert read == ["20261211", "20261210"]  # the newest day, then the 10th again, at its analysis time
    latest = json.loads(ts.get(sm.LATEST))
    assert latest["days"] == ["2026-12-10", "2026-12-11"] and latest["file"] == "sst/days/20261211/mur.r2.bin"
    assert latest["files"]["2026-12-10"] == "sst/days/20261210/mur.r4.bin" and latest["revisions"]["2026-12-10"] == 4
    assert latest["extents"]["2026-12-10"] == [20.5, 20.5]
    assert _sst(ts, latest["files"]["2026-12-10"]) == pytest.approx(20.5)
    assert latest["superseded"] == ["sst/days/20261210/mur.r2.bin"]
    assert ts.get("shelf/v1/sst/days/20261210/mur.r2.bin") is not None  # a page holding the old index still reads it

    read.clear()
    sm.publish(store, pd.Timestamp("2026-12-11 15:00", tz="UTC"), ts)  # nothing posted again: only the deletion
    latest = json.loads(ts.get(sm.LATEST))
    assert ts.get("shelf/v1/sst/days/20261210/mur.r2.bin") is None and latest["superseded"] == []
    assert read == ["20261211"]


def test_a_day_without_a_revision_is_read_again_once_cmr_answers(tmp_path, monkeypatch):
    _daily(monkeypatch)
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    store = Store(str(tmp_path / "out"))

    def down(first, last):
        raise requests.ConnectionError("CMR down")

    monkeypatch.setattr(sm, "revisions", down)
    assert sm.publish(store, pd.Timestamp("2026-12-10 09:00", tz="UTC"), ts) == []  # an outage: a warning, not a fault
    assert json.loads(ts.get(sm.LATEST))["file"] == "sst/days/20261210/mur.bin"  # still written

    monkeypatch.setattr(sm, "revisions", lambda first, last: {"20261210": 6})
    assert sm.publish(store, pd.Timestamp("2026-12-10 15:00", tz="UTC"), ts) == []
    latest = json.loads(ts.get(sm.LATEST))
    assert latest["file"] == "sst/days/20261210/mur.r6.bin" and latest["superseded"] == ["sst/days/20261210/mur.bin"]


def test_revisions_are_capped_per_run_the_furthest_behind_first(tmp_path, monkeypatch):
    read = _daily(monkeypatch)
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    store = Store(str(tmp_path / "out"))
    days = [f"202612{d:02d}" for d in range(1, 9)]
    first = {d: 18 - 2 * i for i, d in enumerate(days)}  # older days further along, as MUR's are
    for d in days:
        monkeypatch.setattr(sm, "revisions", lambda a, b, d=d: {d: first[d]})
        sm.publish(store, pd.Timestamp(d, tz="UTC") + pd.Timedelta(hours=9), ts)
    read.clear()
    # Every day posted again: the 1st by 1 revision, the 8th by 8.
    monkeypatch.setattr(sm, "revisions", lambda a, b: {d: first[d] + i + 1 for i, d in enumerate(days)})
    monkeypatch.setattr(sm, "REVISE_PER_RUN", 3)
    sm.publish(store, pd.Timestamp("2026-12-08 15:00", tz="UTC"), ts)
    assert read == ["20261208", "20261208", "20261207", "20261206"]  # the newest (held), then the three furthest behind


def test_a_revision_read_that_fails_keeps_the_held_file(tmp_path, monkeypatch):
    _daily(monkeypatch)
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    store = Store(str(tmp_path / "out"))
    monkeypatch.setattr(sm, "revisions", lambda a, b: {"20261210": 2})
    sm.publish(store, pd.Timestamp("2026-12-10 09:00", tz="UTC"), ts)
    before = ts.get(sm.LATEST)
    from forcingkit.fetchers import coastwatch

    real = coastwatch.composite

    def flaky(ids, bbox, end, days):
        if pd.Timestamp(end).hour == 9 and pd.Timestamp(end).day == 10:
            raise ConnectionError("PO.DAAC HTTP 500")
        return real(ids, bbox, end, days)

    monkeypatch.setattr(coastwatch, "composite", flaky)
    monkeypatch.setattr(sm, "revisions", lambda a, b: {"20261210": 4})
    assert sm.publish(store, pd.Timestamp("2026-12-10 15:00", tz="UTC"), ts) == []  # an outage: tried again next run
    assert ts.get(sm.LATEST) == before


def test_revisions_reads_cmr_s_revision_ids(monkeypatch):
    asked = {}

    class Reply:
        def raise_for_status(self):
            pass

        def json(self):
            return {"items": [
                {"meta": {"revision-id": 8}, "umm": {"GranuleUR": "20261211090000-JPL-L4_GHRSST-SSTfnd-MUR-GLOB-v02.0-fv04.1"}},
                {"meta": {"revision-id": 2}, "umm": {"GranuleUR": "20261214090000-JPL-L4_GHRSST-SSTfnd-MUR-GLOB-v02.0-fv04.1"}},
            ]}

    def get(url, params=None, headers=None, timeout=None):
        asked.update(url=url, **params)
        return Reply()

    monkeypatch.setattr(requests, "get", get)
    out = REVISIONS(pd.Timestamp("2026-12-05", tz="UTC"), pd.Timestamp("2026-12-15 03:00", tz="UTC"))
    assert out == {"20261211": 8, "20261214": 2}
    assert asked["url"].endswith("/granules.umm_json") and asked["collection_concept_id"] == "C1996881146-POCLOUD"
    assert asked["temporal"] == "2026-12-05T00:00:00Z,2026-12-15T23:59:59Z"
