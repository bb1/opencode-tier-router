---
name: provider-consumption
description: Use when the user asks how long their subscriptions or provider limits will last, how much of Claude, ChatGPT or OpenRouter is used across all providers, when a limit resets, whether the current pace hits a limit before the reset, which tier router tier runs dry first, or what a tier does when its provider is full. Triggers on "runway", "how long will my subscriptions last", "which tier runs dry", "consumption of all providers", "when does ChatGPT reset". Not for a per-model Claude token drill-down (that is claude-consumption).
---

# Provider Consumption

## Overview

One read-only script answers consumption and runway questions for every
provider the tier router uses: used %, reset, pace and projection per limit
window, and per tier when it leaves its current model and what it uses next.
**Take every number from the script.** Do not call provider usage endpoints
yourself and do not work out ceilings or crossing times by hand.

## Quick reference

```bash
bun ../../scripts/consumption.ts            # from this skill's directory; a few seconds
bun ../../scripts/consumption.ts --json     # the same facts for further processing
bun ../../scripts/consumption.ts --config <opencode.jsonc>
```

Render the output as Markdown per [Output format](#output-format) — never
paste the script's aligned plain text in a code block — then answer their
question in a sentence or two from the tables. In an OpenCode session, add
`router_status` (or `/router`) when the question is about right now: it knows
running sessions and the `/router cloud` switch; the script does not.

## Output format

Lead with `cloud: off (config)` when the script prints it. Then a **Providers**
table, a **Tiers** table, and the `NOTES` lines as bullets, in that order, then
the answer. Use `—` for a cell that does not apply, never a blank cell, and
escape any `|` in detail text as `\|` so a row keeps its column count.

Providers — one row per window, in script order; a local provider or a
provider with no windows gets one row:

| Provider | Window | Used | Resets | Pace / projection | Notes |
|---|---|---|---|---|---|
| `<id>` | `<window>` or `—` | `<N>% used` or `—` | `resets …` as shown, or `—` | remaining cells, joined with ` · ` | state, detail, or `—` |

- **Used** — the window's `N% used`, quoted as shown. Local providers: `—`.
  A provider with no readable usage: `unreadable` in Used and the detail in
  Notes, never a guessed number.
- **Resets** — `resets <time> (in …)` verbatim, including `, last usable …`
  when present. Local providers and rows without a reset: `—`.
- **Pace / projection** — the rest of the row, joined with ` · `:
  `window E% elapsed · pace Px · projected N% at reset`,
  `… · 100% in ~T, D before the reset`, or `… · just after reset, pace not
  meaningful yet` (no projection). `exhausted until …`, `window length
  unknown`, and spend rows (`$x of $cap cap` in Used) go here or in Notes as
  shown.
- **Notes** — local `up` / `down (detail)`, an unknown provider's
  `unknown: <detail>`, spend credit (`key credit … left`), or `—`.

Tiers — one row per tier, in script order:

| Tier | Now | Leaves | Then |
|---|---|---|---|
| `<tier>` | model as shown | `leaves …` clause verbatim, or `—` | what follows the `; then` / `; back at`, or `—` |

Split each tier line on `; `: the first part is Now (drop the trailing
` now`), the `leaves …` part is Leaves, and the `then …` / `back at …` /
`local, no limit` part is Then. A line of the form `claude-agent lasts to
its reset at this pace` is Leaves with Then `—`; `on fallback …` is Now with
Leaves `—`.

## Example

| Provider | Window | Used | Resets | Pace / projection | Notes |
|---|---|---|---|---|---|
| basalt | — | — | — | — | up |
| claude-agent | 5-hour | 40% used | resets 18:40 (in 0h 34m) | window 88% elapsed · pace 0.45x · projected 45% at reset | — |
| claude-agent | weekly | 52% used | resets Tue 03:00 (in 3d 8h, last usable Mon 22:30) | window 53% elapsed · pace 0.98x · projected 98% at reset | — |
| openai | 5-hour | 100% used | resets 21:08 (in 3h 3m) | exhausted until 21:08 | — |

| Tier | Now | Leaves | Then |
|---|---|---|---|
| senior | `claude-agent/sonnet#medium` | leaves claude-agent (weekly, ceiling 70) in ~1d 13h at this pace, 1d 18h before the reset | refuses |
| architect | `claude-agent/opus#xhigh` | claude-agent lasts to its reset at this pace | — |

- The pace is the window's average so far: a projection, not a promise.

## Reading the output

| Text | Meaning |
|---|---|
| `N% used`, `resets …` | The provider's own figure for that window, all devices. |
| `basalt up` / `basalt down …` | A local host's state only; the script reports no usage for local providers. Running sessions come from `router_status`. |
| `last usable Mon 23:00` | The reset falls in the off-hours, when the machine is normally off. Name this time, not the reset, as the deadline. |
| `window E% elapsed` | How far the window is in time; with `offHours` configured, in the hours the machine is on. |
| `pace Px` | Used % ÷ elapsed %. Above 1 means the window fills before it resets. |
| `projected N% at reset` | At this pace the window ends under its limit. |
| `100% in ~T, D before the reset` | At this pace the limit is hit, with D left to wait. |
| `just after reset, pace not meaningful yet` | Under 5% of the window elapsed. No projection, **even when the used % is already high** — say that plainly. |
| `fable cap` and similar | A per-model cap. It blocks only entries of that model. |
| Tier: `X now; leaves <provider> (<window>, ceiling C) in ~T …; then Y` | The tier's entry stops being usable when that window crosses the entry's ceiling; the window named is the earliest one to block it, per-model caps included. `Y` is what would be eligible **at this moment**, not a forecast of the other provider. |
| Tier: `on fallback … ; back at <time>` | Already off its cloud entries; the time is the blocking window's reset. |
| Tier: `local, no limit` | Served by local entries. |
| `usage unknown` / a short error on a provider line | That source could not be read. Entries with a ceiling under 100 are unusable meanwhile. |
| A provider has no line at all | No tier names it; the script reads only providers that tiers use. Say it is not part of the tiers. |
| `openrouter … no key` | Outside OpenCode the script needs `OPENROUTER_API_KEY`. Report the line as it is. |

## The PACE block (`router_status`)

`router_status` ends with a `PACE:` block — the plugin's own pacing view. Call the tool before a
substantial dispatch wave, after any quota failure, and before raising concurrency; it does the
arithmetic, you do not.

| Line | Meaning |
|---|---|
| `PACE: CONSERVE / NORMAL / BURST` | The strictest stance across providers. CONSERVE: essential cloud work first; local lanes keep running. BURST: the weekly window's final day — the remainder may be spent before the reset. The dispatch bound is the total on the `Cloud-bound work` line, not the stance. |
| `PACE: BLOCKED / UNAVAILABLE / UNKNOWN` | No provider is pacing (all blocked, all unavailable, or no reading). No cloud dispatch bound is stated by the stance; every provider line below says why. |
| `provider: <window> X% used (resets …) — mode — N slots` | One entry per usage window (joined with `, `; the mode suffix shows only on non-normal windows), then that provider's cloud slot count: how many concurrent cloud subagents its windows can carry now — the 5-hour capacity limited by the weekly pace allowance, measured from the consumption DB, gated by the mode. `recovery unverified` means a quota failure contradicted a healthy reading and no successful work has confirmed recovery yet — do not accelerate. |
| `provider: blocked / unavailable / unknown — …` | Do not recommend that provider; never accelerate it. It gets 0 slots. |
| `Cloud-bound work: dispatch up to N cloud subagents in total` | The advisory total across providers (`cloudSlotsTotal`, capped at 15) — the orchestrator's single cloud dispatch signal. The router places each subagent on the provider with the most headroom; you do not pick providers. |
| `Defer optional cloud-bound work …` | Optional cloud-bound reviews can wait while local lanes keep running; required gates and expertise are never dropped for pacing. |
| `Off-hours start at … / since …` | The machine is normally off then. Advise only short tasks and name what waits for the morning. It is advice, not a block: if the user wants to go on, go on. |

Pacing and the slot counts are advisory: they never change which model a session is served on. Ceilings, local slots and quota marks still enforce the limits.

## Answering "which tier runs dry first"

A tier already `on fallback` is dry now and comes first. Order the rest by
their `in ~T`. A tier that moves to another cloud
entry keeps its quality; one that goes to `fallback` keeps answering at local
quality, announced; one whose next step is `refuses` stops. Name which of the
three applies. When two tiers lean on the same next provider, say so: the
`then` entries are read as of now and do not add up.

## Common mistakes

| Mistake | Reality |
|---|---|
| Pasting the script output in a code block or aligned plain text | Render it as the Providers and Tiers tables in Output format; the script's alignment is for the terminal, not the answer. |
| Calling the Claude, ChatGPT or OpenRouter usage endpoint by hand | The script already reads them with the right logins and prints no identifiers. Hand calls put account data in the transcript. |
| Working out when a tier crosses its ceiling by hand | The `TIERS` lines carry it, computed by the router's own policy. |
| Presenting the projection as a promise | It is the window's average pace so far. One heavy day skews a weekly window; say "at this pace". |
| Forecasting a window that is `just after reset` | There is no pace yet. Give the used % and the reset only. |
| Filling in a line that shows an error or `unknown` | Report it as unreadable. |
| Using this for Claude tokens per model | Use `claude-consumption`. |
