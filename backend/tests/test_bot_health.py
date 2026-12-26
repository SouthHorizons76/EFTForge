"""Enemy health from the game's own data (game_snapshot.apply_bot_health), its download and
its route. Made-up numbers only."""

import json
import os

import pytest

os.environ.setdefault("IP_HASH_SECRET", "bot-health-test-secret")
os.environ.setdefault("ADMIN_API_KEY", "bot-health-test-admin")

PARTS = ("Head", "Chest", "Stomach", "LeftArm", "RightArm", "LeftLeg", "RightLeg")


def hp(value):
    return {part: value for part in PARTS}


def health_file(**bots):
    bots = {role: {"normal": parts} for role, parts in bots.items()}
    return {"format": 1, "version": "0.0.0.1", "detected": "2026-01-01T00:00:00+00:00", "bots": bots}


class Response:
    def __init__(self, status, body=None):
        self.status_code = status
        self._body = body

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")

    def json(self):
        return self._body


class Source:
    def __init__(self, status, body=None):
        self.answer = Response(status, body)

    def get(self, url, **kwargs):
        assert url == "https://source.example/snapshots/eft/bot_health.json"
        return self.answer


@pytest.fixture
def world(tmp_path, monkeypatch):
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker

    import main  # noqa: F401 - registers every model
    import ammo_chart
    import database
    import game_snapshot
    from database import Base
    from models_armor import BotHealth
    from services import snapshots

    engine = create_engine(f"sqlite:///{tmp_path / 'main.db'}", connect_args={"check_same_thread": False})
    Base.metadata.create_all(bind=engine)
    session = sessionmaker(bind=engine)
    with session() as db:
        db.add(BotHealth(id="bossKilla", name="Killa", name_zh="Killa", parts=json.dumps(hp(50))))
        db.add(BotHealth(id="infectedAssault", name="Infected", name_zh="Infected", parts=json.dumps(hp(20))))
        db.commit()
    folder = tmp_path / "eft"
    folder.mkdir()
    monkeypatch.setattr(database, "SessionLocal", session)
    monkeypatch.setattr(snapshots, "GAME_SNAPSHOT_PATH", str(folder))
    monkeypatch.setattr(snapshots, "SNAPSHOT_SOURCE_URL", "https://source.example")
    monkeypatch.setattr(game_snapshot, "_bot_health_applied_file", lambda: str(tmp_path / "applied.txt"))
    monkeypatch.setattr(ammo_chart, "start_refresh", lambda: None)

    def rows():
        with session() as db:
            return {r.id: (r.name, json.loads(r.parts)["Chest"]) for r in db.query(BotHealth)}

    return snapshots, folder, rows


def test_the_games_health_wins_and_new_enemies_are_added(world):
    snapshots, folder, rows = world
    body = health_file(
        bossKilla=hp(60),
        bossPovadyr=hp(70),
        followerNewGuy=hp(30),
        ravangeSomeoneEvent=hp(9999),
        bossBroken={"Head": 5},
    )
    (folder / "bot_health.json").write_text(json.dumps(body), encoding="utf-8")
    assert snapshots.apply_bot_health() is True
    assert rows() == {
        "bossKilla": ("Killa", 60),
        "infectedAssault": ("Infected", 20),
        "bossPovadyr": ("Povodyr", 70),
        "followerNewGuy": ("New Guy Guard", 30),
    }
    # the same file again does nothing
    assert snapshots.apply_bot_health() is False


def test_without_a_file_tarkov_devs_health_stands(world):
    snapshots, _, rows = world
    assert snapshots.apply_bot_health() is False
    assert rows()["bossKilla"] == ("Killa", 50)


def test_the_file_is_downloaded_when_it_changed_and_survives_a_bad_answer(world):
    from game_snapshot import SnapshotError

    snapshots, folder, _ = world
    target = folder / "bot_health.json"
    assert snapshots.fetch_bot_health(Source(404)) is False
    body = health_file(bossKilla=hp(60))
    assert snapshots.fetch_bot_health(Source(200, body)) is True
    assert snapshots.fetch_bot_health(Source(200, body)) is False
    with pytest.raises(SnapshotError):
        snapshots.fetch_bot_health(Source(200, {"format": 99}))
    assert json.loads(target.read_text(encoding="utf-8")) == body
    assert os.listdir(folder) == ["bot_health.json"]


def test_a_new_snapshot_keeps_the_health_file(world):
    from tests import snapshot_fixture as fx
    from tests.test_snapshot_sync import FakeSource

    snapshots, folder, _ = world
    (folder / "bot_health.json").write_text(json.dumps(health_file(bossKilla=hp(60))), encoding="utf-8")
    (folder / "old0000.json").write_text("{}", encoding="utf-8")
    assert snapshots.fetch_remote("eft", FakeSource({"eft": ("abc1234.json", fx.make_snapshot())})) is True
    assert sorted(os.listdir(folder)) == ["abc1234.json", "bot_health.json", "index.json"]


def test_the_server_publishes_the_file_it_uses(world):
    from tests.test_snapshot_sync import _get

    _, folder, _ = world
    assert _get("/snapshots/eft/bot_health.json")[0] == 404
    (folder / "bot_health.json").write_text(json.dumps(health_file(bossKilla=hp(60))), encoding="utf-8")
    status, headers, body = _get("/snapshots/eft/bot_health.json")
    assert status == 200 and json.loads(body)["bots"]["bossKilla"]["normal"]["Head"] == 60
    assert "max-age=60" in headers["cache-control"]
