# Budget Pacing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The plugin computes a pacing view (per-provider budgets, modes, one recommendation) and serves it through `router_status`; the 5-hour 80%-buffer owner rule becomes an eligibility constraint; the `orchestrator` agent ships in the plugin with concise pacing guidance.

**Architecture:** A pure `src/pacing.ts` turns board snapshots into a `PacingReport` (design: `docs/superpowers/specs/2026-12-16-budget-pacing-design.md`, approach C). Typed board facts (reading age, previous reading, contradiction flags) are added to `board.ts`/`types.ts` and set from `router.ts` events. The owner's 5-hour rule lives in `policy.ts` (eligibility), not in pacing — pacing stays advisory everywhere else, and `choose()` remains the only routing authority.

**Tech Stack:** TypeScript, Bun (`bun test`), `@opencode/plugin` 2.5.1 (only `src/index.ts` imports it).

**Spec:** `docs/superpowers/specs/2026-12-16-budget-pacing-design.md` — read it whole, including addendum items 9 and 10. This plan implements delivery order 1–3 plus item 10; item 4 (real-workload evaluation) happens after release, and no provider-preference changes are in scope.

## Global Constraints

- Branch `feat/budget-pacing` from `main` (tag `v0.3.1`). Release as `v0.4.0` in the final task (controller task 8).
- `src/index.ts` stays the only importer of `@opencode/plugin`.
- No token, key, account ID or email in code, tests, logs or tool output. With `cloud: false` no cloud host is contacted.
- Never touch `~/.config/opencode`, `~/.local/share/opencode-tier-router/plugin`, `~/.agents` or any tag, except in Task 8 (controller).
- TDD: every task starts with failing tests; `bun test` and `bunx tsc --noEmit` green after every task; one commit per task; files staged by name; no push.
- Existing behaviour that must not change: stickiness, slots (caps are policy, owner item 9), quiet hours (v0.3.1), quota marks, overflow cap, registry check, `onlyWhenCloudOff`.
- **No config changes in this build.** The static ceilings (senior Sol 90, orchestrator Opus 90, orchestrator Sol fallback 90) stay: Task 1's rule enforces the 80% buffer in code outside the last 15 minutes, and the ceilings cap the release inside it.
- Pacing output never names paid overflow as a consumption target (owner decision 3).

## Review Focus

- The 5-hour window is identified differently per source (openai names it from `lengthMs`; a source may omit `lengthMs` and use the field name) — a gate keyed on the wrong window silently never fires. Pinned by Task 1 tests for both naming paths and the missing-window case.
- The buffer must never release on missing data: no `resetsAt`, no window, stale reading → stay buffered/unknown. Pinned by Task 1 tests.
- Weekly-target math across week boundaries (mid-week start, final-day ramp, `lengthMs` ≠ 7d) — off-by-one days mislabel modes for days. Pinned by Task 4 fixtures at exact boundaries.
- The contradiction flag must clear only on real work succeeding **on that provider**, and must never make advice aggressive again while set. Pinned by Task 3 tests.
- Agent registration must not touch a user-declared `orchestrator` and must be idempotent across reloads. Pinned by Task 6 tests.

---

### Task 1: The 5-hour buffer gate (owner rule, design item 10)

**Files:** Modify `src/policy.ts`; Test `test/policy.test.ts`.

**Interfaces:**
- Consumes: `ProviderState.windows` (`UsageWindow[]`: `name`, `usedPct`, `resetsAt?`, `lengthMs?`), existing `judge()` flow.
- Produces: no new exports. Internal helper `fiveHourWindow(st: ProviderState): UsageWindow | undefined` — the window with `lengthMs === 5 * 3_600_000`, else `name === "5-hour"`, else undefined. Internal `bufferGate(st, at): { usedPct: number; resetsAt?: number } | undefined` — defined when a 5-hour window exists, `usedPct >= 80`, and either `resetsAt` is missing (fail closed: stays buffered) or `at < resetsAt - 15 * 60_000`.

**Rule (exact):** in `judge()`, for cloud entries only, after the `snap.cloud`/`st`/`hasLogin` checks and **before** the usage/ceiling checks: if `bufferGate` is defined → `skip("5h buffer " + usedPct + "% used until " + <local HH:MM of resetsAt>)` (reuse the existing reset-time formatting helper used elsewhere in the refusal text). Last 15 minutes (`at >= resetsAt - 15min`) → no gate; the entry's own ceiling applies. A provider without a 5-hour window (e.g. the overflow provider) is never gated.

- [ ] **Step 1: Write failing tests** in `test/policy.test.ts` (names are the behaviour):
  - `5h buffer: 84% on the 5-hour window 40m from reset skips the cloud entry` — senior tier; snapshot: openai window `[{name:"5-hour", usedPct:84, resetsAt: AT+40min, lengthMs:5h},{name:"weekly",usedPct:30,...}]`, `basalt: p("local","down")`, claude absent → refuse; message contains `5h buffer 84% used until` and the local HH:MM; contains no `all local slots busy`.
  - `5h buffer: the last 15 minutes release it` — same snapshot but `resetsAt: AT+14min` → routes (Sol ceiling 90 still applies: a second case with `usedPct: 95, resetsAt: AT+14min` refuses on the ceiling, not the buffer).
  - `5h buffer: boundary` — `resetsAt: AT+16min` → buffered; `AT+15min` → released (the last 15 minutes start exactly at resets−15min); `AT+14min` → released.
  - `5h buffer: missing resetsAt never releases` — window without `resetsAt` → buffered.
  - `5h buffer: no 5-hour window, no gate` — weekly-only windows at 84% → eligible (subject to ceiling).
  - `5h buffer: weekly alone does not fire it` — weekly 84%, 5-hour 20% → eligible.
  - `5h buffer: claude-agent windows gate too` — same as the first test with `claude-agent` and its window names.
  - Existing ceiling/eligibility tests keep passing unchanged.
- [ ] **Step 2: Run** `bun test test/policy.test.ts` — new tests fail.
- [ ] **Step 3: Implement** the helper + the judge hook exactly as specified.
- [ ] **Step 4: Run** `bun test && bunx tsc --noEmit` — green.
- [ ] **Step 5: Commit** `feat: 5-hour buffer gate — cloud entries blocked at 80% until the last 15 minutes`

### Task 2: Typed board facts

**Files:** Modify `src/types.ts`, `src/board.ts`; Test `test/board.test.ts`.

**Interfaces:**
- Produces: `ProviderState` gains optional `readAtMs?: number` (when the reading/probe behind this state was taken), `prev?: { usedPct: number; readAtMs: number }` (the reading this one replaced, cloud only), `markedAtMs?: number` (when an exhaustion mark overrode the state). `LimitBoard` keeps, per source cell, the previous value+time and stamps every returned state.
- Probe results (local providers) get `readAtMs` too; `prev` stays cloud-only.

- [ ] **Step 1: Write failing tests** (`test/board.test.ts`):
  - `a reading carries readAtMs, and the next one carries the previous in prev` — source reads 10% then 30% (advance clock past ttl); second state has `prev = { usedPct: 10, readAtMs: <first read time> }`.
  - `a cached state keeps its own readAtMs, not the snapshot time`.
  - `a mark stamps markedAtMs and the marked state still carries the reading's prev`.
  - `a local probe state carries readAtMs`.
- [ ] **Step 2: Run** — fail. **Step 3: Implement.** **Step 4:** full suite + tsc green. **Step 5: Commit** `feat: typed board facts — reading age, previous reading, mark time`.

### Task 3: Contradiction lifecycle (unreliable readings)

**Files:** Modify `src/board.ts`, `src/types.ts`, `src/router.ts`; Test `test/board.test.ts`, `test/router.test.ts`.

**Interfaces:**
- Produces: `ProviderState.contradiction?: { sinceMs: number; usedPct: number }`. `LimitBoard.noteQuotaError(providerID: string, at: number): void` — records a contradiction only when the provider's latest reading is fresh (`at - readAtMs <= 10 * 60_000`) and `usedPct < 80`; the contradiction keeps the reading's `usedPct` and `sinceMs = at`; an existing contradiction is not overwritten. `LimitBoard.noteSuccess(providerID: string): void` — clears it.
- Router wiring: where `router.ts` calls `board.markExhausted(...)` for a quota error (the `isQuotaError` path, ~line 281), also call `board.noteQuotaError(...)`. Where a model turn for a provider completes successfully (the success path of the prompt outcome), call `board.noteSuccess(providerID)` — the implementer locates the exact point; if no single success point exists, use the point where the router observes a completed, non-error completion for that provider's model.
- `Snapshot`/`ProviderState` consumers ignore the new field unless they read it.

- [ ] **Step 1: Write failing tests**:
  - board: `noteQuotaError with a fresh reading under 80 sets the contradiction; over 80 or stale reading sets nothing; noteSuccess clears; a second noteQuotaError does not move sinceMs`.
  - router: `a quota error on provider P records the contradiction and P's tier advice path sees it` and `a later successful turn on P clears it; a success on Q does not` (use the existing router test harness; if the harness cannot express completions, pin the board-level contract here and leave one `// live-verified in Task 7` marker).
- [ ] **Step 2: Run** — fail. **Step 3: Implement.** **Step 4:** suite + tsc green. **Step 5: Commit** `feat: contradiction flag — quota failure against a healthy reading suppresses trust until work succeeds`.

### Task 4: `src/pacing.ts` (pure module + fixtures)

**Files:** Create `src/pacing.ts`, `test/pacing.test.ts`.

**Interfaces (exact — later tasks bind to these names):**

```ts
export type PaceMode = "normal" | "conserve" | "burst"
export type WindowPace = {
  name: string; usedPct: number; resetsAt?: number
  targetPct: number; mode: PaceMode
  daysLeft?: number          // weekly window only: whole days until reset, min 1
  allowancePerDayPct?: number // weekly window, days 1-6: (80 - used) / daysLeft, floored at 0
}
export type ProviderPace =
  | { status: "blocked"; detail: string }                                   // active mark or exhausted source
  | { status: "unavailable"; detail: string }                              // no login, or cloud off
  | { status: "unknown"; detail: string }                                  // invalid/stale/incomplete readings
  | { status: "paced"; mode: PaceMode; windows: WindowPace[]; advice: string
      contradiction?: { sinceMs: number; usedPct: number } }               // contradiction caps mode at conserve
export type TierPace = { tier: string; destination: string; advisory: string }
export type PacingReport = { providers: Record<string, ProviderPace>; cloudConcurrency: number; tiers: TierPace[] }
export function pacingReport(snap: Snapshot, opts: Options, tiers: Record<string, Tier>): PacingReport
export function pacingText(report: PacingReport, snap: Snapshot): string
```

**Rules (from the design; these pin the code):**
- Weekly window (`name === "weekly"` or `lengthMs === 7d`): `daysLeft = max(1, ceil((resetsAt - at) / 1d))`. Final day (`resetsAt - at <= 24h`): `target = 80 + 20 * (24h - (resetsAt - at)) / 24h`. Else: `target = 80 * min(1, elapsed / 6d)` where `elapsed = (at - (resetsAt - lengthMs))` in days. `allowancePerDayPct = max(0, 80 - usedPct) / daysLeft` (days 1–6 only).
- Modes: `usedPct <= target + 5` → normal; `> target + 5` → conserve; final day with `usedPct < 100` and not conserve → burst.
- 5-hour window: conserve when `usedPct >= 80` (outside the buffer's last-15-minute release, routing already blocks — pacing still reports it), or when the projection exhausts the window before its reset: with a `prev` reading, `rate = (usedPct - prev.usedPct) / (at - prev.readAt)`; if `at < resetsAt` and `usedPct + rate * (resetsAt - at) >= 100` → conserve + advice "projected to exhaust before reset". No `prev` → no projection.
- Status precedence: blocked (mark/exhausted) > unavailable (no login / cloud off) > unknown (no windows at all, or `readAtMs` older than 10 minutes, or usedPct not finite) > paced. A contradiction rides on `paced`: mode capped at conserve, advice ends "recovery unverified", the typed `contradiction` is included. Never recommend acceleration for unknown/blocked/unavailable.
- `cloudConcurrency`: worst provider mode decides — any conserve → 1; else any burst → 4; else 2 — then bounded: `min(modeCap, max(1, 2 + runningCloudSessions))` where `runningCloudSessions` is the sum of `running` over cloud providers in the snapshot.
- `tiers`: for every tier in the options, `destination` = `choose()`'s routed model (`formatModel`) or the refusal message; `advisory` = one short line from that destination's provider pace (e.g. "conserve: 1 concurrent cloud dispatch"). Overflow destinations are never named as consumption targets (they may appear as destinations only when `choose()` itself routed there).
- `pacingText` renders the design's example shape: `PACE: <worst mode or status>`, one line per cloud provider, `Now:` local slots line, `Cloud-bound work: <n> concurrent dispatch...`, a `Defer` line when any provider is conserve, a `Recheck` line. Local providers appear only in the `Now:` line. No secrets, no URLs.

- [ ] **Step 1: Write failing fixture tests** (`test/pacing.test.ts`, names are the behaviour):
  - `weekly target is linear 0 to 80 over days 1-6 and 80 to 100 on the final day` (fixtures at 0h/24h/48h/6d/23h59m/0h-before-reset).
  - `mode flips to conserve more than 5 points ahead of target` (boundary: exactly target+5 → normal; +5.1 → conserve).
  - `final day with remaining capacity is burst`.
  - `5-hour at 80 is conserve; 79 is normal` and `projection from prev reading flags exhaustion before reset`.
  - `a mark blocks whatever the percentages say` (the Claude contradiction case: mark active + fresh 40% reading → status blocked, detail names the mark).
  - `after the mark lifts, a contradiction caps advice at conserve and says recovery unverified`.
  - `no login is unavailable; cloud off is unavailable; no windows is unknown; stale reading is unknown`.
  - `unknown never recommends acceleration` (no burst/conserve wording for an unknown provider).
  - `cloudConcurrency: conserve 1, normal 2, burst 4, bounded by running sessions` (a snapshot with 3 cloud running and burst mode → min(4, 2+3)=4; with 0 running → 2).
  - `tiers name choose() destinations; overflow is never a consumption target`.
  - `pacingText contains the PACE header, one line per provider, and the concurrency line`.
- [ ] **Step 2: Run** — fail (module missing). **Step 3: Implement** `src/pacing.ts` exactly to the interfaces above. **Step 4:** suite + tsc green. **Step 5: Commit** `feat: pacing module — per-provider budgets, modes and recommendations`.

### Task 5: PACE view in `router_status`, `consumption.ts`, and the skill

**Files:** Modify `src/index.ts` (status text), `src/consumption.ts`, `skills/provider-consumption/SKILL.md`; Test `test/status.test.ts` or `test/consumption.test.ts` per existing structure.

**Interfaces:**
- Consumes: Task 4 `pacingReport(snap, opts, tiers)` — note the plan's signature is `pacingReport(snap: Snapshot, opts: Options): PacingReport` with tiers read from `opts.tiers`; `pacingText(report, snap)`.
- Produces: `router_status` output ends with the pacing block; `consumption.ts` report gains, per window, `targetPct` and `mode` (text columns and JSON fields), and a one-line mode summary per provider.

- [ ] **Step 1: Write failing tests**: status text contains `PACE:` when cloud is on and a paced provider exists; consumption JSON windows carry `targetPct`/`mode`; with `cloud: false` no pacing block and no cloud contact. Also fix the runway gap the buffer gate exposed: a tier blocked only by the buffer (ceiling 100, provider at 84% of its 5-hour window) must report when it comes back — the buffer releases 15 minutes before the window reset, so `backAt` is `resetsAt - 15m` for buffer-only blocks.
- [ ] **Step 2: Run** — fail. **Step 3: Implement.** The skill file gains a short section: what PACE/mode/contradiction mean, and when to call `router_status` (before a substantial dispatch wave, after any quota failure, before raising concurrency) — the skill does no arithmetic and never pushes budget text into context.
- [ ] **Step 4:** suite + tsc green. **Step 5: Commit** `feat: PACE view in router_status, consumption report and the consumption skill`.

### Task 6: Bundled orchestrator agent — OUTCOME: spike proved registration unsafe; guidance ships via the context entry instead

> Spike result (2026-12-17, recorded in test/live/README.md): `editor.update` upserts, but a plugin-registered agent clobbers a same-id config-declared agent, and config agents are invisible to the transform editor. The plugin therefore does NOT register the agent; the config declaration stays, and orchestrator sessions get the pacing protocol through the `tier-router` context entry (`contextEntry` agent-keyed). The guidance-text and precedence/idempotence requirements below are met by that path.

**Files:** Modify `src/index.ts`; Create `test/agent-registration.test.ts`; record the spike in `test/live/README.md`.

**Interfaces:**
- Consumes: `ctx.agent.transform((editor) => ...)`; `AgentEditor = { list, get(id), default(id), update(id, fn), remove(id) }` (`@opencode/plugin` 2.5.1).
- Produces: when no agent named `orchestrator` exists, the plugin registers it: model `{ providerID: "tier", id: "orchestrator" }` and `instructions` set to the guidance text below (additive — never replace a `system` field or a user's instructions). When an `orchestrator` already exists (user config), the plugin leaves it untouched.

**Spike first (isolated instance, before writing the feature):** verify `editor.update("orchestrator", fn)` on a non-existent id actually upserts (the design says "documented as an upsert, to be verified"). Record the outcome in `test/live/README.md`. If update-on-missing does not create: fall back to leaving the config declaration in place and delivering the guidance through the agent-specific context hook (`wiring.ts` `contextEntry` already keys per agent) — implement the fallback instead and record why.

**Guidance text (ship verbatim, ~6 lines):**
> Pacing: before a substantial dispatch wave and after any quota failure, call `router_status` and follow its PACE block. Keep concurrent cloud subagents at or below the stated concurrency. In conserve, defer optional work; never drop a required gate or downgrade required expertise. You make no budget calculations yourself.

- [ ] **Step 1: Spike** (isolated instance) and record. **Step 2: Write failing tests** with a fake editor: `registers orchestrator on tier/orchestrator with instructions when absent`; `leaves a user-declared orchestrator untouched`; `instructions are additive (never overwrite existing text)`; `running the transform twice does not duplicate`. **Step 3: Run** — fail. **Step 4: Implement** in `index.ts`. **Step 5:** suite + tsc green. **Step 6: Commit** `feat: plugin registers the orchestrator agent with pacing guidance`.

### Task 7: Live end-to-end in the isolated instance

**Files:** `test/live/README.md` (record); `scripts/isolated.sh` only if needed (no secrets printed).

Using the established isolated-instance pattern (fake limit-source plugin copy outside the repo, as in the tier-semantics live checks):

- [ ] **Step 1:** buffer gate: fake openai reading with a 5-hour window at 84%, reset 40m out → a cloud-bound tier refuses naming `5h buffer`; reset 10m out → routes.
- [ ] **Step 2:** PACE view: `router_status` shows the PACE block with the fake readings; with cloud off, no block.
- [ ] **Step 3:** contradiction: inject a quota error with a fresh 40% reading → PACE shows blocked/unverified wording; after a successful turn on that provider, the flag clears.
- [ ] **Step 4:** orchestrator registration: agent list contains `orchestrator` on `tier/orchestrator` with the guidance; a config-declared decoy agent is untouched; reload is idempotent.
- [ ] **Step 5:** record every run and observation under "Pacing, 2026-12-17" in `test/live/README.md`; commit `test: live check of pacing, buffer gate and orchestrator registration`.

### Task 8: Release and verify (controller — not an implementer)

Merge `feat/budget-pacing` (fast-forward) into `main`, run `bun test`, tag `v0.4.0`, move the pinned copy (`git checkout --detach v0.4.0`, `bun install --production`), confirm `router_status` shows the PACE block against the live readings, confirm no plugin errors in the log, and record in the migration log (not in this repo) (no config change ships with this release; note the buffer gate's effect on the existing ceilings).
