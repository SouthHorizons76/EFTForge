"""Account linking and sync (routers/account_sync.py): link codes, moving community records,
the sync protocol, its checks and limits, and moving an account to a new id."""

import json
import os
import uuid
from datetime import datetime, timedelta

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from starlette.requests import Request

os.environ.setdefault("IP_HASH_SECRET", "sync-test-secret")
os.environ.setdefault("ADMIN_API_KEY", "sync-test-admin")


@pytest.fixture
def db(tmp_path):
    import main  # noqa: F401 - registers every model
    from database_builds import BuildsBase

    engine = create_engine(f"sqlite:///{tmp_path / 'builds.db'}", connect_args={"check_same_thread": False})
    BuildsBase.metadata.create_all(engine)
    session = sessionmaker(autocommit=False, autoflush=False, bind=engine)()
    yield session
    session.close()


def _request(ip="10.0.0.1", length=None):
    headers = [(b"content-length", str(length).encode())] if length is not None else []
    return Request({"type": "http", "method": "POST", "path": "/", "headers": headers, "client": (ip, 1)})


def _id():
    return str(uuid.uuid4())


def _hash(client):
    from routers.shared import get_client_id_hash

    return get_client_id_hash(client)


def _code(db, client, ip="10.0.0.1"):
    from routers.account_sync import create_link_code

    return create_link_code(request=_request(ip), x_client_id=client, db=db)["code"]


def _redeem(db, client, code, ip="10.0.0.2"):
    from routers.account_sync import redeem_link_code

    return redeem_link_code(request=_request(ip), x_client_id=client, code=code, db=db)


def _sync(db, client, since=0, changes=None, ip="10.0.0.1"):
    from routers.account_sync import sync

    return sync(request=_request(ip), x_client_id=client, since=since, changes=changes or [], db=db)


def _build(item_id, name="Meta", code="F1abc"):
    return {
        "c": "builds",
        "id": item_id,
        "data": {"id": item_id, "name": name, "gunId": "5447a9cd4bdc2dbd208b4567", "code": code},
    }


# ---------------------------------------------------
# Link codes
# ---------------------------------------------------


def test_a_link_code_gives_the_new_device_the_account_id_once(db):
    from routers.account_sync import link_code_status

    account, device = _id(), _id()
    code = _code(db, account)
    assert len(code) == 9 and code[4] == "-"
    assert link_code_status(x_client_id=account, db=db)["state"] == "waiting"

    # Typed loosely: lower case, no dash, spaces
    assert _redeem(db, device, " " + code.lower().replace("-", " ") + " ")["account_id"] == account
    assert link_code_status(x_client_id=account, db=db)["state"] == "redeemed"
    with pytest.raises(HTTPException) as again:
        _redeem(db, _id(), code)
    assert again.value.status_code == 404


def test_the_stored_code_row_never_holds_the_account_id_or_the_code(db):
    from models_builds import AccountLinkCode

    account = _id()
    code = _code(db, account)
    row = db.query(AccountLinkCode).one()
    assert account.replace("-", "") not in row.sealed
    assert code.replace("-", "") not in json.dumps([row.code_hash, row.sealed])
    _redeem(db, _id(), code)
    db.refresh(row)
    assert row.sealed == ""


def test_a_new_code_replaces_the_last_one(db):
    account = _id()
    first = _code(db, account)
    second = _code(db, account)
    with pytest.raises(HTTPException):
        _redeem(db, _id(), first)
    assert _redeem(db, _id(), second)["account_id"] == account


def test_an_expired_code_is_refused(db):
    from models_builds import AccountLinkCode

    code = _code(db, _id())
    db.query(AccountLinkCode).update({"expires_at": 1})
    db.commit()
    with pytest.raises(HTTPException) as refused:
        _redeem(db, _id(), code)
    assert refused.value.status_code == 404


def test_a_device_cannot_link_to_itself(db):
    account = _id()
    code = _code(db, account)
    with pytest.raises(HTTPException) as refused:
        _redeem(db, account, code)
    assert refused.value.status_code == 400


def test_guessing_codes_is_cut_off_per_network(db):
    _code(db, _id())
    for _ in range(10):
        with pytest.raises(HTTPException) as wrong:
            _redeem(db, _id(), "ABCD-EFGH", ip="10.9.9.9")
        assert wrong.value.status_code == 404
    with pytest.raises(HTTPException) as limited:
        _redeem(db, _id(), "ABCD-EFGH", ip="10.9.9.9")
    assert limited.value.status_code == 429
    # Another network still can
    with pytest.raises(HTTPException) as other:
        _redeem(db, _id(), "ABCD-EFGH", ip="10.9.9.10")
    assert other.value.status_code == 404


def test_malformed_codes_are_refused_without_a_lookup(db):
    for bad in ("", "ABC", "ABCD-EFG0", "x" * 40, "ABCD-EFGI"):
        with pytest.raises(HTTPException) as refused:
            _redeem(db, _id(), bad)
        assert refused.value.status_code == 404


def test_code_requests_are_limited_per_account(db):
    account = _id()
    for _ in range(5):
        _code(db, account)
    with pytest.raises(HTTPException) as limited:
        _code(db, account)
    assert limited.value.status_code == 429


# ---------------------------------------------------
# Merging community records
# ---------------------------------------------------


def test_merge_moves_the_devices_builds_comments_and_notices_into_the_account(db):
    from models_builds import BuildComment, PendingNotification, PublicBuild
    from routers.account_sync import merge_into_linked_account

    account, device = _id(), _id()
    db.add(PublicBuild(gun_id="g", gun_name="G", build_name="B", pairs_json="[]", ip_hash=_hash(device)))
    db.add(
        PublicBuild(
            gun_id="g", gun_name="G", build_name="Admin", pairs_json="[]", ip_hash=_hash(device), is_admin_build=True
        )
    )
    db.add(BuildComment(build_id=1, ip_hash=_hash(device), content="hi"))
    db.add(PendingNotification(ip_hash=_hash(device), type="unlist", data_json="{}"))
    db.commit()

    moved = merge_into_linked_account(
        request=_request(),
        x_client_id=device,
        account_id=account,
        username="<b>Name</b>",
        avatar_url="javascript:x",
        db=db,
    )
    assert moved == {"builds": 1, "comments": 1}
    build = db.query(PublicBuild).filter(PublicBuild.build_name == "B").one()
    assert build.ip_hash == _hash(account)
    assert build.user_display_name == "Name" and build.user_avatar_url is None
    assert db.query(PublicBuild).filter(PublicBuild.build_name == "Admin").one().ip_hash == _hash(device)
    assert db.query(PendingNotification).one().ip_hash == _hash(account)


def test_a_banned_device_cannot_merge(db):
    from models_builds import IPBan
    from routers.account_sync import merge_into_linked_account

    device = _id()
    db.add(IPBan(ip_hash=_hash(device)))
    db.commit()
    with pytest.raises(HTTPException) as refused:
        merge_into_linked_account(request=_request(), x_client_id=device, account_id=_id(), db=db)
    assert refused.value.status_code == 403


# ---------------------------------------------------
# Sync
# ---------------------------------------------------


def test_a_second_device_gets_what_the_first_pushed_and_then_only_whats_new(db):
    a, b = _id(), _id()
    account = a  # both devices hold the same id once linked
    first = _sync(db, account, 0, [_build("k1"), {"c": "favorites", "id": "a" * 24, "data": 1}])
    assert first["rejected"] == [] and first["changes"] == []
    assert first["version"] == 1

    pulled = _sync(db, account, 0)
    assert pulled["reset"] is True
    assert {(c["c"], c["id"]) for c in pulled["changes"]} == {("builds", "k1"), ("favorites", "a" * 24)}
    assert pulled["changes"][0]["data"]["name"] == "Meta" or pulled["changes"][1]["data"]["name"] == "Meta"

    # Nothing new: nothing comes back
    assert _sync(db, account, 1)["changes"] == []

    # A delete on one device reaches the other as a tombstone
    gone = _sync(db, account, 1, [{"c": "builds", "id": "k1", "deleted": True}])
    assert gone["version"] == 2
    later = _sync(db, account, 1)
    assert later["changes"] == [{"c": "builds", "id": "k1", "data": None}]
    assert b  # unused second id, kept for readability


def test_pushing_the_same_item_again_changes_nothing(db):
    account = _id()
    _sync(db, account, 0, [_build("k1")])
    again = _sync(db, account, 1, [_build("k1")])
    assert again["changes"] == []
    from models_builds import SyncItem

    assert db.query(SyncItem).one().version == 1


def test_a_device_ahead_of_the_server_gets_the_whole_state(db):
    account = _id()
    _sync(db, account, 0, [_build("k1")])
    behind = _sync(db, account, 50)
    assert behind["reset"] is True
    assert [c["id"] for c in behind["changes"]] == ["k1"]


def test_bad_items_are_refused_one_by_one(db):
    account = _id()
    result = _sync(
        db,
        account,
        0,
        [
            _build("ok1"),
            {"c": "builds", "id": "bad id!", "data": {"id": "bad id!", "name": "x", "gunId": "g", "code": "c"}},
            {"c": "builds", "id": "k2", "data": {"id": "other", "name": "x", "gunId": "g", "code": "c"}},
            {"c": "builds", "id": "k3", "data": {"id": "k3", "name": "x", "gunId": "g", "code": "c" * 40000}},
            {"c": "favorites", "id": "not-an-item", "data": 1},
            {"c": "settings", "id": "x", "data": {}},
            {"c": "arena", "id": "p1", "data": {"id": "p1", "name": "x", "classId": "c1", "loadout": "nope"}},
            "not a change",
        ],
    )
    assert len(result["rejected"]) == 7
    pulled = _sync(db, account, 0)
    assert [c["id"] for c in pulled["changes"]] == ["ok1"]


def test_fields_the_pages_read_must_have_their_types(db):
    def with_(**fields):
        change = _build("k1")
        change["data"].update(fields)
        return change

    for bad in ({"tags": "meta"}, {"tags": [1]}, {"savedAt": "now"}, {"publishedId": "7"}, {"gunName": 5}):
        assert _sync(db, _id(), 0, [with_(**bad)])["rejected"][0]["reason"] == "data", bad
    ok = with_(tags=["meta", "pve"], savedAt=1765400000000, publishedId=7, gunName="M4A1")
    assert _sync(db, _id(), 0, [ok])["rejected"] == []


def test_deeply_nested_data_is_refused(db):
    nested = {}
    inner = nested
    for _ in range(40):
        inner["x"] = {}
        inner = inner["x"]
    change = {"c": "arena", "id": "p1", "data": {"id": "p1", "name": "x", "classId": "c1", "loadout": nested}}
    assert _sync(db, _id(), 0, [change])["rejected"][0]["reason"] == "data"


def test_the_profile_is_cleaned_before_it_syncs(db):
    from services.gitee import GITEE_AVATAR_PREFIX

    account = _id()
    good = GITEE_AVATAR_PREFIX + "avatar_abc.jpg"
    _sync(db, account, 0, [{"c": "profile", "id": "me", "data": {"username": "<i>Bob</i>  Smith", "avatar_url": good}}])
    data = _sync(db, account, 0)["changes"][0]["data"]
    assert data == {"username": "Bob Smith", "avatar_url": good}

    _sync(
        db, account, 1, [{"c": "profile", "id": "me", "data": {"username": "Bob", "avatar_url": good + '"><script>'}}]
    )
    assert _sync(db, account, 0)["changes"][0]["data"]["avatar_url"] == ""


def test_collections_stop_at_their_quota(db, monkeypatch):
    from routers import account_sync

    monkeypatch.setitem(account_sync.MAX_LIVE, "builds", 2)
    account = _id()
    result = _sync(db, account, 0, [_build("k1"), _build("k2"), _build("k3")])
    assert [r["id"] for r in result["rejected"]] == ["k3"]
    # Deleting one makes room again
    _sync(db, account, 1, [{"c": "builds", "id": "k1", "deleted": True}])
    assert _sync(db, account, 2, [_build("k3")])["rejected"] == []


def test_an_account_stops_at_its_byte_quota(db, monkeypatch):
    from routers import account_sync

    one = len(json.dumps(_build("k1", code="a" * 100)["data"], separators=(",", ":")))
    monkeypatch.setattr(account_sync, "MAX_ACCOUNT_BYTES", one * 2 + 10)
    account = _id()
    result = _sync(
        db, account, 0, [_build("k1", code="a" * 100), _build("k2", code="b" * 100), _build("k3", code="c" * 100)]
    )
    assert [r["id"] for r in result["rejected"]] == ["k3"]
    from models_builds import SyncAccount

    assert db.query(SyncAccount).one().live_bytes == one * 2


def test_a_pull_alone_never_creates_an_account(db):
    from models_builds import SyncAccount

    _sync(db, _id(), 0)
    _sync(db, _id(), 0, [{"c": "builds", "id": "k1", "deleted": True}])
    assert db.query(SyncAccount).count() == 0


def test_new_syncing_accounts_are_limited_per_network(db, monkeypatch):
    from routers import account_sync

    monkeypatch.setitem(account_sync.LIMITS, "new_sync_net", (2, 86400))
    _sync(db, _id(), 0, [_build("k1")], ip="10.5.5.5")
    _sync(db, _id(), 0, [_build("k1")], ip="10.5.5.5")
    with pytest.raises(HTTPException) as limited:
        _sync(db, _id(), 0, [_build("k1")], ip="10.5.5.5")
    assert limited.value.status_code == 429


def test_no_new_account_past_the_servers_storage_cap(db, monkeypatch):
    from routers import account_sync

    _sync(db, _id(), 0, [_build("k1")])
    monkeypatch.setattr(account_sync, "SYNC_STORAGE_CAP_MB", 0)
    with pytest.raises(HTTPException) as full:
        _sync(db, _id(), 0, [_build("k1")])
    assert full.value.status_code == 507


def test_too_many_changes_or_bytes_in_one_request_are_refused(db):
    from routers.account_sync import sync

    with pytest.raises(HTTPException) as many:
        _sync(db, _id(), 0, [_build(f"k{i}") for i in range(201)])
    assert many.value.status_code == 413
    with pytest.raises(HTTPException) as big:
        sync(request=_request(length=10_000_000), x_client_id=_id(), since=0, changes=[], db=db)
    assert big.value.status_code == 413


def test_syncs_are_limited_per_account(db, monkeypatch):
    from routers import account_sync

    monkeypatch.setitem(account_sync.LIMITS, "sync_account", (3, 600))
    account = _id()
    for _ in range(3):
        _sync(db, account, 0)
    with pytest.raises(HTTPException) as limited:
        _sync(db, account, 0)
    assert limited.value.status_code == 429


def test_old_tombstones_are_folded_and_a_device_from_before_gets_the_whole_state(db, monkeypatch):
    from routers import account_sync

    monkeypatch.setattr(account_sync, "MAX_TOMBSTONES", 1)
    account = _id()
    _sync(db, account, 0, [_build("k1"), _build("k2"), _build("k3")])  # v1
    _sync(db, account, 1, [{"c": "builds", "id": "k1", "deleted": True}])  # v2
    _sync(db, account, 2, [{"c": "builds", "id": "k2", "deleted": True}])  # v3, folds k1's
    stale = _sync(db, account, 1)
    assert stale["reset"] is True
    assert [c["id"] for c in stale["changes"]] == ["k3"]
    fresh = _sync(db, account, 2)
    assert fresh["reset"] is False
    assert fresh["changes"] == [{"c": "builds", "id": "k2", "data": None}]


# ---------------------------------------------------
# Moving to a new id
# ---------------------------------------------------


def test_rekey_moves_everything_and_leaves_the_old_id_empty(db):
    from models_builds import BuildComment, PublicBuild
    from routers.account_sync import rekey_account

    old, new = _id(), _id()
    db.add(PublicBuild(gun_id="g", gun_name="G", build_name="B", pairs_json="[]", ip_hash=_hash(old)))
    db.add(BuildComment(build_id=1, ip_hash=_hash(old), content="hi"))
    db.commit()
    _sync(db, old, 0, [_build("k1")])
    _code(db, old)

    assert rekey_account(request=_request(), x_client_id=old, new_id=new, db=db) == {
        "builds": 1,
        "comments": 1,
        "synced": True,
    }
    assert db.query(PublicBuild).one().ip_hash == _hash(new)
    assert [c["id"] for c in _sync(db, new, 0)["changes"]] == ["k1"]
    assert _sync(db, old, 0)["changes"] == []


def test_rekey_never_takes_over_an_id_in_use(db):
    from models_builds import PublicBuild
    from routers.account_sync import rekey_account

    old, taken = _id(), _id()
    db.add(PublicBuild(gun_id="g", gun_name="G", build_name="B", pairs_json="[]", ip_hash=_hash(taken)))
    db.commit()
    with pytest.raises(HTTPException) as refused:
        rekey_account(request=_request(), x_client_id=old, new_id=taken, db=db)
    assert refused.value.status_code == 409


def test_a_banned_account_cannot_rekey_away_from_its_ban(db):
    from models_builds import IPBan
    from routers.account_sync import rekey_account

    old = _id()
    db.add(IPBan(ip_hash=_hash(old), banned_until=datetime.utcnow() + timedelta(days=1)))
    db.commit()
    with pytest.raises(HTTPException) as refused:
        rekey_account(request=_request(), x_client_id=old, new_id=_id(), db=db)
    assert refused.value.status_code == 403


def test_requests_without_a_valid_client_id_are_refused(db):
    from routers.account_sync import create_link_code

    with pytest.raises(HTTPException) as refused:
        create_link_code(request=_request(), x_client_id="not-a-uuid", db=db)
    assert refused.value.status_code == 400
    with pytest.raises(HTTPException):
        _sync(db, None, 0)
