"""The region waterways: the Piscataqua Region (/piscataqua-region/, Great Bay to the Isles of Shoals, the default) and
the Northeast Shelf's observations page (/northeast-shelf/observations/, ``--region northeast-shelf``).

Each region's stations live in one registry (stations/<id>.json) and its output under one prefix
(v1/<id>/), so the Sound's files are never touched. A registry holds only the parts it has: the shelf's has NDBC buoys
(``ndbc_buoys``) and the fishery-gear bottom temperatures (``fleet``, region_fleet.py), no shore stations, rivers or
map layers. The rest of this note is the Piscataqua Region's. To keep Workers KV writes few (the free plan allows
1,000 a day), everything observed goes into one file written hourly:

- region-live, hourly: v1/piscataqua-region/live.json. NOAA shore stations (shore.live), the PORTS current meter,
  NOAA current predictions, NERACOOS tide gauges (Hohonu, Onset) and UNH buoys, USGS rivers (rivers.live) and the
  Pease airport (asos.live). Each part keeps the previous file's copy when its source fails.
- region-daily: v1/piscataqua-region/history.json (the rivers' daily record and day-of-year percentiles),
  v1/piscataqua-region/shore-tides.json (NOAA's hourly tide predictions and highs and lows at the stations that have
  them, as the Sound's file; ``tides``), then the NECOFS surface currents over the box, hourly, and the MUR SST raster
  with its 90-day history.
- region-wind, every third hour: the HRRR 10 m wind over the box (no history file), then
  v1/piscataqua-region/hrrr-history.json: HRRR's last forecast before each hour at the UNH buoys, the last 30 days,
  the stand-in the page draws where a buoy has no reading (``standin``), then the NECOFS waves over the same box on
  the mesh's own nodes (fields/necofs-waves.json, wave_grids.region_build), written when a new run appears; then
  wind against tide on those nodes from the waves and the held currents (fields/wind-against-tide.json,
  wat.build_nodes), written when either input is newer; then
  v1/piscataqua-region/forecast-hrrr.json: the HRRR cycles of the last few hours not yet held, read at every
  station (``hrrr_forecast``), in the Sound's page format (forecast.page_file), for the outlook and the next 48
  hours. No archive and no verification: those are the Sound's.

About 55 writes a day in all.

The Northeast Shelf keeps its buoys' hourly water temperature for the registry's ``waterway.ndbc_history_days`` (two
years) in v1/northeast-shelf/ndbc-history.json: the first region-live run of each UTC day merges the live window
into it (one write a day, no NDBC request), and ``ndbc_backfill`` (``region-ndbc-backfill --span FIRST:LAST``, by
hand) reads NDBC's monthly and yearly files for the past.
"""

from __future__ import annotations

import io
import json
import logging
import os
from datetime import datetime, timedelta
from pathlib import Path

import numpy as np
import pandas as pd

from insitukit.erddap import NERACOOS_URL, Erddap

from . import advisories, asos, fields, hrrr_grid, ledger, meters, outages, piscataqua, rivers, shore, tides as tide_predictions, wat, wave_grids
from .build import Store, decode_frame, encode_frame, iso, now_utc

log = logging.getLogger(__name__)

SCHEMA = 1
REGISTRY = Path(
    os.environ.get("LHZN_BLUE_REGION", Path(__file__).resolve().parents[3] / "stations" / "piscataqua-region.json")
)
WINDOW_DAYS = 30  # tide gauges, buoys and the current meter: hourly, the last 30 days
FETCH_HOURS = 6  # each run asks for the last 6 hours (more if a run was missed, up to the window)
PREDICTION_BACK_H, PREDICTION_AHEAD_H = 24, 48
M_TO_FT = 1 / 0.3048
DAY_S = 86400
MS_TO_KT = shore.MS_TO_KT
BAD_FLAGS = (3, 4)  # QARTOD suspect and fail; 1 pass, 2 not evaluated and 9 missing are kept
# Buoy variables: the dataset's column, ours, and its QARTOD aggregate flag where the dataset has one.
BUOY_VARS = [
    ("temperature", "water_c", "temperature_QARTOD_agg"),
    ("salinity", "salinity", "salinity_QARTOD_agg"),
    ("oxygen", "oxygen", "oxygen_QARTOD_agg"),
    ("chlorophyll", "chl", "chlorophyll_QARTOD_agg"),
    ("turbidity", "turb", "turbidity_QARTOD_agg"),
    ("wspd", "wind_kt", "wspd_QARTOD_agg"),
    ("wgust", "gust_kt", "wgust_QARTOD_agg"),
    ("wdir", "dir_deg", "wdir_QARTOD_agg"),
    ("airtemp", "air_c", "airtemp_QARTOD_agg"),
    ("atmospheric_pressure", "pressure_mb", None),
]
WATER_QUALITY = ["salinity", "oxygen", "chl", "turb"]  # hourly means, beside shore.hourly's temperature and met
RANGES = {"salinity": (0.0, 40.0), "oxygen": (0.0, 600.0), "chl": (0.0, 200.0), "turb": (0.0, 1000.0)}


def use(region_id: str) -> None:
    """Run the jobs for another region's registry: stations/<region_id>.json beside the default one (so the image's
    LHZN_BLUE_REGION locates every registry)."""
    global REGISTRY
    path = REGISTRY.parent / f"{region_id}.json"
    if not path.exists():
        raise ValueError(f"no region registry {path}")
    REGISTRY = path


def load() -> dict:
    return json.loads(REGISTRY.read_text())


def has_layers(reg: dict) -> bool:
    """Whether the region publishes its own map layers (currents, SST, HRRR wind, NECOFS waves): the Piscataqua
    Region does; the shelf's box is too large for KV files, and its model fields are the ocean-models page's."""
    return reg["waterway"].get("layers", True) is not False


def key(reg: dict, rel: str) -> str:
    """An output name under the waterway's prefix: key(reg, "live.json") is v1/piscataqua-region/live.json."""
    return reg["waterway"]["prefix"] + rel


def _status(prev: dict, end: datetime, error: str | None, rows: int | None = None) -> dict:
    status = dict(prev or {})
    if error:
        status["last_error"] = f"{iso(end)} {error[:200]}"
    else:
        status["last_ok"] = iso(end)
        status.pop("last_error", None)
    if rows is not None:
        status["rows"] = rows
    return status


def _fetch_start(held: pd.DataFrame, end: datetime) -> datetime:
    window_start = pd.Timestamp(end).floor("h") - pd.Timedelta(days=WINDOW_DAYS)
    if held.empty:
        return window_start.to_pydatetime()
    return max(window_start, min(pd.Timestamp(end) - pd.Timedelta(hours=FETCH_HOURS), held.index[-1])).to_pydatetime()


def _merge(fresh: pd.DataFrame, held: pd.DataFrame, end: datetime) -> pd.DataFrame:
    out = fresh.combine_first(held) if not held.empty else fresh
    return out[out.index >= pd.Timestamp(end).floor("h") - pd.Timedelta(days=WINDOW_DAYS)]


def _held(before: dict, columns: list[str]) -> pd.DataFrame:
    """The previous window's hourly columns (only the named ones: the object also holds lists that are not hours)."""
    return decode_frame({k: before[k] for k in ("t0", "step", *columns) if k in before})


# ---------------------------------------------------------------------------------------------
# NERACOOS: tide gauges and buoys


def levels(prev: dict, end: datetime, reg: dict, server: Erddap) -> dict:
    """Water level per gauge, hourly means in feet (above MLLW where the gauge publishes it, else NAVD88)."""
    out = {}
    for g in reg["levels"]:
        before = prev.get(g["id"], {})
        held = _held(before, ["level_ft", "water_f"])
        qc_col = g.get("qc_column") or ("qartod_aggregate" if g["dataset"].startswith("ONSET") else "qartod_qc_rollup")
        cols = [g["column"], qc_col] + ([g["water_temp_column"]] if g.get("water_temp_column") else [])
        last_obs, error, rows = before.get("last_obs"), None, None
        try:
            a, b = _fetch_start(held, end), end + timedelta(minutes=1)
            with ledger.poll("neracoos", g["dataset"], a, b) as p:
                df = server.fetch(g["dataset"], a, b, cols)
                p.received(df, value_cols=[g["column"]] + ([g["water_temp_column"]] if g.get("water_temp_column") else []))
            rows = len(df)
            df = df[~df[qc_col].isin(BAD_FLAGS)].set_index("time")
            fresh = pd.DataFrame({"level_ft": df[g["column"]] * M_TO_FT})
            if g.get("water_temp_column"):
                fresh["water_f"] = df[g["water_temp_column"]].where(df[g["water_temp_column"]].between(-2, 35)) * 9 / 5 + 32
            fresh = fresh.resample("h").mean().dropna(how="all")
            held = _merge(fresh, held, end)
            good = df.dropna(subset=[g["column"]])
            if not good.empty:
                last_obs = {"time": iso(good.index[-1]), "level_ft": round(float(good[g["column"]].iloc[-1] * M_TO_FT), 2)}
        except Exception as exc:  # keep the window we hold
            log.warning("%s level fetch failed: %s", g["id"], exc)
            error = f"{exc.__class__.__name__}: {exc}"
        obj = encode_frame(held, {"level_ft": 2, "water_f": 1})
        obj.update({"datum": g["datum"], "last_obs": last_obs, "status": _status(before.get("status"), end, error, rows)})
        out[g["id"]] = obj
    return out


def _wq_hourly(df: pd.DataFrame) -> pd.DataFrame:
    out = {}
    for col in WATER_QUALITY:
        lo, hi = RANGES[col]
        out[col] = df[col].where(df[col].between(lo, hi)).resample("h").mean()
    return pd.DataFrame(out)


def buoys(prev: dict, end: datetime, reg: dict, server: Erddap) -> dict:
    """UNH buoys: water temperature, salinity, oxygen, chlorophyll, turbidity and the buoy's own weather, hourly."""
    out = {}
    met_cols = shore.COLUMNS
    for b in reg["buoys"]:
        before = prev.get(b["id"], {})
        held = _held(before, [*met_cols, *WATER_QUALITY])
        last_obs, error, rows = before.get("last_obs"), None, None
        try:
            want = [src for src, _, _ in BUOY_VARS] + [flag for _, _, flag in BUOY_VARS if flag]
            a, z = _fetch_start(held, end), end + timedelta(minutes=1)
            with ledger.poll("neracoos", b["dataset"], a, z) as p:
                df = server.fetch(b["dataset"], a, z, want)
                p.received(df, value_cols=[src for src, _, _ in BUOY_VARS])
            rows = len(df)
            for src, _, flag in BUOY_VARS:  # QARTOD: drop suspect and failed values, variable by variable
                if flag and flag in df:
                    df.loc[df[flag].isin(BAD_FLAGS), src] = np.nan
            work = pd.DataFrame({"time": df["time"]})
            for src, ours, _ in BUOY_VARS:
                work[ours] = df[src]
            work["wind_kt"] *= MS_TO_KT
            work["gust_kt"] *= MS_TO_KT
            if b.get("pressure_unit") == "bar":  # the Coastal Marine Lab reports bar; the Great Bay buoy mbar
                work["pressure_mb"] *= 1000.0
            work["level_ft"] = np.nan
            work = shore.qc(work[["time", "water_c", "air_c", "wind_kt", "gust_kt", "dir_deg", "pressure_mb", "level_ft"]].join(work[WATER_QUALITY]))
            fresh = shore.hourly(work[["time", "water_c", "air_c", "wind_kt", "gust_kt", "dir_deg", "pressure_mb", "level_ft"]])
            fresh = fresh.drop(columns=["level_ft"]).join(_wq_hourly(work.set_index("time")), how="outer").dropna(how="all")
            held = _merge(fresh, held, end)
            obs = shore.last_observation(work)
            if obs:
                latest = work.dropna(subset=["water_c"]).tail(1)
                wq = {c: (None if latest.empty or pd.isna(latest[c].iloc[0]) else round(float(latest[c].iloc[0]), 2)) for c in WATER_QUALITY}
                last_obs = {k: obs[k] for k in ("time", "water_f", "air_f", "wind_kt", "gust_kt", "dir_deg", "pressure_mb")} | wq
        except Exception as exc:
            log.warning("%s buoy fetch failed: %s", b["id"], exc)
            error = f"{exc.__class__.__name__}: {exc}"
        obj = encode_frame(held.reindex(columns=[c for c in [*met_cols, *WATER_QUALITY] if c != "level_ft"]),
                           {"salinity": 2, "oxygen": 1, "chl": 2, "turb": 1})
        obj.update({"depth_m": b["depth_m"], "oxygen_unit": b["oxygen_unit"], "last_obs": last_obs,
                    "status": _status(before.get("status"), end, error, rows)})
        out[b["id"]] = obj
    return out


# ---------------------------------------------------------------------------------------------
# NDBC buoys (the shelf): water temperature, weather and waves from the 45-day real-time file

NDBC_REALTIME = "https://www.ndbc.noaa.gov/data/realtime2/{sid}.txt"
NDBC_PACE_S = 1.0  # NDBC asks automated clients for no more than one request a second
WAVE_COLUMNS = ["wave_m", "period_s", "wave_dir"]


def _ndbc_get(url: str) -> str | None:
    """One NDBC file as text, None when NDBC does not have it (404)."""
    import time

    import requests

    from .merlin import USER_AGENT

    time.sleep(NDBC_PACE_S)
    r = requests.get(url, headers={"User-Agent": USER_AGENT}, timeout=60)
    if r.status_code == 404:
        return None
    r.raise_for_status()
    return r.text


def _vector_mean_dir(deg: pd.Series) -> pd.Series:
    """Hourly mean of a direction (degrees), by unit vectors."""
    r = np.deg2rad(deg)
    e, n = np.sin(r).resample("h").mean(), np.cos(r).resample("h").mean()
    out = (np.rad2deg(np.arctan2(e, n)) + 360) % 360
    return out.where(np.hypot(e, n) > 0.1)  # directions that cancel out have no mean


def ndbc_frame(df: pd.DataFrame) -> tuple[pd.DataFrame, dict | None]:
    """An NDBC standard meteorological file (insitukit.ndbc.parse) as hourly columns in the region's units (shore.hourly:
    water and air F, wind and gust kt, direction, pressure mbar) plus the waves (height m, dominant period s, mean
    direction from), and the newest reading."""
    if df.empty:
        return pd.DataFrame(), None
    df = df.sort_values("time").drop_duplicates("time").reset_index(drop=True)  # NDBC writes the newest row first
    col = lambda name: df[name].astype(float) if name in df else pd.Series(np.nan, index=df.index)  # noqa: E731
    work = pd.DataFrame({
        "time": df["time"], "water_c": col("WTMP"), "air_c": col("ATMP"), "wind_kt": col("WSPD") * MS_TO_KT,
        "gust_kt": col("GST") * MS_TO_KT, "dir_deg": col("WDIR"), "pressure_mb": col("PRES"), "level_ft": np.nan,
    })
    work = shore.qc(work)
    met = shore.hourly(work).drop(columns=["level_ft"], errors="ignore")
    w = df.set_index("time")
    height = w["WVHT"].where(w["WVHT"].between(0, 25)) if "WVHT" in w else pd.Series(np.nan, index=w.index)
    period = w["DPD"].where(w["DPD"].between(1, 30)) if "DPD" in w else pd.Series(np.nan, index=w.index)
    wdir = w["MWD"].where(w["MWD"].between(0, 360)) if "MWD" in w else pd.Series(np.nan, index=w.index)
    waves = pd.DataFrame({"wave_m": height.resample("h").mean(), "period_s": period.resample("h").mean(),
                          "wave_dir": _vector_mean_dir(wdir)})
    frame = met.join(waves, how="outer").dropna(how="all")
    obs = shore.last_observation(work)
    last = None
    if obs or height.notna().any():
        last = {k: obs[k] for k in ("time", "water_f", "air_f", "wind_kt", "gust_kt", "dir_deg", "pressure_mb")} if obs else {}
        good = pd.DataFrame({"h": height, "p": period, "d": wdir}).dropna(subset=["h"])
        if not good.empty:
            t = good.index[-1]
            last["wave"] = {"time": iso(t), "wave_m": round(float(good["h"].iloc[-1]), 1),
                            "period_s": None if pd.isna(good["p"].iloc[-1]) else round(float(good["p"].iloc[-1]), 1),
                            "wave_dir": None if pd.isna(good["d"].iloc[-1]) else int(good["d"].iloc[-1])}
            last.setdefault("time", iso(t))
    return frame, last


def ndbc_buoys(prev: dict, end: datetime, reg: dict, get=None) -> dict:
    """NDBC buoys: hourly water temperature, weather and waves for the last WINDOW_DAYS, from each buoy's real-time file
    (one request per buoy; the file holds 45 days, so a missed run loses nothing). ``get(url)`` stands in for the
    network in tests."""
    from insitukit import ndbc

    get = get or _ndbc_get
    out = {}
    met_cols = [c for c in shore.COLUMNS if c != "level_ft"]
    for b in reg["ndbc_buoys"]:
        before = prev.get(b["id"], {})
        held = _held(before, [*met_cols, *WAVE_COLUMNS])
        last_obs, error, rows = before.get("last_obs"), None, None
        try:
            url = NDBC_REALTIME.format(sid=b["ndbc_id"].upper())
            a = _fetch_start(held, end)
            with ledger.poll("ndbc", b["ndbc_id"], a, end) as p:
                text = get(url)
                df = ndbc.parse(text) if text else pd.DataFrame({"time": pd.Series(dtype="datetime64[ns, UTC]")})
                df = df[df["time"] >= pd.Timestamp(end).floor("h") - pd.Timedelta(days=WINDOW_DAYS)]
                p.received(df, key_col=None)
            rows = len(df)
            fresh, newest = ndbc_frame(df)
            if not fresh.empty:
                held = _merge(fresh, held, end)
            last_obs = newest or last_obs
        except Exception as exc:  # keep the window we hold
            log.warning("%s NDBC fetch failed: %s", b["id"], exc)
            error = f"{exc.__class__.__name__}: {exc}"
        obj = encode_frame(held.reindex(columns=[*met_cols, *WAVE_COLUMNS]), {"wave_m": 1, "period_s": 1, "wave_dir": 0, "dir_deg": 0})
        obj.update({"last_obs": last_obs, "status": _status(before.get("status"), end, error, rows)})
        out[b["id"]] = obj
    return out


# ---------------------------------------------------------------------------------------------
# NOAA currents: the PORTS meter and the predictions


def current_meters(prev: dict, end: datetime, reg: dict) -> dict:
    """The PORTS current meter: speed (cm/s) and direction toward, hourly means by components."""
    out = {}
    for m in reg["currents"]["meters"]:
        before = prev.get(m["id"], {})
        held = _held(before, ["spd_cms", "dir_deg"])
        last_obs, error, rows = before.get("last_obs"), None, 0
        try:
            vals = meters.readings(m["coops_id"], _fetch_start(held, end), end + timedelta(minutes=1))
            rows = len(vals)
            if vals:
                df = pd.DataFrame(vals)
                df["time"] = pd.to_datetime(df["t"], utc=True)
                df = df.set_index("time")
                s = pd.to_numeric(df["s"], errors="coerce").where(lambda v: v.between(0, 400))
                d = np.deg2rad(pd.to_numeric(df["d"], errors="coerce"))
                east, north = (s * np.sin(d)).resample("h").mean(), (s * np.cos(d)).resample("h").mean()
                fresh = pd.DataFrame({"spd_cms": np.hypot(east, north), "dir_deg": (np.rad2deg(np.arctan2(east, north)) + 360) % 360}).dropna(how="all")
                held = _merge(fresh, held, end)
                good = pd.DataFrame({"s": s, "d": pd.to_numeric(df["d"], errors="coerce")}).dropna()
                if not good.empty:
                    last_obs = {"time": iso(good.index[-1]), "spd_cms": round(float(good["s"].iloc[-1]), 1), "dir_deg": int(good["d"].iloc[-1])}
        except Exception as exc:
            log.warning("%s current meter fetch failed: %s", m["id"], exc)
            error = f"{exc.__class__.__name__}: {exc}"
        obj = encode_frame(held, {"spd_cms": 1, "dir_deg": 0})
        obj.update({"last_obs": last_obs, "status": _status(before.get("status"), end, error, rows)})
        out[m["id"]] = obj
    return out


def current_predictions(prev: dict, end: datetime, reg: dict) -> dict:
    """NOAA's predicted tidal current at each station, a day back to two ahead (piscataqua.current_part)."""
    out = {}
    # On the hour: NOAA returns predictions at the start time's own minutes, and the 30-minute grid
    # (piscataqua._grid) sits on :00 and :30, so a start at 18:14 would leave every value off the grid.
    hour = pd.Timestamp(end).floor("h").to_pydatetime()
    start, stop = hour - timedelta(hours=PREDICTION_BACK_H), hour + timedelta(hours=PREDICTION_AHEAD_H)
    for p in reg["currents"]["predictions"]:
        try:
            out[p["id"]] = piscataqua.current_part(start, stop, p)
        except Exception as exc:  # predictions do not change: keep the previous ones
            log.warning("%s current predictions failed: %s", p["id"], exc)
            if p["id"] in prev:
                out[p["id"]] = prev[p["id"]]
    return out


# ---------------------------------------------------------------------------------------------
# The jobs


def _shelf_currents(store: Store, prev: dict | None, end: datetime) -> dict:
    from . import shelf_currents, tiles

    ts = tiles.store_for(store.root)
    if ts is None:
        raise RuntimeError("no tile store configured (LHZN_BLUE_TILES)")
    return shelf_currents.live(ts, end, prev=prev)


def live(store: Store, end: datetime | None = None) -> list[str]:
    """Refresh live.json: every part fetched, each keeping its previous copy on failure. Returns the failures."""
    end = end or now_utc()
    reg = load()
    rel = key(reg, "live.json")
    prev = store.read_json(rel) or {}
    server = Erddap(NERACOOS_URL, budget=80)
    failed, doc = [], {"schema": SCHEMA, "waterway": reg["waterway"]["id"], "generated_at": iso(end)}
    parts = {
        "shore": lambda: shore.live(prev.get("shore"), end, registry=reg["shore"]),
        "current_meters": lambda: current_meters(prev.get("current_meters") or {}, end, reg),
        "current_predictions": lambda: current_predictions(prev.get("current_predictions") or {}, end, reg),
        "levels": lambda: levels(prev.get("levels") or {}, end, reg, server),
        "buoys": lambda: buoys(prev.get("buoys") or {}, end, reg, server),
        "ndbc_buoys": lambda: ndbc_buoys(prev.get("ndbc_buoys") or {}, end, reg),
        "rivers": lambda: rivers.live(prev.get("rivers"), end, registry=reg["rivers"]),
        "asos": lambda: asos.live(prev.get("asos"), end, registry=reg["asos"]),
        # NWS's marine warnings and advisories in force for the region's zone, for the page's banner: in live.json, so
        # the banner costs no write of its own.
        "advisories": lambda: advisories.now(reg["advisories"]["zones"], reg["advisories"]["office"]),
        # The shelf's current meters and profilers: year files and the station list on the tile store (R2), so the
        # hours cost no Workers KV write; their newest reading and poll status ride in live.json.
        "shelf_currents": lambda: _shelf_currents(store, prev.get("shelf_currents"), end),
    }
    # The registry's parts only ("currents" holds both the meters and the predictions).
    needs = {"current_meters": "currents", "current_predictions": "currents"}
    parts = {name: run for name, run in parts.items() if needs.get(name, name) in reg}
    for name, run in parts.items():
        try:
            doc[name] = run()
        except Exception as exc:
            outages.record(failed, f"region {name}", exc, log)
            if name in prev:
                doc[name] = prev[name]
    log.info("region live: %s", server.summary())
    store.write_json(rel, doc, max_age=300)
    if ndbc_history_days(reg) and doc.get("ndbc_buoys"):
        try:
            ndbc_history_daily(store, reg, doc["ndbc_buoys"], end)
        except Exception as exc:
            outages.record(failed, "region ndbc-history", exc, log)
    return failed


# ---------------------------------------------------------------------------------------------
# NDBC buoys' longer record (the Northeast Shelf): hourly water temperature, F, for ndbc_history_days

NDBC_HISTORY = "ndbc-history.json"


def ndbc_history_days(reg: dict) -> int | None:
    """How many days of the NDBC buoys' hourly water temperature the region keeps; None: none (live.json's window only)."""
    return reg["waterway"].get("ndbc_history_days")


def _water(obj: dict | None) -> pd.Series:
    """An encoded frame's hourly water temperature (F), empty when it has none."""
    frame = _held(obj or {}, ["water_f"])
    return frame["water_f"].dropna() if "water_f" in frame else pd.Series(dtype=float)


def ndbc_history_doc(reg: dict, end: datetime, prev: dict, fresh: dict[str, pd.Series]) -> dict:
    """The history file: per buoy the held hours with ``fresh`` over them (a newer read wins), cut to the window."""
    days = ndbc_history_days(reg)
    start = pd.Timestamp(end).floor("h") - pd.Timedelta(days=days)
    held_all = prev.get("ndbc_buoys") or {}
    out = {}
    for b in reg["ndbc_buoys"]:
        held, new = _water(held_all.get(b["id"])), fresh.get(b["id"])
        s = held if new is None or new.empty else new if held.empty else new.combine_first(held)
        s = s[s.index >= start] if not s.empty else s
        out[b["id"]] = encode_frame(s.rename("water_f").to_frame()) if not s.empty else {"t0": None, "step": 3600}
    return {"schema": SCHEMA, "waterway": reg["waterway"]["id"], "generated_at": iso(end), "window_days": days, "ndbc_buoys": out}


def ndbc_history_daily(store: Store, reg: dict, live_buoys: dict, end: datetime) -> bool:
    """Once a UTC day (the first live run of it), each buoy's live window into the history file. Returns whether it
    wrote."""
    rel = key(reg, NDBC_HISTORY)
    prev = store.read_json(rel) or {}
    if str(prev.get("generated_at", ""))[:10] == iso(end)[:10]:
        return False
    fresh = {bid: _water(obj) for bid, obj in live_buoys.items()}
    store.write_json(rel, ndbc_history_doc(reg, end, prev, fresh), max_age=3600)
    return True


def ndbc_backfill(store: Store, first: str, last: str, end: datetime | None = None, get=None) -> list[str]:
    """Past hourly water temperature, FIRST to LAST (UTC days, inclusive), from NDBC's files (insitukit.ndbc.fetch: each
    month from its monthly file, else the year's, else the real-time file), through the live window's own processing
    (ndbc_frame: range and spike tests, hourly means), into the history file: one write. A buoy NDBC has nothing for
    keeps what is held. ``get(url)`` stands in for the network in tests. Returns the faults."""
    from insitukit import ndbc

    end = end or now_utc()
    reg = load()
    if not ndbc_history_days(reg):
        raise ValueError(f"{reg['waterway']['id']} keeps no NDBC history (waterway.ndbc_history_days)")
    rel = key(reg, NDBC_HISTORY)
    prev = store.read_json(rel) or {}
    t0 = pd.Timestamp(first, tz="UTC")
    t1 = min(pd.Timestamp(last, tz="UTC") + pd.Timedelta(days=1), pd.Timestamp(end))
    failed: list[str] = []
    fresh: dict[str, pd.Series] = {}
    for b in reg["ndbc_buoys"]:
        try:
            df = ndbc.fetch(b["ndbc_id"], t0.to_pydatetime(), t1.to_pydatetime(), get=get)
            frame, _ = ndbc_frame(df)
            s = frame["water_f"].dropna() if "water_f" in frame else pd.Series(dtype=float)
            fresh[b["id"]] = s
            log.info("%s: %d hours of water temperature from %s", b["id"], len(s), ", ".join(df.attrs.get("sources", [])) or "no file")
        except Exception as exc:  # keep what is held for this buoy
            outages.record(failed, f"region ndbc-backfill {b['id']}", exc, log)
    store.write_json(rel, ndbc_history_doc(reg, end, prev, fresh), max_age=3600)
    return failed


# The buoys' whole record as daily values, for the year-on-year views: (the dataset's column, ours, how a day is
# summarised, the QARTOD flag to filter on). ERDDAP does the daily step itself (orderByMean / orderByMax).
BUOY_DAILY = [
    ("temperature", "water_f", "Mean", "temperature_QARTOD_agg"),
    ("salinity", "salinity", "Mean", "salinity_QARTOD_agg"),
    ("oxygen", "oxygen", "Mean", "oxygen_QARTOD_agg"),
    ("chlorophyll", "chl", "Mean", "chlorophyll_QARTOD_agg"),
    ("turbidity", "turb", "Mean", "turbidity_QARTOD_agg"),
    ("wspd", "wind_kt", "Mean", "wspd_QARTOD_agg"),
    ("wgust", "gust_kt", "Max", "wgust_QARTOD_agg"),
    ("airtemp", "air_f", "Mean", "airtemp_QARTOD_agg"),
    ("atmospheric_pressure", "pressure_mb", "Mean", None),
]
DAILY_RANGES = {"water_f": (28.0, 95.0), "air_f": (-22.0, 113.0), "wind_kt": (0.0, 100.0), "gust_kt": (0.0, 150.0),
                "pressure_mb": (900.0, 1080.0), **RANGES}
DAILY_REFETCH_DAYS = 10  # each run asks again for the last 10 days (late and revised records)


def _daily_values(server: Erddap, ds: str, src: str, how: str, flag: str | None, start: datetime, end: datetime) -> pd.Series:
    """One variable's daily mean (or max) from ``start``, with the operator's suspect and failed values left out."""
    stamp = lambda ts: pd.Timestamp(ts).strftime("%Y-%m-%dT%H:%M:%SZ")  # noqa: E731
    # NaN != 3 holds in ERDDAP, so records from before the flags existed are kept.
    cut = f"&{flag}!=3&{flag}!=4" if flag else ""
    # orderByMean averages every column per day; orderByMax keeps the row with each day's largest value of the last
    # variable named, so it is named there.
    group = "time/1day" if how == "Mean" else f"time/1day,{src}"
    url = f'{server.base_url}/tabledap/{ds}.csv?time,{src}&time%3E={stamp(start)}&time%3C{stamp(end)}{cut}&orderBy{how}(%22{group}%22)'
    resp = server._get(url, timeout=180)
    if resp is None:
        return pd.Series(dtype=float)
    df = pd.read_csv(io.StringIO(resp.text), skiprows=[1])
    idx = pd.to_datetime(df["time"], utc=True).dt.floor("D")
    return pd.Series(pd.to_numeric(df[src], errors="coerce").to_numpy(), index=idx).dropna()


def _encode_days(frame: pd.DataFrame, decimals: dict[str, int]) -> dict:
    if frame.empty:
        return {"t0": None, "step": DAY_S}
    full = frame.reindex(pd.date_range(frame.index[0], frame.index[-1], freq="D"))
    out: dict = {"t0": iso(full.index[0]), "step": DAY_S}
    for col in full.columns:
        out[col] = [None if pd.isna(v) else round(float(v), decimals.get(col, 1)) for v in full[col]]
    return out


def _decode_days(obj: dict | None) -> pd.DataFrame:
    if not obj or not obj.get("t0"):
        return pd.DataFrame(index=pd.DatetimeIndex([], tz="UTC"), dtype=float)
    cols = [k for k, v in obj.items() if isinstance(v, list)]
    idx = pd.date_range(pd.Timestamp(obj["t0"]), periods=len(obj[cols[0]]), freq="D") if cols else []
    return pd.DataFrame({c: pd.to_numeric(pd.Series(obj[c], index=idx), errors="coerce") for c in cols}).dropna(how="all")


def buoy_history(prev: dict, end: datetime, reg: dict, server: Erddap) -> dict:
    """Each buoy's daily values for its whole record (the first run fetches it all, later runs the last days)."""
    out = {}
    for b in reg["buoys"]:
        before = prev.get(b["id"], {})
        held = _decode_days(before)
        first = pd.Timestamp(b.get("record_start", "2000-01-01T00:00:00Z"))
        start = first if held.empty else held.index[-1] - pd.Timedelta(days=DAILY_REFETCH_DAYS)
        fresh: dict[str, pd.Series] = {}
        error = None
        for src, ours, how, flag in BUOY_DAILY:
            try:
                s = _daily_values(server, b["dataset"], src, how, flag, start.to_pydatetime(), end)
            except Exception as exc:  # keep what we hold for this variable
                log.warning("%s %s daily fetch failed: %s", b["id"], src, exc)
                error = f"{src}: {exc.__class__.__name__}: {exc}"
                continue
            if ours in ("water_f", "air_f"):
                s = s * 9 / 5 + 32
            elif ours in ("wind_kt", "gust_kt"):
                s = s * MS_TO_KT
            elif ours == "pressure_mb" and b.get("pressure_unit") == "bar":
                s = s * 1000.0
            lo, hi = DAILY_RANGES[ours]
            fresh[ours] = s.where(s.between(lo, hi)).dropna()
        new = pd.DataFrame(fresh)
        frame = new.combine_first(held) if not held.empty else new
        obj = _encode_days(frame.sort_index(), {"salinity": 2, "chl": 2, "oxygen": 1})
        obj.update({"oxygen_unit": b["oxygen_unit"], "status": _status(before.get("status"), end, error)})
        out[b["id"]] = obj
    return out


def daily(store: Store, end: datetime | None = None) -> list[str]:
    """Refresh history.json: the rivers' daily record since 1990 and their day-of-year percentiles, and each buoy's
    daily record (one file, one write a day)."""
    end = end or now_utc()
    reg = load()
    rel = key(reg, "history.json")
    prev = store.read_json(rel) or {}
    failed = []
    if not ("rivers" in reg or "buoys" in reg):
        return failed  # no daily records in this registry (the shelf's buoys keep their 30-day window in live.json)
    doc = {"schema": SCHEMA, "waterway": reg["waterway"]["id"], "generated_at": iso(end)}
    try:
        doc["rivers"] = rivers.history(prev.get("rivers"), end, registry=reg["rivers"])
    except Exception as exc:
        outages.record(failed, "region rivers-history", exc, log)
        if "rivers" in prev:
            doc["rivers"] = prev["rivers"]
    server = Erddap(NERACOOS_URL, budget=60)
    try:
        doc["buoys"] = buoy_history(prev.get("buoys") or {}, end, reg, server)
    except Exception as exc:
        outages.record(failed, "region buoy-history", exc, log)
        if "buoys" in prev:
            doc["buoys"] = prev["buoys"]
    log.info("region daily: %s", server.summary())
    store.write_json(rel, doc, max_age=3600)
    try:
        tides(store, end, reg)
    except Exception as exc:
        outages.record(failed, "region tides", exc, log)
    return failed


def tides(store: Store, end: datetime | None = None, reg: dict | None = None) -> None:
    """shore-tides.json: NOAA's hourly predictions and highs and lows (with datums and flood levels where the station
    is a gauge) at the registry's shore stations that have predictions. One write a day."""
    reg = reg or load()
    rel = key(reg, "shore-tides.json")
    stations = [s for s in reg["shore"]["stations"] if "predictions" in s.get("products", [])]
    store.write_json(rel, tide_predictions.build(store.read_json(rel), end, stations=stations), max_age=3600)


def publish_fields(store: Store, end: datetime | None = None) -> list[str]:
    """The NECOFS currents over the box (hourly) and the SST raster and its 90-day history, cut to the model's water."""
    end = end or now_utc()
    reg = load()
    if not has_layers(reg):
        return []
    bbox = reg["waterway"]["bbox"]
    failed, water = [], None
    try:
        mesh, data = fields.currents(end, bbox, step_hours=1)
        store.write_json(key(reg, "fields/currents-mesh.json"), mesh, max_age=86400)
        store.write_bytes(key(reg, "fields/currents.bin"), fields.encode_currents(data), max_age=3600)
        water = mesh
    except Exception as exc:
        outages.record(failed, "region currents", exc, log)
        water = store.read_json(key(reg, "fields/currents-mesh.json"))
        if water is None or water.get("bbox") != bbox:
            water = None
    try:
        store.write_json(key(reg, "fields/sst.json"), fields.raster("sst", end, water, bbox), max_age=3600)
    except Exception as exc:
        outages.record(failed, "region sst", exc, log)
    rel = key(reg, "fields/sst-90d.bin")
    try:
        blob, summary = fields.history("sst", store.read_bytes(rel), end, water, bbox)
        store.write_bytes(rel, blob, max_age=3600)
        log.info("region sst history: %s", summary)
    except Exception as exc:
        outages.record(failed, "region sst-90d", exc, log)
    return failed


def publish_wind(store: Store) -> list[str]:
    """The HRRR 10 m wind over the box (with a margin for the map's wider views), then the buoys' HRRR stand-in."""
    reg = load()
    if not has_layers(reg):  # the stations' HRRR forecast, then the fishery-gear bottom temperatures where listed
        failed: list[str] = []
        try:
            hrrr_forecast(store)
        except Exception as exc:
            outages.record(failed, "region forecast-hrrr", exc, log)
        try:
            failed.extend(fleet(store))
        except Exception as exc:  # the held file stays
            outages.record(failed, "region fleet", exc, log)
        return failed
    x0, y0, x1, y1 = reg["waterway"]["bbox"]
    # Wider to the east (to 70.25 W): a wide window's home view reaches past 70.4 W, and the open Gulf adds few cells
    # (NECOFS waves 3,692 to 3,751 nodes, 522 to 531 KB, 2026-12-03).
    box = (x0 - 0.15, y0 - 0.1, x1 + 0.3, y1 + 0.1)
    failed: list[str] = []
    try:
        hrrr_grid.publish(store, key(reg, "fields/hrrr-wind.json"), box, with_near=False)
    except Exception as exc:
        outages.record(failed, "region hrrr-wind", exc, log)
    try:
        standin(store)
    except Exception as exc:
        outages.record(failed, "region hrrr-history", exc, log)
    rel = key(reg, "fields/necofs-waves.json")
    fresh = None
    try:
        doc, summary = wave_grids.region_build(store.read_json(rel), box)
        log.info("region NECOFS waves: %s", summary)
        if doc is not None:
            store.write_json(rel, doc, max_age=3600)
            fresh = doc
    except Exception as exc:  # the held file stays; the page shows the hours it reaches
        outages.record(failed, "region necofs-waves", exc, log)
    try:  # the doc just written, since a KV read right after the write can return the old one
        wind_against_tide(store, reg, waves=fresh)
    except Exception as exc:  # the held file stays
        outages.record(failed, "region wind-against-tide", exc, log)
    try:
        hrrr_forecast(store)
    except Exception as exc:  # the held file stays: its newest cycles reach 48 h
        outages.record(failed, "region forecast-hrrr", exc, log)
    return failed


def fleet(store: Store, end: datetime | None = None) -> list[str]:
    """fleet.json: the registry's fishery-gear and glider bottom temperatures (region_fleet.py); none without a
    ``fleet`` part."""
    from . import region_fleet

    reg = load()
    if "fleet" not in reg:
        return []
    return region_fleet.publish(store, reg, key(reg, "fleet.json"), end)


def wind_against_tide(store: Store, reg: dict, end: datetime | None = None, waves: dict | None = None) -> None:
    """Wind against tide on NECOFS's wave nodes (wat.build_nodes), from the waves doc given (the one publish_wind just
    wrote) or else the held waves file, and the held currents; written only when either is newer than the ones the
    held file was built from."""
    waves = waves or store.read_json(key(reg, "fields/necofs-waves.json"))
    mesh = store.read_json(key(reg, "fields/currents-mesh.json"))
    currents = fields.read_currents(store, key(reg, "fields/currents"))
    if not (waves and mesh and currents):
        log.info("region wind against tide: waves, mesh or currents not held yet")
        return
    rel = key(reg, "fields/wind-against-tide.json")
    doc = wat.build_nodes(store.read_json(rel), waves, currents, mesh, end or now_utc())
    if doc is not None:
        store.write_json(rel, doc, max_age=3600)


# ---------------------------------------------------------------------------------------------
# HRRR at the stations, for the page's outlook and next 48 hours (hrrr_forecast)

FORECAST_LOOKBACK_H = 5  # cycles this recent are tried each run: the job runs every 3 hours, a cycle completes in about 2


def forecast_points(reg: dict) -> dict[str, tuple[float, float]]:
    """Every station the page draws HRRR at: the buoys, shore stations, tide gauges and the airport, {id: (lon, lat)}.
    A registry part is a list of stations or {"stations": [...]}."""
    def stations(part):
        v = reg.get(part) or []
        return v.get("stations", []) if isinstance(v, dict) else v

    return {s["id"]: (s["lon"], s["lat"]) for part in ("buoys", "ndbc_buoys", "shore", "levels", "asos") for s in stations(part)}


def hrrr_forecast(store: Store, end: datetime | None = None, lookback_hours: int = FORECAST_LOOKBACK_H, fetch=None, complete=None) -> list[str]:
    """Refresh forecast-hrrr.json with the complete HRRR cycles of the last ``lookback_hours`` not yet held, each read
    at every station at all of forecast.LEADS and FIELDS (18 h, or 48 h on the 00, 06, 12 and 18 UTC cycles); the
    file keeps forecast.KEEP_HOURS of cycles and a week of the 48 h ones. ``fetch(cycle, points)`` and
    ``complete(cycle)`` stand in for forcingkit in tests. Returns the cycles added."""
    from . import forecast

    end = end or now_utc()
    reg = load()
    rel = key(reg, "forecast-hrrr.json")
    prev = store.read_json(rel)
    held = set((prev or {}).get("cycles", {}))
    pts = forecast_points(reg)
    if fetch is None:
        from forcingkit.fetchers.hrrr_points import fetch_points

        fetch = lambda c, p: fetch_points([c], forecast.LEADS, p, forecast.FIELDS, max_km=forecast.MAX_KM)  # noqa: E731
    complete = complete or forecast.complete
    now = pd.Timestamp(end).tz_localize(None).floor("h")
    recent = [now - pd.Timedelta(hours=h) for h in range(lookback_hours, 0, -1)]
    todo = [c for c in recent if f"{c:%Y-%m-%dT%HZ}" not in held and complete(c)]
    frames = []
    for cycle in todo:
        df = fetch(cycle, pts)
        if df is None or df.empty:
            log.warning("region HRRR %s: no rows", cycle)
            continue
        frames.append(df)
    added = sorted({f"{pd.Timestamp(t):%Y-%m-%d %HZ}" for f in frames for t in f["issue_time"].unique()})
    log.info("region forecast-hrrr: %d cycles tried, added %s", len(todo), added or "none")
    if frames:
        doc = forecast.page_file(prev, pd.concat(frames), end)
        doc["waterway"] = reg["waterway"]["id"]
        doc["source"] = "NOAA HRRR (noaa-hrrr-bdp-pds), read at the region's stations through forcingkit"
        store.write_json(rel, doc, max_age=600)
    return added


# ---------------------------------------------------------------------------------------------
# The buoys' HRRR stand-in: the model's last forecast before each hour, for the hours a buoy is out


STANDIN_COLUMNS = ["wind_kt", "gust_kt", "dir_deg", "air_f", "pressure_mb", "lead_h"]
STANDIN_MAX_CYCLES = 360  # cycles read per run, newest missing hours first (150 took 47 s); a first run fills 15 days
STANDIN_SETTLE_H = 2  # the newest hours are asked for again until their lead-1 cycle has been read


def _standin_missing(held: dict[str, pd.DataFrame], hours: pd.DatetimeIndex) -> pd.DatetimeIndex:
    """The valid hours some buoy lacks, or holds only from a longer lead than 1 h (a later run may find the 1 h one)."""
    out = set()
    for frame in held.values():
        if frame.empty:
            return hours
        f = frame.reindex(hours)
        out.update(hours[f["wind_kt"].isna().to_numpy() | (f["lead_h"].fillna(99) > 1).to_numpy()])
    return pd.DatetimeIndex(sorted(out))


def _standin_fetch(cycles: list[pd.Timestamp], leads: list[int], pts: dict[str, tuple[float, float]]) -> dict[str, pd.DataFrame]:
    from forcingkit.fetchers.hrrr_points import fetch_points

    from . import forecast, hrrr_history

    if not cycles:
        return {}
    rows = fetch_points([c.tz_localize(None) for c in cycles], leads, pts, hrrr_history.FIELDS, max_km=forecast.MAX_KM)
    if rows.empty:
        return {}
    return hrrr_history.frames(hrrr_history._wide_from_rows(rows))


def standin(store: Store, end: datetime | None = None, max_cycles: int = STANDIN_MAX_CYCLES) -> list[str]:
    """Refresh hrrr-history.json: per buoy, HRRR's last forecast before each hour of the last WINDOW_DAYS (lead 1 h, or
    2 or 3 h where the 1 h cycle is missing), as the Sound's hrrr_history.py keeps for its stations. Each run reads
    only the cycles for hours not yet held at lead 1, newest first, at most ``max_cycles``; the rest wait for the next
    run. Returns the buoys written."""
    from . import hrrr_history

    end = end or now_utc()
    reg = load()
    rel = key(reg, "hrrr-history.json")
    prev = (store.read_json(rel) or {}).get("buoys", {})
    pts = {b["id"]: (b["lon"], b["lat"]) for b in reg["buoys"]}
    now = pd.Timestamp(end).floor("h")
    hours = pd.date_range(now - pd.Timedelta(days=WINDOW_DAYS) + pd.Timedelta(hours=1), now, freq="h")
    held = {sid: _held(prev.get(sid, {}), STANDIN_COLUMNS).reindex(columns=STANDIN_COLUMNS) for sid in pts}
    missing = _standin_missing(held, hours)
    want = sorted(missing, reverse=True)[:max_cycles]
    # Lead 1 for every hour wanted; then 2 and 3 h for the hours whose 1 h cycle gave nothing.
    fresh = _standin_fetch([t - pd.Timedelta(hours=1) for t in want], [1], pts)
    got = set().union(*(set(f.index) for f in fresh.values())) if fresh else set()
    left = [t for t in want if t not in got and t < now - pd.Timedelta(hours=STANDIN_SETTLE_H)]
    if left:  # HRRR rarely misses a cycle, so these are few; capped on their own
        cycles = sorted({t - pd.Timedelta(hours=h) for t in left for h in (2, 3)}, reverse=True)[:max_cycles]
        for sid, f in _standin_fetch(cycles, [2, 3], pts).items():
            f = f[f.index.isin(left)]
            fresh[sid] = f.combine_first(fresh[sid]) if sid in fresh else f
    out, written = {}, []
    for sid in pts:
        new = fresh.get(sid, pd.DataFrame(columns=STANDIN_COLUMNS))
        old = held[sid]
        # A held hour is replaced only by a shorter lead.
        if not old.empty and not new.empty:
            both = new.index.intersection(old.index)
            keep_old = both[(old.loc[both, "lead_h"] <= new.loc[both, "lead_h"]).to_numpy()]
            new = new.drop(index=keep_old)
        frame = new.combine_first(old) if not old.empty else new
        frame = frame[frame.index > now - pd.Timedelta(days=WINDOW_DAYS)].reindex(columns=STANDIN_COLUMNS)
        obj = encode_frame(frame.sort_index(), hrrr_history.DECIMALS)
        obj["station"] = sid
        out[sid] = obj
        if not frame.empty:
            written.append(sid)
    log.info("region hrrr-history: %d hours missing, %d cycles read; %s", len(missing), len(want), written)
    store.write_json(rel, {
        "schema": SCHEMA, "waterway": reg["waterway"]["id"], "generated_at": iso(end),
        "source": "NOAA HRRR, read at each buoy through forcingkit; each hour from the most recent cycle before it (lead 1 to 3 h)",
        "label": "model stand-in", "buoys": out,
    }, max_age=3600)
    return written
