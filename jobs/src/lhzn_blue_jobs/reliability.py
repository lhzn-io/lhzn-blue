"""Nightly reliability measures from the receipt ledger (ledger.py), per upstream series and UTC day.

Two steps, both under ``LEDGER_STORE``:

1. Audit. For providers whose archive no nightly job already refetches whole (CO-OPS, USGS, NERACOOS, IEM), read each
   series' archive from its ``began`` day (at most AUDIT_DAYS back) to the start of today, in day-aligned requests of
   up to AUDIT_CHUNK_DAYS, each one ledger poll. Their day counts and day hashes are the archive as it stands tonight.
   LISICOS needs no audit: the history job refetches every year of every dataset each night.
2. Fold. Every poll object not yet folded updates one state file per series (``state/<src>/<ds>.json``):
   - per day, from long-window polls (only days that ended before the poll): the archive's count and hash the first
     time the day was counted (``up0``, ``h0``) and now (``up``, ``h``). A count that rose later adds to ``filled``
     (records added after the day was first counted), one that fell to ``lost``; a hash that changed at the same count
     adds to ``restated``.
   - per record, from short-window polls (the real-time fetches, kept RECORD_DAYS): when it was first seen, and its
     hash. Latency is first seen minus the record's time. A record is ``late`` when an earlier poll had already returned
     a record at least one cadence after it (so this one was missing then). A record received again with another hash
     was restated (``rr``). Each fold writes these per record day: ``rt`` (records received in real time), ``lat50``
     and ``lat95`` (minutes), ``late``, ``rr``. Only from the day after the series' first poll: a first poll's window
     reaches back days, and records from before it were not waited for, so their latency would mean nothing.
   - per day of polling: ``polls``, ``err`` (errors) and ``out`` (errors that were outages: no data, not a fault).
   Then ``reliability.json`` gathers every registered series' days from its ``began`` day.

Completeness is strict and judged by the reader: a day is complete upstream only when ``up`` equals the series'
expected count (86400 / cadence), and complete here only when ``rt`` equals ``up`` as well.
"""

from __future__ import annotations

import gzip
import json
import logging
import os
import re
from datetime import date, datetime, time, timedelta, timezone

import numpy as np

from . import ledger, outages
from .sources_registry import Source, all_sources

log = logging.getLogger(__name__)

WRITABLE = re.compile(r"state/[a-z0-9-]+/[A-Za-z0-9_.,/-]+\.json|reliability\.json|fold\.json")
MAX_OBJECT_BYTES = 8 * 1024 * 1024
RECORD_DAYS = 14  # real-time records kept per series for latency, late and restated records
AUDIT_DAYS = 75  # the archive span re-read each night
AUDIT_CHUNK_DAYS = 30  # days per audit request (CO-OPS allows 31 at 6 minutes)
FOLD_LOOKBACK_DAYS = 10  # poll objects listed per fold; older ones were folded already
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
            blob = self.bucket.blob(self._name(rel))
            return blob.download_as_bytes() if blob.exists() else None
        path = os.path.join(self.root, rel)
        return open(path, "rb").read() if os.path.exists(path) else None

    def read_json(self, rel: str) -> dict | None:
        b = self.read(rel)
        return json.loads(b) if b is not None else None

    def write_json(self, rel: str, obj: dict) -> None:
        if not WRITABLE.fullmatch(rel):
            raise ValueError(f"refusing to write unexpected object name: {rel}")
        data = json.dumps(obj, separators=(",", ":"), allow_nan=False).encode()
        if len(data) > MAX_OBJECT_BYTES:
            raise ValueError(f"refusing to write {rel}: {len(data)} bytes exceeds {MAX_OBJECT_BYTES}")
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


def apply(state: dict, e: dict, cadence_s: int | None, began: str = "") -> None:
    """Fold one poll entry into a series' state; archive days before ``began`` (ISO day) are skipped."""
    t = _ep(e["t"])
    dpoll = _day(t)
    days = state["days"]
    pd_ = days.setdefault(dpoll, {})
    pd_["polls"] = pd_.get("polls", 0) + 1
    if e.get("st") == "error":
        pd_["err"] = pd_.get("err", 0) + 1
        if e.get("outage"):
            pd_["out"] = pd_.get("out", 0) + 1
        return
    win = e.get("win")
    if win is None:
        return
    w0, w1 = _ep(win[0]), _ep(win[1])
    if w1 - w0 > ledger.HASH_WINDOW_S:  # a long window: the archive's count and hash per day
        counts, hashes = e.get("days", {}), e.get("dh", {})
        d = datetime.fromtimestamp(w0, UTC).date()
        if datetime.fromtimestamp(w0, UTC).time() != time():
            d += timedelta(days=1)  # only days wholly inside the window
        if d.isoformat() < began:
            d = date.fromisoformat(began)
        while datetime.combine(d + timedelta(days=1), time(), UTC).timestamp() <= w1 and d.isoformat() < dpoll:
            k = d.isoformat()
            c, h = counts.get(k, 0), hashes.get(k)
            x = days.setdefault(k, {})
            if "up" not in x:
                x.update(up0=c, h0=h, up=c, h=h)
            else:
                if c > x["up"]:
                    x["filled"] = x.get("filled", 0) + c - x["up"]
                    x["t_fill"] = e["t"]
                elif c < x["up"]:
                    x["lost"] = x.get("lost", 0) + x["up"] - c
                elif h is not None and x.get("h") is not None and h != x["h"]:
                    x["restated"] = x.get("restated", 0) + 1
                    x["t_rest"] = e["t"]
                x["up"], x["h"] = c, h
            d += timedelta(days=1)
        return
    # A short window: each record, first seen when and with what hash.
    rec = state["rec"]
    hw = state.get("hw")
    w0_recent = min((w for _, w in state["w0"]), default=None)
    if "h" in e:
        t0 = _ep(e["t0"])
        keys = e.get("k") or [None] * len(e["h"])
        for dt, k, h in zip(e["dt"], keys, e["h"]):
            ep = t0 + dt
            kk = f"{ep}|{'' if k is None else k}"
            r = rec.get(kk)
            if r is None:
                late = hw is not None and w0_recent is not None and ep >= w0_recent and ep + (cadence_s or 0) <= hw
                rec[kk] = [t, h, int(late), 0]
            elif r[1] != h:
                r[1] = h
                r[3] += 1
    if e.get("newest"):
        state["hw"] = max(hw or 0, _ep(e["newest"]))
    state["w0"] = [[pt, w] for pt, w in state["w0"] if pt >= t - RECORD_DAYS * 86400] + [[t, w0]]


def summarize_records(state: dict, now: datetime) -> None:
    """Per record day (days already ended, from the day after the series' first poll): received in real time,
    latency, late and restated records; then prune."""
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
        by_day.setdefault(_day(ep), []).append((first - ep, late, restated))
    for d, rows in by_day.items():
        if d >= today or d < rt_from:
            continue
        lat = np.array([r[0] for r in rows], dtype=float) / 60
        x = state["days"].setdefault(d, {})
        x.update(rt=len(rows), lat50=round(float(np.median(lat)), 1), lat95=round(float(np.percentile(lat, 95)), 1),
                 late=int(sum(r[1] for r in rows)), rr=int(sum(1 for r in rows if r[2])))
    cut = now.timestamp() - RECORD_DAYS * 86400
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


def fold(files: Files, sources: list[Source], now: datetime) -> dict:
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

    polls = 0
    for name in todo:
        raw = files.read(name)
        if raw is None:
            continue
        for line in gzip.decompress(raw).decode().splitlines():
            e = json.loads(line)
            s = by_key.get((e.get("src"), e.get("ds")))
            if s is None:
                continue
            apply(state_for((s.src, s.ds)), e, s.cadence_s, s.began.isoformat())
            polls += 1
        done.add(name)
    # Every registered series is summarized and written, so the output covers series without new polls too.
    out = []
    for s in sources:
        st = state_for((s.src, s.ds))
        summarize_records(st, now)
        files.write_json(state_name(s.src, s.ds), st)
        began = s.began.isoformat()
        out.append({
            "key": s.key, "src": s.src, "ds": s.ds, "label": s.label, "region": s.region, "group": s.group,
            "kind": s.kind, "cadence_s": s.cadence_s, "expected": s.expected_per_day, "began": began,
            "modal_s": modal_interval(st), "lat": s.lat, "lon": s.lon,
            "days": {d: {k: v for k, v in x.items() if k not in ("h", "h0")} for d, x in sorted(st["days"].items()) if d >= began},
        })
    keep = (now - timedelta(days=FOLD_LOOKBACK_DAYS + 1)).strftime("polls/%Y/%m/%d/")
    files.write_json("fold.json", {"done": sorted(n for n in done if n >= keep)})
    result = {"generated": ledger._iso(now), "objects_folded": len(todo), "polls_folded": polls, "sources": out}
    files.write_json("reliability.json", result)
    log.info("reliability: %d objects, %d polls folded; %d series", len(todo), polls, len(out))
    return result


def run(now: datetime, audit_sources: bool = True) -> list[str]:
    """The nightly job: audit, write the audit's polls, fold everything not yet folded. Returns the faults."""
    root = os.environ.get(ledger.ENV, "").strip()
    if not root:
        raise ValueError(f"reliability needs {ledger.ENV}")
    sources = all_sources()
    failed = audit(sources, now.date()) if audit_sources else []
    ledger.flush()  # the audit's polls, so the fold reads them with the rest
    fold(Files(root), sources, now)
    return failed
