"""The stations' 3D windows: a box about each station, framed on it, in the tile store; one station failing leaves
the others."""

import json
import math

import pandas as pd

from lhzn_blue_jobs import cli, ledger, shelf
from lhzn_blue_jobs import lis_pane as lp
from lhzn_blue_jobs import station_pane as sp
from lhzn_blue_jobs.tiles import TileStore

from test_lis_pane import END, LAT0, LON0, L, Reader

D = 0.001
# A station half a node spacing east of the Groton meter, where the synthetic strip's elements are.
STATION = {"id": "TEST", "name": "Test", "lat": LAT0 + 0.2 * D, "lon": LON0 + 0.5 * D, "half_m": 2000}


def test_the_registry_lists_gangway_rocks_and_groton():
    ids = {s["id"]: s for s in sp.load()}
    assert {"GANG", "GRTN"} <= set(ids)
    assert ids["GANG"]["measured"]["orientation"] == "down" and ids["GRTN"]["measured"]["orientation"] == "side"


def test_a_tide_gauges_seabed_is_moved_by_its_own_datums():
    """The registry's NAVD88 to mean sea level offset agrees with the gauge's own entry (feet above MLLW)."""
    ids = {s["id"]: s for s in sp.load()}
    assert {i for i, s in ids.items() if s["kind"] == "level"} >= {"KPTN", "RYE", "BRPT", "NWHV", "NLON", "SEAV"}
    gauges = {g["id"]: g for g in json.loads((sp.REGISTRY.parent / "usgs-tidal.json").read_text())["gauges"]}
    for s in ids.values():
        if s["kind"] == "level" and s["id"] in gauges:
            g = gauges[s["id"]]
            assert (s["lat"], s["lon"]) == (g["lat"], g["lon"])
            off = (g["navd88_above_mllw_ft"] - g["msl_above_mllw_ft"]) * 0.3048
            assert math.isclose(s["dem"]["navd88_above_msl_m"], off, abs_tol=0.001)


def test_a_tide_gauge_stands_where_its_page_has_it():
    """Each NOAA gauge's position and number are its waterway registry's, which its page and its levels come from."""
    root = sp.REGISTRY.parent
    shore = {s["id"]: s for s in json.loads((root / "shore.json").read_text())["stations"]}
    shore |= {s["id"]: s for s in json.loads((root / "piscataqua-region.json").read_text())["shore"]["stations"]}
    noaa = [s for s in sp.load() if s["kind"] == "level" and s["level"]["label"] == "NOAA CO-OPS"]
    assert len(noaa) >= 5
    for s in noaa:
        g = shore[s["id"]]
        assert (s["lat"], s["lon"], s["name"]) == (g["lat"], g["lon"], g["name"])
        assert g["coops_id"] in s["level"]["note"] and g["coops_id"] in s["dem"]["datum_station"]


def test_the_box_is_half_m_either_way():
    w, s, e, n = sp.bbox(STATION)
    assert math.isclose((n - STATION["lat"]) * math.pi / 180 * lp.EARTH_M, 2000, rel_tol=1e-3)
    assert math.isclose((STATION["lon"] - w) * math.pi / 180 * lp.EARTH_M * math.cos(math.radians(STATION["lat"])), 2000, rel_tol=1e-3)


def test_a_station_window_is_framed_on_the_station(tmp_path):
    ts = TileStore(str(tmp_path))
    reader = Reader()
    assert sp.publish(ts, END, stations=[STATION], reader=reader) == []
    base = tmp_path / "stations/v1/3d/TEST"
    mesh = json.loads((base / "mesh.json").read_text())
    head, hours = lp.decode((base / "window.bin").read_bytes())
    assert head["layers"] == L and mesh["origin"]["id"] == "TEST" and mesh["origin"]["lat"] == STATION["lat"]
    assert all("layers" not in c for c in reader.calls)  # every layer
    # The window follows now, not a meter's record.
    assert pd.Timestamp(mesh["times"][-1], unit="s") == lp.window_hours(pd.Timestamp("2026-11-02T14:30"))[-1]
    # The frame: east and north meters from the station, so its own element holds (0, 0).
    held = mesh["buoy_element"]
    assert held >= 0
    import numpy as np

    nodes = np.frombuffer((base / "nodes.f32").read_bytes(), dtype="<f4").reshape(-1, 3)
    assert nodes[:, 0].min() < 0 < nodes[:, 0].max() and nodes[:, 1].min() < 0 < nodes[:, 1].max()


def test_a_failing_station_leaves_the_others(tmp_path):
    ts = TileStore(str(tmp_path))
    far = {**STATION, "id": "FAR"}

    class Picky(Reader):
        def __call__(self, bbox, start, hours, dap_url=None, **sel):
            if bbox and bbox[1] > LAT0 + 1:
                raise RuntimeError("boom")
            return super().__call__(bbox, start, hours, dap_url, **sel)

    bad = {**STATION, "id": "BAD", "lat": LAT0 + 2}
    failed = sp.publish(ts, END, stations=[bad, far], reader=Picky())
    assert len(failed) == 1 and failed[0].startswith("station 3D BAD")
    assert (tmp_path / "stations/v1/3d/FAR/mesh.json").exists()


def test_the_shelf_job_updates_the_stations_first(tmp_path, monkeypatch):
    # The shelf step can run out the job's time, so the stations go before it; their failure does not stop it.
    ran = []

    def stations(ts):
        ran.append("stations")
        raise RuntimeError("boom")

    monkeypatch.delenv("LHZN_BLUE_TILES", raising=False)
    monkeypatch.setattr(cli, "_failed", [])
    monkeypatch.setattr(ledger, "start", lambda command: None)
    monkeypatch.setattr(sp, "publish", stations)
    monkeypatch.setattr(shelf, "publish", lambda store, run_deadline: ran.append("shelf") or [])
    monkeypatch.setattr("sys.argv", ["lhzn-blue-jobs", "shelf", "--out", str(tmp_path)])
    try:
        cli._main()
    except SystemExit as exc:
        assert exc.code  # the stations' fault still fails the run
    assert ran == ["stations", "shelf"]
