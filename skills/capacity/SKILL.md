---
name: capacity
description: Use when the user asks what is running right now, what has room, what is busy, which lanes or providers have free slots, or whether there is capacity to dispatch more work — "what's running?", "what's busy?", "what has room?", "do I have capacity?", "is there a free slot?". Reports the present state of the local hosts and cloud providers. For consumption over time, runway, pace, or when a tier runs dry, use provider-consumption instead; for a per-model Claude token drill-down, use claude-consumption.
---

# Capacity

## Overview

Answers "what's running where, and what still has room?" from a single
`router_status` call. It reports the **present** — used %, running sessions, host
state — and closes with a one-line verdict on what has room. It does not forecast;
for runway and projections see `provider-consumption`.

**Take every number from `router_status`.** Do not probe hosts, read provider
usage endpoints, or work out ceilings by hand — a hand call puts account data in
the transcript.

## How to answer

1. Call `router_status` (or run `/router`). It is the only source.
2. Report each provider as a lane, grouped **local** vs **cloud**:
   - **Local** (`basalt`, `corridor-inference`): `N/M used` against its slot cap,
     the source (`host` or `sessions`), and the state. **A quiet or down host is
     not free even at `0/M`** — say so plainly.
   - **`auto` local host** (`basalt`): the status shows `running N/M (host, KV
     <active> + <held> held/<budget>)`. `M` is the server's slot count, not the
     number of safe sessions: room is KV, not slots. Quote the `KV` line as
     shown — `<active>` is in flight, `<held>` is context live sessions still
     charge (in a turn, with a descendant in a turn, or a primary within
     `kvHoldSeconds` of ending). A host at `0/M` with large `held` can be nearly
     full; one with `running` but no `held` can still have room. Never call an
     `auto` host free from `N/M` alone, and never recompute free KV by hand.
   - **Cloud** (`claude-agent`, `openai`, `openrouter`): `X% used`, `running R`,
     the reset time, and the pacing mode from the PACE block — plus the
     per-provider slot count and the `Cloud-bound work` total the PACE block
     reports. **Quote the PACE block's numbers; never invent or recompute a
     slot count.**
3. Close with one verdict line: which lanes have room, and which are full, quiet,
   or down.

## Example

```
Local
  basalt               running 0/10 (host, KV 0k + 450k held/1M) · held by an idle orchestrator
  corridor-inference   0/1 used   quiet hours 22:50-01:00 · not free
Cloud
  claude-agent         82% used · 0 running · resets Tue 03:00 · conserve
  openai               80% used · 0 running · resets 03:23 · normal
Room now: basalt has KV room reduced by the 450k held; no free local slots on corridor; openai has room, claude is conserved.
```

## Rules

- Free local slots = `slots − running`. For an events-tracked host the status
  shows `running used/slots (host total)`; the cap counts **used** (OpenCode
  sessions running there, also between requests), so free is `slots − used`,
  never below 0. Show the count, but treat a quiet/down host as not free.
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
| Probing a host or calling a provider usage endpoint by hand | `router_status` already reads them with the right logins and prints no identifiers. |
| Inventing or recomputing a cloud slot count by hand | The PACE block reports each provider's slot count and the `Cloud-bound work` total; quote them as they are. |
| Calling a quiet/down host "free" because it shows `0/M` | Nothing may touch it in that window; it is not free. |
| Calling an `auto` host "free" because it shows `0/10` | `held` context from live sessions is already charged against its KV pool; quote the `KV … held/…` line. |
| Forecasting runway or "runs dry" times here | That is `provider-consumption`; this skill reports the present only. |
| Turning this into a dispatch decision | Report capacity; the orchestrator's pacing protocol decides dispatch. |
