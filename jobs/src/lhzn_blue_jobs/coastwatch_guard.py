"""One run's watch on the satellite servers: the CoastWatch ERDDAPs and NASA PO.DAAC (MUR SST, since forcingkit 0.31).

forcingkit waits up to 180 s for each CoastWatch request and tries three times, and a satellite field takes many
requests, so a server that has stopped answering can hold a run for half an hour (region-daily, 2026-10-26: 29 min
55 s of a 30 min limit, almost all of it connection timeouts). Before its first request to a server a run asks that
server once, with a short timeout; a server that does not answer, or whose request has failed to connect, is skipped
for the rest of the run. Either is an outage (outages.py): the previous file stays and the job still succeeds.

PO.DAAC needs an Earthdata Login token (EARTHDATA_TOKEN, a Secret Manager secret on Cloud Run). A token that is
missing or expired is a fault, not an outage; one that expires within ``TOKEN_WARN_DAYS`` is logged as a warning on
each run, so it is renewed before it lapses (tokens last 60 days).
"""

from __future__ import annotations

import base64
import json
import logging
import os
from datetime import datetime, timezone

import requests

log = logging.getLogger(__name__)

PROBE_TIMEOUT = 15  # seconds for the one question to each server
TOKEN_WARN_DAYS = 14

_down: dict[str, str | None] = {}  # server -> None when it answered this run, else why it did not


class Unreachable(RuntimeError):
    """A CoastWatch server is not answering this run (an outage, not a fault)."""


def _products(product_ids: list[str]) -> list:
    """forcingkit's records for these ids or aliases (unknown ids are left to the fetch to report)."""
    from forcingkit.fetchers import coastwatch

    out = []
    for p in product_ids:
        try:
            out.append(coastwatch.product(p))
        except KeyError:
            continue
    return out


def servers(product_ids: list[str]) -> list[str]:
    """The servers a quantity's products come from."""
    return sorted({p.server for p in _products(product_ids)})


def probe_url(server: str) -> str:
    """The one question to a server: an ERDDAP's ``/version``, else the server's front page (PO.DAAC's OPeNDAP)."""
    server = server.rstrip("/")
    return f"{server}/version" if server.endswith("/erddap") else f"{server}/"


def token_expiry(token: str) -> datetime | None:
    """When an Earthdata Login token (a JWT) expires; None when it cannot be read."""
    try:
        part = token.split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))
        return datetime.fromtimestamp(int(claims["exp"]), timezone.utc)
    except (IndexError, KeyError, TypeError, ValueError):
        return None


def check_token(now: datetime | None = None) -> None:
    """Raise when EARTHDATA_TOKEN is missing or expired (a fault); warn when it expires within TOKEN_WARN_DAYS."""
    token = os.environ.get("EARTHDATA_TOKEN", "").strip()
    if not token:
        raise RuntimeError("EARTHDATA_TOKEN is not set: MUR SST is read from NASA PO.DAAC with an Earthdata Login token")
    exp = token_expiry(token)
    if exp is None:
        return
    left = (exp - (now or datetime.now(timezone.utc))).total_seconds() / 86400
    if left <= 0:
        raise RuntimeError(f"EARTHDATA_TOKEN expired {exp:%Y-%m-%d}: renew it at urs.earthdata.nasa.gov and in Secret Manager")
    if left < TOKEN_WARN_DAYS:
        log.warning("EARTHDATA_TOKEN expires %s (%.0f days): renew it at urs.earthdata.nasa.gov and in Secret Manager", f"{exp:%Y-%m-%d}", left)


def require(product_ids: list[str]) -> None:
    """Raise Unreachable when a server these products come from is not answering this run (asked once per run).
    Products read from PO.DAAC first need a valid Earthdata token (check_token)."""
    from forcingkit.fetchers import coastwatch

    if any(p.access == "podaac" for p in _products(product_ids)):
        check_token()
    for server in servers(product_ids):
        if server not in _down:
            try:
                requests.get(probe_url(server), headers={"User-Agent": coastwatch.USER_AGENT}, timeout=PROBE_TIMEOUT).raise_for_status()
                _down[server] = None
            except requests.RequestException as exc:
                _down[server] = exc.__class__.__name__
                log.warning("satellite server %s not answering (%s); its fields are skipped this run", server, _down[server])
        if _down[server]:
            raise Unreachable(f"satellite server unreachable this run ({server}: {_down[server]})")


def failed(product_ids: list[str], exc: BaseException) -> None:
    """After a satellite step raised: a failure to connect marks its servers down for the rest of the run (an empty
    window, "no valid data", does not: the server answered)."""
    if isinstance(exc, requests.RequestException) or "giving up after" in str(exc).lower():
        for server in servers(product_ids):
            _down[server] = exc.__class__.__name__


def reset() -> None:
    """Forget this run's answers (tests)."""
    _down.clear()
