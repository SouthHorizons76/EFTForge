"""Atlas' service health: what the status strip, the header's status light and /atlas/status show.

Everything lives in one SQLite file under RUNTIME_DIR that every worker shares:

- provider: each answer Atlas' upstream lookup provider gave, with the mode, its outcome ("ok"
  or the provider's error code) and how long it took. Kept PROVIDER_KEEP_SECONDS, for the
  latency percentiles, the last 15 minutes' error rate and the last day's error list.
- hourly: per mode and hour, how many provider answers and served lookups ended each way, with
  their summed latency. Kept HOURLY_KEEP_SECONDS, for the hourly charts and the daily bars.
- incidents: each stretch a mode was down, from the moment it went down to the next answer the
  game itself gave, or the admin clearing it, with its cause: "session" when the provider lost its
  way into that mode's game server (it answered "session": ours to fix), "game" when the game
  server itself stopped answering (only "network" answers for GAME_DOWN_SECONDS: the game's own
  outage). An open one is the mode's red strip; their lengths are its uptime.
- meta: when tracking began, so uptime and bars never count time from before it.

A failed write is logged and dropped: a lookup never fails because its metrics couldn't be kept.
"""

import logging
import os
import sqlite3
import threading
import time
from datetime import datetime, timezone

from config import RUNTIME_DIR

_logger = logging.getLogger(__name__)

_DB_PATH = os.path.join(RUNTIME_DIR, "atlas_health.sqlite3")
ALL_MODES = ("pve", "pvp", "season", "arena")
# Modes whose game servers have closed for good (a season that ended). Lookups for them answer
# "closed" without asking the provider (routers/atlas_lookup), nothing is recorded for them, and
# the status strip, light and page leave them out; an outage still open for one is ended. Take a
# mode out of here when its servers open again (the next season).
CLOSED_MODES = frozenset()  # Season 2 opened 2026-12-26 (EFT 1.4)
# The modes looked up, tracked and shown
MODES = tuple(m for m in ALL_MODES if m not in CLOSED_MODES)

PROVIDER_KEEP_SECONDS = 26 * 3600
HOURLY_KEEP_SECONDS = 31 * 86400
INCIDENT_KEEP_SECONDS = 90 * 86400
PRUNE_EVERY = 500  # writes between prunes, per process

# What each provider answer means for the service, by kind:
# - fine: the game answered (a profile that isn't there, a name it won't search) or the asker sent
#   something bad; nothing is wrong
# - limited: the provider pacing its lookups to what the game allows (a 429, "busy"). Lookups are
#   kept far apart on purpose, so this is the normal state under load: it is counted and shown,
#   but never changes a mode's state
# - refused: the game turned the lookup away ("backend")
# - unreachable: the provider itself didn't answer
# - lost: the provider can't reach that mode's game server any more ("session"); the mode is down
# - offline: the game server didn't answer the provider at all ("network"); a stretch of only these
#   is the game's own outage (GAME_DOWN_*), a few of them make the mode degraded
# - failed: anything else
FINE = {"ok", "not_found", "no_profile", "unsearchable_name", "bad_account", "bad_nickname"}
LIMITED = {"busy", "rate"}
KINDS = ("fine", "limited", "refused", "unreachable", "lost", "offline", "failed")


def kind_of(outcome: str) -> str:
    if outcome in FINE:
        return "fine"
    if outcome in LIMITED:
        return "limited"
    return {"backend": "refused", "unreachable": "unreachable", "session": "lost", "network": "offline"}.get(
        outcome, "failed"
    )


# A mode is degraded while, in the last RECENT_SECONDS, its provider answers hold at least
# DEGRADED_MIN[kind] of a kind, and, for a kind in DEGRADED_RATE, that share of its answers
# that weren't limited. Rate limiting never counts.
# Set from two weeks of the live site's lookups (2026-11-18 to 12-02): refusals come in episodes
# hours long at 5 to 50 per 15 minutes, apart from a stray one or two; other failures never went
# past 2 in 30 minutes. 30 minutes at 3 and 20% caught every episode and nothing outside one, and
# holds through the quiet stretches inside one (15 minutes let the light drop back mid episode).
RECENT_SECONDS = 30 * 60
DEGRADED_MIN = {"refused": 3, "unreachable": 3, "offline": 3, "failed": 3}
DEGRADED_RATE = {"refused": 0.2, "offline": 0.2, "failed": 0.2}
# The answers that prove the game itself is reachable for the mode, so an outage is over
GAME_ANSWERED = {"ok", "not_found", "no_profile", "unsearchable_name"}
# The game's own outage: at least GAME_DOWN_MIN "network" answers in the last GAME_DOWN_SECONDS and
# not one the game answered. It starts at the first "network" answer since the game last answered.
# A blip of a few is only degraded; the 2026-12-13 outage (every mode, 26 hours) ran about 8 a
# mode every 10 minutes.
GAME_DOWN_SECONDS = 10 * 60
GAME_DOWN_MIN = 5
CAUSES = ("session", "game")

_schema_lock = threading.Lock()
_schema_ready = False
_writes = 0


def _connect() -> sqlite3.Connection:
    global _schema_ready
    con = sqlite3.connect(_DB_PATH, timeout=5, isolation_level=None)
    if not _schema_ready:
        with _schema_lock:
            os.makedirs(os.path.dirname(_DB_PATH) or ".", exist_ok=True)
            con.execute("PRAGMA journal_mode=WAL")
            con.execute("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
            con.execute(
                "CREATE TABLE IF NOT EXISTS provider (at REAL NOT NULL, mode TEXT NOT NULL, "
                "outcome TEXT NOT NULL, ms INTEGER NOT NULL)"
            )
            con.execute("CREATE INDEX IF NOT EXISTS provider_mode_at ON provider (mode, at)")
            con.execute("CREATE INDEX IF NOT EXISTS provider_at ON provider (at)")
            con.execute(
                "CREATE TABLE IF NOT EXISTS hourly (mode TEXT NOT NULL, hour INTEGER NOT NULL, kind TEXT NOT NULL, "
                "outcome TEXT NOT NULL, n INTEGER NOT NULL, ms INTEGER NOT NULL, "
                "PRIMARY KEY (mode, hour, kind, outcome))"
            )
            con.execute(
                "CREATE TABLE IF NOT EXISTS incidents (id INTEGER PRIMARY KEY, mode TEXT NOT NULL, "
                "started REAL NOT NULL, ended REAL, cause TEXT NOT NULL DEFAULT 'session')"
            )
            if "cause" not in {row[1] for row in con.execute("PRAGMA table_info(incidents)")}:
                con.execute("ALTER TABLE incidents ADD COLUMN cause TEXT NOT NULL DEFAULT 'session'")
            con.execute("CREATE INDEX IF NOT EXISTS incidents_mode ON incidents (mode, ended)")
            con.execute("INSERT OR IGNORE INTO meta (key, value) VALUES ('started', ?)", (str(time.time()),))
            # a closed mode's outage is over: its servers are gone on purpose, not down
            for mode in CLOSED_MODES:
                con.execute(*_close_incident(mode, time.time()))
            _schema_ready = True
    return con


def _write(statements: list[tuple[str, tuple]]) -> None:
    global _writes
    try:
        con = _connect()
        try:
            con.execute("BEGIN IMMEDIATE")
            for sql, args in statements:
                con.execute(sql, args)
            con.execute("COMMIT")
            _writes += 1
            if _writes % PRUNE_EVERY == 0:
                _prune(con, time.time())
        finally:
            con.close()
    except sqlite3.Error:
        _logger.warning("atlas health: couldn't record", exc_info=True)


def _prune(con: sqlite3.Connection, now: float) -> None:
    con.execute("DELETE FROM provider WHERE at < ?", (now - PROVIDER_KEEP_SECONDS,))
    con.execute("DELETE FROM hourly WHERE hour < ?", (int((now - HOURLY_KEEP_SECONDS) // 3600),))
    con.execute("DELETE FROM incidents WHERE ended IS NOT NULL AND ended < ?", (now - INCIDENT_KEEP_SECONDS,))


def _hourly(mode: str, kind: str, outcome: str, ms: int, now: float) -> tuple[str, tuple]:
    return (
        "INSERT INTO hourly (mode, hour, kind, outcome, n, ms) VALUES (?, ?, ?, ?, 1, ?) "
        "ON CONFLICT (mode, hour, kind, outcome) DO UPDATE SET n = n + 1, ms = ms + excluded.ms",
        (mode, int(now // 3600), kind, outcome, ms),
    )


# ---------------------------------------------------
# Recording
# ---------------------------------------------------


def record_provider(mode: str, outcome: str, ms: int) -> None:
    """One answer from the provider for a mode, and what it means for the mode's outage."""
    if mode not in MODES:
        return
    now = time.time()
    statements = [
        ("INSERT INTO provider (at, mode, outcome, ms) VALUES (?, ?, ?, ?)", (now, mode, outcome, ms)),
        _hourly(mode, "provider", outcome, ms, now),
    ]
    if outcome == "session":
        statements.append(_open_incident(mode, now))
    elif outcome == "network":
        statements.append(_open_game_incident(mode, now))
    elif outcome in GAME_ANSWERED:
        statements.append(_close_incident(mode, now))
    _write(statements)


def record_served(mode: str, outcome: str) -> None:
    """One lookup answered to an asker: live, cached, stale, index, or the error it got."""
    if mode in MODES:
        _write([_hourly(mode, "served", outcome, 0, time.time())])


def _open_incident(mode: str, now: float, cause: str = "session") -> tuple[str, tuple]:
    # a mode already down keeps the time it went down, and why
    return (
        "INSERT INTO incidents (mode, started, cause) SELECT ?, ?, ? "
        "WHERE NOT EXISTS (SELECT 1 FROM incidents WHERE mode = ? AND ended IS NULL)",
        (mode, now, cause, mode),
    )


_ANSWERED_SQL = ", ".join(f"'{o}'" for o in sorted(GAME_ANSWERED))


def _open_game_incident(mode: str, now: float) -> tuple[str, tuple]:
    # runs after this answer's own provider row went in, in the same transaction
    return (
        "INSERT INTO incidents (mode, started, cause) "
        "SELECT ?, (SELECT MIN(at) FROM provider WHERE mode = ? AND outcome = 'network' AND at > "
        f"COALESCE((SELECT MAX(at) FROM provider WHERE mode = ? AND outcome IN ({_ANSWERED_SQL})), 0)), 'game' "
        "WHERE NOT EXISTS (SELECT 1 FROM incidents WHERE mode = ? AND ended IS NULL) "
        "AND (SELECT COUNT(*) FROM provider WHERE mode = ? AND outcome = 'network' AND at >= ?) >= ? "
        f"AND NOT EXISTS (SELECT 1 FROM provider WHERE mode = ? AND at >= ? AND outcome IN ({_ANSWERED_SQL}))",
        (mode, mode, mode, mode, mode, now - GAME_DOWN_SECONDS, GAME_DOWN_MIN, mode, now - GAME_DOWN_SECONDS),
    )


def _close_incident(mode: str, now: float) -> tuple[str, tuple]:
    return ("UPDATE incidents SET ended = ? WHERE mode = ? AND ended IS NULL", (now, mode))


def mark_down(mode: str, cause: str = "session") -> None:
    if mode in MODES and cause in CAUSES:
        _write([_open_incident(mode, time.time(), cause)])


def add_incident(mode: str, cause: str, started: float, ended: float | None) -> bool:
    """Record an outage by hand (one the lookups didn't see, or saw as something else); whether it
    went in. An open one only goes in while the mode has no open one."""
    if mode not in MODES or cause not in CAUSES or (ended is not None and ended <= started):
        return False
    try:
        con = _connect()
        try:
            if ended is None:
                cur = con.execute(*_open_incident(mode, started, cause))
            else:
                cur = con.execute(
                    "INSERT INTO incidents (mode, started, ended, cause) VALUES (?, ?, ?, ?)",
                    (mode, started, ended, cause),
                )
            return cur.rowcount > 0
        finally:
            con.close()
    except sqlite3.Error:
        _logger.warning("atlas health: couldn't add an incident", exc_info=True)
        return False


def mark_up(mode: str) -> bool:
    """End the mode's outage; whether it had one."""
    if mode not in MODES:
        return False
    try:
        con = _connect()
        try:
            cur = con.execute(*_close_incident(mode, time.time()))
            return cur.rowcount > 0
        finally:
            con.close()
    except sqlite3.Error:
        _logger.warning("atlas health: couldn't clear an outage", exc_info=True)
        return False


# ---------------------------------------------------
# Reading
# ---------------------------------------------------


def _iso(ts: float | None) -> str | None:
    return datetime.fromtimestamp(ts, timezone.utc).isoformat(timespec="seconds") if ts else None


def outages() -> list[dict]:
    """The modes down right now, in MODES order, with when each went down and why."""
    try:
        con = _connect()
        try:
            rows = {
                mode: (started, cause)
                for mode, started, cause in con.execute(
                    "SELECT mode, started, cause FROM incidents WHERE ended IS NULL ORDER BY started DESC"
                )
            }
        finally:
            con.close()
    except sqlite3.Error:
        _logger.warning("atlas health: couldn't read outages", exc_info=True)
        return []
    return [{"mode": m, "since": _iso(rows[m][0]), "cause": rows[m][1]} for m in MODES if m in rows]


def _recent(con: sqlite3.Connection, now: float) -> dict[str, dict[str, int]]:
    """Provider answers per mode and kind over the last RECENT_SECONDS."""
    counts = {m: dict.fromkeys(KINDS, 0) for m in MODES}
    for mode, outcome, n in con.execute(
        "SELECT mode, outcome, COUNT(*) FROM provider WHERE at >= ? GROUP BY mode, outcome", (now - RECENT_SECONDS,)
    ):
        if mode in counts:
            counts[mode][kind_of(outcome)] += n
    return counts


def degraded(kinds: dict[str, int]) -> bool:
    """Whether answers counted by kind (as _recent gives them) make a mode degraded."""
    answered = sum(n for kind, n in kinds.items() if kind != "limited")
    for kind, least in DEGRADED_MIN.items():
        n = kinds.get(kind, 0)
        if n >= least and n >= DEGRADED_RATE.get(kind, 0) * answered:
            return True
    return False


def _state(down: bool, kinds: dict[str, int]) -> str:
    if down:
        return "down"
    return "degraded" if degraded(kinds) else "operational"


def mode_states(now: float | None = None) -> dict[str, str]:
    """operational, degraded or down for each mode."""
    now = now or time.time()
    try:
        con = _connect()
        try:
            down = {m for (m,) in con.execute("SELECT DISTINCT mode FROM incidents WHERE ended IS NULL")}
            recent = _recent(con, now)
        finally:
            con.close()
    except sqlite3.Error:
        _logger.warning("atlas health: couldn't read states", exc_info=True)
        return {m: "operational" for m in MODES}
    return {m: _state(m in down, recent[m]) for m in MODES}


def _percentile(values: list[int], p: float) -> int | None:
    if not values:
        return None
    values = sorted(values)
    return values[min(len(values) - 1, int(round(p * (len(values) - 1))))]


def _downtime(incidents: list[tuple[float, float | None]], since: float, until: float) -> float:
    """Seconds of [since, until] covered by the incidents."""
    total = 0.0
    for started, ended in incidents:
        lo, hi = max(started, since), min(ended if ended is not None else until, until)
        if hi > lo:
            total += hi - lo
    return total


def report(now: float | None = None) -> dict:
    """Everything /atlas/status shows about the lookups, per mode."""
    now = now or time.time()
    hour_now = int(now // 3600)
    con = _connect()
    try:
        started = float(con.execute("SELECT value FROM meta WHERE key = 'started'").fetchone()[0])
        recent = _recent(con, now)
        incidents: dict[str, list[tuple[float, float | None]]] = {m: [] for m in MODES}
        incident_rows = []
        causes: dict[str, str] = {}
        for mode, start, end, cause in con.execute(
            "SELECT mode, started, ended, cause FROM incidents WHERE ended IS NULL OR ended >= ? ORDER BY started DESC",
            (now - 30 * 86400,),
        ):
            if mode in incidents:
                incidents[mode].append((start, end))
                incident_rows.append({"mode": mode, "started": _iso(start), "ended": _iso(end), "cause": cause})
                if end is None:
                    causes[mode] = cause
        hourly: dict[str, list[tuple[int, str, str, int, int]]] = {m: [] for m in MODES}
        for mode, hour, kind, outcome, n, ms in con.execute(
            "SELECT mode, hour, kind, outcome, n, ms FROM hourly WHERE hour > ?", (hour_now - 30 * 24,)
        ):
            if mode in hourly:
                hourly[mode].append((hour, kind, outcome, n, ms))
        provider: dict[str, list[tuple[float, str, int]]] = {m: [] for m in MODES}
        for at, mode, outcome, ms in con.execute(
            "SELECT at, mode, outcome, ms FROM provider WHERE at >= ?", (now - 86400,)
        ):
            if mode in provider:
                provider[mode].append((at, outcome, ms))
        last_ok = dict(con.execute("SELECT mode, MAX(at) FROM provider WHERE outcome = 'ok' GROUP BY mode"))
        last_answer = dict(con.execute("SELECT mode, MAX(at) FROM provider GROUP BY mode"))
    finally:
        con.close()

    modes = []
    for mode in MODES:
        down = [i for i in incidents[mode] if i[1] is None]
        state = _state(bool(down), recent[mode])

        def uptime(seconds: float) -> float | None:
            since = max(now - seconds, started)
            if now - since < 60:
                return None
            return round(100 * (1 - _downtime(incidents[mode], since, now) / (now - since)), 3)

        # last 24 hours, one bucket per hour, the current one last
        first_hour = hour_now - 23
        series = {k: [0] * 24 for k in ("served", "cached", "ok", "errors", "limited")}
        empty_day = {"answers": 0, "errors": 0, "limited": 0, "served": 0}
        day_hours = {}
        for hour, kind, outcome, n, _ms in hourly[mode]:
            day = (hour_now - hour) // 24  # 0 = the last 24 hours
            bucket = day_hours.setdefault(day, dict(empty_day))
            if kind == "provider":
                bucket["answers"] += n
                k = kind_of(outcome)
                if k == "limited":
                    bucket["limited"] += n
                elif k != "fine":
                    bucket["errors"] += n
            else:
                bucket["served"] += n
            if hour < first_hour:
                continue
            i = hour - first_hour
            if kind == "served":
                series["served"][i] += n
                if outcome in ("cached", "stale", "index"):
                    series["cached"][i] += n
            elif kind_of(outcome) == "limited":
                series["limited"][i] += n
            elif kind_of(outcome) != "fine":
                series["errors"][i] += n
            elif outcome == "ok":
                series["ok"][i] += n

        # 30 days, a bar per 24 hours, ending with the current hour; one before tracking began is None
        days = []
        for day in range(29, -1, -1):
            hi = (hour_now - 24 * day + 1) * 3600
            lo = hi - 86400
            if hi <= started:
                days.append(None)
                continue
            b = day_hours.get(day, empty_day)
            days.append(
                {
                    "start": _iso(max(lo, started)),
                    "end": _iso(min(hi, now)),
                    "downtime": round(_downtime(incidents[mode], max(lo, started), min(hi, now))),
                    **b,
                }
            )

        served_24h: dict[str, int] = {}
        provider_24h: dict[str, int] = {}
        for hour, kind, outcome, n, _ms in hourly[mode]:
            if hour >= first_hour:
                target = served_24h if kind == "served" else provider_24h
                target[outcome] = target.get(outcome, 0) + n
        ok_ms = [ms for _at, outcome, ms in provider[mode] if outcome == "ok"]
        recent_ms = [ms for at, outcome, ms in provider[mode] if outcome == "ok" and at >= now - RECENT_SECONDS]
        errors: dict[str, dict] = {}
        for at, outcome, _ms in provider[mode]:
            if kind_of(outcome) == "fine":
                continue
            e = errors.setdefault(outcome, {"code": outcome, "kind": kind_of(outcome), "count": 0, "last": 0.0})
            e["count"] += 1
            e["last"] = max(e["last"], at)
        modes.append(
            {
                "mode": mode,
                "state": state,
                "down_since": _iso(down[0][0]) if down else None,
                "down_cause": causes.get(mode) if down else None,
                "last_ok": _iso(last_ok.get(mode)),
                "last_answer": _iso(last_answer.get(mode)),
                "recent": recent[mode],
                "uptime": {"h24": uptime(86400), "d7": uptime(7 * 86400), "d30": uptime(30 * 86400)},
                "served_24h": served_24h,
                "provider_24h": provider_24h,
                "latency_ms": {
                    "avg": round(sum(ok_ms) / len(ok_ms)) if ok_ms else None,
                    "p50": _percentile(ok_ms, 0.5),
                    "p95": _percentile(ok_ms, 0.95),
                    "recent_avg": round(sum(recent_ms) / len(recent_ms)) if recent_ms else None,
                },
                "errors_24h": sorted(
                    ({**e, "last": _iso(e["last"])} for e in errors.values()), key=lambda e: -e["count"]
                ),
                "hourly": {"start": _iso(first_hour * 3600), **series},
                "days": days,
            }
        )
    return {"tracked_since": _iso(started), "modes": modes, "incidents": incident_rows[:50]}


def reset() -> None:
    """Forget everything (tests)."""
    global _schema_ready
    _schema_ready = False
    for suffix in ("", "-wal", "-shm"):
        try:
            os.remove(_DB_PATH + suffix)
        except FileNotFoundError:
            pass
