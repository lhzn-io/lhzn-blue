"""Model and satellite archives counted by upstream.py: s3_cycles, grid_times, listing."""

from datetime import date, datetime, timedelta, timezone

import numpy as np
import pandas as pd

from lhzn_blue_jobs import reliability, upstream
from lhzn_blue_jobs.sources_registry import Source, all_sources, archives

UTC = timezone.utc
NOW = datetime(2026, 12, 9, 14, 30, tzinfo=UTC)


def ep(s: str) -> int:
    return int(pd.Timestamp(s, tz="UTC").timestamp())


def arch(cadence=3600, **up) -> Source:
    return Source("test-model", "archive", "Test archive", "lis", "Model archives", "model", cadence, date(2026, 12, 8),
                  up["method"], extra={"upstream": up})


def fake(monkeypatch, answer):
    urls = []

    def get(self, srv, url):
        if not self.budget.ok():
            raise upstream.BudgetSpent(url)
        self.budget.spend()
        self.requests += 1
        urls.append(url)
        return answer(url)

    monkeypatch.setattr(upstream.Clients, "get", get)
    return urls


# --- registry


def test_archives_registered_with_their_methods():
    arcs = archives()
    keys = {s.key for s in arcs}
    assert {"noaa-hrrr/aws-archive", "noaa-gfs/aws-archive", "eccc-hrdps/datamart", "nws-nwps/nomads-okx",
            "necofs/gom7-archive", "necofs/hindcast", "doppio/realtime", "doppio/reanalysis", "hfradar/usegc-1km",
            "podaac/mur-archive", "coastwatch/chl-archive", "coastwatch/kd490-archive"} == keys
    assert all(s.audit in upstream.ARCHIVE_METHODS and s.extra["upstream"]["first"] for s in arcs)
    assert arcs[-1].key == "noaa-gfs/aws-archive"  # one request a day on its first pass: last in the run
    # No poll of ours carries these keys; the poll rows stay as they were.
    polled = {s.key for s in all_sources() if s.audit == "none"}
    assert not keys & polled and "noaa-hrrr/points" in polled
    assert {s.key: s.expected_per_day for s in arcs}["noaa-hrrr/aws-archive"] == 24


# --- names and times


def test_named_times_cycles_days_and_month_files():
    hrrr = ["hrrr.20150101/conus/hrrr.t00z", "hrrr.20150101/conus/hrrr.t23z", "hrrr.20150101/alaska/hrrr.t00z"]
    t = upstream.named_times(hrrr, r"^hrrr\.(?P<d>\d{8})/conus/hrrr\.t(?P<h>\d{2})z$")
    assert t.tolist() == [ep("2015-01-01"), ep("2015-01-01T23:00")]
    # A day file named for the day after the one it holds.
    t = upstream.named_times(["NECOFS_GOM7_2025_01_01.nc", "NECOFS_GOM7_2025_01_01.nc", "catalog.xml"],
                             r"^NECOFS_GOM7_(?P<d>\d{4}_\d{2}_\d{2})\.nc$", shift_days=-1)
    assert t.tolist() == [ep("2024-12-31")]
    # Cycle folders of a day's listing.
    t = upstream.named_times(["/pub/x/", "00/", "12/"], r"^(?P<h>\d{2})/$", day=date(2026, 12, 7))
    assert t.tolist() == [ep("2026-12-07"), ep("2026-12-07T12:00")]
    # A month file counts each of its days, up to the record's last day.
    t = upstream.named_times(["gom3_197802.nc", "NECOFS_202412.nc"], r"^(?:gom3|NECOFS)_(?P<m>\d{6})\.nc$",
                             last=date(2024, 12, 30))
    assert len(t) == 28 + 30


def test_cf_units_and_opendap_floats():
    text = "Dataset {\n    Float64 time[time = 2];\n} x;\n---------------------------------------------\ntime[2]\n0.0, 25.0\n"
    vals = upstream.opendap_values(text, "time")
    assert upstream.cf_epochs(vals, "hours since 2017-11-01 00:00:00.000 UTC").tolist() == [ep("2017-11-01"), ep("2017-11-02T01:00")]
    assert upstream.cf_epochs(np.array([43509.0]), "days since 1858-11-17 00:00:00").tolist() == [ep("1978-01-01")]


# --- refresh


def s3_page(prefixes, token=None):
    body = "".join(f"<CommonPrefixes><Prefix>{p}</Prefix></CommonPrefixes>" for p in prefixes)
    nxt = f"<NextContinuationToken>{token}</NextContinuationToken>" if token else ""
    return f"<ListBucketResult><IsTruncated>{'true' if token else 'false'}</IsTruncated>{body}{nxt}</ListBucketResult>"


def test_s3_month_listing_reads_every_page(tmp_path, monkeypatch):
    files = reliability.Files(str(tmp_path))

    def answer(url):
        ym = url.split("prefix=hrrr.")[1][:6]
        days = pd.date_range(f"{ym[:4]}-{ym[4:]}-01", periods=2, freq="D")
        names = [f"hrrr.{d:%Y%m%d}/conus/hrrr.t{h:02d}z" for d in days for h in range(24)]
        if "2026-12" in f"{ym[:4]}-{ym[4:]}":
            names = names[:30]
        if "continuation-token" in url:
            return s3_page(names[24:])
        return s3_page(names[:24], token="abc")

    urls = fake(monkeypatch, answer)
    s = arch(method="s3_cycles", server="https://bucket.example", per="month", prefix="hrrr.{ym}", delimiter="z",
             pattern=r"^hrrr\.(?P<d>\d{8})/conus/hrrr\.t(?P<h>\d{2})z$", first="2026-10-01")
    upstream.refresh(files, [s], NOW)
    assert len(urls) == 6  # three months, two pages each
    oct_ = files.read_json(upstream.month_name(s, "2026-10"))
    assert oct_["days"]["2026-10-01"] == 24 and oct_["days"]["2026-10-02"] == 24 and oct_["days"]["2026-10-03"] == 0
    assert files.read_json(upstream.month_name(s, "2026-12"))["days"]["2026-12-02"] == 6


def test_per_day_listing_keeps_its_window_and_relists_the_last_days(tmp_path, monkeypatch):
    files = reliability.Files(str(tmp_path))
    urls = fake(monkeypatch, lambda url: '<a href="00/">00/</a> <a href="06/">06/</a>' if "20261205" not in url else None)
    s = arch(21600, method="listing", per="day", keep_days=4, pattern=r"^(?P<h>\d{2})/$", first="2026-11-20",
             urls=["https://dd.example/{ymd}/model/"])
    upstream.refresh(files, [s], NOW)
    assert [u.split("/")[3] for u in urls] == ["20261205", "20261206", "20261207", "20261208"]
    dec = files.read_json(upstream.month_name(s, "2026-12"))["days"]
    assert dec == {"2026-12-05": 0, "2026-12-06": 2, "2026-12-07": 2, "2026-12-08": 2}
    # The next night: the last two days (the new one among them); the dropped day keeps its count.
    urls.clear()
    upstream.refresh(files, [s], NOW + timedelta(days=1))
    assert [u.split("/")[3] for u in urls] == ["20261208", "20261209"]
    assert files.read_json(upstream.month_name(s, "2026-12"))["days"]["2026-12-05"] == 0
    assert "2026-11" not in files.read_json(upstream.index_name(s))["months"]  # before the window: never asked


def test_whole_axis_union_counts_a_day_once(tmp_path, monkeypatch):
    files = reliability.Files(str(tmp_path))

    def answer(url):
        hh = "19:37:01" if "NPP" in url else "19:34:24"
        days = pd.date_range("2026-11-01", "2026-12-08", freq="D")
        if "N21" in url:
            days = days[days != pd.Timestamp("2026-11-03")]
        if "NPP" in url or "N20" in url:
            days = days[days != pd.Timestamp("2026-11-03")]
        return "time\nUTC\n" + "".join(f"{d:%Y-%m-%d}T{hh}Z\n" for d in days)

    urls = fake(monkeypatch, answer)
    axes = [{"server": "https://cw.example/erddap", "dataset": d} for d in ("NPPchla", "N20chla", "N21chla")]
    s = arch(86400, method="grid_times", per="whole", per_day=True, first="2026-11-01", axes=axes)
    upstream.refresh(files, [s], NOW)
    assert len(urls) == 3
    nov = files.read_json(upstream.month_name(s, "2026-11"))["days"]
    assert nov["2026-11-01"] == 1 and nov["2026-11-03"] == 0 and len(nov) == 30


def test_fixed_record_read_once_then_every_28_days(tmp_path, monkeypatch):
    files = reliability.Files(str(tmp_path))
    vals = np.arange(0, 24 * 59, dtype=float)  # hourly from 2024-11-01 through 2024-12-29
    text = "ocean_time[%d]\n" % len(vals) + ", ".join(str(v) for v in vals) + "\n"
    urls = fake(monkeypatch, lambda url: text)
    s = arch(method="grid_times", per="whole", first="2024-11-01", last="2024-12-30",
             axes=[{"url": "https://tds.example/dodsC/rean", "var": "ocean_time", "units": "hours since 2024-11-01"}])
    upstream.refresh(files, [s], NOW)
    assert len(urls) == 1
    dec = files.read_json(upstream.month_name(s, "2024-12"))["days"]
    assert dec["2024-12-29"] == 24 and dec["2024-12-30"] == 0 and "2024-12-31" not in dec
    upstream.refresh(files, [s], NOW + timedelta(days=1))
    assert len(urls) == 1
    upstream.refresh(files, [s], NOW + timedelta(days=29))
    assert len(urls) == 2


def test_rolling_axis_keeps_days_the_server_dropped(tmp_path, monkeypatch):
    files = reliability.Files(str(tmp_path))
    start = {"t": ep("2026-11-20T22:00")}

    def answer(url):
        vals = np.arange(start["t"], ep("2026-12-09T14:00"), 3600)
        return "time[%d]\n" % len(vals) + ", ".join(str(v) for v in vals) + "\n"

    fake(monkeypatch, answer)
    s = arch(method="grid_times", per="whole", rolling=True, first="2026-11-15",
             axes=[{"url": "https://tds.example/dodsC/hfr", "var": "time", "units": "seconds since 1970-01-01"}])
    upstream.refresh(files, [s], NOW)
    nov = files.read_json(upstream.month_name(s, "2026-11"))["days"]
    assert "2026-11-20" not in nov and nov["2026-11-21"] == 24  # the server's first, partial day is not counted
    start["t"] = ep("2026-11-25T22:00")
    upstream.refresh(files, [s], NOW + timedelta(days=1))
    nov = files.read_json(upstream.month_name(s, "2026-11"))["days"]
    assert nov["2026-11-21"] == 24 and nov["2026-11-26"] == 24


def test_a_refused_write_is_a_fault_not_a_crash(tmp_path, monkeypatch):
    files = reliability.Files(str(tmp_path))
    fake(monkeypatch, lambda url: "time\nUTC\n2026-12-01T09:00:00Z\n")
    s = arch(86400, method="grid_times", per="whole", per_day=True, first="2026-12-01",
             axes=[{"server": "https://cw.example/erddap", "dataset": "X"}])

    def refuse(rel, doc):
        raise PermissionError(f"403 on {rel}")

    monkeypatch.setattr(files, "write_json", refuse)
    failed = upstream.refresh(files, [s], NOW)
    assert set(failed) == {"upstream test-model/archive", "upstream test-model/archive index"}


def test_month_reads_with_a_pool_match_one_at_a_time(tmp_path, monkeypatch):
    files = reliability.Files(str(tmp_path))
    vals = np.arange(0, 24 * 120, dtype=float)  # hourly over four months
    text = "ocean_time[%d]\n" % len(vals) + ", ".join(str(v) for v in vals) + "\n"
    fake(monkeypatch, lambda url: text)
    s = arch(method="grid_times", per="whole", first="2026-08-01",
             axes=[{"url": "https://tds.example/dodsC/m", "var": "ocean_time", "units": "hours since 2026-08-01"}])
    upstream.refresh(files, [s], NOW)
    one, many = reliability.new_state(), reliability.new_state()
    serial = reliability.upstream_entries(files, s, one)
    with reliability.ThreadPoolExecutor(4) as pool:
        pooled = reliability.upstream_entries(files, s, many, pool)
    assert len(serial) >= 4 and pooled == serial and many == one
    assert reliability.upstream_entries(files, s, one) == []  # read once: the next fold has nothing new


def test_a_missing_store_object_is_none_in_one_request():
    from google.api_core.exceptions import NotFound

    calls = []

    class Blob:
        def __init__(self, name):
            self.name = name

        def download_as_bytes(self):
            calls.append(self.name)
            if self.name.endswith("gone.json"):
                raise NotFound("no such object")
            return b'{"a": 1}'

    class Bucket:
        def blob(self, name):
            return Blob(name)

    files = reliability.Files("/unused")
    files.bucket, files.prefix = Bucket(), "ledger"
    assert files.read_json("upstream/x/gone.json") is None
    assert files.read_json("upstream/x/here.json") == {"a": 1}
    assert calls == ["ledger/upstream/x/gone.json", "ledger/upstream/x/here.json"]


def test_cmr_granules_count_one_day_each_by_month(tmp_path, monkeypatch):
    files = reliability.Files(str(tmp_path))
    name = "{:%Y%m%d}090000-JPL-L4_GHRSST-SSTfnd-MUR-GLOB-v02.0-fv04.1"

    def answer(url):
        a = pd.Timestamp(url.split("temporal=")[1][:10])
        b = pd.Timestamp(url.split(",")[1][:10])
        # The search returns granules that overlap the window: the day before it too (21:00 to 21:00 ranges).
        days = [d for d in pd.date_range(a - pd.Timedelta(days=1), b - pd.Timedelta(days=1)) if d != pd.Timestamp("2026-11-07")]
        rows = [f"{name.format(d)},{name.format(d)},x,y,https://archive.example/f.nc,,,,1" for d in days]
        return "\n".join(["Granule UR,Producer Granule ID,Start Time,End Time,Online Access URLs,Browse URLs,Cloud Cover,Day/Night,Size", *rows])

    urls = fake(monkeypatch, answer)
    s = arch(86400, method="cmr_granules", server="https://cmr.example", collection="C1-TEST", per="month",
             first="2026-11-01", pattern=r"^(?P<d>\d{8})090000-JPL-L4_GHRSST-SSTfnd-MUR-GLOB")
    upstream.refresh(files, [s], NOW)
    assert len(urls) == 2 and all("collection_concept_id=C1-TEST" in u and "granules.csv" in u for u in urls)
    nov = files.read_json(upstream.month_name(s, "2026-11"))["days"]
    assert len(nov) == 30 and nov["2026-11-07"] == 0 and sum(nov.values()) == 29
    assert "2026-10-31" not in nov
    dec = files.read_json(upstream.month_name(s, "2026-12"))["days"]
    assert dec["2026-12-08"] == 1 and "2026-12-09" not in dec  # only days ended before the run
