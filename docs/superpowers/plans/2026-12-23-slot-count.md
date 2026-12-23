# Slot caps count running sessions — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A local host never gets a new session through the router while `slots` sessions already run there, also across tool calls, reloads, restarts and project directories.

**Architecture:** At every routing decision the board reads OpenCode's own session list (`busy > idle` means running). A process-wide map of the router's own fresh decisions ("placements") covers the short gap until OpenCode records a session as running. `recount` computes one number per host; `choose()` stays pure and compares it.

**Tech Stack:** TypeScript, Bun (`bun test`, `bun run typecheck`), `@opencode/plugin`; OpenCode 2.6.7.

**Spec:** `docs/superpowers/specs/2026-12-23-slot-count-design.md` (approved). Spikes S1–S3 passed on 2026-12-23.

## Global Constraints

- `choose()` stays pure. No `await` between `board.recount()` and `board.place()` in `routeSession`.
- No change to the ranking, cloud routing, refusal wording or the consumption history. `count` in `routeSession` keeps using `board.counted()`; never merge it with `board.holds()`.
- Record read: `ctx.session.list`, 100 per page, newest `updated` first, stop at the first row older than `maxRunningMinutes`; 2 s in total; never throws; no `directory`, no `archived` filter.
- Placement life: 60 s. Key: `Symbol.for("opencode-tier-router/placements/v1")` on `globalThis`.
- Corridor stays at `slots: 1`. No config edits. No new dependency.
- Never touch the live service, `~/.config/opencode`, `~/.local/share/opencode`, or the live worktree `~/.local/share/opencode-tier-router/plugin` (touching it reloads the plugin). No GPU host, no cloud model.

## Facts from the spikes

- `ctx.session.list({ limit, order, cursor })` resolves to `{ data: SessionInfo[], cursor: { previous?: string | null, next?: string | null } }`. Pass `cursor.next` back as `cursor`.
- Running is `time.busy !== undefined && time.busy > (time.idle ?? 0)`. Success, error and stop all set `idle`.
- `busy` appears 11–17 ms after the `prompt` hook returns.
- A row keeps `tier/<name>` as its model when the client re-sends it; only `switchModel` changes it.
- On the live table a page takes about 12 ms. The busiest two hours so far held 81 sessions, so one page.
- The shell tool is called `shell`, not `bash`.

## Review Focus

- **A session list of an unexpected shape** (no `data`, rows without `time` or `model`): skip bad rows, fall back on a bad envelope, never fail a prompt. (Task 1)
- **A slow or hanging session list:** a prompt waits at most 2 s, then routes on the old counts. (Tasks 1, 2)
- **Two snapshots finishing out of order:** the older read must not bring back an ended session. (Task 2)
- **A cursor that never ends or repeats:** paging stops at the time limit or when `next` equals the cursor just used. (Task 1)
- **A stream that drops between snapshot and recount:** corridor falls back to sessions; a stale in-flight number must not linger. (Task 2)

---

### Task 1: The record and the placements

**Files:**
- Create: `src/sessions.ts`, `test/sessions.test.ts`

**Interfaces (produces):**

```ts
export type SessionRow = { id: string; providerID: string; busy?: number; idle?: number; updated: number }
export type SessionRecord = ReadonlyMap<string, SessionRow>
export type SessionPage = { data: readonly unknown[]; cursor?: { next?: string | null } }
export interface SessionSource {
  /** Undefined when the list could not be read. Never rejects. */
  read(): Promise<SessionRecord | undefined>
  /** The last finished read failed. */
  failing(): boolean
}
export function sessionSource(deps: {
  list(input: { limit: number; order: "desc"; cursor?: string }): Promise<SessionPage>
  now(): number; maxIdleMs: number; timeoutMs?: number /* 2000 */; log(line: string): void
}): SessionSource

export type Placement = { providerID: string; at: number }
export type Placements = Map<string, Placement>
export const PLACEMENT_MS = 60_000
export function sharedPlacements(): Placements

/** sessionID → provider. Drops expired placements from `placements` when `record` is given. */
export function runningOn(record: SessionRecord | undefined, own: ReadonlyMap<string, string>, placements: Placements, now: number, maxIdleMs: number): Map<string, string>
```

- [ ] **Step 1: Failing tests for `sessionSource`:** one page when the first page holds an old row (`list` called once); a second page with the returned cursor when all 100 rows are recent; stops when `next` is null or equals the cursor just used; malformed rows are skipped, the good ones kept; `data` not an array → `undefined`; a rejection → `undefined`; a `list` that never settles → `undefined` after `timeoutMs`; two failures → one log line, a success, then a failure → a second line; `failing()` follows. Log text: `[tier-router] session list not readable: <describeError>; slots use the router's own count`.
- [ ] **Step 2: Failing tests for `runningOn`,** `now = 1_000_000_000`:
  - `busy > idle` counts on the row's provider; `idle >= busy` and a row without `busy` do not.
  - A running row with `updated` older than `maxIdleMs` does not count.
  - A placement 59 s old wins over the row's provider; at 60 s the row's provider counts.
  - `idle >= placement.at` → the placement does not count.
  - A running row on provider `tier` counts on its placement's provider even when that is older than 60 s; without a placement, nowhere.
  - An expired placement of a session that is not running is deleted from the map; one of a running session stays.
  - `record` undefined → `own` plus placements under 60 s, a placement winning over `own`; nothing is deleted.
  - Each session appears once.
- [ ] **Step 3:** Run `bun test test/sessions.test.ts`; expected: FAIL (module missing).
- [ ] **Step 4:** Implement. Use `bounded` from `src/sources/bounded.ts` for the time limit and `describeError` for the log. `sharedPlacements` creates the map once.
- [ ] **Step 5:** Test (`sharedPlacements() === sharedPlacements()`), run, typecheck; expected PASS. Commit `feat: read running sessions from OpenCode's session list`.

### Task 2: The board counts sessions

**Files:**
- Modify: `src/board.ts`, `src/types.ts`
- Test: `test/board.test.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces: constructor deps `sessions?: SessionSource`, `placements?: Placements` (default: a new map); methods `place(sessionID: string, providerID: string): void`, `unplace(sessionID: string): void`, `holds(sessionID: string): string | undefined`; `ProviderState.used?: number` replaces `ours`.

Rules:
- `snapshot` awaits `sessions.read()` after the other reads have settled. Reads are numbered at their start; a result (also a failed one) is stored only if no later-started read has been stored.
- `recount` sets the session count of each provider from `runningOn(...)`, with `own` taken from `started`/`finished`.
- `recount` re-reads a stream provider's `counts()` unless it is in quiet hours. Connected: `hostBusy = total`, `used = max(sessions, ours)`. Not connected or quiet: both fields are removed.
- `running = max(hostBusy ?? 0, sessions)` and `source` as today.
- `holds` uses `runningOn` as well. `counted` is unchanged.
- The `expire` log line becomes `[tier-router] busy interval expired: session … on … after … min`.

- [ ] **Step 1: Failing tests:** `used` is 1 with one running session and `ours` 0; `used` is 0 with three foreign requests and no session, `running` 3; a new board over the same list counts the same; two boards sharing one `placements` map see each other's `place`; a session ending as `failed` or `interrupted` is gone on the next snapshot; a session with no `started` call counts; out-of-order reads keep the newer record; a failed read falls back to `started` counts; a stream that disconnects between `snapshot` and `recount` leaves `used` and `hostBusy` undefined; `holds` and `counted` differ for a session only in the record.
- [ ] **Step 2:** Run; expected FAIL. **Step 3:** Implement. **Step 4:** Rename `ours` in existing board tests without changing other expectations; run `bun test test/board.test.ts`; expected PASS. The typecheck fails until Task 3, so commit both tasks together.

### Task 3: The gate, the router and the texts

**Files:**
- Modify: `src/policy.ts`, `src/router.ts`, `src/status.ts`
- Test: `test/policy.test.ts`, `test/router.test.ts`, `test/status.test.ts`, `test/consumption.test.ts`; create `test/slots.test.ts`

**Interfaces:**
- Consumes: `used`, `place`, `unplace`, `holds`.
- Produces: `export const slotsUsed = (st: ProviderState): number => st.used ?? st.running` in `src/policy.ts`, used by the gate, the routing note, the refusal and the status.

Rules:
- `held === providerID` → the slot check passes, whatever the count. Else busy when `slotsUsed(st) >= slots`. The `− 1` goes away.
- `routeSession`: `held = board.holds(sessionID)`; `count` uses `board.counted(sessionID)`. After `choose` and before any await, every route except the idle one calls `board.place`. The failure path calls `board.unplace` for the same routes, also where `count` is false. `onIdle` calls `finished` and `unplace`.
- Status with a stream: `running <used>/<slots> (host <total>)`.

- [ ] **Step 1: Rewrite the old-rule tests** in `test/policy.test.ts`: 763 → a host with `used` 3 of 3 is full for a session that does not hold it; 782 and 791 → a holder stays, at 3/3 and at 4/3; 391 → the holder stays at `2/1` too. Every other expectation must hold; if one does not, stop and report it.
- [ ] **Step 2: Failing tests in `test/slots.test.ts`:** real `LimitBoard` and `createRouter`, a fake stream and a fake session list. Spec "Testing" 1–8 and 11, one test each, with these results: refusals read `mid unavailable: all local slots busy: corridor-inference 1/1`; the follow-up at 3/1 keeps its model and is sticky; `onCapped` for a woken session calls `place` and emits no `onBusy` "open".
- [ ] **Step 3:** In `test/status.test.ts`: three sessions, no request in flight → `running 3/1 (host 0)`.
- [ ] **Step 4:** Run; expected FAIL. Implement. Run `bun test` and `bun run typecheck`; expected: all PASS. `test/router.test.ts` 1082 and 1335 pass unchanged.
- [ ] **Step 5:** Commit `fix: slot caps count running sessions, not requests in flight`.

### Task 4: Wiring and documents

**Files:**
- Modify: `src/index.ts`, `test/index.test.ts`, `README.md`, `test/live/README.md`, and the specs named in the spec's "Documents to update with the build"

- [ ] **Step 1: Failing tests** in `test/index.test.ts` (fake `ctx.session.list` returning the page shape above): a launch is refused when the list shows a session running on the only slot; setup run twice (reload) still refuses; a rejecting `list` still routes, and `router_status` shows the warning `session list not readable; slots use the router's own count`.
- [ ] **Step 2:** Wire `sessionSource` (`maxIdleMs = maxRunningMinutes * 60_000`) and `sharedPlacements()` into the board; add the warning to `statusText`. Clear the shared map in the test file's `beforeEach`.
- [ ] **Step 3:** Update the `prompt` hook comment and every document the spec lists. Set the spec's status to built, and record there the spike results and that the read takes about 12 ms per page.
- [ ] **Step 4:** `bun test`, `bun run typecheck`; expected PASS. Commit `feat: wire the session record; docs`.

### Task 5: Live checks (after the code review)

**Files:**
- Create: `scripts/fake-host.ts`; modify: `scripts/isolated.sh` (`--fake-host <url>`), `test/live/README.md`

- [ ] **Step 1:** `scripts/fake-host.ts`: OpenAI-compatible streaming chat on 127.0.0.1 for both providers, `/slots`, and `/api/events` in the wire format of `src/eventstream.ts`, with scripted replies (text, `shell` tool call, `subagent` tool call, slow, error). `/tmp/opencode/slot-spikes/fake-model` is a starting point.
- [ ] **Step 2:** Run the spec's live checks 1–8, and wrapper checks 2–5 of `2026-12-22-subagent-refusal-design.md`. Check 6 needs a managed server on isolated XDG directories; prove the isolation as in the spikes first.
- [ ] **Step 3:** Record each result in `test/live/README.md`, failures included, and correct the wrong reason at the end of the 2026-12-22 section. Commit `test: live checks for slot counts and the subagent wrapper`.

Release (version, tag, moving the live worktree) is not part of this plan's tasks: it needs the owner, because it reloads the plugin.
