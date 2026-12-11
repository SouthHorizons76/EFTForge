"""Atlas' leaderboards and trends, read from services/player_stats (the profiles real lookups got).

GET /atlas/api/stats/periods     which modes and seasons have players, and the boards there are
GET /atlas/api/leaderboard       one page of a board: ?mode=pvp&board=pmc_kills&page=1, with
                                 &period= for a season (the current one by default), &min_raids=
                                 (each board has its own default) and &days= (only players looked
                                 up in that many days); each row has its 14 day rank movement
GET /atlas/api/stats/standing    where one player stands on every board: ?mode=&accountId=
GET /atlas/api/stats/metrics     every metric a trend can show for these series, named:
                                 ?series=pvp,season:2027-s1 (a mode alone is its current period)
GET /atlas/api/stats/trend       one metric's daily numbers for up to MAX_SERIES series:
                                 ?metric=skill:Covert&series=pvp,pve&days=90
GET /atlas/api/stats/entry       whether Atlas' header shows its Stats button; the admin
                                 switches it with /admin/atlas/stats-entry (hidden by default,
                                 while the data builds up). Only the way in is hidden: /atlas/stats
                                 and everything above work for anyone either way.

Open to everyone and cheap: the boards are worked out at most every few minutes per worker and
the trends once a day's run has summed them up. Every rank and trend is among the players looked
up on Atlas. Routes are plain functions, so FastAPI runs them in its threads and the database
work never sits on the event loop.
"""

import os
import re

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Response
from sqlalchemy.orm import Session

from config import RUNTIME_DIR
from models_items import Item
from routers.shared import get_db, require_admin
from services import player_index, player_stats

router = APIRouter()

STATS_MODES = ("pvp", "pve", "season")
MAX_SERIES = 4
MAX_DAYS = 730
CACHE = "public, max-age=60"
_ACCOUNT_RE = re.compile(r"^[0-9]{1,12}$")
_PERIOD_RE = re.compile(r"^[A-Za-z0-9_.-]{0,32}$")
_METRIC_RE = re.compile(r"^[A-Za-z0-9_.:|-]{1,200}$")
# Present: the header shows its Stats button. Absent (the default): the button stays hidden
STATS_ENTRY_FILE = os.path.join(RUNTIME_DIR, "atlas_stats_shown")


def _mode(mode: str) -> str:
    if mode not in STATS_MODES:
        raise HTTPException(status_code=422, detail=f"mode must be one of {', '.join(STATS_MODES)}")
    return mode


def _period(mode: str, period: str | None) -> str:
    """The period asked for, or the mode's current one: PvP and PvE have one, a season mode
    the running season (ATLAS_SEASON), else the newest one kept."""
    if period is not None:
        if not _PERIOD_RE.match(period):
            raise HTTPException(status_code=422, detail="bad period")
        return period
    if mode not in player_stats.SEASON_MODES:
        return ""
    if player_stats.SEASON:
        return player_stats.SEASON
    kept = [p for p in player_stats.periods() if p["mode"] == mode]
    return max(kept, key=lambda p: p["last"])["period"] if kept else ""


def _series(text: str) -> list[tuple[str, str]]:
    out = []
    for part in (s.strip() for s in text.split(",")):
        if not part:
            continue
        mode, _, period = part.partition(":")
        entry = (_mode(mode), _period(mode, period if ":" in part else None))
        if entry not in out:
            out.append(entry)
    if not out or len(out) > MAX_SERIES:
        raise HTTPException(status_code=422, detail=f"series takes 1 to {MAX_SERIES} modes")
    return out


@router.get("/atlas/api/stats/periods")
def stats_periods(response: Response):
    response.headers["Cache-Control"] = CACHE
    return {
        "periods": player_stats.periods(),
        "season": player_stats.SEASON or None,
        "boards": [{"id": b, "minRaids": s["min_raids"]} for b, s in player_stats.BOARDS.items()],
        "windowDays": player_stats.WINDOW_DAYS,
        "movementDays": player_stats.MOVEMENT_DAYS,
    }


@router.get("/atlas/api/leaderboard")
def stats_leaderboard(
    response: Response,
    mode: str = "pvp",
    board: str = "pmc_kills",
    period: str | None = None,
    page: int = Query(1, ge=1, le=100000),
    min_raids: int | None = Query(None, ge=0, le=100000),
    days: int = Query(0, ge=0, le=MAX_DAYS),
):
    if board not in player_stats.BOARDS:
        raise HTTPException(status_code=422, detail="unknown board")
    mode = _mode(mode)
    period = _period(mode, period)
    body = player_stats.leaderboard(mode, period, board, page, min_raids, days)
    names = player_index.nicknames(mode, [r["accountId"] for r in body["rows"]])
    for row in body["rows"]:
        row["nickname"] = names.get(row["accountId"])
    response.headers["Cache-Control"] = CACHE
    return {"mode": mode, "period": period, **body}


@router.get("/atlas/api/stats/standing")
def stats_standing(
    response: Response, account_id: str = Query(..., alias="accountId"), mode: str = "pvp", period: str | None = None
):
    if not _ACCOUNT_RE.match(account_id.strip()):
        raise HTTPException(status_code=422, detail="accountId must be digits")
    mode = _mode(mode)
    period = _period(mode, period)
    response.headers["Cache-Control"] = CACHE
    return {"mode": mode, "period": period, "boards": player_stats.standing(mode, period, account_id.strip())}


def _item_names(entries: list[dict], db: Session) -> None:
    """Names and icons from tarkov.db for the metrics about an item: what's worn (gear:<slot>:<tpl>)
    and weapon mastering (named after the first weapon it covers)."""
    tpls = {}
    for e in entries:
        if e["id"].startswith("gear:"):
            tpls[e["id"]] = e["id"].rsplit(":", 1)[-1]
        elif e["id"].startswith("mastering:") and isinstance(e.get("extra"), dict) and e["extra"].get("tpl"):
            tpls[e["id"]] = e["extra"]["tpl"]
    if not tpls:
        return
    items = {i.id: i for i in db.query(Item).filter(Item.id.in_(set(tpls.values())))}
    for e in entries:
        item = items.get(tpls.get(e["id"], ""))
        if item:
            e["en"] = item.short_name if e["id"].startswith("mastering:") and item.short_name else item.name
            e["ch"] = (item.short_name_zh if e["id"].startswith("mastering:") else item.name_zh) or e["en"]
            e["icon"] = item.icon_link


@router.get("/atlas/api/stats/metrics")
def stats_metrics(response: Response, series: str = "pvp", db: Session = Depends(get_db)):
    entries = player_stats.catalog(_series(series))
    _item_names(entries, db)
    response.headers["Cache-Control"] = CACHE
    return {"metrics": entries}


@router.get("/atlas/api/stats/trend")
def stats_trend(response: Response, metric: str, series: str = "pvp", days: int = Query(90, ge=1, le=MAX_DAYS)):
    if not _METRIC_RE.match(metric):
        raise HTTPException(status_code=422, detail="bad metric")
    response.headers["Cache-Control"] = CACHE
    return {"metric": metric, "days": days, "series": player_stats.trend(metric, _series(series), days)}


# Read from the file every time, so a switch made through one worker shows in all of them at once
def entry_shown() -> bool:
    return os.path.exists(STATS_ENTRY_FILE)


@router.get("/atlas/api/stats/entry")
def stats_entry(response: Response):
    response.headers["Cache-Control"] = "no-store"
    return {"shown": entry_shown()}


@router.get("/admin/atlas/stats-entry", dependencies=[Depends(require_admin)])
def admin_get_stats_entry():
    return {"shown": entry_shown()}


@router.post("/admin/atlas/stats-entry", dependencies=[Depends(require_admin)])
def admin_set_stats_entry(shown: bool = Body(..., embed=True)):
    if shown:
        os.makedirs(os.path.dirname(STATS_ENTRY_FILE) or ".", exist_ok=True)
        open(STATS_ENTRY_FILE, "w").close()
    else:
        try:
            os.remove(STATS_ENTRY_FILE)
        except FileNotFoundError:
            pass
    return {"shown": shown}
