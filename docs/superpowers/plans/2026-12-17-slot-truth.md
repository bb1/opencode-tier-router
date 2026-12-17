# Slot Truth Implementation Plan (rev. 1 — after architect review 2026-12-17)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Local providers report their own busy counts (basalt `/slots`, corridor seppia `:5805/health`), so sessions the router never routed — hermes, manual clients, other OpenCode instances — count against the slot caps.

**Architecture:** A new `HostStatusSource` per provider (like `LocalProbe`: fetch, 30 s cache, quiet-gated) stored on the provider state as `hostBusy` and merged into `running` on **every** recount (`max(hostBusy, internal)`, never overwritten away). Caps stay policy; the host number never raises them. Unreachable endpoint → internal counts, flagged, never a refusal storm.

**Tech Stack:** TypeScript, Bun (`bun test`), `@opencode/plugin` 2.5.1 (only `src/index.ts` imports it).

**Spec:** `docs/superpowers/specs/2026-12-17-slot-truth-design.md` (read it, including the owner rulings it references: addendum items 6 and 9 of `2026-12-16-budget-pacing-design.md`).

## Global Constraints

- Branch `feat/slot-truth` from `main`; ships in the same `v0.4.0` tag as the pacing build (the controller sequences the tag).
- `src/index.ts` stays the only importer of `@opencode/plugin`. No secrets in code/tests/logs. `cloud: false` contacts no cloud host — but **local probes and host-status fetches still run** (cloud-off suppresses cloud traffic, not local traffic).
- Never touch `~/.config/opencode`, the pinned copy, `~/.agents` or tags (the controller does that at release).
- TDD; `bun test` + `bunx tsc --noEmit` green after every task; one commit per task; files staged by name; no push.
- The quiet-hours rule is absolute: during a provider's quiet window **no HTTP request** goes to that host — the quiet check is shared by every fetch path and is **re-checked immediately before each request and immediately before each assignment of its result** (a fetch started before the window may cross into it; its result must then be discarded and the host treated as unreachable).
- Existing behaviour preserved: stickiness, `held` exclusion, refusal texts' shape, overflow, registry check.

## Review Focus

- A host endpoint that answers non-JSON, wrong-shaped JSON (array where an object is expected, `is_processing` of wrong types, negative `waiting`) must fall back to internal counts, never throw or mark the host down. Pinned by Task 1 tests.
- The quiet gate must cover **every** request path: the board probe, the host-status fetch, and `scripts/consumption.ts` (which builds its own board today and is ungated). A fetch that crosses the window boundary mid-flight must be discarded. Pinned by Task 1 (delayed-resolution test) and Task 3 (consumption script test).
- `recount()` runs again right before `choose()` in `router.ts` (~line 206) and would overwrite a one-shot merge: `hostBusy` lives on the state and the merge is applied in every recount. Pinned by Task 2 tests.
- Residual uncertainty is documented, not promised away: aggregate host counts cannot establish ownership — `max(host, internal)` never under-admits relative to either source alone, but the `held` exclusion can in principle erase an external occupant for one cycle. The README says so; no test pretends strict admission. Pinned by Task 4 docs step.
- Config errors (unknown kind, bad URL, wrong shape) disable only that provider's host status, with a config error listed. Pinned by Task 1 tests.
- Refusals and status keep the source attribution: `corridor-inference 1/1 busy (host)` vs `(sessions)`. Pinned by Task 2 (refusal) and Task 3 (status).

---

### Task 1: `hostStatus` option + `HostStatusSource` (with structural validation)

**Files:** Create `src/hoststatus.ts`, `test/hoststatus.test.ts`; Modify `src/options.ts`, `src/types.ts`; Test `test/options.test.ts`, `test/hoststatus.test.ts`.

**Interfaces:**
- Produces: `Options.hostStatus: Record<string, HostStatusConfig>` where `HostStatusConfig = { url: string; kind: "slots" | "queue" }` (default `{}`). Parse: object of `{url, kind}`; `url` must start with `http://` or `https://`; `kind` must be `slots` or `queue`; anything else → error naming `hostStatus.<id>`, entry skipped.
- `hostStatusSource(deps: { fetch: typeof fetch; providerID: string; url: string; kind: "slots" | "queue"; timeoutMs?: number }): { providerID: string; busy(): Promise<number | undefined> }` — GET with the shared bounded/timeout helper (`src/sources/bounded.ts`), 2 s default. `kind: "slots"`: body must parse as an **array**; busy = count of entries that are objects with `is_processing === true` (non-object entries ignored, never thrown on). `kind: "queue"`: body must parse as an **object**; busy = `(running === true ? 1 : 0) + (Number.isFinite(waiting) && waiting > 0 ? waiting : 0)`; a wrong-shaped body (array, missing fields of wrong types) → `undefined`. Non-2xx, timeout, unparseable or wrongly-shaped body → `undefined`. Never throws.
- Quiet interaction: the source itself takes a `quiet: () => boolean` check and **re-checks it after the fetch resolves**; when quiet at either point it returns `undefined` without using the result. (The board also skips starting fetches while quiet — see Task 2.)

- [ ] **Step 1: Write failing tests** — options: default `{}`; valid entries kept; bad url/kind/shape each one error naming the provider, entry skipped. hoststatus (fake fetch): slots counting (2 of 3 processing → 2; entries with non-boolean `is_processing` ignored); queue counting (running false + waiting 2 → 2; running true + waiting 0 → 1; waiting `"2"` string → ignored); 500 → undefined; garbage JSON → undefined; **array where object expected and object where array expected → undefined**; abort/timeout → undefined; **delayed resolution crossing a quiet flip → undefined (result discarded)**.
- [ ] **Step 2: Run** `bun test test/hoststatus.test.ts test/options.test.ts` — fail.
- [ ] **Step 3: Implement.** **Step 3: Full suite + tsc green.** **Step 4: Commit** `feat: hostStatus option and host busy source`.

### Task 2: Board merge — `hostBusy` survives every recount

**Files:** Modify `src/board.ts`, `src/types.ts`, `src/policy.ts` (refusal text only); Test `test/board.test.ts`, `test/policy.test.ts`.

**Interfaces:**
- Consumes: Task 1 `HostStatusSource`. `LimitBoard` constructor gains `hostStatus?: HostStatusSource[]` (one per provider, optional).
- Produces: `ProviderState` gains `hostBusy?: number` (the host's reading from this snapshot) and `source?: "host" | "sessions"`. In `snapshot()`: for each local provider with a host source, skip the fetch when quiet; else run `busy()` in parallel with the liveness probe; store the reading on the state. **`recount()` applies the merge every time it runs**: `running = Math.max(hostBusy ?? 0, internalRunning)`, `source = hostBusy !== undefined ? "host" : "sessions"` — recount no longer blindly overwrites `running` from the internal map when `hostBusy` is present (the architect's blocking finding: `router.ts` recounts right before `choose`).
- Refusal text: when a local provider is skipped for slots, the cause keeps its shape and gains the source: `1/1 slots busy (host)` / `1/1 slots busy (sessions)` — only when the state carries `source`.

- [ ] **Step 1: Write failing tests**: host busy 2 + internal 0 → `running 2, source "host"`; host 0 + internal 2 → `running 2, source "host"` (max); host undefined → internal count, `source "sessions"`; **recount after a host reading still yields the merged count** (the router.ts sequence: snapshot → recount → choose); quiet true → `busy()` never called (spy); throwing `busy()` → internal stands, `source "sessions"`; policy: host-reported busy fills the cap → skip cause `N/cap slots busy (host)`.
- [ ] **Step 2: Run** — fail. **Step 3: Implement.** **Step 3: Full suite + tsc green.** **Step 4: Commit** `feat: host-reported busy counts feed slot eligibility`.

### Task 3: Wiring, status display, and the ungated script paths

**Files:** Modify `src/index.ts`, `src/status.ts`, `scripts/consumption.ts`, `src/sources/local.ts`; Test `test/status.test.ts`, `test/hoststatus.test.ts` (boundary), live record in `test/live/README.md`.

- [ ] **Step 1:** Wire `hostStatus` sources in `index.ts` from `options.hostStatus` for local providers in `used`, with the board's quiet predicate.
- [ ] **Step 2:** `scripts/consumption.ts` builds its own board today and is **ungated** (architect finding): pass the same quiet predicate into its board (it already parses options — `quietHours` is there), so a standalone run never touches a host inside its window.
- [ ] **Step 3:** `src/sources/local.ts` resolves the base URL **after** the quiet check and re-checks quiet immediately before the fetch (architect finding: resolution could cross the window boundary); add the delayed-resolution boundary test from Task 1 here if not already present.
- [ ] **Step 4:** `router_status` shows the source: `running 1/1 (host)` vs `(sessions)`. Test: status text contains `(host)` when a host reading exists.
- [ ] **Step 5: Live check (isolated instance):** point one isolated provider's `hostStatus` at a local sink that logs requests; quietHours covering the clock → zero requests to the sink; outside → one per snapshot; a fake busy report changes routing (tier refuses while the sink reports the host full). Record under "Slot truth, 2026-12-17" in `test/live/README.md`.
- [ ] **Step 6:** suite + tsc green. **Commit** `feat: host status wired, shown, and quiet-gated everywhere`.

### Task 4: Real-host verification and docs (controller-assisted)

- [ ] **Step 1:** Against the real hosts (outside quiet hours), verify with `check-tiers` + `router_status`: basalt `(host)` reading matches `/slots`; corridor `(host)` matches `:5805/health` while a real session runs on it. Record in `test/live/README.md`.
- [ ] **Step 2:** README: document `hostStatus`, the fail-open rule, the quiet-gate guarantee, and the **residual uncertainty** (aggregate counts cannot establish ownership; the `held` exclusion can in principle erase an external occupant for one cycle; `max()` never under-admits relative to either source alone). README: one paragraph. **Commit** `docs: hostStatus in README`.
