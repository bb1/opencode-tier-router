# Consumption History DB Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Record every provider reading and router event the plugin sees into a local SQLite file, so consumption can be analysed over time and the "why did the budget run dry" question becomes answerable.

**Architecture:** A thin recorder (`src/history.ts`) wraps the board the plugin already uses: readings after each snapshot, events alongside the contradiction lifecycle. Writes are throttled and best-effort — a DB failure is logged, never routed around. A read-only script queries the file.

**Tech Stack:** TypeScript, Bun (`bun:sqlite`, built in — no new dependency), `bun test`.

**Spec:** `docs/superpowers/specs/2026-12-17-consumption-db-design.md`. Depends on the pacing build's board events (Task 3 there: `noteQuotaError`/`noteSuccess`); if those do not exist yet, the recorder subscribes to the same points via the wrapped board and the dependency is noted in the commit.

## Global Constraints

- Branch `feat/consumption-db` from `main`; ships in the same `v0.4.0` tag as the pacing build.
- `src/index.ts` stays the only importer of `@opencode/plugin`.
- The DB lives at `~/.local/share/opencode-tier-router/consumption.sqlite` — created on first write, never anywhere else; tests use a temp path only.
- No secrets: only timestamps, provider ids, window names, percentages, states, reset times and the already-sanitised `detail` strings. No tokens, keys, emails, URLs beyond what `describeError` leaves.
- `cloud: false` → no writes. A DB failure logs once per run and routing continues unaffected.
- TDD; `bun test` + `bunx tsc --noEmit` green after every task; one commit per task; files staged by name; no push.

## Review Focus

- Throttling must bound the file: prompt-per-snapshot cannot produce thousands of rows (the 5-minute/changed-value rule). Pinned by Task 1 tests.
- A failing DB (disk full, locked) must never break routing or status. Pinned by Task 1 + Task 2 tests.
- Retention deletes only old rows and only on open. Pinned by Task 1 tests.
- The reader prints numbers, never secrets, and works on an empty file. Pinned by Task 3 tests.

---

### Task 1: Recorder (`src/history.ts`)

**Files:** Create `src/history.ts`, `test/history.test.ts`.

**Interfaces:**
- Produces:
  ```ts
  export type HistoryDb = {
    recordReading(providerID: string, state: ProviderState, at: number): void
    recordEvent(providerID: string, kind: "quota_error" | "success" | "mark_set" | "mark_expired", detail: string, at: number): void
    close(): void
  }
  export function openHistory(path: string, opts?: { now?: () => number; retentionDays?: number }): HistoryDb
  ```
- Schema (created on open): `readings(ts_ms INTEGER, provider TEXT, window TEXT, used_pct REAL, resets_at_ms INTEGER, state TEXT, detail TEXT)` + index `(provider, window, ts_ms)`; `events(ts_ms INTEGER, provider TEXT, kind TEXT, detail TEXT)`. One `readings` row per window of `state.windows` plus one `overall` row (window `"overall"`, `used_pct = state.usedPct`, `state = state.state`, `detail = state.detail`, `resets_at_ms = state.resetsAt`).
- Throttle: per `provider|window`, write when `used_pct`/`state` changed since the last write or ≥ 5 minutes passed (`opts.now`). `recordEvent` is never throttled.
- Retention: on open, `DELETE` rows with `ts_ms < now - retentionDays*86400_000` (default 90); log the count only when > 0.
- All operations synchronous (`bun:sqlite`); every public method wrapped: errors are swallowed after one `console.error("[tier-router] history:", …)` per run per error kind.

- [ ] **Step 1: Write failing tests** (temp file path; fake `now`): schema created; reading writes overall + window rows; throttle (same values within 5 min → one row; changed value → written; 5 min later same value → written); events unthrottled; retention deletes old rows on open and keeps new; a closed/locked db file makes methods no-ops without throwing (simulate by passing an invalid path and asserting no throw).
- [ ] **Step 2: Run** `bun test test/history.test.ts` — fail. **Step 3: Implement.** **Step 4:** suite + tsc green. **Step 4b: Commit** `feat: consumption history recorder`.

### Task 2: Wiring into the plugin

**Files:** Modify `src/index.ts`; Test `test/index.test.ts` or a new `test/history-wiring.test.ts` with a fake board.

**Interfaces:**
- Consumes: Task 1 `openHistory`; the board passed to `createRouter` and to `statusText`.
- Produces: `index.ts` wraps the board once: `snapshot` results feed `recordReading` for every provider; the quota-error and success points (wherever the pacing build's `noteQuotaError`/`noteSuccess` are called, or their equivalents) feed `recordEvent`. With `cloud: false` no `openHistory` call happens (no readings exist). DB path: `join(homedir(), ".local/share/opencode-tier-router/consumption.sqlite")`.

- [ ] **Step 1: Write failing tests**: fake board snapshot → rows appear for each provider with windows; `cloud: false` → no file created; a recorder that throws → snapshot still returns and routing continues.
- [ ] **Step 2: Run** — fail. **Step 3: Implement.** **Step 4:** suite + tsc green. **Step 4b: Commit** `feat: consumption history wired into the plugin`.

### Task 3: Reader script

**Files:** Create `scripts/consumption-history.ts`.

**Interfaces:** `bun scripts/consumption-history.ts [--db <path>] [--provider <id>] [--since 7d|YYYY-MM-DD] [--until ...] [--json]` — default db path as in Task 2; prints per provider+window a time-ordered table (ts, used %, resets, state) or, with `--json`, the rows; empty file → a one-line "no readings yet" and exit 0.

- [ ] **Step 1: Write failing tests** (`test/consumption-history.test.ts`: run the script against a fixture db via `Bun.spawn` or import the query function; assert table shape, filters, `--json`, empty case).
- [ ] **Step 2: Run** — fail. **Step 3: Implement.** **Step 4:** suite + tsc green. **Step 4b: Commit** `feat: consumption-history reader script`.

### Task 4: Live check (controller-assisted)

- [ ] **Step 1:** After the release lands, confirm the live db exists at the pinned path, grows with router activity (`router_status` calls), contains no secret-looking strings (`grep -iE 'key|token|bearer|http'` over a dump → only sanitised detail), and the reader prints this week's claude/openai rows. Record in `test/live/README.md` under "Consumption history, 2026-12-17".
- [ ] **Step 2:** README: one paragraph on the db (what, where, retention, how to read it). **Commit** `docs: consumption history in README`.
