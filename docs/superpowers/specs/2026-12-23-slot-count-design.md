# Slot caps count running sessions: design

Status: **built** — 2026-12-23, on branch `fix/slot-count`, the day it was approved by the owner.
The three spikes ran first and passed; their results are under "Spikes".

**Amended the same day** after the deep QA review, and built: when the list is read and what a failed
read means (sections 1 and 6), placements written again and put back (section 2), known limits, and
tests 13 to 19.

It is one spec, not two: the gate fix alone would let one stopped agent block a host for two hours, so it
may not ship without the new source of the count.

## Problem

`slots` is the number of OpenCode sessions the router may run on a local host. It does not hold. On
2026-12-23 corridor-inference (`slots: 1`) ran three agents at once:

| Local time | Event | Running on corridor |
|---|---|---|
| 09:56 | service restart; an agent resumes there by itself | 1 |
| 10:17 | a launch is admitted | 2 |
| 10:32:07 | v0.12.1 is checked out, the plugin reloads | |
| 10:32:16 | a launch is admitted (the 09:56 agent ended at 10:28) | 2 |
| 10:52 | a launch is admitted; its routing line said `1/1` | 3 |

### Cause

1. **The gate counts requests, not sessions.** With a live event stream, `slotsBusy`
   (`src/policy.ts:42-49`) looks only at `ours`, the OpenCode requests in flight. An agent that runs a
   tool has none, so it counts as 0. The router's own count is ignored. Since 397348e (2026-12-18).
2. **The router's own count is lost.** It lives in memory, so a reload or restart empties it. A session
   that starts without a prompt (restart, background result) never enters it.
3. **The router's own count leaks.** Only the `experimental.idle` hook releases it, and that hook does not
   run after a failure or a stop. The slot then stays taken for `maxRunningMinutes` (120).
4. **Each location counts alone.** OpenCode runs one plugin instance per project directory, and hooks are
   per location. QA put five sessions on basalt's three slots with two locations.

Points 2 to 4 are hidden today by point 1. They would show as soon as 1 is fixed.

## Goals

- At most `slots` OpenCode sessions run on a local host through new launches, whatever they are doing,
  from whichever project, also right after a reload or restart.
- A slot is free as soon as its session ends, however it ends.
- Other clients (hermes) never use up corridor's cap. This is the owner's rule of 2026-12-17.
- The status and the refusal show the number the gate uses.

## Non-goals

- No change to the ranking in `choose()`, to cloud routing, or to the consumption history.
- No session is stopped to get back under a cap.
- basalt still counts all load on the host: its `/slots` cannot say who sent a request.

## Options

| | Approach | Verdict |
|---|---|---|
| A | `max(ours, own count) − 1 if held` (QA's proposal) | Rejected as the whole fix: closes 1 only. The `− 1` is also a guess, because the session may have no request in flight |
| B | A, plus execution events, plus a rebuild at load | Rejected: events reach only the session's own location, and none are replayed after a reload. It needs a rebuild, a reconciliation and a shared store as well |
| **C** | **Read OpenCode's own record of running sessions at every decision** | **Chosen**: one source closes 2, 3 and 4. Nothing to rebuild, release or reconcile |

What C rests on, read in the OpenCode source at tag v2.6.7:

- `SessionInfo.time.busy` is the start of the latest execution and `time.idle` the end of the latest
  finished one (documented in `schema/src/session.ts`). So **`busy > idle` means running**.
- Both are written in the same transaction as the start and end events (`core/src/session/projector.ts`).
  Success, failure and a user stop all set `idle`.
- A shutdown does not set `idle`. The next server start resumes such a session, so "running" stays right.
- `ctx.session.list` reads one table for all locations, unless a directory is given
  (`core/src/session/store.ts`, `core/src/plugin/host.ts`). Each row has the model, `busy`, `idle` and `updated`.
- For B: `core/src/bus.ts` calls its live channel volatile and filters it by location.

The live database agrees: of about 3,500 sessions, only 7 had `busy > idle`, all plausibly running.

## Design

### 1. The record (`src/sessions.ts`, new)

Reads `ctx.session.list`, newest `updated` first, 100 per page, until a row is older than
`maxRunningMinutes`. It returns the sessions with their provider, `busy` and `idle`.

- No directory and no archive filter: archived sessions can run too.
- Bounded to 2 s in total; no further page is requested after that. It never throws.
- `board.snapshot` reads it **last**, after the usage reads and probes, so it is fresh at the decision.
- It is read only when the snapshot covers a local host, with or without `slots` (the ranking needs the
  count too). A tier that names only cloud models never waits for it.
- The board keeps the last good list with the time its read **started**. A failed read stores nothing. A
  good one is stored unless a read that started later has already succeeded.

### 2. Placements

OpenCode records a session as running only after the `prompt` hook has returned. Until then the router
remembers its own decision: a **placement**, `sessionID → { provider, time }`.

- It is written right after `choose()`, with no await in between, so parallel launches see each other.
- It lives in one map on `globalThis`, under a versioned `Symbol.for` key. All locations in the process
  share it and it survives a reload. Plugin storage cannot do this job: it is async.
- **At the end of a successful prompt route it is written again**, with the time of that moment, whether or
  not it is still there. The turn before may have ended while the route was at work: its `idle`, or its idle
  hook, cancelled the first placement, but not the turn that is about to start. A mid-turn fallback does not
  write it again: no new turn follows, so a user stop in that moment must free the slot.
- When the route fails after `choose()` (record write or model switch), **the placement it replaced is put
  back** with its old time, or the new one is removed if there was none. For a running session whose row
  says `tier/*`, the old placement is the only link to its host.
- The idle hook removes it. This matters only for the fallback in section 6: a list that can be read
  already says that the session has ended.

A session runs on:

1. the provider of its placement, while that is under 60 s old and the session has not ended since
   (`idle` ≥ placement time);
2. else, if the record says it is running, the provider of its model. If that is a `tier/*` model (the
   client sent it again with a prompt), the provider of its last placement;
3. else nowhere.

Each session counts once. A placement older than 60 s whose session is not running is dropped.

### 3. The gate (`src/board.ts`, `src/policy.ts`)

`recount` computes the number, `choose()` stays pure and only compares it:

| Host | Used slots |
|---|---|
| with a connected event stream (corridor) | `max(sessions, OpenCode requests in flight)` |
| any other (basalt) | `max(sessions, host busy)`, as today |

- `ProviderState.ours` is replaced by `used`, set for a stream host. One helper, `slotsUsed(st)` =
  `used ?? running`, serves the gate, the notes and the status.
- `recount` also re-reads the stream's counts. That is a local, synchronous read. Not in quiet hours.
- Requests in flight stay in the formula for OpenCode on other machines, which the record cannot see.
- **A session never needs a second slot where it already runs.** On that provider the slot check passes,
  also when the host is over its cap. This replaces the `− 1`. A follow-up to a running agent is
  therefore never refused or moved for slots.
- `running` keeps its meaning (`max(sessions, host total)`) and is still used for the ranking.

### 4. The router (`src/router.ts`)

- `held` comes from the new `board.holds(sessionID)`.
- Every route except the idle one writes a placement, including a mid-turn fallback of a session that woke
  without a prompt.
- **`count` keeps using `board.counted()`.** It decides whether a history interval is opened, and a
  wake-up must still not open one. The two lookups must not be merged.
- `onIdleRoute` is unchanged. Its rule that full slots do not move a session off its own host stays.

### 5. Consumption history

Unchanged. `started`, `finished`, `expire` and `closeOpenIntervals` stay as they are and now serve only the
history and the fallback in section 6. There is no rebuild, so no interval is opened twice. Local
providers are never recorded there anyway (`src/history.ts:487`). The log line `running count expired` becomes
`busy interval expired`, because it no longer frees a slot.

### 6. Load, reload, failure

- **After a load** there is no gap: each decision waits for its own read of the record.
- **Over the cap after a reload:** nothing is stopped. New launches are refused until enough sessions end.
- **A read fails:** the last good list is used while it is under 60 s old, counted from the start of its
  read, together with the placements. The 60 s are those of a placement, on purpose: a session started
  after that list was read still has its placement, so nothing is lost between the two.
  - The router's own count is **not** mixed in. It still holds sessions that failed or were stopped.
  - A session that ends meanwhile keeps its slot until the list is 60 s old. The idle hook does not free
    it: it does not run after a failure or a stop, and one wrong refusal costs less than a second rule.
- **No good list under 60 s old** (a longer outage, or the first read after a load fails): the router's own
  count and the placements are used. This fails open right after a reload and for sessions started from
  another location. A session that failed or was stopped can keep its slot there for `maxRunningMinutes`.
- One log line per outage: `[tier-router] session list not readable: <reason>; slots use the last good
  list for up to 60 s, then the router's own count`.
- The status names what its numbers come from: `session list not readable; slots use the list read <N> s
  ago`, or `session list not readable; slots use the router's own count`.

### 7. `maxRunningMinutes`

Stays, default 120, with a better meaning: a session OpenCode calls running is ignored after this long
**without activity** (`updated`), not since its last prompt. Each model step counts as activity, so an
agent that works for three hours keeps its slot. The limit catches a stale record, for example a script
worker whose process died. It also still drops an agent whose single tool call runs longer than this. For
history intervals the old meaning stays.

### 8. What is shown

- Status: `corridor-inference  ok  running 3/1 (host 0)`: three sessions on one slot, no request in flight
  right now. Without a stream the line is as today.
- Refusal: `mid unavailable: all local slots busy: corridor-inference 3/1`, the same number.

### Who counts

Every OpenCode session of this machine that runs on the host: subagents, primary sessions, resumed and
woken ones, and those on a hand-picked model. The model in the record decides, so a stale router record
does no harm. An orchestrator that falls back to corridor takes its only slot while it works.

## Spikes

In an isolated instance with a small debug plugin and a fake model server. No real host.

| # | Question | If not |
|---|---|---|
| S1 | Does `ctx.session.list` in location A show a session running in location B, archived ones too, with `busy`, `idle`, `updated` and model? | Stop; back to the architect |
| S2 | Is `busy > idle` during a tool call, and gone after success, a model error and a user stop? And after `kill -9` and a restart, does the resumed session show it? | Stop; back to the architect. Only the `kill -9` case may be stale, for at most `maxRunningMinutes` |
| S3 | Do two locations share `globalThis`, and does it survive a plugin reload? | Build it anyway; note the race under "Known limits" |

With S1, time the read on 4,000 seeded sessions. No index covers it. Over 100 ms, come back.

**Results (2026-12-23):** all three passed, in an isolated instance with a small debug plugin and a
fake model server. `ctx.session.list({ limit, order, cursor })` resolves to
`{ data: SessionInfo[], cursor: { next } }`; pass `cursor.next` back as `cursor`. Running is
`time.busy !== undefined && time.busy > (time.idle ?? 0)`; success, error and a user stop all set
`idle`. `busy` appears 11–17 ms after the `prompt` hook returns. A row keeps `tier/<name>` as its
model when the client re-sends it; only `switchModel` changes it. On the live table a page takes
about 12 ms, and the busiest two hours so far held 81 sessions — one page. Two locations share
`globalThis`, and the map survives a plugin reload.

Only a managed server resumes sessions at its start; a `--standalone` one does not
(`core/src/session/execution/restart.ts`). S2 and live check 6 therefore need a managed server that runs
entirely on the isolated XDG directories. Confirm that it does before killing anything.

**Do not copy the live database** into the isolated instance: its server start would resume the running
agents.

## Known limits

- **A wake-up cannot be refused.** A background result or a restart starts a session without a hook. It is
  counted, but it can put a host over its cap.
- **A session that waits for the user** (permission, question) is running and keeps its slot, for at most
  `maxRunningMinutes`.
- A separate OpenCode process on this machine is seen once its session has started, not in the moment
  before. OpenCode on another machine is seen only while it has a request in flight.
- A compaction or title request on a local model counts while it is in flight, as today.
- After a switch by hand within 60 s of a placement, the session counts on its old host until the 60 s end.
- If a run ends while a new prompt for it is routed, it is not counted until that route is done: normally
  milliseconds, for the record write and the model switch. For a primary session whose route changed, the
  same holds while its context entry is written (at most 2 s).
- **An agent can be missed when the list needs a second page.** If its `updated` changes between the two
  reads, it moves to the first page, which was already read. This needs more than 100 sessions active
  within `maxRunningMinutes`; the most so far is 81. It also needs a change within the about 12 ms between
  the pages. The next decision counts the agent again. A page of 500 would close it, and OpenCode's source
  sets no maximum, but every decision would then load 500 rows. If more than 100 becomes normal, measure
  that page size and raise it.
- **While the list hangs, each routed prompt waits 2 s** if its tier names a local host. There is no shorter
  limit after a failure: a list that is only slow would then never be read again, and the cap would fail
  open. The session and storage calls of the same prompt use the same database and have no limit at all.
- **A session without a model in its row is not counted.** OpenCode runs it on its agent's configured
  model. The router never routes such a session, and its own launches always have a model. Its requests
  still count while they are in flight, on both hosts.
- **While the list cannot be read, a follow-up can pass on old data.** "A session never needs a second slot
  where it runs" is then answered from the last good list or the router's own count, so a session that has
  ended in the meantime is let in without a slot check. It takes a failed read, and the slot must have been
  given away since. A stricter rule would refuse follow-ups to agents that really run on a host over its
  cap, which is worse than one agent too many for one turn.
- **After 60 s without a readable list, a failed follow-up drops its running agent from the own count.**
  That takes two faults at once. The next good read counts it again.

## Testing

Unit tests. Those marked * use the real board with a fake stream and a fake session list:

1. * Two launches at once on one slot: one runs, one is refused.
2. * A launch while the first agent runs a tool (`ours` 0): refused with `1/1`. This is the bug.
3. * A follow-up to a running agent stays, also at 3/1. A follow-up to a finished one does not.
4. * A new board over the same list (reload): the next launch is refused.
5. * Two boards sharing the placements (two locations), launches at once: one is refused.
6. * After `failed` and after `interrupted`, the next launch is admitted.
7. * Three hermes requests on corridor: a launch is admitted.
8. * A session resumed without a prompt counts. So does one on a hand-picked model.
9. The record: paging stops at the cutoff and at the time limit; a timeout or a wrong shape fails the read,
   with one log line.
10. The placement rules: 60 s, ended since, `tier/*` model, failed switch.
11. `onCapped` for a woken session writes a placement and opens no history interval.
12. Status, refusal and routing note show the same number.
13. * Refused at `1/1`, then a failed read: still refused at `1/1`. The same for a session started after the
    last good read. At 60 s after the start of that read the router's own count takes over.
14. * While the last good list is used, a failed session that is still in the router's own count does not
    count. A session that ends, idle hook included, frees its slot at 60 s.
15. A failed read that started later does not keep out a good one that started earlier.
16. * A running session with a `tier/*` row and a placement over 60 s old: its follow-up fails at the record
    write, or at the model switch. The next launch is still refused.
17. * The turn before ends (`idle` set, idle hook run) while the follow-up's model switch is pending. After
    the route the next launch is refused. The same with a user stop during a mid-turn fallback: the next
    launch is admitted.
18. The list is not read for a tier with only cloud models. It is read for one with a local fallback, and for
    a local host without `slots`.
19. Status during an outage: the age of the list while it is used, then the router's own count.

These encode the old rule and are rewritten: `test/policy.test.ts` 763, 782, 791, and the `2/1` half of
391. Tests that only name the field `ours` (policy, board, status, consumption, router) follow the rename,
and fakes get the new board methods. Every other expectation must hold unchanged, in particular
`test/router.test.ts` 1082 (the slot is free once the first session is idle) and 1335 (a wake-up is not
counted in the history).

Live, on 2.6.7, isolated, recorded in `test/live/README.md`. `scripts/isolated.sh` gets an option that
points both local providers and their `hostStatus` at a fake local server, so no GPU host is contacted.

| # | Case | Expected |
|---|---|---|
| 1 | Corridor 1 slot, agent in `bash sleep 60`, second launch | refused, `1/1`; status `running 1/1 (host 0)` |
| 2 | Two launches in one step | one runs, one is refused |
| 3 | Follow-up to the running agent | delivered, same model |
| 4 | Stop the agent; separately, let its model fail | next launch admitted at once |
| 5 | Reload the plugin while the agent runs, then launch | refused |
| 6 | Restart the server while the agent runs, then launch | the agent resumes; refused |
| 7 | Two project directories, one launch each at once | one is refused |
| 8 | A foreign request in flight on corridor, then a launch | admitted |

After the release, compare `router_status` with the agents that really run on corridor and basalt.

## Small items in the same build

- **`src/index.ts:302-313`, `prompt` hook:** add the comment the 2026-12-22 refusal spec asked for: this
  throw is a defect to OpenCode, and the wrapper in 7b makes it a tool error for a subagent.
- **`test/live/README.md:472-475`:** the reason given for skipping wrapper checks 2–5 is wrong for 4 and 5. A declined
  permission reaches OpenCode as the `error` inside the tool error, and a user stop arrives by abort signal.
  Neither is the refusal path, and neither has a unit test here. Upstream tests the decline
  (`core/test/plugin/promise-tool.test.ts`). Correct the text, and run checks 2–5 on the fake server.

## Documents to update with the build

- `README.md`: "Slots" (how sessions are counted, over the cap, the log line; with the amendment also the
  last good list, the new outage log line and the two status warnings), the `maxRunningMinutes` row,
  the `hostStatus` `"events"` paragraph ("caps ours only"), "Compatibility" (`session.list` and `time`
  instead of the idle hook), and Policy 3.1, which still ranks local hosts by free slots.
- `2026-12-17-slot-attribution-design.md`: mark as superseded the "in-flight semantics fit the engine"
  bullet, the eligibility rule `ours < slots` with its "no held-slot adjustment", and the display line. The
  rule that other clients never use the cap stays.
- `2026-12-17-slot-truth-design.md`: the held `− 1` is replaced by section 3.
- `test/live/README.md:357-358`: "no cross-location over-commit is possible" was wrong. Add a dated
  correction below it.
- Comments in `src/types.ts` (`ours`, `maxRunningMinutes`) and `src/policy.ts` ("a session's own past turns
  never block it").

## Decided by the owner

**Corridor stays at 1 slot** (2026-12-23). The config says 1, but on
2026-12-17 the owner had said "keep the max to 2 sessions", so it was asked again. Until now the setting hardly mattered. Once the cap holds, 1 means corridor sits idle while its only agent
runs a tool. Changing it is one line in the config and needs no code.

## Not verified

- The timeline and database counts come from the review of 2026-12-23; this design did not repeat them.
- The installed types are 2.5.1, the service runs 2.6.7. The fields used here exist in both.
