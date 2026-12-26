"""Every upstream series the jobs read, with the cadence its provider publishes at and the day we began reading it.

Built from the station registries (``stations/*.json``), so a station added there is measured without an edit here.
Each entry names the series as the receipt ledger does (``src`` and ``ds``, ledger.py). ``cadence_s`` is the interval
the provider publishes at: a day of a series is complete only when it holds 86400 / cadence_s records. Where the
cadence is not fixed (``None``), the reliability job states the interval it observes instead of a completeness figure.
``began`` is the day this site's fetch code for the provider first ran; days before it are not measured. ``audit``
says how the provider's archive is counted: ``history`` (the nightly whole-record refetch already counts every day),
``coops``, ``usgs``, ``neracoos``, ``iem`` (the reliability job counts the archive itself), ``erddap_times``,
``cdip_times``, ``coops_months``, ``usgs_months`` or ``iem_months`` (the reliability job counts the operator's archive
by month over the whole record, upstream.py), ``pass_months`` (counted once from a whole-record fetch of our own,
which wrote the months in upstream.py's format; never fetched again), or
``none`` (no archive to count: models by cycle, alerts).

Where a series' cadence changed over its record, ``extra["cadences"]`` lists ``[first day, seconds]`` pairs in order;
the last one is ``cadence_s``, and days before the first pair are judged at the first pair's cadence.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path

from .build import STATIONS_FILE
from .rivers import DISCHARGE, TURBIDITY

STATIONS_DIR = STATIONS_FILE.parent

# The day each provider's fetch code first ran (its first commit), so the measures start there.
BEGAN = {
    "lisicos": date(2026, 10, 9),
    "coops": date(2026, 10, 9),
    "usgs": date(2026, 10, 9),
    "necofs": date(2026, 10, 9),
    "coastwatch": date(2026, 10, 9),
    "noaa-hrrr": date(2026, 10, 14),
    "nws-alerts": date(2026, 10, 17),
    "nws-nwps": date(2026, 10, 17),
    "iem-asos": date(2026, 10, 18),
    "neracoos": date(2026, 10, 23),
    "noaa-gfs": date(2026, 10, 30),
    "eccc-hrdps": date(2026, 11, 9),
    "ndbc": date(2026, 12, 8),
    "ondeckdata": date(2026, 12, 8),
    "shelf-currents": date(2026, 12, 10),
}
LATER = {"coops-currents": date(2026, 10, 29)}  # series added after their provider's first

# Publication intervals, seconds.
LISICOS_WATER = 900
LISICOS_MET = 900
LISICOS_WAVE = 1200
COOPS = 360
USGS = 900
ASOS = 3600  # the routine report each hour (specials add to it)


@dataclass(frozen=True)
class Source:
    src: str
    ds: str
    label: str
    region: str
    group: str
    kind: str  # obs, model, field, event
    cadence_s: int | None
    began: date
    audit: str
    lat: float | None = None
    lon: float | None = None
    extra: dict = field(default_factory=dict, compare=False, hash=False)

    @property
    def key(self) -> str:
        return f"{self.src}/{self.ds}"

    @property
    def expected_per_day(self) -> int | None:
        return 86400 // self.cadence_s if self.cadence_s else None

    def expected_on(self, day: str) -> int | None:
        """Records expected on a day (ISO), at the cadence in force then (``extra["cadences"]``)."""
        steps = self.extra.get("cadences")
        if not steps or not self.cadence_s:
            return self.expected_per_day
        cad = steps[0][1]
        for since, seconds in steps:
            if day >= since:
                cad = seconds
        return 86400 // cad


def _read(name: str) -> dict:
    return json.loads((STATIONS_DIR / name).read_text())


def _coops(region: str, stations: list[dict], meters: list[dict]) -> list[Source]:
    out = []
    for st in stations:
        for product in st.get("products", []):
            if product == "predictions":
                continue
            out.append(Source("coops", f"{st['coops_id']}/{product}", f"{st['name']}, {product.replace('_', ' ')}", region,
                              "Shore stations", "obs", COOPS, BEGAN["coops"], "coops", st.get("lat"), st.get("lon"),
                              {"station": st["coops_id"], "product": product}))
    for m in meters:
        out.append(Source("coops", f"{m['coops_id']}/currents", f"{m['name']}, currents", region, "Current meters", "obs",
                          COOPS, LATER["coops-currents"], "coops", m.get("lat"), m.get("lon"),
                          {"station": m["coops_id"], "product": "currents"}))
    return out


def _usgs(region: str, gauges: list[dict]) -> list[Source]:
    out = []
    for g in gauges:
        params = [(DISCHARGE, "flow")] + ([(TURBIDITY, "turbidity")] if g.get("turbidity") else [])
        for code, what in params:
            out.append(Source("usgs", f"{g['usgs_id']}/{code}", f"{g['name']}, {what}", region, "Rivers", "obs", USGS,
                              BEGAN["usgs"], "usgs", g.get("lat"), g.get("lon"), {"usgs_id": g["usgs_id"], "parameter": code}))
    return out


def _asos(region: str, stations: list[dict]) -> list[Source]:
    return [Source("iem-asos", s["iem_id"], f"{s['name']}, weather", region, "Airports", "obs", ASOS, BEGAN["iem-asos"],
                   "iem", s.get("lat"), s.get("lon"), {"iem_id": s["iem_id"]}) for s in stations]


def sound() -> list[Source]:
    out = []
    for st in _read("stations.json")["stations"]:
        pos = (st.get("lat"), st.get("lon"))
        for s in st.get("series", []):
            for src in s.get("sources", []):
                if src.get("kind") == "merlin":
                    out.append(Source("lisicos", src["dataset"], f"{st['name']}, {s['label'].lower()} water", "lis",
                                      "Buoys: water", "obs", LISICOS_WATER, BEGAN["lisicos"], "history", *pos))
        if st.get("met", {}).get("dataset"):
            out.append(Source("lisicos", st["met"]["dataset"], f"{st['name']}, weather", "lis", "Buoys: weather", "obs",
                              LISICOS_MET, BEGAN["lisicos"], "history", *pos))
        if st.get("waves", {}).get("sensor") and st["waves"].get("dataset"):
            out.append(Source("lisicos", st["waves"]["dataset"], f"{st['name']}, waves", "lis", "Buoys: waves", "obs",
                              LISICOS_WAVE, BEGAN["lisicos"], "history", *pos))
        if st.get("turbidity", {}).get("dataset"):
            out.append(Source("lisicos", st["turbidity"]["dataset"], f"{st['name']}, turbidity", "lis", "Buoys: water",
                              "obs", LISICOS_WATER, BEGAN["lisicos"], "history", *pos))
    shore = _read("shore.json")
    archived = _coops("lis", shore["stations"], shore.get("meters", []))
    archived += _usgs("lis", _read("rivers.json")["gauges"])
    archived += _asos("lis", _read("asos.json")["stations"])
    return out + [_counted_by_month(s) for s in archived]


# The Sound's CO-OPS, USGS and IEM series are counted on the provider's archive by month over the whole record
# (upstream.py), from each series' first record day. Found 2026-12-08: CO-OPS by a one-day probe per year, then per
# month, then the first month's counts; USGS from its time-series metadata (continuous values from 1990-10-01 at most
# gauges); IEM from its network's archive_begin.
SOUND_FIRST = {
    "coops/8516945/water_temperature": "1998-11-01", "coops/8516945/air_temperature": "1998-11-01",
    "coops/8516945/wind": "1998-11-01", "coops/8516945/air_pressure": "1998-11-01", "coops/8516945/water_level": "1998-11-01",
    "coops/8467150/water_temperature": "1999-03-01", "coops/8467150/air_temperature": "2008-08-01",
    "coops/8467150/wind": "2008-08-01", "coops/8467150/air_pressure": "2008-08-01", "coops/8467150/water_level": "1996-01-01",
    "coops/8465705/water_temperature": "1999-11-01", "coops/8465705/air_temperature": "1999-11-01",
    "coops/8465705/wind": "1999-11-01", "coops/8465705/air_pressure": "1999-11-01", "coops/8465705/water_level": "1999-11-01",
    "coops/8461490/water_temperature": "1995-06-01", "coops/8461490/air_temperature": "2010-04-01",
    "coops/8461490/air_pressure": "2008-11-01", "coops/8461490/water_level": "1996-01-01",
    "coops/nl0101/currents": "2012-10-01",
    "usgs/01302020/00060": "2007-10-01", "usgs/01304000/00060": "2007-10-01", "usgs/01205500/00060": "1990-10-01",
    "usgs/01208500/00060": "1990-10-01", "usgs/01196500/00060": "1990-10-01", "usgs/01184000/00060": "1990-10-01",
    "usgs/01184000/63680": "2019-08-02", "usgs/01122500/00060": "1990-10-01", "usgs/01127500/00060": "1990-10-01",
    "usgs/01127000/00060": "1990-10-01", "usgs/01118500/00060": "1990-10-01",
    "iem-asos/BDR": "1942-12-08", "iem-asos/HVN": "1948-01-01",
}
# Cadence eras, from the first pass's most common spacing per month (runs of 3 months or more, month resolution):
# hourly CO-OPS meteorology and water temperature until 2000 to 2007, hourly or 30-minute USGS values until 1995 to 1997,
# 3-hourly airport reports from 1965.
SOUND_CADENCES: dict[str, list] = {
    "coops/8461490/water_temperature": [["1995-06-01", 3600], ["2007-07-01", 360]],
    "coops/8465705/air_pressure": [["1999-11-01", 3600], ["2004-05-01", 360]],
    "coops/8465705/air_temperature": [["1999-11-01", 3600], ["2004-05-01", 360], ["2005-02-01", 3600], ["2005-06-01", 360]],
    "coops/8465705/water_temperature": [["1999-11-01", 3600], ["2004-05-01", 360]],
    "coops/8465705/wind": [["1999-11-01", 3600], ["2004-07-01", 360]],
    "coops/8467150/water_temperature": [["1999-03-01", 3600], ["2007-02-01", 360]],
    "coops/8516945/air_pressure": [["1998-11-01", 360], ["1999-03-01", 3600], ["2002-03-01", 360]],
    "coops/8516945/air_temperature": [["1998-11-01", 360], ["1999-03-01", 3600], ["2002-03-01", 360]],
    "coops/8516945/water_temperature": [["1998-11-01", 360], ["1999-03-01", 3600], ["2000-10-01", 360]],
    "coops/8516945/wind": [["1998-11-01", 3600], ["2002-05-01", 360]],
    "usgs/01118500/00060": [["1990-10-01", 3600], ["1997-07-01", 900]],
    "usgs/01122500/00060": [["1990-10-01", 1800], ["1995-10-01", 900]],
    "usgs/01127500/00060": [["1990-10-01", 1800], ["1997-06-01", 900]],
    "usgs/01196500/00060": [["1990-10-01", 1800], ["1995-10-01", 900]],
    "iem-asos/BDR": [["1942-12-08", 3600], ["1965-03-01", 10800], ["1970-01-01", 3600]],
    "iem-asos/HVN": [["1948-01-01", 3600], ["1965-01-01", 10800], ["1973-01-01", 3600]],
}
MONTH_METHODS = {"coops": "coops_months", "usgs": "usgs_months", "iem-asos": "iem_months"}


def _counted_by_month(s: Source) -> Source:
    """A Sound series with a first record day in SOUND_FIRST, moved from the nightly 75-day audit to the month counts."""
    first = SOUND_FIRST.get(s.key)
    if first is None:
        return s
    method = MONTH_METHODS[s.src]
    cad = SOUND_CADENCES.get(s.key)
    extra = {**s.extra, "upstream": {"method": method, "first": first, **s.extra}, **({"cadences": cad} if cad else {})}
    return Source(s.src, s.ds, s.label, s.region, s.group, s.kind, s.cadence_s, s.began, method, s.lat, s.lon, extra)


def region() -> list[Source]:
    reg = _read("piscataqua-region.json")
    out = []
    for g in reg.get("levels", []):
        out.append(Source("neracoos", g["dataset"], f"{g['name']}, water level", "pisc", "Water levels", "obs", None,
                          BEGAN["neracoos"], "neracoos", g.get("lat"), g.get("lon"), {"columns": [g["column"]]}))
    for b in reg.get("buoys", []):
        out.append(Source("neracoos", b["dataset"], f"{b['name']}", "pisc", "Buoys", "obs", None, BEGAN["neracoos"],
                          "neracoos", b.get("lat"), b.get("lon")))
    out += _coops("pisc", reg.get("shore", {}).get("stations", []), reg.get("currents", {}).get("meters", []))
    out += _usgs("pisc", reg.get("rivers", {}).get("gauges", []))
    out += _asos("pisc", reg.get("asos", {}).get("stations", []))
    return out


# Northeast Shelf (stations/northeast-shelf.json). The jobs read every buoy from NDBC's real-time files (ledger source
# ``ndbc``); upstream completeness is counted on the operator's own archive where it runs one, so an NDBC outage does
# not read as a gap. Server, dataset and first record day verified with time-only queries on 2026-12-08
# (one request at a time).
NERACOOS_ERDDAP = "https://data.neracoos.org/erddap"
COASTWATCH_ERDDAP = "https://coastwatch.pfeg.noaa.gov/erddap"
CDIP_THREDDS = "https://thredds.cdip.ucsd.edu/thredds"
NERACOOS_MOORINGS = {"44037": ("M01", "2003-07-09"), "44034": ("I01", "2001-07-24"), "44032": ("E01", "2001-07-09"),
                     "44030": ("B01", "2002-03-28"), "44029": ("A01", "2002-03-08")}
CDIP_STATIONS = {"44098": "160", "44097": "154", "44091": "209", "44099": "147", "44100": "430", "44095": "192"}
CDIP_FIRST = {"160": "2008-09-11", "154": "2009-10-21", "209": "2014-12-05", "147": "2008-06-23", "430": "2008-05-22",
              "192": "2012-04-08"}
COASTWATCH_FIRST = {"44027": "2003-05-19", "44007": "1982-02-16", "44013": "1984-08-09", "44011": "1984-05-23",
                    "44008": "1982-08-18", "44025": "1975-10-24", "44065": "2008-10-30", "44009": "1984-01-04",
                    "44014": "1990-10-01", "41025": "2003-03-28",
                    # the Chesapeake's CBIBS buoys and the Navy's Thimble Shoal buoy (2026-12-10)
                    "44080": "2025-06-03", "44063": "2010-05-14", "44062": "2010-07-29", "44042": "2007-09-01",
                    "44058": "2008-11-01", "44072": "2016-07-21", "44087": "2018-08-08"}
FLEET_FIRST = {"fishbot_realtime": "2000-01-15", "fixed_gear_oceanography": "2014-01-24",
               "demersal_gliders_aggregated": "2012-10-25", "mobile_gear_oceanography": "2023-07-31",
               "shelf_fleet_profiles_1m_binned": "2014-11-29"}
# cwwcNDBCMet's value columns: the dataset inserts an all-missing row at each gap, so a record is a row with a value.
NDBC_COLUMNS = ["WD", "WSPD", "GST", "WVHT", "DPD", "APD", "MWD", "BAR", "ATMP", "WTMP", "DEWP", "VIS", "PTDY", "TIDE"]
NDBC_MET = 600  # 10-minute met records (realtime2; on cwwcNDBCMet from 2017 to 2022 by buoy, hourly before)
NERACOOS_MET = 600  # time_coverage_resolution PT10M
# The _met datasets list every 10-minute slot back to 2001 (I01 on 2002-06-01: 144 rows, 24 with a value), so a record
# is a row with a value here too.
NERACOOS_MET_COLUMNS = ["wind_speed", "wind_gust", "wind_direction", "air_temperature", "barometric_pressure", "visibility"]
CDIP_WAVE = 1800  # one spectrum each half hour
# Cadence steps per buoy: each month's most common spacing on the upstream archive, a step kept when it held three
# months or more and was finer than every step before it (first pass, 2026-12-08). Coarser spells later in a record
# (44030 hourly Feb to Aug 2020, 44011 three-hourly in 1989, 44025 half-hourly since Oct 2026) stay judged at the
# finer cadence, so they read as incomplete. CDIP: 30 minutes throughout.
SHELF_CADENCES: dict[str, list] = {
    "41025": [["2003-03-28", 3600], ["2017-11-01", 600]],
    "44007": [["1982-02-16", 3600], ["2020-11-01", 600]],
    "44008": [["1982-08-18", 3600], ["2019-05-01", 600]],
    "44009": [["1984-01-04", 3600], ["2021-07-01", 600]],
    "44011": [["1984-05-23", 3600], ["2019-05-01", 600]],
    "44013": [["1984-08-09", 3600], ["2020-11-01", 600]],
    "44014": [["1990-10-01", 3600], ["2020-05-01", 600]],
    "44025": [["1975-10-24", 3600], ["2020-05-01", 600]],
    "44027": [["2003-05-19", 3600], ["2022-09-01", 600]],
    "44029": [["2002-03-08", 3600], ["2006-09-01", 1800], ["2007-10-01", 600]],
    "44030": [["2002-03-28", 3600], ["2006-09-01", 1800], ["2007-10-01", 600]],
    "44032": [["2001-07-09", 3600], ["2006-09-01", 1800], ["2007-05-01", 600]],
    "44034": [["2001-07-24", 3600], ["2006-09-01", 1800], ["2007-05-01", 600]],
    "44037": [["2003-07-09", 3600], ["2006-09-01", 1800], ["2007-05-01", 600]],
    "44065": [["2008-10-30", 3600], ["2018-02-01", 600]],
}


def shelf() -> list[Source]:
    reg = _read("northeast-shelf.json")
    out = []
    for b in reg.get("ndbc_buoys", []):
        sid, pos = b["ndbc_id"], (b.get("lat"), b.get("lon"))
        if sid in NERACOOS_MOORINGS:
            mooring, first = NERACOOS_MOORINGS[sid]
            up = {"method": "erddap_times", "server": NERACOOS_ERDDAP, "dataset": f"{mooring}_met",
                  "columns": NERACOOS_MET_COLUMNS, "first": first}
            group, cadence = "Buoys: NERACOOS", NERACOOS_MET
        elif sid in CDIP_STATIONS:
            st = CDIP_STATIONS[sid]
            up = {"method": "cdip_times", "server": CDIP_THREDDS, "station": st, "first": CDIP_FIRST[st]}
            group, cadence = "Buoys: CDIP waves", CDIP_WAVE
        else:
            up = {"method": "erddap_times", "server": COASTWATCH_ERDDAP, "dataset": "cwwcNDBCMet",
                  "where": {"station": sid}, "columns": NDBC_COLUMNS, "first": COASTWATCH_FIRST[sid], "recent": "ndbc"}
            group, cadence = "Buoys: NDBC", NDBC_MET
        cad = SHELF_CADENCES.get(sid)
        out.append(Source("ndbc", sid, f"{b['name']} ({sid})", "nes", group, "obs", cadence, BEGAN["ndbc"],
                          up["method"], *pos, {"upstream": up, "operator": b.get("operator"), **({"cadences": cad} if cad else {})}))
    fleet = reg.get("fleet", {})
    for f in fleet.get("sources", []):
        up = {"method": "erddap_times", "server": fleet["server"], "dataset": f["dataset"], "count": "temperature",
              "first": FLEET_FIRST[f["dataset"]]}
        out.append(Source("ondeckdata", f["dataset"], f["name"], "nes", "Bottom temperature, fleet", "obs", None,
                          BEGAN["ondeckdata"], "erddap_times", extra={"upstream": up, "operator": f.get("operator")}))
    return out


# The shelf's current meters and profilers, reporting and stopped (stations/shelf-currents.json, built by
# shelf_currents_registry.py; jobs: shelf_currents.py), named as shelf_currents.ledger_series names their polls.
# Reporting CO-OPS meters are counted by month over the whole record as the Sound's are (``coops_months``); the first
# history pass seeds the months it holds (shelf_currents.write_upstream), so the nights fetch only the recent months
# and recount one past month at a time. Datasets on the NERACOOS and OOI ERDDAP servers are counted there over the
# whole record (time only, ``distinct()`` where a record holds one row per depth). The rest are counted once by the
# first history pass from its own chunks (``pass_months``): the CDIP hull meter's times are only in its deployment
# files, CO-OPS keeps no archive listing for a stopped meter, and NDBC's profiles are yearly text files.
CURRENTS_GROUPS = {"coops": "Current meters: CO-OPS", "neracoos": "Current meters: NERACOOS", "ooi": "Current meters: OOI",
                   "cdip": "Current meters: CDIP", "ndbc": "Current meters: NDBC"}
CURRENTS_ROWS = ("uv", "speed_dir", "ooi_adcp")  # dataset forms with one row per depth for each record


def shelf_currents() -> list[Source]:
    part = _read("northeast-shelf.json").get("shelf_currents")
    if not part:
        return []
    out = []
    for st in _read(part["registry"])["stations"]:
        acc, pos, group = st["access"], (st.get("lat"), st.get("lon")), CURRENTS_GROUPS[st["src"]]
        live = st.get("status") == "live"
        began = date.fromisoformat(st["added"]) if st.get("added") else BEGAN["shelf-currents"]
        extra = {"station_id": st["id"], "operator": st.get("operator")}
        if st["src"] in ("neracoos", "ooi"):
            sets = acc["datasets"]
            for d in sets:
                up = {"method": "erddap_times", "server": d["server"], "dataset": d["dataset"], "first": d["first"][:10]}
                if d.get("form") in CURRENTS_ROWS:
                    up["distinct"] = True
                else:  # one row per record: a row counts where it holds a velocity
                    up["columns"] = [c for c in d["columns"] if c not in ("time", "depth", "z") and "qc" not in c]
                if not live:
                    up["last"] = d["last"][:10]
                label = f"{st['name']}, currents" + (f" ({d['dataset']})" if len(sets) > 1 else "")
                out.append(Source(st["src"], d["dataset"], label, "nes", group, "obs", st.get("cadence_s"),
                                  began, "erddap_times", *pos, {**extra, "upstream": up}))
            continue
        if st["src"] == "coops":
            src, ds = "coops", f"{acc['station']}/currents"
        elif st["src"] == "cdip":
            src, ds = "cdip", f"{acc['station']}p1/acm"
        else:
            src, ds = "ndbc", f"{st['id'].split('-', 1)[1]}/adcp"
        if src == "coops" and live:
            co = {"station": acc["station"], "product": "currents"}
            # A meter the Sound counts too (Groton) keeps the Sound's first day: both rows read one set of month files.
            up = {"method": "coops_months", "first": SOUND_FIRST.get(f"{src}/{ds}", st["first"]), **co}
            out.append(Source(src, ds, f"{st['name']}, currents", "nes", group, "obs", st.get("cadence_s"),
                              began, "coops_months", *pos, {**extra, **co, "upstream": up}))
            continue
        up = {"method": "pass_months", "first": st["first"], **({} if live else {"last": st["last"]})}
        out.append(Source(src, ds, f"{st['name']}, currents", "nes", group, "obs", st.get("cadence_s"),
                          began, "pass_months", *pos, {**extra, "upstream": up}))
    return out


def models() -> list[Source]:
    """Sources read by cycle or by daily file: each poll counts toward uptime; cycles date their publication."""
    return [
        Source("noaa-hrrr", "points", "HRRR at the stations", "lis", "Models", "model", 3600, BEGAN["noaa-hrrr"], "none"),
        Source("noaa-gfs", "points", "GFS at the stations", "lis", "Models", "model", 21600, BEGAN["noaa-gfs"], "none"),
        Source("eccc-hrdps", "points", "HRDPS at the stations", "lis", "Models", "model", 21600, BEGAN["eccc-hrdps"], "none"),
        Source("nws-nwps", "okx-cg1", "NWPS waves", "lis", "Models", "model", 43200, BEGAN["nws-nwps"], "none"),
        Source("necofs", "gom7-forecast", "NECOFS surface currents", "lis", "Models", "field", None, BEGAN["necofs"], "none"),
        Source("coastwatch", "sst", "Satellite SST (MUR)", "lis", "Satellite", "field", None, BEGAN["coastwatch"], "none"),
        Source("coastwatch", "chl", "Satellite chlorophyll", "lis", "Satellite", "field", None, BEGAN["coastwatch"], "none"),
        Source("coastwatch", "kd490", "Satellite Kd490", "lis", "Satellite", "field", None, BEGAN["coastwatch"], "none"),
    ]


# Model and satellite archives: what each provider holds of its own record, counted by upstream.py over the whole
# record (a cycle, an output time or a day file is a record). No poll of ours carries these keys, so they measure
# upstream only. Servers, first records and layouts checked with single requests on 2026-12-08.
ARCHIVES_BEGAN = date(2026, 12, 8)
SMAST = "http://www.smast.umassd.edu:8080/thredds"
DOPPIO_TDS = "https://tds.marine.rutgers.edu/thredds/dodsC/roms/doppio"
CW_NOAA = "https://coastwatch.noaa.gov/erddap"
CMR = "https://cmr.earthdata.nasa.gov"
VIIRS = ("NPP", "N20", "N21")  # the order forcingkit reads them in; a day counts if any holds it
NECOFS_HINDCAST_YEARS = range(2017, 2025)  # the GOM7-mesh years, one folder each; 1978 to 2016 are gom3_YYYYMM.nc


def _viirs(product: str) -> list[dict]:
    names = {"NPP": f"noaacwNPPVIIRS{product}SectorVYDaily"}
    names.update({sat: f"noaacw{sat}VIIRS{product}SectorUSDaily" for sat in ("N20", "N21")})
    return [{"server": CW_NOAA, "dataset": names[sat]} for sat in VIIRS]


def archives() -> list[Source]:
    def a(src, ds, label, region, group, kind, cadence, up):
        return Source(src, ds, label, region, group, kind, cadence, ARCHIVES_BEGAN, up["method"], extra={"upstream": up})

    hourly = r"^(?P<h>\d{2})/$"
    hind = f"{SMAST}/catalog/models/fvcom/NECOFS/Archive/Seaplan_33_Hindcast_v1"
    return [
        a("noaa-hrrr", "aws-archive", "HRRR cycles, AWS archive", "lis", "Model archives", "model", 3600,
          {"method": "s3_cycles", "server": "https://noaa-hrrr-bdp-pds.s3.amazonaws.com", "per": "month",
           "prefix": "hrrr.{ym}", "delimiter": "z", "pattern": r"^hrrr\.(?P<d>\d{8})/conus/hrrr\.t(?P<h>\d{2})z$",
           "first": "2014-07-30"}),
        a("eccc-hrdps", "datamart", "HRDPS cycles, MSC Datamart (30 days kept)", "lis", "Model archives", "model", 21600,
          {"method": "listing", "per": "day", "keep_days": 28, "pattern": hourly, "first": "2026-11-10",
           "urls": ["https://dd.weather.gc.ca/{ymd}/WXO-DD/model_hrdps/continental/2.5km/"]}),
        a("nws-nwps", "nomads-okx", "NWPS OKX cycles, NOMADS (5 days kept)", "lis", "Model archives", "model", 43200,
          {"method": "listing", "per": "day", "keep_days": 4, "pattern": hourly, "first": "2026-12-04",
           "urls": ["https://nomads.ncep.noaa.gov/pub/data/nccf/com/nwps/prod/er.{ymd}/okx/"]}),
        a("necofs", "gom7-archive", "NECOFS GOM7 daily archive, SMAST", "lis", "Model archives", "field", 86400,
          {"method": "listing", "per": "whole", "shift_days": -1, "first": "2024-12-31",
           "pattern": r"^NECOFS_GOM7_(?P<d>\d{4}_\d{2}_\d{2})\.nc$",
           "urls": [f"{SMAST}/catalog/models/fvcom/NECOFS/Archive/necofs_history/catalog.xml"]}),
        a("hfradar", "usegc-1km", "HF radar currents 1 km, NDBC (about 92 days kept)", "lis", "Model archives", "field", 3600,
          {"method": "grid_times", "per": "whole", "rolling": True, "first": "2026-09-09",
           "axes": [{"url": "https://dods.ndbc.noaa.gov/thredds/dodsC/hfradar_usegc_1km", "var": "time",
                     "units": "seconds since 1970-01-01"}]}),
        # MUR is read from PO.DAAC (forcingkit 0.31), so its archive is counted there: one granule a day, named for
        # its 09:00 UTC center (the granule runs 21:00 to 21:00).
        a("podaac", "mur-archive", "MUR SST, NASA PO.DAAC", "lis", "Satellite archives", "field", 86400,
          {"method": "cmr_granules", "server": CMR, "collection": "C1996881146-POCLOUD", "per": "month",
           "first": "2002-06-01", "pattern": r"^(?P<d>\d{8})090000-JPL-L4_GHRSST-SSTfnd-MUR-GLOB"}),
        a("coastwatch", "chl-archive", "VIIRS chlorophyll (SNPP, NOAA-20, NOAA-21), CoastWatch", "lis", "Satellite archives",
          "field", 86400, {"method": "grid_times", "per": "whole", "per_day": True, "first": "2026-02-01", "axes": _viirs("chla")}),
        a("coastwatch", "kd490-archive", "VIIRS Kd490 (SNPP, NOAA-20, NOAA-21), CoastWatch", "lis", "Satellite archives",
          "field", 86400, {"method": "grid_times", "per": "whole", "per_day": True, "first": "2026-02-01", "axes": _viirs("kd490")}),
        a("doppio", "realtime", "DOPPIO forecast archive (best time series), Rutgers", "shelf", "Model archives", "field", 3600,
          {"method": "grid_times", "per": "whole", "first": "2017-11-02",
           "axes": [{"url": f"{DOPPIO_TDS}/2017_da/his/History_Best", "var": "time", "units": "hours since 2017-11-01 00:00:00"}]}),
        a("doppio", "reanalysis", "DOPPIO reanalysis 2007 to 2024, Rutgers", "shelf", "Model archives", "field", 3600,
          {"method": "grid_times", "per": "whole", "first": "2007-01-02", "last": "2024-12-30",
           "axes": [{"url": f"{DOPPIO_TDS}/DopAnV3R3-ini2007_da/his", "var": "ocean_time",
                     "units": "seconds since 2006-01-01 00:00:00"}]}),
        # The hindcast's hours are not counted: one file's time axis took about 115 s at SMAST on 2026-12-08, so a
        # month counts as held when its file is listed.
        a("necofs", "hindcast", "NECOFS hindcast 1978 to 2024 (monthly files), SMAST", "shelf", "Model archives", "field",
          None, {"method": "listing", "per": "whole", "first": "1978-01-01", "last": "2024-12-31",
                 "pattern": r"^(?:gom3|NECOFS)_(?P<m>\d{6})\.nc$",
                 "urls": [f"{hind}/catalog.xml", *(f"{hind}/necofs_{y}/catalog.xml" for y in NECOFS_HINDCAST_YEARS)]}),
        # Last: its first pass lists one day per request (about 2,200), so it takes what is left of the run budget.
        a("noaa-gfs", "aws-archive", "GFS cycles, AWS archive", "lis", "Model archives", "model", 21600,
          {"method": "s3_cycles", "server": "https://noaa-gfs-bdp-pds.s3.amazonaws.com", "per": "day",
           "prefix": "gfs.{ymd}/", "delimiter": "/", "pattern": r"^gfs\.(?P<d>\d{8})/(?P<h>\d{2})/$", "first": "2021-01-01"}),
    ]


def all_sources() -> list[Source]:
    seen, out = set(), []
    for s in sound() + region() + shelf() + shelf_currents() + models() + archives():
        if (s.key, s.region) not in seen:
            seen.add((s.key, s.region))
            out.append(s)
    return out
