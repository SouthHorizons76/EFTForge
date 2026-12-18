import os
import sys

# Load .env file if present (dev convenience; prod should set vars directly)
try:
    from dotenv import load_dotenv

    load_dotenv()
except ImportError:
    pass

# ---------------------------------------------------------------------------
# Desktop app mode (EFTFORGE_DESKTOP=1)
#
# The packaged desktop app runs this same backend as a local sidecar process.
# Differences from web/dev mode, all resolved here so the rest of the backend
# just reads the usual config values:
#   - All mutable files (SQLite DBs, lock/notice files, settings) live in a
#     single data dir: portable "<exe dir>/data" when writable, otherwise
#     %LOCALAPPDATA%/EFTForge/data as a fallback (e.g. Program Files installs).
#   - IP_HASH_SECRET is generated once and persisted so local votes stay stable.
#   - ADMIN_API_KEY stays empty (admin endpoints 503) and the missing-env guard
#     below is skipped.
# ---------------------------------------------------------------------------
DESKTOP_MODE = os.environ.get("EFTFORGE_DESKTOP", "0") == "1"

# Set by reset.py's dev branch (never by --prod). Unlocks local-dev-only
# endpoints such as the DEV modal's connected mode toggle.
LOCAL_DEV = os.environ.get("EFTFORGE_LOCAL_DEV", "0") == "1" and not DESKTOP_MODE

# Set on the beta's backend (served under /beta on the live site). Community reads are
# forwarded to the live service and every community write is refused, so nothing a
# tester does on the beta reaches the live databases.
BETA_MODE = os.environ.get("EFTFORGE_BETA", "0") == "1" and not DESKTOP_MODE

_BACKEND_DIR = os.path.dirname(os.path.abspath(__file__))


def _dir_writable(path: str) -> bool:
    try:
        os.makedirs(path, exist_ok=True)
        probe = os.path.join(path, ".write-probe")
        with open(probe, "w") as f:
            f.write("ok")
        os.remove(probe)
        return True
    except OSError:
        return False


def _resolve_desktop_data_dir() -> str:
    override = os.environ.get("EFTFORGE_DATA_DIR", "").strip()
    if override:
        os.makedirs(override, exist_ok=True)
        return override
    # Portable-first: keep everything next to the executable so an install is
    # fully self-contained and deleting the folder removes every trace.
    exe_dir = os.path.dirname(sys.executable) if getattr(sys, "frozen", False) else _BACKEND_DIR
    portable = os.path.join(exe_dir, "data")
    if _dir_writable(portable):
        return portable
    # Unwritable install location (e.g. Program Files) - fall back to LOCALAPPDATA.
    local_appdata = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    fallback = os.path.join(local_appdata, "EFTForge", "data")
    os.makedirs(fallback, exist_ok=True)
    return fallback


def _sqlite_url(path: str) -> str:
    return "sqlite:///" + path.replace("\\", "/")


if DESKTOP_MODE:
    DATA_DIR = _resolve_desktop_data_dir()
    # Lock/notice/last-sync files written by the API and the sync scripts.
    RUNTIME_DIR = DATA_DIR
    _default_db_url = _sqlite_url(os.path.join(DATA_DIR, "tarkov.db"))
    _default_ratings_db_url = _sqlite_url(os.path.join(DATA_DIR, "ratings.db"))
    _default_builds_db_url = _sqlite_url(os.path.join(DATA_DIR, "builds.db"))
    _default_changelog_db_url = _sqlite_url(os.path.join(DATA_DIR, "changelog.db"))
else:
    DATA_DIR = _BACKEND_DIR
    RUNTIME_DIR = _BACKEND_DIR
    _default_db_url = "sqlite:///./tarkov.db"
    _default_ratings_db_url = "sqlite:///./ratings.db"
    _default_builds_db_url = "sqlite:///./builds.db"
    _default_changelog_db_url = "sqlite:///./changelog.db"

# Static frontend served by the local backend in desktop mode.
# Resolution: explicit env override -> PyInstaller bundle -> repo checkout.
_frontend_override = os.environ.get("EFTFORGE_FRONTEND_DIR", "").strip()
if _frontend_override:
    FRONTEND_DIR = _frontend_override
elif getattr(sys, "frozen", False):
    FRONTEND_DIR = os.path.join(getattr(sys, "_MEIPASS", _BACKEND_DIR), "frontend")
else:
    FRONTEND_DIR = os.path.normpath(os.path.join(_BACKEND_DIR, "..", "frontend"))

# Live-service origin the desktop app forwards community requests to when the
# user is in "connected" mode. Overridable for testing against a staging box.
# www is the canonical origin - the bare domain 301s to it.
REMOTE_ORIGIN = os.environ.get("EFTFORGE_REMOTE_ORIGIN", "https://www.eftforge.com").rstrip("/")

# Version of the desktop shell (set by the Tauri launcher); used for the
# identifying User-Agent on proxied requests and shown in the settings UI.
DESKTOP_APP_VERSION = os.environ.get("EFTFORGE_APP_VERSION", "dev")

DATABASE_URL = os.environ.get("DATABASE_URL", _default_db_url)
# Connection pool of every SQLite engine (database*.py). Larger than the 40 request threads
# FastAPI runs plus the background workers, so a burst of requests can never run a pool dry
# and leave a request waiting 30 s for a connection. SQLite connections are cheap file handles.
DB_POOL = {"pool_size": 20, "max_overflow": 40}

# Comma-separated list of allowed CORS origins, e.g.
#   CORS_ORIGINS=http://localhost:5500,https://myapp.example.com
_raw = os.environ.get("CORS_ORIGINS", "http://127.0.0.1:5500")
CORS_ORIGINS = [o.strip() for o in _raw.split(",") if o.strip()]

# Ratings system
RATINGS_DB_URL = os.environ.get("RATINGS_DB_URL", _default_ratings_db_url)

# Builds / publishing system
BUILDS_DB_URL = os.environ.get("BUILDS_DB_URL", _default_builds_db_url)

# Stat changelog - separate file so it survives tarkov.db resets
CHANGELOG_DB_URL = os.environ.get("CHANGELOG_DB_URL", _default_changelog_db_url)
IP_HASH_SECRET = os.environ.get("IP_HASH_SECRET", "")
ADMIN_API_KEY = os.environ.get("ADMIN_API_KEY", "")


def _load_or_create_secret(filename: str) -> str:
    """Desktop mode: generate a secret once and persist it in the data dir so it
    stays stable across restarts. Never leaves the user's machine."""
    path = os.path.join(DATA_DIR, filename)
    try:
        with open(path, "r", encoding="utf-8") as f:
            value = f.read().strip()
            if value:
                return value
    except OSError:
        pass
    import secrets as _secrets

    value = _secrets.token_hex(32)
    with open(path, "w", encoding="utf-8") as f:
        f.write(value)
    return value


if DESKTOP_MODE:
    # Salted IP hashes keep locally stored votes stable across restarts.
    if not IP_HASH_SECRET:
        IP_HASH_SECRET = _load_or_create_secret("secret.key")
    # The desktop app is the user's own machine and own data - admin endpoints
    # are fair game there (the community proxy never forwards /admin to prod).
    # The key is injected into the frontend so local admin devtools just work.
    if not ADMIN_API_KEY:
        ADMIN_API_KEY = _load_or_create_secret("admin.key")

# Set ENABLE_API_DOCS=1 to re-enable /docs and /redoc (dev only).
# Docs are disabled by default to avoid leaking the full API schema in production.
ENABLE_API_DOCS = os.environ.get("ENABLE_API_DOCS", "0") == "1"

# Gitee personal access token for uploading auto-generated build images.
# Required for the background image migration worker.
GITEE_TOKEN = os.environ.get("GITEE_TOKEN", "")

# Set to 1 to run the migration worker without uploading to Gitee.
# Generates images and logs what would be uploaded, but writes nothing.
GITEE_DRY_RUN = os.environ.get("GITEE_DRY_RUN", "0") == "1"

# The oldest desktop app version the live site fully supports, published at /health/clients.
# Older apps show an update notice (client_compat.py). Raise it with any release that changes
# or removes something earlier apps call; empty means every version is fine.
MIN_DESKTOP_VERSION = os.environ.get("MIN_DESKTOP_VERSION", "").strip()

# The most account sync (routers/account_sync.py) may hold for every account together, in MB.
# Past it, accounts that already sync keep working but no new one can start.
SYNC_STORAGE_CAP_MB = int(os.environ.get("SYNC_STORAGE_CAP_MB", "4096"))

# Set to 1 to permanently disable the background migration worker.
# Use this once all builds have been migrated.
DISABLE_BG_MIGRATE = os.environ.get("DISABLE_BG_MIGRATE", "0") == "1"

# Comma-separated list of trusted reverse-proxy IPs whose X-Forwarded-For /
# X-Real-IP headers are honoured for client IP detection.
# Example: TRUSTED_PROXY_IPS=127.0.0.1,::1,10.0.0.1
# Leave unset (default) to trust only 127.0.0.1 and ::1.
_proxy_raw = os.environ.get("TRUSTED_PROXY_IPS", "127.0.0.1,::1")
TRUSTED_PROXY_IPS: set[str] = {ip.strip() for ip in _proxy_raw.split(",") if ip.strip()}

# Kitbash! checkout that renders build images in process from baked sprites.
# Unset: use the sibling checkout next to this repo when it exists.
# Empty string: disable it, which turns off build image generation.
_kitbash_default = os.path.normpath(os.path.join(_BACKEND_DIR, "..", "..", "Kitbash"))
KITBASH_DIR = os.environ.get("KITBASH_DIR", _kitbash_default).strip()
# Decoded-sprite cache per worker process, in MB.
KITBASH_CACHE_MB = int(os.environ.get("KITBASH_CACHE_MB", "128"))
# Draw build and character images in a helper process of each worker (render_helper.py), so a
# drawing that hangs is killed after a time limit instead of freezing the server. On by
# default except in the desktop app, which draws in process (a frozen build can't start one).
KITBASH_RENDER_ISOLATED = os.environ.get("KITBASH_RENDER_ISOLATED", "0" if DESKTOP_MODE else "1") == "1"
# Kitbash!'s 3D full body render service (its scripts/render_service.mjs), e.g.
# http://127.0.0.1:8770. Unset: the players page draws the full body from sprites.
KITBASH_RENDER_URL = os.environ.get("KITBASH_RENDER_URL", "").strip().rstrip("/")

# Game data snapshots (game_snapshot.py): the game's own item definitions, written by a
# data provider outside this repository. All optional. Unset, as on any machine without
# such a provider, item data comes from tarkov.dev alone and Arena mode stays hidden.
# Each path is a snapshot file, or a folder with index.json beside several.
#   GAME_SNAPSHOT_PATH: the main game's. Its item data (stats, names, slots, conflicts,
#   presets, armor, new items) overwrites tarkov.dev's at the end of each sync, so it's
#   right on patch day; pictures, prices, traders and categories stay tarkov.dev's.
#   ARENA_SNAPSHOT_PATH: Arena's. Builds the Arena item database behind ?game=arena.
# SNAPSHOT_SOURCE_URL: a site that publishes its snapshots (routers/snapshots.py), checked
# every few minutes for new ones, which are downloaded into DATA_DIR/snapshots and used as
# the two paths above. The desktop app follows the live site this way by default, so it
# always runs on the same data. Set it to "" there to stay on tarkov.dev alone.
SNAPSHOT_SOURCE_URL = os.environ.get("SNAPSHOT_SOURCE_URL", REMOTE_ORIGIN if DESKTOP_MODE else "").strip().rstrip("/")
_snapshot_download_dir = os.path.join(DATA_DIR, "snapshots")
GAME_SNAPSHOT_PATH = os.environ.get(
    "GAME_SNAPSHOT_PATH", os.path.join(_snapshot_download_dir, "eft") if SNAPSHOT_SOURCE_URL else ""
).strip()
ARENA_SNAPSHOT_PATH = os.environ.get(
    "ARENA_SNAPSHOT_PATH", os.path.join(_snapshot_download_dir, "arena") if SNAPSHOT_SOURCE_URL else ""
).strip()
# Arena's own item database, rebuilt from its snapshot whenever that changes
ARENA_DB_URL = os.environ.get("ARENA_DB_URL", _sqlite_url(os.path.join(RUNTIME_DIR, "tarkov_arena.db")))

# Work out the ammo effectiveness chart again after each sync (ammo_chart.start_refresh).
# Production sets 0: it serves the chart computed and shipped with the code, and never
# spends its own CPU on it.
AMMO_CHART_REFRESH = os.environ.get("AMMO_CHART_REFRESH", "1") == "1"

# Optimizer solves allowed at once across every worker process. Each one is a spawned
# child process pinning a full core, so the default leaves one core free for regular
# API traffic. 0 or unset: CPU count minus one, at least 1.
OPTIMIZER_MAX_SOLVES = int(os.environ.get("OPTIMIZER_MAX_SOLVES", "0")) or max(1, (os.cpu_count() or 2) - 1)

# Desktop mode self-provisions both secrets above, so the guard only applies
# to web/dev deployments where they must be set explicitly.
_missing = []
if not IP_HASH_SECRET:
    _missing.append("IP_HASH_SECRET is not set - IP hashes are not salted.")
if not ADMIN_API_KEY:
    _missing.append("ADMIN_API_KEY is not set - admin endpoints will return 503.")
if _missing and not DESKTOP_MODE:
    raise RuntimeError("Missing required environment variables:\n" + "\n".join(f"  - {m}" for m in _missing))
