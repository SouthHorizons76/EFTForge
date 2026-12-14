"""Atlas' service status: the strip under every Atlas page's header, the header's status light,
and the /atlas/status page.

- Announcements the admin posts through /admin/atlas/announcements, blue (info), green
  (success) or red (error), optionally expiring, optionally dismissible. They are Atlas' own,
  apart from EFTForge's /announcements, and kept in ATLAS_ANNOUNCEMENTS_FILE.
- Outages: a mode whose lookups the upstream provider answers with "session" (it has lost its
  way into that mode's game server: Atlas' side), or only with "network" for a while (the game
  server itself isn't answering: the game's side). The lookup router reports every provider answer
  to services/atlas_health, which opens an incident with that cause and closes it on the next
  answer the game itself gave; POST /admin/atlas/outages records one by hand and
  DELETE /admin/atlas/outages/{mode} closes one. Always red, never dismissible, and each says
  whose side it's on.
- The overall state the light shows: down (red) while any mode is out, degraded (orange) while
  a mode's recent lookups are being refused or failing (services/atlas_health DEGRADED_*; rate
  limiting never counts), the matching times have stopped updating, or a red announcement is up,
  operational (green) otherwise.

GET /atlas/api/status (polled by every Atlas page) goes through the CDN like /announcements does,
so it is private, no-cache with an ETag: browsers revalidate every poll and an unchanged status
costs a bodyless 304. GET /atlas/api/status/details is the status page's: the same for everyone,
so it is public for STATUS_DETAILS_SECONDS and worked out once per worker in that time.
"""

import hashlib
import json
import logging
import os
import secrets
import sqlite3
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Literal

from fastapi import APIRouter, Body, Depends, HTTPException, Request
from fastapi.responses import Response

from config import RUNTIME_DIR
from routers import atlas
from routers.shared import require_admin
from services import atlas_health

_logger = logging.getLogger(__name__)

router = APIRouter()

ATLAS_ANNOUNCEMENTS_FILE = os.environ.get(
    "ATLAS_ANNOUNCEMENTS_FILE", os.path.join(RUNTIME_DIR, "atlas_announcements.json")
)
STATUS_CACHE_CONTROL = "private, no-cache"
STATUS_DETAILS_SECONDS = 30
# the matching times come in about every 100 s; older than this they've stopped (atlas-matching.js)
MATCHING_STALE_SECONDS = 900
# each mode's change tracker, as routers/atlas names its game
TRACKER_GAMES = {"pve": atlas.PVE, "pvp": atlas.PVP, "season": atlas.EFT, "arena": atlas.ARENA}
MESSAGE_MAX = 500

_lock = threading.Lock()


def _now() -> datetime:
    return datetime.now(timezone.utc)


# ---------------------------------------------------
# Announcements
# ---------------------------------------------------


def _load() -> list[dict]:
    try:
        with open(ATLAS_ANNOUNCEMENTS_FILE, encoding="utf-8") as f:
            return json.load(f).get("announcements", [])
    except (FileNotFoundError, ValueError):
        return []


def _save(rows: list[dict]) -> None:
    os.makedirs(os.path.dirname(ATLAS_ANNOUNCEMENTS_FILE) or ".", exist_ok=True)
    tmp = ATLAS_ANNOUNCEMENTS_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({"announcements": rows}, f, ensure_ascii=False, indent=2)
    os.replace(tmp, ATLAS_ANNOUNCEMENTS_FILE)


def _active(row: dict, now: datetime) -> bool:
    return not row.get("expires_at") or datetime.fromisoformat(row["expires_at"]) > now


# ---------------------------------------------------
# Health
# ---------------------------------------------------


def mode_answered(mode: str, status: int, code: str | None, ms: int = 0) -> None:
    """Called by the lookup router with every answer the provider gives for a mode."""
    atlas_health.record_provider(mode, "ok" if status == 200 and not code else (code or f"http_{status}"), ms)


def lookups_on() -> bool:
    from routers import atlas_lookup  # it imports us

    return bool(atlas_lookup.ATLAS_LOOKUP_URL)


def matching_state(now: datetime) -> dict | None:
    """When the matching times last came in, and whether that's too long ago; None without them."""
    if not atlas.ATLAS_MATCHING_DIR:
        return None
    latest = atlas._read_latest(atlas.ATLAS_MATCHING_DIR)
    updated = latest["time"] if latest else None
    stale = updated is None or now.timestamp() - updated > MATCHING_STALE_SECONDS
    return {
        "state": "degraded" if stale else "operational",
        "updated": datetime.fromtimestamp(updated, timezone.utc).isoformat() if updated else None,
        "datacenters": len(latest["datacenters"]) if latest else 0,
    }


def trackers() -> list[dict]:
    """Each mode's change tracker: how many change sets it has and when the newest was detected.
    The public index lists every set's detected time already, early ones included."""
    out = []
    for mode in TRACKER_GAMES:  # a closed mode's tracker keeps its history
        try:
            sets = atlas._read_index(TRACKER_GAMES[mode])
        except HTTPException:
            continue  # no export folder for that mode
        detected = [x["detected"] for x in sets if isinstance(x, dict) and isinstance(x.get("detected"), str)]
        out.append({"mode": mode, "sets": len(sets), "latest": max(detected) if detected else None})
    return out


def overall(states: dict[str, str], announcements: list[dict], matching: dict | None) -> str:
    if "down" in states.values():
        return "down"
    if (
        "degraded" in states.values()
        or (matching and matching["state"] == "degraded")
        or any(a.get("level") == "error" for a in announcements)
    ):
        return "degraded"
    return "operational"


def _states() -> dict[str, str]:
    if not lookups_on():
        return {m: "unavailable" for m in atlas_health.MODES}
    return atlas_health.mode_states()


# ---------------------------------------------------
# Public status
# ---------------------------------------------------


def _public(row: dict) -> dict:
    return {k: row.get(k) for k in ("id", "message", "message_zh", "level", "created_at", "expires_at", "dismissible")}


@router.get("/atlas/api/status")
def atlas_status(request: Request):
    now = _now()
    # newest first: they're kept in the order they were posted
    rows = [r for r in reversed(_load()) if _active(r, now)]
    announcements = [_public(r) for r in rows]
    states = _states()
    payload = {
        "overall": overall(states, announcements, matching_state(now)),
        "modes": states,
        "announcements": announcements,
        "outages": atlas_health.outages() if lookups_on() else [],
    }
    body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    etag = f'"{hashlib.sha256(body).hexdigest()[:32]}"'
    headers = {"Cache-Control": STATUS_CACHE_CONTROL, "ETag": etag}
    # nginx's gzip turns our ETag weak (W/"..."), so match it inside the header rather than exactly
    if etag in request.headers.get("if-none-match", ""):
        return Response(status_code=304, headers=headers)
    return Response(content=body, media_type="application/json", headers=headers)


_details_cache: dict[str, tuple[float, dict]] = {}


def details_payload(now: datetime | None = None) -> dict:
    now = now or _now()
    rows = [_public(r) for r in reversed(_load()) if _active(r, now)]
    matching = matching_state(now)
    on = lookups_on()
    report = atlas_health.report(now.timestamp()) if on else {"tracked_since": None, "modes": [], "incidents": []}
    states = {m["mode"]: m["state"] for m in report["modes"]} if on else {m: "unavailable" for m in atlas_health.MODES}
    return {
        "server_time": now.isoformat(timespec="seconds"),
        "overall": overall(states, rows, matching),
        "lookups": on,
        # modes whose servers have closed, shown greyed out as Disabled
        "closed": [m for m in atlas_health.ALL_MODES if m in atlas_health.CLOSED_MODES],
        "degraded_rule": {
            "minutes": atlas_health.RECENT_SECONDS // 60,
            "least": atlas_health.DEGRADED_MIN,
            "rate": atlas_health.DEGRADED_RATE,
            "game_down": {"minutes": atlas_health.GAME_DOWN_SECONDS // 60, "least": atlas_health.GAME_DOWN_MIN},
        },
        **report,
        "matching": matching,
        "trackers": trackers(),
        "announcements": rows,
    }


@router.get("/atlas/api/status/details")
def atlas_status_details(response: Response):
    cached = _details_cache.get("details")
    if cached and cached[0] > time.monotonic():
        payload = cached[1]
    else:
        try:
            payload = details_payload()
        except sqlite3.Error:
            _logger.warning("atlas status: couldn't read the health store", exc_info=True)
            raise HTTPException(status_code=503, detail="status unavailable")
        _details_cache["details"] = (time.monotonic() + STATUS_DETAILS_SECONDS, payload)
    response.headers["Cache-Control"] = f"public, max-age={STATUS_DETAILS_SECONDS}"
    return payload


# ---------------------------------------------------
# Admin
# ---------------------------------------------------


@router.post("/admin/atlas/announcements", dependencies=[Depends(require_admin)])
def admin_create_atlas_announcement(
    message: str = Body(..., min_length=1, max_length=MESSAGE_MAX),
    message_zh: str | None = Body(
        default=None, max_length=MESSAGE_MAX, description="Shown instead of message when the page is in Chinese."
    ),
    level: Literal["info", "success", "error"] = Body(
        default="info",
        description="Strip color: info is blue (news, planned maintenance), success is green (something "
        "fixed or back), error is red (something broken right now).",
    ),
    expires_in_hours: float | None = Body(default=None, gt=0, description="Leave out to keep it until deleted."),
    dismissible: bool = Body(default=True, description="Whether a visitor can close it for themselves."),
):
    """Post a strip under the header of every Atlas page. It shows up on open pages within 30 seconds."""
    now = _now()
    row = {
        "id": secrets.token_hex(4),
        "message": message.strip(),
        "message_zh": message_zh.strip() if message_zh and message_zh.strip() else None,
        "level": level,
        "created_at": now.isoformat(timespec="seconds"),
        "expires_at": (
            (now + timedelta(hours=expires_in_hours)).isoformat(timespec="seconds") if expires_in_hours else None
        ),
        "dismissible": dismissible,
    }
    with _lock:
        _save([*_load(), row])
    return row


@router.get("/admin/atlas/announcements", dependencies=[Depends(require_admin)])
def admin_list_atlas_announcements():
    now = _now()
    return {
        "announcements": [{**r, "is_active": _active(r, now)} for r in _load()],
        "outages": atlas_health.outages(),
    }


@router.delete("/admin/atlas/announcements/{announcement_id}", dependencies=[Depends(require_admin)])
def admin_delete_atlas_announcement(announcement_id: str):
    with _lock:
        rows = _load()
        kept = [r for r in rows if r.get("id") != announcement_id]
        if len(kept) == len(rows):
            raise HTTPException(status_code=404, detail="Announcement not found.")
        _save(kept)
    return {"deleted": True, "id": announcement_id}


@router.delete("/admin/atlas/outages/{mode}", dependencies=[Depends(require_admin)])
def admin_clear_atlas_outage(mode: str):
    """Take a mode's red strip down by hand, for a mode that's back before any lookup has shown it."""
    if mode not in atlas_health.MODES:
        raise HTTPException(status_code=422, detail=f"mode must be one of {', '.join(atlas_health.MODES)}")
    if not atlas_health.mark_up(mode):
        raise HTTPException(status_code=404, detail="That mode has no outage.")
    return {"cleared": True, "mode": mode}


@router.post("/admin/atlas/outages", dependencies=[Depends(require_admin)])
def admin_add_atlas_outage(
    mode: str = Body(...),
    cause: Literal["session", "game"] = Body(
        default="game",
        description="game: the game's servers were down (their side); session: Atlas lost its way in (ours).",
    ),
    started: datetime = Body(..., description="ISO 8601 with a time zone."),
    ended: datetime | None = Body(default=None, description="Leave out for an outage still going on."),
):
    """Record an outage the lookups didn't catch, such as one from before game outages were told
    apart. One still going on shows the red strip until a lookup gets through or it's cleared."""
    if mode not in atlas_health.MODES:
        raise HTTPException(status_code=422, detail=f"mode must be one of {', '.join(atlas_health.MODES)}")
    if started.tzinfo is None or (ended is not None and ended.tzinfo is None):
        raise HTTPException(status_code=422, detail="started and ended need a time zone")
    if started > _now() or (ended is not None and (ended <= started or ended > _now())):
        raise HTTPException(status_code=422, detail="started and ended must be in the past, started first")
    if not atlas_health.add_incident(mode, cause, started.timestamp(), ended.timestamp() if ended else None):
        if ended is None:
            raise HTTPException(status_code=409, detail="That mode already has an outage going on.")
        raise HTTPException(status_code=503, detail="The outage couldn't be recorded.")
    _details_cache.clear()
    return {"added": True, "mode": mode, "cause": cause}
