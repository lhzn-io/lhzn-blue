"""Receipt ledger: what each poll of an upstream source returned, and when.

The published files keep only the latest state of each source (``live.json``'s ``datasets``, ``generated_at``), so
they cannot say when a reading first reached us, whether a gap was later filled, or whether a value changed after we
received it. Each fetch site records its poll here instead; at the end of the run ``flush`` writes the run's polls as
one gzipped JSON-lines object under ``LEDGER_STORE`` (a ``gs://`` prefix, or a local directory for a dry run). Nothing
is recorded when ``LEDGER_STORE`` is unset, and the ledger never fails a job: a problem writing it is logged and the run
goes on.

One line per poll:

- ``src``, ``ds``: the provider and its dataset, station or product; ``job``: the command that ran.
- ``t``: when the poll started (UTC); ``s``: seconds it took; ``win``: the time window asked for, when there is one.
- ``st``: ``ok`` (records came back), ``empty`` (the source answered with none) or ``error``; ``err``, ``outage`` and
  ``http`` describe an error (``outage`` as in outages.is_outage: the source had no data, rather than a fault).
- ``n``: rows returned; ``nv``: records received, the rows with at least one value (a server that lists a time with
  every value missing has not delivered that record); ``newest``: the latest such record's time.
- For a window of up to HASH_WINDOW: every record, as ``t0`` (the first record's time), ``dt`` (each record's offset
  from ``t0`` in seconds), ``k`` (a key such as depth, when the source has one) and ``h`` (an 8-hex-digit hash of the
  record's values, rounded to DECIMALS). The same record received later with another hash was restated; a record first
  seen after an earlier poll covered its time without it was filled late.
- For a longer window (the nightly whole-record refetches, the reliability audit): ``days``, the records per UTC day,
  and ``dh``, a hash per day over its records' times, keys and values (order-free). Night over night, a day whose count
  rose was filled late and one whose hash changed at the same count was restated.
- Model and file sources record a run (``record_run``): ``run`` (the cycle's time) and ``n`` (files found).
"""

from __future__ import annotations

import gzip
import hashlib
import json
import logging
import os
import re
import time
from contextlib import contextmanager
from datetime import datetime, timezone

import numpy as np
import pandas as pd
from insitukit import store as kit_store

log = logging.getLogger(__name__)

ENV = "LEDGER_STORE"
WRITABLE = re.compile(r"polls/\d{4}/\d{2}/\d{2}/[a-z0-9-]+-\d{6}(-t\d+)?\.jsonl\.gz")
MAX_OBJECT_BYTES = 8 * 1024 * 1024
HASH_WINDOW_S = 8 * 86400  # polls over longer windows record counts per day, not each record
DECIMALS = 4  # values are rounded before hashing, so a float's last bits do not read as a restatement
KEY_DECIMALS = 1
_NAN = -9.87654321e30  # stands in for a missing value in a hash (NaN bit patterns are not unique)

_entries: list[dict] = []
_job: str | None = None
_started: datetime | None = None


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(ts) -> str:
    """UTC ISO time; a naive time (the model cycles) is taken as UTC already."""
    t = pd.Timestamp(ts)
    t = t.tz_localize("UTC") if t.tzinfo is None else t.tz_convert("UTC")
    return t.strftime("%Y-%m-%dT%H:%M:%SZ")


def start(job: str) -> None:
    """Begin a run: the command's name, and the time its object is named by."""
    global _job, _started
    _job, _started = job, _now()
    _entries.clear()


def enabled() -> bool:
    return bool(os.environ.get(ENV, "").strip())


def _hashes(values: np.ndarray) -> list[str]:
    a = np.round(values.astype(float), DECIMALS) + 0.0  # + 0.0 turns -0.0 into 0.0
    a = np.where(np.isnan(a), _NAN, a)
    return [hashlib.blake2b(row.tobytes(), digest_size=4).hexdigest() for row in np.ascontiguousarray(a)]


def _row_hashes32(epoch_s: np.ndarray, keys: np.ndarray | None, values: np.ndarray) -> np.ndarray:
    """A 32-bit hash per record over its time, key and rounded values, as int64 so a day's sum cannot overflow."""
    a = np.round(values.astype(float), DECIMALS) + 0.0
    cols = {"t": epoch_s, "k": np.zeros(len(epoch_s)) if keys is None else np.where(np.isnan(keys), _NAN, keys)}
    cols.update({f"v{i}": np.where(np.isnan(a[:, i]), _NAN, a[:, i]) for i in range(a.shape[1])})
    h = pd.util.hash_pandas_object(pd.DataFrame(cols), index=False).to_numpy(dtype=np.uint64)
    return (h & np.uint64(0xFFFFFFFF)).astype(np.int64)


def describe(data, time_col: str = "time", key_col: str | None = "depth", value_cols: list[str] | None = None,
             window: tuple | None = None) -> dict:
    """The record part of a poll entry, from a frame with a time column or a Series indexed by time."""
    if isinstance(data, pd.Series):
        frame = pd.DataFrame({"value": data.to_numpy()})
        times = pd.DatetimeIndex(pd.to_datetime(data.index, utc=True))
        key_col, value_cols = None, ["value"]
    else:
        frame = data.reset_index(drop=True)
        times = pd.DatetimeIndex(pd.to_datetime(frame[time_col], utc=True))
        if key_col not in frame.columns:
            key_col = None
        skip = {time_col, key_col}
        value_cols = [c for c in (value_cols or frame.columns) if c in frame.columns and c not in skip]
    keep = ~times.isna()
    frame, times = frame[keep], times[keep]
    vals = frame[value_cols].apply(pd.to_numeric, errors="coerce").to_numpy(dtype=float) if value_cols else np.zeros((len(frame), 0))
    valid = ~np.isnan(vals).all(axis=1) if vals.shape[1] else np.ones(len(frame), dtype=bool)
    out: dict = {"n": int(len(frame)), "nv": int(valid.sum())}
    out["st"] = "ok" if out["nv"] else "empty"
    if not out["nv"]:
        return out
    frame, times, vals = frame[valid], times[valid], vals[valid]
    out["newest"] = _iso(times.max())
    keys = np.round(pd.to_numeric(frame[key_col], errors="coerce").to_numpy(dtype=float), KEY_DECIMALS) if key_col else None
    span = (pd.Timestamp(window[1]) - pd.Timestamp(window[0])).total_seconds() if window else (times.max() - times.min()).total_seconds()
    if span > HASH_WINDOW_S:
        days = times.strftime("%Y-%m-%d")
        h = _row_hashes32(((times - pd.Timestamp(0, tz="UTC")) // pd.Timedelta(seconds=1)).to_numpy(dtype=np.int64), keys, vals)
        g = pd.Series(h, index=days).groupby(level=0)
        out["days"] = {d: int(c) for d, c in g.size().items()}
        out["dh"] = {d: f"{int(s) % 2**32:08x}" for d, s in g.sum().items()}
        return out
    secs = ((times - times.min()) // pd.Timedelta(seconds=1)).to_numpy(dtype=np.int64)  # any datetime64 resolution
    order = np.lexsort((keys, secs) if keys is not None else (secs,))
    out["t0"] = _iso(times.min())
    out["dt"] = [int(x) for x in secs[order]]
    if keys is not None:
        out["k"] = [None if np.isnan(x) else float(x) for x in keys[order]]
    out["h"] = _hashes(vals[order])
    return out


class Poll:
    """One poll, filled in by the fetch site (``received``, ``count``) or by ``poll`` when the fetch raises."""

    def __init__(self, source: str, dataset: str, window: tuple | None):
        self.entry: dict = {"src": source, "ds": dataset, "job": _job, "t": _iso(_now())}
        self.window = window
        if window:
            try:
                self.entry["win"] = [_iso(window[0]), _iso(window[1])]
            except Exception:  # an odd window type is left out rather than stopping the fetch
                self.window = None

    def received(self, data, time_col: str = "time", key_col: str | None = "depth", value_cols: list[str] | None = None) -> None:
        if not enabled():
            return
        try:
            self.entry.update(describe(data, time_col, key_col, value_cols, self.window))
        except Exception as exc:  # the ledger never stops a fetch
            log.warning("ledger: could not describe %s %s (%s: %s)", self.entry["src"], self.entry["ds"], exc.__class__.__name__, exc)
            self.entry.update({"st": "ok", "n": int(len(data)), "ledger_error": str(exc)[:200]})

    def count(self, n: int, newest=None) -> None:
        """For sources without a record series (alerts, catalogs): how many items came back."""
        self.entry.update({"n": int(n), "st": "ok" if n else "empty"})
        if newest is not None:
            try:
                self.entry["newest"] = _iso(newest)
            except Exception:
                pass

    def error(self, exc: BaseException) -> None:
        self.entry.update({"st": "error", "err": f"{exc.__class__.__name__}: {str(exc)[:200]}"})
        try:
            from . import outages  # outages imports merlin, which imports this module

            self.entry["outage"] = outages.is_outage(exc)
        except Exception:
            pass
        status = getattr(getattr(exc, "response", None), "status_code", None)
        if status is not None:
            self.entry["http"] = int(status)


@contextmanager
def poll(source: str, dataset: str, start=None, end=None):
    """Record one poll around a fetch: ``with ledger.poll("lisicos", ds, a, b) as p: df = ...; p.received(df)``.
    An exception is recorded and raised again."""
    p = Poll(source, dataset, (start, end) if start is not None and end is not None else None)
    t0 = time.monotonic()
    try:
        yield p
    except BaseException as exc:
        p.error(exc)
        raise
    finally:
        if enabled():
            p.entry["s"] = round(time.monotonic() - t0, 2)
            p.entry.setdefault("st", "ok")
            _entries.append(p.entry)


def record_run(source: str, model: str, run, files_found: int | None = None, error: BaseException | None = None) -> None:
    """A model or file source: a cycle (``run``) seen, with the files found for it, or the error that stopped it."""
    if not enabled():
        return
    try:
        p = Poll(source, model, None)
        p.entry["run"] = _iso(run)
        if error is not None:
            p.error(error)
        else:
            p.entry.update({"st": "ok" if files_found else "empty", "n": int(files_found or 0)})
        _entries.append(p.entry)
    except Exception as exc:  # the ledger never stops a job
        log.warning("ledger: run not recorded for %s %s (%s: %s)", source, model, exc.__class__.__name__, exc)


def _store() -> kit_store.Store:
    root = os.environ[ENV].strip()
    if root.startswith("kv://"):
        raise ValueError("the ledger is never written to KV (per-run objects)")
    return kit_store.Store(root, WRITABLE, MAX_OBJECT_BYTES)


def object_name(job: str, started: datetime, task: int | None = None) -> str:
    name = f"polls/{started:%Y/%m/%d}/{job}-{started:%H%M%S}"
    return f"{name}-t{task}.jsonl.gz" if task is not None else f"{name}.jsonl.gz"


def flush() -> str | None:
    """Write the run's polls as one object; returns its name, or None when there was nothing to write or it failed."""
    if not enabled() or not _entries:
        return None
    try:
        tasks = int(os.environ.get("CLOUD_RUN_TASK_COUNT", 1))
        task = int(os.environ.get("CLOUD_RUN_TASK_INDEX", 0)) if tasks > 1 else None
        name = object_name(re.sub(r"[^a-z0-9-]", "-", (_job or "run").lower()), _started or _now(), task)
        lines = "".join(json.dumps(e, separators=(",", ":"), allow_nan=False) + "\n" for e in _entries)
        _store().write_bytes(name, gzip.compress(lines.encode(), mtime=0), max_age=0, content_type="application/gzip")
        log.info("ledger: %d polls in %s", len(_entries), name)
        _entries.clear()
        return name
    except Exception as exc:  # never fail the job for the ledger
        log.warning("ledger not written (%s: %s)", exc.__class__.__name__, str(exc)[:200])
        return None


class _Run:
    def __init__(self):
        self.files: int | None = None

    def found(self, n: int) -> None:
        self.files = int(n)


@contextmanager
def run(source: str, model: str, cycle):
    """Record one model cycle around its fetch: ``with ledger.run("noaa-hrrr", "points", cycle) as r: ...; r.found(1)``.
    The first poll that finds a cycle dates its publication; an exception is recorded and raised again."""
    r = _Run()
    try:
        yield r
    except BaseException as exc:
        record_run(source, model, cycle, error=exc)
        raise
    else:
        record_run(source, model, cycle, r.files)
