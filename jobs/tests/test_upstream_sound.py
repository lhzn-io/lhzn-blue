"""The Sound's CO-OPS, USGS and IEM series counted on the provider's archive by month (upstream.py value methods)."""

from datetime import date, datetime, timedelta, timezone

import numpy as np
import pandas as pd
import pytest

from lhzn_blue_jobs import asos, reliability, rivers, upstream
from lhzn_blue_jobs.sources_registry import Source, all_sources

UTC = timezone.utc
NOW = datetime(2026, 12, 9, 14, 30, tzinfo=UTC)


@pytest.fixture(autouse=True)
def no_pause(monkeypatch):
    monkeypatch.setattr(upstream, "PACE_S", 0.0)
    monkeypatch.setattr(upstream, "SERVER_PACE_S", {})
    monkeypatch.setattr(asos, "SPACING_S", 0.0)


def coops_src(first="2026-09-01") -> Source:
    up = {"method": "coops_months", "first": first, "station": "8467150", "product": "water_level"}
    return Source("coops", "8467150/water_level", "Bridgeport, water level", "lis", "Shore stations", "obs", 360,
                  date(2026, 10, 9), "coops_months", 41.2, -73.2, {"station": "8467150", "product": "water_level", "upstream": up})


def iem_src(first="2026-11-01") -> Source:
    up = {"method": "iem_months", "first": first, "iem_id": "BDR"}
    return Source("iem-asos", "BDR", "Sikorsky Airport, weather", "lis", "Airports", "obs", 3600, date(2026, 10, 18),
                  "iem_months", 41.2, -73.1, {"iem_id": "BDR", "upstream": up})


class FakeCoops:
    """coops.fetch for a 6-minute series: chosen times missing, chosen times with another value; logs each window."""

    def __init__(self, drop=(), bump=()):
        self.calls, self.drop, self.bump = [], set(drop), set(bump)

    def fetch(self, product, station, start, end, datum="MLLW", **kw):
        self.calls.append((start, end))
        t = pd.date_range(start, end, freq="6min", inclusive="left", tz="UTC")
        t = t[~t.isin(pd.DatetimeIndex(list(self.drop), tz="UTC"))] if self.drop else t
        v = np.where(t.isin(pd.DatetimeIndex(list(self.bump), tz="UTC")), 2.0, 1.0) if self.bump else np.ones(len(t))
        return pd.DataFrame({"time": t, product: v})


def fake_coops(monkeypatch, **kw) -> FakeCoops:
    from insitukit import coops

    f = FakeCoops(**kw)
    monkeypatch.setattr(coops, "fetch", f.fetch)
    return f


# --- registry


def test_sound_series_counted_by_month_from_their_first_record():
    lis = {s.key: s for s in all_sources() if s.region == "lis"}
    for key in ("coops/8467150/water_level", "coops/nl0101/currents", "usgs/01184000/63680", "iem-asos/HVN"):
        up = lis[key].extra["upstream"]
        assert lis[key].audit == up["method"] and up["method"] in upstream.VALUE_METHODS
        assert date.fromisoformat(up["first"]) < lis[key].began
    assert lis["coops/nl0101/currents"].extra["upstream"]["product"] == "currents"
    assert lis["usgs/01184000/63680"].extra["upstream"]["parameter"] == "63680"
    assert lis["iem-asos/BDR"].extra["upstream"]["iem_id"] == "BDR"
    # The Piscataqua's series stay on the nightly 75-day audit.
    pisc = [s for s in all_sources() if s.region == "pisc" and s.src in ("coops", "usgs", "iem-asos")]
    assert pisc and all(s.audit in ("coops", "usgs", "iem") and "upstream" not in s.extra for s in pisc)


# --- fetchers


def test_coops_counts_records_per_day_in_31_day_requests(monkeypatch):
    f = fake_coops(monkeypatch, drop=[pd.Timestamp("2026-10-03T12:00Z")])
    cl = upstream.Clients()
    c = upstream.fetch_coops(cl, coops_src().extra["upstream"], date(2026, 10, 1), date(2026, 12, 1))
    assert [(a.date(), b.date()) for a, b in f.calls] == [(date(2026, 10, 1), date(2026, 11, 1)),
                                                          (date(2026, 11, 1), date(2026, 12, 1))]
    assert cl.requests == 2
    doc = upstream.month_doc(coops_src(), "2026-10", [c], "2026-12-09T14:30:00Z", None)
    assert doc["days"]["2026-10-02"] == 240 and doc["days"]["2026-10-03"] == 239
    assert doc["modal_s"] == 360 and len(doc["days"]) == 31


def test_coops_day_hash_follows_values(monkeypatch):
    up = coops_src().extra["upstream"]
    fake_coops(monkeypatch)
    a = upstream.fetch_coops(upstream.Clients(), up, date(2026, 10, 1), date(2026, 10, 3))
    fake_coops(monkeypatch, bump=[pd.Timestamp("2026-10-02T06:00Z")])
    b = upstream.fetch_coops(upstream.Clients(), up, date(2026, 10, 1), date(2026, 10, 3))
    assert a.dh["2026-10-01"] == b.dh["2026-10-01"]
    assert a.dh["2026-10-02"] != b.dh["2026-10-02"]


def test_usgs_counts_values_in_31_day_requests(monkeypatch):
    calls = []

    def cont(usgs_id, parameter, start, end, chunk_days=30):
        calls.append((start, end, chunk_days))
        t = pd.date_range(start, end, freq="15min", inclusive="left", tz="UTC")
        t = t[t != pd.Timestamp("2026-09-05T00:00Z")]
        return pd.Series(np.ones(len(t)), index=t)

    monkeypatch.setattr(rivers, "_continuous", cont)
    up = {"method": "usgs_months", "first": "1990-10-01", "usgs_id": "01184000", "parameter": "00060"}
    c = upstream.fetch_usgs(upstream.Clients(), up, date(2026, 9, 1), date(2026, 10, 1))
    assert len(calls) == 1 and calls[0][2] == upstream.PIECE_DAYS
    days = pd.Series(1, index=pd.to_datetime(c.times, unit="s", utc=True).strftime("%Y-%m-%d")).groupby(level=0).size()
    assert days["2026-09-04"] == 96 and days["2026-09-05"] == 95


def iem_reports(a: datetime, b: datetime, skip_hours=()) -> pd.DataFrame:
    """Routine reports at :52 each hour from a to b, one hour skipped, plus a correction at :58 in one hour; times as
    asos._fetch gives them (shifted REPORT_SHIFT)."""
    rows = []
    t = a.replace(minute=52)
    while t < b:
        if t.hour not in skip_hours:
            rows.append((t, 10.0))
        if t.hour == 5:
            rows.append((t + timedelta(minutes=6), 11.0))
        t += timedelta(hours=1)
    df = pd.DataFrame({"time": pd.to_datetime([r[0] for r in rows], utc=True) + asos.REPORT_SHIFT,
                       "air_c": [r[1] for r in rows]})
    for c in asos.FETCH_VALUES[1:]:
        df[c] = np.nan
    return df


def test_iem_counts_hours_with_a_routine_report(monkeypatch):
    seen = {}

    def fake(iem_id, start, end, report_types=("3", "4")):
        seen.update(start=start, end=end, types=report_types)
        return iem_reports(start, end + timedelta(hours=1), skip_hours=(14,))

    monkeypatch.setattr(asos, "_fetch", fake)
    cl = upstream.Clients()
    c = upstream.fetch_iem(cl, iem_src().extra["upstream"], date(2026, 11, 1), date(2026, 11, 3))
    assert cl.requests == 1 and seen["types"] == ("3",)
    assert seen["start"] == datetime(2026, 10, 31, 23, tzinfo=UTC)  # the report at 23:52 is the first hour's
    doc = upstream.month_doc(iem_src(), "2026-11", [c], "2026-12-09T14:30:00Z", None)
    # Hour 15 has no routine report (the one at 14:52 was skipped); the correction in hour 6 adds nothing.
    assert doc["days"]["2026-11-01"] == 23 and doc["days"]["2026-11-02"] == 23
    assert doc["modal_s"] == 3600


def test_asos_fetch_asks_for_the_report_types_given(monkeypatch):
    got = {}

    class Resp:
        text = "station,valid,tmpf,sknt,gust,drct,mslp,alti\n"

        def raise_for_status(self):
            pass

    def get(url, params=None, **kw):
        got["types"] = [v for k, v in params if k == "report_type"]
        return Resp()

    monkeypatch.setattr(asos.requests, "get", get)
    asos._fetch("BDR", datetime(2026, 11, 1, tzinfo=UTC), datetime(2026, 11, 2, tzinfo=UTC), report_types=("3",))
    assert got["types"] == ["3"]
    asos._fetch("BDR", datetime(2026, 11, 1, tzinfo=UTC), datetime(2026, 11, 2, tzinfo=UTC))
    assert got["types"] == ["3", "4"]


# --- a night


def test_first_pass_by_month_then_recent_and_one_rotating_month(tmp_path, monkeypatch):
    files = reliability.Files(str(tmp_path))
    f = fake_coops(monkeypatch)
    s = coops_src(first="2026-06-15")
    upstream.refresh(files, [s], NOW)
    idx = files.read_json(upstream.index_name(s))["months"]
    assert sorted(idx) == ["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"]
    june = files.read_json(upstream.month_name(s, "2026-06"))
    assert min(june["days"]) == "2026-06-15" and june["days"]["2026-06-15"] == 240
    assert files.read_json(upstream.month_name(s, "2026-12"))["days"] == {f"2026-12-0{d}": 240 for d in range(1, 9)}
    # One request per past month (the first pass), and the recent span (Oct 1 to today) in 31-day pieces.
    past = [c for c in f.calls if c[0] < datetime(2026, 10, 1, tzinfo=UTC)]
    assert len(past) == 4 and len(f.calls) == 4 + 3
    f.calls.clear()
    upstream.refresh(files, [s], NOW + timedelta(days=1))
    assert len(f.calls) == 3 + 1  # the recent span, and one month fetched longest ago


def test_fold_drops_the_earlier_audit_counts_once(tmp_path, monkeypatch):
    files = reliability.Files(str(tmp_path))
    s = iem_src(first="2026-11-01")
    # The nightly audit counted every report (routine and special) before the series moved to month counts.
    st = reliability.new_state()
    st["days"]["2026-11-20"] = {"up0": 31, "h0": "aa", "up": 31, "h": "aa", "hk": "f", "n": 2, "polls": 3}
    files.write_json(reliability.state_name(s.src, s.ds), st)
    monkeypatch.setattr(asos, "_fetch", lambda iem_id, a, b, report_types=("3", "4"): iem_reports(a, b + timedelta(hours=1)))
    upstream.refresh(files, [s], NOW)
    days = reliability.fold(files, [s], NOW)["sources"][0]["days"]
    x = days["2026-11-20"]
    assert x["up"] == 24 and x["up0"] == 24 and "lost" not in x and x["polls"] == 3
    # A later month count compares with the first one as usual.
    monkeypatch.setattr(asos, "_fetch", lambda iem_id, a, b, report_types=("3", "4"):
                        iem_reports(a, b + timedelta(hours=1), skip_hours=(3,)))
    upstream.refresh(files, [s], NOW + timedelta(days=1))
    x = reliability.fold(files, [s], NOW + timedelta(days=1, minutes=5))["sources"][0]["days"]["2026-12-01"]
    assert x["up"] == 23 and x["lost"] == 1


def test_fold_keeps_audit_findings_where_the_count_agrees(tmp_path, monkeypatch):
    files = reliability.Files(str(tmp_path))
    s = coops_src(first="2026-11-01")
    st = reliability.new_state()
    st["days"]["2026-11-13"] = {"up0": 239, "h0": "aa", "up": 240, "h": "bb", "hk": "f", "n": 2, "filled": 1,
                                "t_fill": "2026-12-07T14:00:00Z"}
    st["days"]["2026-11-14"] = {"up0": 240, "h0": "cc", "up": 240, "h": "cc", "hk": "f", "n": 2}
    files.write_json(reliability.state_name(s.src, s.ds), st)
    fake_coops(monkeypatch, drop=[pd.Timestamp("2026-11-14T00:00Z")])
    upstream.refresh(files, [s], NOW)
    days = reliability.fold(files, [s], NOW)["sources"][0]["days"]
    assert days["2026-11-13"]["filled"] == 1 and days["2026-11-13"]["n"] == 3  # same count: the fill stays
    assert days["2026-11-14"]["up"] == 239 and days["2026-11-14"]["n"] == 1 and "lost" not in days["2026-11-14"]


def test_airport_receipts_count_hours():
    st = reliability.new_state()
    st["days"]["2026-12-01"] = {"polls": 1}
    t0 = int(datetime(2026, 12, 2, tzinfo=UTC).timestamp())
    for i, dt in enumerate([600, 1800, 4200, 7800]):  # two reports in hour 0 (a special), then hours 1 and 2
        st["rec"][f"{t0 + dt}|"] = [t0 + dt + 300, f"h{i}", 0, 0]
    a = {k: dict(v) for k, v in st["days"].items()}
    reliability.summarize_records(st, NOW, hourly=True)
    assert st["days"]["2026-12-02"]["rt"] == 3
    st2 = reliability.new_state()
    st2["days"] = a
    st2["rec"] = {k: list(v) for k, v in st["rec"].items()}
    reliability.summarize_records(st2, NOW)
    assert st2["days"]["2026-12-02"]["rt"] == 4


def test_usgs_times_with_fractional_seconds(monkeypatch):
    """USGS serves a few times with microseconds (Quinnipiac, 2017-03-14); one must not fail the month."""
    df = pd.DataFrame({"time": ["2017-03-14 13:30:00+00:00", "2017-03-14 13:36:39.453857+00:00",
                                "2017-03-14 13:45:00+00:00"], "value": ["5", "6", "7"]})
    monkeypatch.setattr(rivers, "_get", lambda *a, **k: None)
    monkeypatch.setattr(rivers, "_csv", lambda text: df)
    s = rivers._continuous("01196500", "00060", datetime(2017, 3, 14, tzinfo=timezone.utc),
                           datetime(2017, 3, 15, tzinfo=timezone.utc))
    assert list(s.to_numpy()) == [5, 6, 7]
