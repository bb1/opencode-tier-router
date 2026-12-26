# opencode-tier-router

**Pick a model by how hard the work is, not by which provider still has quota.**

An [OpenCode](https://opencode.ai) plugin that adds models such as `tier/junior`, `tier/mid` and `tier/senior`. For each prompt it reads your providers' live limits and hands the session to a real model that has room.

Tier names are your own: every key under `tiers` becomes a `tier/<name>` model. The names here are only examples.

```mermaid
flowchart LR
    A["Agent on<br/>tier/senior"] --> R{"Tier router<br/>reads live limits"}
    R -->|"1st: free slot"| L["Local models"]
    R -->|"2nd: most room left"| C["Cloud subscriptions<br/>Claude, ChatGPT"]
    R -->|"3rd: under the daily cap"| P["Paid overflow<br/>OpenRouter"]
    R -->|"4th: in listed order"| F["Fallback list"]
    R -->|"nothing usable"| X["Refusal with reasons<br/>and reset times"]
```

The router only considers the models you list for a tier.

## Features

- **Survives quota errors.** When a model hits its cap in the middle of a turn, the session moves to the next eligible model and carries on.
- **Stays put otherwise.** A session keeps its model while that model is usable.
- **Works offline.** With cloud off, tiers run on local models and no cloud endpoint is contacted.
- **Respects local hosts.** Limit concurrent sessions per host, and set quiet hours when a host must not be touched.
- **Limits spending.** Paid models come after the tier's other models and stop being picked at a daily cap.
- **Paces subscriptions.** `/router` shows usage against a weekly target and how many cloud subagents you can afford.

## Quick start

You need [Bun](https://bun.sh) and OpenCode 2.5.1 or later.

```sh
git clone https://github.com/bb1/opencode-tier-router.git
cd opencode-tier-router && bun install
```

Add the plugin to `~/.config/opencode/opencode.jsonc` and put your agents on tiers. Replace the model names with ones that `opencode models` lists:

```jsonc
"agents": {
  "mid":    { "mode": "subagent", "model": "tier/mid" },
  "senior": { "mode": "subagent", "model": "tier/senior" }
},
"plugins": [{
  "package": "/path/to/opencode-tier-router",
  "options": {
    "slots": { "my-gpu": 2 },
    "tiers": {
      "mid": {
        "models": ["my-gpu/qwen4-35b-a3b"],
        "fallback": ["openai/gpt-6.2-sol#low"]
      },
      "senior": {
        "models": ["claude-agent/opus#high", "openai/gpt-6.3-astra#medium"],
        "fallback": ["my-gpu/qwen4-35b-a3b"]
      }
    }
  }
}]
```

Then run `/router` in OpenCode. It shows the model each tier would use and any configuration warnings.

To read ChatGPT limits, the plugin needs [its own Codex login](docs/reference.md#chatgpt-usage). Claude limits use your existing Claude Code login; when its token expires, the router runs `claude doctor` to let the CLI refresh it.

## Options

| Option | Default | What it does |
|---|---|---|
| `tiers.<name>.models` | required | Equal candidates; the router picks the one with the most room |
| `tiers.<name>.fallback` | `[]` | Tried in order when no candidate is usable |
| `tiers.<name>.requireLocal` | `true` | Set to `false` to allow a tier without a local model |
| `cloud` | `true` | `false` runs everything locally |
| `slots` | unlimited | Concurrent sessions per local provider |
| `overflow.dailyCapUSD` | `10` | Daily spend above which paid models are skipped |
| `quietHours` | none | Per provider, when its host must not be contacted |
| `offHours` | none | When your machine is normally off, used for pacing |

Models can also have usage ceilings and weights. See [all options](docs/reference.md#configuration).

> [!IMPORTANT]
> - The daily cap is a routing rule, not a guarantee. Also set a credit limit on the OpenRouter key itself.
> - Only `claude-agent`, `openai` and `openrouter` count as cloud. Any other provider is treated as local, with no usage limits, so keep other cloud providers out of your tiers.

## Everyday use

The plugin brings its own skills, so you can just ask your agent:

| Ask | Skill used |
|---|---|
| "What's running, and what has room?" | `capacity` |
| "How long will my subscriptions last?" | `provider-consumption` |
| "Re-pick the models for my tiers" | `update-agent-models` |

`/router` shows the raw status, and `/router cloud off` switches to local only (`cloud on` switches back).

Usage history stays in a local SQLite file. It contains no message content or credentials.

## More

- [Reference](docs/reference.md): routing policy, slots, pacing, visibility and compatibility
- [Live test records](test/live/README.md)

## Development

```sh
bun install
bun test
bunx tsc --noEmit
```

## License

[MIT](LICENSE)
