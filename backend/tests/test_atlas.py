"""Atlas change-set endpoints: the public time gate, Atlas keys and admin access."""

import json
import os
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from fastapi import HTTPException, Response


@pytest.fixture
def atlas(tmp_path, monkeypatch):
    os.environ.setdefault("IP_HASH_SECRET", "atlas-test-secret")
    os.environ.setdefault("ADMIN_API_KEY", "atlas-test-admin")
    from routers import atlas, shared

    monkeypatch.setattr(atlas, "ATLAS_EXPORT_DIR", str(tmp_path / "export"))
    monkeypatch.setattr(atlas, "ATLAS_ARENA_EXPORT_DIR", "")
    monkeypatch.setattr(atlas, "ATLAS_PVP_EXPORT_DIR", "")
    monkeypatch.setattr(atlas, "ATLAS_PVE_EXPORT_DIR", "")
    monkeypatch.setattr(atlas, "ATLAS_KEYS_FILE", str(tmp_path / "keys.json"))
    monkeypatch.setattr(atlas, "ATLAS_PUBLIC_DELAY_HOURS", 12.0)
    monkeypatch.setattr(atlas, "ATLAS_ENTRY_FILE", str(tmp_path / "runtime" / "atlas_entry_shown"))
    monkeypatch.setattr(shared, "ADMIN_API_KEY", "atlas-test-admin")
    atlas._failures.clear()
    shared._admin_failures.clear()

    now = datetime.now(timezone.utc)
    sets = [
        {"id": "f00d001", "detected": (now - timedelta(hours=1)).isoformat(), "version": "1", "total": 2},
        {"id": "01d0002", "detected": (now - timedelta(hours=13)).isoformat(), "version": "1", "total": 5},
    ]
    (tmp_path / "export" / "sets").mkdir(parents=True)
    (tmp_path / "export" / "index.json").write_text(json.dumps({"sets": sets}), encoding="utf-8")
    for s in sets:
        (tmp_path / "export" / "sets" / f"{s['id']}.json").write_text(json.dumps({"id": s["id"]}), encoding="utf-8")
    return atlas


def _request(ip="203.0.113.7", headers=None):
    return SimpleNamespace(client=SimpleNamespace(host=ip), headers=headers or {})


def _new_key(atlas, **kw):
    return atlas.admin_create_atlas_key(name=kw.get("name", "tester"), expires_days=kw.get("expires_days"))


def test_public_sees_only_sets_older_than_the_delay(atlas):
    response = Response()
    index = atlas.atlas_index(_request(), response, x_atlas_key=None, x_admin_key=None)
    assert index["access"] == "public" and index["viewer"] is None
    assert abs(datetime.fromisoformat(index["server_time"]) - datetime.now(timezone.utc)) < timedelta(seconds=5)
    # every set is listed, but a fresh one only by its headline numbers
    fresh, old = index["sets"]
    assert fresh["id"] == "f00d001" and fresh["locked"] and fresh["total"] == 2 and fresh["public_at"]
    assert "files" not in fresh and fresh["file_count"] == 0
    assert old["id"] == "01d0002" and not old["locked"]
    assert response.headers["Cache-Control"] == "private, no-store"

    with pytest.raises(HTTPException) as e:
        atlas.atlas_set("f00d001", _request(), x_atlas_key=None, x_admin_key=None)
    assert e.value.status_code == 404  # same as a set that doesn't exist
    old = atlas.atlas_set("01d0002", _request(), x_atlas_key=None, x_admin_key=None)
    assert old.headers["Cache-Control"] == "public, no-cache"


def test_public_sets_revalidate_by_etag(atlas, tmp_path):
    first = atlas.atlas_set("01d0002", _request(), x_atlas_key=None, x_admin_key=None)
    tag = first.headers["ETag"]
    again = atlas.atlas_set("01d0002", _request(headers={"if-none-match": f'"x", W/{tag}'}), None, None)
    assert again.status_code == 304 and not again.body and again.headers["ETag"] == tag
    # a rebuilt set gets a new tag, so the old copy is sent again in full
    (tmp_path / "export" / "sets" / "01d0002.json").write_text('{"id": "01d0002", "labels": 1}', encoding="utf-8")
    rebuilt = atlas.atlas_set("01d0002", _request(headers={"if-none-match": tag}), None, None)
    assert rebuilt.status_code == 200 and rebuilt.headers["ETag"] != tag
    assert json.loads(rebuilt.body)["labels"] == 1


def test_key_and_admin_see_everything_uncached(atlas):
    created = _new_key(atlas)
    key = created["key"]
    index = atlas.atlas_index(_request(), Response(), x_atlas_key=key, x_admin_key=None)
    assert index["access"] == "key" and len(index["sets"]) == 2
    assert not any(s["locked"] for s in index["sets"])
    # the watermark names the key by its admin-list id, never by the key itself
    assert index["viewer"] == created["id"] and key not in json.dumps(index)
    assert index["viewer_name"] == "tester"
    fresh = atlas.atlas_set("f00d001", _request(), x_atlas_key=key, x_admin_key=None)
    assert json.loads(fresh.body) == {"id": "f00d001"}
    assert fresh.headers["Cache-Control"] == "private, no-store"

    admin = atlas.atlas_index(_request(), Response(), x_atlas_key=None, x_admin_key="atlas-test-admin")
    assert (
        admin["access"] == "admin"
        and len(admin["sets"]) == 2
        and admin["viewer"] is None
        and admin["viewer_name"] is None
    )  # no watermark for the admin
    with pytest.raises(HTTPException) as e:
        atlas.atlas_index(_request(), Response(), x_atlas_key=None, x_admin_key="wrong")
    assert e.value.status_code == 403


def test_keys_are_hashed_revocable_and_expire(atlas):
    created = _new_key(atlas, name="friend")
    stored = json.loads(open(atlas.ATLAS_KEYS_FILE, encoding="utf-8").read())["keys"]
    assert created["key"] not in json.dumps(stored)
    assert [k["name"] for k in atlas.admin_list_atlas_keys()] == ["friend"]
    assert "hash" not in atlas.admin_list_atlas_keys()[0]

    atlas.admin_revoke_atlas_key(created["id"])
    with pytest.raises(HTTPException) as e:
        atlas.atlas_index(_request(), Response(), x_atlas_key=created["key"], x_admin_key=None)
    assert e.value.status_code == 403

    expired = _new_key(atlas, expires_days=-1)["key"]
    with pytest.raises(HTTPException):
        atlas.atlas_index(_request("198.51.100.1"), Response(), x_atlas_key=expired, x_admin_key=None)


def test_a_lookup_only_key_opens_no_change_sets(atlas):
    made = atlas.admin_create_atlas_key(name="qq bot", expires_days=None, scopes=["lookup"])
    assert made["scopes"] == ["lookup"]
    key = made["key"]
    # not on the page, early or public, and not on the feed
    with pytest.raises(HTTPException) as e:
        atlas.atlas_index(_request(), Response(), x_atlas_key=key, x_admin_key=None)
    assert e.value.status_code == 403 and "change sets" in e.value.detail
    with pytest.raises(HTTPException):
        atlas.atlas_set("f00d001", _request(), x_atlas_key=key, x_admin_key=None)
    with pytest.raises(HTTPException) as e:
        atlas.atlas_feed_changes("eft", _request(), Response(), x_atlas_key=key, authorization=None)
    assert e.value.status_code == 403
    # a real key with the wrong scope isn't a guess, so it never locks the IP out
    for _ in range(atlas._MAX_FAILURES + 1):
        with pytest.raises(HTTPException) as e:
            atlas.atlas_index(_request(), Response(), x_atlas_key=key, x_admin_key=None)
        assert e.value.status_code == 403
    assert atlas.request_key(_request(headers={"x-atlas-key": key}))["id"] == made["id"]


def test_old_keys_keep_every_scope_and_unknown_scopes_are_refused(atlas):
    made = _new_key(atlas)
    keys = json.loads(open(atlas.ATLAS_KEYS_FILE, encoding="utf-8").read())
    del keys["keys"][0]["scopes"]  # as a key made before scopes existed
    open(atlas.ATLAS_KEYS_FILE, "w", encoding="utf-8").write(json.dumps(keys))
    assert atlas.admin_list_atlas_keys()[0]["scopes"] == ["changes", "lookup"]
    index = atlas.atlas_index(_request(), Response(), x_atlas_key=made["key"], x_admin_key=None)
    assert index["access"] == "key"
    assert atlas.request_key(_request(headers={"x-atlas-key": made["key"]}))["id"] == made["id"]
    with pytest.raises(HTTPException) as e:
        atlas.admin_create_atlas_key(name="x", expires_days=None, scopes=["everything"])
    assert e.value.status_code == 422


def test_a_change_sets_only_key_has_no_lookup_allowance(atlas):
    key = atlas.admin_create_atlas_key(name="site", expires_days=None, scopes=["changes"])["key"]
    with pytest.raises(HTTPException) as e:
        atlas.request_key(_request(headers={"authorization": f"Bearer {key}"}))
    assert e.value.status_code == 403 and "player lookups" in e.value.detail


def test_repeated_wrong_keys_lock_the_ip(atlas):
    for _ in range(atlas._MAX_FAILURES):
        with pytest.raises(HTTPException) as e:
            atlas.atlas_index(_request(), Response(), x_atlas_key="atl_wrong", x_admin_key=None)
        assert e.value.status_code == 403
    good = _new_key(atlas)["key"]
    with pytest.raises(HTTPException) as e:
        atlas.atlas_index(_request(), Response(), x_atlas_key=good, x_admin_key=None)
    assert e.value.status_code == 429
    assert atlas.atlas_index(_request("192.0.2.9"), Response(), x_atlas_key=good, x_admin_key=None)["access"] == "key"


def test_large_values_follow_their_set_gate(atlas, tmp_path):
    for set_id in ("f00d001", "01d0002"):
        (tmp_path / "export" / "sets" / set_id).mkdir()
        (tmp_path / "export" / "sets" / set_id / "0.json").write_text('{"big": true}', encoding="utf-8")

    with pytest.raises(HTTPException) as e:
        atlas.atlas_set_value("f00d001", "0", _request(), x_atlas_key=None, x_admin_key=None)
    assert e.value.status_code == 404  # not public yet

    key = _new_key(atlas)["key"]
    fresh = atlas.atlas_set_value("f00d001", "0", _request(), x_atlas_key=key, x_admin_key=None)
    assert json.loads(fresh.body) == {"big": True}
    assert fresh.headers["Cache-Control"] == "private, no-store"

    old = atlas.atlas_set_value("01d0002", "0", _request(), x_atlas_key=None, x_admin_key=None)
    assert old.headers["Cache-Control"] == "public, no-cache" and old.headers["ETag"]

    for value_id in ("1", "../0", "x", "0\n"):
        with pytest.raises(HTTPException) as e:
            atlas.atlas_set_value("01d0002", value_id, _request(), x_atlas_key=None, x_admin_key=None)
        assert e.value.status_code == 404


def test_serve_refuses_paths_outside_sets(atlas, tmp_path):
    (tmp_path / "export" / "secret.json").write_text("{}", encoding="utf-8")
    for path in (tmp_path / "export" / "index.json", tmp_path / "export" / "sets" / ".." / "secret.json"):
        with pytest.raises(HTTPException) as e:
            atlas._serve(str(path), True)
        assert e.value.status_code == 404
    assert atlas._serve(str(tmp_path / "export" / "sets" / "01d0002.json"), True).status_code == 200


def _endpoint(atlas, name):
    return next(r.endpoint for r in atlas.router.routes if getattr(r, "name", None) == name)


def test_pvp_and_pve_have_their_own_folders_and_routes(atlas, tmp_path, monkeypatch):
    now = datetime.now(timezone.utc)
    pvp = tmp_path / "pvp"
    (pvp / "sets").mkdir(parents=True)
    sets = [{"id": "4b35b38", "game": "pvp", "detected": (now - timedelta(hours=20)).isoformat(), "total": 84}]
    (pvp / "index.json").write_text(json.dumps({"sets": sets}), encoding="utf-8")
    (pvp / "sets" / "4b35b38.json").write_text(json.dumps({"id": "4b35b38"}), encoding="utf-8")
    monkeypatch.setattr(atlas, "ATLAS_PVP_EXPORT_DIR", str(pvp))

    index = _endpoint(atlas, "atlas_pvp_index")(_request(), Response(), x_atlas_key=None, x_admin_key=None)
    assert index["game"] == "pvp" and [s["id"] for s in index["sets"]] == ["4b35b38"]
    one = _endpoint(atlas, "atlas_pvp_set")("4b35b38", _request(), x_atlas_key=None, x_admin_key=None)
    assert json.loads(one.body)["id"] == "4b35b38"
    # PvP's sets are its own, and PvE answers 503 until its folder is set
    with pytest.raises(HTTPException) as e:
        atlas.atlas_set("4b35b38", _request(), x_atlas_key=None, x_admin_key=None)
    assert e.value.status_code == 404
    with pytest.raises(HTTPException) as e:
        _endpoint(atlas, "atlas_pve_index")(_request(), Response(), x_atlas_key=None, x_admin_key=None)
    assert e.value.status_code == 503
    # other sites can pull both through the feed
    assert atlas._feed_game("pvp") == "pvp" and atlas._feed_game("pve") == "pve"


def test_arena_has_its_own_folder_under_the_same_gate(atlas, tmp_path, monkeypatch):
    # not configured: Arena is a 503 while EFT keeps working
    with pytest.raises(HTTPException) as e:
        atlas.atlas_arena_index(_request(), Response(), x_atlas_key=None, x_admin_key=None)
    assert e.value.status_code == 503
    assert atlas.atlas_index(_request(), Response(), x_atlas_key=None, x_admin_key=None)["game"] == "eft"

    arena = tmp_path / "arena"
    (arena / "sets" / "a7e0001").mkdir(parents=True)
    now = datetime.now(timezone.utc)
    sets = [
        {
            "id": "a7e0001",
            "game": "arena",
            "detected": (now - timedelta(hours=1)).isoformat(),
            "version": "0.6",
            "total": 1,
        },
        {
            "id": "a7e0002",
            "game": "arena",
            "detected": (now - timedelta(hours=20)).isoformat(),
            "version": "0.6",
            "total": 3,
        },
    ]
    (arena / "index.json").write_text(json.dumps({"sets": sets}), encoding="utf-8")
    for s in sets:
        (arena / "sets" / f"{s['id']}.json").write_text(json.dumps({"id": s["id"]}), encoding="utf-8")
    (arena / "sets" / "a7e0001" / "0.json").write_text('{"big": true}', encoding="utf-8")
    monkeypatch.setattr(atlas, "ATLAS_ARENA_EXPORT_DIR", str(arena))

    index = atlas.atlas_arena_index(_request(), Response(), x_atlas_key=None, x_admin_key=None)
    assert index["game"] == "arena"
    assert [(s["id"], s["locked"]) for s in index["sets"]] == [("a7e0001", True), ("a7e0002", False)]
    assert (
        json.loads(atlas.atlas_arena_set("a7e0002", _request(), x_atlas_key=None, x_admin_key=None).body)["id"]
        == "a7e0002"
    )
    for call in (
        lambda: atlas.atlas_arena_set("a7e0001", _request(), x_atlas_key=None, x_admin_key=None),
        lambda: atlas.atlas_arena_set_value("a7e0001", "0", _request(), x_atlas_key=None, x_admin_key=None),
        # each game only serves its own sets
        lambda: atlas.atlas_arena_set("01d0002", _request(), x_atlas_key=None, x_admin_key=None),
        lambda: atlas.atlas_set("a7e0002", _request(), x_atlas_key=None, x_admin_key=None),
    ):
        with pytest.raises(HTTPException) as e:
            call()
        assert e.value.status_code == 404

    # the same keys open Arena's early sets
    key = _new_key(atlas)["key"]
    fresh = atlas.atlas_arena_set_value("a7e0001", "0", _request(), x_atlas_key=key, x_admin_key=None)
    assert json.loads(fresh.body) == {"big": True}
    assert fresh.headers["Cache-Control"] == "private, no-store"


def test_entry_button_is_hidden_until_the_admin_shows_it(atlas):
    response = Response()
    assert atlas.atlas_entry(response) == {"shown": False}
    assert response.headers["Cache-Control"] == "no-store"

    assert atlas.admin_set_atlas_entry(shown=True) == {"shown": True}
    assert atlas.atlas_entry(Response()) == {"shown": True}
    assert atlas.admin_get_atlas_entry() == {"shown": True}

    # hiding it twice is fine, and the page's own data stays public meanwhile
    assert atlas.admin_set_atlas_entry(shown=False) == {"shown": False}
    assert atlas.admin_set_atlas_entry(shown=False) == {"shown": False}
    assert atlas.atlas_entry(Response()) == {"shown": False}
    assert atlas.atlas_index(_request(), Response(), x_atlas_key=None, x_admin_key=None)["sets"]


def test_entry_switch_is_admin_only(atlas):
    from routers.shared import require_admin

    gated = {
        (route.path, method)
        for route in atlas.router.routes
        for method in route.methods
        if any(dep.call is require_admin for dep in route.dependant.dependencies)
    }
    assert {("/admin/atlas/entry", "GET"), ("/admin/atlas/entry", "POST")} <= gated
    assert ("/atlas/api/entry", "GET") not in gated


def _matching_dir(atlas, tmp_path, monkeypatch, now, lines, latest=True):
    directory = tmp_path / "matching"
    directory.mkdir()
    monkeypatch.setattr(atlas, "ATLAS_MATCHING_DIR", str(directory))
    atlas._matching_cache.clear()
    by_day = {}
    for line in lines:
        day = datetime.fromtimestamp(line["time"], timezone.utc).date().isoformat()
        by_day.setdefault(day, []).append(json.dumps(line))
    for day, rows in by_day.items():
        (directory / f"{day}.jsonl").write_text("\n".join(rows) + "\n", encoding="utf-8")
    if latest:
        (directory / "latest.json").write_text(
            json.dumps(
                {
                    "time": int(now.timestamp()) - 60,
                    "dataCenters": [
                        {"region": "EUR", "dataCenter": "Europe West", "avgTimeAwait": 31, "ip": ["192.0.2.1"]},
                        {"region": "ASI", "dataCenter": "Japan", "avgTimeAwait": 144, "ip": ["192.0.2.2"]},
                    ],
                }
            ),
            encoding="utf-8",
        )
    return directory


def test_matching_serves_latest_waits_without_ips(atlas, tmp_path, monkeypatch):
    now = datetime.now(timezone.utc)
    _matching_dir(atlas, tmp_path, monkeypatch, now, [])
    response = Response()
    payload = atlas.atlas_matching(response, hours=24)
    assert payload["datacenters"] == [
        {"region": "EUR", "name": "Europe West", "wait": 31},
        {"region": "ASI", "name": "Japan", "wait": 144},
    ]
    assert "192.0.2.1" not in json.dumps(payload)
    assert payload["updated"] and payload["hours"] == 24
    assert response.headers["Cache-Control"] == "public, max-age=60"


def test_matching_history_averages_buckets_across_days(atlas, tmp_path, monkeypatch):
    now = datetime(2026, 10, 25, 0, 30, tzinfo=timezone.utc)
    t = int(now.timestamp())
    lines = [
        {"time": t - 3600, "avgTimeAwait": {"Europe West": 30, "Japan": 100}},  # 2026-10-24
        {"time": t - 3590, "avgTimeAwait": {"Europe West": 40, "Japan": True}},  # not a wait: dropped
        {"time": t - 100, "avgTimeAwait": {"Europe West": 50, "Gone": 70}},  # 2026-10-25
        {"time": t - 30 * 3600, "avgTimeAwait": {"Europe West": 999}},  # older than the range
    ]
    directory = _matching_dir(atlas, tmp_path, monkeypatch, now, lines)
    (directory / "2026-10-25.jsonl").write_text(
        (directory / "2026-10-25.jsonl").read_text(encoding="utf-8") + '{"time": 1, "avgTim', encoding="utf-8"
    )  # a line cut short mid-write is skipped
    payload = atlas.matching_payload(str(directory), 24, now=now)
    history = payload["history"]
    assert history["start"] == t - 24 * 3600 and history["step"] == 300
    series = history["series"]
    assert list(series) == ["Europe West", "Japan", "Gone"]  # latest first, then history-only
    assert all(len(v) == 288 for v in series.values())
    # t - 3600 and t - 3590 share a 300 s bucket
    assert [v for v in series["Europe West"] if v is not None] == [35, 50]
    assert [v for v in series["Japan"] if v is not None] == [100]
    assert [v for v in series["Gone"] if v is not None] == [70]

    # a short range keeps buckets at least 300 s wide, wider than the ~100 s between samples
    short = atlas.matching_payload(str(directory), 6, now=now)["history"]
    assert short["step"] == 300 and len(short["series"]["Europe West"]) == 72


def test_matching_range_and_configuration(atlas, tmp_path, monkeypatch):
    monkeypatch.setattr(atlas, "ATLAS_MATCHING_DIR", "")
    atlas._matching_cache.clear()
    with pytest.raises(HTTPException) as e:
        atlas.atlas_matching(Response(), hours=24)
    assert e.value.status_code == 503
    for hours in (0, 169):
        with pytest.raises(HTTPException) as e:
            atlas.atlas_matching(Response(), hours=hours)
        assert e.value.status_code == 422

    # nothing recorded yet: an empty answer, not an error
    now = datetime.now(timezone.utc)
    _matching_dir(atlas, tmp_path, monkeypatch, now, [], latest=False)
    payload = atlas.atlas_matching(Response(), hours=6)
    assert payload["datacenters"] == [] and payload["updated"] is None and payload["history"]["series"] == {}


def _feed(atlas, call, *args, ip="203.0.113.7", key=None, bearer=None, **kw):
    return call(*args, _request(ip), x_atlas_key=key, authorization=bearer and f"Bearer {bearer}", **kw)


def test_feed_needs_a_live_key_and_stops_on_revoke(atlas):
    def changes(**kw):
        return _feed(atlas, lambda req, **h: atlas.atlas_feed_changes("eft", req, Response(), limit=50, **h), **kw)

    with pytest.raises(HTTPException) as e:
        changes()
    assert e.value.status_code == 401  # never a public fallback
    with pytest.raises(HTTPException) as e:
        _feed(atlas, lambda req, **h: atlas.atlas_feed_set("eft", "01d0002", req, **h))
    assert e.value.status_code == 401
    with pytest.raises(HTTPException) as e:
        changes(key="atlas-test-admin")  # the admin key doesn't open the feed
    assert e.value.status_code == 403

    created = _new_key(atlas, name="partner site")
    key = created["key"]
    assert [s["id"] for s in changes(key=key)["sets"]] == ["01d0002"]
    assert [s["id"] for s in changes(bearer=key)["sets"]] == ["01d0002"]
    # even a public set is never cacheable through the feed
    old = _feed(atlas, lambda req, **h: atlas.atlas_feed_set("eft", "01d0002", req, **h), bearer=key)
    assert old.headers["Cache-Control"] == "private, no-store"

    atlas.admin_revoke_atlas_key(created["id"])
    for call in (
        lambda: changes(ip="198.51.100.2", key=key),
        lambda: _feed(
            atlas, lambda req, **h: atlas.atlas_feed_set("eft", "01d0002", req, **h), ip="198.51.100.3", key=key
        ),
    ):
        with pytest.raises(HTTPException) as e:
            call()
        assert e.value.status_code == 403


def test_feed_pages_oldest_first_by_cursor(atlas):
    key = _new_key(atlas)["key"]

    def changes(**kw):
        return atlas.atlas_feed_changes("eft", _request(), Response(), x_atlas_key=key, authorization=None, **kw)

    first = changes(cursor=None, since=None, limit=1)
    assert [s["id"] for s in first["sets"]] == ["01d0002"] and not first["has_more"]
    assert first["sets"][0]["public_at"]
    # the fresh set is only announced, and the cursor stays put until it goes public
    assert [p["id"] for p in first["pending"]] == ["f00d001"] and "files" not in first["pending"][0]
    assert "less than 12 hours old" in first["message"]
    second = changes(cursor=first["cursor"], since=None, limit=1)
    assert second["sets"] == [] and second["cursor"] == first["cursor"] and not second["has_more"]
    assert [p["id"] for p in second["pending"]] == ["f00d001"]

    later = datetime.now(timezone.utc) + timedelta(hours=12)
    opened = atlas.feed_page(atlas._read_index(), first["cursor"], None, 50, now=later)
    assert [s["id"] for s in opened["sets"]] == ["f00d001"] and opened["pending"] == []
    assert "message" not in opened
    # nothing new: the cursor comes back unchanged so the caller can keep polling with it
    empty = atlas.feed_page(atlas._read_index(), opened["cursor"], None, 50, now=later)
    assert empty["sets"] == [] and empty["cursor"] == opened["cursor"]

    since = (datetime.now(timezone.utc) - timedelta(hours=5)).isoformat().replace("+00:00", "Z")
    assert [s["id"] for s in atlas.feed_page(atlas._read_index(), None, since, 50, now=later)["sets"]] == ["f00d001"]
    for bad in ({"cursor": "nope", "since": None}, {"cursor": None, "since": "yesterday"}):
        with pytest.raises(HTTPException) as e:
            changes(limit=50, **bad)
        assert e.value.status_code == 400
    with pytest.raises(HTTPException) as e:
        atlas.atlas_feed_changes("tarkov", _request(), Response(), x_atlas_key=key, authorization=None)
    assert e.value.status_code == 404


def test_feed_refuses_sets_that_are_not_public_yet(atlas, tmp_path):
    (tmp_path / "export" / "sets" / "f00d001").mkdir()
    (tmp_path / "export" / "sets" / "f00d001" / "0.json").write_text('{"big": true}', encoding="utf-8")
    key = _new_key(atlas)["key"]
    for call in (
        lambda: atlas.atlas_feed_set("eft", "f00d001", _request(), x_atlas_key=key, authorization=None),
        lambda: atlas.atlas_feed_set_value("eft", "f00d001", "0", _request(), x_atlas_key=key, authorization=None),
    ):
        with pytest.raises(HTTPException) as e:
            call()
        assert e.value.status_code == 425
        assert "view it in Atlas directly" in e.value.detail
        assert "YOU BEAR ALL LEGAL RESPONSIBILITY" in e.value.detail and "REVOKE YOUR ATLAS KEY" in e.value.detail
        assert 0 < int(e.value.headers["Retry-After"]) <= 11 * 3600 + 1
    # the page itself still opens it early for the same key
    assert json.loads(atlas.atlas_set("f00d001", _request(), x_atlas_key=key, x_admin_key=None).body)["id"] == "f00d001"
    with pytest.raises(HTTPException) as e:
        atlas.atlas_feed_set("eft", "0000000", _request(), x_atlas_key=key, authorization=None)
    assert e.value.status_code == 404


def test_an_early_key_pulls_sets_before_they_are_public(atlas, tmp_path):
    (tmp_path / "export" / "sets" / "f00d001").mkdir()
    (tmp_path / "export" / "sets" / "f00d001" / "0.json").write_text('{"big": true}', encoding="utf-8")
    made = atlas.admin_create_atlas_key(name="tarkov.dev", expires_days=None, scopes=["changes", "lookup", "early"])
    key = made["key"]
    assert made["scopes"] == ["changes", "lookup", "early"]
    page = atlas.atlas_feed_changes(
        "eft", _request(), Response(), cursor=None, since=None, limit=50, x_atlas_key=key, authorization=None
    )
    assert [s["id"] for s in page["sets"]] == ["01d0002", "f00d001"]
    assert page["pending"] == [] and "message" not in page
    assert (
        json.loads(atlas.atlas_feed_set("eft", "f00d001", _request(), x_atlas_key=key, authorization=None).body)["id"]
        == "f00d001"
    )
    value = atlas.atlas_feed_set_value("eft", "f00d001", "0", _request(), x_atlas_key=key, authorization=None)
    assert json.loads(value.body) == {"big": True}
    assert value.headers["Cache-Control"] == "private, no-store"


def test_early_is_only_ever_given_on_purpose(atlas):
    # a new key without named scopes, and a key from before scopes, both wait out the delay
    plain = _new_key(atlas)
    assert plain["scopes"] == ["changes", "lookup"]
    keys = json.loads(open(atlas.ATLAS_KEYS_FILE, encoding="utf-8").read())
    del keys["keys"][0]["scopes"]
    open(atlas.ATLAS_KEYS_FILE, "w", encoding="utf-8").write(json.dumps(keys))
    for key in (plain["key"], _new_key(atlas)["key"]):
        page = atlas.atlas_feed_changes(
            "eft", _request(), Response(), cursor=None, since=None, limit=50, x_atlas_key=key, authorization=None
        )
        assert [s["id"] for s in page["sets"]] == ["01d0002"]
        with pytest.raises(HTTPException) as e:
            atlas.atlas_feed_set("eft", "f00d001", _request(), x_atlas_key=key, authorization=None)
        assert e.value.status_code == 425
    # early without changes opens nothing, so it's refused rather than made
    with pytest.raises(HTTPException) as e:
        atlas.admin_create_atlas_key(name="x", expires_days=None, scopes=["lookup", "early"])
    assert e.value.status_code == 422


def test_feed_is_rate_limited_per_key(atlas, monkeypatch):
    monkeypatch.setattr(atlas, "FEED_RATE_LIMIT", 3)
    atlas._feed_hits.clear()
    key = _new_key(atlas)["key"]
    for _ in range(3):
        atlas.atlas_feed_set("eft", "01d0002", _request(), x_atlas_key=key, authorization=None)
    with pytest.raises(HTTPException) as e:
        atlas.atlas_feed_set("eft", "01d0002", _request(), x_atlas_key=key, authorization=None)
    assert e.value.status_code == 429 and int(e.value.headers["Retry-After"]) >= 1
    other = _new_key(atlas, name="other")["key"]
    atlas.atlas_feed_set("eft", "01d0002", _request(), x_atlas_key=other, authorization=None)


def test_docs_are_open_and_latest_leaves_out_the_text(atlas, tmp_path, monkeypatch):
    docs = {
        "rev": "rev1",
        "date": "2026-12-04",
        "changes": {"en": ["a"]},
        "html": {"en": "<p>hi</p>"},
        "previous": None,
    }
    monkeypatch.setattr(atlas, "ATLAS_DOCS_FILE", str(tmp_path / "docs.json"))
    with pytest.raises(HTTPException) as err:
        atlas.atlas_docs(Response())
    assert err.value.status_code == 503  # nothing written yet
    (tmp_path / "docs.json").write_text(json.dumps(docs), encoding="utf-8")
    assert atlas.atlas_docs(Response()) == docs
    assert set(atlas.atlas_docs(Response(), latest=True)) == {"rev", "date", "changes"}
