"""Atlas' player stats history: what each looked up profile said, cut to its numbers, kept once a
day per account and only when it changed, with a season's profiles kept under their season."""

import os
import sqlite3

import pytest

DAY = 86400.0


@pytest.fixture
def stats(monkeypatch, tmp_path):
    os.environ.setdefault("IP_HASH_SECRET", "atlas-test-secret")
    os.environ.setdefault("ADMIN_API_KEY", "atlas-test-admin")
    from services import player_stats

    monkeypatch.setattr(player_stats, "_DB_PATH", str(tmp_path / "player_stats.sqlite3"))
    monkeypatch.setattr(player_stats, "_schema_ready", False)
    monkeypatch.setattr(player_stats, "RECORD_MODES", frozenset({"pvp", "pve", "season"}))
    monkeypatch.setattr(player_stats, "SEASON", "")
    monkeypatch.setattr(player_stats, "_labelled", {})
    player_stats.clear_cache()
    return player_stats


def _profile(kills=10, level=30, slots=None):
    return {
        "nickname": "Someone",
        "side": "Usec",
        "level": level,
        "experience": 1234567,
        "prestigeLevel": 1,
        "league": {"rank": 7, "max": 9, "name": {"en": "Veteran"}},
        "stats": {
            "pmc": {
                "time": 3600,
                "counters": [
                    [["Sessions", "Pmc"], 20],
                    [["ExitStatus", "Survived", "Pmc"], 8],
                    [["KilledPmc"], kills],
                    [["Kills"], kills + 40],
                    [["Deaths"], 12],
                ],
            },
            "scav": {"time": 3600, "counters": [[["Sessions", "Scav"], 5]]},
        },
        "skills": {
            "common": [{"id": "Covert", "name": {"en": "Covert"}, "progress": 1250, "lastAccess": 1}],
            "mastering": [{"id": "M4", "progress": 900, "kills": 33, "templates": ["a"]}],
        },
        "achievements": {
            "count": 1,
            "done": [{"id": "ach1", "at": 1700000000, "rarity": "Rare", "en": {"name": "First", "description": "d"}}],
        },
        "slots": (
            slots
            if slots is not None
            else [
                {
                    "slot": "FirstPrimaryWeapon",
                    "tpl": "gun",
                    "children": [{"tpl": "scope", "children": [{"tpl": "mount"}]}],
                }
            ]
        ),
        "favorites": [{"tpl": "fav"}],
    }


def _rows(stats, table):
    con = sqlite3.connect(stats._DB_PATH)
    try:
        return con.execute(
            f"SELECT * FROM {table} ORDER BY day" if table == "snapshots" else f"SELECT * FROM {table}"
        ).fetchall()
    finally:
        con.close()


def test_a_profile_is_cut_to_its_numbers(stats):
    data = stats.extract(_profile())
    assert data["pmc"]["c"]["ExitStatus|Survived|Pmc"] == 8
    assert data["skills"] == {"Covert": 1250}
    assert data["mastering"] == {"M4": [900, 33]}
    assert data["achievements"] == {"ach1": 1700000000}
    assert data["league"] == [7, 9]
    assert data["weapons"] == {"FirstPrimaryWeapon": ["mount", "scope"]}
    assert "nickname" not in data and "en" not in str(data["achievements"])


def test_headline_reads_counters_like_the_players_page(stats):
    head = stats.headline(stats.extract(_profile(kills=25)))
    assert head["raids"] == 20 and head["survived"] == 8
    assert head["pmc_kills"] == 25 and head["kills"] == 65 and head["deaths"] == 12
    assert head["level"] == 30 and head["achievements"] == 1 and head["time"] == 3600


def test_one_snapshot_a_day_the_latest_winning(stats):
    stats.record("pvp", "123", _profile(kills=10), now=100 * DAY)
    stats.record("pvp", "123", _profile(kills=11), now=100 * DAY + 60)
    snaps = _rows(stats, "snapshots")
    assert len(snaps) == 1
    assert stats.unpack(snaps[0][-1])["pmc"]["c"]["KilledPmc"] == 11
    latest = _rows(stats, "latest")
    assert len(latest) == 1


def test_a_day_with_nothing_new_adds_no_snapshot(stats):
    stats.record("pvp", "123", _profile(kills=10), now=100 * DAY)
    # only the gear changed: not a new snapshot, though latest has the new gear
    stats.record("pvp", "123", _profile(kills=10, slots=[]), now=101 * DAY)
    assert [r[3] for r in _rows(stats, "snapshots")] == [100]
    assert stats.unpack(_rows(stats, "latest")[0][-1])["gear"] == {}
    stats.record("pvp", "123", _profile(kills=12), now=102 * DAY)
    assert [r[3] for r in _rows(stats, "snapshots")] == [100, 102]


def test_a_day_that_went_back_to_the_last_snapshot_is_dropped(stats):
    stats.record("pvp", "123", _profile(kills=10), now=100 * DAY)
    stats.record("pvp", "123", _profile(kills=11), now=101 * DAY)
    # a later lookup the same day matching the day before (a stale answer, say) leaves no row
    stats.record("pvp", "123", _profile(kills=10), now=101 * DAY + 60)
    assert [r[3] for r in _rows(stats, "snapshots")] == [100]


def test_season_lookups_need_a_season(stats, monkeypatch):
    stats.record("season", "123", _profile(), now=100 * DAY)
    assert not os.path.exists(stats._DB_PATH) or _rows(stats, "latest") == []
    monkeypatch.setattr(stats, "SEASON", "2027-s2")
    stats.record("season", "123", _profile(), now=100 * DAY)
    assert [(r[0], r[1]) for r in _rows(stats, "latest")] == [("season", "2027-s2")]


def test_modes_not_kept_and_bad_input_are_ignored(stats):
    stats.record("arena", "123", _profile(), now=100 * DAY)
    stats.record("pvp", "not-digits", _profile(), now=100 * DAY)
    stats.record("pvp", "123", "not a dict", now=100 * DAY)
    assert not os.path.exists(stats._DB_PATH) or _rows(stats, "latest") == []


def test_a_broken_store_never_fails_the_lookup(stats, monkeypatch, tmp_path):
    monkeypatch.setattr(stats, "_DB_PATH", str(tmp_path / "missing" / "dir" / "player_stats.sqlite3"))
    stats.record("pvp", "123", _profile(), now=100 * DAY)


def _player(stats, account, kills, raids=200, deaths=10, level=30, prestige=0, now=100 * DAY, mode="pvp", **extra):
    body = _profile(kills=kills, level=level)
    counters = body["stats"]["pmc"]["counters"]
    counters[0][1] = raids
    counters[4][1] = deaths
    body["prestigeLevel"] = prestige
    body.update(extra)
    stats.record(mode, account, body, now=now)


def test_a_board_ranks_highest_first_and_ties_share_a_rank(stats):
    stats.clear_cache()
    _player(stats, "1", kills=50)
    _player(stats, "2", kills=80)
    _player(stats, "3", kills=50)
    _player(stats, "4", kills=0)
    board = stats.leaderboard("pvp", "", "pmc_kills", now=100 * DAY + 10)
    assert [(r["rank"], r["accountId"], r["value"]) for r in board["rows"]] == [
        (1, "2", 80),
        (2, "1", 50),
        (2, "3", 50),
    ]
    assert board["total"] == 3


def test_ratio_boards_need_enough_raids(stats):
    stats.clear_cache()
    _player(stats, "1", kills=500, raids=10, deaths=1)
    _player(stats, "2", kills=300, raids=300, deaths=100)
    board = stats.leaderboard("pvp", "", "kd", now=100 * DAY + 10)
    assert [r["accountId"] for r in board["rows"]] == ["2"] and board["rows"][0]["value"] == 3.0
    assert [r["accountId"] for r in stats.leaderboard("pvp", "", "kd", min_raids=0, now=100 * DAY + 10)["rows"]] == [
        "1",
        "2",
    ]


def test_the_level_board_puts_prestige_first(stats):
    stats.clear_cache()
    _player(stats, "1", kills=1, level=70, prestige=0)
    _player(stats, "2", kills=1, level=20, prestige=2)
    assert [r["accountId"] for r in stats.leaderboard("pvp", "", "level", now=100 * DAY + 10)["rows"]] == ["2", "1"]


def test_movement_counts_among_players_on_the_board_both_times(stats):
    stats.clear_cache()
    _player(stats, "1", kills=100, now=80 * DAY)
    _player(stats, "2", kills=50, now=80 * DAY)
    _player(stats, "2", kills=150, now=100 * DAY)
    _player(stats, "3", kills=500, now=100 * DAY)
    rows = {r["accountId"]: r for r in stats.leaderboard("pvp", "", "pmc_kills", now=100 * DAY + 10)["rows"]}
    assert rows["2"]["change"] == 1 and rows["1"]["change"] == -1
    assert rows["3"]["change"] is None


def test_days_keeps_only_players_looked_up_lately(stats):
    stats.clear_cache()
    _player(stats, "1", kills=100, now=10 * DAY)
    _player(stats, "2", kills=50, now=100 * DAY)
    rows = stats.leaderboard("pvp", "", "pmc_kills", days=30, now=100 * DAY + 10)["rows"]
    assert [r["accountId"] for r in rows] == ["2"]


def test_trends_sum_up_everyone_seen_in_the_window(stats):
    for i in range(12):
        _player(
            stats, str(i), kills=i, now=100 * DAY, achievements={"done": [{"id": "ach1", "at": 1}]} if i < 3 else {}
        )
    _player(stats, "99", kills=1000, now=10 * DAY)  # too long ago to count
    assert stats.aggregate("pvp", "", now=100 * DAY + 60) == 12
    series = stats.trend("pmc_kills", [("pvp", "")], days=30, now=100 * DAY + 60)
    (point,) = series[0]["points"]
    # a player with no kills is one of the numbers too
    assert point["day"] == 100 and point["n"] == 12 and point["players"] == 12
    assert point["p50"] == 5.5 and point["kind"] == "v"
    (share,) = stats.trend("ach:ach1", [("pvp", "")], days=30, now=100 * DAY + 60)[0]["points"]
    assert share["kind"] == "s" and share["n"] == 3 and share["mean"] == 3 / 12
    skill = stats.trend("skill:Covert", [("pvp", "")], days=30, now=100 * DAY + 60)[0]["points"][0]
    assert skill["p50"] == 12.5
    # a later run the same day replaces the day's rows
    assert stats.aggregate("pvp", "", now=100 * DAY + 120) == 12
    assert len(stats.trend("pmc_kills", [("pvp", "")], days=30, now=100 * DAY + 120)[0]["points"]) == 1


def test_the_catalog_names_what_it_can(stats):
    for i in range(12):
        _player(stats, str(i), kills=i + 1, now=100 * DAY)
    stats.aggregate("pvp", "", now=100 * DAY + 60)
    found = {m["id"]: m for m in stats.catalog([("pvp", "")])}
    assert found["skill:Covert"]["en"] == "Covert"
    assert found["mastering:M4"]["extra"] == {"tpl": "a"}
    assert found["pmc:KilledPmc"]["kind"] == "v"
    assert found["gear:FirstPrimaryWeapon:gun"]["kind"] == "s"


def test_only_one_worker_claims_a_run(stats):
    stats.record("pvp", "1", _profile(), now=100 * DAY)
    assert stats._claim("aggregate", 1000, 100 * DAY)
    assert not stats._claim("aggregate", 1000, 100 * DAY + 10)
    assert stats._claim("aggregate", 1000, 100 * DAY + 2000)


def test_routes(stats, monkeypatch, tmp_path):
    from fastapi import Response

    from routers import atlas_stats
    from services import player_index

    monkeypatch.setattr(player_index, "_DB_PATH", str(tmp_path / "player_index.sqlite3"))
    monkeypatch.setattr(player_index, "_schema_ready", False)
    player_index.record("pvp", [("7", "Someone")])
    stats.clear_cache()
    _player(stats, "7", kills=5, now=__import__("time").time())
    board = atlas_stats.stats_leaderboard(
        Response(), mode="pvp", board="pmc_kills", period=None, page=1, min_raids=None, days=0
    )
    assert board["rows"][0]["nickname"] == "Someone" and board["period"] == ""
    with pytest.raises(Exception):
        atlas_stats.stats_leaderboard(
            Response(), mode="arena", board="pmc_kills", period=None, page=1, min_raids=None, days=0
        )
    with pytest.raises(Exception):
        atlas_stats._series("pvp,pve,season,pvp:a,pve:b")
    assert atlas_stats._series("pvp,season:2027-s1,pvp") == [("pvp", ""), ("season", "2027-s1")]
    periods = atlas_stats.stats_periods(Response())
    assert periods["periods"][0]["mode"] == "pvp" and periods["periods"][0]["players"] == 1


def test_the_stats_button_is_hidden_until_the_admin_shows_it(stats, monkeypatch, tmp_path):
    from fastapi import Response

    from routers import atlas_stats
    from routers.shared import require_admin

    monkeypatch.setattr(atlas_stats, "STATS_ENTRY_FILE", str(tmp_path / "runtime" / "atlas_stats_shown"))
    response = Response()
    assert atlas_stats.stats_entry(response) == {"shown": False}
    assert response.headers["Cache-Control"] == "no-store"
    assert atlas_stats.admin_set_stats_entry(shown=True) == {"shown": True}
    assert atlas_stats.stats_entry(Response()) == {"shown": True}
    assert atlas_stats.admin_get_stats_entry() == {"shown": True}
    assert atlas_stats.admin_set_stats_entry(shown=False) == {"shown": False}
    assert atlas_stats.admin_set_stats_entry(shown=False) == {"shown": False}
    assert atlas_stats.stats_entry(Response()) == {"shown": False}
    # hidden, the page's data still answers anyone
    assert "periods" in atlas_stats.stats_periods(Response())
    gated = {
        (route.path, method)
        for route in atlas_stats.router.routes
        for method in route.methods
        if any(dep.call is require_admin for dep in route.dependant.dependencies)
    }
    assert gated == {("/admin/atlas/stats-entry", "GET"), ("/admin/atlas/stats-entry", "POST")}
