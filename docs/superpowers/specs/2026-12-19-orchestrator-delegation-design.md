# Orchestrator delegation enforcement and the backlog loop: design

Status: approved by the owner ("Do that", 2026-12-19). Source: the owner's observation of the svd-orchestrator session on 2026-12-19 — the orchestrator explored the codebase itself (42.8M input tokens by 07:22 UTC) while child capacity sat idle between dispatch waves, and delegation stopped between waves even though local slots were free.

## Intent

The `orchestrator` agent's guidance should make two things binding:

1. **Delegation-first.** The orchestrator plans, dispatches, reviews and decides; it does not implement, research or verify work itself. Every unit of work goes to a `tier/*` subagent, matched to its complexity.
2. **A standing backlog loop.** When a child reports back, the orchestrator immediately dispatches its follow-up, or the next task in its plan when no follow-up is obvious. It keeps delegating while capacity is free, and stops when the capacity is gone or the plugin's pacing view says slow down.

## Goals

- The orchestrator session spends its tokens on planning, dispatch prompts and review — not on doing the work.
- Local slots stay full: free capacity is converted into dispatches without waiting for the user to prompt another wave.
- The plugin's pacing view remains the single "slow down" signal: the PACE block's mode and stated cloud concurrency, read via `router_status`.

## Non-goals and anti-goals

- No plugin-side registration or modification of the `orchestrator` agent. The agent is declared in the owner's config; the 2026-12-17 live spike proved a plugin-side update clobbers it (README, "Pacing and the orchestrator agent"). The `tier-router` context entry stays the plugin's prompt channel.
- No new skill. The PACE block already carries the slow-down signal; a skill would be opt-in and could be missed.
- No budget calculations in the prompt; the existing rule stands.
- No behaviour change for non-orchestrator sessions: the context entry keeps its current text for every other agent.
- Anti-goal: delegating work that is not needed. "Keep dispatching" applies to the plan's backlog, never to inventing work.

## Approaches considered

| | Approach | Verdict |
|---|---|---|
| A | A bundled skill teaching the delegation loop | Rejected: skills load on demand; the orchestrator may never invoke it. The protocol must always be in context. |
| **B** | **Extend `ORCHESTRATOR_PROTOCOL` (the static text of the `tier-router` context entry for `agent: "orchestrator"`)** | **Chosen.** The established channel, always present, static, unit-tested (`src/wiring.ts`). |
| C | Put the rules in the owner's config agent `description` | Rejected: owner config, not the plugin's; the plugin cannot guarantee it stays in sync. The context entry is the plugin's own lever. |

## Design

### Protocol text (`src/wiring.ts`, `ORCHESTRATOR_PROTOCOL`)

The existing pacing sentences stay (call `router_status` before a substantial dispatch wave and after any quota failure; follow the PACE block; keep concurrent cloud subagents at or below its stated concurrency; in CONSERVE defer optional work; never drop a required gate or downgrade required expertise; no budget calculations). Added:

1. **Delegation-first:** you plan, dispatch, review and decide; you do not implement, research or verify work yourself. Every unit of work goes to a subagent on a `tier/*` agent, matched to its complexity. Touch files only as far as planning a dispatch, writing one, or reviewing a result requires.
2. **The loop:** when a child reports back, immediately dispatch its follow-up, or the next task in the plan when no follow-up is obvious.
3. **Capacity steering:** keep dispatching while capacity is free — a local slot with room (its `running` count below its `M` in `router_status`) or cloud-bound work within the concurrency the PACE block states. When capacity is exhausted, wait for the next completion before dispatching more. When the plan has nothing left to delegate, stop and report.

### Stop condition (owner's call, 2026-12-19)

Local-first: a full local board does not by itself push work to cloud beyond what the router routes there anyway (fallback/overflow), bounded by the PACE-stated concurrency. The orchestrator never dispatches cloud-bound work beyond that bound, and CONSERVE defers optional work as today.

### Ripple

- `README.md`, "Pacing and the orchestrator agent": the protocol description gains the delegation-first rule and the backlog loop.
- `test/wiring.test.ts`: the orchestrator-protocol test covers the new clauses; the "other sessions carry no protocol" test keeps passing unchanged.

## Effect

The context entry is written when a session is routed, so new orchestrator sessions pick the new protocol up on the next plugin load. Running orchestrator sessions keep their current entry.

## What's left to the builder

Exact wording (concise, imperative, the existing protocol's voice) and test assertions.

## Addendum 2026-12-19: CONSERVE keeps local lanes running

Owner clarification after the first live run: the svd orchestrator read the protocol's CONSERVE
sentence ("In CONSERVE, defer optional work even when capacity is free") as a stop sign and idled
the local board. CONSERVE never means stop: it means local lanes keep running — the owner's working
level is 3-4 local subagents on the qwen lanes — and only optional cloud-bound work is deferred.

This amends the stop-condition section ("CONSERVE defers optional work as today"). The protocol
sentence now reads "CONSERVE never means stop: local lanes keep running — dispatch local subagents
while their slots have room — and only optional cloud-bound work is deferred", and the PACE block's
CONSERVE line reads "Defer optional cloud-bound work while the CONSERVE pace holds; local lanes
keep running." Pacing has always bounded cloud concurrency only, never local slots, so this states
what the design already permitted.