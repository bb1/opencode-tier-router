# Burst pacing: weekly landing, bounded by absorption — design

Status: architect design, 2026-12-21. Answers the "Critical" review finding on the capacity redesign (the catch-up boost can advertise up to 15 slots to a provider that cannot absorb them; the weekly final-burst release can empty the budget hours before the reset). **Part A (weekly) is decided and ready to plan and build.** Part B (5-hour) is set aside for a separate owner decision. The owner questions in the last section do not block Part A: each one has a safe default that Part A already uses.

Supersedes, once built: the slot formula of `docs/superpowers/specs/2026-12-21-capacity-redesign-design.md` §1 and the weekly half of §3 (the 3-hour release), and Open Decision 1 of `docs/superpowers/plans/2026-12-21-capacity-redesign.md`. Amends the weekly `conserve` rule of `docs/superpowers/specs/2026-12-16-budget-pacing-design.md` (final-day band taper, §A5).

> **Amended 2026-12-21 (capacity scaling, architect; Part A is built at `ca52ffe`):** the owner confirmed "Bigger subscription → more parallel cloud slots, adapting from measured burn." `docs/superpowers/specs/2026-12-21-capacity-scaling-design.md` will supersede the following once built:
> - **Superseded:** §A2–§A3 (slots = the weekly landing *demand*), the `ROOM_PER_SLOT` absorption term, `WEEKLY_HORIZON_H`, and the seeded-only Q. Slots become `min(5-hour capacity C5, weekly allowance to the conserve line A_W)`, gated by the pace mode. Q and Q5 are measured from the consumption DB (the calibration store: readings plus subagent busy intervals) and cached off the routing path.
> - **Kept:** §A4 (Claude L = 80 — time-dependent since 2026-12-21: it releases to 100% in the weekly window's last 3 hours, owner ruling, landed at `1f04dd2`; see the capacity-scaling spec), §A5 (the final-day band taper, now the line the allowance aims at) and §A6 (the guards).
> - **Folded in:** Part B items B1–B5.
> - **Correction:** "Calibrating Q" and the production acceptance check below reference the consumption DB, which was never built. That DB is now redesigned as the calibration store and is to be built (capacity-scaling spec Part 1; its reader's `--landing` provides the acceptance check).

## Owner direction (2026-12-21, verbatim)

- "Don't burst more than the window can cover. At least not to an extreme."
- "Try to exhaust the limit just on time or +-30m."
- Asked whether ±30m meant the weekly reset, the 5-hour reset, or both: **"Both."**
- Scope correction: **"But focus on the weekly."** The weekly landing is the core of the design. The 5-hour window is secondary, and its machinery (`fiveHourCapFor`, `fiveHourBuffer`, the 5-hour `room` term) stays as it is unless the weekly rework forces a change. Anything 5-hour-specific is split out (Part B).

## Intent

Each provider's weekly budget should be consumed so that it **runs out right around the weekly reset**: not blasted early, which leaves the lane idle and, for Claude, the architect without a model, and not left unspent. Advertised concurrency should **never exceed what the provider can actually take before the reset**.

## The modeling question: concurrency vs rate

Slots are **concurrency** (how many cloud subagents run at once). "Exhaust at the reset" is a **rate** goal. Turning a rate into a concurrency needs a conversion factor:

> **Q(p)** — the weekly percentage points one busy cloud subagent on provider *p* consumes per hour.

No other honest translation exists. The current design hides it in four unrelated constants (`ROOM_PER_SLOT`, `DEFICIT_PER_SLOT`, `URGENCY_PER_SLOT_H`, `CATCHUP_WINDOW_H`), which is why its slot counts can drift far from what a window absorbs. This design makes the factor explicit, keeps it as **one tunable number per provider**, and wraps it in feedback so a wrong value cannot ruin the landing:

- **Feed-forward:** the slots needed to burn the remaining budget at the rate that lands on time = needed rate ÷ Q.
- **Feedback:** the needed rate is recomputed at every recheck from the *actual* used %, over a horizon that shrinks as the reset nears. If Q is off by a factor of 2, the provider runs a few points behind or ahead of the curve. Near the reset the horizon shrinks to 30 minutes, so the needed rate becomes "the rest ÷ the time left" and the error collapses (§A10).
- **Absorption** then falls out of the same equation. The needed rate can never exceed the remaining budget ÷ the time left (with a 30-minute floor), so the advertised slots can never ask for more than the remaining budget can fund. The 5-hour room term caps it further.

## Goals

1. **Weekly landing.** Each provider's weekly window is consumed along a landing curve that ends at its limit at the reset. The tolerance is the owner's ±30m (§A10 states what this means).
2. **Bounded by absorption.** A provider's slots never exceed (a) what its remaining weekly budget can fund before the reset, or (b) what its 5-hour room admits (the unchanged 5-hour term). Overshoot is limited to integer rounding: at most +1 slot per provider.
3. **Smooth, no cliffs.** No step changes at fixed hour marks (the old 24h boost start and 3h release). Slots move with the deficit and the time left.
4. **Fewer, meaningful constants.** Four tuning constants are replaced by one physical one, Q(p), which can be measured from history.
5. **The orchestrator signal stays one number.** `cloudSlotsTotal` = Σ per-provider slots, capped at 15. The per-provider numbers still appear in the PACE block.

## Non-goals

- No change to routing authority. `choose()` stays the only placer; slots stay advisory. Approach D (enforcement) stays a follow-up.
- No change to the 5-hour caps (`fiveHourCapFor`: openai 100, everyone else 80), the 5-hour buffer gate, or its last-15-minute release.
- No change to the weekly ramp (0→80% over days 1–6, 80→100% across the final day): it stays the owner's 2026-12-16 decision.
- No artificial consumption. "Burst" still means accelerating work that is already authorised.
- No working-hours model in v1 (see owner question Q1).

## Part A — Weekly landing (build now)

All of Part A lives in `src/pacing.ts`, which stays pure. No changes to `policy.ts`, `board.ts`, `types.ts`, `wiring.ts`, or the PACE text format.

### A1. The landing curve

`weeklyTargetAt(w, τ)` is the existing weekly ramp, factored out of `weeklyPace` so it can be evaluated at any instant τ, not only "now". `weeklyPace` keeps calling it for `targetPct` (pure refactor, same numbers):

```
left = w.resetsAt − τ
left ≤ 0         → 100                                      (at or past the reset)
left < 24h       → 80 + 20 × (24h − left) / 24h             (final day)
otherwise        → 80 × min(1, elapsedDays(τ) / 6)          (days 1–6; elapsed from resetsAt − (w.lengthMs ?? WEEK))
```

The landing curve for slot pacing is that ramp capped at the provider's **landing limit** L(p):

```
S_p(τ) = min(L(p), weeklyTargetAt(w, τ))
L(p)   = 80 for claude-agent (the architect reserve, §A4), 100 for every other provider
```

### A2. The needed rate

```
hoursLeft = (w.resetsAt − now) / 1h
h         = clamp(hoursLeft, LANDING_TOLERANCE_H, WEEKLY_HORIZON_H)      // 0.5 .. 5
need(p)   = max(0, S_p(now + h) − usedW) / h                              // weekly %-points per hour
```

In words: the rate that puts the provider back on its landing curve *h* hours from now.

- **Mid-week** (h = 5): the ramp's slope (≈0.56 pts/h), plus any deficit spread over 5 hours. A provider ahead of the curve needs 0.
- **Last 5 hours** (h = hoursLeft): `now + h` is the reset, so `S = L` and **need = (L − used) / hoursLeft**: spread exactly what is left over exactly the time left. This is "exhaust just on time".
- **Last 30 minutes** (h = 0.5): the horizon stops shrinking. The controller does not try to cram the remainder into the final seconds, which would turn into an extreme burst. Anything still left is inside the tolerance.

Why a 5-hour horizon and not 24 hours: real demand is intermittent (nights, gaps between waves). Under a duty cycle, a P-like tracker settles behind the curve by about (rate needed while active − slope) × h. At a ⅓ duty cycle that is ~5 points with h = 5, but ~27 points with h = 24, which would end in a final-day underspend. Five hours also matches the providers' natural absorption period (one 5-hour window): a deficit is closed within about one window, never "now".

### A3. Slots: demand, bounded by absorption

```
slotsFor(p, id, now, opts):
  if p.status ≠ "paced"                       → 0
  if id = opts.overflow.provider              → 0          // paid overflow is never a consumption target (owner, 2026-12-16)
  if p.contradiction ≠ undefined              → 1          // never accelerate an unverified recovery (budget-pacing rule; today the boost ignores it)

  absorb = ceil( max(0, fiveHourCapFor(id) − used5h) / ROOM_PER_SLOT )    // the existing 5-hour room term, 5-hour half only
  weekly = the paced "weekly" window
  if weekly is missing                        → clamp(absorb, 1, MAX_SLOTS)          // today's behaviour for a 5h-only provider
  if weekly.resetsAt ≤ now                    → 1          // expired weekly reading: never accelerate on it

  demand = ceil( need(p) / Q(id) )
  return clamp( min(demand, absorb), 1, MAX_SLOTS )
```

Properties (each one pinned by a test):

- **I1 (5-hour absorption):** slots ≤ max(1, absorb). The 5-hour room term (13 points per slot, against the per-provider cap) is unchanged in meaning; it moves from being the floor of the old formula to being its ceiling.
- **I2 (weekly absorption):** demand ≤ ceil((L − usedW) / (Q × 0.5h)). Never more slots than the remaining weekly budget can fund, even in the final half hour.
- **I3 (no cliffs):** apart from integer rounding, slots are continuous in time and non-decreasing in the deficit. No hour mark changes them.
- **I4 (floor):** a paced provider (not overflow) always gets ≥ 1, so the total never goes to 0 while any provider is paced. Sub-one-slot throttling is the job of the CONSERVE mode (§A5), exactly as "CONSERVE never means stop" requires.

What changes about the room term: the old `room = min(room5h, roomW)` also divided the *weekly* room by 13, in the wrong unit (points per slot instead of points per slot-hour). It capped a legitimately behind provider at ceil(roomW/13) in the final hours and over-granted early in the week. The weekly room is now handled by I2 in the right unit, so `roomW` leaves the room term. Its 5-hour half is untouched. This is the one point where the weekly rework touches the 5-hour term, and it only removes the weekly half.

### A4. Claude's reserve is part of the landing limit

The owner rule "Claude weekly 80–100% is architect-only" (capacity spec Goal 3) is enforced through config ceilings: every non-architect Claude entry has a ceiling of 80 or less (principal and orchestrator opus 80, senior sonnet 70). Only the architect's `opus#xhigh` (ceiling 100) can land on Claude above 80%. The capacity spec §1 already says "Weekly target: Claude 80% for non-architect entries", but the code used 100 − usedW for everyone.

Consequence today: on Claude's final day, and above all inside the 3-hour "release", the slot formula advertises Claude slots that no general tier can be placed on. The orchestrator dispatches against the inflated total and the router lands the surplus on openai, pushing openai ahead of *its* curve. That is exactly the over-dispatch the owner wants bounded.

Design: Claude's general slots pace to **L = 80**. With the ramp capped at 80, Claude's general work reaches 80% by the end of day 6. On the final day it gets only catch-up (if behind) and the floor of 1. The 80→100 reserve is consumed by architect demand, which does not need dispatch volume. Whether the reserve should become spendable by every tier near the reset is owner question **Q2**. If the owner approves a real release, `L(claude-agent)` becomes 100 inside that window and the release goes into eligibility (`policy.ts`), as the 5-hour buffer's 15-minute release does.

### A5. The final-day conserve band tapers to zero (`weeklyPace`)

Today the weekly `conserve` mode fires at more than 5 points ahead of the target, on every day. Slots cannot go below 1, so when a single subagent out-burns the curve, which is the normal state on an on-track final day (the ramp needs only ~0.83 pts/h), the mode is the only throttle. With a constant +5 band, a provider rides 5 points above the ramp and hits 100% when the ramp reaches 95, **about 6 hours before the reset**. That is the "blasting early" failure in a quieter form.

Change: on the final day the band shrinks linearly with the time left:

```
band = 5 × min(1, hoursLeft / 24)          // 5 mid-week (unchanged), 2.5 at 12h left, 0 at the reset
mode = used > target + band ? "conserve" : "normal"   // the final-day "burst" rule is unchanged
```

target + band = 100 − 15 × hoursLeft/24 on the final day, so the conserve line now **meets 100% exactly at the reset**. A provider riding the line runs out at the reset, not 6 hours early. Mid-week behaviour is unchanged (at hoursLeft ≥ 24 the band is 5).

### A6. What is removed

- `CATCHUP_WINDOW_H`, `WEEKLY_RELEASE_H`, `DEFICIT_PER_SLOT`, `URGENCY_PER_SLOT_H` and the boost branch of `slotsFor`. The urgency term added slots for nearness to the reset alone, whatever was left to spend. The 3-hour step jumped the target to 100 at a fixed mark and released a reserve that eligibility never released.
- The weekly half of the `room` term (§A3).

The 3-hour release's *intent*, "near the reset, saved headroom is worthless, so spend it", is now continuous: inside the last 5 hours the needed rate is the remainder ÷ the time left. Its *reserve-release* half was only ever phantom slots and moves to owner question Q2.

### A7. Constants

| Constant | Value | Meaning / how to tune |
|---|---|---|
| `Q(p)` (`WEEKLY_PCT_PER_SLOT_H`, per provider, default `DEFAULT_PCT_PER_SLOT_H`) | **3** for every provider (seed) | Weekly %-points one busy subagent burns per hour. **Calibrate** (see "Calibrating Q"). Rule: a provider that keeps running out early → raise Q; one that keeps finishing with budget left → lower Q. |
| `WEEKLY_HORIZON_H` | 5 | How fast a deficit is closed. Shorter = keeps closer to the curve under intermittent demand, burstier catch-up. |
| `LANDING_TOLERANCE_H` | 0.5 | Horizon floor = the owner's ±30m. Caps the end-of-window burst (I2). |
| `WEEKLY_LANDING_PCT` (L, per provider) | claude-agent 80, others 100 | Mirrors the architect reserve (§A4). Changes only with the owner's answer to Q2. |
| `CONSERVE_BAND_PCT` | 5 (tapering on the final day) | The existing +5; taper per §A5. |
| `ROOM_PER_SLOT` | 13 (unchanged) | Now applied to the 5-hour room only. Part B may replace it. |
| `MAX_SLOTS` | 15 (unchanged) | Per-provider clamp and total cap. In practice the 5-hour term limits a provider to 8 (openai) or 7 (others). |

### A8. Worked examples, old vs new (Q = 3)

| Case | Old | New | Why |
|---|---|---|---|
| claude 5h 80%, weekly 52% @5d | 1 | 1 | 5h room 0 → absorb 0 → floor |
| claude 5h 33%, weekly 62% @2d (on the curve) | 3 | 1 | need = (69.4 − 62)/5 = 1.49 → ceil(0.50) = 1 |
| empty openai at week start | 8 | 1 | need = ramp slope 0.56 → 1 |
| openai 5h 40%, weekly 70% @6h (behind 29) | 15 | 2 | need = (99.2 − 70)/5 = 5.8 → 2; absorb 5 |
| claude, same state | 15 | 1 | L = 80: need = (80 − 70)/5 = 2 → 1 |
| openai 5h 40%, weekly 60% @2h | 15 | **5** | need = 40/2 = 20 → 7; **absorb = ceil(60/13) = 5** |
| openai 5h 10%, weekly 98% @2h | 8 | 1 | need = 2/2 = 1 → 1. Only 2 points are left |
| openai 5h 10%, weekly 97% @20min | 8 | 2 | h floored at 0.5: need = 6 → 2 (3 without the floor) |
| openai 5h 10%, weekly 70% at 24h05m vs 23h55m | 3 vs 7 | 1 vs 1 | old: the boost switched on at the 24h mark (a cliff); new: continuous |
| openai 5h 10%, weekly 85% at 3h05m vs 2h55m | 12 vs 12 | 2 vs 2 | the old 3h release step (target → 100) is gone |
| contradicted provider, final hours, behind | up to 15 | 1 | unverified recovery never accelerates |

Expect smaller numbers mid-week, typically 1–2 per provider instead of 3–8. Slots now track what the landing needs and rise automatically when a provider falls behind (for example after idle hours). See owner question Q5.

### A9. Orchestrator signal coherence

`cloudSlotsTotal = min(15, Σ slots)` is unchanged, and so are the protocol text (`wiring.ts`) and the PACE format. The total stays meaningful, and becomes more so: every term is now bounded by that provider's own absorption, Claude's term no longer carries phantom reserve slots, and the per-provider maximum (7 or 8) means claude + openai can reach the 15 cap but never pass it in practice.

A **known limitation** stays: the router places each subagent by headroom, not by which provider needs the work. The total tracks Σ demand, but per-provider landing is only approximate (for example, openai with more raw headroom can absorb work while Claude, behind its own earlier reset, waits). Only pace-aware placement or Approach D fixes this (owner question Q3).

### A10. Landing precision: what ±30m means here and where it holds

Interpretation (owner question Q4 confirms it): **aim at the reset.** "−30m" means the weekly budget should not run out more than 30 minutes before the reset. "+30m" means that at the reset, no more than about 30 minutes' worth of the final pace may be left unspent. Exhausting *after* the reset is meaningless, because the budget renews.

- **Multi-slot regime** (behind enough that demand ≥ 2): need = rest ÷ time left. Consumption is proportional to the remainder, so the window approaches its limit at the reset and cannot run out early. If Q is overstated twofold (each slot burns half as much as assumed), about 1–2 points are left at the reset, roughly 30 minutes of the final pace.
- **Single-slot regime** (on or ahead of the curve; the usual final-day state): the CONSERVE line (§A5) governs, in a bang-bang pattern. The landing error is about **one recheck's burn on one slot ÷ 0.625 pts/h**. For example, 0.5 pts per wave → ~50 min early, and 1.5 pts per wave (Q 3, 30-minute waves) → ~2.4 h early. This is far better than today (5+ hours early through the +5 band, plus the 3-hour cliff), but it is **not** ±30m when waves are long. Getting tighter here needs a back-loaded final-hours rule, which trades early-landing risk for underspend risk if work stops. That is the owner's call: Q4.
- **No demand at the reset:** if no cloud work runs in the hours before the reset (for example a 03:00 reset with nothing running at night), no slot formula can land on time. See Q1.

### A11. Failure modes

| Failure | Behaviour |
|---|---|
| Q badly wrong | Landing degrades gracefully (§A10). The calibration rule fixes it. Slots stay inside I1 and I2 whatever Q is. |
| Stale, expired or unknown weekly reading | unknown or stale → 0 (unchanged). A weekly window whose reset has already passed → 1. Never accelerates. |
| Quota error contradicts the reading | `contradiction` → 1 (new guard; the old boost ignored it). |
| Overflow provider reports windows | 0. Paid overflow is never a pacing target. |
| 5-hour window full | `fiveHourBuffer` still blocks placement. absorb = 0 → floor 1 (unchanged phantom; Part B3). |

## Part B — 5-hour items set aside (owner to decide; not in Part A)

The owner said ±30m applies to "both" windows, then said to focus on the weekly. These items are 5-hour-specific. None of them is needed for Part A to be correct.

- **B1. 5-hour landing at reset ±30m.** The same model with a 5-hour factor Q5(p) (5-hour %-points per slot-hour): `demand5 = ceil((cap5 − used5) / (Q5 × max(T5, 0.5h)))`, where T5 is the time to the 5-hour reset and cap5 = `fiveHourCapFor` (100 inside the last 15 minutes). It would replace `ROOM_PER_SLOT`. It needs Q5 calibration, so it is best deferred until Q (weekly) is calibrated. The method is the same.
- **B2. `ROOM_PER_SLOT = 13` is plan-agnostic.** It grants 7–8 slots on an empty 5-hour window whatever the plan size. On the owner's current plans (Claude ~20-euro tier, ChatGPT Plus), a handful of concurrent opus sessions likely fills 80% of a 5-hour window in well under an hour. The 5-hour gate catches it, but the advertised absorption is overstated. B1 fixes this.
- **B3. A 5-hour-blocked provider still gets 1 slot.** With room5h = 0, `fiveHourBuffer` refuses placement, but the floor adds a phantom 1 to the total. Small fix: slots = 0 while `fiveHourBuffer` blocks the provider. Keep the floor otherwise.
- **B4. Latent bug in `fiveHourPace`'s projection.** `st.prev.usedPct` is the provider's *fullest-window* reading (`board.ts`: `prev.value.usedPct` = the source's top window). It is compared with the 5-hour window's current %. Whenever the weekly is fuller than the 5-hour window, the "delta" is negative and the exhaustion projection is silently off. When the 5-hour window *is* the fullest window it works by accident. The fix needs a per-window `prev` (a board and types change). It is a correctness fix worth scheduling even if B1 is deferred.
- **B5. Feasibility of a late weekly catch-up.** The 5-hour cap limits how fast weekly points can be spent. A weekly deficit discovered late may be unrecoverable within the remaining 5-hour windows. Planning the landing backwards from 5-hour throughput needs the 5-hour→weekly conversion ratio, which is measurable the same way as Q. Defer with B1.

Recommendation: defer B1, B2 and B5 as one item (after Q calibration). Take B4 as a small standalone bug fix. B3 is optional and cheap.

## Test plan (`test/pacing.test.ts`; numbers at Q = 3)

**Existing tests that change:**

- "a healthy claude gets 3" → **1**. Rename: "an on-curve claude mid-week gets what the curve needs (1)".
- "a behind-schedule provider near the weekly reset approaches the cap" → replace with exact values: openai 5h 40, weekly 70 @6h → **2**; claude in the same state → **1** (reserve).
- "an empty provider gets a base (7 buffered, 8 for openai)" → **1** for both (week start: the curve needs only the slope). Keep the blocked → 0 assertion.
- "the final-burst release drives a behind provider to the cap" → **delete**. Replace with the absorption test below.
- "cloudSlotsTotal sums…" → claude (5h 33, weekly 62 @2d) **1** + openai (5h 10, weekly 10 @5d) **2** = **3**.
- "final day with remaining capacity is burst" (12h left, target 90): the band is now 2.5, so 95 → **conserve**; 92 → **burst**; 96 → conserve; 100 → not burst.
- Unchanged and must still pass: "tight 5-hour gets 1", the 5-hour mode tests, the projection test, "mode flips to conserve more than 5 points ahead" (at 24h left the band is still 5), the contradiction / unknown / text tests.

**New tests:**

1. *Absorption cap (I1):* openai 5h 40, weekly 60 @2h → **5** (demand 7, absorb 5; old 15). claude 5h 75, weekly 60 @2h → **1** (absorb ceil(5/13)).
2. *Weekly room bounds demand (I2):* openai 5h 10, weekly 98 @2h → **1**.
3. *Horizon floor:* openai 5h 10, weekly 97 @20min → **2**.
4. *No cliff (I3):* openai 5h 10, weekly 85: equal slots at 3h05m and 2h55m (**2** and **2**). openai 5h 10, weekly 70: equal slots at 24h05m and 23h55m (**1** and **1**; the old formula gave 3 and 7).
5. *Claude reserve (§A4):* claude 5h 10, weekly 70 @10h → **1**; openai in the same state → **2**; claude weekly 82 @10h → **1**.
6. *Contradiction guard:* openai 5h 10, weekly 60 @2h with `contradiction` → **1** (without it: 7).
7. *Overflow guard:* `openrouter` with 5-hour and weekly windows → **0**.
8. *Expired weekly reading:* weekly `resetsAt` = now − 1 min → **1**.
9. *5h-only provider:* openai with only a 5-hour window (10%) → **7** (today's behaviour).
10. *Total at the cap:* claude (5h 0, weekly 0 @1h) **7** + openai (5h 0, weekly 0 @1h) **8** → total **15**.
11. *Invariant table:* a grid over used5h × usedW × hoursLeft for claude and openai asserts I1 (≤ max(1, absorb)), I2 (≤ max(1, ceil((L − usedW)/(Q × 0.5)))) and I4 (≥ 1, ≤ 15).
12. *Landing simulation (the acceptance test for ±30m in the model):* openai, final 24h, 5-hour window held at 0% (not binding), 10-minute steps, Q (set) = 3. Each step: build the snapshot, read slots and weekly mode, burn = (mode = conserve ? 0 : slots) × Q_true × step, used = min(100, used + burn). "Exhausted" means the first step where used reaches 100. Expected, derived analytically (the single-slot error ≈ one step's burn ÷ 0.625 pts/h):
    - start 80, Q_true 1.5 → exhausted within [reset − 30m, reset], or not before the reset with used ≥ 98;
    - start 65, Q_true 1.5 → the same;
    - start 80, Q_true 3 → exhausted no earlier than reset − 60m;
    - start 50, Q_true 6 → exhausted no earlier than reset − 2h (single-slot granularity, §A10);
    - in every case used ≥ 98 at the reset.

    If the simulation misses a bound, **report back to the architect; do not loosen the bound or retune constants to pass**.

`bun test` and `bunx tsc --noEmit` must stay green. `test/wiring.test.ts` must not change (protocol untouched).

## Calibrating Q (before or right after the build)

Seed Q = 3 for every provider. Then measure it: the consumption DB (`~/.local/share/opencode-tier-router/consumption.sqlite`, table `readings`, `window = 'weekly'`) gives the weekly % over time per provider. OpenCode's session data (the source the token-attribution skill reads) gives busy subagent-hours per provider over the same intervals. For stretches of ≥ 2 hours of steady activity with no reset inside, Q ≈ Δweekly% ÷ busy subagent-hours. Put a per-provider override in `WEEKLY_PCT_PER_SLOT_H` only once measured.

Acceptance in production, from the same DB: for each weekly window, the first reading with `used_pct ≥ 99` should fall no earlier than `resets_at − 30m` (the single-slot caveat in §A10 applies), and the last reading before the reset should be ≥ ~98.

## Spec, plan and doc updates

Done with this design (architect):

- `2026-12-21-capacity-redesign-design.md`: amendment block pointing §1 (bound formula), §2 (weekly mechanics) and §3 (weekly 3-hour release) to this document.
- `2026-12-21-capacity-redesign.md` (plan): Open Decision 1 marked superseded.
- `2026-12-16-budget-pacing-design.md`: weekly `conserve` rule amended (final-day taper, §A5).

For the implementing agent, when the code lands:

- `README.md` "Pacing and the orchestrator agent": replace the "catch-up boost" sentence and the **Weekly final-burst release** bullet with the landing curve, the absorption bound, the Claude reserve at 80 for general slots, and the final-day band taper.
- `skills/provider-consumption/SKILL.md` (the `N slots` row): "how many concurrent cloud subagents its weekly landing needs now, bounded by what its windows can absorb".
- The header comment of `src/pacing.ts` and the `slotsFor` doc comment: describe the new model and point to this spec.

## Owner questions (to take back)

None of these blocks Part A. The default in brackets is what Part A builds.

- **Q1 — Is there cloud work around the weekly resets?** Landing at the reset ±30m only works if subagents run in the hours before it. If a weekly reset falls when nothing runs (for example overnight), should the landing aim at the end of the last active period before the reset? That needs a small per-provider "land by" time or an activity window, similar to `quietHours`. Or is the leftover acceptable? *[Default: aim at the reset; assume work may be running.]* It would help to know the actual weekly reset times of Claude and ChatGPT.
- **Q2 — Claude's 80–100% reserve vs "exhaust the limit".** Today only the architect can use Claude above 80%, and the "3-hour release" released it only in the slot math, never in eligibility (phantom slots). Options: **(a)** keep the reserve architect-only: general Claude work lands at 80% and the last 20% is spent only by architect demand, so it may go unspent; **(b)** a real release: in the last N hours (3, as decided before, or longer), every Claude entry may go to 100%. That is a small eligibility rule in `policy.ts`, like the 5-hour 15-minute release, and pacing's L(claude) becomes 100 in that window. *[Default: (a), because it is what the routing enforces today.]*
- **Q3 — Per-provider landing is approximate.** The router places by headroom and the orchestrator sees only the total, so a provider whose reset is earlier can stay behind while another absorbs the work. Accept this for v1, or approve a follow-up for pace-aware placement (rank cloud equals by landing urgency) or Approach D (enforce the slots)? *[Default: accept for v1.]*
- **Q4 — Precision of ±30m.** Confirm the reading "aim at the reset; no more than 30 minutes early; no more than ~30 minutes' worth of pace left over". Also confirm that in the usual single-subagent final-day state, landing up to ~1–2 hours early with long dispatch waves counts as "not to an extreme" for v1. A stricter final-hours rule exists, but it holds work back until the end and risks leftover budget if work stops. *[Default: accept; tune with Q and the wave cadence.]*
- **Q5 — Smaller mid-week slot counts.** Slots now follow the weekly curve, so mid-week expect 1–2 per provider instead of 3–8, rising when a provider falls behind. Is that the intended trade (budget lasts the week) against mid-week parallelism? If more mid-week parallelism is wanted, the lever is a lower Q, or a mid-week minimum. *[Default: follow the curve.]*
- **Q6 (optional, speeds up calibration)** — Roughly how many hours of one continuously busy subagent does a week's budget last on each plan? Q ≈ 100 ÷ that number.
- **Part B** — Defer B1, B2 and B5 (5-hour landing and plan-aware 5-hour absorption) until Q is calibrated? Fix B4 (the projection bug) now? Take B3 (no phantom slot for a 5-hour-blocked provider)?

## Next steps for the implementing agent

1. Write a short plan from Part A (superpowers:writing-plans). One task in `src/pacing.ts` plus tests: factor out `weeklyTargetAt`; rework `slotsFor` per §A3 (pass `opts` for the overflow provider); taper the band in `weeklyPace` (§A5); remove the four constants; add the §A7 constants with comments pointing here.
2. TDD: change the existing tests and add new tests 1–12 first, see them fail, then implement. The simulation (test 12) is the acceptance test. If it misses a bound, report back to the architect; do not adjust bounds or constants to pass.
3. Do not touch `policy.ts`, `board.ts`, `wiring.ts`, the PACE text format, or any 5-hour rule. Part B and Q2(b) are out of scope until the owner decides.
4. Verify with `bun test && bunx tsc --noEmit`. Do not restart the OpenCode service.
5. Update `README.md`, `skills/provider-consumption/SKILL.md` and the `pacing.ts` comments as listed above. Commit on `feat/capacity-redesign`.
6. Hand the owner questions Q1–Q6 and the Part B choice to the owner. Calibrate Q from the consumption DB when convenient, and record the measured values and their source in this spec.
