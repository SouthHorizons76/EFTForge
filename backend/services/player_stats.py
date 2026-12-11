"""Atlas' player stats history: what every profile looked up on Atlas said, kept over time, for
the leaderboards and for trends across all the players Atlas has seen.

Only real lookups feed it (record, called by routers/atlas_lookup.py for every profile the
provider answers): nothing here asks the provider for a profile on its own. Each profile is
cut down to its numbers and choices (extract): level, prestige, league rank, every overall
counter of the PMC and the Scav, skills, weapon mastering, achievements with when each was
done, endings, seasonal modifiers, the equipped gear and each weapon's parts, the favorites.
Names stay out of it; the names of skills, achievements, modifiers and endings go into a
table of their own (labels), and items are named from tarkov.db when a page asks.

In RUNTIME_DIR/player_stats.sqlite3, shared by every worker:
- latest: one row per (mode, period, account), the newest profile, with the numbers the
  leaderboards sort on as their own columns (headline).
- snapshots: one row per (mode, period, account, UTC day), the day's last profile, with the
  same columns. A profile no different from the one kept before it adds no row, so an account
  looked up day after day without playing costs nothing more. The leaderboards' rank
  movement reads them.
- daily: the trends. Every AGGREGATE_SECONDS one worker sums up the players seen in the last
  WINDOW_DAYS, each as they were when last looked up, into one row per metric for the day:
  how many players and the mean and percentiles of a number (kind "v"), or how many players
  have something (kind "s": an achievement, a modifier, an item worn). The day's last run is
  what's kept, so a day is a picture of everyone seen in the month up to it.
- labels: names for metric ids, from the profiles themselves.
Profiles are kept as zlib-compressed JSON (about 2 to 4 KB each).

A period separates data that mustn't be mixed: a season mode's profiles go under the season
they're from (ATLAS_SEASON, e.g. "2027-s1"), and while it's unset a season mode's lookups
aren't kept at all, so one season's numbers never land under another's. PvP and PvE have one
running period ("") for now. Modes in RECORD_MODES are kept; the rest aren't.

Every rank and every trend is among the players looked up on Atlas, not all players.
"""

import asyncio
import json
import logging
import os
import sqlite3
import threading
import time
import zlib

from config import RUNTIME_DIR

_logger = logging.getLogger(__name__)

FORMAT = 1
SEASON_MODES = frozenset({"season"})
RECORD_MODES = frozenset(
    m.strip() for m in os.environ.get("ATLAS_STATS_MODES", "pvp,pve,season").split(",") if m.strip()
)
SEASON = os.environ.get("ATLAS_SEASON", "").strip()

DAY = 86400
WINDOW_DAYS = 30  # a trend's day counts the players seen in this many days up to it
AGGREGATE_SECONDS = 1800
MIN_PLAYERS = 10  # a number fewer players have isn't trended
MIN_SHARE_PLAYERS = 3  # nor an item fewer players wear
RATIO_MIN_RAIDS = 20  # survival rate and K/D only count for a player with this many raids
MOVEMENT_DAYS = 14
BOARD_CACHE_SECONDS = 300
PAGE_SIZE = 100

_DB_PATH = os.path.join(RUNTIME_DIR, "player_stats.sqlite3")
_schema_lock = threading.Lock()
_schema_ready = False
_warned_no_season = False

# The numbers latest and snapshots keep as their own columns, worked out by headline()
HEADLINE = (
    "level",
    "experience",
    "prestige",
    "league",
    "achievements",
    "raids",
    "survived",
    "pmc_kills",
    "kills",
    "deaths",
    "time",
    "streak",
    "scav_pmc_kills",
    "active",
)


def _connect() -> sqlite3.Connection:
    global _schema_ready
    con = sqlite3.connect(_DB_PATH, timeout=10, isolation_level=None)
    if not _schema_ready:
        with _schema_lock:
            con.execute("PRAGMA journal_mode=WAL")
            columns = ", ".join(f"{c} INTEGER" for c in HEADLINE)
            # at: when the profile was looked up (Unix ms); data: extract()'s JSON, zlib'd
            con.execute(
                "CREATE TABLE IF NOT EXISTS latest (mode TEXT NOT NULL, period TEXT NOT NULL,"
                " account_id TEXT NOT NULL, at INTEGER NOT NULL, side TEXT, " + columns + ", data BLOB NOT NULL,"
                " PRIMARY KEY (mode, period, account_id))"
            )
            con.execute("CREATE INDEX IF NOT EXISTS latest_at ON latest (mode, period, at)")
            # day: whole UTC days since 1970
            con.execute(
                "CREATE TABLE IF NOT EXISTS snapshots (mode TEXT NOT NULL, period TEXT NOT NULL,"
                " account_id TEXT NOT NULL, day INTEGER NOT NULL, at INTEGER NOT NULL, " + columns + ","
                " data BLOB NOT NULL, PRIMARY KEY (mode, period, account_id, day))"
            )
            con.execute("CREATE INDEX IF NOT EXISTS snapshots_day ON snapshots (mode, period, day)")
            con.execute(
                "CREATE TABLE IF NOT EXISTS daily (mode TEXT NOT NULL, period TEXT NOT NULL, day INTEGER NOT NULL,"
                " metric TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL, mean REAL,"
                " p10 REAL, p25 REAL, p50 REAL, p75 REAL, p90 REAL, PRIMARY KEY (mode, period, day, metric))"
            )
            con.execute(
                "CREATE TABLE IF NOT EXISTS labels (id TEXT PRIMARY KEY, en TEXT NOT NULL, ch TEXT NOT NULL,"
                " extra TEXT)"
            )
            con.execute("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value REAL NOT NULL)")
            _schema_ready = True
    return con


def _number(value):
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def _counters(side) -> dict:
    """A side's overall counters as {"Key|Parts": value}, and its time in game."""
    side = side if isinstance(side, dict) else {}
    out = {}
    for entry in side.get("counters") or []:
        if not (isinstance(entry, list) and len(entry) == 2 and isinstance(entry[0], list)):
            continue
        value = _number(entry[1])
        if value is not None:
            out["|".join(str(k) for k in entry[0])] = value
    return {"time": _number(side.get("time")), "c": out}


def _parts(node) -> list[str]:
    """Every part attached to an item, at any depth, as sorted template ids."""
    found = []
    stack = list((node or {}).get("children") or [])
    while stack:
        child = stack.pop()
        if isinstance(child, dict):
            if isinstance(child.get("tpl"), str) and child["tpl"]:
                found.append(child["tpl"])
            stack.extend(child.get("children") or [])
    return sorted(found)


def extract(body: dict) -> dict:
    """A profile's numbers and choices, nothing that's only for showing it."""
    skills = body.get("skills") if isinstance(body.get("skills"), dict) else {}
    achievements = body.get("achievements") if isinstance(body.get("achievements"), dict) else {}
    league = body.get("league") if isinstance(body.get("league"), dict) else {}
    perks = body.get("perks") if isinstance(body.get("perks"), dict) else {}
    stats = body.get("stats") if isinstance(body.get("stats"), dict) else {}
    ending = body.get("ending") if isinstance(body.get("ending"), dict) else {}
    gear, weapons = {}, {}
    for slot in body.get("slots") or []:
        if not isinstance(slot, dict) or not isinstance(slot.get("tpl"), str):
            continue
        gear[str(slot.get("slot") or "")] = slot["tpl"]
        parts = _parts(slot)
        if parts:
            weapons[str(slot.get("slot") or "")] = parts
    common = [s for s in skills.get("common") or [] if isinstance(s, dict) and isinstance(s.get("id"), str)]
    # when a skill was last trained: the closest the profile comes to when the player last played
    active = [a for a in (_number(s.get("lastAccess")) for s in common) if a]

    def progress(key):
        entry = body.get(key)
        return _number(entry.get("completed")) if isinstance(entry, dict) else None

    return {
        "v": FORMAT,
        "side": body.get("side") if isinstance(body.get("side"), str) else None,
        "level": _number(body.get("level")),
        "experience": _number(body.get("experience")),
        "prestige": _number(body.get("prestigeLevel")),
        "member": _number(body.get("memberCategory")),
        "active": max(active) if active else None,
        "league": [_number(league.get("rank")), _number(league.get("max"))] if league else None,
        "ending": ending.get("id") if isinstance(ending.get("id"), str) else None,
        "endings": sorted(e["id"] for e in body.get("endingsReached") or [] if isinstance((e or {}).get("id"), str)),
        "achievements": {
            a["id"]: _number(a.get("at"))
            for a in achievements.get("done") or []
            if isinstance(a, dict) and isinstance(a.get("id"), str)
        },
        "pmc": _counters(stats.get("pmc")),
        "scav": _counters(stats.get("scav")),
        "skills": {s["id"]: _number(s.get("progress")) for s in common},
        "mastering": {
            m["id"]: [_number(m.get("progress")), _number(m.get("kills"))]
            for m in skills.get("mastering") or []
            if isinstance(m, dict) and isinstance(m.get("id"), str)
        },
        "perks": sorted(
            p["id"]
            for kind in ("common", "personal")
            for p in perks.get(kind) or []
            if isinstance(p, dict) and isinstance(p.get("id"), str)
        ),
        "battlePass": progress("battlePass"),
        "seasonalRewards": progress("seasonalRewards"),
        "gear": gear,
        "weapons": weapons,
        "favorites": [
            f["tpl"] for f in body.get("favorites") or [] if isinstance(f, dict) and isinstance(f.get("tpl"), str)
        ],
    }


def counter(side: dict, *parts: str) -> float:
    """The first counter whose key holds every one of `parts`, as the players page reads them."""
    for key, value in (side or {}).get("c", {}).items():
        names = key.split("|")
        if all(p in names for p in parts):
            return value
    return 0


def headline(data: dict) -> dict:
    """The numbers the leaderboards sort on, for the PMC, worked out as the players page does."""
    pmc = data.get("pmc") or {}
    scav = data.get("scav") or {}
    league = data.get("league") or [None, None]
    return {
        "level": data.get("level"),
        "experience": data.get("experience"),
        "prestige": data.get("prestige"),
        "league": league[0],
        "achievements": len(data.get("achievements") or {}),
        "raids": counter(pmc, "Sessions", "Pmc"),
        "survived": counter(pmc, "ExitStatus", "Survived", "Pmc"),
        "pmc_kills": counter(pmc, "KilledPmc"),
        "kills": counter(pmc, "Kills"),
        "deaths": counter(pmc, "Deaths"),
        "time": pmc.get("time"),
        "streak": counter(pmc, "LongestWinStreak", "Pmc"),
        "scav_pmc_kills": counter(scav, "KilledPmc"),
        "active": data.get("active"),
    }


def _period(mode: str) -> str | None:
    """The period a mode's profiles go under now; None when they aren't kept."""
    global _warned_no_season
    if mode not in RECORD_MODES:
        return None
    if mode in SEASON_MODES:
        if not SEASON and not _warned_no_season:
            _warned_no_season = True
            _logger.warning("player stats: ATLAS_SEASON is unset, so %s lookups aren't kept", mode)
        return SEASON or None
    return ""


def _pack(data: dict) -> bytes:
    return zlib.compress(json.dumps(data, separators=(",", ":"), sort_keys=True).encode("utf-8"), 9)


def unpack(blob: bytes) -> dict:
    return json.loads(zlib.decompress(blob))


def _numbers(data: dict) -> dict:
    """What a profile says that can change from day to day: all of it but the gear, which
    changes every raid and would make nearly every lookup a new snapshot on its own."""
    return {k: v for k, v in data.items() if k not in ("gear", "weapons", "favorites")}


# Names this worker wrote lately, so a lookup doesn't rewrite every skill's name each time
_labelled: dict[str, float] = {}
LABEL_REFRESH_SECONDS = 6 * 3600


def _localized(entry) -> str:
    """A name the provider gives as {name, description} per language (or as plain text)."""
    if isinstance(entry, dict):
        entry = entry.get("name")
    return entry if isinstance(entry, str) else ""


def _names(body: dict) -> list[tuple]:
    """(metric id, en, ch, extra) for what a profile names: skills, achievements (with their
    rarity), modifiers, endings."""
    out = []
    skills = body.get("skills") if isinstance(body.get("skills"), dict) else {}
    for s in skills.get("common") or []:
        if isinstance(s, dict) and isinstance(s.get("id"), str) and isinstance(s.get("name"), dict):
            out.append((f"skill:{s['id']}", s["name"].get("en") or "", s["name"].get("ch") or "", None))
    for m in skills.get("mastering") or []:
        if isinstance(m, dict) and isinstance(m.get("id"), str):
            templates = [t for t in m.get("templates") or [] if isinstance(t, str)]
            out.append(
                (f"mastering:{m['id']}", m["id"], m["id"], json.dumps({"tpl": templates[0]}) if templates else None)
            )
    achievements = body.get("achievements") if isinstance(body.get("achievements"), dict) else {}
    for a in achievements.get("done") or []:
        if isinstance(a, dict) and isinstance(a.get("id"), str):
            en, ch = _localized(a.get("en")), _localized(a.get("ch"))
            extra = {"rarity": a.get("rarity")} if isinstance(a.get("rarity"), str) else None
            out.append((f"ach:{a['id']}", en, ch, json.dumps(extra) if extra else None))
    perks = body.get("perks") if isinstance(body.get("perks"), dict) else {}
    for kind in ("common", "personal"):
        for p in perks.get(kind) or []:
            if isinstance(p, dict) and isinstance(p.get("id"), str):
                out.append((f"perk:{p['id']}", _localized(p.get("en")), _localized(p.get("ch")), None))
    for e in [body.get("ending"), *(body.get("endingsReached") or [])]:
        if isinstance(e, dict) and isinstance(e.get("id"), str) and isinstance(e.get("en"), str):
            out.append((f"ending:{e['id']}", e.get("en") or "", e.get("ch") or "", None))
    return out


def record(mode: str, account_id: str, body: dict, now: float | None = None) -> None:
    """Keep what a profile lookup just answered. Never raises: a lookup doesn't fail over this."""
    period = _period(mode)
    if period is None or not isinstance(body, dict) or not str(account_id).isdigit():
        return
    try:
        data = extract(body)
        now = time.time() if now is None else now
        at, day = int(now * 1000), int(now // DAY)
        blob = _pack(data)
        values = [headline(data)[c] for c in HEADLINE]
        names = [n for n in _names(body) if now - _labelled.get(n[0], 0) > LABEL_REFRESH_SECONDS]
        marks = ", ".join("?" for _ in HEADLINE)
        con = _connect()
        try:
            con.execute("BEGIN IMMEDIATE")
            try:
                con.execute(
                    f"INSERT OR REPLACE INTO latest VALUES (?, ?, ?, ?, ?, {marks}, ?)",
                    (mode, period, str(account_id), at, data["side"], *values, blob),
                )
                # the last snapshot before today: a day that says nothing new isn't kept
                before = con.execute(
                    "SELECT data FROM snapshots WHERE mode = ? AND period = ? AND account_id = ? AND day < ?"
                    " ORDER BY day DESC LIMIT 1",
                    (mode, period, str(account_id), day),
                ).fetchone()
                if before is not None and _numbers(unpack(before[0])) == _numbers(data):
                    con.execute(
                        "DELETE FROM snapshots WHERE mode = ? AND period = ? AND account_id = ? AND day = ?",
                        (mode, period, str(account_id), day),
                    )
                else:
                    con.execute(
                        f"INSERT OR REPLACE INTO snapshots VALUES (?, ?, ?, ?, ?, {marks}, ?)",
                        (mode, period, str(account_id), day, at, *values, blob),
                    )
                # a name the profile left empty doesn't wipe one we have
                con.executemany(
                    "INSERT INTO labels VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET"
                    " en = CASE WHEN excluded.en != '' THEN excluded.en ELSE en END,"
                    " ch = CASE WHEN excluded.ch != '' THEN excluded.ch ELSE ch END,"
                    " extra = COALESCE(excluded.extra, extra)",
                    names,
                )
                con.execute("COMMIT")
            except BaseException:
                con.execute("ROLLBACK")
                raise
        finally:
            con.close()
        for n in names:
            _labelled[n[0]] = now
    except (sqlite3.Error, ValueError, TypeError, KeyError, AttributeError, zlib.error) as exc:
        _logger.warning("player stats: couldn't keep a %s profile: %s", mode, exc)


def _read(fn, default):
    """fn(con) over the store, or `default` when there's no store yet or it can't be read."""
    if not os.path.exists(_DB_PATH):
        return default
    try:
        con = _connect()
        try:
            return fn(con)
        finally:
            con.close()
    except sqlite3.Error as exc:
        _logger.warning("player stats: couldn't read: %s", exc)
        return default


# ---------------------------------------------------------------- leaderboards


def _survival(r):
    return round(100 * r["survived"] / r["raids"], 1) if r["raids"] else None


def _kd(r):
    return round(r["pmc_kills"] / max(r["deaths"] or 0, 1), 2) if r["pmc_kills"] is not None else None


def _hours(r):
    return round(r["time"] / 3600, 1) if r["time"] is not None else None


# Each board: what it ranks by (the value shown and a sort key, highest first), and the fewest
# raids a player needs on it by default
BOARDS = {
    "pmc_kills": {"value": lambda r: r["pmc_kills"], "min_raids": 0},
    "kills": {"value": lambda r: r["kills"], "min_raids": 0},
    "kd": {"value": _kd, "min_raids": RATIO_MIN_RAIDS * 5},
    "scav_pmc_kills": {"value": lambda r: r["scav_pmc_kills"], "min_raids": 0},
    "streak": {"value": lambda r: r["streak"], "min_raids": 0},
    "hours": {"value": _hours, "min_raids": 0},
    "raids": {"value": lambda r: r["raids"], "min_raids": 0},
    "survival": {"value": _survival, "min_raids": RATIO_MIN_RAIDS * 5},
    # the level board puts prestige first, as the game counts progress
    "level": {
        "value": lambda r: r["level"],
        "key": lambda r: (r["prestige"] or 0, r["experience"] or 0),
        "min_raids": 0,
    },
    "achievements": {"value": lambda r: r["achievements"], "min_raids": 0},
    # league rank 1 is the lowest, so higher is better here too; only a season has one
    "league": {"value": lambda r: r["league"], "min_raids": 0},
}

_ROW_COLUMNS = ("account_id", "at", "side", *HEADLINE)
_boards_cache: dict[tuple, tuple[float, list]] = {}
_boards_lock = threading.Lock()


def _ranked(rows: list[dict], board: str, min_raids: int) -> list[tuple]:
    """(rank, sort key, row) for every row on the board, best first; tied players share a rank."""
    spec = BOARDS[board]
    keyed = []
    for r in rows:
        if (r["raids"] or 0) < min_raids:
            continue
        value = spec["value"](r)
        if value is None or (value == 0 and board != "level"):
            continue
        keyed.append((spec["key"](r) if "key" in spec else value, value, r))
    keyed.sort(key=lambda k: k[0], reverse=True)
    out, rank, last = [], 0, object()
    for i, (key, value, r) in enumerate(keyed):
        if key != last:
            rank, last = i + 1, key
        out.append((rank, value, r))
    return out


def _board(mode: str, period: str, board: str, min_raids: int, days: int, now: float) -> list[dict]:
    """The whole board, each entry with its rank, value and movement, cached for a few minutes."""
    key = (mode, period, board, min_raids, days)
    with _boards_lock:
        hit = _boards_cache.get(key)
        if hit and now - hit[0] < BOARD_CACHE_SECONDS:
            return hit[1]

    def load(con):
        where = "mode = ? AND period = ?" + (" AND at >= ?" if days else "")
        params = (mode, period, *((int((now - days * DAY) * 1000),) if days else ()))
        current = con.execute(f"SELECT {', '.join(_ROW_COLUMNS)} FROM latest WHERE {where}", params).fetchall()
        then = int(now // DAY) - MOVEMENT_DAYS
        past = con.execute(
            f"SELECT s.account_id, s.at, NULL, {', '.join('s.' + c for c in HEADLINE)} FROM snapshots s"
            " JOIN (SELECT account_id, MAX(day) AS day FROM snapshots WHERE mode = ? AND period = ? AND day <= ?"
            " GROUP BY account_id) m ON s.account_id = m.account_id AND s.day = m.day"
            " WHERE s.mode = ? AND s.period = ?",
            (mode, period, then, mode, period),
        ).fetchall()
        return current, past

    current, past = _read(load, ([], []))
    rows = [dict(zip(_ROW_COLUMNS, r)) for r in current]
    ranked = _ranked(rows, board, min_raids)
    # movement as pmcindex-style boards count it: among players on the board both then and now
    before = {
        r["account_id"]: rank for rank, _, r in _ranked([dict(zip(_ROW_COLUMNS, p)) for p in past], board, min_raids)
    }
    both = [(rank, value, r) for rank, value, r in ranked if r["account_id"] in before]
    now_among = {r["account_id"]: i for i, (_, _, r) in enumerate(both)}
    then_order = sorted(both, key=lambda e: before[e[2]["account_id"]])
    then_among = {e[2]["account_id"]: i for i, e in enumerate(then_order)}
    entries = []
    for rank, value, r in ranked:
        aid = r["account_id"]
        entries.append(
            {
                "rank": rank,
                "accountId": aid,
                "value": value,
                "side": r["side"],
                "level": r["level"],
                "prestige": r["prestige"],
                "hours": _hours(r),
                "raids": r["raids"],
                "kd": _kd(r),
                "survival": _survival(r),
                "at": r["at"],
                "active": r["active"],
                "change": then_among[aid] - now_among[aid] if aid in now_among else None,
            }
        )
    with _boards_lock:
        _boards_cache[key] = (now, entries)
        if len(_boards_cache) > 200:
            for old in sorted(_boards_cache, key=lambda k: _boards_cache[k][0])[:100]:
                _boards_cache.pop(old, None)
    return entries


def leaderboard(
    mode: str,
    period: str,
    board: str,
    page: int = 1,
    min_raids: int | None = None,
    days: int = 0,
    now: float | None = None,
) -> dict:
    """One page of a board: {board, total, page, pages, minRaids, rows}."""
    now = time.time() if now is None else now
    min_raids = BOARDS[board]["min_raids"] if min_raids is None else max(0, int(min_raids))
    entries = _board(mode, period, board, min_raids, max(0, int(days)), now)
    pages = max(1, -(-len(entries) // PAGE_SIZE))
    page = min(max(1, int(page)), pages)
    return {
        "board": board,
        "total": len(entries),
        "page": page,
        "pages": pages,
        "pageSize": PAGE_SIZE,
        "minRaids": min_raids,
        "rows": entries[slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)],
    }


def standing(mode: str, period: str, account_id: str, now: float | None = None) -> dict:
    """Where one player stands on each board (with its default minimum raids): {board: {rank, total, value}}."""
    now = time.time() if now is None else now
    out = {}
    for board, spec in BOARDS.items():
        entries = _board(mode, period, board, spec["min_raids"], 0, now)
        for e in entries:
            if e["accountId"] == str(account_id):
                out[board] = {"rank": e["rank"], "total": len(entries), "value": e["value"]}
                break
    return out


def clear_cache() -> None:
    with _boards_lock:
        _boards_cache.clear()


def periods() -> list[dict]:
    """Every (mode, period) with players kept: how many and when the first and newest were seen."""

    def load(con):
        return con.execute(
            "SELECT mode, period, COUNT(*), MIN(at), MAX(at) FROM latest GROUP BY mode, period ORDER BY mode, period"
        ).fetchall()

    return [
        {"mode": m, "period": p, "players": n, "first": first, "last": last} for m, p, n, first, last in _read(load, [])
    ]


# ---------------------------------------------------------------- trends


def metrics(data: dict) -> tuple[dict, set]:
    """A profile as trend metrics: ({id: number}, {ids of what the player has})."""
    head = headline(data)
    values = {}

    def put(key, value):
        if value is not None:
            values[key] = value

    for key in ("level", "prestige", "raids", "pmc_kills", "kills", "deaths", "achievements", "streak"):
        put(key, head[key])
    put("scav_pmc_kills", head["scav_pmc_kills"])
    put("league", head["league"])
    put("hours", _hours(head))
    put("scav_raids", counter(data.get("scav") or {}, "Sessions", "Scav"))
    if (head["raids"] or 0) >= RATIO_MIN_RAIDS:
        put("survival", _survival(head))
        put("kd", _kd(head))
    put("endings", len(data.get("endings") or []))
    put("battle_pass", data.get("battlePass"))
    for sid, progress in (data.get("skills") or {}).items():
        if progress is not None:
            values[f"skill:{sid}"] = progress / 100
    for mid, (progress, _kills) in (data.get("mastering") or {}).items():
        put(f"mastering:{mid}", progress)
    for side in ("pmc", "scav"):
        for key, value in ((data.get(side) or {}).get("c") or {}).items():
            values[f"{side}:{key}"] = value
    has = {f"ach:{a}" for a in data.get("achievements") or {}}
    has |= {f"perk:{p}" for p in data.get("perks") or []}
    has |= {f"ending:{e}" for e in data.get("endings") or []}
    has |= {f"gear:{slot}:{tpl}" for slot, tpl in (data.get("gear") or {}).items()}
    if data.get("side"):
        has.add(f"side:{data['side']}")
    return values, has


def _percentile(ordered: list, q: float) -> float:
    if len(ordered) == 1:
        return float(ordered[0])
    pos = (len(ordered) - 1) * q
    lo = int(pos)
    hi = min(lo + 1, len(ordered) - 1)
    return float(ordered[lo] + (ordered[hi] - ordered[lo]) * (pos - lo))


def summarize(profiles: list[dict]) -> list[tuple]:
    """(metric, kind, n, mean, p10, p25, p50, p75, p90) over a day's players."""
    numbers: dict[str, list] = {}
    counts: dict[str, int] = {}
    for data in profiles:
        values, has = metrics(data)
        for key, value in values.items():
            numbers.setdefault(key, []).append(value)
        for key in has:
            counts[key] = counts.get(key, 0) + 1
    total = len(profiles)
    # how many players the day counts, as a number a chart can draw like any other
    rows = [("players", "v", total, *(float(total),) * 6)]
    for key, vals in numbers.items():
        if len(vals) < MIN_PLAYERS:
            continue
        vals.sort()
        rows.append(
            (key, "v", len(vals), sum(vals) / len(vals), *(_percentile(vals, q) for q in (0.1, 0.25, 0.5, 0.75, 0.9)))
        )
    if total >= MIN_PLAYERS:
        for key, n in counts.items():
            if key.startswith("gear:") and n < MIN_SHARE_PLAYERS:
                continue
            rows.append((key, "s", n, n / total, None, None, None, None, None))
    return rows


def aggregate(mode: str, period: str, now: float | None = None) -> int:
    """Sum up today's trend rows for one mode and period from everyone seen in the last
    WINDOW_DAYS, replacing what an earlier run wrote for today; returns how many players."""
    now = time.time() if now is None else now
    day = int(now // DAY)
    since = int((now - WINDOW_DAYS * DAY) * 1000)
    blobs = _read(
        lambda con: [
            b
            for (b,) in con.execute(
                "SELECT data FROM latest WHERE mode = ? AND period = ? AND at >= ?", (mode, period, since)
            )
        ],
        [],
    )
    profiles = []
    for blob in blobs:
        try:
            profiles.append(unpack(blob))
        except (ValueError, zlib.error):
            continue
    rows = summarize(profiles)
    con = _connect()
    try:
        con.execute("BEGIN IMMEDIATE")
        try:
            con.execute("DELETE FROM daily WHERE mode = ? AND period = ? AND day = ?", (mode, period, day))
            con.executemany(
                "INSERT INTO daily VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [(mode, period, day, *r) for r in rows],
            )
            con.execute("COMMIT")
        except BaseException:
            con.execute("ROLLBACK")
            raise
    finally:
        con.close()
    return len(profiles)


def _claim(name: str, every: float, now: float) -> bool:
    """True for the one worker that gets to run `name` now, at most once every `every` seconds."""
    con = _connect()
    try:
        con.execute("BEGIN IMMEDIATE")
        row = con.execute("SELECT value FROM meta WHERE key = ?", (name,)).fetchone()
        if row and now - row[0] < every:
            con.execute("ROLLBACK")
            return False
        con.execute("INSERT OR REPLACE INTO meta VALUES (?, ?)", (name, now))
        con.execute("COMMIT")
        return True
    finally:
        con.close()


def aggregate_due(now: float | None = None) -> None:
    """Every mode and period seen in the last WINDOW_DAYS, summed up for today, if it's time."""
    now = time.time() if now is None else now
    if not os.path.exists(_DB_PATH):
        return
    try:
        if not _claim("aggregate", AGGREGATE_SECONDS - 60, now):
            return
        since = (now - WINDOW_DAYS * DAY) * 1000
        for entry in periods():
            if entry["last"] >= since:
                aggregate(entry["mode"], entry["period"], now)
    except sqlite3.Error as exc:
        _logger.warning("player stats: couldn't sum up the trends: %s", exc)


def trend(metric: str, series: list[tuple[str, str]], days: int, now: float | None = None) -> list[dict]:
    """The metric's daily rows for each (mode, period): [{mode, period, points: [...]}]."""
    now = time.time() if now is None else now
    since = int(now // DAY) - max(1, days)

    def load(con):
        out = []
        for mode, period in series:
            rows = con.execute(
                "SELECT day, kind, n, mean, p10, p25, p50, p75, p90 FROM daily"
                " WHERE mode = ? AND period = ? AND metric = ? AND day > ? ORDER BY day",
                (mode, period, metric, since),
            ).fetchall()
            players = dict(
                con.execute(
                    "SELECT day, n FROM daily WHERE mode = ? AND period = ? AND metric = 'players' AND day > ?",
                    (mode, period, since),
                ).fetchall()
            )
            points = [
                {
                    "day": d,
                    "kind": k,
                    "n": n,
                    "players": players.get(d),
                    "mean": mean,
                    "p10": p10,
                    "p25": p25,
                    "p50": p50,
                    "p75": p75,
                    "p90": p90,
                }
                for d, k, n, mean, p10, p25, p50, p75, p90 in rows
            ]
            out.append({"mode": mode, "period": period, "points": points})
        return out

    return _read(load, [{"mode": m, "period": p, "points": []} for m, p in series])


def catalog(series: list[tuple[str, str]]) -> list[dict]:
    """Every metric the newest day of any of these series has: [{id, kind, n}], with the
    labels table's names (en, ch, extra) where it has them."""

    def load(con):
        found: dict[str, dict] = {}
        for mode, period in series:
            for metric, kind, n in con.execute(
                "SELECT metric, kind, n FROM daily WHERE mode = ? AND period = ? AND day ="
                " (SELECT MAX(day) FROM daily WHERE mode = ? AND period = ?)",
                (mode, period, mode, period),
            ):
                entry = found.setdefault(metric, {"id": metric, "kind": kind, "n": 0})
                entry["n"] = max(entry["n"], n)
        ids = list(found)
        for i in range(0, len(ids), 500):
            chunk = ids[slice(i, i + 500)]
            for mid, en, ch, extra in con.execute(
                f"SELECT id, en, ch, extra FROM labels WHERE id IN ({', '.join('?' for _ in chunk)})", chunk
            ):
                found[mid].update({"en": en, "ch": ch, **({"extra": json.loads(extra)} if extra else {})})
        return list(found.values())

    return _read(load, [])


_task = None


async def _aggregate_loop() -> None:
    while True:
        await asyncio.to_thread(aggregate_due)
        await asyncio.sleep(AGGREGATE_SECONDS / 3)


def start_player_stats() -> None:
    """Sum up the trends in the background while lookups are on (ATLAS_LOOKUP_URL set): one
    worker a run, about every AGGREGATE_SECONDS."""
    global _task
    if not os.environ.get("ATLAS_LOOKUP_URL", "").strip():
        return
    if _task and not _task.done():
        return
    _task = asyncio.create_task(_aggregate_loop())
