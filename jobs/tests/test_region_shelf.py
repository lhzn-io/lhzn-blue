"""The Northeast Shelf on the region jobs: the registry is chosen by id, NDBC buoys become hourly frames in the
region's units, and the fishery-gear bottom temperatures (region_fleet.py) reduce to one record per source, site and
day with the run that first held each. Offline: every fetch is faked."""

from datetime import datetime, timezone

import pandas as pd
import pytest

from lhzn_blue_jobs import region, region_fleet
from lhzn_blue_jobs.build import Store

END = datetime(2026, 12, 7, 21, 0, tzinfo=timezone.utc)

NDBC = """#YY  MM DD hh mm WDIR WSPD GST  WVHT   DPD   APD MWD   PRES  ATMP  WTMP  DEWP  VIS PTDY  TIDE
#yr  mo dy hr mn degT m/s  m/s     m   sec   sec degT   hPa  degC  degC  degC  nmi  hPa    ft
2026 12 07 20 50 180 10.0 12.0   2.0    10   6.0 170 1000.0  10.0  12.0    MM   MM   MM    MM
2026 12 07 20 20 180 10.0 14.0    MM    MM    MM  MM 1000.4  10.2  12.0    MM   MM   MM    MM
2026 12 07 19 50 190  8.0 11.0   1.8     9   5.5 999 1001.0  10.4  11.9    MM   MM   MM    MM
2026 12 07 19 20 170 99.0 99.0    MM    MM    MM  MM 1001.2  10.4  50.0    MM   MM   MM    MM
"""


@pytest.fixture
def shelf():
    before = region.REGISTRY
    region.use("northeast-shelf")
    yield region.load()
    region.REGISTRY = before


def test_use_picks_the_registry_beside_the_default(shelf):
    assert shelf["waterway"]["id"] == "northeast-shelf"
    assert region.key(shelf, "live.json") == "v1/northeast-shelf/live.json"
    assert not region.has_layers(shelf)
    with pytest.raises(ValueError):
        region.use("no-such-region")


def test_piscataqua_keeps_its_layers():
    assert region.has_layers({"waterway": {}})


def test_ndbc_frame_units_waves_and_newest():
    from insitukit import ndbc

    frame, last = region.ndbc_frame(ndbc.parse(NDBC))
    h19, h20 = pd.Timestamp("2026-12-07T19:00Z"), pd.Timestamp("2026-12-07T20:00Z")
    assert frame.loc[h20, "water_f"] == pytest.approx(53.6, abs=0.05)  # 12.0 C
    assert frame.loc[h20, "wind_kt"] == pytest.approx(10.0 * region.MS_TO_KT, abs=0.05)
    assert frame.loc[h20, "wave_m"] == 2.0 and frame.loc[h20, "period_s"] == 10
    assert frame.loc[h20, "wave_dir"] == pytest.approx(170)
    assert pd.isna(frame.loc[h19, "wave_dir"])  # 999 is NDBC's missing direction
    assert frame.loc[h19, "water_f"] == pytest.approx(53.4, abs=0.05)  # the 50 C reading fails the range test
    assert last["time"] == "2026-12-07T20:50:00Z"  # the newest row, though NDBC writes it first
    assert last["wave"] == {"time": "2026-12-07T20:50:00Z", "wave_m": 2.0, "period_s": 10.0, "wave_dir": 170}


def test_ndbc_buoys_keep_the_window_on_failure(shelf):
    one = {"ndbc_buoys": shelf["ndbc_buoys"][:1]}
    sid = one["ndbc_buoys"][0]["id"]
    got = region.ndbc_buoys({}, END, one, get=lambda url: NDBC)
    assert got[sid]["t0"] == "2026-12-07T19:00:00Z" and got[sid]["wave_m"] == [1.8, 2.0]

    def down(url):
        raise ConnectionError("no route")

    again = region.ndbc_buoys(got, END, one, get=down)
    assert again[sid]["water_f"] == got[sid]["water_f"]
    assert "no route" in again[sid]["status"]["last_error"]


def _src(shelf, sid):
    return next(s for s in shelf["fleet"]["sources"] if s["id"] == sid)


def test_casts_reduce_to_their_deepest_two_dbar(shelf):
    src = _src(shelf, "mobile_gear")
    t = pd.Timestamp("2026-12-06T12:00Z")
    df = pd.DataFrame({
        "time": [t, t, t, t], "tow_id": ["a"] * 4, "project_id": ["ME DMR"] * 4,
        "latitude": ["43.1"] * 4, "longitude": ["-69.0"] * 4,
        "pressure": ["1", "50", "59", "60"], "temperature": ["12", "9", "8", "7"],
    })
    r = region_fleet.reduce(src, df)
    assert len(r) == 1 and r.loc[0, "t"] == 7.5 and r.loc[0, "z"] == 60 and r.loc[0, "p"] == "ME DMR"


def test_fixed_sites_are_one_record_a_day(shelf):
    src = _src(shelf, "fixed_gear")
    times = pd.to_datetime(["2026-12-05T01:00Z", "2026-12-05T02:00Z", "2026-12-06T01:00Z"])
    df = pd.DataFrame({"time": times, "project_id": ["lobcrab_research_fleet"] * 3, "latitude": ["41.10001"] * 3,
                       "longitude": ["-71.2"] * 3, "sea_pressure": ["30", "32", "31"], "temperature": ["14", "15", "13"]})
    r = region_fleet.reduce(src, df)
    assert list(r["day"]) == ["2026-12-05", "2026-12-06"] and list(r["n"]) == [2, 1] and r.loc[0, "t"] == 14.5


def _fake_reader(rows_by_source):
    def read(src, start, end):
        return rows_by_source.get(src["id"], pd.DataFrame(columns=["time"]))
    return read


def test_publish_seen_first_run_then_arrivals(shelf, tmp_path):
    store = Store(str(tmp_path))
    rel = "v1/northeast-shelf/fleet.json"
    t1 = pd.Timestamp("2026-12-06T00:00Z")
    fb = pd.DataFrame({"time": [t1], "data_provider": ["eMOLT"], "latitude": ["43.5"], "longitude": ["-68.2"],
                       "depth": ["120"], "temperature": ["8.5"], "temperature_count": ["24"]})
    region_fleet.publish(store, shelf, rel, END, read=_fake_reader({"fishbot": fb}))
    doc = store.read_json(rel)
    assert doc["records"]["seen"] == [None]  # held by the first run: a backlog, not an arrival
    assert doc["providers"] == ["eMOLT"] and doc["runs"][0]["records"]["fishbot"] == 1
    t2 = pd.Timestamp("2026-12-07T00:00Z")
    fb2 = pd.concat([fb, fb.assign(time=[t2], temperature=["8.1"])], ignore_index=True)
    later = END.replace(hour=23)
    region_fleet.publish(store, shelf, rel, later, read=_fake_reader({"fishbot": fb2}))
    doc = store.read_json(rel)
    assert doc["records"]["day"] == ["2026-12-06", "2026-12-07"]
    assert doc["records"]["seen"] == [None, int(pd.Timestamp(later).timestamp() // 3600)]
    assert len(doc["runs"]) == 2


def test_publish_keeps_a_failed_source(shelf, tmp_path):
    store = Store(str(tmp_path))
    rel = "v1/northeast-shelf/fleet.json"
    fx = pd.DataFrame({"time": [pd.Timestamp("2026-12-06T03:00Z")], "project_id": ["ME DMR"], "latitude": ["43.9"],
                       "longitude": ["-69.5"], "sea_pressure": ["20"], "temperature": ["9.0"]})
    region_fleet.publish(store, shelf, rel, END, read=_fake_reader({"fixed_gear": fx}))

    def broken(src, start, end):
        if src["id"] == "fixed_gear":
            raise TimeoutError("server")
        return pd.DataFrame(columns=["time"])

    failed = region_fleet.publish(store, shelf, rel, END.replace(hour=23), read=broken)
    doc = store.read_json(rel)
    assert failed and doc["records"]["t"] == [9.0]
    assert "server" in doc["status"]["fixed_gear"]["last_error"]


def test_window_drops_old_days(shelf):
    held = pd.DataFrame([{"s": "fishbot", "p": "eMOLT", "day": "2026-10-01", "lat": 1.0, "lon": 1.0, "t": 5.0, "z": 1.0,
                          "h": None, "n": 1, "obs": 1, "seen": None}])
    out = region_fleet.merge(held, pd.DataFrame(columns=region_fleet.FIELDS[:-1]), 10, False, "2026-11-08")
    assert out.empty
