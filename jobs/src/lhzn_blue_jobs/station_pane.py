"""NECOFS in 3D at single stations, for the 3D tab on a station's page: every layer of every element in a box about
the station (``half_m`` either way), hourly, from ``lis_pane.WINDOW_BACK_DAYS`` before now to
``lis_pane.WINDOW_AHEAD_HOURS`` after it.

The stations are listed in stations/station-3d.json (``LHZN_BLUE_STATION_3D``). Each publishes, under
``stations/v1/3d/<id>/`` in the tile store (tiles.py; never Workers KV), the files of the Sound's 3D view in the same
format (lis_pane.py: ``window.bin``, ``mesh.json``, ``nodes.f32``, ``tri.u16``), framed in east and north meters from
the station, with ``buoy_element`` the element holding it. The station's seabed (``dem.bin``, ``dem.json``) is written
once by scripts/build-station-relief.py, and its measurements are read by the page from the files they already have
(the entry's ``measured``).

The window follows now rather than the station's latest record, so a station that stops reporting keeps its model
window: its measurements show their own gap. A 4 km box holds about 150 to 400 elements; with every layer a week is
about 1 to 2 MB gzipped. Each run reads at most ``max_new_days`` archive days per station (lis_pane.update_place).
"""

from __future__ import annotations

import json
import logging
import math
import os
import time
from pathlib import Path

from . import lis_pane, model_server, tiles
from .build import now_utc

log = logging.getLogger(__name__)

REGISTRY = Path(os.environ.get("LHZN_BLUE_STATION_3D", Path(__file__).resolve().parents[3] / "stations" / "station-3d.json"))
PREFIX = "stations/v1/3d/{id}/"
BUDGET_S = 30 * 60  # every station's reads; four took under 7 minutes on 2027-01-01, and a new station's first read about 4


def load(path: Path | None = None) -> list[dict]:
    return json.loads(Path(path or REGISTRY).read_text())["stations"]


def bbox(st: dict) -> tuple[float, float, float, float]:
    """The station's box: ``half_m`` meters east, west, north and south of it, in degrees."""
    dlat = math.degrees(st["half_m"] / lis_pane.EARTH_M)
    dlon = math.degrees(st["half_m"] / (lis_pane.EARTH_M * math.cos(math.radians(st["lat"]))))
    return (round(st["lon"] - dlon, 5), round(st["lat"] - dlat, 5), round(st["lon"] + dlon, 5), round(st["lat"] + dlat, 5))


def place_for(st: dict) -> lis_pane.Place:
    return lis_pane.Place(
        st["id"], st["name"], PREFIX.format(id=st["id"]), bbox(st), None,
        origin=(st["lon"], st["lat"]), origin_id=st["id"], origin_name=f"{st['name']} station", anchor=None,
    )


class TileFiles:
    """The tile store with the Store methods lis_pane.update_place calls."""

    def __init__(self, ts: tiles.TileStore):
        self.ts = ts

    def read_bytes(self, rel: str) -> bytes | None:
        return self.ts.get(rel)

    def read_json(self, rel: str):
        b = self.ts.get(rel)
        return json.loads(b) if b else None

    def write_bytes(self, rel: str, data: bytes, max_age: int = 3600) -> None:
        self.ts.put(rel, data, max_age)

    def write_json(self, rel: str, obj, max_age: int = 3600) -> None:
        self.ts.put(rel, json.dumps(obj, separators=(",", ":")).encode(), max_age, "application/json")


def publish(ts: tiles.TileStore, end=None, stations: list[dict] | None = None, max_new_days: int = 2, reader=None) -> list[str]:
    """Bring each station's window up to date; returns the failures (one line per station that failed, and one when
    BUDGET_S ran out). Hours whose server does not answer keep what the window holds, with a warning."""
    from forcingkit.fetchers import necofs

    files = TileFiles(ts)
    end = end or now_utc()
    failed = []
    source = reader or model_server.guarded("necofs", necofs.read_volume)
    deadline = time.monotonic() + BUDGET_S
    late: list[str] = []  # the stations with reads left when time ran out

    def read(*args, **kwargs):
        if time.monotonic() > deadline:
            late.append(st["id"])
            raise TimeoutError("station 3D time budget spent")
        return source(*args, **kwargs)

    for st in stations if stations is not None else load():
        try:
            summary = lis_pane.update_place(files, place_for(st), end, max_new_days, read)
            log.info("station 3D %s: %s", st["id"], summary)
        except Exception as exc:
            log.warning("station 3D %s: not updated (%s)", st["id"], exc)
            failed.append(f"station 3D {st['id']}: {exc.__class__.__name__}: {str(exc)[:200]}")
    if late:
        failed.append(f"station 3D: time budget spent at {', '.join(dict.fromkeys(late))}")
    return failed
