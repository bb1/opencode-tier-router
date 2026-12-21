# Budget pacing and the bundled orchestrator: design

Status: approved by the owner ("Build the pacing then!", 2026-12-17). Source: architect memo of 2026-12-16 and the owner's idea (pacing belongs in the plugin; the orchestrator just asks for recommendations).

## Intent

The owner wants the subscriptions used close to their weekly limits without hitting them early: a safe buffer until the last day, then the remainder spent before the weekly reset. The 5-hour windows should be respected rather than burned in one burst. The `orchestrator` agent should ship in the plugin.

## Goals

- The plugin computes, from the readings the router already has, a pacing view per provider and a short recommendation of what to do now.
- The orchestrator gets that view on request (a tool call) and follows it; it makes no budget calculations.
- Pacing is advisory. It never changes eligibility: `choose()` stays the only authority on which model serves a session.
- The same pure module feeds the plugin tool and the standalone `consumption.ts`.
- The `orchestrator` agent is registered by the plugin, with concise behavioural instructions.

## Non-goals and anti-goals

- No moving ceilings (candidate B). Static ceilings, quota marks, retry vetoes, slots and the overflow cap already enforce limits.
- No artificial consumption: "burst" means accelerating already-authorised work, never inventing work.
- Paid overflow (OpenRouter) is never a consumption target.
- No downgrade of required expertise, and no bypass of architecture or QA gates, because of pacing.
- No speculative paid probes to test whether a provider recovered.
- Anti-goal: a recommendation that is confidently wrong because readings over-report. Observed 2026-12-16: Claude refused with "out of usage credits" while its usage source read 40% (5-hour) and 6% (weekly).

## Approaches considered

| | Approach | Verdict |
|---|---|---|
| A | The orchestrator interprets budgets from a skill | Duplicates policy in prompts, costs tokens, depends on model judgement |
| B | The plugin moves ceilings by day of week | Deterministic, but can refuse or downgrade early on unreliable readings, or push to paid overflow |
| **C** | **The plugin computes pacing and recommends; the orchestrator executes** | **Chosen.** Central, testable, no new eligibility failures |

## Design

### Pacing module (`src/pacing.ts`, pure)

Input: the board snapshot (windows, marks, ages) and options. Output: per-provider budgets and per-tier recommendations. Recommendations that name destinations use `choose()`.

Defaults (the owner's three decisions below make them final):

- Days 1 to 6 of a provider's weekly window: linear target from 0% to 80% used. 20 points are reserved for the final day.
- Final day: the last 24 hours before that provider's actual weekly reset. Linear target from 80% to 100%.
- Daily allowance: capacity left to 80%, divided by days until the final day, floored at zero. On the final day: remaining capacity and the hourly pace needed.
- Mode `normal`: at or below target plus 5 points. `conserve`: more than 5 points ahead of target. `burst`: final day with usable remaining capacity. *(Amended 2026-12-21, burst pacing §A5: on the final day the +5 band shrinks linearly to 0 at the reset, `band = 5 × min(1, hoursLeft/24)`, so the conserve line meets 100% at the reset instead of letting a provider run out ~6 hours early. Mid-week is unchanged.)*
- 5-hour override: `conserve` at 80% used or more, or when the projection exhausts the window before its reset. Spread work, do not launch everything at once.
- Computed per provider from actual reset times; works from mid-week start with no local history. Per-model caps (Fable) apply only to matching models.

### Unreliable readings

Reported capacity is not operational availability:

1. An active quota mark or exhausted source: `blocked`, whatever the percentages say.
2. No login, or cloud off: unavailable.
3. Invalid, stale or incomplete readings: `unknown`; never recommend acceleration.
4. Otherwise pacing is calculated and labelled an estimate.

After a quota failure that contradicts the readings, aggressive recommendations stay suppressed until real model work succeeds on that provider; recovery is reported as unverified. Reading age and the origin of an exhausted state become typed board facts.

### Recommendation interface

A plugin tool, by extending `router_status` with a recommendation view (or a sibling `router_pace`). The result holds actions, for example:

```
PACE: CONSERVE
Claude: blocked by quota error; reported headroom unreliable.
ChatGPT: 5h 12% left, resets in 48m; weekly 63% left.
Now: junior/mid local, up to 3 free slots.
Cloud-bound work: one concurrent dispatch; essential work first.
Defer optional senior reviews until 14:10.
Recheck after this wave or any quota failure.
```

Suggested cloud concurrency: 1 in conserve, 2 in normal, 4 in burst, bounded by observed running sessions. Local advice respects free slots. These are advisory limits, not reservations.

A skill explains the vocabulary and when to call the tool (before a substantial dispatch wave, after a quota failure, before raising concurrency). It does no arithmetic. Budget data is not pushed into persistent context entries (stale text, per-turn token cost).

The orchestrator still decides task complexity, decomposition, dependencies, urgency and whether a deferral is acceptable.

### Bundled orchestrator

The plugin registers the primary agent `orchestrator` on `tier/orchestrator` through `agent.transform`; `editor.update` is documented as an upsert, to be verified in the isolated instance. Behavioural guidance is added through `Agent.Info.instructions` (additive), not by replacing `system`. A user-defined `orchestrator` in `opencode.jsonc` keeps its model, permissions and instructions. If registration fails, the config declaration stays and the guidance goes through the agent-specific context hook. Same-id precedence and reload idempotence are tested.

## Delivery order

1. `pacing.ts` with fixture tests, including the Claude contradiction case.
2. Extend `consumption.ts` (text and JSON) and `provider-consumption`; add the live tool. Distinguish standalone forecasts from server-only marks and slots.
3. Spike agent registration; ship the concise instructions.
4. Evaluate on real workloads before considering any provider-preference changes.

`src/index.ts` stays the only importer of `@opencode/plugin`.

## Decisions by the owner (to confirm)

1. Reserve 20% of each weekly window for the final day: yes.
2. Burst accelerates only already-authorised work: yes.
3. Paid overflow is excluded from utilisation targets: yes.

## Left to the builder

Exact thresholds beyond the defaults, wording of recommendations, the choice between extending `router_status` and a sibling tool, and the shape of the typed board facts.

## Addendum 2026-12-16: tier list semantics (owner decisions)

Decided after the first memo, and part of the same build:

1. **Every entry in `models` is an equal.** The router picks the member with the most headroom (ceiling minus the provider's fullest window); local members are balanced by free slots. A blocked or over-ceiling member is skipped. `weight` per member is optional, default 1.
2. **`fallback` is an ordered list**, tried in sequence only when nothing in `models` is usable, and announced as a fallback. It may hold cloud entries. Entries of clearly different quality belong in `fallback`, not in `models`.
3. **A tier may opt out of the local-model rule** (`"requireLocal": false`); `check-tiers` accepts it. With cloud off such a tier refuses.
4. **Target tier lists:**

| Tier | `models` (equals) | `fallback` (in order) |
|---|---|---|
| junior | basalt, corridor | none |
| mid | basalt, corridor | `openai/gpt-6.2-sol#low` (ceiling 50, owner 2026-12-16: ChatGPT only for overcapacity) |
| senior | `openai/gpt-6.2-sol#low` (ceiling 90) | `claude-agent/sonnet#medium` (ceiling 70), then basalt |
| principal | Opus high, Astra medium | basalt, only when cloud is off |
| architect | Fable medium, Astra high | **none** (owner: try without, the weekly buffer is the safety margin); `requireLocal: false` |
| orchestrator | Opus high (ceiling 90), Astra medium (ceiling 80) | `openai/gpt-6.2-sol#low` (ceiling 90), then basalt, then corridor-inference (owner, 2026-12-16) |

5. **Parked:** an OpenRouter entry for `architect`. Candidates measured today: MiniMax M4 (AA 47, $1.74 per task), Kimi K3.1 Pro (47, $3.68), Qwen4 Max (43, $3.27). Another parked idea: GPT at API pricing as the architect fallback. The OpenRouter key's own credit limit is 1 USD and would have to be raised first.
6. **Corridor nightly window — hard rule (owner, 2026-12-16):** corridor-inference is unavailable every day between **22:50 and 01:00** owner-local time (Europe/Berlin on this machine). During the window **nothing may hit the host**: a request could restart the LLM and interrupt the GPU worker. Therefore no liveness probes, no routing assignments (models or fallback), and sticky sessions on corridor leave it at their next prompt. Down-detection by probing is forbidden in the window — the earlier note that down-detection would handle this is void. A turn already in flight when the window opens cannot be recalled by the plugin; the owner should not leave work running across 22:50. Implemented in v0.3.1 (`quietHours`).
7. **Owner plans (confirmed 2026-12-17):** ChatGPT **Plus**; Claude was moved from the ultra plan to the 20-euro tier around 2026-12-09. The Claude change was deliberate — not an error and not to be treated as one in consumption analysis. Weekly caps differ accordingly.
8. The old list format is *read* as before: a plain `models` list and a single `fallback` (string or `{ model, onlyWhenCloudOff }`) still parse, the fallback as a one-element list. Its meaning changes, though: the entries of `models` are now equals, not a ladder, so a config written as a ladder routes differently until it is migrated (weaker entries moved to `fallback`). (Corrected 2026-12-16 during the build: the first wording said it "reads as before".)
9. **Local slot caps are policy, not engine truth (owner, 2026-12-17):** basalt's engine exposes 6 batch slots, but the KV context is shared, so at most **half of that — 3 — is assumed for long-running agentic sessions**; the rest is headroom for minimal manual tasks. Configured caps stay authoritative: a host-reported slot count (basalt `/slots`; corridor `:5805/health`) detects what is busy but never raises a cap. Corridor is **fixed at 1** (owner, 2026-12-17).
10. **5-hour headroom for cloud subs (owner, 2026-12-17; reading adopted with the go-ahead):** keep a 20% buffer of the 5-hour window in reserve — no tier may push a cloud provider past 80% used — until the window's **last 15 minutes**, where the remaining capacity may be spent (it expires at the reset anyway). Belongs to the pacing build; interim option: tighten the static entry ceilings (senior Sol 90→80, orchestrator Opus 90→80, orchestrator Sol fallback 90→80), which enforces the buffer but not the last-15-minute release. With the rule implemented in code, the static ceilings stay as they are: the code enforces 80% outside the last 15 minutes and the ceilings cap the release inside it.
