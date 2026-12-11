"""Telling an outdated desktop app to update (client_compat.py, desktop.py's compat check)."""

import asyncio
import json
import os

from fastapi import FastAPI, HTTPException
from fastapi.responses import Response

os.environ.setdefault("IP_HASH_SECRET", "compat-test-secret")
os.environ.setdefault("ADMIN_API_KEY", "compat-test-admin")


def _get(app, path):
    """(status, headers, body) for a GET through the ASGI app."""
    sent = []

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        sent.append(message)

    scope = {
        "type": "http",
        "method": "GET",
        "path": path,
        "raw_path": path.encode(),
        "query_string": b"",
        "headers": [],
        "client": ("10.0.0.1", 1),
        "server": ("test", 80),
        "scheme": "http",
        "http_version": "1.1",
        "root_path": "",
    }
    asyncio.run(app(scope, receive, send))
    start = next(m for m in sent if m["type"] == "http.response.start")
    headers = {k.decode().lower(): v.decode() for k, v in start["headers"]}
    body = b"".join(m.get("body", b"") for m in sent if m["type"] == "http.response.body")
    return start["status"], headers, body


def _app():
    from client_compat import mark_unknown_routes

    app = FastAPI()
    mark_unknown_routes(app)

    @app.get("/builds/{build_id}")
    def build(build_id: int):
        raise HTTPException(status_code=404, detail="Build not found.")

    @app.get("/ok")
    def ok():
        return {"ok": True}

    return app


def test_only_a_path_no_route_matches_is_marked_unknown():
    from client_compat import UNKNOWN_ROUTE_HEADER

    app = _app()
    status, headers, body = _get(app, "/profile/transfer")
    assert status == 404 and headers.get(UNKNOWN_ROUTE_HEADER.lower()) == "1"
    assert json.loads(body) == {"detail": "Not Found"}

    status, headers, body = _get(app, "/builds/7")
    assert status == 404 and UNKNOWN_ROUTE_HEADER.lower() not in headers
    assert json.loads(body) == {"detail": "Build not found."}

    status, headers, _ = _get(app, "/ok")
    assert status == 200 and UNKNOWN_ROUTE_HEADER.lower() not in headers


def test_the_live_app_marks_unknown_paths():
    import main
    from client_compat import UNKNOWN_ROUTE_HEADER

    status, headers, _ = _get(main.app, "/profile/no-such-thing")
    assert status == 404 and headers.get(UNKNOWN_ROUTE_HEADER.lower()) == "1"


def test_versions_compare_and_dev_builds_are_never_old():
    from client_compat import is_older, parse_version

    assert parse_version("v2.4.1") == (2, 4, 1)
    assert parse_version("2.10.0-desktop") == (2, 10, 0)
    assert is_older("2.4.1", "2.5.0")
    assert is_older("2.9.9", "2.10.0")
    assert not is_older("2.5.0", "2.5.0")
    assert not is_older("2.6.0", "2.5.0")
    assert not is_older("dev", "2.5.0")
    assert not is_older("2.4.1", None)
    assert not is_older("2.4.1", "")


def test_missing_routes_are_told_apart_from_ordinary_not_found():
    from client_compat import UNKNOWN_ROUTE_HEADER, is_missing_route

    assert is_missing_route(404, {UNKNOWN_ROUTE_HEADER: "1"})
    assert is_missing_route(404, {"content-type": "text/html"})  # nginx's allowlist
    assert not is_missing_route(404, {"content-type": "application/json"})
    assert not is_missing_route(502, {"content-type": "text/html"})
    assert not is_missing_route(200, {UNKNOWN_ROUTE_HEADER: "1"})


def test_the_live_site_publishes_its_minimum_desktop_version(monkeypatch):
    from routers import system

    monkeypatch.setattr(system, "MIN_DESKTOP_VERSION", "2.5.0")
    assert json.loads(system.client_versions().body) == {"desktop": {"min_version": "2.5.0"}}
    monkeypatch.setattr(system, "MIN_DESKTOP_VERSION", "")
    assert json.loads(system.client_versions().body) == {"desktop": {"min_version": None}}


class _Live:
    def __init__(self, payload=None, fail=False):
        self.payload, self.fail, self.calls = payload, fail, 0

    def get(self, url, timeout=None):
        self.calls += 1
        if self.fail:
            import requests

            raise requests.ConnectionError("offline")
        payload = self.payload

        class _Res:
            ok = True

            def json(self):
                return payload

        return _Res()


def _fresh_desktop(monkeypatch, version, live):
    import desktop

    monkeypatch.setattr(desktop, "DESKTOP_APP_VERSION", version)
    monkeypatch.setattr(desktop, "_proxy_session", live)
    monkeypatch.setattr(
        desktop, "_compat", {"missing": None, "min_version": None, "checked_at": 0.0, "check_ok": False}
    )
    return desktop


def test_the_app_is_outdated_below_the_live_minimum(monkeypatch):
    live = _Live({"desktop": {"min_version": "2.5.0"}})
    desktop = _fresh_desktop(monkeypatch, "2.4.1", live)
    status = desktop.compat_status()
    assert status["outdated"] is True and status["reason"] == "min_version"
    # The answer is kept for a while, not asked again on every check
    desktop.compat_status()
    assert live.calls == 1

    desktop = _fresh_desktop(monkeypatch, "2.5.0", _Live({"desktop": {"min_version": "2.5.0"}}))
    assert desktop.compat_status()["outdated"] is False


def test_an_unreachable_live_site_never_says_outdated(monkeypatch):
    desktop = _fresh_desktop(monkeypatch, "2.4.1", _Live(fail=True))
    assert desktop.compat_status()["outdated"] is False


def test_a_missing_endpoint_on_the_live_site_flags_the_app(monkeypatch):
    from client_compat import UNKNOWN_ROUTE_HEADER
    from starlette.requests import Request

    desktop = _fresh_desktop(monkeypatch, "2.4.1", _Live({"desktop": {"min_version": None}}))
    request = Request(
        {"type": "http", "method": "POST", "path": "/profile/transfer", "headers": [], "query_string": b""}
    )

    monkeypatch.setattr(
        desktop, "forward_to_remote", lambda *a: Response(status_code=404, headers={"content-type": "application/json"})
    )
    desktop._forward_live(request, b"")
    assert desktop.compat_status()["outdated"] is False

    monkeypatch.setattr(
        desktop, "forward_to_remote", lambda *a: Response(status_code=404, headers={UNKNOWN_ROUTE_HEADER: "1"})
    )
    desktop._forward_live(request, b"")
    status = desktop.compat_status()
    assert status == {
        "app_version": "2.4.1",
        "min_version": None,
        "outdated": True,
        "reason": "missing_endpoint",
        "missing": "/profile/transfer",
    }
