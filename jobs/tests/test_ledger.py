import gzip
import json
from datetime import datetime, timedelta, timezone

import numpy as np
import pandas as pd
import pytest
import requests

from lhzn_blue_jobs import ledger, merlin

T0 = datetime(2026, 12, 1, tzinfo=timezone.utc)


def frame(values, depths=None, step_min=15):
    times = [T0 + timedelta(minutes=step_min * i) for i in range(len(values))]
    df = pd.DataFrame({"time": pd.to_datetime(times, utc=True), "sea_water_temperature": values})
    if depths is not None:
        df["depth"] = depths
    return df


@pytest.fixture
def on(tmp_path, monkeypatch):
    monkeypatch.setenv(ledger.ENV, str(tmp_path))
    ledger.start("live")
    yield tmp_path
    ledger._entries.clear()


def test_hash_stable_and_rounded():
    a = ledger.describe(frame([10.0, 10.5, np.nan]))
    b = ledger.describe(frame([10.00001, 10.5, np.nan]))  # below DECIMALS: the same record
    assert a["h"] == b["h"] and a["n"] == 3 and a["st"] == "ok"
    assert a["t0"] == "2026-12-01T00:00:00Z" and a["dt"] == [0, 900] and a["nv"] == 2  # the empty row is not a record
    assert a["newest"] == "2026-12-01T00:15:00Z"


def test_restated_value_changes_hash():
    a = ledger.describe(frame([10.0, 10.5, 11.0]))
    b = ledger.describe(frame([10.0, 10.6, 11.0]))
    assert a["h"][0] == b["h"][0] and a["h"][1] != b["h"][1] and a["h"][2] == b["h"][2]


def test_negative_zero_and_nan_hash_alike():
    assert ledger.describe(frame([-0.0]))["h"] == ledger.describe(frame([0.0]))["h"]
    assert ledger.describe(frame([np.nan]))["st"] == "empty"  # a time with no value was not delivered


def test_records_keyed_by_depth_in_time_order():
    df = frame([1.0, 2.0, 3.0, 4.0], depths=[5.0, 1.0, 5.0, 1.0], step_min=0)
    df["time"] = pd.to_datetime([T0 + timedelta(minutes=15 * (i // 2)) for i in range(4)], utc=True)
    d = ledger.describe(df)
    assert d["dt"] == [0, 0, 900, 900] and d["k"] == [1.0, 5.0, 1.0, 5.0]


def test_long_window_counts_per_day():
    df = frame(list(range(96 * 10)))  # ten days at 15 minutes
    d = ledger.describe(df, window=(T0, T0 + timedelta(days=10)))
    assert "h" not in d and d["days"]["2026-12-01"] == 96 and sum(d["days"].values()) == 960


def test_series_and_empty():
    s = pd.Series([1.0, 2.0], index=pd.to_datetime([T0, T0 + timedelta(minutes=5)], utc=True))
    d = ledger.describe(s)
    assert d["n"] == 2 and "k" not in d
    assert ledger.describe(frame([])) == {"n": 0, "nv": 0, "st": "empty"}


def test_disabled_records_nothing(monkeypatch):
    monkeypatch.delenv(ledger.ENV, raising=False)
    ledger.start("live")
    with ledger.poll("lisicos", "WLIS_SFC", T0, T0 + timedelta(hours=3)) as p:
        p.received(frame([1.0]))
    assert ledger._entries == [] and ledger.flush() is None


def test_poll_records_error_and_reraises(on):
    with pytest.raises(requests.ConnectionError):
        with ledger.poll("coops", "8467150/water_temperature", T0, T0 + timedelta(hours=3)):
            raise requests.ConnectionError("unreachable")
    e = ledger._entries[-1]
    assert e["st"] == "error" and e["outage"] is True and e["err"].startswith("ConnectionError")
    assert e["win"] == ["2026-12-01T00:00:00Z", "2026-12-01T03:00:00Z"] and e["job"] == "live"


def test_http_status_kept(on):
    resp = requests.Response()
    resp.status_code = 503
    with pytest.raises(requests.HTTPError):
        with ledger.poll("usgs", "01184000/00060"):
            raise requests.HTTPError("503", response=resp)
    assert ledger._entries[-1]["http"] == 503


def test_flush_writes_one_object(on):
    with ledger.poll("lisicos", "WLIS_SFC", T0, T0 + timedelta(hours=3)) as p:
        p.received(frame([1.0, 2.0]))
    with ledger.run("noaa-hrrr", "points", pd.Timestamp("2026-12-01T06:00")) as r:
        r.found(1)
    name = ledger.flush()
    assert name.startswith("polls/") and name.endswith(".jsonl.gz") and "/live-" in name
    lines = gzip.decompress((on / name).read_bytes()).decode().splitlines()
    first, second = (json.loads(x) for x in lines)
    assert first["src"] == "lisicos" and first["n"] == 2 and len(first["h"]) == 2
    assert second["run"] == "2026-12-01T06:00:00Z" and second["n"] == 1 and second["st"] == "ok"
    assert ledger._entries == []


def test_run_records_error(on):
    with pytest.raises(ValueError):
        with ledger.run("nws-nwps", "okx-cg1", pd.Timestamp("2026-12-01T12:00")):
            raise ValueError("bad grib")
    e = ledger._entries[-1]
    assert e["st"] == "error" and e["outage"] is False


def test_flush_failure_never_raises(monkeypatch):
    monkeypatch.setenv(ledger.ENV, "kv://account/namespace")  # refused: the ledger is never written to KV
    ledger.start("latest")
    with ledger.poll("lisicos", "WLIS_SFC") as p:
        p.count(1)
    assert ledger.flush() is None


def test_object_name_per_task():
    started = datetime(2026, 12, 7, 14, 20, 5, tzinfo=timezone.utc)
    assert ledger.object_name("live", started) == "polls/2026/12/07/live-142005.jsonl.gz"
    assert ledger.WRITABLE.fullmatch(ledger.object_name("forecast-backfill", started, 3))


def test_merlin_fetch_is_a_poll(on, monkeypatch):
    monkeypatch.setattr(merlin._server, "fetch", lambda ds, a, b, cols: frame([9.0, 9.1], depths=[2.0, 2.0]))
    df = merlin.fetch("WLIS_SFC", T0, T0 + timedelta(hours=3), ["sea_water_temperature"])
    assert len(df) == 2
    e = ledger._entries[-1]
    assert (e["src"], e["ds"], e["n"], e["k"]) == ("lisicos", "WLIS_SFC", 2, [2.0, 2.0])
