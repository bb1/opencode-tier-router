# Capacity scaling from measured burn: design

Status: architect design, 2026-12-21. Awaiting owner sign-off before building. Revisits the slot model of `2026-12-21-burst-pacing-design.md` Part A, which is built and live (`ca52ffe`, docs `b62bf94`), and folds in its Part B items B1–B5.

**Supersedes, once built:**
- Part A §A2–§A3: the weekly *landing demand* as the slot count.
- The fixed `ROOM_PER_SLOT` absorption.
- The seeded-only Q.

**Keeps:**
- §A4: Claude's landing limit of 80.
- §A5: the final-day conserve band tapering to 0 at the reset. This becomes *more* central, because it is now the line the allowance aims at.
- §A6: the guards (overflow → 0, contradiction → 1, expired weekly reading → 1).
- The floor of 1, the cap of 15, `cloudSlotsTotal`, and the PACE text format.

## Owner direction (verbatim, confirmed "Y")

> "Bigger subscription → more parallel cloud slots, adapting from measured burn."

After a Claude or ChatGPT upgrade, slots must rise on their own: no code change, no manual re-tuning. Still standing: "Don't burst more than the window can cover. At least not to an extreme." and "Try to exhaust the limit just on time or +-30m" (both windows).

## Findings that shape this design

1. **The consumption DB was never built.** There is no `~/.local/share/opencode-tier-router/consumption.sqlite`, no `src/history.ts`, and no reader script. `2026-12-17-consumption-db.md` has every box unchecked. No usage history exists, so nothing can be calibrated after the fact. Part A's "Calibrating Q" and its production acceptance check both reference this missing DB.
2. **The router already observes both halves of the measurement, live.**
   - The board sees every usage reading per window. It refreshes on every routed prompt and every `router_status` call, with a 3-minute TTL.
   - The board counts every routed session per provider, cloud included: `started` on the routed prompt, `finished` on idle (`router.ts:210/261`). The router knows whether a session is a subagent (`session.parentID`).
   - This *is* the OpenCode session signal the owner meant. It is observed exactly, at the source, without reading OpenCode's internal `opencode.db` schema.
3. **The providers expose plan identity and resolution.**
   - ChatGPT's usage body carries `plan_type` (`"plus"`).
   - Claude's usage body carries `utilization_precise` / `percent_precise` (one decimal; the parser reads the integer field today).
   - Claude Code's credentials file *may* carry `subscriptionType` / `rateLimitTier` (to be verified).
   - Claude also reports a per-surface weekly breakdown (`seven_day_breakdown`: Claude Code vs chat).
4. **Why Part A does not scale with the plan.** Its slot count is the landing *demand*. Mid-week that is the ramp slope (0.56%/h) ÷ Q, which is 1 for any Q ≥ 0.56. Its absorption cap, `ROOM_PER_SLOT = 13`, is a constant. A 3× plan changes neither number.

## The tension and its resolution

**Part A's view:** slots = demand = "burn exactly what lands the budget at the reset". That pins concurrency to a 24/7 trickle.

**The owner's view:** slots = capacity = "as many as the plan can carry". On its own, that blasts early.

**Resolution.** Slots become the *capacity* the windows can carry, limited by a *pace allowance*, and hard-gated by the pace mode:

```
slots = clamp( min( C5 , A_W ), 1, 15 )        unless gated (conserve → 1, 5h-blocked → 0, …)
```

- **C5, 5-hour capacity (plan-aware, measured Q5):** how many subagents the 5-hour window can carry until its reset. A bigger plan means a smaller Q5, which means a larger C5. This is the "bigger subscription → more slots" term. It is also the 5-hour landing (B1): it spends the 5-hour room evenly up to its reset.
- **A_W, weekly allowance (plan-aware, measured Q):** how many subagents can run for the next wave (1 hour) before the weekly crosses its **conserve line** (target + band, which meets the limit exactly at the reset). Mid-week the band (5 points) is the spendable buffer, so A_W ≈ 5.6 / Q. That also grows with the plan, so the "~1 mid-week" goes away. As the line approaches, A_W shrinks smoothly to "the rest ÷ the time left" in the last hour. That keeps the final approach of Part A.
- **The conserve mode is the gate:** a provider ahead of its line (or its 5-hour window projected to run out more than 30 minutes early) gets 1.

**Why not pure mode gating** (full capacity until conserve, then 1): a full-capacity wave dispatched just under the line overshoots by about (5-hour cap × weekly-per-5h ratio ÷ T5) per wave-hour. That is ≈2–3 weekly points per hour, roughly independent of plan size. On the final day the line rises only 0.625 points per hour, so pure gating would run out about 4 hours early. The allowance makes the gate continuous: the closer to the line, the smaller the wave.

**The tradeoff, stated plainly:**

| | Part A (live) | This design |
|---|---|---|
| Mid-week slots | ~1 whatever the plan | scale with the plan: 1 (small plan) … 8+ (large plan) |
| Mid-week spending | tracks the ramp (about 5 points *behind* with intermittent work) | rides up to the conserve line (up to 5 points *ahead*): more front-loaded |
| Final approach | demand → "rest ÷ time left" | allowance → "rest ÷ time left" (same mechanism) |
| Landing precision | rests on a seeded Q | rests on a **measured** Q. Large plans land more precisely (smaller per-subagent steps). A 2× mis-measure lands up to ~1 hour early. |
| Before measurement | n/a | conservative seeds; slots ≈ Part A until about 2 subagent-hours of data exist |

So "exhaust at reset ±30m" survives as the target of the final approach. It is **best-effort in practice**: it needs cloud work to be running near the reset (Part A Q1) and a measured Q. It no longer sets the mid-week slot count. This is what the owner was told, with one improvement: the landing mechanism is kept for the final approach, not dropped.

## Part 1: Measuring Q and Q5

### 1.1 Definitions

- **Q(p):** weekly percentage points per **subagent-busy-hour** on provider p.
- **Q5(p):** 5-hour percentage points per subagent-busy-hour.

A subagent-busy-hour is one routed subagent session in a running turn for one hour: from `started`, at the routed prompt, to `finished`, on idle or the `maxRunningMinutes` expiry. Primary sessions (the orchestrator, or a user chatting on a tier) are **not** counted in the denominator, because slots count subagents. Their burn lands in the numerator as overhead. The result is that every slot carries its share of orchestration cost, which is conservative and correct for "how many subagents can I add".

### 1.2 Data sources

All in-process. No new external reads.

| Signal | Source | Notes |
|---|---|---|
| Window % over time | the board's cloud readings (`cloudState` refresh), per window (`5-hour`, `weekly`), each fresh read | prefer `utilization_precise` / `percent_precise` for Claude (parser change, §1.9); openai is integer |
| Subagent-busy time | the board's session map, with a new `subagent` flag on `started(sessionID, providerID, { subagent })` from `router.ts` (`session.parentID !== undefined`) | integrated exactly at every `started` / `finished` / expiry |
| Plan identity | openai: `plan_type` in the usage body; claude: `subscriptionType` / `rateLimitTier` in the credentials file, if present (verify; never log the file) | `SourceReading.planKey?: string` |

**Not used:**
- **The consumption DB:** it does not exist. Even once built it would hold readings only, no busy time. It stays an optional audit tool (owner question O5).
- **`opencode.db`:** an external, unversioned schema, and the same signal the router already sees first-hand. No offline bootstrap is possible, because there is no usage history to correlate it with.

### 1.3 Segments

On every **fresh** cloud read, for each pacing window present in both the new and the previous reading:

- **Same window instance:** both readings' `resetsAt` agree within 2 minutes (Claude's timestamps jitter by microseconds), and Δused ≥ 0.
- **Otherwise:** a reset or glitch. The segment is dropped and the anchor restarts.

A segment = (Δused, Δt, B), where B = the subagent-busy-hours integrated over [previous read, this read]. Segments chain, so the sum of Δused telescopes. Integer quantization therefore adds at most about ±1 point per window instance, not per segment.

### 1.4 Estimator (`src/burn.ts`, pure)

Per provider × window kind, decayed sums:

```
busy segments (B > 0):  SU ← λ·SU + Δused,  SB ← λ·SB + B,  ST ← λ·ST + Δt      λ = 2^(−B / HALF_LIFE_BUSY_H)
idle segments (B = 0):  SUbg ← μ·SUbg + Δused,  STbg ← μ·STbg + Δt                μ = 2^(−Δt / HALF_LIFE_BG_H)

b      = STbg ≥ MIN_BG_H ? SUbg / STbg : 0                       // background burn, %/h (external use, the orchestrator alone)
net    = max(0.25·SU, SU − b·ST)                                 // background removed, never below a quarter of the raw
Q_meas = (net + PRIOR_BUSY_H · Q_seed) / (SB + PRIOR_BUSY_H)     // shrunk toward the seed: no cliff when data starts
Q      = clamp(Q_meas, Q_MIN, Q_MAX)
```

- With no data, Q = the seed. After about 2 subagent-hours, the data dominates.
- **Decay is by busy time**, not wall time: an idle week does not forget, and a busy day adapts quickly.
- **Background correction:** after an idle gap, the next reading spans it and becomes an idle segment, so b is learned with no extra reads. If the owner uses the same subscriptions outside OpenCode, this keeps that usage from shrinking the slot count (see O1).

**Constants:**

| Constant | Weekly | 5-hour |
|---|---|---|
| `HALF_LIFE_BUSY_H` | 10 | 4 |
| `PRIOR_BUSY_H` | 2 | 1 |
| `HALF_LIFE_BG_H` (wall time) | 72 | 72 |
| `MIN_BG_H` | 2 | 2 |
| `Q_MIN` / `Q_MAX` | 0.05 / 50 | 0.2 / 200 |
| Seed | Q = 3 (Part A) | Q5 = 8 (a fresh window carries 2 subagents: conservative; `ROOM_PER_SLOT = 13` would have granted 7–8 on any plan) |

### 1.5 Plan change

When `planKey` changes for a provider, its decayed sums (both windows, background included) are multiplied by `PLAN_CHANGE_KEEP = 0.1`. Old evidence is nearly forgotten and new data dominates within about an hour of subagent work.

Without a plan key (Claude, if the credentials field is absent), the busy-time half-lives do the adapting (about one working day).

Asymmetry is safe in both directions:
- **After an upgrade:** the old, higher Q under-grants until it adapts.
- **After a downgrade:** C5 still uses the *live* 5-hour %. The window fills visibly faster, so C5 drops, and the 5-hour buffer gate and projection (§2.4) stop it hard.

### 1.6 Cadence and persistence

- **Cadence:** continuous. Every fresh read (≈3 minutes while snapshots are requested) feeds a segment. No timers.
- **Persistence:** `~/.local/share/opencode-tier-router/burn-state.json`, mode 0600.
  - Contents: allowlisted only — provider ids, window kinds, the decayed sums, plan keys, an `updatedAt`. No detail text, tokens or URLs.
  - Written at most every 5 minutes when changed, and on plugin dispose. Loaded at plugin start.
  - Corrupt, unreadable or wrong `version` → start from the seeds, log once.
  - Nothing is written while the runtime cloud switch is off.
  - File I/O lives in `index.ts` behind an injected `burnStore { load(): BurnState | undefined; save(s): void }`. The board and `burn.ts` never touch the filesystem. This follows the existing dependency-injection pattern.

### 1.7 Flow into `slotsFor`

- The board attaches the current estimates to each cloud `ProviderState`:
  ```
  burn?: { weekly?: { pctPerSubagentH: number; basisH: number }, fiveHour?: { pctPerSubagentH: number; basisH: number } }
  ```
  `basisH` = SB, for display and tests. `providerPace` carries `burn` into the paced `ProviderPace`.
- **Precedence in `pacing.ts`:** manual override map (`WEEKLY_PCT_PER_SLOT_H` / new `FIVE_HOUR_PCT_PER_SLOT_H`, both empty by default and kept as emergency knobs) → measured `burn` → seed.
- `pacing.ts` stays pure: no I/O, and the estimates arrive in the snapshot.
- `scripts/consumption.ts` (standalone) may read `burn-state.json` to show the measured values. It falls back to the seeds when the file is missing.

### 1.8 Measurement failure modes and biases

| Case | Effect | Bound |
|---|---|---|
| Subagent waiting on its own child, or on a permission prompt | busy time over-counted → Q low → over-grant | `Q_MIN`; 5-hour gate and projection; shrinkage |
| Aborted turn held until `maxRunningMinutes` | same | expiry at 120 minutes (existing) |
| Heavy outside use (claude.ai, CLIs on the same account) | raw Q high → under-grant | background correction (§1.4); O1 |
| Model mix shifts (opus ↔ sonnet, astra ↔ sol) | Q drifts | busy-time decay follows the mix |
| Window reset or glitch mid-segment | segment dropped | §1.3 |
| Stale or unknown reading | no segment | existing staleness rules |

### 1.9 Source parsing

- **Claude:** read `utilization_precise` / `percent_precise` when present (fall back to the integer field). Displayed numbers round as today. Add `planKey` from the credentials file if the field exists.
- **openai:** add `planKey` from `plan_type`.

## Part 2: The capacity-aware slot model

### 2.1 5-hour capacity C5 (folds in B1 and B2)

```
used5  = the "5-hour" window's %, or 0 when absent (no active window: it starts fresh at first use)
T5     = clamp(hours to the 5-hour reset, or 5 when absent, LANDING_TOLERANCE_H, 5)
C5     = floor( max(0, fiveHourCapFor(id) − used5) / (Q5 × T5) )
```

This is the concurrency that spends the 5-hour room evenly up to its reset: the 5-hour landing. It replaces `ROOM_PER_SLOT`. `floor` makes it an honest bound ("never more than the window can cover"), and the global floor of 1 keeps work moving.

The caps (openai 100, others 80), `fiveHourBuffer` and the last-15-minute release are unchanged. C5 lands the window at its cap at the reset; the 15-minute release stays a gate-level allowance, as today.

### 2.2 Weekly allowance A_W

```
line(τ)  = min( L(p), weeklyTargetAt(τ) + band(τ) )       // the conserve line: band = 5 × min(1, hoursLeft(τ)/24); L: claude 80, others 100 (§A4)
h        = clamp(hours to the weekly reset, LANDING_TOLERANCE_H, PACE_WAVE_H)     // 0.5 .. 1
A_W      = floor( max(0, line(now + h) − usedW) / (Q × h) )
```

- **Mid-week, on the curve:** A_W = floor((5 + 0.56) / Q).
- **Behind:** A_W is large, so C5 binds. A provider catches up at its plan's 5-hour capacity, which is the most it can absorb. This folds in B5: no late catch-up is ever slower than the 5-hour window allows.
- **Last hour:** h = the time left and line = L, so A_W = floor((L − used) / (Q × time left)). This is Part A's final approach.
- **Crossing the line is impossible by plan.** A wave sized by A_W reaches the line after h, not beyond it. Overshoot comes only from Q error and the floor of 1.

### 2.3 The formula

```
slotsFor(p, id, now, opts):
  not paced                                 → 0
  overflow provider                         → 0       (§A6)
  fiveHourBuffer(st, now, id) blocks         → 0       (B3: it cannot take placement; no phantom slot)
  contradiction                             → 1       (§A6)
  weekly reading expired (resetsAt ≤ now)   → 1       (§A6)
  provider mode = conserve                  → 1       (the gate: ahead of the line, or 5-hour projected out early)
  no weekly window                          → clamp(C5, 1, 15)
  otherwise                                 → clamp(min(C5, A_W), 1, 15)
cloudSlotsTotal = min(15, Σ slots)            (unchanged)
```

`slotsFor` needs the `ProviderState` (or the 5-hour buffer verdict) for B3. Passing the buffer verdict through `providerPace` is an implementation choice.

### 2.4 The 5-hour projection fix (folds in B4)

**Today:** `fiveHourPace` compares the 5-hour % with `st.prev.usedPct`, which is the provider's *fullest-window* reading. When the weekly is fuller, the projection is silently off.

**Fix:**
- The board keeps, per window, a **baseline reading at least 15 minutes old**, the same bookkeeping as §1.3. It exposes it as `ProviderState.windowBaselines?: Record<windowName, { usedPct, readAtMs, resetsAt }>`.
- `fiveHourPace` projects from the same window and the same instance.
- It flags conserve only when exhaustion falls **more than 30 minutes before the reset**: `used + rate × (T5 − 0.5h) ≥ 100`. That aligns with the ±30m target and stops the openai window, paced by C5 to land at 100 at the reset, from flickering into conserve.

`st.prev` stays for whatever else reads it; its 5-hour use goes away.

### 2.5 How it scales (illustrative measured values)

The numbers below are hypothetical, chosen to show the shape; real values will be measured.

| Claude-like plan | Q (weekly %/subagent-h) | Q5 | Mid-week on curve, fresh 5h | Same, 5h at 40%, 2.5h left | Behind by 20 | Ahead (conserve) |
|---|---|---|---|---|---|---|
| small | 5 | 40 | 1 (C5 = 0) | 1 | 1 | 1 |
| 5× | 1 | 8 | **2** (C5 = 2, A_W = 5) | 2 | 2 | 1 |
| 20× | 0.25 | 2 | **8** (C5 = 8, A_W = 22) | 8 | 8 | 1 |

Part A gives 1 / 1 / 1 in the first column. A small plan stays at 1 because that is all it can carry: one subagent would already fill most of the 80% 5-hour window.

### 2.6 What survives of the landing

The final-day conserve line still meets L at the reset (§A5, retained), and the allowance aims at that line, so the Part A landing simulation still applies:
- With Q measured accurately, the landing error stays one step's burn on one subagent ÷ 0.625 points per hour.
- Larger plans have smaller steps and land more precisely.
- If Q is mis-measured 2× low, expect up to about 1 hour early.
- The real-world caveats are unchanged: cloud work must be running near the reset (Part A Q1), and per-provider steering is approximate while placement is by headroom (Part A Q3).

### 2.7 Constants

| Constant | Value | Change |
|---|---|---|
| `PACE_WAVE_H` | 1 | new: the allowance horizon (≈ a subagent run plus the recheck cadence) |
| `LANDING_TOLERANCE_H` | 0.5 | kept: horizon floor for both windows |
| `DEFAULT_PCT_PER_SLOT_H` (Q seed) | 3 | kept as the seed |
| `DEFAULT_FIVE_HOUR_PCT_PER_SLOT_H` (Q5 seed) | 8 | new |
| `WEEKLY_PCT_PER_SLOT_H`, `FIVE_HOUR_PCT_PER_SLOT_H` | `{}` | manual overrides, which win over measurement |
| Estimator constants | §1.4–1.5 | new, in `burn.ts` |
| `CONSERVE_BAND_PCT`, `WEEKLY_LANDING_PCT`, `MAX_SLOTS` | 5, claude 80, 15 | kept |
| `ROOM_PER_SLOT`, `WEEKLY_HORIZON_H` | — | removed |

## Part 3: Tests

`test/pacing.test.ts` changes (expected values at the seeds, Q = 3 and Q5 = 8, unless the fixture sets `burn`):

- "tight 5-hour gets 1" (claude 5h 80%) → **0**: buffer-blocked (B3).
- "on-curve claude mid-week" (5h 33% @2h, weekly 62% @2d) → **2**. C5 = floor(47 / 16) = 2. A_W = floor((67.22 + 5 − 62) / 3) = 3.
- "empty provider at week start" → **1** at the seeds (A_W = floor(5.56 / 3) = 1; C5 = 2).
- Every other Part A slot test is re-derived by hand in a comment from §2.3. No value may be copied from a run.

Unchanged: the mode tests (except the projection test, which moves to same-window baselines and gains the weekly-fuller case), unreliable-reading tests, text tests and the `wiring.test.ts` exact-match tests.

**New, plan scaling (the owner's acceptance test):** identical readings with three `burn` fixtures (small, 5× and 20× in §2.5) give **1 / 2 / 8**. A fourth case with a manual override proves the precedence.

**Invariant grid** (extends Part A's): over used5 × usedW × hoursLeft × Q × Q5, for claude and openai:
- I1: slots ≤ max(1, C5).
- I2: slots ≤ max(1, floor((L − usedW) / (Q × 0.5))).
- I4: paced and not blocked → slots ≥ 1.
- **I5 (plan monotonicity):** for fixed readings, slots never decrease as Q or Q5 decreases.
- **I6:** conserve → ≤ 1; buffer-blocked → 0.

**Landing simulations** (the existing harness, with `burn` set to Q_set):
- **Weekly:** the fixture sets Q5 small (for example 0.2), so C5 never binds; otherwise the seed Q5 caps the large-plan case at 2. The existing four cases stay, with re-derived bounds. Two cases are added:
  - a large plan (Q_set = Q_true = 0.25, start 65): exhausted within [reset − 30m, reset], or not before the reset with used ≥ 98;
  - a mis-measured plan (Q_set = 1.5, Q_true = 3): exhausted no earlier than reset − 1h.
- **New 5-hour simulation (B1):** Q5 = 4, cap 80, a fresh window, weekly not binding (Q tiny), 5-minute steps, the 5-hour baseline fed from the simulation's own history. The cap is not reached before reset − 30m, and usage is ≥ cap − 8 at reset − 15m. Hand-derived: C5 stays 4 (16%/h) until the last half hour, about 76% at reset − 15m, never 80.
- If any bound is missed, report back to the architect. Do not loosen the bound.

**`test/burn.test.ts` (new):**
- Synthetic chained readings with known Q and Q5 converge within 10%.
- Integer quantization: the error is bounded by about 1 point per window instance.
- A reset or negative Δ drops the segment.
- Idle segments learn b, and the corrected Q ignores a known background rate.
- Shrinkage: no data → seed.
- Decay: a step change in Q is followed within about 2 half-lives.
- A plan-key change keeps 10%.
- Clamps.
- The state serialization round-trips.

**`test/board.test.ts`:**
- Subagent busy time is integrated exactly across `started` / `finished` / expiry. Primary sessions are excluded.
- Segments form only on fresh reads.
- `burn` and `windowBaselines` are attached to cloud states.
- **Index wiring:** `burnStore` load/save are throttled; a corrupt file falls back to the seeds; no writes with cloud off; a throwing store never breaks `snapshot`.

## Part 4: Spec and doc updates

Architect (with this design):
- `2026-12-21-burst-pacing-design.md`: amendment block. §A2–§A3 and `ROOM_PER_SLOT` are superseded here; §A4–§A6 are kept; B1–B5 are folded in; the "Calibrating Q" section and the production acceptance check are corrected (the DB does not exist; measurement is in-process).
- `2026-12-21-capacity-redesign-design.md`: a pointer to this design.
- `2026-12-17-consumption-db-design.md`: a status note: designed, not built.

Implementing agent (when the code lands):
- `README.md`, the pacing section: capacity from measured burn, the allowance and the gate, `burn-state.json`.
- `skills/provider-consumption/SKILL.md`: the `N slots` row.
- `src/pacing.ts` header and `slotsFor` doc comments.

## Owner questions

None of these blocks the build. The default is what gets built.

- **O1 — Outside use of the same subscriptions.** Do you use claude.ai chat, the Claude Code CLI, the ChatGPT app or the Codex CLI on these accounts while OpenCode runs? That usage is measured as background and subtracted, but heavy or bursty outside use still blurs Q. *[Default: background correction only.]* Optional refinement: for Claude, count only the Claude Code surface of the weekly breakdown, if it turns out to be the surface OpenCode bills to.
- **O2 — Learning period.** Right after the build, and briefly after a plan change without a plan key, slots stay near the conservative seeds (≈ Part A) until about 2 subagent-hours of weekly data and about 1 hour of 5-hour data exist. Acceptable, or would you rather state each plan once (a hint) to jump-start? *[Default: learn; reset on plan-key change.]*
- **O3 — Mid-week front-loading.** Slots now spend up to the conserve line, so mid-week usage runs up to 5 points ahead of the ramp whenever work runs. A wider band means more mid-week parallelism and more front-loading. *[Default: keep 5.]*
- **O4 — Landing statement.** "Exhaust at reset ±30m" stays the target of the final approach but is best-effort. It depends on a measured Q and on cloud work running near the reset. With a 2× mis-measure it can land up to about 1 hour early. Confirm this is "not to an extreme." *[Default: accept.]*
- **O5 — The consumption DB.** It was designed and never built. This design does not need it. Build it later as an audit trail (it would make the landing measurable after the fact), or retire it? *[Default: leave it designed and unbuilt; revisit after a week of live measurement.]*
- **Carried from Part A, unchanged:** Q2 (Claude's 80–100% reserve release; L stays 80) and Q3 (per-provider steering; slots stay advisory).

## Next steps for the implementing agent (after owner sign-off)

1. **Plan** (superpowers:writing-plans), in this order:
   - (a) `burn.ts`, the pure estimator, with its tests;
   - (b) board busy accounting, segments and `windowBaselines`, plus the router's `subagent` flag;
   - (c) source parsing: precise % and `planKey`;
   - (d) `burnStore` persistence in `index.ts`;
   - (e) the `pacing.ts` formula, B3, and B4 in `fiveHourPace`;
   - (f) tests: simulations, invariants, plan scaling;
   - (g) docs.
2. **TDD per task.** Run `bun test && bunx tsc --noEmit` after each task. Do not restart the OpenCode service.
3. **Boundaries.** `choose()`, `policy.ts` caps and the buffer gate, the PACE text format and `wiring.ts` stay untouched. `pacing.ts` and `burn.ts` stay pure, and all file I/O goes through the injected store.
4. **Verify the Claude credentials plan fields** without printing the file. If they are absent, ship without a Claude `planKey`.
5. **Live check after release:** confirm `burn-state.json` appears with mode 0600 and holds only allowlisted fields, and that the measured Q and Q5 become plausible after a few hours of subagent work. Record the first measured values in this spec.
