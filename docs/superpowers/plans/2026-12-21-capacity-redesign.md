# Capacity redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Partly superseded (2026-12-21, after execution):** this plan was executed (Tasks 1–6, commits `3ef2613..809cd57`). The owner then revised two points — see the amendment note in the spec (`docs/superpowers/specs/2026-12-21-capacity-redesign-design.md`) and the SDD ledger. (1) The 5-hour stop is **80% for every provider, Claude included** (the "Claude 85%" below is superseded), with **openai exempted upward to 100%** as the one exception. (2) **fable left the plan** and is removed from model selection; architect runs on OAI first. The 85%/fable references below are historical.

> **Superseded (2026-12-21, burst pacing):** the slots formula of Open Decision 1 (base + catch-up boost, `CATCHUP_WINDOW_H`, `DEFICIT_PER_SLOT`, `URGENCY_PER_SLOT_H`, the 3-hour weekly release) is replaced by `docs/superpowers/specs/2026-12-21-burst-pacing-design.md` Part A. It is built from its own plan; do not re-execute Task 5's slot formula from this document.

**Goal:** Make cloud capacity per-provider, goal-driven and dynamic (hard-capped at 15), isolate fable's separate credit limit from opus/sonnet, let architect run dry instead of falling back to local qwen4, and add a `capacity` visibility skill.

**Architecture:** The orchestrator keeps getting one dispatch signal from the PACE block; the plugin does all provider reasoning. Cloud slots become a per-provider number computed from live consumption against the owner's goals, replacing the single global `cloudConcurrency()`. Fable's credit exhaustion is detected proactively in the claude source and expressed through the existing `scoped`/`effectiveUsage` machinery so it blocks only fable models. Claude's 5-hour ceiling moves to 85%; a weekly final-burst release (last 3 hrs) is added.

**Tech Stack:** TypeScript, `bun test`, OpenCode plugin. Live config at `~/.config/opencode/opencode.jsonc` (not in this repo).

**Spec:** `docs/superpowers/specs/2026-12-21-capacity-redesign-design.md`

## Global Constraints

- `choose()` in `src/policy.ts` stays the only routing authority. Slot bounds are **advisory** in v1; nothing here makes `choose()` refuse placement past a slot bound (Approach D is a listed follow-up, not in this plan).
- Hard ceiling: **15** cloud slots per provider, never more ("more than 15 probably makes no sense" — owner).
- Claude 5-hour target **85%** (15% under), modifying the standing 80% buffer for **claude-agent only**; the buffer's last-15-minute release stays.
- Burst release: 5-hour **last 15 min** (existing, unchanged); weekly **last 3 hrs** (new).
- Fable is a **separate** limit; its exhaustion must not make opus/sonnet conservative and must not trip provider-wide `recovery unverified`. Blocked fable is re-checked **once a day**, never held for the stated `resets 1/1/2027`.
- Corridor `slots` stays **1** (already done, 2026-12-21). The Hermes/external-client headroom **is** the existing undercounting of "our" slots via the events endpoint — no new pacing/hoststatus code.
- Orchestrator does not reason about providers: it dispatches to the slot count the PACE block states; the router places each subagent by headroom.
- Code style: double-quoted strings, no semicolons, ` + ` string concatenation (see `src/pacing.ts`, `src/wiring.ts`).
- Verification is `bun test` and `bunx tsc --noEmit` only. **Do not restart the OpenCode service**; the live svd orchestrator runs against the current instance.
- Config edits live outside the repo: back up `~/.config/opencode/opencode.jsonc` before editing and do not `git` them.

## Review Focus

- A provider whose 5-hour window is tight but weekly is empty must not get many slots (the binding goal is the tighter of the two): pinned by the slots-formula test in Task 5.
- Fable credit-out must block **only** fable models while the provider's `usedPct`/`state` stay healthy and no contradiction is set: pinned by the parse + routing tests in Tasks 3–4.
- A fable quota error must not mark the whole `claude-agent` provider exhausted (the 2026-12-21 root cause): pinned by the `onRetry` test in Task 4.
- Claude at 84% 5-hour must stay eligible (85% cap) while another provider at 81% must be buffer-blocked: pinned by the per-provider-cap test in Task 5.
- The orchestrator protocol must keep naming only signals that exist in `router_status` output, and stay budget-free: pinned by the exact wording in Task 5.

## Open decisions (provisional here — confirm before Task 4/5 code)

These are the spec's "left to the builder" items. This plan commits to concrete values so it is executable; each is flagged for owner/architect confirmation.

1. **Slots formula — RESOLVED: owner chose (c) time-aware demand shaping (2026-12-21).** Concrete formula, all constants named and tunable:

   ```
   slots(p) = paced ? clamp(base + boost, 1, 15) : 0

   # absorption room to the hard caps (the binding constraint):
   room5h = max(0, cap5h − used5h)        # cap5h = 85 for claude-agent, else 80
   roomW  = max(0, 100 − usedW)
   room   = min(room5h, roomW)
   base   = clamp(ceil(room / ROOM_PER_SLOT), 1, 15)      # ROOM_PER_SLOT = 13 → base 1..7

   # (c) time-aware catch-up: only inside the weekly window's last CATCHUP_WINDOW_H hours
   # (24) and only while use is under the weekly target; grows with the deficit and with
   # how close the reset is, so a behind-schedule provider approaches the 15 cap.
   boost = 0
   if weekly window has a reset time:
       hoursLeft = max(0, (resetsW − now) / HOUR)
       deficit   = max(0, weeklyTarget − usedW)            # weeklyTarget = the existing weeklyPace ramp
       if hoursLeft ≤ 24 && deficit > 0:
           boost = clamp(ceil(deficit / DEFICIT_PER_SLOT) + ceil((24 − hoursLeft) / URGENCY_PER_SLOT_H), 0, 14)
   slots = clamp(base + boost, 1, 15)
   ```

   Constants: `ROOM_PER_SLOT = 13`, `CATCHUP_WINDOW_H = 24`, `DEFICIT_PER_SLOT = 4`, `URGENCY_PER_SLOT_H = 4`, `MAX_SLOTS = 15`. **These are initial values for the owner to tune against live behaviour; the shape is what (c) fixes.**

   Verified against the owner's numbers: openai tight (5h 80%, cap 80) → room 0 → base 1, no boost → **1**. Claude healthy mid-week (5h 33 cap 85 → room5h 52; weekly 62 → roomW 38; room 38) → base `ceil(38/13)` = **3**. Claude behind on the final day (target 90, used 70, 6h left) → boost `ceil(20/4)+ceil(18/4)` = 10, base 3 → **13**, approaching the cap. Rejected alternatives: (a) linear ratio maxes ~6–7 and never reaches 15; (b) mode table is the static shape the owner rejected.
2. **Weekly demand shaping.** v1 uses headroom-to-100 (no time-awareness): lower weekly use → more slots, which spends the budget early. Time-aware "catch up before reset" shaping is a named refinement, not v1. *Provisional.*
3. **Fable → credit mapping — RESOLVED (ledger ruling, Task 3).** Credit exhaustion (`extra_usage.disabled_reason`/`spend.disabled_reason === "out_of_credits"`) is a **dedicated `creditsExhausted` field** on `SourceReading`/`ProviderState`, NOT `scoped.fable = 100`. Reason: the test fixture already carries a real fable scoped cap (6%) plus `out_of_credits`, and three `sources.test.ts` tests assert `scoped.fable === 6`; overloading `scoped` breaks them and emits a misleading "fable weekly cap 100%" message that conflates the credit pool with the plan limit. `policy.ts` `judge` skips a model when `st.creditsExhausted === true` and the model is credit-gated (scope `"fable"`, a documented constant), with a clean "usage credits exhausted" cause. opus/sonnet and the provider's `usedPct`/`state` are untouched.
4. **Fable quota-error path.** With proactive blocking, `onRetry` must not provider-mark when the failing model is already blocked by its scoped state (the error confirms the block, it does not contradict a healthy reading). *Provisional — confirm the mechanism.*
5. **PACE wording / orchestrator total.** Per-provider slot numbers appear in the PACE block; the dispatch line states the **total** (sum) as the orchestrator's budget, capped at 15, so the orchestrator never sums provider reasoning itself. *Provisional — confirm total-vs-per-provider for the dispatch line.*

---

### Task 1: Config — architect runs dry

**Files:**
- Modify: `~/.config/opencode/opencode.jsonc` (architect tier, lines ~296-303) — **outside the repo, not committed**

**Interfaces:**
- Consumes: nothing.
- Produces: architect tier with `fallback: []`; `requireLocal: false` already set.

- [ ] **Step 1: Back up the config**

```bash
cp ~/.config/opencode/opencode.jsonc ~/.config/opencode/opencode.jsonc.bak-2026-12-21-arch
```

- [ ] **Step 2: Empty the architect fallback and update the ruling comment**

Replace the architect block's `fallback` line and the comment above it. From:

```jsonc
                    // Owner 2026-12-18 (reverses "no fallback by owner decision"): arch must stay
                    // available — local last resort (announced, never silent) when Claude and
                    // ChatGPT are both dry, instead of refusing.
                    "architect": {
                        "models": ["claude-agent/claude-fable-5-2[1m]#medium", "openai/gpt-6.3-astra#high", "claude-agent/opus#xhigh"],
                        "fallback": ["basalt/qwen4-35b-a3b#xhigh", "corridor-inference/qwen4-35b-a3b#xhigh"],
                        "requireLocal": false
                    },
```

to:

```jsonc
                    // Owner 2026-12-21 (reverses the 2026-12-18 local last resort): a weak
                    // architecture call is worse than none — architect runs dry and refuses when
                    // every cloud entry is unavailable, instead of answering on a local model.
                    "architect": {
                        "models": ["claude-agent/claude-fable-5-2[1m]#medium", "openai/gpt-6.3-astra#high", "claude-agent/opus#xhigh"],
                        "fallback": [],
                        "requireLocal": false
                    },
```

- [ ] **Step 3: Verify the file still parses and the tier is as intended**

Run: `node -e "JSON.parse(require('fs').readFileSync(process.env.HOME+'/.config/opencode/opencode.jsonc','utf8').replace(/^\s*\/\/.*$/gm,''))" && echo PARSES`
Expected: `PARSES` (JSONC comments stripped; if the plugin's loader is stricter, rely on Step 4).
Then confirm with grep: `grep -A3 '"architect": {' ~/.config/opencode/opencode.jsonc` shows `"fallback": []`.

- [ ] **Step 4: No commit (config is outside the repo).** Note the change for the owner; it takes effect at the next plugin load / config reload.

---

### Task 2: `capacity` skill

**Files:**
- Create: `skills/capacity/SKILL.md`

**Interfaces:**
- Consumes: the `router_status` tool output (already exposes per-provider state, `running N/M`, used %, resets, and the PACE block).
- Produces: a bundled skill auto-registered by `scanSkills` at plugin load (`src/index.ts` step 10). No plugin-code change; `test/skills.test.ts` uses a fake fs and is unaffected.

- [ ] **Step 1: Write `skills/capacity/SKILL.md`**

Frontmatter must carry `name` (required by `parseFrontmatter`) and a `description` that triggers on the visibility questions. Body rules (from the spec §7):
- `router_status` is the **only** source — no host probing, no hand-computed ceilings or projections (that stays in `provider-consumption`).
- Render each provider as a lane: **local** as `N/M used` plus state (host/sessions, quiet/down/full); **cloud** as `X% used · running R` plus reset and mode.
- A quiet/down host counts as **not free** even at `0/M`.
- End with a one-line verdict: what has room vs full / quiet / down.
- Cross-reference `provider-consumption` for runway/pace; do not duplicate it.

Use this exact skeleton (adjust wording, keep the structure):

```markdown
---
name: capacity
description: Use when the user asks what is running right now, what has room, what is busy, which lanes or providers have free slots, or whether there is capacity to dispatch more work — "what's running?", "what has room?", "do I have capacity?", "is anything busy?". For consumption over time, runway, or when a tier runs dry, use provider-consumption instead.
---

# Capacity

## Overview

Answers "what's running where, and what still has room?" from one `router_status`
call. It reports the present; it does not forecast.

## How to answer

1. Call `router_status` (or `/router`). It is the only source — do not probe hosts
   or read provider endpoints yourself.
2. Report each provider as a lane:
   - **Local** (`basalt`, `corridor-inference`): `N/M used`, the source (`host` or
     `sessions`), and the state. A quiet or down host is **not free** even at `0/M`.
   - **Cloud** (`claude-agent`, `openai`, `openrouter`): `X% used`, `running R`,
     the reset time, and the pacing mode. Cloud has no slot count — never invent one.
3. Close with one verdict line: which lanes have room, and which are full, quiet,
   or down.

## Example

```
Local
  basalt               3/3 used   host · full
  corridor-inference   0/1 used   quiet hours 22:50-01:00 · not free
Cloud
  claude-agent         62% used · 0 running · resets Tue 03:00 · normal
  openai               80% used · 0 running · resets 03:23 · conserve
Room now: no free local slots; claude has room, openai is conserved.
```

## Rules

- Free local slots = `slots − running`; show them, but a quiet/down host is not free.
- Runway, pace, projections, and "which tier runs dry first" belong to
  `provider-consumption`; point there rather than computing them here.
- Report a provider line that shows an error or `unknown` as unreadable.
```

- [ ] **Step 2: Verify the frontmatter parses and the skill is discoverable**

Run: `bun -e "import {parseFrontmatter} from './src/skills.ts'; import {readFileSync} from 'node:fs'; const t=readFileSync('skills/capacity/SKILL.md','utf8'); const p=parseFrontmatter(t); if(!p||!p.fields.name) {console.error('BAD FRONTMATTER'); process.exit(1)} console.log('name:', p.fields.name)"`
Expected: `name: capacity`.

- [ ] **Step 3: Run the suite (nothing should break; the scanner test uses a fake fs)**

Run: `bun test test/skills.test.ts`
Expected: all pass.

- [ ] **Step 4: Commit**

```bash
git add skills/capacity/SKILL.md docs/superpowers/specs/2026-12-21-capacity-redesign-design.md docs/superpowers/plans/2026-12-21-capacity-redesign.md
git commit -m "feat: capacity skill — right-now lane visibility from router_status"
```

---

### Task 3: Claude source — detect credit exhaustion, keep the provider healthy

**Files:**
- Modify: `src/sources/claude.ts` (`parse`, ~lines 37-93)
- Modify: `src/board.ts` (`SourceReading`, ~lines 9-14) — only if a new field is chosen (see Step 1)
- Test: `test/sources.test.ts`

**Interfaces:**
- Consumes: the `extra_usage` / `spend` objects already present in the usage body (fixture `test/fixtures/claude-usage.json` has both, `disabled_reason: "out_of_credits"`).
- Produces: a `SourceReading` that blocks fable models via `scoped` **without** raising the provider's `usedPct`, `state`, or setting a contradiction. Downstream: Task 4's `onRetry` and Task 5's slot formula read the same `scoped`/`effectiveUsage` path.

- [ ] **Step 1: Decide the representation (confirm Open Decision 3)**

Preferred (reuses existing machinery, no new field): when the credit pool is out, set `scoped.fable = 100` in the reading. `effectiveUsage` (policy.ts) already makes any model whose id contains `"fable"` see `100`, so `judge` skips fable entries; opus/sonnet (no `"fable"` in id) are untouched. The provider's `usedPct`/`state` come from the `windows` array, which excludes scoped caps, so they stay healthy.

If a dedicated field is preferred instead (e.g. `creditsExhausted: boolean` on `SourceReading`/`ProviderState`), that is a larger change touching `board.ts` + `policy.ts`; flag it before proceeding. **This plan assumes the `scoped.fable = 100` representation.**

- [ ] **Step 2: Write the failing tests**

In `test/sources.test.ts`, add near the other `parseClaudeUsage` tests:

```ts
test("credit exhaustion blocks fable via scoped, leaving the provider healthy", () => {
  const r = parseClaudeUsage({
    five_hour: { utilization: 33, resets_at: "2026-12-21T05:30:00Z" },
    seven_day: { utilization: 62, resets_at: "2026-12-22T02:00:00Z" },
    limits: [],
    extra_usage: { is_enabled: false, disabled_reason: "out_of_credits" },
    spend: { enabled: false, disabled_reason: "out_of_credits", percent: 0 },
  })
  expect(r.state).toBe("ok")            // provider NOT exhausted
  expect(r.usedPct).toBe(62)            // fullest plan window, unchanged
  expect(r.scoped?.fable).toBe(100)     // fable blocked
})

test("credits available leaves scoped fable untouched", () => {
  const r = parseClaudeUsage({
    five_hour: { utilization: 33, resets_at: "2026-12-21T05:30:00Z" },
    seven_day: { utilization: 62, resets_at: "2026-12-22T02:00:00Z" },
    limits: [],
    extra_usage: { is_enabled: true, disabled_reason: null },
  })
  expect(r.scoped?.fable).toBeUndefined()
})
```

- [ ] **Step 3: Run tests to verify they fail**

Run: `bun test test/sources.test.ts`
Expected: the two new tests FAIL (`scoped.fable` is undefined / not 100); existing tests pass.

- [ ] **Step 4: Implement credit detection in `parse`**

In `src/sources/claude.ts`, after the `limits` loop and before the `top`/reading assembly, read the credit pool and, when it is out, raise the fable scope to 100. Add a small helper and call it:

```ts
// Fable is gated by the separate usage-credit pool, not the plan windows. When the pool
// is out, block fable through the scoped cap so effectiveUsage() refuses fable models while
// the provider's own usedPct/state (from the plan windows) stay healthy.
const CREDIT_SCOPE = "fable"
const creditsOut = (b: Record<string, unknown>): boolean => {
  const reason = (o: unknown): string | undefined =>
    isRecord(o) && o.disabled_reason === "out_of_credits" ? "out_of_credits" : undefined
  return reason(b.extra_usage) !== undefined || reason(b.spend) !== undefined
}
```

Then, just before building `reading`:

```ts
if (creditsOut(body)) scoped[CREDIT_SCOPE] = Math.max(scoped[CREDIT_SCOPE] ?? 0, 100)
```

Notes:
- Do **not** push a credit window into `windows` (it must not affect `top.pct`).
- Keep `Math.max` so a real fable scoped cap reading is never lowered.
- The `"fable"` constant is the domain mapping (Open Decision 3); keep it next to the helper so it is one place to change.

- [ ] **Step 5: Run tests to verify they pass**

Run: `bun test test/sources.test.ts`
Expected: all pass. Then `bun test` and `bunx tsc --noEmit` — full suite green.

- [ ] **Step 6: Commit**

```bash
git add src/sources/claude.ts test/sources.test.ts
git commit -m "feat: detect claude credit exhaustion and block fable via scoped cap"
```

---

### Task 4: Fable isolation in the reactive layer + daily retry

**Files:**
- Modify: `src/router.ts` (`onRetry`, ~lines 272-287)
- Modify: `src/board.ts` (only if a model-scoped query is needed; see Step 1)
- Test: `test/board.test.ts` and/or `test/index.test.ts` (where `onRetry` is exercised)

**Interfaces:**
- Consumes: Task 3's `scoped.fable = 100` (fable is already ineligible in `choose()`), and the existing `noteQuotaError` / `markExhausted`.
- Produces: a fable quota error no longer marks the whole `claude-agent` provider; opus/sonnet keep routing. Blocked fable is re-evaluated by the source's normal read cycle (≤ its TTL, and the board re-reads on every snapshot), satisfying "once a day" without a new timer and without holding the stated `resets 1/1/2027`.

- [ ] **Step 1: Confirm the mechanism (Open Decision 4)**

Proactive blocking (Task 3) means `choose()` already routes around fable, so a fable quota error is a rare race (credits ran out between reads). The fix: in `onRetry`, when the failing model is **already ineligible per the current snapshot** (its scoped/effective usage is at or over its ceiling — i.e. the block Task 3 set), treat the error as confirming the block and **skip** `noteQuotaError` + `markExhausted` for the provider. This is model-agnostic (no hardcoded "fable" in the router) and never holds a 2027 reset.

If a model-scoped eligibility query is not reachable from `onRetry`, the fallback is: skip the provider mark when the model's provider reading is healthy (under the 5-hour cap) **and** the model matches the credit-gated scope — but prefer the eligibility check. **Confirm before coding.**

- [ ] **Step 2: Write the failing test**

Find where `onRetry` is tested (grep `onRetry` in `test/`). Add a test asserting: a quota error on a model whose provider reading is healthy and which is already scoped-blocked does **not** call `markExhausted`/`noteQuotaError` on the provider, while a quota error on a genuinely-eligible model still does. Use the existing board/router test harness; mirror its `markExhausted`/`noteQuotaError` spies.

```ts
// Shape (adapt to the existing harness):
test("a quota error on an already-blocked model does not mark the provider", () => {
  // board reading: claude-agent ok, usedPct 62, scoped.fable 100 (Task 3)
  // fire onRetry with model claude-agent/claude-fable-5-2[1m], a quota error
  // expect: board.markExhausted NOT called for claude-agent; board.noteQuotaError NOT called
})
test("a quota error on an eligible model still marks the provider", () => {
  // same board, but model claude-agent/opus#high (eligible)
  // expect: markExhausted + noteQuotaError called for claude-agent
})
```

- [ ] **Step 3: Run test to verify it fails**

Run: `bun test` (the file containing the new tests)
Expected: the first new test FAILS (current `onRetry` marks the provider unconditionally); the second passes.

- [ ] **Step 4: Implement the eligibility guard in `onRetry`**

In `src/router.ts`, before the `noteQuotaError`/`markExhausted` calls in `onRetry`, consult the current snapshot to see whether `e.model` is already ineligible (its effective usage is at/over its ceiling). If so, `veto(e.decision)` (keep) and `return` without marking. Keep the existing behaviour for genuinely-eligible models unchanged.

Do not introduce a fable-specific string here; the guard is "already blocked ⇒ the error confirms, it does not contradict."

- [ ] **Step 5: Verify the daily-retry property needs no timer**

Confirm by reading `board.ts` `cloudState`: the source is re-read whenever its cell is stale (TTL 180 s for claude) and on every snapshot; when credits return, `scoped.fable` drops back and fable becomes eligible again. No new timer is added. Note this in the commit message.

- [ ] **Step 6: Run the full suite and commit**

Run: `bun test && bunx tsc --noEmit`
Expected: green.

```bash
git add src/router.ts src/board.ts test/
git commit -m "fix: a fable-only credit block no longer exhausts the whole claude provider"
```

---

### Task 5: Per-provider cloud slots, Claude 85% cap, weekly burst release, PACE + protocol wording

**Files:**
- Modify: `src/pacing.ts` (replace `cloudConcurrency`, ~lines 114-122; `providerPace`/`pacingText`; add per-provider slots)
- Modify: `src/policy.ts` (`BUFFER_PCT` → per-provider cap; `fiveHourBuffer`; weekly burst release)
- Modify: `src/wiring.ts` (`ORCHESTRATOR_PROTOCOL`, ~lines 94-102)
- Modify: `src/status.ts` (only if the PACE line shape changes; `withPacing` passes through)
- Modify: `scripts/consumption.ts` (only if it calls `fiveHourBuffer`/`BUFFER_PCT` and needs the per-provider cap)
- Test: `test/pacing.test.ts`, `test/policy.test.ts`

**Interfaces:**
- Consumes: `ProviderPace` (per-provider `mode`, `windows`), `Snapshot`, `Options`.
- Produces: `PacingReport` gains a per-provider slot map (e.g. `slots: Record<string, number>`) and a total; `pacingText` renders it. `cloudConcurrency` is removed or reduced to the total. `choose()` unchanged.

- [ ] **Step 1: The formula is locked (Open Decision 1 resolved — see above).** Use the (c) formula and constants verbatim. Still open: Open Decision 5 (dispatch line shows the **total**, sum of slots capped at 15; per-provider numbers also shown) — confirm the wording when writing `pacingText`.

- [ ] **Step 2: Write the failing slot tests**

In `test/pacing.test.ts`, replace the `cloudConcurrency` test with per-provider slot tests. Exact values from the (c) formula (constants `ROOM_PER_SLOT=13`, `DEFICIT_PER_SLOT=4`, `URGENCY_PER_SLOT_H=4`, `MAX_SLOTS=15`):

```ts
test("slots: a tight 5-hour provider gets 1 even with an empty weekly", () => {
  // openai: 5h 80% (cap 80 → room5h 0) → room 0 → base 1; weekly not in final 24h → no boost
  const r = report({ openai: cloud({ usedPct: 80, windows: [five(80, 2 * HOUR), weekly(52, 5 * DAY)] }) })
  expect(r.slots["openai"]).toBe(1)
})

test("slots: a healthy claude gets 3 (5h 33 cap 85, weekly 62, mid-week)", () => {
  const r = report({ "claude-agent": cloud({ usedPct: 62, windows: [five(33, 2 * HOUR), weekly(62, 2 * DAY)] }) })
  expect(r.slots["claude-agent"]).toBe(3) // room = min(52, 38) = 38 → ceil(38/13) = 3; no boost
})

test("slots: a behind-schedule provider near the weekly reset approaches the cap", () => {
  // final day: weekly target ≈ 90, used 70 → deficit 20; 6h left; 5h healthy
  const r = report({ "claude-agent": cloud({ usedPct: 70, windows: [five(40, 2 * HOUR), weekly(70, 6 * HOUR)] }) })
  expect(r.slots["claude-agent"]).toBeGreaterThanOrEqual(10)
  expect(r.slots["claude-agent"]).toBeLessThanOrEqual(15)
})

test("slots: floored at 1 for a paced provider, 0 for a blocked one", () => {
  const wide = report({ openai: cloud({ usedPct: 0, windows: [five(0, 5 * HOUR), weekly(0, 7 * DAY)] }) })
  expect(wide.slots["openai"]).toBe(7) // room = min(80, 100) = 80 → ceil(80/13) = 7 (base max)
  const blocked = report({ "claude-agent": cloud({ state: "exhausted", windows: [five(99, HOUR)] }) })
  expect(blocked.slots["claude-agent"]).toBe(0)
})
```

**Note for the implementer:** the weekly target in the "behind-schedule" test comes from the existing `weeklyPace` ramp; with 6h left the target is ≈ `80 + 20·(18/24) ≈ 95`, so deficit ≈ 25 and the boost is larger — assert a range (≥10, ≤15), not an exact number, unless you compute the target the same way `weeklyPace` does. The `wide` base-max case is exact: `ceil(80/13) = 7`.

- [ ] **Step 3: Write the failing cap + burst tests**

In `test/policy.test.ts` (or `pacing.test.ts` where `fiveHourBuffer` is tested):

```ts
test("5-hour cap is 85 for claude-agent and 80 for others", () => {
  const claude = cloud({ usedPct: 84, windows: [five(84, 2 * HOUR)] })
  const other = cloud({ usedPct: 81, windows: [five(81, 2 * HOUR)] })
  expect(fiveHourBuffer(claude, AT, "claude-agent")).toBeUndefined() // 84 < 85: eligible
  expect(fiveHourBuffer(other, AT, "openai")).toBeDefined()          // 81 ≥ 80: blocked
})

test("weekly final-burst release: last 3 hours ignore the reserve", () => {
  // within 3h of the weekly reset, the weekly cap is treated as 100 (no reserve hold-back)
})
```

- [ ] **Step 4: Run tests to verify they fail**

Run: `bun test test/pacing.test.ts test/policy.test.ts`
Expected: new tests FAIL (`slots` undefined, `fiveHourBuffer` arity, no weekly release); existing pass.

- [ ] **Step 5: Implement per-provider slots in `src/pacing.ts`**

- Add `fiveHourCapFor(providerID)` (85 for `claude-agent`, else 80) — or import a shared helper from `policy.ts` so the cap lives in one place.
- Add `slotsFor(p: ProviderPace, st: ProviderState): number` implementing the formula; blocked/unavailable/unknown → 0.
- Extend `PacingReport` with `slots: Record<string, number>` and `cloudSlotsTotal: number` (sum, capped at 15). Remove `cloudConcurrency` (or keep it returning the total for any remaining caller).
- `pacingText`: add the per-provider slot number to each provider line and replace the single concurrency line with the total dispatch line (Open Decision 5 wording).

- [ ] **Step 6: Implement the Claude 85% cap + weekly burst release in `src/policy.ts`**

- Make the 5-hour buffer per-provider: `fiveHourBuffer(st, at, providerID?)` uses `fiveHourCapFor(providerID ?? "default")`; `judge` passes the entry's `providerID`. Update `scripts/consumption.ts` call sites to pass the provider id.
- Weekly burst release: in the weekly pacing path, when `resetsAt − at ≤ 3h`, treat the weekly target/cap as 100 (release the reserve). Keep the existing 5-hour last-15-min release untouched.

- [ ] **Step 7: Update the orchestrator protocol in `src/wiring.ts`**

Change the capacity sentence so the orchestrator dispatches to the **total** cloud slot count and does not reason about providers. Keep every named signal real (it must appear in `pacingText`). Keep the text budget-free. Preserve the "CONSERVE never means stop; local lanes keep running" ruling and the exact-match non-orchestrator tests in `test/wiring.test.ts`.

- [ ] **Step 8: Run the full suite and typecheck**

Run: `bun test && bunx tsc --noEmit`
Expected: green. The `test/wiring.test.ts` exact-match tests and `test/pacing.test.ts` text tests are the leak checks.

- [ ] **Step 9: Commit**

```bash
git add src/pacing.ts src/policy.ts src/wiring.ts src/status.ts scripts/consumption.ts test/pacing.test.ts test/policy.test.ts test/wiring.test.ts
git commit -m "feat: per-provider cloud slots, claude 85% 5h cap, weekly final-burst release"
```

---

### Task 6: README sync and final verification

**Files:**
- Modify: `README.md` (the pacing/skills sections, ~lines 344-362)

**Interfaces:**
- Consumes: everything above.
- Produces: documentation that matches the shipped behaviour.

- [ ] **Step 1: Update the README**

Describe: per-provider cloud slots (advisory, capped at 15), the orchestrator dispatching to the total, Claude's 85% 5-hour cap, the weekly 3-hour burst release, fable isolation, architect running dry, and the `capacity` skill. Keep the "pacing is advisory; `choose()` stays the authority" statement true.

- [ ] **Step 2: Final verification**

Run: `bun test && bunx tsc --noEmit`
Expected: full suite green, no type errors.

- [ ] **Step 3: Commit**

```bash
git add README.md
git commit -m "docs: capacity redesign — per-provider slots, fable isolation, capacity skill"
```
