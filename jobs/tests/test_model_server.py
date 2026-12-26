"""A model server that stops answering is asked once, then skipped as an outage and asked again later, and the shelf job's steps
share one time limit. Offline."""

import re
import time
from pathlib import Path

import pandas as pd
import pytest
import requests

from lhzn_blue_jobs import model_server as ms
from lhzn_blue_jobs import shelf, shelf_pane, station_pane
from lhzn_blue_jobs.outages import is_outage
from lhzn_blue_jobs.tiles import TileStore

ASK = ms._ask  # the real one: conftest.py replaces it in every test
END = pd.Timestamp("2026-12-23T14:00", tz="UTC").to_pydatetime()


@pytest.fixture
def down(monkeypatch):
    """Both servers silent; the list of questions put to them."""
    asked = []
    monkeypatch.setattr(ms, "_ask", lambda url: asked.append(url) or "ConnectTimeout")
    return asked


def never(*args, **kwargs):
    raise AssertionError("read from a server that is down")


def test_a_silent_server_is_asked_once_and_never_read(down):
    read = ms.guarded("doppio", never)
    for _ in range(3):
        with pytest.raises(ms.Unreachable) as e:
            read()
        assert is_outage(e.value)
    assert len(down) == 1 and "rutgers" in down[0]


def test_a_server_that_comes_back_is_read_again(monkeypatch):
    replies = ["ConnectTimeout", None]
    monkeypatch.setattr(ms, "_ask", lambda url: replies.pop(0))
    read = ms.guarded("doppio", lambda: 7)
    for _ in range(2):
        with pytest.raises(ms.Unreachable):
            read()
    monkeypatch.setattr(ms, "ASK_AGAIN_S", -1)
    assert read() == 7 and read() == 7 and not replies


def test_one_server_down_leaves_the_other(monkeypatch):
    monkeypatch.setattr(ms, "_ask", lambda url: "ConnectTimeout" if "rutgers" in url else None)
    with pytest.raises(ms.Unreachable):
        ms.guarded("doppio", never)()
    assert ms.guarded("necofs", lambda: 7)() == 7


def test_after_a_dropped_read_the_server_is_asked_again(monkeypatch):
    asked = []
    monkeypatch.setattr(ms, "_ask", lambda url: asked.append(url))
    replies = [requests.ConnectTimeout("no route"), 1, requests.HTTPError("404"), ValueError("a bug"), 2]

    def read():
        r = replies.pop(0)
        if isinstance(r, Exception):
            raise r
        return r

    call = ms.guarded("necofs", read)
    with pytest.raises(requests.ConnectTimeout):
        call()
    assert call() == 1 and len(asked) == 2
    for exc in (requests.HTTPError, ValueError):  # it answered: nothing to ask
        with pytest.raises(exc):
            call()
    assert call() == 2 and len(asked) == 2


def test_the_question_has_short_timeouts_and_any_answer_will_do(monkeypatch):
    calls = []

    def get(url, **kw):
        calls.append(kw["timeout"])
        raise requests.ConnectTimeout("no route")

    monkeypatch.setattr(ms.requests, "get", get)
    assert ASK("http://x") == "ConnectTimeout"
    assert calls == [ms.ASK_TIMEOUT] * ms.ASK_TRIES and ms.ASK_TIMEOUT[0] * ms.ASK_TRIES <= 20
    monkeypatch.setattr(ms.requests, "get", lambda url, **kw: requests.Response())
    assert ASK("http://x") is None


def test_a_read_is_not_retried_when_the_server_is_down_or_time_is_up(monkeypatch):
    monkeypatch.setattr(shelf, "READ_RETRY_S", 0)
    calls = []

    def fails(exc):
        def read():
            calls.append(1)
            raise exc
        return read

    with pytest.raises(ms.Unreachable):
        shelf._read_tries(fails(ms.Unreachable("down")), "x")
    assert len(calls) == 1
    with pytest.raises(requests.Timeout):
        shelf._read_tries(fails(requests.Timeout("slow")), "x", time.monotonic() - 1)
    assert len(calls) == 2


def test_stations_with_the_server_down_keep_their_window_and_do_not_fail_the_job(tmp_path, down, monkeypatch):
    from forcingkit.fetchers import necofs

    monkeypatch.setattr(necofs, "read_volume", never)
    assert station_pane.publish(TileStore(str(tmp_path)), END) == []
    assert len(down) == 1 and not list(tmp_path.rglob("window.bin"))


def test_stations_past_their_time_are_a_fault(tmp_path, monkeypatch):
    monkeypatch.setattr(station_pane, "BUDGET_S", -1)
    failed = station_pane.publish(TileStore(str(tmp_path)), END, reader=never)
    assert failed == [f"station 3D: time budget spent at {', '.join(s['id'] for s in station_pane.load())}"]


def test_the_shelf_with_both_servers_down_asks_each_once_and_succeeds(tmp_path, down, monkeypatch):
    from forcingkit.fetchers import doppio, necofs

    monkeypatch.setattr(doppio, "read_volume", never)
    monkeypatch.setattr(necofs, "read_volume", never)
    monkeypatch.setattr(necofs, "necofs_url_for_hour", lambda t, by_day=None: "http://archive.example/x.nc")
    ts = TileStore(str(tmp_path))
    ts.put(f"{shelf.BASE}/doppio-grid.npz", _grid(), 60)
    assert shelf.publish(None, END, ts) == []
    assert sorted("rutgers" in u for u in down) == [False, True]


def test_no_step_starts_past_the_run_deadline(tmp_path, monkeypatch):
    from forcingkit.fetchers import doppio, necofs

    monkeypatch.setattr(doppio, "read_volume", never)
    monkeypatch.setattr(necofs, "read_volume", never)
    monkeypatch.setattr(shelf, "_necofs_domain", lambda *a: ([1], {1: 0}))
    ts = TileStore(str(tmp_path))
    ts.put(f"{shelf.BASE}/doppio-grid.npz", _grid(), 60)
    failed = shelf.publish(None, END, ts, run_deadline=time.monotonic() - 1)
    # Out of time is a fault, so the job is tried again.
    assert failed and all("time budget spent" in f for f in failed)
    assert len([f for f in failed if f.startswith("shelf pane")]) == 2 * len(shelf_pane.BOXES)


def test_the_job_stops_itself_before_its_timeout():
    text = (Path(__file__).resolve().parents[2] / "scripts" / "deploy-jobs.sh").read_text()
    block = text[text.index('jobs deploy "lhzn-blue-shelf" '):]
    minutes = int(re.search(r"--task-timeout (\d+)m", block).group(1))
    assert minutes * 60 - shelf.RUN_BUDGET_S >= 600  # room for a read already under way (about 6 minutes)


def _grid() -> bytes:
    import numpy as np

    lon, lat = np.meshgrid(np.linspace(-72, -70, 4), np.linspace(40, 41, 4))
    return shelf._grid_npz(lon, lat, np.ones(lon.shape, bool))
