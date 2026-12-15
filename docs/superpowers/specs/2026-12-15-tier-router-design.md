# opencode-tier-router — design

Date: 2026-12-15. Status: awaiting approval.

## Intent

When the orchestrator holds a task and must decide whom to give it to, it
should decide by **complexity only**. Which provider serves that tier is
decided by the plugin, from live provider limits. Today the roster exposes 15
agents with the provider baked into the name and no information about
remaining budget, so the orchestrator picks by habit, burns a downgraded
Claude subscription, and stalls when a provider runs dry.

## Goals

- The orchestrator sees one agent per tier: `junior`, `mid`, `senior`,
  `principal`, `architect`, `qa`, `qa-deep`.
- Each dispatch to a tier is redirected to the concrete agent whose provider
  can best afford it right now.
- Cloud budget is reserved for the tiers that have no local substitute.
- Top tiers are never silently downgraded. When nothing suitable is
  available the dispatch is refused with the reason and the reset time.
- Every routing decision is visible to the orchestrator in the dispatch
  result.
- Paid overflow (OpenRouter) keeps `principal` and `architect` available
  under a hard daily spend cap.

## Non-goals

- Judging task complexity. The orchestrator does that.
- Choosing which model serves a tier. That stays with the
  `update-agent-models` skill; this plugin routes among agents that exist.
- Token accounting or attribution reports (existing skills cover those).
- A TUI or GUI part. Server part only.
- Routing `research`, `untrusted-web`, `untrusted-mail`, `compaction`.

## Anti-goals (failure even if it works)

- A principal, architect or qa-deep task quietly served by a local model.
- Money spent on OpenRouter beyond the cap, or without a visible notice.
- Blanking or refreshing the Claude login (the `claude` CLI fallback in the
  consumption script has done this; the plugin never invokes the CLI and
  never writes credential files).
- Tokens or keys in logs, storage, tool results or the repo.
- A plugin fault that blocks local tiers from running.

## Approaches considered

- **A. Collapse the roster to tiers; plugin resolves the provider.**
  Chosen. Simplest decision for the orchestrator, impossible to pick an
  exhausted provider, keeps native subagent behaviour.
- **B. Keep all agents, inject a live status board into context.** Rejected
  as the main mechanism: it relies on the orchestrator reading and obeying
  the board. Its visibility is kept, as the routing line on each result and
  a status tool.
- **C. A `dispatch` tool that also classifies complexity** with a local
  model. Rejected: moves the tier judgement to the weakest model in the
  swarm, and launching native subagents from a plugin tool is unproven.

## How it works

### Naming rule (decided)

`<tier>` is what the orchestrator calls. `<tier>-<provider>` is what runs.
The plugin reads the tier from the agent ID and the provider from the
agent's `model` field, so the suffix is for humans and cannot drift.

| Tier (visible) | Concrete agents (hidden) |
|---|---|
| `junior` | `junior-basalt`, `junior-corridor`, `junior-claude` |
| `mid` | `mid-basalt`, `mid-corridor`, `mid-claude` |
| `senior` | `senior-gpt` |
| `principal` | `principal-gpt`, `principal-claude`, `principal-openrouter` |
| `architect` | `architect-gpt`, `architect-claude`, `architect-openrouter` |
| `qa` | `qa-basalt`, `qa-corridor`, `qa-claude` |
| `qa-deep` | `qa-deep-claude`, `qa-deep-gpt` |

Concrete agents live in `opencode.jsonc` with `hidden: true`. A tier is any
prefix that has at least one concrete agent; longest prefix wins, so
`qa-deep-claude` belongs to `qa-deep`, not `qa`.

The visible tier agents are registered by the plugin (`ctx.agent.transform`),
with descriptions that speak about complexity only. Each tier agent is
fail-closed: all permissions denied, one step, and a system prompt that
reports "routing did not happen". If the plugin is disabled the tiers
disappear, which is loud; nothing falls back to an expensive inherited model.

### Dispatch

A `tool.hook("execute.before")` on the `subagent` tool:

1. Follow-up to an existing child session (`sessionID` set): leave untouched.
2. `agent` is a concrete or unrouted agent: leave untouched. This is the
   manual override ("use mid-claude for this").
3. `agent` is a tier: take a limits snapshot, run the policy, replace
   `agent` with the chosen concrete agent.
4. Policy refuses: fail the tool call with a message the orchestrator reads,
   for example `senior unavailable: gpt exhausted (resets Thu 14:00), claude
   weekly 100% (resets Mon 09:00). Split the task for mid, or ask the user.`

`execute.after` appends one routing line to the result, for example
`[router] mid → mid-corridor (basalt busy: 2 running; claude weekly 81%, held
for senior+)`. Overflow dispatches add the day's spend against the cap.

### Limit sources

Each source returns `{ state: ok | tight | exhausted | unknown, usedPct,
resetsAt, detail }` per provider, cached in memory.

| Provider | Source | Cache |
|---|---|---|
| claude | `GET claude.ai/api/oauth/usage` with the stored OAuth token, read-only. Uses 5-hour, weekly, and per-model weekly caps (the Fable cap applies only to agents on a Fable model). `usedPct` is the highest applicable window. | 3 min |
| gpt (ChatGPT Pro) | Unproven, see "To prove first". Fallback is reactive only. | 3 min |
| openrouter | `GET openrouter.ai/api/v1/key` for usage; the plugin stores the day's starting usage in `ctx.storage` and computes spend today. | 1 min |
| basalt, corridor | `GET <baseURL>/models` with a 2 s timeout for liveness, plus the plugin's own count of running dispatches per provider. | 30 s |

Reactive layer for every provider: a `retry` hook marks a provider
`exhausted` when it returns a rate-limit or quota error, until the reset the
error names or a 15-minute cooldown. This covers stale caches and providers
with no usage source.

A source that fails yields `unknown`. Unknown providers stay eligible but
rank after known-good ones.

### Policy

A pure function `choose(tier, snapshot, config)`. Per tier, an ordered list
of providers, each with a ceiling on `usedPct` above which that tier may not
use it.

| Tier | Order and ceilings (defaults) | If none eligible |
|---|---|---|
| junior, mid, qa | basalt and corridor (whichever has fewer running dispatches; dead endpoints skipped), then claude ≤ 70% | refuse (only when both local endpoints are down and Claude is held back) |
| senior | gpt ≤ 90%, claude ≤ 90% if a `senior-claude` exists | refuse, with the hint to split for mid or ask the user |
| principal, architect, qa-deep | gpt ≤ 100%, claude ≤ 100%, then openrouter while today's spend is under the cap | refuse, with reset times; goes to the user |

- Ceilings implement the reserve: cheap tiers stop taking cloud budget
  first, so the last slice is kept for the top tiers.
- `qa-deep` has no OpenRouter agent by default, so it waits for a reset.
- Order, ceilings, the daily cap and the cooldown are plugin options.
  Defaults are the table above; cap default is 10 USD per day (OpenRouter
  bills in USD).
- If the policy itself throws, local tiers fall back to the first live local
  agent and cloud tiers are refused with the error. The fault is logged.

### Status

A `router_status` tool and a `/router` command print the current snapshot:
per provider state, used %, reset time, running dispatches, overflow spend
today, and for each tier which agent would be chosen now and why.

## Config migration (part of this build)

Backup first (`opencode.jsonc.bak-2026-12-15`, with a numeric suffix if one
exists), validate JSONC after, smoke-test one dispatch per provider.

| Now | Becomes |
|---|---|
| `junior`, `junior-2`, `junior-cloud` | `junior-basalt`, `junior-corridor`, `junior-claude` |
| `mid`, `mid-2`, `mid-claude` | `mid-basalt`, `mid-corridor`, `mid-claude` |
| `senior` | `senior-gpt` |
| `principal`, `principal-gpt` | `principal-claude`, `principal-gpt` |
| `architect`, `architect-gpt` | `architect-claude`, `architect-gpt` |
| `qa`, `qa-2`, `qa-cloud` | `qa-basalt`, `qa-corridor`, `qa-claude` |
| `qa-deep` | `qa-deep-claude` |

- Models are unchanged by the rename.
- New agents (my call, each to be confirmed against `opencode models`
  before use): `qa-deep-gpt` on `openai/gpt-6.3-astra#high`;
  `principal-openrouter` and `architect-openrouter` on
  `openrouter/openai/gpt-6.3-astra` at high effort if that string and
  variant exist, otherwise the nearest listed Astra entry.
- Descriptions that name old agents ("use mid-2 instead") are rewritten to
  name tiers. The stale comment block is rewritten to the new scheme.
- The `update-agent-models` skill names the old agents. Updating it is a
  separate follow-up, because a skill edit needs its own re-test.
- Other places that name agents (`~/CLAUDE.md` names `untrusted-mail`, which
  is unchanged; any project-level instructions) are searched and listed
  before the rename is applied.

## To prove first (spike, before the plan's main tasks)

Each has a fallback, so a negative result changes the build, not the goal.

1. `execute.before` can replace `agent` on the `subagent` tool, and a
   `hidden` agent can be launched that way. Fallback: no hook rewrite; the
   plugin sets each visible tier agent's model through `ctx.agent.transform`
   and reloads when the choice changes (loses per-call balancing between
   basalt and corridor).
2. Failing the tool call from `execute.before` reaches the orchestrator as a
   readable error. Fallback: route to a fail-closed agent that returns the
   refusal text.
3. A usable ChatGPT Pro usage source exists (the endpoint the Codex CLI
   reads, using the credential OpenCode already holds via
   `ctx.integration.connection`). Fallback: reactive only, plus a manual
   "gpt is exhausted until …" override in `/router`.
4. Child-session completion is observable through `ctx.event.subscribe`, for
   the running-dispatch count. Fallback: count dispatches in the last N
   minutes.

## Constraints

- OpenCode 2.5.1, server plugin, Promise API, TypeScript, one dependency
  (`@opencode/plugin`).
- Model resolution hooks cannot cross providers; provider choice must happen
  by choosing the agent.
- Loaded from the local checkout through `plugins` in the global config,
  with options. Config edits apply live.
- Credentials are read at call time from where they already live; nothing is
  copied.
- Repo: `github.com/bb1/opencode-tier-router`, private.

## Left to the builder

- File layout, type names, test fixtures.
- Exact wording of tier descriptions, refusal messages and routing lines,
  within the examples above.
- How the pace of use within a window is shown in status (plain percentages
  are enough for routing).

## Testing

- Policy: unit tests over snapshots, one per row of the policy table plus
  the refusal and fault paths.
- Sources: unit tests against recorded response fixtures, including failure
  and missing-field cases. No live calls in tests.
- Roster parsing: longest-prefix tier matching, agents with no model,
  unknown providers.
- Live: after migration, one real dispatch per tier, and one forced
  exhaustion (ceiling set to 0 through options) to see the reroute and the
  refusal.
