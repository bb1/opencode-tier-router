# Slot Truth Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Local providers report their own busy counts (basalt `/slots`, corridor seppia `:5805/health`), so sessions the router never routed — hermes, manual clients, other OpenCode instances — count against the slot caps.

**Architecture:** A new `HostStatusSource` per provider (like `LocalProbe`: fetch, 30 s cache, quiet-gated) merged into the board snapshot: `running = max(hostBusy, internalRunning)`, `source: "host" | "sessions"` on `ProviderState`. Caps stay policy; the host number never raises them. Unreachable endpoint → internal counts, flagged, never a refusal storm.

**Tech Stack:** TypeScript, Bun (`bun test`), `@opencode/plugin` 2.5.1 (only `src/index.ts` imports it).

**Spec:** `docs/superpowers/specs/2026-12-17-slot-truth-design.md` (read it, including the owner rulings it references: addendum items 6 and 9 of `2026-12-16-budget-pacing-design.md`).

## Global Constraints

- Branch `feat/slot-truth` from `main`; release in the same `v0.4.0` tag as the pacing build (this plan's tasks may land after the pacing tasks; the controller sequences the tag).
- `src/index.ts` stays the only importer of `@opencode/plugin`. No secrets in code/tests/logs. `cloud: false` contacts nothing.
- Never touch `~/.config/opencode`, the pinned copy, `~/.agents` or tags (the controller does that at release).
- TDD; `bun test` + `bunx tsc --noEmit` green after every task; one commit per task; files staged by name; no push.
- The quiet-hours rule is absolute: during a provider's quiet window **no HTTP request** goes to that host — the host-status fetch is suppressed like the liveness probe.
- Existing behaviour preserved: stickiness, `held` exclusion, refusal texts' shape, overflow, registry check.

## Review Focus

- A host endpoint that answers non-JSON or garbage must fall back to internal counts, never throw or mark the host down. Pinned by Task 1 tests.
- The quiet gate must cover the new fetch (a request during 22:50–01:00 restarts the GPU worker). Pinned by Task 1 + Task 3 tests.
- `max(host, internal)` must not double-count the `held` session away: a sticky session on a full-by-host provider keeps its own slot. Pinned by Task 2 tests.
- Stale host readings (30 s cache) must not over-admit beyond what the caps allow: `running` feeds the same `slotsBusy` comparison as before. Pinned by Task 2 tests.
- Config errors (unknown kind, bad URL) disable only that provider's host status, with a config error listed. Pinned by Task 1 tests.

---

### Task 1: `hostStatus` option + `HostStatusSource`

**Files:** Create `src/hoststatus.ts`, `test/hoststatus.test.ts`; Modify `src/options.ts`, `src/types.ts`; Test `test/options.test.ts`.

**Interfaces:**
- Produces: `Options.hostStatus: Record<string, HostStatusConfig>` where `HostStatusConfig = { url: string; kind: "slots" | "queue" }` (default `{}`). Parse: object of `{url, kind}`; `url` must start with `http://` or `https://`; `kind` must be `slots` or `queue`; anything else → error naming `hostStatus.<id>`, entry skipped.
- `hostStatusSource(deps: { fetch: typeof fetch; providerID: string; url: string; kind: "slots" | "queue"; timeoutMs?: number }): { providerID: string; busy(): Promise<number | undefined> }` — GET with the shared bounded/timeout helper (`src/sources/bounded.ts`), 2 s default. `kind: "slots"`: response JSON is an array; busy = count of entries with `is_processing === true`. `kind: "queue"`: busy = `(running === true ? 1 : 0) + (typeof waiting === "number" ? waiting : 0)`. Non-2xx, timeout, or unparseable body → `undefined`. Never throws.

- [ ] **Step 1: Write failing tests** — options: default `{}`; valid entries kept; bad url/kind/shape each one error naming the provider, entry skipped. hoststatus (fake fetch): slots counting (2 of 3 processing → 2); queue counting (running false, waiting 2 → 2; running true, waiting 0 → 1); 500 → undefined; garbage JSON → undefined; abort/timeout → undefined.
- [ ] **Step 2: Run** `bun test test/hoststatus.test.ts test/options.test.ts` — fail.
- [ ] **Step 3: Implement.** **Step 4:** `bun test && bunx tsc --noEmit` green. **Step 5: Commit** `feat: hostStatus option and host busy source`.

### Task 2: Board merge — host busy counts into the snapshot

**Files:** Modify `src/board.ts`, `src/types.ts`; Test `test/board.test.ts`.

**Interfaces:**
- Consumes: Task 1 `HostStatusSource`. `LimitBoard` constructor gains `hostStatus?: HostStatusSource[]`.
- Produces: `ProviderState` gains `source?: "host" | "sessions"` (local providers only). In `snapshot()`, for each local provider with a host source: skip the fetch when quiet (the existing `quiet` dep answers true → no fetch, `busy()` never called); else `busy()` runs in parallel with the liveness probe. After `recount()`, a provider with a host reading taken in this snapshot gets `running = Math.max(hostBusy, internalRunning)` and `source = "host"`; a provider whose reading is `undefined` or stale keeps the internal count and gets `source = "sessions"`.

- [ ] **Step 1: Write failing tests**: host busy 2 with cap context → `running 2, source "host"`; internal 1 + host 1 → max 1… (fixtures: host 0/internal 2 → running 2 source "host"; host undefined → source "sessions"; quiet true → `busy()` never called (spy) and source "sessions"; a throwing `busy()` (source resolves undefined) → internal stands).
- [ ] **Step 2: Run** — fail. **Step 3: Implement.** **Step 3b:** `policy.ts` unchanged this task (slotView already reads `running`); add one policy test: host-reported busy fills the cap → skip cause `N/cap slots busy` exactly as before. **Step 4:** suite + tsc green. **Step 4: Commit** `feat: host-reported busy counts feed slot eligibility`.

### Task 3: Wiring, status display, quiet-gate proof

**Files:** Modify `src/index.ts`, `src/status.ts`, `src/wiring.ts` (providersIn unchanged — verify); Test `test/status.test.ts`, live record in `test/live/README.md`.

- [ ] **Step 1:** Wire `hostStatus` sources in `index.ts` from `options.hostStatus` (only for providers in `used`, local ones), passing the same quiet predicate the board already holds.
- [ ] **Step 2:** `router_status` shows the source: `running 1/1 (host)` vs `(sessions)`, and a basalt `preempted N` suffix when `/metrics`… — out of scope this release; only the source suffix. Test: status text contains `(host)` when a host reading exists.
- [ ] **Step 3: Live check (isolated instance, real hosts allowed now):** point one isolated provider's `hostStatus` at a local sink that logs requests; set quietHours covering the clock; assert zero requests to the sink during the window and one per snapshot outside it; assert a fake busy report changes routing (tier refuses while the sink reports the host full). Record under "Slot truth, 2026-12-17" in `test/live/README.md`.
- [ ] **Step 4:** suite + tsc green. **Commit** `feat: host status wired, shown, and quiet-gated (live-verified)`.

### Task 4: Real-host verification and docs (controller-assisted)

- [ ] **Step 1:** Against the real hosts (outside quiet hours), verify with `check-tiers` + `router_status`: basalt `(host)` reading matches `/slots`, corridor `(host)` matches `:5805/health` while a real session runs on it. Record in `test/live/README.md`.
- [ ] **Step 2:** README: document `hostStatus`, the fail-open rule, and the quiet-gate guarantee. **Commit** `docs: hostStatus in README`.
