# Slots and expiring running counts: report, 2026-12-16

Branch `feat/slots` from `main` at `v0.1.1` (`5e1b744`). Not pushed. No tag touched.

## Status

Done. `bun test`: **397 pass, 0 fail** (361 before). `bunx tsc --noEmit`: clean. The live check in the isolated instance passed.

## Commits

| Commit | What |
|---|---|
| `054c75b` test: C1 expects one line per bundled skill | **Extra, not in the brief.** `main` had one failing test. C1 in `test/index.test.ts` expected one skill-rejection log line, but `provider-consumption` (added in `1feb610`) is a second bundled skill. The test now expects one line per skill. No code change. |
| `98f826b` feat: per-provider slots for local entries | S1: option, policy, router, status, board `counted()`. |
| `c249a0c` feat: running counts expire by age | S2: `maxRunningMinutes`, expiry in the board, wired in `index.ts`. |
| `cf7e54a` docs: README on slots | Options table, Policy, a new "Slots" section (refusal texts, how sessions are counted, long turns), Status and Compatibility. |
| `50279ab` test: live check of slots | `scripts/isolated.sh --slots`, plus the record in `test/live/README.md`. |
| this report | `docs: slots report` |

## What was built

### S1: `slots`

- **Option.** `slots: { "<provider>": n }`, default `{}`. `parseOptions` reports each of the following as a config error, and ignores that key:
  - a value that is not an object (then the whole option is ignored);
  - a cloud provider, or the `tier` placeholder;
  - a value that is not an integer of at least 1.

  Keys are stored as own properties, and lookups use `Object.hasOwn` (`slotsOf` in `types.ts`). A provider named `constructor` or `__proto__` is therefore safe.
- **Eligibility.** A local entry, or a local fallback, is eligible only while `others < slots`. `others` is the running count, minus one on the provider the session already holds a slot on.
- **Choice within a local group.**
  - The entry with the most free slots wins. A provider without `slots` counts as unlimited (`Infinity`).
  - Between two unlimited providers, the one with fewer running sessions wins. A group with no slots therefore behaves exactly as before.
  - Other ties go to the earliest entry.
- **Refusal.**
  - When every local entry in `models`, and the fallback if there is one, was skipped only for its slots (and no local entry was dropped by the registry check), the message is `<tier> unavailable: all local slots busy: basalt 3/3, corridor-inference 1/1`.
  - Otherwise each full host joins the existing reasons list as `basalt 3/3 slots busy`. The fallback reason uses the same form, for example `fallback: corridor-inference 1/1 slots busy`.
  - An eligible cloud entry still wins over a refusal.
- **Notes and status.** A routing note for a provider with slots reads `basalt 1/3 running`. The status shows `running N/M` for a provider with slots, `running N` otherwise.
- **Consumption script.** Left unchanged. It runs outside OpenCode and has no running counts, so `N/M` would always read `0/M`.

### S2: running counts expire

- The board stores `{ providerID, markedAt }` per counted session. `started()` re-marks the session.
- `recount()`, and so `snapshot()`, and `counted()` drop every session whose age is more than `maxRunningMs`. A session exactly at the limit still counts.
- Each drop logs one line: `[tier-router] running count expired: session <id> on <provider> after <N> min`. It holds the session id, the provider and the age, nothing else.
- `maxRunningMinutes` (default 120) must be an integer of at least 1. Like `cooldownMinutes`, it is read once when the board is built.
- `onIdle` and `finished` are unchanged.

## Deviations from the brief, and judgement calls

1. **Stickiness uses the board's own fact, not "running - 1 for the current provider".**
   - The brief assumes that a session being routed again is already counted. That is false after `experimental.idle`: the count was dropped, and the next prompt of that session is not counted.
   - With the brief's rule, a session that went idle on corridor (1 slot) while another session took corridor would still pass `1 - 1 < 1`. That would put two sessions on a one-slot host, which is the outcome the user ruled out.
   - So the router reads `board.counted(sessionID)` together with the counts, with no await in between, and passes it to `choose` as `held`. The minus one applies only on that provider.
   - The result is the same as the brief's whenever the session is in fact counted, which covers a sticky session on a full host. It also covers a session on its fallback.
   - Tests: `test/policy.test.ts` (sticky on a full host; "the held slot counts once"; "not sticky without a held slot") and `test/router.test.ts` (idle, then refused).
   - Cost: after going idle, a session whose host is now full moves to another free host, or is refused. It does not overfill the host.
2. **The slots-only message leaves out the cloud reasons.**
   - I read the brief's definition ("every local entry skipped for being full, nothing else eligible") to mean the message is exact even when the tier's cloud entry is ineligible.
   - The real `junior` and `mid` tiers have a Claude entry with ceiling 70, so they can only refuse when Claude is ineligible.
   - The message therefore does not say, for example, `claude-agent 75% used > ceiling 70%`. That reason stays visible in `router_status`.
   - If you want it, the change is one line in `allLocalBusy`: append the cloud causes after `; `.
3. **The format of the mixed-case slot reason** is `basalt 3/3 slots busy`. "In the same format" was ambiguous: a bare `basalt 3/3` in a list such as `basalt down, …` does not say what it means. This keeps `basalt 3/3` as written in the brief and adds what it is.
4. **`slots` on `tier`** (the placeholder provider) is also a config error. It is not a local host.
5. **Activity marks** are only `started`, which runs on each routed prompt. No tool-call hook re-marks the session. So, as the README says, a single turn longer than `maxRunningMinutes` is dropped from the count while it still runs.

## Live check

In the isolated instance (`scripts/isolated.sh --slots basalt=2,corridor-inference=1`, cloud off): one orchestrator, all PASS. The full record is in `test/live/README.md` under "Slots, 2026-12-16".

- Three parallel `mid` dispatches were routed to basalt 0/2, basalt 1/2 and corridor 0/1. The fourth was refused with `mid unavailable: all local slots busy: basalt 2/2, corridor-inference 1/1`.
- The status showed `running 2/2` and `running 1/1`.
- After the short child went idle, the status showed basalt `1/2`. The next dispatch took that slot (`basalt 1/2 running`). The dispatch after it was refused again with the same message.
- The two refused children were removed: the orchestrator session has 4 child sessions. The server log has no error lines.
- The expiry was not checked live, because it needs a turn of more than 120 minutes. The unit tests use an injected clock.

## Concerns and what remains

- **The real config is not changed.** To use slots, someone has to add `"slots": { "basalt": 3, "corridor-inference": 1 }` to the plugin options in `~/.config/opencode/opencode.jsonc`, then move the pinned copy to a new tag. I did not touch either, as instructed.
- **The live run used the real hosts.** `live-orchestrator` is a copy of basalt, so basalt held at most the orchestrator plus 2 children, which is within its 3. If your real instance was using corridor at the same moment, corridor briefly had more than 1 session. The children mostly slept in bash, so they sent few model requests.
- **The declined finding in `docs/rulings-2026-12-15.md`** ("running counts are not corrected after an aborted turn") is now mitigated by S2, but the rulings doc is not updated. It is a frozen record of 2026-12-15.
- **A turn longer than `maxRunningMinutes`** can let one extra session onto its host. This is documented in the README; raise the option if your turns run that long.
- **An orchestrator must retry by itself.** A refusal is a tool error. Nothing queues the dispatch, so how quickly a slot is used again depends on the orchestrator's behaviour.
