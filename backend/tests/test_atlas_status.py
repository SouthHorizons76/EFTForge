"""Atlas' status: the admin's announcements, the modes the lookup provider can't reach, the overall
state the header's light shows, and the status page's metrics."""

import json
import os
import time
from datetime import timedelta
from types import SimpleNamespace

import pytest
from fastapi import HTTPException, Response
from starlette.requests import Request

os.environ.setdefault("IP_HASH_SECRET", "atlas-status-test-secret")
os.environ.setdefault("ADMIN_API_KEY", "atlas-status-test-admin")


@pytest.fixture
def status(tmp_path, monkeypatch):
    from routers import atlas, atlas_lookup, atlas_status
    from services import atlas_health, lookup_guard, player_index

    monkeypatch.setattr(atlas_status, "ATLAS_ANNOUNCEMENTS_FILE", str(tmp_path / "atlas_announcements.json"))
    monkeypatch.setattr(atlas_health, "_DB_PATH", str(tmp_path / "atlas_health.sqlite3"))
    monkeypatch.setattr(atlas_health, "_schema_ready", False)
    # every mode open, so the general rules are tested on each; the closed ones have their own tests
    monkeypatch.setattr(atlas_health, "CLOSED_MODES", frozenset())
    monkeypatch.setattr(atlas_health, "MODES", atlas_health.ALL_MODES)
    monkeypatch.setattr(atlas_lookup, "ATLAS_LOOKUP_URL", "http://127.0.0.1:8765")
    monkeypatch.setattr(player_index, "_DB_PATH", str(tmp_path / "player_index.sqlite3"))
    monkeypatch.setattr(player_index, "_schema_ready", False)
    for name in ("ATLAS_EXPORT_DIR", "ATLAS_ARENA_EXPORT_DIR", "ATLAS_PVP_EXPORT_DIR", "ATLAS_PVE_EXPORT_DIR"):
        monkeypatch.setattr(atlas, name, "")
    monkeypatch.setattr(atlas, "ATLAS_MATCHING_DIR", "")
    atlas_status._details_cache.clear()
    lookup_guard.clear()
    yield atlas_status
    lookup_guard.clear()


def _request(if_none_match=None):
    headers = [(b"if-none-match", if_none_match.encode())] if if_none_match else []
    return Request({"type": "http", "method": "GET", "path": "/atlas/api/status", "headers": headers})


def _get(status, etag=None):
    res = status.atlas_status(_request(etag))
    return res, (json.loads(res.body) if res.status_code == 200 else None)


def _post(status, message, **kw):
    kw.setdefault("message_zh", None)
    kw.setdefault("level", "info")
    kw.setdefault("expires_in_hours", None)
    kw.setdefault("dismissible", True)
    return status.admin_create_atlas_announcement(message=message, **kw)


def _modes(body):
    return [o["mode"] for o in body["outages"]]


def test_empty_status_is_uncached_and_revalidates(status):
    res, body = _get(status)
    assert body["announcements"] == [] and body["outages"] == []
    assert body["overall"] == "operational"
    assert body["modes"] == {m: "operational" for m in ("pve", "pvp", "season", "arena")}
    assert res.headers["Cache-Control"] == "private, no-cache"
    etag = res.headers["ETag"]
    assert _get(status, etag)[0].status_code == 304
    # nginx's gzip sends our ETag back weak
    assert _get(status, "W/" + etag)[0].status_code == 304


def test_announcements_newest_first_with_their_level_and_chinese_text(status):
    first = _post(status, "Maintenance tonight", message_zh="今晚维护")
    second = _post(status, "Lookups are back", level="success", dismissible=False)
    _, body = _get(status)
    assert [a["id"] for a in body["announcements"]] == [second["id"], first["id"]]
    assert body["announcements"][1]["message_zh"] == "今晚维护"
    assert body["announcements"][0] == {**second, "message_zh": None}
    assert body["overall"] == "operational"
    # a red one turns the light orange
    _post(status, "Something is broken", level="error")
    assert _get(status)[1]["overall"] == "degraded"


def test_expired_announcements_drop_out_and_delete_works(status, monkeypatch):
    kept = _post(status, "stays")
    _post(status, "goes", expires_in_hours=1)
    later = status._now() + timedelta(hours=2)
    monkeypatch.setattr(status, "_now", lambda: later)
    assert [a["id"] for a in _get(status)[1]["announcements"]] == [kept["id"]]
    assert status.admin_delete_atlas_announcement(kept["id"]) == {"deleted": True, "id": kept["id"]}
    with pytest.raises(HTTPException) as e:
        status.admin_delete_atlas_announcement(kept["id"])
    assert e.value.status_code == 404
    # the admin list still has the expired one, marked inactive
    assert [a["is_active"] for a in status.admin_list_atlas_announcements()["announcements"]] == [False]


def test_a_new_announcement_changes_the_etag(status):
    etag = _get(status)[0].headers["ETag"]
    _post(status, "hello")
    assert _get(status, etag)[0].status_code == 200


def test_session_errors_mark_a_mode_down_until_the_game_answers(status):
    status.mode_answered("pve", 503, "session")
    status.mode_answered("arena", 503, "session")
    body = _get(status)[1]
    assert _modes(body) == ["pve", "arena"]
    assert body["overall"] == "down" and body["modes"]["pve"] == "down" and body["modes"]["pvp"] == "operational"
    since = body["outages"][0]["since"]
    # another one keeps the time it first went down
    status.mode_answered("pve", 503, "session")
    assert _get(status)[1]["outages"][0]["since"] == since
    # answers that don't prove the game is reachable leave it down
    for code in ("busy", "backend", "unreachable", "lookup"):
        status.mode_answered("pve", 502, code)
    assert _modes(_get(status)[1]) == ["pve", "arena"]
    # one the game itself answered brings it back
    status.mode_answered("pve", 404, "not_found")
    status.mode_answered("arena", 200, None)
    assert _get(status)[1]["outages"] == []


def test_refusals_degrade_a_mode_past_the_rule(status):
    for _ in range(10):
        status.mode_answered("pvp", 200, None, 800)
    for _ in range(2):
        status.mode_answered("pvp", 502, "backend")
    assert _get(status)[1]["modes"]["pvp"] == "operational"  # a stray one or two is noise
    status.mode_answered("pvp", 502, "backend")
    body = _get(status)[1]
    assert body["modes"]["pvp"] == "degraded" and body["overall"] == "degraded"


def test_refusals_must_be_a_real_share_of_the_answers(status):
    for _ in range(40):
        status.mode_answered("arena", 200, None, 800)
    for _ in range(4):
        status.mode_answered("arena", 502, "backend")
    assert _get(status)[1]["modes"]["arena"] == "operational"  # 4 of 44: under 20%


def test_unreachable_and_other_failures_have_their_own_minimum(status):
    for _ in range(2):
        status.mode_answered("pve", 502, "unreachable")
        status.mode_answered("season", 500, "lookup")
    states = _get(status)[1]["modes"]
    assert states["pve"] == "operational" and states["season"] == "operational"
    status.mode_answered("pve", 502, "unreachable")
    status.mode_answered("season", 500, "lookup")
    states = _get(status)[1]["modes"]
    assert states["pve"] == "degraded" and states["season"] == "degraded"


def test_rate_limits_never_change_the_state_but_are_shown(status):
    # however many: the provider pacing itself (429) and askers over their allowance are normal
    for _ in range(50):
        status.mode_answered("season", 429, "busy")
    for code in ("not_found", "bad_account"):
        for _ in range(5):
            status.mode_answered("season", 404, code)
    assert _get(status)[1]["modes"]["season"] == "operational"
    # and a refusal or two among them is still noise, not a share of the 429s
    status.mode_answered("season", 200, None)
    for _ in range(2):
        status.mode_answered("season", 502, "backend")
    assert _get(status)[1]["modes"]["season"] == "operational"
    season = next(m for m in status.details_payload()["modes"] if m["mode"] == "season")
    assert season["recent"]["limited"] == 50 and season["recent"]["refused"] == 2
    kinds = {e["code"]: e["kind"] for e in season["errors_24h"]}
    assert kinds == {"busy": "limited", "backend": "refused"}
    assert sum(season["hourly"]["limited"]) == 50 and sum(season["hourly"]["errors"]) == 2
    assert season["days"][-1]["limited"] == 50 and season["days"][-1]["errors"] == 2


def test_any_429_from_the_provider_counts_as_busy(status, monkeypatch):
    from routers import atlas_lookup

    monkeypatch.setattr(atlas_lookup, "fetch_upstream", lambda path, params: (429, {"error": "whatever"}))
    with pytest.raises(HTTPException) as e:
        atlas_lookup.atlas_lookup_search(_req(), Response(), "target_q", mode="pve")
    assert e.value.detail == {"error": "busy"}
    pve = next(m for m in status.details_payload()["modes"] if m["mode"] == "pve")
    assert pve["provider_24h"] == {"busy": 1} and pve["state"] == "operational"


def test_admin_clears_an_outage_by_hand(status):
    from services import atlas_health

    atlas_health.mark_down("season")
    assert status.admin_clear_atlas_outage("season") == {"cleared": True, "mode": "season"}
    with pytest.raises(HTTPException) as e:
        status.admin_clear_atlas_outage("season")
    assert e.value.status_code == 404
    with pytest.raises(HTTPException) as e:
        status.admin_clear_atlas_outage("../x")
    assert e.value.status_code == 422
    atlas_health.mark_down("../x")  # an unknown mode is never recorded
    assert _get(status)[1]["outages"] == []


def test_without_lookups_the_modes_are_unavailable(status, monkeypatch):
    from routers import atlas_lookup

    monkeypatch.setattr(atlas_lookup, "ATLAS_LOOKUP_URL", "")
    body = _get(status)[1]
    assert set(body["modes"].values()) == {"unavailable"} and body["overall"] == "operational"
    details = status.details_payload()
    assert details["lookups"] is False and details["modes"] == []


def _req(ip="203.0.113.9"):
    return SimpleNamespace(client=SimpleNamespace(host=ip), headers={})


def test_lookups_feed_the_outage_state_and_served_counts(status, monkeypatch):
    from routers import atlas_lookup

    monkeypatch.setattr(atlas_lookup, "fetch_upstream", lambda path, params: (503, {"error": "session"}))
    with pytest.raises(HTTPException):
        atlas_lookup.atlas_lookup_search(_req(), Response(), "target_x", mode="pvp")
    assert _modes(_get(status)[1]) == ["pvp"]
    found = {"nickname": "target_y", "players": [{"accountId": "1000002", "nickname": "Target_Y"}]}
    monkeypatch.setattr(atlas_lookup, "fetch_upstream", lambda path, params: (200, found))
    atlas_lookup.atlas_lookup_search(_req(), Response(), "target_y", mode="pvp")
    assert _get(status)[1]["outages"] == []
    # the same search again is the cache's; the player it found is now in the index
    atlas_lookup.atlas_lookup_search(_req(), Response(), "target_y", mode="pvp", live=True)
    atlas_lookup.atlas_lookup_search(_req(), Response(), "Target_Y", mode="pvp")
    # a provider code the page doesn't know is counted as "lookup", never by its own name
    monkeypatch.setattr(atlas_lookup, "fetch_upstream", lambda path, params: (500, {"error": "secret_thing"}))
    with pytest.raises(HTTPException):
        atlas_lookup.atlas_lookup_search(_req(), Response(), "target_z", mode="pvp")

    pvp = next(m for m in status.details_payload()["modes"] if m["mode"] == "pvp")
    assert pvp["served_24h"] == {"session": 1, "live": 1, "cached": 1, "index": 1, "lookup": 1}
    assert pvp["provider_24h"] == {"session": 1, "ok": 1, "lookup": 1}
    assert {e["code"]: e["count"] for e in pvp["errors_24h"]} == {"session": 1, "lookup": 1}
    assert pvp["latency_ms"]["p50"] is not None
    assert sum(pvp["hourly"]["served"]) == 5 and sum(pvp["hourly"]["cached"]) == 2
    assert pvp["state"] == "operational" and pvp["down_since"] is None
    assert pvp["days"][-1]["answers"] == 3 and pvp["days"][-1]["served"] == 5


def test_uptime_and_incidents(status, monkeypatch):
    from services import atlas_health

    now = time.time()
    # tracking began 10 hours ago; season was down for one of them, two hours ago
    con = atlas_health._connect()
    con.execute("UPDATE meta SET value = ? WHERE key = 'started'", (str(now - 10 * 3600),))
    con.execute(
        "INSERT INTO incidents (mode, started, ended) VALUES ('season', ?, ?)", (now - 3 * 3600, now - 2 * 3600)
    )
    con.close()
    report = status.details_payload()
    season = next(m for m in report["modes"] if m["mode"] == "season")
    assert season["uptime"]["h24"] == pytest.approx(90.0, abs=0.01)
    assert season["uptime"]["d30"] == pytest.approx(90.0, abs=0.01)
    pve = next(m for m in report["modes"] if m["mode"] == "pve")
    assert pve["uptime"]["h24"] == 100.0
    assert [i["mode"] for i in report["incidents"]] == ["season"] and report["incidents"][0]["ended"]
    # bars from before tracking began are empty; the last one holds the downtime
    assert season["days"][0] is None and season["days"][-1]["downtime"] == pytest.approx(3600, abs=2)


def test_details_include_matching_freshness_and_trackers(status, tmp_path, monkeypatch):
    from routers import atlas

    matching = tmp_path / "matching"
    matching.mkdir()
    (matching / "latest.json").write_text(
        json.dumps({"time": int(time.time()) - 3600, "dataCenters": [{"dataCenter": "A", "region": "EUR"}]})
    )
    monkeypatch.setattr(atlas, "ATLAS_MATCHING_DIR", str(matching))
    export = tmp_path / "export"
    export.mkdir()
    (export / "index.json").write_text(
        json.dumps(
            {
                "sets": [
                    {"id": "a", "detected": "2026-11-01T00:00:00+00:00"},
                    {"id": "b", "detected": "2026-11-20T00:00:00+00:00"},
                ]
            }
        )
    )
    monkeypatch.setattr(atlas, "ATLAS_EXPORT_DIR", str(export))
    details = status.details_payload()
    assert details["matching"]["state"] == "degraded" and details["matching"]["datacenters"] == 1
    assert details["overall"] == "degraded"
    assert details["trackers"] == [{"mode": "season", "sets": 2, "latest": "2026-11-20T00:00:00+00:00"}]
    res = Response()
    status.atlas_status_details(res)
    assert res.headers["Cache-Control"] == "public, max-age=30"


def test_a_closed_mode_is_left_out_and_its_outage_ended(status, monkeypatch):
    from services import atlas_health

    atlas_health.mark_down("season")
    monkeypatch.setattr(atlas_health, "CLOSED_MODES", frozenset({"season"}))
    monkeypatch.setattr(atlas_health, "MODES", ("pve", "pvp", "arena"))
    monkeypatch.setattr(atlas_health, "_schema_ready", False)  # the next connection ends its outage
    status.mode_answered("season", 503, "session")
    body = _get(status)[1]
    assert "season" not in body["modes"] and body["outages"] == [] and body["overall"] == "operational"
    details = status.details_payload()
    assert [m["mode"] for m in details["modes"]] == ["pve", "pvp", "arena"]
    assert details["closed"] == ["season"]
    assert details["incidents"] == []
    con = atlas_health._connect()
    assert con.execute("SELECT COUNT(*) FROM incidents WHERE ended IS NULL").fetchone()[0] == 0
    con.close()
