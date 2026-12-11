"""Shared test setup."""

import pytest


@pytest.fixture(autouse=True, scope="session")
def _atlas_health_off_the_real_store(tmp_path_factory):
    """Atlas' health store, in a folder of the run's own for the whole session. Tests that look it
    up give themselves a fresh one on top; this one catches the rest, such as a lookup a test ran
    in a thread that answers after its test has finished, so nothing writes to RUNTIME_DIR."""
    # imported here, after collection: the test modules set the env config needs on import
    from services import atlas_health

    real = atlas_health._DB_PATH
    atlas_health._DB_PATH = str(tmp_path_factory.mktemp("atlas_health") / "atlas_health.sqlite3")
    atlas_health._schema_ready = False
    yield
    atlas_health._DB_PATH = real
    atlas_health._schema_ready = False


@pytest.fixture(autouse=True, scope="session")
def _player_stats_off_the_real_store(tmp_path_factory):
    """The player stats history the same way: every lookup a test runs records into it."""
    from services import player_stats

    real = player_stats._DB_PATH
    player_stats._DB_PATH = str(tmp_path_factory.mktemp("player_stats") / "player_stats.sqlite3")
    player_stats._schema_ready = False
    yield
    player_stats._DB_PATH = real
    player_stats._schema_ready = False
