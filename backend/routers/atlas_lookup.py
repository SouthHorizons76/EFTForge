"""Atlas player lookup: find players by nickname, and one player's profile and equipped gear.

Lookups come from Atlas' upstream provider. We only forward to it, at ATLAS_LOOKUP_URL
(e.g. http://127.0.0.1:8765, through an SSH tunnel when testing locally), add each item's
icon, picture and inventory tint from tarkov.db, and have Kitbash! draw each equipped weapon
and helmet as built (build_images, as for build previews). A drawing goes out as its own address,
/atlas/api/lookup-art/<hash of what's drawn>, kept on disk and cached for a year by EdgeOne and
browsers, so a mode switch, a second visit or another player with the same build downloads
nothing again. It sits outside /atlas/api/lookup on purpose: nginx's flood limit there would
count each picture of a profile as a lookup. Each weapon also gets the
builder's own build payload ({v, g, p, a} as build-codes.js encodes it), so the page can open
it in the builder with ?build=. The provider answers with name, side, level, prestige, league
rank and edition, ending, overall stats, achievements, skills and weapon mastering, seasonal
modifiers, season progress, the favorite items and the equipped gear, each piece with
what's attached to it (`children`). We add `pastNames`, the names Atlas has seen the account
use before (services/player_index.past_names). Every profile's numbers are kept for Atlas'
leaderboards and trends (services/player_stats.record). Favorite weapons get their drawing and builder payload
like equipped ones, and each weapon mastering the icon and names of the first of its weapons
tarkov.db knows (`weapon`). Kitbash! also draws the player's character from the provider's
`customization` (head, body and feet suits) and the worn gear, face shields and NVGs as the
player left them: `character` has a headshot and a full-body address, kept like the drawings.
With Kitbash!'s render service (KITBASH_RENDER_URL) it also has `full3d`: the full body in 3D,
every carried weapon drawn where the game puts it and one in the hands, in the game's own hold
or a custom pose. Its pictures are /atlas/api/lookup-render/<spec>/<weapon in hand>/<pose>:
the spec (what the character wears and carries) is kept on disk by its hash, so the address
names exactly one picture; each is drawn on first request (only those count against the IP's
render allowance), then kept and cached like the drawings.

Every lookup names a game mode (season, pvp, pve or arena; pvp by default), which the provider
answers from that mode's own account; Arena's profile has its own fields (arenaStats, battlePasses).
A mode whose servers have closed (atlas_health.CLOSED_MODES, PvP Season between seasons) answers
410 "closed" at once, without asking the provider or counting against anyone's allowance.

/atlas/api/lookup/banned guesses whether an account is banned (ban_guess), so other sites
don't each redo the guess with their own mistakes.

Open to everyone. services/lookup_guard.py rate limits each IP (shared by every worker), caps the
lookups in flight at once and keeps finished answers for a minute; a cached answer costs the
asker nothing. Another site's server (a chat bot answering its users, say) can send an Atlas key
the way the change set feed takes one (X-Atlas-Key or "Authorization: Bearer atl_..."): its
lookups then count against the key's own allowance instead of its IP's, may only hold a few of
the slots, and stop the moment the key is revoked. The key is optional; a wrong one is a 403. Only a known error code goes back to the browser: the provider's own messages
and why it couldn't be reached go to the log. Without ATLAS_LOOKUP_URL it answers 503.
"""

import hashlib
import http.client
import json
import logging
import os
import queue
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from concurrent.futures import TimeoutError as FuturesTimeout
from functools import partial

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, RedirectResponse, StreamingResponse
from sqlalchemy.orm import Session

import build_images
from build_images import build_image_key, loaded_image_key
from config import RUNTIME_DIR
from models_armor import ArmorPiece
from models_items import Item
from models_slots import Slot
from routers import atlas, atlas_status, images
from routers.shared import get_client_ip, get_db
from services import atlas_health, lookup_guard, player_index, player_stats

_logger = logging.getLogger(__name__)

router = APIRouter()

ATLAS_LOOKUP_URL = os.environ.get("ATLAS_LOOKUP_URL", "").strip().rstrip("/")
# the provider paces lookups, further apart while the game refuses them (up to 12 s), so one may
# wait a while for its turn behind a few others
LOOKUP_TIMEOUT_SECONDS = 60
FAVORITE_WEAPON_LIMIT = 6  # favorite weapons drawn per lookup, so a long list stays quick
_ACCOUNT_RE = re.compile(r"^[0-9]{1,12}$")
_NICKNAME_RE = re.compile(r"^[A-Za-z0-9_.-]{3,15}$")
# Kitbash! drawings by the hash of what's drawn, served by /atlas/api/lookup-art. A built rifle
# is about 10 to 20 KB, so the cap holds over ten thousand; past it the least recently used go first.
ART_DIR = os.path.join(RUNTIME_DIR, "lookup_art")
ART_URL = "/atlas/api/lookup-art"
ART_DIR_BYTES = 1024 * 1024 * 1024  # 3D full bodies are about 75 KB each, the drawings 10 to 20
# 3D full body specs (render_character3d), by the hash of what the character wears and carries
SPEC_DIR = os.path.join(RUNTIME_DIR, "lookup_specs")
SPEC_DIR_BYTES = 64 * 1024 * 1024
RENDER_URL = "/atlas/api/lookup-render"
# The weapon slots the 3D full body draws (Kitbash!'s kitbash/character.py WEAPON_SLOTS)
CHARACTER3D_WEAPON_SLOTS = ("FirstPrimaryWeapon", "SecondPrimaryWeapon", "Holster", "Scabbard")
_POSE_RE = re.compile(r"[a-z0-9_]{1,40}")
ART_PRUNE_EVERY = 50  # stores between checks of the folder's size
_ART_NAME_RE = re.compile(r"[0-9a-f]{32}")
_art_lock = threading.Lock()
_art_stores = 0
# The equipment slots a character render dresses the player in (Kitbash!'s kitbash/character.py
# WORN), and the equipment root they hang from, under a made-up id
CHARACTER_SLOTS = ("ArmorVest", "TacticalVest", "Backpack", "Headwear", "Earpiece", "Eyewear", "FaceCover", "ArmBand")
CHARACTER_ROOT = "0" * 24
# The full body also holds a gun in its hand: the first of these the player carries (Kitbash!'s
# HANDS). The headshot never shows it, so it is left out of the headshot's items and address.
CHARACTER_GUN_SLOTS = ("FirstPrimaryWeapon", "SecondPrimaryWeapon", "Holster")
# The game modes a lookup can be for; the provider needs an account for each
LOOKUP_MODES = ("season", "pvp", "pve", "arena")
# The error codes the page knows (atlas-lookup.js errorInfo); anything else goes out as "lookup"
PUBLIC_ERRORS = {
    "session",
    "backend",
    "not_found",
    "no_profile",
    "mode",
    "bad_account",
    "bad_nickname",
    "unsearchable_name",
    "rate",
    "busy",
    "closed",
}
# Provider codes Atlas' status keeps as they are, though the browser only ever gets "lookup" for
# them: "network" is the game server not answering at all, which is how the game's own outages show
STATUS_ONLY_ERRORS = {"unreachable", "network", "not_ready", "internal"}


def _tpls(nodes: list) -> set[str]:
    out = set()
    for n in nodes:
        out.add(n.get("tpl"))
        out.update(a.get("tpl") for a in n.get("ammo") or [])
        out |= _tpls(n.get("children") or [])
    return {t for t in out if isinstance(t, str)}


def _add_art(nodes: list, items: dict[str, Item]) -> None:
    """Each item's icon, picture and the game's inventory tint behind it, when tarkov.db has them,
    for it and everything attached to it."""
    for n in nodes:
        item = items.get(n.get("tpl"))
        n["icon"] = item.icon_link if item else None
        n["image"] = (item.base_image_link or item.image_512_link) if item else None
        n["bg"] = item.background_color if item else None
        for a in n.get("ammo") or []:
            ammo = items.get(a.get("tpl"))
            a["icon"] = ammo.icon_link if ammo else None
        _add_art(n.get("children") or [], items)


def builder_payload(node: dict, db: Session) -> dict:
    """The weapon as the builder's share payload: pairs of (our slot id, item) in breadth-first
    order, as collectSlotPairs walks a build. Every attached part gets the builder's own
    slot_name to show; a part whose slot tarkov.db doesn't know is left out with its subtree,
    and the payload says it's incomplete."""
    pairs, complete = [], True
    queue = [node]
    while queue:
        parent = queue.pop(0)
        children = [c for c in parent.get("children") or [] if c.get("slot") != "patron_in_weapon"]
        if not children:
            continue
        slots = {
            s.slot_game_name: s
            for s in db.query(Slot).filter(Slot.parent_item_id == parent["tpl"], Slot.slot_game_name.isnot(None))
        }
        for child in children:
            slot = slots.get(child.get("slot"))
            if slot is None:
                complete = False
                continue
            child["slot_name"] = slot.slot_name
            child["slot_id"] = slot.id
            pairs.append([slot.id, child["tpl"]])
            queue.append(child)
    payload = {"v": 1, "g": node["tpl"], "p": pairs}
    ammo = _first_ammo(node)
    if ammo:
        payload["a"] = ammo
    return {"payload": payload, "complete": complete}


def armor_class(node: dict, db: Session) -> int | None:
    """The class a worn piece shows, as the Ballistics Workbench badges it (armor-sim.js
    _wornClass): the best of the item's own armor and everything in it (plates, helmet parts)."""
    tpls = {node["tpl"]} | {n["tpl"] for n in _walk(node)}
    best = max(
        (p.armor_class or 0 for p in db.query(ArmorPiece).filter(ArmorPiece.holder_item_id.in_(tpls))), default=0
    )
    return best or None


def _walk(node: dict):
    for child in node.get("children") or []:
        yield child
        yield from _walk(child)


def _instance_id(path: str) -> str:
    return hashlib.sha256(path.encode()).hexdigest()[:24]


def build_items(node: dict) -> list[dict]:
    """A gear tree from the upstream provider as the SPT-format items Kitbash! draws: the root in the
    "hideout" slot, then every attached part, breadth first. Rounds are left out; the
    render loads them itself."""
    root_id = _instance_id(node["tpl"] + ":root")
    items = [{"_id": root_id, "_tpl": node["tpl"], "slotId": "hideout", "parentId": "hideout"}]
    queue = [(node, root_id)]
    while queue:
        parent, parent_id = queue.pop(0)
        for child in parent.get("children") or []:
            if child.get("slot") == "patron_in_weapon":
                continue
            child_id = _instance_id(f"{parent_id}/{child['slot']}:{child['tpl']}")
            items.append({"_id": child_id, "_tpl": child["tpl"], "slotId": child["slot"], "parentId": parent_id})
            queue.append((child, child_id))
    return items


def _first_ammo(node: dict) -> str | None:
    for a in node.get("ammo") or []:
        return a.get("tpl")
    for child in node.get("children") or []:
        found = _first_ammo(child)
        if found:
            return found
    return None


def render(node: dict, item: Item) -> str | None:
    """The address of the weapon or helmet as built (see ART_URL), or None when Kitbash! can't
    draw it. One drawn before is reused as it is, without drawing it again."""
    if images._imggen_disabled or not build_images.available():
        return None
    weapon = bool(item.is_weapon)
    if not (weapon or item.armor_kind == "helmet"):
        return None
    items = build_items(node)
    ammo = _first_ammo(node) if weapon else None
    if not weapon:  # face shields down, as the Ballistics Workbench draws helmets
        items = [items[0]] + [{**i, "upd": {"Togglable": {"On": True}}} for i in items[1:]]
    try:
        key = loaded_image_key(build_image_key(node["tpl"], items), ammo, None) + ("" if weapon else ":on")
        name = hashlib.sha256(key.encode()).hexdigest()[:32]
        path = os.path.join(ART_DIR, name + ".webp")
        if os.path.isfile(path):
            os.utime(path)  # recently used, so pruning keeps it
        else:
            data, _ = build_images.render_webp(key, items, ammo, None)
            _store_art(path, data)
    except (ValueError, build_images.Unrenderable) as exc:
        _logger.info("atlas lookup: Kitbash! can't draw %s: %s", node["tpl"], exc)
        return None
    except OSError as exc:
        _logger.warning("atlas lookup: couldn't keep a drawing: %s", exc)
        return None
    return f"{ART_URL}/{name}"


def character_items(slots: list, gun: bool = False) -> list[dict]:
    """The worn gear (CHARACTER_SLOTS) as the SPT-format items Kitbash! dresses a character in,
    each switch as the player left it (face shields and NVGs up or down). With gun, also the gun
    the full body holds, with everything on it."""
    roots = [slot for slot in slots if slot.get("slot") in CHARACTER_SLOTS]
    if gun:
        held = next((s for want in CHARACTER_GUN_SLOTS for s in slots if s.get("slot") == want), None)
        if held is not None:
            roots.append(held)
    return _profile_items(roots)


def _profile_items(roots: list) -> list[dict]:
    """Equipment slots and what hangs on them as SPT-format items under CHARACTER_ROOT."""
    items = []
    queue = [(slot, CHARACTER_ROOT) for slot in roots]
    while queue:
        node, parent_id = queue.pop(0)
        if not isinstance(node.get("tpl"), str) or not isinstance(node.get("slot"), str):
            continue
        item_id = _instance_id(f"{parent_id}/{node['slot']}:{node['tpl']}")
        item = {"_id": item_id, "_tpl": node["tpl"], "slotId": node["slot"], "parentId": parent_id}
        if isinstance(node.get("on"), bool):
            item["upd"] = {"Togglable": {"On": node["on"]}}
        items.append(item)
        queue.extend((child, item_id) for child in node.get("children") or [])
    return items


def render_character(body: dict) -> dict | None:
    """Addresses of the player's character drawn by Kitbash!, by view (headshot, full), as
    ART_URL keeps them; a view Kitbash! can't draw is None, and None when it draws neither."""
    customization = body.get("customization")
    if not isinstance(customization, dict) or images._imggen_disabled or not build_images.available():
        return None
    slots = body.get("slots") or []
    out = {}
    for view in build_images.CHARACTER_VIEWS:
        out[view] = None
        items = character_items(slots, gun=view == "full")
        try:
            key = build_images.character_key(view, customization, items)
            if key is None:
                continue
            name = hashlib.sha256(f"character:{key}".encode()).hexdigest()[:32]
            path = os.path.join(ART_DIR, name + ".webp")
            if os.path.isfile(path):
                os.utime(path)  # recently used, so pruning keeps it
            else:
                _store_art(path, build_images.render_character_webp(view, customization, items))
            out[view] = f"{ART_URL}/{name}"
        except build_images.Unrenderable as exc:
            _logger.info("atlas lookup: Kitbash! can't draw the character (%s): %s", view, exc)
        except OSError as exc:
            _logger.warning("atlas lookup: couldn't draw or keep a character (%s): %s", view, exc)
    return out if any(out.values()) else None


def render_character3d(body: dict, items: dict[str, Item] | None = None) -> dict | None:
    """The 3D full body (Kitbash!'s render service), or None without one: the spec it's drawn from
    (kept under SPEC_DIR by its hash), the weapon in hand by default and every weapon the page
    can put there, the poses for each, and the default picture's address. Nothing is drawn yet:
    the picture is drawn when its address is first asked for."""
    customization = body.get("customization")
    if not isinstance(customization, dict) or images._imggen_disabled or not build_images.character3d_available():
        return None
    slots = body.get("slots") or []
    parts = {p: customization.get(p) for p in ("head", "body", "feet")}
    worn = _profile_items([s for s in slots if s.get("slot") in CHARACTER_SLOTS])
    weapons = {}
    for slot in slots:
        if slot.get("slot") in CHARACTER3D_WEAPON_SLOTS and isinstance(slot.get("tpl"), str):
            weapons[slot["slot"]] = _profile_items([slot])
    try:
        return keep_character3d(parts, worn, weapons, items)
    except (build_images.Unrenderable, KeyError, ValueError) as exc:
        _logger.info("atlas lookup: Kitbash! can't set up the 3D full body: %s", exc)
        return None
    except OSError as exc:
        _logger.warning("atlas lookup: couldn't keep a 3D full body spec: %s", exc)
        return None


def _held_tpl(weapons: dict, hand: str | None) -> str | None:
    """The template of the weapon in `hand` (a weapon slot), which some custom poses hide for."""
    its = weapons.get(hand) if hand else None
    return its[0].get("_tpl") if its and isinstance(its[0], dict) else None


def keep_character3d(parts: dict, worn: list, weapons: dict, items: dict[str, Item] | None) -> dict | None:
    """Make the render service's spec for a character and keep it under SPEC_DIR by its hash:
    parts {head, body, feet}, worn the gear as SPT-format items under CHARACTER_ROOT, weapons
    {slot: its items}. The spec's id, the weapon in hand by default and every weapon that can
    go there, the poses for each, and the default picture's address; None when nothing of it
    can be drawn. Raises Unrenderable, KeyError or ValueError for what Kitbash! can't set up,
    OSError when the spec can't be kept. Shared with the image generator's character builder."""
    spec = build_images.character3d_spec(parts, worn, weapons, None, None)
    if not spec["outfit"]["pieces"]:
        return None
    # each weapon's category (tarkov.db), which some custom poses aren't offered for; kept
    # with the spec, so the picture endpoint checks a pose the same way
    categories = {}
    for h, its in weapons.items():
        item = (items or {}).get(its[0]["_tpl"])
        if item is not None and item.weapon_category:
            categories[h] = item.weapon_category
    spec["categories"] = categories
    # what the 2D headshot (the image generator's avatar) is drawn from, kept beside it
    headshot = {"customization": parts, "equipment": worn}
    # the id goes into the picture's address, which the CDN keeps for a year, so it covers
    # the bake and CHARACTER3D_VERSION too: a new look has to be a new address. It covers the
    # headshot as well: two characters the 3D bake draws the same can still differ in 2D (an
    # item the bake leaves out), and each has to get its own avatar
    name = hashlib.sha256(
        (build_images.character3d_key(spec) + json.dumps(headshot, sort_keys=True, separators=(",", ":"))).encode()
    ).hexdigest()[:32]
    path = os.path.join(SPEC_DIR, name + ".json")
    if os.path.isfile(path):
        os.utime(path)
    else:
        _store_spec(path, {**spec, "headshot": headshot})
    hand = build_images.character3d_default_hand(weapons)
    hands = [h for h in CHARACTER3D_WEAPON_SLOTS if h in weapons] + [None]
    poses = {h or "none": build_images.character3d_poses(h, categories.get(h), _held_tpl(weapons, h)) for h in hands}
    return {
        "spec": name,
        "hand": hand,
        # whether the image generator's helmet attachments switch changes anything
        "toggles": build_images.helmet_hinged(worn),
        "weapons": [{"slot": h, "tpl": weapons[h][0]["_tpl"]} for h in hands if h],
        "poses": {h: [{**p, "id": p["id"] or "default"} for p in ps] for h, ps in poses.items()},
        "url": f"{RENDER_URL}/{name}/{hand or 'none'}/default",
    }


def keep_trader3d(trader: str, piece: str) -> dict:
    """keep_character3d for a trader: the one piece Kitbash!'s library draws them whole with, on
    the player's skeleton, holding nothing. Kept with `trader` in place of what a headshot is
    drawn from, since Kitbash!'s 2D sprites have no traders: their avatar is drawn in 3D."""
    spec = {
        "outfit": {"pieces": [piece], "holster": None},
        "loadout": {"hand": None, "backpack": None, "weapons": {}},
        "pose": None,
    }
    name = hashlib.sha256(build_images.character3d_key(spec).encode()).hexdigest()[:32]
    path = os.path.join(SPEC_DIR, name + ".json")
    if os.path.isfile(path):
        os.utime(path)
    else:
        _store_spec(path, {**spec, "categories": {}, "trader": trader})
    poses = build_images.character3d_poses(None, None)
    return {
        "spec": name,
        "hand": None,
        "weapons": [],
        "poses": {"none": [{**p, "id": p["id"] or "default"} for p in poses]},
        "url": f"{RENDER_URL}/{name}/none/default",
    }


def is_trader(spec: str) -> bool:
    """Whether a kept spec is a trader's (keep_trader3d); False for one not kept, which whatever
    draws it next answers 404 for."""
    try:
        return bool(_spec_file(spec).get("trader"))
    except HTTPException:
        return False


def _spec_file(spec: str) -> dict:
    """A kept spec's file, or 404."""
    if not _ART_NAME_RE.fullmatch(spec):
        raise HTTPException(status_code=404, detail="Not found")
    root = os.path.realpath(SPEC_DIR)
    path = os.path.realpath(os.path.join(root, spec + ".json"))
    if not path.startswith(root + os.sep) or not os.path.isfile(path):
        raise HTTPException(status_code=404, detail="Not found")
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        raise HTTPException(status_code=404, detail="Not found")


# What the image generator's "see face" avatar leaves off: everything on the head
FACE_SLOTS = ("Headwear", "Earpiece", "Eyewear", "FaceCover")


def bare_face(equipment: list) -> list:
    """The worn items without FACE_SLOTS' pieces and everything on them."""
    gone = {it.get("_id") for it in equipment if it.get("slotId") in FACE_SLOTS}
    while True:
        more = {it.get("_id") for it in equipment if it.get("parentId") in gone} - gone
        if not more:
            break
        gone |= more
    return [it for it in equipment if it.get("_id") not in gone]


def with_helmet(equipment: list, on: bool) -> list:
    """The worn items with everything on the helmet switched on (face shields and NVGs down) or
    off (up), as TogglableComponent.On; the rest as it was."""
    under = {it.get("_id") for it in equipment if it.get("slotId") == "Headwear"}
    while True:
        more = {it.get("_id") for it in equipment if it.get("parentId") in under} - under
        if not more:
            break
        under |= more
    out = []
    for it in equipment:
        if it.get("_id") in under and it.get("slotId") != "Headwear":
            it = {**it, "upd": {**(it.get("upd") or {}), "Togglable": {"On": on}}}
        out.append(it)
    return out


def spec_outfit(spec: str) -> tuple[dict, list]:
    """A kept spec's (customization, worn items), as its headshot is drawn from; 404 for a spec
    kept before it had them."""
    shot = _spec_file(spec).get("headshot")
    if not isinstance(shot, dict):
        raise HTTPException(status_code=404, detail="Not found")
    return shot.get("customization") or {}, shot.get("equipment") or []


def draw_headshot(spec: str, take, face: bool = False, helmet: bool | None = None) -> str:
    """The name (under ART_URL) of a kept spec's character as Kitbash!'s 2D headshot at its full
    baked size, the image generator's avatar; drawn now if it never was, take() first only then.
    face: without anything on the head (FACE_SLOTS), so the face shows. helmet: everything on the
    helmet switched on or off (with_helmet), None as worn."""
    customization, equipment = spec_outfit(spec)
    if face:
        equipment = bare_face(equipment)
    elif helmet is not None:
        equipment = with_helmet(equipment, helmet)
    key = build_images.character_key("headshot", customization, equipment)
    if key is None:
        raise HTTPException(status_code=422, detail={"error": "character"})
    name = hashlib.sha256(f"avatar:{key}".encode()).hexdigest()[:32]
    art = os.path.join(ART_DIR, name + ".webp")
    if os.path.isfile(art):
        os.utime(art)
        return name
    take()
    try:
        _store_art(art, build_images.render_character_webp("headshot", customization, equipment, full_size=True))
    except build_images.Unrenderable as exc:
        _logger.warning("atlas image gen: Kitbash! couldn't draw a headshot: %s", exc)
        raise HTTPException(status_code=422, detail={"error": "character"})
    return name


def _store_spec(path: str, spec: dict) -> None:
    os.makedirs(SPEC_DIR, exist_ok=True)
    tmp = f"{path}.{os.getpid()}.{threading.get_ident()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(spec, f, separators=(",", ":"))
    os.replace(tmp, path)
    with _art_lock:
        if _art_stores % ART_PRUNE_EVERY == 0:
            _prune(SPEC_DIR, ".json", SPEC_DIR_BYTES)


def _store_art(path: str, data: bytes) -> None:
    """Write a drawing whole (never half a file for a reader), and now and then drop the least
    recently used ones past ART_DIR_BYTES."""
    global _art_stores
    os.makedirs(ART_DIR, exist_ok=True)
    tmp = f"{path}.{os.getpid()}.{threading.get_ident()}.tmp"
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, path)
    with _art_lock:
        _art_stores += 1
        if _art_stores % ART_PRUNE_EVERY:
            return
        prune_art()


def prune_art() -> None:
    _prune(ART_DIR, ".webp", ART_DIR_BYTES)


def _prune(folder: str, ext: str, cap: int) -> None:
    files = []
    for entry in os.scandir(folder):
        if entry.name.endswith(ext):
            st = entry.stat()
            files.append((st.st_mtime, st.st_size, entry.path))
    total = sum(size for _, size, _ in files)
    if total <= cap:
        return
    # down to 80%, so the next few stores don't each start another sweep
    for _, size, path in sorted(files):
        if total <= cap * 0.8:
            break
        try:
            os.remove(path)
            total -= size
        except OSError:
            pass


def fetch_upstream(path: str, params: dict) -> tuple[int, dict]:
    """(status, body) from Atlas' upstream provider."""
    url = f"{ATLAS_LOOKUP_URL}{path}?" + urllib.parse.urlencode(params)
    try:
        with urllib.request.urlopen(url, timeout=LOOKUP_TIMEOUT_SECONDS) as res:
            return res.status, json.loads(res.read())
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read())
        except ValueError:
            return e.code, {"error": "lookup", "message": f"HTTP {e.code}"}
    # URLError is an OSError too; a connection the provider dropped mid-answer (it restarting,
    # say) comes as http.client's RemoteDisconnected or another OSError, never a URLError
    except (OSError, http.client.HTTPException, ValueError) as e:
        reason = getattr(e, "reason", e)
        return 502, {"error": "unreachable", "message": f"no answer ({reason})"}


def _ask(path: str, params: dict) -> dict:
    """The upstream provider's answer, or its error passed on as an HTTPException with only a
    known code: its message stays in the log."""
    started = time.monotonic()
    status, body = fetch_upstream(path, params)
    # every answer goes into Atlas' status: how it ended, how long it took, whether the game is
    # reachable for this mode. Codes the page doesn't know are kept as "lookup", as below.
    code = body.get("error") if isinstance(body, dict) else None
    # the provider pacing itself (any 429) is "busy" here too, as the page is told below
    if status == 429:
        code = "busy"
    atlas_status.mode_answered(
        params["mode"],
        status,
        code if code is None or code in PUBLIC_ERRORS or code in STATUS_ONLY_ERRORS else "lookup",
        round((time.monotonic() - started) * 1000),
    )
    if status != 200 or not isinstance(body, dict):
        message = body.get("message") if isinstance(body, dict) else None
        code = body.get("error") if isinstance(body, dict) else None
        _logger.info("atlas lookup: %s answered %s %s: %s", path, status, code, message)
        # The provider pacing its own lookups is busy on our side, never the asker's rate limit:
        # that one only comes from lookup_guard.take, before the provider is asked
        if status == 429:
            raise HTTPException(status_code=429, detail={"error": "busy"}, headers={"Retry-After": "5"})
        # The provider's own status says what went wrong (session lost, backend refused...)
        raise HTTPException(
            status_code=status if 400 <= status < 600 else 502,
            detail={"error": code if code in PUBLIC_ERRORS else "lookup"},
        )
    return body


def _mode_limited(exc: BaseException) -> bool:
    """A lookup that failed because its mode can't be looked up right now: the provider's budget
    for that game account is used up or a slot is full ("busy"), or the game refused ("backend").
    The asker's own allowance ("rate") isn't one: it isn't to be got round with an old answer."""
    if not isinstance(exc, HTTPException) or not isinstance(exc.detail, dict):
        return False
    return (exc.status_code, exc.detail.get("error")) in ((429, "busy"), (502, "backend"))


def _guarded(request: Request, key: tuple, work):
    """_serve, with how the lookup ended counted in Atlas' status (key[1] is always its mode)."""
    try:
        body = _serve(request, key, work)
    except HTTPException as exc:
        code = exc.detail.get("error") if isinstance(exc.detail, dict) else None
        atlas_health.record_served(key[1], code if code in PUBLIC_ERRORS else "lookup")
        raise
    except Exception:
        atlas_health.record_served(key[1], "lookup")
        raise
    served = "stale" if body.get("stale") else "cached" if body.get("cached") else "live"
    atlas_health.record_served(key[1], served)
    return body


def _serve(request: Request, key: tuple, work):
    """A cached answer (marked so the page can say so) when there is one; otherwise a slotted,
    counted lookup, kept for the next asker. The slot comes first, so a lookup turned away as
    busy doesn't count against the asker's allowance."""
    if not ATLAS_LOOKUP_URL:
        raise HTTPException(status_code=503, detail={"error": "unavailable"})
    # checked before the cache, so a wrong or revoked key is refused even for a kept answer
    viewer = atlas.request_key(request)
    # another site's server is fine with an answer a few minutes old; a page visitor gets fresher
    max_age = lookup_guard.KEY_CACHE_SECONDS if viewer else lookup_guard.CACHE_SECONDS
    for _ in range(2):
        body = lookup_guard.cached(key, max_age)
        if body is not None:
            return {**body, "cached": True}
        leading, pending = lookup_guard.begin(key)
        if not leading:
            # the same lookup is already on its way: share its answer instead of asking twice
            if not pending.done.wait(LOOKUP_TIMEOUT_SECONDS + 15):
                raise HTTPException(status_code=429, detail={"error": "busy"}, headers={"Retry-After": "5"})
            if pending.body is not None:
                # stale too when the first asker could only get the last answer we had
                return {**pending.body, "cached": True}
            # one turned away for its asker's own allowance or a full slot says nothing about
            # this asker: go round and look it up ourselves; any other outcome is the same here
            if isinstance(pending.error, HTTPException) and pending.error.status_code == 429:
                continue
            raise pending.error or HTTPException(status_code=502, detail={"error": "lookup"})
        try:
            with lookup_guard.in_flight(keyed=viewer is not None):
                if viewer:
                    # every lookup key[1] names is a mode: keys only get their share of it
                    lookup_guard.take_key_share(key[1])
                lookup_guard.take(get_client_ip(request), viewer["id"] if viewer else None)
                body = work()
        except BaseException as exc:
            # a mode we can't look up right now still has the last answer we had for it
            old = lookup_guard.stale(key) if _mode_limited(exc) else None
            if old is not None:
                old = {**old, "cached": True, "stale": True}
                lookup_guard.finish(key, pending, body=old)
                return old
            lookup_guard.finish(key, pending, error=exc)
            raise
        lookup_guard.remember(key, body)
        lookup_guard.finish(key, pending, body=body)
        return body
    raise HTTPException(status_code=429, detail={"error": "busy"}, headers={"Retry-After": "5"})


def _mode(mode: str) -> str:
    if mode not in LOOKUP_MODES:
        raise HTTPException(status_code=422, detail=f"mode must be one of {', '.join(LOOKUP_MODES)}")
    if mode in atlas_health.CLOSED_MODES:
        raise HTTPException(status_code=410, detail={"error": "closed"})
    return mode


@router.get("/atlas/api/lookup/search")
def atlas_lookup_search(
    request: Request, response: Response, nickname: str = Query(...), mode: str = "pvp", live: bool = False
):
    """Players by nickname. A name the player index (services/player_index) is sure of, one
    account's alone and the same in its other modes, is answered from it, without asking the game
    and without counting against the allowance; source says which ("index" or "live"). For any
    other the game says who has it now, and the index only fills in when the game lists nobody or
    won't search the name. live=1 always asks the game, for a name the index has under an account
    that has since been renamed."""
    response.headers["Cache-Control"] = "no-store"
    nickname = nickname.strip()
    if not _NICKNAME_RE.match(nickname):
        raise HTTPException(status_code=422, detail="a nickname is 3 to 15 letters, digits, _ . or -")
    params = {"nickname": nickname, "mode": _mode(mode)}
    known = player_index.find(mode, nickname) if ATLAS_LOOKUP_URL and not live else []

    def from_index() -> dict:
        atlas.request_key(request)  # a wrong key is still refused, as for a live search
        atlas_health.record_served(mode, "index")
        return {"nickname": nickname, "mode": mode, "players": known, "source": "index"}

    if len(known) == 1 and not player_index.renamed_elsewhere(mode, known[0]["accountId"], nickname):
        return from_index()
    # a name the game just refused to search (after the index: a player holding one can only be
    # found there) is answered from our list without asking the game again or counting
    if ATLAS_LOOKUP_URL and lookup_guard.unsearchable(mode, nickname):
        if known:
            return from_index()
        atlas.request_key(request)
        atlas_health.record_served(mode, "unsearchable_name")
        raise HTTPException(status_code=422, detail={"error": "unsearchable_name"})
    try:
        body = _guarded(request, ("search", mode, nickname.lower()), lambda: _search_live(params))
    except HTTPException as exc:
        if known and isinstance(exc.detail, dict) and exc.detail.get("error") == "unsearchable_name":
            return {"nickname": nickname, "mode": mode, "players": known, "source": "index"}
        raise
    if known and not body.get("players"):
        # nobody goes by it now, but these accounts still show it in this mode
        return {"nickname": nickname, "mode": mode, "players": known, "source": "index"}
    return body


def _search_live(params: dict) -> dict:
    """The game's own search, every player it lists recorded in the player index. A name it won't
    search goes on lookup_guard's list."""
    try:
        body = _ask("/search", params)
    except HTTPException as exc:
        if isinstance(exc.detail, dict) and exc.detail.get("error") == "unsearchable_name":
            lookup_guard.remember_unsearchable(params["mode"], params["nickname"])
        raise
    player_index.record(
        params["mode"],
        [(p.get("accountId"), p.get("nickname")) for p in body.get("players") or [] if isinstance(p, dict)],
    )
    return {**body, "source": "live"}


def _learn(mode: str, account_id: str, profile: dict) -> None:
    """A profile's current name, into the player index."""
    player_index.record(mode, [(account_id, profile.get("nickname"))])


# What the game's nickname search answers for: a name in our own pattern that isn't a
# TarkovCitizen one (the name the game gives players it renamed), which it refuses outright
def searchable_name(nickname: str) -> bool:
    return bool(_NICKNAME_RE.match(nickname)) and not nickname.lower().startswith("tarkovcitizen")


# How long a ban check waits for the account's profiles in the other modes
OTHER_MODES_SECONDS = 25


class _BanSteps:
    """What a ban check does, step by step, for the players page to show as it happens (report)
    and for the answer to carry, so a cached one can still show how it was reached. A step is a
    dict whose result is None while it runs:
      profile  the account's profile in the mode asked for: read
      search   the game's search for a name: found, missing or refused (it won't search it)
      mode     the account's name in another mode: read, none (never played it) or unread
    A step still running when the check ends is skipped if its answer wasn't needed any more, or
    unread if we gave up on it."""

    def __init__(self, report=None):
        self._steps: list[dict] = []
        self._report = report
        self._lock = threading.Lock()

    def start(self, kind: str, **info) -> dict:
        with self._lock:
            step = {"id": len(self._steps), "step": kind, "result": None, **info}
            self._steps.append(step)
            self._send(step)
        return step

    def end(self, step: dict, result: str, **info) -> None:
        with self._lock:
            step.update(result=result, **info)
            self._send(step)

    def _send(self, step: dict) -> None:
        if self._report:
            self._report(dict(step))

    def finished(self, rest: str) -> list[dict]:
        with self._lock:
            return [{**s, "result": s["result"] or rest} for s in self._steps]


def ban_guess(account_id: str, mode: str, keyed: bool = False, report=None) -> dict:
    """Whether an account is possibly banned: the game's nickname search leaves banned accounts
    out while their profile still opens by ID, so we open the profile for its nickname and search
    that. A profile or search another asker just had comes from the cache, so a check from the
    players page usually costs only the search.

    A miss alone isn't a ban, though. The game's search only answers to an account's current
    name, in every mode, but a mode's profile keeps the old one until the player next logs into
    that mode (tested 2026-12-29: the new name finds the account there, the old one finds
    nobody). So on a miss we search the names the account has in its other modes too: first the
    ones the player index knows, then the ones their live profiles give. It's only possibly
    banned once none of them finds it; with a mode we couldn't read, or a name the game won't
    search, it's unknown. keyed: an Atlas key's check, whose other modes count against the keys'
    share. report: called with each step as it starts and ends (_BanSteps)."""
    steps = _BanSteps(report)
    opening = steps.start("profile", mode=mode)
    profile = lookup_guard.cached(("lookup", mode, account_id))
    if profile is None:
        profile = _ask("/lookup", {"accountId": account_id, "mode": mode})
        _learn(mode, account_id, profile)
    nickname = str(profile.get("nickname") or "")
    steps.end(opening, "read", nickname=nickname)

    def answer(status: str, reason: str | None = None) -> dict:
        out = {"accountId": account_id, "mode": mode, "nickname": nickname, "status": status, "reason": reason}
        return {**out, "steps": steps.finished("skipped" if status == "no_sign_of_ban" else "unread")}

    def search(name: str, named_in: str, source: str) -> bool | None:
        step = steps.start("search", mode=mode, nickname=name, namedIn=named_in, source=source)
        players = _search_players(mode, name)
        if players is None:
            steps.end(step, "refused")
            return None
        # by account ID, whatever name the game lists it under
        hit = next((p for p in players if str(p.get("accountId")) == account_id), None)
        if hit:
            steps.end(step, "found", players=len(players), listedAs=hit.get("nickname"))
        else:
            steps.end(step, "missing", players=len(players))
        return hit is not None

    listed = {nickname.lower(): search(nickname, mode, "profile")}
    if listed[nickname.lower()]:
        return answer("no_sign_of_ban")
    if listed[nickname.lower()] is None:
        return answer("unknown", "unsearchable_name")

    def finds(name: str, named_in: str, source: str) -> bool:
        """Whether a name we haven't tried yet finds the account."""
        key = name.lower()
        if not name or key in listed:
            return False
        listed[key] = search(name, named_in, source)
        return bool(listed[key])

    others = [m for m in LOOKUP_MODES if m != mode and m not in atlas_health.CLOSED_MODES]
    for other in others:
        if finds(player_index.nicknames(other, [account_id]).get(account_id, ""), other, "index"):
            return answer("no_sign_of_ban")

    # each mode is its own session at the provider, so they're asked at the same time
    unread = False
    pool = ThreadPoolExecutor(max_workers=max(1, len(others)))
    try:
        asked = {pool.submit(_name_in, account_id, other, keyed, steps): other for other in others}
        for done in as_completed(asked, timeout=OTHER_MODES_SECONDS):
            name = done.result()
            if name is None:
                unread = True
            elif finds(name, asked[done], "profile"):
                return answer("no_sign_of_ban")
    except FuturesTimeout:
        unread = True
    finally:
        pool.shutdown(wait=False, cancel_futures=True)
    if None in listed.values():
        return answer("unknown", "unsearchable_name")
    if unread:
        return answer("unknown", "name_unconfirmed")
    return answer("possibly_banned")


def _search_players(mode: str, nickname: str) -> list[dict] | None:
    """The players the game's search lists for this name; None for a name it won't search (a
    TarkovCitizen one, a word or number on its list)."""
    if not searchable_name(nickname) or lookup_guard.unsearchable(mode, nickname):
        return None
    key = ("search", mode, nickname.lower())
    found = lookup_guard.cached(key)
    if found is None:
        try:
            found = _search_live({"nickname": nickname, "mode": mode})
        except HTTPException as exc:
            if isinstance(exc.detail, dict) and exc.detail.get("error") == "unsearchable_name":
                return None
            raise
        lookup_guard.remember(key, found)
    return [p for p in found.get("players") or [] if isinstance(p, dict)]


def _name_in(account_id: str, mode: str, keyed: bool, steps: _BanSteps) -> str | None:
    """The account's name in this mode, "" when it never played it, None when we couldn't tell."""
    step = steps.start("mode", mode=mode)
    try:
        profile = lookup_guard.cached(("lookup", mode, account_id))
        if profile is None:
            if keyed:
                lookup_guard.take_key_share(mode)
            profile = _ask("/lookup", {"accountId": account_id, "mode": mode})
            _learn(mode, account_id, profile)
    except HTTPException as exc:
        code = exc.detail.get("error") if isinstance(exc.detail, dict) else None
        never = code in ("no_profile", "not_found")
        steps.end(step, "none" if never else "unread")
        return "" if never else None
    name = str(profile.get("nickname") or "")
    steps.end(step, "read" if name else "unread", nickname=name)
    return name or None


@router.get("/atlas/api/lookup/banned")
def atlas_lookup_banned(
    request: Request,
    response: Response,
    account_id: str = Query(..., alias="accountId"),
    mode: str = "pvp",
    stream: bool = False,
):
    """The ban guess for other sites and the players page alike, so everyone gets the same
    answer with the same rules. Counts as one lookup against the asker's allowance. stream=1,
    the page's own, sends each step as it happens and then the same answer (_ban_stream)."""
    response.headers["Cache-Control"] = "no-store"
    account_id = account_id.strip()
    if not _ACCOUNT_RE.match(account_id):
        raise HTTPException(status_code=422, detail="accountId must be digits")
    mode = _mode(mode)
    keyed = bool(ATLAS_LOOKUP_URL) and atlas.request_key(request) is not None

    def check(report=None) -> dict:
        work = partial(ban_guess, account_id, mode, keyed, report)
        return _guarded(request, ("banned", mode, account_id), work)

    if not stream:
        return check()
    return StreamingResponse(
        _ban_stream(check),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
    )


def _ban_stream(check):
    """A ban check as server-sent events: a "progress" one with each step as it starts and ends,
    then one "result" whose data is the answer, or {"failed": {status, error, retryAfter}}. A
    cached answer, or one shared with another asker, comes with its steps and no progress. The
    check runs on a thread of its own, so a viewer who leaves doesn't stop it: its answer is kept
    for the next one."""
    events: queue.SimpleQueue = queue.SimpleQueue()

    def run():
        try:
            data = check(lambda step: events.put({"type": "progress", "step": step}))
        except HTTPException as exc:
            code = exc.detail.get("error") if isinstance(exc.detail, dict) else None
            retry = str((exc.headers or {}).get("Retry-After") or "")
            data = {
                "failed": {
                    "status": exc.status_code,
                    "error": code,
                    "retryAfter": int(retry) if retry.isdigit() else None,
                }
            }
        except Exception:
            _logger.exception("atlas lookup: a ban check failed")
            data = {"failed": {"status": 500, "error": None, "retryAfter": None}}
        events.put({"type": "result", "data": data})

    threading.Thread(target=run, name="ban-check", daemon=True).start()
    while True:
        try:
            event = events.get(timeout=10)
        except queue.Empty:
            # a comment, so nothing in between takes a slow step for a dead connection
            yield ": waiting\n\n"
            continue
        yield f"data: {json.dumps(event)}\n\n"
        if event["type"] == "result":
            return


@router.get("/atlas/api/lookup")
def atlas_lookup(
    request: Request,
    response: Response,
    account_id: str = Query(..., alias="accountId"),
    db: Session = Depends(get_db),
    mode: str = "pvp",
    art: bool = True,
):
    """A player's profile. art=0 leaves out every Kitbash! drawing (gear renders, the character in
    2D and 3D), for other sites' servers syncing stats: those are most of a lookup's work here,
    and their files would push the players page's own drawings out of the folder."""
    response.headers["Cache-Control"] = "no-store"
    account_id = account_id.strip()
    if not _ACCOUNT_RE.match(account_id):
        raise HTTPException(status_code=422, detail="accountId must be digits")
    params = {"accountId": account_id, "mode": _mode(mode)}
    full = ("lookup", mode, account_id)
    if art:
        return _guarded(request, full, lambda: _profile(params, db))
    # a profile someone just looked up with its drawings holds everything a stats sync needs, so
    # it's served as is; a stats-only one is kept under its own name, so it never stands in for
    # the page's
    max_age = lookup_guard.KEY_CACHE_SECONDS if atlas.request_key(request) else lookup_guard.CACHE_SECONDS
    key = full if lookup_guard.cached(full, max_age) is not None else ("lookup-stats", mode, account_id)
    return _guarded(request, key, lambda: _profile(params, db, art=False))


def _profile(params: dict, db: Session, art: bool = True) -> dict:
    """One player's profile from the provider, with our art, drawings and builder payloads added.
    Without art, no Kitbash! drawing is made: every render and the character come back None."""
    body = _ask("/lookup", params)
    _learn(params["mode"], params["accountId"], body)
    player_stats.record(params["mode"], params["accountId"], body)
    body["pastNames"] = player_index.past_names(params["mode"], params["accountId"])
    slots = body.get("slots") or []
    favorites = body.get("favorites") or []
    mastering = ((body.get("skills") or {}).get("mastering")) or []
    tpls = (
        _tpls(slots) | _tpls(favorites) | {t for m in mastering for t in m.get("templates") or [] if isinstance(t, str)}
    )
    items = {i.id: i for i in db.query(Item).filter(Item.id.in_(tpls))} if tpls else {}
    _add_art(slots, items)
    _add_art(favorites, items)
    for slot in slots:
        item = items.get(slot.get("tpl"))
        slot["render"] = render(slot, item) if item and art else None
        if item and item.is_weapon:
            slot["build"] = builder_payload(slot, db)
        elif item and slot.get("slot") == "TacticalVest":
            # the game only shares a rig's plates with friends of the lookup account, so an
            # armored rig's class here would come out wrong; leave its badge off
            slot["armor_class"] = None
        elif item:
            slot["armor_class"] = armor_class(slot, db)
            # the board badges the plates and helmet attachments beside their parent too
            for child in slot.get("children") or []:
                child["armor_class"] = armor_class(child, db)
    weapons = [f for f in favorites if items.get(f.get("tpl")) and items[f["tpl"]].is_weapon]
    for node in weapons[:FAVORITE_WEAPON_LIMIT]:
        node["render"] = render(node, items[node["tpl"]]) if art else None
        node["build"] = builder_payload(node, db)
    for m in mastering:
        m["weapon"] = mastering_weapon(m, items)
    if not art:
        body["character"] = None
        return body
    body["character"] = render_character(body)
    full3d = render_character3d(body, items)
    if full3d:
        body["character"] = {**(body["character"] or {}), "full3d": full3d}
    return body


@router.get("/atlas/api/players/{mode}/{name}")
def atlas_player_index(mode: str, name: str, request: Request):
    """Atlas' player index for key holders, in tarkov.dev's shape: index.json (account ID to
    nickname) or updated.json (account ID to when Atlas last saw it, Unix ms) for one mode. Needs
    a key with the lookup scope, and isn't cached anywhere on the way, so a revoked key stops at
    once. Built at most hourly (services/player_index.export)."""
    # our own names for the mode and file, never the request's text, go on towards the path
    mode = next((m for m in LOOKUP_MODES if m == mode), None)
    kind = next((k for k in player_index.EXPORTS if f"{k}.json" == name), None)
    if mode is None or kind is None:
        raise HTTPException(status_code=404, detail="Not found")
    if atlas.request_key(request) is None:
        raise HTTPException(
            status_code=401,
            detail="An Atlas key with the lookup scope is required",
            headers={"WWW-Authenticate": "Bearer"},
        )
    path = player_index.export(mode, kind)
    return FileResponse(path, media_type="application/json", headers={"Cache-Control": "private, no-store"})


@router.get("/atlas/api/lookup-art/{name}")
def atlas_lookup_art(name: str):
    """A drawing render() kept. The name is a hash of what's drawn, so it never changes."""
    # fullmatch, since $ would let a trailing newline through; and the resolved path has to
    # stay inside ART_DIR, whatever the name turns out to be
    if not _ART_NAME_RE.fullmatch(name):
        raise HTTPException(status_code=404, detail="Not found")
    root = os.path.realpath(ART_DIR)
    path = os.path.realpath(os.path.join(root, name + ".webp"))
    if not path.startswith(root + os.sep) or not os.path.isfile(path):
        raise HTTPException(status_code=404, detail="Not found")
    return FileResponse(path, media_type="image/webp", headers={"Cache-Control": "public, max-age=31536000, immutable"})


@router.get("/atlas/api/lookup-render")
def atlas_lookup_render_account(
    request: Request,
    account_id: str = Query(..., alias="accountId"),
    mode: str = "pvp",
    hand: str | None = None,
    pose: str = "default",
    db: Session = Depends(get_db),
):
    """A player's 3D full body straight from the account: looks the profile up (as /atlas/api/lookup
    does, the same allowance and minute's cache, an Atlas key the same way) and redirects to its
    picture, /atlas/api/lookup-render/<spec>/<hand>/<pose>. hand: a weapon slot the player carries
    (FirstPrimaryWeapon, SecondPrimaryWeapon, Holster, Scabbard) or none, the default weapon when
    left out; pose: default (the game's own hold) or a custom pose the profile's full3d.poses lists
    for that hand. The redirect isn't cached, since the player's gear changes; the picture is."""
    account_id = account_id.strip()
    if not _ACCOUNT_RE.match(account_id):
        raise HTTPException(status_code=422, detail="accountId must be digits")
    if hand is not None and hand != "none" and hand not in CHARACTER3D_WEAPON_SLOTS:
        raise HTTPException(
            status_code=422, detail=f"hand must be none or one of {', '.join(CHARACTER3D_WEAPON_SLOTS)}"
        )
    if not _POSE_RE.fullmatch(pose):
        raise HTTPException(status_code=422, detail="pose must be default or a pose id")
    params = {"accountId": account_id, "mode": _mode(mode)}
    body = _guarded(request, ("lookup", mode, account_id), lambda: _profile(params, db))
    full3d = (body.get("character") or {}).get("full3d")
    if not full3d:
        raise HTTPException(status_code=404, detail={"error": "no_render"})
    # build the address only from what the profile offers, never from the query itself, so a hand
    # the player doesn't carry or a pose not offered for it stops here instead of at the picture
    wanted = hand or full3d.get("hand") or "none"
    offers = full3d.get("poses") or {}
    held = next((h for h in offers if h == wanted), None)
    pose_id = next((p["id"] for p in offers.get(held) or () if p.get("id") == pose), None)
    if held is None or pose_id is None:
        raise HTTPException(status_code=404, detail={"error": "no_render"})
    url = f"{RENDER_URL}/{full3d['spec']}/{held}/{pose_id}"
    return RedirectResponse(url, status_code=302, headers={"Cache-Control": "no-store"})


def render_job(spec: str, hand: str, pose: str) -> dict:
    """The render service's request for a spec render_character3d kept, holding the weapon in
    `hand` (a weapon slot, or none) in `pose` (default: the game's own hold, or a custom pose the
    spec's poses list for that hand). 404 for anything the spec doesn't offer."""
    if not _POSE_RE.fullmatch(pose):
        raise HTTPException(status_code=404, detail="Not found")
    if hand != "none" and hand not in CHARACTER3D_WEAPON_SLOTS:
        raise HTTPException(status_code=404, detail="Not found")
    job = _spec_file(spec)
    try:
        job.pop("headshot", None)
        job.pop("trader", None)
        categories = job.pop("categories", None) or {}
        held = None if hand == "none" else hand
        if held is not None and held not in job["loadout"]["weapons"]:
            raise HTTPException(status_code=404, detail="Not found")
        offered = build_images.character3d_poses(held, categories.get(held), _held_tpl(job["loadout"]["weapons"], held))
        if pose != "default" and pose not in {p["id"] for p in offered if p["id"]}:
            raise HTTPException(status_code=404, detail="Not found")
        job["loadout"]["hand"] = held
        job["pose"] = None if pose == "default" else pose
    except (OSError, ValueError, KeyError, TypeError):
        raise HTTPException(status_code=404, detail="Not found")
    return job


def draw_job(job: dict, take) -> str:
    """The picture's name (under ART_URL) for a render service request, drawn now if it never
    was; take() is called first only then, to count it against someone's allowance, and may give
    the render an id to cancel it by (then 409 {"error": "replaced"} here)."""
    try:
        key = build_images.character3d_key(job)
    except OSError as exc:
        # the bake's files went missing or can't be read: nothing can be drawn until they're back
        _logger.warning("atlas lookup: couldn't read the 3D bake: %s", exc)
        raise HTTPException(status_code=503, detail={"error": "render"}, headers={"Retry-After": "60"})
    name = hashlib.sha256(f"character3d:{key}".encode()).hexdigest()[:32]
    art = os.path.join(ART_DIR, name + ".webp")
    if os.path.isfile(art):
        os.utime(art)
        return name
    render = take()
    try:
        _store_art(art, build_images.render_character3d_webp(job, render))
    except build_images.RenderCancelled:
        raise HTTPException(status_code=409, detail={"error": "replaced"})
    except build_images.Unrenderable as exc:
        _logger.warning("atlas lookup: the render service couldn't draw a 3D full body: %s", exc)
        raise HTTPException(status_code=503, detail={"error": "render"}, headers={"Retry-After": "10"})
    return name


@router.get("/atlas/api/lookup-render/{spec}/{hand}/{pose}")
def atlas_lookup_render(spec: str, hand: str, pose: str, request: Request):
    """The 3D full body of a spec render_character3d kept, holding the weapon in `hand` in `pose`
    (render_job). Drawn on first request, then kept with the drawings; the address names one
    picture, so it's cached for a year."""
    job = render_job(spec, hand, pose)
    ip = get_client_ip(request)
    held = []

    def take():
        # only a picture not drawn yet takes the IP's one drawing slot and counts against its
        # render allowance
        lookup_guard.start_drawing(ip)
        held.append(True)
        lookup_guard.take_render(ip)

    try:
        name = draw_job(job, take)
    finally:
        if held:
            lookup_guard.end_drawing(ip)
    art = os.path.join(ART_DIR, name + ".webp")
    return FileResponse(art, media_type="image/webp", headers={"Cache-Control": "public, max-age=31536000, immutable"})


def mastering_weapon(mastering: dict, items: dict[str, Item]) -> dict | None:
    """The first of a mastering's weapons tarkov.db knows, as the page shows it."""
    for tpl in mastering.get("templates") or []:
        item = items.get(tpl)
        if item and item.is_weapon:
            return {
                "tpl": tpl,
                "icon": item.icon_link,
                "en": {"name": item.name or "", "short": item.short_name or ""},
                "ch": {"name": item.name_zh or "", "short": item.short_name_zh or ""},
            }
    return None
