from datetime import date, datetime, timedelta, timezone

import numpy as np
import pandas as pd
import pytest

from lhzn_blue_jobs import ledger, reliability
from lhzn_blue_jobs.sources_registry import all_sources

UTC = timezone.utc
D0 = datetime(2026, 12, 1, tzinfo=UTC)


def frame(start, n, step_min=15, values=None):
    times = pd.to_datetime([start + timedelta(minutes=step_min * i) for i in range(n)], utc=True)
    return pd.DataFrame({"time": times, "sea_water_temperature": values if values is not None else np.arange(n, dtype=float)})


def long_entry(df, a, b, t, st="ok"):
    e = {"src": "lisicos", "ds": "WLIS_WQ_SFC", "job": "history", "t": ledger._iso(t), "st": st,
         "win": [ledger._iso(a), ledger._iso(b)]}
    if df is not None:
        e.update(ledger.describe(df, window=(a, b)))
    return e


def short_entry(df, a, b, t):
    e = {"src": "lisicos", "ds": "WLIS_WQ_SFC", "job": "live", "t": ledger._iso(t), "win": [ledger._iso(a), ledger._iso(b)]}
    e.update(ledger.describe(df, window=(a, b)))
    return e


# --- registry


def test_registry_covers_the_registries():
    srcs = all_sources()
    keys = [(s.key, s.region) for s in srcs]
    assert len(keys) == len(set(keys))
    wlis = next(s for s in srcs if s.key == "lisicos/WLIS_WQ_SFC")
    assert wlis.expected_per_day == 96 and wlis.audit == "history" and wlis.began == date(2026, 10, 9)
    kptn = next(s for s in srcs if s.key == "coops/8516945/water_temperature")
    assert kptn.expected_per_day == 240 and kptn.extra["product"] == "water_temperature"
    assert not any(s.ds.endswith("/predictions") for s in srcs)
    assert {s.region for s in srcs} == {"lis", "pisc", "nes", "shelf"}


# --- ledger: valid records and day hashes


def test_rows_without_values_are_not_received():
    df = frame(D0, 4, values=[1.0, np.nan, 2.0, np.nan])
    d = ledger.describe(df)
    assert d["n"] == 4 and d["nv"] == 2 and len(d["h"]) == 2 and d["dt"] == [0, 1800]
    assert ledger.describe(frame(D0, 2, values=[np.nan, np.nan]))["st"] == "empty"


def test_day_hash_marks_restated_and_filled_days():
    a, b = D0, D0 + timedelta(days=10)
    base = ledger.describe(frame(a, 960), window=(a, b))
    vals = np.arange(960, dtype=float)
    vals[100] += 0.5  # one value on Dec 2 changed
    restated = ledger.describe(frame(a, 960, values=vals), window=(a, b))
    assert base["days"] == restated["days"] and base["days"]["2026-12-02"] == 96
    changed = [d for d in base["dh"] if base["dh"][d] != restated["dh"][d]]
    assert changed == ["2026-12-02"]
    again = ledger.describe(frame(a, 960).sample(frac=1, random_state=1), window=(a, b))  # order-free
    assert again["dh"] == base["dh"]


# --- fold: archive counts per day


def test_long_window_first_count_filled_restated_lost():
    st = reliability.new_state()
    a, b = D0, D0 + timedelta(days=10)
    df = frame(a, 960).drop(index=range(96, 100))  # Dec 2 short by 4
    reliability.apply(st, long_entry(df, a, b, b + timedelta(hours=8)), 900)
    assert st["days"]["2026-12-02"]["up"] == 92 and st["days"]["2026-12-01"]["up0"] == 96
    reliability.apply(st, long_entry(frame(a, 960), a, b, b + timedelta(days=1, hours=8)), 900)
    x = st["days"]["2026-12-02"]
    assert x["up0"] == 92 and x["up"] == 96 and x["filled"] == 4
    vals = np.arange(960, dtype=float)
    vals[0] = 99.0
    reliability.apply(st, long_entry(frame(a, 960, values=vals), a, b, b + timedelta(days=2, hours=8)), 900)
    assert st["days"]["2026-12-01"]["restated"] == 1
    reliability.apply(st, long_entry(frame(a, 900), a, b, b + timedelta(days=3, hours=8)), 900)
    assert st["days"]["2026-12-10"]["lost"] == 60


def test_long_window_counts_only_ended_days_and_zero_days():
    st = reliability.new_state()
    a = D0
    b = D0 + timedelta(days=10)
    df = frame(a, 96 * 3)  # only Dec 1 to 3 hold records
    reliability.apply(st, long_entry(df, a, b, D0 + timedelta(days=5, hours=8)), 900)  # polled on Dec 6
    assert st["days"]["2026-12-04"]["up"] == 0 and st["days"]["2026-12-05"]["up"] == 0
    assert "up" not in st["days"].get("2026-12-06", {}) and "2026-12-07" not in st["days"]


def test_error_polls_count_toward_uptime_only():
    st = reliability.new_state()
    e = {"src": "lisicos", "ds": "WLIS_WQ_SFC", "t": "2026-12-06T14:00:00Z", "st": "error", "outage": True}
    reliability.apply(st, e, 900)
    reliability.apply(st, {**e, "outage": False}, 900)
    assert st["days"]["2026-12-06"] == {"polls": 2, "err": 2, "out": 1}


# --- fold: real-time records


def polled_before(st, day=D0 - timedelta(days=1)):
    """A poll on an earlier day, so record days from ``day`` + 1 are measured in real time."""
    reliability.apply(st, {"src": "lisicos", "ds": "WLIS_WQ_SFC", "t": ledger._iso(day), "st": "error", "outage": True}, 900)


def test_latency_late_and_restated_records():
    st = reliability.new_state()
    polled_before(st)
    t1 = D0 + timedelta(hours=3, minutes=10)
    first = frame(D0, 12).drop(index=[5])  # 01:15 missing at the first poll
    reliability.apply(st, short_entry(first, D0, D0 + timedelta(hours=3), t1), 900)
    vals = np.arange(13, dtype=float)
    vals[2] = 50.0  # 00:30 restated
    t2 = D0 + timedelta(hours=4, minutes=10)
    reliability.apply(st, short_entry(frame(D0, 13, values=vals), D0, D0 + timedelta(hours=4), t2), 900)
    reliability.summarize_records(st, D0 + timedelta(days=1, hours=1))
    x = st["days"]["2026-12-01"]
    assert x["rt"] == 13 and x["late"] == 1 and x["rr"] == 1
    assert x["lat50"] == pytest.approx(100.0)  # the median record arrived 100 minutes after its time
    assert reliability.modal_interval(st) == 900


def test_records_pruned_after_record_days():
    st = reliability.new_state()
    polled_before(st)
    reliability.apply(st, short_entry(frame(D0, 4), D0, D0 + timedelta(hours=1), D0 + timedelta(hours=2)), 900)
    reliability.summarize_records(st, D0 + timedelta(days=reliability.RECORD_DAYS + 2))
    assert st["rec"] == {} and st["days"]["2026-12-01"]["rt"] == 4  # the day's figures stay


def test_day_figures_survive_nightly_pruning():
    """A day keeps its full count on every later night, as its records are pruned a whole day at a time."""
    st = reliability.new_state()
    polled_before(st)
    reliability.apply(st, short_entry(frame(D0, 96), D0, D0 + timedelta(days=1), D0 + timedelta(days=1, hours=1)), 900)
    for night in range(1, reliability.RECORD_DAYS + 4):
        reliability.summarize_records(st, D0 + timedelta(days=night, hours=14, minutes=30))
        assert st["days"]["2026-12-01"]["rt"] == 96, night
    assert st["rec"] == {}


# --- fold end to end


def test_fold_reads_each_object_once(tmp_path, monkeypatch):
    monkeypatch.setenv(ledger.ENV, str(tmp_path))
    now = datetime(2026, 12, 7, 14, 30, tzinfo=UTC)
    monkeypatch.setattr(ledger, "_now", lambda: now - timedelta(hours=1))
    ledger.start("live")
    with ledger.poll("lisicos", "WLIS_WQ_SFC", now - timedelta(hours=72), now) as p:
        p.received(frame(now - timedelta(hours=26), 8))
    with ledger.poll("coops", "nope/unregistered") as p:
        p.count(1)
    assert ledger.flush()
    files = reliability.Files(str(tmp_path))
    srcs = all_sources()
    out = reliability.fold(files, srcs, now)
    assert out["objects_folded"] == 1 and out["polls_folded"] == 1
    wlis = next(s for s in out["sources"] if s["key"] == "lisicos/WLIS_WQ_SFC")
    assert wlis["expected"] == 96 and "rt" not in wlis["days"].get("2026-12-06", {})  # before the day after the first poll
    assert reliability.fold(files, srcs, now)["objects_folded"] == 0  # already folded
    assert files.read_json("reliability.json")["sources"]


def test_files_guard(tmp_path):
    with pytest.raises(ValueError):
        reliability.Files("kv://acct/ns")
    with pytest.raises(ValueError):
        reliability.Files(str(tmp_path)).write_json("polls/x.json", {})


def test_audit_chunks_are_day_aligned():
    ch = reliability._chunks(date(2026, 10, 9), date(2026, 12, 7))
    assert ch[0][0] == datetime(2026, 10, 9, tzinfo=UTC) and ch[-1][1] == datetime(2026, 12, 7, tzinfo=UTC)
    assert all(b - a <= timedelta(days=reliability.AUDIT_CHUNK_DAYS) for a, b in ch)
    assert all(ch[i][1] == ch[i + 1][0] for i in range(len(ch) - 1))


def test_audit_coops_poll_per_chunk(tmp_path, monkeypatch):
    from insitukit import coops

    monkeypatch.setenv(ledger.ENV, str(tmp_path))
    ledger.start("reliability")
    calls = []

    def fake(product, station, a, b, **kw):
        calls.append((a, b))
        return pd.DataFrame({"time": pd.to_datetime([a], utc=True), product: [1.0]})

    monkeypatch.setattr(coops, "fetch", fake)
    src = next(s for s in all_sources() if s.src == "coops" and s.audit == "coops")  # the Piscataqua: still audited nightly
    reliability.audit_one(src, date(2026, 12, 7))
    assert len(calls) == len(reliability._chunks(max(src.began, date(2026, 12, 7) - timedelta(days=reliability.AUDIT_DAYS)), date(2026, 12, 7)))
    assert all(e["src"] == "coops" and e["ds"] == src.ds and "days" in e for e in ledger._entries)
    ledger._entries.clear()


def test_archive_days_before_began_are_skipped():
    st = reliability.new_state()
    a, b = datetime(2026, 1, 1, tzinfo=UTC), datetime(2027, 1, 1, tzinfo=UTC)
    df = frame(datetime(2026, 10, 7, tzinfo=UTC), 96 * 4)
    reliability.apply(st, long_entry(df, a, b, datetime(2026, 10, 12, 8, tzinfo=UTC)), 900, "2026-10-09")
    assert min(d for d, x in st["days"].items() if "up" in x) == "2026-10-09"
    assert st["days"]["2026-10-10"]["up"] == 96 and st["days"]["2026-10-11"]["up"] == 0


def test_real_time_starts_the_day_after_the_first_poll():
    st = reliability.new_state()
    t1 = D0 + timedelta(hours=14)  # the first poll, its window reaching back 72 h
    reliability.apply(st, short_entry(frame(D0 - timedelta(days=2), 4 * 24 * 2 + 4 * 14), D0 - timedelta(days=2), t1, t1), 900)
    t2 = D0 + timedelta(days=1, hours=1)
    reliability.apply(st, short_entry(frame(D0 + timedelta(days=1), 4), D0 + timedelta(days=1), t2, t2), 900)
    st["days"]["2026-11-29"] = {"rt": 96, "lat50": 3000.0, "lat95": 3500.0, "late": 0, "rr": 0}  # written by an older fold
    reliability.summarize_records(st, D0 + timedelta(days=3))
    days = st["days"]
    assert "rt" not in days.get("2026-11-29", {}) and "rt" not in days.get("2026-11-30", {}) and "rt" not in days["2026-12-01"]
    assert days["2026-12-02"]["rt"] == 4 and days["2026-12-02"]["lat50"] < 60


# --- snapshots: the snapshot job's saved copies, folded as archive counts


def save_snapshot(root, stamp, df):
    """A snapshot folder as the snapshot job writes it: manifest plus an ERDDAP CSV (units row) per dataset."""
    import gzip as gz
    import json

    folder = root / f"download_time={stamp:%Y%m%d-%H%M%S}"
    folder.mkdir(parents=True)
    out = df.assign(station="WLIS_WQ_SFC", depth=1.0)[["station", "depth", "time", "sea_water_temperature"]].copy()
    out["time"] = out["time"].dt.strftime("%Y-%m-%dT%H:%M:%SZ")
    text = "station,depth,time,sea_water_temperature\n,m,UTC,celsius\n" + out.to_csv(index=False, header=False)
    (folder / "WLIS_WQ_SFC.csv.gz").write_bytes(gz.compress(text.encode()))
    (folder / "manifest.json").write_text(json.dumps({"downloaded_at": ledger._iso(stamp),
                                                      "files": [{"dataset": "WLIS_WQ_SFC", "published": True}]}))


def test_snapshots_count_fill_and_restate(tmp_path):

    store, snaps = tmp_path / "ledger", tmp_path / "snaps"
    store.mkdir()
    first = datetime(2026, 11, 20, 9, 46, tzinfo=UTC)
    second = datetime(2026, 11, 25, 9, 46, tzinfo=UTC)
    full = frame(datetime(2026, 11, 1, tzinfo=UTC), 96 * 23)  # Nov 1 to 23, every 15 min
    save_snapshot(snaps, first, full[(full["time"] < datetime(2026, 11, 20, tzinfo=UTC))].drop(index=range(96 * 15, 96 * 15 + 10)))
    later = full.copy()
    later.loc[5, "sea_water_temperature"] = 99.0  # a Nov 1 value restated between the copies
    save_snapshot(snaps, second, later)
    files = reliability.Files(str(store))
    out = reliability.fold(files, all_sources(), datetime(2026, 12, 7, 14, tzinfo=UTC), reliability.Files(str(snaps)))
    assert out["snapshots_folded"] == 2 and out["polls_folded"] == 0
    days = next(s for s in out["sources"] if s["key"] == "lisicos/WLIS_WQ_SFC")["days"]
    nov16 = days["2026-11-16"]
    assert (nov16["up0"], nov16["up"], nov16["filled"], nov16["n"]) == (86, 96, 10, 2)
    assert days["2026-11-01"]["restated"] == 1 and days["2026-11-02"].get("restated") is None
    assert days["2026-11-21"]["n"] == 1 and days["2026-11-21"]["up"] == 96  # only the second copy holds it
    assert not any("polls" in x for x in days.values())  # copies are not polls
    assert "hk" not in nov16 and "h" not in nov16
    again = reliability.fold(files, all_sources(), datetime(2026, 12, 7, 15, tzinfo=UTC), reliability.Files(str(snaps)))
    assert again["snapshots_folded"] == 0  # each copy once
    assert files.read_json("fold.json")["snapshots_all"] == [f"download_time={first:%Y%m%d-%H%M%S}", f"download_time={second:%Y%m%d-%H%M%S}"]


def test_snapshot_and_fetch_hashes_are_not_compared():
    st = reliability.new_state()
    a, b = D0, D0 + timedelta(days=10)
    snap = long_entry(frame(a, 960), a, b, b + timedelta(hours=8))
    snap["job"] = "snapshot"
    reliability.apply(st, snap, 900)
    vals = np.arange(960, dtype=float)
    vals[0] = 99.0  # the same count with a different hash, from a fetch
    reliability.apply(st, long_entry(frame(a, 960, values=vals), a, b, b + timedelta(days=1, hours=8)), 900)
    x = st["days"]["2026-12-01"]
    assert x["n"] == 2 and "restated" not in x and x["hk"] == "f"
    reliability.apply(st, long_entry(frame(a, 960), a, b, b + timedelta(days=2, hours=8)), 900)
    assert st["days"]["2026-12-01"]["restated"] == 1  # fetch against fetch is compared


def test_snapshots_reach_before_began(tmp_path):
    store, snaps = tmp_path / "ledger", tmp_path / "snaps"
    store.mkdir()
    s = next(x for x in all_sources() if x.key == "lisicos/WLIS_WQ_SFC")
    first = datetime.combine(s.began, datetime.min.time(), UTC) - timedelta(days=40)  # the record starts 40 days early
    save_snapshot(snaps, first + timedelta(days=60, hours=9), frame(first, 96 * 60))
    out = reliability.fold(reliability.Files(str(store)), all_sources(), first + timedelta(days=62), reliability.Files(str(snaps)))
    days = next(x for x in out["sources"] if x["key"] == s.key)["days"]
    early = (s.began - timedelta(days=30)).isoformat()
    assert days[early]["up"] == 96 and days[early]["n"] == 1 and "polls" not in days[early]
    assert min(days) == first.date().isoformat()


def test_snapshot_folded_from_began_is_folded_again_before_it(tmp_path):
    store, snaps = tmp_path / "ledger", tmp_path / "snaps"
    store.mkdir()
    s = next(x for x in all_sources() if x.key == "lisicos/WLIS_WQ_SFC")
    first = datetime.combine(s.began, datetime.min.time(), UTC) - timedelta(days=20)
    stamp = first + timedelta(days=40, hours=9)
    save_snapshot(snaps, stamp, frame(first, 96 * 40))
    files = reliability.Files(str(store))
    after = (s.began + timedelta(days=5)).isoformat()
    st = reliability.new_state()
    st["days"][after] = {"up0": 96, "up": 96, "n": 1, "hk": "s"}  # what the earlier fold (from began) left
    files.write_json(reliability.state_name(s.src, s.ds), st)
    folder = f"download_time={stamp:%Y%m%d-%H%M%S}"
    files.write_json("fold.json", {"done": [], "snapshots": [folder]})
    out = reliability.fold(files, all_sources(), first + timedelta(days=42), reliability.Files(str(snaps)))
    days = next(x for x in out["sources"] if x["key"] == s.key)["days"]
    assert days[after]["n"] == 1  # not counted twice
    before = (s.began - timedelta(days=10)).isoformat()
    assert days[before]["up"] == 96 and days[before]["n"] == 1
    assert files.read_json("fold.json")["snapshots"] == [] and files.read_json("fold.json")["snapshots_all"] == [folder]


def test_late_records_are_judged_per_depth_bin():
    """A poll of one bin moves only that bin's newest record: the other bins' hours, polled later, are not late."""
    st = reliability.new_state()
    polled_before(st)

    def bins(keys, n):
        f = frame(D0, n, step_min=60)
        return pd.concat([f.assign(depth=float(k)) for k in keys], ignore_index=True)

    reliability.apply(st, short_entry(bins([2], 4), D0, D0 + timedelta(hours=4), D0 + timedelta(hours=4, minutes=10)), 3600)
    reliability.apply(st, short_entry(bins([1, 2], 4), D0, D0 + timedelta(hours=4), D0 + timedelta(hours=6, minutes=10)), 3600)
    reliability.summarize_records(st, D0 + timedelta(days=1, hours=1))
    x = st["days"]["2026-12-01"]
    assert x["rt"] == 8 and x["late"] == 0
