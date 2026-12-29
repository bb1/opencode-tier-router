# Live verification (Task 8)

OpenCode **2.5.1**, isolated instance, 2026-12-15. Only the local providers
`basalt` and `corridor-inference` served model calls. Nothing under
`~/.config/opencode`, `~/.local/share/opencode`, `~/.claude` or `~/.codex` was
written.

## Setup

```sh
LIVE=/some/dir/outside/the/repo
scripts/isolated.sh "$LIVE" [--cloud-on] [--closed-local] [--cloud-entries] [--plugin <path>] > "$LIVE/env.sh"
source "$LIVE/env.sh"     # XDG_{CONFIG,DATA,STATE,CACHE}_HOME under $LIVE; OPENCODE_* unset
cd "$LIVE"
```

`isolated.sh` copies the two local provider blocks from the user's config at
run time into `$LIVE/xdg/config/opencode/opencode.json` (mode 600, never
printed). It also adds the plugin with tiers `mid` (basalt `#low`, corridor),
`plain` (corridor, no variant) and `senior` (a basalt fallback), with
`codexHome=$LIVE/codex`.

The script's defaults changed during the second pass:

- `cloud` is now `false` unless `--cloud-on` is given.
- `senior` has a cloud entry, a fake `claude-agent/opus#high`, only with `--cloud-entries`.

The first-pass runs below (Steps 1–8, checks 1 and 3–10) used the earlier
script: `cloud: true` unless `--cloud-off` was given, and `senior` carried
`openai/gpt-5.2#medium` and `claude-agent/opus#high`. Both were dropped by the
registry check, because neither provider exists in isolation. The check 2
runs used the new defaults. The agents are `mid`, `plain` and
`senior`. Provider `live-orchestrator` is a copy of basalt for the orchestrator;
`--closed-local` leaves it open.

Every command below ran with `--standalone`. Abbreviations:

- `ORCH` = `-m live-orchestrator/qwen4-35b-a3b#low`. Before that provider existed, `-m basalt/qwen4-35b-a3b#low` was used.
- `RUN` = `opencode run --standalone --archived --auto`.

Some checks needed a helper plugin in `$LIVE/debug`, outside the repo. It was
added to `plugins` after the router. It logs `session.get().model` from its own
`prompt` hook, and it has a command `echoargs` that logs its input.

Totals: **18 PASS, 0 FAIL, 2 DEFERRED**. 4 defects were found and fixed.

## Brief steps

| # | Command | Observed | Result |
|---|---|---|---|
| 1 | `opencode models --standalone` | Lists `tier/mid` and `tier/senior` (and later `tier/plain`). | PASS |
| 1 | `RUN -m tier/mid "Reply PONG"` | **First run:** exit 1, `RouterRefusal: unknown tier "mid"`. `ctx.model.list()` during setup returned only the 11 built-in `opencode/*` models; the config providers and `tier/*` appeared later (16 models at prompt time). Every entry was dropped. **After fix `cb1158d`:** `PONG`. | PASS (after fix) |
| 2 | `RUN --format json ORCH 'Call the subagent tool once with agent "mid", description "ping" and prompt "Reply with exactly: A". Then quote, verbatim and in full, the very first line of the tool result …'` | Tool result line 1: `[router] mid → basalt/qwen4-35b-a3b#low (basalt 0 running)`; the orchestrator quoted it. In 2.5.1 the subagent runs in the background: the tool completes at launch and the reply comes later as `<background-result>`. The routing line is on the launch receipt. | PASS |
| 3 | `RUN --format json ORCH 'In one single step, make two subagent tool calls in parallel: both with agent "mid" …'` | **First run:** both `[router] mid → basalt/qwen4-35b-a3b#low (basalt 0 running)`. Each child read its snapshot before the other counted as running. **After fix `b31c47a`:** `… → basalt/qwen4-35b-a3b#low (basalt 0 running)` and `… → corridor-inference/qwen4-35b-a3b (corridor-inference 0 running)`. | PASS (after fix) |
| 4a | `RUN ORCH '… agent "senior" …'` | `[router] senior → basalt/qwen4-35b-a3b#low (fallback: no models)`. In isolation, senior's cloud entries are not in the registry, so they are dropped and the reason is "no models". With `--cloud-entries --cloud-off` it reads `(fallback: claude-agent cloud off)`. | PASS |
| 4b | `isolated.sh $LIVE --closed-local`; `RUN ORCH '… agent "mid" …'` | The tool error the orchestrator got: `mid unavailable: basalt down, corridor-inference down`. | PASS |
| 4c | `opencode api --standalone GET /api/session` (`session list` shows top-level sessions only) | **Before the fix:** the refused child `ping` was still listed, model `tier/mid`, no outcome. **After fix `b455f6a`:** no child is left for the refusing orchestrator session, and the refusal text is unchanged. | PASS (after fix) |
| 5 | Plugin copy in `$LIVE/plugin-failclosed` with the `prompt` hook behind `TIER_ROUTER_DISABLE_RESOLVE=1`, a switch that exists only in that copy. `isolated.sh $LIVE --plugin $LIVE/plugin-failclosed`; `TIER_ROUTER_DISABLE_RESOLVE=1 RUN --print-logs -m tier/mid "Reply PONG"` | exit 1, `Cannot connect to API: ECONNREFUSED`, 3.4 s, 2 ECONNREFUSED log lines. Control with the retry hook also disabled (`TIER_ROUTER_DISABLE_RETRY_VETO=1`, same copy): 91.8 s, 12 lines (retries). | PASS |
| 6 | `isolated.sh $LIVE --cloud-off --cloud-entries`; `strace -f -qq -e trace=connect,sendto,sendmmsg,sendmsg -s 300 -o step6.strace opencode run --standalone … ORCH 'First call the router_status tool once. Then call the subagent tool once with agent "senior" …'` | Status `cloud: off`; `senior → basalt/qwen4-35b-a3b#low (fallback: claude-agent cloud off)`. 15 `connect()` calls to 3 addresses: loopback (7) and the local provider endpoints (8). None to an address of `claude.ai`, `chatgpt.com`, `auth.openai.com` or `openrouter.ai` (resolved with `getent ahosts`). No DNS packets at all. | PASS |
| 7 | `RUN --format json ORCH` (debug plugin loaded): `1. subagent agent "plain" … 3. bash: touch <repo>/src/index.ts && sleep 8  4. subagent again with the same sessionID …` | No reload exists inside a standalone instance. `opencode reload` and `api` start their own private server, and `serve`/`acp` take no `--standalone`. So the reload was done by the plugin file watcher: the orchestrator touched `src/index.ts` from its bash tool (mtime only). The log shows `loading plugin` 3 times (2 reloads) in one process. The second dispatch to the same child returned `[router] plain → corridor-inference/qwen4-35b-a3b (sticky)`. Storage (`kv` table, `opencode.db`) holds exactly one record for the child: `{"tier":"plain","current":{"providerID":"corridor-inference","id":"qwen4-35b-a3b"},"via":"models"}`. | PASS |
| 8 | One-off script outside the repo: `loadCodexToken` on the plugin's own `codexHome` with `now = exp − 2 h`, then `openaiSource(...).read()`. `last_refresh` was kept at the real time by wrapping `writeAtomic`. | `auth.openai.com` 200; `auth.json` rewritten; mode `600`; no save failure. Usage `chatgpt.com` 200: `state: "ok"`, `usedPct: 48`, `resetsAt: 2026-12-20T21:10:33Z`. Ran once. | PASS |

## Extra checks

| # | Check | How | Observed | Result |
|---|---|---|---|---|
| 1 | `/router cloud off`: `prompt.text` and effect | `opencode run "/…"` sends the text as a plain prompt; it does not run commands. Commands were invoked with `opencode api --standalone POST /api/session/<id>/command -d '{"name":"echoargs","text":"cloud off"}'`, and from `opencode mini --standalone --session <id>` driven through a pty. | The executor gets `{"sessionID","prompt":{"text":"cloud off"},"delivery":"steer"}`: the arguments only, without `/router`. The status it produced starts `cloud switched off` / `cloud: off`. | PASS |
| 2 | `/router` shows its status | **First pass:** sessions created with `opencode api --standalone POST /api/session -d '{"model":{…}}'`; `/router` sent via the command endpoint and via `opencode mini --standalone --session <id>` on a pty; then `session_inbox` and `session_message` read with sqlite3. **Second pass**, after fix `f9f983c`, with the new script defaults: `opencode mini --standalone --session <id>`, typing `/router` (or `/router cloud off`), waiting 2 s, then Enter. When text and Enter arrive together, mini sends `/router` to the model as plain text. | **First pass, FAIL:** `synthetic(…, resume: false)` only put the status in the session **inbox** (`delivery steer`). Nothing was shown, and the queued statuses entered the transcript and model context at the next user prompt. `resume: true` (scratch copy) started a turn **without the `prompt` hook**, which failed on `tier/mid` (closed port). **Second pass, (a) session on `basalt/qwen4-35b-a3b#low`, `/router`:** user message `Show me this tier router status exactly as it is, …` followed by the status. The answer is the status, verbatim in a code block, with no tool calls. **(b) Session on `tier/mid`, `/router cloud off`:** `model-switched` `tier/mid` → `basalt/qwen4-35b-a3b#low` before the turn, and record `{"tier":"mid","current":{…basalt…#low},"via":"models"}` stored. The answer is a code block starting `cloud switched off` / `cloud: off`. | PASS (after fix) |
| 3 | `ctx.model.list()` at setup | Debug plugin, `model.list()` in setup and in `prompt` | Setup: 11 built-in models, no local providers. Prompt time: both local providers and `tier/*` present. Fixed in `cb1158d`, which checks before each prompt and status. `router_status` then warns only about senior's cloud entries, which are absent in isolation. | PASS (after fix) |
| 4 | `ModelInfo.id` is what `switchModel` needs | Debug plugin dumps `model.list()`; routed sessions run | `id` is the config key (`qwen4-35b-a3b`) and `modelID` is the backend's name. Switching to `{providerID, id}` with the key works (Steps 1–3). | PASS |
| 5 | Local probes `ok`; corridor `/models` without a key | Script printing only status codes; `router_status` | Both endpoints answer `GET /models` with 200 without a key. Status: `basalt ok`, `corridor-inference ok`. No fix needed. | PASS |
| 6 | `session.get` right after the switch; variant-less round trip | Debug plugin's `prompt` hook runs after the router's | Same prompt: `{"id":"qwen4-35b-a3b","providerID":"corridor-inference","variant":"default"}`. The second prompt in the same child session was routed `(sticky)` (Step 7). | PASS |
| 7 | Refusal reaches the orchestrator bare | Step 4b | `mid unavailable: basalt down, corridor-inference down`, with no `RouterRefusal:` prefix. | PASS |
| 8 | Subagent result has `output.sessionID` and `content`; routing line first | Steps 2, 3 | The hook found the child ID in `output`. `content` is `[{routing line}, {receipt}]`, and the orchestrator quoted the routing line as line 1. | PASS |
| 9 | `cloud: false` contacts no cloud host | Step 6 | No connection to the four hosts. | PASS |
| 10 | Refused child lingers | Step 4c | It lingered; fixed in `b455f6a`. | PASS (after fix) |

## Deferred to the real instance

| Item | Why |
|---|---|
| Integration IDs `openai` / `openrouter` for the login check, and `resolve` returning `type: "key"` | No cloud login may exist in the isolated instance. |
| Claude's source as wired to a real `claude-agent` provider | `claude-agent` is not installed in isolation. Incidentally, one status read in this session showed `claude-agent ok 14% resets Tue 02:59`: one read-only usage request with the existing Claude Code login. It happened because of an intermediate state of fix `cb1158d`, which the final fix removes. |

## Fixes

| Commit | Defect | Test |
|---|---|---|
| `cb1158d` | Tier entries were checked against a registry that is incomplete during setup, so every tier was dropped. The board now reads only the providers of entries that pass the check. | `test/index.test.ts` "the registry is incomplete during setup …", "registry warnings are replaced …", "a cloud provider whose entries are all missing …"; `test/board.test.ts` "`active` …" |
| `b31c47a` | Sessions routed at the same moment all picked the same local provider. | `test/router.test.ts` "two sessions routed at once spread over the local group"; `test/board.test.ts` "recount()" |
| `f9f983c` | `/router` status was never shown: it was queued in the inbox for the next turn. It is now posted with `session.prompt`. | `test/index.test.ts` "/router posts the status through session.prompt …", "/router cloud on …", "/router cloud off …", "/router whose status cannot be built …", "/router: a failing session.prompt is logged …" |
| `b455f6a` | A refused child session stayed in the session list. | `test/router.test.ts` "a subagent's child refused …" (and 3 more); `test/index.test.ts` "a refused child session is removed …" |

## Reruns at `7825b47` (after the Task 8 review fixes)

Code at commit `7825b47`, which contains `6592433` (refused child removed only when it has no history) and `7825b47` (bounded, lazy registry check that is never authoritative when short). `scripts/isolated.sh` ran from the working tree; its change is in the same commit as this record. The script resolves `<dir>` with `pwd -P` and refuses a path inside the repo before creating anything. The refusal was checked for a symlink into the repo, a deep path, a `..` after a missing component, and a relative path; nothing was created.

Config: script defaults, so `cloud: false` and no cloud entries in any tier (`senior` has its basalt fallback only). No helper plugin.

| Check | Command | Observed | Result |
|---|---|---|---|
| Step 2 | `RUN --format json ORCH 'Call the subagent tool once with agent "mid" … quote … the very first line of the tool result …'` | `[router] mid → basalt/qwen4-35b-a3b#low (basalt 0 running)`, quoted by the orchestrator. No `[tier-router]` log line. | PASS |
| Step 3 | `RUN --format json ORCH 'In one single step, make two subagent tool calls in parallel …'` | Both calls came in one step (`tool-calls`). `ping1` → `basalt/qwen4-35b-a3b#low (basalt 0 running)`; `ping2` → `corridor-inference/qwen4-35b-a3b (corridor-inference 0 running)`. | PASS |
| Refusal, fresh child | `isolated.sh $LIVE --closed-local`; `RUN --format json ORCH '… agent "mid" …'`; `opencode api --standalone GET /api/session` | The tool error is `mid unavailable: basalt down, corridor-inference down`, unchanged. The orchestrator session has 0 child sessions, so the fresh child was removed. | PASS |
| Step 6 | `strace -f -qq -e trace=connect,sendto,sendmmsg,sendmsg -s 300 -o r6.strace opencode run --standalone … ORCH 'First call the router_status tool once. Then call the subagent tool once with agent "mid" …'` | Status `cloud: off`, both local providers ok, no warnings. 15 `connect()` calls: 7 loopback and 8 to the local provider endpoints. 0 to addresses of `claude.ai`, `chatgpt.com`, `auth.openai.com` or `openrouter.ai`; 0 DNS packets. | PASS |

History check, observed live with a helper plugin before the fix, at `6592433`'s parent: when a fresh child's first prompt is admitted, `ctx.session.context` is `[]`; the admitted prompt is stored after the hook. A follow-up prompt to the same child sees `["model-switched","user","assistant","idle"]`.

## Step 6 rerun at `83e3039`: cloud off, with a cloud entry

This run shows that `cloud: false` is what prevents a cloud read. The code is identical to `7825b47`; `83e3039` changed only the record and the script.

**Config:** `isolated.sh $LIVE --cloud-off --cloud-entries`, never `--cloud-on`.

- Plugin option `cloud: false`.
- `senior` has the cloud entry `claude-agent/opus#high` (ceiling 90) plus a basalt fallback.
- Provider `claude-agent`, a basalt copy, makes the entry pass the registry check.
- A Claude Code login file is present on the machine.
- Only the plugin is loaded.

**Commands.** Both processes ran under `strace -f -qq -e trace=connect,sendto,sendmmsg,sendmsg -s 300`:

1. `opencode api --standalone POST /api/session -d '{"model":{"providerID":"tier","id":"senior"}}'`, which creates the session.
2. In one process, `opencode mini --standalone --session <id>` on a pty, which sent:
   - **(a) a tier prompt:** `Call the router_status tool once, then reply with its result verbatim in a code block.`;
   - **(b)** the `router_status` call that prompt makes;
   - **(c)** `/router`.

**Observed in the session** (sqlite):

- (a) `model-switched` `tier/senior` → `basalt/qwen4-35b-a3b#low` before the turn.
- (b) One `router_status` call (through `execute`). The answer is the status in a code block: `cloud: off`, basalt and corridor ok, `senior → basalt/qwen4-35b-a3b#low (fallback: claude-agent cloud off)`.
- (c) The user message `Show me this tier router status exactly as it is, …`, answered with the same status (`cloud: off`, `fallback: claude-agent cloud off`).

**Captured connections:**

| Process | `connect()` | Destinations |
|---|---|---|
| session create | 1 | loopback |
| `mini` | 42 | 23 loopback; 6 to the local provider endpoints; 1 to the WSL DNS resolver (private range); 4 to port 443 at two Cloudflare addresses |

The one DNS query in the run asked for `models.opencode.ai`, OpenCode's own model catalog, which `mini` fetches itself. The four port-443 connects go to that host: the two addresses are exactly those of `opencode.ai`/`api.opencode.ai`.

| Host | Connections | DNS queries |
|---|---|---|
| `claude.ai` | 0 | 0 |
| `chatgpt.com` | 0 | 0 |
| `auth.openai.com` | 0 | 0 |
| `openrouter.ai` | 0 | 0 |

The cloud-host addresses were resolved with `getent ahosts` at run time.

**Result:** PASS. No cloud host was contacted although a cloud entry was in use and a Claude login was present. Ran once.

## Final review checks (2026-12-15)

Code at `e1924e7` for checks 1–4 (A5 then posted a queued synthetic message for a primary session). After check 2, the synthetic call was removed in `58cb129`, and the primary-session log line was confirmed at that commit. Commits between them change only `src/index.ts`'s primary-session announcement.

Setup as above: `isolated.sh $LIVE` (defaults: `cloud: false`, no cloud entries), except check 4, which used `--cloud-on` **without** `--cloud-entries`, so that `cloud off` differs from the configured value. No tier had a cloud entry in any run, so no cloud source was constructed. Every command ran with `--standalone`. Messages, inbox and router records were read from `$LIVE/xdg/data/opencode/opencode.db` with sqlite3. `opencode mini` and the full TUI were driven through a pty by a script outside the repo.

| # | Check | Command | Observed | Result |
|---|---|---|---|---|
| 1 | Variant entry stays sticky and managed (A4) | Primary: `RUN --format json -m tier/mid "Reply with exactly: PONG"`, then `opencode run --standalone --session <id> "Reply with exactly: PONG2"` (no `-m`). Child: `RUN --format json ORCH '1. subagent agent "mid" … 2. bash sleep 20 3. subagent agent "mid" with the first sessionID … 4. quote the first line of each result'` | Primary: one `model-switched` `tier/mid` → `basalt/qwen4-35b-a3b#low`; the second prompt ran on the same model with no switch, no `[tier-router]` release line, and the record `{"tier":"mid","current":{…"variant":"low"},"via":"models"}` unchanged. Child: first result line `[router] mid → basalt/qwen4-35b-a3b#low (basalt 0 running)`, second `[router] mid → basalt/qwen4-35b-a3b#low (sticky)`; the child's record is unchanged. Then `--session <id> -m corridor-inference/qwen4-35b-a3b` on the primary session logged `[tier-router] released session <id>: model changed by hand (recorded basalt/qwen4-35b-a3b#low, session on corridor-inference/qwen4-35b-a3b#default)` and removed its record. | PASS |
| 2 | Where the primary session's synthetic routing line appears (A5) | `RUN -m tier/mid …` and `RUN -m tier/senior 'Is there any message in this conversation before this one? …'`, then `--session <id> "Reply with exactly: OK"`; `opencode api --standalone GET /api/experimental/session/<id>/context/raw`; `opencode mini --standalone --session <id>` and `opencode --standalone --session <id>` on a pty | The `synthetic(…, resume: false)` posted in the `prompt` hook was stored **just before** the user message (`synthetic` seq 7, `user` seq 8; again seq 23/24 for the second prompt on the fallback), in the same execution: one assistant message per prompt, inbox empty, no extra turn, no loop. The model received it as a user-role `notice` (64 chars) in that same request. **Neither `mini` nor the full TUI shows it**: both render the prompts, reasoning and replies, and no `[router]` text. Showing it would need a model turn, so per the brief the synthetic call was removed (`58cb129`) and the line is logged. Rerun at `58cb129`: `RUN -m tier/mid "Reply with exactly: PONG"` logged `[tier-router] session <id>: [router] mid → basalt/qwen4-35b-a3b#low (basalt 0 running)`; the session holds only `model-switched`, `user`, `assistant`, `idle`. | PASS (synthetic removed; log line kept) |
| 3 | Two prompts in one primary session that both arrive on the tier model (B3) | `RUN -m tier/mid "Reply with exactly: ONE"`, then `opencode run --standalone --session <id> -m tier/mid "Reply with exactly: TWO"` | The client does re-send the tier model: before the second prompt, `model-switched` basalt → `tier/mid` (seq 18), then the router's `tier/mid` → `basalt/qwen4-35b-a3b#low` (seq 19). Same model both times. No synthetic was posted for the second prompt, so the route was `(sticky)` and not a fresh choice. (Running counts were equal, so a fresh choice would also have picked basalt; the missing announcement is what shows stickiness.) | PASS |
| 4 | `/router cloud off` survives a plugin reload (A7) | `isolated.sh $LIVE --cloud-on`; session created with `opencode api --standalone POST /api/session` on `live-orchestrator`; in one `opencode mini --standalone --print-logs --session <id>` process: typed `/router cloud off` (Enter 2 s later), then a prompt asking to run `touch <repo>/src/index.ts && sleep 10` and then call `router_status` | `/router` answered with `cloud switched off` / `cloud: off`; storage then held `cloud-override` = `false`. The touch was at 19:07:12.647Z and `loading plugin` for the router appeared a second time at 19:07:12.819Z (2 loads in the process). The `router_status` call after the reload (19:07:24.9Z) returned `cloud: off` as its first line, and `managed sessions: 0`. | PASS |

## Context entry for primary sessions (2026-12-15)

Code at `47d732e` (`feat: a primary session's route is given to the model as a context entry`). Setup: `isolated.sh $LIVE` with its defaults, so `cloud: false` and no cloud entries. Every command ran with `--standalone`. `Q` = `Which tier are you on and which model is serving you? Answer from your context only.`

| Step | Command | Observed | Result |
|---|---|---|---|
| Turn 1 | `RUN --format json -m tier/mid "$Q"` | Answer: `I'm on the **mid** tier, served by **basalt/qwen4-35b-a3b#low** — per my session context, that's the current routing.` The log has `[tier-router] session <id>: [router] mid → basalt/qwen4-35b-a3b#low (basalt 0 running)`. `GET /api/experimental/session/<id>/instructions/entries` returns `[{"key":"tier-router","value":"This session uses tier \"mid\", currently served by basalt/qwen4-35b-a3b#low."}]`. `context/raw` lists it as system part 2, `source: api/tier-router`, 75 chars, ahead of the first user message. The transcript holds only `model-switched`, `user`, `assistant`, `idle`: no message was queued. | PASS: answered from the entry **on the first turn** |
| Turn 2 | `opencode run --standalone --session <id> "$Q"` (sticky) | Answer: `From my context: I'm on the **mid** tier, served by the model **basalt/qwen4-35b-a3b#low**.` No primary-route log line, as the route was sticky. The entry is unchanged. | PASS |
| Hand-pick | `opencode run --standalone --session <id> -m corridor-inference/qwen4-35b-a3b "$Q"` | Log: `[tier-router] released session <id>: model changed by hand (recorded basalt/qwen4-35b-a3b#low, session on corridor-inference/qwen4-35b-a3b#default)`. The entries list is now `[]`. Before the user message, OpenCode stored a `system` message with `instructionDelta {"api/tier-router":"removed"}` and the text `The context under "tier-router" no longer applies. Disregard it.`; no extra turn. Answer: `With the tier-router context disregarded, I no longer have any valid tier information — so I can't tell you which tier I'm on. … the only model identity I have is … corridor-inference.` (`context/raw` still lists the original system part, followed by the removal notice.) | PASS: entry gone, and the model disregards it |

## Bundled skills (C1, 2026-12-15)

Code: the working tree of `feat: the plugin registers its bundled skills`, with the placeholder `skills/update-agent-models/SKILL.md`. Setup: `isolated.sh $LIVE` with its defaults, so `cloud: false` and no cloud entries. Every command ran with `--standalone`. The prompt asked the model to list its skills, then load `update-agent-models` with its skill tool and quote it.

`~/.agents/skills` is not under `XDG_*`, so OpenCode reads it even in the isolated instance; it was only read. It holds the user's own `update-agent-models`.

| Run | Setup | Observed | Result |
|---|---|---|---|
| 1 | `RUN -m live-orchestrator/… '…list … load "update-agent-models" …'` | One `update-agent-models` is listed, with the description of the `~/.agents/skills` copy. Loading it returned that copy's body, **not the placeholder**. No replacement line was logged. `~/.agents/skills` was subscribed about 2 s after `loading plugin`. (`opencode api --standalone GET /api/skill` returned `[]` for every skill, so that one-shot server answers before skills load; not used further.) | Placeholder **shadowed** |
| 2 | Same, with `HOME=$LIVE/home` as well, so no `~/.agents/skills` is seen | Listed skills: `opencode`, `report`, `update-agent-models — Placeholder; replaced before release.` Loading returned `<skill_content name="update-agent-models"> … Placeholder body for update-agent-models; the real skill text replaces it before release. Base directory for this skill: <repo>/skills/update-agent-models …`. | PASS: registered, listed, body loaded, base directory is the plugin's |
| 3 | A scratch copy of the plugin outside the repo, logging each transform run and the ids the editor held. Then the same copy calling `ctx.skill.reload()` from its first `prompt` hook | Run 3a: `transform run 1; ids before: opencode,report`. Run 3b: `transform run 1; ids before: opencode,report`, then `reload start`, `transform run 2; ids before: opencode,report`, `reload done`. The skill tool still returned the `~/.agents/skills` copy. | Directory skills are merged after plugin transforms, also after a reload, and win on the same id; a plugin cannot replace them on 2.5.1 |

Consequence: while `~/.agents/skills/update-agent-models` is a separate copy, it, not the bundled skill, is what sessions load. Make that path a symlink to the plugin's `skills/update-agent-models` (or remove it): then both registrations hold the same file.

## Slots, 2026-12-16 (branch `feat/slots`)

Code at `cf7e54a` (`feat: per-provider slots for local entries`, `feat: running counts expire by age`, `docs: README on slots`), loaded from the working checkout. OpenCode 2.5.1, isolated instance, `--standalone`.

**Config:** `isolated.sh $LIVE --slots basalt=2,corridor-inference=1`. That is the script defaults (`cloud: false`, no cloud entries; tier `mid` = `basalt/qwen4-35b-a3b#low`, `corridor-inference/qwen4-35b-a3b`) plus plugin option `slots: { basalt: 2, corridor-inference: 1 }`. `--slots` is new in this commit; it passes `<provider>=<n>` pairs through to the option and prints nothing else. The orchestrator ran on `live-orchestrator`, which is in no tier and has no slots.

**Command:** `RUN --format json --print-logs ORCH "<steps>"`, one orchestrator prompt with these steps:

1. three parallel `mid` subagent calls, A (`bash sleep 15`, then reply), B and C (`sleep 110`, then reply);
2. one `mid` call D;
3. `router_status`;
4. `bash sleep 50` (A finishes meanwhile, B and C still run);
5. `router_status`;
6. one `mid` call E (`sleep 60`);
7. one `mid` call F;
8. `router_status`.

| Step | Observed | Result |
|---|---|---|
| 1 | A `[router] mid → basalt/qwen4-35b-a3b#low (basalt 0/2 running)`; B `… → basalt/… (basalt 1/2 running)`; C `… → corridor-inference/qwen4-35b-a3b (corridor-inference 0/1 running)`. The second session went to basalt (1 free each, earliest wins); the third to corridor (basalt full). | PASS |
| 2 | Tool error `mid unavailable: all local slots busy: basalt 2/2, corridor-inference 1/1`. | PASS |
| 3 | `basalt ok running 2/2`, `corridor-inference ok running 1/1`; `mid: unavailable (all local slots busy: basalt 2/2, corridor-inference 1/1)`, `plain: unavailable (all local slots busy: corridor-inference 1/1)`, `senior: unavailable (all local slots busy: basalt 2/2)` (its fallback is basalt). | PASS |
| 5 | After A went idle: `basalt ok running 1/2`; `mid → basalt/qwen4-35b-a3b#low (basalt 1/2 running)`. | PASS |
| 6 | E `[router] mid → basalt/qwen4-35b-a3b#low (basalt 1/2 running)`: the slot A freed. | PASS |
| 7 | F refused with the same message: E took the freed slot. | PASS |
| 8 | `basalt running 2/2`, `corridor-inference running 1/1`. | PASS |

- The orchestrator quoted every line above in its final answer. B, C and E later reported `B done`, `C done`, `E done`.
- Refused children: the orchestrator session has 4 child sessions in `session_v2` (a, b, c, e). The refused D and F were removed.
- Server log: no `level=ERROR` line; no `running count expired` line (no turn ran 120 minutes).
- Not checked live: the expiry itself (it needs a turn counted for over `maxRunningMinutes`; unit tests cover it with an injected clock).

## Tier semantics, 2026-12-16 (branch `feat/tier-semantics`)

Code: `src/` at `51600c0` (`feat: wiring, check and consumption follow the fallback list`); `eb088df` changed only docs. OpenCode 2.5.1, isolated instance, `--standalone`. `scripts/isolated.sh` was not changed.

**Fake cloud providers.** Checks (a) and (b) need cloud entries that are eligible, with readings the test controls, and no real cloud login may be read. Two pieces outside the repo did that; neither is released:

- **A plugin copy**, `$LIVE/plugin-fake`: `src/`, `skills/` and `package.json` copied from the checkout, `node_modules` symlinked. Only `src/index.ts` differs. Its three cloud limit sources are replaced by fakes that read `{ "<provider>": <reading> }` from the file named in `TIER_ROUTER_FAKE_USAGE` (cache 1 s). Its login check is "the provider has a reading in that file". The real Claude, ChatGPT and OpenRouter sources and the Claude credential check are never constructed or called. This follows the precedent of Step 5's `plugin-failclosed` copy.
- **A config helper**, `$LIVE/helpers/tiers.ts`. It rewrites the config that `isolated.sh` wrote:
  - providers `claude-agent` (models `opus`, `sonnet`) and `openai` (model `astra`) are copies of the `live-orchestrator` block, so model calls on them go to the local host, which `--closed-local` leaves open;
  - two tiers, and one subagent per tier:
    - `pair`: `models: ["claude-agent/opus", "openai/astra"]`, `requireLocal: false`;
    - `ladder`: `models: ["basalt/qwen4-35b-a3b#low"]`, `fallback: [{ "model": "claude-agent/sonnet", "ceiling": 70 }, "corridor-inference/qwen4-35b-a3b"]`.
  - It prints no provider block.

`RUN` = `opencode run --standalone --archived --auto --print-logs -m live-orchestrator/qwen4-35b-a3b#low`. Each run was one orchestrator prompt with numbered steps, under `strace -f -qq -e trace=connect`. Routing lines were read from the orchestrator's answer and from `session_part` in `opencode.db`. Router records were read from `kv`.

| # | Setup | Steps | Observed | Result |
|---|---|---|---|---|
| a | `isolated.sh $LIVE/a --cloud-on --plugin $LIVE/plugin-fake`, helper; readings: claude-agent 60%, openai 20% | 1. `router_status`; 2. subagent `pair`; 3. bash: replace the readings with claude-agent 10%, openai 50%, `sleep 3`; 4. `router_status`; 5. subagent `pair`, new session | Status 1: `pair → openai/astra (openai 20% used)`. Dispatch 1: `[router] pair → openai/astra (openai 20% used)`; reply `A`. Status 2: `pair → claude-agent/opus (claude-agent 10% used)`. Dispatch 2: `[router] pair → claude-agent/opus (claude-agent 10% used)`; reply `B`. The equal with more headroom served each new session; the first entry was not preferred. | PASS |
| b | `isolated.sh $LIVE/b --cloud-on --closed-local --plugin $LIVE/plugin-fake`, helper; readings: claude-agent 40% | 1. `router_status`; 2. subagent `ladder`; 3. bash: claude-agent to 75%, `sleep 3`; 4. `router_status`; 5. subagent `ladder`, new session | Status 1: `ladder → claude-agent/sonnet (fallback: basalt down)`. Dispatch 1, tool result line 1: `[router] ladder → claude-agent/sonnet (fallback: basalt down)`; the child replied `A` through the fake provider. Record `{"tier":"ladder","current":{"providerID":"claude-agent","id":"sonnet"},"via":"fallback"}`. Status 2: `ladder: unavailable (basalt down, fallback claude-agent/sonnet 75% used > ceiling 70%, fallback corridor-inference/qwen4-35b-a3b down)`. Dispatch 2: the tool error is `ladder unavailable: basalt down, fallback claude-agent/sonnet 75% used > ceiling 70%, fallback corridor-inference/qwen4-35b-a3b down`. The cloud fallback was used below its ceiling and skipped above it, and the list was walked in order. | PASS |
| c | `isolated.sh $LIVE/c` (defaults: `cloud: false`, the plugin from the checkout), helper | 1. `router_status`; 2. subagent `pair` | Status: `cloud: off`; `pair: unavailable (cloud off and the tier has no local model — switch cloud on with /router cloud on)`. Dispatch: the tool error is the same text, `pair unavailable: cloud off and the tier has no local model — switch cloud on with /router cloud on`. `session_v2` holds only the orchestrator session: the refused child was removed. | PASS |

**Connections** (`connect()`; destinations classified by address range, no address recorded):

| Run | loopback | local hosts (tailnet / private) | port 443 | DNS | cloud hosts |
|---|---|---|---|---|---|
| a | 7 | 11 / 1 | 0 | 0 | 0 |
| b | 9 | 8 / 0 | 4, all to `opencode.ai` addresses (OpenCode's model catalog) | 1 | 0 |
| c | 7 | 6 / 1 | 4, all to `opencode.ai` addresses | 1 | 0 |

"Cloud hosts" covers `api.openai.com`, `chatgpt.com`, `auth.openai.com`, `claude.ai`, `api.anthropic.com` and `openrouter.ai`, each resolved with `getent ahosts` at run time.

- The server log had no `level=ERROR` line in any run.
- In (c) the real plugin had a cloud entry on `claude-agent` with a Claude Code login present on the machine. Cloud was off, so neither was read.

Not checked live: an overflow fallback entry against the daily cap, and the `onlyWhenCloudOff` walk past a flagged entry to the next one. The unit tests in `test/policy.test.ts` cover both.

## Orchestrator registration spike, 2026-12-17

Question: can the plugin bundle the `orchestrator` agent (`agent.transform` + `editor.update`) without disturbing a user-declared agent of the same id?

Setup: isolated instance (`/tmp/opencode/agent-spike`), basalt provider copied from the live config, a spike plugin, a config declaring `orchestrator` (unique description/instructions) and a `decoy` agent. `opencode run --standalone`, instructions-echo probe.

Findings:

1. `editor.update(id, fn)` **upserts**: an agent id that does not exist is created (defaults: `mode: "primary"`, `hidden: false`, `permissions: [{action:"*",resource:"*",effect:"allow"}, …env-read rules]`). A second update mutates in place; no duplication. Idempotent across repeated transforms.
2. Config-declared agents do **not** appear in the transform editor or in `ctx.agent.list()` (both show only the built-ins) at setup time.
3. At runtime the **plugin's version wins**: with both a config-declared and a plugin-upserted `orchestrator`, the session ran the plugin's name/instructions — the user's declaration was clobbered.

Conclusion: plugin-side registration cannot honour "a user-defined orchestrator keeps its model, permissions and instructions" — the plugin cannot see the declaration to skip it, and its upsert overwrites it. The design's fallback path is used instead: the config declaration stays the only registration, and the pacing guidance reaches orchestrator sessions through the `tier-router` context entry (`contextEntry`, agent-keyed). Recorded in the README ("Pacing and the orchestrator agent").

## Slot truth, 2026-12-17

The host-busy chain was verified end to end against a real local HTTP sink (a throwaway Bun server on an ephemeral port), driving the actual `hostStatusSource` → `LimitBoard` (probe + host source) → `choose` → `formatStatus`. All 13 checks passed:

- Host reports 2 busy while the board sees 0 internal sessions → `running 2`, `source "host"`, `hostBusy 2`, and exactly one request reached the sink.
- Cap 1 with host busy 1 → the tier refuses: `mid unavailable: all local slots busy: basalt 1/1`.
- Host free (0 busy) → the tier routes.
- quiet predicate true → **zero** requests to the sink across four snapshots, and the provider reads `down / "quiet hours"`.
- quiet false → one request, and the host reading is used (`running 2`, `source "host"`).
- A fetch that resolves only after the quiet predicate flips to true → its result is discarded (`undefined`).
- `formatStatus` renders `basalt  ok  running 1/1 (host)`.

The `hostStatus` wiring in `index.ts` (one source per local provider that sets `options.hostStatus`, quiet-gated exactly like the probe, handed to the board) mirrors the already-tested probe wiring and type-checks; the sink above exercises everything downstream of it. The quiet gate is enforced twice: the board skips the fetch while quiet, and `hostStatusSource` re-checks before sending and again after resolution, so a fetch that crosses the window boundary is thrown away. `scripts/consumption.ts` now passes the same quiet predicate into its own board, so a standalone run cannot touch a host inside its window either.

**Real-host verification (same day, 13:35 CET — outside the corridor quiet window).** The plugin's `hostStatusSource` was pointed at the live endpoints and its busy count compared with the raw body, one fetch per host so nothing races:

- basalt `http://192.168.1.10:18080/slots` (kind `slots`): the plugin reads **4**, matching the raw array (6 slots, 4 with `is_processing: true` — a genuinely busy host, this very session among them).
- corridor-inference `http://192.168.1.20:5805/health` (kind `queue`): the plugin reads **0**, matching the raw `{"waiting":0,"running":false,"max_queue":4}` (idle at check time).

So the `slots` kind is confirmed against a real non-zero reading and the `queue` kind against the real idle shape; the non-zero `queue` path is covered by the unit and sink checks above. Putting `hostStatus` into `~/.config/opencode/opencode.jsonc` — and seeing `(host)` in the live `router_status` — is a release-time step the controller does; the plugin side is verified here.

## Slot attribution, 2026-12-18

The event-stream attribution was verified end to end against the live llama-swap on the corridor host (`http://192.168.1.20:18020/api/events`), with a throwaway script driving the real `eventStream` from the working tree. (the corridor host had been unreachable overnight — ping, `:18020` and `:5805` all dead — and was back up by 07:45 CET, outside the quiet window.)

- **Connect + baseline**: the stream connected and reported `{"ours": 0, "total": 1}` — a real snapshot from the host.
- **Phase 1, curl**: a small chat completion through llama-swap with `curl` (UA `curl/*`, model `qwen4-35B-A3B-1M` picked from the six listed models) showed up as **total rising (1 → 2 → 3) while `ours` stayed 0** — other clients' traffic never counts against the router's budget.
- **Phase 2, OpenCode**: `opencode run -m corridor-inference/qwen4-35b-a3b` (the running service, UA `opencode/latest/2.5.1/cli`) showed up as **`ours` rising 0 → 2** — OpenCode traffic is classified as ours, exactly as the hardcoded-UA design predicts.
- Both phases: `ALL CHECKS PASSED` (total rose for the curl request; ours flat; ours rose for the OpenCode run).

`scripts/consumption.ts` was run live afterwards: sane numbers (openai weekly 100% exhausted until Tue 20:29, claude token expired — separate concern), the report shape unchanged, and its closing note still states running sessions are not part of it — the quota-only contract holds with attribution in the tree.

The quiet-window close/reconnect was not exercised live (verified at 07:45, far from the 22:50–01:00 window); it is covered by the unit tests in `test/eventstream.test.ts` (close within a tick, no reconnects while quiet, resume after).

## v0.8.0 release verification, 2026-12-18

After the release (merge → tag v0.8.0 → push → pin moved to `8d1600f`) and the config
switch (corridor `slots` 1 → 2, `hostStatus["corridor-inference"]` →
`http://192.168.1.20:18020/api/events` `kind: "events"`; backup
`opencode.jsonc.bak-2026-12-18`):

- The config edit triggered the generation swap at 09:01:24Z ("loading plugin" lines in the
  service log) — the plugin hot-reloaded from the pin dir; no service restart was needed.
- `router_status` showed `corridor-inference ok running 0/2 (host 0)` — the new attribution
  display, cap 2 in force.
- Live attribution cycle against the real llama-swap (outside the quiet window):
  - idle: `0/2 (host 0)` — a snapshot arrived on connect (not fail-open; the ambiguity between
    "real 0" and "no snapshot" is resolved by the cycle below).
  - curl completion in flight: `0/2 (host 1)` — upsert events parsed through the wiring;
    `curl/*` UA correctly not counted against the cap.
  - after completion: `0/2 (host 0)` — remove event.
  - `opencode run -m corridor-inference/qwen4-35b-a3b` in flight: **`1/2 (host 1)`** — the
    hardcoded `opencode/` UA classifies as ours and counts against the cap.
  - after it finished: `0/2 (host 0)`.
- A direct SSE probe of `/api/events` confirmed the event types the consumer sees:
  `inflight`, `logData`, `modelStatus`, `profileChanged`, `uiConfig`.
- Socket observation: 5 ESTAB connections from the service process to the host right after the
  swap, 4 minutes later — multiple location setups each hold a stream; count stable, no growth
  observed. Worth watching across future reload cycles; the cleanup fix + module registry
  backstop cover generation swaps.

### Follow-up: why multiple SSE connections (2026-12-18, post-release investigation)

The service held 4 stable ESTAB connections to the corridor host (5 right after the swap, then
settling to 4). Root cause: **one plugin instance per location (project directory) the service
hosts, and each instance opens its own event stream.** Evidence:

- `setup()` creates exactly one stream per `kind: "events"` hostStatus entry (one such entry:
  corridor) — so stream count = setup-call count.
- Every reload burst logs one "loading plugin" line per location instance: 3 lines at 08:30Z,
  4 at 09:00:49Z, 4 at 09:01:24Z — matching the socket count (4) observed minutes later.
- Log forensics show the service hosts many directories (projects, the home directory, scratchpads); the global config
  loads the plugin for each.
- If locations shared one module instance, the `activeStreams` registry (keyed provider+url)
  would have deduplicated overlapping streams — the four coexisting streams prove separate
  module instances (and separate registries) per location.

The transient 5th socket after the swap was the previous generation's stream stopped by the
cleanup fix (fd gone minutes later; count settled to exactly the instance count). Sockets were
stable over 20+ minutes — same fds, keepalive timers, no reconnect churn, no growth.

Correctness is unaffected: every stream reads the same host state, and attribution counts are
host-global, so no cross-location over-commit is possible. Cost is N SSE connections with a log
replay each — trivial for llama-swap. Reducing to one stream would require a shared feeder
outside the plugin's per-location lifecycle; not worth it.

> **Correction (2026-12-23):** "no cross-location over-commit is possible" was wrong. QA put five
> sessions on basalt's three slots with two locations: the slot caps counted per location, so two
> launches in different locations both passed the gate. Fixed by branch `fix/slot-count` (slot-count
> design): the caps count OpenCode's own session record, which is
> location-global, plus placements shared process-wide.

## Capacity-scaling live check (after the next deploy)

The `feat/capacity-redesign` branch ships the consumption DB and the capacity slot model. The DB
does not exist until the owner deploys the branch — this check runs after that deploy, once a few
hours of live subagent work have accumulated.

**Isolation first:** `isolated.sh` now passes `historyPath=$LIVE/state/history/consumption.sqlite`
(the lazy open creates the directory), so any live run inside an isolated instance writes to the
test directory and never to the real calibration data.

On the real instance, after a few subagent-hours:

1. **The DB exists and is private.** `ls -l ~/.local/share/opencode-tier-router/consumption.sqlite`
   — mode 0600; its size grows with activity (row counts rise between two reader runs).
2. **The allowlist holds (revision 4: column-aware queries, not a dump grep — a blanket grep
   false-positives on `PRIMARY KEY` and `plan_key` schema text).** First confirm the migration ran
   (it is lazy — the first writer open after release):

   ```sh
   DB=~/.local/share/opencode-tier-router/consumption.sqlite
   sqlite3 "$DB" "SELECT count(*) FROM pragma_table_info('busy') WHERE name='model';"   # 1 — 0 means the migration has not run yet; run the rest after it has
   ```

   Then every count must be 0:

   ```sh
   # a) routed models live in busy.model only, and match the allowlist shape
   sqlite3 "$DB" "SELECT count(*) FROM busy WHERE model IS NOT NULL AND (model NOT GLOB '*/*' OR model LIKE 'tier/%' OR model LIKE '%@%' OR model LIKE '%http%' OR model LIKE 'sk-%' OR length(model) > 160);"
   # b) no model-shaped or free text in the other tables and the other busy columns
   sqlite3 "$DB" "SELECT count(*) FROM calibrations WHERE window NOT IN ('weekly','5-hour','fiveHour');"   # 0 — 'fiveHour' is the legacy spelling v0.10.0 wrote; historical rows keep it
   sqlite3 "$DB" "SELECT count(*) FROM calibrations WHERE window = 'fiveHour';"   # informational: rows written before revision 4; new calibrations log as '5-hour'
   sqlite3 "$DB" "SELECT count(*) FROM events WHERE kind NOT IN ('mark_set','mark_expired','mark_cleared','quota_error','contradiction_set','recovery_verified');"
   sqlite3 "$DB" "SELECT count(*) FROM readings WHERE window NOT IN ('weekly','5-hour','session','overall') AND window NOT GLOB '* cap';"
   sqlite3 "$DB" "SELECT count(*) FROM busy WHERE end_reason IS NOT NULL AND end_reason NOT IN ('idle','failed','moved','expired','unload','cloud_off');"
   sqlite3 "$DB" "SELECT count(*) FROM busy WHERE instance LIKE '%gpt%' OR instance LIKE '%claude-%' OR instance LIKE '%opus%' OR instance LIKE '%sonnet%' OR instance LIKE '%qwen%';"
   # c) no secrets or content in the collected columns
   sqlite3 "$DB" "SELECT count(*) FROM busy WHERE session_id LIKE '%http%' OR session_id LIKE '%@%' OR session_id LIKE '%token%';"
   ```

   Then eyeball what was collected — NULL is legitimate for historical rows and rejected refs;
   everything else must be a well-formed `provider/id[#variant]`:

   ```sh
   sqlite3 "$DB" "SELECT provider, model, count(*) AS n FROM busy WHERE model IS NOT NULL GROUP BY provider, model ORDER BY n DESC LIMIT 10;"
   ```

   A non-zero count is a failure, not a note — investigate before dismissing it.
3. **Session ids live in one column only (revision 3).** `ses_` appears in the dump, and only on
   `busy` rows (`busy.session_id`): the `readings`, `events` and `calibrations` dumps contain no
   `ses_` at all, and:

   ```sh
   sqlite3 "$DB" "SELECT count(*) FROM busy WHERE session_id IS NOT NULL AND session_id NOT GLOB 'ses_*';"   # 0
   ```
4. **Calibration is real.** `bun scripts/consumption-history.ts --calibration` shows `measured`
   sources with plausible Q (weekly) and Q5 (5-hour) — not `seed` — after a few subagent-hours;
   `--busy` hours and `--intervals` agree by eye. After a few cloud turns,
   `--busy --by-model` shows non-NULL models with plausible hours (revision 4).
5. **Landing is measurable.** After the first weekly reset,
   `bun scripts/consumption-history.ts --landing` answers "did it land at ±30m?" per window
   instance. Record the first measured Q/Q5 and the landing verdicts — the owner's acceptance test for
   the capacity model is the post-facto landing, not the seeds.

## Mid-turn fallback, 2026-12-22

OpenCode **2.6.7**, isolated instance (own XDG directories, `--standalone`), `cloud: false`. Two fake
providers on one local server: `capped` (works, then answers with a quota error) and `backup`. No
cloud and no GPU host was contacted. Tier `orchestrator`: `models: ["capped/a"]`,
`fallback: ["backup/b"]`. Command: `opencode run --standalone --auto -m tier/orchestrator --agent orchestrator …`.

| # | Case | Observed | Result |
|---|---|---|---|
| 0 | Before the change: a tool call, then a 429 `insufficient_quota` | exit 1, `Failed to drain Session`; `backup` never asked | the bug, reproduced |
| 1 | The same, after | `backup` got the same step, tool result included; exit 0 | PASS |
| 2 | The cap as `subscription_sharing_usage_limit_exceeded` inside a 200 stream | as 1 | PASS |
| 3 | `backup` capped too | one move, then exit 1; log: `no fallback after a cap on backup/b#default: orchestrator unavailable: capped hit its limit, fallback backup/b hit its limit` | PASS |
| 4 | The parent goes idle, a subagent's result wakes it, and its model is capped | stored order: `idle`, `synthetic` (`<background-result>`), `model-switched` to `backup`, `assistant` on `backup`, `idle: succeeded`; no user message | PASS |
| 5 | `capped` goes down during the parent's turn; the parent goes idle; a subagent's result wakes it | `model-switched` to `backup` stored just before `idle`; the wake-up asked `backup` only | PASS |

Rows 1–5 were run again after the review round, with the same results.

Not checked live: a real cap on Claude or ChatGPT, a cap after output has started, and a cap during a
compaction.

## Refused subagent launch stays a tool error, 2026-12-22

OpenCode **2.6.7**, isolated instance (`scripts/isolated.sh --closed-local`, own XDG dirs, `--standalone`).
The orchestrator runs on `live-orchestrator` (a copy of basalt, up); the `mid` tier's providers
(basalt, corridor-inference) point at a closed port, so a `mid` launch is refused with
`mid unavailable: basalt down, corridor-inference down`. Only the basalt endpoint the orchestrator itself
runs on was contacted; no cloud host and no GPU host beyond it.

A `RouterRefusal` thrown from the `prompt` hook is a *defect* — OpenCode runs session hooks as a bare
promise, where only `execute.before` may fail. Whether the defect ends the turn depends on the step's
composition: a refused launch **alone in its step** already becomes that call's tool error, while a launch
**beside another tool call in the same step** interrupts that call and fails the step. The fix (branch
`fix/subagent-refusal-tool-error`) replaces the `subagent` tool's `execute` with a new function, so the
call runs through OpenCode's promise adapter, which converts any rejection into a `Tool.Error` for that
call alone.

| # | Case | Code | Result |
|---|---|---|---|
| 0a | Refused `mid` launch, alone in its step | unchanged (`4a24da7`) | tool error `mid unavailable: basalt down, corridor-inference down`; turn goes on (exit 0); no `Failed to drain Session` |
| 0b | Refused `mid` launch + `bash sleep 10`, in ONE step | unchanged (`4a24da7`) | **turn ends**: exit 1, `Failed to drain Session … cause="RouterRefusal: mid unavailable: …"`; `sleep 10` interrupted (`✗ sleep 10 failed`) — the bug |
| 1 | 0b after the wrapper | fix branch | `mid` launch → scoped tool error with the exact refusal text; `sleep 10` **finishes** (exit 0); turn goes on (exit 0); the orchestrator reports both. No `Failed to drain Session` |

The 0b stack on unchanged code is byte-identical to the production crashes (`routeSession`
`router.ts:254` → `SessionPrompt.prepare` → `Session.prompt` → `Tool.execute` → `SessionRunner.runStep`).

Not run live this session: checks 2–5 (one free slot with two launches; a follow-up's routing line; a
declined launch permission; a user stop mid-launch). The reason first given here was wrong for 4 and 5:
they do not exercise the refusal path at all. A declined permission reaches OpenCode as the `error`
inside the tool error, and a user stop arrives by abort signal; neither has a unit test in this repo —
upstream tests the decline (`core/test/plugin/promise-tool.test.ts`) — so they could not ride on the
unit tests either, and 2 and 3 needed the fake server like the rest. All four were run on the fake
server on 2026-12-23 — see "Slot counts and the subagent wrapper, 2026-12-23" below. Check 4's first
attempt sent the decline WITH a message, which 2.6.7 treats as `CorrectedError` feedback (the turn
goes on by design) and which compared against v0.12.1 — the release that *introduced* the wrapper;
the rerun (plain decline, no message; v0.12.0 as the no-wrapper comparison) confirmed the expected
"turn stops", identically on v0.12.0 and on this branch — recorded there.

## Slot counts and the subagent wrapper, 2026-12-23

Code at `6f24600` on branch `fix/slot-count` (the task brief named `eea2715`; the branch already
carried one review-fix commit when the session started — `bun test`: 793 pass, `bun run typecheck`
clean). OpenCode
**2.6.7**, isolated **managed** server (`opencode serve --service --hostname 127.0.0.1 --port 49510`)
on its own XDG dirs under `/tmp/opencode/slot-live` — managed, because check 6 needs a restart and
only a managed server resumes. Checks were driven over the isolated server's HTTP API (Basic auth
from the isolated `service.json`); sessions were created with explicit locations (`projA`, `projB`).
In 2.6.7 the shell tool is `shell` (the spikes' correction), so an "agent in `bash sleep N`" is an
agent running `sleep N` through it. One JSON evidence file per check under
`/tmp/opencode/slot-live/evidence/`.

**Fake host.** `scripts/fake-host.ts` (new in this commit): OpenAI-compatible streaming chat, `/slots`
(kind slots), `/api/events` (kind events) in the wire format of `src/eventstream.ts`, plus control
endpoints the checks use (a delayed probe answer, injected in-flight entries, and the scripted
orchestrator models `orch2`/`orch3`/`launch`). `scripts/isolated.sh --fake-host <url>` points both
local providers — and `live-orchestrator`, so no orchestrator turn reaches a real host — at
`<url>/v1`, and gives the plugin `hostStatus` basalt `<url>/slots` (kind slots) and
corridor-inference `<url>/api/events` (kind events), like the live config, with
`--slots basalt=3,corridor-inference=1`. Cloud off. The generated config was verified before the
first start: every provider `baseURL` and both `hostStatus` URLs on `127.0.0.1:49521`, `cloud: false`.
No GPU host and no cloud model was contacted at any point; request headers are never logged.

**Isolation and live-service safety.** The isolated server wrote its own `service.json` (own
id/pid/port/password) and its own fresh DB under the isolated XDG dirs; the live DB was never copied
or opened. Before every signal: `/proc/<pid>/environ` confirmed the isolated XDG dirs and
`opencode serve` in the cmdline (the stop script refuses otherwise). The live service was untouched
throughout: PID 410137 started Wed Dec 23 09:56:40 2026 before and after; both `service.json`
sha256 identical (`611359fd…`, `bdf47676…`) and their mtimes unchanged; port 49374 still the live
service; the live `~/.local/state/opencode` and `~/.config/opencode` listings identical before and
after. The plugin was loaded from a copy of HEAD under `/tmp/opencode/slot-live/plugin`
(`node_modules` symlinked to the repo); the repo's working tree and the live worktree were never
modified by a check — the reload checks touched only the copy.

**Refusal text on a direct prompt.** A refusal leaves the `prompt` hook as a defect (the 2026-12-22
spec): a direct API prompt answers HTTP 500 `UnknownError` with a `ref`, and the exact
`RouterRefusal` text is in the isolated server's log under that ref — the evidence below quotes that
text. A subagent launch gets the same text as a tool error (the wrapper).

### Slot checks (slot-count design, live table; 9–11 from the task brief)

| # | Case | How | Observed | Result |
|---|---|---|---|---|
| 1 | Corridor 1 slot, agent in `shell sleep 60`, second launch | Session A (`tier/plain`, projA) prompted `[[tool]] [[sleep=60]]`; wait for running; `/router`; create+prompt B | A running (busy +22 ms, row switched to `corridor-inference/qwen4-35b-a3b`); status `corridor-inference  ok  running 1/1 (host 0)` and `plain: unavailable (all local slots busy: corridor-inference 1/1)`; B: HTTP 500, log `cause="RouterRefusal: plain unavailable: all local slots busy: corridor-inference 1/1"`; A still running after the refusal | PASS |
| 2 | Two launches in one step | see wrapper check 2 below | one runs and reports back, one refused with the exact text; turn goes on | PASS |
| 3 | Follow-up to the running agent | A prompted `[[tool]] [[sleep=20]]` (corridor 1/1 with A); client re-sends the tier model (`switchModel` to `tier/plain`); follow-up prompt while A still runs | follow-up answered HTTP 200 while A ran — corridor counted A itself at 1/1 and `held` let it through; A's model back on corridor 11 ms after the follow-up while A was still running (the route ran mid-turn); both turns completed (final outcome `succeeded`) | PASS |
| 4 | Stop the agent; separately, let its model fail | 4a: A running `shell sleep 60`, interrupt. 4b: C prompted `[[error]]` (fake host answers HTTP 400) | 4a: idle 10 ms after the interrupt, outcome `interrupted`; next launch admitted 16 ms later. 4b: outcome `failed` (the log holds `Failed to drain Session … cause="AI.Error: fake host non-retryable model error"` — how a model error mid-turn surfaces); next launch admitted 19 ms later | PASS |
| 5 | Reload the plugin while the agent runs, then launch | A running `shell sleep 90`; touched the plugin copy's `src/index.ts` (repo untouched); waited for `loading plugin` lines; launched B | two `loading plugin` lines 169–194 ms after the touch (one per location instance); B refused `plain unavailable: all local slots busy: corridor-inference 1/1`; A unaffected — same execution (identical busy stamp), still running | PASS |
| 6 | Restart the server while the agent runs, then launch | A running `shell sleep 120 [[resumeslow]]`; server PID verified via `/proc/<pid>/environ` (7 XDG vars under the isolated dir), `kill -9`; restart; launch as soon as the server answered | **First attempt:** the resumed turn completed in ~1.1 s before the launch arrived (~2.1 s after the restart, 0.3 s after the resumed turn ended) — admitted because the slot was legitimately free; a timing gap in the check, recorded. **Rerun** (resumed model call slowed, launch sent immediately): row at kill `busy set, idle null, suspended set, outcome null` (the shutdown does not set idle); the managed start resumed the session (busy re-stamped); the launch 510 ms after the server answered was refused `plain unavailable: all local slots busy: corridor-inference 1/1`; the resumed turn completed `succeeded` | PASS (rerun) |
| 7 | Two project directories, one launch each at once | Sessions A (projA) and B (projB), both `tier/plain`; prompts fired together; A runs `shell sleep 30` | **First attempt:** both accepted — the two hooks arrived 549 ms apart and A's fast `[[text]]` turn had already ended (idle ≥ its placement), so corridor was legitimately free; recorded. **Rerun** with A still running: A accepted and running; B refused `plain unavailable: all local slots busy: corridor-inference 1/1` — the projB location's plugin instance counted the projA session | PASS (rerun) |
| 8 | A foreign request in flight on corridor, then a launch | curl (UA `curl/8.5.0-foreign-client`) holding a slow completion on the fake corridor; `/router`; launch | status during the foreign request `corridor-inference  ok  running 0/1 (host 1)` (the host total includes it; `ours` does not — other clients never use up the cap); the launch admitted (HTTP 200); after the foreign request finished: `running 0/1 (host 0)` | PASS |
| 9 | Agent running > 60 s in projA (placement expired); launch from projB | A (projA) prompted `[[tool]] [[sleep=100]]`, routed at t0; at t0+66 s launch from B (projB) | at t0+66.0 s (placement life 60 s expired) A still running (busy > idle, row model `corridor-inference`); the projB launch at t0+67.0 s refused `plain unavailable: all local slots busy: corridor-inference 1/1`; A still running at the refusal. With the placement over 60 s old, only the record can count A | PASS |
| 10 | Follow-up sent just as the agent's turn ends; launch refused while its new turn runs | A prompted `[[slow]] [[chunks=50]] [[delay=120]]` (~6 s); follow-up sent as the turn ends; launch while the follow-up's turn runs | attempt 1: follow-up delivered 569 ms after turn 1 ended; its turn ran; a launch during the second follow-up's turn was refused `plain unavailable: all local slots busy: corridor-inference 1/1`; agent finished `succeeded`. Attempt 2 (refined timing): follow-up delivered ~20 ms after turn 1's end; its turn ran; the launch refused 42 ms into the follow-up-driven turn; agent finished `succeeded`. The exact race — the route at work while the previous turn's idle hook runs — is covered deterministically by unit test 17; the live follow-ups landed just after the end, and the refusal while the follow-up's turn ran is what this row records | PASS |
| 11 | Upgrade path: start on v0.12.1 with an agent on corridor; switch the copy to HEAD (hot reload); launch refused; agent undisturbed | Server on the v0.12.1 copy (no `src/sessions.ts`); A launched under v0.12.1, running `shell sleep 45`; the copy's files overwritten with HEAD's (`git archive HEAD \| tar -x` — overwrite-only: no file was deleted between the two); launch after the reload | A launched under v0.12.1: `[tier-router] session ses_d5c86ded9ffe…: [router] plain → corridor-inference/qwen4-35b-a3b (corridor-inference 0/1 running)`. Swap at 15:15:55.856Z; `loading plugin` line 315 ms later; the next launch refused `plain unavailable: all local slots busy: corridor-inference 1/1` — the log's stack shows HEAD's `router.ts:258` from the swapped directory. A unaffected: same execution (identical busy stamp) across the reload; its post-tool model call reached the fake host after the reload; the turn completed `succeeded`. **Conclusion: a release does not need a quiet moment for running agents** — the reload does not disturb them, and the new gate counts a pre-existing agent from the first launch after the reload, because the record is the source and nothing has to be rebuilt | PASS |

### Wrapper checks (2026-12-22 spec, checks 2–5)

| # | Case | How | Observed | Result |
|---|---|---|---|---|
| 2 | One free slot, two `subagent` launches in one step | Orchestrator session (live-orchestrator model) prompted with the scripted `[[orch2]]` model: two `subagent` tool calls in ONE message, both agent `plain` (the corridor-only tier) | Call 1 receipt, first line `[router] plain → corridor-inference/qwen4-35b-a3b (corridor-inference 0/1 running)`, child launched; call 2 tool error, exact text `plain unavailable: all local slots busy: corridor-inference 1/1`; the refused child was removed (exactly one child session in the list — `removeIfFresh`); the orchestrator's turn went on (final answer; zero `Failed to drain Session`); the child's `<background-result kind="subagent" …>` arrived and woke it | PASS |
| 3 | A normal launch, then a follow-up with its `sessionID` | Scripted `[[orch3]]` model: launch a child (slow first turn), then a follow-up to it — the fake host parses the child's `sessionID` from the launch receipt | Launch receipt first line `[router] plain → corridor-inference/qwen4-35b-a3b (corridor-inference 0/1 running)`; follow-up receipt first line `[router] plain → corridor-inference/qwen4-35b-a3b (sticky)`; one child session, both rounds ran; the `<background-result>` message arrived (a `synthetic` message) and woke the orchestrator, which then answered; zero drain failures | PASS |
| 4 | Launch permission set to ask, user declines | Agent `askorch` (config: `permissions: [{action: "subagent", resource: "*", effect: "ask"}]`); orchestrator prompted `[[launch]]`; the pending request (`action: subagent, resources: ["plain"]`, from `GET /api/session/{id}/permission`) declined via `POST …/permission/{requestID}/reply`. **First attempt** declined WITH a message (`{"decision":"reject","message":…}`) — 2.6.7 turns that into a `CorrectedError` (feedback): the turn goes on by design, so the run proved nothing about the stop path (and it compared against v0.12.1, which *introduced* the wrapper — the version without it is v0.12.0, `4a24da7`). **Rerun** (owner's corrections): {plain decline `{"decision":"reject"}`, no message at all; decline with a message} × {v0.12.0 — loaded `src/index.ts` has **0** `warnedNoSubagentTool`, no wrapper; HEAD — **3**, wrapper present}, plus a plain decline while a `shell sleep 10` runs in the same step (one message, subagent + shell calls) | **Plain decline stops the turn on both versions:** outcome `interrupted`, tool part `state: "error"`, error `The user declined this tool call` (the `DeclinedError` text), zero model calls after the decline, no child session, zero `Failed to drain Session`. **Decline with a message lets it go on on both:** the model is called again, the tool error carries the decline message, outcome `succeeded`, no child session. **Plain decline with `shell sleep 10` in the same step, both versions:** turn stops (`interrupted`); the subagent call errors with the decline text, the sibling shell call is interrupted (`Tool execution interrupted`), no orphaned `sleep`, no child session. HEAD is identical to v0.12.0 in every case — **no regression from the wrapper**. Evidence: `wrapper-4b-{v0120,head}-{a,b,c}.json` | PASS (expectation holds: a decline *without a message* stops the turn; with a message it is feedback) |
| 5 | User stops the turn during a launch | Orchestrator prompted `[[launch]] [[childtool=25]]`; the driver watched the isolated DB for the child's row (the session-list API lags the DB by ~500 ms — wider than the whole launch) and fired the interrupt 3 ms after the row appeared; to make "during" certain, the window was widened from the inside: the fake host delayed its `/v1/models` answer by 1200 ms (the plain tier's probe) after waiting out the 30 s probe cache, so the receipt could not go out for ≥ 1.2 s | The launch tool call was aborted — tool part `state: "error"`, error `All fibers interrupted without error` (the promise adapter turned the abort into a tool error for that call alone); **no child session remained** (the child was never admitted: its busy was never stamped; the row is gone); the orchestrator's turn stopped (outcome `interrupted`); no receipt went out (no orchestrator model call after the prompt); no orphaned `sleep 25` process; zero drain failures. Boundary, recorded: when the stop lands after the receipt went out (the earlier, narrower-window attempts), the turn stops (outcome `interrupted`) but the already-launched child keeps running in the background — its background-result (`completed` or `cancelled`) still arrives | PASS (in-window stop) |

### Notes and findings

- **The session-list API lags the DB by ~500 ms**: a child row visible in `session_v2` was missing
  from `GET /api/session?parentID=` for about half a second. The W5 driver watches the DB; any future
  driver that must act inside a launch window should too.
- **The probe result is cached for 30 s** (`PROBE_TTL_MS`): a delayed fake-host probe only widens the
  admission window for the first snapshot after the TTL — hence W5's 31 s wait before the launch.
- **The fake host accumulates `[[directives]]` from the whole message history** (the spikes' design): a
  follow-up whose history contains `[[slow]]` re-runs the slow behaviour — check 10's follow-up turns
  were slow streams for this reason; `[[resumeslow]]` makes the resumed execution's model call slow
  (check 6), and `/control/delay` slows a probe answer (W5). All scaffolding, nothing that changes
  router behaviour.
- **Check 6's first attempt** is recorded as run: the resumed turn completed in ~1.1 s (tool result
  present → model re-asked → closed), so a launch arriving seconds later finds the slot free. The
  rerun widened the window from the inside and passed.
- **Check 7's first attempt** is recorded as run: with a fast first turn, the second hook (549 ms
  later) finds the slot legitimately free. The rerun keeps the first agent running, which is what the
  case asks for.
- **W4's decline path**: the pending request is `GET /api/session/{id}/permission`; the decline is
  `POST /api/session/{id}/permission/{requestID}/reply {"decision":"reject", …}` (`decision` ∈
  `once|always|reject`). Upstream tests the decline (`core/test/plugin/promise-tool.test.ts`). 2.6.7
  distinguishes two declines (`packages/core/src/permission.ts`): reject **with** a message is a
  `CorrectedError` — feedback, the turn goes on by design; reject **without** a message is a
  `DeclinedError`, which `session/runner/step.ts` classifies as a user interaction and answers with
  `Effect.interrupt` — the turn stops. The first W4 attempt sent a decline with a message (hence the
  turn went on) and compared against v0.12.1, which already carried the wrapper; the rerun used a
  plain decline and v0.12.0 (`4a24da7`, no wrapper) as the comparison. The measured behaviour is
  identical before and after the wrapper in all cases — no regression; the 2026-12-22 spec's expected
  column for check 4 now says "declines without a message".
- **Restart (check 6)**: `kill -9` of the verified isolated PID left the row `busy set, idle null,
  suspended set, outcome null`; the managed start resumed it (busy re-stamped, `resume_attempts`
  bumped as in the spikes). A `--standalone` server would not resume — not exercised here.
- No `level=ERROR` line appeared in any run beyond the refusals above and the one model-error drain
  (check 4b); the server log was checked after every check.

## Held KV admission (Task 7), 2026-12-29 — partial

Working tree of `feat/kv-admission` (HEAD `73aad3b`, plus the Task 7 fake-host/docs changes),
OpenCode **2.7.0**, isolated managed server (`opencode serve --service --hostname 127.0.0.1 --port 49530`)
on its own XDG dirs under `/tmp/opencode/kv-task7`, fake host on `127.0.0.1:49521`.
`scripts/isolated.sh … --fake-host http://127.0.0.1:49521 --slots basalt=auto,corridor-inference=1`
(brief: `basalt=auto`; corridor capped too so a second launch cannot just spill over).
The generated `/tmp` config only — not the repo — had `mid`/`senior`'s basalt model corrected
from the script's hardcoded `qwen4-35b-a3b#low` to the source config's current
`muse-glimmer-1.5-30b#low`; with the hardcoded id the registry check drops the basalt entry.
All traffic was loopback: no GPU host and no cloud model was contacted.

Observed:

- `GET /slots` returns `ctx_used: 2000` on processing entries, `1000` on idle entries,
  `n_ctx: 1048576` on every entry. `/router` status: `basalt ok running 0/6 (host, KV 0/1M)`
  and routing `basalt 0/6 running, KV 0/1M` — the `auto` path reads the fake host's KV.
  With `busy: 0` every entry is idle, so this is also the idle-`ctx_used`-ignored evidence:
  the six idle entries' 1000 each do not sum into `kvUsed` (`KV 0/1M`, not 6k).
- `POST /control/slots {"busy": 6}`: status `basalt ok running 6/6 (host, KV 12k/1M)`
  (6 × 2000) and `senior: unavailable (all local slots busy: basalt 6/6)` — the
  in-flight-only sum and the live slot ceiling, live.

Not observed — the held form and the held refusal:

- After steps on basalt, the session's `tokens` were all 0: the fake host sends no usage,
  so `session.step.ended` records a size of 0 and `held` stays 0. A second `/router`, seconds
  later and well inside `kvHoldSeconds` (45), still showed plain `KV 0/1M`, never
  `KV <used> + <held> held/1M`.
- The refusal `active + held + reserve > budget` is unreachable with the Task 7 fake-host
  values: `kvUsed` caps at 6 × 2000 = 12k, `held` at 0, reserve 105k, against a 1M budget.
  The held forms are covered by the unit tests (`test/policy.test.ts`, `test/status.test.ts`,
  `test/board.test.ts`); showing them live needs a fake host that reports usage (or a
  controllable `ctx_used`), which Task 7 does not add.

## Held KV admission (fix wave), 2026-12-29

Working tree of `feat/kv-admission` (fix wave, after `a5bd5c1`), OpenCode **2.7.0**,
isolated managed server (`opencode serve --service --hostname 127.0.0.1 --port 49542`) on
its own XDG dirs under `/tmp/opencode/kv-fixwave/live`, fake host on `127.0.0.1:49541`.
`scripts/isolated.sh … --fake-host http://127.0.0.1:49541 --slots basalt=auto,corridor-inference=1`
(brief: `basalt=auto`; corridor capped too so a second launch cannot just spill over).
The generated `/tmp` config only — not the repo — had `mid`/`senior`'s basalt model
corrected from the script's hardcoded `qwen4-35b-a3b#low` to the source config's current
`muse-glimmer-1.5-30b#low`. All traffic was loopback: no GPU host and no cloud model was
contacted. The live service was untouched throughout.

**Fake-host extensions (verification scaffolding in `scripts/fake-host.ts`).** Chat
completions now report non-zero `usage`: prompt tokens estimated from the request body's
text (~4 chars/token), completion 10, sent as a usage-only SSE chunk before `[DONE]` (and
as `usage` in non-streaming JSON). A `[[usage=N]]` directive in the messages pins the
prompt token count to `N`, for a check that needs a large held context. `POST
/control/slots` takes an optional `ctxUsed` (default processing `ctx_used` stays 2_000,
idle 1_000), applied to processing entries.

Observed:

- **Held status.** A `tier/mid` session prompted `[[usage=950000]] Reply with exactly:
  PONG` routed to `basalt/muse-glimmer-1.5-30b#low`; its assistant step recorded
  `tokens: {"input": 950000, "output": 10, …}`. A `/router` seconds later, well inside
  `kvHoldSeconds` (45), posted:
  ```
  cloud: off
  basalt              ok  running 0/6 (host, KV 0 + 958k held/1M)
  corridor-inference  ok  running 0/1 (host 0)

  mid → corridor-inference/qwen4-35b-a3b (corridor-inference 0/1 running)
  plain → corridor-inference/qwen4-35b-a3b (corridor-inference 0/1 running)
  senior: unavailable (all local slots busy: basalt 958k/1M KV)

  managed sessions: 2
  ```
  The held form, live: `KV 0 + 958k held/1M` at `running 0/6`. The 958k is the sum of
  the two idle primaries in the hold window (the 950k step above, plus the ~8k step of
  the first session from the earlier `/router` drive — its routing line had already
  shown `KV 0 + 8k held/1M`).
- **Held refusal, physical slots free.** A `tier/senior` session (no `models`, basalt
  fallback only) prompted immediately after: HTTP 500, ref `err_02c24f56`; the isolated
  `opencode.log` holds `RouterRefusal: senior unavailable: all local slots busy:
  basalt 958k/1M KV` — refused by held KV while `hostBusy` was 0 of 6.
- **Active-KV refusal via `ctx_used`, hold expired.** After waiting out the 45 s hold,
  `POST /control/slots {"busy": 1, "ctxUsed": 950000}` (`/slots`: one processing entry
  at 950000, five idle at 1000). A `tier/senior` prompt was refused, HTTP 500, ref
  `err_80a60787`: `RouterRefusal: senior unavailable: all local slots busy:
  basalt 950k/1M KV` — with only 1 of 6 slots busy.

Honest caveats:

- The 950k step size is synthetic: it is the `[[usage=950000]]` directive, not a real
  model's usage. What is real is the path from OpenCode's `session.step.ended` through
  the plugin's contexts map to `kvCommitted`, the status line and the refusal.
- The inflated usage tripped OpenCode's own auto-compaction for that session: after the
  held status was posted, the compaction summary failed its template check and the
  session's outcome was `failed`. The main step, the status and both refusals were
  captured before that; the compaction loop did not affect the gate.
- Not demonstrated live: a charged session prompting again on its own over-budget host
  (self-exemption) and a `mid` launch while held (it spilled to corridor, as the status
  above shows). Both are covered by unit tests (`test/board.test.ts`,
  `test/policy.test.ts`, `test/router.test.ts`).
