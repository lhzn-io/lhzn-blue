"""One run's watch on the ocean models' servers: Rutgers' (DOPPIO) and SMAST's (NECOFS).

A read from a server that does not answer waits about 6 minutes before it fails, and the shelf job makes many reads,
so an outage could use up the job's time (2026-12-21 to 2026-12-23). Before its first read from a server a run asks
it for one small file, with short timeouts; while a server does not answer its reads are skipped, as an outage
(outages.py): the previous files stay. It is asked again after ASK_AGAIN_S, so a run picks up a server that comes
back. A read that fails later has the server asked before the next read, so a short drop costs only that read. A
server that answers with an HTTP error is up: its reads go on, and report their own errors.
"""

from __future__ import annotations

import logging
import time

import requests

from . import outages

log = logging.getLogger(__name__)

ASK_TIMEOUT = (10, 45)  # seconds to connect, then to answer; both servers answer in about 0.1 s
ASK_TRIES = 2
ASK_AGAIN_S = 10 * 60  # asking costs 20 s when a server does not connect, under 2 min when it connects and stalls

_asked: dict[str, tuple[str | None, float]] = {}  # model -> (None when its server answered, else why it did not; when)


class Unreachable(ConnectionError):
    """A model's server is not answering (an outage, not a fault)."""


def ask_url(model: str) -> str:
    """The small file asked for: the structure (.dds) of the model's current dataset."""
    from forcingkit.fetchers import doppio, necofs

    return {"doppio": doppio.REALTIME_URL, "necofs": necofs.NECOFS_GOM7_URL}[model] + ".dds"


def _ask(url: str) -> str | None:
    """None when the server answers, whatever its status; else the last failure's name."""
    from forcingkit.fetchers import necofs

    why = None
    for _ in range(ASK_TRIES):
        try:
            requests.get(url, headers={"User-Agent": necofs.USER_AGENT}, timeout=ASK_TIMEOUT)
            return None
        except requests.RequestException as exc:
            why = exc.__class__.__name__
    return why


def require(model: str) -> None:
    """Raise Unreachable when the model's server is not answering."""
    why, when = _asked.get(model, (None, None))
    if when is None or (why and time.monotonic() - when > ASK_AGAIN_S):
        why = _ask(ask_url(model))
        _asked[model] = (why, time.monotonic())
        if why:
            log.warning("%s server not answering (%s); its reads are skipped for %d min", model, why, ASK_AGAIN_S // 60)
    if why:
        raise Unreachable(f"{model} server unreachable ({why})")


def guarded(model: str, read):
    """`read`, made only while the model's server answers; after an outage the server is asked again."""

    def call(*args, **kwargs):
        require(model)
        try:
            return read(*args, **kwargs)
        except Exception as exc:
            if outages.is_outage(exc) and not isinstance(exc, requests.HTTPError):
                _asked.pop(model, None)
            raise

    return call


def reset() -> None:
    """Forget this run's answers (tests)."""
    _asked.clear()
