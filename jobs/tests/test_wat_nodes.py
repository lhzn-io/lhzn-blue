"""Wind against tide on NECOFS's wave nodes (wat.build_nodes): levels from an opposing current, the held file kept for
the same inputs, and each listed node's median dual cell."""

import base64
from datetime import datetime, timedelta, timezone

import numpy as np

from lhzn_blue_jobs import wat

END = datetime(2026, 12, 3, 12, tzinfo=timezone.utc)
NX, NY = 6, 5  # nodes on a small regular patch, split into triangles


def _mesh():
    lon, lat = np.meshgrid(-70.75 + 0.01 * np.arange(NX), 43.0 + 0.01 * np.arange(NY))
    tri = []
    for j in range(NY - 1):
        for i in range(NX - 1):
            a = j * NX + i
            tri += [a, a + 1, a + NX, a + 1, a + NX + 1, a + NX]
    return lon.ravel(), lat.ravel(), tri


def _b64(values: np.ndarray, step: float) -> str:
    return base64.b64encode(np.round(values / step).astype(np.uint8).tobytes()).decode()


def _waves(hs=1.0, tp=4.0, to=0.0, run="2026-12-03T00Z"):
    lon, lat, tri = _mesh()
    n = lon.size
    enc = {"type": "uint8 base64", "hs_step": 0.05, "dir_step": 1.40625, "tp_step": 0.125, "none": 255}
    frames = [{"valid_time": f"{END + timedelta(hours=h):%Y-%m-%dT%H:%MZ}", "hs": _b64(np.full(n, hs), 0.05),
               "dir": _b64(np.full(n, to), 1.40625), "tp": _b64(np.full(n, tp), 0.125)} for h in range(-24, 73, 3)]
    grid = {"type": "nodes", "n": n, "lon": lon.tolist(), "lat": lat.tolist(), "tri": tri}
    return {"box": [-71.0, 42.8, -70.4, 43.3], "encoding": enc, "models": {"necofs": {"run": run, "grid": grid, "frames": frames}}}


def _currents(v_ms: float, generated="2026-12-03T10:00:00Z"):
    lon, lat, tri = _mesh()
    t = np.asarray(tri).reshape(-1, 3)
    centres = np.c_[lon[t].mean(axis=1), lat[t].mean(axis=1)]
    steps = 97
    u = np.zeros((steps, len(t)))
    v = np.full((steps, len(t)), v_ms * 100)
    mesh = {"centres": centres.tolist()}
    cur = {"t0": f"{END - timedelta(hours=24):%Y-%m-%dT%H:%M:%SZ}", "step": 3600, "steps": steps, "u": u, "v": v, "generated_at": generated}
    return mesh, cur


def test_opposing_current_reaches_a_level_and_following_does_not():
    mesh, cur = _currents(-1.0)  # running south against waves traveling north
    doc = wat.build_nodes(None, _waves(), cur, mesh, END)
    assert doc is not None and doc["grid"] == {"type": "nodes", "n": NX * NY}
    assert len(doc["frames"]) == 97  # hourly, 24 h back to 72 h ahead, each with a waves frame within 1.5 h
    assert all(f["lv"] and min(f["lv"]) >= 1 for f in doc["frames"])
    assert len(doc["lon"]) == len(doc["lat"]) == len(doc["rings"]) == len(doc["cells"])
    mesh, cur = _currents(1.0)
    calm = wat.build_nodes(None, _waves(), cur, mesh, END)  # following everywhere: every hour, no cell
    assert calm["cells"] == [] and len(calm["frames"]) == 97 and not any(f["i"] for f in calm["frames"])


def test_same_inputs_keep_the_held_file_and_newer_ones_rebuild():
    mesh, cur = _currents(-1.0)
    doc = wat.build_nodes(None, _waves(), cur, mesh, END)
    assert wat.build_nodes(doc, _waves(), cur, mesh, END) is None
    mesh, cur2 = _currents(-1.0, generated="2026-12-04T10:00:00Z")
    assert wat.build_nodes(doc, _waves(), cur2, mesh, END) is not None
    assert wat.build_nodes(doc, _waves(run="2026-12-04T00Z"), cur, mesh, END) is not None


def test_dual_rings_close_and_hold_their_node():
    lon, lat, tri = _mesh()
    inner, corner = 2 * NX + 2, 0
    rings = wat.dual_rings(lon, lat, tri, [inner, corner])
    for node, ring in zip((inner, corner), rings):
        assert ring[0] == ring[-1] and len(ring) >= 4
        r = np.asarray(ring)
        x, y = lon[node], lat[node]
        inside = False
        for i in range(len(r) - 1):
            (xi, yi), (xj, yj) = r[i], r[i + 1]
            if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
                inside = not inside
        assert inside or node == corner  # a corner node lies on its own partial cell's edge
    assert wat.dual_rings(lon, lat, tri, [inner])[0] == rings[0]


def test_wat_step_uses_the_waves_doc_it_is_given(monkeypatch):
    """publish_wind hands over the waves doc it just wrote: a KV read right after the write can still return the old
    file, as on 2026-12-03 when the first run built on the old node set."""
    from lhzn_blue_jobs import region

    mesh, cur = _currents(-1.0)
    stale = _waves(run="2026-12-02T00Z")
    stale["models"]["necofs"]["grid"]["n"] = 7  # an older node set, as a stale read would give

    class Store:
        written: dict = {}

        def read_json(self, key):
            return {"v1/r/fields/necofs-waves.json": stale, "v1/r/fields/currents-mesh.json": mesh}.get(key)

        def write_json(self, key, doc, max_age=None):
            self.written[key] = doc

    monkeypatch.setattr(region.fields, "read_currents", lambda store, rel: cur)
    store = Store()
    region.wind_against_tide(store, {"waterway": {"prefix": "v1/r/"}}, END, waves=_waves())
    doc = store.written["v1/r/fields/wind-against-tide.json"]
    assert doc["grid"] == {"type": "nodes", "n": NX * NY} and doc["inputs"]["waves_run"] == "2026-12-03T00Z"
