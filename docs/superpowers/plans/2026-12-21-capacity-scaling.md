# Capacity Scaling Implementation Plan

> **Supersession note (2026-12-21, revision 4):** this historical execution record predates the routed-model amendment. The model-exclusion rule it cites ("no model ids" in the consumption DB) is superseded by revision 4 of `2026-12-21-capacity-scaling-design.md`; see `2026-12-21-history-model-attribution.md` for the plan that built `busy.model`. The body below is kept as the record of what revision 3 executed — do not rewrite it.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Execution method: **native** (in-session, owner decision 2026-12-21), one fresh reviewer on the whole branch at the end.

**Goal:** Measure burn rates (Q weekly, Q5 per 5-hour) from a local SQLite consumption DB and scale per-provider cloud slots with plan capacity: `slots = clamp(min(C5, A_W), 1, 15)`, gated by the pace mode.

**Architecture:** The DB (`src/history.ts`, the only module touching `bun:sqlite`) stores raw observations: readings, busy intervals (with OpenCode session ids), lifecycle events. A pure `burn.calibrate` projection is recomputed from the DB off the routing path (after each deferred flush, at most every 5 min) and cached; the board attaches the cached estimates to snapshots; `pacing.ts` consumes them purely. Recorder failures never affect routing.

**Tech Stack:** TypeScript, Bun 1.4.4, `bun:sqlite` (built into Bun — no new dependency), bun:test.

**Spec:** `docs/superpowers/specs/2026-12-21-capacity-scaling-design.md` (revision 3, owner-signed-off). The spec is the authority; where this plan and the spec differ, the spec wins and the plan gets fixed.

**Deviation from the spec's build order:** spec steps 5 (wiring) and 6 (pacing) are swapped here — wiring constructs `history` with the seed and override constants that live in `pacing.ts`, so pacing must export them first. No cycle: pacing needs only `ProviderState.burn` (task 3) and `fiveHourBuffer` (already built).

## Global Constraints

- `choose()`, the `policy.ts` caps and buffer gate, the PACE text format (`pacingText`) and `wiring.ts` stay untouched. (The owner's 5-hour cap flip — 100% default for every provider, claude-agent 80% headroom reserve — landed at `53e9ea2` **before this build**; the build still does not touch `policy.ts`. Task 5's hand-derived values use claude 80 / openai 100, which the flip leaves unchanged.)
- `burn.ts` and `pacing.ts` stay pure: no I/O, no clock reads — time is passed in.
- Only `history.ts` imports `bun:sqlite`. Nothing on the routing path awaits the DB. A throwing hook never breaks `snapshot` or routing.
- Allowlisted fields only: no model ids, detail text, message content, tokens, URLs or emails. Session ids are allowed in `busy.session_id` only, validated against `^ses_[A-Za-z0-9]{1,64}$` (verified 2026-12-21 against 132 live ids: all alphanumeric, ≤26 chars after the prefix); a non-matching value is stored as NULL and the interval is still recorded. `plan_key` against `^[a-z0-9_.-]{1,40}$`, else NULL.
- DB file mode 0600; inert while the runtime cloud switch is off (the one exception: the `cloud_off` interval close-out); 90-day retention on every table.
- After every task: `bun test && bunx tsc --noEmit` green. Baseline before task 1: 591 pass, 0 fail. One commit per task. Do not restart the OpenCode service.
- `bun test` must never create `~/.local/share/opencode-tier-router/consumption.sqlite` (checked after task 6).

## Review Focus

1. **Scoped-cap windows in the calibration input** — `readings` rows include `fable cap` and other window names; `calibrate` must use only `5-hour`/`weekly` rows. → task 1, test "ignores rows whose window is neither 5-hour nor weekly".
2. **Clock jumps** — a negative Δt (or Δused) between readings drops the segment; it never poisons the sums. → task 1, tests "drops a segment … on a negative Δt" / "… negative Δused".
3. **The overflow provider** — openrouter gets burn estimates like any cloud provider, but its slots stay 0. → task 5, test "the overflow provider is never a slot target even with measured burn".
4. **Queue bursts past the bound** — over 10 000 queued items the oldest *readings* drop first, one log line, never a throw. → task 2, test "a bounded queue drops the oldest readings first".
5. **`historyPath` inside `~/.claude`/`~/.codex`** — rejected like `codexHome`: one error string, the default is used. → task 6, test in `options.test.ts`.

## File Structure

| File | Responsibility |
|---|---|
| Create `src/burn.ts` | Pure calibration: row types, `calibrate`, constants. No I/O, no clock. |
| Create `src/history.ts` | The only SQLite module: schema v1, enqueue + deferred flush, retention, recompute cache, `HistoryHooks`. |
| Create `scripts/consumption-history.ts` | Read-only reader: table, `--busy`, `--intervals`, `--events`, `--calibration`, `--landing`. |
| Modify `src/types.ts` | `ProviderState.burn` / `.windowBaselines` / `.planKey`; `Options.historyPath`. |
| Modify `src/board.ts` | subagent flag, busy intervals, `onReading`/`onEvent` emission, window baselines, burn attachment. |
| Modify `src/router.ts` | `started(..., { subagent })`; catch-path `finished(..., "failed")`. |
| Modify `src/pacing.ts` | Slot formula (C5, A_W, gates), B3, B4; exports the seed/override constants. |
| Modify `src/index.ts` | Constructs `history`, injects hooks, dispose, cloud-off close-out. |
| Modify `src/options.ts` | `historyPath` parsing + validation. |
| Modify `scripts/isolated.sh` | `historyPath` inside the isolated dir. |
| New tests | `test/burn.test.ts`, `test/history.test.ts`, `test/consumption-history.test.ts`. |
| Modified tests | `test/pacing.test.ts`, `test/board.test.ts`, `test/router.test.ts`, `test/options.test.ts`, `test/sources.test.ts`, `test/index.test.ts` (if the real-setup tests need a temp `historyPath`). |

---

### Task 1: `src/burn.ts` — the pure calibration

**Files:**
- Create: `src/burn.ts`
- Test: `test/burn.test.ts`

**Interfaces:**
- Consumes: nothing (task 1).
- Produces (tasks 2, 3, 5, 7 depend on these exact names):

```ts
export type ReadingRow = { readAtMs: number; provider: string; window: string; usedPct?: number; resetsAtMs?: number; state: "ok" | "exhausted" | "unknown"; planKey?: string }
export type BusyRow = { provider: string; role: "subagent" | "primary"; startMs: number; endMs?: number } // endMs undefined = open
export type BurnEstimate = { pctPerSubagentH: number; basisH: number; backgroundPctH: number; source: "measured" | "seed" | "override" }
export type Calibration = Record<string, { weekly?: BurnEstimate; fiveHour?: BurnEstimate }> // keyed by providerID; a provider with no rows gets no entry
export type BurnInput = {
  readings: ReadingRow[]; busy: BusyRow[]; now: number; maxRunningMs: number
  seeds: { weekly: number; fiveHour: number }
  overrides?: { weekly?: Record<string, number>; fiveHour?: Record<string, number> }
}
export function calibrate(input: BurnInput): Calibration
export const BURN = {
  HALF_LIFE_BUSY_H: { weekly: 10, fiveHour: 4 },
  PRIOR_BUSY_H: { weekly: 2, fiveHour: 1 },
  HALF_LIFE_BG_H: 72,
  MIN_BG_H: 2,
  Q_MIN: { weekly: 0.05, fiveHour: 0.2 },
  Q_MAX: { weekly: 50, fiveHour: 200 },
  PLAN_CHANGE_KEEP: 0.1,
  CALIBRATION_LOOKBACK_DAYS: 14,
}
```

`calibrate` implements spec §1.6 exactly: per provider × window kind (`5-hour`, `weekly` rows only — any other window name is ignored, review focus 1); rows outside `CALIBRATION_LOOKBACK_DAYS` before `now` are ignored; segments from consecutive rows of the same window instance (`resetsAtMs` within 2 min; Δused ≥ 0 and Δt ≥ 0, else the segment is dropped — review focus 2); B = Σ overlap of that provider's `role: "subagent"` intervals with the segment (an open interval ends at `min(now, startMs + maxRunningMs)`); busy-segment weight `2^(−(busy-hours of all later segments)/HALF_LIFE_BUSY_H)`, background-segment weight `2^(−(now − segment end)/HALF_LIFE_BG_H)`; segments ending before the provider's latest `planKey` change are weighted × `PLAN_CHANGE_KEEP`; then the formulas `b = STbg ≥ MIN_BG_H ? SUbg/STbg : 0`, `net = max(0.25·SU, SU − b·ST)`, `Q_meas = (net + PRIOR_BUSY_H·seed)/(SB + PRIOR_BUSY_H)`, `Q = overrides[window][provider] ?? clamp(Q_meas, Q_MIN, Q_MAX)`, stamped `source: "override"` when an override applied, else `"measured"`. A provider whose rows exist but carry no busy time gets the seed value with `source: "seed"`. Pure: type-only imports, no I/O, no clock reads.

- [ ] **Step 1: Write the failing tests** — `test/burn.test.ts`; expected values hand-derived from §1.6 in a comment, never copied from a run:
  - "converges within 10% of a known Q on synthetic chained readings" (weekly and 5-hour: generate Δused at a known %/h over ≥6 busy hours).
  - "counts only role=subagent intervals in the denominator" (identical rows, primary intervals doubled → same Q).
  - "interleaves rows from two instances and sums busy time across them".
  - "ends an open interval at min(now, startMs + maxRunningMs)".
  - "drops a segment across a window reset" (resetsAtMs jumps by > 2 min), "drops a segment on a negative Δused", "drops a segment on a negative Δt (clock jump)".
  - "gives the same Q within quantization on throttled (sparser) rows" (the same data with half the rows; |ΔQ| ≤ ~1 point per window instance).
  - "learns background from idle segments and removes it" (constant background burn over idle segments → corrected Q ≈ the subagent-only rate).
  - "returns the seed with no rows" (`source: "seed"`, value = seed; and a provider with rows but no busy time also gets `source: "seed"`).
  - "follows a step change in Q within about 2 half-lives", and "decay-by-rows equals the incremental λ form on the same data" (the weighted-sum result against the hand-computed incremental recurrence `SU ← λ·SU + Δused`, `λ = 2^(−B/HALF_LIFE_BUSY_H)`).
  - "weights segments before a plan-key change by 0.1" (planKey flips mid-chain; compare against the hand-computed weighted sum).
  - "clamps Q to [Q_MIN, Q_MAX]".
  - "applies overrides over the measurement and stamps source 'override'".
  - "ignores rows whose window is neither 5-hour nor weekly" (`fable cap`, `overall` rows present → no estimate for them, the 5-hour/weekly estimates unchanged; review focus 1).
- [ ] **Step 2: Run — verify RED.** `bun test test/burn.test.ts` → FAIL (module does not exist).
- [ ] **Step 3: Implement `src/burn.ts`** per the interface block and spec §1.6.
- [ ] **Step 4: Run — verify GREEN.** `bun test test/burn.test.ts` passes, then `bun test && bunx tsc --noEmit` fully green (591 + new).
- [ ] **Step 5: Commit.** `git add src/burn.ts test/burn.test.ts && git commit -m "feat: pure burn calibration (Q/Q5) over DB rows"`.

---

### Task 2: `src/history.ts` — the SQLite recorder

**Files:**
- Create: `src/history.ts`
- Test: `test/history.test.ts`

**Interfaces:**
- Consumes: `Calibration`, `calibrate`, `BURN` (task 1); `ProviderState`, `isCloud` (`src/types.ts`).
- Produces (tasks 3, 6 depend on these exact names):

```ts
export type BusyEndReason = "idle" | "failed" | "moved" | "expired" | "unload" | "cloud_off"
export type EventKind = "mark_set" | "mark_expired" | "mark_cleared" | "quota_error" | "contradiction_set" | "recovery_verified"
export type HistoryHooks = {
  onReading(providerID: string, st: ProviderState, readAtMs: number): void
  onBusy(e: { kind: "open"; id: string; sessionID: string; providerID: string; role: "subagent" | "primary"; atMs: number }
         | { kind: "close"; id: string; atMs: number; reason: BusyEndReason }): void
  onEvent(providerID: string, kind: EventKind, atMs: number): void
  calibration(): Calibration | undefined // cached; never touches disk
}
export type History = HistoryHooks & { flushSync(): void; close(): void }
export function createHistory(deps: {
  path: string; cloudOn: () => boolean; now: () => number; instanceId: string; maxRunningMs: number
  seeds: { weekly: number; fiveHour: number }
  overrides?: { weekly?: Record<string, number>; fiveHour?: Record<string, number> }
  log: (line: string) => void
}): History
export const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9]{1,64}$/
export const PLAN_KEY_PATTERN = /^[a-z0-9_.-]{1,40}$/
```

Schema v1, exactly spec §1.3 (including `busy.session_id` + `busy_sid`, revision 3): `meta(key, value)` with `schema_version = 1`; `readings(read_at_ms, ts_ms, provider, window, used_pct, resets_at_ms, state, plan_key)` + index `readings_pw (provider, window, read_at_ms)`; `busy(id PK, session_id, instance, provider, role, start_ms, end_ms, end_reason)` + indexes `busy_ps (provider, start_ms)`, `busy_sid (session_id)`; `events(ts_ms, provider, kind)` + index `events_pt (provider, ts_ms)`; `calibrations(ts_ms, provider, window, pct_per_subagent_h, basis_h, background_pct_h, source)`.

Behavior (spec §1.2, §1.4–§1.7):
- **Every hook only enqueues** (O(1), never throws, never touches SQLite synchronously). A deferred coalesced flush (`setImmediate`) writes the queue in one transaction; `busy_timeout = 50 ms`; on `SQLITE_BUSY` the queue is kept and one retry is scheduled after 2 s (a one-shot timer, not periodic).
- The queue is bounded at 10 000 items; when full the oldest **reading** rows drop first, with one log line (review focus 4).
- Non-cloud providers: busy intervals and readings are ignored (`isCloud`), spec §1.4.
- **Lazy open** at the first flush or recompute while `cloudOn()`: create the directory, the file with mode **0600**, `PRAGMA journal_mode=WAL`, the schema, check `schema_version`. A newer version, or any open failure (path, permissions, disk, corrupt file) → a no-op recorder for this generation, seeds, one log line naming the path; the file is never deleted or rewritten.
- **Readings:** `onReading` writes one row per `st.windows` entry plus an `overall` row (`st.usedPct`, `st.state`, `st.resetsAt`, `st.planKey`). Throttle per provider+window (spec §1.5): write when `used_pct`, `state`, `resets_at_ms` or `plan_key` changed, or ≥ 5 min since the last write. `plan_key`/`session_id` pattern-checked, else NULL.
- **Busy:** open/close rows; `session_id` pattern-checked, else NULL (interval still recorded).
- **Events:** unthrottled, the fixed kinds only.
- **Recompute:** after a flush, if ≥ 5 min (`RECALIBRATE_MS`) since the last, query readings + busy within the 14-day lookback → `calibrate()` → cache; on throw keep the last cached calibration. `calibration()` returns the cache synchronously (initially `undefined` → pacing uses its seeds). A recompute slower than 50 ms logs once.
- **`calibrations` log:** append per provider×window when the value changed by more than 2% or its `source` changed (audit only; the router never reads it back).
- **Retention:** on open, one `DELETE` per table for rows older than **90 days**; the count logged only when > 0.
- **Cloud gate:** every enqueue, the lazy open and every recompute check `cloudOn()`. The one exception: a `close` busy event with reason `"cloud_off"` is accepted after the switch flips (spec §1.7).
- `flushSync()` drains the queue now (dispose); `close()` flushes and closes the DB.
- Constants: `RETENTION_DAYS = 90`, `QUEUE_MAX = 10_000`, `LOCK_TIMEOUT_MS = 50`, `BUSY_RETRY_MS = 2_000`, `RECALIBRATE_MS = 5 * 60_000`, `READ_THROTTLE_MS = 5 * 60_000`.

- [ ] **Step 1: Write the failing tests** — `test/history.test.ts`, temp paths only (`mkdtemp` under the OS tmpdir), fake clock, real `bun:sqlite`:
  - "creates the schema with mode 0600 and WAL; writes schema_version" / "a newer schema_version gives a no-op recorder" (seeds, one log line).
  - "a dump contains session ids only in busy.session_id" and "contains no model ids, detail text, tokens or URLs"; "a bad plan_key is stored as NULL"; "a session id failing the pattern is stored as NULL with the interval still recorded".
  - Readings throttle: "same values within 5 min → one row"; "a change in %, reset or plan → written"; "5 minutes later → written".
  - "busy rows carry the session id"; close reasons recorded; "a dispose close-out (unload)" and "a cloud_off close-out" (accepted after the switch flips).
  - "events are unthrottled and carry only the fixed kinds".
  - "cloud off → no file, no reads; on → resumes".
  - "hooks never throw and never touch SQLite synchronously" (spy: the file does not exist until the deferred flush runs).
  - **Real contention:** a second connection holds the write lock → the flush is kept and retried, no throw, no stall over `lockTimeoutMs`.
  - "an invalid or unwritable path, or a corrupt file → no-op recorder and seeds".
  - "a bounded queue drops the oldest readings first" (review focus 4; enqueue 10 001+ items, assert the drop and the single log line).
  - "retention deletes rows older than 90 days on open" (insert old rows via a second connection, reopen, assert).
  - "a recompute after a flush respects RECALIBRATE_MS"; "calibration() stays synchronous and cached"; "a failed recompute keeps the last cached calibration" (settle the failure injection at implementation — a deps seam for the lookback query, or a DB corrupted under it via a second connection; the assertion is: the previous cache survives and one log line is written).
  - "calibrations rows are appended on a change above 2% or a source change" (and not on a smaller change).
- [ ] **Step 2: Run — verify RED.** `bun test test/history.test.ts` → FAIL.
- [ ] **Step 3: Implement `src/history.ts`.** The only module importing `bun:sqlite`. `instanceId` arrives from the caller (task 6 generates it per plugin generation).
- [ ] **Step 4: Run — verify GREEN.** `bun test test/history.test.ts` passes, then the full suite + `tsc` green.
- [ ] **Step 5: Commit.** `git add src/history.ts test/history.test.ts && git commit -m "feat: consumption history recorder — the calibration store"`.

---

### Task 3: Board and router emission

**Files:**
- Modify: `src/types.ts` (`ProviderState`), `src/board.ts`, `src/router.ts:210` (the `started` call), `src/router.ts:227` (the catch-path `finished`)
- Test: `test/board.test.ts`, `test/router.test.ts`

**Interfaces:**
- Consumes: `HistoryHooks`, `BusyEndReason` (task 2); `BurnEstimate`, `Calibration` (task 1).
- Produces (tasks 5, 6 depend on these):
  - `types.ts`: `import type { BurnEstimate } from "./burn.ts"`; `ProviderState` gains
    `burn?: { weekly?: BurnEstimate; fiveHour?: BurnEstimate }`,
    `windowBaselines?: Record<string, { usedPct: number; readAtMs: number; resetsAt?: number }>`,
    `planKey?: string`.
  - `board.ts`: `started(sessionID: string, providerID: string, opts?: { subagent?: boolean }): void`; `finished(sessionID: string, reason?: BusyEndReason): void` (default `"idle"`); `closeOpenIntervals(reason: BusyEndReason): void`; constructor deps gain `history?: HistoryHooks`.
  - `router.ts`: unchanged public surface; the two call sites pass the new arguments.

Behavior (spec §1.2–§1.4, §2.4):
- **Busy intervals** (the board owns them; `Counted` gains `role` and `intervalId`, id = `randomBytes(8).toString("hex")` from `node:crypto`):
  - `started`, not counted yet → open (`onBusy open` with the session id, `role` from the flag, `atMs = now`).
  - `started`, already counted on the same provider → the interval stays open (idempotent, as the count is).
  - `started` on another provider → close the old interval `"moved"`, open a new one **with the same session id**.
  - `finished` → close `"idle"` (or the passed reason). The router's catch path (`router.ts:227`) passes `"failed"`.
  - Expiry (`expire()`) → close `"expired"` at `markedAt + maxRunningMs` — the board's own notion of when it stopped counting, not `now`.
  - `closeOpenIntervals(reason)` closes every open interval (dispose: `"unload"`; `/router cloud off`: `"cloud_off"`).
  - The board emits for every provider; `history` ignores non-cloud ones (spec §1.4 — the filter lives in history).
- **`onReading`:** at the end of `cloudState`, only when the read was **fresh** (the cache was not used): `history.onReading(providerID, finalSt, cell.readAt)` — after the mark overlay, so the recorded state is what the snapshot shows. Never for a cached snapshot.
- **`onEvent`** at the real transitions: `markExhausted` → `mark_set`; the snapshot's mark sweep deletes a mark → `mark_expired` (per deleted mark); the "ok" reading that ends a mark → `mark_cleared`; `noteQuotaError` → `quota_error` on entry (before its conditions), plus `contradiction_set` when a contradiction is recorded; `noteSuccess` when a contradiction existed → `recovery_verified`.
- **Every hook call wrapped in try/catch** — a throwing hook never breaks `snapshot`, `started`, `finished`, or routing.
- **`windowBaselines`** (B4's input): the board keeps, per provider+window, the most recent fresh reading `{ usedPct, readAtMs, resetsAt }` (`windowPrev` map, updated on every fresh cloud read, after the baseline is computed from the previous one). When assembling `st`, a window's baseline is exposed when the stored previous reading is **≥ 15 min old** (`BASELINE_MIN_AGE_MS = 15 * 60_000`) and its `resetsAt` matches the current window's **within 2 minutes** (same instance, §1.3's tolerance). It stays in memory — never written to the DB.
- **`burn` attachment:** in `cloudState`, `st.burn = history?.calibration()?.[providerID]` when defined.
- **`planKey`:** `SourceReading` gains `planKey?: string`; `cloudState` copies it to `st.planKey` (task 4 fills it from the sources).

- [ ] **Step 1: Write the failing tests** — `test/board.test.ts` (fake `HistoryHooks` recording calls) and `test/router.test.ts`:
  - "the subagent flag comes from parentID" (router test: `started` called with `{ subagent: true }` for a child session, `{ subagent: false }` for a primary).
  - Interval transitions: "start opens an interval carrying the session id"; "a re-start on the same provider is idempotent"; "a move closes 'moved' and opens the new interval with the same session id"; "finish closes 'idle'"; "the catch path closes 'failed'"; "expiry closes 'expired' at markedAt + maxRunningMs".
  - "onReading fires on fresh cloud reads only, never on cached snapshots".
  - "burn is attached from calibration()"; "windowBaselines are maintained": a baseline appears only at ≥ 15 min and only for a same-instance reading; a younger or reset-jumped previous reading exposes none.
  - "a throwing hook never breaks snapshot, started or finished".
  - "closeOpenIntervals closes every open interval with the reason".
  - Events: mark_set / mark_expired / mark_cleared / quota_error + contradiction_set / recovery_verified fire at their transitions and nowhere else.
- [ ] **Step 2: Run — verify RED.** `bun test test/board.test.ts test/router.test.ts` → FAIL.
- [ ] **Step 3: Implement** across `types.ts`, `board.ts`, `router.ts` per the behavior block.
- [ ] **Step 4: Run — verify GREEN.** Full suite + `tsc` green.
- [ ] **Step 5: Commit.** `git add src/types.ts src/board.ts src/router.ts test/board.test.ts test/router.test.ts && git commit -m "feat: board emits readings, busy intervals (with session ids), events and baselines"`.

---

### Task 4: Sources — precise % and plan keys

**Files:**
- Modify: `src/sources/claude.ts`, `src/sources/openai.ts`, `src/board.ts` (`SourceReading` — the `planKey` field itself lands with task 3; this task fills it)
- Test: `test/sources.test.ts`

**Interfaces:**
- Consumes: `SourceReading.planKey` (task 3).
- Produces: nothing new for other tasks (the readings rows carry `plan_key` from task 6's wiring onward).

Behavior (spec §1.8):
- **Claude precise %:** prefer `utilization_precise` for `five_hour`/`seven_day` and `percent_precise` for `limits[]` entries when the field is a finite number; else the integer field. Displayed numbers round as today. The fixture already carries both (`utilization: 9.0` / `utilization_precise: 8.9`; scoped `percent: 6` / `percent_precise: 5.1`).
- **Claude plan key:** from the credentials JSON the source already reads (`subscriptionType`, else `rateLimitTier`), pattern-checked against `PLAN_KEY_PATTERN`, else absent. **Verify which field exists in the live `~/.claude/.credentials.json` without printing the file** — a probe that prints only the field names present and whether their values match the pattern. If absent, ship without a Claude plan key.
- **OpenAI plan key:** `plan_type` from the usage body (the fixture has `"plan_type": "plus"`), pattern-checked, else absent.

- [ ] **Step 1: Write the failing tests** — `test/sources.test.ts`:
  - "prefers the precise percentage when present" (fixture: seven_day → 8.9, not 9.0; scoped fable cap → 5.1).
  - "falls back to the integer field when the precise field is absent or not finite".
  - "reads the claude plan key from the credentials file" (a credentials fixture carrying `subscriptionType`); "drops a plan key that fails the pattern"; "no credentials plan field → no plan key" (and the file contents are never logged — assert the log capture has no credential field).
  - "reads the openai plan_type as the plan key".
- [ ] **Step 2: Run — verify RED.** `bun test test/sources.test.ts` → FAIL.
- [ ] **Step 3: Implement** in the two sources; run the live-credentials probe (field names + pattern match only, never values of secrets — the plan-tier field itself may be printed).
- [ ] **Step 4: Run — verify GREEN.** Full suite + `tsc` green.
- [ ] **Step 5: Commit.** `git add src/sources/claude.ts src/sources/openai.ts test/sources.test.ts && git commit -m "feat: precise usage percentages and plan keys from the sources"`.

---

### Task 5: `src/pacing.ts` — the capacity-aware slot formula (B3, B4)

> Spec build step 6, run before the wiring (step 5) because the wiring imports this task's exported constants.

**Files:**
- Modify: `src/pacing.ts` (formula, constants, `fiveHourPace`, header comment)
- Test: `test/pacing.test.ts` (and `test/consumption.test.ts` only if it pins the old projection — checked: it does not)

**Interfaces:**
- Consumes: `ProviderState.burn` / `.windowBaselines` (task 3); `fiveHourCapFor`, `fiveHourBuffer` (existing, untouched).
- Produces (task 6 imports these exact exports): `DEFAULT_PCT_PER_SLOT_H` (3, now `export`ed), `DEFAULT_FIVE_HOUR_PCT_PER_SLOT_H` (8, new), `WEEKLY_PCT_PER_SLOT_H` (`{}`, now `export`ed), `FIVE_HOUR_PCT_PER_SLOT_H` (`{}`, new), plus the new `PACE_WAVE_H = 1`. Removed: `ROOM_PER_SLOT`, `WEEKLY_HORIZON_H`, `neededRate`, `landingCurve`.

Changes (spec Part 2; §A4–§A6 of the burst-pacing design stay):
- **Q resolution** (precedence: manual override → measured burn → seed):
  `weeklyQ(id, st) = WEEKLY_PCT_PER_SLOT_H[id] ?? st.burn?.weekly?.pctPerSubagentH ?? DEFAULT_PCT_PER_SLOT_H`;
  `fiveHourQ(id, st) = FIVE_HOUR_PCT_PER_SLOT_H[id] ?? st.burn?.fiveHour?.pctPerSubagentH ?? DEFAULT_FIVE_HOUR_PCT_PER_SLOT_H`.
  (The override maps also flow into `calibrate` via the wiring; applying them here too keeps them working when the DB is a no-op — same values, consistent.)
- **C5 (the 5-hour capacity, folds B1/B2):** `used5` = the `5-hour` window's `usedPct`, or 0 when absent; `T5 = clamp(hours to the 5-hour reset — or 5 when the window or its reset is absent, LANDING_TOLERANCE_H, 5)`; `C5 = floor(max(0, fiveHourCapFor(id) − used5) / (fiveHourQ(id, st) × T5))`.
- **The conserve line:** `line(τ) = min(landingLimitFor(id, hoursLeft(now)), weeklyTargetAt(resetsAt, lengthMs, τ) + band(τ))`, `band(τ) = CONSERVE_BAND_PCT × min(1, max(0, hoursLeft(τ))/24)` — the same band `weeklyPace` uses (§A5 taper kept). `landingLimitFor(id, hoursLeft)` is the released-aware limit landed at `1f04dd2`: a capped L (claude's 80 reserve) releases to 100 once the last 3 hours of the weekly window begin, gated on the hours left **now** — nothing aims at the released limit before the frame.
- **A_W (the weekly allowance):** `h = clamp(hours to the weekly reset, LANDING_TOLERANCE_H, PACE_WAVE_H)`; `A_W = floor(max(0, line(now + h·HOUR) − usedW) / (weeklyQ(id, st) × h))`.
- **`slotsFor(st, p, providerID, at, opts)`** — private; gains `st` (for B3 and burn); `pacingReport` passes it. Order (spec §2.3):
  1. `p.status !== "paced"` → 0
  2. overflow provider → 0
  3. `fiveHourBuffer(st, at, providerID) !== undefined` → **0** (B3: no phantom slot)
  4. contradiction → 1
  5. weekly reading expired (`weekly !== undefined && weekly.resetsAt !== undefined && weekly.resetsAt <= at`) → 1
  6. `p.mode === "conserve"` → 1 (the gate)
  7. no weekly window → `clamp(C5, 1, 15)`
  8. otherwise → `clamp(min(C5, A_W), 1, 15)`
  `cloudSlotsTotal = min(15, Σ slots)` unchanged; `pacingText` untouched.
- **B4 in `fiveHourPace`:** project from `st.windowBaselines?.["5-hour"]` — same window, same instance (the board already filtered by age and instance); `rate = (used − base.usedPct) / (at − base.readAtMs)`; flag conserve only when exhaustion falls **more than 30 minutes before the reset**: `used + rate × ((resetsAt − at)/HOUR − 0.5) ≥ 100`. No baseline → no projection. `st.prev` is no longer read here (it stays on the type for other readers).
- Header doc comment: the slot model is now "capacity the windows can carry, limited by the pace allowance, gated by the mode — measured from the consumption DB", pointing at the capacity-scaling spec.

- [ ] **Step 1: Rewrite the failing tests** — `test/pacing.test.ts`. Every changed expected value is **re-derived by hand in a comment** from §2.1–§2.3 at the seeds (Q = 3, Q5 = 8); no value may be copied from a run:
  - Changed slot values: "tight 5-hour" (claude 5h 80%) → **0** (B3); on-curve claude (5h 33% @2h left, weekly 62% @2d) → **2** (C5 = floor(47/16) = 2, A_W = floor((67.22 + 5 − 62)/3) = 3); empty provider at week start → **1** (A_W = floor(5.56/3) = 1, C5 = 2).
  - "the overflow provider is never a slot target even with measured burn" (review focus 3: openrouter with a big `burn` fixture → 0).
  - **Plan scaling (the owner's acceptance test):** identical readings with three `burn` fixtures — small (Q 5, Q5 40), 5× (Q 1, Q5 8), 20× (Q 0.25, Q5 2) — give **1 / 2 / 8** (§2.5). A fourth case: `burn` with `source: "override"` proves the measured/override layer reaches the formula; a fixture without `burn` proves the seed fallback.
  - **Invariant grid** (extends the existing one): over used5 × usedW × hoursLeft × Q × Q5 for claude and openai — I1 `slots ≤ max(1, C5)`; I2 `slots ≤ max(1, floor((L(id, hoursLeft) − usedW)/(Q × 0.5)))` (L time-dependent: claude's reserve releases to 100 in the last 3 hours — the bound mirrors the landed `landingLimitFor`); I4 paced and not blocked → `slots ≥ 1`; **I5 plan monotonicity:** for fixed readings, slots never decrease as Q or Q5 decreases; **I6:** conserve → ≤ 1, buffer-blocked → 0.
  - **The reserve release stays:** the built straddle test (`1f04dd2`: 3h05m → 3, 3h00m → 5, 2h55m → 5) is re-derived under A_W like every other slot test; the semantics (frame = last 3 hours, gated on the hours left now) carry into `line` unchanged.
  - **B4 tests:** move "projection from a previous reading flags exhaustion before reset" (line ~91) to `windowBaselines`: a 5-hour baseline ≥ 15 min old in the same instance projecting early exhaustion → conserve; the **weekly-fuller case** (the old bug: `st.prev` is the fuller weekly reading — the projection must now ignore `prev` entirely); a younger baseline → no projection; exhaustion within 30 min of the reset → not conserve.
  - **Landing simulations** (the existing harness at test/pacing.test.ts:297ff, `burn` set to `Q_set`): the four existing cases keep **re-derived** bounds (Q5 set small, e.g. 0.2, so C5 never binds); add the **large plan** (Q = 0.25, start 65: exhausted within [reset − 30m, reset], or not before the reset with used ≥ 98) and the **mis-measured plan** (Q_set 1.5, Q_true 3: exhausted no earlier than reset − 1h).
  - **New 5-hour simulation (B1):** Q5 = 4, cap 80, a fresh window, weekly not binding (Q tiny), 5-minute steps, the 5-hour baseline fed from the simulation's own history: C5 stays 4 (~16%/h) until the last half hour, usage ≈ 76% at reset − 15m, never 80, and the cap is not reached before reset − 30m. Hand-derived before running.
  - A missed bound is **reported back, not loosened** (spec Part 3).
- [ ] **Step 2: Run — verify RED.** `bun test test/pacing.test.ts` → FAIL on the new/changed expectations.
- [ ] **Step 3: Implement** the formula per the changes block.
- [ ] **Step 4: Run — verify GREEN.** `bun test test/pacing.test.ts` passes; full suite + `tsc` green. If a simulation bound is missed, stop and report (do not retune to pass).
- [ ] **Step 5: Commit.** `git add src/pacing.ts test/pacing.test.ts && git commit -m "feat: capacity-aware slots — C5/A_W from measured burn, B3/B4 folded in"`.

---

### Task 6: Wiring — options, index.ts, isolated.sh

> Spec build step 5, run after pacing (see the deviation note).

**Files:**
- Modify: `src/types.ts` (`Options.historyPath`), `src/options.ts`, `src/index.ts`, `scripts/isolated.sh`, `test/options.test.ts`, `test/index.test.ts` (only if a real-setup test would touch the real DB path)
- Consumes: `createHistory`, `History` (task 2); `DEFAULT_PCT_PER_SLOT_H`, `DEFAULT_FIVE_HOUR_PCT_PER_SLOT_H`, `WEEKLY_PCT_PER_SLOT_H`, `FIVE_HOUR_PCT_PER_SLOT_H` (task 5); `board.closeOpenIntervals` (task 3).

Changes:
- **`Options.historyPath: string`** — default `join(homedir(), ".local/share/opencode-tier-router/consumption.sqlite")`. Parsed exactly like `codexHome`: a non-empty string; `isRealLoginDir` → the same error shape ("must not be ~/.codex or ~/.claude or inside them …; the default is used") and the default (review focus 5).
- **`index.ts`:**
  - `instanceId = randomBytes(8).toString("hex")` per setup (plugin generation).
  - Construct `history` **before** the board, with `cloudOn: () => routerRef?.cloud() ?? parsed.options.cloud` (`let routerRef` assigned after `createRouter`; flushes happen on prompts, long after setup — no TDZ risk), `path: options.historyPath`, `maxRunningMs` from the options, `seeds: { weekly: DEFAULT_PCT_PER_SLOT_H, fiveHour: DEFAULT_FIVE_HOUR_PCT_PER_SLOT_H }`, `overrides: { weekly: WEEKLY_PCT_PER_SLOT_H, fiveHour: FIVE_HOUR_PCT_PER_SLOT_H }`, `log` to console.error.
  - `board` deps gain `history` (the hooks object).
  - **Dispose** (the cleanup `index.ts` returns): `board.closeOpenIntervals("unload")` → `history.flushSync()` → `history.close()`, after the stream stops.
  - **`/router cloud off`:** in the command handler, after `await router.setCloud(on)`: `if (on === false) board.closeOpenIntervals("cloud_off")` — history accepts that close-out after the flip (spec §1.7).
- **`scripts/isolated.sh`:** follow the `CODEX_HOME_DIR` pattern (env at line ~76, use at line ~109): pass `HISTORY_DB=$dir/state/history/consumption.sqlite` and add `historyPath: env.HISTORY_DB` to the plugin options block, so live-test readings never land in the real calibration data. The lazy open creates the directory.
- **Test-safety:** audit `test/index.test.ts` (it runs the real `plugin.setup`); if any case could flush with cloud on, pass a temp `historyPath` in that case's options. Then verify: `bun test` leaves `~/.local/share/opencode-tier-router/consumption.sqlite` uncreated (`test ! -e …`).

- [ ] **Step 1: Write the failing tests** — `test/options.test.ts`: "historyPath defaults under ~/.local/share/opencode-tier-router"; "historyPath overrides"; "a historyPath inside ~/.claude or ~/.codex is rejected with the default used" (review focus 5, mirroring the codexHome tests); "a non-string or empty historyPath is an error". `test/index.test.ts` (fakes): "dispose closes open intervals ('unload') and the DB"; "`/router cloud off` closes open intervals ('cloud_off')"; "the board receives the history hooks"; "a throwing history never breaks setup or a prompt".
- [ ] **Step 2: Run — verify RED.** `bun test test/options.test.ts test/index.test.ts` → FAIL.
- [ ] **Step 3: Implement** per the changes block.
- [ ] **Step 4: Run — verify GREEN.** Full suite + `tsc` green; then `test ! -e ~/.local/share/opencode-tier-router/consumption.sqlite` passes (the test run created nothing real).
- [ ] **Step 5: Commit.** `git add src/types.ts src/options.ts src/index.ts scripts/isolated.sh test/options.test.ts test/index.test.ts && git commit -m "feat: wire the consumption history — option, hooks, dispose, isolated.sh"`.

---

### Task 7: `scripts/consumption-history.ts` — the reader

**Files:**
- Create: `scripts/consumption-history.ts`
- Test: `test/consumption-history.test.ts`

**Interfaces:**
- Consumes: `bun:sqlite` (read-only); `calibrate`, `BURN` (task 1); `fiveHourCapFor` (policy, for `--landing`'s 5-hour cap).
- Produces: the audit tooling; nothing imports it except tests.

Behavior (spec §1.9, revision 3):
- **Read-only and never creates the file:** `new Database(path, { readOnly: true })`; a missing or empty DB prints one line ("no history yet") and exits 0. The path defaults to `~/.local/share/opencode-tier-router/consumption.sqlite`, overridable with `--path`.
- **Default view:** per provider and window: read time, reading age, used %, reset, state, plan key.
- **`--busy`:** subagent and primary hours per provider per day — the aggregate, **without** session ids.
- **`--intervals`:** the raw interval rows — start, end, provider, role, end reason, instance, **session id** — as a table or `--json`. This is the join-ready export for the later attribution against `opencode.db`. No `--session` filter (YAGNI until the attribution tool exists).
- **`--events`:** the mark and contradiction story.
- **`--calibration [--at <ms>]`:** runs the **same** `burn.calibrate` over the DB at that time (default: now), printing Q, Q5, basis, background and source per provider×window. Rows are pre-filtered to `readAtMs ≤ at`; busy intervals ending after `at` are excluded, open ones truncated at `min(at, start + maxRunningMs)` (maxRunningMs = 120 min default, `--max-running-minutes` to override). This reproduces exactly what the router used.
- **`--landing`:** per weekly and 5-hour window instance (provider + window + `resets_at`): when usage first reached ≥ 99% (or the provider's 5-hour cap, via `fiveHourCapFor`) against `resets_at`, and the % at the reset. This answers "did it land at ±30m?" and "why did the budget run dry?".
- **Filters:** `--provider`, `--since/--until` (ISO or ms). **Output:** `--json` for every view.
- Testable structure: the query/format functions are exported from the script (or a small `src/` helper the script imports — settle at implementation; the test imports whichever holds them).

- [ ] **Step 1: Write the failing tests** — `test/consumption-history.test.ts` (build a fixture DB with `createHistory` at a temp path + fake hooks, or direct inserts):
  - "table shape and filters, --json" per view; "an empty or missing file prints 'no history yet' and exits 0" (and creates nothing).
  - "--calibration equals burn.calibrate on the same rows" (run both at the same `--at`).
  - "--intervals --json includes session_id; --busy does not" (revision 3).
  - "--landing on a fixture week" (a window that lands on time and one that runs out early).
- [ ] **Step 2: Run — verify RED.** `bun test test/consumption-history.test.ts` → FAIL.
- [ ] **Step 3: Implement** the script.
- [ ] **Step 4: Run — verify GREEN.** Full suite + `tsc` green.
- [ ] **Step 5: Commit.** `git add scripts/consumption-history.ts test/consumption-history.test.ts && git commit -m "feat: consumption-history reader — audit, calibration replay and landing checks"`.

---

### Task 8: Docs and the live check

**Files:**
- Modify: `README.md`, `skills/provider-consumption/SKILL.md`, `test/live/README.md` (the `src/pacing.ts` header comment landed with task 5)

Changes (spec Part 5):
- **`README.md`:** the pacing section — slots are capacity from measured burn (C5, A_W, the conserve gate), Q/Q5 measured from the consumption DB with seeds and the override knobs as fallbacks. A short **"Consumption history"** section: what is recorded (readings, busy intervals with session ids, events), where (`historyPath`, default `~/.local/share/opencode-tier-router/consumption.sqlite`), 90 days, the allowlist (session ids in `busy.session_id` only; no models/content/tokens), the cloud-off gate, and the reader script with one example per view.
- **`skills/provider-consumption/SKILL.md`:** the `N slots` row — per-provider slots in the PACE block come from the capacity model; the dispatch line states `cloudSlotsTotal` as the orchestrator's single signal.
- **`test/live/README.md`:** the post-release live check (spec Next steps, step 8):
  - the DB at the default path exists with mode 0600 and grows with activity;
  - a dump grep for `key|token|bearer|http|@` and for model-id fragments (`claude-|gpt-|qwen|opus|sonnet`) finds **nothing**;
  - `ses_` appears, and only in `busy.session_id` (revision 3);
  - `scripts/consumption-history.ts --calibration` shows plausible Q and Q5 after a few subagent-hours;
  - record the first measured values in the capacity-scaling spec.
  - Also note the `isolated.sh` `historyPath` so live checks never touch the real DB.

- [ ] **Step 1: Update the three docs.**
- [ ] **Step 2: Verify.** `bun test && bunx tsc --noEmit` green; re-read the README pacing section against the shipped `slotsFor` for drift.
- [ ] **Step 3: Commit.** `git add README.md skills/provider-consumption/SKILL.md test/live/README.md && git commit -m "docs: capacity scaling — README, consumption skill, live check"`.
- [ ] **Step 4: Whole-branch review (native execution's single review gate).** Dispatch the qa agent on the full branch diff (`main...HEAD` for this feature's commits) before any merge/deploy decision. Report findings; fix or file them per severity.

---

## After the build (owner decisions, not in this plan)

- **Deploy:** the branch is unmerged; the live router runs the deployed plugin at `3ef2613`. Merge/deploy is the owner's call.
- **Calibration acceptance:** after a few hours of live subagent work, check `--calibration` and `--landing` (the owner's "exhaust at reset ±30m" is now measurable after the fact); record the first measured Q/Q5 in the spec.
- Carried open items, untouched by this plan: the capacity skill's "cloud has no slot count" line vs the PACE slots (pre-existing finding), Q2 (Claude reserve release) and Q3 (per-provider steering).