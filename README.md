# opencode-tier-router

An OpenCode server plugin that turns capacity tiers into selectable models: `tier/junior`, `tier/mid`, `tier/senior`, and so on.
An agent or a session picks a tier by how hard the work is. The plugin picks the real model that serves it, using each provider's live limits.
Each tier has an ordered list of real models. Cheaper tiers stop using cloud budget first, because each entry has a usage ceiling.
Every tier keeps working on local models when cloud is off or dry. A fallback is always announced, never silent.
Paid OpenRouter overflow keeps the top tiers available, under a daily spend cap.

## How it works

- The plugin registers a provider `tier` whose models are the configured tier names. It has no backend: its base URL is a closed local port.
- Each prompt passes the plugin's `prompt` hook. This includes the first prompt of a subagent's child session.
  - When the session's model is `tier/<name>`, the plugin chooses a real model and switches the session to it for that same prompt.
  - When no model is eligible, the plugin refuses with the reasons and reset times. For a subagent, that text reaches the orchestrator as the tool error, and the refused child session, which never ran a turn, is removed.
- A routed session is sticky. It keeps its model while that model stays eligible.
  - If you pick another model by hand, the plugin stops managing the session.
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

| Option | Default | Meaning |
|---|---|---|
| `cloud` | `true` | `false` runs everything locally. See "Local-only operation" below. |
| `overflow.provider` | `"openrouter"` | The paid provider. |
| `overflow.dailyCapUSD` | `10` | Overflow entries are skipped once today's spend reaches this. |
| `cooldownMinutes` | `15` | How long a provider stays marked exhausted after a quota error. |
| `codexHome` | `~/.local/share/opencode-tier-router/codex` | Where the plugin's own Codex login lives. |
| `tiers.<name>.models` | — | The tier's real models, in order of preference. |
| `tiers.<name>.fallback` | — | One local model, used only when no entry in `models` is eligible. |

- A model is written `provider/id` or `provider/id#variant`.
- A `models` entry is either a model string or `{ "model", "ceiling", "overflow" }`.
  - `ceiling` (0–100, default 100) is the highest used % of that provider at which this tier may use it.
  - `overflow: true` marks a paid entry, which is subject to the daily cap.
- A fallback written as `{ "model", "onlyWhenCloudOff": true }` is used only when cloud is off or has no login. When cloud is configured but dry, the tier refuses instead.
- A provider is local when it has no limit source. The providers with a limit source are `claude-agent`, `openai` and `openrouter`.
- Every tier needs a local model, in `models` or as `fallback`. The fallback must be local.
- Before each prompt and each status, every entry is checked against OpenCode's model registry (provider and model id; the variant is not checked).
  - This is not done at load: during plugin setup, OpenCode 2.5.1's registry lists only its built-in models, not the configured providers.
  - An unknown entry is dropped.
  - A tier left without a local model is dropped. Its `tier/*` model stays in the picker and fails with `unknown tier`.
  - Each drop is listed under `warnings:` in the status.
  - Only the providers of entries that pass are probed or read. A provider that appears later, for example after a login, is used from the next prompt without a reload.

## Policy

For each prompt in a tier-managed session:

1. Walk the tier's `models` in order. An entry is eligible when:
   - its provider is alive, has a login and is not marked exhausted;
   - its used % is at or below the entry's ceiling (a provider whose limits cannot be read counts as 100% used);
   - for an overflow entry, today's spend is also under the cap.
2. Consecutive local entries form one group. The live one with the fewest running sessions wins.
3. The session's current model wins while it stays eligible (stickiness). A session on its fallback or on a paid overflow entry is not sticky. It moves back as soon as a regular entry is eligible again.
4. If nothing in `models` is eligible, the fallback is used when its condition holds. Its routing line names why, for example `fallback: openai exhausted until 14:10, claude-agent 100% used`.
5. Otherwise the tier refuses, with the reasons and reset times.

Reactive layer: a quota error vetoes the retry, so the session fails at once with a readable message. A quota error is an HTTP 429 naming a usage limit or quota, or any error whose stated wait before retrying is more than 5 minutes. It marks that provider exhausted for the stated wait, or for `cooldownMinutes` when none is given. Short rate limits keep OpenCode's normal backoff.

## Local-only operation

`"cloud": false`, or no cloud login, means:

- cloud entries are ignored;
- no cloud limit source is read;
- no cloud endpoint is contacted.

Every tier then resolves to its local entries or its fallback.

`/router cloud off` and `/router cloud on` flip the switch at run time, until the next restart. See "Visibility" for how `/router` answers.

## ChatGPT usage

OpenCode's own OpenAI login cannot read ChatGPT plan usage. The plugin therefore reads it with a separate Codex login of its own, stored apart from `~/.codex`:

```sh
CODEX_HOME=~/.local/share/opencode-tier-router/codex npx @openai/codex login
```

- The plugin refreshes this login near expiry and writes the file back atomically, with mode 600.
- If the refresh fails, the file is left untouched, and `openai` shows as `unknown` with "login needed". Run the command again.
- The usage read is the plan's: the 5-hour and weekly windows.
- If OpenCode's share of the ChatGPT plan is set below 100%, this reading over-reports the headroom. The reactive layer still catches the 429.

The Claude usage is read with the Claude Code login in `~/.claude/.credentials.json`. That file is only read, never written or refreshed.

## Paid overflow

- Only entries marked `overflow` spend money.
- Today's spend is OpenRouter's own daily usage for the key.
- The cap is checked when a session is switched to an overflow entry. Sessions already running there may finish above it.
- **The real hard stop is a credit limit set on the OpenRouter key itself.** Set one; `dailyCapUSD` is a routing rule, not a guarantee.
- Each overflow routing line shows today's spend against the cap.

## Visibility

- **Routing line.** When a subagent is launched, the plugin puts one line in front of the subagent tool's result. The orchestrator reads that line, for example `[router] mid → corridor-inference/qwen4-35b-a3b (corridor-inference 0 running)`.
  - In OpenCode 2.5.1 subagents run in the background. The tool returns a launch receipt at once, and the routing line is the receipt's first line.
  - The subagent's reply arrives later as a separate background-result message, without a routing line.
  - A follow-up sent to the same child session gets a routing line of its own, for example `(sticky)`.
- **Status.** The `router_status` tool and the `/router` command show:
  - whether cloud is on;
  - per provider: state, used %, reset time, running sessions and overflow spend today;
  - per tier: the model it would use now and why;
  - config warnings.
- **`/router`.** The command:
  1. applies `cloud on` or `cloud off` if given;
  2. builds the status, preceded by `cloud switched on` or `cloud switched off` when the switch was given;
  3. submits it as a normal prompt in the current session: `Show me this tier router status exactly as it is, in a code block, with no commentary and no tool calls:`, followed by the status.
  - The model shows it at once. This costs one small model turn.
  - The prompt passes the `prompt` hook like any other, so a session on a `tier/*` model is routed first.
  - If the status cannot be built, the prompt carries `tier router status failed: <short error>` instead.
- **Typing `/router`.** Type it in the TUI or `opencode mini`. `opencode run "/router"` does not run commands in 2.5.1: it sends the text to the model as a plain prompt. To run a command from a script, use the session command endpoint, `POST /api/session/<id>/command` with `{"name":"router","text":"cloud off"}`.

## Compatibility

- Built and tested against OpenCode **2.5.1** (`@opencode/plugin` 2.5.1, Promise API, server part only).
- Two of the hooks it relies on may change between OpenCode releases:
  - `experimental.idle`: counts running sessions per local provider.
  - `retry`: its veto makes unresolved tier models and quota errors fail at once.

## Development

```sh
bun install
bun test
bunx tsc --noEmit
```
