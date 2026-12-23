# Refused subagent launch stays a tool error: design

Status: **built** — branch `fix/subagent-refusal-tool-error`, 2026-12-22. Reproduced on unchanged code
(checks 0a/0b) and verified live on 2.6.7 (check 1); see `test/live/README.md`, "Refused subagent launch
stays a tool error". The owner first approved a capacity check in `execute.before`; this design reaches
the same goal with a different mechanism (see "Options").

## Problem

When every slot of a tier is taken, a subagent launch on that tier should give the orchestrator a tool
error, so that it retries later. Instead the orchestrator's whole turn sometimes ends:
`Failed to drain Session … cause="RouterRefusal: mid unavailable: all local slots busy: …"`. The log
holds eight of these, the first on 2026-12-21.

### Cause

1. **A throw from the `prompt` hook is a defect, not an error.** OpenCode lets only `execute.before`
   fail (`core/src/plugin/hooks.ts`, `Failures`); the adapter runs session hooks with `Effect.promise`
   (`@opencode/plugin/dist/promise/adapter.js:514`). The subagent tool maps typed errors only, so the
   defect leaves the tool call unhandled.
2. **A defect ends the turn only when another tool call of the same step is still running.** OpenCode
   then interrupts the other calls and fails the step with the defect. When the refused launch is the
   only call still running, the defect's text becomes that call's tool error and the turn goes on.
   (`core/src/session/runner/step.ts` at v2.6.7: lines 211-230, 357-365 and 418.)

So the trigger is a refusal **in a step with parallel calls**. Two refused launches in one step are
enough: the first one's defect interrupts the second.

This is not a change between OpenCode 2.5.1 and 2.6.7: the code in point 2 is the same in both. The
checks on 2.5.1 passed because each refused launch was the only call in its step. Refusals that do not
crash leave no log line, which made it look as if every refusal crashed. The log fits: on 2026-12-22
several child sessions were created and gone again (404) shortly before the crashes at 19:11, 19:15 and
19:18 UTC, without ending the turn.

Points 1 and 2 are read from the source, not reproduced yet. Live check 0 below does that first.

A `RouterFault` (`tier router failed: …`, `src/index.ts:308`) is thrown from the same hook and ends the
turn in the same way.

## Goals

- A refused or failed launch fails that call alone, with the router's exact text, whatever else runs in
  the step. The other calls finish.
- One routing decision, made in one place.

## Non-goals

- No change to `choose()`, slots, running counts, or the refusal texts.
- Primary sessions: their refusal already reaches the user as a clean error.

## Options

| | Approach | Verdict |
|---|---|---|
| A | Capacity check in `execute.before` | Rejected as the fix: two parallel launches with one free slot both pass the check, the second is then refused in the prompt hook, and the turn ends as today. It also misses `RouterFault`, and must repeat how OpenCode picks the child's model |
| B | A plus slot reservations shared with the router | Rejected: closes the race, but adds state that must be released on every path (declined permission, failed launch, stop, reload) |
| **C** | **Wrap the subagent tool's `execute`** | **Chosen**: converts the refusal where it surfaces, so there is no second check and no race |

For A, the child's model is `input.model`, else for a follow-up (`input.sessionID`) the child's current
model unless the agent changes, else the agent's model, else the parent's
(`core/src/tool/plugin/subagent.ts`). A check would have to follow all four, plus stickiness and the slot
a running child already holds.

## Design

### The wrapper (`src/index.ts`, next to the `execute.after` hook)

In a `ctx.tool.transform`, `editor.update("subagent", …)` replaces `tool.execute` with a new function
that calls the original with the same input and context and returns its result.

That is all it does, and it is enough: OpenCode runs a replaced `execute` as a promise, and turns any
rejection into a `Tool.Error` with the same message (`adapter.js:433-449` and `559-561`). Such an error
is settled inside its own call. Upstream tests this for a tool that dies with a defect
(`core/test/plugin/promise-tool.test.ts`, "Promise tools that rethrow a decline …", in 2.5.1 and 2.6.7).

- **It must be a new function.** If `execute` is left as it is, the adapter keeps the original and
  nothing is converted. The code needs a comment that says so, because the wrapper looks like a no-op.
- **It must not throw** while it is being installed: that would disable the whole plugin.
- **No `subagent` tool** (disabled or renamed): log one line, once, and go on.
- Built-in tools are registered before configured plugins, and every rebuild starts from fresh tools, so
  the wrapper always finds the tool and is applied once.

### What stays

- `prompt` hook: still throws `RouterRefusal` and `RouterFault`. Correct its comment: the throw is a
  defect, and the wrapper makes it a tool error for a subagent.
- `removeIfFresh`: still removes the refused child before the throw.
- `execute.after`: returns early for a failed call, as today.
- `router.ts`, `policy.ts`, `board.ts`: unchanged. No `wouldRefuse()`.

### Scope

All launches through the `subagent` tool, with no test for the tier: a launch that does not fail passes
through unchanged. Any other defect in a launch also becomes a tool error, which is wanted.

## Known limits

- Other ways to prompt a tier session from a tool are not covered: `opencode.session.create` and
  `opencode.session.prompt` in Code Mode, and Code Mode's own `agent()`. None has been seen to fail.
- A launch now runs through OpenCode's promise adapter. When the user stops the turn during a launch,
  the launch is aborted by signal and may take a moment longer to settle.

## Testing

Unit tests in `test/index.test.ts`. The fake tool editor needs `get` and `update`, and a fake `subagent`:

1. `execute` is replaced by a different function that passes input and context on unchanged and returns
   the original's result.
2. A rejection of the original comes out with the same message.
3. Without a `subagent` tool: setup completes, `router_status` is registered, one log line even after
   several rebuilds.

The existing tests for refusals, `removeIfFresh` and the routing line must pass unchanged.

Live, on 2.6.7 in an isolated instance, recorded in `test/live/README.md`. Use fake providers on a local
server, as for the mid-turn fallback: the real hosts are often full, and corridor may not be touched
during its quiet hours, which `isolated.sh` does not copy.

| # | Case | Expected |
|---|---|---|
| 0a | **Before the change**, slots full: one `mid` launch alone in its step | tool error, turn goes on |
| 0b | **Before the change**, slots full: a `mid` launch and `bash sleep 10` in one step | turn ends with `RouterRefusal` |
| 1 | 0b after the change | exact refusal text as tool error; `bash` finishes; turn goes on |
| 2 | One free slot, two `mid` launches in one step | one runs and reports back, one is refused; turn goes on |
| 3 | A normal launch, then a follow-up with its `sessionID` | routing line first on both; background results arrive |
| 4 | Launch permission set to ask, user declines **without a message** (a reject with a message is a `CorrectedError` — feedback; the turn goes on by design) | turn stops, as before the change |
| 5 | User stops the turn during a launch | turn stops; no child keeps running |

If 0a or 0b does not behave as expected, stop: the cause above is wrong and the design goes back to the
architect. No refused child may be left in the session list after 1 and 2.

## Documents to update with the build

- `2026-12-15-tier-router-design.md`: "How it works" step 4, a new amendment, and a note on the spike row
  "Throwing in the child's `prompt` hook …" that it was checked for a launch alone in its step.
- `README.md`: the refusal bullet in "How it works", and "Compatibility" (the plugin now relies on
  replacing a built-in tool's `execute`).
