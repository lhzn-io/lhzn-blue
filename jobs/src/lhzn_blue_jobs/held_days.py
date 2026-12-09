"""The days each source holds, one file per waterway, so a page learns with one request which sources hold a date.

Published to the tile store as ``days/<waterway>.json``::

    {"schema", "waterway", "generated_at",
     "sources": {"<source>": {"spans": [["YYYY-MM-DD", "YYYY-MM-DD"], ...]}},
     "stations": {"<series>": {"first": "<UTC>", "last": "<UTC>" (where the record says)}}}

``spans`` are inclusive runs of consecutive UTC days. Each source's days come from its own list, never from another
source: ``waves/index.json`` (wave day files), ``hrrr-wind/<waterway>/index.json`` (HRRR wind day files), the
``*-90d.bin`` headers' ``days`` (only days whose frame has data), ``shelf/v1/days.json`` (the shelf's day archive);
station series from their history file's ``record_start`` and length. A source that cannot be read is left out
and reported as a fault. Written by the ``shelf-wind`` job after the waves and the wind (every 6 hours): R2 writes
only, no KV.
"""

from __future__ import annotations

import json
import logging
from datetime import date, timedelta

import pandas as pd

from . import fields, hrrr_grid, waves_days
from .build import SCHEMA, iso, now_utc

log = logging.getLogger(__name__)

WATERWAYS: dict[str, dict] = {
    "long-island-sound": {
        "waves": {"waves-nwps": "nwps", "waves-necofs": "necofs"},
        "wind": {"hrrr-wind": hrrr_grid.DAYS_INDEX},
        "rasters": {"sst": "v1/fields/sst-90d.bin", "chl": "v1/fields/chl-90d.bin", "kd490": "v1/fields/kd490-90d.bin"},
        "history": "v1/history.json",
    },
    "piscataqua-region": {  # NECOFS waves: the archive is cut to the Sound's box, so no day files here
        "rasters": {"sst": "v1/piscataqua-region/fields/sst-90d.bin"},
        "history": "v1/piscataqua-region/history.json",
    },
    "northeast-shelf": {"shelf": {"shelf-currents": "shelf/v1/days.json"}},
}


def path(waterway: str) -> str:
    return f"days/{waterway}.json"


def spans(days) -> list[list[str]]:
    """Sorted UTC days ("YYYY-MM-DD") as inclusive spans of consecutive days."""
    out: list[list[str]] = []
    prev: date | None = None
    for d in sorted({date.fromisoformat(x) for x in days}):
        if prev is not None and d == prev + timedelta(days=1):
            out[-1][1] = d.isoformat()
        else:
            out.append([d.isoformat(), d.isoformat()])
        prev = d
    return out


def raster_days(blob: bytes) -> list[str]:
    """The days of a 90-day raster file whose frame holds data (a frame of zeros is a day with nothing)."""
    header, frames = fields.decode_history(blob)
    return [d for d, (v, _) in zip(header["days"], frames) if bool((v > 0).any())]


def _hours_last(start: str | None, n: int | None, step_s: int = 3600) -> str | None:
    if not start or not n:
        return None
    return iso(pd.Timestamp(start) + pd.Timedelta(seconds=step_s * (int(n) - 1)))


def station_spans(doc: dict) -> dict[str, dict]:
    """Series records from a history file: the Sound's (``meta.stations[].series[]``) or the Piscataqua Region's
    (``rivers.meta.gauges[]``, daily ``buoys``)."""
    out: dict[str, dict] = {}
    for st in (doc.get("meta") or {}).get("stations", []):
        for s in st.get("series", []):
            rec = {"first": s.get("record_start"), "last": _hours_last(s.get("record_start"), s.get("hours"))}
            out[s["key"]] = rec
            for var, v in (s.get("vars") or {}).items():
                out[f"{s['key']}:{var}"] = {"first": v.get("record_start"), "last": _hours_last(v.get("record_start"), v.get("hours"))}
    for g in ((doc.get("rivers") or {}).get("meta") or {}).get("gauges", []):
        if g.get("record_start"):
            out[g["id"]] = {"first": g["record_start"]}  # daily record to the present; its end is not in the meta
    for bid, b in (doc.get("buoys") or {}).items():
        if not isinstance(b, dict) or not b.get("t0"):
            continue
        n = max((len(v) for v in b.values() if isinstance(v, list)), default=0)
        out[bid] = {"first": b["t0"], "last": _hours_last(b["t0"], n, int(b.get("step", 86400)))}
    return {k: {a: x for a, x in v.items() if x} for k, v in out.items() if v.get("first")}


def _tile_json(ts, rel: str) -> dict:
    raw = ts.get(rel)
    if raw is None:
        raise FileNotFoundError(rel)
    return json.loads(raw)


def build_one(ts, store, waterway: str, conf: dict, failed: list[str]) -> dict:
    sources: dict[str, dict] = {}

    def add(name: str, get) -> None:
        try:
            sources[name] = {"spans": spans(get())}
        except Exception as exc:  # left out, never borrowed from another source
            log.warning("held days %s %s: not read (%s)", waterway, name, exc)
            failed.append(f"held days {waterway} {name}")

    if conf.get("waves"):
        index: dict | None = None
        for name, model in conf["waves"].items():
            def get(model=model):
                nonlocal index
                index = index or _tile_json(ts, waves_days.INDEX)
                return index["days"][model]
            add(name, get)
    for name, rel in conf.get("wind", {}).items():
        add(name, lambda rel=rel: _tile_json(ts, rel)["days"])
    for name, rel in conf.get("rasters", {}).items():
        def get(rel=rel):
            blob = store.read_bytes(rel)
            if blob is None:
                raise FileNotFoundError(rel)
            return raster_days(blob)
        add(name, get)
    for name, rel in conf.get("shelf", {}).items():
        add(name, lambda rel=rel: [d for d, ok in _tile_json(ts, rel)["days"].items() if ok])
    out = {"schema": SCHEMA, "waterway": waterway, "generated_at": iso(now_utc()), "sources": sources}
    if conf.get("history"):
        try:
            doc = store.read_json(conf["history"])
            if doc is None:
                raise FileNotFoundError(conf["history"])
            out["stations"] = station_spans(doc)
        except Exception as exc:
            log.warning("held days %s stations: not read (%s)", waterway, exc)
            failed.append(f"held days {waterway} stations")
    return out


def publish(ts, store, waterways: dict[str, dict] | None = None) -> list[str]:
    """Write each waterway's day list to the tile store. Returns faults."""
    failed: list[str] = []
    if ts is None:
        log.info("held days: no tile store configured (LHZN_BLUE_TILES); skipped")
        return failed
    for waterway, conf in (waterways or WATERWAYS).items():
        doc = build_one(ts, store, waterway, conf, failed)
        ts.put(path(waterway), json.dumps(doc, separators=(",", ":")).encode(), max_age=900, content_type="application/json")
        log.info("held days %s: %s", waterway, {k: len(v["spans"]) for k, v in doc["sources"].items()})
    return failed


__all__ = ["publish", "spans", "raster_days", "station_spans", "path", "WATERWAYS"]
