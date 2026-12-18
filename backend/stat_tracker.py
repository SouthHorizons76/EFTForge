"""The Stat Tracker's record: the tracked stats as they last were, in stat_snapshot.json,
and the change log rows for what differs from them now.

Both ways tarkov.db's item data changes log here: the tarkov.dev sync, and the newest game
data snapshot applied between syncs (services/snapshots.py), so a change shows up when
the game data has it, not at the next sync.
"""

import json
import logging
import os
from datetime import datetime, timezone

from config import RUNTIME_DIR
from models_items import Item
from models_slot_allowed import SlotAllowedItem
from models_stat_changelog import StatChangeLog

logger = logging.getLogger(__name__)

# The last known tracked stats, kept across DB resets (reset.py deletes tarkov.db before
# the sync): written after every change of the data, read before the next one
SNAPSHOT_FILE = os.path.join(RUNTIME_DIR, "stat_snapshot.json")

# Stats tracked per category. Changes to these fields are logged on every sync.
_WEAPON_STATS = [
    "recoil_vertical",
    "recoil_horizontal",
    "base_ergonomics",
    "center_of_impact",
    "weight",
]
_ATTACHMENT_STATS = [
    "ergonomics_modifier",
    "recoil_modifier",
    "accuracy_modifier",
    "weight",
    "heat_factor",
    "cooling_factor",
    "durability_burn_factor",
    "velocity_modifier",
    "loudness",
]
_AMMO_STATS = [
    "ammo_damage",
    "penetration_power",
    "armor_damage",
    "velocity",
    "fragmentation_chance",
    "heat_factor",
    "durability_burn_factor",
]
# Tolerance for float comparisons (avoids noise from floating-point representation)
_FLOAT_EPS = 1e-4


def snapshot_items(db) -> dict:
    """Every tracked stat of the weapons, attachments and ammo in tarkov.db."""
    attachment_ids = {row[0] for row in db.query(SlotAllowedItem.allowed_item_id).distinct().all()}

    snapshot = {}
    for item in db.query(Item).all():
        if item.is_weapon:
            tracked = _WEAPON_STATS
        elif not item.is_ammo and item.id in attachment_ids:
            tracked = _ATTACHMENT_STATS
        elif item.is_ammo:
            tracked = _AMMO_STATS
        else:
            continue
        snapshot[item.id] = {
            "name": item.name,
            "stats": {s: getattr(item, s) for s in tracked},
        }
    return snapshot


def _floats_differ(a, b) -> bool:
    """Return True if two nullable float values are meaningfully different."""
    if a is None and b is None:
        return False
    if a is None or b is None:
        return True
    return abs(a - b) > _FLOAT_EPS


_NOT_YET_TRACKED = (
    object()
)  # sentinel: distinguishes "stat wasn't tracked in the old snapshot" from "stat was tracked and its value was null"

# stat_name used to flag a changelog row as "brand new item" rather than a stat
# diff - old_value/new_value are left null and the frontend renders it distinctly.
NEW_ITEM_STAT = "new_item"


def build_change_logs(db, snapshot: dict, sync_source: str, sync_time: datetime) -> list:
    """The change log rows for every tracked stat that differs from `snapshot`."""
    if not snapshot:
        return []

    items = db.query(Item).filter(Item.id.in_(list(snapshot.keys()))).all()
    logs = []

    for item in items:
        prev = snapshot[item.id]
        if item.is_weapon:
            tracked = _WEAPON_STATS
        elif item.is_ammo:
            tracked = _AMMO_STATS
        else:
            tracked = _ATTACHMENT_STATS

        for stat in tracked:
            old_val = prev["stats"].get(stat, _NOT_YET_TRACKED)
            if old_val is _NOT_YET_TRACKED:
                # This stat wasn't part of the tracked list when the snapshot was taken (e.g. a
                # newly-added stat like heat_factor) - not a real in-game change, skip it so the
                # first sync after adding a new tracked stat doesn't flood the tracker.
                continue
            new_val = getattr(item, stat)
            if _floats_differ(old_val, new_val):
                logs.append(
                    StatChangeLog(
                        item_id=item.id,
                        item_name=prev["name"],
                        stat_name=stat,
                        old_value=old_val,
                        new_value=new_val,
                        detected_at=sync_time,
                        sync_source=sync_source,
                    )
                )

    return logs


def build_new_item_logs(db, snapshot: dict, sync_source: str, sync_time: datetime) -> list:
    """Flag items that exist now but weren't in the pre-sync snapshot as brand new
    additions (new weapon, attachment, or ammo added to the game/DB), so the tracker
    can surface them even though there's no prior value to diff against.

    Skipped entirely when snapshot is empty (first-ever sync / snapshot file missing)
    so that run doesn't log every single item in the DB as "new".
    """
    if not snapshot:
        return []

    attachment_ids = {row[0] for row in db.query(SlotAllowedItem.allowed_item_id).distinct().all()}

    logs = []
    for item in db.query(Item).all():
        if item.id in snapshot:
            continue
        if not (item.is_weapon or item.is_ammo or item.id in attachment_ids):
            continue
        logs.append(
            StatChangeLog(
                item_id=item.id,
                item_name=item.name,
                stat_name=NEW_ITEM_STAT,
                old_value=None,
                new_value=None,
                detected_at=sync_time,
                sync_source=sync_source,
            )
        )
    return logs


def load_snapshot() -> dict:
    """Load the last-known item stats from disk (survives DB resets)."""
    if not os.path.exists(SNAPSHOT_FILE):
        return {}
    try:
        with open(SNAPSHOT_FILE, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception as e:
        logger.warning("Could not read snapshot file - starting fresh. Reason: %s", e)
        return {}


def save_snapshot(db) -> None:
    """Write current item stats to disk so the next sync can diff against them."""
    snapshot = snapshot_items(db)
    try:
        with open(SNAPSHOT_FILE, "w", encoding="utf-8") as f:
            json.dump(snapshot, f)
        logger.info("Snapshot saved (%d items).", len(snapshot))
    except Exception as e:
        logger.warning("Could not write snapshot file: %s", e)


def record(db, changelog_db, before: dict, sync_source: str, sync_time: datetime | None = None) -> int:
    """Log what changed since `before` (load_snapshot() as it was before the change) and
    keep the stats as they are now for the next diff. Returns how many rows were logged."""
    sync_time = sync_time or datetime.now(timezone.utc)
    logs = build_change_logs(db, before, sync_source, sync_time)
    logs += build_new_item_logs(db, before, sync_source, sync_time)
    if logs:
        changelog_db.bulk_save_objects(logs)
        changelog_db.commit()
    save_snapshot(db)
    return len(logs)
