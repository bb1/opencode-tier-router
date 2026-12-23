# Slot attribution: caps count OpenCode sessions, not everyone on the host

Status: short design, pending owner approval. Agreed in conversation 2026-12-17: corridor `slots: 2` counts OpenCode sessions only; hermes and other clients never consume the router's budget; basalt stays on current behavior until investigated. Revision 1 (same day): the event-stream approach replaces the llama-swap patch as the primary design. Revision 2 (2026-12-23): parts superseded by `2026-12-23-slot-count-design.md` — the cap counts running sessions, not in-flight requests; the rule that other clients never use the cap stays.

## Intent

`slots` is the router's budget for its own sessions. Today the cap counts everything the host reports busy — so one hermes session on corridor (cap 1) blocks all dev sessions, which is not what the owner wants: "If there is 1 hermes session I would still allow a dev session. But I want to keep the max to 2 sessions and always need room for hermes." The router needs to know which host-busy sessions are *its own* (OpenCode traffic) and which are someone else's (hermes, curl, other clients), and cap only its own.

## What makes attribution possible (verified on gpu-101, 2026-12-17)

- **OpenCode self-identifies.** Custom providers cannot override the User-Agent: OpenCode hardcodes its UA on every model request (upstream issues #22608, #24594). Live llama-swap logs confirm it: corridor requests arrive as `"opencode/latest/2.5.1/cli"` — the `opencode/` prefix is the match key, stable across versions. No client-side change is needed anywhere.
- **hermes sends its own UA** (hermes-oom-breaker already supports UA profiles); manual clients send `curl/*` etc. Neither needs identification beyond "not `opencode/`".
- **llama-swap already tracks and publishes it — no patch needed.** The in-flight tracker (`internal/server/inflight.go`) records every dispatched request with its full request headers (`ReqHeaders`, User-Agent included), elapsed time, model and path, and `GET /api/events` (SSE) streams them: a new subscriber receives the full current snapshot immediately (`apigroup.go`: `sendInFlight(s.inflight.Current())`), then per-request upserts (`operation: "upsert"`) and removes (`operation: "remove"`), message type `"inflight"`. The web UI's Activity page is fed by this same stream. Verified in the owner's build (`~/llama-swap-src` @ 8a32e05) and against the live server 2026-12-17.
- **In-flight semantics fit the engine.** In-flight requests = what the engine is processing right now — the true load signal. A session idle between turns has nothing in flight; that is correct, the engine has nothing to serve. *(Superseded 2026-12-23 by `2026-12-23-slot-count-design.md`: a session idle between turns still holds its slot — it is running — so the cap counts sessions, not in-flight requests.)*
- SQLite is **not** needed for attribution (the host's counts are authoritative and survive router restarts). It stays the planned consumption-history store.

## Approaches considered

- **A. Consume the SSE event stream (chosen).** No host change at all; survives any llama-swap update because the stream is an upstream feature; decision-time reads become local state lookups. Cost: the plugin manages one persistent connection per OpenCode server process (connect, reconnect with backoff, snapshot resync) and must handle the quiet-hours rule (below).
- **B. Patch a `GET /api/inflight` route into the owner's llama-swap build.** Fits the router's request/response model with no persistent connection, but the patch is lost on every llama-swap update unless maintained as a fork delta (or upstreamed — upstream issue #912 asks for exactly this). Rejected as the primary path; kept as the fallback if the stream proves troublesome.

## Design (approach A)

### Host side

Nothing. The stream at `http://192.168.0.101:18020/api/events` already carries everything.

### Router side

- `hostStatus` gains `kind: "events"`: a background SSE consumer for one provider.
  - On connect it receives a snapshot (`operation: "snapshot"`, full entry list), then applies `upsert`/`remove` messages; entries older than the connection are replaced wholesale by every snapshot, so a missed message self-heals at the next reconnect.
  - Classification: an entry is *ours* when its `req_headers["user-agent"]` starts with `opencode/` (case-insensitive); everything else is someone else's. `ours` and `total` are the counts.
  - Reconnect with backoff on disconnect; while not connected, the provider falls back to today's behavior (internal session count, `max(hostBusy, internal)`) — fail-open, never a refusal storm.
  - **Quiet hours**: the stream is closed when the provider's quiet window starts and not re-established until it ends (a reconnect is a request; the owner's rule admits no contact with the host inside the window). While closed, the fallback above applies. The close/reconnect is logged once per transition.
- **Eligibility** for an events provider: `ours < slots`. No held-slot adjustment is needed in this mode: at `choose()` time the new prompt has no in-flight request yet, so a session's own next prompt is never blocked by its own past turns. *(Superseded 2026-12-23: the cap counts the sessions running on the host and the in-flight OpenCode requests, whichever is higher; a session's slot check passes on the provider it runs on, however full the host is. The rule that other clients never use the cap stays.)*
- **Balance** uses `total` (all load, hermes included) so the router still spreads work across hosts sensibly.
- **Display**: `running 2/2 (host 3)` — ours against the cap, host total in parens. Refusal cause: `2/2 slots busy (host)`. *(Superseded 2026-12-23: the number before the cap is the cap's count — the sessions running there and the in-flight OpenCode requests, whichever is higher; the line keeps its shape.)*
- The corridor `kind: "queue"` source (`:5805`) is superseded by the events source when configured; both kinds remain supported. Multiple OpenCode instances may each hold their own stream; the server supports many subscribers.

### Config at switch-over (release-time, owner's timing)

```jsonc
"slots": { "basalt": 3, "corridor-inference": 2 },
"hostStatus": {
  "basalt": { "url": "http://100.116.4.29:18080/slots", "kind": "slots" },
  "corridor-inference": { "url": "http://192.168.0.101:18020/api/events", "kind": "events" }
}
```

Router-side support ships first with no behavior change (no events source configured = exactly today). The cap moves 1 → 2 at the same switch.

## Non-goals

- No change to basalt's behavior (raw llama.cpp `/slots` has no UA; owner investigates — a counting proxy in front of basalt is a possible follow-up, out of scope here).
- No per-instance distinction between OpenCode instances (all share the `opencode/` UA; they are all "ours").
- No change to cloud eligibility, ceilings, quiet hours, or the consumption-DB plan.
- The stream is chatty (log lines flow through it too); the consumer ignores every message type except `"inflight"`.

## Left to the owner

- Approval of the design, and the switch-over config change when ready (one config edit; no host work at all).

## Left to the builder

- The SSE consumer module (connect/backoff/snapshot-resync/quiet-close), parsing and validation (missing or wrong-typed fields fall back, never throw), status formatting within the lines above, and tests: snapshot-on-connect; upsert/remove bookkeeping; UA classification; stream down → fallback; quiet window closes the stream and suppresses reconnects; sticky prompt on an events-full host still routes.