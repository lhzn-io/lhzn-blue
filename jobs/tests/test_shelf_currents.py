"""Shelf current meters and profilers (shelf_currents): components, hours, parsers, request units, the resumable pass
and the year files."""

import json

import numpy as np
import pandas as pd
import pytest

from lhzn_blue_jobs import meters, shelf_currents as sc, tiles

T0 = pd.Timestamp("2010-05-01", tz="UTC")


class FakeClient(sc.Client):
    """Answers from a list of (url substring, body or exception), recording each request."""

    def __init__(self, answers):
        super().__init__()
        self.answers = answers
        self.urls = []

    def get(self, url, cache=False, timeout=300, binary=False):
        self.urls.append(url)
        s = self.stats.setdefault("fake", {"requests": 0, "seconds": 0.0, "bytes": 0, "failures": 0})
        s["requests"] += 1
        for key, body in self.answers:
            if key in url:
                if isinstance(body, Exception):
                    raise body
                return body.encode() if binary and isinstance(body, str) else body
        raise AssertionError(f"unexpected request {url}")


def _coops_json(start, n, speed="50.0", direction="270", bin_="1", every_min=6):
    t = pd.date_range(start, periods=n, freq=f"{every_min}min")
    return json.dumps({"data": [{"t": f"{x:%Y-%m-%d %H:%M}", "s": speed, "d": direction, "b": bin_} for x in t]})


# ---------------------------------------------------------------------------------------------
# Components and hours


def test_rotate_north_axis_gives_north_and_east_parts():
    along, across = sc.rotate([3.0], [4.0], 0.0)
    assert along[0] == pytest.approx(4.0) and across[0] == pytest.approx(3.0)


def test_rotate_matches_the_groton_meter_parts():
    """meters.parts_hourly resolves speed and direction onto the flood direction; rotating u, v must agree."""
    rows = [{"t": "2026-11-01T00:00:00Z", "s": 100.0, "d": d} for d in (10.0, 100.0, 250.0)]
    flood = 37.0
    hourly, _ = meters.parts_hourly(rows, flood)
    u, v = sc.uv_from_speed_dir([r["s"] for r in rows], [r["d"] for r in rows])
    along, across = sc.rotate(u.mean(), v.mean(), flood)
    assert float(along * sc.CMS_TO_KT) == pytest.approx(hourly["kt"].iloc[0], abs=0.006)
    assert float(across * sc.CMS_TO_KT) == pytest.approx(hourly["x_kt"].iloc[0], abs=0.006)


def test_hourly_floors_to_the_hour_drops_bad_pings_and_leaves_gaps():
    t = pd.date_range(T0, periods=30, freq="6min")  # three hours, the third partly
    raw = pd.DataFrame({"time": t, "bin": "1", "u": 10.0, "v": 0.0})
    raw.loc[3, "u"] = 900.0  # faster than MAX_CMS
    raw.loc[4, "v"] = np.nan
    raw = raw[(raw["time"] < T0 + pd.Timedelta(hours=1)) | (raw["time"] >= T0 + pd.Timedelta(hours=2))]  # hour 1 missing
    h = sc.hourly(raw)
    assert list(h["time"]) == [T0, T0 + pd.Timedelta(hours=2)]
    assert list(h["n"]) == [8, 10]
    assert (h["u"] == 10.0).all()


def test_months_spans_whole_months():
    m = sc.months("2010-04-28 07:05:00", "2010-06-02")
    assert [x.strftime("%Y-%m") for x in m] == ["2010-04", "2010-05", "2010-06"]
    assert m[0].tzinfo is not None


# ---------------------------------------------------------------------------------------------
# Parsers


ST_COOPS = {"id": "coops-lis1001", "src": "coops", "first": "2010-04-28", "last": "2010-06-02", "axis_deg": 302.0,
            "axis": "flood", "access": {"station": "LIS1001", "bins": [1, 2], "spans": [["2010-04-28", "2010-06-02"]],
                                        "bin_info": [{"n": 1, "depth": 13.7, "dist": None}, {"n": 2, "depth": 12.7, "dist": None}]}}


def test_fetch_coops_asks_one_bin_and_resolves_toward_directions():
    c = FakeClient([("datagetter", _coops_json("2010-05-01", 10))])
    df = sc.fetch_coops(c, ST_COOPS, "2", T0, T0 + pd.Timedelta(days=31))
    assert "bin=2" in c.urls[0] and "begin_date=20100501%2000:00" in c.urls[0] and "end_date=20100531%2023:59" in c.urls[0]
    assert df["u"].iloc[0] == pytest.approx(-50.0) and df["v"].iloc[0] == pytest.approx(0.0, abs=1e-9)
    assert (df["bin"] == "2").all()


def test_fetch_coops_reads_data_when_the_station_name_breaks_the_metadata():
    data = json.loads(_coops_json("2010-05-01", 3))["data"]
    body = ('{"metadata":{"id":"DEB2106","name":"Big Stone Beach Anchorage "G" buoy","lat":"38.9632","lon":"-75.1794"},'
            f'"data":{json.dumps(data)}}}')
    df = sc.fetch_coops(FakeClient([("datagetter", body)]), ST_COOPS, "1", T0, T0 + pd.Timedelta(days=31))
    assert len(df) == 3 and df["u"].iloc[0] == pytest.approx(-50.0)


def test_fetch_coops_no_data_is_empty_and_other_errors_raise():
    c = FakeClient([("datagetter", json.dumps({"error": {"message": "No data was found. This product may not be offered at this station"}}))])
    assert sc.fetch_coops(c, ST_COOPS, "1", T0, T0 + pd.Timedelta(days=31)).empty
    c = FakeClient([("datagetter", json.dumps({"error": {"message": "The Bin Number cannot be null"}}))])
    with pytest.raises(RuntimeError):
        sc.fetch_coops(c, ST_COOPS, "1", T0, T0 + pd.Timedelta(days=31))


def test_fetch_erddap_uv_keeps_qc_zero_only():
    body = ("time,depth,current_u,current_v,current_direction_qc\nUTC,m,cm/s,cm/s,\n"
            "2026-11-01T00:00:00Z,10.0,5.0,-5.0,0\n2026-11-01T00:00:00Z,22.0,7.0,1.0,3\n")
    acc = {"server": sc.NERACOOS, "dataset": "A01_doppler_currents", "form": "uv",
           "columns": ["time", "depth", "current_u", "current_v", "current_direction_qc"]}
    df = sc.fetch_erddap(FakeClient([("A01_doppler", body)]), acc, pd.Timestamp("2026-11-01", tz="UTC"), pd.Timestamp("2026-12-01", tz="UTC"))
    assert list(df["bin"]) == ["10", "22"]
    assert df["u"].iloc[0] == 5.0 and np.isnan(df["u"].iloc[1])


def test_fetch_erddap_uv_drops_an_hour_whose_speed_failed():
    # NERACOOS B01, 2 m: a reading at the instrument's full scale has no speed and a failed speed flag, but its u and v
    # are published and pass the direction flag
    body = ("time,depth,current_u,current_v,current_speed_qc,current_direction_qc\nUTC,m,cm/s,cm/s,,\n"
            "2026-11-01T00:00:00Z,2.0,5.0,-5.0,0,0\n2026-11-01T01:00:00Z,2.0,-12.3,299.8,1,0\n2026-11-01T02:00:00Z,2.0,5.0,-5.0,0,1\n")
    acc = {"server": sc.NERACOOS, "dataset": "B01_surface_currents", "form": "uv",
           "columns": ["time", "depth", "current_u", "current_v", "current_speed_qc", "current_direction_qc"]}
    c = FakeClient([("B01_surface", body)])
    df = sc.fetch_erddap(c, acc, pd.Timestamp("2026-11-01", tz="UTC"), pd.Timestamp("2026-12-01", tz="UTC"))
    assert list(df["u"].notna()) == [True, False, False] and list(df["v"].notna()) == [True, False, False]
    assert len(sc.hourly(df)) == 1  # a gap, not a zero


def test_registry_asks_each_neracoos_dataset_for_both_flags():
    sets = [d for s in sc.load() if s["id"].startswith("neracoos-") for d in s["access"]["datasets"] if d["form"] == "uv"]
    assert sets and all({"current_speed_qc", "current_direction_qc"} <= set(d["columns"]) for d in sets)


def test_fetch_erddap_speed_dir_in_meters_per_second():
    body = "time,depth,CurrSpd,CurrDirTo\nUTC,m,m/s,degree\n2026-11-01T00:09:55Z,4.0,0.5,90.0\n"
    acc = {"server": sc.NERACOOS, "dataset": "SFW01_Current", "form": "speed_dir", "columns": ["time", "depth", "CurrSpd", "CurrDirTo"]}
    df = sc.fetch_erddap(FakeClient([("SFW01", body)]), acc, pd.Timestamp("2026-11-01", tz="UTC"), pd.Timestamp("2026-12-01", tz="UTC"))
    assert df["u"].iloc[0] == pytest.approx(50.0) and df["v"].iloc[0] == pytest.approx(0.0, abs=1e-9)
    assert df["bin"].iloc[0] == "4"


def test_fetch_erddap_no_results_is_empty():
    acc = {"server": sc.NERACOOS, "dataset": "Sunrise_current", "form": "speed_dir", "columns": ["time", "depth", "CurrSpd", "CurrDirTo"]}
    c = FakeClient([("Sunrise", sc.NoData("x"))])
    assert sc.fetch_erddap(c, acc, pd.Timestamp("2026-11-01", tz="UTC"), pd.Timestamp("2026-12-01", tz="UTC")).empty


def test_fetch_erddap_ooi_adcp_asks_hourly_means_and_drops_the_surface_band():
    rows = "\n".join(f"2019-06-01T00:00:00Z,{-d}.0,0.1,-0.2" for d in range(10, 103, 4))
    body = "time,z,eastward_sea_water_velocity,northward_sea_water_velocity\nUTC,m,m.s-1,m.s-1\n" + rows + "\n"
    acc = {"server": sc.OOI, "dataset": "ooi-cp02pmci-rii01-02-adcptg010", "form": "ooi_adcp", "bin_m": 4.0,
           "columns": ["time", "z", "eastward_sea_water_velocity", "northward_sea_water_velocity"]}
    c = FakeClient([("ooi-cp02pmci", body)])
    df = sc.fetch_erddap(c, acc, pd.Timestamp("2019-06-01", tz="UTC"), pd.Timestamp("2019-07-01", tz="UTC"))
    assert "orderByMean%28%22z%2Ctime/1hour%22%29" in c.urls[0] and "velprof_evl" in c.urls[0]
    # deepest bin 102 m, bins 4 m apart: 0.06 * 106 + 4 = 10.4 m lost under the surface
    assert df["depth"].min() == 14.0
    assert df["u"].iloc[0] == pytest.approx(10.0) and df["v"].iloc[0] == pytest.approx(-20.0)


def test_fetch_erddap_ooi_point_masks_suspect_and_failed_parts():
    body = ("time,eastward_sea_water_velocity,northward_sea_water_velocity,eastward_sea_water_velocity_qc_agg,"
            "northward_sea_water_velocity_qc_agg\nUTC,m.s-1,m.s-1,,\n2026-11-01T00:00:00Z,0.1,0.1,1,1\n2026-11-01T00:15:00Z,0.1,0.1,4,1\n")
    acc = {"server": sc.OOI, "dataset": "ooi-cp10cnsm-rid26-04-velpta000", "form": "ooi_point", "key": "nsif", "depth_m": 7.0,
           "columns": ["time", "eastward_sea_water_velocity", "northward_sea_water_velocity",
                       "eastward_sea_water_velocity_qc_agg", "northward_sea_water_velocity_qc_agg"]}
    df = sc.fetch_erddap(FakeClient([("cp10cnsm", body)]), acc, pd.Timestamp("2026-11-01", tz="UTC"), pd.Timestamp("2026-12-01", tz="UTC"))
    assert list(df["bin"]) == ["nsif", "nsif"] and np.isnan(df["u"].iloc[1]) and df["v"].iloc[1] == pytest.approx(10.0)


def test_dap_array_and_cdip_month_by_index():
    times = np.array([T0.timestamp() + 1800 * i for i in range(6)])
    body = ("Dataset {\n} x;\n---------------------------------------------\n"
            "acmSpeed[2]\n0.5, 0.2\n\nacmDirection[2]\n0.0, 90.0\n\nacmFlagPrimary[2]\n1, 4\n")
    assert list(sc._dap_array(body, "acmDirection")) == [0.0, 90.0]
    c = FakeClient([("acmSpeed[2:1:3]", body)])
    st = {"access": {"depth_m": 1.0}}
    df = sc.fetch_cdip(c, st, "cdip/archive/171p1/171p1_d03.nc", times, T0 + pd.Timedelta(hours=1), T0 + pd.Timedelta(hours=2))
    assert df["v"].iloc[0] == pytest.approx(50.0) and np.isnan(df["u"].iloc[1])  # flag 4 dropped
    assert df["time"].iloc[0] == T0 + pd.Timedelta(hours=1)


def test_parse_ndbc_adcp_reads_depth_columns_and_missing_values():
    text = ("#YY  MM DD hh mm DEP01 DIR01 SPD01 DEP02 DIR02 SPD02\n#yr  mo dy hr mn     m  degT  cm/s     m  degT  cm/s\n"
            "2010 03 01 00 00     3.8   90  17.0  7.8 999 999\n")
    df = sc.parse_ndbc_adcp(text)
    assert list(df["bin"]) == ["3.8", "7.8"]
    assert df["u"].iloc[0] == pytest.approx(17.0) and np.isnan(df["u"].iloc[1])


def test_parse_ndbc_adcp_reads_a_file_without_a_header_in_the_usual_layout():
    text = "2008 01 08 19 00     3   241  12.6     5   249  12.9\n2008 01 08 20 00     3   326  29.4     5   328  28.9\n"
    df = sc.parse_ndbc_adcp(text)
    assert len(df) == 4 and df["bin"].nunique() == 2
    assert df["time"].iloc[1] == pd.Timestamp("2008-01-08 20:00", tz="UTC")
    assert sc.parse_ndbc_adcp("#YY  MM DD hh mm DEP01 DIR01 SPD01\n#yr  mo dy hr mn     m  degT  cm/s\n").empty


def test_parse_ndbc_adcp_reads_the_older_header_without_minutes():
    text = ("YYYY MM DD HH DEP01 DIR01 SPD01 DEP02 DIR02 SPD02\n"
            "2003 06 01 00     5   160  14.0     9   154  18.0\n2003 06 01 01     5    99   6.9     9    91   9.5\n")
    df = sc.parse_ndbc_adcp(text)
    assert len(df) == 4 and df["bin"].nunique() == 2
    assert df["time"].iloc[1] == pd.Timestamp("2003-06-01 01:00", tz="UTC")


# ---------------------------------------------------------------------------------------------
# Units and the pass


def test_units_one_bin_per_coops_request_and_datasets_by_coverage():
    u = sc.units(ST_COOPS, pd.Timestamp("2026-12-08", tz="UTC"))
    assert [k for k, *_ in u] == ["2010-04_b1", "2010-04_b2", "2010-05_b1", "2010-05_b2", "2010-06_b1", "2010-06_b2"]
    st = {"id": "x", "src": "neracoos", "first": "2021-09-15", "last": "2021-10-31",
          "access": {"datasets": [{"first": "2021-09-15T00:00:00Z", "last": "2021-10-31T00:00:00Z"},
                                  {"first": "2021-10-02T00:00:00Z", "last": "2021-10-20T00:00:00Z"}]}}
    assert [k for k, *_ in sc.units(st, pd.Timestamp("2026-12-08", tz="UTC"))] == ["2021-09_d0", "2021-10_d0", "2021-10_d1"]


def test_units_ports_past_at_the_realtime_bin_when_profiles_start_later():
    st = {"id": "coops-db0301", "src": "coops", "program": "ports", "first": "2026-10-10", "last": None,
          "access": {"bins": [1, 2, 3], "realtime_bin": 2, "spans": [["2026-10-10", None]]}}
    keys = [k for k, *_ in sc.units(st, pd.Timestamp("2026-12-08", tz="UTC"), pd.Timestamp("2026-12-01", tz="UTC"))]
    assert keys == ["2026-10_b2", "2026-11_b2", "2026-12_b1", "2026-12_b2", "2026-12_b3"]
    assert sc.history_bin(dict(st, access=dict(st["access"], realtime_bin=None))) == 2  # the middle good bin
    survey = dict(st, program="survey")
    assert len(sc.units(survey, pd.Timestamp("2026-12-08", tz="UTC"), pd.Timestamp("2026-12-01", tz="UTC"))) == 9


def test_units_live_station_stops_at_through():
    st = {"id": "x", "src": "neracoos", "first": "2026-10-20", "last": None, "access": {"datasets": [{}]}}
    keys = [k for k, *_ in sc.units(st, pd.Timestamp("2026-12-08", tz="UTC"))]
    assert keys == ["2026-10_d0", "2026-11_d0", "2026-12_d0"]


def test_pass_writes_chunks_resumes_and_marks_empty_months(tmp_path):
    st = dict(ST_COOPS, access=dict(ST_COOPS["access"], bins=[1], spans=[["2010-05-01", "2010-06-30"]]))
    answers = [("begin_date=20100501", _coops_json("2010-05-01", 20)),
               ("begin_date=20100601", json.dumps({"error": {"message": "No data was found."}}))]
    p = sc.Pass(tmp_path, FakeClient(answers))
    got = p.run([st], pd.Timestamp("2026-12-08", tz="UTC"))
    assert got == {"done": 0, "fetched": 2, "empty": 1, "failed": 0, "stopped": False}
    assert p.chunk(st["id"], "2010-06_b1").stat().st_size == 0
    log = [json.loads(x) for x in (tmp_path / "requests.jsonl").read_text().splitlines()]
    assert [x["unit"] for x in log] == ["2010-05_b1", "2010-06_b1"] and all(x["requests"] == 1 for x in log)
    again = sc.Pass(tmp_path, FakeClient([]))
    assert again.run([st], pd.Timestamp("2026-12-08", tz="UTC"))["done"] == 2 and again.client.urls == []
    h = again.hours(st["id"])
    assert len(h) == 2 and set(h["bin"]) == {"1"}


def test_pass_budget_stops_and_a_failure_leaves_no_chunk(tmp_path):
    st = dict(ST_COOPS, access=dict(ST_COOPS["access"], bins=[1, 2], spans=[["2010-05-01", "2010-05-30"]]))
    p = sc.Pass(tmp_path, FakeClient([("bin=1", RuntimeError("HTTP 503")), ("bin=2", _coops_json("2010-05-01", 10, bin_="2"))]))
    got = p.run([st], pd.Timestamp("2026-12-08", tz="UTC"), budget=1)
    assert got["failed"] == 1 and got["fetched"] == 1 and not p.chunk(st["id"], "2010-05_b1").exists()
    got = sc.Pass(tmp_path, FakeClient([])).run([st], pd.Timestamp("2026-12-08", tz="UTC"), budget=0)
    assert got["stopped"] and got["fetched"] == 0


# ---------------------------------------------------------------------------------------------
# Files


def _hours(rows):
    return pd.DataFrame(rows, columns=["time", "bin", "u", "v", "n", "depth"]).assign(time=lambda d: pd.to_datetime(d["time"], utc=True))


def test_year_doc_keeps_gaps_as_null_in_hundredths_of_a_knot():
    st = {"id": "neracoos-a01", "src": "neracoos", "axis_deg": 0.0, "axis": "north", "access": {}}
    df = _hours([("2026-11-01T00:00Z", "10", 0.0, 100.0, 1, 10.0), ("2026-11-01T03:00Z", "10", 51.44, 0.0, 1, 10.0),
                 ("2026-11-01T03:00Z", "2", 0.0, -51.44, 1, 2.0)])
    bins = sc.bins_meta(st, df)
    assert [b["key"] for b in bins] == ["2", "10"] and bins[0]["depth_m"] == 2.0
    doc = sc.year_doc(st, df, 2026, bins)
    assert doc["t0"] == "2026-11-01T00:00:00Z" and doc["n"] == 4 and doc["scale"] == 0.01
    assert doc["kt"][1] == [194, None, None, 0]  # 100 cm/s north = 1.94 kt; hours 1 and 2 stay empty
    assert doc["x_kt"][1] == [0, None, None, 100]
    assert doc["kt"][0] == [None, None, None, -100]
    assert sc.year_doc(st, df, 2025, bins) is None


def test_bins_meta_uses_coops_depths_or_distances_and_named_meters_last():
    df = _hours([("2010-05-01T00:00Z", "2", 1, 1, 1, np.nan), ("2010-05-01T00:00Z", "1", 1, 1, 1, np.nan)])
    assert sc.bins_meta(ST_COOPS, df) == [{"key": "1", "depth_m": 13.7}, {"key": "2", "depth_m": 12.7}]
    st = {"src": "ooi", "access": {"labels": {"nsif": "near-surface instrument frame, about 7 m"}}}
    df = _hours([("2019-06-01T00:00Z", "nsif", 1, 1, 1, 7.0), ("2019-06-01T00:00Z", "16", 1, 1, 1, 15.0)])
    assert [b["key"] for b in sc.bins_meta(st, df)] == ["16", "nsif"]
    assert sc.bins_meta(st, df)[1]["label"].startswith("near-surface")


def test_publish_writes_year_files_and_a_station_list_without_access(tmp_path):
    st = dict(ST_COOPS, name="The Race", operator="NOAA CO-OPS", lat=41.2, lon=-72.1, kind="profile", status="ended", cadence_s=360)
    p = sc.Pass(tmp_path / "pass", FakeClient([("datagetter", _coops_json("2010-05-01", 20))]))
    p.run([dict(st, access=dict(st["access"], bins=[1], spans=[["2010-05-01", "2010-05-30"]]))], pd.Timestamp("2026-12-08", tz="UTC"))
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    assert sc.publish(ts, p, [st]) == {"year_files": 1, "stations": 1}
    doc = json.loads(ts.get(f"{sc.PREFIX}/stations.json"))
    entry = doc["stations"][0]
    assert "access" not in entry and entry["years"] == [2010] and entry["kind"] == "point"
    assert entry["months"] == {"from": "2010-05", "h": [2]}  # 20 six-minute readings: two hours
    year = json.loads(ts.get(f"{sc.PREFIX}/coops-lis1001/2010.json"))
    # 50 cm/s toward 270 on a 302 degree flood axis: along cos(-32), across sin(-32)
    assert year["kt"][0][0] == round(50 * np.cos(np.deg2rad(-32)) * sc.CMS_TO_KT * 100)
    assert year["x_kt"][0][0] == round(50 * np.sin(np.deg2rad(-32)) * sc.CMS_TO_KT * 100)


# ---------------------------------------------------------------------------------------------
# Live


END = pd.Timestamp("2026-12-08T15:20:00Z")
LIVE_ST = {"id": "neracoos-a01", "src": "neracoos", "name": "Buoy A01", "operator": "NERACOOS", "lat": 42.5, "lon": -70.6,
           "kind": "profile", "status": "live", "cadence_s": 3600, "axis_deg": 0.0, "axis": "north",
           "access": {"datasets": [{"server": sc.NERACOOS, "dataset": "A01_doppler_currents", "form": "uv",
                                    "columns": ["time", "depth", "current_u", "current_v"]}]}}


def _erddap_rows(times, depth=10.0, u=0.0, v=51.44):
    return "time,depth,current_u,current_v\nUTC,m,cm/s,cm/s\n" + "".join(f"{t:%Y-%m-%dT%H:%M:%SZ},{depth},{u},{v}\n" for t in times)


def test_publish_merge_keeps_the_stores_other_stations(tmp_path):
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    p = sc.Pass(tmp_path / "pass", FakeClient([]))
    held = [{"id": "a", "last": "2026-12-26T20:00:00Z"}, {"id": "b", "years": [1999]}]
    ts.put(f"{sc.PREFIX}/stations.json", json.dumps({"stations": held}).encode(), 60, "application/json")
    st = {"id": "b", "src": "coops", "name": "B", "axis_deg": 0.0, "axis": "north", "access": {"bins": [1]}}
    sc.publish(ts, p, [st, {**st, "id": "c"}], merge=True)
    got = json.loads(ts.get(f"{sc.PREFIX}/stations.json"))["stations"]
    assert [e["id"] for e in got] == ["a", "b", "c"]
    assert got[0] == held[0] and got[1]["name"] == "B"


def test_publish_keeps_the_hours_a_reporting_station_gained_since_the_pass(tmp_path):
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    p = sc.Pass(tmp_path / "pass", FakeClient([]))
    now = pd.Timestamp.now(tz="UTC").floor("h")
    h = [now - pd.Timedelta(hours=k) for k in range(5, -1, -1)]
    st = {"id": "m", "src": "coops", "name": "M", "status": "live", "axis_deg": 0.0, "axis": "north", "access": {"bins": [1, 2], "realtime_bin": 1}}

    def hours(times, bin_, v):
        return _hours([(t, bin_, 0.0, v, 1, np.nan) for t in times])

    held = pd.concat([hours(h[1:], "1", 51.44)])  # the store: bin 1 to now, at 1 kt
    for year in {t.year for t in h[1:]}:
        doc = sc.year_doc(st, held, year, sc.bins_meta(st, held))
        ts.put(f"{sc.PREFIX}/m/{year}.json", json.dumps(doc).encode(), 60, "application/json")
    path = p.chunk("m", "x")
    path.parent.mkdir(parents=True)
    passed = pd.concat([hours([h[0], h[2], h[3]], "1", 102.88), hours(h[:4], "2", 102.88)])  # to h[3], at 2 kt
    passed.to_csv(path, index=False, compression="gzip")
    sc.publish(ts, p, [st], merge=True)
    got = pd.concat([sc.doc_frame(json.loads(ts.get(f"{sc.PREFIX}/m/{y}.json"))) for y in {t.year for t in h}])
    one = got[got["bin"] == "1"].set_index("time")["a"]
    assert dict(one) == {h[0]: 200, h[2]: 200, h[3]: 100, h[4]: 100, h[5]: 100}  # h[1]: the pass holds none before its newest
    assert list(got[got["bin"] == "2"]["a"]) == [200] * 4
    entry = json.loads(ts.get(f"{sc.PREFIX}/stations.json"))["stations"][0]
    assert entry["last"] == sc._stamp(h[5]) and entry["last_obs"]["kt"] == 1.0 and [b["key"] for b in entry["bins"]] == ["1", "2"]


def test_registry_merge_keeps_held_stations_and_dates_the_new_ones():
    from lhzn_blue_jobs import shelf_currents_registry as reg

    held = {"built": "2026-12-08", "stations": [{"id": "a", "status": "live"}, {"id": "gone", "status": "live"}]}
    found = {"built": "2026-12-26", "stations": [{"id": "new", "status": "live"}, {"id": "a", "status": "ended"}]}
    got = reg.merge(held, found)
    assert got["stations"] == held["stations"] + [{"id": "new", "status": "live", "added": "2026-12-26"}]
    assert got["built"] == "2026-12-26" and reg.merge(None, found) is found


@pytest.mark.parametrize("retrieved, last", [("2022-11-11 15:00:00", "2022-11-11"), (None, "2018-10-29")])
def test_registry_coops_record_spans_every_deployment_not_the_good_data_dates(retrieved, last):
    from lhzn_blue_jobs import shelf_currents_registry as reg

    station = {"id": "cb0701", "name": "Dominion Terminal", "lat": 36.96, "lng": -76.42}
    dep = {"first_good_data": "2018-09-26 00:00:00", "last_good_data": "2018-10-29 00:00:00", "deployments": [
        {"deployed": "2018-09-26 12:00:00", "retrieved": retrieved}, {"deployed": "2006-09-21 12:00:00", "retrieved": "2018-09-26 10:00:00"}]}
    client = FakeClient([("type=historiccurrents", json.dumps({"stations": [station]})), ("stations.json", '{"stations": []}'),
                         ("bins.json", json.dumps({"bins": [{"num": 1, "qc_flag": 1}]})), ("deployments.json", json.dumps(dep))])
    (got,) = reg.coops(client)
    assert (got["status"], got["first"], got["last"]) == ("ended", "2006-09-21", last)


def test_live_merges_new_hours_into_the_year_file_and_keeps_the_gap(tmp_path):
    ts = tiles.TileStore(str(tmp_path))
    held = pd.date_range("2026-12-07T00:00Z", periods=3, freq="h")  # held through 02:00, then silent
    doc = sc.year_doc(LIVE_ST, pd.DataFrame({"time": held, "bin": "10", "u": 0.0, "v": 51.44, "n": 1, "depth": 10.0}), 2026,
                      [{"key": "10", "depth_m": 10.0}])
    ts.put(f"{sc.PREFIX}/neracoos-a01/2026.json", json.dumps(doc).encode(), 60)
    fresh = pd.date_range("2026-12-08T12:00Z", periods=4, freq="h")
    c = FakeClient([("A01_doppler", _erddap_rows(fresh, v=-51.44))])
    out = sc.live(ts, END.to_pydatetime(), [LIVE_ST], client=c)
    assert "time>=2026-12-07T02:00:00Z" in c.urls[0] and "time<2026-12-08T16:00:00Z" in c.urls[0]
    year = json.loads(ts.get(f"{sc.PREFIX}/neracoos-a01/2026.json"))
    assert year["t0"] == "2026-12-07T00:00:00Z" and year["n"] == 3 + 33 + 4
    kt = year["kt"][0]
    assert kt[:3] == [100, 100, 100] and kt[3:36] == [None] * 33 and kt[36:] == [-100] * 4  # the gap stays
    assert out["neracoos-a01"]["last_obs"] == {"time": "2026-12-08T15:00:00Z", "bin": "10", "spd_kt": 1.0, "dir_deg": 180,
                                               "kt": -1.0, "x_kt": 0.0}
    listing = json.loads(ts.get(f"{sc.PREFIX}/stations.json"))
    assert listing["stations"][0]["last"] == "2026-12-08T15:00:00Z" and listing["stations"][0]["years"] == [2026]
    assert listing["stations"][0]["months"] == {"from": "2026-12", "h": [3 + 4]}  # held and fresh hours, the gap not counted


def test_months_doc_spans_first_to_last_month_with_zeros_between():
    times = pd.to_datetime(["2012-11-30T23:10Z", "2012-11-30T23:40Z", "2013-02-01T00:00Z", "2013-02-01T05:00Z"], utc=True)
    counts = sc.month_hours(times)
    assert counts == {"2012-11": 1, "2013-02": 2}
    doc = sc.months_doc(counts)
    assert doc == {"from": "2012-11", "h": [1, 0, 0, 2]}
    assert sc.months_counts(doc) == counts and sc.months_doc({}) is None


def test_live_failure_keeps_the_year_file_and_records_the_error(tmp_path):
    ts = tiles.TileStore(str(tmp_path))
    c = FakeClient([("A01_doppler", RuntimeError("HTTP 503"))])
    prev = {"neracoos-a01": {"last_obs": {"time": "2026-12-08T10:00:00Z"}, "status": {"last_ok": "2026-12-08T10:28:00Z"}}}
    out = sc.live(ts, END.to_pydatetime(), [LIVE_ST], client=c, prev=prev)
    st = out["neracoos-a01"]
    assert st["last_obs"] == {"time": "2026-12-08T10:00:00Z"} and st["status"]["last_ok"] == "2026-12-08T10:28:00Z"
    assert "HTTP 503" in st["status"]["last_error"]
    assert ts.get(f"{sc.PREFIX}/neracoos-a01/2026.json") is None


def test_live_budget_resumes_at_the_next_station(tmp_path):
    ts = tiles.TileStore(str(tmp_path))
    stations = [dict(LIVE_ST, id=f"s{i}", access={"datasets": [dict(LIVE_ST["access"]["datasets"][0], dataset=f"D{i}")]})
                for i in range(3)]
    c = FakeClient([("D", _erddap_rows(pd.date_range("2026-12-08T14:00Z", periods=1, freq="h")))])
    out = sc.live(ts, END.to_pydatetime(), stations, client=c, prev={"_next": 1}, budget_s=0.0)
    assert [u.split("tabledap/")[1][:2] for u in c.urls] == ["D1"]  # the first station after the previous stop, then out of time
    assert out["_next"] == 2


def test_live_ignores_ended_stations_and_ended_datasets(tmp_path):
    ts = tiles.TileStore(str(tmp_path))
    st = dict(LIVE_ST, access={"datasets": [dict(LIVE_ST["access"]["datasets"][0], dataset="OLD", last="2022-11-11T00:00:00Z"),
                                            dict(LIVE_ST["access"]["datasets"][0], dataset="NEW")]})
    c = FakeClient([("NEW", _erddap_rows(pd.date_range("2026-12-08T14:00Z", periods=1, freq="h")))])
    sc.live(ts, END.to_pydatetime(), [st, dict(LIVE_ST, id="gone", status="ended")], client=c)
    assert len(c.urls) == 1 and "NEW" in c.urls[0]


def test_cdip_recent_reads_only_the_file_tail():
    st = {"id": "cdip-154", "src": "cdip", "cadence_s": 1800,
          "access": {"station": "154", "files": ["cdip/realtime/154p1_rt.nc"], "depth_m": 1.0}}
    n = 1000
    t_end = pd.Timestamp("2026-12-08T15:00Z").timestamp()
    tail_times = [t_end - 1800 * (k - 1) for k in range(36, 0, -1)]  # k = 36 entries (12 expected + 24 pad)
    tail = "acmTime[36]\n" + ", ".join(str(int(x)) for x in tail_times) + "\n\n"
    vals = ("acmSpeed[2]\n0.5, 0.5\n\nacmDirection[2]\n0.0, 0.0\n\nacmFlagPrimary[2]\n1, 1\n")
    c = FakeClient([(".dds", f"Int32 acmTime[acmTime = {n}];"), ("ascii?acmTime[964:1:999]", tail), ("acmSpeed[", vals)])
    a, b = pd.Timestamp("2026-12-08T10:00Z"), pd.Timestamp("2026-12-08T16:00Z")
    df = sc.fetch_cdip_recent(c, st, a, b)
    assert len(c.urls) == 3 and not df.empty
    assert "acmSpeed[" in c.urls[2] and int(c.urls[2].split("acmSpeed[")[1].split(":")[0]) >= 964


# -- the region job's hook ---------------------------------------------------------------------


def _region_shelf(monkeypatch, tmp_path, reg):
    from lhzn_blue_jobs import region
    from lhzn_blue_jobs.build import Store

    monkeypatch.setattr(region, "load", lambda: reg)
    return region, Store(str(tmp_path / "data"))


def test_region_part_only_with_registry_key(monkeypatch, tmp_path):
    calls = []
    monkeypatch.setattr(sc, "live", lambda ts, end, prev=None: calls.append(prev) or {"_next": 1})
    reg = {"waterway": {"id": "northeast-shelf", "prefix": "v1/northeast-shelf/"}}
    region, store = _region_shelf(monkeypatch, tmp_path, reg)
    assert region.live(store, END) == []
    assert calls == []  # no shelf_currents key: the part is not run
    reg["shelf_currents"] = {"registry": "shelf-currents.json"}
    assert region.live(store, END) == []
    assert calls == [None]
    doc = store.read_json(region.key(reg, "live.json"))
    assert doc["shelf_currents"] == {"_next": 1}


def test_region_part_keeps_previous_without_tile_store(monkeypatch, tmp_path):
    reg = {"waterway": {"id": "northeast-shelf", "prefix": "v1/northeast-shelf/"},
           "shelf_currents": {"registry": "shelf-currents.json"}}
    region, store = _region_shelf(monkeypatch, tmp_path, reg)
    store.write_json(region.key(reg, "live.json"), {"shelf_currents": {"_next": 4}}, max_age=300)
    monkeypatch.setattr(tiles, "store_for", lambda root: None)
    failed = region.live(store, END)
    assert len(failed) == 1 and "shelf_currents" in failed[0]
    assert store.read_json(region.key(reg, "live.json"))["shelf_currents"] == {"_next": 4}


# -- coverage rows ------------------------------------------------------------------------------


def test_registry_rows_name_series_as_the_live_poll_does():
    from datetime import date

    from lhzn_blue_jobs import sources_registry as sr

    rows = sr.shelf_currents()
    keys = [(r.src, r.ds) for r in rows]
    assert len(keys) == len(set(keys))
    assert {r.key for r in rows} <= {s.key for s in sr.all_sources() if s.region == "nes"}
    by_station: dict = {}
    for r in rows:
        by_station.setdefault(r.extra["station_id"], []).append(r)
    for st in sc.load():
        mine = by_station[st["id"]]
        if st["status"] != "live":
            assert all(r.extra["upstream"].get("last") for r in mine), st["id"]
            continue
        for r in mine:
            want = sc.ledger_series(st, r.ds if st["src"] in ("neracoos", "ooi") else "")
            assert (r.src, r.ds) == want
    coops_live = [r for r in rows if r.src == "coops" and r.audit == "coops_months"]
    assert coops_live and all(r.extra["product"] == "currents" and r.cadence_s == 360 for r in coops_live)
    for r in coops_live:
        up = r.extra["upstream"]
        assert up["method"] == "coops_months" and up["product"] == "currents" and up["station"] == r.ds.split("/")[0]
        assert "last" not in up
    assert not [r for r in rows if r.audit == "coops"]
    doppler = next(r for r in rows if r.ds == "A01_doppler_currents")
    assert doppler.extra["upstream"]["distinct"] and doppler.audit == "erddap_times"
    assert {r.audit for r in rows if r.src in ("cdip", "ndbc")} == {"pass_months"}
    added = {st["id"]: st.get("added") for st in sc.load()}
    for r in rows:  # a station added later is measured from the day it was added
        day = added[r.extra["station_id"]]
        assert r.began == (date.fromisoformat(day) if day else sr.BEGAN["shelf-currents"])
    # A meter the Sound counts too reads the same month files with the same upstream description.
    from lhzn_blue_jobs import upstream
    shared: dict = {}
    for s in sr.all_sources():
        if s.audit in upstream.METHODS and s.extra.get("upstream"):
            shared.setdefault(upstream.index_name(s), []).append(s.extra["upstream"])
    assert all(all(u == ups[0] for u in ups) for ups in shared.values())


def test_refresh_counts_a_series_two_regions_list_once(monkeypatch):
    from datetime import date, datetime, timezone

    from lhzn_blue_jobs import upstream
    from lhzn_blue_jobs.sources_registry import Source

    up = {"method": "coops_months", "first": "2026-11-01", "station": "nl0101", "product": "currents"}
    rows = [Source("coops", "nl0101/currents", "t", region, "g", "obs", 360, date(2026, 12, 9), "coops_months",
                   extra={"upstream": up}) for region in ("lis", "nes")]
    asked = []
    monkeypatch.setattr(upstream, "fetch_window", lambda cl, u, a, b: asked.append((a, b)) or upstream.Counted(a, b, "x", None, {}))
    upstream.refresh(_Files(), rows, datetime(2026, 12, 10, tzinfo=timezone.utc))
    assert asked == [(date(2026, 11, 1), date(2026, 12, 10))]


def test_erddap_distinct_and_refresh_never_fetches_pass_months(monkeypatch):
    from datetime import date, datetime, timezone

    from lhzn_blue_jobs import upstream
    from lhzn_blue_jobs.sources_registry import Source

    up = {"method": "erddap_times", "server": "https://example.org/erddap", "dataset": "X_doppler", "distinct": True}
    assert upstream.erddap_url(up, date(2026, 1, 1), date(2026, 2, 1)).endswith("&distinct()")
    asked = []
    monkeypatch.setattr(upstream.Clients, "get", lambda self, srv, url: asked.append(url))
    s = Source("cdip", "154p1/acm", "t", "nes", "g", "obs", 1800, date(2026, 12, 9), "pass_months",
               extra={"upstream": {"method": "pass_months", "first": "2026-09-01"}})
    files = _Files()
    assert upstream.refresh(files, [s], datetime(2026, 12, 10, tzinfo=timezone.utc)) == []
    assert asked == [] and files.docs == {}


class _Files:
    def __init__(self):
        self.docs = {}

    def read_json(self, name):
        return self.docs.get(name)

    def write_json(self, name, doc):
        self.docs[name] = doc


class _PassStub:
    def __init__(self, frames):
        self.frames = frames

    def hours(self, sid):
        return self.frames[sid]


def test_write_upstream_counts_readings_per_day_at_one_bin_and_leaves_gaps_at_zero(monkeypatch):
    from datetime import date

    from lhzn_blue_jobs import upstream
    from lhzn_blue_jobs.sources_registry import Source

    st = {**ST_COOPS, "access": {**ST_COOPS["access"], "realtime_bin": 7}}
    monkeypatch.setattr(sc, "load", lambda: [st])
    hours = pd.date_range("2010-04-30T22:00Z", "2010-05-03T23:00Z", freq="h")
    hours = hours[hours.strftime("%Y-%m-%d") != "2010-05-02"]  # a day with no reading
    df = pd.DataFrame({"time": list(hours) * 2, "bin": ["7"] * len(hours) + ["1"] * len(hours), "u": 1.0, "v": 1.0,
                       "n": [10] * len(hours) + [3] * len(hours), "depth": 5.0})
    src = Source("coops", "LIS1001/currents", "t", "nes", "g", "obs", 360, date(2026, 12, 9), "pass_months",
                 extra={"station_id": st["id"], "upstream": {"method": "pass_months", "first": "2010-04-30", "last": "2010-05-03"}})
    files = _Files()
    assert sc.write_upstream(files, _PassStub({st["id"]: df}), [src], "2026-12-09T05:00:00Z") == 2
    may = files.docs[upstream.month_name(src, "2010-05")]
    assert may["days"] == {"2010-05-01": 240, "2010-05-02": 0, "2010-05-03": 240}
    assert files.docs[upstream.month_name(src, "2010-04")]["days"] == {"2010-04-30": 20}
    assert set(files.docs[upstream.index_name(src)]["months"]) == {"2010-04", "2010-05"}


def test_write_upstream_seeds_a_reporting_meters_past_but_not_its_recent_or_held_months(monkeypatch):
    from datetime import date

    from lhzn_blue_jobs import upstream
    from lhzn_blue_jobs.sources_registry import Source

    st = {**ST_COOPS, "access": {**ST_COOPS["access"], "realtime_bin": 7}}
    monkeypatch.setattr(sc, "load", lambda: [st])
    hours = pd.date_range("2026-08-01T00:00Z", "2026-12-08T23:00Z", freq="h")
    df = pd.DataFrame({"time": hours, "bin": "7", "u": 1.0, "v": 1.0, "n": 10, "depth": 5.0})
    up = {"method": "coops_months", "first": "2026-08-01", "station": "LIS1001", "product": "currents"}
    src = Source("coops", "LIS1001/currents", "t", "nes", "g", "obs", 360, date(2026, 12, 9), "coops_months",
                 extra={"station_id": st["id"], "station": "LIS1001", "product": "currents", "upstream": up})
    files = _Files()
    files.docs[upstream.index_name(src)] = {"months": {"2026-09": "2026-12-01T05:00:00Z"}}  # counted on CO-OPS already
    assert sc.write_upstream(files, _PassStub({st["id"]: df}), [src], "2026-12-10T05:00:00Z") == 1
    # 45 days before 12-10 is 10-26: October onward is the nights' to fetch; September was held.
    assert set(files.docs[upstream.index_name(src)]["months"]) == {"2026-08", "2026-09"}
    assert upstream.month_name(src, "2026-09") not in files.docs
    aug = files.docs[upstream.month_name(src, "2026-08")]
    assert aug["method"] == "coops_months" and aug["days"]["2026-08-15"] == 240 and aug["dh"] == {}
    assert upstream.plan(src, files.docs[upstream.index_name(src)]["months"], date(2026, 12, 10)).missing == []


LIVE_COOPS = dict(ST_COOPS, status="live", kind="profile", name="LIS1001", operator="NOAA CO-OPS", lat=41.0, lon=-73.0,
                  cadence_s=360)


def _held_coops(ts):
    """Bin 2 (the history bin) held through 2026-12-08 15:00, bin 1 through 2026-12-07 20:00."""
    two = pd.date_range("2026-12-08T00:00Z", "2026-12-08T15:00Z", freq="h")
    one = pd.date_range("2026-12-07T18:00Z", "2026-12-07T20:00Z", freq="h")
    df = pd.concat([pd.DataFrame({"time": two, "bin": "2"}), pd.DataFrame({"time": one, "bin": "1"})], ignore_index=True)
    df = df.assign(u=0.0, v=51.44, n=1, depth=np.nan)
    doc = sc.year_doc(LIVE_COOPS, df, 2026, [{"key": "1"}, {"key": "2"}])
    ts.put(f"{sc.PREFIX}/{LIVE_COOPS['id']}/2026.json", json.dumps(doc).encode(), 60)


def test_live_coops_profiler_polls_its_history_bin_between_profile_hours(tmp_path):
    ts = tiles.TileStore(str(tmp_path))
    _held_coops(ts)
    c = FakeClient([("datagetter", _coops_json("2026-12-08T15:00", 10, bin_="2"))])
    sc.live(ts, pd.Timestamp("2026-12-08T16:20Z").to_pydatetime(), [LIVE_COOPS], client=c)
    assert len(c.urls) == 1 and "bin=2&" in c.urls[0] and "begin_date=20261208%2011:00" in c.urls[0]
    year = json.loads(ts.get(f"{sc.PREFIX}/{LIVE_COOPS['id']}/2026.json"))
    one = year["kt"][[b["key"] for b in year["bins"]].index("1")]
    assert year["t0"] == "2026-12-07T18:00:00Z" and one[:3] == [53, 53, 53]  # 1 kt north on the 302 degree axis: bin 1's held hours stay in the file


def test_live_coops_profiler_polls_every_bin_on_profile_hours_from_their_newest_hour(tmp_path):
    ts = tiles.TileStore(str(tmp_path))
    _held_coops(ts)
    c = FakeClient([("datagetter", _coops_json("2026-12-08T14:00", 10))])
    sc.live(ts, pd.Timestamp("2026-12-08T15:20Z").to_pydatetime(), [LIVE_COOPS], client=c)
    assert [u.split("bin=")[1].split("&")[0] for u in c.urls] == ["1", "2"]
    assert all("begin_date=20261207%2020:00" in u for u in c.urls)  # bin 1's newest held hour, not 6 hours back


def test_profile_bins_leaves_single_bin_and_other_stations_alone():
    held = pd.DataFrame({"time": pd.to_datetime(["2026-12-08T10:00Z"]), "bin": ["1"]})
    one = dict(LIVE_COOPS, access=dict(LIVE_COOPS["access"], bins=[1]))
    end = pd.Timestamp("2026-12-08T16:20Z")
    assert sc.profile_bins(one, held, end)[0] is None
    assert sc.profile_bins(LIVE_ST, held, end)[0] is None
    assert sc.profile_bins(LIVE_COOPS, held, end)[0] == ["2"]
