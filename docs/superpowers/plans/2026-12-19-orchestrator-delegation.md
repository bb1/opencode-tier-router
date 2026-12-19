# Orchestrator delegation enforcement Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the orchestrator's context-entry protocol binding: every unit of work is delegated to a `tier/*` subagent, and a backlog loop keeps delegating while capacity is free.

**Architecture:** Extend the static `ORCHESTRATOR_PROTOCOL` string in `src/wiring.ts` — the plugin's only prompt channel for orchestrator sessions (appended to the `tier-router` context entry when `agent === "orchestrator"`; the plugin must not register or modify the agent itself). TDD: extend the wiring tests first, then the text, then sync the README.

**Tech Stack:** TypeScript, `bun test`, OpenCode plugin (no API or behavior change beyond the injected text).

**Spec:** `docs/superpowers/specs/2026-12-19-orchestrator-delegation-design.md`

## Global Constraints

- Non-orchestrator context-entry text stays byte-identical: the exact-match tests at `test/wiring.test.ts:131-150` and `:175-181` must keep passing untouched.
- The protocol text is static guidance: no budget figures, no provider-specific data, no invented signals. Every signal it names must exist: `router_status` prints `running N/M` per provider with slots (`src/status.ts:45-53`) and the PACE block states the cloud concurrency (`src/pacing.ts:158-161`).
- Code style of `src/wiring.ts`: double-quoted strings, no semicolons, ` + ` concatenation across lines.
- Verification is `bun test` and `bunx tsc --noEmit` only. **Do not restart the OpenCode service**: svd orchestrator sessions are running against the live instance; the new text reaches sessions only at the next plugin load / routing, which is fine.
- Do the work in a git worktree created via the `superpowers:using-git-worktrees` skill.

## Review Focus

- Delegation text leaking into a non-orchestrator session: the "other sessions" test gains `not.toContain("Delegation protocol")` assertions (Task 1, Step 1).
- Protocol wording referencing a signal that does not exist in `router_status` output: reviewer checks each named signal against `src/status.ts` and `src/pacing.ts` (pinned by the exact wording in Task 1, Step 3).
- The protocol staying budget-free: reviewer checks the new text contains no figures or dollar amounts (pinned by the exact wording in Task 1, Step 3).
- Exact-match route tests silently affected by the appended text: the full-suite run in Task 1, Step 4 covers them (they assert whole-string equality, so any leak fails).

---

### Task 1: Delegation-first protocol, backlog loop, tests, README

**Files:**
- Modify: `src/wiring.ts:93-97` (`ORCHESTRATOR_PROTOCOL`) and the doc comments at `:93` and `:99-104`
- Modify: `test/wiring.test.ts:183-196` (the two protocol tests)
- Modify: `README.md:344-347` (the protocol description in "Pacing and the orchestrator agent")
- Commit alongside: `docs/superpowers/specs/2026-12-19-orchestrator-delegation-design.md` (currently untracked)

**Interfaces:**
- Consumes: nothing new. `contextEntry(r: RouteFacts): string` keeps its signature and export.
- Produces: the same `contextEntry` export for `src/index.ts` and tests; `ORCHESTRATOR_PROTOCOL` stays module-private.

- [ ] **Step 1: Write the failing tests**

In `test/wiring.test.ts`, change the section comment at line 183 from `// ---- the orchestrator's pacing protocol ----` to `// ---- the orchestrator's delegation and pacing protocol ----`, then replace the two tests at lines 185-196 with:

```ts
test("contextEntry: an orchestrator session carries the delegation and pacing protocol", () => {
  const text = contextEntry({ tier: "orchestrator", model: { providerID: "claude-agent", id: "opus", variant: "high" }, via: "models", agent: "orchestrator" })
  expect(text).toContain("Delegation protocol")
  expect(text).toContain("you do not implement, research or verify work yourself")
  expect(text).toContain("tier/* agent")
  expect(text).toContain("dispatch its follow-up")
  expect(text).toContain("stop and report")
  expect(text).toContain("router_status")
  expect(text).toContain("PACE")
  expect(text).toContain("You make no budget calculations yourself.")
})

test("contextEntry: other sessions carry no delegation or pacing protocol", () => {
  const facts = { tier: "mid", model: { providerID: "basalt", id: "q", variant: "low" }, via: "models" } as const
  expect(contextEntry(facts)).not.toContain("router_status")
  expect(contextEntry(facts)).not.toContain("Delegation protocol")
  expect(contextEntry({ ...facts, agent: "build" })).not.toContain("router_status")
  expect(contextEntry({ ...facts, agent: "build" })).not.toContain("Delegation protocol")
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/wiring.test.ts`
Expected: the orchestrator test FAILS on `expect(text).toContain("Delegation protocol")`; every other test in the file passes.

- [ ] **Step 3: Replace `ORCHESTRATOR_PROTOCOL` in `src/wiring.ts`**

Replace the constant at lines 93-97 (keeping its doc comment position) with exactly:

```ts
/** The delegation and pacing protocol an orchestrator session is told; static guidance, never budget data. */
const ORCHESTRATOR_PROTOCOL =
  " Delegation protocol: you plan, dispatch, review and decide; you do not implement, research or verify work yourself. " +
  "Every unit of work goes to a subagent on a tier/* agent, matched to its complexity; touch files only as far as planning a dispatch, writing one, or reviewing a result requires. " +
  " Pacing protocol: before a substantial dispatch wave and after any quota failure, call `router_status` and follow its PACE block. " +
  "When a child reports back, dispatch its follow-up, or the next task in your plan when none is obvious, and keep dispatching while capacity is free: " +
  "a local slot with room (its running count below its M) or cloud-bound work within the concurrency the PACE block states. " +
  "When capacity is exhausted, wait for the next completion before dispatching more; when the plan has nothing left to delegate, stop and report. " +
  "In CONSERVE, defer optional work; never drop a required gate or downgrade required expertise. " +
  "You make no budget calculations yourself."
```

Notes for the implementer:
- The old sentence "Keep concurrent cloud subagents at or below the concurrency it states" is replaced by the capacity sentence ("cloud-bound work within the concurrency the PACE block states") — same rule, no duplication.
- Update the `contextEntry` doc comment (lines 99-104): change "An `orchestrator` session additionally carries the pacing protocol." to "An `orchestrator` session additionally carries the delegation and pacing protocol."

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test test/wiring.test.ts`
Expected: all pass.
Then: `bun test` and `bunx tsc --noEmit`
Expected: full suite green, no type errors (the exact-match route tests are the leak check).

- [ ] **Step 5: Sync the README**

In `README.md`, replace the paragraph at lines 344-347 ("The protocol says: call `router_status` … only the static protocol is.") with:

```markdown
The protocol says: you plan, dispatch, review and decide, and never implement, research or verify
work yourself — every unit of work goes to a `tier/*` subagent matched to its complexity; when a
child reports back, dispatch its follow-up or the next task in the plan, keeping dispatching while
capacity is free (a local slot with room, or cloud-bound work within the concurrency the PACE block
states) and stopping when capacity is exhausted or the plan has nothing left to delegate; call
`router_status` before a substantial dispatch wave and after any quota failure, follow its PACE
block, defer optional work in CONSERVE, never drop a required gate — and make no budget
calculations yourself. Budget figures are never pushed into the context entry; only the static
protocol is.
```

- [ ] **Step 6: Commit**

```bash
git add src/wiring.ts test/wiring.test.ts docs/superpowers/specs/2026-12-19-orchestrator-delegation-design.md docs/superpowers/plans/2026-12-19-orchestrator-delegation.md
git commit -m "feat: orchestrator protocol enforces delegation-first and a backlog loop"
git add README.md
git commit -m "docs: protocol description matches the delegation-first text"
```