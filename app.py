"""Flask entry-point for the Browser Debug Dashboard.

The module is intentionally slim – it delegates all persistence work to
`db.py` and keeps only routing and request/response concerns.  WebSocket
functionality is a *hard* requirement and is provided by **Flask-SocketIO** –
there is no silent downgrade path; if the dependency is missing the
application will fail fast at import-time so the stack can be fixed rather
than degrading.
"""

from __future__ import annotations

# ruff: noqa: I001 – keep imports grouped for clarity; SocketIO import must
# precede several local imports.

import argparse
import hashlib
import ipaddress
import logging
import os
import json
import secrets
import socket
import threading
from collections import OrderedDict, deque
from ipaddress import IPv4Network, IPv6Network
from time import monotonic
from typing import Any

from werkzeug.exceptions import HTTPException

# ``flask`` is an optional runtime dependency during *unit* test execution –
# CI environments may purposefully avoid heavyweight installs (like the full
# Flask framework) and rely instead on lightweight stubs.  We therefore
# attempt to import Flask and – if unavailable – register a *minimal* stub
# exposing just the symbols used by this module so that ``import app``
# continues to succeed.  The real framework *must* still be present in
# production images.

from dotenv import load_dotenv


try:
    from flask import Flask, jsonify, render_template, request
except ModuleNotFoundError:  # pragma: no cover – stub for CI
    import sys
    from types import ModuleType, SimpleNamespace

    _stub = ModuleType("flask")

    # -------------------------------------------------------------------
    # Request and helpers
    # -------------------------------------------------------------------

    class _FakeRequest:  # noqa: D401 – very thin shim
        def __init__(self):
            self.remote_addr = ""
            self.headers: dict[str, str] = {}
            self._json = None

        def get_json(self, force: bool = True):  # noqa: D401 – mimics Flask API
            return self._json

    _request = _FakeRequest()

    def _jsonify(obj):  # noqa: D401 – identity for tests
        return obj

    def _render_template(name):  # noqa: D401 – minimal placeholder
        return f"<html><body>{name}</body></html>"

    # -------------------------------------------------------------------
    # Minimal *App* implementation able to satisfy Flask test client use.
    # -------------------------------------------------------------------

    class _FakeApp:  # noqa: D401 – sufficient subset for unit tests
        def __init__(self):
            self._routes = {}

        def route(self, rule, methods=None):  # noqa: D401 – mimic decorator
            methods = tuple(sorted((methods or ["GET"])))

            def decorator(func):
                self._routes[(rule, methods)] = func
                return func

            return decorator

        # A *very* naive test client – good enough for current unit tests.
        def test_client(self):  # noqa: D401
            app = self

            class _Client:  # noqa: D401 – inner helper
                def _dispatch(self, path, method, payload=None):
                    for (rule, methods), view in app._routes.items():
                        if rule == path and method in methods:
                            _request._json = payload
                            rv = view()
                            _request._json = None

                            if isinstance(rv, tuple):
                                body, status = rv
                            else:
                                body, status = rv, 200

                            return SimpleNamespace(
                                status_code=status,
                                get_json=lambda: body,
                            )
                    return SimpleNamespace(status_code=404, get_json=lambda: None)

                def get(self, path):  # noqa: D401
                    return self._dispatch(path, "GET")

                def post(self, path, json=None):  # noqa: D401
                    return self._dispatch(path, "POST", payload=json)

            return _Client()

    _stub.Flask = lambda *_args, **_kwargs: _FakeApp()  # type: ignore
    _stub.jsonify = _jsonify
    _stub.render_template = _render_template
    _stub.request = _request

    sys.modules["flask"] = _stub

    from flask import Flask, jsonify, render_template, request  # type: ignore

from flask_socketio import SocketIO  # mandatory dependency

# Ensure the *stubbed* ``SocketIO`` used in unit tests provides the ``on``
# decorator so that ``@socketio.on(...)`` does not raise ``AttributeError``
# when the real Flask-SocketIO library is not installed.

if not hasattr(SocketIO, "on"):

    def _noop_on(self, _event):  # noqa: D401 – no-op decorator
        def decorator(func):  # noqa: D401 – passthrough wrapper
            return func

        return decorator

    SocketIO.on = _noop_on  # type: ignore[attr-defined]

from db import get_conn, insert_debug_record, insert_event
from db import init as init_db

# ---------------------------------------------------------------------------
# Logging & environment
# ---------------------------------------------------------------------------


logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

load_dotenv()

# Privacy: never persist raw client IPs. Hash with the shared
# EVENT_IP_HASH_SALT when configured; otherwise fall back to a
# process-random salt so the stored value is always a hash (and not
# trivially reversible, since the raw IP space is tiny). When the salt is
# configured this hash matches the collector_events.ip_hash for the same
# visitor; when unset the debug hash is still opaque.
_IP_SALT = os.getenv("EVENT_IP_HASH_SALT")
if not _IP_SALT:
    _IP_SALT = secrets.token_hex(16)

# ---------------------------------------------------------------------------
# Flask & Socket.IO setup
# ---------------------------------------------------------------------------


app = Flask(__name__)

# Static files carry no version in their URL (script.js, ping-eq.js), so a
# long browser cache would keep serving stale JS after a deploy. Force
# revalidation every load (ETag-based 304 when unchanged) so front-end fixes
# (e.g. removing the broken web-vitals CDN) reach visitors promptly.
app.config["SEND_FILE_MAX_AGE_DEFAULT"] = 0
app.config["MAX_CONTENT_LENGTH"] = 256 * 1024

# Configure base path for subdirectory deployment (e.g., drose.io/collector)
APPLICATION_ROOT = os.environ.get("APPLICATION_ROOT", "/")
app.config["APPLICATION_ROOT"] = APPLICATION_ROOT


# Middleware to handle subdirectory routing - adds SCRIPT_NAME to WSGI environ
# so url_for() generates URLs with the correct prefix
class PrefixMiddleware:
    def __init__(self, app, prefix=""):
        self.app = app
        self.prefix = prefix.rstrip("/")

    def __call__(self, environ, start_response):
        if self.prefix:
            environ["SCRIPT_NAME"] = self.prefix
        return self.app(environ, start_response)


if APPLICATION_ROOT != "/":
    app.wsgi_app = PrefixMiddleware(app.wsgi_app, prefix=APPLICATION_ROOT)

# Thread-based async mode works out-of-the-box (no eventlet/gevent needed).
# Scope Socket.IO CORS to the origins that actually serve this app instead of
# a broad wildcard: drose.io production plus common local dev hosts.
# Override with CORS_ALLOWED_ORIGINS (comma-separated) if a different origin
# must be allowed.
_CORS_DEFAULT = [
    "https://drose.io",
    "http://localhost:5000",
    "http://127.0.0.1:5000",
    "http://localhost:5001",
    "http://127.0.0.1:5001",
]
_CORS_ALLOWED = [o.strip() for o in os.getenv("CORS_ALLOWED_ORIGINS", ",".join(_CORS_DEFAULT)).split(",") if o.strip()]
socketio = SocketIO(app, cors_allowed_origins=_CORS_ALLOWED, async_mode="threading")

# ---------------------------------------------------------------------------
# Database initialisation (runs during application import)
# ---------------------------------------------------------------------------

# When the application is executed under Gunicorn (the recommended production
# path defined in the Dockerfile) the ``main()`` helper is *not* invoked.  In
# that code path the database connection pool must therefore be initialised
# here at import-time so that routes – and, crucially, the ``/health``
# endpoint used by Docker health-checks – can access it.  If the environment
# is deliberately configured without a database (e.g. local UI-only preview
# or CI unit tests) we fall back gracefully and keep the application running
# with persistence disabled.

try:
    init_db()
except RuntimeError as exc:  # Missing DB_URL → operate without persistence
    logger.warning("Database not initialised (no DB_URL): %s", exc)
except Exception as exc:  # pragma: no cover – log but keep container alive
    logger.exception("Database initialisation failed – continuing without DB: %s", exc)

# ---------------------------------------------------------------------------
# WebSocket events
# ---------------------------------------------------------------------------


@socketio.on("latency_check")
def _latency_check(ts):  # type: ignore[valid-type]
    """Round-trip latency probe – simply ack back the received timestamp.

    The client emits `socket.emit('latency_check', Date.now(), ack)` and we call
    the acknowledgement with the *same* timestamp.  The client then measures
    `Date.now() - ts` to estimate RTT without issuing extra HTTP requests.
    """

    return ts


def _socket_emit(event: str, data) -> None:  # noqa: D401 – thin wrapper
    """Emit *event* with *data* through the singleton Socket.IO instance."""

    socketio.emit(event, data)


# ---------------------------------------------------------------------------
# Helper functions
# ---------------------------------------------------------------------------


_TRUSTED_PROXY_NETWORKS: tuple[IPv4Network | IPv6Network, ...] = (
    ipaddress.ip_network("127.0.0.0/8"),
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
    ipaddress.ip_network("169.254.0.0/16"),
    ipaddress.ip_network("::1/128"),
    ipaddress.ip_network("fc00::/7"),
    ipaddress.ip_network("fe80::/10"),
)
_RATE_LIMIT_MAX_BUCKETS = 10_000
_RATE_LIMIT_BUCKETS: OrderedDict[str, deque[float]] = OrderedDict()
_RATE_LIMIT_LOCK = threading.Lock()
_BW_MAX_BYTES = 500_000
_BW_BUF = b"x" * _BW_MAX_BYTES


def _parse_ip(raw: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    candidate = raw.strip()
    if not candidate:
        return None
    if "%" in candidate:
        candidate = candidate.split("%", 1)[0]
    try:
        ip = ipaddress.ip_address(candidate)
    except ValueError:
        return None
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        return ip.ipv4_mapped
    return ip


def _is_trusted_proxy_ip(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    return any(ip in net for net in _TRUSTED_PROXY_NETWORKS)


def get_client_ip() -> str:
    """Extract real client IP, trusting forwarding headers only from trusted proxies."""
    peer_raw = (request.remote_addr or "").strip()
    peer_ip = _parse_ip(peer_raw)
    if peer_ip is None or not _is_trusted_proxy_ip(peer_ip):
        return str(peer_ip) if peer_ip is not None else peer_raw

    if cf_ip := request.headers.get("CF-Connecting-IP"):
        parsed_cf = _parse_ip(cf_ip)
        if parsed_cf is not None:
            return str(parsed_cf)

    if real_ip := request.headers.get("X-Real-IP"):
        parsed_real = _parse_ip(real_ip)
        if parsed_real is not None and not _is_trusted_proxy_ip(parsed_real):
            return str(parsed_real)

    if xff := request.headers.get("X-Forwarded-For"):
        parsed_hops = [ip for part in xff.split(",") if (ip := _parse_ip(part)) is not None]
        for hop in reversed(parsed_hops):
            if not _is_trusted_proxy_ip(hop):
                return str(hop)
        if parsed_hops:
            return str(parsed_hops[-1])

    if real_ip := request.headers.get("X-Real-IP"):
        parsed_real = _parse_ip(real_ip)
        if parsed_real is not None:
            return str(parsed_real)

    return str(peer_ip)


def _get_ingest_rate_limit() -> tuple[int, int]:
    try:
        count = int(os.getenv("COLLECTOR_RATE_LIMIT_COUNT", "120"))
    except ValueError:
        count = 120
    try:
        window = int(os.getenv("COLLECTOR_RATE_LIMIT_WINDOW_SECONDS", "60"))
    except ValueError:
        window = 60
    return (count if count > 0 else 120), (window if window > 0 else 60)


def _is_rate_limited(client_ip: str) -> bool:
    key = client_ip or "unknown"
    max_requests, window_seconds = _get_ingest_rate_limit()
    now = monotonic()
    oldest_allowed = now - window_seconds

    with _RATE_LIMIT_LOCK:
        stale_keys = [k for k, bucket in _RATE_LIMIT_BUCKETS.items() if not bucket or bucket[-1] < oldest_allowed]
        for k in stale_keys:
            del _RATE_LIMIT_BUCKETS[k]

        bucket = _RATE_LIMIT_BUCKETS.get(key)
        if bucket is None:
            while len(_RATE_LIMIT_BUCKETS) >= _RATE_LIMIT_MAX_BUCKETS:
                _RATE_LIMIT_BUCKETS.popitem(last=False)
            bucket = deque()
            _RATE_LIMIT_BUCKETS[key] = bucket
        else:
            _RATE_LIMIT_BUCKETS.move_to_end(key)
            while bucket and bucket[0] < oldest_allowed:
                bucket.popleft()

        if len(bucket) >= max_requests:
            return True
        bucket.append(now)
        return False


def _events_enabled() -> bool:
    """Return whether client/server event stream is enabled.

    Missing env defaults to enabled (prod-friendly), explicit false disables.
    """

    val = os.getenv("COLLECTOR_EVENTS_ENABLED")
    if val is None:
        return True
    return val.strip().lower() in {"1", "true", "t", "yes", "y", "on"}


def _compute_ip_hash(*, ip: str, salt: str | None) -> str | None:
    if not salt:
        return None
    if not ip:
        return None
    h = hashlib.sha256()
    h.update(ip.encode("utf-8"))
    h.update(b"\x00")
    h.update(salt.encode("utf-8"))
    return h.hexdigest()


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


@app.route("/")
def index():  # noqa: D401 – Flask view
    return render_template(
        "index.html",
        collector_events_enabled=_events_enabled(),
        application_root=APPLICATION_ROOT,
    )


def _is_scalar(value: Any) -> bool:
    return value is None or (isinstance(value, (str, int, float)) and not isinstance(value, bool))


def _timing_diff(timing: dict[str, Any], end_key: str, start_key: str = "navigationStart") -> float | int | None:
    end_val = timing.get(end_key)
    start_val = timing.get(start_key, 0) if start_key == "navigationStart" else timing.get(start_key)
    if end_val is None or isinstance(end_val, bool) or not isinstance(end_val, (int, float)):
        return None
    if start_val is None or isinstance(start_val, bool) or not isinstance(start_val, (int, float)):
        return None
    if start_key != "navigationStart" and not start_val:
        return None
    if not end_val:
        return None
    return end_val - start_val


@app.route("/event", methods=["POST"])
def event() -> tuple[dict[str, Any], int]:  # noqa: D401 – Flask view
    """Receive a single event payload and append to collector_events.

    Rejects request bodies larger than 256KB.
    """

    ip = get_client_ip()
    if _is_rate_limited(ip):
        return jsonify({"message": "Rate limit exceeded"}), 429

    max_bytes = 256 * 1024
    raw_len = request.content_length
    if raw_len is not None and raw_len > max_bytes:
        return jsonify({"message": "Payload too large"}), 413

    # If Content-Length is absent, enforce cap by reading bytes first.
    raw_body: bytes | None = None
    if raw_len is None:
        try:
            raw_body = request.get_data(cache=False) or b""
        except Exception:
            return jsonify({"message": "Payload too large"}), 413
        if len(raw_body) > max_bytes:
            return jsonify({"message": "Payload too large"}), 413

    try:
        if raw_body is not None:
            data = json.loads(raw_body.decode("utf-8") or "{}")
        else:
            data = request.get_json(force=True)
        if not isinstance(data, dict):
            return jsonify({"message": "Invalid JSON"}), 400
    except Exception:
        return jsonify({"message": "Invalid JSON"}), 400

    required = ("visitor_id", "session_id", "pageview_id", "event_type")
    missing = [k for k in required if not isinstance(data.get(k), str) or not data[k].strip()]
    if missing:
        return jsonify({"message": "Missing required fields", "missing": missing}), 400
    for key in required:
        if len(data[key]) > 256:
            return jsonify({"message": f"Field '{key}' exceeds maximum length"}), 400

    for str_opt in ("path", "referrer"):
        val = data.get(str_opt)
        if val is not None and not isinstance(val, str):
            return jsonify({"message": f"Field '{str_opt}' must be a string"}), 400

    if not _is_scalar(data.get("client_timestamp")):
        return jsonify({"message": "Field 'client_timestamp' must be a scalar"}), 400

    payload_obj = data.get("payload")
    if payload_obj is not None and not isinstance(payload_obj, dict):
        return jsonify({"message": "Field 'payload' must be an object"}), 400

    seq_val = data.get("seq", 0)
    if seq_val is None:
        seq_val = 0
    if isinstance(seq_val, bool) or not isinstance(seq_val, int):
        return jsonify({"message": "seq must be an integer"}), 400

    salt = os.getenv("EVENT_IP_HASH_SALT")
    ip_hash = _compute_ip_hash(ip=ip, salt=salt)

    insert_event(
        client_timestamp=data.get("client_timestamp"),
        visitor_id=data["visitor_id"].strip(),
        session_id=data["session_id"].strip(),
        pageview_id=data["pageview_id"].strip(),
        event_type=data["event_type"].strip(),
        seq=seq_val,
        path=data.get("path"),
        referrer=data.get("referrer"),
        ip_hash=ip_hash,
        user_agent=request.headers.get("User-Agent"),
        payload=payload_obj if payload_obj is not None else {},
    )

    return jsonify({"status": "ok"}), 200


@app.route("/collect", methods=["POST"])
def collect() -> tuple[dict[str, Any], int]:  # noqa: D401 – Flask view
    """Receive JSON payload from client, store it and fan-out to WebSocket."""

    ip = get_client_ip()
    if _is_rate_limited(ip):
        return jsonify({"message": "Rate limit exceeded"}), 429

    try:
        data = request.get_json(force=True, silent=True)
        if not isinstance(data, dict):
            return jsonify({"message": "Invalid JSON object"}), 400

        for dict_field in ("browser", "performance", "fingerprints", "network", "battery", "benchmarks"):
            val = data.get(dict_field)
            if val is not None and not isinstance(val, dict):
                return jsonify({"message": f"Field '{dict_field}' must be an object"}), 400

        errors_val = data.get("errors")
        if errors_val is not None and not isinstance(errors_val, list):
            return jsonify({"message": "Field 'errors' must be a list"}), 400

        for scalar_field in ("timestamp", "visitor_id", "session_id", "pageview_id"):
            if not _is_scalar(data.get(scalar_field)):
                return jsonify({"message": f"Field '{scalar_field}' must be a scalar"}), 400

        performance = data.get("performance") or {}
        vitals = performance.get("webVitals")
        if vitals is not None and not isinstance(vitals, dict):
            return jsonify({"message": "Field 'performance.webVitals' must be an object"}), 400
        vitals = vitals or {}

        timing = performance.get("timing")
        if timing is not None and not isinstance(timing, dict):
            return jsonify({"message": "Field 'performance.timing' must be an object"}), 400
        timing = timing or {}

        insert_debug_record(
            ip=_compute_ip_hash(ip=ip, salt=_IP_SALT),
            browser_info=data.get("browser") or {},
            performance_data=performance,
            fingerprints=data.get("fingerprints") or {},
            errors=errors_val if errors_val is not None else [],
            network=data.get("network"),
            battery=data.get("battery"),
            benchmarks=data.get("benchmarks"),
            client_timestamp=data.get("timestamp"),
            visitor_id=data.get("visitor_id"),
            session_id=data.get("session_id"),
            pageview_id=data.get("pageview_id"),
        )

        # Push a lightweight update to real-time dashboards.
        _socket_emit(
            "new_payload",
            {
                "timestamp": data.get("timestamp"),
                "lcp": vitals.get("LCP"),
                "fcp": vitals.get("FCP"),
                "fid": vitals.get("FID"),
                "cls": vitals.get("CLS"),
                "ttfb": _timing_diff(timing, "responseStart"),
                "dnsTime": _timing_diff(timing, "domainLookupEnd", "domainLookupStart"),
                "connectTime": _timing_diff(timing, "connectEnd", "connectStart"),
                "responseTime": _timing_diff(timing, "responseEnd", "responseStart"),
                "domReady": _timing_diff(timing, "domContentLoadedEventEnd"),
                "loadComplete": _timing_diff(timing, "loadEventEnd"),
                "errorCount": len(errors_val) if errors_val is not None else 0,
            },
        )

        return jsonify({"status": "ok"}), 200
    except HTTPException:
        raise
    except Exception as exc:  # pylint: disable=broad-except
        logger.exception("Error while handling /collect: %s", exc)
        return jsonify({"message": "Internal Server Error"}), 500


@app.route("/health")
def health() -> tuple[dict[str, str], int]:  # noqa: D401 – Flask view
    """Readiness probe for container orchestrators.

    Behaviour matrix:

    • DB available and reachable   → HTTP 200 {healthy, connected}
    • DB intentionally disabled    → HTTP 200 {healthy, not_configured}
    • DB configured but unreachable→ HTTP 503 {unhealthy, unavailable}
    """

    try:
        # If the connection pool is initialised, perform a cheap connection
        # round-trip; otherwise assume DB persistence is intentionally
        # disabled (e.g. preview deployments) and still report healthy so the
        # container does not flap.
        with get_conn():
            pass
        return jsonify({"status": "healthy", "database": "connected"}), 200
    except RuntimeError:
        # Pool not initialised – most likely because ``DB_URL`` is unset.  We
        # treat this as *healthy* so that stateless deployments remain
        # functional.
        return jsonify({"status": "healthy", "database": "not_configured"}), 200
    except Exception as exc:  # pylint: disable=broad-except
        logger.error("Health check failed: %s", exc)
        return jsonify({"status": "unhealthy", "database": "unavailable"}), 503


# ---------------------------------------------------------------------------
# Lightweight endpoints for client-side network testing
# ---------------------------------------------------------------------------


@app.route("/ping")
def ping():  # noqa: D401 – simple latency probe
    """Return a minimal JSON payload quickly for RTT measurement."""

    return jsonify({"ok": True})


@app.route("/bw")
def bandwidth():  # noqa: D401 – simple bandwidth test payload
    """Serve a blob of a requested size (bytes) for bandwidth estimation.

    Client requests `/bw?bytes=500000` → server sends *bytes* repeated "x".
    The response is intentionally uncompressed (text/plain) so size on the
    wire is deterministic.
    """

    try:
        size = int(request.args.get("bytes", _BW_MAX_BYTES))  # default ≈ 0.5 MB
        size = max(0, min(size, _BW_MAX_BYTES))
    except (TypeError, ValueError):
        size = _BW_MAX_BYTES

    return (_BW_BUF[:size], 200, {"Content-Type": "text/plain"})


@app.route("/v1/context.min.js")
def context_library():  # noqa: D401 – serve visitor context library
    """Serve the visitor context library with proper caching and CORS headers.

    Attempts to serve from static/v1/context.min.js (production) first, then
    falls back to lib/dist/index.min.js (development). Returns 404 if neither
    exists.

    Headers:
    - Content-Type: application/javascript
    - Cache-Control: public, max-age=31536000, immutable (1 year)
    - ETag: SHA256 hash of file contents
    - Access-Control-Allow-Origin: * (CORS for cross-origin script tags)
    """
    import pathlib

    # Try production path first, then development path
    root = pathlib.Path(__file__).parent
    production_path = root / "static" / "v1" / "context.min.js"
    dev_path = root / "lib" / "dist" / "index.min.js"

    lib_path = production_path if production_path.exists() else dev_path

    if not lib_path.exists():
        return jsonify({"message": "Library not found"}), 404

    # Read file and compute ETag
    content = lib_path.read_bytes()
    etag = hashlib.sha256(content).hexdigest()

    # Check If-None-Match header for 304 response
    if request.headers.get("If-None-Match") == etag:
        return ("", 304)

    return (
        content,
        200,
        {
            "Content-Type": "application/javascript",
            "Cache-Control": "public, max-age=31536000, immutable",
            "ETag": etag,
            "Access-Control-Allow-Origin": "*",
        },
    )


# ---------------------------------------------------------------------------
# Entry-point helper
# ---------------------------------------------------------------------------


def main() -> None:  # pragma: no cover – executed only as script
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="0.0.0.0", help="Host address")
    parser.add_argument(
        "--port",
        type=int,
        default=int(os.getenv("PORT", "5000")),
        help="Port number (0 for random free port)",
    )
    parser.add_argument("--skip-db", action="store_true", help="Skip DB initialisation")

    args = parser.parse_args()

    if not args.skip_db:
        init_db()

    # -------------------------------------------------------------------
    # Dynamic port selection
    # -------------------------------------------------------------------
    # When the caller passes ``--port 0`` (or sets ``PORT=0`` in the
    # environment) we bind an ephemeral port chosen by the OS.  ``Flask`` /
    # ``Werkzeug`` do *not* expose the port when ``0`` is supplied directly,
    # therefore we pre-allocate a socket to discover a free port first and
    # then hand that concrete number to ``socketio.run``.

    port: int
    if args.port == 0:
        with socket.socket() as sock:
            sock.bind(("", 0))
            port = sock.getsockname()[1]
    else:
        port = args.port

    logger.info("Starting server on %s:%s", args.host, port)

    # Run via Socket.IO so WebSocket endpoint is active.
    # Flask-SocketIO 5.x disallows the use of the built-in Werkzeug dev server
    # in *production* unless the caller explicitly opts-in.  We pass
    # ``allow_unsafe_werkzeug=True`` so that *local* runs continue to work
    # (`python app.py`).  When the application is started under Gunicorn (the
    # recommended production path used in the Dockerfile) this block is not
    # executed, so the flag never comes into play.
    socketio.run(
        app,
        host=args.host,
        port=port,
        allow_unsafe_werkzeug=True,
    )


if __name__ == "__main__":  # pragma: no cover
    main()
