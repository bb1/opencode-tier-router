# Burst Pacing (Weekly Landing) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (Native — owner-pre-approved) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the catch-up-boost slot formula with a weekly landing curve bounded by absorption, so each provider's weekly budget is exhausted right around its reset (±30m) and advertised bursts never exceed what the window can absorb.

**Architecture:** All code changes live in `src/pacing.ts` (pure). `slotsFor` becomes `min(weekly demand, 5-hour absorption)`, where weekly demand is the rate that lands the budget on the weekly curve at the reset, divided by a per-provider burn factor Q. The final-day conserve band tapers to 0 at the reset. The 5-hour caps, buffer gate and 15-minute release are untouched.

**Tech Stack:** TypeScript, `bun test`, OpenCode plugin.

**Spec:** `docs/superpowers/specs/2026-12-21-burst-pacing-design.md` (Part A). The design carries the exact formulas (§A1–A7), worked examples (§A8) and the full test plan with expected values. This plan sequences the work; it does not restate the design.

## Global Constraints

- Owner decisions locked (2026-12-21): **Q seeded at 3** for every provider (calibrate from the consumption DB later — NOT in this plan); landing up to ~1–2h early in the single-subagent case is acceptable; mid-week follows the curve (1–2 slots); Claude reserve stays architect-only (**L=80**).
- Touch **only** `src/pacing.ts`, `test/pacing.test.ts`, and the docs in Task 2. Do NOT touch `policy.ts`, `board.ts`, `types.ts`, `wiring.ts`, the PACE text format, or any 5-hour rule (`fiveHourCapFor`, `fiveHourBuffer`, the 15-minute release). Part B and Q2(b) are out of scope until the owner decides.
- `bun test` and `bunx tsc --noEmit` must stay green. `test/wiring.test.ts` must not change.
- If the landing simulation (test 12) misses a bound, **report back — do NOT loosen the bound or retune constants to pass.**

## Review Focus

- A 5-hour-buffer-blocked provider still gets a floor of 1 (phantom slot) — known, Part B3, out of scope; confirm unchanged, not worse.
- An expired weekly reading (reset already past) must floor at 1 and never accelerate; unknown/stale stays 0.
- A contradicted (recovery-unverified) provider must get 1 and never accelerate (today the boost ignores contradiction).
- The paid overflow provider must get 0 (never a consumption target).
- Integer rounding must not exceed absorption by more than +1 (invariants I1/I2).

---

### Task 1: Rework weekly pacing in `src/pacing.ts` + tests

**Files:**
- Modify: `src/pacing.ts` (`slotsFor`, `weeklyPace`, factor out `weeklyTargetAt`, constants, header/doc comments)
- Test: `test/pacing.test.ts`

**Interfaces:**
- Produces (all internal to pacing.ts): `weeklyTargetAt(w, τ): number`; `slotsFor(p, providerID, at, opts): number` (now takes `opts` for the overflow provider); constants `WEEKLY_PCT_PER_SLOT_H` (Q; default 3, per-provider override map), `WEEKLY_HORIZON_H = 5`, `LANDING_TOLERANCE_H = 0.5`, `WEEKLY_LANDING_PCT` (L: claude-agent 80, others 100), `CONSERVE_BAND_PCT = 5`. Removed: `CATCHUP_WINDOW_H`, `WEEKLY_RELEASE_H`, `DEFICIT_PER_SLOT`, `URGENCY_PER_SLOT_H` and the boost branch.
- Consumes: `fiveHourCapFor` from policy.ts (unchanged); `PacingReport`/`ProviderPace`/`Options` types (unchanged). `pacingReport` must pass `opts` into `slotsFor`.

- [x] **Step 1: Change the 6 slot tests + 1 mode test, and add new tests 1–12 (RED).** Per the design's "Test plan": update "a healthy claude gets 3"→1; replace "behind-schedule approaches the cap" with exact values (openai 5h40/weekly70@6h→2, claude same→1); "an empty provider gets a base"→1 for both (keep blocked→0); delete "final-burst release drives to the cap"; "cloudSlotsTotal sums…"→ claude 1 + openai 2 = 3; "final day … is burst" band now 2.5 (95→conserve, 92→burst, 96→conserve, 100→not burst). Add new tests 1–12 with the §A8 values.
- [x] **Step 2: Run `bun test test/pacing.test.ts` — verify the new/changed tests FAIL** against the current old-formula implementation, for the right reasons (old numbers), not typos/errors.
- [x] **Step 3: Implement §A1–A7.** Factor `weeklyTargetAt(w, τ)` out of `weeklyPace` (pure refactor, same numbers mid-week); rework `slotsFor` per §A3 (guards → absorb → need → demand → clamp; take `opts`); taper the band in `weeklyPace` per §A5 (`band = 5 × min(1, hoursLeft/24)`); remove the four constants + boost branch; add the §A7 constants with comments pointing at the spec.
- [x] **Step 4: Run `bun test test/pacing.test.ts` — verify all PASS.** If the landing simulation misses a bound, STOP and report; do not retune.
- [x] **Step 5: Full suite + typecheck.** `bun test && bunx tsc --noEmit`. All green; `test/wiring.test.ts` unchanged.
- [x] **Step 6: Commit.** `feat: weekly landing pacing — slots bounded by absorption, Q burn factor` (pacing.ts + pacing.test.ts).

### Task 2: Sync docs

**Files:**
- Modify: `README.md` ("Pacing and the orchestrator agent"), `skills/provider-consumption/SKILL.md` (the `N slots` row), `src/pacing.ts` header + `slotsFor` doc comment.

- [x] **Step 1:** README: replace the "catch-up boost" sentence and the **Weekly final-burst release** bullet with the landing curve, absorption bound, Claude reserve at 80 for general slots, and the final-day band taper (per the design's "Spec, plan and doc updates").
- [x] **Step 2:** provider-consumption `N slots` row → "how many concurrent cloud subagents its weekly landing needs now, bounded by what its windows can absorb"; pacing.ts header + `slotsFor` comment describe the new model and point to the spec.
- [x] **Step 3:** Verify `bun test && bunx tsc --noEmit` still green.
- [x] **Step 4:** Commit. `docs: sync README/skill/comments with weekly landing pacing`.