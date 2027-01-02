"""Fill hours the shelf's current-meter year files lack and the operator's archive now holds (command
``shelf-currents-fill``).

The hourly poll asks for the last few hours only (shelf_currents.LIVE_FETCH_HOURS), so readings an operator posts
later never reach the files. A fill reads whole past days of the same station from the same operator and adds the
missing hours. Its rules:

- Nothing is interpolated and no other source stands in: an hour the operator does not hold stays missing.
- A held value is never changed. Where the operator's value now differs, the fill reports it and keeps ours.
- A bin the file does not have is reported and not added.
- The last KEEP_OFF_DAYS belong to the hourly poll.
- The receipt ledger does not see a fill's requests: it counts what arrived in real time, and a late fill would
  count a past day again.

The default is a dry run, which reads the published files and needs no keys. ``--write`` needs the tile store.
"""

from __future__ import annotations

import json
import logging
from datetime import date, timedelta

import numpy as np
import pandas as pd

from . import ledger, shelf_currents as sc

log = logging.getLogger(__name__)

PUBLIC = "https://tiles.lhzn.blue"
SOURCES = ("coops", "neracoos", "ooi")  # CDIP's real-time file is read from its tail only, so it cannot be asked for past days
KEEP_OFF_DAYS = 2
MAX_DAYS = 31  # one request per dataset or bin
TOLERANCE = 1.0  # hundredths of a knot: the files' own rounding
KEYS = ["time", "bin"]


class PublicTiles:
    """The published files, read only."""

    def __init__(self, client: sc.Client, root: str = PUBLIC):
        self.client, self.root = client, root

    def get(self, rel: str) -> bytes | None:
        try:
            return self.client.get(f"{self.root}/{rel}", binary=True)
        except sc.NoData:
            return None

    def put(self, *_args, **_kwargs) -> None:
        raise PermissionError("the published files are read only: --write needs the tile store")


def span_days(span: str, today: date) -> tuple[date, date]:
    """FIRST:LAST as days, held to MAX_DAYS and to days the hourly poll has finished with."""
    first, _, last = span.partition(":")
    a, b = date.fromisoformat(first), date.fromisoformat(last or first)
    if not a <= b:
        raise ValueError(f"span {span}: the first day is after the last")
    if (b - a).days >= MAX_DAYS:
        raise ValueError(f"span {span}: at most {MAX_DAYS} days in one fill")
    if b > today - timedelta(days=KEEP_OFF_DAYS):
        raise ValueError(f"span {span}: the last {KEEP_OFF_DAYS} days belong to the hourly poll")
    return a, b


def _held(ts, st: dict, years: list[int]) -> dict[int, dict]:
    docs = {y: sc._get_json(ts, f"{sc.PREFIX}/{st['id']}/{y}.json") for y in years}
    return {y: d for y, d in docs.items() if d}


def compare(ts, st: dict, first: date, last: date, client: sc.Client) -> dict:
    """The station's files against the operator's archive over whole days: ``add`` (the hours to add, as
    [time, bin, a, x]) and ``report`` (counts, by day where they are not zero)."""
    if st["src"] not in SOURCES:
        raise ValueError(f"{st['id']}: no fill for {st['src']} stations")
    a, b = pd.Timestamp(first, tz="UTC"), pd.Timestamp(last, tz="UTC") + pd.Timedelta(days=1)
    polled = len(ledger._entries)
    try:
        fresh = sc.ax_frame(st, sc.hourly(sc.fetch_window(client, st, a, b)))
    finally:
        del ledger._entries[polled:]  # not a real-time receipt (see above)
    docs = _held(ts, st, list(range(first.year, last.year + 1)))
    for y, d in docs.items():
        if d["axis_deg"] != st["axis_deg"]:
            raise ValueError(f"{st['id']} {y}: the file's axis is {d['axis_deg']}, the registry's {st['axis_deg']}")
    within = lambda f: f[(f["time"] >= a) & (f["time"] < b)].dropna(subset=["a", "x"], how="all").astype({"bin": str})  # noqa: E731
    fresh = within(fresh)
    held = within(pd.concat([sc.doc_frame(d) for d in docs.values()] or [sc.doc_frame(None)], ignore_index=True))
    known = {y: {k["key"] for k in d["bins"]} for y, d in docs.items()}
    in_file = np.array([k in known.get(t.year, ()) for t, k in zip(fresh["time"], fresh["bin"])], dtype=bool)
    both = fresh.merge(held, on=KEYS, how="left", suffixes=("", "_held"), indicator=True)
    lacking = (both["_merge"] == "left_only").to_numpy()
    differs = ~lacking & (((both["a"] - both["a_held"]).abs() > TOLERANCE) | ((both["x"] - both["x_held"]).abs() > TOLERANCE)).to_numpy()
    by_day = lambda m: {k: int(v) for k, v in both.loc[m, "time"].dt.strftime("%Y-%m-%d").value_counts().sort_index().items()}  # noqa: E731
    report = {"station": st["id"], "first": first.isoformat(), "last": last.isoformat(), "upstream": len(fresh), "held": len(held),
              "add": by_day(lacking & in_file), "differ": by_day(differs),
              "not_in_file": sorted(set(both.loc[lacking & ~in_file, "bin"]))}
    return {"add": both.loc[lacking & in_file, [*KEYS, "a", "x"]].reset_index(drop=True), "report": report}


def write(ts, st: dict, add: pd.DataFrame) -> int:
    """Add the hours to the station's year files and its month counts, and read each file back. The files are read
    again first; an hour they gained since the comparison keeps its value. Returns the hours added."""
    total = 0
    months: dict[str, int] = {}
    for year, rows in add.groupby(add["time"].dt.year):
        rel = f"{sc.PREFIX}/{st['id']}/{year}.json"
        doc = sc._get_json(ts, rel)
        held = sc.doc_frame(doc)
        merged = pd.concat([held, rows], ignore_index=True).drop_duplicates(KEYS, keep="first").sort_values(KEYS)
        new = {**doc, **sc.ax_year_doc(st, merged, int(year), doc["bins"])}
        after = sc.doc_frame(new)
        kept = held.merge(after, on=[*KEYS, "a", "x"], how="inner")
        if len(kept) != len(held) or len(after) != len(merged):
            raise RuntimeError(f"{rel}: the new file would lose or change held hours; not written")
        ts.put(rel, json.dumps(new, separators=(",", ":")).encode(), sc.YEAR_MAX_AGE, "application/json")
        if sc._get_json(ts, rel) != new:
            raise RuntimeError(f"{rel}: read back differs from what was written")
        total += len(after) - len(held)
        counts = sc.month_hours(after["time"])
        months.update({m: counts[m] for m in set(rows["time"].dt.strftime("%Y-%m"))})
    listing = sc._get_json(ts, f"{sc.PREFIX}/stations.json")
    for e in (listing or {}).get("stations", []):
        if e["id"] == st["id"]:
            e["months"] = sc.months_doc({**sc.months_counts(e.get("months")), **months})
            ts.put(f"{sc.PREFIX}/stations.json", json.dumps(listing, separators=(",", ":")).encode(), sc.STATIONS_MAX_AGE, "application/json")
    return total


def run(ts, stations: list[dict], first: date, last: date, client: sc.Client, do_write: bool = False) -> tuple[list[dict], list[str]]:
    """Compare each station and, with ``do_write``, fill it. Returns the reports and the faults; one station's fault
    does not stop the others."""
    reports, faults = [], []
    for st in stations:
        try:
            got = compare(ts, st, first, last, client)
            r = got["report"]
            r["added"] = write(ts, st, got["add"]) if do_write and len(got["add"]) else 0
            reports.append(r)
        except Exception as exc:
            log.warning("%s not filled: %s", st["id"], exc)
            faults.append(f"{st['id']}: {exc.__class__.__name__}: {str(exc)[:200]}")
    return reports, faults
