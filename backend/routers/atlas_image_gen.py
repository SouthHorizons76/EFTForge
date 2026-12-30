"""Atlas' image generator (/atlas/image-gen) and its supporters.

The page's Character tab is for supporters only: it draws a character in 3D, turned any way (yaw,
0 to 355 in steps of 5) or as the avatar (head and shoulders, square). The character is a looked up
player, one of the bots, bosses and NPCs Kitbash! dresses as the game does (its character catalog),
or one built piece by piece from those, guns going in as EFTForge build codes.

Supporters (services/supporters.py) pay through Afdian; their key goes in X-Supporter-Key:
  POST /atlas/api/supporter/claim         {months}, optional key: a claim and the Afdian link paying for it
  POST /atlas/api/supporter/claim/status  {id, secret}: pending, or paid (with the key, once)
  POST /atlas/api/supporter/redeem        {order}: a new key from an Afdian order number
  GET  /atlas/api/supporter/me            the key's supporter: active, and until when
  POST /atlas/api/supporter/afdian        Afdian's webhook (always answered {"ec": 200})

GET /atlas/api/image-gen/catalog is what the builder offers: every head, body and feet piece, the
worn gear and melee weapons by slot, the presets with what each wears and carries, and the traders
and the cutscenes' characters (the traders' list, those marked group "cutscene").
POST /atlas/api/image-gen/character makes a character's spec from {head, body, feet, gear, weapons}
(a supporter's): what /atlas/api/lookup's character.full3d gives for a player.
POST /atlas/api/image-gen/body draws one picture: {spec, hand, pose} as full3d or the character
endpoint offer them, plus view and yaw. It answers
the picture's address under /atlas/api/lookup-art, kept and cached like every other drawing. Only a
picture never drawn before counts against the key's render allowance.
POST /atlas/api/image-gen/trader makes a trader or cutscene character (the catalog's traders) into
such a spec; their avatar is drawn in 3D, since Kitbash!'s 2D sprites have none.
POST /atlas/api/image-gen/hands gives a top's first-person hands, {hands, pose} (back or palms),
from the pictures Kitbash! baked of every Hands model, and of every top the game has no Hands for
(most bots' and bosses'), drawn from the top's own model; supporters only, no allowance.

The header's Image Gen button is hidden until the admin switches it on (/admin/atlas/image-gen-entry,
a flag file); the page itself works for anyone with the link.
"""

import hashlib
import json
import os
import re
import secrets
import threading
import time

from fastapi import APIRouter, Body, Depends, Header, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse

import build_images
from config import RUNTIME_DIR
from database import SessionLocal
from models_armor import ArmorDefaultInsert, ArmorPiece
from models_items import Item
from models_slot_allowed import SlotAllowedItem
from models_slots import Slot
from routers import atlas_lookup
from routers.shared import get_client_ip, require_admin
from services import afdian, character_roll, supporters
from services.build_cards import build_spt_items

router = APIRouter()

ENTRY_FILE = os.path.join(RUNTIME_DIR, "atlas_image_gen_shown")
WEBHOOK_MAX_BYTES = 64 * 1024
YAW_STEP = 5
VIEWS = ("full", "avatar")
HANDS_POSES = ("back", "palms")
_HAND_RE = re.compile(r"[A-Za-z]{1,30}")
_SESSION_RE = re.compile(r"[A-Za-z0-9_-]{8,64}")
_TPL_RE = re.compile(r"[0-9a-f]{24}")
_SLOT_RE = re.compile(r"[A-Za-z0-9_]{1,40}")
# A character's parts: its gear and weapons with everything on them, and a build code's pairs
MAX_NODES = 400
MAX_DEPTH = 12
MAX_PAIRS = 150
KNIFE = "5447e1d04bdc2dff2f8b4567"  # the melee weapons' category
# What the holster takes, by tarkov.db's weapon category, and the primary slots never do
SIDEARMS = ("Handgun", "Revolver")
CATALOG_SECONDS = 3600
_catalog: dict = {}
_catalog_lock = threading.Lock()


def _no_store(response: Response) -> None:
    response.headers["Cache-Control"] = "no-store"


# ---------- supporters ----------


@router.post("/atlas/api/supporter/claim")
def supporter_claim(
    request: Request,
    response: Response,
    months: int = Body(1, embed=True),
    x_supporter_key: str | None = Header(None),
):
    _no_store(response)
    return supporters.create_claim(get_client_ip(request), x_supporter_key, months)


@router.post("/atlas/api/supporter/claim/status")
def supporter_claim_status(response: Response, claim_id: str = Body(..., alias="id"), secret: str = Body(...)):
    _no_store(response)
    return supporters.claim_status(claim_id, secret)


@router.post("/atlas/api/supporter/redeem")
def supporter_redeem(request: Request, response: Response, order: str = Body(..., embed=True)):
    _no_store(response)
    return supporters.redeem(get_client_ip(request), order)


@router.get("/atlas/api/supporter/me")
def supporter_me(response: Response, x_supporter_key: str | None = Header(None)):
    _no_store(response)
    found = supporters.lookup_key(x_supporter_key)
    if found is None:
        raise HTTPException(status_code=401, detail={"error": "supporter_key"})
    return {"active": found["active"], "expires": int(found["expires"])}


@router.get("/atlas/api/supporter/plans")
def supporter_plans(response: Response):
    """Whether payments are set up here, the month counts the page may offer, and the Afdian page
    and monthly price it shows (null when unset)."""
    response.headers["Cache-Control"] = "public, max-age=300"
    on = afdian.configured() and bool(supporters.PLAN_IDS)
    return {
        "payments": on,
        "months": list(supporters.MONTH_CHOICES),
        "page": afdian.PAGE_URL or None,
        "price": afdian.MONTHLY_PRICE or None,
    }


@router.post("/atlas/api/supporter/afdian")
async def supporter_afdian_webhook(request: Request):
    """Afdian's order webhook. Always ec 200 (Afdian counts anything else as a failed delivery):
    whatever it says is only a hint, read back from Afdian before it counts."""
    raw = await request.body()
    body = None
    if len(raw) <= WEBHOOK_MAX_BYTES:
        try:
            import json

            body = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            body = None
    if isinstance(body, dict):
        await run_in_threadpool(supporters.handle_webhook, body)
    return JSONResponse({"ec": 200, "em": ""})


# ---------- the generator ----------


@router.post("/atlas/api/image-gen/body")
def image_gen_body(
    response: Response,
    spec: str = Body(...),
    hand: str = Body("none"),
    pose: str = Body("default"),
    view: str = Body("full"),
    yaw: int = Body(0),
    face: bool = Body(False),
    helmet: bool | None = Body(None),
    session: str | None = Body(None),
    x_supporter_key: str | None = Header(None),
):
    """One picture of a character for a supporter: {url} under /atlas/api/lookup-art. The full body
    is drawn in 3D, turned by yaw, holding hand's weapon in pose; the avatar is Kitbash!'s 2D
    headshot, which doesn't turn or hold anything, so it ignores those, and with face leaves off
    everything on the head (atlas_lookup.FACE_SLOTS) to show the face. helmet switches everything
    on the helmet on (face shields and NVGs down) or off (up); left out, as worn. session, an id
    an open page makes up, drops the picture still being drawn for the same session, which answers
    409 {"error": "replaced"}; without it, or from another session, a second one is refused as busy."""
    _no_store(response)
    who = supporters.require_active(x_supporter_key)
    helmet = helmet if isinstance(helmet, bool) else None
    if view not in VIEWS:
        raise HTTPException(status_code=422, detail=f"view must be one of {', '.join(VIEWS)}")
    if not 0 <= yaw < 360 or yaw % YAW_STEP:
        raise HTTPException(status_code=422, detail=f"yaw must be 0 to 355 in steps of {YAW_STEP}")
    if not _HAND_RE.fullmatch(hand):
        raise HTTPException(status_code=404, detail="Not found")
    session = _session(session) if isinstance(session, str) else None
    render = secrets.token_hex(16)
    held = []

    def slot(allowance, outfit=None):
        # only a picture never drawn takes the key's one drawing slot, before its allowance, so
        # a refusal for a busy key costs none of it
        def take():
            supporters.start_drawing(
                who["id"], render, session, lambda old: build_images.cancel_character3d(old, outfit)
            )
            held.append(True)
            allowance(who["id"])
            return render

        return take

    try:
        picture = _picture(spec, hand, pose, view, yaw, face, helmet, slot)
    finally:
        if held:
            supporters.end_drawing(who["id"], render)
    if not held:
        # drawn before, so it took no slot: the session's last picture is outdated all the same
        _drop_drawing(who["id"], session)
    return picture


def _session(session: str) -> str:
    """A page's session id as sent, or 422 for one that isn't."""
    if not _SESSION_RE.fullmatch(session):
        raise HTTPException(status_code=422, detail="session must be 8 to 64 letters, digits, - or _")
    return session


def _drop_drawing(supporter: int, session: str | None) -> None:
    outdated = supporters.session_drawing(supporter, session)
    if outdated:
        build_images.cancel_character3d(outdated, None)


@router.post("/atlas/api/image-gen/cancel")
def image_gen_cancel(
    response: Response, session: str = Body(..., embed=True), x_supporter_key: str | None = Header(None)
):
    """Drop the picture being drawn for a session (image_gen_body), when the page went on to
    something image_gen_body doesn't draw."""
    _no_store(response)
    who = supporters.require_active(x_supporter_key)
    _drop_drawing(who["id"], _session(session))
    return {"ok": True}


def _picture(spec, hand, pose, view, yaw, face, helmet, slot) -> dict:
    if view == "avatar" and atlas_lookup.is_trader(spec):
        # Kitbash!'s 2D sprites have no traders: theirs is the 3D service's head and shoulders,
        # a render like the full body's
        job = atlas_lookup.render_job(spec, "none", "default")
        job["view"] = "avatar"
        name = atlas_lookup.draw_job(job, slot(supporters.take_render, job["outfit"]))
        return {"url": f"{atlas_lookup.ART_URL}/{name}"}
    if view == "avatar":
        # the 2D avatar is a quick sprite composite: its own, looser allowance
        name = atlas_lookup.draw_headshot(spec, slot(supporters.take_avatar), face, helmet)
        return {"url": f"{atlas_lookup.ART_URL}/{name}"}
    job = atlas_lookup.render_job(spec, hand, pose)
    if helmet is not None and not atlas_lookup.is_trader(spec):
        # the outfit's pieces again, from the kept worn items with the helmet's switched
        customization, equipment = atlas_lookup.spec_outfit(spec)
        try:
            switched = build_images.character3d_spec(
                customization, atlas_lookup.with_helmet(equipment, helmet), {}, None, None
            )
        except (build_images.Unrenderable, KeyError, ValueError):
            raise HTTPException(status_code=422, detail={"error": "character"})
        job["outfit"]["pieces"] = switched["outfit"]["pieces"]
    # left out at its default, so the plain full body is the same picture the players page draws
    if yaw:
        job["yaw"] = yaw
    name = atlas_lookup.draw_job(job, slot(supporters.take_render, job["outfit"]))
    return {"url": f"{atlas_lookup.ART_URL}/{name}"}


@router.post("/atlas/api/image-gen/hands")
def image_gen_hands(
    response: Response,
    hands: str = Body(...),
    pose: str = Body("back"),
    x_supporter_key: str | None = Header(None),
):
    """A top's first-person hands for a supporter: {url} under /atlas/api/lookup-art. hands is the
    Hands customization id, or a top's own id where Kitbash! drew the hands from the top's model
    (the catalog's bodies and presets name the one each top goes with, marked handsFrom "top"),
    pose back or palms; each is a picture Kitbash! baked ahead of time, so it costs no allowance."""
    _no_store(response)
    supporters.require_active(x_supporter_key)
    if pose not in HANDS_POSES:
        raise HTTPException(status_code=422, detail=f"pose must be one of {', '.join(HANDS_POSES)}")
    path = build_images.hands_picture(hands, pose) if _TPL_RE.fullmatch(hands) else None
    if path is None:
        raise HTTPException(status_code=404, detail="Not found")
    # name it by the baked file too, so a rebake gets a new address past every cache
    st = os.stat(path)
    name = hashlib.sha256(f"hands:{hands}:{pose}:{st.st_size}:{st.st_mtime_ns}".encode()).hexdigest()[:32]
    art = os.path.join(atlas_lookup.ART_DIR, name + ".webp")
    if os.path.isfile(art):
        os.utime(art)
    else:
        with open(path, "rb") as f:
            atlas_lookup._store_art(art, f.read())
    return {"url": f"{atlas_lookup.ART_URL}/{name}"}


# ---------- the character builder ----------


def _names(item: Item) -> dict:
    return {
        "en": item.name or item.id,
        "zh": item.name_zh or item.name or item.id,
        "short": {"en": item.short_name or "", "zh": item.short_name_zh or item.short_name or ""},
    }


def _entry(item: Item) -> dict:
    # the icon for the builder's rows, the big picture for the picker's cards (Arena's own)
    return {"tpl": item.id, "icon": item.icon_link, "image": item.base_image_link or item.icon_link, **_names(item)}


# The game's bots reuse faces and clothes widely (a Scav's face on most followers and Raiders, a
# BEAR's on the Scourge boss, the cultists' on Zryachiy's followers), so a piece is filed under the
# one group it's most typical of: the largest share of that group's presets wearing it, ties
# going to the first in this order
OUTFIT_GROUPS = ("pmc", "scav", "boss", "follower", "cultist", "raider", "infected", "other")


def _outfit_groups(lib: dict) -> dict:
    """{head, body, feet}'s outfit pieces with the one preset group each is filed under (pmc,
    boss, cultist...), for the picker's filters, as `groups: [group]`: the group with the largest
    share of its presets wearing it (OUTFIT_GROUPS breaks ties), from each preset's own look and,
    where baked, every piece its bot rolls. A piece a PMC side can wear (Ragman's clothing) is always a PMC's; one no preset
    wears is a boss's when named so, else a Scav's."""
    bots = (lib.get("pools") or {}).get("bots") or {}
    worn: dict[str, dict[str, set]] = {}  # piece -> group -> the presets wearing it
    size: dict[str, int] = {}
    for preset in lib["presets"]:
        look = (bots.get(preset["id"]) or {}).get("appearance") or {}
        ids = [oid for part in ("head", "body", "feet") for oid in look.get(part) or {}]
        ids += [v[part] for v in preset["variants"] for part in ("head", "body", "feet") if v.get(part)]
        size[preset["group"]] = size.get(preset["group"], 0) + 1
        for oid in ids:
            worn.setdefault(oid, {}).setdefault(preset["group"], set()).add(preset["id"])
    outfits = {}
    for key, rows in lib["outfits"].items():
        out = []
        for row in rows:
            groups = worn.get(row["id"])
            if {"Bear", "Usec"} & set(row.get("side") or ()):
                # what a BEAR or USEC can wear is the PMC wardrobe, whoever else wears it too
                home = "pmc"
            elif groups:
                rank = {g: i for i, g in enumerate(OUTFIT_GROUPS)}
                home = min(groups, key=lambda g: (-len(groups[g]) / size[g], rank.get(g, len(rank))))
            else:
                # worn by no preset: a boss's spare outfit by its name (BOSS Killa Xmass), else a Scav's
                home = "boss" if "BOSS" in row.get("en", "").upper().split() else "scav"
            out.append({**row, "groups": [home]})
        outfits[key] = out
    return outfits


def _default_parts(db, ids: list) -> dict:
    """{tpl: [{slot, tpl}]}: what each worn piece comes with in game, its built-in armor (a
    helmet's top and back, a vest's soft armor) and its default inserts (plates, the Altyn's
    visor), so a piece picked in the builder goes on whole."""
    parts: dict[str, dict] = {}
    for row in db.query(ArmorPiece).filter(ArmorPiece.holder_item_id.in_(ids)):
        if row.slot_name_id and row.insert_item_id:
            parts.setdefault(row.holder_item_id, {})[row.slot_name_id] = row.insert_item_id
    for row in db.query(ArmorDefaultInsert).filter(ArmorDefaultInsert.holder_item_id.in_(ids)):
        if row.slot_name_id and row.item_id:
            parts.setdefault(row.holder_item_id, {}).setdefault(row.slot_name_id, row.item_id)
    return {tpl: [{"slot": slot, "tpl": part} for slot, part in slots.items()] for tpl, slots in parts.items()}


def _attachment_slots(db, holders: list, baked: dict) -> tuple[dict, dict]:
    """A helmet's attachment slots, and theirs in turn (a mount's NVG): ({tpl: [{slot, name,
    allowed}]}, {tpl: entry}) for every helmet in `holders` and every part that fits, from
    tarkov.db's slot data, keeping only the parts Kitbash!'s bake drew in that slot (`baked`,
    the library's attach), since nothing else would show. The armor a helmet is built from
    isn't among them (see _default_parts)."""
    slots: dict[str, list] = {}
    seen = set(holders)
    frontier = list(holders)
    for _ in range(4):
        if not frontier:
            break
        rows = db.query(Slot).filter(Slot.parent_item_id.in_(frontier)).all()
        allowed: dict[str, list] = {}
        for a in db.query(SlotAllowedItem).filter(SlotAllowedItem.slot_id.in_([r.id for r in rows])):
            allowed.setdefault(a.slot_id, []).append(a.allowed_item_id)
        frontier = []
        for r in rows:
            drawn = (baked.get(r.parent_item_id) or {}).get(r.slot_game_name) or ()
            fits = [tpl for tpl in allowed.get(r.id) or [] if tpl in drawn]
            if not r.slot_game_name or not fits:
                continue
            slots.setdefault(r.parent_item_id, []).append(
                {"slot": r.slot_game_name, "name": r.slot_name or r.slot_game_name, "allowed": fits}
            )
            for tpl in fits:
                if tpl not in seen:
                    seen.add(tpl)
                    frontier.append(tpl)
    parts = {tpl for rows in slots.values() for r in rows for tpl in r["allowed"]}
    items = {i.id: _entry(i) for i in db.query(Item).filter(Item.id.in_(list(parts)))}
    # a slot keeps only parts tarkov.db knows, and goes when none are left
    for tpl in list(slots):
        kept = [{**r, "allowed": [a for a in r["allowed"] if a in items]} for r in slots[tpl]]
        slots[tpl] = [r for r in kept if r["allowed"]]
        if not slots[tpl]:
            del slots[tpl]
    return slots, items


def _build_catalog() -> dict:
    lib = build_images.character3d_library()
    with SessionLocal() as db:
        worn = db.query(Item).filter(Item.id.in_(list(lib["items"]))).all()
        melee = db.query(Item).filter(Item.category_ids.like(f"%{KNIFE}%")).all()
        guns = db.query(Item).filter(Item.is_weapon == True).all()
        defaults = _default_parts(db, [item.id for item in worn])
        attach_slots, attachments = _attachment_slots(
            db, [item.id for item in worn if lib["items"].get(item.id) == "Headwear"], lib.get("attach") or {}
        )
    gear: dict[str, list] = {slot: [] for slot in atlas_lookup.CHARACTER_SLOTS}
    for item in worn:
        slot = lib["items"].get(item.id)
        if slot in gear:
            # armored or not, which splits helmets from hats and armored rigs from plain ones
            row = {**_entry(item), "armored": item.armor_kind is not None}
            if defaults.get(item.id):
                row["parts"] = defaults[item.id]
            gear[slot].append(row)
    knives = [_entry(i) for i in melee if not i.is_weapon]
    # and the bots' own (Tagilla's sledgehammer), which tarkov.dev doesn't list: no icon
    known = {k["tpl"] for k in knives}
    knives += [{"tpl": t, "icon": None, **names} for t, names in lib.get("melee", {}).items() if t not in known]
    for rows in [*gear.values(), knives]:
        rows.sort(key=lambda r: r["en"].lower())
    pools = lib.get("pools")
    # each preset variant's numbered variations (character_roll.variations), none without pools
    presets = [
        {
            **p,
            "variants": [
                {
                    **v,
                    "variations": (
                        len(character_roll.variations(pools, p["id"], None if v["id"] == "default" else v["id"]))
                        if pools
                        else 0
                    ),
                }
                for v in p["variants"]
            ],
        }
        for p in lib["presets"]
    ]
    traders = []
    for t in lib.get("traders", {}).values():
        row = {"id": t["id"], "en": t["en"], "zh": t["zh"]}
        # a cutscene character's other versions name it as their parent, with their own label
        for field in ("group", "parent", "version"):
            if t.get(field):
                row[field] = t[field]
        traders.append(row)
    # every gun's names and its factory preset's icon, for the builder's weapon rows
    weapons = {
        g.id: {"icon": g.preset_icon_link or g.icon_link, "sidearm": g.weapon_category in SIDEARMS, **_names(g)}
        for g in guns
    }
    return {
        "outfits": _outfit_groups(lib),
        "gear": gear,
        "melee": knives,
        "guns": weapons,
        # a helmet's attachment slots and theirs, by holder, and every part that fits them
        "attachSlots": attach_slots,
        "attachments": attachments,
        "presets": presets,
        "traders": traders,
    }


def catalog() -> dict:
    """The builder's catalog, made at most hourly (tarkov.db's names change with its syncs)."""
    return _catalog_entry()["body"]


def _catalog_entry() -> dict:
    """{at, body, etag}: the catalog and a tag of its contents."""
    with _catalog_lock:
        if not _catalog or time.monotonic() - _catalog["at"] > CATALOG_SECONDS:
            body = _build_catalog()
            raw = json.dumps(body, sort_keys=True, ensure_ascii=False).encode("utf-8")
            _catalog.update(at=time.monotonic(), body=body, etag=f'"{hashlib.sha256(raw).hexdigest()[:32]}"')
        return dict(_catalog)


@router.get("/atlas/api/image-gen/catalog")
def image_gen_catalog(request: Request, response: Response):
    """Everything the character builder offers: the outfit pieces, gear by slot, melee weapons and
    the presets (the page shows them to supporters only, but none of it is secret). Browsers ask
    again on every visit, answered 304 while it hasn't changed, so new characters show at once."""
    if not build_images.character3d_available():
        raise HTTPException(status_code=503, detail={"error": "render"})
    try:
        entry = _catalog_entry()
    except (OSError, KeyError, ValueError, TypeError, AttributeError):
        raise HTTPException(status_code=503, detail={"error": "render"})
    headers = {"Cache-Control": "public, no-cache", "ETag": entry["etag"]}
    if entry["etag"] in (request.headers.get("if-none-match") or ""):
        return Response(status_code=304, headers=headers)
    response.headers.update(headers)
    return entry["body"]


def _bad(what: str) -> HTTPException:
    return HTTPException(status_code=422, detail={"error": "character", "what": what})


def _tree(node, count: list, depth: int = 0) -> dict:
    """A part and everything on it as {slot, tpl, on?, children}, checked and capped."""
    if depth > MAX_DEPTH or not isinstance(node, dict):
        raise _bad("parts")
    tpl, slot, kids = node.get("tpl"), node.get("slot"), node.get("children") or []
    if not isinstance(tpl, str) or not _TPL_RE.fullmatch(tpl) or not isinstance(slot, str):
        raise _bad("parts")
    if not _SLOT_RE.fullmatch(slot) or not isinstance(kids, list):
        raise _bad("parts")
    count[0] += 1
    if count[0] > MAX_NODES:
        raise _bad("parts")
    out = {"slot": slot, "tpl": tpl, "children": [_tree(k, count, depth + 1) for k in kids]}
    if isinstance(node.get("on"), bool):
        out["on"] = node["on"]
    return out


def _from_build(slot: str, build, count: list) -> list:
    """A weapon from an EFTForge build code's payload ({g, p}) as SPT-format items in `slot`."""
    if not isinstance(build, dict):
        raise _bad("weapons")
    gun, pairs = build.get("g"), build.get("p")
    if not isinstance(gun, str) or not _TPL_RE.fullmatch(gun) or not isinstance(pairs, list):
        raise _bad("weapons")
    if len(pairs) > MAX_PAIRS:
        raise _bad("weapons")
    for pair in pairs:
        if not (
            isinstance(pair, list) and len(pair) == 2 and all(isinstance(x, str) and _TPL_RE.fullmatch(x) for x in pair)
        ):
            raise _bad("weapons")
    count[0] += len(pairs) + 1
    if count[0] > MAX_NODES:
        raise _bad("parts")
    try:
        items = build_spt_items(gun, pairs)
    except ValueError:
        raise _bad("weapons")
    # the build's root stands in the hideout; on a character it goes in the weapon slot
    items[0] = {**items[0], "slotId": slot, "parentId": atlas_lookup.CHARACTER_ROOT}
    for item in items[1:]:
        if item["parentId"] == "hideout":
            item["parentId"] = atlas_lookup.CHARACTER_ROOT
    return items


@router.post("/atlas/api/image-gen/character")
def image_gen_character(
    response: Response,
    head: str = Body(...),
    body: str = Body(...),
    feet: str = Body(...),
    gear: list = Body([]),
    weapons: dict = Body({}),
    x_supporter_key: str | None = Header(None),
):
    """A supporter's character, made into the spec the picture endpoint draws: {head, body, feet}
    (outfit pieces the catalog offers), gear [{slot, tpl, children}] (one per worn slot, each a
    piece the catalog offers for it) and weapons {slot: {tree: {slot, tpl, children}} or
    {build: {g, p}}} (an EFTForge build code's payload). Answers what /atlas/api/lookup's
    character.full3d gives, each weapon with its names."""
    _no_store(response)
    who = supporters.require_active(x_supporter_key)
    return _make_character(_library(), head, body, feet, gear, weapons, lambda: supporters.take_character(who["id"]))


@router.post("/atlas/api/image-gen/trader")
def image_gen_trader(
    response: Response,
    trader: str = Body(..., embed=True),
    x_supporter_key: str | None = Header(None),
):
    """A trader as a supporter's character: what /atlas/api/image-gen/character answers, for one
    of the catalog's traders or cutscene characters (Kitbash! draws each whole, from their own
    model, holding nothing)."""
    _no_store(response)
    who = supporters.require_active(x_supporter_key)
    found = _library().get("traders", {}).get(trader)
    if found is None:
        raise _bad("trader")
    supporters.take_character(who["id"])
    try:
        return atlas_lookup.keep_trader3d(found["id"], found["piece"])
    except OSError:
        raise HTTPException(status_code=503, detail={"error": "render"})


def _library() -> dict:
    if not build_images.character3d_available():
        raise HTTPException(status_code=503, detail={"error": "render"})
    try:
        return build_images.character3d_library()
    except (OSError, KeyError, ValueError, TypeError, AttributeError):
        raise HTTPException(status_code=503, detail={"error": "render"})


def _make_character(lib: dict, head: str, body: str, feet: str, gear: list, weapons: dict, take=None) -> dict:
    """A character checked against the catalog and made into a kept spec: full3d's shape.
    take() is called once it has passed every check, just before the spec is kept, so a
    refused character costs no allowance."""
    for value, key in ((head, "heads"), (body, "bodies"), (feet, "feet")):
        if value not in lib[key]:
            raise _bad(key)
    # a body that carries the face goes with its empty head, and an empty head with nothing else
    fixed = lib.get("fixed_heads") or {}
    if fixed.get(body, head) != head or (body not in fixed and head in (lib.get("empty_heads") or ())):
        raise _bad("heads")
    if len(gear) > len(atlas_lookup.CHARACTER_SLOTS) or len(weapons) > len(atlas_lookup.CHARACTER3D_WEAPON_SLOTS):
        raise _bad("parts")
    count = [0]
    trees = [_tree(node, count) for node in gear]
    slots = [t["slot"] for t in trees]
    if len(set(slots)) != len(slots):
        raise _bad("gear")
    for t in trees:
        if t["slot"] not in atlas_lookup.CHARACTER_SLOTS or lib["items"].get(t["tpl"]) != t["slot"]:
            raise _bad("gear")
    held: dict[str, list] = {}
    for slot, value in weapons.items():
        if slot not in atlas_lookup.CHARACTER3D_WEAPON_SLOTS or not isinstance(value, dict):
            raise _bad("weapons")
        if "build" in value:
            held[slot] = _from_build(slot, value["build"], count)
        else:
            tree = _tree(value.get("tree"), count)
            if tree["slot"] != slot:
                raise _bad("weapons")
            held[slot] = atlas_lookup._profile_items([tree])
    roots = [its[0]["_tpl"] for its in held.values()]
    with SessionLocal() as db:
        items = {i.id: i for i in db.query(Item).filter(Item.id.in_(roots)).all()}
    bots_melee = lib.get("melee", {})
    for slot, its in held.items():
        tpl = its[0]["_tpl"]
        item = items.get(tpl)
        # a melee weapon tarkov.db knows, or one a bot carries that it doesn't (the catalog's)
        knife = (item is not None and KNIFE in (item.category_ids or "")) or (item is None and tpl in bots_melee)
        if (slot == "Scabbard") != knife or (slot != "Scabbard" and (item is None or not item.is_weapon)):
            raise _bad("weapons")
        # a pistol only in the holster, and a primary weapon never there
        if slot != "Scabbard" and (slot == "Holster") != (item.weapon_category in SIDEARMS):
            raise _bad("weapons")
    worn = atlas_lookup._profile_items(trees)
    if take is not None:
        take()
    try:
        full3d = atlas_lookup.keep_character3d({"head": head, "body": body, "feet": feet}, worn, held, items)
    except (build_images.Unrenderable, KeyError, ValueError):
        raise _bad("render")
    except OSError:
        raise HTTPException(status_code=503, detail={"error": "render"})
    if full3d is None:
        raise _bad("render")
    for w in full3d["weapons"]:
        item = items.get(w["tpl"])
        if item is not None:
            w.update(_names(item))
        elif w["tpl"] in bots_melee:
            w.update(bots_melee[w["tpl"]])
    return full3d


@router.post("/atlas/api/image-gen/random")
def image_gen_random(
    response: Response,
    preset: str = Body(...),
    variant: str = Body("default"),
    variation: int | None = Body(None),
    x_supporter_key: str | None = Header(None),
):
    """A preset bot dressed at random, the way the game generates one (services/character_roll),
    with variant's seasonal pieces where it has them: what the character endpoint answers, plus
    the character itself as `build` (gear trees and weapon trees), for the page's builder. With
    `variation` (1 up to the catalog's count for the variant), its numbered variation: the same
    roll every time."""
    _no_store(response)
    who = supporters.require_active(x_supporter_key)
    lib = _library()
    pools = lib.get("pools")
    if not pools or not _SLOT_RE.fullmatch(preset) or not _SLOT_RE.fullmatch(variant):
        raise HTTPException(status_code=404, detail="Not found")
    # only a preset and variant the catalog offers, so made up ones can't fill variations' memo
    found = next((p for p in lib["presets"] if p.get("id") == preset), None)
    if found is None or variant not in {v.get("id") for v in found.get("variants") or ()}:
        raise HTTPException(status_code=404, detail="Not found")
    season = None if variant == "default" else variant
    rng = None
    if variation is not None:
        seeds = character_roll.variations(pools, preset, season)
        if not 1 <= variation <= len(seeds):
            raise HTTPException(status_code=404, detail="Not found")
        rng = character_roll.seeded(preset, season, seeds[variation - 1])
    build = character_roll.roll(pools, preset, season, rng)
    if build is None:
        raise HTTPException(status_code=404, detail="Not found")
    supporters.take_character(who["id"])
    weapons = {slot: {"tree": tree} for slot, tree in build["weapons"].items()}
    full3d = _make_character(lib, build["head"], build["body"], build["feet"], build["gear"], weapons)
    return {**full3d, "build": build}


# ---------- the API guide ----------

DOCS_FILE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "image_gen_api_docs.json")


@router.get("/atlas/api/image-gen/docs")
def image_gen_docs(response: Response):
    """The guide to the image generator's API for supporters' sites, shown at /atlas/image-gen/api:
    {"rev", "date", "changes": {"en", "zh"}, "html": {"en", "zh"}, "previous"}, as /atlas/api/docs
    serves the key holders' guide."""
    try:
        with open(DOCS_FILE, encoding="utf-8") as f:
            docs = json.load(f)
    except (FileNotFoundError, ValueError):
        raise HTTPException(status_code=503, detail="The guide is not available")
    response.headers["Cache-Control"] = "public, max-age=300"
    return docs


# ---------- the header's button ----------


def entry_shown() -> bool:
    return os.path.isfile(ENTRY_FILE)


@router.get("/atlas/api/image-gen/entry")
def image_gen_entry(response: Response):
    response.headers["Cache-Control"] = "no-store"
    return {"shown": entry_shown()}


@router.get("/admin/atlas/image-gen-entry", dependencies=[Depends(require_admin)])
def admin_get_image_gen_entry():
    return {"shown": entry_shown()}


@router.post("/admin/atlas/image-gen-entry", dependencies=[Depends(require_admin)])
def admin_set_image_gen_entry(shown: bool = Body(..., embed=True)):
    if shown:
        os.makedirs(os.path.dirname(ENTRY_FILE) or ".", exist_ok=True)
        open(ENTRY_FILE, "w").close()
    else:
        try:
            os.remove(ENTRY_FILE)
        except FileNotFoundError:
            pass
    return {"shown": shown}


# ---------- admin: supporters by hand ----------


@router.get("/admin/atlas/supporters", dependencies=[Depends(require_admin)])
def admin_list_supporters():
    return {"supporters": supporters.listing()}


@router.post("/admin/atlas/supporters", dependencies=[Depends(require_admin)])
def admin_grant_supporter(days: float = Body(..., gt=0, le=3650), note: str = Body("")):
    """A supporter made by hand (testing, gifts) with days of time; its key is shown only here."""
    return supporters.grant(days, note)


@router.post("/admin/atlas/supporters/{supporter_id}/extend", dependencies=[Depends(require_admin)])
def admin_extend_supporter(supporter_id: int, days: float = Body(..., embed=True, ge=-3650, le=3650)):
    return supporters.extend(supporter_id, days)


@router.post("/admin/atlas/supporters/{supporter_id}/revoke-keys", dependencies=[Depends(require_admin)])
def admin_revoke_supporter_keys(supporter_id: int):
    return {"revoked": supporters.revoke_keys(supporter_id)}


@router.post("/admin/atlas/supporters/reconcile", dependencies=[Depends(require_admin)])
def admin_reconcile_supporters():
    """Read Afdian's newest orders back now."""
    if not afdian.configured():
        raise HTTPException(status_code=503, detail="Afdian isn't configured")
    try:
        return {"new": supporters.reconcile()}
    except afdian.AfdianError as exc:
        raise HTTPException(status_code=502, detail=str(exc))
