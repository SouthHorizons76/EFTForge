"""Reading a game data snapshot into our columns, and the main game's optional overwrite.

Only made-up data (tests/snapshot_fixture.py): no real game data belongs in this repo."""

import json
import os
from datetime import datetime, timedelta, timezone

import pytest

from game_snapshot import GameData, SnapshotError, load_snapshot, pick_snapshot_file
from tests import snapshot_fixture as fx


@pytest.fixture
def data():
    return GameData(fx.make_snapshot())


def test_weapon_columns_follow_the_tarkov_dev_sync(data):
    cols = data.item_columns(fx.RIFLE)
    assert cols["weight"] == 3.0
    assert cols["base_ergonomics"] == cols["ergonomics_modifier"] == 50
    assert (cols["recoil_vertical"], cols["recoil_horizontal"]) == (120, 300)
    assert (cols["rec_force_up"], cols["rec_force_back"]) == (120, 300)
    assert cols["caliber"] == "CaliberTest"
    assert cols["recoil_stable_angle"] == 28
    assert (cols["recoil_center_y"], cols["recoil_center_z"]) == (-0.25, 0.1)
    assert cols["default_ammo_id"] == fx.ROUND_A
    assert data.weapon_category(fx.RIFLE) == "Assault rifle"
    assert data.weapon_skill(fx.RIFLE) == "Assault"
    assert data.weapon_category(fx.PISTOL) == "Handgun"


def _handbook_id(category):
    """The handbook category the game files `category` guns under (the code's own table)."""
    from game_snapshot import WEAPON_CATEGORY_BY_HANDBOOK

    return next(k for k, v in WEAPON_CATEGORY_BY_HANDBOOK.items() if v == category)


def _with_handbook(snap, **placed):
    snap["handbook"] = {"categories": {}, "items": {fx.__dict__[k]: _handbook_id(v) for k, v in placed.items()}}
    return snap


def test_weapon_groups_follow_the_handbook_over_the_class():
    # the rifle's class node says assault rifle, its handbook category carbine
    data = GameData(_with_handbook(fx.make_snapshot(), RIFLE="Assault carbine", PISTOL="Special weapon"))
    assert data.weapon_category(fx.RIFLE) == data.handbook_weapon_category(fx.RIFLE) == "Assault carbine"
    assert data.weapon_category(fx.PISTOL) == "Special weapon"
    # the skill still comes from the class
    assert data.weapon_skill(fx.RIFLE) == "Assault"
    # a mod is never grouped, wherever the handbook files it
    assert data.handbook_weapon_category(fx.GRIP_A) is None


def test_weapons_the_handbook_misses_fall_back_to_their_class(data):
    assert data.handbook_weapon_category(fx.RIFLE) is None
    assert data.weapon_category(fx.RIFLE) == "Assault rifle"


def test_arena_takes_the_armory_handbook_category():
    snap = fx.make_snapshot()
    for entry in snap["arena"]["armory"]:
        if entry["templateId"] == fx.RIFLE:
            entry["handbookCategoryId"] = _handbook_id("Marksman rifle")
    assert GameData(snap).weapon_category(fx.RIFLE) == "Marksman rifle"


def test_a_default_ammo_that_is_no_round_is_left_out(data):
    assert "default_ammo_id" not in data.item_columns(fx.PISTOL)


def test_mod_percentages_become_fractions(data):
    cols = data.item_columns(fx.BARREL)
    assert cols["recoil_modifier"] == -0.03
    assert cols["accuracy_modifier"] == 2
    assert (cols["heat_factor"], cols["cooling_factor"]) == (0.95, 1.05)
    # exactly 1 changes nothing, and tarkov.dev leaves it empty
    assert cols["durability_burn_factor"] is None
    assert (cols["velocity_modifier"], cols["loudness"]) == (-2, 5)
    assert cols["center_of_impact"] == 0.03


def test_magazines_and_sights(data):
    mag = data.item_columns(fx.MAGAZINE)
    assert mag["magazine_capacity"] == 30
    # the tarkov.dev sync keeps a magazine's recoil at 0, so a magazine has no say in it
    assert "recoil_modifier" not in mag
    sight = data.item_columns(fx.SIGHT)
    assert sight["sighting_range"] == 200
    assert "loudness" not in sight and "velocity_modifier" not in sight


def test_ammo_and_launcher_columns(data):
    ammo = data.item_columns(fx.ROUND_A)
    assert (ammo["ammo_damage"], ammo["penetration_power"], ammo["velocity"]) == (50, 40, 900)
    assert (ammo["ammo_accuracy_modifier"], ammo["ammo_recoil_modifier"]) == (-0.05, 0.05)
    assert data.item_columns(fx.LAUNCHER)["caliber"] == "CaliberTestGrenade"


def test_a_launcher_weighs_what_its_settings_weapon_weighs():
    snapshot = fx.make_snapshot()
    snapshot["items"][fx._id(0x150)] = fx._item("launcher_settings", fx.N_RIFLE, Weight=2.5, Ergonomics=40)
    cols = GameData(snapshot).item_columns(fx.LAUNCHER)
    assert cols["weight"] == 2.5
    # only the weight comes from it: ergonomics stay the launcher's own
    assert cols["ergonomics_modifier"] == -10


def test_a_launcher_without_a_settings_weapon_keeps_its_own_weight(data):
    assert data.item_columns(fx.LAUNCHER)["weight"] == 1.4
    # a "_settings" item that is no weapon doesn't count
    snapshot = fx.make_snapshot()
    snapshot["items"][fx._id(0x150)] = fx._item("launcher_settings", fx.N_GRIP, Weight=2.5)
    assert GameData(snapshot).item_columns(fx.LAUNCHER)["weight"] == 1.4


def test_armor(data):
    assert data.armor_kind(fx.VEST) == "armor"
    assert data.armor_kind(fx.HELMET) == "helmet"
    # a cap is headwear too, but protects nothing
    assert data.armor_kind(fx.CAP) is None
    vest = data.item_columns(fx.VEST)
    assert (vest["speed_penalty"], vest["turn_penalty"], vest["ergo_penalty"]) == (-0.06, -0.02, -0.03)
    # what blocks the eyes or head counts on worn gear without armor too, and stays out of
    # what never says
    cap = data.item_columns(fx.CAP)
    assert (cap["blocks_headwear"], cap["blocks_eyewear"], cap["blocks_earpiece"], cap["blocks_facecover"]) == (
        False,
        True,
        True,
        False,
    )
    assert "blocks_eyewear" not in data.item_columns(fx.RIG)
    # the game matches conflict entries against items only, so the slot ids the cap lists
    # (the vest's built-in section and its plate slot) conflict with nothing
    assert data.conflicts(fx.CAP) == ([], [])
    assert "conflicting_worn_slots" not in cap
    pieces, plate_slots, defaults = data.armor_rows()
    soft = next(p for p in pieces if p["holder_item_id"] == fx.VEST)
    assert (soft["slot_name_id"], soft["insert_item_id"], soft["armor_class"]) == (
        "Soft_armor_front",
        fx.SOFT_INSERT,
        2,
    )
    assert soft["body_colliders"] == "RibcageUp"
    helmet = next(p for p in pieces if p["holder_item_id"] == fx.HELMET)
    assert helmet["slot_name_id"] is None and helmet["armor_class"] == 3
    (front,) = plate_slots
    assert front["allowed_plate_ids"] == f"{fx.PLATE_A},{fx.PLATE_B}"
    assert front["blunt_reduce_from_soft_armor"] is True
    assert {"holder_item_id": fx.VEST, "slot_name_id": "Front_plate", "item_id": fx.PLATE_A} in defaults


def test_slots_resolve_classes_and_skip_armor_sections(data):
    slots = {s["name_id"]: s for s in data.slots(fx.RIFLE)}
    assert set(slots["mod_pistol_grip"]["allowed"]) == {fx.GRIP_A, fx.GRIP_B}
    assert slots["mod_pistol_grip"]["required"] is True
    assert slots["mod_pistol_grip"]["name"] == "Pistol Grip"
    assert data.slots(fx.VEST) == []


def test_conflicts_match_items_and_classes_never_slots(data):
    # a slot id matches no item in game
    assert data.conflicts(fx.GRIP_A) == ([], [])
    # a class matches every item under it
    items, slots = data.conflicts(fx.BARREL)
    assert set(items) == {fx.GRIP_A, fx.GRIP_B} and slots == []


def test_default_presets(data):
    preset_id, parts = data.default_presets()[fx.RIFLE]
    assert preset_id == fx.PRESET
    assert {"tpl": fx.BRAKE, "slot": "mod_muzzle", "parent_tpl": fx.BARREL} in parts


def test_names(data):
    assert data.name(fx.RIFLE) == "Test rifle"
    assert data.name(fx.RIFLE, "zh", short=True) == "TR-1"


def _write(path, obj):
    path.write_text(json.dumps(obj), encoding="utf-8")


def test_a_file_is_read_as_it_is(tmp_path):
    path = tmp_path / "snap.json"
    _write(path, fx.make_snapshot())
    assert pick_snapshot_file(str(path)) == str(path)
    assert load_snapshot(str(path))["version"] == "0.0.0.1"


def test_a_folder_reads_its_newest_snapshot_at_once(tmp_path):
    now = datetime(2026, 1, 2, 12, tzinfo=timezone.utc)
    entries = []
    for name, minutes_ago in (("old.json", 600), ("new.json", 1)):
        _write(tmp_path / name, fx.make_snapshot())
        entries.append({"file": name, "detected": (now - timedelta(minutes=minutes_ago)).isoformat()})
    # newer, but outside the folder or missing: never read
    entries.append({"file": "../escape.json", "detected": now.isoformat()})
    entries.append({"file": "gone.json", "detected": now.isoformat()})
    _write(tmp_path / "index.json", {"snapshots": entries})
    assert pick_snapshot_file(str(tmp_path)) == os.path.join(str(tmp_path), "new.json")


def test_nothing_configured_reads_nothing(tmp_path):
    assert pick_snapshot_file("") is None
    assert pick_snapshot_file(str(tmp_path / "missing")) is None


def test_a_wrong_format_is_refused(tmp_path):
    path = tmp_path / "snap.json"
    _write(path, {**fx.make_snapshot(), "format": 99})
    with pytest.raises(SnapshotError):
        load_snapshot(str(path))


@pytest.fixture
def main_db(tmp_path, monkeypatch):
    os.environ.setdefault("IP_HASH_SECRET", "snapshot-test-secret")
    os.environ.setdefault("ADMIN_API_KEY", "snapshot-test-admin")
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker

    import config
    from database import Base
    from models_armor import ArmorPiece
    from models_items import Item
    from models_slot_allowed import SlotAllowedItem
    from models_slots import Slot
    from models_weapon_presets import WeaponDefaultPreset

    engine = create_engine("sqlite://")
    Base.metadata.create_all(bind=engine)
    db = sessionmaker(bind=engine)()
    only_dev = "f" * 24
    db.add_all(
        [
            Item(
                id=fx.RIFLE,
                name="tarkov.dev rifle",
                name_zh="tarkov.dev 步枪",
                weight=2.5,
                ergonomics_modifier=45,
                base_ergonomics=45,
                recoil_vertical=110,
                recoil_horizontal=290,
                is_weapon=True,
                icon_link="dev-icon",
                image_512_link="dev-512",
                weapon_category="Assault rifle",
                factory_attachment_ids=f"{fx.RIFLE},{fx.GRIP_A}",
                trader_price=1000,
            ),
            Item(
                id=fx.GRIP_A,
                name="tarkov.dev grip",
                weight=0.1,
                ergonomics_modifier=8,
                recoil_modifier=-0.01,
                conflicting_item_ids=only_dev,
            ),
            # what the game data doesn't know stays as tarkov.dev has it
            Item(id=only_dev, name="only on tarkov.dev", weight=9.0),
            # tarkov.dev's slots: one the game no longer has, and one on an item only it knows
            Slot(id="d" * 24, parent_item_id=fx.RIFLE, slot_name="Old", slot_game_name="mod_old"),
            Slot(id="e" * 24, parent_item_id=only_dev, slot_name="Kept", slot_game_name="mod_kept"),
            SlotAllowedItem(slot_id="d" * 24, allowed_item_id=fx.GRIP_A),
            SlotAllowedItem(slot_id="e" * 24, allowed_item_id=fx.GRIP_A),
            WeaponDefaultPreset(weapon_id=fx.RIFLE, preset_id="c" * 24),
            ArmorPiece(holder_item_id=only_dev, slot_name_id=None, armor_class=2),
        ]
    )
    db.commit()
    path = tmp_path / "snap.json"
    _write(path, fx.make_snapshot())
    monkeypatch.setattr(config, "GAME_SNAPSHOT_PATH", str(path))
    import game_snapshot

    monkeypatch.setattr(game_snapshot, "_applied_file", lambda: str(tmp_path / "applied.json"))
    monkeypatch.setattr(game_snapshot, "_seen_file", lambda: str(tmp_path / "seen.json"))
    yield db, Item
    db.close()


def _everything_is_new(tmp_path, **seen):
    """A record of the snapshot's missing items in which only `seen` were met before."""
    _write(tmp_path / "seen.json", {"first_seen": seen})


def test_the_main_game_takes_the_snapshot_data_and_keeps_the_rest(main_db):
    import sync_tarkov_dev

    db, Item = main_db
    sync_tarkov_dev._apply_game_snapshot(db)
    rifle = db.get(Item, fx.RIFLE)
    assert (rifle.weight, rifle.base_ergonomics, rifle.recoil_vertical) == (3.0, 50, 120)
    # names are the game's
    assert (rifle.name, rifle.short_name, rifle.name_zh) == ("Test rifle", "TR-1", "测试步枪")
    # images and prices stay tarkov.dev's, and with no handbook in the snapshot so do weapon groups
    assert (rifle.icon_link, rifle.trader_price, rifle.weapon_category) == ("dev-icon", 1000, "Assault rifle")
    assert db.get(Item, "f" * 24).weight == 9.0


def test_weapon_groups_are_the_handbooks(main_db, tmp_path):
    import sync_tarkov_dev

    db, Item = main_db
    _write(tmp_path / "snap.json", _with_handbook(fx.make_snapshot(), RIFLE="Assault carbine"))
    sync_tarkov_dev._apply_game_snapshot(db)
    assert db.get(Item, fx.RIFLE).weapon_category == "Assault carbine"


def test_slots_are_the_games(main_db):
    import sync_tarkov_dev
    from models_slot_allowed import SlotAllowedItem
    from models_slots import Slot

    db, _ = main_db
    sync_tarkov_dev._apply_game_snapshot(db)
    rifle_slots = {s.slot_game_name: s for s in db.query(Slot).filter_by(parent_item_id=fx.RIFLE)}
    assert set(rifle_slots) == {"mod_pistol_grip", "mod_barrel", "mod_magazine", "mod_scope", "mod_launcher"}
    assert rifle_slots["mod_pistol_grip"].required is True
    allowed = {(a.slot_id, a.allowed_item_id) for a in db.query(SlotAllowedItem)}
    # only what tarkov.db lists goes in a slot
    assert allowed == {(fx.S_GRIP, fx.GRIP_A), ("e" * 24, fx.GRIP_A)}
    # an item the game data doesn't know keeps tarkov.dev's slots
    assert db.get(Slot, "e" * 24).slot_name == "Kept"


def test_conflicts_and_presets_are_the_games(main_db):
    import sync_tarkov_dev
    from models_weapon_presets import WeaponDefaultPreset

    db, Item = main_db
    sync_tarkov_dev._apply_game_snapshot(db)
    grip = db.get(Item, fx.GRIP_A)
    # the game's list for the grip holds only a slot id, which conflicts with nothing
    assert (grip.conflicting_item_ids, grip.conflicting_slot_ids) == (None, None)
    rifle = db.get(Item, fx.RIFLE)
    # the preset's barrel isn't listed, so neither is the brake on it
    assert rifle.factory_attachment_ids == f"{fx.RIFLE},{fx.GRIP_A}"
    assert db.get(WeaponDefaultPreset, fx.RIFLE).preset_id == fx.PRESET
    # the same factory gun keeps tarkov.dev's picture
    assert rifle.image_512_link == "dev-512"
    assert rifle.factory_weight == pytest.approx(3.1)
    assert rifle.factory_ergonomics == 58
    assert rifle.factory_recoil_vertical == round(120 * (1 - 0.01))


def test_a_first_run_counts_every_missing_item_as_left_out(main_db, tmp_path):
    import sync_tarkov_dev

    db, Item = main_db
    sync_tarkov_dev._apply_game_snapshot(db)
    assert db.query(Item).count() == 3
    assert fx.BARREL in json.loads((tmp_path / "seen.json").read_text(encoding="utf-8"))["first_seen"]


def test_new_items_are_added_where_a_build_reaches_them(main_db, tmp_path):
    import sync_tarkov_dev
    from game_snapshot import UNKNOWN_IMAGE_512
    from models_armor import ArmorPiece, ArmorPlateSlot
    from models_slot_allowed import SlotAllowedItem

    db, Item = main_db
    _everything_is_new(tmp_path)
    sync_tarkov_dev._apply_game_snapshot(db)
    ids = {item.id for item in db.query(Item)}
    # the rifle's parts and what goes in them, and worn armor with its plates
    for item_id in (fx.GRIP_B, fx.BARREL, fx.BRAKE, fx.MAGAZINE, fx.ROUND_A, fx.LAUNCHER, fx.GRENADE_ROUND):
        assert item_id in ids
    for item_id in (fx.VEST, fx.HELMET, fx.PLATE_A, fx.PLATE_B):
        assert item_id in ids
    # a gun without a preset, a round nothing loads, what isn't gear, and built-in sections stay out
    for item_id in (fx.PISTOL, fx.ROUND_B, fx.KNIFE, fx.MEDKIT, fx.SOFT_INSERT, fx.RIG):
        assert item_id not in ids
    barrel = db.get(Item, fx.BARREL)
    assert (barrel.name, barrel.name_zh, barrel.weight) == ("Barrel", "枪管", 0.6)
    assert barrel.icon_link.endswith(f"{fx.BARREL}-icon.webp")
    assert (fx.S_GRIP, fx.GRIP_B) in {(a.slot_id, a.allowed_item_id) for a in db.query(SlotAllowedItem)}
    # with the barrel listed, the factory gun is the game's, which tarkov.dev's picture doesn't show
    rifle = db.get(Item, fx.RIFLE)
    assert rifle.factory_attachment_ids.split(",") == [fx.RIFLE, fx.GRIP_A, fx.BARREL, fx.BRAKE, fx.NOT_IN_ARMORY]
    assert rifle.image_512_link == UNKNOWN_IMAGE_512
    vest_pieces = db.query(ArmorPiece).filter_by(holder_item_id=fx.VEST).all()
    assert [p.slot_name_id for p in vest_pieces] == ["Soft_armor_front"]
    (front,) = db.query(ArmorPlateSlot).filter_by(holder_item_id=fx.VEST).all()
    assert front.allowed_plate_ids == f"{fx.PLATE_A},{fx.PLATE_B}"
    # tarkov.dev's armor for an item the game data doesn't know stays
    assert db.query(ArmorPiece).filter_by(holder_item_id="f" * 24).count() == 1


def test_an_item_missing_for_long_stays_out(main_db, tmp_path):
    import sync_tarkov_dev

    db, Item = main_db
    _everything_is_new(tmp_path, **{fx.BARREL: 0})
    sync_tarkov_dev._apply_game_snapshot(db)
    assert db.get(Item, fx.BARREL) is None
    # nothing else holds the brake
    assert db.get(Item, fx.BRAKE) is None
    assert db.get(Item, fx.MAGAZINE) is not None


def test_applying_twice_changes_nothing_more(main_db, tmp_path):
    from game_snapshot import apply_to_main_db

    db, Item = main_db
    _everything_is_new(tmp_path)
    path = str(tmp_path / "snap.json")
    apply_to_main_db(db, path)
    count = db.query(Item).count()
    assert apply_to_main_db(db, path) == 0
    assert db.query(Item).count() == count


def test_no_snapshot_changes_nothing(main_db, monkeypatch):
    import config
    import sync_tarkov_dev

    db, Item = main_db
    monkeypatch.setattr(config, "GAME_SNAPSHOT_PATH", "")
    sync_tarkov_dev._apply_game_snapshot(db)
    assert db.get(Item, fx.RIFLE).weight == 2.5


def test_an_unreadable_snapshot_changes_nothing(main_db, monkeypatch, tmp_path):
    import config
    import sync_tarkov_dev

    db, Item = main_db
    bad = tmp_path / "bad.json"
    bad.write_text("{not json", encoding="utf-8")
    monkeypatch.setattr(config, "GAME_SNAPSHOT_PATH", str(bad))
    sync_tarkov_dev._apply_game_snapshot(db)
    assert db.get(Item, fx.RIFLE).weight == 2.5
