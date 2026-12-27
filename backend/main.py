"""EFTForge API: builds the FastAPI app, prepares the databases, and mounts every
router. Endpoints live in routers/, shared logic in services/."""

import asyncio

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from starlette.middleware.gzip import GZipMiddleware as GZIPMiddleware

# Import every model module so its tables are registered before prepare_databases() below.
import models_arena  # noqa: F401
import models_armor  # noqa: F401
import models_builds  # noqa: F401
import models_item_offers  # noqa: F401
import models_items  # noqa: F401
import models_ratings  # noqa: F401
import models_slot_allowed  # noqa: F401
import models_slots  # noqa: F401
import models_stat_changelog  # noqa: F401
import models_traders  # noqa: F401
import models_weapon_presets  # noqa: F401
from catalog_cache import DATA_VERSION_HEADER, CatalogCacheMiddleware
from client_compat import mark_unknown_routes
from config import BETA_MODE, CORS_ORIGINS, DESKTOP_MODE, ENABLE_API_DOCS, LOCAL_DEV
from db_migrations import prepare_databases
from optimizer.cancellation import SolveCancellationMiddleware
from routers import (
    account_sync,
    admin_builds,
    announcements,
    arena,
    arena_presets,
    armor,
    atlas,
    atlas_data,
    atlas_image_gen,
    atlas_lookup,
    atlas_stats,
    atlas_status,
    build_calc,
    catalog,
    combo,
    comments,
    community_builds,
    guns,
    images,
    leaderboard,
    moderation,
    optimizer,
    profile,
    proxy,
    ratings,
    snapshots,
    stat_changelog,
    system,
)
from services.arena_drawings import start_worker as start_arena_drawings
from services.build_cards import start_card_migration, start_card_retry
from services import loop_watchdog
from services.build_check import start_build_check
from services.community_proxy import add_dev_connected_middleware
from services.player_index import start_player_index
from services.player_stats import start_player_stats
from services.supporters import start_supporter_sync
from services.snapshots import start_snapshot_sync
from services.solver_cache import clear_solver_caches
from services.sync import data_version, start_background_sync

_docs_url = "/docs" if ENABLE_API_DOCS else None
_redoc_url = "/redoc" if ENABLE_API_DOCS else None
_openapi_url = "/openapi.json" if ENABLE_API_DOCS else None

_LAN_DEV_ORIGIN = (
    r"http://(?:10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+"
    r"|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+|[a-zA-Z0-9-]+\.local|[a-zA-Z0-9.-]+\.ts\.net):5500"
    # The same over HTTPS through `tailscale serve`, on its default port
    r"|https://[a-zA-Z0-9.-]+\.ts\.net"
)

app = FastAPI(title="EFTForge API", docs_url=_docs_url, redoc_url=_redoc_url, openapi_url=_openapi_url)
# A desktop app calling an endpoint we no longer have learns it should update (client_compat.py)
mark_unknown_routes(app)
# Local dev connected mode (DEV modal), and the beta's read-only view of the live
# community. Added first so it sits inside CORS and the forwarded responses still
# get our CORS headers.
if LOCAL_DEV or BETA_MODE:
    add_dev_connected_middleware(app)
app.add_middleware(SolveCancellationMiddleware)
app.add_middleware(GZIPMiddleware, minimum_size=500)
app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ORIGINS,
    # Local dev also takes the dev frontend opened from a phone (by this PC's private address,
    # .local name, or Tailscale address or name), as config.js and scripts/serve_frontend.py allow
    allow_origin_regex=_LAN_DEV_ORIGIN if LOCAL_DEV else None,
    allow_credentials=True,
    allow_methods=["GET", "POST", "DELETE"],
    allow_headers=["Content-Type", "X-Admin-Key", "X-Client-ID", "X-Atlas-Key", "X-Supporter-Key"],
    expose_headers=[DATA_VERSION_HEADER],
)
# Catalog GETs tagged with ?dv= become cacheable by EdgeOne and browsers (see
# catalog_cache.py and services/sync.py).
app.add_middleware(CatalogCacheMiddleware, data_version=data_version)


def _desktop_status(code: str) -> None:
    # Picked up by the Tauri launcher and forwarded to the splash screen -
    # see backend/desktop_main.py and ui-shell/index.html.
    if DESKTOP_MODE:
        print(f"EFTFORGE_STATUS={code}", flush=True)


prepare_databases(status=_desktop_status)


@app.on_event("startup")
async def _on_startup():
    # First, so a stuck event loop is on record from the start
    loop_watchdog.start(asyncio.get_running_loop())
    start_background_sync()
    start_card_migration()
    start_card_retry()
    start_arena_drawings()
    start_player_index()
    start_player_stats()
    start_supporter_sync()
    start_snapshot_sync()
    start_build_check()


# Kept in the order the routes used to be declared in, so path matching stays the same.
for _module in (
    system,
    proxy,
    catalog,
    guns,
    build_calc,
    combo,
    optimizer,
    ratings,
    images,
    admin_builds,
    profile,
    account_sync,
    community_builds,
    arena_presets,
    comments,
    moderation,
    announcements,
    leaderboard,
    stat_changelog,
    armor,
    arena,
    atlas,
    atlas_data,
    atlas_lookup,
    atlas_image_gen,
    atlas_stats,
    atlas_status,
    snapshots,
):
    app.include_router(_module.router)


# ---------------------------------------------------
# Desktop app mode - must stay at the very bottom: the static-frontend mount
# it registers is a catch-all, so every API route has to be defined first.
# ---------------------------------------------------

if DESKTOP_MODE:
    from desktop import init_desktop

    def _desktop_clear_caches():
        clear_solver_caches()

    init_desktop(app, clear_caches=_desktop_clear_caches)
