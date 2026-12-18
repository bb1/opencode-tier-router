# Slot attribution (events kind) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let `slots` cap only the router's own (OpenCode) sessions by consuming llama-swap's in-flight event stream, so hermes/other clients never consume the router's budget.

**Architecture:** A new long-lived SSE consumer (`src/eventstream.ts`) maintains a live in-flight map from `GET /api/events` (snapshot on connect, then upserts/removes) and exposes `{ours, total}` counts; `ours` = entries whose `User-Agent` starts with `opencode/`. The board reads the counts like a host-status reading (`hostBusy` = total, new `ProviderState.ours` = ours); policy eligibility for such providers checks `ours < slots` with no held-slot adjustment; everything falls back to today's behavior when the stream is down or quiet.

**Tech Stack:** Bun + TypeScript, `bun:test`; SSE parsed by hand over `fetch` + `ReadableStream` (no new dependencies).

**Spec:** `docs/superpowers/specs/2026-12-17-slot-attribution-design.md` (approach A, approved by the owner 2026-12-17).

## Global Constraints

- No new npm dependencies.
- Quiet hours are absolute: while a provider is quiet, no connection is opened or attempted; a connected stream closes within one tick. An open idle socket sends no requests — that is the accepted residual, noted for the owner.
- Fail-open everywhere: any stream problem (connect failure, wrong shape, malformed message) degrades to today's internal-count behavior; never a refusal, never a throw out of a hook.
- One commit per task, files staged by name, TDD red→green per task. No push, no tag, no live-config change until the release step (separate, owner-triggered).
- Do not touch `~/.config/opencode`, the pinned copy, or `~/.agents`.
- Existing public behavior for `kind: "slots"` / `kind: "queue"` sources must not change.

## Review Focus

- A malformed SSE frame (partial JSON, half an event, non-`inflight` types like `logData`) must never crash the consumer or poison the map — pin with garbage-injection tests in Task 2.
- The quiet window starting mid-stream must close it promptly and suppress reconnects until it ends; a reconnect fired inside the window violates the owner's hard rule — pin with a quiet-flip test in Task 3.
- Plugin reload must not leak a second stream to the same URL — pin with a re-setup test in Task 5.
- `ours` while the stream is down: eligibility must fall back to internal counts, not to a stale `ours` — pin in Task 4.
- A sticky session whose host is at `ours == slots`: its own next prompt must not be blocked by its own past turns (in-flight semantics) — pin in Task 4.

---

### Task 1: Options accept `kind: "events"`

**Files:**
- Modify: `src/types.ts:15` (`HostStatusConfig`)
- Modify: `src/options.ts` (`parseHostStatusEntry`, ~line 177)
- Test: `test/options.test.ts`

**Interfaces:**
- Produces: `HostStatusConfig = { url: string; kind: "slots" | "queue" | "events" }` — consumed by Tasks 4–5.

- [ ] **Step 1: Write the failing test** — in `test/options.test.ts`, next to the existing hostStatus tests: `kind: "events"` with an http url parses to `{ url, kind: "events" }`; an unknown kind still errors with the updated message naming all three kinds (`"kind" must be "slots", "queue" or "events"`); a non-http url with `kind: "events"` errors.

- [ ] **Step 2: Run to verify it fails** — `bun test test/options.test.ts` → FAIL (kind rejected).

- [ ] **Step 3: Implement** — widen the union in `types.ts`; in `parseHostStatusEntry` accept `"events"` alongside the other two; update the error string. Also update the doc comment above `parseHostStatus` (line ~160) to mention `events`.

- [ ] **Step 4: Run to verify it passes** — `bun test test/options.test.ts && bunx tsc --noEmit`.

- [ ] **Step 5: Commit** — `git add src/types.ts src/options.ts test/options.test.ts && git commit -m "feat: hostStatus accepts kind events"`

---

### Task 2: Event-stream core — connect, parse, classify

**Files:**
- Create: `src/eventstream.ts`
- Test: `test/eventstream.test.ts`

**Interfaces:**
- Produces (consumed by Tasks 3–5):

```ts
export type InflightCounts = { ours: number; total: number }
export interface EventStream {
  readonly providerID: string
  /** Latest counts, or undefined when disconnected/not yet synced. Never throws. */
  counts(): InflightCounts | undefined
  stop(): void
}
export function eventStream(deps: {
  fetch: typeof fetch
  providerID: string
  url: string
  quiet: () => boolean
  retryMs?: number   // reconnect delay, default 5000
  tickMs?: number    // lifecycle check interval, default 1000
  connectTimeoutMs?: number // abort a connect that sends no response headers, default 5000
}): EventStream
```

- [ ] **Step 1: Write the failing tests** — `test/eventstream.test.ts` with a fake SSE transport: `fetch` returns a `Response` whose body is a `ReadableStream` emitting frames of the exact wire shape llama-swap produces (`event:message\ndata:{"type":"inflight","data":"<json>"}\n\n`, the inner json being a JSON **string** of `{operation, requests?, request?, id?}`). Tests:
  1. snapshot on connect → `counts()` = `{ours, total}` from the entry list;
  2. `upsert` adds and replaces by `id`; `remove` deletes; counts update;
  3. classification: `req_headers` key matched case-insensitively (`User-Agent`, `user-agent`), value counted as ours when it starts with `opencode/` case-insensitively (`opencode/latest/2.5.1/cli` yes, `OpenCode/x` yes, `hermes/0.9` no, missing UA no);
  4. garbage tolerance: a frame with invalid JSON, an event type other than `inflight` (e.g. `logData`), a half-written frame split across chunks — all ignored, previous counts intact, stream keeps consuming;
  5. `counts()` never throws before any data arrives (`undefined`).

  Entry shape for tests: `{ id: "1", req_headers: { "User-Agent": "opencode/latest/2.5.1/cli" }, elapsed_ms: 5 }` etc.

- [ ] **Step 2: Run to verify they fail** — `bun test test/eventstream.test.ts` → module not found.

- [ ] **Step 3: Implement `src/eventstream.ts`** — core only (no quiet/reconnect yet; Task 3 adds them around the same internals): `fetch(url)` → decode body with `TextDecoder`, buffer text, split on `\n\n`, parse `event:`/`data:` lines per frame, `JSON.parse` the envelope, dispatch `inflight` payloads onto a `Map<string, entry>` (snapshot replaces, upsert sets, remove deletes; every parse wrapped, errors ignored). `counts()` walks the map. Structural validation: `requests` must be an array; entries must be objects with a string `id` (entries without one are skipped, never thrown on). Keep the connection-owning code in one internal `connect()` so Task 3 can wrap it.

- [ ] **Step 4: Run to verify they pass** — `bun test test/eventstream.test.ts && bunx tsc --noEmit`.

- [ ] **Step 5: Commit** — `git add src/eventstream.ts test/eventstream.test.ts && git commit -m "feat: llama-swap event-stream consumer (in-flight map, UA classification)"`

---

### Task 3: Event-stream lifecycle — quiet gate, reconnect, stop

**Files:**
- Modify: `src/eventstream.ts`
- Test: `test/eventstream.test.ts`

**Interfaces:**
- Consumes: Task 2's `connect()` internals; the `quiet`, `retryMs`, `tickMs`, `connectTimeoutMs` deps from Task 2's signature (now behaviorally live).
- Produces: `EventStream.stop(): void` (added to the interface) — used by Task 5's registry.

- [ ] **Step 1: Write the failing tests** — additions to `test/eventstream.test.ts` (use `retryMs: 5`, `tickMs: 5` and poll-with-timeout helpers, never fixed sleeps):
  1. quiet at start → no fetch at all, `counts()` undefined; quiet flips false → connects within a couple of ticks;
  2. quiet flips true while connected → the stream closes (the request's abort signal fires) within a couple of ticks and `counts()` becomes undefined; no reconnect while quiet; reconnect after quiet ends;
  3. transport error / stream end → reconnects after `retryMs` and resyncs (snapshot replaces a stale map);
  4. a connect that never gets response headers is aborted at `connectTimeoutMs` and retried;
  5. `stop()` → no further connects, `counts()` stays undefined, no timer left running (test finishes cleanly).

- [ ] **Step 2: Run to verify they fail.**

- [ ] **Step 3: Implement** — wrap `connect()` in a lifecycle loop: a `setInterval(tickMs)` that (a) closes the current connection when `quiet()` is true, (b) starts a connect when disconnected and `!quiet()`. On connection end/error, mark disconnected (the tick reconnects; honor `retryMs` as a minimum gap since the last failed attempt). Connect uses an `AbortController`: aborted by `stop()`, by the quiet-close path, and by a `connectTimeoutMs` timer cleared once response headers arrive. While disconnected, `counts()` returns undefined (clear the map on disconnect — a stale map must not outlive the connection). All errors swallowed.

- [ ] **Step 4: Run to verify they pass** — `bun test test/eventstream.test.ts && bunx tsc --noEmit`.

- [ ] **Step 4: Commit** — `git add src/eventstream.ts test/eventstream.test.ts && git commit -m "feat: event-stream quiet gate, reconnect and stop"`

---

### Task 4: Board + policy — `ours`-based eligibility

**Files:**
- Modify: `src/types.ts` (`ProviderState` gains `ours?: number`; `LimitBoard` deps in `src/board.ts`)
- Modify: `src/board.ts` (`localState`, `recount`, deps)
- Modify: `src/policy.ts` (`judge`/`slotsBusy` path for local entries)
- Test: `test/board.test.ts`, `test/policy.test.ts`

**Interfaces:**
- Consumes: `EventStream` from Tasks 2–3 (`counts(): InflightCounts | undefined`).
- Produces: `ProviderState.ours?: number` — set only for providers with a live stream; consumed by `src/policy.ts` and Task 5's status formatting. Board deps gain `streams?: { providerID: string; counts(): InflightCounts | undefined }[]`.

- [ ] **Step 1: Write the failing tests.**
  - `board.test.ts`: (a) a provider with a stream returning `{ours: 1, total: 3}` gets `hostBusy: 3`, `ours: 1`, `source: "host"`, and `running` merged as today (`max(total, internal)`); (b) stream `counts()` undefined → no `hostBusy`/`ours`, internal counts only (fallback); (c) `recount` preserves `ours` across recounts; (d) quiet provider → `down/"quiet hours"` as today (stream counts ignored).
  - `policy.test.ts`: (a) `ours: 2`, `slots: 2`, total 9 → entry ineligible (`2/2 slots busy (host)` cause), other tiers unaffected; (b) `ours: 1`, `slots: 2` → eligible; (c) a sticky session on a host at `ours == slots` still routes (its own prompt has no in-flight request — no held adjustment); (d) `ours` set but no `slots` config → unlimited, eligible; (e) balance: two stream providers rank by merged running as today (ranking code unchanged — pin it).

- [ ] **Step 2: Run to verify they fail.**

- [ ] **Step 3: Implement** — `board.ts`: new `streams` dep; in `localState`, when the provider has a stream, read `counts()` synchronously (no fetch): defined → set `hostBusy = total` and `ours`; undefined → leave both unset. `recount` needs no change beyond spreading `...st` (verify `ours` survives; add a test-pinned assertion). `policy.ts`: in the local verdict path, when `st.ours !== undefined` and the provider has `slots`: busy iff `st.ours >= slots`, cause `${st.ours}/${slots} slots busy (host)`, no held adjustment; otherwise the existing `slotsBusy` path untouched. Ranking (`emptier`) keeps using merged `running` — unchanged.

- [ ] **Step 4: Run to verify they pass** — `bun test test/board.test.ts test/policy.test.ts && bunx tsc --noEmit`.

- [ ] **Step 5: Commit** — `git add src/types.ts src/board.ts src/policy.ts test/board.test.ts test/policy.test.ts && git commit -m "feat: ours-based slot eligibility from event-stream counts"`

---

### Task 5: Wiring, status display, README

**Files:**
- Modify: `src/index.ts` (hostStatus wiring block, ~lines 147–175)
- Modify: `src/status.ts` (`providerParts`)
- Modify: `README.md` (Slots → Host-reported busy counts section)
- Test: `test/index.test.ts`, `test/status.test.ts`

**Interfaces:**
- Consumes: `eventStream()` (Task 3), board `streams` dep (Task 4), `ProviderState.ours` (Task 4).
- Produces: the shipped behavior; the README documents the operator-visible contract.

- [ ] **Step 1: Write the failing tests.**
  - `status.test.ts`: a provider state with `ours: 2`, `hostBusy: 3`, `slots: 2` renders `running 2/2 (host 3)`; without `ours`, the existing rendering is unchanged.
  - `index.test.ts`: with `hostStatus: { corridor-inference: { url, kind: "events" } }`, setup creates a stream for that provider and the board receives it (assert via the fake context: the stream's counts reach a snapshot — the existing fake can drive a tiny in-memory stream double); a `kind: "slots"` config still produces a fetch-based source (regression). Module-level: calling setup twice for the same URL/provider stops the previous stream (no leak) — use a stream double that records `stop()` calls.

- [ ] **Step 2: Run to verify they fail.**

- [ ] **Step 3: Implement** — `index.ts`: split the `hostStatus` wiring by kind; `events` → `eventStream({ fetch, providerID, url, quiet: quietPredicate, retryMs, tickMs })` registered in a module-scoped `Map<string, EventStream>` keyed `${providerID}\u0000${url}` — on re-setup, `stop()` any existing entry before creating the new one; `slots`/`queue` → unchanged `hostStatusSource`. Pass `streams: [...streamMap.values()]` to the board. `status.ts`: when `st.ours !== undefined` and slots configured: `running ${st.ours}/${slots} (host ${st.hostBusy ?? st.ours})`; else today's format. README: extend the "Host-reported busy counts" section — `kind: "events"` (llama-swap `/api/events`), what `ours` means (`opencode/` UA prefix), `slots` caps only ours, balance uses total, quiet behavior (stream closes in-window, reconnects after, fallback to internal counts meanwhile), and the residual note (an idle open socket sends nothing).

- [ ] **Step 4: Run to verify they pass** — `bun test && bunx tsc --noEmit` (full suite).

- [ ] **Step 5: Commit** — `git add src/index.ts src/status.ts README.md test/index.test.ts test/status.test.ts && git commit -m "feat: wire event-stream attribution; status shows ours/cap (host total)"`

---

### Task 6: Consumption surface — numbers stay correct under attribution

**Files:**
- Modify: `test/consumption.test.ts` (pin the contract)
- Check (no change expected): `src/consumption.ts`, `scripts/consumption.ts`

**Interfaces:**
- Consumes: `ProviderState.ours` (Task 4), the board `streams` dep (Task 4).
- Produces: a pinned guarantee that the consumption report (the `provider-consumption` skill's input) is unaffected by attribution.

- [ ] **Step 1: Write the failing tests** — in `test/consumption.test.ts`:
  1. a provider state carrying `ours: 2`, `hostBusy: 3`, `running: 3` produces the same `ProviderView` rows as the identical state without those fields (the report is quota/window data; running counts are not part of it — the contract `src/consumption.ts:209` documents);
  2. the standalone board (`scripts/consumption.ts` builds it without `streams`) keeps its fallback behavior for local providers: probe-only state, no `ours`/`hostBusy` invented — pin via the existing script-board test pattern if one exists, else a small board test with no streams dep.

- [ ] **Step 2: Run to verify they fail** (the first pin should pass immediately if the contract holds — that is the point: it fails the moment someone feeds running data into the report).

- [ ] **Step 3: Implement** — nothing expected in `src/` or `scripts/`; if a pin fails, fix the source so the report stays quota-only.

- [ ] **Step 4: Run to verify** — `bun test test/consumption.test.ts && bunx tsc --noEmit`.

- [ ] **Step 5: Commit** — `git add test/consumption.test.ts src/consumption.ts scripts/consumption.ts && git commit -m "test: consumption report is quota-only under attribution"`

---

### Task 7: Live verification + record

**Files:**
- Modify: `test/live/README.md`

**Interfaces:**
- Consumes: everything above. Produces: the evidence record.

- [ ] **Step 1: Verify against the real host** — outside the corridor quiet window (22:50–01:00 Europe/Berlin; check the clock first): a throwaway Bun script in `/tmp/opencode/` that builds an `eventStream` pointed at `http://192.168.0.101:18020/api/events` with `providerID: "corridor-inference"` and prints `counts()` every second for ~20 s while a request is made to the host through the llama-swap port with a plain `curl` (UA `curl/...` → must NOT count as ours) — then confirm `ours` stays 0 for the curl request and `total` rises while it runs. (The OpenCode-traffic case is already proven by the live logs' `opencode/latest/2.5.1/cli` UA; a real OpenCode request during the window would show `ours ≥ 1`.)
- [ ] **Step 2: Run `scripts/consumption.ts` live** (from the working tree) and confirm the report's numbers are sane and unchanged in shape (cloud windows, pace, targets) — the owner's "correct numbers" check.
- [ ] **Step 3: Also verify** the quiet-gate code path against the real host only if the current time is within ~2 minutes of the window start — otherwise rely on the unit tests (never manufacture a request inside the window).
- [ ] **Step 4: Record** the findings in `test/live/README.md` under a new "Slot attribution, 2026-12-17" section: endpoint, observed frames, curl-vs-opencode classification result, consumption-script output, cleanup confirmed.
- [ ] **Step 5: Commit** — `git add test/live/README.md && git commit -m "docs: slot-attribution live verification"`

---

## Release (separate, owner-triggered — NOT part of this plan's tasks)

Merge to main, tag (v0.8.0 candidate), push, move the pinned copy, then the owner-timed config switch: corridor `slots` 1 → 2 and `hostStatus.corridor-inference` → `{ "url": "http://192.168.0.101:18020/api/events", "kind": "events" }`.
---

## Addendum — Task 8 (post-plan, owner-reported): config propagation

Owner report: "when I change the plugin config the plugin does not notice." Investigation (probe plugin on an isolated 2.6.x server, + service-log forensics):

- OpenCode **does** propagate plugin-option changes: the config watch fires `config.updated`, then the plugin generation is replaced — cleanup runs and `setup` re-runs with the new `ctx.options` (probe log: `EVENT config.updated` → `CLEANUP` → `SETUP options={...new...}`).
- The owner's own config edit (07:04 CET) **did** trigger reload bursts in the service log at 07:03:31/07:04:39 — the mechanism fired; the routing *decisions* simply did not change (added entries are later in the list; first-eligible still wins; existing sticky sessions stay).
- Real gap found: the attribution build added the first long-lived resource (event streams) but `setup` returned **no cleanup** — a generation swap would leak their timers/connections. Fixed (`02759de`): setup returns a cleanup that stops the streams; the module registry stays as a backstop. Tests: cleanup stops streams; the OpenCode replacement sequence leaves exactly one live stream.

Note for the future: plugin console output does not reach the service log file; "loading plugin" lines in `~/.local/share/opencode/log/opencode.log` are the platform's record of generation swaps.
