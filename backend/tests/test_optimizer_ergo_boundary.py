"""Exercise TED floor boundaries."""

from types import SimpleNamespace

import numpy as np

from optimizer.milp import ConstraintBuilder, _solve_with_ted_floor
from stats import effective_ergo, true_ergo_delta


def test_equipment_floor_at_float_equal_ergo():
    ids = ["heavy", "light"]
    idx = {i: j for j, i in enumerate(ids)}
    mods = {
        "heavy": SimpleNamespace(ergonomics_modifier=0, weight=2.698),
        "light": SimpleNamespace(ergonomics_modifier=15.5, weight=0.686),
    }
    cb = ConstraintBuilder(3)
    cb.eq({0: 1, 1: 1}, 1)

    def compute(selected):
        ergo = 40.5 + sum(mods[i].ergonomics_modifier for i in selected)
        weight = 2.8 + sum(mods[i].weight for i in selected)
        return {"true_ergo_delta": round(true_ergo_delta(weight, effective_ergo(ergo, 0.05)), 2)}

    result = _solve_with_ted_floor(
        np.array([-2.0, -1.0, 0]),
        cb,
        2,
        ids,
        idx,
        SimpleNamespace(id="weapon"),
        mods,
        {i: [(i + "_slot", "weapon")] for i in ids},
        {i: {"price_rub": 100} for i in ids},
        0.05,
        51,
        min_true_ergo_delta=42.525000000000006,
        solve_stats=SimpleNamespace(
            compute=compute,
            weapon=SimpleNamespace(base_ergonomics=40.5, weight=2.8),
            mods=mods,
            equip_ergo_modifier=0.05,
            item_weights={i: mods[i].weight for i in ids},
        ),
    )

    assert result["status"] == "optimal"
    assert result["selected_items"] == ["light"]
    assert compute(result["selected_items"])["true_ergo_delta"] >= 42.525
