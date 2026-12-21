# Capacity redesign: per-provider slots, fable isolation, architect dry-run, capacity skill

Status: owner-directed build ("Keep 1. Write the design and start implementing.", 2026-12-21). Builds on the budget-pacing design (2026-12-16) and the tier-router design (2026-12-15); where it touches a standing owner rule from those docs, the change is called out.

> **Amended 2026-12-21 (later that day):** the owner revised two points after the initial build — (1) the 5-hour stop is **80% for every provider, Claude included** (the "Claude ≤85%" goal/decision below is superseded — Claude is not special), with **openai exempted upward to 100%** ("we can also spend the 100% for OAI during the 5hr windows") because it is the free workhorse and carries architect calls; (2) **fable left the plan** (`out_of_credits` is a standing account state, not "fable is down"), so it is removed from model selection and architect runs on OAI first. Amended items are marked below; see the SDD ledger.

> **Amended 2026-12-21 (burst pacing, architect):** the slot bound in §1, the weekly mechanics of §2 ("Fully use weekly") and the weekly 3-hour release in §3 are superseded by `docs/superpowers/specs/2026-12-21-burst-pacing-design.md` (Part A, weekly landing bounded by absorption). That design follows the owner's direction "Don't burst more than the window can cover" and "exhaust the limit just on time ±30m". Slots become `min(weekly demand, 5-hour absorption)`, where the weekly demand is the rate that lands on the weekly curve at the reset, divided by a per-provider burn factor Q. The catch-up boost and the 3-hour step are removed. Claude's general slots pace to 80% (the architect reserve, as §1 already stated). Whether the reserve gets a real eligibility release near the reset is an open owner question (Q2 there). The 5-hour caps, the buffer gate and the 15-minute release are unchanged.

> **Amended 2026-12-21 (capacity scaling, architect; pending owner sign-off):** `docs/superpowers/specs/2026-12-21-capacity-scaling-design.md` revisits the slot bound again. Slots scale with the plan through burn factors (Q weekly, Q5 5-hour). They are limited by an allowance up to the weekly conserve line and gated by the pace mode. Q and Q5 are measured from the consumption DB, now the calibration store, which records the router's readings and subagent busy intervals. The caps, the buffer gate and the 15-minute release stay unchanged.

## Intent

Cloud capacity is a single global cap that collapses to 1 whenever any provider is in `conserve`, so a tight forecast on one provider (openai's 5-hour window) throttles every cloud lane, including healthy ones. Claude then sits idle not from usage limits but from a **fable-only** credit exhaustion that the reactive layer escalated into a provider-wide `recovery unverified`. Net effect: the orchestrator under-dispatches, free capacity goes unused, and paid weekly budgets go unspent.

This redesign makes cloud capacity **per-provider, goal-driven, and dynamic**, isolates fable's separate limit, stops architect from degrading to local models, and reserves headroom on shared local hosts for external clients.

## Goals

1. **Per-provider cloud slots.** Each cloud provider gets its own concurrent-dispatch bound computed from its live consumption — not one global cap.
2. **Spend the budgets.** Drive each provider's weekly usage toward fully spent by reset; no paid weekly budget left on the table.
3. **Keep Claude's reserve.** Claude weekly 80–100% stays architect-only; non-architect tiers cap at 80%.
4. **Per-provider 5-hour caps.** OAI spends its full 5-hour window (cap **100%** — the free workhorse and the architect's model); Claude and every other provider keep the standing **80%** buffer. *(Amended 2026-12-21: supersedes the earlier "Claude ≤85%" — Claude is not special; it holds the 80% buffer like everyone else, and openai is the one exception, exempted upward.)*
5. **Isolate fable.** Fable's credit exhaustion is a fable-only condition; it must not make opus/sonnet conservative.
6. **Architect runs dry, not weak.** Architect refuses rather than falling back to local qwen4.
7. **Protect shared local hosts.** Reserve headroom so an opencode dispatch wave cannot crowd out Hermes / manual clients.
8. **Visibility.** A `capacity` skill that answers "what's running where, what has room."

## Non-goals and anti-goals

- **Non-goal:** changing routing authority. `choose()` in policy.ts stays the only thing that picks a model. Slot bounds are advisory guidance to the orchestrator in v1 (enforcement is a listed follow-up).
- **Non-goal:** any quality-critical tier falling back to local models.
- **Anti-goal:** overloading a provider's 5-hour window (hence the 80% buffer for Claude and others and burst release only near reset; openai is exempted and may spend its full window).
- **Anti-goal:** permanently locking a provider out on a stale reading (hence fable's daily retry).
- **Anti-goal:** static concurrency tables. The owner's "$200-tier burst of 15" was a snapshot, not a rule; the bound is calculated and capped, never hardcoded per tier.

## Approaches considered

| | Approach | Verdict |
|---|---|---|
| A | Keep the global cap, just raise its numbers | Rejected: one provider's conserve still starves the healthy ones |
| B | Per-provider static mode→number table | Rejected: "a static number would make me inflexible" (owner) |
| **C** | **Per-provider bound calculated from consumption against goals, hard-capped at 15** | **Chosen** |
| D | Enforce slot bounds inside `choose()` | Deferred to a follow-up: guarantees the split but can push tiers toward refusal and touches the routing authority |

## Design

### 1. Per-provider dynamic cloud slots (`src/pacing.ts`)

Replace the single global `cloudConcurrency()` with a per-provider bound `slots(p)`.

For each cloud provider, from the reading the board already holds:

- **Binding goal.** The tighter of (a) its 5-hour cap and (b) its weekly target. 5-hour caps: **openai 100%** (it spends its full window), **everyone else — Claude included — 80%** (the standing buffer). Weekly target: Claude 80% for non-architect entries (the reserve) / 100% architect; every other provider 100%.
- **Headroom.** `H(p) = binding_goal − effective_used%(p)`.
- **Bound.** `slots(p) = clamp( ceil( H(p) / K ), 0, 15 )`, `K` = headroom-per-slot (tuning constant, see Left to the builder). **15 is a hard ceiling.**

More headroom → more slots; the bound falls as a provider approaches its cap. The orchestrator's signal becomes the per-provider vector (e.g. `claude 3 · openai 1`), surfaced in the PACE block. It still dispatches by tier; the router places each subagent by headroom, which naturally favors the provider with the most room.

**Advisory in v1.** The bound guides the orchestrator's dispatch rate; `choose()` does not refuse placement past it (Approach D is the follow-up).

### 2. Consumption goals (feed §1)

- **Fully use weekly.** A provider whose weekly projects under its target gets its bound raised to spend the remainder before reset; one projected over is throttled to land at the target.
- **Claude reserve (unchanged rule, now explicit in pacing):** Claude weekly 80–100% is architect-only; non-architect Claude entries cap at 80%.
- **Per-provider 5-hour caps:** *the standing 80% 5-hour buffer (budget-pacing addendum #10) now keys on the provider.* **openai is exempted upward (cap 100% — spends its full window); Claude and all others keep 80%.** The buffer's "last 15 minutes" release stays. *(Amended 2026-12-21: supersedes the earlier "Claude 5-hour ≤85%".)*

### 3. Final-burst ceiling release (`src/pacing.ts`, `src/policy.ts`)

Near a window's reset, saved headroom is worthless — spend it.

- **5-hour window:** last **15 minutes** before reset, the 5-hour cap is ignored (spend to 100%). *This is the existing rule; unchanged.*
- **Weekly window:** last **3 hours** before reset, the weekly target/reserve is ignored (spend to 100%). *New.*

### 4. Fable isolation + daily retry (`src/sources/claude.ts`, `src/board.ts`, `src/index.ts`)

Fable (`claude-fable-5-2[1m]`) is gated by a **separate usage-credit pool**, exposed by `GET /api/oauth/usage` as `extra_usage` / `spend` with `disabled_reason: "out_of_credits"` (confirmed live 2026-12-21).

- **Proactive detection.** Parse `extra_usage`/`spend` in the claude source. When `disabled_reason == "out_of_credits"` (or credits exhausted), the credit pool is spent — no quota error required.
- **Scope to fable only.** Credit exhaustion removes fable from routing for the tiers that name it (architect/orchestrator fall to their next entry). It must **not** set the provider-wide contradiction / `recovery unverified` state, so opus/sonnet keep routing normally. *Exact mapping of "credit-dependent models" to be confirmed in code — see Left to the builder.*
- **Daily retry.** A blocked fable is re-checked **once a day** (not per prompt, and not held for the stated `resets 1/1/2027`), so a replenishment or re-enable is picked up within a day.

### 5. Architect runs dry (config `~/.config/opencode/opencode.jsonc`)

Remove the local qwen4 entries from architect's `fallback`. With `requireLocal: false` and no local fallback, architect **refuses** when none of its cloud entries is eligible, instead of answering architecture questions on a local model. A weak architecture call is worse than none. *(Amended 2026-12-21: fable left the plan — out of credits — so it is removed from selection; architect's `models` are now `openai-astra#high` (primary) / `claude-opus#xhigh`. OAI is kept for arch calls and may spend its full 5-hour window.)*

### 6. Corridor + Hermes headroom (config only — already handled, no new code)

- Corridor `slots` stays at **1** (restores the standing owner rule, budget-pacing addendum #9; the Dec-18 bump to 2 is reverted; backup `opencode.jsonc.bak-2026-12-21`).
- **Reserving headroom for external clients is already done by undercounting "our" slots.** With `kind: "events"`, the router caps only "our" (`opencode/*`) sessions against `slots`; Hermes/manual clients never consume the router's budget. Setting an events-tracked host's `slots` below its real capacity — corridor=1 — is exactly what keeps a slot open for a later Hermes session. No `pacing.ts`/`hoststatus.ts` change; this is the existing mechanism exercised by the corridor config.

### 7. `capacity` skill (`skills/capacity/SKILL.md`)

Bundled skill, auto-registered by the plugin; **no plugin-code change**. Answers "what's running? what has room? what's busy?":

- Calls `router_status` as the only source — no host probing, no hand-computed ceilings (that stays in `provider-consumption`).
- Prints per-provider lanes: local as `N/M used` + state; cloud as `X% used · running` + reset.
- Ends with a one-line verdict: what has room vs full / quiet / down.

## Delivery order

1. Config: architect fallback removal + corridor=1 (corridor already done; the Hermes headroom *is* the corridor=1 undercount, so no separate step).
2. `capacity` skill (no code risk).
3. `claude.ts` credit parsing + fable scoping + daily retry, with fixture tests.
4. `pacing.ts` per-provider slots + weekly burst release, with fixture tests.
5. Evaluate on real workloads before considering enforcement (Approach D).

## Decisions by the owner (confirmed 2026-12-21)

1. Per-provider dynamic slots, hard-capped at 15: yes.
2. Fully use weekly limits: yes.
3. Claude reserve (weekly 80–100% architect-only): yes.
4. ~~Claude 5-hour target 85% (15% under).~~ **Superseded 2026-12-21 (later):** the 5-hour stop is **80% for every provider, Claude included** (Claude is not special); **openai is the one exception, exempted upward to 100%** — "we can also spend the 100% for OAI during the 5hr windows" — it is the free workhorse and carries architect calls. Implemented as `fiveHourCapFor`: openai → 100, everyone else → 80.
5. Burst release: 5-hour last 15 min (existing), weekly last 3 hrs (new): yes. *(Amended 2026-12-21, burst pacing: the weekly 3-hour step is replaced by continuous landing pacing. In the last hours the needed rate is the remainder ÷ the time left. Its reserve-release half was never enforced in eligibility and is open as owner question Q2 in `2026-12-21-burst-pacing-design.md`. The 5-hour 15-minute release is unchanged.)*
6. Fable isolated, detected proactively, retried once a day: yes. *(Amended 2026-12-21 (later): fable left the owner's plan — `out_of_credits` is a standing account state, not a real-time "fable is down" signal — so it is removed from the model-selection config entirely. The isolation/credit-detection code stays in the router as harmless dead code (a safeguard if fable ever returns); it gates nothing in production.)*
7. Architect runs dry (no qwen4 fallback): yes.
8. Corridor stays at 1; the external-client (Hermes) headroom is the existing undercounting of "our" slots (`slots` below host capacity), not a new mechanism: yes.

## Left to the builder

- `K` (headroom-per-slot) and `min_slots` in the slots formula; the weekly "demand" shaping.
- The exact code mapping of credit-dependent models (fable) to the `extra_usage`/`spend` reading, and where the daily-retry timer lives (board vs index).
- Wording of the per-provider slot vector in the PACE block.