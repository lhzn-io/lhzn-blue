"""Bottom temperatures from fishing gear and gliders on the Northeast Shelf, for the observations page's Bottom view
(/northeast-shelf/observations/): coverage and timeliness, no model comparison.

Sources come from the registry's ``fleet`` part (stations/northeast-shelf.json): five datasets on CFRF's ondeckdata
ERDDAP (FIShBOT's daily grid, fixed gear, demersal gliders, mobile-gear casts and the Shelf Research Fleet's CTD casts).
Each run (``region-wind --region northeast-shelf``, every 3 hours) asks for the last ``fetch_days`` of each (the whole
window on a first run) and merges them into the held window of ``window_days``, written to one file, v1/northeast-shelf/fleet.json (8 writes a day):

- One record per source, provider, site and UTC day: mean temperature (C), mean depth (m), the number of readings,
  the newest reading's hour, and the hour this job first held the record (``seen``). The server keeps observation
  times only, so ``seen`` minus the newest reading's hour is the delay before the record was available here. Records
  held by the first run have no ``seen`` (they were a backlog, not an arrival).
- A site is the served position rounded to 0.001 degrees (about 100 m), gliders to 0.05 degrees (they move along a
  track); casts are one record each, their deepest 2 dbar averaged.
- Per run: the newest observation time and the record count per source (the last ``RUNS_KEPT`` runs).

Positions are as served; the page grids them at wide zooms. FIShBOT already includes the CFRF fixed gear and the
Rutgers gliders, so the page never adds its counts to theirs (``overlaps`` in the registry).
"""

from __future__ import annotations

import io
import logging
from datetime import datetime

import numpy as np
import pandas as pd

from insitukit.erddap import Erddap

from . import ledger
from .build import Store, iso, now_utc

log = logging.getLogger(__name__)

SCHEMA = 1
RUNS_KEPT = 60  # 7.5 days of 3-hourly runs
CAST_BOTTOM_DBAR = 2.0  # a cast's near-bottom part: its deepest 2 dbar
TEMP_RANGE = (-2.5, 35.0)
DEPTH_RANGE = (0.0, 2000.0)
SITE_DEG = {"glider": 0.05}  # a moving platform's site; fixed positions use 0.001
FIELDS = ["s", "p", "day", "lat", "lon", "t", "z", "h", "n", "obs", "seen"]


def _hour(ts) -> int:
    return int(pd.Timestamp(ts).timestamp() // 3600)


def _read(server: Erddap, dataset: str, start: datetime, end: datetime, columns: list[str]) -> pd.DataFrame:
    """Rows for start <= time < end, text columns kept as text (Erddap.fetch makes every column numeric)."""
    resp = server.get(server.query_url(dataset, start, end, columns))
    if resp is None:
        return pd.DataFrame(columns=["time", *columns])
    df = pd.read_csv(io.StringIO(resp.text), skiprows=[1], dtype=str, keep_default_na=False)
    df["time"] = pd.to_datetime(df["time"], utc=True, errors="coerce")
    return df


def _num(df: pd.DataFrame, col: str | None) -> pd.Series:
    if not col or col not in df:
        return pd.Series(np.nan, index=df.index)
    return pd.to_numeric(df[col].replace("", np.nan), errors="coerce")


def reduce(src: dict, df: pd.DataFrame) -> pd.DataFrame:
    """One source's rows as records: provider, day, lat, lon, t, z, h, n, obs (hour of the newest reading)."""
    cols = ["p", "day", "lat", "lon", "t", "z", "h", "n", "obs"]
    if df.empty:
        return pd.DataFrame(columns=cols)
    work = pd.DataFrame({
        "time": df["time"],
        "p": df.get(src.get("provider_column", ""), pd.Series("", index=df.index)).astype(str).str.strip(),
        "lat": _num(df, "latitude"), "lon": _num(df, "longitude"), "t": _num(df, "temperature"),
    })
    work["t"] = work["t"].where(work["t"].between(*TEMP_RANGE))
    if src["kind"] == "cast":
        work["z"] = _num(df, src["pressure_column"])
        work["cast"] = df[src["cast_column"]].astype(str)
        work = work.dropna(subset=["time", "t", "z", "lat", "lon"])
        work = work[work["z"] > 0]
        deepest = work.groupby("cast")["z"].transform("max")
        near = work[work["z"] >= deepest - CAST_BOTTOM_DBAR]
        g = near.groupby("cast").agg(time=("time", "max"), p=("p", "first"), lat=("lat", "mean"), lon=("lon", "mean"),
                                     t=("t", "mean"), z=("z", "max"), n=("t", "size"))
        g["h"] = np.nan
    else:
        work["z"] = _num(df, src.get("depth_column"))
        work["h"] = _num(df, src.get("water_depth_column"))
        work["w"] = _num(df, src["count_column"]) if src.get("count_column") else 1.0
        work = work.dropna(subset=["time", "t", "lat", "lon"])
        step = SITE_DEG.get(src["kind"], 0.001)
        work["site_lat"] = (work["lat"] / step).round().astype(int)
        work["site_lon"] = (work["lon"] / step).round().astype(int)
        work["d"] = work["time"].dt.floor("D")
        g = work.groupby(["p", "d", "site_lat", "site_lon"]).agg(
            time=("time", "max"), lat=("lat", "mean"), lon=("lon", "mean"), t=("t", "mean"), z=("z", "mean"),
            h=("h", "mean"), n=("w", "sum")).reset_index()
    if g.empty:
        return pd.DataFrame(columns=cols)
    g["z"] = g["z"].where(g["z"].between(*DEPTH_RANGE))
    g["h"] = g["h"].where(g["h"].between(*DEPTH_RANGE))
    out = pd.DataFrame({
        "p": g["p"].to_numpy(), "day": g["time"].dt.floor("D").dt.strftime("%Y-%m-%d").to_numpy(),
        "lat": g["lat"].round(4).to_numpy(), "lon": g["lon"].round(4).to_numpy(), "t": g["t"].round(2).to_numpy(),
        "z": g["z"].round(1).to_numpy(), "h": g["h"].round(0).to_numpy(), "n": g["n"].fillna(1).astype(int).to_numpy(),
        "obs": [_hour(t) for t in g["time"]],
    })
    return out.reset_index(drop=True)


def _key(r) -> str:
    return f"{r['s']}|{r['p']}|{r['day']}|{r['lat']:.4f}|{r['lon']:.4f}"


def _held(prev: dict | None) -> pd.DataFrame:
    rec = (prev or {}).get("records") or {}
    if not rec or not rec.get("s"):
        return pd.DataFrame(columns=FIELDS)
    df = pd.DataFrame({k: rec.get(k, [None] * len(rec["s"])) for k in FIELDS})
    provs = (prev or {}).get("providers") or []
    df["p"] = [provs[i] if isinstance(i, int) and i < len(provs) else str(i) for i in df["p"]]
    srcs = (prev or {}).get("source_ids") or []
    df["s"] = [srcs[i] if isinstance(i, int) and i < len(srcs) else str(i) for i in df["s"]]
    return df


def merge(held: pd.DataFrame, fresh: pd.DataFrame, now_h: int, first_run: bool, window_start: str) -> pd.DataFrame:
    """Fresh records replace held ones with the same key (a day still filling in); a record's ``seen`` is kept from
    the run that first held it, set to ``now_h`` for new ones (None on the first run). Days before ``window_start``
    are dropped."""
    seen = {_key(r): r["seen"] for _, r in held.iterrows()}
    fresh = fresh.copy()
    fresh["seen"] = [seen.get(_key(r), None if first_run else now_h) for _, r in fresh.iterrows()]
    keys = {_key(r) for _, r in fresh.iterrows()}
    keep = held[[k not in keys for k in (_key(r) for _, r in held.iterrows())]] if len(held) else held
    out = pd.concat([d for d in (keep, fresh) if len(d)], ignore_index=True) if (len(keep) or len(fresh)) else held
    out = out[out["day"] >= window_start]
    return out.sort_values(["s", "day", "p", "lat", "lon"]).reset_index(drop=True)


def encode(records: pd.DataFrame, cfg: dict) -> dict:
    """Columns as arrays; providers and sources by index into their lists."""
    source_ids = [s["id"] for s in cfg["sources"]]
    providers = sorted({str(p) for p in records["p"]}) if len(records) else []
    pi, si = {p: i for i, p in enumerate(providers)}, {s: i for i, s in enumerate(source_ids)}

    def col(k):
        vals = records[k].tolist() if len(records) else []
        return [None if v is None or (isinstance(v, float) and np.isnan(v)) else (int(v) if k in ("n", "obs", "seen") else v) for v in vals]

    rec = {k: col(k) for k in FIELDS if k not in ("s", "p")}
    rec["s"] = [si[s] for s in records["s"]] if len(records) else []
    rec["p"] = [pi[str(p)] for p in records["p"]] if len(records) else []
    return {"source_ids": source_ids, "providers": providers,
            "provider_names": {p: cfg.get("providers", {}).get(p, p) for p in providers}, "records": rec}


def publish(store: Store, reg: dict, rel: str, end: datetime | None = None, read=None) -> list[str]:
    """Refresh fleet.json. ``read(src, start, end)`` stands in for the server in tests. Returns the failures."""
    end = end or now_utc()
    cfg = reg["fleet"]
    prev = store.read_json(rel)
    held = _held(prev)
    first_run = prev is None
    now_h = _hour(end)
    window_start = (pd.Timestamp(end).floor("D") - pd.Timedelta(days=cfg["window_days"] - 1)).strftime("%Y-%m-%d")
    # The whole window on a first run; afterwards the last fetch_days, for records that arrive late or are revised.
    back = cfg["window_days"] - 1 if first_run else cfg["fetch_days"]
    start = (pd.Timestamp(end).floor("D") - pd.Timedelta(days=back)).to_pydatetime()
    server = Erddap(cfg["server"], budget=20)
    failed, frames, run = [], [], {"at": iso(end), "newest": {}, "records": {}}
    status = dict((prev or {}).get("status") or {})
    for src in cfg["sources"]:
        cols = ["latitude", "longitude", "temperature"] + [c for c in (
            src.get("provider_column"), src.get("depth_column"), src.get("water_depth_column"), src.get("count_column"),
            src.get("cast_column"), src.get("pressure_column")) if c]
        try:
            with ledger.poll("ondeckdata", src["dataset"], start, end) as p:
                df = read(src, start, end) if read else _read(server, src["dataset"], start, end, list(dict.fromkeys(cols)))
                p.received(df, key_col=None, value_cols=["temperature"])
            r = reduce(src, df)
            r.insert(0, "s", src["id"])
            frames.append(r)
            newest = df["time"].max() if len(df) else None
            run["newest"][src["id"]] = None if newest is None or pd.isna(newest) else iso(newest)
            run["records"][src["id"]] = int(len(r))
            status[src["id"]] = {"last_ok": iso(end), "rows": int(len(df))}
        except Exception as exc:  # keep this source's held records
            log.warning("fleet %s: %s", src["id"], exc)
            failed.append(f"region fleet {src['id']}: {exc.__class__.__name__}: {exc}")
            status[src["id"]] = {**status.get(src["id"], {}), "last_error": f"{iso(end)} {exc.__class__.__name__}: {str(exc)[:160]}"}
            mine = held[held["s"] == src["id"]].copy() if len(held) else held
            frames.append(mine[[c for c in mine.columns if c != "seen"]] if len(mine) else mine)
    fresh = pd.concat([f for f in frames if len(f)], ignore_index=True) if any(len(f) for f in frames) else pd.DataFrame(columns=FIELDS)
    records = merge(held, fresh, now_h, first_run, window_start)
    runs = ((prev or {}).get("runs") or [])[-(RUNS_KEPT - 1):] + [run]
    doc = {
        "schema": SCHEMA, "waterway": reg["waterway"]["id"], "generated_at": iso(end), "window_start": window_start,
        "started": (prev or {}).get("started") or iso(end), "exact_zoom": cfg["exact_zoom"], "grid_deg": cfg["grid_deg"],
        "sources": [{k: s[k] for k in ("id", "name", "kind", "operator", "depth_meaning", "cadence", "note", "dataset") if k in s}
                    | {"overlaps": s.get("overlaps", []), "info_url": f"{cfg['server']}/tabledap/{s['dataset']}.html"} for s in cfg["sources"]],
        **encode(records, cfg), "runs": runs, "status": status,
    }
    log.info("region fleet: %d records over %s to %s; %s", len(records), window_start, iso(end)[:10], run["records"])
    store.write_json(rel, doc, max_age=1800)
    return failed
