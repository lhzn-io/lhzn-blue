"""DOPPIO's second try of the day (shelf.catch_up) reads only what the day's shelf job could not get. Offline."""

import json
import re
from pathlib import Path

import pandas as pd
import pytest

from lhzn_blue_jobs import model_server, shelf, shelf_pane, tiles
from test_shelf import _fake_reads

MORNING = pd.Timestamp("2026-11-18 13:50", tz="UTC")
LATER = pd.Timestamp("2026-11-18 18:50", tz="UTC")


@pytest.fixture
def shelf_store(tmp_path, monkeypatch):
    """A tile store after yesterday's full run, and the 3D boxes' calls recorded instead of read."""
    boxes = []

    def publish_box(ts, box, end, deadline, readers=None, only=None, at=None):
        boxes.append((box.key, only))
        assert shelf.window(at)[0] == shelf.window(MORNING)[0]  # NECOFS's hours
        _mesh(ts, box, end)
        return {only: {"steps": 1}}

    monkeypatch.setattr(shelf_pane, "publish_box", publish_box)
    _fake_reads(monkeypatch)
    ts = tiles.TileStore(str(tmp_path / "tiles"))
    assert shelf.publish(None, MORNING - pd.Timedelta(days=1), ts) == []
    for box in shelf_pane.BOXES:
        _mesh(ts, box, MORNING - pd.Timedelta(days=1))
    return ts, boxes


def _mesh(ts, box, when):
    ts.put(f"{box.prefix}doppio/mesh.json", json.dumps({"generated_at": when.isoformat()}).encode(), 60)


def _models(ts):
    return json.loads(ts.get("shelf/v1/latest.json"))["models"]


def _no_necofs(monkeypatch):
    def never(*args, **kwargs):
        raise AssertionError("NECOFS read")

    monkeypatch.setattr(shelf, "necofs_read", never)
    monkeypatch.setattr(shelf, "necofs_depths", never)


def test_a_missed_doppio_is_read_later_and_necofs_is_left_alone(shelf_store, monkeypatch):
    ts, boxes = shelf_store
    _fake_reads(monkeypatch, fail_doppio=True)
    shelf.publish(None, MORNING, ts)
    necofs = _models(ts)["necofs"]
    assert _models(ts)["doppio"]["run"] == "20261117T13Z" and necofs["run"] == "20261118T13Z"

    _fake_reads(monkeypatch)
    _no_necofs(monkeypatch)
    days = ts.get("shelf/v1/days.json")
    assert shelf.catch_up(None, LATER, ts) == []
    after = _models(ts)
    assert after["necofs"] == necofs and after["doppio"]["run"] == "20261118T18Z"
    assert set(after["doppio"]["depths"]) == {str(d) for d in shelf.DEPTHS}
    for m in after.values():
        assert ts.get(f"shelf/v1/{m['wide']}") is not None
        assert all(ts.get(f"shelf/v1/{d['wide']}") is not None for d in m["depths"].values())
    assert boxes == [(b.key, "doppio") for b in shelf_pane.BOXES]
    assert ts.get("shelf/v1/days.json") == days  # the next shelf job retries the days


def test_the_window_is_on_the_other_models_hours():
    entry = {"run": "20261118T13Z"}
    assert shelf._same_hours(entry, LATER) == pd.Timestamp("2026-11-18 13:00", tz="UTC")
    assert shelf._same_hours(entry, LATER + pd.Timedelta(days=2)) == pd.Timestamp("2026-11-20 13:00", tz="UTC")
    assert shelf._same_hours(None, LATER) == LATER


def test_the_second_try_reads_the_other_models_hours(shelf_store, monkeypatch):
    ts, _ = shelf_store
    _fake_reads(monkeypatch, fail_doppio=True)
    shelf.publish(None, MORNING, ts)
    _fake_reads(monkeypatch)
    starts, surface, depths = [], shelf.doppio_read, shelf.doppio_depths
    monkeypatch.setattr(shelf, "doppio_read", lambda end, *a, **k: starts.append(shelf.window(end)[0]) or surface(end, *a, **k))
    monkeypatch.setattr(shelf, "doppio_depths", lambda start, *a: starts.append(start) or depths(start, *a))
    assert shelf.catch_up(None, LATER, ts) == []
    assert starts == [shelf.window(MORNING)[0]] * 2


def test_nothing_is_read_when_the_shelf_job_got_doppio(shelf_store, monkeypatch):
    ts, boxes = shelf_store
    shelf.publish(None, MORNING, ts)
    for box in shelf_pane.BOXES:
        _mesh(ts, box, MORNING)
    before = ts.get("shelf/v1/latest.json")
    _fake_reads(monkeypatch, fail_doppio=True)
    _no_necofs(monkeypatch)
    assert shelf.catch_up(None, LATER, ts) == []
    assert ts.get("shelf/v1/latest.json") == before and boxes == []


def test_only_the_parts_left_behind_are_read(shelf_store, monkeypatch):
    ts, boxes = shelf_store
    shelf.publish(None, MORNING, ts)
    _mesh(ts, shelf_pane.BOXES[0], MORNING)
    _no_necofs(monkeypatch)
    assert shelf.catch_up(None, LATER, ts) == []
    assert _models(ts)["doppio"]["run"] == "20261118T13Z" and boxes == [(shelf_pane.BOXES[1].key, "doppio")]

    doc = json.loads(ts.get("shelf/v1/latest.json"))  # the surface arrived, its depths did not
    del doc["models"]["doppio"]["depths"]
    ts.put("shelf/v1/latest.json", json.dumps(doc).encode(), 60)
    assert shelf.catch_up(None, LATER, ts) == []
    assert _models(ts)["doppio"]["run"] == "20261118T18Z" and "depths" in _models(ts)["doppio"]


def test_a_server_still_silent_keeps_the_files_and_succeeds(tmp_path, shelf_store, monkeypatch):
    ts, _ = shelf_store
    before = ts.get("shelf/v1/latest.json")

    def down(*args, **kwargs):
        raise model_server.Unreachable("doppio server unreachable (ConnectTimeout)")

    monkeypatch.setattr(shelf, "doppio_read", down)
    assert shelf.catch_up(None, LATER, ts) == []
    assert ts.get("shelf/v1/latest.json") == before
    monkeypatch.setattr(shelf, "doppio_read", lambda *a, **k: 1 / 0)  # a bug still fails the job
    assert shelf.catch_up(None, LATER, ts) == ["shelf doppio"]


def test_a_box_can_be_published_for_one_model(tmp_path, monkeypatch):
    def never(*args, **kwargs):
        raise AssertionError("NECOFS read")

    def down(*args, **kwargs):
        raise model_server.Unreachable("down")

    monkeypatch.setattr(shelf_pane, "necofs_box", never)
    monkeypatch.setattr(shelf_pane, "doppio_box", down)
    got = shelf_pane.publish_box(tiles.TileStore(str(tmp_path)), shelf_pane.BOXES[0], LATER, float("inf"), only="doppio")
    assert set(got) == {"doppio"} and got["doppio"]["outage"] and shelf_pane.faults({"veatch": got}) == []


def test_the_second_try_is_scheduled_after_the_shelf_job_and_stops_before_its_timeout():
    scripts = Path(__file__).resolve().parents[2] / "scripts"
    deploy, schedule = (scripts / "deploy-jobs.sh").read_text(), (scripts / "schedule-jobs.sh").read_text()
    block = deploy[deploy.index('jobs deploy "lhzn-blue-shelf-doppio" '):]
    assert int(re.search(r"--task-timeout (\d+)m", block).group(1)) * 60 - shelf.CATCH_UP_BUDGET_S >= 600
    at = {n: int(m) + 60 * int(h) for n, m, h in re.findall(r'trigger (lhzn-blue-shelf\S*) "(\d+) (\d+) \* \* \*"', schedule)}
    gap = at["lhzn-blue-shelf-doppio"] - at["lhzn-blue-shelf"]
    assert 180 < gap and gap + 60 < shelf.CATCH_UP_AGE_H * 60  # past both attempts; a run named by its hour is not yet old
