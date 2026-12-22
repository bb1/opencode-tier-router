# opencode-tier-router — design

Date: 2026-12-15. Status: approved and built. Revision 3 (tier models, with build amendments).

## Intent

When the orchestrator holds a task and must decide whom to give it to, it
should decide by **complexity only**. Which provider serves that work is
decided by the plugin, from live provider limits. Today the roster exposes 15
agents with the provider baked into the name and no information about
remaining budget, so the orchestrator picks by habit, burns limited
subscriptions, and stalls when a provider runs dry.

The system must run **100% locally**. Cloud is an add-on that raises quality
when it is available.

## Goals

- Tiers are selectable models: `tier/junior`, `tier/mid`, `tier/senior`,
  `tier/principal`, `tier/architect`, `tier/orchestrator`. Any agent, and any
  session through the model picker, can use one.
- One agent per role. Role (system prompt, permissions) and capacity (tier)
  are separate.
- Each session on a tier model is served by the real model that can best
  afford it right now, chosen from live limits.
- Cloud budget is reserved for the tiers that benefit most from it.
- With no cloud at all, every tier still works on local models.
- Each tier can name a local fallback and say when it applies. No tier is
  ever downgraded without a visible "fallback" line.
- Every routing decision is visible to the orchestrator.
- Paid overflow (OpenRouter) keeps the top tiers available under a daily
  spend cap.

## Non-goals

- Judging task complexity. The orchestrator does that.
- Choosing which models belong in a tier. That stays with the
  `update-agent-models` skill; this plugin routes within the lists it is
  given.
- Token accounting or attribution reports.
- A TUI or GUI part. Server part only.
- A proxy provider that forwards requests itself.

## Anti-goals (failure even if it works)

- A principal or architect task quietly served by a local model while cloud
  is configured.
- Money spent on OpenRouter without a visible notice.
- Any cloud endpoint contacted when cloud is switched off.
- Damaging another tool's login (the `claude` CLI fallback in the
  consumption script has blanked credentials; the plugin never invokes that
  CLI and never writes `~/.claude` or `~/.codex`).
- Tokens or keys in logs, storage, tool results or the repo.
- A plugin fault that leaves a request running on an expensive model, or
  that blocks local work.

## Approaches considered

- **A. Hidden `<tier>-<provider>` agents, rewritten at dispatch.** The
  first design. Works on paper, but needs about 17 agents, a rename, and
  covers subagents only.
- **B. Status board in the orchestrator's context.** Rejected as the main
  mechanism: it relies on the orchestrator obeying it. Its visibility is
  kept as the routing line and the status tool.
- **C. A `dispatch` tool that also classifies complexity.** Rejected: moves
  the tier judgement to the weakest model.
- **D. Tier models resolved by switching the session's model.** Chosen. The
  user's idea; proven by spike. One mechanism for primary sessions and
  subagents, no rename, no hidden agents.
- **E. A real proxy provider.** Rejected: it would re-implement every
  provider's login and protocol.

## How it works

### Tier models (proven by spike)

The plugin registers a provider `tier` whose models are the tier names. The
provider has no backend: its base URL points at a closed local port.

Every prompt admitted to any session passes the plugin's `prompt` hook. This
includes the first prompt of a subagent's child session. The hook:

1. Reads the session. If its model is `tier/<name>`, the session becomes
   tier-managed: the plugin records `{ tier, current }` for the session in
   `ctx.storage`.
2. For a tier-managed session, takes a limits snapshot and runs the policy.
3. Calls `ctx.session.switchModel` to the chosen real model. The switch
   applies to the prompt being admitted.
4. If the policy refuses, throws. For a subagent this reaches the
   orchestrator as the tool error text, verbatim. (Amendment 2026-12-22: the throw is a defect, so it
   only becomes that call's tool error when the launch is alone in its step; the plugin now wraps the
   `subagent` tool's `execute` so a refusal is a scoped tool error even beside other calls — see
   `2026-12-22-subagent-refusal-design.md`.)

A tier-managed session is **sticky**: on later prompts it keeps its current
real model while that model is still eligible, and moves only when it is
not. If the user picks another real model by hand, the plugin sees a model
it did not set and stops managing the session. Picking a `tier/*` model
again resumes it.

Fail-closed: if the plugin does not resolve a tier model, the request goes
to the closed port and fails. A `retry` hook stops retries for provider
`tier` so the failure is immediate and says "tier router did not resolve
this session".

### Config shape

```jsonc
"agents": {
  "orchestrator": { "mode": "primary",  "model": "tier/orchestrator" },
  "junior":    { "mode": "subagent", "model": "tier/junior" },
  "mid":       { "mode": "subagent", "model": "tier/mid" },
  "senior":    { "mode": "subagent", "model": "tier/senior" },
  "principal": { "mode": "subagent", "model": "tier/principal" },
  "architect": { "mode": "subagent", "model": "tier/architect" },
  "qa":        { "mode": "subagent", "model": "tier/mid" },
  "qa-deep":   { "mode": "subagent", "model": "tier/principal" }
},
"plugins": [{
  "package": "/home/bb1/code/opencode-tier-router",
  "options": {
    "cloud": true,
    "overflow": { "provider": "openrouter", "dailyCapUSD": 10 },
    "tiers": {
      "mid": {
        "models": [
          "basalt/qwen4-35b-a3b#xhigh",
          "corridor-inference/qwen4-35b-a3b",
          { "model": "claude-agent/sonnet#medium", "ceiling": 70 }
        ]
      },
      "senior": {
        "models": [
          { "model": "openai/gpt-6.2-sol#medium", "ceiling": 90 },
          { "model": "claude-agent/opus#high", "ceiling": 90 }
        ],
        "fallback": "basalt/qwen4-35b-a3b#xhigh"
      },
      "principal": {
        "models": [
          "openai/gpt-6.3-astra#high",
          "claude-agent/opus#high",
          { "model": "openrouter/openai/gpt-6.3-astra", "overflow": true }
        ],
        "fallback": { "model": "basalt/qwen4-35b-a3b#xhigh", "onlyWhenCloudOff": true }
      }
    }
  }
}]
```

- `models` is the tier's ordered list of real models. An entry is a model
  string or an object with `ceiling` (highest used % at which this tier may
  use that provider; default 100) and `overflow` (paid entry, subject to
  the cap).
- `fallback` is one model used only when no entry in `models` is eligible:
  every cloud entry is exhausted or over its ceiling, or cloud is off. A
  fallback dispatch always carries a "fallback" routing line. Written as
  `{ model, onlyWhenCloudOff: true }`, it is used when cloud is off or has
  no login, and the tier refuses when cloud is configured but dry.
- A provider is **local** if it has no limit source (basalt, corridor, LM
  Studio). Every tier must have a local model, in `models` or as
  `fallback`; the plugin reports a config error for a tier that has none.
  The fallback must be local.
- Model strings and variants are validated against the model registry at
  load. An unknown entry is dropped with a warning in status.

### Policy

A pure function `choose(tier, snapshot, options, current?)`.

1. Walk the tier's entries in order. An entry is eligible when its provider
   is alive, not marked exhausted, and at or below the entry's ceiling;
   overflow entries also need today's spend under the cap.
2. Consecutive local entries are one group: the live one with the fewest
   running sessions wins.
3. `current`, if eligible, wins (stickiness).
4. Nothing in `models` eligible: use `fallback` if the tier has one and its
   condition holds, with a "fallback" routing line that names why (for
   example `openai 5-hour window full until 14:10, claude weekly 100%`).
5. Otherwise refuse, with reasons and reset times.
6. A session running on its fallback is not sticky: at its next prompt it
   moves back to `models` as soon as an entry is eligible again.

Defaults (my calls, all options):

| Tier | `models` | `fallback` |
|---|---|---|
| junior, mid | local group, then Claude ≤ 70% | none needed (local first) |
| senior | GPT ≤ 90%, Claude ≤ 90% | local, whenever cloud has nothing (decided by the user) |
| principal, architect | GPT, Claude, OpenRouter overflow | local, only when cloud is off; refuse when cloud is dry |
| orchestrator | Claude ≤ 90%, GPT ≤ 90% | local, whenever cloud has nothing |

Ceilings implement the reserve: cheaper tiers stop taking cloud budget
first.

A provider whose limits cannot be read is `unknown` and counts as 100% used:
skipped by entries with a ceiling below 100, used in order by the rest.

### Local-only operation

`"cloud": false`, or no cloud login present, means: no cloud limit source is
constructed, no cloud endpoint is contacted, and cloud entries are ignored.
Every tier resolves to its local entries or its fallback. A `/router cloud off|on`
command flips the switch at run time.

### Limit sources

Each returns `{ state: ok | exhausted | unknown, usedPct, resetsAt, detail }`.

| Provider | Source | Cache |
|---|---|---|
| claude | `GET claude.ai/api/oauth/usage` with the stored OAuth token, read-only. 5-hour, weekly, and per-model weekly caps (the Fable cap applies only to entries on a Fable model). `usedPct` is the highest applicable window. | 3 min |
| openai | `GET chatgpt.com/backend-api/wham/usage` with the plugin's own Codex login. 5-hour and weekly windows. See below. | 3 min |
| openrouter | `GET openrouter.ai/api/v1/key`; the day's starting usage is kept in `ctx.storage` to compute spend today. | 1 min |
| local | `GET <baseURL>/models`, 2 s timeout, for liveness. Running sessions counted by the plugin (incremented at switch, decremented by the `experimental.idle` hook). | 30 s |

Reactive layer for every provider, through the `retry` hook: a quota error
(an error code naming a usage limit, or a stated reset more than 5 minutes
away) marks the provider exhausted until the stated reset or a 15-minute
cooldown, and vetoes the retry so the session fails at once with a readable
message. Short rate limits keep OpenCode's normal backoff.

### ChatGPT usage source (proven live)

- OpenCode's OpenAI login is "Sign in with ChatGPT" token sharing. That
  token cannot read usage (401 on `wham/usage`, no rate-limit headers;
  openai/codex#54219).
- The user's app share for OpenCode is 100% of the plan, so plan usage is
  the binding number.
- With a Codex login, `wham/usage` returns `plan_type`,
  `rate_limit.limit_reached`, and `primary_window` (5 h) and
  `secondary_window` (7 d), each with `used_percent` and `reset_at`.
  `additional_rate_limits` may be null. A redacted sample is in
  `test/fixtures/wham-usage-plus.json`.
- The plugin's Codex login lives at
  `~/.local/share/opencode-tier-router/codex/auth.json` (mode 600), separate
  from `~/.codex`. The access token lasts about 10 days; the plugin
  refreshes it near expiry and writes the file back atomically. A failed
  refresh leaves the file untouched and reports `openai: unknown, login
  needed`. Re-login: `CODEX_HOME=<that dir> npx @openai/codex login`.
- If the app share is lowered below 100%, this source over-reports
  headroom; the reactive layer still catches the 429.

### Paid overflow

Only entries marked `overflow` spend money. The cap is checked when a
session is switched to an overflow entry, so sessions already running may
finish above it (my call, not yet confirmed by the user). The real hard
stop is a credit limit set on the OpenRouter key itself; the README says so.
Each overflow routing line shows today's spend against the cap.

### Visibility

- Routing line: an `execute.after` hook on the `subagent` tool prepends one
  text item to the result's `content`, for example
  `[router] mid → corridor-inference/qwen4-35b-a3b (basalt busy: 2 running)`.
- `router_status` tool and `/router` command: per provider state, used %,
  reset time, running sessions, overflow spend today; per tier, which model
  would be chosen now and why; config warnings.

## Amendments made during the build (2026-12-15)

Where this section and the text above disagree, this section is what was
built. Each item was a recorded ruling.

1. **Eligibility.** A cloud entry is usable when its provider's state is
   unknown and the entry's ceiling is 100, or when the state is known and
   usage is below 100% and at or below the ceiling. A known 100% is never
   usable. Unreadable numbers (NaN) make an entry unusable.
2. **Paid overflow is temporary.** A session on an overflow entry is not
   sticky, the same as fallback; it moves back at its next prompt once a
   subscription entry is eligible.
3. **OpenRouter spend today** is the `usage_daily` figure the key endpoint
   reports. Nothing is kept in plugin storage for it.
4. **Quota errors.** A retry error is a quota error when it has status 429
   and names a usage limit or quota (an ordinary `rate_limit_exceeded` is
   excluded), or when it carries a retry-after above 5 minutes. The provider
   is then exhausted until that retry-after, or for the cooldown when none
   is given.
5. **Registry check.** Tier entries are checked against OpenCode's model
   registry when a tier-managed session is routed and for status, not at
   load (the registry is incomplete during plugin setup). Provider and model
   ID are checked; variants are not. The check is capped at 5 s. Until one
   check has succeeded nothing is routed or read. A tier whose models are
   missing from the registry is refused for sessions still on `tier/*` and
   leaves already-routed sessions on their model.
6. **Cloud off.** Cloud sources are constructed but never read, so
   `/router cloud on` can enable them. No cloud host is contacted
   (verified with a connection capture).
7. **Unresolved tier.** The request fails with the connection error and is
   not retried. There is no custom message.
8. **`/router`** posts its result as a normal prompt asking the model to
   show the status verbatim, which costs one small model turn.
   `router_status` remains the tool for the model.
9. **Refused subagent sessions** are removed, but only when the session is
   a child, on a tier model, unknown to the router, and has no history.
10. **Order of a route.** The record is written before the model switch and
    undone if the switch fails, so a storage fault cannot leave a session
    unmanaged on a real model.
11. **Requests are bounded.** Every usage request has a 10 s timeout and
    the local probe 2 s; a stale "exhausted" reading is re-read after 30 s.

## Config migration (part of this build)

Backup first (`opencode.jsonc.bak-2026-12-15`, numeric suffix if it
exists), validate JSONC after, then one live dispatch per tier.

| Now | Becomes |
|---|---|
| `junior`, `junior-2`, `junior-cloud` | `junior` on `tier/junior` |
| `mid`, `mid-2`, `mid-claude` | `mid` on `tier/mid` |
| `senior` | `senior` on `tier/senior` |
| `principal`, `principal-gpt` | `principal` on `tier/principal` |
| `architect`, `architect-gpt` | `architect` on `tier/architect` |
| `qa`, `qa-2`, `qa-cloud` | `qa` on `tier/mid` |
| `qa-deep` | `qa-deep` on `tier/principal` |
| (new) | `orchestrator`, primary, on `tier/orchestrator` |

- The models the removed variants used become the entries of the tier
  lists, unchanged. No model is added except the OpenRouter overflow entries
  for principal and architect, to be confirmed against `opencode models`.
- `research`, `untrusted-web`, `untrusted-mail`, `compaction` keep their
  fixed local models.
- Descriptions that name removed agents are rewritten. The stale comment
  block is rewritten. Other files that name removed agents are searched and
  listed before the change.
- The `update-agent-models` skill must learn that tier lists live in the
  plugin options. That is a separate follow-up with its own re-test.

## Spike results (2026-12-15, OpenCode 2.5.1, isolated instance)

| Check | Result |
|---|---|
| Placeholder provider registers; `tier/*` listed by `opencode models` | pass |
| Primary session started on `tier/mid`; `switchModel` in the `prompt` hook serves that same prompt from the real model | pass |
| Subagent whose agent model is `tier/mid`: the child's first prompt passes the hook and is switched before its first request | pass |
| Two parallel dispatches resolve independently (one basalt, one corridor) | pass |
| Throwing in the child's `prompt` hook reaches the orchestrator as the exact error text | pass — but only for a launch **alone in its step**; beside another call the defect ended the turn, fixed 2026-12-22 by wrapping the `subagent` tool's `execute` |
| Text prepended to the subagent result's `content` is read by the orchestrator | pass |
| Unresolved tier model fails (connection refused), after retries | pass; retries to be vetoed |
| `experimental.idle` fires per session with `sessionID` | pass |

Not yet proven: the Codex token refresh call; whether a refused child
session lingers and needs `ctx.session.remove`; `ctx.storage` behaviour
across plugin reloads.

## Constraints

- OpenCode 2.5.1, server plugin, Promise API, TypeScript, one dependency
  (`@opencode/plugin`). Two hooks used are marked experimental
  (`experimental.idle`, and the retry veto relies on `retry`); the README
  names the OpenCode version tested.
- Loaded from the local checkout through `plugins` in the global config.
- Credentials are read at call time from where they already live. The only
  credential the plugin owns is its Codex login.
- Repo: `github.com/bb1/opencode-tier-router`, private.

## Left to the builder

- File layout, type names, fixtures.
- Wording of tier model names in the picker, refusal messages and routing
  lines, within the examples above.
- Storage key layout and cleanup of records for finished sessions.

## Testing

- Policy: unit tests over snapshots: each default tier, stickiness, local
  group balancing, fallback (always, only-when-cloud-off, absent, return
  from fallback), unknown
  providers, overflow cap, refusal text.
- Sources: unit tests against recorded fixtures, including failures and
  missing fields. No live calls in tests.
- Options: validation errors (tier without a local entry, unknown model).
- Live, after migration: one dispatch per tier; a forced exhaustion
  (ceiling 0) showing reroute and refusal; a run with `cloud: false` in
  which no cloud host is contacted.
