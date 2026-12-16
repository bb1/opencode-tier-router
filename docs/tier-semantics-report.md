# Tier semantics: implementation report (Tasks 1–5)

Plan: `docs/superpowers/plans/2026-12-16-tier-semantics.md`. Spec: `docs/superpowers/specs/2026-12-16-budget-pacing-design.md`, "Addendum 2026-12-16: tier list semantics". Branch `feat/tier-semantics`, not pushed. Task 6 (release, config migration) was not done; it belongs to the controller.

## Commits

| SHA | Subject |
|---|---|
| `6d67e4e` | feat: tiers take weights, an ordered fallback list and requireLocal |
| `43dc9ae` | feat: models are equals ranked by headroom; fallback is an ordered list |
| `51600c0` | feat: wiring, check and consumption follow the fallback list |
| `eb088df` | docs: README and update-agent-models for equals and fallback lists |
| `ebba8ce` | test: live check of equals and fallback lists |

`9b20c59` (docs: orchestrator falls back to both local hosts) is the controller's commit, made between Tasks 1 and 2. It touches only the spec. The README example and the skill use its target table.

Tests: 397 before, **443 after**, 0 failing. `bunx tsc --noEmit` is clean after every task.

## Task 1: types and options (`6d67e4e`)

**Changed**
- `src/types.ts`:
  - `Entry` gains `weight`;
  - `Fallback` gains `ceiling`;
  - `Tier.fallback` is `Fallback[]` (empty when there is none);
  - `Tier` gains `requireLocal`;
  - new helper `hasLocalModel(models, fallback)`, moved here in Task 2 so that `policy.ts` does not import `options.ts`.
- `src/options.ts`:
  - `weight` must be a number above 0, default 1. Anything else, including `null`, is an error and the entry is skipped.
  - The fallback list is parsed element by element, and errors name `fallback[i]`. The old single string and `{model, onlyWhenCloudOff}` forms give a one-element list.
  - A fallback object accepts `ceiling` (0–100, default 100).
  - Cloud fallbacks are allowed.
  - `requireLocal`: a value that is not a boolean is an error and is ignored, so the default `true` applies.
  - A tier is dropped when it has no local model in `models` or `fallback`, unless it says `requireLocal: false`.
- Minimal adaptations elsewhere, so that a one-element list behaves exactly as before: `policy.ts`, `check.ts`, `router.ts` and `wiring.ts` use `fallback[0]` or the whole list.
  - One deliberate safety addition: in the interim `fallbackCause`, a cloud fallback is judged like an entry. Without it, the Task 1 commit would have routed to a cloud fallback with cloud off.

**Tests** (`test/options.test.ts`, 13 new `TS:` tests):
- weight 2 and the default of 1;
- weight 0, -1, "2", NaN, Infinity and null are each rejected;
- the old string form and the old object form;
- a mixed list with cloud entries allowed;
- `fallback[i]` errors, with the element skipped and the rest kept;
- a non-list, non-model fallback;
- no fallback gives `[]`;
- `requireLocal` default and `false`;
- a `requireLocal` that is not a boolean is ignored;
- a tier without a local model is dropped unless `requireLocal` is false;
- a local model anywhere in the fallback list keeps the tier.

**Existing tests changed:**
- "defaults" and the two A1 tests now expect `weight: 1`.
- "string and object fallback" expects one-element lists.
- "a cloud fallback is an error" became "a cloud fallback is accepted". The plan makes cloud fallbacks legal.

**RED:** `bun test test/options.test.ts` gave 21 pass, **17 fail**: the 13 new tests and the 4 changed ones. For example:
```
(fail) TS: weight 0, -1 or "2" is an error naming the entry, and the entry is skipped
(fail) TS: a fallback list of strings and objects parses in order; cloud entries are allowed
(fail) TS: a tier with no local model in models or fallback is dropped unless requireLocal is false
```
**GREEN:** options 38 pass, 0 fail. The full suite gave 409 pass, 0 fail; tsc was clean.

## Task 2: policy (`43dc9ae`)

**Changed** (`src/policy.ts`):
- `choose()` computes the verdicts as before. Stickiness is unchanged.
- It then ranks the entries of `models`:
  1. eligible local entries, by most free slots, then fewest running, then earliest. This is the existing rule, now applied across all local entries rather than consecutive groups.
  2. eligible cloud entries that are not overflow, by `headroom`, most first;
  3. eligible overflow entries, by `headroom`.
- On equal headroom, a known reading beats an unknown one, then the earliest entry wins.
- If nothing in `models` is eligible, the fallback list is walked in order (`judgeFallback`).
- If nothing there is eligible either, the tier refuses.
- New export `headroom(entry, st)`: `(ceiling − effectivePct) × weight`. It is 0 for unknown, missing or unreadable usage, and never negative. `effectivePct` includes per-model caps.
- `allLocalBusy`, `onlyDroppedCloud` and `DROPPED_REMEDY` now work over the list. Cloud fallback entries are left out of the "all local slots busy" message, as cloud entries are.

**Tests** (`test/policy.test.ts`, 19 new):
- equals:
  - more headroom wins;
  - weight scales headroom, both ways;
  - equal headroom picks the earlier entry;
  - known beats unknown, including a known reading at headroom 0;
  - an entry over its ceiling is skipped, not ranked last, and the fallback reason names it;
- mixed tier: local first wherever it is listed; with the locals full, the cloud entry with most headroom wins;
- overflow ranks last and is not sticky;
- sticky: the current model stays despite more headroom elsewhere;
- sticky: a session on a cloud entry stays there when a local host frees up;
- the fallback list is walked in order (Sonnet with ceiling 70, then basalt), with exact reasons;
- a fallback entry on a provider that is also in `models`;
- a session on a cloud fallback is not sticky;
- `onlyWhenCloudOff` is honoured per entry;
- an overflow fallback entry against the daily cap;
- a refusal names the skips from `models` and from every fallback entry;
- all local slots busy with several local fallback entries and an ineligible cloud fallback;
- `requireLocal: false` with cloud off refuses, and no cloud entry is ever returned;
- `requireLocal: false` with cloud on uses the usual refusal;
- the `headroom` arithmetic.

**Existing tests changed.** These are fixtures that assumed a ladder. Each keeps its intent.
- policy "senior, openai 50% → openai/sol#medium": Claude was at 20%, so Claude now wins on headroom. Claude is now at 60%, so the test still shows the OpenAI entry winning, now on headroom.
- policy "principal, openai unknown → astra (ceiling 100 admits unknown)": Claude was at 10%, so known usage would now win. Claude is now exhausted, so the test still shows that unknown usage is admitted with ceiling 100.
- consumption: 4 runway tests and the `--json` test. OpenAI readings were raised (10% → 70/80/60/95%), so Opus still has the most headroom. The Fable test gives Fable `weight: 5`, so it is still picked, and crossing its cap still moves to Opus on the same provider.

**RED** (with `headroom` stubbed to throw, so that the file loads): 60 pass, **12 fail**:
```
(fail) equals: the cloud entry with more headroom wins
(fail) equals: weight scales headroom
(fail) equals: known usage beats unknown usage
(fail) mixed tier: an eligible local entry beats any cloud entry
(fail) overflow entries rank after every eligible non-overflow entry
(fail) fallback list is walked in order and the first eligible entry wins
(fail) fallback entry with onlyWhenCloudOff is skipped while cloud is on and used when cloud is off
(fail) fallback: a cloud fallback on the overflow provider respects the daily cap
(fail) fallback: the refusal names the skips from models and from every fallback entry
(fail) fallback: every local fallback full and the cloud fallback ineligible → all local slots busy
(fail) requireLocal false and cloud off: refuses, and the message says cloud is off
(fail) headroom: (ceiling − used) × weight; unknown usage counts 0; never negative
```
Seven of the new tests passed before the change, because a ladder happens to give the same answer:
- earlier on equal headroom;
- an entry over its ceiling is skipped;
- both sticky tests;
- a fallback entry on a provider also in `models`;
- a fallback session is not sticky;
- `requireLocal` false with cloud on.

They stay as guards. **GREEN:** 428 pass, 0 fail; tsc clean.

## Task 3: wiring, router, check, consumption (`51600c0`)

**Changed**
- `wiring.ts` `validateTiers`:
  - drops each fallback entry the registry does not list on its own, and records it in `tier.dropped`;
  - applies the "no local model left" rule only when `requireLocal` is true.
- `wiring.ts` `providersIn`: every fallback provider.
- `wiring.ts` `contextEntry`: says `the fallback <model>` for a cloud fallback and `the local fallback <model>` for a local one.
- `router.ts` `providersOf`: every fallback provider.
- `check.ts`:
  - prints each fallback entry in order, with `ceiling N`, `overflow` and `only when cloud is off` marks;
  - prints `weight N` on entries;
  - prints a dropped tier's fallback list from its raw values;
  - checks each fallback entry against the model list;
  - adds the warning `tier "<t>": has no local model (requireLocal false)`;
  - keeps the error for a local entry in `models` when the tier has a local `onlyWhenCloudOff` fallback entry;
  - also counts an overflow fallback entry for the "primary agent on a tier with an overflow entry" error;
  - new warning for a cloud fallback entry with `onlyWhenCloudOff`, which can never be used.
- `consumption.ts`: cloud fallback entries with a ceiling under 100 and unknown usage are listed as "unusable". The tier view already took the route straight from `choose`.

**Tests** (15 new):
- wiring:
  - a two-entry fallback whose first entry is not in the registry;
  - a `requireLocal: false` tier survives the registry check;
  - `providersIn` includes the fallback providers;
  - the context entry for a cloud fallback;
- router:
  - every fallback provider is read;
  - a cloud fallback route says `fallback:` and is stored with `via: "fallback"`;
- check:
  - fallback entries and weights are printed;
  - every fallback entry is checked against the model list;
  - `requireLocal: false` gives a warning and `RESULT: valid`;
  - a dropped tier prints its fallback list;
  - the `onlyWhenCloudOff` error with the flagged entry later in the list;
  - a primary agent on a tier with an overflow fallback;
  - the cloud `onlyWhenCloudOff` warning;
- consumption:
  - `on fallback <cloud model> now` with why and `back at`;
  - an unknown reading makes a cloud fallback entry unusable.

**RED:** 134 pass, **13 fail** (`t3-red`). Every check, wiring and router-provider test failed, as did the consumption "unusable" test. Two passed before the change, because Task 2 already produced them: the router's cloud fallback route line, and the consumption `on fallback <cloud model>` view.

**GREEN:** 443 pass, 0 fail; tsc clean.

## Task 4: docs and skill (`eb088df`)

**README:**
- the introduction, with a **breaking-change note**;
- the configuration example is now the owner's target table, including `orchestrator` falling back to basalt, then corridor-inference;
- option rows for `models`, `fallback` and `requireLocal`, and bullets for `weight`, the fallback list and its old forms;
- a rewritten Policy section: eligibility, stickiness, local first, headroom, overflow last, the fallback walk, refusals;
- Slots: local fallback entries are not balanced;
- local-only operation: `requireLocal: false`;
- Visibility: the context entry for a cloud fallback;
- Paid overflow: an overflow fallback is announced as a fallback;
- `check-tiers` output, errors and warnings.

**Skill** (`skills/update-agent-models/SKILL.md`, 2012 words):
- the behaviour table rows for equals, the fallback list, a fallback on a provider also in `models`, `onlyWhenCloudOff` per entry, and `requireLocal`;
- fixed rule 1 now reads "unless the owner set `requireLocal: false`";
- fixed rule 2: `principal` keeps `onlyWhenCloudOff`; `architect` having no fallback is given as an example of an owner call, not a rule for every run;
- design principle 4 is now "Equals are equal", and tiers are compared by their weakest equal;
- the output table has a role column (`equal`, `fallback 1`, …);
- two new common mistakes;
- the worked example uses a `fallback` list.

**Spec:** addendum item 6 corrected. The old format is *read* as before, but its `models` are now equals.

**Skill test:** one `general` subagent, the only dispatch. It got the skill, the scenario "ChatGPT Plus, Claude Max, two local hosts" with AA figures inline, a scratch config in the old ladder shape and a models file. It was not allowed to fetch from the web, run `opencode`, or read the real config.
- The proposal moved the weaker cloud entries of `junior` and `mid` (Haiku, Sonnet) from `models` to `fallback`.
- It kept equals in `models`: Sol medium with Sonnet medium (52 and 50); Opus high with Astra (57 and 58); Fable with Astra high.
- It set `architect` to no fallback with `requireLocal: false`, and kept `principal`'s `onlyWhenCloudOff` local fallback.
- `check-tiers` on its proposal gave `RESULT: valid`, with the expected `requireLocal false` warning. I re-ran the check myself with the same result. **Pass**, so no re-run was needed.
- One wording clarification came from its notes and was added: "a full host is not eligible", in the equals row.
- Its other notes are recorded here for the controller:
  - what to do when the stated owner state and the config disagree;
  - fallback order on local-first tiers ("best first" against cost);
  - a variant that needs a provider-block edit;
  - two top tiers that both have no ceiling;
  - `--models` is not mentioned in the skill;
  - no table row for a removed fallback.

`bun test` stayed green: 443 pass.

## Task 5: live check (`ebba8ce`)

The record is in `test/live/README.md`, "Tier semantics, 2026-12-16".

- `scripts/isolated.sh` was **not** changed.
- The fake cloud readings came from a plugin copy outside the repo, `$LIVE/plugin-fake`. Only its `src/index.ts` differs: the cloud sources and the login check read a JSON file named by `TIER_ROUTER_FAKE_USAGE`, and the real sources are never constructed. This follows Step 5's `plugin-failclosed` precedent.
- A helper outside the repo rewrote the isolated config. It adds fake `claude-agent` and `openai` providers (copies of the always-open `live-orchestrator` block) and two test tiers.
- `--cloud-on` was never combined with the real plugin and a cloud entry.

**Results**
- **(a) PASS.** Two cloud equals; new sessions went to the one with more headroom. With Claude at 60% and OpenAI at 20%: `[router] pair → openai/astra (openai 20% used)`. With the readings flipped to 10% and 50%: `[router] pair → claude-agent/opus (claude-agent 10% used)`.
- **(b) PASS.** `--closed-local`, `models: [basalt]`, fallback `[sonnet ceiling 70, corridor]`.
  - Claude at 40% gave `[router] ladder → claude-agent/sonnet (fallback: basalt down)`, stored with `via: "fallback"`.
  - Claude at 75% gave `ladder unavailable: basalt down, fallback claude-agent/sonnet 75% used > ceiling 70%, fallback corridor-inference/qwen4-35b-a3b down`.
- **(c) PASS.** `cloud: false`, the real plugin from the checkout, a `requireLocal: false` tier: `pair unavailable: cloud off and the tier has no local model — switch cloud on with /router cloud on`. The refused child was removed.
- **Connections** (strace): 0 to `api.openai.com`, `chatgpt.com`, `auth.openai.com`, `claude.ai`, `api.anthropic.com` and `openrouter.ai` in all three runs. The only port-443 traffic was OpenCode's own catalog at `opencode.ai` (runs b and c). There was no `level=ERROR` line in any run.

## My calls

1. **Refusal text, `requireLocal: false` with cloud off:** `<tier> unavailable: cloud off and the tier has no local model — switch cloud on with /router cloud on`. It applies when cloud is off and the tier has no local model in `models`, in `fallback`, or among its dropped entries. It uses the ` — <remedy>` style of the existing dropped-entry refusal. With cloud on but no login, the usual per-provider refusal applies (`claude-agent no login, …`).
2. **How a fallback entry is represented to `judge`:**
   - It is passed as `{ model, ceiling: fallback.ceiling, overflow: provider === opts.overflow.provider, weight: 1 }`.
   - `onlyWhenCloudOff` is checked after a provider that is down or has no data, and before full slots. This keeps the old cause order and texts, for example `fallback basalt/q down` rather than "only when cloud is off".
   - "Cloud-configured", which is what blocks an `onlyWhenCloudOff` entry, now also counts logins of cloud entries in the fallback list, not only in `models`.
   - Skipped fallback entries are named as `fallback <model> <cause>`. That covers the routing reason of a later fallback entry (`fallback: openai exhausted, fallback claude-agent/sonnet#medium 75% used > ceiling 70%`) and the refusal.
3. **Local first against `held` and stickiness: stickiness wins.**
   - A session whose current model is an eligible entry of `models` that is not overflow stays on it. That holds even when a local entry of the tier is free again, or another cloud entry has more headroom.
   - The Global Constraints say stickiness must not change. A conversation should not switch models mid-way just because a host freed up.
   - `held` only frees the session's own slot in the slot count, as before.
   - Local first decides only new and non-sticky routes.
   - Local fallback entries are walked in order, not balanced by slots.
   - Cost if wrong: a long session keeps spending cloud budget while a local host sits free, until the entry becomes ineligible or the session ends.
4. **README breaking-change note**, in the introduction:
   > **Breaking change in 0.3.0.** `models` is no longer an ordered list: every entry in it is an equal, and the router picks the one with the most headroom. A list that used to be a ladder (best model first, weaker ones after it) is now a set of equals, so a weaker entry gets picked whenever it has more room. Move the weaker entries to `fallback`, which is now an ordered list. A config in the old shape still loads unchanged: a single `fallback` string or object reads as a one-element list.

Smaller calls, each also mine:
- **Equal headroom:** a known reading beats an unknown one before the earliest entry wins. This makes the review focus "the known one wins" hold even when the known entry sits exactly at its ceiling (headroom 0).
- **`weight` on local entries is ignored**, because locals rank by slots. The README says so.
- **An overflow entry in `fallback`:**
  - Its routing line reads `fallback: <why>` without the spend. The `overflow` facts are still on the decision.
  - `check-tiers` counts it for the primary-agent error.
- **New `check-tiers` warning** (not in the plan): a cloud fallback entry with `onlyWhenCloudOff` can never be used.
- **A `requireLocal: false` tier with no entries left** is kept and refuses. There is no extra error.
- **`weight: null` is an error.** `ceiling: null` still counts as absent; that is the existing behaviour, noted in the rulings.

## Not done, and why

- **Task 6** (merge, tag `v0.3.0`, pinned copy, config migration): it belongs to the controller, by instruction.
- **Not checked live:** an overflow fallback against the daily cap (no OpenRouter in isolation), and the walk past an `onlyWhenCloudOff` entry to the next one. Unit tests cover both.

## Concerns for the controller

- **Release and migration together.** Once v0.3.0 is loaded, today's live config (ladder-shaped) routes differently. `principal` and `orchestrator` stop preferring Opus and pick whichever of Opus and Astra has more headroom. Migrate in the same step as the tag move.
- **`mid` with a cloud fallback** (the target table: `openai/gpt-6.2-sol#low`, no ceiling). When basalt 3/3 and corridor 1/1 are full, a fifth concurrent `mid` dispatch goes to ChatGPT instead of getting "all local slots busy" and retrying later. That follows from the owner's table, but it changes what the orchestrator sees under load and spends ChatGPT on bursts. A ceiling on that entry would bound it.
- **`architect` has no fallback** and `requireLocal: false`. With cloud on and Fable capped and OpenAI dry, it refuses; with cloud off, it always refuses. That is the owner's decision; it is stated in the README and the skill.
- **The live checks used fake sources.** How the real Claude and ChatGPT sources work with headroom ranking is first seen in Task 6.
- **Skill length:** 2012 words, against the "~2000" target.
