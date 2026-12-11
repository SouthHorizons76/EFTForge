"""Account linking and sync: several devices sharing one account and its data.

An account is the client id a browser keeps in localStorage (X-Client-ID); the server only
ever stores its HMAC. Linking gives a second device the same client id, so the community
builds, comments, likes and notifications already keyed on it are shared at once, and the
data a browser only kept for itself (saved builds, saved Arena presets, favorite attachments,
the profile's name and avatar) syncs through /profile/sync.

  POST /profile/link/code    the account's device asks for a one time code (5 minutes)
  POST /profile/link/status  ... and polls whether it was used
  POST /profile/link/redeem  the new device trades the code for the account's client id
  POST /profile/link/merge   ... and moves its own community builds and comments into it
  POST /profile/sync         push local changes, get everything newer than a version
  POST /profile/rekey        move the account to a new client id, leaving the other devices out

Everything lives under /profile so the desktop app's connected mode, its local mode's block
and the prod nginx allowlist already treat it like the rest of the profile."""

import hashlib
import hmac
import json
import logging
import random
import re
import secrets
import time
from datetime import datetime, timezone

from fastapi import APIRouter, Body, Depends, Header, HTTPException, Request
from sqlalchemy import func
from sqlalchemy.orm import Session

from config import IP_HASH_SECRET, SYNC_STORAGE_CAP_MB
from models_builds import (
    AccountLinkCode,
    AccountRateEvent,
    BuildComment,
    IPBan,
    PendingNotification,
    PublicBuild,
    SyncAccount,
    SyncItem,
)
from routers.shared import CLIENT_ID_RE, get_builds_db, get_client_id_hash, get_network_hash, sanitize_username
from services.gitee import GITEE_AVATAR_PREFIX

_logger = logging.getLogger(__name__)

router = APIRouter()


# ---------------------------------------------------
# Limits
# ---------------------------------------------------

LINK_CODE_TTL = 300  # seconds a link code stays usable
LINK_CODE_LENGTH = 8
# No 0/O or 1/I, so a code read off one screen and typed on another can't be misread
LINK_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"

# (limit, window seconds) per bucket. Counted in builds.db so every worker shares them.
LIMITS = {
    "code_account": (5, 600),
    "code_net": (20, 3600),
    "status_account": (200, 600),
    "redeem_fail_net": (10, 900),
    # Guessing codes from many networks at once: past this every redeem waits, which only
    # holds up linking, never anything else
    "redeem_fail_all": (5000, 600),
    "redeem_net": (30, 900),
    "merge_account": (5, 3600),
    "merge_net": (20, 3600),
    "sync_account": (90, 600),
    "sync_net": (900, 600),
    "new_sync_net": (30, 86400),
    "rekey_account": (3, 86400),
    "rekey_net": (10, 86400),
}

COLLECTIONS = ("builds", "arena", "favorites", "profile")
# Live items an account may keep in each collection: a little over what the pages keep
# (500 saved builds, 500 saved presets), favorites past anything a person would mark
MAX_LIVE = {"builds": 600, "arena": 600, "favorites": 5000, "profile": 1}
MAX_ITEM_BYTES = {"builds": 32 * 1024, "arena": 96 * 1024, "favorites": 16, "profile": 1024}
# Around what a browser's localStorage holds for the whole site, so no real account gets near it
MAX_ACCOUNT_BYTES = 4 * 1024 * 1024
MAX_CHANGES_PER_REQUEST = 200
MAX_REQUEST_BYTES = 2 * 1024 * 1024
# Deleted items are remembered so other devices drop them too. Past this many we forget the
# oldest, and a device that last synced before them gets the whole state again.
MAX_TOMBSTONES = 5000
MAX_JSON_DEPTH = 16

_ITEM_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_FAVORITE_ID_RE = re.compile(r"^[0-9a-f]{24}$")
_SHORT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_AVATAR_TAIL_RE = re.compile(r"^[A-Za-z0-9._-]{1,200}$")


def _now() -> int:
    return int(time.time())


def _hash_client(client_id: str) -> str:
    return hmac.new(IP_HASH_SECRET.encode(), client_id.encode(), hashlib.sha256).hexdigest()


def _clean_client_id(raw) -> str:
    value = raw.strip().lower() if isinstance(raw, str) else ""
    if not CLIENT_ID_RE.match(value):
        raise HTTPException(status_code=400, detail="invalid_account_id")
    return value


def _count(db: Session, bucket: str, key: str, now: int) -> int:
    _, window = LIMITS[bucket]
    return (
        db.query(func.count(AccountRateEvent.id))
        .filter(AccountRateEvent.bucket == bucket, AccountRateEvent.key == key, AccountRateEvent.at > now - window)
        .scalar()
    )


def _over(db: Session, bucket: str, key: str, now: int) -> bool:
    return _count(db, bucket, key, now) >= LIMITS[bucket][0]


def _record(db: Session, bucket: str, key: str, now: int) -> None:
    db.add(AccountRateEvent(bucket=bucket, key=key, at=now))
    # Now and then, forget events older than the longest window
    if random.random() < 0.02:
        longest = max(window for _, window in LIMITS.values())
        db.query(AccountRateEvent).filter(AccountRateEvent.at < now - longest).delete(synchronize_session=False)


def _limit(db: Session, now: int, *checks: tuple[str, str]) -> None:
    """Refuse with 429 when any (bucket, key) is used up, else count the request in each."""
    for bucket, key in checks:
        if _over(db, bucket, key, now):
            raise HTTPException(status_code=429, detail="rate_limited")
    for bucket, key in checks:
        _record(db, bucket, key, now)


def _banned(db: Session, account_hash: str) -> bool:
    ban = db.query(IPBan).filter(IPBan.ip_hash == account_hash).first()
    if not ban:
        return False
    return ban.banned_until is None or ban.banned_until > datetime.now(timezone.utc).replace(tzinfo=None)


# ---------------------------------------------------
# Link codes
# ---------------------------------------------------


def _code_hash(code: str) -> str:
    return hmac.new(IP_HASH_SECRET.encode(), ("link-code:" + code).encode(), hashlib.sha256).hexdigest()


def _pad(code: str) -> bytes:
    return hmac.new(IP_HASH_SECRET.encode(), ("link-seal:" + code).encode(), hashlib.sha256).digest()


def _seal(client_id: str, code: str) -> str:
    raw = bytes.fromhex(client_id.replace("-", ""))
    return bytes(a ^ b for a, b in zip(raw, _pad(code))).hex()


def _unseal(sealed: str, code: str) -> str | None:
    try:
        raw = bytes.fromhex(sealed)
    except ValueError:
        return None
    if len(raw) != 16:
        return None
    h = bytes(a ^ b for a, b in zip(raw, _pad(code))).hex()
    value = f"{h[0:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:32]}"
    return value if CLIENT_ID_RE.match(value) else None


def _normalize_code(raw) -> str | None:
    if not isinstance(raw, str) or len(raw) > 32:
        return None
    code = re.sub(r"[\s-]", "", raw).upper()
    if len(code) != LINK_CODE_LENGTH or any(ch not in LINK_CODE_ALPHABET for ch in code):
        return None
    return code


@router.post("/profile/link/code")
def create_link_code(request: Request, x_client_id: str = Header(None), db: Session = Depends(get_builds_db)):
    client_id = _clean_client_id(x_client_id)
    account_hash = get_client_id_hash(client_id)
    now = _now()
    _limit(db, now, ("code_account", account_hash), ("code_net", get_network_hash(request)))

    # One code at a time per account; drop expired ones everywhere while we're here
    db.query(AccountLinkCode).filter(AccountLinkCode.account_hash == account_hash).delete(synchronize_session=False)
    db.query(AccountLinkCode).filter(AccountLinkCode.expires_at < now - 3600).delete(synchronize_session=False)

    # A code still in use by another account is astronomically unlikely, but never reused
    for _ in range(5):
        code = "".join(secrets.choice(LINK_CODE_ALPHABET) for _ in range(LINK_CODE_LENGTH))
        if db.query(AccountLinkCode.code_hash).filter(AccountLinkCode.code_hash == _code_hash(code)).first() is None:
            break
    else:
        raise HTTPException(status_code=503, detail="try_again")
    db.add(
        AccountLinkCode(
            code_hash=_code_hash(code),
            account_hash=account_hash,
            sealed=_seal(client_id, code),
            created_at=now,
            expires_at=now + LINK_CODE_TTL,
        )
    )
    db.commit()
    return {"code": f"{code[:4]}-{code[4:]}", "expires_in": LINK_CODE_TTL}


@router.post("/profile/link/status")
def link_code_status(x_client_id: str = Header(None), db: Session = Depends(get_builds_db)):
    account_hash = get_client_id_hash(x_client_id)
    now = _now()
    _limit(db, now, ("status_account", account_hash))
    db.commit()
    row = (
        db.query(AccountLinkCode)
        .filter(AccountLinkCode.account_hash == account_hash)
        .order_by(AccountLinkCode.created_at.desc())
        .first()
    )
    if row is None:
        return {"state": "none"}
    if row.redeemed_at is not None:
        return {"state": "redeemed"}
    if row.expires_at <= now:
        return {"state": "expired"}
    return {"state": "waiting", "expires_in": row.expires_at - now}


@router.post("/profile/link/redeem")
def redeem_link_code(
    request: Request,
    x_client_id: str = Header(None),
    code: str = Body(..., embed=True),
    db: Session = Depends(get_builds_db),
):
    own_hash = get_client_id_hash(x_client_id)
    net = get_network_hash(request)
    now = _now()
    if _over(db, "redeem_fail_net", net, now) or _over(db, "redeem_fail_all", "*", now):
        raise HTTPException(status_code=429, detail="rate_limited")
    _limit(db, now, ("redeem_net", net))

    clean = _normalize_code(code)
    row = None
    if clean:
        row = (
            db.query(AccountLinkCode)
            .filter(
                AccountLinkCode.code_hash == _code_hash(clean),
                AccountLinkCode.redeemed_at.is_(None),
                AccountLinkCode.expires_at > now,
            )
            .first()
        )
    client_id = _unseal(row.sealed, clean) if row else None
    if client_id is None or _hash_client(client_id) != row.account_hash:
        _record(db, "redeem_fail_net", net, now)
        _record(db, "redeem_fail_all", "*", now)
        db.commit()
        raise HTTPException(status_code=404, detail="invalid_code")
    if row.account_hash == own_hash:
        db.commit()
        raise HTTPException(status_code=400, detail="same_account")

    # Used once: the id can't be read from the row again
    row.redeemed_at = now
    row.sealed = ""
    db.commit()
    return {"account_id": client_id}


# ---------------------------------------------------
# Moving community records between accounts
# ---------------------------------------------------


def _move_community_records(db: Session, from_hash: str, to_hash: str) -> dict:
    builds = (
        db.query(PublicBuild)
        .filter(PublicBuild.ip_hash == from_hash, PublicBuild.is_admin_build == False)
        .update({"ip_hash": to_hash}, synchronize_session=False)
    )
    comments = (
        db.query(BuildComment)
        .filter(BuildComment.ip_hash == from_hash)
        .update({"ip_hash": to_hash}, synchronize_session=False)
    )
    # Unlist notices for the builds that just moved go with them
    db.query(PendingNotification).filter(
        PendingNotification.ip_hash == from_hash, PendingNotification.delivered == False
    ).update({"ip_hash": to_hash}, synchronize_session=False)
    return {"builds": builds, "comments": comments}


def _clean_profile(username, avatar_url) -> tuple[str | None, str | None]:
    name = sanitize_username(username) if isinstance(username, str) and username.strip() else None
    avatar = None
    if name and isinstance(avatar_url, str) and avatar_url.startswith(GITEE_AVATAR_PREFIX):
        if _AVATAR_TAIL_RE.match(avatar_url.removeprefix(GITEE_AVATAR_PREFIX)):
            avatar = avatar_url
    return name, avatar


@router.post("/profile/link/merge")
def merge_into_linked_account(
    request: Request,
    x_client_id: str = Header(None),
    account_id: str = Body(..., embed=True),
    username: str | None = Body(default=None, max_length=30),
    avatar_url: str | None = Body(default=None, max_length=500),
    db: Session = Depends(get_builds_db),
):
    """Move this device's own community builds and comments into the account it's linking to.
    Knowing that account's client id is the proof."""
    own_hash = get_client_id_hash(x_client_id)
    target = _clean_client_id(account_id)
    target_hash = _hash_client(target)
    if target_hash == own_hash:
        raise HTTPException(status_code=400, detail="same_account")
    now = _now()
    _limit(db, now, ("merge_account", own_hash), ("merge_net", get_network_hash(request)))
    if _banned(db, own_hash):
        db.commit()
        raise HTTPException(status_code=403, detail="banned")

    moved = _move_community_records(db, own_hash, target_hash)
    name, avatar = _clean_profile(username, avatar_url)
    if name:
        db.query(PublicBuild).filter(PublicBuild.ip_hash == target_hash, PublicBuild.is_admin_build == False).update(
            {"user_display_name": name, "user_avatar_url": avatar}, synchronize_session=False
        )
        db.query(BuildComment).filter(BuildComment.ip_hash == target_hash).update(
            {"user_display_name": name, "user_avatar_url": avatar}, synchronize_session=False
        )
    db.commit()
    return moved


@router.post("/profile/rekey")
def rekey_account(
    request: Request,
    x_client_id: str = Header(None),
    new_id: str = Body(..., embed=True),
    db: Session = Depends(get_builds_db),
):
    """Move everything the account holds to a new client id this device made up, so every
    other device still holding the old one is left out of it."""
    old_hash = get_client_id_hash(x_client_id)
    new_clean = _clean_client_id(new_id)
    new_hash = _hash_client(new_clean)
    if new_hash == old_hash:
        raise HTTPException(status_code=400, detail="same_account")
    now = _now()
    _limit(db, now, ("rekey_account", old_hash), ("rekey_net", get_network_hash(request)))
    # A ban stays with the id it was given to
    if _banned(db, old_hash):
        db.commit()
        raise HTTPException(status_code=403, detail="banned")
    # Only into an id nothing uses yet, so this can never take over someone's account
    in_use = (
        db.query(PublicBuild.id).filter(PublicBuild.ip_hash == new_hash).first()
        or db.query(BuildComment.id).filter(BuildComment.ip_hash == new_hash).first()
        or db.query(SyncAccount.account_hash).filter(SyncAccount.account_hash == new_hash).first()
        or db.query(IPBan.ip_hash).filter(IPBan.ip_hash == new_hash).first()
    )
    if in_use:
        db.commit()
        raise HTTPException(status_code=409, detail="account_id_in_use")

    moved = _move_community_records(db, old_hash, new_hash)
    synced = (
        db.query(SyncAccount)
        .filter(SyncAccount.account_hash == old_hash)
        .update({"account_hash": new_hash}, synchronize_session=False)
    )
    db.query(SyncItem).filter(SyncItem.account_hash == old_hash).update(
        {"account_hash": new_hash}, synchronize_session=False
    )
    db.query(AccountLinkCode).filter(AccountLinkCode.account_hash == old_hash).delete(synchronize_session=False)
    db.commit()
    return {**moved, "synced": bool(synced)}


# ---------------------------------------------------
# Sync
# ---------------------------------------------------


def _depth_ok(value, depth: int = 0) -> bool:
    if depth > MAX_JSON_DEPTH:
        return False
    if isinstance(value, dict):
        return all(isinstance(k, str) and len(k) <= 64 and _depth_ok(v, depth + 1) for k, v in value.items())
    if isinstance(value, list):
        return all(_depth_ok(v, depth + 1) for v in value)
    return value is None or isinstance(value, (str, int, float, bool))


def _short_str(value, limit: int) -> bool:
    return isinstance(value, str) and len(value) <= limit


def _fields_ok(data: dict) -> bool:
    """The optional fields the pages read off a saved build or preset, each of the type they expect."""
    if "savedAt" in data and (isinstance(data["savedAt"], bool) or not isinstance(data["savedAt"], (int, float))):
        return False
    if "publishedId" in data and data["publishedId"] is not None:
        if isinstance(data["publishedId"], bool) or not isinstance(data["publishedId"], int):
            return False
    if "gunName" in data and not _short_str(data["gunName"], 200):
        return False
    if "tags" in data:
        tags = data["tags"]
        if not isinstance(tags, list) or len(tags) > 10 or not all(_short_str(t, 40) for t in tags):
            return False
    return True


def _validate(collection: str, item_id, data):
    """The item's compact JSON, or raise ValueError with the reason it's refused."""
    if collection not in COLLECTIONS:
        raise ValueError("collection")
    if not isinstance(item_id, str):
        raise ValueError("id")

    if collection == "favorites":
        if not _FAVORITE_ID_RE.match(item_id):
            raise ValueError("id")
        if data not in (1, True):
            raise ValueError("data")
        return "1"

    if collection == "profile":
        if item_id != "me" or not isinstance(data, dict):
            raise ValueError("data")
        name, avatar = _clean_profile(data.get("username"), data.get("avatar_url"))
        return json.dumps({"username": name or "", "avatar_url": avatar or ""}, ensure_ascii=False)

    if not _ITEM_ID_RE.match(item_id):
        raise ValueError("id")
    if not isinstance(data, dict) or data.get("id") != item_id or not _depth_ok(data):
        raise ValueError("data")
    if not _short_str(data.get("name"), 200) or not _fields_ok(data):
        raise ValueError("data")
    if collection == "builds":
        if not _short_str(data.get("code"), 20000) or not data["code"]:
            raise ValueError("data")
        if not isinstance(data.get("gunId"), str) or not _SHORT_ID_RE.match(data["gunId"]):
            raise ValueError("data")
    else:
        if not isinstance(data.get("classId"), str) or not _SHORT_ID_RE.match(data["classId"]):
            raise ValueError("data")
        if not isinstance(data.get("loadout"), dict):
            raise ValueError("data")
    text = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    if len(text.encode()) > MAX_ITEM_BYTES[collection]:
        raise ValueError("too_large")
    return text


def _size(text: str | None) -> int:
    return len(text.encode()) if text else 0


def _out(row: SyncItem) -> dict:
    data = None
    if not row.deleted and row.data is not None:
        try:
            data = json.loads(row.data)
        except ValueError:
            data = None
    return {"c": row.collection, "id": row.item_id, "data": data}


def _total_bytes(db: Session) -> int:
    return db.query(func.coalesce(func.sum(SyncAccount.live_bytes), 0)).scalar() or 0


def _fold_tombstones(db: Session, account: SyncAccount) -> None:
    count = (
        db.query(func.count(SyncItem.id))
        .filter(SyncItem.account_hash == account.account_hash, SyncItem.deleted == True)
        .scalar()
    )
    extra = count - MAX_TOMBSTONES
    if extra <= 0:
        return
    oldest = (
        db.query(SyncItem.id, SyncItem.version)
        .filter(SyncItem.account_hash == account.account_hash, SyncItem.deleted == True)
        .order_by(SyncItem.version.asc(), SyncItem.id.asc())
        .limit(extra)
        .all()
    )
    if not oldest:
        return
    db.query(SyncItem).filter(SyncItem.id.in_([r.id for r in oldest])).delete(synchronize_session=False)
    account.min_version = max(account.min_version, max(r.version for r in oldest))


@router.post("/profile/sync")
def sync(
    request: Request,
    x_client_id: str = Header(None),
    since: int = Body(0, embed=True),
    changes: list | None = Body(default=None, embed=True),
    db: Session = Depends(get_builds_db),
):
    account_hash = get_client_id_hash(x_client_id)
    changes = changes or []
    try:
        if int(request.headers.get("content-length") or 0) > MAX_REQUEST_BYTES:
            raise HTTPException(status_code=413, detail="too_large")
    except ValueError:
        raise HTTPException(status_code=400, detail="bad_request")
    if not isinstance(since, int) or since < 0:
        raise HTTPException(status_code=400, detail="bad_request")
    if len(changes) > MAX_CHANGES_PER_REQUEST:
        raise HTTPException(status_code=413, detail="too_many_changes")

    now = _now()
    net = get_network_hash(request)
    _limit(db, now, ("sync_account", account_hash), ("sync_net", net))
    db.commit()

    # Check every change before touching anything; a refused one is reported, the rest go on
    accepted: dict[tuple[str, str], str | None] = {}
    rejected = []
    for change in changes:
        if not isinstance(change, dict):
            rejected.append({"c": None, "id": None, "reason": "bad_change"})
            continue
        collection, item_id, data = change.get("c"), change.get("id"), change.get("data")
        try:
            if change.get("deleted") is True:
                if collection not in COLLECTIONS or not isinstance(item_id, str) or len(item_id) > 64:
                    raise ValueError("id")
                accepted[(collection, item_id)] = None
            else:
                accepted[(collection, item_id)] = _validate(collection, item_id, data)
        except ValueError as exc:
            rejected.append(
                {
                    "c": collection if isinstance(collection, str) else None,
                    "id": item_id if isinstance(item_id, str) else None,
                    "reason": str(exc),
                }
            )

    account = db.query(SyncAccount).filter(SyncAccount.account_hash == account_hash).first()
    written: set[tuple[str, str]] = set()

    if accepted and account is None and any(v is not None for v in accepted.values()):
        # A new syncing account: kept to a few per network a day, and none past the server's cap
        if _over(db, "new_sync_net", net, now):
            raise HTTPException(status_code=429, detail="rate_limited")
        if _total_bytes(db) >= SYNC_STORAGE_CAP_MB * 1024 * 1024:
            _logger.warning("account sync: storage cap reached, refusing a new account")
            raise HTTPException(status_code=507, detail="sync_storage_full")
        _record(db, "new_sync_net", net, now)
        account = SyncAccount(
            account_hash=account_hash, version=0, min_version=0, live_items=0, live_bytes=0, net_hash=net
        )
        db.add(account)
        db.flush()

    if accepted and account is not None:
        # Takes SQLite's write lock before reading anything we base the new version on, so two
        # devices syncing at once get versions one after the other
        db.query(SyncAccount).filter(SyncAccount.account_hash == account_hash).update(
            {"version": SyncAccount.version + 1, "updated_at": datetime.now(timezone.utc)}, synchronize_session=False
        )
        db.refresh(account)
        new_version = account.version

        keys = list(accepted.keys())
        existing = {}
        for start in range(0, len(keys), 100):
            ids = {k[1] for k in keys[start:][:100]}
            for row in db.query(SyncItem).filter(SyncItem.account_hash == account_hash, SyncItem.item_id.in_(ids)):
                existing[(row.collection, row.item_id)] = row

        live_counts = dict(
            db.query(SyncItem.collection, func.count(SyncItem.id))
            .filter(SyncItem.account_hash == account_hash, SyncItem.deleted == False)
            .group_by(SyncItem.collection)
            .all()
        )
        live_bytes = account.live_bytes
        live_items = account.live_items

        for (collection, item_id), text in accepted.items():
            row = existing.get((collection, item_id))
            if text is None:
                if row is None or row.deleted:
                    continue
                live_bytes -= _size(row.data)
                live_items -= 1
                live_counts[collection] = live_counts.get(collection, 1) - 1
                row.data, row.deleted, row.version = None, True, new_version
                row.updated_at = datetime.now(timezone.utc)
                written.add((collection, item_id))
                continue

            if row is not None and not row.deleted and row.data == text:
                continue
            was_live = row is not None and not row.deleted
            grow = _size(text) - (_size(row.data) if was_live else 0)
            if not was_live and live_counts.get(collection, 0) >= MAX_LIVE[collection]:
                rejected.append({"c": collection, "id": item_id, "reason": "quota"})
                continue
            if live_bytes + grow > MAX_ACCOUNT_BYTES:
                rejected.append({"c": collection, "id": item_id, "reason": "quota"})
                continue
            if row is None:
                row = SyncItem(account_hash=account_hash, collection=collection, item_id=item_id)
                db.add(row)
            row.data, row.deleted, row.version = text, False, new_version
            row.updated_at = datetime.now(timezone.utc)
            live_bytes += grow
            if not was_live:
                live_items += 1
                live_counts[collection] = live_counts.get(collection, 0) + 1
            written.add((collection, item_id))

        account.live_bytes = max(0, live_bytes)
        account.live_items = max(0, live_items)
        # The session doesn't autoflush, and the count below has to see this request's deletes
        db.flush()
        _fold_tombstones(db, account)
        db.flush()

    # What the device hasn't seen yet. A device ahead of us (the account was moved or reset)
    # or behind the folded tombstones gets the whole live state and merges it with its own.
    version = account.version if account else 0
    min_version = account.min_version if account else 0
    reset = since > version or (since > 0 and since < min_version)
    query = db.query(SyncItem).filter(SyncItem.account_hash == account_hash)
    if reset or since == 0:
        query = query.filter(SyncItem.deleted == False)
    else:
        query = query.filter(SyncItem.version > since)
    out = [
        _out(row)
        for row in query.order_by(SyncItem.version.asc(), SyncItem.id.asc())
        if (row.collection, row.item_id) not in written
    ]
    db.commit()
    return {"version": version, "reset": reset or since == 0, "changes": out, "rejected": rejected}
