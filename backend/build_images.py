"""Render build images in process with Kitbash!, from sprites baked once per part."""

import base64
import functools
import hashlib
import io
import json
import logging
import os
import re
import subprocess
import sys
import threading
import time
from collections import OrderedDict

from config import KITBASH_CACHE_MB, KITBASH_DIR, KITBASH_RENDER_ISOLATED, KITBASH_RENDER_URL

_logger = logging.getLogger(__name__)

# Icons come out at twice the game's inventory size (cells * 63 + 1); 3x looks
# the same on screen at about 1.7x the bytes.
SCALE = 2
WEBP_QUALITY = 90
# Measured on 30 built factory guns: method 4 comes out 43% smaller than method 0 at the same
# quality (10 KB against 18 KB, PSNR within 0.5 dB) for about 8 ms more. Method 6 only saves
# another 3% and takes over a second per gun.
WEBP_METHOD = 4
_MAX_CACHE_BYTES = 32 * 2**20

# Draw in the render helper process (see _Helper below) rather than in this one. A frozen
# build (the desktop app) has no interpreter to start it with, so it always draws in process.
ISOLATED = KITBASH_RENDER_ISOLATED and not getattr(sys, "frozen", False)
# How long a render may wait for its turn, and how long the helper may take to draw it. A
# drawing takes milliseconds to a second; past these the caller gets Unrenderable.
RENDER_WAIT_SECONDS = 25
RENDER_TIMEOUT_SECONDS = 20

# One drawing at a time per worker
_lock = threading.Lock()
# Guards the result cache alone, so a cache hit never waits behind a drawing
_cache_lock = threading.Lock()
_compositor = None
_error_type = None
_unsupported_type = None
_load_failed = False
# key -> (webp bytes, templates of the parts left out)
_cache: OrderedDict[str, tuple[bytes, list[str]]] = OrderedDict()
_cache_bytes = 0


def available() -> bool:
    return bool(KITBASH_DIR) and os.path.isfile(os.path.join(KITBASH_DIR, "data", "sprites.manifest.json"))


@functools.cache
def version() -> dict | None:
    """The Kitbash! checkout's HEAD commit, commit date and codename, and the game
    client its newest sprites were baked from, or None when Kitbash! isn't installed. Any part
    we cannot read is None. Read once per worker, like the compositor, so it names
    the Kitbash! this worker actually loaded."""
    if not available():
        return None
    return {**_git_head(), "codename": _codename(), "gameVersion": _game_version()}


def _git_head() -> dict:
    none = {"commit": None, "date": None}
    try:
        # The checkout may belong to another user on the server, which git refuses
        # to read without safe.directory.
        out = subprocess.run(
            ["git", "-c", "safe.directory=*", "-C", KITBASH_DIR, "log", "-1", "--format=%H %cI"],
            capture_output=True,
            text=True,
            timeout=5,
            check=True,
        ).stdout.split()
    except (OSError, subprocess.SubprocessError):
        _logger.warning("Could not read the Kitbash! commit from %s", KITBASH_DIR)
        return none
    if len(out) != 2 or not re.fullmatch(r"[0-9a-f]{40}", out[0]):
        return none
    return {"commit": out[0], "date": out[1]}


def _codename() -> str | None:
    # Kitbash! names each release in a CODENAME file at its root.
    try:
        with open(os.path.join(KITBASH_DIR, "CODENAME"), encoding="utf-8") as f:
            name = f.read().strip()
    except OSError:
        return None
    return name if re.fullmatch(r"[A-Za-z][A-Za-z0-9 -]{0,31}", name) else None


def _game_version() -> str | None:
    # Every bake stamps the manifest with the client it drew from (Kitbash!'s spec/manifest.md).
    try:
        with open(os.path.join(KITBASH_DIR, "data", "sprites.manifest.json"), encoding="utf-8") as f:
            ver = json.load(f).get("gameVersion")
    except (OSError, ValueError):
        _logger.warning("Could not read the Kitbash! manifest in %s", KITBASH_DIR)
        return None
    return ver if isinstance(ver, str) and re.fullmatch(r"[0-9][0-9.]*", ver) else None


def build_image_key(gun_id: str, items: list) -> str:
    # Validate the complete tree before caching or rendering any build.
    if not items or len(items) > 150:
        raise ValueError("Expected 1 to 150 build items")
    nodes = {}
    for item in items:
        if not isinstance(item, dict):
            raise ValueError("Invalid build item")
        for field in ("_id", "_tpl"):
            if not isinstance(item.get(field), str) or not re.fullmatch(r"[0-9a-f]{24}", item[field]):
                raise ValueError(f"Invalid item {field}")
        if item["_id"] in nodes:
            raise ValueError("Duplicate item instance")
        if not isinstance(item.get("slotId"), str) or not item["slotId"]:
            raise ValueError("Missing item slot")
        if not isinstance(item.get("parentId"), str):
            raise ValueError("Missing item parent")
        nodes[item["_id"]] = item
    root = items[0]
    if root["_tpl"] != gun_id or root["slotId"] != "hideout" or root["parentId"] != "hideout":
        raise ValueError("Build root does not match the requested weapon")
    children = {iid: [] for iid in nodes}
    occupied = set()
    for item in items[1:]:
        parent = item["parentId"]
        if parent not in nodes:
            raise ValueError("Unknown attachment parent")
        placement = (parent, item["slotId"])
        if placement in occupied:
            raise ValueError("Duplicate attachment slot")
        occupied.add(placement)
        children[parent].append(item)
    visited = set()

    def encode(item):
        iid = item["_id"]
        if iid in visited:
            raise ValueError("Cyclic build tree")
        visited.add(iid)
        return [item["_tpl"], item["slotId"], [encode(c) for c in sorted(children[iid], key=lambda c: c["slotId"])]]

    encoded = encode(root)
    if len(visited) != len(nodes):
        raise ValueError("Disconnected build tree")
    return hashlib.sha256(json.dumps(encoded, separators=(",", ":")).encode()).hexdigest()


def loaded_image_key(key: str, ammo: str | None, ubgl_ammo: str | None) -> str:
    """The render cache key for a build whose magazines are loaded with `ammo` and
    whose UBGL holds `ubgl_ammo`; the build key itself when both are empty."""
    for tpl in (ammo, ubgl_ammo):
        if tpl is not None and not re.fullmatch(r"[0-9a-f]{24}", tpl):
            raise ValueError("Invalid ammo id")
    if not (ammo or ubgl_ammo):
        return key
    return hashlib.sha256(f"{key}|{ammo or ''}|{ubgl_ammo or ''}".encode()).hexdigest()


def _get():
    # Import and load the manifest once per worker, on first use.
    global _compositor, _error_type, _unsupported_type, _load_failed
    if _compositor is None and not _load_failed:
        try:
            if KITBASH_DIR not in sys.path:
                sys.path.insert(0, KITBASH_DIR)
            from kitbash import Compositor, KitbashError, UnsupportedWeapon

            _compositor = Compositor(cache_mb=KITBASH_CACHE_MB)
            _error_type = KitbashError
            _unsupported_type = UnsupportedWeapon
        except Exception:
            _load_failed = True
            _logger.exception("Kitbash! failed to load from %s", KITBASH_DIR)
    return _compositor


def loaded() -> bool:
    """Whether Kitbash! is installed and its compositor loads where this worker draws:
    the render helper when isolated, this process otherwise."""
    if not available():
        return False
    if ISOLATED:
        try:
            return bool(_helper_call({"op": "ping"}).get("loaded"))
        except Unrenderable:
            return False
    if not _lock.acquire(timeout=RENDER_WAIT_SECONDS):
        return False
    try:
        return _get() is not None
    finally:
        _lock.release()


class Unrenderable(Exception):
    """Kitbash! cannot draw the build."""


class RenderCancelled(Unrenderable):
    """The render was dropped on request (cancel_character3d)."""


class UnsupportedWeapon(Unrenderable):
    """Kitbash! cannot draw the weapon itself."""


def render_webp(
    key: str, items: list, ammo: str | None = None, ubgl_ammo: str | None = None
) -> tuple[bytes, list[str]]:
    """WebP bytes for a validated build tree, its magazines full of `ammo` and a
    round of it chambered, and its
    UBGL loaded with `ubgl_ammo` when given (key must cover both, see
    loaded_image_key), and the templates of the parts Kitbash! left out because it
    cannot draw them yet. Blocking; call from a thread.

    Isolated (the server), the drawing happens in the render helper process, which this
    waits on for at most RENDER_WAIT_SECONDS for its turn and RENDER_TIMEOUT_SECONDS for
    the picture: a render that hangs costs that one picture, never the server."""
    global _cache_bytes
    with _cache_lock:
        hit = _cache.get(key)
        if hit is not None:
            _cache.move_to_end(key)
            return hit
    if ISOLATED:
        reply = _helper_call({"op": "build", "items": items, "ammo": ammo, "ubgl_ammo": ubgl_ammo})
        result = base64.b64decode(reply["data"]), list(reply.get("skipped") or [])
    else:
        if not _lock.acquire(timeout=RENDER_WAIT_SECONDS):
            raise Unrenderable("the renderer is busy")
        try:
            result = _render_here(items, ammo, ubgl_ammo)
        finally:
            _lock.release()
    with _cache_lock:
        _cache[key] = result
        _cache_bytes += len(result[0])
        while _cache_bytes > _MAX_CACHE_BYTES and len(_cache) > 1:
            _, (old, _) = _cache.popitem(last=False)
            _cache_bytes -= len(old)
    return result


def _render_here(items: list, ammo: str | None, ubgl_ammo: str | None) -> tuple[bytes, list[str]]:
    """Draw a build in this process (the desktop app, the tests, and the render helper)."""
    comp = _get()
    if comp is None:
        raise Unrenderable("kitbash is not loaded")
    try:
        if ammo:
            # Chamber a round as well: stripping some parts off a gun (or all
            # of them) shows its chamber.
            items = comp.load_ammo(items, ammo, chamber=True)
        if ubgl_ammo:
            items = comp.load_ammo(items, ubgl_ammo, chamber=True)
        items, skipped = comp.drawable(items)
        im = comp.render(items, scale=SCALE)
    except _unsupported_type as exc:
        raise UnsupportedWeapon(str(exc)) from exc
    except _error_type as exc:
        raise Unrenderable(str(exc)) from exc
    buf = io.BytesIO()
    im.save(buf, "WEBP", quality=WEBP_QUALITY, method=WEBP_METHOD)
    return buf.getvalue(), [it["_tpl"] for it in skipped]


# ---------------------------------------------------
# The render helper: Kitbash! drawing in a child process of each server worker
# ---------------------------------------------------
# On 2026-11-16 the worker kept freezing whole: every thread asleep on a lock, the render
# queue full and none of it moving, until Gunicorn killed it 30 s later. Drawing in a child
# process means a render that never returns, whatever native call it hangs in, is killed
# after RENDER_TIMEOUT_SECONDS and costs that one picture: the worker itself never waits on
# it unboundedly. One job at a time, as the in-process lock always allowed; render_helper.py
# is the other end. The desktop app (a frozen build, no interpreter to start) keeps drawing
# in process.

HELPER_SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "render_helper.py")
_helper = None  # the running helper, or None
_helper_failed_at = 0.0  # when the helper last couldn't load Kitbash!, to retry later
_HELPER_RETRY_SECONDS = 60


class _Helper:
    def __init__(self):
        import queue

        self.proc = subprocess.Popen(
            [sys.executable, "-u", HELPER_SCRIPT],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            # its warnings and tracebacks go where ours do (the journal)
            stderr=None,
            cwd=os.path.dirname(os.path.abspath(__file__)),
        )
        self.replies: "queue.Queue[dict | None]" = queue.Queue()
        threading.Thread(target=self._read, name="render-helper-reader", daemon=True).start()

    def _read(self):
        # Every reply is one JSON line; None marks the helper gone
        try:
            for line in self.proc.stdout:
                try:
                    self.replies.put(json.loads(line))
                except ValueError:
                    _logger.warning("render helper sent an unreadable line")
        finally:
            self.replies.put(None)

    def alive(self) -> bool:
        return self.proc.poll() is None

    def ask(self, job: dict, timeout: float) -> dict | None:
        """The helper's reply to `job`, or None when it died or didn't answer in time."""
        import queue

        # A reply left over from a job that timed out belongs to nobody
        while not self.replies.empty():
            self.replies.get_nowait()
        try:
            self.proc.stdin.write((json.dumps(job, separators=(",", ":")) + "\n").encode())
            self.proc.stdin.flush()
            return self.replies.get(timeout=timeout)
        except (OSError, ValueError, queue.Empty):
            return None

    def kill(self):
        try:
            self.proc.kill()
            self.proc.wait(timeout=5)
        except Exception:
            pass


def _helper_call(job: dict, timeout: float | None = None) -> dict:
    """Run one job in the render helper and return its reply; raise Unrenderable (or
    UnsupportedWeapon) when it can't draw, is busy, hangs or dies."""
    global _helper, _helper_failed_at
    if not _lock.acquire(timeout=RENDER_WAIT_SECONDS):
        raise Unrenderable("the renderer is busy")
    try:
        if _helper is None or not _helper.alive():
            if _helper_failed_at and time.monotonic() - _helper_failed_at < _HELPER_RETRY_SECONDS:
                raise Unrenderable("kitbash is not loaded")
            _helper = _Helper()
        reply = _helper.ask(job, timeout or RENDER_TIMEOUT_SECONDS)
        if reply is None:
            # Hung or crashed: this picture is lost, the next one gets a fresh helper
            _logger.error(
                "render helper: no answer to a %s job within %ss, restarting it",
                job.get("op"),
                timeout or RENDER_TIMEOUT_SECONDS,
            )
            _helper.kill()
            _helper = None
            raise Unrenderable("the renderer did not answer")
    finally:
        _lock.release()
    if reply.get("ok"):
        return reply
    kind, message = reply.get("error"), reply.get("message") or ""
    if kind == "unloaded":
        _helper_failed_at = time.monotonic()
        raise Unrenderable("kitbash is not loaded")
    if kind == "unsupported":
        raise UnsupportedWeapon(message)
    if kind == "invalid":
        raise ValueError(message)
    raise Unrenderable(message)


def data_url(data: bytes) -> str:
    return "data:image/webp;base64," + base64.b64encode(data).decode("ascii")


# Character renders (Kitbash!'s spec/character.md): the headshot the trader screen shows and a
# full-body image, stacked from sprites baked per suit and worn item. Loaded per view on first use.
CHARACTER_VIEWS = ("headshot", "full")
# Kitbash! bakes the headshot at 500 px, but the players page shows it at about 196 px (up to
# about 300 on a high-DPI screen), so we shrink it before encoding: at 320 px it looks the same
# there and comes out about 24 KB instead of 43 (measured on nine local headshots). The full
# body fills its panel at close to its own size, so it stays as baked.
CHARACTER_SIZES = {"headshot": 320}
_character_lock = threading.Lock()
_characters: dict = {}
_character_failed: set[str] = set()
_character_bakes: dict[str, str] = {}  # view -> hash of its manifest


def _get_character(view: str):
    with _character_lock:
        if view not in _characters and view not in _character_failed:
            try:
                if KITBASH_DIR not in sys.path:
                    sys.path.insert(0, KITBASH_DIR)
                # an older Kitbash! checkout has no characters, which only means no renders
                from kitbash.character import MANIFESTS, REPO, CharacterCompositor

                _characters[view] = CharacterCompositor(view)
                # The manifest's own bytes name the bake: any rebake (a fix that keeps the version
                # stamps, say) rewrites it, and with it every character's address. The full body
                # also covers what draws the gun in its hand: the gun poses' bakes, the gun
                # sprites and where each gun sits in the hand.
                data = os.path.join(REPO, "data")
                with open(os.path.join(data, MANIFESTS[view]), "rb") as f:
                    digest = hashlib.sha256(f.read())
                if view == "full":
                    extra = sorted(n for n in os.listdir(data) if n.startswith("character-full-"))
                    for n in extra + ["sprites-hands.manifest.json", "hand-grips.json"]:
                        if os.path.isfile(os.path.join(data, n)):
                            with open(os.path.join(data, n), "rb") as f:
                                digest.update(n.encode() + b"\0" + f.read())
                _character_bakes[view] = digest.hexdigest()
            except Exception:
                _character_failed.add(view)
                _logger.warning("Kitbash! character renders (%s) are unavailable in %s", view, KITBASH_DIR)
        return _characters.get(view)


def character_key(view: str, customization: dict, equipment: list) -> str | None:
    """A name for the character as drawn in `view`, or None when Kitbash! can't draw this one:
    no character sprites, or a head or body (and for the full body, feet) it has no sprites for,
    which would leave a headless or bodiless picture. Covers the bake, so a rebake draws anew."""
    comp = _get_character(view) if view in CHARACTER_VIEWS and available() else None
    if comp is None:
        return None
    m = comp.m
    parts = {p: customization.get(p) for p in ("head", "body", "feet")}
    if parts["head"] not in m["heads"] or parts["body"] not in m["bodies"]:
        return None
    if view == "full" and parts["feet"] not in m.get("feet", {}):
        return None
    drawn = [view, _character_bakes.get(view), CHARACTER_SIZES.get(view), parts, equipment]
    # and how Kitbash! stacks the pieces, which a fix can change without a rebake (the empty head
    # it drew as a balaclava, a lens drawn before the face): a new version is a new picture
    from kitbash import character as _kc

    drawn.append(getattr(_kc, "COMPOSITE_VERSION", 1))
    return hashlib.sha256(json.dumps(drawn, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def render_character_webp(view: str, customization: dict, equipment: list, full_size: bool = False) -> bytes:
    """WebP bytes of the character in `view` (check character_key first), at CHARACTER_SIZES'
    width or, with full_size, as baked (the image generator's avatar). Blocking. Drawn in the
    render helper when isolated, like the builds."""
    if ISOLATED:
        job = {"op": "character", "view": view, "customization": customization, "equipment": equipment}
        if full_size:
            job["full_size"] = True
        reply = _helper_call(job)
        return base64.b64decode(reply["data"])
    return _render_character_here(view, customization, equipment, full_size)


def _render_character_here(view: str, customization: dict, equipment: list, full_size: bool = False) -> bytes:
    comp = _get_character(view)
    if comp is None:
        raise Unrenderable("kitbash characters are not loaded")
    try:
        im = comp.render(customization, equipment)
    except _character_error() as exc:
        raise Unrenderable(str(exc)) from exc
    size = None if full_size else CHARACTER_SIZES.get(view)
    if size and im.width > size:
        # PIL is imported here, not at the top: the desktop sidecar ships without it
        from PIL import Image

        # resampled with premultiplied alpha, so the see-through edges don't pick up a dark fringe
        height = round(im.height * size / im.width)
        im = im.convert("RGBa").resize((size, height), Image.LANCZOS).convert("RGBA")
    buf = io.BytesIO()
    im.save(buf, "WEBP", quality=WEBP_QUALITY, method=WEBP_METHOD)
    return buf.getvalue()


# The 3D full body (Kitbash!'s spec/character.md, 3D full body): drawn by Kitbash!'s render
# service from its outfit library, with every carried weapon where the game puts it and the one
# in hand held as the game holds it, in the game's own hold or one of Kitbash!'s custom poses.
# Bump when what the service draws changes for the same request (lighting, say), so every
# picture's address changes with it. 6: lenses and visors at the game's half coverage. 7: the
# infected pieces, drawn missing before. 8 to 10: the traders' shading, hair and textures and
# Lightkeeper's hat and eyes. 11: the library rebuilt, each recolor with its own textures.
CHARACTER3D_VERSION = 11
# Weapons whose hold the render service only learned later: it drew them with empty hands before.
# A character carrying one gets a new address, and every other picture keeps its own. Add a
# weapon here (or raise its number) when its hold is added or changes.
CHARACTER3D_HOLDS = {
    "6b168ecf4880df7c7107d56e": 1,  # HK 417A2
    "6ad60d6077a60172bf07a135": 1,  # HK G3 SEF
    "6ae9b09047721861e7031565": 1,  # FAMAS G2
}
CHARACTER3D_TIMEOUT = 90  # seconds: the service takes one render at a time, a few may be waiting
CANCEL_TIMEOUT = 3  # seconds: the service answers a cancel at once
# The service frames the character with the game's own camera, which stands it higher in the
# picture than the sprite full body the players page board was laid out for: moved down this
# many pixels (of 1238), its feet land where the sprites' do. There's room under them for it.
CHARACTER3D_DROP = 96
_character3d_digest: list = []


def _kitbash_character():
    if KITBASH_DIR not in sys.path:
        sys.path.insert(0, KITBASH_DIR)
    from kitbash import character

    return character


def character3d_available() -> bool:
    """Whether the 3D full body can be drawn: a render service and a Kitbash! checkout with the
    3D bake."""
    if not KITBASH_RENDER_URL or not available():
        return False
    try:
        return _kitbash_character().render3d_available()
    except Exception:
        _logger.warning("Kitbash! 3D full body is unavailable in %s", KITBASH_DIR)
        return False


def _character3d_bake() -> str:
    """The 3D bake's own name: its manifest and the custom poses' labels, so a rebake draws anew."""
    if not _character3d_digest:
        digest = hashlib.sha256(str(CHARACTER3D_VERSION).encode())
        for rel in (("data", "character-3d.manifest.json"), ("data", "custom-poses", "labels.json")):
            with open(os.path.join(KITBASH_DIR, *rel), "rb") as f:
                digest.update(f.read())
        _character3d_digest.append(digest.hexdigest())
    return _character3d_digest[0]


_character3d_library: list = []
# when the library last failed to load and why, so a broken or missing catalog isn't read again
# (the manifest is megabytes) on every lookup that asks helmet_hinged
_character3d_library_failed: list = []
LIBRARY_RETRY_SECONDS = 600


def character3d_library() -> dict:
    """What the image generator's character builder offers, read once: the 3D bake's heads,
    bodies and feet and each worn item's slot (its manifest), Kitbash!'s character catalog
    (data/character-catalog.json: the outfit pieces' names, the bot presets, the traders and cutscene
    characters, the empty heads and the bodies that carry the face themselves) and, where baked, the
    bots' roll pools
    (data/character-pools.json, for Randomize; None without). KeyError or OSError without the
    first two, ValueError or TypeError when they're malformed. A failure is answered again for
    LIBRARY_RETRY_SECONDS before the files are read anew."""
    if not _character3d_library:
        if _character3d_library_failed and time.monotonic() - _character3d_library_failed[0] < LIBRARY_RETRY_SECONDS:
            # a fresh one, since raising the same object again would keep growing its traceback
            raise _character3d_library_failed[1](_character3d_library_failed[2])
        try:
            _load_character3d_library()
        except (KeyError, OSError, ValueError, TypeError, AttributeError) as exc:
            # kept as its plain kind, which every caller catches (a JSONDecodeError is a ValueError)
            kind = next((k for k in (KeyError, OSError, ValueError) if isinstance(exc, k)), TypeError)
            _character3d_library_failed[:] = [time.monotonic(), kind, str(exc)]
            raise
        _character3d_library_failed.clear()
    return _character3d_library[0]


def _load_character3d_library() -> None:
    data = os.path.join(KITBASH_DIR, "data")
    with open(os.path.join(data, "character-3d.manifest.json"), encoding="utf-8") as f:
        manifest = json.load(f)
    with open(os.path.join(data, "character-catalog.json"), encoding="utf-8") as f:
        catalog = json.load(f)
    try:
        with open(os.path.join(data, "character-pools.json"), encoding="utf-8") as f:
            pools = json.load(f)
    except (OSError, ValueError):
        pools = None
    if not isinstance(pools, dict):
        pools = None
    # every attachment the bake drew on each worn item or part, by holder and slot, whatever
    # its hinge state: what the builder may offer, since Kitbash! draws nothing else there
    attach: dict = {}

    def walk(tpl: str, node: dict) -> None:
        for slots in (node.get("parts") or {}).values():
            for slot, subs in slots.items():
                for sub_tpl, sub in subs.items():
                    attach.setdefault(tpl, {}).setdefault(slot, set()).add(sub_tpl)
                    walk(sub_tpl, sub)

    for tpl, node in manifest["items"].items():
        walk(tpl, node)
    _character3d_library.append(
        {
            "attach": attach,
            # each worn item's bake node, for helmet_hinged
            "nodes": manifest["items"],
            "heads": set(manifest["heads"]),
            "bodies": set(manifest["bodies"]),
            "feet": set(manifest["feet"]),
            "items": {tpl: it["slot"] for tpl, it in manifest["items"].items()},
            "outfits": catalog["outfits"],
            "presets": catalog["presets"],
            # the traders and cutscene characters the 3D library has, by id: {id, trader or
            # group "cutscene", en, zh, piece}
            "traders": {t["id"]: t for t in catalog.get("traders") or []},
            # body -> the empty head it's worn with (its face is its own), and the empty heads
            "fixed_heads": {r["id"]: r["head"] for r in catalog["outfits"]["bodies"] if r.get("head")},
            "empty_heads": {r["id"] for r in catalog["outfits"]["heads"] if r.get("hidden")},
            # every melee weapon a bot carries, named (tarkov.dev leaves out the bots' own)
            "melee": catalog.get("melee") or {},
            "pools": pools,
        }
    )


_hands_manifest: list = []


def hands_manifest() -> dict | None:
    """The first-person hands Kitbash! has baked (data/hands.manifest.json: {size, poses,
    hands: {id: {name}}}), read once; None without the bake."""
    if not _hands_manifest:
        try:
            with open(os.path.join(KITBASH_DIR, "data", "hands.manifest.json"), encoding="utf-8") as f:
                manifest = json.load(f)
        except (OSError, ValueError):
            manifest = None
        if not isinstance(manifest, dict) or not isinstance(manifest.get("hands"), dict):
            manifest = None
        elif not isinstance(manifest.get("poses"), list):
            manifest = None
        _hands_manifest.append(manifest)
    return _hands_manifest[0]


def hands_picture(hands_id: str, pose: str) -> str | None:
    """The path of a hands model's picture in a pose (sprites/fp-hands/<id>_<pose>.webp, each a
    finished picture), or None when the bake hasn't it."""
    manifest = hands_manifest() if KITBASH_DIR else None
    if not manifest or hands_id not in manifest["hands"] or pose not in manifest["poses"]:
        return None
    if not re.fullmatch(r"[0-9a-f]{24}", hands_id) or not re.fullmatch(r"[a-z]+", pose):
        return None
    # the ids are the manifest's own, but keep the path inside the baked folder whatever it says
    folder = os.path.realpath(os.path.join(KITBASH_DIR, "sprites", "fp-hands"))
    path = os.path.realpath(os.path.join(folder, f"{hands_id}_{pose}.webp"))
    if not path.startswith(folder + os.sep):
        return None
    return path if os.path.isfile(path) else None


def helmet_hinged(equipment: list) -> bool:
    """Whether the worn helmet has something drawn on a hinge (a face shield, an NVG), as
    Kitbash! walks it (CharacterCompositor._node): what turning its attachments on and off
    changes. False without the 3D library."""
    try:
        nodes = character3d_library()["nodes"]
    except (KeyError, OSError, ValueError, TypeError, AttributeError):
        return False
    helmet = next((it for it in equipment if it.get("slotId") == "Headwear"), None)
    if helmet is None or helmet.get("_tpl") not in nodes:
        return False
    children: dict = {}
    for it in equipment:
        children.setdefault(it.get("parentId"), []).append(it)

    def walk(node: dict, it: dict, depth: int = 0) -> bool:
        if "hinge" in node:
            return True
        if depth > 8:
            return False
        for slots in (node.get("parts") or {}).values():
            for c in children.get(it.get("_id"), []):
                sub = (slots.get(c.get("slotId")) or {}).get(c.get("_tpl"))
                if sub is not None and walk(sub, c, depth + 1):
                    return True
        return False

    return walk(nodes[helmet["_tpl"]], helmet)


def character3d_spec(customization: dict, equipment: list, weapons: dict, hand: str | None, pose: str | None) -> dict:
    """The render service's request for this character (kitbash.character.render3d_spec)."""
    return _kitbash_character().render3d_spec(customization, equipment, weapons, hand, pose)


def character3d_key(spec: dict) -> str:
    """A name for the picture the service draws for this request, covering the bake and the
    holds of the weapons carried (CHARACTER3D_HOLDS)."""
    weapons = (spec.get("loadout") or {}).get("weapons") or {}
    carried = {it.get("_tpl") for its in weapons.values() for it in its}
    holds = {tpl: n for tpl, n in CHARACTER3D_HOLDS.items() if tpl in carried}
    named = [_character3d_bake(), spec] + ([holds] if holds else [])
    return hashlib.sha256(json.dumps(named, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def character3d_poses(hand: str | None, category: str | None = None, tpl: str | None = None) -> list:
    try:
        return _kitbash_character().poses_3d(hand, category, tpl)
    except TypeError:
        # a Kitbash! checkout from before poses hid for a template
        return _kitbash_character().poses_3d(hand, category)


def character3d_default_hand(weapons: dict) -> str | None:
    return _kitbash_character().default_hand(weapons)


def cancel_character3d(render: str, outfit: dict | None) -> bool:
    """Tell the render service to drop a render by the id render_character3d_webp sent; outfit is
    the one drawn in its place, if any. False when it couldn't be told (down, or a version from
    before cancelling), so the render may still be running."""
    import urllib.request

    req = urllib.request.Request(
        KITBASH_RENDER_URL + "/cancel",
        json.dumps({"id": render, "outfit": outfit}).encode(),
        {"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=CANCEL_TIMEOUT) as r:
            return r.status == 200
    except (OSError, ValueError):
        return False


def render_character3d_webp(spec: dict, render: str | None = None) -> bytes:
    """WebP bytes of the 3D full body from the render service. Blocking. With an id in render,
    cancel_character3d can drop it, which raises RenderCancelled here."""
    import urllib.error
    import urllib.request

    req = urllib.request.Request(
        KITBASH_RENDER_URL + "/render",
        json.dumps({**spec, "id": render} if render else spec).encode(),
        {"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=CHARACTER3D_TIMEOUT) as r:
            png = r.read()
    except urllib.error.HTTPError as exc:
        if exc.code == 409:
            raise RenderCancelled("cancelled") from exc
        raise Unrenderable(f"render service: {exc}") from exc
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise Unrenderable(f"render service: {exc}") from exc
    # the service sends PNG, lossless; encoded here like the other drawings
    from PIL import Image

    try:
        im = Image.open(io.BytesIO(png))
        im.load()
    except OSError as exc:
        raise Unrenderable(f"render service sent no picture: {exc}") from exc
    im = im.convert("RGBA")
    if spec.get("view") == "avatar":
        # the avatar is framed on the head by the service itself, square; a service from before
        # views would send the full body, which mustn't be kept under the avatar's name
        if im.width != im.height:
            raise Unrenderable("render service drew no avatar (older than view support?)")
        placed = im
    else:
        placed = Image.new("RGBA", im.size, (0, 0, 0, 0))
        placed.paste(im.crop((0, 0, im.width, im.height - CHARACTER3D_DROP)), (0, CHARACTER3D_DROP))
    buf = io.BytesIO()
    placed.save(buf, "WEBP", quality=WEBP_QUALITY, method=WEBP_METHOD)
    return buf.getvalue()


def _character_error():
    from kitbash.compositor import KitbashError

    return KitbashError
