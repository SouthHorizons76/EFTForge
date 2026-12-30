"""Atlas supporters: who has paid for the supporter features (the image generator's Character tab
and the database, routers/atlas_data.py, both on one subscription, each with its API for a
supporter's own site), until when, and the keys they unlock them with.

A supporter pays for Atlas' plan on Afdian (services/afdian.py). We never trust what a webhook says
about an order: every order we count was read back from Afdian's query-order. Each paid order
counts once (by its order number), and only orders for the plans in AFDIAN_PLAN_IDS count (a
custom-amount order has no plan and stays a donation). Each adds its months (MONTH_SECONDS each)
to the supporter's time, from now or from when it would otherwise run out, whichever is later.

How an order finds its supporter:
  - the page makes a claim first: a public id we send to Afdian as the order's custom_order_id,
    and a secret only the browser keeps. A claim made with a valid key is a renewal of that key's
    supporter;
  - an order whose custom_order_id is a claim goes to the claim's supporter, or makes one for it;
  - any other order goes to whoever its Afdian account already paid for, or makes a new supporter.
    Each Afdian account is linked to the first supporter it paid for, so a renewal paid straight on
    Afdian still finds its key.

Keys (sup_ and 32 random characters) are kept only as their SHA-256 and handed out once: to the
browser holding a paid new claim's secret, or to whoever redeems one of the supporter's order
numbers (when they paid without our link, or lost their key). Handing out a key revokes the
supporter's others, so a leaked or shared key stops working the moment its owner takes a new one.

The admin can also make a supporter by hand (testing, gifts), with no Afdian order behind it.

Everything is in RUNTIME_DIR/supporters.sqlite3, shared by every worker; writes take the database
for themselves (BEGIN IMMEDIATE), so two workers handling the same order count it once.
"""

import asyncio
import hashlib
import hmac
import logging
import os
import re
import secrets
import sqlite3
import threading
import time
from collections.abc import Callable

from fastapi import HTTPException

from config import IP_HASH_SECRET, RUNTIME_DIR
from services import afdian

_logger = logging.getLogger(__name__)

_DB_PATH = os.path.join(RUNTIME_DIR, "supporters.sqlite3")
# Plans whose orders make a supporter, comma separated (Afdian's plan ids)
PLAN_IDS = tuple(p.strip() for p in os.environ.get("AFDIAN_PLAN_IDS", "").split(",") if p.strip())
MONTH_SECONDS = 31 * 86400  # a paid month, a day over so it never runs out before Afdian's
CLAIM_TTL_SECONDS = 7 * 86400  # an unpaid claim is forgotten after this
# How often one worker reads Afdian's newest orders back, for any webhook that never came
RECONCILE_SECONDS = 300
# A webhook that came unsigned asks for a read-back sooner, at most this often
EARLY_RECONCILE_SECONDS = 30
RECONCILE_PAGES = 5  # pages of 100 orders read back while every one on a page is new
KEY_PREFIX = "sup_"
_KEY_RE = re.compile(r"sup_[A-Za-z0-9_-]{32}")
_CLAIM_RE = re.compile(r"[0-9a-f]{24}")
_ORDER_RE = re.compile(r"[0-9]{10,40}")
MONTH_CHOICES = (1, 3, 6, 12)

# Allowances, as (window seconds, count) pairs, by what they count
CLAIM_WINDOWS = ((3600, 10), (86400, 30))  # claims made per IP
REDEEM_WINDOWS = ((600, 5), (86400, 20))  # order numbers tried per IP
# 3D renders a key draws that weren't drawn before (a cached picture costs nothing): each is
# seconds of the render service, which draws one at a time
RENDER_WINDOWS = ((60, 30), (3600, 600), (86400, 5000))
# 2D avatars a key draws that weren't drawn before: a sprite composite of about 0.2 s in the
# worker's render helper, so far looser
AVATAR_WINDOWS = ((60, 120), (3600, 2000), (86400, 10000))
# Characters set up (a spec made, nothing drawn yet: every preset picked and every change in
# the custom builder): cheap, but each is a small file kept on disk
CHARACTER_WINDOWS = ((60, 120), (3600, 2000), (86400, 10000))
# Database requests (routers/atlas_data.py): every one counts, the page's and a site's server's
# alike, since each reads the index and a record can be half a megabyte on a 4 Mbps line. Loose
# enough for someone browsing by hand, arrow key previews included
DATA_WINDOWS = ((60, 120), (3600, 3000), (86400, 15000))
# A key draws one new picture at a time (a site's server calling the API included), so no one key
# fills the 3D render service's queue, which draws one picture at a time for everyone. A slot
# whose drawing never ended (a worker killed mid render) frees itself after this long.
DRAWING_SECONDS = 120

_schema_lock = threading.Lock()
_schema_ready = False


def _connect() -> sqlite3.Connection:
    global _schema_ready
    con = sqlite3.connect(_DB_PATH, timeout=10, isolation_level=None)
    con.row_factory = sqlite3.Row
    if not _schema_ready:
        with _schema_lock:
            con.execute("PRAGMA journal_mode=WAL")
            con.executescript("""
                CREATE TABLE IF NOT EXISTS supporters (
                    id INTEGER PRIMARY KEY,
                    expires REAL NOT NULL,
                    created REAL NOT NULL,
                    note TEXT NOT NULL DEFAULT ''
                );
                CREATE TABLE IF NOT EXISTS afdian_users (
                    user_id TEXT PRIMARY KEY,
                    supporter INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS orders (
                    out_trade_no TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    plan_id TEXT NOT NULL,
                    month INTEGER NOT NULL,
                    total_amount TEXT NOT NULL,
                    custom_order_id TEXT NOT NULL,
                    supporter INTEGER,
                    recorded REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS claims (
                    id TEXT PRIMARY KEY,
                    secret_hash TEXT NOT NULL,
                    supporter INTEGER,
                    renewal INTEGER NOT NULL,
                    key_issued INTEGER NOT NULL DEFAULT 0,
                    created REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS keys (
                    key_hash TEXT PRIMARY KEY,
                    supporter INTEGER NOT NULL,
                    created REAL NOT NULL,
                    revoked INTEGER NOT NULL DEFAULT 0
                );
                CREATE INDEX IF NOT EXISTS keys_supporter ON keys (supporter);
                CREATE TABLE IF NOT EXISTS hits (who TEXT NOT NULL, at REAL NOT NULL);
                CREATE INDEX IF NOT EXISTS hits_who_at ON hits (who, at);
                CREATE TABLE IF NOT EXISTS meta (name TEXT PRIMARY KEY, value REAL NOT NULL);
                CREATE TABLE IF NOT EXISTS drawing (supporter INTEGER PRIMARY KEY, until REAL NOT NULL);
            """)
            # which render holds the slot, and the open page that asked for it
            for column in ("render", "session"):
                try:
                    con.execute(f"ALTER TABLE drawing ADD COLUMN {column} TEXT")
                except sqlite3.OperationalError as exc:
                    if "duplicate column" not in str(exc):
                        raise
            _schema_ready = True
    return con


def _hash(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def _who(ip: str) -> str:
    return hmac.new(IP_HASH_SECRET.encode(), ip.encode(), hashlib.sha256).hexdigest()


def _take(con: sqlite3.Connection, who: str, windows: tuple) -> None:
    """Count one for who, or refuse with 429 once a window is full (a refusal isn't counted)."""
    now = time.time()
    con.execute("DELETE FROM hits WHERE at < ?", (now - 86400,))
    for span, limit in windows:
        count, oldest = con.execute(
            "SELECT COUNT(*), MIN(at) FROM hits WHERE who = ? AND at >= ?", (who, now - span)
        ).fetchone()
        if count >= limit:
            retry = max(1, int(oldest + span - now) + 1) if oldest is not None else span
            raise HTTPException(
                status_code=429, detail={"error": "rate", "retryAfter": retry}, headers={"Retry-After": str(retry)}
            )
    con.execute("INSERT INTO hits (who, at) VALUES (?, ?)", (who, now))


def _limit(who: str, windows: tuple) -> None:
    con = _connect()
    try:
        con.execute("BEGIN IMMEDIATE")
        try:
            _take(con, who, windows)
        except HTTPException:
            con.execute("COMMIT")
            raise
        con.execute("COMMIT")
    finally:
        con.close()


def _new_key(con: sqlite3.Connection, supporter: int) -> str:
    """A fresh key for this supporter; its other keys stop working."""
    key = KEY_PREFIX + secrets.token_urlsafe(24)
    con.execute("UPDATE keys SET revoked = 1 WHERE supporter = ?", (supporter,))
    con.execute(
        "INSERT INTO keys (key_hash, supporter, created) VALUES (?, ?, ?)", (_hash(key), supporter, time.time())
    )
    return key


def _expires(con: sqlite3.Connection, supporter: int) -> float:
    row = con.execute("SELECT expires FROM supporters WHERE id = ?", (supporter,)).fetchone()
    return row["expires"] if row else 0.0


# ---------- keys ----------


def lookup_key(key: str | None) -> dict | None:
    """The supporter a key belongs to ({id, expires, active}), or None for no key, a malformed one,
    an unknown one or a revoked one."""
    if not key or not _KEY_RE.fullmatch(key):
        return None
    con = _connect()
    try:
        row = con.execute(
            "SELECT s.id, s.expires FROM keys k JOIN supporters s ON s.id = k.supporter"
            " WHERE k.key_hash = ? AND k.revoked = 0",
            (_hash(key),),
        ).fetchone()
    finally:
        con.close()
    if row is None:
        return None
    return {"id": row["id"], "expires": row["expires"], "active": row["expires"] > time.time()}


def require_active(key: str | None) -> dict:
    """The key's supporter, or 401 (no usable key) or 403 (its time has run out)."""
    found = lookup_key(key)
    if found is None:
        raise HTTPException(status_code=401, detail={"error": "supporter_key"})
    if not found["active"]:
        raise HTTPException(status_code=403, detail={"error": "expired", "expires": int(found["expires"])})
    return found


def start_drawing(
    supporter: int,
    render: str = "",
    session: str | None = None,
    cancel: Callable[[str], bool] | None = None,
) -> None:
    """Take the supporter's one drawing slot for the picture named render, or refuse with 429
    {"error": "busy"} while another of theirs is being drawn. One the same session (an open page)
    asked for is outdated by this one: cancel(its render) drops it, and this one takes the slot
    when that worked. end_drawing gives it back."""
    dropped = None
    if cancel is not None:
        # outside the transaction, so a slow answer never holds the database
        outdated = session_drawing(supporter, session)
        if outdated and cancel(outdated):
            dropped = outdated
    con = _connect()
    try:
        con.execute("BEGIN IMMEDIATE")
        now = time.time()
        row = con.execute("SELECT until, render FROM drawing WHERE supporter = ?", (supporter,)).fetchone()
        if row is not None and row["until"] > now and not (dropped and row["render"] == dropped):
            con.execute("COMMIT")
            raise HTTPException(
                status_code=429, detail={"error": "busy", "retryAfter": 2}, headers={"Retry-After": "2"}
            )
        con.execute(
            "INSERT OR REPLACE INTO drawing (supporter, until, render, session) VALUES (?, ?, ?, ?)",
            (supporter, now + DRAWING_SECONDS, render, session),
        )
        con.execute("COMMIT")
    finally:
        con.close()


def session_drawing(supporter: int, session: str | None) -> str | None:
    """The render being drawn for the supporter, when it's this session's."""
    if not session:
        return None
    con = _connect()
    try:
        row = con.execute(
            "SELECT render FROM drawing WHERE supporter = ? AND session = ? AND until > ?",
            (supporter, session, time.time()),
        ).fetchone()
    finally:
        con.close()
    return row["render"] if row is not None else None


def end_drawing(supporter: int, render: str = "") -> None:
    """Give the slot back, unless a newer picture has taken it over."""
    con = _connect()
    try:
        con.execute("DELETE FROM drawing WHERE supporter = ? AND render = ?", (supporter, render))
    finally:
        con.close()


def take_render(supporter: int) -> None:
    """Count one new render against the supporter's allowance, or refuse with 429."""
    _limit(f"render:{supporter}", RENDER_WINDOWS)


def take_avatar(supporter: int) -> None:
    """Count one new 2D avatar against the supporter's allowance, or refuse with 429."""
    _limit(f"avatar:{supporter}", AVATAR_WINDOWS)


def take_character(supporter: int) -> None:
    """Count one character set up against the supporter's allowance, or refuse with 429."""
    _limit(f"character:{supporter}", CHARACTER_WINDOWS)


def take_data(supporter: int) -> None:
    """Count one database request against the supporter's allowance, or refuse with 429."""
    _limit(f"data:{supporter}", DATA_WINDOWS)


# ---------- orders ----------


def _apply(con: sqlite3.Connection, order: dict) -> int | None:
    """Count one order as Afdian's query-order gave it, once; inside the caller's transaction.
    The supporter it went to, or None (not paid, not one of our plans, or already counted).
    An order kept without counting (not paid yet, or for a plan AFDIAN_PLAN_IDS didn't list
    then) is looked at again each time it's read back, so it still counts once it does."""
    trade = order.get("out_trade_no")
    if not isinstance(trade, str) or not trade:
        return None
    kept = con.execute("SELECT supporter FROM orders WHERE out_trade_no = ?", (trade,)).fetchone()
    if kept is not None and kept["supporter"] is not None:
        return None
    user = str(order.get("user_id") or "")
    plan = str(order.get("plan_id") or "")
    custom = str(order.get("custom_order_id") or "")
    try:
        months = max(0, int(order.get("month") or 0))
    except (TypeError, ValueError):
        months = 0
    now = time.time()
    counts = order.get("status") == afdian.PAID and plan in PLAN_IDS and months > 0 and bool(user)
    supporter = None
    if counts:
        claim = con.execute("SELECT id, supporter FROM claims WHERE id = ?", (custom,)).fetchone() if custom else None
        linked = con.execute("SELECT supporter FROM afdian_users WHERE user_id = ?", (user,)).fetchone()
        if claim is not None and claim["supporter"] is not None:
            supporter = claim["supporter"]
        elif linked is not None:
            supporter = linked["supporter"]
        else:
            supporter = con.execute("INSERT INTO supporters (expires, created) VALUES (?, ?)", (now, now)).lastrowid
        if linked is None:
            con.execute("INSERT INTO afdian_users (user_id, supporter) VALUES (?, ?)", (user, supporter))
        if claim is not None and claim["supporter"] is None:
            con.execute("UPDATE claims SET supporter = ? WHERE id = ?", (supporter, claim["id"]))
        start = max(now, _expires(con, supporter))
        con.execute("UPDATE supporters SET expires = ? WHERE id = ?", (start + months * MONTH_SECONDS, supporter))
    elif kept is not None:
        return None
    con.execute(
        "INSERT OR REPLACE INTO orders"
        " (out_trade_no, user_id, plan_id, month, total_amount, custom_order_id, supporter, recorded)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        (trade, user, plan, months, str(order.get("total_amount") or ""), custom, supporter, now),
    )
    if counts:
        _logger.info("supporters: order %s counted, %d month(s) for supporter %s", trade, months, supporter)
    return supporter


def record_orders(orders: list[dict]) -> list[int]:
    """Count these orders (as read back from Afdian); the supporters that got time."""
    if not orders:
        return []
    con = _connect()
    try:
        con.execute("BEGIN IMMEDIATE")
        try:
            got = [s for s in (_apply(con, o) for o in orders) if s is not None]
        except BaseException:
            con.execute("ROLLBACK")
            raise
        con.execute("COMMIT")
        return got
    finally:
        con.close()


def _known(trades: list[str], counted: bool = False) -> set[str]:
    """Which of these orders we have, or with counted, which of them counted."""
    if not trades:
        return set()
    con = _connect()
    try:
        marks = ", ".join("?" for _ in trades)
        sql = f"SELECT out_trade_no FROM orders WHERE out_trade_no IN ({marks})"
        if counted:
            sql += " AND supporter IS NOT NULL"
        return {r[0] for r in con.execute(sql, trades)}
    finally:
        con.close()


def handle_webhook(body: dict) -> None:
    """A webhook from Afdian. A signed one has its order read back at once; an unsigned or
    unreadable one only brings the next read-back of the newest orders forward, so a stranger
    posting here can't make us ask Afdian more than the read-back would."""
    data = body.get("data") if isinstance(body, dict) else None
    order = data.get("order") if isinstance(data, dict) else None
    if (
        isinstance(order, dict)
        and afdian.verify_webhook(order, data.get("sign"))
        and isinstance(order.get("out_trade_no"), str)
        and _ORDER_RE.fullmatch(order["out_trade_no"])
    ):
        if order["out_trade_no"] in _known([order["out_trade_no"]], counted=True):
            return
        try:
            record_orders(afdian.query_orders([order["out_trade_no"]]))
            return
        except afdian.AfdianError as exc:
            _logger.warning("supporters: couldn't read a webhook's order back: %s", exc)
    reconcile_soon()


# ---------- claims ----------


def create_claim(ip: str, key: str | None, months: int) -> dict:
    """A new claim and the Afdian link that pays for it. With a valid key it's a renewal of that
    key's supporter (even one whose time ran out). {id, secret, url, renewal}."""
    if not PLAN_IDS or not afdian.configured():
        raise HTTPException(status_code=503, detail={"error": "payments_off"})
    if months not in MONTH_CHOICES:
        raise HTTPException(status_code=422, detail=f"months must be one of {', '.join(map(str, MONTH_CHOICES))}")
    owner = lookup_key(key)
    claim_id = secrets.token_hex(12)
    secret = secrets.token_urlsafe(24)
    con = _connect()
    try:
        con.execute("BEGIN IMMEDIATE")
        try:
            _take(con, "claim:" + _who(ip), CLAIM_WINDOWS)
        except HTTPException:
            con.execute("COMMIT")
            raise
        now = time.time()
        con.execute("DELETE FROM claims WHERE supporter IS NULL AND created < ?", (now - CLAIM_TTL_SECONDS,))
        con.execute(
            "INSERT INTO claims (id, secret_hash, supporter, renewal, created) VALUES (?, ?, ?, ?, ?)",
            (claim_id, _hash(secret), owner["id"] if owner else None, 1 if owner else 0, now),
        )
        con.execute("COMMIT")
    finally:
        con.close()
    return {
        "id": claim_id,
        "secret": secret,
        "url": afdian.order_link(PLAN_IDS[0], claim_id, months),
        "renewal": owner is not None,
    }


def claim_status(claim_id: str, secret: str) -> dict:
    """Where a claim stands: {state: "pending"} until its order has come in, then {state: "paid",
    expires}, with the new key itself the first time a new (not renewal) claim is asked."""
    if not _CLAIM_RE.fullmatch(claim_id or "") or not isinstance(secret, str):
        raise HTTPException(status_code=404, detail={"error": "claim"})
    con = _connect()
    try:
        con.execute("BEGIN IMMEDIATE")
        try:
            row = con.execute("SELECT * FROM claims WHERE id = ?", (claim_id,)).fetchone()
            if row is None or not hmac.compare_digest(row["secret_hash"], _hash(secret)):
                raise HTTPException(status_code=404, detail={"error": "claim"})
            if (
                row["supporter"] is None
                or not con.execute(
                    "SELECT 1 FROM orders WHERE custom_order_id = ? AND supporter IS NOT NULL", (claim_id,)
                ).fetchone()
            ):
                con.execute("COMMIT")
                return {"state": "pending"}
            out = {"state": "paid", "expires": int(_expires(con, row["supporter"]))}
            if not row["renewal"] and not row["key_issued"]:
                out["key"] = _new_key(con, row["supporter"])
                con.execute("UPDATE claims SET key_issued = 1 WHERE id = ?", (claim_id,))
            con.execute("COMMIT")
            return out
        except BaseException:
            if con.in_transaction:
                con.execute("ROLLBACK")
            raise
    finally:
        con.close()


def redeem(ip: str, out_trade_no: str) -> dict:
    """A new key for the supporter one of our orders went to, by its Afdian order number: for an
    order paid without our link, or a lost key. Its other keys stop working. {key, expires}."""
    out_trade_no = (out_trade_no or "").strip()
    _limit("redeem:" + _who(ip), REDEEM_WINDOWS)
    if not _ORDER_RE.fullmatch(out_trade_no):
        raise HTTPException(status_code=404, detail={"error": "order"})
    if out_trade_no not in _known([out_trade_no], counted=True) and afdian.configured():
        try:
            record_orders(afdian.query_orders([out_trade_no]))
        except afdian.AfdianError as exc:
            _logger.warning("supporters: couldn't read a redeemed order back: %s", exc)
            raise HTTPException(status_code=503, detail={"error": "afdian"}, headers={"Retry-After": "30"})
    con = _connect()
    try:
        con.execute("BEGIN IMMEDIATE")
        try:
            row = con.execute("SELECT supporter FROM orders WHERE out_trade_no = ?", (out_trade_no,)).fetchone()
            if row is None or row["supporter"] is None:
                raise HTTPException(status_code=404, detail={"error": "order"})
            key = _new_key(con, row["supporter"])
            expires = _expires(con, row["supporter"])
            con.execute("COMMIT")
        except BaseException:
            if con.in_transaction:
                con.execute("ROLLBACK")
            raise
    finally:
        con.close()
    return {"key": key, "expires": int(expires)}


# ---------- read-back ----------


def reconcile() -> int:
    """Read Afdian's newest orders back and count any we haven't: pages of 100, on while every
    order on a page is new. How many orders were new. Orders kept without counting are looked at
    again, so one counts once it does (AFDIAN_PLAN_IDS fixed after it was paid)."""
    if not afdian.configured():
        return 0
    new = 0
    for page in range(1, RECONCILE_PAGES + 1):
        orders, pages = afdian.recent_orders(page, 100)
        trades = [o.get("out_trade_no") for o in orders if isinstance(o.get("out_trade_no"), str)]
        known = _known(trades)
        counted = _known(trades, counted=True)
        unseen = [o for o in orders if o.get("out_trade_no") not in known]
        record_orders([o for o in orders if o.get("out_trade_no") not in counted])
        new += len(unseen)
        if len(unseen) < len(orders) or page >= pages:
            break
    return new


def _due(name: str, every: float) -> bool:
    """Whether a job that runs every `every` seconds, in one worker at a time, is due; taking it
    when it is."""
    con = _connect()
    try:
        con.execute("BEGIN IMMEDIATE")
        row = con.execute("SELECT value FROM meta WHERE name = ?", (name,)).fetchone()
        now = time.time()
        if row is not None and now - row["value"] < every:
            con.execute("COMMIT")
            return False
        con.execute("INSERT OR REPLACE INTO meta (name, value) VALUES (?, ?)", (name, now))
        con.execute("COMMIT")
        return True
    finally:
        con.close()


def reconcile_soon() -> None:
    """Bring the next read-back forward (at most every EARLY_RECONCILE_SECONDS)."""
    if not afdian.configured() or not _due("early", EARLY_RECONCILE_SECONDS):
        return
    con = _connect()
    try:
        con.execute("INSERT OR REPLACE INTO meta (name, value) VALUES ('reconcile', 0)")
    finally:
        con.close()


def reconcile_due() -> None:
    if not _due("reconcile", RECONCILE_SECONDS):
        return
    try:
        new = reconcile()
        if new:
            _logger.info("supporters: read back %d new order(s) from Afdian", new)
    except afdian.AfdianError as exc:
        _logger.warning("supporters: Afdian read-back failed: %s", exc)


_task = None


async def _loop() -> None:
    await asyncio.sleep(20)  # let the server come up first
    while True:
        try:
            await asyncio.to_thread(reconcile_due)
        except Exception:
            _logger.exception("supporters: read-back crashed")
        await asyncio.sleep(EARLY_RECONCILE_SECONDS / 2)


def start_supporter_sync() -> None:
    """Read Afdian's orders back in the background while payments are set up."""
    global _task
    if not afdian.configured() or not PLAN_IDS:
        return
    if _task and not _task.done():
        return
    _task = asyncio.create_task(_loop())


# ---------- admin ----------


def grant(days: float, note: str = "") -> dict:
    """A supporter made by hand, with days of time and a key. {id, key, expires}."""
    now = time.time()
    con = _connect()
    try:
        con.execute("BEGIN IMMEDIATE")
        sid = con.execute(
            "INSERT INTO supporters (expires, created, note) VALUES (?, ?, ?)", (now + days * 86400, now, note[:200])
        ).lastrowid
        key = _new_key(con, sid)
        con.execute("COMMIT")
    finally:
        con.close()
    return {"id": sid, "key": key, "expires": int(now + days * 86400)}


def extend(supporter: int, days: float) -> dict:
    """Days more for a supporter (negative takes time away), counted like an order's months."""
    con = _connect()
    try:
        con.execute("BEGIN IMMEDIATE")
        current = con.execute("SELECT expires FROM supporters WHERE id = ?", (supporter,)).fetchone()
        if current is None:
            con.execute("ROLLBACK")
            raise HTTPException(status_code=404, detail="no such supporter")
        expires = (max(time.time(), current["expires"]) if days > 0 else current["expires"]) + days * 86400
        con.execute("UPDATE supporters SET expires = ? WHERE id = ?", (expires, supporter))
        con.execute("COMMIT")
    finally:
        con.close()
    return {"id": supporter, "expires": int(expires)}


def revoke_keys(supporter: int) -> int:
    con = _connect()
    try:
        return con.execute("UPDATE keys SET revoked = 1 WHERE supporter = ? AND revoked = 0", (supporter,)).rowcount
    finally:
        con.close()


def listing() -> list[dict]:
    con = _connect()
    try:
        rows = con.execute(
            "SELECT s.id, s.expires, s.created, s.note,"
            " (SELECT COUNT(*) FROM orders o WHERE o.supporter = s.id) AS orders,"
            " (SELECT GROUP_CONCAT(user_id) FROM afdian_users a WHERE a.supporter = s.id) AS afdian,"
            " (SELECT COUNT(*) FROM keys k WHERE k.supporter = s.id AND k.revoked = 0) AS keys"
            " FROM supporters s ORDER BY s.id DESC"
        ).fetchall()
    finally:
        con.close()
    now = time.time()
    return [
        {
            "id": r["id"],
            "expires": int(r["expires"]),
            "active": r["expires"] > now,
            "created": int(r["created"]),
            "note": r["note"],
            "orders": r["orders"],
            "afdian_users": (r["afdian"] or "").split(",") if r["afdian"] else [],
            "keys": r["keys"],
        }
        for r in rows
    ]
