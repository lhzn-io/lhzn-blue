from datetime import date, datetime, timedelta, timezone

import numpy as np
import pandas as pd

from lhzn_blue_jobs import ledger, reliability, upstream
from lhzn_blue_jobs.sources_registry import Source, all_sources

UTC = timezone.utc
NOW = datetime(2026, 12, 9, 14, 30, tzinfo=UTC)


def src(first="2026-08-03", **up) -> Source:
    cfg = {"method": "erddap_times", "server": "https://example.org/erddap", "dataset": "X01_met", "first": first, **up}
    return Source("ndbc", "44999", "Test buoy", "nes", "Buoys", "obs", 600, date(2026, 12, 8), cfg["method"],
                  42.0, -70.0, {"upstream": cfg})


def csv_times(a: datetime, b: datetime, step_min=10, drop=()) -> str:
    t = pd.date_range(a, b, freq=f"{step_min}min", inclusive="left", tz="UTC")
    t = [x for x in t if x.strftime("%Y-%m-%d") not in drop]
    return "time\nUTC\n" + "".join(x.strftime("%Y-%m-%dT%H:%M:%SZ") + "\n" for x in t)


class FakeServer:
    """Answers time-only tabledap queries for a 10-minute series, with chosen days missing; counts requests."""

    def __init__(self, drop=()):
        self.urls, self.drop = [], set(drop)

    def get(self, server, url):
        self.urls.append(url)
        q = url.split("?", 1)[1]
        a = pd.Timestamp(q.split("time%3E=")[1].split("&")[0])
        b = pd.Timestamp(q.split("time%3C")[1].split("&")[0])
        return csv_times(a, b, drop=self.drop)


def fake_clients(monkeypatch, server):
    def get(self, srv, url):
        if not self.budget.ok():
            raise upstream.BudgetSpent(url)
        self.budget.spend()
        self.requests += 1
        return server.get(srv, url)

    monkeypatch.setattr(upstream.Clients, "get", get)


# --- registry


def test_shelf_sources_keyed_as_the_ledger_polls_them():
    shelf = [s for s in all_sources() if s.region == "nes" and not s.group.startswith("Current meters")]  # shelf_currents: test_shelf_currents.py
    buoys = [s for s in shelf if s.src == "ndbc"]
    fleet = [s for s in shelf if s.src == "ondeckdata"]
    assert len(buoys) == 21 and len(fleet) == 5
    by = {s.ds: s for s in buoys}
    assert by["44030"].extra["upstream"]["dataset"] == "B01_met" and by["44030"].audit == "erddap_times"
    assert by["44098"].extra["upstream"]["station"] == "160" and by["44098"].audit == "cdip_times"
    assert by["44013"].extra["upstream"]["dataset"] == "cwwcNDBCMet" and by["44013"].extra["upstream"]["recent"] == "ndbc"
    assert by["44013"].expected_per_day == 144
    assert {s.ds for s in fleet} == {"fishbot_realtime", "fixed_gear_oceanography", "demersal_gliders_aggregated",
                                     "mobile_gear_oceanography", "shelf_fleet_profiles_1m_binned"}
    assert all(s.cadence_s is None and s.extra["upstream"]["count"] == "temperature" for s in fleet)
    assert all(s.began == date(2026, 12, 8) for s in shelf)


def test_expected_follows_the_cadence_in_force():
    s = src(first="2019-01-01")
    s.extra["cadences"] = [["2019-01-01", 3600], ["2020-01-29", 600]]
    assert s.expected_on("2019-06-01") == 24 and s.expected_on("2020-01-29") == 144 and s.expected_on("2018-01-01") == 24


# --- parsing and windows


def test_rows_without_values_are_not_records():
    text = "time,WSPD,WTMP\nUTC,m s-1,degree_C\n2026-12-01T00:00:00Z,5.0,NaN\n2026-12-01T00:10:00Z,NaN,NaN\n2026-12-01T00:20:00Z,NaN,9.1\n"
    times, days = upstream.parse_erddap(text, {"columns": ["WSPD", "WTMP"]})
    assert days is None and len(times) == 2


def test_server_counts_per_day():
    text = "time,temperature\nUTC,count\n2026-11-01T00:00:00Z,103\n2026-11-02T00:00:00Z,0\n"
    times, days = upstream.parse_erddap(text, {"count": "temperature"})
    assert days == {"2026-11-01": 103} and not len(times)


def test_opendap_ascii_times():
    text = "Dataset {\n    Int32 waveTime[waveTime = 3];\n} x;\n---------------------------------------------\nwaveTime[3]\n1755619200, 1755621000, 1755622800\n"
    assert upstream.opendap_ints(text).tolist() == [1755619200, 1755621000, 1755622800]


def test_spans_join_months_within_a_year():
    ms = ["2024-11", "2024-12", "2025-01", "2025-02", "2025-04"]
    assert upstream._spans(ms, date(2026, 12, 9)) == [(date(2024, 11, 1), date(2025, 1, 1)), (date(2025, 1, 1), date(2025, 3, 1)),
                                                      (date(2025, 4, 1), date(2025, 5, 1))]


# --- refresh


def test_first_pass_then_recent_and_one_rotating_month(tmp_path, monkeypatch):
    files = reliability.Files(str(tmp_path))
    server = FakeServer(drop={"2026-08-10"})
    fake_clients(monkeypatch, server)
    s = src()
    upstream.refresh(files, [s], NOW)
    # Recent: Oct to Dec in one request; first pass: Aug and Sep in one request (same year).
    assert len(server.urls) == 2
    idx = files.read_json(upstream.index_name(s))["months"]
    assert sorted(idx) == ["2026-08", "2026-09", "2026-10", "2026-11", "2026-12"]
    aug = files.read_json(upstream.month_name(s, "2026-08"))
    assert aug["days"]["2026-08-03"] == 144 and aug["days"]["2026-08-10"] == 0 and "2026-08-02" not in aug["days"]
    assert aug["modal_s"] == 600 and aug["win"] == ["2026-08-03", "2026-09-01"]
    dec = files.read_json(upstream.month_name(s, "2026-12"))
    assert max(dec["days"]) == "2026-12-08"  # today has not ended
    # The next night: the recent months again, and the month fetched longest ago.
    server.urls.clear()
    upstream.refresh(files, [s], NOW + timedelta(days=1))
    assert len(server.urls) == 2 and "2026-08-01T00:00:00Z" in server.urls[1]


def test_budget_stops_and_the_first_pass_resumes(tmp_path, monkeypatch):
    files = reliability.Files(str(tmp_path))
    server = FakeServer()
    fake_clients(monkeypatch, server)
    s = src(first="2023-01-05")
    upstream.refresh(files, [s], NOW, upstream.Budget(requests=2))
    assert len(server.urls) == 2  # recent, then 2023
    held = files.read_json(upstream.index_name(s))["months"]
    assert "2023-01" in held and "2024-01" not in held
    upstream.refresh(files, [s], NOW + timedelta(hours=1))
    held = files.read_json(upstream.index_name(s))["months"]
    assert {"2024-06", "2025-12", "2026-07"} <= set(held)


def test_ndbc_file_counts_its_own_days(tmp_path, monkeypatch):
    files = reliability.Files(str(tmp_path))
    calls = []

    def get(self, srv, url):
        self.budget.spend()
        self.requests += 1
        calls.append(url)
        if url.startswith(upstream.NDBC):  # 10-minute rows from Nov 20 (partial day) on
            t = pd.date_range("2026-11-20T12:00", "2026-12-09T14:00", freq="10min", tz="UTC")
            return "#YY  MM DD hh mm WSPD\n#yr  mo dy hr mn m/s\n" + "".join(f"{x:%Y %m %d %H %M} 5.0\n" for x in t)
        a = pd.Timestamp(url.split("time%3E=")[1].split("&")[0])
        b = pd.Timestamp(url.split("time%3C")[1].split("&")[0])
        t = pd.date_range(a, b, freq="20min", inclusive="left", tz="UTC")  # the mirror is thinner
        return "time,WSPD\nUTC,m s-1\n" + "".join(f"{x:%Y-%m-%dT%H:%M:%SZ},5.0\n" for x in t)

    monkeypatch.setattr(upstream.Clients, "get", get)
    import insitukit.ndbc as kit_ndbc

    def parse(text):
        rows = [ln.split() for ln in text.splitlines() if not ln.startswith("#")]
        return pd.DataFrame({"time": pd.to_datetime([f"{r[0]}-{r[1]}-{r[2]}T{r[3]}:{r[4]}" for r in rows], utc=True),
                             "WSPD": [float(r[5]) for r in rows]})

    monkeypatch.setattr(kit_ndbc, "parse", parse)
    s = src(first="2026-12-01", columns=["WSPD"], recent="ndbc")
    upstream.refresh(files, [s], NOW)
    nov_dec = files.read_json(upstream.month_name(s, "2026-12"))
    assert nov_dec["days"]["2026-12-01"] == 144  # NDBC's file, not the mirror's 72
    assert set(nov_dec["via"]) == {s.extra["upstream"]["server"], upstream.NDBC}


# --- fold


def test_fold_reads_months_once_and_marks_fills(tmp_path, monkeypatch):
    monkeypatch.setenv(ledger.ENV, str(tmp_path))
    files = reliability.Files(str(tmp_path))
    server = FakeServer(drop={"2026-08-10"})
    fake_clients(monkeypatch, server)
    s = src()
    upstream.refresh(files, [s], NOW)
    out = reliability.fold(files, [s], NOW)
    days = out["sources"][0]["days"]
    assert days["2026-08-03"] == {"up": 144} and days["2026-08-10"] == {"up": 0}  # compact before began
    assert out["upstream_months_folded"] == 5
    assert reliability.fold(files, [s], NOW + timedelta(minutes=5))["upstream_months_folded"] == 0
    # The day is published late; the rotation re-reads August.
    server.drop = set()
    upstream.refresh(files, [s], NOW + timedelta(days=1))
    days = reliability.fold(files, [s], NOW + timedelta(days=1, minutes=5))["sources"][0]["days"]
    assert days["2026-08-10"]["filled"] == 144 and days["2026-08-10"]["n"] == 2 and days["2026-08-10"]["up0"] == 0


def test_our_long_polls_count_receipt_not_the_archive():
    st = reliability.new_state()
    a, b = datetime(2026, 11, 24, tzinfo=UTC), datetime(2026, 12, 8, 12, tzinfo=UTC)
    t = pd.date_range(a, b, freq="60min", inclusive="left", tz="UTC")
    e = {"src": "ondeckdata", "ds": "fishbot_realtime", "job": "region-wind", "t": ledger._iso(b), "win": [ledger._iso(a), ledger._iso(b)]}
    e.update(ledger.describe(pd.DataFrame({"time": t, "temperature": np.ones(len(t))}), key_col=None, window=(a, b)))
    reliability.apply(st, e, None, "2026-11-25", counted_upstream=True)
    x = st["days"]["2026-11-30"]
    assert x["rt"] == 24 and "up" not in x
    up = {"src": "ondeckdata", "ds": "fishbot_realtime", "job": "upstream", "t": ledger._iso(b),
          "win": ["2026-11-01T00:00:00Z", "2026-12-08T00:00:00Z"], "days": {"2026-11-30": 30}, "dh": {}}
    reliability.apply(st, up, None, "", counted_upstream=True)
    assert st["days"]["2026-11-30"]["up"] == 30 and st["days"]["2026-11-29"]["up"] == 0
    assert st["days"]["2026-12-08"].get("polls") == 1 and "polls" not in st["days"]["2026-11-30"]


def test_new_series_reads_polls_folded_before_it_was_registered(tmp_path, monkeypatch):
    monkeypatch.setenv(ledger.ENV, str(tmp_path))
    now = datetime(2026, 12, 8, 20, tzinfo=UTC)
    monkeypatch.setattr(ledger, "_now", lambda: now - timedelta(hours=6))
    ledger.start("region-live")
    a = now - timedelta(hours=8)
    t = pd.date_range(a, now - timedelta(hours=6), freq="10min", tz="UTC")
    with ledger.poll("ndbc", "44999", a, now - timedelta(hours=6)) as p:
        p.received(pd.DataFrame({"time": t, "WSPD": np.ones(len(t))}), key_col=None)
    ledger.flush()
    files = reliability.Files(str(tmp_path))
    lis = next(x for x in all_sources() if x.key == "lisicos/WLIS_WQ_SFC")
    reliability.fold(files, [lis], now)  # before the buoy was registered: its object is marked folded
    s = src()
    out = reliability.fold(files, [lis, s], now + timedelta(hours=1))
    buoy = next(x for x in out["sources"] if x["key"] == s.key)
    assert buoy["days"]["2026-12-08"]["polls"] == 1
    again = reliability.fold(files, [lis, s], now + timedelta(hours=2))
    assert next(x for x in again["sources"] if x["key"] == s.key)["days"]["2026-12-08"]["polls"] == 1  # once only


# --- refetch by hand


def test_refetch_counts_chosen_months_again_and_the_fold_sees_the_fill(tmp_path, monkeypatch):
    monkeypatch.setenv(ledger.ENV, str(tmp_path))
    files = reliability.Files(str(tmp_path))
    server = FakeServer(drop={"2026-08-10"})
    fake_clients(monkeypatch, server)
    s = src()
    upstream.refresh(files, [s], NOW)
    reliability.fold(files, [s], NOW)
    server.drop, server.urls = set(), []
    later = NOW + timedelta(hours=2)
    assert upstream.refetch(files, [s], later, ["ndbc/44999"], "2026-08", "2026-08") == []
    assert len(server.urls) == 1 and "2026-08-01T00:00:00Z" in server.urls[0] and "2026-09-01T00:00:00Z" in server.urls[0]
    assert files.read_json(upstream.month_name(s, "2026-08"))["days"]["2026-08-10"] == 144
    idx = files.read_json(upstream.index_name(s))["months"]
    assert idx["2026-08"] == later.strftime("%Y-%m-%dT%H:%M:%SZ") and idx["2026-09"] < idx["2026-08"]
    days = reliability.fold(files, [s], later + timedelta(minutes=5))["sources"][0]["days"]
    assert days["2026-08-10"]["filled"] == 144


def test_refetch_keeps_to_the_record_and_the_patterns(tmp_path, monkeypatch):
    files = reliability.Files(str(tmp_path))
    server = FakeServer()
    fake_clients(monkeypatch, server)
    s = src()  # first record 2026-08-03
    assert upstream.refetch_months(s, "2026-01", "2026-09", NOW.date()) == ["2026-08", "2026-09"]
    assert upstream.refetch_months(s, "2027-01", "2027-02", NOW.date()) == []
    upstream.refetch(files, [s], NOW, ["coops/*"], "2026-08", "2026-12")
    assert server.urls == []  # no series matches
    upstream.refetch(files, [s], NOW, ["ndbc/*"], "2026-01", "2026-09")
    assert len(server.urls) == 1  # August and September in one request (same year), nothing before the record
    assert sorted(files.read_json(upstream.index_name(s))["months"]) == ["2026-08", "2026-09"]


def test_refetch_stops_at_the_budget_and_keeps_what_it_wrote(tmp_path, monkeypatch):
    files = reliability.Files(str(tmp_path))
    server = FakeServer()
    fake_clients(monkeypatch, server)
    a, b = src(), Source("ndbc", "44998", "Second buoy", "nes", "Buoys", "obs", 600, date(2026, 12, 8), "erddap_times",
                         42.0, -70.0, {"upstream": dict(src().extra["upstream"], dataset="X02_met")})
    upstream.refetch(files, [a, b], NOW, ["ndbc/*"], "2026-08", "2026-12", upstream.Budget(requests=1))
    assert len(server.urls) == 1
    assert files.read_json(upstream.index_name(a))["months"] and not files.read_json(upstream.index_name(b))


def test_reliability_run_refetch_skips_the_nightly_audit(tmp_path, monkeypatch):
    monkeypatch.setenv(ledger.ENV, str(tmp_path))
    calls = []
    monkeypatch.setattr(reliability, "audit", lambda *a, **k: calls.append("audit") or [])
    monkeypatch.setattr(upstream, "refresh", lambda *a, **k: calls.append("refresh") or [])
    monkeypatch.setattr(upstream, "refetch", lambda files, sources, now, pats, a, b: calls.append(("refetch", tuple(pats), a, b)) or [])
    monkeypatch.setattr(reliability, "fold", lambda *a, **k: calls.append("fold") or {})
    reliability.run(NOW, refetch=(["ndbc/44*"], "2026-08", "2026-09"))
    assert calls == [("refetch", ("ndbc/44*",), "2026-08", "2026-09"), "fold"]
