"""Telling an outdated desktop app that it should update.

The desktop app bundles its own frontend, so an installed copy keeps calling the endpoints
it shipped with long after the live site has changed. Two signals tell it to update:

  - the live site publishes the oldest desktop version it fully supports
    (GET /health/clients, from MIN_DESKTOP_VERSION), bumped whenever a release changes or
    removes something older apps rely on;
  - every 404 for a path no route matches carries UNKNOWN_ROUTE_HEADER, so the desktop's
    community proxy can tell "this endpoint is gone" apart from an ordinary "build not
    found" and flag itself without anyone bumping a version.

The desktop side lives in desktop.py (the proxy notes missing routes, /desktop/compat
reports) and frontend/modules/desktop-settings.js (the update notice)."""

import re

from fastapi import FastAPI, Request
from fastapi.exception_handlers import http_exception_handler
from starlette.exceptions import HTTPException as StarletteHTTPException

UNKNOWN_ROUTE_HEADER = "X-EFTForge-Unknown-Route"


def mark_unknown_routes(app: FastAPI) -> None:
    """Answer requests no route matches as before, plus UNKNOWN_ROUTE_HEADER."""

    @app.exception_handler(StarletteHTTPException)
    async def _http_error(request: Request, exc: StarletteHTTPException):
        response = await http_exception_handler(request, exc)
        # The router sets "endpoint" in the scope once a route matched, so a 404 without it
        # means the path itself is unknown, not that the route found nothing
        if exc.status_code == 404 and "endpoint" not in request.scope:
            response.headers[UNKNOWN_ROUTE_HEADER] = "1"
        return response


_VERSION_RE = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)")


def parse_version(value) -> tuple[int, int, int] | None:
    match = _VERSION_RE.match(str(value or "").strip())
    return tuple(int(part) for part in match.groups()) if match else None


def is_older(version, minimum) -> bool:
    """Whether `version` is below `minimum`; False when either can't be read (a dev build)."""
    have, need = parse_version(version), parse_version(minimum)
    return bool(have and need and have < need)


def is_missing_route(status: int, headers) -> bool:
    """Whether a live answer means the endpoint the app called doesn't exist there."""
    if status == 404 and headers.get(UNKNOWN_ROUTE_HEADER) == "1":
        return True
    # A top level path prod's nginx doesn't allow is answered by nginx's own HTML page
    content_type = (headers.get("content-type") or "").lower()
    return status == 404 and content_type.startswith("text/html")
