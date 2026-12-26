"""Reads a game data snapshot: the game's own item definitions, trimmed to what we use.

A snapshot is a JSON file in the game's own shape, written by a data provider outside this
repository. Nothing here fetches one. Where a snapshot is configured (config.py's
GAME_SNAPSHOT_PATH and ARENA_SNAPSHOT_PATH) its values are first-party and fresh on patch
day; where none is, everything keeps working from tarkov.dev alone.

    {
      "format": 1,
      "game": "eft" | "arena",
      "version": "0.6.2.0.48720",          the client build the data came from
      "id": "<any stable id of this data state>",
      "detected": "2026-11-13T12:05:59+00:00",
      "items": {"<id>": {"_name", "_parent", "_type": "Item" | "Node", "_props": {...}}},
      "locale": {"en": {"<id> Name": ..., "<id> ShortName": ...}, "ch": {...}},
      "presets": {"<preset id>": {"_encyclopedia", "_name", "_items": [{_id, _tpl, parentId, slotId}]}},
      "arena": {...}                        Arena only, see sync_arena.py
    }

The path is either that file, or a folder holding index.json
({"snapshots": [{"file", "detected", "version", "id"}]}) beside several of them, of which
we take the newest. There is no waiting period: the builder always runs on the newest
data there is.

GameData turns the items into our models' column values. Units follow what the tarkov.dev
sync stores (sync_tarkov_dev.py), so a column means the same whichever source filled it:
tests/test_game_snapshot.py pins the conversions. apply_to_main_db() makes tarkov.db the
game's own data this way, keeping tarkov.dev's only for what the game data has no word on.
"""

from __future__ import annotations

import json
import logging
import os
import re
import time
from datetime import datetime, timezone

logger = logging.getLogger(__name__)

FORMAT = 1
INDEX_FILE = "index.json"
# Enemy health, beside the snapshots in the same folder: {"format": 1, "version", "detected",
# "bots": {"<role>": {"<difficulty>": {"Head": max HP, ...}}}}
BOT_HEALTH_FILE = "bot_health.json"

# The game's item class nodes we branch on, by their _name
WEAPON = "Weapon"
MOD = "Mod"
AMMO = "Ammo"
MAGAZINE = "Magazine"
BARREL = "Barrel"
SIGHTS = "Sights"

# weapon_category by the weapon's handbook category, which is how the game groups its guns
# (its class nodes disagree in places: several carbines are AssaultRifle). The keys are the
# ones the tarkov.dev sync writes, whose groups already match the handbook's but for these:
# revolvers are pistols, the signal pistol is a special weapon, the RShG-2 a grenade launcher
WEAPON_CATEGORY_BY_HANDBOOK = {
    "5b5f79eb86f77447ed5636b7": "Special weapon",
    "5b5f79d186f774093f2ed3c2": "Grenade launcher",
    "5b5f79a486f77409407a7f94": "Machinegun",
    "5b5f798886f77447ed5636b5": "Sniper rifle",
    "5b5f791486f774093f2ed3be": "Marksman rifle",
    "5b5f78fc86f77409407a7f90": "Assault rifle",
    "5b5f78e986f77447ed5636b1": "Assault carbine",
    "5b5f794b86f77409407a7f92": "Shotgun",
    "5b5f796a86f774093f2ed3c0": "SMG",
    "5b5f792486f77447ed5636b3": "Handgun",
}

# weapon_category by the weapon's class node, for a weapon with no handbook category we know
WEAPON_CATEGORY_BY_NODE = {
    "AssaultCarbine": "Assault carbine",
    "MarksmanRifle": "Marksman rifle",
    "SniperRifle": "Sniper rifle",
    "MachineGun": "Machinegun",
    "Smg": "SMG",
    "Shotgun": "Shotgun",
    "Pistol": "Handgun",
    "Revolver": "Revolver",
    "AssaultRifle": "Assault rifle",
    "GrenadeLauncher": "Grenade launcher",
}

# The weapon skill a weapon levels, by its class node (extract_spt_stats.py keeps the same
# table by node id)
WEAPON_SKILL_BY_NODE = {
    "Pistol": "Pistol",
    "Revolver": "Revolver",
    "Smg": "SMG",
    "AssaultRifle": "Assault",
    "AssaultCarbine": "Assault",
    "Shotgun": "Shotgun",
    "SniperRifle": "Sniper",
    "MachineGun": "LMG",
    "MarksmanRifle": "DMR",
}

# armor_kind by class node, nearest ancestor first. Rigs and eyewear only count with armor.
_ARMOR_KIND_BY_NODE = {
    "Armor": "armor",
    "Vest": "rig",
    "Headwear": "helmet",
    "ArmoredEquipment": "attachment",
    "ArmorPlate": "attachment",
    "BuiltInInserts": "attachment",
    "Visors": "eyewear",
    "FaceCover": "helmet",
}

# Slot labels tarkov.dev words differently from the game's own, by the slot's name id or
# that id with its number dropped
_SLOT_LABEL_ALIASES = {
    "mod_equipment_000": "Gear",
    "mod_equipment_001": "Gear",
    "camora": "Chamber",
    "mod_flashlight": "Tactical",
    "mod_stock_akms": "Stock",
    "mod_stock_axis": "Stock",
}

# (column, prop) pairs copied as they are
_WEAPON_PROPS = [
    ("caliber", "ammoCaliber"),
    ("sighting_range", "SightingRange"),
    ("recoil_vertical", "RecoilForceUp"),
    ("recoil_horizontal", "RecoilForceBack"),
    ("center_of_impact", "CenterOfImpact"),
    ("camera_snap", "CameraSnap"),
    ("deviation_curve", "DeviationCurve"),
    ("deviation_max", "DeviationMax"),
    ("recoil_angle", "RecoilAngle"),
    ("camera_recoil", "RecoilCamera"),
    ("recoil_dispersion", "RecolDispersion"),
    ("fire_rate", "bFirerate"),
    ("velocity_modifier", "Velocity"),
    ("default_ammo_id", "defAmmo"),
    ("cam_angle_step", "CameraToWeaponAngleStep"),
    ("mount_cam_snap", "MountCameraSnapMultiplier"),
    ("mount_h_rec", "MountHorizontalRecoilMultiplier"),
    ("mount_v_rec", "MountVerticalRecoilMultiplier"),
    ("mount_breath", "MountingVerticalOutOfBreathMultiplier"),
    ("rec_hand_rot", "RecoilCategoryMultiplierHandRotation"),
    ("rec_force_back", "RecoilForceBack"),
    ("rec_force_up", "RecoilForceUp"),
    ("rec_return_speed", "RecoilReturnSpeedHandRotation"),
    ("recoil_damping_hand_rot", "RecoilDampingHandRotation"),
    ("recoil_return_path_damping", "RecoilReturnPathDampingHandRotation"),
    ("recoil_return_path_offset", "RecoilReturnPathOffsetHandRotation"),
    ("recoil_stable_index_shot", "RecoilStableIndexShot"),
    ("recoil_stable_angle_step", "RecoilStableAngleIncreaseStep"),
    ("recoil_pos_z_mult", "RecoilPosZMult"),
]

_AMMO_PROPS = [
    ("caliber", "Caliber"),
    ("ammo_damage", "Damage"),
    ("penetration_power", "PenetrationPower"),
    ("penetration_chance", "PenetrationChanceObstacle"),
    ("penetration_power_deviation", "PenetrationPowerDiviation"),
    ("ballistic_coefficient", "BallisticCoeficient"),
    ("bullet_mass_grams", "BulletMassGram"),
    ("bullet_diameter_mm", "BulletDiameterMilimeters"),
    ("armor_damage", "ArmorDamage"),
    ("velocity", "InitialSpeed"),
    ("tracer", "Tracer"),
    ("tracer_color", "TracerColor"),
    ("ammo_type", "ammoType"),
    ("projectile_count", "ProjectileCount"),
    ("fragmentation_chance", "FragmentationChance"),
    ("ricochet_chance", "RicochetChance"),
    ("stack_max_size", "StackMaxSize"),
    ("light_bleed_delta", "LightBleedingDelta"),
    ("heavy_bleed_delta", "HeavyBleedingDelta"),
    ("heat_factor", "HeatFactor"),
    ("durability_burn_factor", "DurabilityBurnModificator"),
    ("penetration_damage_mod", "PenetrationDamageMod"),
    ("malf_feed_chance", "MalfFeedChance"),
    ("misfire_chance", "MisfireChance"),
]

_MOD_PROPS = [
    ("heat_factor", "HeatFactor"),
    ("cooling_factor", "CoolFactor"),
    ("durability_burn_factor", "DurabilityBurnModificator"),
    ("velocity_modifier", "Velocity"),
    ("loudness", "Loudness"),
]

# Mod factors stored empty when the game says exactly 1. They are the only columns where
# item_columns() answers None on purpose: everywhere else None means the data has no value.
NEUTRAL_AT_ONE = {"heat_factor", "cooling_factor", "durability_burn_factor"}

# Every stat column item_columns() can fill. An item's value for a column it has no say in
# (a weapon's magazine_capacity) is absent, never None, so an overwrite leaves it alone.
STAT_COLUMNS = sorted(
    {column for column, _ in _WEAPON_PROPS + _AMMO_PROPS + _MOD_PROPS}
    | {
        "weight",
        "ergonomics_modifier",
        "base_ergonomics",
        "recoil_modifier",
        "accuracy_modifier",
        "magazine_capacity",
        "ammo_accuracy_modifier",
        "ammo_recoil_modifier",
        "recoil_stable_angle",
        "recoil_center_y",
        "recoil_center_z",
        "speed_penalty",
        "turn_penalty",
        "ergo_penalty",
        "blocks_headwear",
        "blocks_eyewear",
        "blocks_earpiece",
        "blocks_facecover",
    }
)


#  The equipment slots a worn item keeps empty, by our column and the game's prop
_BLOCKS_PROPS = (
    ("blocks_headwear", "BlocksHeadwear"),
    ("blocks_eyewear", "BlocksEyewear"),
    ("blocks_earpiece", "BlocksEarpiece"),
    ("blocks_facecover", "BlocksFaceCover"),
)


class SnapshotError(Exception):
    """The configured snapshot can't be used. The caller carries on without it."""


def _parse_time(value) -> datetime | None:
    try:
        when = datetime.fromisoformat(str(value))
    except ValueError:
        return None
    return when if when.tzinfo else when.replace(tzinfo=timezone.utc)


def pick_snapshot_file(path: str) -> str | None:
    """The snapshot file to read for `path`, or None when there is none.

    A file is taken as it is. In a folder, index.json lists the candidates and we take
    the newest one that is there."""
    if not path:
        return None
    if os.path.isfile(path):
        return path
    index_path = os.path.join(path, INDEX_FILE)
    if not os.path.isfile(index_path):
        return None
    try:
        with open(index_path, encoding="utf-8") as f:
            entries = json.load(f).get("snapshots") or []
    except (OSError, ValueError, AttributeError) as exc:
        raise SnapshotError(f"unreadable snapshot index {index_path}: {exc}") from exc
    best = None
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        detected = _parse_time(entry.get("detected"))
        name = entry.get("file")
        # A plain file name only: the index never gets to point outside its own folder
        if not detected or not isinstance(name, str) or os.path.basename(name) != name:
            continue
        if not os.path.isfile(os.path.join(path, name)):
            continue
        if best is None or detected > best[0]:
            best = (detected, name)
    return os.path.join(path, best[1]) if best else None


def load_snapshot(file_path: str) -> dict:
    try:
        with open(file_path, encoding="utf-8") as f:
            snapshot = json.load(f)
    except (OSError, ValueError) as exc:
        raise SnapshotError(f"unreadable snapshot {file_path}: {exc}") from exc
    if not isinstance(snapshot, dict) or not isinstance(snapshot.get("items"), dict):
        raise SnapshotError(f"{file_path} is not a game snapshot")
    if snapshot.get("format") != FORMAT:
        raise SnapshotError(f"{file_path} has snapshot format {snapshot.get('format')!r}, we read {FORMAT}")
    return snapshot


def _number(value):
    """A game number as a float or int, or None. Some arrive as strings ("3")."""
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return value
    if isinstance(value, str):
        try:
            number = float(value)
        except ValueError:
            return None
        return int(number) if number.is_integer() else number
    return None


def _fraction(value):
    """A game percentage (-9) as the fraction we store (-0.09)."""
    number = _number(value)
    return None if number is None else round(number / 100, 6)


def _slot_label(name_id: str, locale: dict) -> str:
    """A slot's English name the way tarkov.dev shows it: the game's own label for the slot
    ("MOD_PISTOL_GRIP" is "PISTOL GRIP"), numbered slots sharing their base name's."""
    alias = _SLOT_LABEL_ALIASES.get(name_id) or _SLOT_LABEL_ALIASES.get(name_id.rstrip("0123456789").rstrip("_"))
    if alias:
        return alias
    key = name_id.upper()
    text = locale.get(key)
    if text is None:
        base = key.rstrip("0123456789").rstrip("_")
        text = locale.get(base)
    if text is None:
        text = key.removeprefix("MOD_").replace("_", " ")
    return " ".join(word.capitalize() for word in str(text).split())


class GameData:
    """One snapshot's items, read into our models' terms."""

    def __init__(self, snapshot: dict):
        self.snapshot = snapshot
        self.entries: dict = snapshot["items"]
        locale = snapshot.get("locale") or {}
        self.en: dict = locale.get("en") or {}
        self.zh: dict = locale.get("ch") or {}
        self._chains: dict[str, tuple] = {}
        self._children: dict[str, list] | None = None
        self._slot_fillers: set | None = None
        self._by_name: dict[str, str] | None = None
        # Each item's handbook category: the main game's handbook, or Arena's armory
        handbook = snapshot.get("handbook") or {}
        self._handbook: dict = dict(handbook.get("items") or {}) if isinstance(handbook, dict) else {}
        for entry in (snapshot.get("arena") or {}).get("armory") or []:
            if isinstance(entry, dict) and entry.get("templateId") and entry.get("handbookCategoryId"):
                self._handbook.setdefault(entry["templateId"], entry["handbookCategoryId"])
        self.item_ids = [
            item_id
            for item_id, entry in self.entries.items()
            if isinstance(entry, dict) and entry.get("_type") == "Item" and isinstance(entry.get("_props"), dict)
        ]
        self._item_set = set(self.item_ids)
        # Every slot id in the data: the game lists some among an item's conflicts, where
        # they never match anything
        self._slot_ids = {
            slot.get("_id")
            for item_id in self.item_ids
            for slot in self.entries[item_id]["_props"].get("Slots") or []
            if isinstance(slot, dict)
        }

    def fits_a_slot(self, item_id: str) -> bool:
        """Whether some item's slot names this item itself in its filter."""
        if self._slot_fillers is None:
            self._slot_fillers = {
                filled
                for holder in self.item_ids
                for slot in self.entries[holder]["_props"].get("Slots") or []
                if isinstance(slot, dict)
                for filled in self._slot_filter(slot).get("Filter") or []
            }
        return item_id in self._slot_fillers

    # ------------------------------------------------------------------
    # The class tree
    # ------------------------------------------------------------------

    def chain(self, item_id: str) -> tuple:
        """The item's own id, then each parent's up to the root."""
        cached = self._chains.get(item_id)
        if cached is not None:
            return cached
        out, seen, current = [], set(), item_id
        while current in self.entries and current not in seen:
            seen.add(current)
            out.append(current)
            current = self.entries[current].get("_parent")
        self._chains[item_id] = tuple(out)
        return self._chains[item_id]

    def nodes(self, item_id: str) -> list:
        """The _name of each class the item belongs to, nearest first."""
        return [self.entries[node_id].get("_name") for node_id in self.chain(item_id)[1:]]

    def is_a(self, item_id: str, node_name: str) -> bool:
        return node_name in self.nodes(item_id)

    def descendants(self, node_id: str) -> list:
        """Every item under a class node (or the item itself)."""
        if node_id in self._item_set:
            return [node_id]
        if self._children is None:
            self._children = {}
            for entry_id, entry in self.entries.items():
                if isinstance(entry, dict):
                    self._children.setdefault(entry.get("_parent"), []).append(entry_id)
        out, stack = [], [node_id]
        while stack:
            for child in self._children.get(stack.pop(), ()):
                if child in self._item_set:
                    out.append(child)
                else:
                    stack.append(child)
        return out

    def props(self, item_id: str) -> dict:
        return self.entries[item_id]["_props"]

    # ------------------------------------------------------------------
    # Names
    # ------------------------------------------------------------------

    def name(self, item_id: str, lang: str = "en", short: bool = False):
        table = self.zh if lang == "zh" else self.en
        value = table.get(f"{item_id} {'ShortName' if short else 'Name'}")
        # The game's locale keeps stray spaces and tabs on the end of some names
        return value.strip() if isinstance(value, str) else value

    # ------------------------------------------------------------------
    # Item columns
    # ------------------------------------------------------------------

    def armor_kind(self, item_id: str):
        props = self.props(item_id)
        for node in self.nodes(item_id):
            kind = _ARMOR_KIND_BY_NODE.get(node)
            if kind is None:
                continue
            # A cap or a plain rig is that class too, but only what protects counts
            return kind if self._has_armor(props) else None
        return None

    def _has_armor(self, props: dict) -> bool:
        if (_number(props.get("armorClass")) or 0) > 0:
            return True
        return any(self._slot_filter(slot).get("Plate") for slot in props.get("Slots") or [])

    def item_columns(self, item_id: str) -> dict:
        """The stat columns this item's own data decides, in the units the tarkov.dev sync
        stores. A column the item has no say in is left out."""
        props = self.props(item_id)
        nodes = self.nodes(item_id)
        out = {"weight": _number(props.get("Weight")) or 0}
        # An underbarrel launcher weighs what its "<name>_settings" weapon weighs, as in game,
        # not its own Weight (a GP-25 counts 2.92 kg on the gun, not 1.4)
        settings_id = self._launcher_settings(item_id) if "Launcher" in nodes else None
        if settings_id:
            out["weight"] = _number(self.props(settings_id).get("Weight")) or 0

        if WEAPON in nodes:
            ergonomics = _number(props.get("Ergonomics")) or 0
            out["ergonomics_modifier"] = ergonomics
            out["base_ergonomics"] = ergonomics
            for column, prop in _WEAPON_PROPS:
                if prop in props:
                    out[column] = props[prop]
            # A flare gun names the whole ammo class here, which zeroes nothing
            if out.get("default_ammo_id") not in self._item_set:
                out.pop("default_ammo_id", None)
            stable = props.get("ProgressRecoilAngleOnStable")
            if isinstance(stable, dict):
                out["recoil_stable_angle"] = _number(stable.get("y"))
            center = props.get("RecoilCenter")
            if isinstance(center, dict):
                out["recoil_center_y"] = _number(center.get("y"))
                out["recoil_center_z"] = _number(center.get("z"))
        elif AMMO in nodes:
            for column, prop in _AMMO_PROPS:
                if prop in props:
                    out[column] = props[prop]
            out["ammo_accuracy_modifier"] = _fraction(props.get("ammoAccr"))
            out["ammo_recoil_modifier"] = _fraction(props.get("ammoRec"))
        elif MOD in nodes:
            out["ergonomics_modifier"] = _number(props.get("Ergonomics")) or 0
            # tarkov.dev's sync keeps a magazine's recoil at 0 and so do we
            if MAGAZINE in nodes:
                cartridges = props.get("Cartridges") or []
                if cartridges and isinstance(cartridges[0], dict):
                    out["magazine_capacity"] = _number(cartridges[0].get("_max_count"))
            else:
                out["recoil_modifier"] = _fraction(props.get("Recoil")) or 0
                # Sights carry these too, always neutral, and tarkov.dev's sync skips them
                for column, prop in () if SIGHTS in nodes else _MOD_PROPS:
                    if prop not in props:
                        continue
                    # A factor of exactly 1 changes nothing, and tarkov.dev leaves it empty
                    out[column] = None if column in NEUTRAL_AT_ONE and props[prop] == 1 else props[prop]
                if "Launcher" in nodes:
                    out["caliber"] = self._launcher_caliber(props)
            accuracy = _number(props.get("Accuracy"))
            if accuracy is not None:
                out["accuracy_modifier"] = accuracy
            if SIGHTS in nodes and "SightingRange" in props:
                out["sighting_range"] = props["SightingRange"]
            if BARREL in nodes:
                for column, prop in (
                    ("center_of_impact", "CenterOfImpact"),
                    ("deviation_curve", "DeviationCurve"),
                    ("deviation_max", "DeviationMax"),
                ):
                    if prop in props:
                        out[column] = props[prop]

        if self.armor_kind(item_id):
            out["speed_penalty"] = _fraction(props.get("speedPenaltyPercent"))
            out["turn_penalty"] = _fraction(props.get("mousePenalty"))
            out["ergo_penalty"] = _fraction(props.get("weaponErgonomicPenalty"))
        # Any worn item says which equipment slots it keeps empty: a plain face cover like the
        # Aybolit mask blocks eyewear too, not only armor
        if self.armor_kind(item_id) or any(prop in props for _, prop in _BLOCKS_PROPS):
            for column, prop in _BLOCKS_PROPS:
                out[column] = bool(props.get(prop))
        return out

    def _launcher_settings(self, item_id: str):
        """The weapon an underbarrel launcher handles as once fired: the item named after it
        with "_settings" on the end, or None."""
        if self._by_name is None:
            self._by_name = {}
            for other in self.item_ids:
                name = self.entries[other].get("_name")
                if isinstance(name, str):
                    self._by_name.setdefault(name, other)
        name = self.entries[item_id].get("_name")
        settings_id = self._by_name.get(f"{name}_settings") if isinstance(name, str) else None
        return settings_id if settings_id and self.is_a(settings_id, WEAPON) else None

    def _launcher_caliber(self, props: dict):
        """An underbarrel launcher has no caliber of its own: it fires what its chamber takes."""
        for chamber in props.get("Chambers") or []:
            for ammo_id in self._slot_filter(chamber).get("Filter") or []:
                if ammo_id in self._item_set:
                    caliber = self.props(ammo_id).get("Caliber")
                    if caliber:
                        return caliber
        return None

    def handbook_category(self, item_id: str):
        return self._handbook.get(item_id)

    def handbook_weapon_category(self, item_id: str):
        """The weapon's group as the game's handbook has it, None where the snapshot has no
        handbook category for it that we know."""
        if not self.is_a(item_id, WEAPON):
            return None
        return WEAPON_CATEGORY_BY_HANDBOOK.get(self.handbook_category(item_id))

    def weapon_category(self, item_id: str):
        by_handbook = self.handbook_weapon_category(item_id)
        if by_handbook:
            return by_handbook
        for node in self.nodes(item_id):
            if node in WEAPON_CATEGORY_BY_NODE:
                return WEAPON_CATEGORY_BY_NODE[node]
        return "Primary" if self.is_a(item_id, WEAPON) else None

    def weapon_skill(self, item_id: str):
        for node in self.nodes(item_id):
            if node in WEAPON_SKILL_BY_NODE:
                return WEAPON_SKILL_BY_NODE[node]
        return None

    def category_ids(self, item_id: str) -> list:
        return list(self.chain(item_id)[1:])

    # ------------------------------------------------------------------
    # Slots and conflicts
    # ------------------------------------------------------------------

    @staticmethod
    def _slot_filter(slot: dict) -> dict:
        filters = (slot.get("_props") or {}).get("filters") or []
        return filters[0] if filters and isinstance(filters[0], dict) else {}

    def slots(self, item_id: str) -> list:
        """The item's mod slots as {id, name, name_id, required, allowed}. A filter that
        names a class takes every item under it."""
        out = []
        for slot in self.props(item_id).get("Slots") or []:
            if not isinstance(slot, dict) or not slot.get("_id") or self.is_armor_slot(slot):
                continue
            allowed, seen = [], set()
            for entry in self._slot_filter(slot).get("Filter") or []:
                for allowed_id in self.descendants(entry):
                    if allowed_id not in seen:
                        seen.add(allowed_id)
                        allowed.append(allowed_id)
            name_id = slot.get("_name") or ""
            out.append(
                {
                    "id": slot["_id"],
                    "name_id": name_id,
                    "name": _slot_label(name_id, self.en),
                    "required": bool(slot.get("_required")),
                    "allowed": allowed,
                }
            )
        return out

    @classmethod
    def is_armor_slot(cls, slot: dict) -> bool:
        """A plate slot or a built-in armor section, which live in the armor tables."""
        slot_filter = cls._slot_filter(slot)
        return "Plate" in slot_filter or "locked" in slot_filter

    def conflicts(self, item_id: str) -> tuple:
        """(conflicting item ids, conflicting slot ids), the way the game checks them
        (Slot.CheckConflictingItems and MatchesConflictingId in the live client): an entry
        matches an item that is it or under it in the class tree, from either side. A slot
        id never matches any item, so the game ignores those entries and so do we: the
        slot list is always empty, kept for the columns tarkov.dev's sync fills."""
        item_ids = []
        for entry in self.props(item_id).get("ConflictingItems") or []:
            if entry in self._slot_ids:
                continue
            for conflicting in self.descendants(entry) if entry in self.entries else [entry]:
                if conflicting not in item_ids:
                    item_ids.append(conflicting)
        return item_ids, []

    # ------------------------------------------------------------------
    # Presets
    # ------------------------------------------------------------------

    def default_presets(self) -> dict:
        """{base item id: (preset id, [{"tpl", "slot", "parent_tpl"}...])} for each item's
        default preset: the one the game's encyclopedia shows for it."""
        out = {}
        for preset_id, preset in (self.snapshot.get("presets") or {}).items():
            if not isinstance(preset, dict):
                continue
            base_id = preset.get("_encyclopedia")
            items = preset.get("_items") or []
            if not base_id or base_id not in self._item_set or base_id in out:
                continue
            by_id = {part.get("_id"): part for part in items if isinstance(part, dict)}
            parts = []
            for part in items:
                if not isinstance(part, dict) or part.get("_tpl") not in self._item_set:
                    continue
                parent = by_id.get(part.get("parentId"))
                parts.append(
                    {
                        "tpl": part["_tpl"],
                        "slot": part.get("slotId"),
                        "parent_tpl": parent.get("_tpl") if parent else None,
                    }
                )
            out[base_id] = (preset_id, parts)
        return out

    # ------------------------------------------------------------------
    # Armor
    # ------------------------------------------------------------------

    def _piece_stats(self, props: dict) -> dict:
        ricochet = props.get("RicochetParams") if isinstance(props.get("RicochetParams"), dict) else {}
        return {
            "armor_class": _number(props.get("armorClass")),
            "durability": _number(props.get("MaxDurability", props.get("Durability"))),
            "material": props.get("ArmorMaterial"),
            "armor_type": props.get("ArmorType"),
            "blunt_throughput": _number(props.get("BluntThroughput")),
            "ricochet_x": _number(ricochet.get("x")),
            "ricochet_y": _number(ricochet.get("y")),
            "ricochet_z": _number(ricochet.get("z")),
        }

    def armor_rows(self) -> tuple:
        """(pieces, plate slots, default inserts) as column dicts for models_armor.py.

        A locked slot is a built-in armor section: its insert item carries the stats. An
        open one takes plates. An item with a class and no armor slots is the armor itself.
        """
        pieces, plate_slots, defaults = [], [], []
        presets = self.default_presets()
        for item_id in self.item_ids:
            if self.armor_kind(item_id) is None:
                continue
            props = self.props(item_id)
            armor_slots = [s for s in props.get("Slots") or [] if isinstance(s, dict) and self.is_armor_slot(s)]
            for slot in armor_slots:
                slot_filter = self._slot_filter(slot)
                name_id = slot.get("_name")
                insert_id = slot_filter.get("Plate") or None
                if slot_filter.get("locked"):
                    if insert_id not in self._item_set:
                        continue
                    insert = self.props(insert_id)
                    if not (_number(insert.get("armorClass")) or 0) > 0:
                        continue
                    pieces.append(
                        {
                            "holder_item_id": item_id,
                            "slot_name_id": name_id,
                            "insert_item_id": insert_id,
                            "name": self.name(insert_id),
                            "name_zh": self.name(insert_id, "zh"),
                            "body_colliders": ",".join(slot_filter.get("armorColliders") or []) or None,
                            "plate_colliders": ",".join(slot_filter.get("armorPlateColliders") or []) or None,
                            **self._piece_stats(insert),
                        }
                    )
                else:
                    allowed = [a for entry in slot_filter.get("Filter") or [] for a in self.descendants(entry)]
                    plate_slots.append(
                        {
                            "holder_item_id": item_id,
                            "slot_name_id": name_id,
                            "plate_colliders": ",".join(slot_filter.get("armorPlateColliders") or []) or None,
                            "allowed_plate_ids": ",".join(allowed) or None,
                            "blunt_reduce_from_soft_armor": bool(slot_filter.get("bluntDamageReduceFromSoftArmor")),
                        }
                    )
                    # What the item is sold with (its preset) comes before the slot's own default
                    sold_with = next(
                        (
                            part["tpl"]
                            for part in presets.get(item_id, (None, []))[1]
                            if part["parent_tpl"] == item_id and (part["slot"] or "").lower() == (name_id or "").lower()
                        ),
                        None,
                    )
                    default_id = sold_with or insert_id
                    if default_id in self._item_set:
                        defaults.append({"holder_item_id": item_id, "slot_name_id": name_id, "item_id": default_id})
            if not armor_slots and (_number(props.get("armorClass")) or 0) > 0:
                pieces.append(
                    {
                        "holder_item_id": item_id,
                        "slot_name_id": None,
                        "insert_item_id": None,
                        "name": self.name(item_id),
                        "name_zh": self.name(item_id, "zh"),
                        "body_colliders": ",".join(props.get("armorColliders") or []) or None,
                        "plate_colliders": ",".join(props.get("armorPlateColliders") or []) or None,
                        **self._piece_stats(props),
                    }
                )

        # The attachments a helmet comes with, from its default preset, slot by slot
        for base_id, (_, parts) in presets.items():
            if self.armor_kind(base_id) is None:
                continue
            for part in parts:
                if part["parent_tpl"] != base_id or not part["slot"] or not part["slot"].startswith("mod_"):
                    continue
                if self.armor_kind(part["tpl"]) == "attachment":
                    defaults.append({"holder_item_id": base_id, "slot_name_id": part["slot"], "item_id": part["tpl"]})
        return pieces, plate_slots, defaults


# ----------------------------------------------------------------------
# Applying a snapshot to the main game's tarkov.db
# ----------------------------------------------------------------------

_FLOAT_EPS = 1e-4


def _values_differ(old, new) -> bool:
    if isinstance(old, (int, float)) and isinstance(new, (int, float)):
        return abs(old - new) > _FLOAT_EPS
    return old != new


def file_stamp(file_path: str) -> str:
    """Changes whenever the snapshot file does."""
    stat = os.stat(file_path)
    return f"{os.path.basename(file_path)}:{stat.st_mtime_ns}:{stat.st_size}"


# Bumped whenever this file reads a snapshot into tarkov.db differently, so a deploy applies
# the snapshot it already has again instead of waiting for new game data
APPLY_VERSION = 4


def applied_stamp(file_path: str) -> str:
    """What applied_snapshot()["stamp"] holds once this code has applied file_path."""
    return f"{file_stamp(file_path)}|apply{APPLY_VERSION}"


def _applied_file() -> str:
    from config import RUNTIME_DIR

    return os.path.join(RUNTIME_DIR, "game_snapshot_applied.json")


def applied_snapshot() -> dict:
    """{"stamp", "version", "detected", "applied_at"} of the snapshot tarkov.db last took
    its stats from, or {}."""
    try:
        with open(_applied_file(), encoding="utf-8") as f:
            value = json.load(f)
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


# The class of the armor sections built into a vest or helmet. tarkov.dev keeps them out of
# its items and so do we: they come with their holder, never on their own.
BUILT_IN_INSERTS = "BuiltInInserts"

ASSET_BASE = "https://assets.tarkov.dev"

# tarkov.dev's placeholder for an item it has no picture of; a weapon showing it is drawn by
# Kitbash! (routers/guns.py)
UNKNOWN_IMAGE_512 = f"{ASSET_BASE}/unknown-item-512.webp"


def asset_link(item_id: str, kind: str) -> str:
    return f"{ASSET_BASE}/{item_id}-{kind}.webp"


# An item the game data has and tarkov.dev doesn't is one tarkov.dev hasn't caught up on, for
# this long after we first saw it. Past that, tarkov.dev leaving it out is a choice (a dev
# item, a mounted gun, a bot's own magazine) and we leave it out too.
NEW_ITEM_DAYS = 7

# What the game names an item it never hands out, or one its developers test with
_UNUSED_NAME_MARKS = ("DO_NOT_USE", "DO NOT USE", "_dev", "_test")

# The worn gear a new item may be on its own; everything else has to fit one of these, a gun
# or something already listed
_WORN_KINDS = ("armor", "helmet", "rig", "eyewear")


def _seen_file() -> str:
    from config import RUNTIME_DIR

    return os.path.join(RUNTIME_DIR, "game_snapshot_new_items.json")


def _first_seen(candidates: set, now: float) -> dict:
    """When we first saw each of `candidates`, items the game data has and tarkov.db lacks.
    With no record yet everything already missing counts as long known, since a fresh
    install can't tell a new item from one tarkov.dev leaves out."""
    try:
        with open(_seen_file(), encoding="utf-8") as f:
            seen = json.load(f)["first_seen"]
        if not isinstance(seen, dict):
            raise ValueError
        start = now
    except (OSError, ValueError, KeyError, TypeError):
        seen, start = {}, 0.0
    added = {i: start for i in candidates if i not in seen}
    if added or not os.path.exists(_seen_file()):
        seen = {**seen, **added}
        try:
            tmp = _seen_file() + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({"first_seen": seen}, f)
            os.replace(tmp, _seen_file())
        except OSError as exc:
            logger.warning("Could not record the game snapshot's new items: %s", exc)
    return seen


def _contents(data: GameData, item_id: str) -> set:
    """Everything the item's slots, plate slots, chambers and magazine take."""
    props = data.props(item_id)
    out = set()
    for key in ("Slots", "Chambers", "Cartridges"):
        for slot in props.get(key) or []:
            if isinstance(slot, dict):
                for entry in GameData._slot_filter(slot).get("Filter") or []:
                    out.update(data.descendants(entry))
    return out


def new_items(data: GameData, present: set, now: float | None = None) -> list:
    """The ids of the game data's items tarkov.db should list and doesn't yet: weapons, mods,
    ammo and armor that appeared in the game data lately, and that a build or loadout can
    reach (a gun with its default preset, worn armor, or a part that fits one of those or
    something already listed)."""
    now = time.time() if now is None else now
    candidates = set()
    for item_id in data.item_ids:
        if item_id in present or data.is_a(item_id, BUILT_IN_INSERTS):
            continue
        nodes = data.nodes(item_id)
        if not (WEAPON in nodes or MOD in nodes or AMMO in nodes or data.armor_kind(item_id)):
            continue
        name = data.name(item_id)
        if not name or any(mark in name for mark in _UNUSED_NAME_MARKS):
            continue
        candidates.add(item_id)
    seen = _first_seen(candidates, now)
    fresh = {i for i in candidates if now - float(seen.get(i, 0)) < NEW_ITEM_DAYS * 86400}
    if not fresh:
        return []

    presets = data.default_presets()
    taken = [i for i in fresh if (data.is_a(i, WEAPON) and i in presets) or data.armor_kind(i) in _WORN_KINDS]
    reached = set()
    for holder in present:
        if holder in data._item_set:
            reached |= _contents(data, holder)
    out, queue = set(taken), list(taken)
    out |= fresh & reached
    queue += list(fresh & reached)
    while queue:
        for item_id in _contents(data, queue.pop()) & fresh:
            if item_id not in out:
                out.add(item_id)
                queue.append(item_id)
    return sorted(out)


def _new_item_row(data: GameData, item_id: str, columns: list) -> dict:
    """A tarkov.db row for an item only the game data has. Pictures are tarkov.dev's links,
    which it fills in once it has the item; a gun's is the placeholder, drawn by Kitbash!."""
    row = dict.fromkeys(columns)
    nodes = data.nodes(item_id)
    props = data.props(item_id)
    is_weapon = WEAPON in nodes
    row.update(
        id=item_id,
        name=data.name(item_id) or item_id,
        short_name=data.name(item_id, short=True) or None,
        name_zh=data.name(item_id, "zh") or None,
        short_name_zh=data.name(item_id, "zh", short=True) or None,
        ergonomics_modifier=0,
        recoil_modifier=0,
        base_ergonomics=0,
        is_weapon=is_weapon,
        is_ammo=AMMO in nodes,
        background_color=props.get("BackgroundColor"),
        category_ids=",".join(data.category_ids(item_id)) or None,
        armor_kind=data.armor_kind(item_id),
        icon_link=asset_link(item_id, "icon"),
        base_image_link=asset_link(item_id, "base-image"),
        # The item's own class, named by the game where it has a name for it
        attachment_category=data.en.get(f"{data.chain(item_id)[1]} Name") or (nodes[0] if nodes else None),
        attachment_category_zh=data.zh.get(f"{data.chain(item_id)[1]} Name") or None,
    )
    row.update(data.item_columns(item_id))
    if is_weapon:
        row["weapon_category"] = data.weapon_category(item_id)
        row["weapon_skill"] = data.weapon_skill(item_id)
        row["image_512_link"] = row["bare_image_512_link"] = UNKNOWN_IMAGE_512
        row["factory_attachment_ids"] = item_id
    return row


def _id_list(value) -> list:
    return [i for i in (value or "").split(",") if i]


def _joined(ids) -> str | None:
    return ",".join(dict.fromkeys(ids)) or None


# ----------------------------------------------------------------------
# Enemy health
# ----------------------------------------------------------------------

HEALTH_PARTS = ("Head", "Chest", "Stomach", "LeftArm", "RightArm", "LeftLeg", "RightLeg")

# Names for the enemies tarkov.dev doesn't list and the game has no name of its own for. A role
# that is in neither list only shows up when it's a boss or a follower (see _bot_name): what is
# left out that way is event variants nobody meets, some with thousands of HP.
BOT_NAMES = {
    "bossBullyBlackDiv": ("Black Div. Commander", "黑色军团指挥官"),
    "bossPovadyr": ("Povodyr", "Povodyr"),
    "bossScourgeEventLab": ("Scourge", "Scourge"),
    "followerPovadyr": ("Povodyr Guard", "Povodyr 护卫"),
    "followerPovadyrPhantom": ("Povodyr Phantom", "Povodyr 幽灵"),
    "followerScourgeEventLab": ("Scourge Guard", "Scourge 护卫"),
    "followerTagilla": ("Tagilla Guard", "Tagilla 护卫"),
    "followerZryachiy": ("Zryachiy Guard", "Zryachiy 护卫"),
    "sectantOni": ("Cultist Oni", "邪教徒鬼"),
    "sectantPredvestnik": ("Cultist Harbinger", "邪教徒先驱"),
    "sectantPrizrak": ("Cultist Ghost", "邪教徒幽灵"),
}


def _bot_name(role: str) -> tuple | None:
    """(English, Chinese) for a role tarkov.dev doesn't list, or None to leave it out."""
    if role in BOT_NAMES:
        return BOT_NAMES[role]
    for prefix, suffix, suffix_zh in (("boss", "", ""), ("follower", " Guard", " 护卫")):
        if role.startswith(prefix) and len(role) > len(prefix):
            name = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", " ", role.removeprefix(prefix))
            return name + suffix, name + suffix_zh
    return None


def bot_health_path(path: str) -> str | None:
    """The enemy health file that goes with the snapshot folder `path`, or None."""
    file_path = os.path.join(path, BOT_HEALTH_FILE) if path and os.path.isdir(path) else None
    return file_path if file_path and os.path.isfile(file_path) else None


def load_bot_health(file_path: str) -> dict:
    """{role: {part: max HP}} from an enemy health file, only the complete ones."""
    try:
        with open(file_path, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError) as exc:
        raise SnapshotError(f"unreadable enemy health {file_path}: {exc}") from exc
    bots = data.get("bots") if isinstance(data, dict) and data.get("format") == FORMAT else None
    if not isinstance(bots, dict):
        raise SnapshotError(f"{file_path} holds no enemy health we can read")
    out = {}
    for role, difficulties in bots.items():
        parts = difficulties.get("normal") if isinstance(difficulties, dict) else None
        values = {part: _number(parts.get(part)) for part in HEALTH_PARTS} if isinstance(parts, dict) else {}
        if values and all(value and value > 0 for value in values.values()):
            out[role] = {part: int(value) if value == int(value) else value for part, value in values.items()}
    return out


def apply_bot_health(db, file_path: str) -> int:
    """Give tarkov.db's enemies the game's own health, and add the ones tarkov.dev doesn't
    list. Names stay tarkov.dev's where it has one, and so does every enemy the file doesn't
    know. Returns how many enemies changed, and records which file was applied."""
    from models_armor import BotHealth

    rows = {row.id.lower(): row for row in db.query(BotHealth)}
    changed = 0
    for role, parts in load_bot_health(file_path).items():
        row = rows.get(role.lower())
        if row is None:
            name = _bot_name(role)
            if name is None:
                continue
            db.add(BotHealth(id=role, name=name[0], name_zh=name[1], parts=json.dumps(parts)))
        elif json.loads(row.parts) == parts:
            continue
        else:
            row.parts = json.dumps(parts)
        changed += 1
    db.commit()
    try:
        with open(_bot_health_applied_file(), "w", encoding="utf-8") as f:
            f.write(bot_health_stamp(file_path))
    except OSError as exc:  # applied either way; the next check applies it once more
        logger.warning("Enemy health: could not record what was applied: %s", exc)
    logger.info("Enemy health: %d changed from the game's own data.", changed)
    return changed


# Bumped whenever apply_bot_health or BOT_NAMES changes, so a deploy applies the file again
BOT_HEALTH_VERSION = 1


def bot_health_stamp(file_path: str) -> str:
    return f"{file_stamp(file_path)}|apply{BOT_HEALTH_VERSION}"


def _bot_health_applied_file() -> str:
    from config import RUNTIME_DIR

    return os.path.join(RUNTIME_DIR, "bot_health_applied.txt")


def bot_health_applied() -> str:
    """bot_health_stamp() of the file applied last, or an empty string."""
    try:
        with open(_bot_health_applied_file(), encoding="utf-8") as f:
            return f.read()
    except OSError:
        return ""


def apply_to_main_db(db, file_path: str) -> int:
    """Make tarkov.db the game's own data, from the snapshot. tarkov.dev is a step behind
    the game on patch day; a snapshot is the game's data itself.

    For every item the snapshot knows, its stats, names, conflicts, slots and what each
    takes, default preset and armor come from the game. Items the game added lately and
    tarkov.dev doesn't list yet are added (new_items). tarkov.dev stays the source of what
    the game data has no word on: pictures, prices and offers, traders, categories and
    weapon classes, and every item the snapshot doesn't know. Returns how many item values
    changed, and records which snapshot was applied."""
    from models_armor import ArmorDefaultInsert, ArmorPiece, ArmorPlateSlot
    from models_items import Item
    from models_slot_allowed import SlotAllowedItem
    from models_slots import Slot
    from models_weapon_presets import WeaponDefaultPreset

    data = GameData(load_snapshot(file_path))
    known = set(data.item_ids)
    items = db.query(Item).all()
    by_id = {item.id: item for item in items}

    added = new_items(data, set(by_id))
    columns = [c.name for c in Item.__table__.columns]
    for item_id in added:
        item = Item(**_new_item_row(data, item_id, columns))
        db.add(item)
        items.append(item)
        by_id[item_id] = item
    present = set(by_id)
    # The items whose data is the game's from here on
    ours = [item for item in items if item.id in known and not (data.is_a(item.id, AMMO) and not item.is_ammo)]
    ours_ids = {item.id for item in ours}

    # Slots, and what each takes
    slots_table, allowed_table = Slot.__table__, SlotAllowedItem.__table__
    kept_slots = [dict(r) for r in db.execute(slots_table.select()).mappings() if r["parent_item_id"] not in ours_ids]
    kept_slot_ids = {r["id"] for r in kept_slots}
    kept_allowed = [
        {"slot_id": r["slot_id"], "allowed_item_id": r["allowed_item_id"]}
        for r in db.execute(allowed_table.select()).mappings()
        if r["slot_id"] in kept_slot_ids
    ]
    slot_rows, allowed_rows = [], []
    for item_id in sorted(ours_ids):
        for slot in data.slots(item_id):
            if slot["id"] in kept_slot_ids:
                continue
            slot_rows.append(
                {
                    "id": slot["id"],
                    "parent_item_id": item_id,
                    "slot_name": slot["name"],
                    "slot_game_name": slot["name_id"],
                    "required": slot["required"],
                }
            )
            allowed_rows += [
                {"slot_id": slot["id"], "allowed_item_id": allowed}
                for allowed in dict.fromkeys(slot["allowed"])
                if allowed in present
            ]
    db.execute(allowed_table.delete())
    db.execute(slots_table.delete())
    if kept_slots + slot_rows:
        db.execute(slots_table.insert(), kept_slots + slot_rows)
    if kept_allowed + allowed_rows:
        db.execute(allowed_table.insert(), kept_allowed + allowed_rows)
    slot_ids = kept_slot_ids | {r["id"] for r in slot_rows}

    # Item columns
    changed_items = changed_values = 0
    for item in ours:
        values = dict(data.item_columns(item.id))
        # tarkov.dev works this label out itself (a flash round is "flashbang")
        values.pop("ammo_type", None)
        for column, lang, short in (
            ("name", "en", False),
            ("short_name", "en", True),
            ("name_zh", "zh", False),
            ("short_name_zh", "zh", True),
        ):
            name = data.name(item.id, lang, short)
            if name:
                values[column] = name
        if item.is_weapon:
            skill = data.weapon_skill(item.id)
            if skill:
                values["weapon_skill"] = skill
            # a weapon the handbook doesn't file keeps tarkov.dev's group
            values["weapon_category"] = data.handbook_weapon_category(item.id)
        conflicting_items, conflicting_slots = data.conflicts(item.id)
        values["conflicting_item_ids"] = _joined(i for i in conflicting_items if i in present)
        values["conflicting_slot_ids"] = _joined(s for s in conflicting_slots if s in slot_ids)
        changed = False
        for column, value in values.items():
            # None means the snapshot has no value, except where empty is the value
            if value is None and column not in NEUTRAL_AT_ONE and not column.startswith("conflicting_"):
                continue
            current = getattr(item, column)
            # tarkov.dev leaves a stat empty where the game says zero. That is no change,
            # and writing the zero would log one for every such item in the Stat Tracker.
            if current is None and not value:
                continue
            if _values_differ(current, value):
                setattr(item, column, value)
                changed = True
                changed_values += 1
        changed_items += changed

    # Default presets: each gun's factory parts, and the preset the optimizer prices it as
    presets = data.default_presets()
    preset_ids = {row.weapon_id: row for row in db.query(WeaponDefaultPreset).all()}
    for weapon in ours:
        if not weapon.is_weapon or weapon.id not in presets:
            continue
        preset_id, parts = presets[weapon.id]
        part_ids, dropped = [weapon.id], set()
        for part in parts:
            if part["tpl"] == weapon.id and part["parent_tpl"] is None:
                continue
            # A part tarkov.db doesn't list takes everything mounted on it along
            if part["tpl"] not in present or part["parent_tpl"] in dropped:
                dropped.add(part["tpl"])
                continue
            part_ids.append(part["tpl"])
        before = set(_id_list(weapon.factory_attachment_ids))
        weapon.factory_attachment_ids = ",".join(part_ids)
        current = preset_ids.get(weapon.id)
        if current is None:
            db.add(WeaponDefaultPreset(weapon_id=weapon.id, preset_id=preset_id))
        elif current.preset_id != preset_id:
            current.preset_id = preset_id
        # tarkov.dev's picture shows its own idea of the factory gun: one built otherwise is
        # drawn by Kitbash!
        if before and before != set(part_ids) and weapon.image_512_link != UNKNOWN_IMAGE_512:
            weapon.image_512_link = UNKNOWN_IMAGE_512
            weapon.preset_icon_link = None

    # The factory figures, from the parts' stats as they now are
    for weapon in items:
        if not weapon.is_weapon or not weapon.factory_attachment_ids:
            continue
        total_weight = weapon.weight or 0
        total_ergo = weapon.base_ergonomics or 0
        total_recoil_modifier = 0.0
        for part_id in weapon.factory_attachment_ids.split(","):
            part = by_id.get(part_id)
            if part is None or part_id == weapon.id:
                continue
            total_weight += part.weight or 0
            total_ergo += part.ergonomics_modifier or 0
            total_recoil_modifier += part.recoil_modifier or 0
        weapon.factory_weight = total_weight
        weapon.factory_ergonomics = total_ergo
        if weapon.recoil_vertical is not None:
            weapon.factory_recoil_vertical = round(weapon.recoil_vertical * (1 + total_recoil_modifier))
        if weapon.recoil_horizontal is not None:
            weapon.factory_recoil_horizontal = round(weapon.recoil_horizontal * (1 + total_recoil_modifier))

    # Armor: the pieces and plate slots of every armor item the game data knows, and each
    # slot's default where the game says one
    pieces, plate_slots, defaults = data.armor_rows()
    armor_holders = {i for i in ours_ids if data.armor_kind(i)}
    pieces = [p for p in pieces if p["holder_item_id"] in armor_holders]
    plate_slots = [p for p in plate_slots if p["holder_item_id"] in armor_holders]
    for plate_slot in plate_slots:
        plate_slot["allowed_plate_ids"] = _joined(i for i in _id_list(plate_slot["allowed_plate_ids"]) if i in present)
    defaults = [d for d in defaults if d["holder_item_id"] in armor_holders and d["item_id"] in present]
    default_keys = {(d["holder_item_id"], d["slot_name_id"]) for d in defaults}
    db.query(ArmorPiece).filter(ArmorPiece.holder_item_id.in_(armor_holders)).delete(synchronize_session=False)
    db.query(ArmorPlateSlot).filter(ArmorPlateSlot.holder_item_id.in_(armor_holders)).delete(synchronize_session=False)
    for row in db.query(ArmorDefaultInsert).all():
        if (row.holder_item_id, row.slot_name_id) in default_keys:
            db.delete(row)
    db.flush()
    if pieces:
        db.execute(ArmorPiece.__table__.insert(), pieces)
    if plate_slots:
        db.execute(ArmorPlateSlot.__table__.insert(), plate_slots)
    if defaults:
        db.execute(ArmorDefaultInsert.__table__.insert(), defaults)
    db.commit()

    record = {
        "stamp": applied_stamp(file_path),
        "version": data.snapshot.get("version"),
        "detected": data.snapshot.get("detected"),
        "applied_at": time.time(),
        "added_items": added,
    }
    try:
        tmp = _applied_file() + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(record, f)
        os.replace(tmp, _applied_file())
    except OSError as exc:
        logger.warning("Could not record the applied game snapshot: %s", exc)
    logger.info(
        "Game snapshot %s applied: %d value(s) on %d item(s) differed from tarkov.dev; %d new item(s), "
        "%d slot(s), %d armor piece(s), %d plate slot(s).",
        record["version"] or os.path.basename(file_path),
        changed_values,
        changed_items,
        len(added),
        len(slot_rows),
        len(pieces),
        len(plate_slots),
    )
    return changed_values
