"""Atlas' data manager: the game's full current files, browsed and searched a record at a time.

ATLAS_DATA_DIR holds one folder per mode (season, pvp, pve, arena), each with the game's own
responses as they came, under their endpoint's path: the whole `{"err": 0, "data": {...}}`
answer of client/items is `<mode>/client/items/response.json` (as a data repo keeps them) or
`<mode>/client/items.json`. They're written from outside; we only read.

PvP, PvP Season and PvE are nearly the same data, so they're one game here, EFT, and Arena is
the other. Each record of EFT is kept once with the modes it's in; where its value isn't the
same in all of them, each distinct value is kept as a variant with the modes that have it.
A record shows the variant of the mode the page asks for, which modes it's in, and how its
variants differ, path by path.

The files are far too big to send whole (the server has 4 Mbps), so each is cut into records
and indexed in SQLite (RUNTIME_DIR/atlas_data.sqlite3) with an FTS5 trigram index over every
record's key and names, which also finds Chinese text and part of an id. A record is one entry
of the file's data: an item of client/items, a string of a locale, a section of client/globals.
A section that's itself a big collection (globals' ItemPresets) is cut once more, into
`ItemPresets/<id>`. A game is indexed again whenever one of its modes' files changes, at most
every CHECK_SECONDS per worker.

Each mode's game version is the newest of the version-named files in its `metadata` folder
(`1.3.5.1.49322.bin`), which a data repo keeps one of per game build.

Names come from the locales (`client/locale/en` and `client/locale/ch`, "<id> Name"), so every
id in a record can be shown by name.

The data manager is for Atlas supporters only: every route needs an active supporter's key
(X-Supporter-Key, services/supporters.py: the same Afdian subscription as the image generator's
Character tab), and counts each request against its database allowance, the page's and their
own site's server's alike (the API, as the guide at /atlas/data/api says: backend/data/
data_api_docs.json, served by GET /atlas/api/data/docs; keep it true of the routes, and bump
its `rev` when it changes). No Atlas key opens it; the admin key does, for the maintainer, with
no allowance. Nothing is cached: the routes answer `private, no-store`.

The header's Database button is hidden on the other Atlas pages until the admin switches it on
with POST /admin/atlas/data-entry (a flag file, RUNTIME_DIR/atlas_data_shown, read by
GET /atlas/api/data/entry).
"""

import json
import os
import re
import sqlite3
import threading
import time
from typing import Annotated

from fastapi import APIRouter, Body, Depends, Header, HTTPException, Query, Request, Response

from config import RUNTIME_DIR
from routers.shared import require_admin
from services import atlas_data_names as naming
from services import supporters

router = APIRouter()

ATLAS_DATA_DIR = os.environ.get("ATLAS_DATA_DIR", "").strip()
INDEX_FILE = os.path.join(RUNTIME_DIR, "atlas_data.sqlite3")
SCHEMA_VERSION = 5

# each game's modes, the first the one whose order and names lead
GAMES = {"eft": ("pvp", "season", "pve"), "arena": ("arena",)}
MODE_GAME = {mode: game for game, modes in GAMES.items() for mode in modes}

CHECK_SECONDS = 30
PAGE_SIZE = 100
# a section bigger than this, holding at least SPLIT_MIN entries, is cut into records of its own
SPLIT_BYTES = 64 * 1024
SPLIT_MIN = 20
WRAP_MAX = 4
# a record bigger than this goes out as an outline, its big parts opened one at a time by path
MAX_VALUE_BYTES = 512 * 1024
MAX_NAMES = 3000
MAX_LOOKUP = 200
MAX_DIFFS = 300
DIFF_TEXT = 300
LOCALE_LANGS = ("en", "ch")

# endpoints the data manager leaves out: each trader's buy prices (one file per trader, thousands
# of prices each, different in every mode by nature) would bury the data that matters
EXCLUDED = ("client/items/prices",)

_ID_RE = re.compile(r"\b[0-9a-f]{24}\b")
_FILE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9/_.-]{0,200}$")

_lock = threading.Lock()
_checked: dict[str, float] = {}


# ---------------------------------------------------
# Access
# ---------------------------------------------------


_VERSION_FILE_RE = re.compile(r"^(\d+(?:\.\d+){2,5})\.[A-Za-z0-9]+$")


def game_versions(game: str) -> dict[str, str]:
    """{mode: its newest game version}, for the modes whose folder names one."""
    out = {}
    for mode in GAMES[game]:
        try:
            names = os.listdir(os.path.join(ATLAS_DATA_DIR, mode, "metadata"))
        except OSError:
            continue
        found = [m.group(1) for m in map(_VERSION_FILE_RE.match, names) if m]
        if found:
            out[mode] = max(found, key=lambda v: tuple(int(p) for p in v.split(".")))
    return out


def _gate(request: Request, response: Response, x_admin_key: str | None, x_supporter_key: str | None) -> None:
    """Let an active supporter in, counting the request against its allowance, or the admin;
    refuse anyone else as a supporter key's own refusal (401 supporter_key, 403 expired), which
    the page shows its supporter card for."""
    response.headers["Cache-Control"] = "private, no-store"
    if x_admin_key and not x_supporter_key:
        require_admin(request, x_admin_key)
        return
    supporter = supporters.require_active(x_supporter_key)
    supporters.take_data(supporter["id"])


def _game_of(game: str) -> tuple[str, ...]:
    if game not in GAMES:
        raise HTTPException(status_code=404, detail="Unknown game")
    if not ATLAS_DATA_DIR:
        raise HTTPException(status_code=503, detail="The data manager is not configured")
    return GAMES[game]


# ---------------------------------------------------
# Index
# ---------------------------------------------------


def _connect() -> sqlite3.Connection:
    os.makedirs(os.path.dirname(INDEX_FILE) or ".", exist_ok=True)
    db = sqlite3.connect(INDEX_FILE, timeout=60)
    db.row_factory = sqlite3.Row
    # the index is only ever rebuilt from the files, so an older layout is simply dropped
    if db.execute("PRAGMA user_version").fetchone()[0] != SCHEMA_VERSION:
        tables = [r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")]
        for table in tables:
            if not table.startswith("records_fts_"):
                db.execute(f'DROP TABLE IF EXISTS "{table}"')
        db.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
        db.commit()
    db.executescript("""
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS sources (
            game TEXT, mode TEXT, file TEXT, mtime REAL, size INTEGER, PRIMARY KEY (game, mode, file));
        CREATE TABLE IF NOT EXISTS files (
            game TEXT, file TEXT, size INTEGER, records INTEGER, shape TEXT, modes TEXT,
            differing INTEGER, partial INTEGER, updated REAL, PRIMARY KEY (game, file));
        CREATE TABLE IF NOT EXISTS records (
            id INTEGER PRIMARY KEY, game TEXT, file TEXT, key TEXT, name_en TEXT, name_ch TEXT,
            parent TEXT, size INTEGER, modes TEXT, differs INTEGER, partial INTEGER);
        CREATE INDEX IF NOT EXISTS records_file ON records (game, file, key);
        CREATE INDEX IF NOT EXISTS records_key ON records (game, key);
        CREATE TABLE IF NOT EXISTS variants (record_id INTEGER, modes TEXT, body TEXT);
        CREATE INDEX IF NOT EXISTS variants_record ON variants (record_id);
        CREATE TABLE IF NOT EXISTS names (
            game TEXT, id TEXT, en TEXT, ch TEXT, art TEXT, PRIMARY KEY (game, id));
        CREATE VIRTUAL TABLE IF NOT EXISTS records_fts USING fts5(key, name_en, name_ch, tokenize='trigram');
        """)
    return db


def _scan(directory: str) -> dict[str, tuple[float, int]]:
    """Every response under the mode's folder by its endpoint: `<endpoint>/response.json`, or
    `<endpoint>.json` under client/. Anything else there (a repo's own files) is left alone."""
    found = {}
    for root, dirs, names in os.walk(directory):
        dirs[:] = [d for d in dirs if not d.startswith(".")]
        here = os.path.relpath(root, directory).replace(os.sep, "/")
        for name in names:
            if name == "response.json":
                rel = here
            elif name.endswith(".json") and (here == "client" or here.startswith("client/")):
                rel = f"{here}/{name[:-5]}"
            else:
                continue
            if rel == "." or not _FILE_RE.match(rel) or _excluded(rel):
                continue
            stat = os.stat(os.path.join(root, name))
            found[rel] = (stat.st_mtime, stat.st_size)
    return found


def _excluded(rel: str) -> bool:
    return any(rel == e or rel.startswith(e + "/") for e in EXCLUDED)


def _path_of(directory: str, rel: str) -> str:
    nested = os.path.join(directory, *rel.split("/"), "response.json")
    return nested if os.path.isfile(nested) else os.path.join(directory, *rel.split("/")) + ".json"


def _dumps(value) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _load(path: str):
    try:
        with open(path, encoding="utf-8") as f:
            body = json.load(f)
    except (OSError, ValueError):
        return None
    return body.get("data", body) if isinstance(body, dict) and "data" in body else body


def _listed(value) -> bool:
    """Whether a value is a list of entries that each carry an id."""
    return (
        isinstance(value, list)
        and bool(value)
        and all(isinstance(v, dict) and any(isinstance(v.get(k), str) for k in ("_id", "id", "Id")) for v in value)
    )


def split_records(data) -> tuple[str, list[tuple[str, object]]]:
    """(shape, [(key, value)]): a dict's entries or a list's items (keyed by their _id, id or Id
    when they have one), with any big collection among them cut once more. Anything else is one record."""
    if isinstance(data, dict):
        out = []
        # a file that only wraps its entries in a few named lists (endings' "elements", seasonal
        # modifiers' "common" and "personal") lists those entries, not the wrappers
        wrapper = 0 < len(data) <= WRAP_MAX and all(_listed(v) for v in data.values())
        for key, value in data.items():
            if wrapper or (
                isinstance(value, (dict, list)) and len(value) >= SPLIT_MIN and len(_dumps(value)) > SPLIT_BYTES
            ):
                _shape, inner = split_records(value)
                out.extend((f"{key}/{k}", v) for k, v in inner)
            else:
                out.append((str(key), value))
        return "map", out
    if isinstance(data, list):
        out = []
        for i, value in enumerate(data):
            ident = (
                next((value[k] for k in ("_id", "id", "Id") if isinstance(value.get(k), str)), None)
                if isinstance(value, dict)
                else None
            )
            out.append((str(ident) if isinstance(ident, str) and ident else str(i), value))
        return "list", out
    return "value", [("", data)]


def merge_modes(per_mode: dict[str, list[tuple[str, object]]]) -> list[tuple[str, list[tuple[list[str], str]]]]:
    """Each mode's records of one file as one list, in the leading mode's order: (key, variants),
    each variant ([modes], value as JSON text), the modes that share one value together."""
    order: list[str] = []
    seen: dict[str, dict[str, list[str]]] = {}
    for mode, records in per_mode.items():
        for key, value in records:
            if key not in seen:
                seen[key] = {}
                order.append(key)
            seen[key].setdefault(_dumps(value), []).append(mode)
    return [(key, [(modes, text) for text, modes in seen[key].items()]) for key in order]


def _own_name(value, lang: str, text) -> str:
    """What a record calls itself where no locale names its id: a hideout area by its type, else
    its own name field, read as a locale key where it is one. A locale key the locale has no
    text for ("<id> name" of a quest not out yet) is no name."""
    if not isinstance(value, dict):
        return ""
    if isinstance(value.get("type"), int) and "stages" in value:
        return text(lang, f"hideout_area_{value['type']}_name") or ""
    for field in ("_name", "name", "Name", "_id"):
        raw = value.get(field)
        if isinstance(raw, str) and raw.strip():
            shown = text(lang, raw) or raw
            if _ID_RE.match(shown) and shown != value.get("_id"):
                return ""
            return shown if lang == "en" or shown != raw else ""
    return ""


def _reindex(db: sqlite3.Connection, game: str, found: dict[str, dict[str, tuple[float, int]]]) -> None:
    modes = GAMES[game]
    db.execute("BEGIN IMMEDIATE")
    try:
        old = [r[0] for r in db.execute("SELECT id FROM records WHERE game = ?", (game,))]
        db.executemany("DELETE FROM records_fts WHERE rowid = ?", ((i,) for i in old))
        db.executemany("DELETE FROM variants WHERE record_id = ?", ((i,) for i in old))
        for table in ("records", "files", "names", "sources"):
            db.execute(f"DELETE FROM {table} WHERE game = ?", (game,))  # nosec B608: fixed table names
        for mode, files in found.items():
            db.executemany(
                "INSERT INTO sources (game, mode, file, mtime, size) VALUES (?, ?, ?, ?, ?)",
                ((game, mode, f, m, s) for f, (m, s) in files.items()),
            )

        def directory(mode):
            return os.path.join(ATLAS_DATA_DIR, mode)

        # names first, by the change tracker's rules: every id the locales name (the leading
        # mode's win), the locations one name covers told apart; every record and every id it
        # holds is shown by name
        names: dict[str, dict[str, str]] = {}
        texts: dict[str, dict] = {}  # the leading mode's locales, for the names elements carry
        for mode in modes:
            locales = {}
            for lang in LOCALE_LANGS:
                if f"client/locale/{lang}" in found.get(mode, {}):
                    table = _load(_path_of(directory(mode), f"client/locale/{lang}"))
                    if isinstance(table, dict):
                        locales[lang] = table
                        texts.setdefault(lang, table)
            for i, by_lang in naming.locale_names(locales).items():
                for lang, text in by_lang.items():
                    names.setdefault(i, {}).setdefault(lang, text)
        for mode in modes:
            if "client/locations" in found.get(mode, {}):
                data = _load(_path_of(directory(mode), "client/locations"))
                locations = data.get("locations") if isinstance(data, dict) else None
                if isinstance(locations, dict):
                    variants = naming.location_variants(locations, lambda lang, i: names.get(i, {}).get(lang))
                    for i, by_lang in variants.items():
                        names[i] = {**names.get(i, {}), **by_lang}
                break

        def text(lang, key):
            value = texts.get(lang, {}).get(key)
            return value.strip() if isinstance(value, str) and value.strip() else None

        # each id's picture, by the file it's in, found while the files are read below
        art: dict[str, str] = {}

        # ids no locale names, by the element they are, found while the files are read below
        elements: dict[str, dict] = {}

        def unnamed(i):
            return i not in names

        every = sorted({f for files in found.values() for f in files})
        for rel in every:
            per_mode, shape = {}, "value"
            for mode in modes:
                if rel not in found.get(mode, {}):
                    continue
                data = _load(_path_of(directory(mode), rel))
                if data is None:
                    continue
                shape, per_mode[mode] = split_records(data)
            if not per_mode:
                continue
            merged = merge_modes(per_mode)
            for records in per_mode.values():
                for i, address in naming.art_for(rel, records, game == "arena").items():
                    art.setdefault(i, address)
                break
            if rel != "client/items" and not rel.startswith("client/locale/"):
                for records in per_mode.values():
                    naming.collect_elements([v for _k, v in records], unnamed, elements)
                    break
            differing = partial = 0
            for key, variants in merged:
                present = [m for m in modes if any(m in v[0] for v in variants)]
                differs = len(variants) > 1
                # missing only counts in a mode that has the file: a file fetched in one mode
                # alone (the bots' generation data) says nothing about the others
                is_partial = len(present) < len(per_mode)
                differing += differs
                partial += is_partial
                first = json.loads(variants[0][1])
                leaf = key.rsplit("/", 1)[-1]
                name = names.get(leaf, {})
                en = name.get("en") or _own_name(first, "en", text) or (first if isinstance(first, str) else "")
                ch = name.get("ch") or _own_name(first, "ch", text)
                parent = first.get("_parent", "") if isinstance(first, dict) else ""
                cur = db.execute(
                    "INSERT INTO records (game, file, key, name_en, name_ch, parent, size, modes, differs, partial)"
                    " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        game,
                        rel,
                        key,
                        en[:300],
                        ch[:300],
                        parent if isinstance(parent, str) else "",
                        len(variants[0][1]),
                        ",".join(present),
                        int(differs),
                        int(is_partial),
                    ),
                )
                db.executemany(
                    "INSERT INTO variants (record_id, modes, body) VALUES (?, ?, ?)",
                    ((cur.lastrowid, ",".join(vm), text) for vm, text in variants),
                )
                db.execute(
                    "INSERT INTO records_fts (rowid, key, name_en, name_ch) VALUES (?, ?, ?, ?)",
                    (cur.lastrowid, key, en[:300], ch[:300]),
                )
            stats = [found[m][rel] for m in per_mode]
            db.execute(
                "INSERT INTO files (game, file, size, records, shape, modes, differing, partial, updated)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    game,
                    rel,
                    max(s for _m, s in stats),
                    len(merged),
                    shape,
                    ",".join(per_mode),
                    differing,
                    partial,
                    max(m for m, _s in stats),
                ),
            )
        # the elements' names, then every record whose key is one of them takes it
        found_names = {}
        for i, el in elements.items():
            label = naming.element_name(el, lambda lang, tpl: names.get(tpl, {}).get(lang), text)
            if label:
                found_names[i] = label
        names.update(found_names)
        if found_names:
            for r in db.execute("SELECT id, key FROM records WHERE game = ?", (game,)).fetchall():
                label = found_names.get(r["key"].rsplit("/", 1)[-1])
                if not label:
                    continue
                en, ch = label.get("en", "")[:300], label.get("ch", "")[:300]
                db.execute("UPDATE records SET name_en = ?, name_ch = ? WHERE id = ?", (en, ch, r["id"]))
                db.execute("DELETE FROM records_fts WHERE rowid = ?", (r["id"],))
                db.execute(
                    "INSERT INTO records_fts (rowid, key, name_en, name_ch) VALUES (?, ?, ?, ?)",
                    (r["id"], r["key"], en, ch),
                )
        db.executemany(
            "INSERT INTO names (game, id, en, ch, art) VALUES (?, ?, ?, ?, ?)",
            (
                (game, i, names.get(i, {}).get("en", ""), names.get(i, {}).get("ch", ""), art.get(i))
                for i in names.keys() | art.keys()
            ),
        )
        db.execute("COMMIT")
    except BaseException:
        db.execute("ROLLBACK")
        raise


def _fresh(game: str) -> sqlite3.Connection:
    """The index, brought up to date with the game's files when they changed."""
    modes = _game_of(game)
    db = _connect()
    now = time.monotonic()
    if now - _checked.get(game, -CHECK_SECONDS) < CHECK_SECONDS:
        return db
    with _lock:
        if now - _checked.get(game, -CHECK_SECONDS) < CHECK_SECONDS:
            return db
        found = {}
        for mode in modes:
            directory = os.path.join(ATLAS_DATA_DIR, mode)
            if os.path.isdir(directory):
                found[mode] = _scan(directory)
        known: dict[str, dict[str, tuple[float, int]]] = {}
        for r in db.execute("SELECT * FROM sources WHERE game = ?", (game,)):
            known.setdefault(r["mode"], {})[r["file"]] = (r["mtime"], r["size"])
        if known != {m: f for m, f in found.items() if f}:
            _reindex(db, game, found)
        _checked[game] = time.monotonic()
    return db


# ---------------------------------------------------
# Reading records
# ---------------------------------------------------


def outline(value, cap: int = MAX_VALUE_BYTES):
    """The value itself when it's small enough, else its keys with every big part left as
    {"$atlas_more": bytes, "count": n}, which the page opens by path."""
    if len(_dumps(value)) <= cap:
        return value
    if isinstance(value, dict):
        items = value.items()
    elif isinstance(value, list):
        items = enumerate(value)
    else:
        return {"$atlas_more": len(_dumps(value)), "count": 0}
    share = max(1024, cap // max(1, len(value)))
    out = {} if isinstance(value, dict) else []
    for key, part in items:
        size = len(_dumps(part))
        small = (
            part
            if size <= share
            else {"$atlas_more": size, "count": len(part) if isinstance(part, (dict, list)) else 0}
        )
        if isinstance(out, dict):
            out[key] = small
        else:
            out.append(small)
    return out


def walk(value, path: list[str]):
    for step in path:
        if isinstance(value, dict) and step in value:
            value = value[step]
        elif isinstance(value, list) and step.isdigit() and int(step) < len(value):
            value = value[int(step)]
        else:
            raise HTTPException(status_code=404, detail="No such path in this record")
    return value


_MISSING = object()


def diff_variants(variants: list[tuple[list[str], object]], limit: int = MAX_DIFFS) -> list[dict]:
    """Where a record's variants differ, path by path down to the first level that isn't the same
    kind of container in all of them: [{path, values: [{modes, value} or {modes, missing}]}].
    A value is cut to DIFF_TEXT characters of JSON when it's long."""
    out: list[dict] = []

    def short(value):
        text = _dumps(value)
        return value if len(text) <= DIFF_TEXT else {"$atlas_cut": text[:DIFF_TEXT], "bytes": len(text)}

    def visit(path: list[str], values: list):
        if len(out) >= limit:
            return
        present = [v for v in values if v is not _MISSING]
        if len(present) == len(values) and all(_dumps(v) == _dumps(present[0]) for v in present[1:]):
            return
        if len(present) == len(values) and all(isinstance(v, dict) for v in values):
            keys = list(dict.fromkeys(k for v in values for k in v))
            for k in keys:
                visit([*path, k], [v.get(k, _MISSING) for v in values])
            return
        if (
            len(present) == len(values)
            and all(isinstance(v, list) for v in values)
            and len({len(v) for v in values}) == 1
        ):
            for i in range(len(values[0])):
                visit([*path, str(i)], [v[i] for v in values])
            return
        out.append(
            {
                "path": path,
                "values": [
                    {"modes": modes, "missing": True} if v is _MISSING else {"modes": modes, "value": short(v)}
                    for (modes, _whole), v in zip(variants, values)
                ],
            }
        )

    visit([], [v for _m, v in variants])
    return out


def _names_for(db: sqlite3.Connection, game: str, text: str) -> dict[str, dict]:
    """Each id in the text with its names and the file it's a record of, for the id chips."""
    ids = list(dict.fromkeys(_ID_RE.findall(text)))[:MAX_NAMES]
    out: dict[str, dict] = {}
    for start in range(0, len(ids), 500):
        end = start + 500
        chunk = ids[start:end]
        marks = ",".join("?" * len(chunk))
        for r in db.execute(f"SELECT id, en, ch, art FROM names WHERE game = ? AND id IN ({marks})", (game, *chunk)):
            out[r["id"]] = {"en": r["en"], "ch": r["ch"]}
            if r["art"]:
                out[r["id"]]["art"] = r["art"]
        for r in db.execute(
            f"SELECT key, file FROM records WHERE game = ? AND key IN ({marks}) AND file NOT LIKE 'client/locale/%'",
            (game, *chunk),
        ):
            out.setdefault(r["key"], {}).setdefault("file", r["file"])
    return out


def _pick(variants: list[sqlite3.Row], mode: str) -> int:
    """The variant the mode has, else the leading one."""
    for i, v in enumerate(variants):
        if mode in v["modes"].split(","):
            return i
    return 0


def _locale_of(db: sqlite3.Connection, game: str, key: str, mode: str) -> dict[str, dict[str, str]]:
    """The locale strings that belong to a record: "<key> Name", "<key> Description" and so on."""
    if not _ID_RE.fullmatch(key):
        return {}
    out: dict[str, dict[str, str]] = {}
    rows = db.execute(
        "SELECT r.id, r.file, r.key, v.modes, v.body FROM records r JOIN variants v ON v.record_id = r.id"
        " WHERE r.game = ? AND r.file LIKE 'client/locale/%' AND r.key >= ? AND r.key < ? ORDER BY r.id, v.rowid",
        (game, key + " ", key + "!"),
    ).fetchall()
    by_record: dict[int, list[sqlite3.Row]] = {}
    for r in rows:
        by_record.setdefault(r["id"], []).append(r)
    for variants in by_record.values():
        r = variants[_pick(variants, mode)]
        lang = r["file"].rsplit("/", 1)[-1]
        out.setdefault(lang, {})[r["key"].removeprefix(key + " ")] = json.loads(r["body"])
    return out


def _locale_texts(db: sqlite3.Connection, game: str, keys: set[str]) -> dict[str, dict[str, str]]:
    """{lang: {lowercased key: text}} for the locale keys asked for, any case."""
    out: dict[str, dict[str, str]] = {}
    wanted = list({k.lower() for k in keys})[:2000]
    for start in range(0, len(wanted), 500):
        chunk = wanted[start : start + 500]  # noqa: E203
        marks = ",".join("?" * len(chunk))
        for r in db.execute(
            "SELECT r.file, r.key, v.body FROM records r JOIN variants v ON v.record_id = r.id"
            f" WHERE r.game = ? AND r.file LIKE 'client/locale/%' AND lower(r.key) IN ({marks}) ORDER BY v.rowid",
            (game, *chunk),
        ):
            text = json.loads(r["body"])
            if isinstance(text, str) and text.strip():
                out.setdefault(r["file"].rsplit("/", 1)[-1], {}).setdefault(r["key"].lower(), text.strip())
    return out


def _labels(db: sqlite3.Connection, game: str, value, base: list[str]) -> dict[str, dict[str, str]]:
    """Labels for the value's list entries that name themselves (a boss spawn, an exit, a bot
    preset), by their path from the record's root joined with "/"."""
    entries = naming.list_entries(value, base)
    if not entries:
        return {}
    texts = _locale_texts(db, game, {k for _p, raw in entries for k in naming.keys_for(raw)})
    return naming.entry_labels(entries, lambda lang, key: texts.get(lang, {}).get(key.lower()))


def _row(r: sqlite3.Row) -> dict:
    return {
        "file": r["file"],
        "key": r["key"],
        "name": r["name_en"],
        "name_ch": r["name_ch"],
        "parent": r["parent"],
        "size": r["size"],
        "modes": r["modes"].split(",") if r["modes"] else [],
        "differs": bool(r["differs"]),
    }


def _fts_query(q: str) -> str | None:
    # trigram needs three characters; shorter text is matched with LIKE instead
    if len(q) < 3:
        return None
    return '"' + q.replace('"', '""') + '"'


# ---------------------------------------------------
# Routes
# ---------------------------------------------------


@router.get("/atlas/api/data/{game}/files")
def data_files(
    game: str,
    request: Request,
    response: Response,
    x_admin_key: Annotated[str | None, Header()] = None,
    x_supporter_key: Annotated[str | None, Header()] = None,
):
    _gate(request, response, x_admin_key, x_supporter_key)
    db = _fresh(game)
    try:
        files = [
            {
                "file": r["file"],
                "records": r["records"],
                "size": r["size"],
                "updated": r["updated"],
                "shape": r["shape"],
                "modes": r["modes"].split(","),
                "differing": r["differing"],
                "partial": r["partial"],
            }
            for r in db.execute("SELECT * FROM files WHERE game = ? ORDER BY file", (game,))
        ]
        names = _names_for(db, game, " ".join(f["file"].replace("/", " ") for f in files))
    finally:
        db.close()
    versions = game_versions(game) if ATLAS_DATA_DIR else {}
    return {"game": game, "modes": list(GAMES[game]), "versions": versions, "files": files, "names": names}


@router.get("/atlas/api/data/{game}/records")
def data_records(
    game: str,
    request: Request,
    response: Response,
    file: Annotated[str, Query(max_length=200)] = "",
    q: Annotated[str, Query(max_length=100)] = "",
    only: Annotated[str, Query(pattern="^(|differs|partial)$")] = "",
    page: Annotated[int, Query(ge=1, le=100000)] = 1,
    folder: Annotated[str, Query(alias="dir", max_length=200)] = "",
    sort: Annotated[str, Query(pattern="^-?(|name|key|size)$")] = "",
    lang: Annotated[str, Query(pattern="^(|en|ch)$")] = "",
    x_admin_key: Annotated[str | None, Header()] = None,
    x_supporter_key: Annotated[str | None, Header()] = None,
):
    """One page of a file's records, or of every file's under the folder dir (all of them when
    both are empty). q searches keys and names; only keeps the records that differ between
    modes, or that some modes don't have. sort orders by name (in lang), key or size, a leading
    - for the other way; unsorted keeps the file's own order, or a search's best hits first."""
    _gate(request, response, x_admin_key, x_supporter_key)
    if (file and not _FILE_RE.match(file)) or (folder and not _FILE_RE.match(folder)):
        raise HTTPException(status_code=422, detail="Bad file")
    q = q.strip()
    db = _fresh(game)
    try:
        where, args = ["r.game = ?"], [game]
        if file:
            where.append("r.file = ?")
            args.append(file)
        elif folder:
            where.append("substr(r.file, 1, ?) = ?")
            args += [len(folder) + 1, folder + "/"]
        if only == "differs":
            where.append("r.differs = 1")
        elif only == "partial":
            where.append("r.partial = 1")
        join = ""
        if q:
            match = _fts_query(q)
            if match:
                join = "JOIN records_fts ON records_fts.rowid = r.id"
                where.append("records_fts MATCH ?")
                args.append(match)
            else:
                like = "%" + q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
                where.append(
                    "(r.key LIKE ? ESCAPE '\\' OR r.name_en LIKE ? ESCAPE '\\' OR r.name_ch LIKE ? ESCAPE '\\')"
                )
                args += [like, like, like]
        sql_where = " AND ".join(where)
        total = db.execute(f"SELECT COUNT(*) FROM records r {join} WHERE {sql_where}", args).fetchone()[0]
        # a search puts exact key and name hits first; a plain file keeps its own order
        order, order_args = "r.id", []
        column = sort.lstrip("-")
        if column:
            # a name sorts by what the list shows: the language's name, else the other's, else the key
            own = "r.name_ch" if lang == "ch" else "r.name_en"
            expr = {
                "name": f"lower(COALESCE(NULLIF({own}, ''), NULLIF(r.name_en, ''), r.key))",
                "key": "r.key",
                "size": "r.size",
            }[column]
            order = f"{expr} {'DESC' if sort.startswith('-') else 'ASC'}, r.id"
        elif q:
            order = (
                "(r.key = ?) DESC, (lower(r.name_en) = lower(?)) DESC,"
                " (instr(lower(r.name_en), lower(?)) = 1) DESC, length(r.name_en), r.id"
            )
            order_args = [q, q, q]
        rows = db.execute(
            f"SELECT r.* FROM records r {join} WHERE {sql_where} ORDER BY {order} LIMIT ? OFFSET ?",
            [*args, *order_args, PAGE_SIZE, (page - 1) * PAGE_SIZE],
        ).fetchall()
        # each row's picture, where its key is an id that has one
        leaves = {r["key"].rsplit("/", 1)[-1] for r in rows}
        art = {i: n["art"] for i, n in _names_for(db, game, " ".join(leaves)).items() if n.get("art")}
    finally:
        db.close()
    return {
        "game": game,
        "file": file,
        "dir": folder,
        "sort": sort,
        "q": q,
        "only": only,
        "page": page,
        "pages": max(1, -(-total // PAGE_SIZE)),
        "total": total,
        "rows": [{**_row(r), "art": art.get(r["key"].rsplit("/", 1)[-1])} for r in rows],
    }


@router.get("/atlas/api/data/{game}/record")
def data_record(
    game: str,
    request: Request,
    response: Response,
    file: Annotated[str, Query(max_length=200)],
    key: Annotated[str, Query(max_length=300)] = "",
    mode: Annotated[str, Query(max_length=20)] = "",
    path: Annotated[str, Query(max_length=1000)] = "",
    x_admin_key: Annotated[str | None, Header()] = None,
    x_supporter_key: Annotated[str | None, Header()] = None,
):
    """One record as the mode has it (the leading mode's where it isn't in that one), with the
    names of every id in it, its locale strings, its variants and how they differ. path (slash
    separated) opens one part of a record too big to send whole."""
    _gate(request, response, x_admin_key, x_supporter_key)
    if not _FILE_RE.match(file):
        raise HTTPException(status_code=422, detail="Bad file")
    db = _fresh(game)
    try:
        r = db.execute("SELECT * FROM records WHERE game = ? AND file = ? AND key = ?", (game, file, key)).fetchone()
        if r is None:
            raise HTTPException(status_code=404, detail="No such record")
        variants = db.execute(
            "SELECT modes, body FROM variants WHERE record_id = ? ORDER BY rowid", (r["id"],)
        ).fetchall()
        shown = _pick(variants, mode)
        value = json.loads(variants[shown]["body"])
        steps = [p for p in path.split("/") if p] if path else []
        part = outline(walk(value, steps))
        text = _dumps(part)
        out = {
            **_row(r),
            "path": steps,
            "shown": shown,
            "variants": [{"modes": v["modes"].split(","), "size": len(v["body"])} for v in variants],
            "value": part,
        }
        if not steps:
            diffs = []
            if len(variants) > 1:
                diffs = diff_variants([(v["modes"].split(","), json.loads(v["body"])) for v in variants])
            out["diffs"] = diffs
            out["locale"] = _locale_of(db, game, key.rsplit("/", 1)[-1], mode)
            text += " " + _dumps(diffs)
        out["names"] = _names_for(db, game, text + " " + key + " " + (r["parent"] or ""))
        out["labels"] = _labels(db, game, part, steps)
    finally:
        db.close()
    return out


@router.post("/atlas/api/data/{game}/lookup")
def data_lookup(
    game: str,
    request: Request,
    response: Response,
    ids: Annotated[list[str], Body(embed=True, max_length=MAX_LOOKUP)],
    x_admin_key: Annotated[str | None, Header()] = None,
    x_supporter_key: Annotated[str | None, Header()] = None,
):
    """Where each id is a record, in every file but the locales: {id: [{file, key, name}]}."""
    _gate(request, response, x_admin_key, x_supporter_key)
    wanted = [i for i in dict.fromkeys(ids) if isinstance(i, str) and 0 < len(i) <= 300]
    db = _fresh(game)
    out: dict[str, list[dict]] = {i: [] for i in wanted}
    try:
        if wanted:
            marks = ",".join("?" * len(wanted))
            for r in db.execute(
                f"SELECT * FROM records WHERE game = ? AND file NOT LIKE 'client/locale/%' AND"
                f" (key IN ({marks}) OR substr(key, instr(key, '/') + 1) IN ({marks}))",
                (game, *wanted, *wanted),
            ):
                leaf = r["key"].rsplit("/", 1)[-1]
                for i in (r["key"], leaf):
                    if i in out:
                        out[i].append(_row(r))
                        break
    finally:
        db.close()
    return {"game": game, "found": out}


# ---------------------------------------------------
# The API guide
# ---------------------------------------------------


DOCS_FILE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "data_api_docs.json")


@router.get("/atlas/api/data/docs")
def data_docs(response: Response):
    """The guide to the database's API for supporters' sites, shown at /atlas/data/api, in the
    shape /atlas/api/image-gen/docs serves the image generator's."""
    try:
        with open(DOCS_FILE, encoding="utf-8") as f:
            docs = json.load(f)
    except (FileNotFoundError, ValueError):
        raise HTTPException(status_code=503, detail="The guide is not available")
    response.headers["Cache-Control"] = "public, max-age=300"
    return docs


# ---------------------------------------------------
# Header button
# ---------------------------------------------------


# the header's Database button shows on every Atlas page once the admin switches it on; the
# page itself stays open to anyone with the link (its card tells non supporters how to join)
ENTRY_FILE = os.path.join(RUNTIME_DIR, "atlas_data_shown")


def entry_shown() -> bool:
    return os.path.isfile(ENTRY_FILE)


@router.get("/atlas/api/data/entry")
def data_entry(response: Response):
    response.headers["Cache-Control"] = "no-store"
    return {"shown": entry_shown()}


@router.get("/admin/atlas/data-entry", dependencies=[Depends(require_admin)])
def admin_get_data_entry():
    return {"shown": entry_shown()}


@router.post("/admin/atlas/data-entry", dependencies=[Depends(require_admin)])
def admin_set_data_entry(shown: bool = Body(..., embed=True)):
    if shown:
        os.makedirs(os.path.dirname(ENTRY_FILE) or ".", exist_ok=True)
        open(ENTRY_FILE, "w").close()
    else:
        try:
            os.remove(ENTRY_FILE)
        except FileNotFoundError:
            pass
    return {"shown": shown}
