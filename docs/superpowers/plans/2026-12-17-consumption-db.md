# Consumption History DB Implementation Plan (rev. 1 — after architect review 2026-12-17)

> **SUPERSEDED 2026-12-21. Do not execute.** The DB is redesigned as the slot-calibration store in `docs/superpowers/specs/2026-12-21-capacity-scaling-design.md` Part 1. Its tasks are merged into that spec's "Next steps for the implementing agent": Task 1 → step 2, Task 2 → step 3, Task 3 → step 7, Task 4 → step 8. Kept as a build-order reference only.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Record every provider reading and router lifecycle event into a local SQLite file, so consumption can be analysed over time and the "why did the budget run dry" question becomes answerable.

**Architecture:** SQLite lives outside policy and pacing, behind a recorder (`src/history.ts`). Readings are recorded by the plugin wrapper around the board; **lifecycle events are emitted from the actual transitions inside `board.ts`/`router.ts` via an injected `onEvent` hook** (a wrapper cannot observe mark expiry or early clearance). All writes — including events — are gated on the runtime cloud switch. A DB failure degrades to a no-op recorder; routing never notices.

**Tech Stack:** TypeScript, Bun (`bun:sqlite`, built in — no new dependency), `bun test`.

**Spec:** `docs/superpowers/specs/2026-12-17-consumption-db-design.md`. Depends on the pacing build's board work (its Task 3 touches the same files); where the pacing hooks do not exist yet, this plan's tasks stand alone — the `onEvent` hook is additive.

## Global Constraints

- Branch `feat/consumption-db` from `main`; ships in the same `v0.4.0` tag as the pacing build.
- `src/index.ts` stays the only importer of `@opencode/plugin`.
- The DB lives at `~/.local/share/opencode-tier-router/consumption.sqlite`, created with mode `0600`, on first write — never anywhere else; tests use temp paths only.
- **Allowlisted data only:** timestamps, provider ids, window names, percentages, states (enum), reset times, and a fixed set of event kinds. No free-text `detail` strings (the sanitiser does not remove arbitrary keys or emails), no tokens, keys, emails, URLs.
- `cloud: false` (the runtime switch, including `/router cloud off`) → the recorder is inert: no lazy open, no reads, no writes, events dropped. A DB failure logs once per run per error kind and never affects routing.
- TDD; `bun test` + `bunx tsc --noEmit` green after every task; one commit per task; files staged by name; no push.

## Review Focus

- Throttling must bound the file: prompt-per-snapshot cannot produce thousands of rows (changed-value or ≥5-minute rule per provider+window), and a **reset-time change** counts as a change even when the percentage is identical. Pinned by Task 1 tests.
- A failing or locked DB (real contention, disk full, invalid path) must never break routing or status, and open failures degrade to a no-op recorder. Pinned by Task 1 tests (including a second-process lock test).
- Events come from real transitions only: mark set, mark expiry, early mark clearance, quota error, and **successful inference completion** — prompt admission and idle events are not success. Pinned by Task 2 tests.
- The runtime cloud switch gates everything, including events; flipping it off then on must not resurrect stale state. Pinned by Task 2 tests.
- Fresh readings are distinguishable from cached ones in the data (a row says when the reading was taken, not only when it was written). Pinned by Task 1 tests.

---

### Task 1: Recorder (`src/history.ts`)

**Files:** Create `src/history.ts`, `test/history.test.ts`.

**Interfaces:**
- Produces:
  ```ts
  export type HistoryDb = {
    recordReading(providerID: string, state: ProviderState, readAtMs: number, at: number): void
    recordEvent(providerID: string, kind: "mark_set" | "mark_expired" | "mark_cleared" | "quota_error" | "success", at: number): void
    close(): void
  }
  export function openHistory(path: string, opts?: { now?: () => number; retentionDays?: number; lockTimeoutMs?: number }): HistoryDb
  ```
  `openHistory` returns a **no-op recorder** (never throws) when the file cannot be opened.
- Schema (created on open, mode 0600):
  - `readings(ts_ms INTEGER, provider TEXT, window TEXT, used_pct REAL, resets_at_ms INTEGER, state TEXT, read_at_ms INTEGER)` — `window` is the window name or `"overall"`; `read_at_ms` distinguishes a cached observation from a fresh one (`ts_ms - read_at_ms` is the age at write).
  - `events(ts_ms INTEGER, provider TEXT, kind TEXT)` — kinds are the enum above; **no detail text**.
  - Indexes: `readings(provider, window, ts_ms)`, `events(provider, ts_ms)`.
- Throttle: per `provider|window`, write when `used_pct`, `state` or `resets_at_ms` changed since the last write, or ≥ 5 minutes passed (`opts.now`). `recordEvent` is never throttled.
- Retention: on open, delete rows with `ts_ms < now - retentionDays*86400_000` (default 90); log the count only when > 0.
- Locking: `lockTimeoutMs` bounded (default 1000); a busy database degrades to skipped writes, logged once.
- Every public method wrapped: errors swallowed after one `console.error("[tier-router] history:", …)` per run per error kind.

- [ ] **Step 1: Write failing tests** (temp path; fake `now`): schema created with 0600; reading writes overall + window rows with `read_at_ms`; throttle — same values within 5 min → one row; changed `used_pct` → written; **changed `resets_at_ms` alone → written**; 5 min later same value → written; events unthrottled; retention deletes old rows on open; invalid path → no-op recorder, methods never throw; **real contention**: a second connection holding a write lock within `lockTimeoutMs` → writes skipped, no throw.
- [ ] **Step 2: Run** `bun test test/history.test.ts` — fail. **Step 3: Implement.** **Step 3: Full suite + tsc green.** **Step 4: Commit** `feat: consumption history recorder`.

### Task 2: Emission points and the runtime cloud gate

**Files:** Modify `src/board.ts` (an `onEvent` hook in the constructor deps, fired at the real transitions: mark set, mark expiry in `expire`/prune, early clearance in `cloudState`, and the quota-mark path), `src/router.ts` (quota error → `quota_error`; successful inference completion → `success` — the completion point the router already observes, not prompt admission and not idle), `src/index.ts` (build the recorder; wrap only `snapshot` for readings; pass `onEvent` into the board), Test `test/history.test.ts` or `test/board.test.ts` + a wiring test with fakes.

- Produces: readings recorded after each snapshot for every provider with windows or state; events for the five kinds; **all of it inert while the runtime cloud switch is off** — checked lazily at each call (the switch can flip via `/router cloud off` mid-run), and no file is created while off.

- [ ] **Step 1: Write failing tests**: fake board transitions emit the right events (mark set/expiry/clearance); a quota error emits `quota_error`; a completed turn emits `success` (and an admitted prompt that never completes emits nothing); with cloud off nothing is written and no file exists; flipping cloud on resumes writes; a throwing recorder does not break `snapshot` or routing.
- [ ] **Step 2: Run** — fail. **Step 3: Implement.** **Step 3: Full suite + tsc green.** **Step 3: Commit** `feat: consumption history wired into the plugin`.

### Task 3: Reader script

**Files:** Create `scripts/consumption-history.ts`.

**Interfaces:** `bun scripts/consumption-history.ts [--db <path>] [--provider <id>] [--since 7d|YYYY-MM-DD] [--until ...] [--json]` — default db path as above; prints per provider+window a time-ordered table (written ts, reading age, used %, resets, state) or `--json` rows; empty/missing file → one line "no readings yet", exit 0.

- [ ] **Step 1: Write failing tests** (`test/consumption-history.test.ts`: fixture db via the recorder itself or SQL; assert table shape, filters, `--json`, empty case, missing-file case).
- [ ] **Step 2: Run** — fail. **Step 3: Implement.** **Step 3: Full suite + tsc green.** **Step 3: Commit** `feat: consumption-history reader script`.

### Task 4: Live check (controller-assisted)

- [ ] **Step 1:** After the release lands, confirm the live db exists at the pinned path with mode 0600, grows with router activity, contains no secret-looking strings (`grep -iE 'key|token|bearer|http|@'` over a dump → nothing), and the reader prints this week's claude/openai rows. Record in `test/live/README.md` under "Consumption history, 2026-12-17".
- [ ] **Step 2: README:** one paragraph on the db (what, where, retention, how to read it). **Commit** `docs: consumption history in README`.
