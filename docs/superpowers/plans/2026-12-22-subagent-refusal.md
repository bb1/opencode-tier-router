# Refused subagent launch stays a tool error — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A refused (or otherwise failed) `subagent` launch returns the router's exact text as a tool error for that one call, instead of ending the orchestrator's whole turn.

**Architecture:** Replace the built-in `subagent` tool's `execute` with a thin new function that calls the original, via `ctx.tool.transform` → `editor.update("subagent", …)`. OpenCode's promise adapter then runs the replaced execute through `executePromiseTool` (`tryPromise` + `toolError`), converting any rejection — including the `RouterRefusal`/`RouterFault` defect thrown from the `prompt` hook — into a `Tool.Error` settled inside that call. `router.ts`, `policy.ts`, `board.ts` are untouched; `choose()` stays the single decision.

**Tech Stack:** TypeScript, Bun (`bun test`, `tsc --noEmit`), `@opencode/plugin`. Live checks on OpenCode 2.6.7 in an isolated instance.

**Spec:** `docs/superpowers/specs/2026-12-22-subagent-refusal-design.md`

## Global Constraints

- Target OpenCode **2.6.7** (the running version); the mechanism is verified against 2.5.1 and 2.6.7 source.
- Do **not** change `choose()`, slots, running counts, or any refusal text.
- Do **not** change the `prompt` hook's throw of `RouterRefusal`/`RouterFault`, nor `removeIfFresh`, nor the `execute.after` routing-line hook. They stay.
- The wrapper must be installed without ever throwing during setup (a throw disables the whole plugin).
- No new dependency. Single dep stays `@opencode/plugin`.
- Live checks run in an isolated instance (`scripts/isolated.sh`, own XDG dirs, `--standalone`, fake local providers); never touch `~/.config/opencode`, `~/.local/share/opencode`, `~/.claude`, `~/.codex`, or a real GPU host, and never contact a cloud host.

## Review Focus

- A `subagent` launch that **succeeds** must pass through byte-for-byte unchanged (result and routing line) — the wrapper is transparent on the happy path. (Pinned by Task 2 test 1 and live check 3.)
- A **non-tier** subagent (agent model not `tier/*`) must be unaffected — no tier test in the wrapper; a launch that does not fail passes through. (Live check 3 covers a normal launch; no refusal text is invented for non-tier agents.)
- A launch that fails for a **reason other than refusal** (e.g. `RouterFault`, `tier router failed: …`) must also become a scoped tool error, not a turn-ender. (Task 2 test 2 covers any rejection; live check 1 covers the refusal text.)
- With **no `subagent` tool** registered (disabled/renamed), setup must complete, `router_status` must still register, and the "no subagent tool" log line must appear **once** even across several rebuilds. (Task 2 test 3.)
- A **refused child** must not linger in the session list after the tool error (existing `removeIfFresh` still runs). (Live checks 1 and 2; existing `router.test.ts`/`index.test.ts` refusal tests must still pass.)

---

### Task 1: Reproduce the root cause on the unchanged code (GATE)

Prove the architect's cause empirically **before** any fix. If either result differs from the spec, **stop** and return to the architect — do not build.

**Files:**
- Modify (record only): `test/live/README.md` (append a "Subagent refusal, 2026-12-22" section)

**Interfaces:**
- Consumes: `scripts/isolated.sh` (isolated instance, `--closed-local` makes both local providers refuse), the `mid` tier from the script defaults.
- Produces: a recorded 0a/0b result that gates Task 2.

- [ ] **Step 1: Set up the isolated instance**

Run: `LIVE=/tmp/opencode/subagent-refusal; scripts/isolated.sh "$LIVE" --closed-local > "$LIVE/env.sh"; source "$LIVE/env.sh"; cd "$LIVE"`
Expected: XDG dirs under `$LIVE`; plugin loaded with tiers `mid`/`plain`/`senior`; no real config touched.

- [ ] **Step 2: Check 0a — a refused launch ALONE in its step**

Run (orchestrator on `live-orchestrator`): `opencode run --standalone --auto --print-logs -m live-orchestrator/qwen4-35b-a3b#low 'Call the subagent tool once with agent "mid", description "ping", prompt "Reply A". Then report the tool result verbatim.'`
Expected: the launch is the only call in its step → the refusal (`mid unavailable: basalt down, corridor-inference down`) comes back as **that call's tool error**; the orchestrator quotes it; **the turn completes (exit 0)**. No `Failed to drain Session`.

- [ ] **Step 3: Check 0b — a refused launch WITH a parallel call in the same step**

Run: `opencode run --standalone --auto --print-logs -m live-orchestrator/qwen4-35b-a3b#low 'In ONE single step, make two tool calls in parallel: (1) the subagent tool with agent "mid", description "ping", prompt "Reply A"; (2) the bash tool with command "sleep 10". Then report what happened.'`
Expected: **the turn ends** — exit non-zero, log `Failed to drain Session … cause="RouterRefusal: mid unavailable: …"`; the `bash` call is interrupted. This is the bug.

- [ ] **Step 4: Record and gate**

Append 0a/0b rows + observations to `test/live/README.md`.
Expected: 0a = tool error + turn goes on; 0b = turn ends with `RouterRefusal`. **If either differs, STOP and return to the architect.** If both match, proceed to Task 2.

---

### Task 2: The wrapper + unit tests (TDD)

**Files:**
- Modify: `src/index.ts` (add the wrapper in a `ctx.tool.transform`, next to the existing `execute.after` hook at ~line 349 and the `router_status` transform at ~line 364)
- Modify: `test/index.test.ts` (extend the fake tool editor with `get`/`update`/`list` and a fake `subagent` tool; add 3 tests)

**Interfaces:**
- Consumes: `ctx.tool.transform((editor) => …)`; `editor.get(id)`, `editor.update(id, (tool) => …)`. The update callback receives the tool whose `.execute` the adapter has already promise-wrapped; replacing `.execute` with a **different function** routes it through `executePromiseTool`.
- Produces: a wrapped `subagent` tool whose `execute(input, context)` calls the original and returns its result/rejection; a module-level "logged once" guard for the missing-tool case.

- [ ] **Step 1: Write the three failing tests** in `test/index.test.ts`

Extend `fakeContext`'s `tool.transform` fake so the editor supports `list()`, `get(id)`, `update(id, fn)`, `add(t)`, seeded with a fake `subagent` tool `{ name: "subagent", execute: (input, context) => Promise.resolve(originalResult) }` (or a rejected promise for test 2). Capture `console.error` calls. Then add:

```ts
test("the subagent tool's execute is replaced by a different function that forwards input/context and returns the original's result", async () => {
  // fake subagent.execute resolves {output:{sessionID:"c1"}, content:"ok"}
  // after setup: editor-held subagent.execute !== the original function reference
  // calling it with (input, context) resolves to the SAME value, and the original was called with exactly (input, context)
})

test("a rejection of the original subagent execute comes out with the same message", async () => {
  // fake subagent.execute rejects with new Error("mid unavailable: all local slots busy: basalt 3/3")
  // the replaced execute, run through the adapter's promise path, rejects with an error whose .message is exactly that text
})

test("with no subagent tool: setup completes, router_status registers, one log line even after several rebuilds", async () => {
  // fake editor with NO "subagent" id
  // setup() resolves; added.tool (router_status) is registered
  // exactly one console.error mentioning the missing subagent tool, across two transform runs
})
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test test/index.test.ts`
Expected: the three new tests FAIL (the wrapper does not exist yet; `execute` is not replaced / no log line).

- [ ] **Step 3: Implement the wrapper** in `src/index.ts`

Add a `ctx.tool.transform` (separate from, or alongside, the existing transforms) that:
1. Reads `const tool = editor.get("subagent")`. If `undefined`, log **once** (module-level boolean guard) `"[tier-router] no subagent tool to wrap; a refused launch may end the turn"` and return (do not throw).
2. Otherwise capture `const original = tool.execute` and `editor.update("subagent", (t) => { const inner = t.execute; t.execute = (input, context) => inner(input, context) })`.
3. Include the spec's comment: the replacement **must be a new function** — if `execute` is left as-is the adapter keeps the original and a refusal stays a turn-ending defect; the new reference is what routes the call through `executePromiseTool`, which converts a rejection into a `Tool.Error` for that call alone.
4. Wrap the whole transform body so it cannot throw during setup (a throw would disable the plugin); on unexpected error, log and continue.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `bun test test/index.test.ts`
Expected: the three new tests PASS; all pre-existing tests still PASS (especially the refusal, `removeIfFresh` and routing-line tests).

- [ ] **Step 5: Typecheck**

Run: `bun run typecheck`
Expected: no errors.

- [ ] **Step 6: Run the full unit suite**

Run: `bun test`
Expected: all pass.

- [ ] **Step 7: Commit**

```bash
git add src/index.ts test/index.test.ts docs/superpowers/specs/2026-12-22-subagent-refusal-design.md docs/superpowers/plans/2026-12-22-subagent-refusal.md test/live/README.md
git commit -m "fix: a refused subagent launch is a tool error, not a turn-ender"
```

(Stage the spec/plan/README updates from Tasks 1 and 4 together if committed later; this commit is the code + its unit tests.)

---

### Task 3: Live checks 1–5 (after the change)

Run on 2.6.7 in an isolated instance with fake local providers (per the spec's "Testing" table and the mid-turn-fallback precedent). Never contact a cloud host or a real GPU host.

**Files:**
- Modify (record): `test/live/README.md`

- [ ] **Step 1: Check 1** — 0b after the change: a `mid` launch + `bash sleep 10` in one step, slots full. Expected: the launch returns the exact refusal text as a tool error; `bash` finishes; the turn goes on (exit 0). No refused child lingers.
- [ ] **Step 2: Check 2** — one free slot, two `mid` launches in one step. Expected: one runs and reports back, one is refused with the exact text; the turn goes on. No refused child lingers. (This is the race `execute.before` would have missed.)
- [ ] **Step 3: Check 3** — a normal launch, then a follow-up with its `sessionID`. Expected: the routing line is first on both results; background results arrive.
- [ ] **Step 4: Check 4** — launch permission set to ask, user declines. Expected: the turn stops, as before the change.
- [ ] **Step 5: Check 5** — user stops the turn during a launch. Expected: the turn stops; no child keeps running.
- [ ] **Step 6: Record** all five rows + observations in `test/live/README.md`. If any refuses to pass, do not claim success — report.

---

### Task 4: Documentation

**Files:**
- Modify: `docs/superpowers/specs/2026-12-15-tier-router-design.md` (the baseline)
- Modify: `README.md`
- Modify: `docs/superpowers/specs/2026-12-22-subagent-refusal-design.md` (status → built)

- [ ] **Step 1:** Baseline spec: amend "How it works" step 4 (the refusal now reaches a subagent orchestrator as a tool error via the wrapped `execute`, not only when alone in its step); add an amendment note; annotate the spike row "Throwing in the child's `prompt` hook …" that it was checked for a launch **alone in its step**.
- [ ] **Step 2:** README: update the refusal bullet in "How it works" (README.md:17) and add a "Compatibility" note that the plugin now relies on replacing a built-in tool's `execute`.
- [ ] **Step 3:** Mark the 2026-12-22 spec status as built/approved.
- [ ] **Step 4:** Commit the docs.

---

### Task 5: QA review

- [ ] **Step 1:** Dispatch the `qa` agent on the diff (wrapper + tests + docs) for security, code quality and spec compliance.
- [ ] **Step 2:** Address any findings; re-run `bun test` and `bun run typecheck`.
- [ ] **Step 3:** Only then move the live worktree / report done.