"""TrueErgo-floor and overswing solves must return the true optimum (issue 60)."""

import os
import random
import subprocess
import sys
from itertools import product
from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

os.environ.setdefault("IP_HASH_SECRET", "optimizer-ted-fallback-test-secret")
os.environ.setdefault("ADMIN_API_KEY", "optimizer-ted-fallback-test-admin")

from database import Base  # noqa: E402
from models_item_offers import ItemOffer  # noqa: E402
from models_items import Item  # noqa: E402
from optimizer import explore  # noqa: E402
from optimizer.explore import explore_weapon_stream  # noqa: E402
from optimizer.milp import ConstraintBuilder  # noqa: E402
from optimizer.solver import OptimizeParams, optimize_weapon  # noqa: E402
from optimizer.ted_outer import TedOuterConstraint  # noqa: E402
from stats import _compute_stats, apply_full_mag_ammo  # noqa: E402
from tests.test_reachability_integration import setup_graph  # noqa: E402


@pytest.fixture
def db():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    with Session(engine) as session:
        yield session
    engine.dispose()


def setup_choices(db, choices, base_ergo):
    fields = {"gun": {"base_ergonomics": base_ergo, "weight": 3}}
    for item_id, ergo, weight, recoil in choices:
        fields[item_id] = {"ergonomics_modifier": ergo, "weight": weight, "recoil_modifier": recoil}
    setup_graph(db, {("choice", "gun"): [choice[0] for choice in choices]}, required=["choice"], fields=fields)


def setup_distant_valid_build(db, margin, equipment=0, extra=()):
    # bad_first has the lowest recoil but fails the floor. A tangent to the weight limit
    # at its ergo passes under valid_better too, although that build clears the floor.
    scale = 1 + equipment
    choices = [("bad_first", 0, 2.1, -0.3), ("valid_better", 30 / scale, 6, -0.2), *extra]
    setup_choices(db, choices, base_ergo=(40 + margin) / scale)


@pytest.mark.parametrize(
    "constraint", [{"prevent_overswing": True}, {"min_true_ergo_delta": 0}, {"min_true_ergo_delta": 10}]
)
@pytest.mark.parametrize("equipment", [-0.2, 0, 0.05])
@pytest.mark.parametrize("extra", [(), [("valid_worse", 0, 1, -0.1)]])
def test_build_past_the_rejected_one_is_still_found(db, constraint, equipment, extra):
    # Issue 60: without valid_worse this came back infeasible, with it valid_worse won.
    setup_distant_valid_build(db, constraint.get("min_true_ergo_delta", 0), equipment, extra)
    params = OptimizeParams(use_tchebycheff=False, equip_ergo_modifier=equipment, **constraint)

    result = optimize_weapon(db, "gun", params, objective_axis="recoil")

    assert result["status"] == "optimal"
    assert result["selected_items"] == ["valid_better"]
    assert not result["final_stats"]["overswing"]
    assert result["final_stats"]["true_ergo_delta"] >= constraint.get("min_true_ergo_delta", 0)
    assert "optimality_unproven" not in result


def test_build_that_does_not_overswing_takes_one_solve(db):
    setup_choices(db, [("light", 0, 0.1, -0.3), ("heavy", 0, 6, -0.2)], base_ergo=50)

    result = optimize_weapon(db, "gun", OptimizeParams(use_tchebycheff=False, prevent_overswing=True))

    assert result["selected_items"] == ["light"]
    assert result["metrics"]["solve_count"] == 1


def test_build_a_few_milligrams_over_the_free_weight_is_not_cut_off(db):
    # Every build weighs 3 kg or 3 kg and 4 mg, so the only charged segment is far
    # narrower than the solver's tolerances can resolve.
    setup_choices(db, [("over", 0, 4e-6, -0.3), ("exact", 0, 0, -0.1)], base_ergo=20)

    result = optimize_weapon(
        db, "gun", OptimizeParams(use_tchebycheff=False, min_true_ergo_delta=20.0), objective_axis="recoil"
    )

    assert result["status"] == "optimal"
    assert result["selected_items"] == ["over"]


@pytest.mark.parametrize("above, expected", [(1e-8, "best"), (0.0051, "next")])
def test_floor_right_at_the_best_build(db, above, expected):
    # Within the displayed hundredth the best build still counts. Past it, the model's
    # rounding allowance keeps offering it, and the solve has to move on to the next one.
    setup_choices(db, [("best", 0, 2, -0.3), ("next", 5, 2, -0.2)], base_ergo=70)
    achieved = _compute_stats(db.get(Item, "gun"), ["best"], {"best": db.get(Item, "best")})["true_ergo_delta"]

    result = optimize_weapon(
        db, "gun", OptimizeParams(use_tchebycheff=False, min_true_ergo_delta=achieved + above), objective_axis="recoil"
    )

    assert result["status"] == "optimal"
    assert result["selected_items"] == [expected]
    assert result["metrics"]["solve_count"] <= 2


def test_ladder_refuses_to_stop_below_the_heaviest_build():
    gun = SimpleNamespace(base_ergonomics=50, weight=3)
    solve_stats = SimpleNamespace(weapon=gun, mods={"part": None}, equip_ergo_modifier=0, item_weights={"part": 4})
    constraint = TedOuterConstraint(solve_stats, {"part": 0}, min_true_ergo_delta=0.0)
    constraint.start_ladder(3, 7, 50)
    assert constraint.knots[-1] >= constraint.weight_upper_bound
    constraint.knots.pop()

    with pytest.raises(AssertionError):
        constraint.add_ladder(ConstraintBuilder(2))


def test_genuinely_infeasible_floor_stays_infeasible(db):
    # Both builds are too heavy for 20 TED at their ergo, so the fallback has to agree.
    setup_choices(db, [("heavy", 0, 2.1, -0.3), ("heavier", 5, 6, -0.2)], base_ergo=45)

    result = optimize_weapon(db, "gun", OptimizeParams(use_tchebycheff=False, min_true_ergo_delta=20))

    assert result["status"] == "infeasible"
    assert result["selected_items"] == []


def setup_random_gun(db, seed):
    rng = random.Random(seed)
    slots = {}
    fields = {"gun": {"base_ergonomics": rng.uniform(30, 50), "weight": rng.uniform(2.0, 3.5)}}
    for slot in ("a", "b", "c"):
        slots[(slot, "gun")] = []
        for k in range(4):
            item_id = f"{slot}{k}"
            slots[(slot, "gun")].append(item_id)
            fields[item_id] = {
                "ergonomics_modifier": rng.choice([-10, -5, 0, 5, 10, 15, 20]),
                "weight": round(rng.uniform(0.05, 1.6), 3),
                "recoil_modifier": round(rng.uniform(-0.1, 0.05), 3),
            }
    setup_graph(db, slots, required=["a", "b", "c"], fields=fields)
    mods = {item_id: db.get(Item, item_id) for item_id in fields if item_id != "gun"}
    return db.get(Item, "gun"), mods, list(slots.values())


def assert_matches_brute_force(db, weapon, mods, slots, params):
    ammo = db.get(Item, params.selected_ammo_id) if params.selected_ammo_id else None
    best = None
    for build in product(*slots):
        stats = _compute_stats(weapon, list(build), mods, params.strength_level, params.equip_ergo_modifier)
        if ammo:
            stats = apply_full_mag_ammo(stats, {i: mods[i] for i in build}, ammo, None, params.strength_level, 0)
        if params.prevent_overswing and stats["overswing"]:
            continue
        if params.min_true_ergo_delta is not None and stats["true_ergo_delta"] < params.min_true_ergo_delta - 1e-7:
            continue
        recoil = sum(mods[i].recoil_modifier for i in build)
        best = recoil if best is None else min(best, recoil)

    result = optimize_weapon(db, "gun", params, objective_axis="recoil")

    if best is None:
        assert result["status"] == "infeasible"
        return
    assert result["status"] == "optimal"
    assert not (params.prevent_overswing and result["final_stats"]["overswing"])
    if params.min_true_ergo_delta is not None:
        assert result["final_stats"]["true_ergo_delta"] >= params.min_true_ergo_delta - 1e-7
    assert sum(mods[i].recoil_modifier for i in result["selected_items"]) == pytest.approx(best, abs=1e-9)
    return result


@pytest.mark.parametrize("seed", range(12))
def test_ted_constrained_solve_matches_brute_force(db, seed):
    weapon, mods, slots = setup_random_gun(db, seed)
    constraints = [{"prevent_overswing": True}] + [{"min_true_ergo_delta": float(f)} for f in (-10, 0, 10, 25)]
    for constraint in constraints:
        params = OptimizeParams(use_tchebycheff=False, **constraint)
        assert_matches_brute_force(db, weapon, mods, slots, params)


@pytest.mark.parametrize("round_weight, part_weight", [(0.012, 0.0), (0.0117, 0.0), (0.0117, 0.0004)])
@pytest.mark.parametrize("seed", range(4))
def test_loaded_builds_right_at_the_floor_match_brute_force(db, seed, round_weight, part_weight):
    # 11.7 g rounds and 0.4 g parts make the loaded weight round, in either direction.
    weapon, mods, slots = setup_random_gun(db, seed)
    weapon.weight = round(weapon.weight, 3)
    weapon.base_ergonomics = round(weapon.base_ergonomics, 1)
    for item_id, mod in mods.items():
        mod.weight = round(mod.weight + part_weight, 4)
        mod.magazine_capacity = 17 + int(item_id[1]) if item_id[0] == "c" else None
    db.add(Item(id="round", name="round", is_ammo=True, weight=round_weight))
    db.commit()
    for build in random.Random(seed).sample(list(product(*slots)), 12):
        stats = _compute_stats(weapon, list(build), mods)
        stats = apply_full_mag_ammo(stats, {i: mods[i] for i in build}, db.get(Item, "round"), None, 10, 0)
        params = OptimizeParams(
            use_tchebycheff=False, selected_ammo_id="round", min_true_ergo_delta=stats["true_ergo_delta"]
        )
        assert_matches_brute_force(db, weapon, mods, slots, params)


def test_loaded_builds_just_short_of_the_floor_take_no_extra_solves(db):
    # Each of these is 0.02 TED short. Nothing here rounds, so the model can tell.
    short = [(f"short{k}", 0, 0.64, -0.3 - k / 100) for k in range(5)]
    setup_choices(db, [*short, ("clears", 6, 0.64, -0.2)], base_ergo=34.98)
    db.query(Item).filter(Item.id != "gun").update({"magazine_capacity": 30})
    db.add(Item(id="round", name="round", is_ammo=True, weight=0.012))
    db.commit()

    params = OptimizeParams(use_tchebycheff=False, selected_ammo_id="round", min_true_ergo_delta=10)
    result = optimize_weapon(db, "gun", params, objective_axis="recoil")

    assert result["selected_items"] == ["clears"]
    assert result["metrics"]["solve_count"] == 1


@pytest.mark.parametrize("prevent_overswing", [False, True])
@pytest.mark.parametrize("seed", range(4))
def test_every_true_ergo_curve_point_is_optimal_at_its_floor(db, seed, prevent_overswing):
    # Most of these points reuse another floor's build, so this checks the reuse too.
    weapon, mods, slots = setup_random_gun(db, seed)
    builds = []
    for build in product(*slots):
        stats = _compute_stats(weapon, list(build), mods)
        if not (prevent_overswing and stats["overswing"]):
            builds.append((stats["true_ergo_delta"], sum(mods[i].recoil_modifier for i in build)))
    params = OptimizeParams(use_tchebycheff=False, use_true_ergo=True, prevent_overswing=prevent_overswing)

    events = list(explore_weapon_stream(db, "gun", params, steps=40))

    points = {event["phase"]: event["point"] for event in events[:-1]}
    low, high = points["boundary_low"]["true_ergo_delta"], points["boundary_high"]["true_ergo_delta"]
    floors = sorted(low + (high - low) * i / 40 for i in range(1, 40))
    sweep = sorted((e for e in events[:-1] if e["phase"] == "sweep"), key=lambda e: e["bound_value"])
    assert len(sweep) == len(floors)
    for floor, event in zip(floors, sweep):
        assert event["bound_value"] == round(floor, 2)
        assert event["point"]["true_ergo_delta"] >= floor - 1e-7
        recoil = sum(mods[i].recoil_modifier for i in event["point"]["build"]["selected_items"])
        assert recoil == pytest.approx(min(r for ted, r in builds if ted >= floor - 1e-7), abs=1e-9)


def setup_priced_random_gun(db, seed):
    weapon, mods, slots = setup_random_gun(db, seed)
    rng = random.Random(seed + 100)
    # A coarse recoil step makes ties common, so price has something to decide.
    for item in mods.values():
        item.recoil_modifier = rng.choice([-0.04, -0.02, 0])
    for offer in db.query(ItemOffer).filter(ItemOffer.item_id.in_(list(mods))):
        offer.price = offer.price_rub = rng.randrange(1000, 90000)
    db.commit()
    prices = {offer.item_id: offer.price_rub for offer in db.query(ItemOffer)}
    return weapon, mods, slots, prices


@pytest.mark.parametrize("prevent_overswing", [False, True])
@pytest.mark.parametrize("seed", range(6))
def test_builds_on_the_true_ergo_curve_are_the_cheapest_for_their_stats(db, seed, prevent_overswing):
    weapon, mods, slots, prices = setup_priced_random_gun(db, seed)
    builds = []
    for build in product(*slots):
        stats = _compute_stats(weapon, list(build), mods)
        if not (prevent_overswing and stats["overswing"]):
            recoil = sum(mods[i].recoil_modifier for i in build)
            builds.append((stats["true_ergo_delta"], recoil, sum(prices[i] for i in build)))
    params = OptimizeParams(use_tchebycheff=False, use_true_ergo=True, prevent_overswing=prevent_overswing)

    events = list(explore_weapon_stream(db, "gun", params, steps=20))

    data = events[-1]["data"]
    assert data["complete"] and data["points"]
    for point in data["points"]:
        recoil = sum(mods[i].recoil_modifier for i in point["build"]["selected_items"])
        cheapest = min(p for ted, r, p in builds if ted >= point["true_ergo_delta"] - 1e-7 and r <= recoil + 1e-9)
        # The solver stops within 0.01% of the best price.
        assert point["build"]["total_price_rub"] <= cheapest * 1.0002
    repriced = [event for event in events[:-1] if event["phase"] == "reprice"]
    assert repriced
    assert events[-2]["done"] == events[-2]["total"]


def test_a_price_solve_that_runs_out_of_time_keeps_the_sampled_build(db, monkeypatch):
    setup_priced_random_gun(db, 0)
    params = OptimizeParams(use_tchebycheff=False, use_true_ergo=True)
    solve = explore.optimize_weapon

    def without_price_solves(*args, objective_axis=None, **options):
        if objective_axis == "price":
            return {"status": "timeout", "selected_items": []}
        return solve(*args, objective_axis=objective_axis, **options)

    monkeypatch.setattr(explore, "optimize_weapon", without_price_solves)
    events = list(explore_weapon_stream(db, "gun", params, steps=20))

    data = events[-1]["data"]
    sampled = [e["point"] for e in events[:-1] if e["phase"] != "reprice" and e["point"]]
    assert data["status"] == "complete"
    assert data["points"] == explore.frontier_points(sampled, "price", True)


@pytest.mark.parametrize("constraint", [{"prevent_overswing": True}, {"min_true_ergo_delta": 0}])
def test_equal_recoil_goes_to_the_cheaper_parts_without_a_price_cleanup(db, constraint):
    # Explore's recoil/price curve doesn't clean up the price after the solve. The solver's
    # own 1e-6 gap still leaves room for one of the eight pricey parts.
    slots = {("choice", "gun"): ["overswings", "fits"]}
    fields = {
        "gun": {"base_ergonomics": 40, "weight": 3},
        "overswings": {"ergonomics_modifier": 0, "weight": 6, "recoil_modifier": -0.03},
        "fits": {"ergonomics_modifier": 10, "weight": 0.5, "recoil_modifier": -0.02},
    }
    for k in range(8):
        slots[(f"slot{k}", "gun")] = [f"a_pricey{k}", f"b_cheap{k}"]
        fields[f"a_pricey{k}"] = {"ergonomics_modifier": 0, "weight": 0.01, "recoil_modifier": 0}
        fields[f"b_cheap{k}"] = {"ergonomics_modifier": 0, "weight": 0.02, "recoil_modifier": 0}
    setup_graph(db, slots, required=[slot for slot, _ in slots], fields=fields)
    db.query(ItemOffer).filter(ItemOffer.item_id.like("a_pricey%")).update({"price": 90000, "price_rub": 90000})
    db.commit()

    result = optimize_weapon(db, "gun", OptimizeParams(use_tchebycheff=False, **constraint), objective_axis="recoil")

    assert "fits" in result["selected_items"]
    assert result["total_price_rub"] < 2 * 90000


TIED_BUILDS = """
import sys
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from database import Base
from optimizer.solver import OptimizeParams, optimize_weapon
from tests.test_optimizer_ted_fallback import setup_choices

engine = create_engine("sqlite://")
Base.metadata.create_all(engine)
with Session(engine) as db:
    setup_choices(db, [(f"part{k}", k, 0.5 + k / 100, -0.2) for k in range(12)], base_ergo=40)
    result = optimize_weapon(db, "gun", OptimizeParams(min_true_ergo_delta=1.0), objective_axis="recoil")
    print(result["selected_items"])
"""


def test_tied_builds_do_not_depend_on_the_hash_seed():
    backend = Path(__file__).resolve().parents[1]
    runs = [
        subprocess.Popen(
            [sys.executable, "-c", TIED_BUILDS],
            cwd=backend,
            env={**os.environ, "PYTHONHASHSEED": str(seed)},
            stdout=subprocess.PIPE,
            text=True,
        )
        for seed in range(4)
    ]
    outputs = [run.communicate(timeout=60)[0].splitlines()[-1] for run in runs]
    assert outputs[0].startswith("['part")
    assert len(set(outputs)) == 1


def test_weighted_tchebycheff_solve_keeps_its_z_bound_with_the_ladder(db):
    setup_distant_valid_build(db, 0)

    result = optimize_weapon(db, "gun", OptimizeParams(prevent_overswing=True))

    assert result["status"] in ("optimal", "feasible")
    assert result["selected_items"] == ["valid_better"]
