# Slot truth: host-reported busy counts for local providers

Status: short design, substance agreed with the owner in conversation 2026-12-17 ("include everything"). Owner rulings folded in: caps are policy, never raised by host numbers (design addendum item 9); corridor fixed at 1; the quiet-hours window (item 6) covers every request to a local host.

## Intent

The router's slot counts only see sessions it routed. Sessions opened directly on a local host — another OpenCode instance, hermes, manual curl — are invisible, so hosts get over-assigned (observed 2026-12-17: corridor GPU at 99–100% from hermes traffic while `router_status` showed 0/1 running). Each local host exposes its own truth; the router should read it.

## What the hosts expose (verified live 2026-12-17)

| Host | Endpoint | Busy signal |
|---|---|---|
| basalt (`100.116.4.29:18080`) | `GET /slots` | array of 6 slots; busy = count of `is_processing === true`. `GET /metrics` also carries `running`/`preempted`. |
| corridor-inference (`192.168.0.101:5805`, seppia direct, bypasses llama-swap `:18020`) | `GET /health` (no auth) | `{"waiting": n, "running": bool, "max_queue": 4}`; busy = `(running ? 1 : 0) + waiting` — with the cap at 1, any activity means busy. |

Corridor's `:5805` is the seppia engine port (infra-inventory `hosts/gpu-101/llama-swap.md`, "LAN bind for metrics" 2026-12-13). The llama-swap port `:18020` stays the liveness probe target; `:5805` is only read for status.

## Design

- New plugin option `hostStatus`: `{ "<providerID>": { "url": "...", "kind": "slots" | "queue" } }`. `kind: "slots"` counts `is_processing` in a JSON array; `kind: "queue"` maps `running`/`waiting` to a busy count. Unknown kinds are a config error, entry ignored.
- Fetched on the same cadence as liveness probes (snapshot-triggered, 30 s cache). **Inside the quiet-hours gate**: during a provider's quiet window no request of any kind goes to its host (owner hard rule) — the status fetch is suppressed like the probe.
- Eligibility: when the host status is reachable, its busy count replaces the internal running count for slot checks, adjusted for `held` (the session's own slot: `busyForSlots = max(0, hostBusy - (held === provider ? 1 : 0))`). The configured cap (`slots`) stays the limit; the host number never raises it. When unreachable: fall back to internal counts and say so (status line and, where relevant, the skip cause: `host status unreachable, using session counts`) — fail-open, never a refusal storm on a metrics blip.
- Refusals and `router_status` distinguish the source: `corridor-inference 1/1 busy (host)` vs `(sessions)`.
- `preempted`/`preemptions` from basalt `/metrics`: surfaced in `router_status` only (not eligibility) — out of scope for routing, kept visible.

## Non-goals

- No remote control of the hosts; reads only.
- No change to cloud eligibility, ceilings, or the quiet-hours rule itself.
- No polling when the router is idle (same on-demand cadence as today).

## Left to the builder

Exact URL config shape beyond the option above; whether `waiting` counts as busy when `running` is false (proposal: yes — the queue is full either way); log wording.
