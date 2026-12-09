"""held_days.py: the days each source holds, per waterway, from each source's own list."""

import json

import numpy as np

from lhzn_blue_jobs import build, fields, held_days as hd, hrrr_grid, tiles, waves_days


def test_spans_join_consecutive_days():
    assert hd.spans([]) == []
    assert hd.spans(["2026-10-03", "2026-10-01", "2026-10-02", "2026-10-05", "2026-10-05"]) == [
        ["2026-10-01", "2026-10-03"], ["2026-10-05", "2026-10-05"]]
    assert hd.spans(["2026-02-28", "2026-03-01"]) == [["2026-02-28", "2026-03-01"]]


def raster_blob(days, filled):
    header = {"grid": {"nx": 2, "ny": 1}, "days": days}
    frames = [(np.array([7, 0] if ok else [0, 0], np.uint8), None) for ok in filled]
    return fields.encode_history(header, frames)


def test_raster_days_only_frames_with_data():
    blob = raster_blob(["2026-12-07", "2026-12-08", "2026-12-09"], [True, False, True])
    assert hd.raster_days(blob) == ["2026-12-07", "2026-12-09"]


def test_station_spans_sound_and_piscataqua_shapes():
    sound = {"meta": {"stations": [{"id": "WLIS", "series": [
        {"key": "WLIS_SFC", "record_start": "2019-05-29T17:00:00Z", "hours": 3,
         "vars": {"salinity": {"record_start": "2020-01-01T00:00:00Z", "hours": 2}}}]}]}}
    assert hd.station_spans(sound) == {
        "WLIS_SFC": {"first": "2019-05-29T17:00:00Z", "last": "2019-05-29T19:00:00Z"},
        "WLIS_SFC:salinity": {"first": "2020-01-01T00:00:00Z", "last": "2020-01-01T01:00:00Z"}}
    pisc = {"rivers": {"meta": {"gauges": [{"id": "EXET", "record_start": "1996-06-27T00:00:00Z"}, {"id": "NONE"}]}},
            "buoys": {"GBB": {"t0": "2022-05-11T00:00:00Z", "step": 86400, "water_f": [None, 1.0, 2.0]}}}
    assert hd.station_spans(pisc) == {"EXET": {"first": "1996-06-27T00:00:00Z"},
                                      "GBB": {"first": "2022-05-11T00:00:00Z", "last": "2022-05-13T00:00:00Z"}}


def test_publish_reads_each_source_and_leaves_out_what_fails(tmp_path):
    store, ts = build.Store(str(tmp_path / "kv")), tiles.TileStore(str(tmp_path / "tiles"))
    ts.put(waves_days.INDEX, json.dumps({"days": {"nwps": ["2026-10-17", "2026-10-18", "2026-11-20"], "necofs": []}}).encode(), max_age=1)
    ts.put(hrrr_grid.DAYS_INDEX, json.dumps({"days": ["2026-09-14"]}).encode(), max_age=1)
    store.write_bytes("v1/fields/sst-90d.bin", raster_blob(["2026-12-08", "2026-12-09"], [True, True]), max_age=1)
    store.write_json("v1/history.json", {"meta": {"stations": []}}, max_age=1)
    ts.put("shelf/v1/days.json", json.dumps({"days": {"2022-08-01": True, "2022-08-02": False}}).encode(), max_age=1)
    conf = {k: hd.WATERWAYS[k] for k in ("long-island-sound", "northeast-shelf")}
    failed = hd.publish(ts, store, conf)
    # chl and kd490 are not in the store: left out and reported, never filled from another source.
    assert failed == ["held days long-island-sound chl", "held days long-island-sound kd490"]
    lis = json.loads(ts.get(hd.path("long-island-sound")))
    assert lis["sources"] == {
        "waves-nwps": {"spans": [["2026-10-17", "2026-10-18"], ["2026-11-20", "2026-11-20"]]},
        "waves-necofs": {"spans": []},
        "hrrr-wind": {"spans": [["2026-09-14", "2026-09-14"]]},
        "sst": {"spans": [["2026-12-08", "2026-12-09"]]}}
    assert lis["stations"] == {} and lis["waterway"] == "long-island-sound"
    shelf = json.loads(ts.get(hd.path("northeast-shelf")))
    assert shelf["sources"] == {"shelf-currents": {"spans": [["2022-08-01", "2022-08-01"]]}} and "stations" not in shelf


def test_writes_go_to_the_tile_store_only():
    assert not build.WRITABLE.fullmatch(hd.path("long-island-sound"))
    assert not build.WRITABLE.fullmatch(f"v1/{hrrr_grid.DAYS_INDEX}")
