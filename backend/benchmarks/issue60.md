# Issue 60: correctness and solve-time investigation

Every TrueErgo-floor and overswing solve now uses one sound model, so its result is the
true optimum and needs no label. The original investigation, which rejected several other
sound replacements as too slow, follows the current state unchanged.

Issue: <https://github.com/SouthHorizons76/EFTForge/issues/60>.

## Current state

`_solve_with_ted_floor` in `optimizer/milp.py` replaces the tangent-cut loops, the weight
band fallback and the endpoint check. `optimizer/ted_outer.py` holds the model.

1. **A ladder of chords instead of tangents.** Above 3 kg a build needs
   `margin + 100 - 300/W` effective ergo, which is concave in W. Chords between knots lie
   under it, so the model can admit a build that fails, never exclude one that passes.
   The segments are filled in order, with one binary per inner knot. Weight up to the
   first knot needs no variable. The knots are evenly spaced in `W ** -0.5`, over the
   weights an LP proves reachable, and the model refuses to build if they stop short.
2. **An exact check on every result.** A build that fails the real stats either gets a
   knot at its own weight or, if it passes only on a rounding allowance, is excluded by
   itself. No M4 floor at 81 steps needed more than two solves.
3. **No blanket rounding allowance.** Loaded builds are rated on ergo rounded to 0.01 and
   weight rounded to 1 g. Only a value off that grid can round in a build's favor, so only
   those get an allowance. Padding every build cost up to nine solves for one floor.
4. **Whole recoil steps.** With integer coefficients HiGHS stops searching between two
   recoil steps, about half the solve time. It applies only where price cleanup follows.
5. **Reuse in both directions.** An optimum that clears a higher floor is also optimal
   there. If a lower and a higher floor share the same optimal value, so does every floor
   between them. The TrueErgo sweep samples the middle first to make that common.
6. **Fixed order.** Explore under a TED floor or overswing prevention, and every TrueErgo
   solve, sort their candidates and conflicts, so ties don't depend on `PYTHONHASHSEED`.
   Other solves keep their order, inputs and results.

Overswing prevention alone first tries the plain model, since most builds don't overswing.

### Measurements

Price curves, eight workers, `PYTHONHASHSEED=0`, three rounds with rotating order, median
wall time. "Verify all" is the earlier code with the band search on every solve. A middle
point is suboptimal if the band search finds lower recoil at the same floor. M4A1 and
HK 416A5 use M855, AK-74N uses BP, all three with 60+ round magazines, SVDS uses SNB.

| Case | Tangent cuts | Verify all | Ladder | HiGHS MIPs, before / after | Suboptimal, before / after |
| --- | --- | --- | --- | --- | --- |
| M4A1 overswing, 20 steps | 4.01 s | 6.68 s | 3.03 s | 35 / 29 | 0 / 0 of 19 |
| M4A1 TrueErgo, 20 steps | 4.42 s | 14.95 s | 4.98 s | 68 / 39 | 9 / 0 of 19 |
| M4A1 TrueErgo and overswing, 20 steps | 5.23 s | 13.63 s | 4.37 s | 78 / 38 | 13 / 0 of 19 |
| HK 416A5 overswing, 20 steps | 1.69 s | 4.04 s | 1.15 s | 36 / 30 | 0 / 0 of 19 |
| HK 416A5 TrueErgo, 20 steps | 1.14 s | 5.21 s | 1.36 s | 66 / 36 | 12 / 0 of 19 |
| HK 416A5 TrueErgo and overswing, 20 steps | 1.90 s | 5.37 s | 1.40 s | 79 / 37 | 10 / 0 of 19 |
| AK-74N overswing, 20 steps | 10.10 s | 9.92 s | 4.25 s | 54 / 49 | 0 / 0 of 19 |
| AK-74N TrueErgo, 20 steps | 3.97 s | 23.04 s | 5.91 s | 90 / 45 | 18 / 0 of 19 |
| AK-74N TrueErgo and overswing, 20 steps | 14.53 s | 24.79 s, partial in 1 of 3 | 5.27 s | 116 / 43 | 16 / 0 of 19 |
| SVDS overswing, 20 steps | 3.23 s | 3.18 s | 1.82 s | 51 / 46 | 0 / 0 of 19 |
| SVDS TrueErgo, 20 steps | 2.78 s | 13.07 s | 1.86 s | 81 / 35 | 13 / 0 of 19 |
| SVDS TrueErgo and overswing, 20 steps | 4.34 s | 9.89 s | 2.12 s | 105 / 36 | 13 / 0 of 19 |
| M4A1 TrueErgo and overswing, 81 steps | 11.65 s | 30.04 s, partial in 3 of 3 | 10.03 s | 248 / 96 | 52 / 0 of 80 |
| HK 416A5 user case TrueErgo and overswing, 81 steps | 14.44 s | 15.89 s | 3.70 s | 608 / 75 | 11 / 0 of 80 |

The HK 416A5 user case uses M855A1, a 100-round magazine, a required suppressor and Vudu
scope, no Kobra sight shade, and PvE. TrueErgo curves without overswing prevention are
slower than before on three guns (13 to 49%), where the cuts settled for a worse build.

Ladder size, summed CPU over four curves (M4 and SVDS TrueErgo with overswing prevention,
AK and HK TrueErgo), two runs each: 16 segments 71 and 74 s, 24 segments 69 and 69 s,
32 segments 69 and 67 s, 48 segments 74 and 74 s.

Runtime: Python 3.12.10, NumPy 2.5.5, SciPy 1.18.1, Linux, a shared 16-thread machine with
other jobs running. These are local measurements, not timing guarantees.

`tests/test_optimizer_ted_fallback.py` compares floors, overswing prevention, loaded
magazines and whole TrueErgo curves against brute force on small random guns.

Still open: the maximum-ergo end of a TrueErgo curve comes from the anchor sweep, which is
an approximation.

## Reproduction

The existing tangent cuts can exclude valid attachment selections. Validating the
returned build's stats does not establish optimality when those selections have
already been excluded. An exhaustive three-choice fixture reproduced both a worse
result marked optimal and false infeasibility. The initial regression run had
32 failures and two passes.

With M4 `5447a9cd4bdc2dbd208b4567`, M855 `54527a984bdc2d4e668b4567`, full magazines,
at least 60-round capacity and PvP prices, the seed-zero baseline returned recoil
48 at TED floor -5.22 and recoil 49 with overswing prevention. The sound one-hot
prototype returned recoil 47 and 48 respectively across hash seeds 0 through 3.
The database and runtime differ from the issue author's original reproduction.

## Explore measurements

Use eight Explore workers, the same read-only database, persistent subprocesses,
alternating A/B order and the application's unchanged 30-second deadlines. The
baseline includes the earlier optimizer speed improvements in this workspace.

| Formulation | M4 TrueErgo and overswing prevention, 10 steps | 81 steps |
| --- | --- | --- |
| One-hot secants | 2.482 to 6.122 s | 7.133 to 30.036 s, partial |
| Log-coded secants | 2.313 to 30.013 s, partial | Not repeated |
| Global chord and retry shortcut | 2.274 to 6.460 s | 7.212 to 30.029 s, partial |
| Hybrid and rounded-floor bound | 2.380 to 7.561 s | 7.501 to 30.015 s, partial |

The one-hot 10-step result is the median of three measured pairs after one warmup.
Its density result uses one pair. Global and hybrid results use one measured pair
after one warmup. The logarithmic result uses one pair. These are local measurements,
not timing guarantees.

The final hybrid retained seven frontier points at 81 steps; the baseline completed
with 14. Ordinary M4 curves retained exact event output; the three-pair one-hot
comparison measured 0.986 to 0.958 seconds. AK-101 overswing curves changed little.
Changing candidate ordering alone would not repair the invalid feasible region.
The sampling method, point density, game formulas and solver options were preserved.

Across the recorded runs, 2,881 returned-build audits passed shared stats and active
constraint checks. This establishes build validity, not global optimality. The
small exhaustive regression oracle and outer-bound proof address the latter for
the existing linear objectives, within the solver's existing numerical tolerances.

Runtime: Python 3.12.10, NumPy 2.5.3, SciPy 1.18.1, SQLAlchemy 2.0.52, Windows 11.
The unchanged database SHA-256 is
`b26887567322e6ba260b7828cd23fe8e6cdb809b73f2e7fd0b9dddb643523ca9`.
See [the aggregate evidence](results/issue60_summary.json) for source hashes,
repetition counts, status, frontier yield and individual measurements. Temporary
directory names in that JSON identify the original measurement stages.
[The compressed raw evidence](results/issue60_raw_evidence.zip) retains the paired
measurement streams, full curve events, per-build audits, harness and baseline
Python sources. Its SHA-256 is recorded in the aggregate evidence.

## Reviewable correction

[issue60_secant.patch](proposals/issue60_secant.patch) contains the final tested
hybrid prototype and its regressions. It applies on top of the earlier speed
changes currently in the workspace. The patch is archived for review and is not
part of the active Python implementation.
The patch passes `git apply --check`. After restoring the active optimizer,
23 setup, sparse-matrix, cache and termination regressions passed; the restored
optimizer files match the prior speed-work snapshot byte for byte.

For modeled margin m, optimistic effective ergonomics S and weight W, the exact
uncapped boundary above 3 kg is f(W) = 100 + m - 300/W. This function is concave.
Its secants lie below the boundary over their intervals. Selecting the minimum
segment line through a binary disjunction therefore retains every feasible build.
A global endpoint chord strengthens the continuous relaxation. Positive floors
also require W <= 300/m because effective ergonomics caps at 100.

The patch uses conservative factory and ammo-rounding allowances, the existing
exact stats oracle, displayed-TED floor checks and strict overswing checks.
Rejected selections receive sound adaptive disjunctions or exact no-good rows.
Local price cleanup fills auxiliary assignments and repeats the exact aiming
check. The final hybrid avoids the initial grid for positive margins and rounds
the model floor outward to the next eligible displayed hundredth.

The full backend suite passed with the prototype: 424 passed and three skipped
in 77.65 seconds. Black and flake8 passed. Preservation regressions enumerate
768 attachment selections and confirm that valid selections survive every learned
cut. Tests also cover equipment scale zero, ammo and UBGL weights, factory overrides,
the 100-point cap, half-cent TED boundaries, incomplete solve status, auxiliary
integrality and local price cleanup. No frontend checks were performed.

The existing TrueErgo objective anchor sweep remains an approximation. This patch
does not establish a new global nonlinear TrueErgo objective optimum. Further
speed work would need independent measurements. Sharing request-local secant
geometry between tiers is mathematically possible with matching affine inputs,
adequate weight-domain coverage and freshly computed row bounds, but its speed
benefit has not been demonstrated.

## Reproduce a curve comparison

Apply the archived patch to a separate candidate checkout that already contains
the earlier speed changes. Run the existing curve benchmark against the active
baseline and that candidate, with the same frozen item database:

```powershell
$env:EFTFORGE_EXPLORE_WORKERS = '8'
backend\venv\Scripts\python.exe backend\benchmarks\explore_ab.py `
  --baseline C:\path\to\baseline\backend `
  --candidate C:\path\to\candidate\backend `
  --database backend\tarkov.db `
  --cases-json backend\benchmarks\issue60_cases.json `
  --warmups 1 --runs 3 --output C:\path\to\new-results
```

Keep the default budget. Run `tests/test_optimizer_ted_outer.py` in the candidate
for the database-independent exhaustive regressions.
