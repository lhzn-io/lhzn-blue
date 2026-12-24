"""Every test starts with the ocean models' servers taken as answering, so none is asked over the network."""

import pytest

from lhzn_blue_jobs import model_server


@pytest.fixture(autouse=True)
def model_servers_answer(monkeypatch):
    model_server.reset()
    monkeypatch.setattr(model_server, "_ask", lambda url: None)
    yield
    model_server.reset()
