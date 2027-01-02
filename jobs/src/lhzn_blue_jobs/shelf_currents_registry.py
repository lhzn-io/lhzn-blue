"""stations/shelf-currents.json from each operator's own metadata (shelf_currents.py): every current meter and buoy
current profiler inside the Northeast Shelf box, past and present.

Left out, and why: OOI's surface-piercing and wire-following profilers' velocity meters (they move through depth, so
an hour has no fixed bin); NERACOOS ``PORTS_CC_realtime`` (a copy of CO-OPS ca0101, read from CO-OPS instead); NDBC
45166 (Lake Champlain: inside the box, not on the shelf); MVCO (its own plan). NDBC's real-time ``.adcp`` files for
the CDIP and NERACOOS buoys are copies too: those stations are read from CDIP's and NERACOOS's servers.

Every answer is cached under the client's cache directory, so a rebuild repeats no request.

A rebuild over a list already in use (``merge``, what the command writes) adds the stations it lacks and leaves the
others as they are: a meter silent when the list is rebuilt, or a buoy between deployments, keeps its hourly poll.
"""

from __future__ import annotations

import json
import re
from datetime import datetime, timedelta, timezone

import pandas as pd

from .shelf_currents import BBOX, CDIP, COOPS_MD, LIVE_DAYS, NDBC, NERACOOS, OOI, Client, NoData, _dap_array

NOW = datetime.now(timezone.utc)

NERACOOS_BUOYS = {"A01": "Massachusetts Bay", "B01": "Western Maine Shelf", "E01": "Central Maine Shelf",
                  "F01": "Penobscot Bay", "I01": "Eastern Maine Shelf", "M01": "Jordan Basin", "N01": "Northeast Channel"}
WIND_BUOYS = [  # dataset, id, name, operator
    ("SFW01_Current", "sfw01", "South Fork Wind SFW01", "South Fork Wind (Orsted and Global Infrastructure Partners)"),
    ("Sunrise_current", "sunrise", "Sunrise Wind SRW01", "Sunrise Wind (Orsted)"),
    ("Empire_adcp", "empire", "Empire Wind metocean buoy", "Empire Wind (deployed by Woods Hole Group)"),
    ("CVOW_temp_wave", "cvow", "Coastal Virginia Offshore Wind wave buoy", "Dominion Energy Virginia (deployed by DEME Offshore US)"),
]
# CDIP stations with a hull acoustic current meter (acmSpeed, acmDirection), checked 2026-12-08, and their NDBC ids.
CDIP_ACM = {"154": "44097", "160": "44098", "171": "44088", "209": "44091", "221": "44090", "243": "44086",
            "250": "41120", "260": "44085", "263": "44084", "430": "44100", "433": "44056"}
# NDBC's own buoys with historical profiler files (the others in NDBC's list are CDIP, NERACOOS or USACE buoys).
NDBC_OWN = {"41025": "Diamond Shoals, NC", "44007": "Portland, ME, 12 nm southeast", "44008": "Nantucket, 54 nm southeast",
            "44011": "Georges Bank", "44013": "Boston, 16 nm east", "44014": "Virginia Beach, 64 nm east",
            "44027": "Jonesport, ME, 20 nm southeast", "44070": "Buzzards Bay offshore, MA"}
OOI_BIN_M = {"adcptg": 4.0, "adcptf": 4.0, "adcpsl": 8.0, "adcpsj": 8.0}
OOI_MOORING_NAMES = {
    "cp01cnsm": "Pioneer NES central surface mooring", "cp01cnpm": "Pioneer NES central profiler mooring",
    "cp02pmci": "Pioneer NES central inshore profiler mooring", "cp02pmco": "Pioneer NES central offshore profiler mooring",
    "cp02pmui": "Pioneer NES upstream inshore profiler mooring", "cp02pmuo": "Pioneer NES upstream offshore profiler mooring",
    "cp03ispm": "Pioneer NES inshore profiler mooring", "cp03issm": "Pioneer NES inshore surface mooring",
    "cp04ospm": "Pioneer NES offshore profiler mooring", "cp04ossm": "Pioneer NES offshore surface mooring",
    "cp10cnsm": "Pioneer MAB central surface mooring", "cp11nosm": "Pioneer MAB northern surface mooring",
    "cp11sosm": "Pioneer MAB southern surface mooring",
}


def _in_box(lat: float, lon: float) -> bool:
    return BBOX[0] <= lon <= BBOX[2] and BBOX[1] <= lat <= BBOX[3]


def _live(last: str | None) -> str:
    if not last:
        return "live"
    t = pd.Timestamp(last)
    t = t.tz_localize("UTC") if t.tzinfo is None else t
    return "live" if t >= pd.Timestamp(NOW - timedelta(days=LIVE_DAYS)) else "ended"


def _day(s: str | None) -> str | None:
    return s[:10] if s else None


# ---------------------------------------------------------------------------------------------


def coops(client: Client) -> list[dict]:
    kinds: dict[str, dict] = {}
    for typ in ("currents", "historiccurrents", "surveycurrents"):
        for s in json.loads(client.get(f"{COOPS_MD}/stations.json?type={typ}", cache=True))["stations"]:
            if _in_box(float(s["lat"]), float(s["lng"])):
                kinds.setdefault(s["id"], {"st": s, "types": []})["types"].append(typ)
    out = []
    for sid, k in sorted(kinds.items()):
        s = k["st"]
        bins = json.loads(client.get(f"{COOPS_MD}/stations/{sid}/bins.json", cache=True))
        dep = json.loads(client.get(f"{COOPS_MD}/stations/{sid}/deployments.json", cache=True))
        good = [b for b in bins.get("bins") or [] if b.get("qc_flag") == 1] or (bins.get("bins") or [])
        spans = [[_day(d["deployed"]), _day(d["retrieved"]) or None] for d in dep.get("deployments") or [] if d.get("deployed")]
        # The record runs from the first deployment to the last retrieval. CO-OPS's first and last good-data dates
        # describe one deployment, so they stand in only where a deployment date is missing.
        first = min((a for a, _ in spans), default=None) or _day(dep.get("first_good_data"))
        last = max(b for _, b in spans) if spans and all(b for _, b in spans) else _day(dep.get("last_good_data"))
        live = "currents" in k["types"]
        flood = dep.get("flood_direction_degrees")
        kind = "survey" if "surveycurrents" in k["types"] else ("ports" if live else "ports-retired")
        out.append({
            "id": f"coops-{sid.lower()}", "src": "coops", "name": s["name"], "operator": "NOAA CO-OPS",
            "lat": round(float(s["lat"]), 5), "lon": round(float(s["lng"]), 5),
            "kind": "profile" if len(good) > 1 else "point", "program": kind, "project": s.get("project") or None,
            "status": "live" if live else "ended", "first": first, "last": None if live else last,
            "cadence_s": dep.get("sample_interval") or 360,
            "axis_deg": float(flood) if flood is not None else 0.0, "axis": "flood" if flood is not None else "north",
            "url": f"https://tidesandcurrents.noaa.gov/stationhome.html?id={sid}",
            "access": {"station": sid, "bins": [b["num"] for b in good], "spans": spans,
                       "realtime_bin": bins.get("real_time_bin"), "orientation": dep.get("orientation"),
                       "bin_info": [{"n": b["num"], "depth": b.get("depth"), "dist": b.get("distance")} for b in good]},
        })
    return out


def _erddap_info(client: Client, server: str, ds: str) -> dict:
    rows = json.loads(client.get(f"{server}/info/{ds}/index.json", cache=True))["table"]["rows"]
    g = {r[2]: r[4] for r in rows if r[0] == "attribute" and r[1] == "NC_GLOBAL"}
    g["_vars"] = [r[1] for r in rows if r[0] == "variable"]
    return g


def neracoos(client: Client) -> list[dict]:
    out = []
    for b, place in NERACOOS_BUOYS.items():
        datasets, firsts, lasts = [], [], []
        for suffix, form in (("doppler_currents", "uv"), ("surface_currents", "uv")):
            ds = f"{b}_{suffix}"
            g = _erddap_info(client, NERACOOS, ds)
            cols = ["time", "depth", "current_u", "current_v"] + [c for c in ("current_speed_qc", "current_direction_qc") if c in g["_vars"]]
            datasets.append({"server": NERACOOS, "dataset": ds, "form": form, "columns": cols,
                             "first": g.get("time_coverage_start"), "last": g.get("time_coverage_end")})
            firsts.append(g["time_coverage_start"])
            lasts.append(g["time_coverage_end"])
            lat, lon = float(g["geospatial_lat_min"]), float(g["geospatial_lon_min"])
        last = max(lasts)
        status = _live(last)
        out.append({
            "id": f"neracoos-{b.lower()}", "src": "neracoos", "name": f"Buoy {b}, {place}",
            "operator": "NERACOOS (University of Maine)", "lat": round(lat, 5), "lon": round(lon, 5), "kind": "profile",
            "program": "buoy", "status": status, "first": _day(min(firsts)), "last": None if status == "live" else _day(last),
            "cadence_s": 3600, "axis_deg": 0.0, "axis": "north",
            "url": f"{NERACOOS}/tabledap/{b}_doppler_currents.html", "access": {"datasets": datasets}})
    return out


def wind_buoys(client: Client) -> list[dict]:
    out = []
    for ds, sid, name, operator in WIND_BUOYS:
        g = _erddap_info(client, NERACOOS, ds)
        if ds.startswith("CVOW"):
            cols, cadence, kind = ["time", "WATER_CURRENT_MEAN_SPEED", "WATER_CURRENT_MEAN_DIRECTION"], None, "point"
            extra = {"key": "surface"}
        else:
            cols, kind, extra = ["time", "depth", "CurrSpd", "CurrDirTo"], "profile", {}
            cadence = {"SFW01_Current": 600, "Empire_adcp": 1800}.get(ds)
        last = g.get("time_coverage_end")
        status = _live(last)
        out.append({
            "id": sid, "src": "neracoos", "name": name, "operator": operator,
            "lat": round(float(g["geospatial_lat_min"]), 5), "lon": round(float(g["geospatial_lon_min"]), 5),
            "kind": kind, "program": "offshore-wind", "status": status, "first": _day(g.get("time_coverage_start")),
            "last": None if status == "live" else _day(last), "cadence_s": cadence, "axis_deg": 0.0, "axis": "north",
            "url": f"{NERACOOS}/tabledap/{ds}.html",
            "access": {"datasets": [{"server": NERACOOS, "dataset": ds, "form": "speed_dir", "columns": cols,
                                     "first": g.get("time_coverage_start"), "last": last, **extra}]}})
    return out


def _ndbc_table(client: Client) -> dict[str, tuple[float, float, str]]:
    out = {}
    for line in client.get(f"{NDBC}/data/stations/station_table.txt", cache=True).splitlines():
        p = line.split("|")
        if line.startswith("#") or len(p) < 7:
            continue
        m = re.search(r"([\d.]+)\s*([NS])\s+([\d.]+)\s*([EW])", p[6])
        if m:
            lat = float(m.group(1)) * (1 if m.group(2) == "N" else -1)
            lon = float(m.group(3)) * (1 if m.group(4) == "E" else -1)
            out[p[0].strip().upper()] = (lat, lon, p[4].strip())
    return out


def cdip(client: Client) -> list[dict]:
    table = _ndbc_table(client)
    out = []
    for stn, ndbc_id in CDIP_ACM.items():
        lat, lon, name = table[ndbc_id]
        cat = client.get(f"{CDIP}/catalog/cdip/archive/{stn}p1/catalog.xml", cache=True)
        paths = [f"cdip/archive/{stn}p1/{d}" for d in sorted(set(re.findall(rf"({stn}p1_d\d+\.nc)", cat)))]
        paths.append(f"cdip/realtime/{stn}p1_rt.nc")
        files, spans = [], {}
        for path in paths:
            try:
                dds = client.get(f"{CDIP}/dodsC/{path}.dds", cache=path.startswith("cdip/archive"))
            except NoData:
                continue
            m = re.search(r"acmTime\[acmTime = (\d+)\]", dds)
            if not m or int(m.group(1)) == 0:
                continue
            n = int(m.group(1))
            ends = _dap_array(client.get(f"{CDIP}/dodsC/{path}.ascii?acmTime[0:{n - 1}:{n - 1}]", cache=path.startswith("cdip/archive")), "acmTime")
            if ends.size < 1:
                continue
            first = pd.Timestamp(ends[0], unit="s", tz="UTC")
            last = pd.Timestamp(ends[-1], unit="s", tz="UTC")
            files.append(path)
            spans[path] = [first.strftime("%Y-%m-%dT%H:%M:%SZ"), last.strftime("%Y-%m-%dT%H:%M:%SZ")]
        if not files:
            continue
        first = min(s[0] for s in spans.values())
        last = max(s[1] for s in spans.values())
        status = _live(last)
        place = re.sub(r"\s*\(\d+\)\s*$", "", name)
        out.append({
            "id": f"cdip-{stn}", "src": "cdip", "name": f"{place} (CDIP {stn})",
            "operator": "CDIP, Scripps Institution of Oceanography" + (" with the U.S. Army Corps of Engineers" if stn in ("430", "433", "209") else ""),
            "lat": round(lat, 5), "lon": round(lon, 5), "kind": "point", "program": "wave-buoy", "status": status,
            "first": _day(first), "last": None if status == "live" else _day(last), "cadence_s": 1800,
            "axis_deg": 0.0, "axis": "north", "url": f"https://cdip.ucsd.edu/m/products/?stn={stn}p1",
            "access": {"station": stn, "ndbc_id": ndbc_id, "files": files, "file_spans": spans, "depth_m": 1.0,
                       "spans": [[_day(s[0]), _day(s[1])] for s in spans.values()]}})
    return out


def ndbc(client: Client) -> list[dict]:
    table = _ndbc_table(client)
    listing = client.get(f"{NDBC}/data/historical/adcp/", cache=True)
    out = []
    for sid in NDBC_OWN:
        files = {}
        for name in re.findall(rf'href="({sid.lower()}[a-z](\d{{4}})\.txt\.gz)"', listing):
            files[name[1]] = name[0]
        if not files or sid not in table:
            continue
        lat, lon, _ = table[sid]
        years = sorted(files)
        out.append({
            "id": f"ndbc-{sid}", "src": "ndbc", "name": f"{NDBC_OWN[sid]} (NDBC {sid})", "operator": "NOAA NDBC",
            "lat": round(lat, 5), "lon": round(lon, 5), "kind": "profile", "program": "buoy", "status": "ended",
            "first": f"{years[0]}-01-01", "last": f"{years[-1]}-12-31", "cadence_s": 3600, "axis_deg": 0.0, "axis": "north",
            "url": f"{NDBC}/station_page.php?station={sid.lower()}", "access": {"files": files}})
    return out


def ooi(client: Client) -> list[dict]:
    body = json.loads(client.get(f"{OOI}/search/index.json?page=1&itemsPerPage=1000&searchFor=Coastal+Pioneer+Velocity", cache=True))["table"]
    ids = sorted(dict(zip(body["columnNames"], r))["Dataset ID"] for r in body["rows"])
    moorings: dict[str, dict] = {}
    for ds in ids:
        m = re.match(r"ooi-(cp\d\d[a-z]{4})-([a-z0-9]{5})-(\d\d)-(adcp[a-z]{2}|velpt[a-z])\d{3}", ds)
        if not m or m.group(2).startswith(("sp0", "wfp")):
            continue  # profiler-mounted meters move through depth
        mooring, node, inst = m.group(1), m.group(2), m.group(4)
        g = _erddap_info(client, OOI, ds)
        lat, lon = float(g["geospatial_lat_min"]), float(g["geospatial_lon_min"])
        if not _in_box(lat, lon):
            continue
        if inst.startswith("adcp"):
            entry = {"server": OOI, "dataset": ds, "form": "ooi_adcp", "bin_m": OOI_BIN_M[inst],
                     "columns": ["time", "z", "eastward_sea_water_velocity", "northward_sea_water_velocity"]}
        else:
            near_surface = node.startswith("rid")
            cols = ["time", "eastward_sea_water_velocity", "northward_sea_water_velocity"]
            cols += [c for c in ("eastward_sea_water_velocity_qc_agg", "northward_sea_water_velocity_qc_agg") if c in g["_vars"]]
            entry = {"server": OOI, "dataset": ds, "form": "ooi_point", "columns": cols,
                     "key": "nsif" if near_surface else "mfn", "depth_m": 7.0 if near_surface else None}
        entry.update(first=g.get("time_coverage_start"), last=g.get("time_coverage_end"))
        mo = moorings.setdefault(mooring, {"lat": lat, "lon": lon, "datasets": []})
        mo["datasets"].append(entry)
    out = []
    for mooring, mo in sorted(moorings.items()):
        first = min(d["first"] for d in mo["datasets"])
        last = max(d["last"] for d in mo["datasets"])
        status = _live(last)
        out.append({
            "id": f"ooi-{mooring}", "src": "ooi", "name": OOI_MOORING_NAMES.get(mooring, mooring.upper()),
            "operator": "Ocean Observatories Initiative (OOI), Coastal Pioneer Array, funded by the U.S. National Science Foundation",
            "lat": round(mo["lat"], 5), "lon": round(mo["lon"], 5),
            "kind": "profile" if any(d["form"] == "ooi_adcp" for d in mo["datasets"]) else "point",
            "program": "mooring", "status": status, "first": _day(first), "last": None if status == "live" else _day(last),
            "cadence_s": None, "axis_deg": 0.0, "axis": "north", "url": "https://oceanobservatories.org/array/coastal-pioneer/",
            "access": {"datasets": mo["datasets"],
                       "labels": {"nsif": "near-surface instrument frame, about 7 m", "mfn": "seafloor node"}}})
    return out


def merge(held: dict | None, found: dict) -> dict:
    """``found`` with every station ``held`` lists kept as held, in place, and the new ones after them, each with the
    day it was ``added`` (its coverage starts there: sources_registry.shelf_currents)."""
    if not held:
        return found
    ids = {s["id"] for s in held["stations"]}
    new = [{**s, "added": found["built"]} for s in found["stations"] if s["id"] not in ids]
    return {**found, "stations": held["stations"] + new}


def build(client: Client) -> dict:
    stations = coops(client) + neracoos(client) + wind_buoys(client) + cdip(client) + ndbc(client) + ooi(client)
    return {
        "comment": f"Current meters and buoy current profilers in the Northeast Shelf box ({BBOX[0]:g} to {BBOX[2]:g} E, "
                   f"{BBOX[1]:g} to {BBOX[3]:g} N), past and present, from each operator's own metadata "
                   "(shelf_currents_registry.py). axis_deg is the flood direction for CO-OPS meters, true north otherwise; status live means a record in the last "
                   f"{LIVE_DAYS} days when the station was added; added: that day, where later than the first list (2026-12-08).",
        "built": NOW.strftime("%Y-%m-%d"),
        "stations": stations,
    }
