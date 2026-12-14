"""A satellite server that stops answering is asked once per run, then skipped as an outage; PO.DAAC's products need
a valid Earthdata token. Offline."""

import base64
import json
from datetime import datetime, timedelta, timezone

import pytest
import requests

from lhzn_blue_jobs import coastwatch_guard as guard
from lhzn_blue_jobs.outages import is_outage

SST = ["mur_sst"]


@pytest.fixture(autouse=True)
def fresh(monkeypatch):
    guard.reset()
    monkeypatch.setattr(guard, "servers", lambda ids: ["https://cw.example/erddap"])
    yield
    guard.reset()


def test_a_server_that_does_not_answer_is_asked_once_and_skipped(monkeypatch):
    calls = []

    def down(url, **kw):
        calls.append(url)
        raise requests.ConnectTimeout("no route")

    monkeypatch.setattr(guard.requests, "get", down)
    for _ in range(3):
        with pytest.raises(guard.Unreachable) as e:
            guard.require(SST)
        assert is_outage(e.value)
    assert calls == ["https://cw.example/erddap/version"]


def test_an_answering_server_is_asked_once(monkeypatch):
    calls = []

    class Ok:
        def raise_for_status(self):
            return None

    monkeypatch.setattr(guard.requests, "get", lambda url, **kw: calls.append(url) or Ok())
    guard.require(SST)
    guard.require(SST)
    assert len(calls) == 1


def test_a_failure_to_connect_marks_the_server_down(monkeypatch):
    class Ok:
        def raise_for_status(self):
            return None

    monkeypatch.setattr(guard.requests, "get", lambda url, **kw: Ok())
    guard.require(SST)
    guard.failed(SST, ValueError("no valid data for ['sst_mur'] in the 2 days"))  # answered, just empty
    guard.require(SST)
    guard.failed(SST, RuntimeError("ERDDAP: giving up after 3 attempts: https://cw.example/x"))
    with pytest.raises(guard.Unreachable):
        guard.require(SST)


def _token(exp: datetime) -> str:
    claims = base64.urlsafe_b64encode(json.dumps({"exp": int(exp.timestamp())}).encode()).decode().rstrip("=")
    return f"header.{claims}.signature"


def test_an_erddap_is_asked_its_version_and_podaac_its_front_page():
    assert guard.probe_url("https://coastwatch.pfeg.noaa.gov/erddap") == "https://coastwatch.pfeg.noaa.gov/erddap/version"
    assert guard.probe_url("https://opendap.earthdata.nasa.gov") == "https://opendap.earthdata.nasa.gov/"


def test_mur_from_podaac_needs_a_token_and_a_missing_one_is_a_fault(monkeypatch):
    class Ok:
        def raise_for_status(self):
            return None

    monkeypatch.setattr(guard.requests, "get", lambda url, **kw: Ok())
    monkeypatch.delenv("EARTHDATA_TOKEN", raising=False)
    with pytest.raises(RuntimeError, match="EARTHDATA_TOKEN") as e:
        guard.require(["sst_mur_podaac"])
    assert not is_outage(e.value)
    with pytest.raises(RuntimeError, match="EARTHDATA_TOKEN"):
        guard.require(["sst"])  # an alias of sst_mur_podaac
    guard.require(["chl_viirs_snpp"])  # CoastWatch's own products need no token
    guard.require(["sst_mur_coastwatch"])  # nor does CoastWatch's copy of MUR


def test_an_expired_token_is_a_fault_and_a_lapsing_one_is_a_warning(monkeypatch, caplog):
    now = datetime(2026, 12, 13, tzinfo=timezone.utc)
    monkeypatch.setenv("EARTHDATA_TOKEN", _token(now - timedelta(days=1)))
    with pytest.raises(RuntimeError, match="expired 2026-12-12"):
        guard.check_token(now)
    monkeypatch.setenv("EARTHDATA_TOKEN", _token(now + timedelta(days=5)))
    guard.check_token(now)
    assert "expires 2026-12-18" in caplog.text
    caplog.clear()
    monkeypatch.setenv("EARTHDATA_TOKEN", _token(now + timedelta(days=50)))
    guard.check_token(now)
    assert "EARTHDATA_TOKEN" not in caplog.text
