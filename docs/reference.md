# Reference

The full behaviour of the tier router. For the overview and a quick start, see the [README](../README.md). File paths below are relative to the repository root.

An OpenCode server plugin that turns capacity tiers into selectable models: `tier/junior`, `tier/mid`, `tier/senior`, and so on.
An agent or a session picks a tier by how hard the work is. The plugin picks the real model that serves it, using each provider's live limits.
Each tier has a set of equal models, and the one with the most room left serves it. Cheaper tiers stop using cloud budget first, because each entry has a usage ceiling.
When none of them is usable, the tier walks its ordered fallback list. A fallback is always announced, never silent.
Every tier keeps a local model unless you opt it out, so it keeps working when cloud is off or dry.
Paid OpenRouter overflow keeps the top tiers available, under a daily spend cap.

> **Breaking change in 0.3.0.** `models` is no longer an ordered list: every entry in it is an equal, and the router picks the one with the most headroom. A list that used to be a ladder (best model first, weaker ones after it) is now a set of equals, so a weaker entry gets picked whenever it has more room. Move the weaker entries to `fallback`, which is now an ordered list. A config in the old shape still loads unchanged: a single `fallback` string or object reads as a one-element list.

## How it works

- The plugin registers a provider `tier` whose models are the configured tier names. It has no backend: its base URL is a closed local port.
- Each prompt passes the plugin's `prompt` hook. This includes the first prompt of a subagent's child session.
  - When the session's model is `tier/<name>`, the plugin chooses a real model and switches the session to it for that same prompt.
  - When no model is eligible, the plugin refuses with the reasons and reset times. For a subagent, that text reaches the orchestrator as the tool error — the plugin wraps the `subagent` tool's `execute`, so a refusal fails that one call even when the launch runs beside other tool calls in the same step — and the refused child session, which never ran a turn, is removed. See "Compatibility".
- When a routed session's model hits a cap in the middle of a turn, the plugin moves the session to the next eligible model, on any provider, and the turn goes on. See "Mid-turn fallback".
- A routed session is sticky. It keeps its model while that model stays eligible.
  - This holds also when the client sends the `tier/*` model again with each prompt: the session's own record keeps it on its model.
  - If you pick another model by hand, the plugin stops managing the session: **it then has no fallback**. It logs one line, `[tier-router] released session <id>: model changed by hand (recorded <model>, session on <model>)`. The same happens, with its own reason, when the session's tier is removed from the config.
  - If you pick a `tier/*` model again, the plugin manages it again.
- Fail-closed: a tier model the plugin did not resolve goes to the closed port and fails at once. Retries for provider `tier` are vetoed.

## Configuration

Load the plugin from a local checkout through `plugins` in `opencode.jsonc`, and put agents on tier models:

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
  "package": "/path/to/opencode-tier-router",
  "options": {
    "cloud": true,
    "overflow": { "provider": "openrouter", "dailyCapUSD": 10 },
    "slots": { "basalt": "auto", "corridor-inference": 1 },
    "tiers": {
      "junior": { "models": ["basalt/qwen4-35b-a3b#low", "corridor-inference/qwen4-35b-a3b#low"] },
      "mid": {
        "models": ["basalt/qwen4-35b-a3b#xhigh", "corridor-inference/qwen4-35b-a3b"],
        "fallback": ["openai/gpt-6.2-sol#low"]
      },
      "senior": {
        "models": ["openai/gpt-6.2-sol#low"],
        "fallback": ["claude-agent/sonnet#medium", "basalt/qwen4-35b-a3b#xhigh"]
      },
      "principal": {
        "models": ["claude-agent/opus#high", "openai/gpt-6.3-astra#medium"],
        "fallback": [{ "model": "basalt/qwen4-35b-a3b#xhigh", "onlyWhenCloudOff": true }]
      },
      "architect": {
        "models": ["claude-agent/claude-fable-5-2[1m]#medium", "openai/gpt-6.3-astra#high"],
        "requireLocal": false
      },
      "orchestrator": {
        "models": ["claude-agent/opus#high", "openai/gpt-6.3-astra#medium"],
        "fallback": ["basalt/qwen4-35b-a3b#xhigh", "corridor-inference/qwen4-35b-a3b"]
      }
    }
  }
}]
```

| Option | Default | Meaning |
|---|---|---|
| `cloud` | `true` | `false` runs everything locally. See "Local-only operation" below. |
| `overflow.provider` | `"openrouter"` | The paid provider. Every entry on it is an overflow entry. |
| `overflow.dailyCapUSD` | `10` | Overflow entries are skipped once today's spend reaches this. |
| `cooldownMinutes` | `15` | How long a provider stays marked exhausted after a quota error that states no wait. |
| `slots` | `{}` | Concurrent-session limit per local provider: a whole number, or `"auto"` to admit new sessions by the host's live KV occupancy, for example `{ "basalt": "auto", "corridor-inference": 1 }`. A provider not listed is unlimited. See "Slots" below. |
| `kvHoldSeconds` | `45` | How long a primary session still holds its provider's KV after its turn ends (rule 3 in "Live KV admission" below), in whole seconds. `0` turns rule 3 off. |
| `quietHours` | `{}` | Per-provider local-time windows `"HH:MM-HH:MM"` (may cross midnight), for example `{ "corridor-inference": "22:50-01:00" }`. Inside a window the plugin does not touch the provider's host at all: no liveness probes, no assignments; a session on it moves away at its next prompt. A turn already in flight when the window opens still reaches the host until it ends. |
| `offHours` | none | The local-time window `"HH:MM-HH:MM"` (may cross midnight) in which this machine is normally off, for example `"23:00-08:00"`. Advisory: pacing, slot counts and runway leave these hours out, and `router_status` advises winding down from an hour before. Routing never reads it, so late work is served as usual. Not to be confused with `quietHours`, which blocks a host. |
| `maxRunningMinutes` | `120` | A session OpenCode calls running is ignored after this long without activity. See "Slots" below. |
| `codexHome` | `~/.local/share/opencode-tier-router/codex` | Where the plugin's own Codex login lives. It may not be `~/.codex` or `~/.claude` or inside them (symlinks are followed); such a value is a config error and the default is used. |
| `historyPath` | `~/.local/share/opencode-tier-router/consumption.sqlite` | Where the consumption history (the calibration store behind the slot counts) lives. It may not be `~/.codex` or `~/.claude` or inside them; such a value is a config error and the default is used. See "Consumption history" below. |
| `tiers.<name>.models` | — | The tier's real models. They are equals: the one with the most headroom serves (see "Policy"). |
| `tiers.<name>.fallback` | `[]` | An ordered list of models, local or cloud, tried in order only when no entry in `models` is eligible. |
| `tiers.<name>.requireLocal` | `true` | `false` lets the tier have no local model at all. Such a tier refuses while cloud is off. |

In this example, `junior` and `mid` are local first, and `mid` falls back to a cheap cloud model when both hosts are full or down. `senior` falls back to Sonnet, then to local. `principal` refuses rather than dropping to local while cloud is on. `architect` has no fallback and no local model. `orchestrator` falls back to both local hosts in turn.

- A model is written `provider/id` or `provider/id#variant`.
- A `models` entry is either a model string or `{ "model", "ceiling", "overflow", "weight" }`.
  - `ceiling` (0–100, default 100) is the highest used % of that provider at which this tier may use it.
  - `weight` (a number above 0, default 1) multiplies a cloud entry's headroom, so `2` makes an entry win against one with up to twice its room. It does not affect local entries. Any other value is a config error, and the entry is skipped.
  - Every entry whose provider is `overflow.provider` is a paid overflow entry, subject to the daily cap, whether or not it says `overflow: true`. A plain `"openrouter/…"` string is therefore capped too.
  - `overflow: true` on an entry of any other provider is a config error, and the entry is skipped.
- `fallback` is a list. Each element is a model string or `{ "model", "ceiling", "onlyWhenCloudOff" }`.
  - The old single forms, `"fallback": "basalt/…"` and `"fallback": { "model", "onlyWhenCloudOff" }`, still work and read as a one-element list.
  - A fallback entry may be a cloud model. It is judged like an entry of `models`, with its own `ceiling` (default 100). One on `overflow.provider` is paid overflow, under the daily cap.
  - A fallback entry may be on a provider that is also in `models`, for example Sonnet behind Opus, each with its own ceiling.
  - A malformed element is a config error naming `fallback[i]`; that element is skipped and the rest kept.
- A fallback entry written as `{ "model", "onlyWhenCloudOff": true }` is used only when cloud is off or has no login. When cloud is configured but dry, it is skipped: the next fallback entry is tried, and without one the tier refuses. On a cloud model the flag makes the entry unusable; `check-tiers` warns about it.
  - A cloud entry that the registry check dropped (see below) still counts as cloud configured. While cloud is on, such a tier refuses and names each dropped entry as `<model> not in the model registry`; see "Local-only operation" for how to resolve it.
- A provider is local when it has no limit source. The providers with a limit source are `claude-agent`, `openai` and `openrouter`.
  - Any other provider counts as local: it is only probed for liveness, has no usage ceiling, and stays in use when cloud is off. **Keep other cloud providers out of tiers.**
- Every tier needs a local model, in `models` or in `fallback`, unless it says `"requireLocal": false`. A tier without one, and without that opt-out, is a config error and is dropped.
- Every entry is checked against OpenCode's model registry (provider and model id; the variant is not checked). The check runs when a tier-managed session prompts and for each status, not before every prompt, and is capped at 5 s.
  - It is not done at load: during plugin setup, OpenCode 2.5.1's registry lists only its built-in models, not the configured providers.
  - An unknown entry, or fallback entry, is dropped on its own; the rest of the list stays. A fallback that is used names the dropped entries as its reason, for example `fallback: openai/sol#medium not in the model registry`.
  - A tier left without a local model is dropped, unless it says `requireLocal: false`. A session on its `tier/*` model is refused with `<tier> unavailable: its models are not in the model registry right now`. A session already routed by that tier stays on its model.
  - Until one check has succeeded, no tier is available and no provider is read. A check that fails or times out keeps the previous result.
  - Each drop is listed under `warnings:` in the status.
  - Only the providers of entries that pass are probed or read. A provider that appears later, for example after a login, is used from the next prompt without a reload.

## Policy

For each prompt in a tier-managed session:

Routing a session reads only the providers its tier names, in `models` and `fallback`. A tier of local models never waits on a cloud usage request.

1. An entry is eligible when:
   - its provider is alive, has a login and is not marked exhausted;
   - its used % is at or below the entry's ceiling (a provider whose limits cannot be read counts as 100% used, so only an entry without a ceiling stays eligible);
   - for an overflow entry, today's spend is also under the cap.
   An entry that is not eligible is skipped, not ranked last.
2. The session's current model wins while it stays eligible (stickiness), even when another entry has more room or a local host is free again. A session on a fallback entry or on a paid overflow entry is not sticky. It moves back as soon as an entry of `models` is eligible again.
3. Otherwise the entries of `models` are equals, ranked:
   1. **Local first.** An eligible local entry always beats a cloud one, wherever it is listed: locals cost nothing. Among local entries, the one with the fewest running sessions wins — the merged count the status shows; `slots` takes no part in the ranking, it only decides eligibility. Ties go to the earliest entry. See "Slots".
   2. **Then cloud, by headroom.** Headroom is the entry's ceiling minus the provider's used % (the fullest of its windows, and a per-model cap that matches the model), times the entry's `weight`. The most headroom wins. On a tie a known reading beats an unknown one, then the earliest entry wins. An unknown reading counts as no headroom.
   3. **Paid overflow last.** Overflow entries are used only when no other entry is eligible, ranked the same way.
4. If nothing in `models` is eligible, the fallback list is walked in order. The first entry that is eligible (as above, with its own ceiling) and whose `onlyWhenCloudOff` condition holds is used. Its routing line names why, for example `fallback: openai exhausted until 14:10, claude-agent 100% used`. Fallback entries skipped before it are named too, as `fallback <model> <reason>`.
5. Otherwise the tier refuses, with the reasons and reset times. A tier with no local model (`requireLocal: false`) refuses while cloud is off with `<tier> unavailable: cloud off and the tier has no local model — switch cloud on with /router cloud on`.

Reactive layer: a quota error vetoes the normal retry. A session the plugin manages then falls back (see "Mid-turn fallback"); any other session fails at once with a readable message. A quota error is one of OpenCode's cap types (`provider.quota`, `provider.chatgpt-limit`, `provider.chatgpt-workspace-limit`) whatever its status, an HTTP 429 naming a usage limit or quota, or any error whose stated wait before retrying is more than 5 minutes. Short rate limits keep OpenCode's normal backoff.

- A quota error marks that provider exhausted for the stated wait, or for `cooldownMinutes` when none is given, at most 7 days. The status shows the mark with the model that hit the limit, for example `(quota error (429) on openai/sol#medium)`.
- The provider's usage is read again no later than 30 s after the mark. A reading that says the provider is fine ends the mark only once the mark has lived `cooldownMinutes`. A source that over-reports headroom therefore cannot end the mark at once and send the next session into the same limit. A mark shorter than that simply runs out. A reading that is unknown or exhausted leaves the mark in place.
- The retry veto and the marks apply to **every session in this OpenCode server that uses the provider**, not only to tier-managed sessions: the `retry` hook sees them all, and a marked provider is skipped by every tier.
- A usage request that fails or answers unreadably is retried after 30 s, not after the source's normal cache time.

### Mid-turn fallback

OpenCode runs the `prompt` hook only for user prompts. A subagent's `<background-result>` wakes its parent without it, and an orchestrator is woken that way most of the time. Two more checks cover this:

- **On a cap.** When the model of a managed session, primary or subagent, hits a quota error, the plugin marks the provider and applies the policy again without the failed model. It switches the session and OpenCode retries the same step at once, with the tool results so far. If that model is capped too, the next one is tried. When nothing is eligible, the turn fails with the provider's error and the log names the reasons.
- **On going idle.** A managed primary session is routed again, so its next wake-up starts on the model the policy picks now. This is how ceilings hold between user prompts, and how a session returns from its fallback. Going idle waits at most 5 s for it. A refusal keeps the session where it is. OpenCode runs no idle hook after a failed or interrupted turn, so the check is skipped then.

A cap during a compaction is the exception: OpenCode keeps the compaction's model, so when that is the session's own model the turn fails. The session has moved by then, and its next turn works. Give the `compaction` agent a local model to avoid this.

Each move is logged, and a primary session's model is told through its context entry. A session on a model picked by hand is never moved. To hand it back to the plugin, pick its `tier/*` model again.

## Slots

Local hosts serve a limited number of sessions at once. `slots` sets that limit per local provider — a fixed count, or `"auto"` for admission by the host's live KV cache:

```jsonc
"slots": { "basalt": 3, "corridor-inference": 1 }
```

- A local entry, or a local fallback entry, is eligible only while fewer sessions than its provider's slots run there. A provider not listed is unlimited.
- Among the eligible local entries of `models`, the one with the fewest sessions running wins, so the local hosts stay balanced. The count is the merged one the status shows (host-reported busy or the router's session count, whichever is higher); `slots` takes no part in the ranking — it only decides whether a host is full. Ties go to the earliest entry. Local fallback entries are not balanced: they are tried in their order.
- A session never needs a second slot where it already runs: on the provider it runs on, its slot check passes, however full the host is. A follow-up to a running agent is therefore never refused or moved for slots. Once the session has ended, however, it holds nothing: if the host is then full, it moves to another free host, or is refused.
- Over the cap — after a reload, or when a session wakes without a prompt — nothing is stopped: new launches are refused until enough sessions end.
- A full local entry is simply skipped. When a cloud entry of the tier is eligible, the tier uses it.
- When every local entry of the tier, and every local fallback entry, are skipped only because their slots are taken, the tier refuses with:

  ```
  mid unavailable: all local slots busy: basalt 3/3, corridor-inference 1/1
  ```

  The cloud entries' reasons, in `models` and in `fallback`, are left out of this message. An orchestrator should retry the dispatch later.
- When other causes are mixed in, for example a host that is down, each full host is listed with the other reasons as `basalt 3/3 slots busy`, for example `mid unavailable: basalt down, corridor-inference 1/1 slots busy, claude-agent cloud off`.
- `slots` on a cloud provider (`claude-agent`, `openai`, `openrouter`), or a value that is neither `"auto"` nor a whole number of at least 1, is a config error, and that key is ignored.
- The status shows `running N/M` for a provider with numeric slots — with an event stream, `running N/M (host total)` — and `running N` otherwise; for an `auto` provider `running N/M (host, KV <used>/<budget>)`, or `running N (KV unknown)` when the host reports no KV. The consumption script does not count running sessions.

### Live KV admission (`"auto"`)

`"auto"` drops the session count and admits a new session by the host's live KV occupancy instead — the KV totals the `hostStatus` poll reads (see below):

```jsonc
"slots": { "basalt": "auto", "corridor-inference": 1 }
```

- `auto` needs a `hostStatus` entry of `kind: "slots"` for the provider: the KV totals come only from a slots poll. Without one — or with a `queue`/`events` entry — every new session is refused `KV unknown`, and the plugin reports a config warning naming the provider at load.
- The budget is the smallest live `n_ctx` across the host's slots; the reserve is one tenth of the budget, rounded up. `kvUsed` is **in-flight only**: it sums `ctx_used` over processing slots (`is_processing`) and nothing else. A new session is admitted while `kvUsed + held + reserve ≤ budget`; over it the host is skipped, and in the status and the refusal it appears as `basalt 950k/1M KV`.
- `held` is the KV of sessions that hold the provider but are not in flight. It is not read from the host: it is the sum of the holding sessions' last step sizes (from `session.step.ended`, last step wins, so a compaction shrinks it), minus what is already in flight: `held = max(0, kvCommitted − active)`, where `active` is `kvUsed` and `kvCommitted` is that sum. A session holds a provider when:
  1. it is in a turn on that provider;
  2. a descendant of it is in a turn, on whatever provider; or
  3. it is a primary session whose turn ended less than `kvHoldSeconds` ago.

  Rule 3 is primary sessions only — a finished subagent frees at once, so a follow-up wave is not held back for 45 s. An idle `ctx_used` is ignored for a different reason: an idle slot's conversation is a cache that gives way, not a constant — idle slots fill up by design and the host may evict them, so their `ctx_used` says nothing about room that is actually committed. Only what the sessions themselves last showed is held.
- The status shows the held part beside the in-flight part, for example `running 1/10 (host, KV 100k + 350k held/1M)`; with nothing held, `running N/M (host, KV <used>/<budget>)`. The routing line carries the same view: `basalt 0/6 running, KV 100k + 350k held/1M`. A refusal names the three parts: `KV 500k + 450k held + 105k reserve over 1M`. With nothing held the refusal is `KV <used> + <reserve> reserve over <budget>`.
- A session never competes with itself: a session whose own context is charged on a provider passes that provider's KV gate, however large its held context. Without this, an idle 950k orchestrator would be refused by its own context. `auto` gates new sessions only: a session already running on the host, and the idle re-route, bypass the gate exactly as they bypass numeric slots. A sticky session stays on an over-budget host.
- The server's live slot count is a hard ceiling on concurrent requests: a host reporting as many busy slots as it has is skipped with `N/M slots busy` (`6/6`). The router's own reserved sessions alone never trip it — the KV gate already protects the context they hold.
- Unknown KV fails closed, for new sessions only: a processing entry without a finite `ctx_used >= 0`, or any entry without a finite `n_ctx > 0`, or an empty array — carries no (or only partial) KV totals, and the host is skipped with `KV unknown`, never guessed as 0. Numeric slots and unlisted providers keep their fail-open behavior.
- A refusal where every local entry is skipped only for its slots names each host in its own form, mixed: `mid unavailable: all local slots busy: basalt 950k/1M KV, corridor-inference 1/1`. A `KV unknown` host is not a "slots busy" host: it is named as it stands, `mid unavailable: basalt KV unknown`.

**How sessions are counted.** At every routing decision the router reads OpenCode's own session list: a session whose `busy` is after its `idle` is running, on the provider of its model. Every session of this machine counts — subagents, primary sessions, resumed and woken ones, and those on a hand-picked model; the record decides, so a stale router memory does no harm. A fresh decision of the router covers the short gap until OpenCode records the session as running, and survives a reload. A session OpenCode calls running is ignored after `maxRunningMinutes` (default 120) without activity — each model step counts as activity; the limit catches a stale record, and also drops an agent whose single tool call runs that long. When the list cannot be read, the last good list carries the cap while it is under 60 s old — 60 s from the start of its read, the 60 s of a placement on purpose: a session started after that list was read still has its placement. After that, and right after a load whose first read fails, the router's own counts and placements carry it, fail-open; the own count is never mixed into a good list, because it still holds sessions that failed or were stopped. One log line per outage, `[tier-router] session list not readable: <reason>; slots use the last good list for up to 60 s, then the router's own count`, and the status names the fallback: `session list not readable; slots use the list read <N> s ago`, or `session list not readable; slots use the router's own count`.

Counted turns still feed the consumption history. A turn whose idle event never comes (an aborted turn) is dropped from that count after `maxRunningMinutes` with no new prompt; the drop logs one line, `[tier-router] busy interval expired: session <id> on <provider> after <N> min`. It no longer frees a slot — the session record decides that.

- **A single tool call longer than `maxRunningMinutes`** makes the session drop out of the count while it still runs. Its host may then take one session more than its slots. Raise `maxRunningMinutes` if your turns run that long.
- **A session whose process died** can still be called running and hold its slot until `maxRunningMinutes` after its last activity: a shutdown does not end a session, and the next server start resumes it, so `running` stays right for the ones that come back. Deleting the session frees the slot at once.

### Host-reported busy counts

The session record sees every OpenCode session of this machine. The load it cannot see — hermes, a script, a manual client, OpenCode on another machine — is what `hostStatus` reports: a local provider's own busy count, which the router reads on each snapshot and merges with its own:

```jsonc
"hostStatus": {
  "basalt": { "url": "http://192.168.1.10:18080/slots", "kind": "slots" },
  "corridor-inference": { "url": "http://192.168.1.20:5805/health", "kind": "queue" }
}
```

`kind: "slots"` counts entries with `is_processing: true` in a JSON array (a llama.cpp-style `/slots`); `kind: "queue"` reads `running`/`waiting` from an object. A `slots` host also reports its KV totals: the sum of `ctx_used` over **processing entries only** — an idle slot's conversation is a cache that gives way, not a constant, so idle `ctx_used` is ignored rather than counted — the smallest `n_ctx` among them, and the array length as the live slot count. The held part of an `auto` provider's KV comes from the sessions, not from these idle entries (see "Live KV admission"). The totals are reported only when every processing entry carries a finite `ctx_used >= 0` and every entry a finite `n_ctx > 0`; a partial or malformed report carries the busy count and the slot count but no (or only partial) KV totals, and `slots: "auto"` fails closed on it (see "Slots").

The `hostStatus` kinds are a table, not a chain of `if`s: `slots` and `queue` are polled kinds in `POLL_BACKENDS` in `src/hoststatus.ts` (each entry says whether its reading reports KV), and `events` is the streamed special case, with its own lifecycle. A new polled backend is a parser plus one line in that table — the transport (timeout, quiet checks, never throws) stays shared. On each snapshot the router takes `max(host busy, its own session count)`, so the higher of the two governs and the host's number never raises a provider's `slots` cap — the cap stays policy. The status line and the skip reason show where the count came from: `running 1/1 (host)` vs `(sessions)`.

`kind: "events"` is for a llama-swap host and knows *who* each in-flight request belongs to: it consumes the in-flight event stream (`GET /api/events`, SSE) and classifies every request by its User-Agent. OpenCode hardcodes an `opencode/...` User-Agent on every model request, so its sessions — this router's and any other OpenCode instance's — are "ours"; hermes and manual clients are not. For such a provider the cap counts the sessions running on it **and** the in-flight requests of OpenCode, whichever is higher — so other clients never consume the budget (one hermes session no longer blocks dev sessions), while balance still ranks by total load. The session record sees the OpenCode instances of this machine; the in-flight half of the count is there for OpenCode on other machines. The status line reads `running 2/2 (host 3)` — the cap's count against the slots, the host's total in parens. The stream is quiet-gated like every request to the host: it closes when the provider's `quietHours` window starts (an idle socket sends nothing) and reconnects after it; while it is down — or the host does not serve the stream — the router falls back to its session counts, exactly like a failed `slots`/`queue` reading. A plugin reload stops the previous stream instead of leaking one.

The reading is fail-open: an unreachable endpoint, a non-2xx, a timeout, or a wrong-shaped body falls back to the router's session count — it never marks the host down and never causes a refusal storm. One exception: `slots: "auto"` admits only on complete KV data, so a provider whose reading carries none refuses new sessions with `KV unknown` — fail-closed by design, and for new sessions only. It is quiet-gated like every other request to the host: nothing is sent during a provider's `quietHours` window, and a fetch that crosses into the window is discarded. One caveat is worth stating plainly: an aggregate count cannot say who owns each busy slot; treat the host reading as a strong signal, not ground truth.

## Local-only operation

`"cloud": false`, or no cloud login, means:

- cloud entries are ignored, in `models` and in `fallback`;
- no cloud limit source is read;
- no cloud endpoint is contacted.

Every tier then resolves to its local entries or its local fallback entries. A tier with `requireLocal: false` and no local model refuses instead: with cloud off its refusal says `cloud off and the tier has no local model`; without a login it names each provider's missing login.

One exception applies with cloud **on**: a tier whose local fallback is `onlyWhenCloudOff` and whose cloud entries are all missing from the model registry refuses; it does not fall back. Its cloud entries were configured, so the plugin does not treat the tier as local-only. The refusal names each missing entry and ends with ` — remove or correct the entry, or switch cloud off with /router cloud off`. To resolve it, either:

- correct the entry, or remove it from the tier, until it is listed by `opencode models`;
- or switch cloud off with `/router cloud off`, and the tier uses its fallback.

`/router cloud off` and `/router cloud on` flip the switch at run time, until changed with `/router cloud on|off`. The switch is kept in the plugin's storage, so it survives plugin reloads and restarts; switching back to the configured value removes it. If it cannot be stored, it still applies until the next reload, and a log line says so. See "Visibility" for how `/router` answers.

## ChatGPT usage

OpenCode's own OpenAI login cannot read ChatGPT plan usage. The plugin therefore reads it with a separate Codex login of its own, stored apart from `~/.codex`:

```sh
CODEX_HOME=~/.local/share/opencode-tier-router/codex npx @openai/codex login
```

- The plugin refreshes this login near expiry and writes the file back atomically, with mode 600.
- If the refresh fails, the file is left untouched, and `openai` shows as `unknown` with "login needed". Run the command again.
- The usage read is the plan's: the 5-hour and weekly windows.
- If OpenCode's share of the ChatGPT plan is set below 100%, this reading over-reports the headroom. The reactive layer still catches the 429.

The Claude usage is read with the Claude Code login in `~/.claude/.credentials.json`. The router only reads that file, never writes it. When the stored token is expired, or the usage request returns 401, the router runs `claude doctor` — a health check that sends no prompt and burns no tokens — to let the CLI refresh the login, then re-reads the file. If that fails, `claude-agent` shows as `unknown`.

Every request that carries a token or key (Claude usage, ChatGPT usage, Codex token refresh, OpenRouter key) refuses redirects, so a credential is never sent on to another host.

## Paid overflow

- Only overflow entries spend money: every entry on `overflow.provider`.
- Today's spend is OpenRouter's own daily usage for the key.
- The cap is checked when a session is switched to an overflow entry. Sessions already running there may finish above it.
- **The real hard stop is a credit limit set on the OpenRouter key itself.** Set one; `dailyCapUSD` is a routing rule, not a guarantee.
- Each overflow routing line shows today's spend against the cap, for example `[router] principal → openrouter/openai/gpt-6.3-astra (overflow: $3.20 of $10 today)`. An overflow entry in `fallback` is announced as a fallback instead (`fallback: <why>`), without the spend.
- A primary session shows no routing line of its own (see "Visibility"). A session you start yourself on a tier with an overflow entry therefore gives you no notice in the session when it starts spending. Only its model is told, with today's spend, and asked to mention the cost if you ask for long or repeated work. Keep primary agents on tiers without overflow entries, and use `/router` to see the current route.

## Visibility

- **Routing line.** When a subagent is launched, the plugin puts one line in front of the subagent tool's result. The orchestrator reads that line, for example `[router] mid → corridor-inference/qwen4-35b-a3b (corridor-inference 0 running)`.
  - In OpenCode 2.5.1 subagents run in the background. The tool returns a launch receipt at once, and the routing line is the receipt's first line.
  - The subagent's reply arrives later as a separate background-result message, without a routing line.
  - A follow-up sent to the same child session gets a routing line of its own, for example `(sticky)`.
- **Primary sessions.** A session without a parent has no subagent result to carry the line. Its route is given to the **model** instead, as a session instruction entry with key `tier-router`. OpenCode adds it to the session's instructions as a `<context key="tier-router">` block. This queues no message and starts no turn.
  - On every route that is not sticky (a first route, a change of model, a fallback, an overflow entry, a return from fallback or overflow), the entry is set to one of:
    - `This session uses tier "mid", currently served by basalt/qwen4-35b-a3b#low.`
    - `This session uses tier "senior", currently served by the local fallback basalt/qwen4-35b-a3b#low because openai exhausted until 14:10. Answers may be weaker than usual for this tier; say so when it matters.` On a cloud fallback entry it says `the fallback claude-agent/sonnet#medium` instead.
    - `This session uses tier "principal", currently served by the paid overflow model openrouter/openai/gpt-6.3-astra ($3.20 of $10 spent today). Mention the cost if the user asks for long or repeated work.`
  - A sticky route leaves the entry as it is.
  - When the plugin releases the session (a model picked by hand, or the tier removed from the config), it removes the entry. OpenCode then tells the model that the `tier-router` context no longer applies.
  - Live on 2.5.1, the entry is in the model's request from the very first turn, and the model answers "which tier and model are you on?" from it.
  - Each such route is also logged: `[tier-router] session <id>: [router] …`. A failure to set or remove the entry is logged and never holds or fails the prompt.
  - **You still see no line of your own** in the session: the entry is not a message, and the TUI and `opencode mini` show none. (A synthetic message was tried first: it reached the model, but no client showed it.) Use `router_status` or `/router` to see the routing yourself.
  - Child sessions get no entry; their line goes on the subagent result as above.
- **Status.** The `router_status` tool and the `/router` command show:
  - whether cloud is on;
  - per provider: state, used %, reset time, running sessions (`running N/M` with slots) and overflow spend today;
  - per tier: the model it would use now and why;
  - `managed sessions: N`, the sessions the plugin has routed since it was loaded and still manages;
  - config warnings.
- **`/router`.** The command:
  1. applies `cloud on` or `cloud off` if given;
  2. builds the status, preceded by `cloud switched on` or `cloud switched off` when the switch was given;
  3. submits it as a normal prompt in the current session: `Show me this tier router status exactly as it is, in a code block, with no commentary and no tool calls:`, followed by the status.
  - The model shows it at once. This costs one small model turn.
  - The prompt passes the `prompt` hook like any other, so a session on a `tier/*` model is routed first.
  - If the status cannot be built, the prompt carries `tier router status failed: <short error>` instead.
- **Typing `/router`.** Type it in the TUI or `opencode mini`. `opencode run "/router"` does not run commands in 2.5.1: it sends the text to the model as a plain prompt. To run a command from a script, use the session command endpoint, `POST /api/session/<id>/command` with `{"name":"router","text":"cloud off"}`.

## Checking a tier configuration

`scripts/check-tiers.ts` checks the tier router's configuration without changing anything:

```sh
bun <plugin dir>/scripts/check-tiers.ts [--config <opencode.jsonc>] [--models <file>]
```

- `--config` defaults to `~/.config/opencode/opencode.jsonc`.
- `--models` is a file holding `opencode models` output, one `provider/model` per line. Without it, the script runs `opencode models` itself.
- It finds the tier router's entry in `plugins` and parses its options exactly as the plugin does.
- It prints these sections, in order:
  - `TIERS`: every configured tier, with each entry's marks (`ceiling 70`, `overflow`, `weight 2`) and its fallback entries in order, for example `senior: openai/gpt-6.2-sol#low; fallback claude-agent/sonnet#medium, basalt/qwen4-35b-a3b#xhigh`. A tier the plugin would drop is printed from its configured values, followed by ` [dropped: <reason>]`.
  - `AGENTS`: the agents on `tier/*` models.
  - `FIXED AGENTS`: every other agent with a model, as `agent → provider/model#variant (mode)`, marked ` [not in the model list]` when that model is missing.
  - `ERRORS`, `WARNINGS`, and `RESULT: valid` or `RESULT: invalid (<n> errors)`.
- The exit code is 1 when there are errors. It never prints a provider block, a URL, a header, or any option value other than the tier lists.
- **Errors:**
  - every config error the plugin itself would report;
  - a tier entry or fallback entry whose `provider/model` is not in the model list;
  - a tier with no local model, unless it says `requireLocal: false`;
  - a local entry in `models` of a tier with a local `onlyWhenCloudOff` fallback entry. Such a tier would use that local model while cloud is on, instead of refusing;
  - a fixed agent whose model is not in the model list;
  - an agent on a `tier/<name>` that is not configured;
  - a `primary` agent on a tier with an overflow entry, in `models` or in `fallback`.
- **Warnings:**
  - a tier with `requireLocal: false` and no local model: `tier "<t>": has no local model (requireLocal false)`;
  - a cloud fallback entry with `onlyWhenCloudOff`, which can never be used;
  - a local `#variant` that the provider block does not declare for that model;
  - the cloud `#variant`s, in one line, since they cannot be verified from the model list;
  - a fixed-model agent whose model is also an entry of some tiers, all of them named (the agent is not routed). `compaction`, `research`, `untrusted-web` and `untrusted-mail` are exempt.

## Consumption and runway

`scripts/consumption.ts` shows how fast each subscription window is being used and how long each tier lasts at that pace. It runs without OpenCode:

```sh
bun <plugin dir>/scripts/consumption.ts [--config <opencode.jsonc>] [--json]
```

- It reads the tier router's options from the config, as `check-tiers` does. It builds the same limit sources and local probes as the plugin, and reads each provider named in a tier once.
- It is read-only, apart from what the sources already do: the plugin's own Codex login may be refreshed. With `cloud: false` in the config it contacts no cloud host and prints `cloud: off (config)`. Outside OpenCode the OpenRouter key comes from `OPENROUTER_API_KEY`.
- **`PROVIDERS`**, one line per usage window:
  - used %, reset time, and how much of the window has elapsed;
  - the pace (used % ÷ elapsed %, so 1.0x means reaching exactly 100% at the reset);
  - either `projected N% at reset`, or when 100% is reached and how long before the reset that is.
  - Special cases: under 5% elapsed the pace is not meaningful yet; a window without a known length gets no pace.
  - OpenRouter shows today's spend against the cap and the key's own credit. Local providers show `up` or `down`.
- **`TIERS`:**
  - the model the policy picks now, and when that entry crosses its ceiling at this pace (earliest over the provider's windows that apply to the model, per-model caps included) and whether that is before the reset;
  - then what the tier uses next: another entry, its fallback, or `refuses`.
  - A tier on local models has no limit. A tier on its fallback says why, and when the blocking window resets. Unknown usage is named, with the entries it makes unusable.
- With `offHours` set, elapsed time, pace and runway count only the hours the machine is on, and a reset during the off-hours also shows when the window is last usable.
- **`NOTES`:** the pace is an average so far, not a promise; the figures are the providers' own and count all devices; running sessions are not counted here (use `/router`).
- `--json` prints the same facts as one object (providers with windows, tiers with `runwayMs`, `crossesAt`, `beforeReset`, `next`).
- A failing source shows its short error on its line and the script still exits 0. It exits 1 only when the config or the tier router entry cannot be read. It never prints a token, key, account ID, email, URL or header.

## Pacing and the orchestrator agent

`router_status` (and the `/router` command) ends with a **PACE** block: the plugin's pacing view.
Per provider it shows each usage window against its target — the weekly target ramps 0%→80% over
its first six days and 80%→100% across the final day — with a mode (`normal` / `conserve` /
`burst`), that provider's **cloud slot** count, and a per-tier destination. It closes with the
**total cloud slots** — the sum across providers, capped at 15 — which is the orchestrator's whole
cloud-dispatch signal: it dispatches up to that total and never reasons about providers, because the
router places each cloud subagent on the provider with the most headroom.

A provider's slot count is **clamp(min(C5, A_W), 1, 15)** — the capacity the windows can carry,
limited by the pace allowance and gated by the mode.
**C5**, the 5-hour capacity, spends
the room to the provider's 5-hour cap evenly up to the window's reset. **A_W**, the weekly allowance,
is the burn that puts the weekly budget back on its landing curve — capped at the provider's landing
limit (claude's 80% architect reserve releases to 100% in the weekly window's last 3 hours; others
land at 100%) — over the next wave. Both terms divide by the measured burn: **Q**, the weekly-% one
busy subagent burns per hour, and **Q5**, its 5-hour analogue, are calibrated from the consumption
DB; manual overrides take precedence, the seeds (3 and 8) are the fallback. A bigger subscription
funds more slots: identical readings that give a small plan 1 slot give a 20× plan 8. Gates: a
provider in conserve, contradicted ("recovery unverified") or carrying an expired weekly reading
gets 1; one at or over its 5-hour cap gets 0 until the buffer releases; the paid overflow gets 0.
Three rules back it:

- **5-hour buffer:** a cloud provider at or over its 5-hour cap — 100% for every provider by
  default, `claude-agent` at 80% (its headroom reserve; the 80–100% band stays architect-only) — is
  blocked for every tier until the window's last 15 minutes, when the remainder may be spent (it
  expires at reset).
- **Landing, not bursting:** the weekly budget is paced to run out right around the weekly reset; on
  the final day the conserve band tapers to 0 at the reset, so a provider lands at the limit on time
  instead of running out hours early or leaving the budget unspent.
- **Unverified recovery:** after a quota failure that contradicts a healthy reading, advice stays
  conservative ("recovery unverified") until real work succeeds on that provider. A credit-gated
  model's (fable) credit exhaustion is isolated to that model — it never marks the provider, so
  opus/sonnet keep routing.

**Off-hours.** With `offHours` set, the pace, the slot counts and the runway count only the time the
machine is on; the 5-hour buffer and its last-15-minutes release are routing and stay on the clock. The
weekly target stands still overnight and lands at the last usable hour before the reset; Claude's
reserve releases in the last 3 hours the machine is on, so a reset at Tue 03:00 is treated as Mon
23:00; the 5-hour room is spread over the usable hours, which gives more slots late in the evening.
From an hour before the off-hours and during them the status ends with a line advising short tasks
only.

Pacing and the slot counts are advisory: they never change which model a session is served. Ceilings,
local slots and quota marks still enforce the limits.

The `orchestrator` agent is declared in **your config**, not registered by the plugin: a live spike
(2026-12-17) proved that a plugin-side agent update clobbers a same-id config agent — the user's
model, permissions and instructions are lost — so the plugin leaves agent registration alone and
instead tells orchestrator sessions the delegation and pacing protocol through the `tier-router` context entry:

```jsonc
"agents": {
  "orchestrator": {
    "description": "Plans the work and dispatches subagents by complexity.",
    "mode": "primary",
    "model": "tier/orchestrator"
  }
}
```

The protocol says: you plan, dispatch, review and decide, and never implement, research or verify
work yourself — every unit of work goes to a `tier/*` subagent matched to its complexity; when a
child reports back, dispatch its follow-up or the next task in the plan, keeping dispatching while
capacity is free (a local slot with room, or cloud-bound work up to the **total cloud slots** the
PACE block states — that total is the orchestrator's whole cloud signal; it does not choose or reason
about providers, the router places each subagent) and stopping when capacity is exhausted or the plan
has nothing left to delegate; call `router_status` before a substantial dispatch wave and after any
quota failure, follow its PACE block, in CONSERVE keep local lanes running and defer only optional
cloud-bound work, never drop a required gate — and make no budget calculations yourself. Budget
figures are never pushed into the context entry; only the static protocol is.

## Consumption history

While cloud is on, the plugin records its own consumption to a local SQLite database — the
calibration store behind the slot counts above, and the audit trail for them. What lands in it:

- **Readings:** per provider and window, the used % the source reported, its reset and the plan key,
  throttled so an unchanged reading is written at most every 5 minutes.
- **Busy intervals:** when subagents and primary sessions ran, on which provider, with the OpenCode
  **session id** and the **model routed at open** (`busy.model`, allowlist-validated; NULL when absent
  or invalid) — the join-ready handles for later attribution. Hours per role are the Q/Q5 evidence.
- **Events:** exhaustion marks, quota errors, contradictions and verified recoveries.

Where and how:

- `historyPath` (default `~/.local/share/opencode-tier-router/consumption.sqlite`), like `codexHome`,
  may not point inside `~/.codex` or `~/.claude`. The file is mode 0600; every table keeps 90 days.
- **Allowlisted columns only:** validated session ids in `busy.session_id` and validated routed cloud
  model references in `busy.model` (revision 4) — both nullable, nothing else: no tier names, no
  detail text, no message content, no tokens, URLs or emails. Anything failing its pattern is stored
  as NULL, and the row is kept.
- **Inert while cloud is off:** nothing is read or written; the one exception is closing the open
  intervals when cloud is switched off or the plugin unloads, so the hours stay honest. Intervals the
  machine going off cut short are closed at the next start, at the last observation before it and at most `maxRunningMinutes` after
  they began (`reboot`).
- Routing never waits on it: the hooks only enqueue, a deferred flush writes off the hot path, and a
  missing, corrupt or unwritable database degrades to a no-op recorder — the seed constants stay in
  charge and nothing about routing changes.

The reader audits it without OpenCode (`--json` for every view; `--provider`, `--since`/`--until`
filter; it never creates the file — an empty or missing database prints `no history yet`):

```sh
bun scripts/consumption-history.ts                     # the readings time table
bun scripts/consumption-history.ts --busy              # subagent/primary hours per provider per day
bun scripts/consumption-history.ts --busy --by-model   # hours by the model selected at open (revision 4)
bun scripts/consumption-history.ts --intervals         # raw intervals, session ids included
bun scripts/consumption-history.ts --events            # the mark and contradiction story
bun scripts/consumption-history.ts --calibration       # the same calibrate() the router runs
bun scripts/consumption-history.ts --landing           # did each window land at its reset?
```

## Skills

- The plugin registers every `skills/<id>/SKILL.md` in its own directory with OpenCode at load time. The id is the directory name; the name and description come from the frontmatter.
- The skill's path is the absolute `SKILL.md` path, so the skill's relative references and scripts resolve inside the plugin.
- A missing `skills` directory, an unreadable file or bad frontmatter is logged and skipped; it never stops the plugin.
- The bundled version replaces a skill of the same id that is already registered when the plugin loads (a built-in or another plugin's), and logs one line naming it.
- **Skill directories such as `~/.agents/skills` are different.** OpenCode 2.5.1 merges them after every plugin, and a skill there wins over the bundled one with the same id. The plugin cannot see or replace it.
  - Do not keep a separate copy of a bundled skill in such a directory.
  - Other tools can use the bundled skill by symlinking its directory, for example `ln -s <plugin dir>/skills/update-agent-models ~/.agents/skills/update-agent-models`. Both registrations then hold the same file.

## Compatibility

- Built and tested against OpenCode **2.5.1** (`@opencode/plugin` 2.5.1, Promise API, server part only). Mid-turn fallback and the subagent `execute` wrapper were checked live on **2.6.7**.
- The plugin replaces the built-in `subagent` tool's `execute` (via `ctx.tool.transform` → `editor.update`) so a refused launch is a tool error for that call alone, not a turn-ending defect. This relies on OpenCode running a *replaced* tool `execute` through its promise adapter, which converts any rejection into a `Tool.Error`; an untouched `execute` is left as it is. Verified on **2.6.7** (`test/live/README.md`, "Refused subagent launch stays a tool error"). If a future release stops converting a rejected `execute`, a refused launch beside another call in the same step could end the turn again.
- Two of the hooks it relies on may change between OpenCode releases:
  - `experimental.idle`: releases the router's own count and placement of a session that went idle. The running-session count itself is read from `ctx.session.list` (`SessionInfo.time.busy` and `time.idle`: `busy > idle` means running), so a turn that never reports idle still frees its slot as soon as OpenCode records it ended; a stale record is dropped after `maxRunningMinutes`.
  - `retry`: its veto makes unresolved tier models and quota errors fail at once. Mid-turn fallback also relies on OpenCode selecting the session's model again for each attempt. The docs do not promise that, so check it after an upgrade (`test/live/README.md`, "Mid-turn fallback").

## Development

```sh
bun install
bun test
bunx tsc --noEmit
```
