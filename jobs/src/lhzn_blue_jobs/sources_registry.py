"""Every upstream series the jobs read, with the cadence its provider publishes at and the day we began reading it.

Built from the station registries (``stations/*.json``), so a station added there is measured without an edit here.
Each entry names the series as the receipt ledger does (``src`` and ``ds``, ledger.py). ``cadence_s`` is the interval
the provider publishes at: a day of a series is complete only when it holds 86400 / cadence_s records. Where the
cadence is not fixed (``None``), the reliability job states the interval it observes instead of a completeness figure.
``began`` is the day this site's fetch code for the provider first ran; days before it are not measured. ``audit``
says how the provider's archive is counted: ``history`` (the nightly whole-record refetch already counts every day),
``coops``, ``usgs``, ``neracoos``, ``iem`` (the reliability job counts the archive itself), or ``none`` (no archive
to count: models by cycle, alerts).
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
    out += _coops("lis", shore["stations"], shore.get("meters", []))
    out += _usgs("lis", _read("rivers.json")["gauges"])
    out += _asos("lis", _read("asos.json")["stations"])
    return out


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


def all_sources() -> list[Source]:
    seen, out = set(), []
    for s in sound() + region() + models():
        if (s.key, s.region) not in seen:
            seen.add((s.key, s.region))
            out.append(s)
    return out
