"""Community build likes: a deleted build leaves nothing for the next build to inherit, and
the per network like limits."""

import os
import uuid

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from starlette.requests import Request

os.environ.setdefault("IP_HASH_SECRET", "votes-test-secret")
os.environ.setdefault("ADMIN_API_KEY", "votes-test-admin")


@pytest.fixture
def db(tmp_path):
    import main  # noqa: F401 - registers every model
    from database_builds import BuildsBase

    engine = create_engine(f"sqlite:///{tmp_path / 'builds.db'}", connect_args={"check_same_thread": False})
    BuildsBase.metadata.create_all(engine)
    session = sessionmaker(autocommit=False, autoflush=False, bind=engine)()
    yield session
    session.close()


def _request(ip="10.0.0.1"):
    return Request({"type": "http", "method": "POST", "path": "/", "headers": [], "client": (ip, 1)})


def _client_hash(client):
    from routers.shared import get_client_id_hash

    return get_client_id_hash(client)


def _build(db, owner):
    from models_builds import PublicBuild

    build = PublicBuild(gun_id="g", gun_name="Gun", build_name="Build", pairs_json="[]", ip_hash=_client_hash(owner))
    db.add(build)
    db.commit()
    return build.id


def _like(db, build_id, client=None, ip="10.0.0.1"):
    from routers.ratings import post_build_vote

    return post_build_vote(
        build_id=build_id, request=_request(ip), vote="like", x_client_id=client or str(uuid.uuid4()), db=db
    )


def test_a_build_published_after_the_newest_was_unlisted_starts_with_no_likes_or_comments(db):
    from models_builds import BuildComment, BuildRating, BuildVote
    from routers.community_builds import unlist_build

    owner = str(uuid.uuid4())
    build_id = _build(db, owner)
    _like(db, build_id, ip="10.0.0.1")
    _like(db, build_id, ip="10.0.0.2")
    db.add(BuildComment(build_id=build_id, ip_hash="someone", content="nice"))
    db.commit()

    unlist_build(build_id=build_id, x_client_id=owner, db=db)
    # SQLite hands the newest deleted id to the next row
    assert _build(db, str(uuid.uuid4())) == build_id
    assert db.query(BuildVote).filter(BuildVote.build_id == build_id).count() == 0
    assert db.query(BuildRating).filter(BuildRating.build_id == build_id).count() == 0
    assert db.query(BuildComment).filter(BuildComment.build_id == build_id).count() == 0


def test_one_network_likes_a_build_at_most_twice(db):
    build_id = _build(db, str(uuid.uuid4()))
    assert _like(db, build_id)["likes"] == 1
    assert _like(db, build_id)["likes"] == 2
    with pytest.raises(HTTPException) as refused:
        _like(db, build_id)
    assert refused.value.status_code == 429
    assert refused.value.detail == "like_limit_build"
    # another network still counts, and so does another build from the first network
    assert _like(db, build_id, ip="10.0.0.2")["likes"] == 3
    assert _like(db, _build(db, str(uuid.uuid4())))["likes"] == 1


def test_a_browser_at_the_limit_can_still_unlike_and_like_again(db):
    build_id = _build(db, str(uuid.uuid4()))
    me = str(uuid.uuid4())
    _like(db, build_id, client=me)
    _like(db, build_id)
    assert _like(db, build_id, client=me)["user_vote"] is None
    assert _like(db, build_id, client=me)["user_vote"] == "like"


def test_one_network_adds_only_so_many_likes_in_a_burst(db, monkeypatch):
    from routers import ratings

    monkeypatch.setattr(ratings, "LIKES_PER_NETWORK_BURST", 3)
    for _ in range(3):
        _like(db, _build(db, str(uuid.uuid4())))
    with pytest.raises(HTTPException) as refused:
        _like(db, _build(db, str(uuid.uuid4())))
    assert refused.value.detail == "like_limit_rate"
    _like(db, _build(db, str(uuid.uuid4())), ip="10.0.0.2")
