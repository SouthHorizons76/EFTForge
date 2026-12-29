"""A curve that ran out of time must carry on from what it had, and end up the same."""

import os

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

os.environ.setdefault("IP_HASH_SECRET", "explore-resume-test-secret")
os.environ.setdefault("ADMIN_API_KEY", "explore-resume-test-admin")

from pydantic import ValidationError  # noqa: E402

from database import Base  # noqa: E402
from models_item_offers import ItemOffer  # noqa: E402
from optimizer import explore  # noqa: E402
from optimizer.explore_request import ExploreRequest  # noqa: E402
from optimizer.solver import OptimizeParams  # noqa: E402
from tests.test_optimizer_ted_fallback import setup_priced_random_gun  # noqa: E402

CURVES = [("price", True), ("price", False), ("recoil", True), ("ergo", False)]


@pytest.fixture
def db():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    with Session(engine) as session:
        setup_priced_random_gun(session, 1)
        yield session
    engine.dispose()


@pytest.fixture
def solver(monkeypatch):
    """Count the real solves, and act out of time once `budget` of them have run."""
    monkeypatch.setattr(explore, "EXPLORE_WORKERS", 1)
    solve = explore.optimize_weapon

    class Solver:
        calls = 0
        budget = None

        def __call__(self, *args, **options):
            if self.budget is not None and self.calls >= self.budget:
                return {"status": "timeout", "selected_items": []}
            self.calls += 1
            return solve(*args, **options)

    counting = Solver()
    monkeypatch.setattr(explore, "optimize_weapon", counting)
    return counting


def run(db, tradeoff, true_ergo, resume=None):
    params = OptimizeParams(use_tchebycheff=False, use_true_ergo=true_ergo)
    events = list(explore.explore_weapon_stream(db, "gun", params, tradeoff, 20, resume))
    solved = [step for event in events[:-1] for step in event["solved"]]
    data = events[-1]["data"]
    return data, solved + data["solved"]


def curve(data):
    return [(p["ergo"], p["true_ergo_delta"], p["recoil_v"], p["price"]) for p in data["points"]]


@pytest.mark.parametrize("tradeoff,true_ergo", CURVES)
def test_a_finished_curve_replays_without_solving_anything(db, solver, tradeoff, true_ergo):
    whole, solved = run(db, tradeoff, true_ergo)
    assert whole["complete"] and len(solved) == solver.calls
    solver.calls = 0

    again, fresh = run(db, tradeoff, true_ergo, solved)

    assert solver.calls == 0 and fresh == []
    assert again["complete"] and not again["price_unfinished"]
    assert curve(again) == curve(whole)


@pytest.mark.parametrize("tradeoff,true_ergo", CURVES)
def test_a_curve_cut_short_over_and_over_ends_up_whole(db, solver, tradeoff, true_ergo):
    whole, _ = run(db, tradeoff, true_ergo)

    solved, runs = [], 0
    while True:
        solver.calls, solver.budget = 0, 2
        data, fresh = run(db, tradeoff, true_ergo, solved)
        solved += fresh
        runs += 1
        if data["complete"] and not data["price_unfinished"]:
            break
        assert fresh, "every run has to get further"
        assert runs < 60

    assert runs > 1
    assert len({step["key"] for step in solved}) == len(solved)
    assert curve(data) == curve(whole)


def test_a_price_pass_cut_short_says_so_on_a_whole_curve(db, solver):
    whole, solved = run(db, "price", True)
    solver.calls, solver.budget = 0, 0

    # The price pass comes last, so this only leaves out one of its solves.
    data, _ = run(db, "price", True, solved[:-1])

    assert data["complete"] and data["price_unfinished"]
    assert len(data["points"]) == len(whole["points"])


def test_solves_from_before_a_price_change_are_not_used(db, solver):
    _, solved = run(db, "price", True)
    offer = db.query(ItemOffer).filter(ItemOffer.item_id == "a0").one()
    offer.price = offer.price_rub = 123456
    db.commit()
    solver.calls = 0

    data, fresh = run(db, "price", True, solved)

    assert data["complete"]
    assert len(fresh) == solver.calls > 0
    assert not {step["key"] for step in fresh} & {step["key"] for step in solved}


@pytest.mark.parametrize("change", [{"items": ["nope"]}, {"slot_pairs": []}, {"items": ["a0", "a0"]}])
def test_a_step_that_does_not_fit_the_gun_is_solved_again(db, solver, change):
    whole, solved = run(db, "price", False)
    solver.calls = 0

    data, _ = run(db, "price", False, [{**solved[0], **change}, *solved[1:]])

    assert solver.calls == 1
    assert curve(data) == curve(whole)


def test_request_takes_back_what_the_stream_sent(db, solver):
    _, solved = run(db, "price", True)
    payload = ExploreRequest.model_validate({"weapon_id": "gun", "resume": solved})
    solver.calls = 0

    data, _ = run(db, "price", True, payload.resume_steps())

    assert data["complete"] and solver.calls == 0
    assert payload.optimize_params() == ExploreRequest(weapon_id="gun").optimize_params()
    for bad in ({"key": "short"}, {"status": "feasible"}, {"extra": 1}, {"items": ["x"] * 101}, {"metrics": {"x": 1}}):
        with pytest.raises(ValidationError):
            ExploreRequest.model_validate({"weapon_id": "gun", "resume": [{**solved[0], **bad}]})
    with pytest.raises(ValidationError):
        ExploreRequest.model_validate({"weapon_id": "gun", "resume": solved[:1] * 301})
