"""Security hardening tests for collector."""

from __future__ import annotations

import importlib
import json
from collections import deque
from pathlib import Path
from time import monotonic

import pytest

from tests.factories import sample_event
from tests.factories import sample_payload


@pytest.fixture(autouse=True)
def _reset_rate_limit_buckets(client) -> None:
    _ = client
    app_module = importlib.import_module("app")
    app_module._RATE_LIMIT_BUCKETS.clear()


def test_max_content_length_and_collect_size_limit(client):
    app_module = importlib.import_module("app")
    assert app_module.app.config["MAX_CONTENT_LENGTH"] == 256 * 1024

    big = sample_payload()
    big["browser"]["blob"] = "x" * (270 * 1024)
    resp = client.post("/collect", data=json.dumps(big).encode("utf-8"), content_type="application/json")
    assert resp.status_code == 413


def test_collect_and_event_dict_shape_validation(client):
    assert client.post("/collect", json=["not", "a", "dict"]).status_code == 400
    assert client.post("/collect", json={"performance": "wrong"}).status_code == 400
    assert client.post("/collect", json={"errors": "not-a-list"}).status_code == 400
    assert client.post("/collect", json={"performance": {"timing": "bad"}}).status_code == 400
    assert client.post("/collect", json={"performance": {"webVitals": []}}).status_code == 400
    assert client.post("/collect", json={"benchmarks": ["bad"]}).status_code == 400

    bad_event = sample_event()
    bad_event["payload"] = ["not-a-dict"]
    assert client.post("/event", json=bad_event).status_code == 400

    bad_event2 = sample_event()
    bad_event2["visitor_id"] = {"nested": "dict"}
    assert client.post("/event", json=bad_event2).status_code == 400


def test_bw_preallocated_bounded_buffer(client):
    app_module = importlib.import_module("app")
    assert len(app_module._BW_BUF) == 500_000
    resp = client.get("/bw?bytes=5000000")
    assert resp.status_code == 200
    assert len(resp.data) == 500_000


def test_ingest_rate_limit_and_bucket_bounds(client, monkeypatch):
    app_module = importlib.import_module("app")
    monkeypatch.setenv("COLLECTOR_RATE_LIMIT_COUNT", "2")
    monkeypatch.setenv("COLLECTOR_RATE_LIMIT_WINDOW_SECONDS", "60")

    assert client.post("/event", json=sample_event()).status_code == 200
    assert client.post("/collect", json=sample_payload()).status_code == 200
    limited = client.post("/event", json=sample_event())
    assert limited.status_code == 429

    # Verify stale/empty buckets are swept and bucket map stays bounded <= 10_000.
    app_module._RATE_LIMIT_BUCKETS.clear()
    app_module._RATE_LIMIT_BUCKETS["empty"] = deque()
    app_module._RATE_LIMIT_BUCKETS["stale"] = deque([monotonic() - 10_000])
    assert app_module._is_rate_limited("fresh") is False
    assert "empty" not in app_module._RATE_LIMIT_BUCKETS
    assert "stale" not in app_module._RATE_LIMIT_BUCKETS

    now = monotonic()
    for i in range(app_module._RATE_LIMIT_MAX_BUCKETS + 50):
        app_module._RATE_LIMIT_BUCKETS[f"ip-{i}"] = deque([now])
    app_module._is_rate_limited("newest")
    assert len(app_module._RATE_LIMIT_BUCKETS) <= app_module._RATE_LIMIT_MAX_BUCKETS


def test_health_503_sanitized(client, monkeypatch):
    app_module = importlib.import_module("app")

    def _boom():
        raise OSError("password=supersecret host=internal-db")

    monkeypatch.setattr(app_module, "get_conn", _boom)
    resp = client.get("/health")
    assert resp.status_code == 503
    body = resp.get_json()
    assert body == {"status": "unhealthy", "database": "unavailable"}
    assert "supersecret" not in json.dumps(body)


def test_get_client_ip_trusted_proxy_only(client):
    _ = client
    app_module = importlib.import_module("app")

    with app_module.app.test_request_context(
        "/collect",
        headers={
            "CF-Connecting-IP": "198.51.100.10",
            "X-Forwarded-For": "203.0.113.9, 198.51.100.10",
        },
        environ_base={"REMOTE_ADDR": "172.18.0.4"},
    ):
        assert app_module.get_client_ip() == "198.51.100.10"

    with app_module.app.test_request_context(
        "/collect",
        headers={"X-Forwarded-For": "1.2.3.4, 198.51.100.44, 10.0.0.5"},
        environ_base={"REMOTE_ADDR": "127.0.0.1"},
    ):
        assert app_module.get_client_ip() == "198.51.100.44"

    with app_module.app.test_request_context(
        "/collect",
        headers={
            "CF-Connecting-IP": "9.9.9.9",
            "X-Real-IP": "9.9.9.9",
            "X-Forwarded-For": "9.9.9.9",
        },
        environ_base={"REMOTE_ADDR": "198.51.100.88"},
    ):
        assert app_module.get_client_ip() == "198.51.100.88"


def test_template_sri_and_noopener():
    html = (Path(__file__).resolve().parents[1] / "templates" / "index.html").read_text()
    assert "https://cdn.jsdelivr.net/npm/chart.js@4.6.1/" in html
    assert "https://cdn.socket.io/4.7.4/socket.io.min.js" in html
    assert html.count('integrity="sha384-') >= 2
    assert html.count('crossorigin="anonymous"') >= 2
    assert 'rel="noopener noreferrer"' in html
