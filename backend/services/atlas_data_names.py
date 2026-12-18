"""Readable names for the data manager (routers/atlas_data.py), by the same rules as the change
tracker's: every 24 hex id the game's locales name, under any of the keys they use for one; the
locations one locale name covers, told apart; the ids no locale names, by the element they are;
and list entries (a boss spawn, an exit, a bot preset) by what they call themselves.

Names are {"en": ..., "ch": ...}, either one possibly missing.
"""

from __future__ import annotations

import os
import re
from typing import Any, Callable

ID_RE = re.compile(r"^[0-9a-f]{24}$")
# "<id> Name", "<id> name", "<id> Nickname", "<id> ShortName" or the bare "<id>", best first
_SUFFIXES = (" Name", " name", " Nickname", " ShortName", "")
_LOCALE_KEY_RE = re.compile(r"^([0-9a-f]{24})( Name| name| Nickname| ShortName)?$")

_TEMPLATE_KEYS = ("templateId", "_tpl")
_NAME_KEYS = ("Name", "systemName", "_name")

# What only a location's own Id says about it, for the locations one locale name covers
_VARIANTS = {
    "Terminal_ui": ("map screen", "地图界面"),
    "Sandbox_start": ("tutorial", "新手教程"),
    "factory4_day": ("day", "白天"),
    "factory4_night": ("night", "夜间"),
    "laboratory_dark": ("Dark Lab", "黑暗实验室"),
}
_NO_LEVELS = {"laboratory", "laboratory_dark"}

# Bot roles are named in the locale under the quest kill keys or the scav role keys (their case
# varies); a sniper scav is a Scav under the quest keys, so its scav key goes first. Roles newer
# than those keys are named here.
ROLE_KEYS = ("QuestCondition/Elimination/Kill/BotRole/{}", "ScavRole/{}")
_ROLE_FIRST = {"marksman": "ScavRole/Marksman"}
_ROLES = {
    "bossBoar": "Kaban",
    "bossKnight": "Knight",
    "followerBigPipe": "Big Pipe",
    "followerBirdEye": "Birdeye",
    "bossKolontay": "Kollontay",
    "bossPartisan": "Partisan",
    "bossZryachiy": "Zryachiy",
    "followerBoar": "Kaban guard",
    "followerGluharAssault": "Glukhar guard (assault)",
    "followerGluharScout": "Glukhar guard (scout)",
    "followerGluharSecurity": "Glukhar guard (security)",
    "followerGluharSnipe": "Glukhar guard (sniper)",
    "followerKolontayAssault": "Kollontay guard (assault)",
    "followerKolontaySecurity": "Kollontay guard (security)",
    "followerSanitar": "Sanitar guard",
    "followerScourgeEventLab": "Scourge guard",
    "pmcBEAR": "BEAR",
    "pmcUSEC": "USEC",
    "pmcBotBlackDiv": "Black Division",
    "pmcBotBlackDivSeason": "Black Division (season)",
}
# a bot preset's BotDifficulty under its locale key; the game calls normal Medium
DIFFICULTY_KEYS = {"easy": "Easy", "normal": "Medium", "hard": "Hard", "impossible": "Impossible"}

Text = Callable[[str, str], "str | None"]  # (lang, locale key) -> text, any case


def locale_names(locales: dict[str, dict]) -> dict[str, dict[str, str]]:
    """{id: {lang: name}} from every locale key that names an id, the best kind of key winning."""
    best: dict[str, dict[str, tuple[int, str]]] = {}
    for lang, table in locales.items():
        for key, text in table.items():
            if not isinstance(text, str) or not text.strip():
                continue
            m = _LOCALE_KEY_RE.match(key)
            if not m:
                continue
            rank = _SUFFIXES.index(m.group(2) or "")
            have = best.setdefault(m.group(1), {}).get(lang)
            if have is None or rank < have[0]:
                best[m.group(1)][lang] = (rank, text.strip())
    return {i: {lang: v[1] for lang, v in by_lang.items()} for i, by_lang in best.items()}


def location_variants(locations: dict, base: Callable[[str, str], "str | None"]) -> dict[str, dict[str, str]]:
    """{id: {lang: name}} for every location whose locale name another one shares, with what
    sets it apart: its level range when one is the other's high level version, what its Id
    says, and the Id itself when that still leaves two alike. "Ground Zero" becomes
    "Ground Zero (levels 1-20)", "Ground Zero (level 21+)" and "Ground Zero (tutorial)"."""
    locs = {i: v for i, v in locations.items() if isinstance(v, dict) and isinstance(v.get("Id"), str)}
    by_name: dict[str, list[str]] = {}
    for i in locs:
        if name := base("en", i):
            by_name.setdefault(name, []).append(i)
    by_key = {v["Id"]: i for i, v in locs.items()}
    out: dict[str, dict[str, str]] = {}
    for group in by_name.values():
        if len(group) < 2:
            continue
        parts: dict[str, list[tuple[str, str]]] = {}
        for i in group:
            loc, found = locs[i], []
            high = by_key.get(loc.get("HighLevelLocationId") or "")
            parent = next((p for p in group if locs[p].get("HighLevelLocationId") == loc["Id"]), None)
            if loc["Id"] in _NO_LEVELS:
                pass
            elif parent is not None and isinstance(locs[parent].get("RequiredPlayerLevelMax"), int):
                n = locs[parent]["RequiredPlayerLevelMax"] + 1
                found.append((f"level {n}+", f"{n} 级及以上"))
            elif high in group and isinstance(loc.get("RequiredPlayerLevelMax"), int):
                n = loc["RequiredPlayerLevelMax"]
                found.append((f"levels 1-{n}", f"1-{n} 级"))
            if variant := _VARIANTS.get(loc["Id"]):
                found.append(variant)
            parts[i] = found
        seen: dict[tuple, int] = {}
        for i in group:
            seen[tuple(parts[i])] = seen.get(tuple(parts[i]), 0) + 1
        for i in group:
            found = parts[i]
            if seen[tuple(found)] > 1:
                found = [*found, (locs[i]["Id"], locs[i]["Id"])]
            if not found:
                continue  # the one the others are told apart from keeps the plain name
            for lang, sep, open_, close in (("en", ", ", " (", ")"), ("ch", "，", "（", "）")):
                name = base(lang, i) or base("en", i)
                words = sep.join(p[0] if lang == "en" else p[1] for p in found)
                out.setdefault(i, {})[lang] = f"{name}{open_}{words}{close}"
    return out


def collect_elements(value: Any, wanted: Callable[[str], bool], out: dict[str, dict], limit: int = 200000) -> None:
    """The element of each id wanted() takes: a dict whose id or _id it is, or that sits under
    it as a key (globals' ItemPresets, GameModes)."""
    stack = [value]
    while stack and len(out) < limit:
        v = stack.pop()
        if isinstance(v, dict):
            i = v.get("id", v.get("_id"))
            if isinstance(i, str) and ID_RE.match(i) and i not in out and wanted(i):
                out[i] = v
            for k, x in v.items():
                if isinstance(x, dict) and ID_RE.match(k) and k not in out and wanted(k):
                    out[k] = x
                if isinstance(x, (dict, list)):
                    stack.append(x)
        elif isinstance(v, list):
            stack.extend(x for x in v if isinstance(x, (dict, list)))


def element_name(el: dict, item_name: Callable[[str, str], "str | None"], text: Text) -> dict[str, str] | None:
    """{lang: name} for an element no locale names: the item it's made from, a preset's root
    item with its own name, or its own Name, systemName or _name (as a locale key where it is one)."""
    tpl = next((el[k] for k in _TEMPLATE_KEYS if isinstance(el.get(k), str)), None)
    preset = None
    if tpl is None and isinstance(el.get("_items"), list):
        root = next((x for x in el["_items"] if isinstance(x, dict) and x.get("_id") == el.get("_parent")), None)
        tpl = preset = root.get("_tpl") if root else None
    raw = next((el[k].strip() for k in _NAME_KEYS if isinstance(el.get(k), str) and el[k].strip()), None)
    label = {}
    for lang in ("en", "ch"):
        item = item_name(lang, tpl) if isinstance(tpl, str) else None
        own = (text(lang, raw) or raw) if raw else None
        name = f"{item} ({own})" if preset and item and own else item or own
        if name:
            label[lang] = name
    return label or None


# ---------------------------------------------------
# List entries
# ---------------------------------------------------


def _raw_name(element: Any) -> tuple[str, str, str | None] | None:
    """(field, value, difficulty) of the field that names a list entry, if it has one."""
    if not isinstance(element, dict):
        return None
    for field in ("BossName", "Name", "Role"):
        value = element.get(field)
        if isinstance(value, str) and value.strip():
            difficulty = element.get("BotDifficulty") if field == "Role" else None
            return field, value.strip(), difficulty if isinstance(difficulty, str) else None
    return None


def list_entries(value: Any, base: list[str] | None = None, limit: int = 5000) -> list[tuple[list[str], tuple]]:
    """Every list entry in the value that names itself: (path, (field, value, difficulty))."""
    out: list[tuple[list[str], tuple]] = []
    stack: list[tuple[list[str], Any]] = [(list(base or []), value)]
    while stack and len(out) < limit:
        path, v = stack.pop()
        if isinstance(v, dict):
            stack.extend(([*path, str(k)], x) for k, x in v.items() if isinstance(x, (dict, list)))
        elif isinstance(v, list):
            for i, x in enumerate(v):
                if raw := _raw_name(x):
                    out.append(([*path, str(i)], raw))
                if isinstance(x, (dict, list)):
                    stack.append(([*path, str(i)], x))
    return out


def keys_for(raw: tuple) -> list[str]:
    """The locale keys a list entry's name may be under."""
    field, value, difficulty = raw
    if field == "Name":
        keys = [value]
    else:
        first = _ROLE_FIRST.get(value)
        keys = ([first] if first else []) + [k.format(value) for k in ROLE_KEYS]
    if difficulty and (d := DIFFICULTY_KEYS.get(difficulty.lower())):
        keys.append(f"BotDifficulty/{d}")
    return keys


def entry_labels(entries: list[tuple[list[str], tuple]], text: Text) -> dict[str, dict[str, str]]:
    """{path joined with "/": {lang: label}} for the entries, numbered where a list holds two alike."""

    def localized(raw):
        field, value, difficulty = raw
        out = {}
        for lang in ("en", "ch"):
            if field == "Name":
                name = text(lang, value) or value
            else:
                first = _ROLE_FIRST.get(value)
                name = (first and text(lang, first)) or next(
                    (t for k in ROLE_KEYS if (t := text(lang, k.format(value)))), None
                )
                name = name or _ROLES.get(value) or value
            if difficulty:
                d = DIFFICULTY_KEYS.get(difficulty.lower())
                name = f"{name} · {(d and text(lang, f'BotDifficulty/{d}')) or difficulty}"
            out[lang] = name
        return out

    shown = [(path, localized(raw)) for path, raw in entries]
    # number the entries of one list that show the same name
    totals: dict[tuple, int] = {}
    for path, label in shown:
        key = (tuple(path[:-1]), label["en"])
        totals[key] = totals.get(key, 0) + 1
    seen: dict[tuple, int] = {}
    out = {}
    for path, label in shown:
        key = (tuple(path[:-1]), label["en"])
        if totals[key] > 1:
            seen[key] = seen.get(key, 0) + 1
            label = {lang: f"{t} #{seen[key]}" for lang, t in label.items()}
        out["/".join(path)] = label
    return out


# ---------------------------------------------------
# Pictures
# ---------------------------------------------------

TARKOV_DEV = "https://assets.tarkov.dev/"
# The players page's own art (frontend/assets/images/atlas-lookup, see its README), served from
# the site's root; a picture is only named where its file is there
ART_URL = "/assets/images/atlas-lookup/"
ART_DIR = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "..", "frontend", "assets", "images", "atlas-lookup"
)


def _local(path: str) -> str | None:
    return ART_URL + path if os.path.isfile(os.path.join(ART_DIR, *path.split("/"))) else None


def art_for(file: str, records: list[tuple[str, Any]], arena: bool) -> dict[str, str]:
    """{id: picture address} for the ids a file holds that have one: items' tarkov.dev icons,
    achievements' (Arena's our own badges), the clothing and head icons the players page and
    image generator use, traders', quests' and seasonal modifiers' tarkov.dev pictures, the
    endings' badges and the prestige levels' icons."""
    out: dict[str, str] = {}
    if file == "client/items":
        return {k: f"{TARKOV_DEV}{k}-icon.webp" for k, _v in records if ID_RE.match(k)}
    # the file's own entries only (a record keyed by its id, or a top level list's entries),
    # never the ids of what they hold (an achievement's conditions)
    elements: dict[str, dict] = {}
    for k, v in records:
        leaf = k.rsplit("/", 1)[-1]
        if ID_RE.match(leaf):
            elements[leaf] = v if isinstance(v, dict) else {}
        elif isinstance(v, list):
            for el in v:
                i = el.get("id", el.get("_id")) if isinstance(el, dict) else None
                if isinstance(i, str) and ID_RE.match(i):
                    elements[i] = el
    ids = set(elements)
    if file == "client/achievement/list":
        for i in ids:
            art = _local(f"arena/achievements/{i}.webp") if arena else f"{TARKOV_DEV}achievement-{i}-icon.webp"
            if art:
                out[i] = art
    elif file == "client/customization":
        for i in ids:
            art = _local(f"clothing/{i}.webp") or _local(f"heads/{i}.webp")
            if art:
                out[i] = art
    elif file in ("client/trading/api/traderSettings", "client/quest/list", "client/seasonal-perks/list"):
        out = {i: f"{TARKOV_DEV}{i}.webp" for i in ids}
    elif file == "client/ending/list":
        for i, el in elements.items():
            name = el.get("systemName")
            if isinstance(name, str) and (art := _local(f"endings/{name}.webp")):
                out[i] = art
    elif file == "client/arena/game-modes":
        # the players page's badge for each mode's rules (an event mode wears its base mode's)
        for i, el in elements.items():
            rules = el.get("ruleset")
            if (
                isinstance(rules, str)
                and re.fullmatch(r"[A-Za-z]+", rules)
                and (art := _local(f"arena/modes/{rules}.webp"))
            ):
                out[i] = art
    elif file == "client/prestige/list":
        # the levels come in order, the first prestige first
        for n, i in enumerate(elements, 1):
            out[i] = f"{TARKOV_DEV}prestige-{n}-icon.webp"
    return out
