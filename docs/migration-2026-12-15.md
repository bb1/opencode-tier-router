# Config migration, 2026-12-15

What was changed in `~/.config/opencode/opencode.jsonc` to put the role agents on the tier router, and how to undo it.

The migration is phased because orchestrator sessions were running while it happened. Phases 1 and 2 are done. Phase 3 is not.

## Rollback

| To undo | Restore |
|---|---|
| Everything (no plugin, agents as before) | `~/.config/opencode/opencode.jsonc.bak-2026-12-15` |
| Phase 2 only (plugin stays loaded, role agents back on fixed models) | `~/.config/opencode/opencode.jsonc.bak-2026-12-15-2` |

```sh
cp -p ~/.config/opencode/opencode.jsonc.bak-2026-12-15 ~/.config/opencode/opencode.jsonc
```

OpenCode picks the file up without a restart. Sessions that were already routed keep the real model they were switched to. A session that is still on a `tier/*` model after a full rollback has no provider behind it; pick a real model in it.

`opencode.jsonc.bak-2026-12-15-2` contains the temporary `tier-canary` agent; delete that agent after restoring it.

The plugin's own state is outside the config: the pinned copy in `~/.local/share/opencode-tier-router/plugin` (a git worktree of this repo at `v0.1.0-rc1`) and its Codex login in `~/.local/share/opencode-tier-router/codex`. Neither is used once the plugin entry is gone.

## Inventory before the change

19 agents:

| Agent | Model |
|---|---|
| `compaction` | `basalt/qwen4-35b-a3b-1m#no-thinking` |
| `research` | `basalt/qwen4-35b-a3b#medium` |
| `untrusted-web`, `untrusted-mail` | `basalt/qwen4-35b-a3b#low` |
| `junior` | `basalt/qwen4-35b-a3b#low` |
| `junior-2` | `corridor-inference/qwen4-35b-a3b#low` |
| `junior-cloud` | `claude-agent/haiku#medium` |
| `mid` | `basalt/qwen4-35b-a3b#xhigh` |
| `mid-2` | `corridor-inference/qwen4-35b-a3b` |
| `mid-claude` | `claude-agent/sonnet#medium` |
| `senior` | `openai/gpt-6.2-sol#medium` |
| `principal` | `claude-agent/opus#high` |
| `principal-gpt` | `openai/gpt-6.3-astra#medium` |
| `architect` | `claude-agent/claude-fable-5-2[1m]#medium` |
| `architect-gpt` | `openai/gpt-6.3-astra#high` |
| `qa` | `basalt/qwen4-35b-a3b#xhigh` |
| `qa-2` | `corridor-inference/qwen4-35b-a3b` |
| `qa-cloud` | `claude-agent/sonnet#medium` |
| `qa-deep` | `claude-agent/opus#high` |

References to the provider-specific agent names (`junior-2`, `junior-cloud`, `mid-2`, `mid-claude`, `principal-gpt`, `architect-gpt`, `qa-2`, `qa-cloud`) outside `opencode.jsonc`:

| Where | Done about it |
|---|---|
| `~/.agents/skills/update-agent-models/SKILL.md` and its test notes | Nothing yet. The skill is rewritten as a follow-up and moves into this plugin. |

No hit in `~/CLAUDE.md`, `~/code/*/AGENTS.md` or `~/code/*/.opencode`.

## Phase 1: add, change nothing

- Plugin entry added to `plugins`, loading the pinned copy, with `cloud: true` and six tiers:

```
junior:       basalt/qwen4-35b-a3b#low, corridor-inference/qwen4-35b-a3b#low, claude-agent/haiku#medium (ceiling 70)
mid:          basalt/qwen4-35b-a3b#xhigh, corridor-inference/qwen4-35b-a3b, claude-agent/sonnet#medium (ceiling 70)
senior:       openai/gpt-6.2-sol#medium (ceiling 90); fallback basalt/qwen4-35b-a3b#xhigh
principal:    claude-agent/opus#high, openai/gpt-6.3-astra#medium; fallback basalt/qwen4-35b-a3b#xhigh onlyWhenCloudOff
architect:    claude-agent/claude-fable-5-2[1m]#medium, openai/gpt-6.3-astra#high; fallback basalt/qwen4-35b-a3b#xhigh onlyWhenCloudOff
orchestrator: claude-agent/opus#high (ceiling 90), openai/gpt-6.3-astra#medium (ceiling 90); fallback basalt/qwen4-35b-a3b#xhigh
```

- No OpenRouter overflow entry. The key's own credit limit is 1 USD, below the plugin's 10 USD daily cap.
- A temporary subagent `tier-canary` on `tier/mid` (removed in phase 2).
- No existing agent was touched.

Checked on the real instance: the six `tier/*` models are listed; `router_status` shows no warnings and reads Claude and ChatGPT usage; one prompt per tier was answered by the intended model; a dispatch to `tier-canary` returned `[router] mid → basalt/qwen4-35b-a3b#xhigh (basalt 0 running)`; with the `senior` ceiling set to 0, `tier/senior` was served by the local fallback and the model named the fallback from its context entry (ceiling restored to 90); running counts were back at 0 afterwards; no plugin error in the server log.

## Phase 2: role agents on tiers

Only the `model` of seven agents changed, and one agent was added. Descriptions, system prompts and permissions are unchanged.

| Agent | Model before | Model now |
|---|---|---|
| `junior` | `basalt/qwen4-35b-a3b#low` | `tier/junior` |
| `mid` | `basalt/qwen4-35b-a3b#xhigh` | `tier/mid` |
| `senior` | `openai/gpt-6.2-sol#medium` | `tier/senior` |
| `principal` | `claude-agent/opus#high` | `tier/principal` |
| `architect` | `claude-agent/claude-fable-5-2[1m]#medium` | `tier/architect` |
| `qa` | `basalt/qwen4-35b-a3b#xhigh` | `tier/mid` |
| `qa-deep` | `claude-agent/opus#high` | `tier/principal` |
| `orchestrator` (new, primary) | | `tier/orchestrator` |

Unchanged: the eight provider-specific agents, `research`, `untrusted-web`, `untrusted-mail`, `compaction`, every provider block.

Checked on the real instance, one dispatch per role agent from a fresh session; each child session's `model-switched` entry in the session database:

| Agent | Switched |
|---|---|
| `junior` | `tier/junior` → `basalt/qwen4-35b-a3b#low` |
| `mid` | `tier/mid` → `basalt/qwen4-35b-a3b#xhigh` |
| `senior` | `tier/senior` → `openai/gpt-6.2-sol#medium` |
| `principal` | `tier/principal` → `claude-agent/opus#high` |
| `architect` | `tier/architect` → `claude-agent/claude-fable-5-2[1m]#medium` |
| `qa` | `tier/mid` → `basalt/qwen4-35b-a3b#xhigh` |
| `qa-deep` | `tier/principal` → `claude-agent/opus#high` |

Each answered. The routing line (`[router] senior → openai/gpt-6.2-sol#medium (openai 64% used)`) was quoted back by the driving model for four of the seven; the other three are confirmed by the database only. The thirteen subagent sessions started in the 40 minutes before the switch show no `model-switched` entry and kept their models. No plugin error in the server log.

## After phase 2

| Change | Backup taken before it |
|---|---|
| `policies`: `provider.use` denied for `ninfer` and `lmstudio`. Their blocks and logins stay; their models are hidden. Delete a line to bring a provider back. | `opencode.jsonc.bak-2026-12-15-3` |
| `senior` tier: `claude-agent/sonnet#medium` (ceiling 70) added after the OpenAI entry, before the local fallback. | `opencode.jsonc.bak-2026-12-15-4` |
| Pinned plugin copy moved to `v0.1.0-rc3`. `~/.agents/skills/update-agent-models` and `~/.agents/skills/provider-consumption` are links into it; the old `update-agent-models` directory is in `~/.local/share/opencode-tier-router/replaced/`. | |

## Phase 3: done 2026-12-16

Backup: `opencode.jsonc.bak-2026-12-16`. Only this session was running.

- Deleted `architect-gpt`, `junior-2`, `junior-cloud`, `mid-2`, `mid-claude`, `principal-gpt`, `qa-2`, `qa-cloud`.
- Rewrote the agent comment block to describe roles and tiers; corrected the Qwen4 effort comments (medium is declared); updated the rollback comment.
- Checked: `check-tiers` valid with no errors; one dispatch per role agent switched to the intended model; no plugin error in the server log.
- Merged `feat/tier-router` into `main` and tagged `v0.1.0`; the pinned copy is at `v0.1.0`.

## Updating the plugin

The config loads the pinned copy, not the working checkout, because OpenCode reloads a plugin when its files change.

```sh
git -C ~/.local/share/opencode-tier-router/plugin checkout --detach <tag>
cd ~/.local/share/opencode-tier-router/plugin && bun install --production
```

## v0.3.0, 2026-12-16: equals and fallback lists

Backup: `opencode.jsonc.bak-2026-12-16-5`. Pinned copy at `v0.3.0`. `options.tiers` rewritten to the target table of the pacing design addendum:

- junior: basalt, corridor (equals); no fallback.
- mid: basalt, corridor; fallback Sol low with ceiling 80 (controller's call, so `senior` keeps the last 10 points of ChatGPT).
- senior: Sol low (ceiling 90); fallback Sonnet medium (ceiling 70), then basalt.
- principal: Opus high and Astra medium as equals; fallback basalt only when cloud is off.
- architect: Fable medium and Astra high as equals; no fallback, `requireLocal: false`.
- orchestrator: Opus high and Astra medium (ceiling 90) as equals; fallback basalt, then corridor.

Checked: `check-tiers` valid (one expected warning for architect); plugin reloaded without errors; one dispatch each to junior, mid, senior, principal, architect routed as expected (Claude was at 100% of its 5-hour window, so the cloud tiers went to ChatGPT).

## v0.3.1, 2026-12-16: quiet hours (corridor nightly window)

Owner hard rule: corridor-inference is unavailable daily 22:50–01:00 (owner-local time) and **nothing may touch the host** — a request could restart its GPU worker. Down-detection by probing is forbidden in the window.

New option `quietHours` (provider → `"HH:MM-HH:MM"` local time, may cross midnight): inside the window the provider is not probed (reads `down (quiet hours)`), never assigned — a sticky session on it moves away at its next prompt — and refusals name it. Live config: `"quietHours": { "corridor-inference": "22:50-01:00" }` (backup `.bak-2026-12-16-7`).

Verified live: a temporary window covering the clock showed corridor `down (quiet hours)`, no probe fired, every tier routed without corridor; restoring the real window returned corridor to `ok`. 461 tests, `tsc` clean. Architect consult was waived by the owner (Claude out of credits, ChatGPT at 100% until 22:51).

Limitation: a turn already in flight when the window opens still reaches the host until it ends — the plugin's hook fires per prompt, not mid-turn.

## v0.14.0, 2026-12-24: off-hours

The dev machine (OpenCode and basalt) is normally off 22:30-08:00. New option `offHours`; live config: `"offHours": "22:30-08:00"` (backup `.bak-2026-12-24`). Pacing, slots and runway count only the hours the machine is on, `router_status` advises winding down from 21:30, and routing is unchanged. The first start after a reboot closes the busy intervals it cut off. See `docs/superpowers/specs/2026-12-24-off-hours-design.md`.

Not pushed at release: the pinned copy fetched the tag from the working checkout, `git -C <pinned copy> fetch /home/bb1/code/opencode-tier-router tag v0.14.0`.

Rollback: check out `v0.13.0` in the pinned copy; it ignores the option.
