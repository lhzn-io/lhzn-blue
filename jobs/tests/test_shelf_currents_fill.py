"""Filling the shelf's current-meter files from the operator's archive (shelf_currents_fill): only missing hours, never
a held value."""

import json
from datetime import date

import pandas as pd
import pytest

from lhzn_blue_jobs import ledger, shelf_currents as sc, shelf_currents_fill as fill, tiles

DAY = date(2026, 12, 7)
ST = {"id": "neracoos-a01", "src": "neracoos", "name": "Buoy A01", "axis_deg": 0.0, "axis": "north", "cadence_s": 3600,
      "access": {"datasets": [{"server": sc.NERACOOS, "dataset": "A01_doppler_currents", "form": "uv",
                               "columns": ["time", "depth", "current_u", "current_v"]}]}}


class FakeClient(sc.Client):
    def __init__(self, rows):
        super().__init__()
        self.body = "time,depth,current_u,current_v\nUTC,m,cm/s,cm/s\n" + "".join(
            f"{t:%Y-%m-%dT%H:%M:%SZ},{d},0.0,{v}\n" for t, d, v in rows)

    def get(self, url, cache=False, timeout=300, binary=False):
        return self.body


def hours(*hh):
    return [pd.Timestamp(DAY, tz="UTC") + pd.Timedelta(hours=h) for h in hh]


@pytest.fixture
def ts(tmp_path):
    """A file holding 00:00, 01:00 and 05:00 at 10 m, 1 kt north."""
    ts = tiles.TileStore(str(tmp_path))
    doc = sc.year_doc(ST, pd.DataFrame({"time": hours(0, 1, 5), "bin": "10", "u": 0.0, "v": 51.44, "n": 1, "depth": 10.0}), 2026,
                      [{"key": "10", "depth_m": 10.0}])
    ts.put(f"{sc.PREFIX}/{ST['id']}/2026.json", json.dumps(doc).encode(), 60)
    listing = {"stations": [{"id": "other", "months": {"from": "2026-01", "h": [9]}},
                            {"id": ST["id"], "months": {"from": "2026-11", "h": [700, 3]}}]}
    ts.put(f"{sc.PREFIX}/stations.json", json.dumps(listing).encode(), 60)
    return ts


def year(ts):
    return json.loads(ts.get(f"{sc.PREFIX}/{ST['id']}/2026.json"))


def test_dry_run_counts_the_missing_hours_and_writes_nothing(ts):
    before = year(ts)
    reports, faults = fill.run(ts, [ST], DAY, DAY, FakeClient([(t, 10.0, 51.44) for t in hours(0, 1, 2, 3, 5)]))
    assert not faults and reports[0]["add"] == {"2026-12-07": 2} and reports[0]["added"] == 0
    assert year(ts) == before


def test_write_adds_only_missing_hours_and_keeps_held_values(ts):
    # 02:00 and 03:00 are missing here; 01:00 differs upstream now; 04:00 upstream lacks too
    rows = [(t, 10.0, v) for t, v in zip(hours(0, 1, 2, 3, 5), (51.44, 102.88, -51.44, -51.44, 51.44))]
    reports, faults = fill.run(ts, [ST], DAY, DAY, FakeClient(rows), do_write=True)
    assert not faults and reports[0]["added"] == 2 and reports[0]["differ"] == {"2026-12-07": 1}
    assert year(ts)["kt"][0] == [100, 100, -100, -100, None, 100]
    listing = json.loads(ts.get(f"{sc.PREFIX}/stations.json"))["stations"]
    assert listing[1]["months"] == {"from": "2026-11", "h": [700, 5]} and listing[0]["months"]["h"] == [9]
    again, _ = fill.run(ts, [ST], DAY, DAY, FakeClient(rows), do_write=True)
    assert again[0]["add"] == {} and again[0]["added"] == 0


def test_a_bin_the_file_lacks_is_reported_not_added(ts):
    reports, _ = fill.run(ts, [ST], DAY, DAY, FakeClient([(hours(2)[0], 20.0, 51.44)]), do_write=True)
    assert reports[0]["not_in_file"] == ["20"] and reports[0]["added"] == 0


def test_an_hour_gained_since_the_comparison_keeps_its_value(ts):
    got = fill.compare(ts, ST, DAY, DAY, FakeClient([(t, 10.0, 51.44) for t in hours(2, 3)]))
    held = sc.doc_frame(year(ts))
    live = pd.DataFrame({"time": hours(2), "bin": "10", "a": 70.0, "x": 0.0})
    doc = sc.ax_year_doc(ST, pd.concat([held, live], ignore_index=True), 2026, year(ts)["bins"])
    ts.put(f"{sc.PREFIX}/{ST['id']}/2026.json", json.dumps(doc).encode(), 60)
    assert fill.write(ts, ST, got["add"]) == 1
    assert year(ts)["kt"][0] == [100, 100, 70, 100, None, 100]


def test_the_receipt_ledger_does_not_see_a_fill(ts, monkeypatch, tmp_path):
    monkeypatch.setenv(ledger.ENV, str(tmp_path / "ledger"))
    monkeypatch.setattr(ledger, "_entries", [{"src": "earlier"}])
    fill.compare(ts, ST, DAY, DAY, FakeClient([(hours(2)[0], 10.0, 51.44)]))
    assert ledger._entries == [{"src": "earlier"}]


def test_span_is_held_to_past_days_and_one_request():
    today = date(2026, 12, 31)
    assert fill.span_days("2026-12-25:2026-12-27", today) == (date(2026, 12, 25), date(2026, 12, 27))
    assert fill.span_days("2026-12-25", today) == (date(2026, 12, 25), date(2026, 12, 25))
    for bad in ("2026-12-27:2026-12-25", "2026-11-01:2026-12-20", "2026-12-28:2026-12-30"):
        with pytest.raises(ValueError):
            fill.span_days(bad, today)


def test_cdip_stations_and_the_published_files_refuse_a_write(ts):
    _, faults = fill.run(ts, [{**ST, "src": "cdip"}], DAY, DAY, FakeClient([]))
    assert "no fill for cdip" in faults[0]
    with pytest.raises(PermissionError):
        fill.PublicTiles(FakeClient([])).put("x", b"", 60)
