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
- Eligibility: when the host status is reachable, its busy count replaces the internal running count for slot checks, adjusted for `held` (the session's own slot: `busyForSlots = max(0, hostBusy - (held === provider ? 1 : 0))`). The configured cap (`slots`) stays the limit; the host number never raises it. When unreachable: fall back to internal counts and say so (status line and, where relevant, the skip cause: `host status unreachable, using session counts`) — fail-open, never a refusal storm on a metrics blip. *(The `held` adjustment is superseded 2026-12-23 by `2026-12-23-slot-count-design.md` §3: a session's slot check passes on the provider it runs on, however full the host is — there is no `− 1`.)*
- Refusals and `router_status` distinguish the source: `corridor-inference 1/1 busy (host)` vs `(sessions)`.
- `preempted`/`preemptions` from basalt `/metrics`: surfaced in `router_status` only (not eligibility) — out of scope for routing, kept visible.

## Non-goals

- No remote control of the hosts; reads only.
- No change to cloud eligibility, ceilings, or the quiet-hours rule itself.
- No polling when the router is idle (same on-demand cadence as today).

## Left to the builder

Exact URL config shape beyond the option above; whether `waiting` counts as busy when `running` is false (proposal: yes — the queue is full either way); log wording.

## Revision 1 (architect review, 2026-12-17)

- `router.ts` recounts right before `choose`; the host reading therefore lives on the state (`hostBusy`) and is merged into `running` by **every** recount (`max(hostBusy, internal)`), never overwritten once.
- The quiet gate covers **every** request path: the board probe, the host-status fetch, and `scripts/consumption.ts` (which builds its own ungated board today). The gate is re-checked immediately before each fetch and before each assignment of its result; a fetch crossing the window boundary is discarded. Delayed-resolution boundary tests required.
- Structural validation, not just parse success: wrong-shaped JSON (array vs object, wrong field types) falls back to internal counts.
- Residual uncertainty is documented, not promised away: aggregate host counts cannot establish ownership; `max()` never under-admits relative to either source alone, but the `held` exclusion can in principle erase an external occupant for one cycle. Refusals and status keep the `(host)` / `(sessions)` attribution.
- Cloud-off suppresses cloud traffic only — local probes and host-status fetches still run.
