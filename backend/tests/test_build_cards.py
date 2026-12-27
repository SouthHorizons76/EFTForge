"""Rebuild card trees from published pairs without the game database."""

import os
from types import SimpleNamespace

import pytest

os.environ.setdefault("IP_HASH_SECRET", "build-cards-test-secret")
os.environ.setdefault("ADMIN_API_KEY", "build-cards-test-admin")

from build_images import build_image_key  # noqa: E402
from services import build_cards  # noqa: E402

GUN, HANDGUARD, COVER, RAIL, RING, LASER, LIGHT = (f"{n:024x}" for n in range(1, 8))

# slot id -> (parent item, game slot name). Both rails share the Tactical slot id,
# the way two copies of one part do in the game data.
SLOTS = {
    "s_handguard": (GUN, "mod_handguard"),
    "s_mount_a": (HANDGUARD, "mod_mount_000"),
    "s_cover": (HANDGUARD, "mod_mount_001"),
    "s_mount_b": (COVER, "mod_mount"),
    "s_tactical": (RAIL, "mod_tactical"),
    "s_ring": (RING, "mod_tactical"),
}

# A handguard rail and a cover rail, each with its own Tactical part, in the
# breadth-first order collectSlotPairs publishes (build 2190's layout).
PAIRS = [
    ["s_handguard", HANDGUARD],
    ["s_mount_a", RAIL],
    ["s_cover", COVER],
    ["s_tactical", RING],
    ["s_mount_b", RAIL],
    ["s_ring", LIGHT],
    ["s_tactical", LASER],
]


@pytest.fixture(autouse=True)
def fake_slots(monkeypatch):
    slots = [
        SimpleNamespace(id=sid, parent_item_id=parent, slot_game_name=name, slot_name=name)
        for sid, (parent, name) in SLOTS.items()
    ]
    query = SimpleNamespace(filter=lambda *args: SimpleNamespace(all=lambda: slots))
    session = SimpleNamespace(query=lambda model: query)

    class FakeSession:
        def __enter__(self):
            return session

        def __exit__(self, *exc):
            return False

    monkeypatch.setattr(build_cards, "SessionLocal", FakeSession)


def _children(items, parent_id):
    return {i["slotId"]: i for i in items if i["parentId"] == parent_id}


def test_duplicate_parts_keep_their_own_children():
    items = build_cards.build_spt_items(GUN, PAIRS)
    build_image_key(GUN, items)  # raises on a duplicate instance or slot

    handguard = _children(items, items[0]["_id"])["mod_handguard"]
    rail_a = _children(items, handguard["_id"])["mod_mount_000"]
    cover = _children(items, handguard["_id"])["mod_mount_001"]
    rail_b = _children(items, cover["_id"])["mod_mount"]

    ring = _children(items, rail_a["_id"])["mod_tactical"]
    assert ring["_tpl"] == RING
    assert _children(items, ring["_id"])["mod_tactical"]["_tpl"] == LIGHT
    assert _children(items, rail_b["_id"])["mod_tactical"]["_tpl"] == LASER


def test_more_children_than_copies_is_rejected():
    with pytest.raises(ValueError, match="Unresolved build image parent"):
        build_cards.build_spt_items(GUN, PAIRS + [["s_tactical", LASER]])


# ---------------------------------------------------
# Failed Gitee uploads and their retries
# ---------------------------------------------------


@pytest.fixture
def builds_db(monkeypatch, tmp_path):
    import config
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker

    engine = create_engine(f"sqlite:///{tmp_path / 'builds.db'}")
    build_cards.PublicBuild.__table__.create(engine)
    sessions = sessionmaker(bind=engine)
    monkeypatch.setattr(build_cards, "BuildsSessionLocal", sessions)
    monkeypatch.setattr(build_cards, "_CARD_REGEN_LOCK_FILE", str(tmp_path / "card_regen.lock"))
    monkeypatch.setattr(config, "GITEE_TOKEN", "secret-token")
    monkeypatch.setattr(config, "GITEE_DRY_RUN", False)
    monkeypatch.setattr(build_cards.build_images, "loaded", lambda: True)
    monkeypatch.setattr(build_cards.build_images, "render_webp", lambda *args: (b"webp", []))
    yield sessions
    engine.dispose()


def _add_build(sessions, build_id, url=None, pairs="[]", game=None):
    with sessions() as db:
        db.add(
            build_cards.PublicBuild(
                id=build_id,
                gun_id=GUN,
                gun_name="gun",
                build_name="build",
                pairs_json=pairs,
                ip_hash="hash",
                card_image_url=url,
                game=game,
            )
        )
        db.commit()


def _url(sessions, build_id):
    with sessions() as db:
        return db.get(build_cards.PublicBuild, build_id).card_image_url


def _gitee_down(filename, data, token):
    raise OSError(f"timed out: /contents/{filename}?access_token={token}")


def _gitee_up(filename, data, token):
    return build_cards.GITEE_RAW_PREFIX + filename


def test_failed_upload_is_retried_until_it_is_saved(builds_db, monkeypatch, caplog):
    _add_build(builds_db, 1)
    monkeypatch.setattr(build_cards, "gitee_upload_sync", _gitee_down)
    assert build_cards.generate_and_save_build_image(1, GUN, []) == "failed"
    assert _url(builds_db, 1) == build_cards.CARD_UPLOAD_FAILED
    assert "secret-token" not in caplog.text

    # Still down: it stays queued, and the lock is free for the next pass
    assert build_cards.retry_failed_uploads() == 1
    assert _url(builds_db, 1) == build_cards.CARD_UPLOAD_FAILED

    monkeypatch.setattr(build_cards, "gitee_upload_sync", _gitee_up)
    assert build_cards.retry_failed_uploads() == 1
    assert _url(builds_db, 1).startswith(build_cards.GITEE_RAW_PREFIX + "build_1.webp?v=")
    assert build_cards.retry_failed_uploads() == 0


def test_retry_only_takes_failed_uploads(builds_db):
    _add_build(builds_db, 1, "error:gen-failed")
    _add_build(builds_db, 2, build_cards.CARD_WAITING_PARTS)
    _add_build(builds_db, 3)
    _add_build(builds_db, 4, build_cards.CARD_UPLOAD_FAILED, game="arena")
    _add_build(builds_db, 5, build_cards.CARD_UPLOAD_FAILED)
    assert build_cards._failed_upload_ids() == [5]


def test_failed_upload_keeps_a_stored_card(builds_db, monkeypatch):
    stored = build_cards.GITEE_RAW_PREFIX + "build_1.webp?v=1"
    _add_build(builds_db, 1, stored)
    monkeypatch.setattr(build_cards, "gitee_upload_sync", _gitee_down)
    assert build_cards.generate_and_save_build_image(1, GUN, []) == "failed"
    assert _url(builds_db, 1) == stored


def test_migration_worker_leaves_failed_uploads_to_the_retry(builds_db):
    _add_build(builds_db, 1, build_cards.CARD_UPLOAD_FAILED)
    assert build_cards._next_card_build() is None
    build_cards._mark_card_failed(1, keep_upload_retry=True)
    assert _url(builds_db, 1) == build_cards.CARD_UPLOAD_FAILED


def test_build_that_cannot_be_drawn_stops_being_retried(builds_db, monkeypatch):
    _add_build(builds_db, 1, build_cards.CARD_UPLOAD_FAILED, pairs='[["s_gone", "x"]]')
    assert build_cards.retry_failed_uploads() == 1
    assert _url(builds_db, 1) == "error:gen-failed"
    assert build_cards.retry_failed_uploads() == 0
