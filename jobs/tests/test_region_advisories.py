"""NWS alerts in force for another waterway's zones (advisories.now with the Piscataqua Region's registry entry):
only its zones are kept, and the office and zone names come from the registry. Offline: requests is faked."""

import json

from lhzn_blue_jobs import advisories, region


class _Resp:
    def __init__(self, body):
        self._body = body

    def raise_for_status(self):
        pass

    def json(self):
        return self._body


def _feature(event, ugc, ends="2026-12-01T06:00:00-05:00"):
    return {"properties": {
        "status": "Actual", "messageType": "Alert", "event": event, "geocode": {"UGC": ugc},
        "ends": ends, "sent": "2026-11-30T15:00:00-05:00",
        "parameters": {"VTEC": ["/O.NEW.KGYX.SC.Y.0123.261130T2000Z-261201T1100Z/"]},
    }}


def test_region_zone_only(monkeypatch):
    reg = region.load()
    adv = reg["advisories"]
    calls = []

    def fake_get(url, params=None, **kw):
        calls.append((url, params))
        if url == advisories.NWS_ACTIVE:
            return _Resp({"features": [
                _feature("Small Craft Advisory", ["ANZ154", "ANZ150"]),
                _feature("Gale Warning", ["ANZ335"]),  # the Sound's: not the region's
                _feature("Flood Watch", ["ANZ154"]),  # not a marine kind we keep
            ]})
        raise RuntimeError("IEM unavailable")  # the banner falls back to NWS's own times

    monkeypatch.setattr(advisories.requests, "get", fake_get)
    doc = advisories.now(adv["zones"], adv["office"])
    assert calls[0][1] == {"zone": "ANZ154"}
    assert doc["zones"] == {"ANZ154": "Cape Elizabeth to the Merrimack"}
    assert doc["source"].startswith("NWS Gray, ME (GYX)")
    assert [(a["kind"], a["zones"]) for a in doc["alerts"]] == [("SC.Y", ["ANZ154"])]
    json.dumps(doc)


def test_sound_default_unchanged(monkeypatch):
    monkeypatch.setattr(advisories.requests, "get", lambda url, params=None, **kw: _Resp({"features": []}))
    doc = advisories.now()
    assert doc["zones"] == advisories.ZONE_LABELS
    assert doc["source"].startswith("NWS New York (OKX)")
