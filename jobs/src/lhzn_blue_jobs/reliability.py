"""Nightly reliability measures from the receipt ledger (ledger.py), per upstream series and UTC day.

Three steps, all written under ``LEDGER_STORE``:

1. Audit. For providers whose archive no nightly job already refetches whole (NERACOOS, and the Piscataqua's CO-OPS,
   USGS and IEM series), read each series' archive from its ``began`` day (at most AUDIT_DAYS back) to the start of today, in day-aligned requests of
   up to AUDIT_CHUNK_DAYS, each one ledger poll. Their day counts and day hashes are the archive as it stands tonight.
   LISICOS needs no audit: the history job refetches every year of every dataset each night. Series with an
   upstream method (``erddap_times``, ``cdip_times``: the Northeast Shelf; ``coops_months``, ``usgs_months``,
   ``iem_months``: the Sound's shore stations, current meter, rivers and airports) are counted on their operator's archive
   over the whole record, by month, cached under ``upstream/`` (upstream.py); the fold reads each month fetched since
   it last did as an archive count of job ``upstream``, like a snapshot, and our own long-window polls of those
   series count what we received (``rt``), not the archive.
2. Fold. Every poll object not yet folded updates one state file per series (``state/<src>/<ds>.json``):
   - per day, from long-window polls (only days that ended before the poll): the archive's count and hash the first
     time the day was counted (``up0``, ``h0``) and now (``up``, ``h``). A count that rose later adds to ``filled``
     (records added after the day was first counted), one that fell to ``lost``; a hash that changed at the same count
     adds to ``restated``.
   - per record, from short-window polls (the real-time fetches, kept RECORD_DAYS): when it was first seen, and its
     hash. Latency is first seen minus the record's time. A record is ``late`` when an earlier poll had already returned
     a record at least one cadence after it, of the same depth bin if keyed (so this one was missing then). A record
     received again with another hash was restated (``rr``). Each fold writes these per record day: ``rt`` (records received in real time), ``lat50``
     and ``lat95`` (minutes), ``late``, ``rr``. Only from the day after the series' first poll: a first poll's window
     reaches back days, and records from before it were not waited for, so their latency would mean nothing.
   - per day of polling: ``polls``, ``err`` (errors) and ``out`` (errors that were outages: no data, not a fault).
   - per day, ``n``: how many times the archive has counted it. A day counted twice or more is watched for
     restatement.
   Then ``reliability.json`` gathers every registered series' days: from its ``began`` day, and earlier where the
   snapshots hold the series' record.
3. Snapshots. The snapshot job's saved copies of the LISICOS server (``LHZN_BLUE_SNAPSHOTS``, one folder per copy,
   each dataset's whole record) are folded as archive counts too, oldest first and once each (``fold.json``), in time
   order with the ledger's polls. They are not polls: they do not count toward uptime or start the real-time
   figures. Records are counted and hashed on the same value columns as the jobs' own fetches, but a day hash is
   compared only with one of the same kind (snapshot with snapshot, fetch with fetch), so a parsing difference
   between a saved CSV and a live fetch can never read as a restatement; counts are compared across both. A copy is
   counted over the dataset's whole record, from its first record's day, so upstream counts and restatements reach
   back before ``began``; a copy folded before that rule (``fold.json`` ``snapshots``) is folded again for the days
   before ``began`` only (``snapshots_all`` lists the copies folded over the whole record).

Completeness is strict and judged by the reader: a day is complete upstream only when ``up`` equals the series'
expected count (86400 / cadence), and complete here only when ``rt`` equals ``up`` as well.
"""

from __future__ import annotations

import gzip
import io
import json
import logging
import os
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, time, timedelta, timezone

import numpy as np
import pandas as pd

from . import ledger, outages, upstream
from .sources_registry import Source, all_sources

log = logging.getLogger(__name__)

WRITABLE = re.compile(r"state/[a-z0-9-]+/[A-Za-z0-9_.,/-]+\.json|reliability\.json|fold\.json"
                      r"|upstream/[a-z0-9-]+/[A-Za-z0-9_.,-]+/(\d{4}-\d{2}|index)\.json")
MAX_OBJECT_BYTES = 8 * 1024 * 1024
MAX_RELIABILITY_BYTES = 48 * 1024 * 1024  # whole records back to 1975 (the shelf buoys); read only by the page build
MONTH_READERS = 10  # month files read at once (the storage client's connection pool holds 10)
ARCHIVE_JOBS = {"snapshot": "s", "upstream": "u"}  # archive counts that are not polls, and their hash kind
ARCHIVE_FIELDS = ("up0", "h0", "up", "h", "hk", "n", "filled", "lost", "restated", "t_fill", "t_rest")
RECORD_DAYS = 14  # real-time records kept per series for latency, late and restated records
AUDIT_DAYS = 75  # the archive span re-read each night
AUDIT_CHUNK_DAYS = 30  # days per audit request (CO-OPS allows 31 at 6 minutes)
FOLD_LOOKBACK_DAYS = 10  # poll objects listed per fold; older ones were folded already
SNAPSHOT_ENV = "LHZN_BLUE_SNAPSHOTS"  # the snapshot job's store (read only here)
SNAPSHOT_DIR = re.compile(r"download_time=\d{8}-\d{6}")
UTC = timezone.utc


# ---------------------------------------------------------------------------------------------
# The ledger prefix


class Files:
    """``LEDGER_STORE``: list, read and write. Writes are held to WRITABLE and a size cap; never KV."""

    def __init__(self, root: str):
        self.root = root.strip().rstrip("/")
        self.bucket = None
        if self.root.startswith("kv://"):
            raise ValueError("the ledger is never kept in KV")
        if self.root.startswith("gs://"):
            from google.cloud import storage

            name, _, self.prefix = self.root[5:].partition("/")
            self.client = storage.Client()
            self.bucket = self.client.bucket(name)

    def _name(self, rel: str) -> str:
        return f"{self.prefix}/{rel}" if self.prefix else rel

    def list(self, prefix: str) -> list[str]:
        if self.bucket is not None:
            cut = len(self.prefix) + 1 if self.prefix else 0
            return sorted(b.name[cut:] for b in self.client.list_blobs(self.bucket, prefix=self._name(prefix)))
        out = []
        for dirpath, _, names in os.walk(os.path.join(self.root, prefix)):
            out += [os.path.relpath(os.path.join(dirpath, n), self.root).replace(os.sep, "/") for n in names]
        return sorted(out)

    def read(self, rel: str) -> bytes | None:
        if self.bucket is not None:
            from google.api_core.exceptions import NotFound

            try:  # one request; a missing object is None
                return self.bucket.blob(self._name(rel)).download_as_bytes()
            except NotFound:
                return None
        path = os.path.join(self.root, rel)
        return open(path, "rb").read() if os.path.exists(path) else None

    def read_json(self, rel: str) -> dict | None:
        b = self.read(rel)
        return json.loads(b) if b is not None else None

    def write_json(self, rel: str, obj: dict) -> None:
        if not WRITABLE.fullmatch(rel):
            raise ValueError(f"refusing to write unexpected object name: {rel}")
        data = json.dumps(obj, separators=(",", ":"), allow_nan=False).encode()
        cap = MAX_RELIABILITY_BYTES if rel == "reliability.json" else MAX_OBJECT_BYTES
        if len(data) > cap:
            raise ValueError(f"refusing to write {rel}: {len(data)} bytes exceeds {cap}")
        if self.bucket is not None:
            self.bucket.blob(self._name(rel)).upload_from_string(data, content_type="application/json")
        else:
            path = os.path.join(self.root, rel)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            open(path, "wb").write(data)


def state_name(src: str, ds: str) -> str:
    return f"state/{src}/{re.sub(r'[^A-Za-z0-9_.,/-]', '_', ds)}.json"


# ---------------------------------------------------------------------------------------------
# Audit


def _chunks(first: date, last: date, days: int = AUDIT_CHUNK_DAYS) -> list[tuple[datetime, datetime]]:
    """Day-aligned windows from ``first`` to ``last`` (exclusive), so every day falls inside one poll."""
    out, a = [], first
    while a < last:
        b = min(a + timedelta(days=days), last)
        out.append((datetime.combine(a, time(), UTC), datetime.combine(b, time(), UTC)))
        a = b
    return out


def audit_one(s: Source, today: date, neracoos=None) -> None:
    """Read one series' archive over the measured span; each request is a ledger poll (long window: day counts)."""
    from insitukit import coops

    from . import asos, region, rivers, shore

    first = max(s.began, today - timedelta(days=AUDIT_DAYS))
    for a, b in _chunks(first, today):
        if s.audit == "coops":
            product = s.extra["product"]
            with ledger.poll("coops", s.ds, a, b) as p:
                df = coops.fetch(product, s.extra["station"], a, b, datum=shore.DATUM)
                p.received(df, key_col="bin" if product == "currents" else None)
        elif s.audit == "usgs":
            rivers.continuous(s.extra["usgs_id"], s.extra["parameter"], a, b)  # a ledger poll itself
        elif s.audit == "iem":
            asos.fetch(s.extra["iem_id"], a, b)  # a ledger poll itself
        elif s.audit == "neracoos":
            cols = s.extra.get("columns") or [src for src, _, _ in region.BUOY_VARS]
            with ledger.poll("neracoos", s.ds, a, b) as p:
                df = neracoos.fetch(s.ds, a, b, cols)
                p.received(df, value_cols=cols)


def audit(sources: list[Source], today: date) -> list[str]:
    """Every audited series; a source that fails is logged (an outage is a warning) and the rest go on."""
    from insitukit.erddap import NERACOOS_URL, Erddap

    neracoos = Erddap(NERACOOS_URL)
    failed: list[str] = []
    for s in sources:
        if s.audit in ("coops", "usgs", "iem", "neracoos"):
            try:
                audit_one(s, today, neracoos)
            except Exception as exc:
                outages.record(failed, f"audit {s.key}", exc, log)
    return failed


# ---------------------------------------------------------------------------------------------
# Fold


def _ep(iso: str) -> int:
    return int(datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp())


def _day(ep: int) -> str:
    return datetime.fromtimestamp(ep, UTC).strftime("%Y-%m-%d")


def new_state() -> dict:
    return {"days": {}, "rec": {}, "hw": None, "w0": []}


def apply(state: dict, e: dict, cadence_s: int | None, began: str = "", counted_upstream: bool = False) -> None:
    """Fold one poll entry (or snapshot or upstream month count) into a series' state; archive days before ``began``
    (ISO day) are skipped, and so are days from the entry's ``until`` (ISO day) on. With ``counted_upstream`` the
    series' archive is counted on its operator's server (upstream.py), so a long-window poll of ours counts what we
    received (``rt``), not the archive."""
    t = _ep(e["t"])
    dpoll = _day(t)
    days = state["days"]
    snap = e.get("job") in ARCHIVE_JOBS
    if not snap:
        pd_ = days.setdefault(dpoll, {})
        pd_["polls"] = pd_.get("polls", 0) + 1
    if e.get("st") == "error":
        if snap:
            return
        pd_["err"] = pd_.get("err", 0) + 1
        if e.get("outage"):
            pd_["out"] = pd_.get("out", 0) + 1
        return
    win = e.get("win")
    if win is None:
        return
    w0, w1 = _ep(win[0]), _ep(win[1])
    if snap or w1 - w0 > ledger.HASH_WINDOW_S:  # a long window: the archive's count and hash per day
        counts, hashes = e.get("days", {}), e.get("dh", {})
        d = datetime.fromtimestamp(w0, UTC).date()
        if datetime.fromtimestamp(w0, UTC).time() != time():
            d += timedelta(days=1)  # only days wholly inside the window
        if d.isoformat() < began:
            d = date.fromisoformat(began)
        stop = min(dpoll, e.get("until") or dpoll)
        while datetime.combine(d + timedelta(days=1), time(), UTC).timestamp() <= w1 and d.isoformat() < stop:
            k = d.isoformat()
            c, h = counts.get(k, 0), hashes.get(k)
            x = days.setdefault(k, {})
            kind = ARCHIVE_JOBS.get(e.get("job"), "f")
            if counted_upstream and not snap:  # our fetch: records received, the most any poll returned
                x["rt"] = max(x.get("rt", 0), c)
                d += timedelta(days=1)
                continue
            if "up" not in x:
                x.update(up0=c, h0=h, up=c, h=h, n=1, hk=kind)
            else:
                x["n"] = x.get("n", 1) + 1
                if c > x["up"]:
                    x["filled"] = x.get("filled", 0) + c - x["up"]
                    x["t_fill"] = e["t"]
                elif c < x["up"]:
                    x["lost"] = x.get("lost", 0) + x["up"] - c
                elif h is not None and x.get("h") is not None and h != x["h"] and x.get("hk", "f") == kind:
                    x["restated"] = x.get("restated", 0) + 1
                    x["t_rest"] = e["t"]
                x["up"], x["h"], x["hk"] = c, h, kind
            d += timedelta(days=1)
        return
    # A short window: each record, first seen when and with what hash.
    rec = state["rec"]
    hw = state.get("hw")
    # Keyed series (depth bins): the newest record per key, so a poll of some bins does not make the others late.
    hwk = state.setdefault("hwk", {}) if e.get("k") else state.get("hwk", {})
    w0_recent = min((w for _, w in state["w0"]), default=None)
    if "h" in e:
        t0 = _ep(e["t0"])
        keys = e.get("k") or [None] * len(e["h"])
        newest: dict[str, int] = {}
        for dt, k, h in zip(e["dt"], keys, e["h"]):
            ep = t0 + dt
            kk = f"{ep}|{'' if k is None else k}"
            mark = hw if k is None else hwk.get(str(k))
            r = rec.get(kk)
            if r is None:
                late = mark is not None and w0_recent is not None and ep >= w0_recent and ep + (cadence_s or 0) <= mark
                rec[kk] = [t, h, int(late), 0]
            elif r[1] != h:
                r[1] = h
                r[3] += 1
            if k is not None:
                newest[str(k)] = max(newest.get(str(k), 0), ep)
        for k, ep in newest.items():
            hwk[k] = max(hwk.get(k, 0), ep)
    if e.get("newest"):
        state["hw"] = max(hw or 0, _ep(e["newest"]))
    state["w0"] = [[pt, w] for pt, w in state["w0"] if pt >= t - RECORD_DAYS * 86400] + [[t, w0]]


def summarize_records(state: dict, now: datetime, hourly: bool = False) -> None:
    """Per record day (days already ended, from the day after the series' first poll): received in real time,
    latency, late and restated records; then prune. With ``hourly`` (the airports, whose upstream count is hours with a
    routine report), ``rt`` is the hours with a record received, so it compares like for like."""
    by_day: dict[str, list] = {}
    today = now.strftime("%Y-%m-%d")
    polled = [d for d, x in state["days"].items() if "polls" in x]
    rt_from = (date.fromisoformat(min(polled)) + timedelta(days=1)).isoformat() if polled else today
    for d, x in state["days"].items():  # figures an earlier fold wrote before this rule
        if d < rt_from:
            for k in ("rt", "lat50", "lat95", "late", "rr"):
                x.pop(k, None)
    for kk, (first, _, late, restated) in state["rec"].items():
        ep = int(kk.split("|", 1)[0])
        by_day.setdefault(_day(ep), []).append((first - ep, late, restated, ep // 3600))
    for d, rows in by_day.items():
        if d >= today or d < rt_from:
            continue
        lat = np.array([r[0] for r in rows], dtype=float) / 60
        x = state["days"].setdefault(d, {})
        x.update(rt=len({r[3] for r in rows}) if hourly else len(rows), lat50=round(float(np.median(lat)), 1), lat95=round(float(np.percentile(lat, 95)), 1),
                 late=int(sum(r[1] for r in rows)), rr=int(sum(1 for r in rows if r[2])))
    # Whole days only: a cut inside a day would leave the next fold to count that day again from its last hours.
    cut = datetime.combine((now - timedelta(days=RECORD_DAYS)).date(), time(), UTC).timestamp()
    state["rec"] = {kk: r for kk, r in state["rec"].items() if int(kk.split("|", 1)[0]) >= cut}


def modal_interval(state: dict) -> int | None:
    """The most common spacing of the records held, seconds: the cadence the provider actually publishes at."""
    eps = sorted({int(kk.split("|", 1)[0]) for kk in state["rec"]})
    if len(eps) < 3:
        return None
    gaps, n = np.unique(np.diff(eps), return_counts=True)
    return int(gaps[np.argmax(n)])


def _object_order(name: str) -> tuple:
    """polls/YYYY/MM/DD/<job>-HHMMSS[-tN].jsonl.gz, in time order."""
    stem = name.rsplit("/", 1)[-1].split(".", 1)[0]
    m = re.search(r"-(\d{6})(?:-t\d+)?$", stem)
    return (name[:17], m.group(1) if m else "", stem)


def snapshot_columns(ds: str, available) -> list[str]:
    """The value columns the jobs fetch for a LISICOS dataset, so a saved copy is counted like a live fetch."""
    if ds.endswith("_MET"):
        from .build import MET_COLUMNS as cols
    elif ds.endswith("_WAVE"):
        from .waves import ALIASES, COLUMNS

        cols = [*COLUMNS, *ALIASES]
    elif ds.endswith("_NTU"):
        from .turbidity import COLUMN

        cols = [COLUMN]
    else:
        from .merlin import OBS_COLUMNS as cols
    have = set(available)
    return [c for c in cols if c in have]


def read_snapshot(raw: bytes) -> pd.DataFrame:
    """A saved ERDDAP CSV (gzipped or already decompressed in transit), its units row dropped."""
    if raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    return pd.read_csv(io.BytesIO(raw), skiprows=[1], low_memory=False)


def snapshot_entries(snap: Files, folder: str, by_ds: dict[str, Source], before_began: bool = False) -> list[dict]:
    """One archive count per registered dataset in a snapshot folder, as ledger entries of job ``snapshot``, over the
    dataset's whole record; with ``before_began``, only the days before each series' ``began`` day."""
    man = snap.read_json(f"{folder}/manifest.json")
    if not man:
        return []
    t = man["downloaded_at"]
    end = datetime.fromisoformat(t.replace("Z", "+00:00")).astimezone(UTC).replace(hour=0, minute=0, second=0, microsecond=0)
    out = []
    for f in man.get("files", []):
        s = by_ds.get(f.get("dataset"))
        if s is None or not f.get("published", True):
            continue
        raw = snap.read(f"{folder}/{s.ds}.csv.gz")
        if raw is None:
            continue
        df = read_snapshot(raw)
        cols = snapshot_columns(s.ds, df.columns)
        if "time" not in df.columns or not cols:
            continue
        for c in cols + (["depth"] if "depth" in df.columns else []):
            df[c] = pd.to_numeric(df[c], errors="coerce")
        df["time"] = pd.to_datetime(df["time"], utc=True, errors="coerce")
        # The whole record, from the first record's day to the copy's day: a long window (more than
        # ledger.HASH_WINDOW_S), so the count is per day.
        t0 = df["time"].min()
        if pd.isna(t0) or t0 >= end:
            continue
        start = min(t0.to_pydatetime().replace(hour=0, minute=0, second=0, microsecond=0),
                    end - timedelta(seconds=ledger.HASH_WINDOW_S + 86400))
        sub = df[(df["time"] >= start) & (df["time"] < end)]
        e = {"src": s.src, "ds": s.ds, "job": "snapshot", "t": t, "win": [ledger._iso(start), ledger._iso(end)]}
        if before_began:
            e["until"] = s.began.isoformat()
        e.update(ledger.describe(sub, value_cols=cols, window=(start, end)))
        out.append(e)
    return out


def upstream_entries(files: Files, s: Source, state: dict, pool: ThreadPoolExecutor | None = None) -> list[dict]:
    """The series' upstream months (upstream.py) fetched since the last fold, as archive counts of job ``upstream``;
    ``state["upf"]`` keeps each month's ``fetched`` as folded. When a series' first months arrive, a day the earlier
    method (the nightly 75-day audit) counted differently restarts from the month count, so a change of what is counted
    (IEM: every report, then hours with a routine report) never reads as records withdrawn; a day counted the same
    keeps its record, fills and restatements included. With ``pool`` the month files are read concurrently (a first
    fold reads every month of every series: 21,450 files on 2026-12-09, 46 minutes one at a time)."""
    fresh = not state.get("upf")
    seen = state.setdefault("upf", {})
    out = []
    todo = [(ym, fetched) for ym, fetched in sorted(((files.read_json(upstream.index_name(s)) or {}).get("months")
                                                        or {}).items()) if seen.get(ym, "") < fetched]
    names = [upstream.month_name(s, ym) for ym, _ in todo]
    docs = list(pool.map(files.read_json, names) if pool is not None else map(files.read_json, names))
    for (ym, fetched), doc in zip(todo, docs):
        seen[ym] = fetched
        if not doc or not doc.get("days"):
            continue
        out.append({"src": s.src, "ds": s.ds, "job": "upstream", "t": doc["fetched"],
                    "win": [f"{doc['win'][0]}T00:00:00Z", f"{doc['win'][1]}T00:00:00Z"],
                    "days": doc["days"], "dh": doc.get("dh") or {}})
    if fresh and out:
        first = {}
        for e in out:  # the earliest month count of each day
            for d, c in e["days"].items():
                first.setdefault(d, c)
        for d, x in state["days"].items():
            if "up" in x and x.get("hk", "f") == "f" and first.get(d, x["up"]) != x["up"]:  # audit counts only
                for k in ARCHIVE_FIELDS:
                    x.pop(k, None)
    return out


def day_out(s: Source, d: str, x: dict, began: str) -> dict:
    """A day as reliability.json gives it: hashes left out; ``exp`` where the series' cadence then differs from now;
    before ``began`` of a series counted by month (upstream.py), ``up0`` and ``n`` only where they say something."""
    out = {k: v for k, v in x.items() if k not in ("h", "h0", "hk")}
    exp = s.expected_on(d)
    if exp != s.expected_per_day:
        out["exp"] = exp
    if d < began and s.audit in upstream.METHODS:  # whole records back to 1975: keep them small
        if out.get("up0") == out.get("up"):
            out.pop("up0", None)
        if out.get("n") == 1:
            out.pop("n")
    return out


def fold(files: Files, sources: list[Source], now: datetime, snapshots: Files | None = None) -> dict:
    by_key = {(s.src, s.ds): s for s in sources}
    book = files.read_json("fold.json") or {"done": []}
    done = set(book["done"])
    names = []
    for i in range(FOLD_LOOKBACK_DAYS, -1, -1):
        d = now - timedelta(days=i)
        names += files.list(f"polls/{d:%Y/%m/%d}/")
    todo = sorted((n for n in names if n not in done), key=_object_order)
    states: dict[tuple, dict] = {}

    def state_for(key):
        if key not in states:
            states[key] = files.read_json(state_name(*key)) or new_state()
        return states[key]

    # A series registered since the last fold has no state yet: the objects already folded within the lookback were
    # folded without it, so its entries in them are read once more (its polls may predate its registration).
    fresh = {k for k in by_key if files.read(state_name(*k)) is None}
    again = sorted((n for n in names if n in done), key=_object_order) if fresh else []
    entries = []
    for name in again + todo:
        raw = files.read(name)
        if raw is None:
            continue
        keep = fresh if name in done else by_key
        for line in gzip.decompress(raw).decode().splitlines():
            e = json.loads(line)
            if (e.get("src"), e.get("ds")) in keep:
                entries.append(e)
        done.add(name)
    polls = len(entries)
    snaps_all = set(book.get("snapshots_all", []))
    snaps_old = set(book.get("snapshots", [])) - snaps_all  # folded from began only, before the whole record was read
    new_snaps = []
    if snapshots is not None:
        by_ds = {s.ds: s for s in sources if s.src == "lisicos"}
        folders = sorted({m.group(0) for n in snapshots.list("") if (m := SNAPSHOT_DIR.match(n))})
        for folder in folders:
            if folder in snaps_all:
                continue
            try:
                entries += snapshot_entries(snapshots, folder, by_ds, before_began=folder in snaps_old)
            except Exception as exc:  # a copy that cannot be read is retried on the next fold
                log.warning("snapshot %s not folded: %s", folder, exc)
                continue
            new_snaps.append(folder)
    months = 0
    with ThreadPoolExecutor(MONTH_READERS) as pool:
        for s in sources:  # the operator's archive by month (upstream.py): the months fetched since the last fold
            if s.audit in upstream.METHODS:
                got = upstream_entries(files, s, state_for((s.src, s.ds)), pool)
                months += len(got)
                entries += got
    for e in sorted(entries, key=lambda x: x["t"]):  # in time order: snapshots interleave with the polls
        s = by_key[(e["src"], e["ds"])]
        # Snapshot and upstream counts reach back before began; the nightly fetches start there.
        apply(state_for((s.src, s.ds)), e, s.cadence_s, "" if e.get("job") in ARCHIVE_JOBS else s.began.isoformat(),
              counted_upstream=s.audit in upstream.METHODS)
    snaps_all.update(new_snaps)
    snaps_old -= set(new_snaps)
    # Every registered series is summarized and written, so the output covers series without new polls too.
    out = []
    for s in sources:
        st = state_for((s.src, s.ds))
        summarize_records(st, now, hourly=s.audit == "iem_months")
        files.write_json(state_name(s.src, s.ds), st)
        began = s.began.isoformat()
        out.append({
            "key": s.key, "src": s.src, "ds": s.ds, "label": s.label, "region": s.region, "group": s.group,
            "kind": s.kind, "cadence_s": s.cadence_s, "expected": s.expected_per_day, "began": began,
            "modal_s": modal_interval(st), "lat": s.lat, "lon": s.lon, "audit": s.audit,
            "days": {d: day_out(s, d, x, began) for d, x in sorted(st["days"].items())},
        })
    keep = (now - timedelta(days=FOLD_LOOKBACK_DAYS + 1)).strftime("polls/%Y/%m/%d/")
    files.write_json("fold.json", {"done": sorted(n for n in done if n >= keep), "snapshots": sorted(snaps_old),
                                   "snapshots_all": sorted(snaps_all)})
    result = {"generated": ledger._iso(now), "objects_folded": len(todo), "polls_folded": polls,
              "snapshots_folded": len(new_snaps), "upstream_months_folded": months, "sources": out}
    files.write_json("reliability.json", result)
    log.info("reliability: %d objects, %d polls, %d snapshots, %d upstream months folded; %d series", len(todo), polls,
             len(new_snaps), months, len(out))
    return result


def run(now: datetime, audit_sources: bool = True, refetch: tuple[list[str], str, str] | None = None) -> list[str]:
    """The nightly job: audit, write the audit's polls, fold everything not yet folded. Returns the faults. With
    ``refetch`` (patterns, first month, last month), a run by hand instead: those months counted again from upstream
    (upstream.refetch), then the fold."""
    root = os.environ.get(ledger.ENV, "").strip()
    if not root:
        raise ValueError(f"reliability needs {ledger.ENV}")
    sources = all_sources()
    files = Files(root)
    if refetch:
        failed = upstream.refetch(files, sources, now, *refetch)
        snap_root = os.environ.get(SNAPSHOT_ENV, "").strip()
        fold(files, sources, now, Files(snap_root) if snap_root else None)
        return failed
    failed = audit(sources, now.date()) if audit_sources else []
    if audit_sources:  # the operator archives counted by month over whole records (upstream.py)
        try:
            failed += upstream.refresh(files, sources, now)
        except Exception as exc:  # the fold runs regardless; the job still fails at the end
            outages.record(failed, "upstream refresh", exc, log)
    ledger.flush()  # the audit's polls, so the fold reads them with the rest
    snap_root = os.environ.get(SNAPSHOT_ENV, "").strip()
    fold(files, sources, now, Files(snap_root) if snap_root else None)
    return failed
