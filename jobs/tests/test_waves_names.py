"""Wave columns under the server's newer names, and the history build filling from the latest saved copy."""

import gzip
from datetime import datetime, timezone

import pandas as pd
import pytest

from lhzn_blue_jobs import build, merlin, waves

UTC = timezone.utc
NEW = ["sea_surface_wave_significant_height", "sea_surface_wave_maximum_height", "dominant_wave_period", "average_wave_period"]


@pytest.fixture(autouse=True)
def _fresh_names():
    waves._NAMES.clear()
    yield
    waves._NAMES.clear()


def test_server_names_follow_the_dataset(monkeypatch):
    calls = []
    monkeypatch.setattr(merlin, "variables", lambda ds: calls.append(ds) or ["time", "depth", *NEW, "sea_surface_wave_from_direction"])
    assert waves.server_names("WLIS_WAVE") == NEW
    assert waves.server_names("WLIS_WAVE") == NEW and calls == ["WLIS_WAVE"]  # read once a run
    monkeypatch.setattr(merlin, "variables", lambda ds: ["time", *waves.COLUMNS])
    assert waves.server_names("EXRX_WAVE") == list(waves.COLUMNS)


def test_server_names_fall_back_when_the_list_fails(monkeypatch):
    def boom(ds):
        raise RuntimeError("stalling")

    monkeypatch.setattr(merlin, "variables", boom)
    assert waves.server_names("WLIS_WAVE") == list(waves.COLUMNS)


def frame(names, start="2026-10-23T00:00Z", hours=3):
    t = pd.date_range(start, periods=hours * 3, freq="20min", tz="UTC")
    return pd.DataFrame({"time": t, names[0]: 0.5, names[1]: 0.9, names[2]: 4.0, names[3]: 3.0})


def test_hourly_reads_the_newer_names():
    h = waves.hourly(frame(NEW))
    assert list(h.columns) == ["hs_m", "hmax_m", "tp_s", "ta_s"] and len(h) == 3
    assert h["hs_m"].iloc[0] == 0.5 and h["hmax_m"].iloc[0] == 0.9
    assert waves.last_observation(frame(NEW))["hs_m"] == 0.5


def saved_copy(root, folder, ds, df):
    d = root / folder
    d.mkdir(parents=True)
    units = ",".join("" for _ in df.columns)
    text = ",".join(df.columns) + "\n" + units + "\n" + df.assign(time=df["time"].dt.strftime("%Y-%m-%dT%H:%M:%SZ")).to_csv(index=False, header=False)
    (d / f"{ds}.csv.gz").write_bytes(gzip.compress(text.encode()))


def test_history_fills_from_the_latest_saved_copy(tmp_path, monkeypatch):
    snaps = tmp_path / "snaps"
    saved_copy(snaps, "download_time=20261204-094652", "WLIS_WAVE", frame(NEW, hours=2))
    saved_copy(snaps, "download_time=20261209-094545", "WLIS_WAVE", frame(NEW, hours=5))
    monkeypatch.setenv(waves.SNAPSHOT_ENV, str(snaps))
    monkeypatch.setattr(waves, "wave_stations", lambda: [({"id": "WLIS"}, "WLIS_WAVE")])
    monkeypatch.setattr(waves, "now_utc", lambda: datetime(2026, 12, 10, 12, tzinfo=UTC))

    def missing(*a, **k):
        raise merlin.DatasetMissing("WLIS_WAVE")

    monkeypatch.setattr(merlin, "variables", missing)
    store = build.Store(str(tmp_path / "kv"))
    out = waves.history(store)
    held = build.decode_frame(out["stations"]["WLIS"])
    assert len(held) == 5 and held["hs_m"].iloc[-1] == 0.5  # the later copy's five hours
    m = out["meta"]["WLIS"]
    assert m["saved_copy"] == "download_time=20261209-094545" and m["saved_copy_filled_hours"] == 5
    # The next night holds those hours, so nothing more is filled.
    store.write_json("v1/history-waves.json", out, max_age=3600)
    assert waves.history(store)["meta"]["WLIS"]["saved_copy_filled_hours"] == 0


def test_history_without_a_snapshot_store(tmp_path, monkeypatch):
    monkeypatch.delenv(waves.SNAPSHOT_ENV, raising=False)
    monkeypatch.setattr(waves, "wave_stations", lambda: [({"id": "WLIS"}, "WLIS_WAVE")])
    monkeypatch.setattr(merlin, "variables", lambda ds: ["time", *NEW])
    monkeypatch.setattr(merlin, "fetch_years", lambda ds, y, end, cols: frame(cols))
    out = waves.history(build.Store(str(tmp_path / "kv")))
    assert len(build.decode_frame(out["stations"]["WLIS"])) == 3
    assert out["meta"]["WLIS"]["published"] is True and out["meta"]["WLIS"]["saved_copy"] is None
