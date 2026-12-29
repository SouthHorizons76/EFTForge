"""Exact-stat checks and a sound piecewise-linear model of the TED floor and overswing limit.

A build clears a TED margin m when its effective ergo E reaches m + 100 - 300 / W
above 3 kg (just m at or below it). That boundary is concave in the weight W, so a
chord between two weights sits under it on that interval. The ladder below strings
chords between knots and covers every reachable weight, so it can only admit extra
builds, never exclude a valid one; the exact check here then rejects the extras.
"""

import math
from itertools import pairwise

from stats import SWAY_START_KG

TED_FLOOR_EPSILON = 1e-7
_WEIGHT_RECIPROCAL = 100.0 * SWAY_START_KG
# A finer ladder needs fewer re-solves, a coarser one is a smaller model. 32 took the
# least CPU on M4A1, HK 416A5, AK-74N and SVDS (16 to 48 tried, benchmarks/issue60.md).
LADDER_SEGMENTS = 32
# Never build a segment too narrow for the solver's tolerances: stretch the last one
# past the heaviest build instead, and don't split closer than this to a knot.
MIN_LADDER_SPAN_KG = 1e-2
MIN_KNOT_GAP_KG = 1e-4


def _rounding_gain(value, step):
    """The most that rounding a sum to a multiple of step can move it because of this value."""
    steps = value / step
    return 0.0 if abs(steps - round(steps)) < 1e-6 else step / 2


class TedOuterConstraint:
    """Optimistic affine ergo/weight model of a request plus its exact acceptance check."""

    def __init__(self, solve_stats, idx, min_true_ergo_delta=None, prevent_overswing=False):
        self.solve_stats = solve_stats
        self.idx = idx
        self.min_true_ergo_delta = min_true_ergo_delta
        self.prevent_overswing = prevent_overswing
        self.margin = None
        self.knots = []
        if min_true_ergo_delta is not None:
            if not math.isfinite(min_true_ergo_delta):
                raise ValueError("TrueErgo floor must be finite")
            # Permit every unrounded value whose exported two-decimal TED can pass.
            rounded_floor = min_true_ergo_delta
            if abs(rounded_floor) <= 101.0:
                rounded_floor = math.ceil((rounded_floor - TED_FLOOR_EPSILON) * 100.0 - 1e-8) / 100.0
            self.margin = rounded_floor - 0.005 - TED_FLOOR_EPSILON
        if prevent_overswing:
            self.margin = max(0.0, self.margin) if self.margin is not None else 0.0
        self._prepare_affine_stats()

    def _prepare_affine_stats(self):
        weapon, mods = self.solve_stats.weapon, self.solve_stats.mods
        scale = 1.0 + self.solve_stats.equip_ergo_modifier
        if not math.isfinite(scale) or scale < 0:
            raise ValueError("Equipment ergonomics scale must be finite and nonnegative")
        base_ergo = getattr(weapon, "base_ergonomics", None) or 0.0
        base_weight = getattr(weapon, "weight", None) or 0.0
        self.ergo_constant = base_ergo
        self.weight_constant = base_weight
        self.ergo_coefficients = {self.idx[i]: getattr(mods[i], "ergonomics_modifier", None) or 0.0 for i in self.idx}
        self.weight_coefficients = {self.idx[i]: self.solve_stats.item_weights[i] for i in self.idx}

        factory_ids = set(filter(None, (getattr(weapon, "factory_attachment_ids", None) or "").split(",")))
        if factory_ids and factory_ids <= self.idx.keys():
            factory_ergo = getattr(weapon, "factory_ergonomics", None) or base_ergo
            factory_weight = getattr(weapon, "factory_weight", None) or base_weight
            factory_ergo_sum = math.fsum(getattr(mods[i], "ergonomics_modifier", None) or 0.0 for i in factory_ids)
            factory_weight_sum = math.fsum(getattr(mods[i], "weight", None) or 0.0 for i in factory_ids)
            # Overestimate ergo and underestimate weight for either preset state.
            self.ergo_constant += max(0.0, factory_ergo - base_ergo - factory_ergo_sum)
            self.weight_constant += min(0.0, factory_weight - base_weight - factory_weight_sum)

        ammo = getattr(self.solve_stats, "ammo", None)
        grenade = getattr(self.solve_stats, "ubgl_grenade", None)
        has_ammo = ammo is not None and getattr(ammo, "is_ammo", False)
        has_grenade = (
            grenade is not None
            and getattr(grenade, "is_ammo", False)
            and bool(getattr(grenade, "caliber", None))
            and bool(getattr(grenade, "weight", None))
        )
        grenade_items = {
            i
            for i in self.idx
            if has_grenade
            and getattr(mods[i], "caliber", None) == grenade.caliber
            and not getattr(mods[i], "is_ammo", False)
        }
        if has_ammo or grenade_items:
            # Loaded builds are rated on ergo rounded to 0.01 and weight rounded to 1 g,
            # again after each magazine. Only a value off that grid can round in a build's
            # favor, so give just those half a step. Padding every build would admit ones
            # up to 0.04 TED short, and each of those costs a whole extra solve.
            self.ergo_constant += _rounding_gain(self.ergo_constant, 0.01)
            self.weight_constant -= _rounding_gain(self.weight_constant, 0.001)
            for i, column in self.idx.items():
                self.ergo_coefficients[column] += _rounding_gain(self.ergo_coefficients[column], 0.01)
                loads = [getattr(mods[i], "weight", None) or 0.0]
                if has_ammo and getattr(mods[i], "magazine_capacity", None):
                    loads.append((ammo.weight or 0.0) * mods[i].magazine_capacity)
                if i in grenade_items:
                    loads.append(grenade.weight)
                self.weight_coefficients[column] -= math.fsum(_rounding_gain(load, 0.001) for load in loads)

        self.ergo_constant *= scale
        self.ergo_coefficients = {column: scale * coefficient for column, coefficient in self.ergo_coefficients.items()}
        values = [
            self.ergo_constant,
            self.weight_constant,
            *self.ergo_coefficients.values(),
            *self.weight_coefficients.values(),
        ]
        if not all(math.isfinite(value) for value in values):
            raise ValueError("Aiming constraint coefficients must be finite")
        self.weight_upper_bound = self.weight_constant + math.fsum(
            max(0.0, value) for value in self.weight_coefficients.values()
        )
        if not math.isfinite(self.weight_upper_bound):
            raise ValueError("Aiming constraint weight bound must be finite")
        if self.margin is not None and self.margin > 0:
            self.weight_upper_bound = min(self.weight_upper_bound, _WEIGHT_RECIPROCAL / self.margin)

    def accepts_stats(self, stats):
        if self.prevent_overswing and stats["overswing"]:
            return False
        return (
            self.min_true_ergo_delta is None or stats["true_ergo_delta"] >= self.min_true_ergo_delta - TED_FLOOR_EPSILON
        )

    def point(self, selected):
        """Optimistic (ergo, weight) of a selection under the affine model."""
        columns = [self.idx[i] for i in selected]
        ergo = self.ergo_constant + math.fsum(self.ergo_coefficients[column] for column in columns)
        weight = self.weight_constant + math.fsum(self.weight_coefficients[column] for column in columns)
        return ergo, weight

    def required_ergo(self, weight):
        if weight <= SWAY_START_KG:
            return self.margin
        return self.margin + 100.0 - _WEIGHT_RECIPROCAL / weight

    def start_ladder(self, lower, upper, ergo_upper):
        """Place the knots over the weights a build can actually reach.

        lower, upper and ergo_upper are proven bounds (LP relaxations) on the weight
        and effective ergo of every build. Equal steps of W ** -0.5 give every chord
        the same worst-case gap to the boundary, 300 * step ** 2 TED points.
        """
        room = 100.0 + self.margin - min(ergo_upper, 100.0)
        if room > 0:
            # No build clears the margin above 300 / (100 + margin - its best reachable ergo).
            upper = min(upper, _WEIGHT_RECIPROCAL / room)
        upper += 1e-6 * max(1.0, abs(upper))
        self.weight_upper_bound = min(self.weight_upper_bound, upper)
        first = max(SWAY_START_KG, lower - 1e-6 * max(1.0, abs(lower))) if math.isfinite(lower) else SWAY_START_KG
        last = max(self.weight_upper_bound, first + MIN_LADDER_SPAN_KG)
        start, step = first**-0.5, (last**-0.5 - first**-0.5) / LADDER_SEGMENTS
        self.knots = [first, *((start + k * step) ** -2 for k in range(1, LADDER_SEGMENTS)), last]

    def add_knot(self, weight):
        """Make the ladder exact at this weight. False if it already (nearly) is."""
        inside = self.knots[0] < weight < self.knots[-1]
        if not inside or min(abs(weight - knot) for knot in self.knots) < MIN_KNOT_GAP_KG:
            return False
        self.knots = sorted([*self.knots, weight])
        return True

    def add_ladder(self, cb):
        """Append ergo >= boundary(weight) as an incremental piecewise-linear model.

        fill[k] in [0, 1] is how much of segment k the build's weight uses. Later
        segments cost less ergo per kilogram, so a binary per inner knot keeps a segment
        empty until the one before it is full. Weight up to the first knot is free and
        needs no column: the weight row is an inequality.
        """
        if self.knots[-1] < self.weight_upper_bound:
            # A ladder that stops short would silently cap the weight.
            raise AssertionError("TED ladder does not cover every reachable weight")
        if self.margin > 100.0:
            cb.ge({}, 1.0)
            return
        weight_row = {column: -value for column, value in self.weight_coefficients.items()}
        ergo_row = dict(self.ergo_coefficients)
        fills = []
        for a, b in pairwise(self.knots):
            fill = cb.add_column()
            fills.append(fill)
            weight_row[fill] = b - a
            ergo_row[fill] = self.required_ergo(a) - self.required_ergo(b)
        cb.ge(weight_row, self.weight_constant - self.knots[0])
        cb.ge(ergo_row, self.required_ergo(self.knots[0]) - self.ergo_constant)
        for below, above in pairwise(fills):
            full = cb.add_column(integer=True)
            cb.ge({below: 1, full: -1}, 0)
            cb.ge({full: 1, above: -1}, 0)
