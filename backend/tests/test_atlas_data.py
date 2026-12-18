"""Atlas' data manager: records cut from made-up game files, merged across modes, search, names and access."""

import copy
import json
import os
from types import SimpleNamespace

import pytest
from fastapi import HTTPException, Response

ITEM = "5a0000000000000000000001"
PARENT = "5a0000000000000000000002"
MOD = "5a0000000000000000000003"
PVE_ONLY = "5a0000000000000000000004"


def _write(root, mode, endpoint, data):
    path = root / mode / (endpoint + ".json")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"err": 0, "errmsg": None, "data": data}), encoding="utf-8")


@pytest.fixture
def data(tmp_path, monkeypatch):
    os.environ.setdefault("IP_HASH_SECRET", "atlas-test-secret")
    os.environ.setdefault("ADMIN_API_KEY", "atlas-test-admin")
    from routers import atlas, atlas_data, shared

    root = tmp_path / "data"
    items = {
        ITEM: {
            "_id": ITEM,
            "_name": "test_rifle",
            "_parent": PARENT,
            "_props": {"Weight": 3, "Slots": [{"_name": "mod_x", "_props": {"filters": [{"Filter": [MOD]}]}}]},
        },
        PARENT: {"_id": PARENT, "_name": "Weapon", "_parent": "", "_props": {}},
        MOD: {"_id": MOD, "_name": "test_mod", "_parent": PARENT, "_props": {}},
    }
    presets = {f"5b{i:022d}": {"_id": f"5b{i:022d}", "_items": [{"_tpl": ITEM}] * 80} for i in range(30)}
    locale = {f"{ITEM} Name": "Test Rifle", f"{ITEM} Description": "Shoots.", f"{MOD} Name": "Test Mod"}
    for mode in ("pvp", "season", "pve"):
        mode_items = copy.deepcopy(items)
        if mode == "pve":
            mode_items[ITEM]["_props"]["Weight"] = 2.5
            mode_items[PVE_ONLY] = {"_id": PVE_ONLY, "_name": "pve_thing", "_parent": PARENT, "_props": {}}
        _write(root, mode, "client/items", mode_items)
        _write(root, mode, "client/locale/en", locale)
        _write(root, mode, "client/locale/ch", {f"{ITEM} Name": "测试步枪"})
        _write(root, mode, "client/globals", {"config": {"version": "1"}, "ItemPresets": presets})

    monkeypatch.setattr(atlas_data, "ATLAS_DATA_DIR", str(root))
    monkeypatch.setattr(atlas_data, "INDEX_FILE", str(tmp_path / "index.sqlite3"))
    monkeypatch.setattr(atlas_data, "_checked", {})
    monkeypatch.setattr(atlas, "ATLAS_KEYS_FILE", str(tmp_path / "keys.json"))
    monkeypatch.setattr(shared, "ADMIN_API_KEY", "atlas-test-admin")
    atlas._failures.clear()
    shared._admin_failures.clear()
    return SimpleNamespace(mod=atlas_data, atlas=atlas)


def _request():
    return SimpleNamespace(client=SimpleNamespace(host="203.0.113.9"), headers={})


ADMIN = {"x_admin_key": "atlas-test-admin"}


def _records(data, **kw):
    args = {"file": "client/items", "q": "", "only": "", "page": 1, **kw}
    return data.mod.data_records("eft", _request(), Response(), **args, **ADMIN)


def _record(data, key, mode=""):
    return data.mod.data_record(
        "eft", _request(), Response(), file="client/items", key=key, mode=mode, path="", **ADMIN
    )


def test_only_supporters_and_the_admin_get_in(data):
    with pytest.raises(HTTPException) as e:
        data.mod.data_files("eft", _request(), Response(), x_admin_key=None)
    assert e.value.status_code == 401 and e.value.detail["error"] == "supporter_key"
    # an Atlas key, whatever it opens elsewhere, isn't a way in: no route even reads one
    import inspect

    for route in (data.mod.data_files, data.mod.data_records, data.mod.data_record, data.mod.data_lookup):
        assert "x_atlas_key" not in inspect.signature(route).parameters
    with pytest.raises(HTTPException) as e:
        data.mod.data_files("eft", _request(), Response(), x_admin_key="wrong")
    assert e.value.status_code == 403
    response = Response()
    files = data.mod.data_files("eft", _request(), response, **ADMIN)
    assert {f["file"] for f in files["files"]} == {
        "client/items",
        "client/locale/en",
        "client/locale/ch",
        "client/globals",
    }
    assert response.headers["Cache-Control"] == "private, no-store"


def test_the_three_modes_are_one_game_with_their_differences_counted(data):
    files = {f["file"]: f for f in data.mod.data_files("eft", _request(), Response(), **ADMIN)["files"]}
    items = files["client/items"]
    assert items["records"] == 4 and items["differing"] == 1 and items["partial"] == 1
    assert items["modes"] == ["pvp", "season", "pve"]
    assert files["client/globals"]["differing"] == 0
    assert [r["key"] for r in _records(data, only="differs")["rows"]] == [ITEM]
    only_pve = _records(data, only="partial")["rows"]
    assert [(r["key"], r["modes"]) for r in only_pve] == [(PVE_ONLY, ["pve"])]


def test_a_record_shows_the_mode_asked_for_and_how_its_variants_differ(data):
    pvp = _record(data, ITEM, "pvp")
    assert pvp["value"]["_props"]["Weight"] == 3 and pvp["differs"]
    assert [v["modes"] for v in pvp["variants"]] == [["pvp", "season"], ["pve"]]
    assert pvp["diffs"] == [
        {
            "path": ["_props", "Weight"],
            "values": [{"modes": ["pvp", "season"], "value": 3}, {"modes": ["pve"], "value": 2.5}],
        }
    ]
    pve = _record(data, ITEM, "pve")
    assert pve["value"]["_props"]["Weight"] == 2.5 and pve["shown"] == 1
    # a record the mode doesn't have shows the one mode that has it
    assert _record(data, PVE_ONLY, "pvp")["modes"] == ["pve"]


def test_big_sections_are_cut_into_records_of_their_own(data):
    page = _records(data, file="client/globals")
    keys = [r["key"] for r in page["rows"]]
    assert "config" in keys and "ItemPresets/5b0000000000000000000000" in keys and page["total"] == 31


def test_search_finds_names_in_either_language_and_part_of_an_id(data):
    for q in ("Test Rifle", "测试步枪", ITEM[-8:], "Ri"):
        page = _records(data, q=q)
        assert page["rows"] and page["rows"][0]["key"] == ITEM, q


def test_a_record_comes_with_names_and_locale(data):
    r = _record(data, ITEM)
    assert r["name"] == "Test Rifle" and r["name_ch"] == "测试步枪"
    art = f"https://assets.tarkov.dev/{MOD}-icon.webp"
    assert r["names"][MOD] == {"en": "Test Mod", "ch": "", "file": "client/items", "art": art}
    assert r["locale"]["en"]["Description"] == "Shoots."


def test_lookup_finds_where_an_id_is_a_record(data):
    found = data.mod.data_lookup("eft", _request(), Response(), ids=[MOD, "5b0000000000000000000003"], **ADMIN)
    assert [h["file"] for h in found["found"][MOD]] == ["client/items"]
    assert [h["key"] for h in found["found"]["5b0000000000000000000003"]] == ["ItemPresets/5b0000000000000000000003"]


def test_variants_diff_down_to_what_changed(data):
    diffs = data.mod.diff_variants([(["pvp"], {"a": [1, 2], "b": {"c": 1}}), (["pve"], {"a": [1, 3], "d": 4})])
    assert [d["path"] for d in diffs] == [["a", "1"], ["b"], ["d"]]
    assert diffs[1]["values"][1] == {"modes": ["pve"], "missing": True}


def test_a_record_too_big_to_send_goes_out_as_an_outline(data):
    value = {"small": 1, "big": list(range(5000))}
    out = data.mod.outline(value, cap=2000)
    assert out["small"] == 1 and out["big"]["$atlas_more"] > 2000 and out["big"]["count"] == 5000
    assert data.mod.walk(value, ["big", "3"]) == 3


def test_a_data_repo_layout_is_read_too(data, tmp_path, monkeypatch):
    root = tmp_path / "repo"
    path = root / "arena" / "client" / "items" / "response.json"
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps({"err": 0, "data": {ITEM: {"_id": ITEM, "_name": "arena_rifle"}}}), encoding="utf-8")
    # a repo's own files beside the responses aren't endpoints
    (root / "arena" / "metadata").mkdir()
    (root / "arena" / "metadata" / "notes.json").write_text("{}", encoding="utf-8")
    # and the traders' buy prices are left out on purpose
    prices = root / "arena" / "client" / "items" / "prices" / PARENT / "response.json"
    prices.parent.mkdir(parents=True)
    prices.write_text(json.dumps({"err": 0, "data": {"prices": {}}}), encoding="utf-8")
    monkeypatch.setattr(data.mod, "ATLAS_DATA_DIR", str(root))
    files = data.mod.data_files("arena", _request(), Response(), **ADMIN)["files"]
    assert [(f["file"], f["records"]) for f in files] == [("client/items", 1)]


def test_names_and_pictures_follow_the_change_trackers_rules(data, tmp_path, monkeypatch):
    from services import atlas_data_names as naming

    names = naming.locale_names({"en": {f"{ITEM} name": "Lower", f"{ITEM} Nickname": "Nick", f"{MOD}": "Bare"}})
    assert names == {ITEM: {"en": "Lower"}, MOD: {"en": "Bare"}}
    # an id no locale names is named by what it is: a preset by its root item and own name
    preset = {"_parent": "root", "_items": [{"_id": "root", "_tpl": ITEM}], "_name": "Default"}
    assert naming.element_name(preset, lambda lang, i: "Rifle" if i == ITEM else None, lambda *_: None) == {
        "en": "Rifle (Default)",
        "ch": "Rifle (Default)",
    }
    # list entries by what they call themselves, two alike numbered
    entries = naming.list_entries({"exits": [{"Name": "Gate"}, {"Name": "Gate"}, {"Role": "pmcBEAR"}]})
    labels = naming.entry_labels(entries, lambda lang, key: None)
    assert labels == {
        "exits/0": {"en": "Gate #1", "ch": "Gate #1"},
        "exits/1": {"en": "Gate #2", "ch": "Gate #2"},
        "exits/2": {"en": "BEAR", "ch": "BEAR"},
    }
    # pictures only for the file's own entries
    achievements = [("elements", [{"id": ITEM, "conditions": [{"id": MOD}]}])]
    assert naming.art_for("client/achievement/list", achievements, arena=False) == {
        ITEM: f"https://assets.tarkov.dev/achievement-{ITEM}-icon.webp"
    }


def test_a_file_that_only_wraps_its_entries_lists_the_entries():
    from routers import atlas_data
    from services import atlas_data_names as naming

    shape, records = atlas_data.split_records({"elements": [{"id": ITEM}, {"id": MOD}]})
    assert shape == "map" and [k for k, _v in records] == [f"elements/{ITEM}", f"elements/{MOD}"]
    # a section holding more than entries stays one record
    _shape, records = atlas_data.split_records({"elements": [{"id": ITEM}], "count": 2})
    assert [k for k, _v in records] == ["elements", "count"]
    # prestige levels are numbered in the order they come
    shape, records = atlas_data.split_records({"elements": [{"id": ITEM}, {"id": MOD}]})
    assert naming.art_for("client/prestige/list", records, arena=False) == {
        ITEM: "https://assets.tarkov.dev/prestige-1-icon.webp",
        MOD: "https://assets.tarkov.dev/prestige-2-icon.webp",
    }


def test_a_file_one_mode_alone_has_isnt_missing_from_the_others(data, tmp_path):
    # the bots' generation data is only fetched in one mode: its records aren't "only in PvE"
    _write(tmp_path / "data", "pve", "client/game/bot/generate", [{"_id": ITEM}, {"_id": MOD}])
    files = {f["file"]: f for f in data.mod.data_files("eft", _request(), Response(), **ADMIN)["files"]}
    assert files["client/game/bot/generate"]["modes"] == ["pve"]
    assert files["client/game/bot/generate"]["partial"] == 0
    assert _records(data, file="client/game/bot/generate", only="partial")["rows"] == []


def test_records_search_a_folder_and_sort_by_a_column(data, tmp_path):
    _write(tmp_path / "data", "pvp", "client/game/bot/generate", [{"_id": MOD, "Name": "b"}])
    # a folder holds every file under it, never a file that only starts with its name
    under = _records(data, file="", folder="client/game")
    assert {r["file"] for r in under["rows"]} == {"client/game/bot/generate"}
    assert _records(data, file="", folder="client/item")["total"] == 0
    by_name = [r["name"] for r in _records(data, sort="name")["rows"]]
    assert by_name == sorted(by_name, key=lambda n: n.lower())
    sizes = [r["size"] for r in _records(data, sort="-size")["rows"]]
    assert sizes == sorted(sizes, reverse=True)
    # in Chinese the item with a Chinese name sorts by it, after every Latin one
    assert _records(data, sort="name", lang="ch")["rows"][-1]["key"] == ITEM


def test_each_modes_game_version_is_its_newest_build(data, tmp_path):
    for mode, builds in (("pvp", ["1.3.0.1.48558", "1.3.5.1.49322", "1.3.10.0.1"]), ("pve", ["1.3.5.1.49322"])):
        folder = tmp_path / "data" / mode / "metadata"
        folder.mkdir(parents=True)
        for build in builds:
            (folder / f"{build}.bin").write_bytes(b"")
        (folder / "notes.txt").write_text("")
    files = data.mod.data_files("eft", _request(), Response(), **ADMIN)
    # compared as numbers, so 1.3.10 is newer than 1.3.5; a mode without the folder has none
    assert files["versions"] == {"pvp": "1.3.10.0.1", "pve": "1.3.5.1.49322"}


@pytest.fixture
def store(tmp_path, monkeypatch):
    from services import supporters

    monkeypatch.setattr(supporters, "_DB_PATH", str(tmp_path / "supporters.sqlite3"))
    monkeypatch.setattr(supporters, "_schema_ready", False)
    return supporters


def _files(data, **keys):
    return data.mod.data_files("eft", _request(), Response(), **{"x_admin_key": None, **keys})


def test_an_active_supporter_gets_in_and_each_request_counts(data, store, monkeypatch):
    monkeypatch.setattr(store, "DATA_WINDOWS", ((60, 2),))
    key = store.grant(30, "test")["key"]
    assert _files(data, x_supporter_key=key)["files"]
    record = data.mod.data_record(
        "eft",
        _request(),
        Response(),
        file="client/items",
        key=ITEM,
        mode="",
        path="",
        x_admin_key=None,
        x_supporter_key=key,
    )
    assert record["key"] == ITEM
    with pytest.raises(HTTPException) as e:
        _files(data, x_supporter_key=key)
    assert e.value.status_code == 429 and e.value.detail["error"] == "rate"


def test_a_lapsed_or_unknown_supporter_key_is_refused(data, store):
    granted = store.grant(30, "test")
    store.extend(granted["id"], -60)
    with pytest.raises(HTTPException) as e:
        _files(data, x_supporter_key=granted["key"])
    assert e.value.status_code == 403 and e.value.detail["error"] == "expired"
    with pytest.raises(HTTPException) as e:
        _files(data, x_supporter_key="sup_" + "x" * 32)
    assert e.value.status_code == 401 and e.value.detail["error"] == "supporter_key"


def test_the_api_guide_is_served(data):
    response = Response()
    docs = data.mod.data_docs(response)
    assert docs["rev"] and docs["html"]["en"] and docs["html"]["zh"]
    assert "/atlas/api/data/{game}/record" in docs["html"]["en"]
    assert response.headers["Cache-Control"].startswith("public")


def test_the_header_button_follows_the_admin_switch(data, tmp_path, monkeypatch):
    monkeypatch.setattr(data.mod, "ENTRY_FILE", str(tmp_path / "atlas_data_shown"))
    assert data.mod.data_entry(Response()) == {"shown": False}
    assert data.mod.admin_set_data_entry(True) == {"shown": True}
    assert data.mod.data_entry(Response()) == {"shown": True}
    assert data.mod.admin_set_data_entry(False) == {"shown": False}
    assert data.mod.admin_get_data_entry() == {"shown": False}
