---
name: capacity
description: Use when the user asks what is running right now, what has room, what is busy, which lanes or providers have free slots, or whether there is capacity to dispatch more work — "what's running?", "what's busy?", "what has room?", "do I have capacity?", "is there a free slot?". Reports the present state of the local hosts and cloud providers. For consumption over time, runway, pace, or when a tier runs dry, use provider-consumption instead; for a per-model Claude token drill-down, use claude-consumption.
---

# Capacity

## Overview

Answers "what's running where, and what still has room?" from a single
`router_status` call. It reports the **present** — used %, running sessions, host
state — as a single Markdown table, and closes with a one-line verdict on what
has room. It does not forecast; for runway and projections see
`provider-consumption`.

**Take every number from `router_status`.** Do not probe hosts, read provider
usage endpoints, or work out ceilings by hand — a hand call puts account data in
the transcript.

## How to answer

1. Call `router_status` (or run `/router`). It is the only source.
2. Transform it into the Markdown table in [Output format](#output-format):
   one row per provider, in the order returned, local and cloud together.
   Never paste the raw status, in a code block or as aligned plain text.
3. Close with one verdict line: which lanes have room, and which are full, quiet,
   or down.

## Output format

Lead with `Cloud: on` / `Cloud: off` when the status shows it, then with
`**PACE: <header>**` when a PACE block is present. Then the table, then the
`Cloud-bound work` total verbatim when a PACE block is present, then the
verdict. Use `—` for a cell that does not apply, never a blank cell, and escape
any `|` in detail text as `\|` so a row keeps eight columns.

| Provider | Kind | State | Usage | Running | Resets | Slots / mode | Notes |
|---|---|---|---|---|---|---|---|
| `<name>` | `local` / `local · auto` / `cloud` | as shown, or `unreadable` | see below | see below | see below | see below | detail, quiet hours, spend, flags |

Fill each column from the status and PACE block, quoting numbers as shown:

- **Kind** — `local` for `basalt` and `corridor-inference`, `cloud` for
  `claude-agent`, `openai`, and `openrouter`. Add `· auto` when the local line
  carries a `KV …` reading.
- **State** — the state word as shown (`ok`, `exhausted`, `down`, …); a PACE
  line saying `blocked`, `unavailable`, or `unknown` wins over the status
  line. A line showing an error or `unknown` is `unreadable`, not a number.
- **Usage** — cloud: every window from the PACE line, e.g. `5h 82% · weekly
  40%` (fall back to the status line's `X%` when there is no PACE window).
  Local `auto`: the `KV …` reading verbatim, e.g. `KV 0 + 450k held/1M`.
  Local without a `KV` reading: `—`.
- **Running** — the count as shown, without the word `running`: `0/10 (host)`,
  `0/1 (sessions)`, `3/1 (host 0)`, or a bare count for cloud, e.g. `0`. The source
  (`host` / `sessions`) stays in this cell. `—` when no count is shown.
- **Resets** — cloud only, from the PACE window(s), e.g. `Tue 03:00` or
  `5h: Tue 03:00 · weekly: 21 Jan`. Local: `—`.
- **Slots / mode** — cloud: the PACE slot count and mode, e.g. `1 slot ·
  conserve` (`normal` when the PACE line shows no non-normal mode). Never
  invent or recompute a cloud slot count. Local, non-`auto` only: the free
  count, `slots − used`, floored at 0, e.g. `1 free`. Local `auto`: `—` — it
  has no free-slot count.
- **Notes** — everything the columns do not carry: the detail in parentheses
  when the state is not `ok`, spend (`spend $10.00 of $10 today`), quiet hours,
  `recovery unverified`, and `not free` for a quiet or down host.

Semantics that survive the reformat:

- **A quiet or down host is not free even at `0/M`** — say so plainly in
  Notes, even when the Slots / mode cell shows a free count.
- **`auto` host** (`basalt` with a `KV` reading): `M` is the server's slot
  count, not the number of safe sessions — room is KV, not slots. `<active>`
  is in flight, `<held>` is context live sessions still charge (in a turn,
  with a descendant in a turn, or a primary within `kvHoldSeconds` of ending).
  A host at `0/M` with large `held` can be nearly full; one with `running`
  but no `held` can still have room. Never call an `auto` host free from
  `N/M` alone, and never recompute free KV by hand.

## Example

**PACE: CONSERVE**

| Provider | Kind | State | Usage | Running | Resets | Slots / mode | Notes |
|---|---|---|---|---|---|---|---|
| basalt | local · auto | ok | KV 0 + 450k held/1M | 0/10 (host) | — | — | held by an idle orchestrator; room is KV, not slots |
| corridor-inference | local | ok | — | 0/1 (host) | — | 1 free | quiet hours 22:50-01:00 · not free |
| claude-agent | cloud | ok | 82% | 0 | Tue 03:00 | 1 slot · conserve | — |
| openai | cloud | ok | 80% | 0 | 03:23 | 2 slots · normal | — |

Cloud-bound work: dispatch up to 3 cloud subagents in total.

**Room now:** basalt has KV room reduced by the 450k held; no free local slots on corridor; openai has room, claude is conserved.

## Rules

- Free local slots = `slots − running`, shown in the Slots / mode cell. For
  an events-tracked host the status shows `running used/slots (host total)`;
  the cap counts **used** (OpenCode sessions running there, also between
  requests), so free is `slots − used`, never below 0. Show the count, but
  treat a quiet/down host as not free.
- **An `auto` host has no free-slot count.** Its `running N/M` is in-flight
  requests against the server's slot count; admission is by KV
  (`active + held + 10% reserve ≤ budget`). Quote the `KV … held/…` line as
  shown and put `held` in the verdict — it is already charged against the
  pool. If the tier line shows the host unavailable for KV, the lane is full
  even at `0/M`.
- `recovery unverified` in the PACE block means a quota failure contradicted a
  healthy reading and no successful work has confirmed recovery yet — mention it,
  and do not present that provider as fully available.
- An `Off-hours start at …` or `since …` line at the end means the machine is
  normally off then: repeat it in the verdict. It frees or blocks no lane.
- Runway, pace, projections, and "which tier runs dry first" belong to
  `provider-consumption`; point there rather than computing them here.
- Report a provider line that shows an error or `unknown` as unreadable, not as a
  number.

## Common mistakes

| Mistake | Reality |
|---|---|
| Pasting `router_status` verbatim in a code block or aligned plain text | Transform it into the Markdown table in Output format; the raw block is the tool's rendering, not the answer. |
| Probing a host or calling a provider usage endpoint by hand | `router_status` already reads them with the right logins and prints no identifiers. |
| Inventing or recomputing a cloud slot count by hand | The PACE block reports each provider's slot count and the `Cloud-bound work` total; quote them as they are. |
| Keeping only the first window of a cloud provider | One row per provider, but every PACE window goes in Usage and Resets — a dropped window is a dropped limit. |
| Calling a quiet/down host "free" because it shows `0/M` | Nothing may touch it in that window; it is not free. |
| Calling an `auto` host "free" because it shows `0/10` | `held` context from live sessions is already charged against its KV pool; quote the `KV … held/…` line. |
| Forecasting runway or "runs dry" times here | That is `provider-consumption`; this skill reports the present only. |
| Turning this into a dispatch decision | Report capacity; the orchestrator's pacing protocol decides dispatch. |
