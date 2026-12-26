"""currents.bin: the forecast survives encoding to within half a fine step, and the stored file is read back."""

import gzip
import json
import struct

import numpy as np

from lhzn_blue_jobs import fields, tiles
from lhzn_blue_jobs.build import Store


def forecast(steps=3, elements=5):
    rng = np.random.default_rng(0)
    u = np.round(rng.uniform(-230, 230, (steps, elements)), 2)
    v = np.round(rng.uniform(-230, 230, (steps, elements)), 2)
    return {
        "schema": 1, "kind": "currents", "label": "model forecast", "units": "cm/s", "t0": "2026-10-30T00:00:00Z",
        "step": 7200, "steps": steps, "elements": elements, "generated_at": "2026-10-30T01:00:00Z",
        "u": u.tolist(), "v": v.tolist(),
    }


HALF = fields.CURRENT_STEP_CMS / tiles.FINE / 2 + 1e-9


def test_round_trip_within_half_a_fine_step():
    data = forecast()
    back = fields.decode_currents(fields.encode_currents(data))
    assert back["u"].shape == back["v"].shape == (3, 5)
    assert np.abs(back["u"] - np.array(data["u"])).max() <= HALF
    assert np.abs(back["v"] - np.array(data["v"])).max() <= HALF
    assert {k: back[k] for k in ("t0", "step", "steps", "elements", "label")} == {k: data[k] for k in ("t0", "step", "steps", "elements", "label")}


def test_the_bytes_after_the_header_alone_are_the_coarse_values():
    """A reader from before the fine part (whole int8 steps to the end of the file) still reads the forecast."""
    data = forecast()
    raw = gzip.decompress(fields.encode_currents(data))
    (n,) = struct.unpack("<I", raw[4:8])
    head = json.loads(raw[8 : 8 + n])
    q = np.frombuffer(raw, dtype=np.int8, offset=8 + n).reshape(head["steps"], 2, head["elements"])
    step = int(head["encoding"]["step_cms"])
    assert np.abs(q[:, 0] * float(step) - np.array(data["u"])).max() <= step / 2 + 0.05


def test_a_file_without_the_fine_part_is_read():
    data = forecast()
    raw = gzip.decompress(fields.encode_currents(data))
    (n,) = struct.unpack("<I", raw[4:8])
    head = json.loads(raw[8 : 8 + n])
    del head["encoding"]["fine"], head["encoding"]["rest"]
    text = json.dumps(head).encode()
    back = fields.decode_currents(gzip.compress(raw[:4] + struct.pack("<I", len(text)) + text + raw[8 + n :]))
    assert np.abs(back["v"] - np.array(data["v"])).max() <= fields.CURRENT_STEP_CMS / 2 + 0.05


def test_east_and_north_stay_apart():
    data = forecast(steps=2, elements=4)
    data["u"] = [[10, 20, 30, 40], [50, 60, 70, 80]]
    data["v"] = [[-10, -20, -30, -40], [-50, -60, -70, -80]]
    back = fields.decode_currents(fields.encode_currents(data))
    assert back["u"].tolist() == data["u"] and back["v"].tolist() == data["v"]


def test_beyond_the_range_is_held_at_its_end():
    data = forecast(steps=1, elements=2)
    data["u"], data["v"] = [[400, -400]], [[0, 0]]
    back = fields.decode_currents(fields.encode_currents(data))
    assert back["u"].tolist() == [[254.0, -254.0]]


def test_read_takes_the_binary_only(tmp_path):
    store = Store(str(tmp_path))
    assert fields.read_currents(store) is None
    old = forecast()
    (tmp_path / "v1/fields").mkdir(parents=True)
    (tmp_path / "v1/fields/currents.json").write_text(__import__("json").dumps(old))
    assert fields.read_currents(store) is None  # the retired JSON is not read
    store.write_bytes("v1/fields/currents.bin", fields.encode_currents(old), max_age=3600)
    assert isinstance(fields.read_currents(store)["u"], np.ndarray)
