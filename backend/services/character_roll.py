"""Randomize for Atlas' image generator: a bot dressed the way the game generates one in raid.

The pools come from Kitbash!'s data/character-pools.json (scripts/bake_character_catalog.py, from
SPT's bot data), kept to what Kitbash! can draw: for each preset bot its weighted head, body and
feet, its weighted pieces for each worn and weapon slot, how often it fills each slot and each
part slot (chances, in percent; "<item>/<slot>" is one item's own), its parts lists (mods: item ->
part slot -> the parts it may put there, one it uses more often named more often), and its seasonal
pieces; for each item, its part slots (required or not, and the parts each allows) and the worn
slots it keeps off the character.

A roll, as SPT's bot generator does it: a weighted head, body and feet; each worn slot filled as
often as the bot fills it (a seasonal variant adds its pieces to the slot's choices and always
fills the slot), with a weighted piece, unless a piece already worn blocks it; each weapon slot
the same way, a pistol always where no long gun was rolled; each piece's parts, every required part slot and the others as often as the bot fills
them, with any part the bot may put there that the item allows, down the tree. Everything on a
helmet is switched on (face shields and NVGs down), as the presets have it. Parts that would only
hold ammo are left out, as the presets leave them out.

A bot's numbered variations (variations, seeded) are rolls like any other, each from its own fixed
seed, so "Variation 3" is the same character every time and on every server: the first VARIATIONS
different rolls among the first TRIES seeds (a bot with little to pick from has fewer).
"""

import json
import random
import re

WORN = ("Headwear", "Earpiece", "Eyewear", "FaceCover", "ArmorVest", "TacticalVest", "Backpack", "ArmBand")
WEAPONS = ("FirstPrimaryWeapon", "SecondPrimaryWeapon", "Holster", "Scabbard")
# The order worn slots are rolled in: the ones that block others first, as SPT has it
ORDER = ("Headwear", "FaceCover", "Eyewear", "Earpiece", "ArmorVest", "TacticalVest", "Backpack", "ArmBand")
SKIP_SLOTS = re.compile(r"^(patron_in_weapon|cartridges|camora)")
MAX_DEPTH = 10
VARIATIONS = 20
TRIES = 100

_variations: dict = {}


def _weighted(rng: random.Random, weights: dict) -> str | None:
    pool = [(t, w) for t, w in sorted(weights.items()) if w > 0]
    if not pool:
        return None
    return rng.choices([t for t, _ in pool], weights=[w for _, w in pool])[0]


def _rolls(rng: random.Random, percent) -> bool:
    return rng.random() * 100 < (percent if isinstance(percent, (int, float)) else 100)


def _parts(rng: random.Random, tpl: str, pool: dict, items: dict, chances: dict, depth: int = 0) -> list:
    if depth >= MAX_DEPTH:
        return []
    slots = (items.get(tpl) or {}).get("slots") or {}
    out = []
    for slot, choices in sorted((pool["mods"].get(tpl) or {}).items()):
        if SKIP_SLOTS.match(slot):
            continue
        info = slots.get(slot) or {}
        # an item's own chance for the slot, where the bot has one, over the bot's for any such slot
        if not info.get("required") and not _rolls(rng, chances.get(f"{tpl}/{slot}", chances.get(slot, 100))):
            continue
        allowed = set(info.get("allowed") or ())
        fits = [c for c in choices if c in allowed]
        if not fits:
            continue
        child = rng.choice(fits)
        out.append({"slot": slot, "tpl": child, "children": _parts(rng, child, pool, items, chances, depth + 1)})
    return out


def _switch_on(nodes: list) -> None:
    for node in nodes:
        node["on"] = True
        _switch_on(node["children"])


def seeded(bot: str, season: str | None, seed: int) -> random.Random:
    # a string seed is hashed with SHA-512, so it rolls the same everywhere
    return random.Random(f"{bot}/{season or 'default'}/{seed}")


def variations(pools: dict, bot: str, season: str | None = None) -> list[int]:
    """The seeds of `bot`'s numbered variations (with `season`'s pieces): Variation n is
    roll(pools, bot, season, seeded(bot, season, seeds[n - 1])). Empty for a bot the pools don't
    have. Worked out once per pools."""
    key = (id(pools), bot, season)
    if key not in _variations:
        seen: set = set()
        seeds = []
        for seed in range(TRIES):
            build = roll(pools, bot, season, seeded(bot, season, seed))
            if build is None:
                break
            look = json.dumps(build, sort_keys=True)
            if look not in seen:
                seen.add(look)
                seeds.append(seed)
                if len(seeds) == VARIATIONS:
                    break
        _variations[key] = seeds
    return _variations[key]


def roll(pools: dict, bot: str, season: str | None = None, rng: random.Random | None = None) -> dict | None:
    """One randomly dressed `bot` (with `season`'s pieces in, where it has them), as the image
    generator's character endpoint takes it: {head, body, feet, gear: [tree], weapons: {slot:
    tree}}. None for a bot the pools don't have."""
    pool = (pools.get("bots") or {}).get(bot)
    if pool is None:
        return None
    rng = rng or random.Random()
    items = pools.get("items") or {}
    look = pool["appearance"]
    chances = pool.get("chances") or {}
    filled = chances.get("equipment") or {}
    extra = (pool.get("seasons") or {}).get(season) or {}

    def choices(slot: str) -> dict:
        return {**(pool["equipment"].get(slot) or {}), **(extra.get(slot) or {})}

    build = {
        "head": _weighted(rng, look["head"]),
        "body": _weighted(rng, look["body"]),
        "feet": _weighted(rng, look["feet"]),
        "gear": [],
        "weapons": {},
    }
    blocked: set = set()
    for slot in ORDER:
        if slot in blocked or not (slot in extra or _rolls(rng, filled.get(slot, 0))):
            continue
        # a seasonal piece is what makes the variant, so it's always the one worn
        tpl = _weighted(rng, extra.get(slot) or choices(slot))
        if tpl is None:
            continue
        children = _parts(rng, tpl, pool, items, chances.get("equipmentMods") or {})
        if slot == "Headwear":
            _switch_on(children)
        build["gear"].append({"slot": slot, "tpl": tpl, "children": children})
        blocked.update((items.get(tpl) or {}).get("blocks") or ())
    # a piece rolled before the one that blocks it comes off again
    build["gear"] = [g for g in build["gear"] if g["slot"] not in blocked]
    build["gear"].sort(key=lambda g: WORN.index(g["slot"]))
    for slot in WEAPONS:
        # a bot without a long gun gets a pistol, as SPT arms one
        unarmed = slot == "Holster" and not set(build["weapons"]) & {"FirstPrimaryWeapon", "SecondPrimaryWeapon"}
        if not (slot in extra or unarmed or _rolls(rng, filled.get(slot, 0))):
            continue
        tpl = _weighted(rng, choices(slot))
        if tpl is not None:
            build["weapons"][slot] = {
                "slot": slot,
                "tpl": tpl,
                "children": _parts(rng, tpl, pool, items, chances.get("weaponMods") or {}),
            }
    return build
