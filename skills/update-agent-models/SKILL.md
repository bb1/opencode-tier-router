---
name: update-agent-models
description: Use when re-picking or reordering the models behind the tier router's tiers (tier/junior, tier/mid, tier/senior, tier/principal, tier/architect, tier/orchestrator), when a subscription changes (new, downgraded, cancelled, expiring), when a tier refuses or keeps falling back, or when choosing cost-efficient models from artificialanalysis.ai data (Intelligence Index vs cost per task). Triggers on "re-pick my swarm", "which model should my agents run", "update agent models", "rebuild the tiers".
---

# Update Agent Models

## Core principle

Agents point at tiers (`"model": "tier/mid"`). The models live in the tier
router's plugin options: per tier a set of equals (`models`) and an ordered
`fallback` list. This skill rebuilds them; it does not give agents fixed models and does not create agents.

Detect state live, every run. Nothing — subscription status, scores, costs —
is trusted from memory or a previous run. artificialanalysis.ai (AA) supplies
quality and cost; `opencode` supplies availability; `check-tiers` supplies the
current tiers and validates the result; the user supplies what no tool reveals.

`CONFIG` below is `~/.config/opencode/opencode.jsonc` unless the user names
another file. `CHECK` is `bun ../../scripts/check-tiers.ts`, run from this
skill's directory (the script is in the plugin's `scripts/`). It only reads.
Exit code 1 with `RESULT: invalid` means the config has errors, not that the
command failed.

## How a tier behaves

Design against these rules; do not infer them from the config.

| Rule | Consequence for the design |
|---|---|
| `models` are equals: eligible local entries win first (fewest running sessions wins; `slots` only decides eligibility, never the ranking), then the cloud entry with the most headroom (ceiling − used %, × `weight`, default 1), overflow last | Order in `models` is not preference. Only put interchangeable models there; a weaker one is picked whenever it has more room. |
| A local entry with `slots: "auto"` (basalt) is eligible by live KV, not by a session count: `active + held + 10% reserve ≤ budget`, where `held` is the last step context of live sessions (in a turn, with a descendant in a turn, or a primary within `kvHoldSeconds` of ending) | An `auto` host can be ineligible at `0` running when `held` is high. Re-picking its model or variant does not change KV admission; switching `auto` ↔ a number is a behaviour change, not a tier edit. |
| `ceiling` N: usable while that provider is at or below N% used | Lower tiers get lower ceilings on a shared provider, so they stop spending it first. |
| No ceiling (100): also usable when usage cannot be read | Only for tiers that should keep using the provider blind. |
| Any ceiling under 100: skipped when usage cannot be read | The entry fails closed. |
| A provider at a known 100% is never usable | A second provider is the only cover for a dry one. |
| Used % is the fullest of the provider's windows (5-hour, weekly) | A low ceiling also takes the tier off the provider late in the week. |
| A per-model cap (Claude's Fable cap) blocks only entries of that model | Another model of the same provider is a useful later entry. |
| `fallback`: an ordered list, local or cloud, tried in order when nothing in `models` is eligible; each entry has its own `ceiling` | The weaker models go here, best first. Every use is announced (`fallback: <why>`) and never sticky. |
| A fallback entry may be on a provider also in `models` | e.g. Sonnet behind Opus, with its own ceiling. |
| A fallback entry with `onlyWhenCloudOff: true` | Skipped while cloud is on and configured; with nothing after it the tier **refuses** instead of dropping to local. |
| `requireLocal: false` | The tier may have no local model; with cloud off it refuses. |
| Providers with limits: `claude-agent`, `openai`, `openrouter`; all others are local | Keep other cloud providers out of tiers. |
| Every `openrouter` entry is paid overflow under the daily cap | See the fixed rules. |
| Routed sessions are sticky | An edit affects new sessions; running ones keep their model. |

## Fixed rules

These are the owner's rules. A recommendation that breaks one is wrong, even
when the user's request seems to ask for it; put such an idea under
"Decisions for you" (Step 6) and leave it out of the tiers block.

1. **Every tier has a local model**, in `models` or in `fallback`, unless the
   owner set `requireLocal: false` for it. Never add that flag on your own;
   keep it where the owner set it (today: `architect`).
2. **Top tiers are not downgraded to local while cloud is on.** `principal`
   keeps `onlyWhenCloudOff: true` on its local fallback entry. `architect`
   has no fallback at all, by owner decision (the weekly buffer is its safety
   margin); that is an example of an owner call, not a rule for every run.
   Make such tiers resilient with equals on different providers, never with a
   local entry in their `models`. Offline, entries without a ceiling keep
   trying cloud until the user runs `/router cloud off`; say so in the output.
3. **No `openrouter` entry** unless the user asks for paid overflow in this
   run. Never on a tier that a `mode: "primary"` agent uses.
4. **Agents keep their `tier/<name>` model.** Fixed-model agents (`research`,
   `untrusted-web`, `untrusted-mail`, `compaction`, and any provider-specific
   agent the config still has) are reported, not changed.
5. **No tier is added or removed** without the user asking.

## Workflow

### Step 1 — Recon (automatic, no questions)

```bash
opencode auth list                  # providers with stored credentials
opencode models                     # exact model strings usable right now
bun ../../scripts/check-tiers.ts --config "$CONFIG"   # TIERS, AGENTS, ERRORS, WARNINGS
```

From these build:

- **Tiers now** — the `TIERS`, `AGENTS` and `FIXED AGENTS` sections, verbatim.
- **Dead** — every `ERRORS` line, and any fixed-model agent (from `FIXED
  AGENTS`) whose model is absent from `opencode models` or whose provider
  auth is gone.
- **Dying** — entries on subscriptions the user reports as downgraded,
  cancelled or expiring (filled in Step 2).
- **Rot** — `WARNINGS`, provider blocks nothing uses or that share an
  endpoint, comment blocks that contradict the tiers. Report; fix only on
  confirmation; list what you could not check. The "cloud variant" warning
  matters only for a variant this run introduces.

In an OpenCode session, also call `router_status` for live usage per provider.

### Step 2 — State interview (ask; never assume)

Auth reveals credentials, not subscription state. Show the inventory and ask
only what it cannot reveal:

- Plan per subscription (Plus/Pro/Max/…) and what it covers.
- Downgraded/cancelled/expiring state with dates. "Still works for now" is
  not a state — get the end date.
- Which limit binds: short window, weekly window, per-model cap.
- Whether paid overflow is wanted (fixed rule 3).

Never reuse answers from an earlier run; when the user cannot answer, state
the assumption and give an alternate.

### Step 3 — Classify regimes

- **Flat-rate** — covered by an active subscription. The constraint is the
  limit, not money: read cost per task as "how fast this entry eats the
  limit".
- **Marginal-cost** — pay-per-use API. Optimise cost per intelligence point.
- **Local** — free, capability-bounded, always available.

### Step 4 — Fetch live AA data

Follow `references/aa-data-guide.md`. Hard rules:

- Fetch during the run; never quote scores or costs from memory.
- Never read a figure off the Pareto chart. Every figure carries a source or
  is flagged as an estimate.
- Record the exact AA slug next to every figure; Step 6 needs it.
- Per-effort scores need per-effort costs; label each cost with its variant.
- Every proposed `provider/model` must be in `opencode models`. That list
  has no `#variant`s: a local variant must be declared in the provider
  block's `variants`; a cloud variant the config has never used is proposed
  only with a caveat, an alternate, and a smoke test in Step 6.

### Step 5 — Design the tiers

For each tier decide the equals in `models` (each with `ceiling`, rarely
`weight`) and the ordered `fallback`. Principles, in order:

1. **Fixed rules first.**
2. **Availability** — a candidate is in an active regime (Step 3).
3. **Cost proportional to firing frequency** — tiers that fire often
   (`junior`, `mid`, `orchestrator`) start local or cheap; rare tiers may pay.
4. **Equals are equal** — `models` holds only models of about the same
   quality (same AA band); anything clearly weaker goes to `fallback`, best
   first. Compare tiers by their weakest member of `models`:
   junior ≤ mid ≤ senior ≤ principal ≤ architect. `orchestrator` ranks
   between senior and principal. A fallback entry may score lower than the
   tier below; say so when it does.
5. **Two providers behind every tier that must not stop** — as equals on
   different providers, or a cloud fallback entry on another provider.
6. **Ceilings ration a shared provider** — on one provider, ceilings rise with
   the tier's rank; the tier that binds a tight window gets the lowest.

When a higher-scoring model is passed over, state the trade-off.

### Step 6 — Recommend → confirm → apply

Write the proposed config to a scratch copy of `CONFIG` with only
`options.tiers` changed, and run `CHECK --config <copy>`. Fix every error
before showing anything. The output is, in this order:

1. **Table**, one row per entry: tier | role (`equal`, `fallback 1`,
   `fallback 2`, …) | model string | ceiling | AA score | cost/task
   (variant-labelled) | regime | change from now.
2. **The complete `tiers` block** as JSONC, ready to paste.
3. **Check result**: the `RESULT:` line and any warnings from the scratch copy.
4. **AA link**: `https://artificialanalysis.ai/models?models=<slugs>` with the
   slugs recorded in Step 4.
5. **Dead / dying / rot** from Step 1, each with a one-line fix.
6. **Decisions for you**: anything that would break a fixed rule, add or
   remove a tier, or touch a fixed-model agent — each as an option with its
   cost, not applied.
7. **Assumptions and hedges** from Step 2.

Then stop and wait for explicit confirmation. On approval, apply the approved
tiers exactly. If the approval is ambiguous or would fail `CHECK` or a fixed
rule, ask before editing; do not adjust it on your own.

1. Back up: `cp -p "$CONFIG" "$CONFIG.bak-YYYY-MM-DD"` (add `-2`, `-3` if it
   exists).
2. Replace `options.tiers` of the tier router's plugin entry. Touch no agent,
   no provider block. Update comments that describe the tiers.
3. `CHECK --config "$CONFIG"` must end in `RESULT: valid`. If not, restore the
   backup.
4. `router_status` (or `/router`): every tier resolves, no warnings.
5. Smoke-test one dispatch per changed tier and read its routing line
   (`[router] senior → …`). A never-used cloud variant must answer here.

## Common mistakes

- Giving an agent a fixed model, or creating `mid-claude`-style agents, to
  express a second provider. Add an entry to the tier's list.
- A weaker model among the equals in `models`, as if order still meant
  preference. It is picked whenever it has more room; put it in `fallback`.
- Dropping `onlyWhenCloudOff` from `principal`'s fallback "so it keeps
  working". That is a drop from the best model to the local one.
- A cloud-only tier without the owner's `requireLocal: false`. `CHECK`
  reports it; do not present a config that fails.
- A ceiling under 100 on an entry meant to work when usage is unreadable.
- Guessing AA slugs for the link.
- Validating by hand instead of running `CHECK`.
- Applying without an explicit confirmation turn.

## Example (illustrative figures — always re-fetch)

User: "re-pick my swarm; ChatGPT Plus, Claude downgraded last week, local
Qwen4 free. It should survive a dry subscription."

Table rows for one tier, and its block:

| Tier | Role | Model | Ceiling | AA | Cost/task | Regime | Change |
|---|---|---|---|---|---|---|---|
| senior | equal | `openai/gpt-6.2-sol#medium` | 70 | 52 | $0.64 (medium) | flat-rate | ceiling 90 → 70 |
| senior | fallback 1 | `claude-agent/sonnet#medium` | 80 | 50 | $0.70 (medium) | flat-rate | new |
| senior | fallback 2 | `basalt/muse-glimmer-1.5-30b#xhigh` | | 25 | free | local | was the only fallback |

```jsonc
"senior": {
    "models": [{ "model": "openai/gpt-6.2-sol#medium", "ceiling": 70 }],
    "fallback": [
        { "model": "claude-agent/sonnet#medium", "ceiling": 80 },
        "basalt/muse-glimmer-1.5-30b#xhigh"
    ]
}
```

`principal` gets an equal on a second cloud provider and keeps
`"fallback": [{ "model": "basalt/muse-glimmer-1.5-30b#xhigh", "onlyWhenCloudOff": true }]`. 
Under "Decisions for you": "Let principal fall back to local when both
subscriptions are dry — keeps it answering, at a drop from 58 to 25 that
only the routing line announces."
