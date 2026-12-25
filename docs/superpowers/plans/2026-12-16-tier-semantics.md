# Tier Semantics Implementation Plan (equals in `models`, ordered `fallback`)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every entry in a tier's `models` is an equal, picked by headroom; `fallback` becomes an ordered list that may hold cloud entries; a tier may opt out of the local-model rule.

**Architecture:** `Tier.fallback` becomes `Fallback[]` and `Tier` gains `requireLocal`. `choose()` in `src/policy.ts` ranks eligible `models` entries instead of walking them in order, then walks the fallback list in order. Everything that reads `tier.fallback` follows. A config in the old shape (single `fallback`, no new keys) still parses; its `models` are now equals, so the live config is migrated in the last task.

**Tech Stack:** TypeScript, Bun (`bun test`), `@opencode/plugin` 2.5.1 (only `src/index.ts` imports it).

**Spec:** `docs/superpowers/specs/2026-12-16-budget-pacing-design.md`, section "Addendum 2026-12-16: tier list semantics". Pacing and the bundled orchestrator are a separate plan (`2026-12-16-pacing-and-orchestrator.md`) that starts after this one is released.

## Global Constraints

- Branch `feat/tier-semantics` from `main` (tag `v0.2.0`). Release as `v0.3.0` after the last task.
- `src/index.ts` is the only file importing `@opencode/plugin`; other modules take fetch, clock, storage, logging as injected dependencies.
- No token, key, account ID or email in logs, storage, tool results, thrown messages, fixtures or the repo. With `cloud: false` no cloud host is contacted.
- Never touch `~/.config/opencode`, `~/.local/share/opencode-tier-router/plugin`, `~/.agents` or any tag, except in Task 6 (migration), which is done by the controller, not an implementer.
- Test first with individual failing tests; one commit per task; files staged by name; no push; `bun test` and `bunx tsc --noEmit` green after every task.
- Existing behaviour that must not change: stickiness (a routed session keeps its model while eligible and not overflow), slots (a full local host is skipped; "all local slots busy" refusal text), quota marks, overflow cap, registry check (`tier.dropped`), `onlyWhenCloudOff`.
- A fallback is never sticky and is always announced (`fallback: <why>` in the routing line).

## Review Focus

- A tier whose `models` mix local and cloud entries: local entries win while any is eligible (locals are free); cloud entries compete only among themselves.
- Two cloud equals with identical headroom: earliest wins; with unknown usage on one and known on the other: the known one wins.
- A cloud entry with `ceiling` below the provider's use is ineligible, not merely lower ranked; the fallback list then applies.
- `weight` of 0 or negative or non-numeric: config error, entry skipped.
- A fallback entry on a provider that is also in `models`: allowed (e.g. Sonnet as fallback with a ceiling).
- A tier with `requireLocal: false` and cloud off: refuses with a message that names cloud off; never routes to a cloud entry.
- Old single `fallback: "x"` / `{model, onlyWhenCloudOff}` shapes still parse to a one-element list.

## File Structure

- Modify `src/types.ts`: `Tier.fallback: Fallback[]` (empty list when none), `Tier.requireLocal: boolean`, `Entry.weight: number`, `Fallback` gains `ceiling: number`.
- Modify `src/options.ts`: parse `weight`, fallback list (old shapes accepted), `requireLocal`.
- Modify `src/policy.ts`: ranking of `models`, ordered fallback walk.
- Modify `src/wiring.ts`, `src/router.ts`, `src/check.ts`, `src/consumption.ts`: follow the list type.
- Modify `README.md`, `skills/update-agent-models/SKILL.md`.
- Tests: `test/options.test.ts`, `test/policy.test.ts`, `test/wiring.test.ts`, `test/check.test.ts`, `test/consumption.test.ts`, `test/router.test.ts` (existing files; add cases).

---

### Task 1: Types and options

**Files:** Modify `src/types.ts`, `src/options.ts`; Test `test/options.test.ts`.

**Interfaces:**
- Produces: `Entry = { model: ModelRef; ceiling: number; overflow: boolean; weight: number }` (default weight 1); `Fallback = { model: ModelRef; onlyWhenCloudOff: boolean; ceiling: number }` (default ceiling 100); `Tier = { name: string; models: Entry[]; fallback: Fallback[]; requireLocal: boolean; dropped?: ModelRef[] }`.

- [ ] **Step 1: Write failing tests** in `test/options.test.ts`: (a) `weight: 2` parses to `weight 2`, absent → 1; `weight: 0`, `-1`, `"2"` each produce an error containing `"weight" must be a number > 0` and skip the entry; (b) `fallback` as a string, as `{model, onlyWhenCloudOff}` (old shapes) and as a list of mixed strings/objects all parse to an ordered `Fallback[]`; a fallback object accepts `ceiling` (0–100, default 100) and an invalid one is an error and the entry is skipped; no fallback → `[]`; (c) `requireLocal` default true; `false` accepted; a non-boolean is an error and ignored; (d) a tier with no local model in `models` or `fallback` is dropped with the existing error unless `requireLocal: false`, in which case it is kept and has no local entry.
- [ ] **Step 2: Run** `bun test test/options.test.ts` — the new tests fail.
- [ ] **Step 3: Implement** the types and `parseTier`/`parseEntry`/`parseFallback` changes (`parseFallback` returns `Fallback[]`; a list is parsed element by element, invalid elements skipped with an error naming `fallback[i]`). Fix compile errors elsewhere by the minimal change that keeps old behaviour for a one-element list; the real logic comes in later tasks (leave `// TODO(task N)` out: use the minimal adaptation, not a placeholder).
- [ ] **Step 4: Run** `bun test && bunx tsc --noEmit` — all green.
- [ ] **Step 5: Commit** `feat: tiers take weights, an ordered fallback list and requireLocal`.

### Task 2: Policy ranks equals and walks the fallback list

**Files:** Modify `src/policy.ts`; Test `test/policy.test.ts`.

**Interfaces:**
- Consumes: Task 1 types. `choose(tier, snap, opts, current?, held?): Decision` keeps its signature. `Decision` route keeps `via: "models" | "fallback"`.
- Produces: `headroom(entry: Entry, st: ProviderState): number` (exported for tests and Task 5): `(ceiling − effectivePct) × weight`; unknown usage (eligible only with ceiling 100) counts as `0`; never negative.

- [ ] **Step 1: Write failing tests** (names are the behaviour):
  - `equals: the cloud entry with more headroom wins` (opus 60% vs astra 20%, both ceiling 100 → astra).
  - `equals: weight scales headroom` (weight 3 on the fuller provider can flip the choice).
  - `equals: an equal pair with the same headroom picks the earlier entry`.
  - `equals: known usage beats unknown usage`.
  - `equals: an entry over its ceiling is skipped, not ranked last` (the other wins; when none is left the fallback list applies).
  - `mixed tier: an eligible local entry beats any cloud entry`; with the local full, the cloud entry with most headroom wins.
  - `overflow entries rank after every eligible non-overflow entry`; and are still not sticky.
  - `sticky: the current model stays while eligible even if another has more headroom`.
  - `fallback list is walked in order and the first eligible entry wins` (cloud fallback entry with ceiling 70 eligible below 70, skipped above; then the next, a local one, wins); the `fallback:` reason names why `models` was not usable.
  - `fallback entry with onlyWhenCloudOff is skipped while cloud is on` and used when cloud is off (existing behaviour, per entry).
  - `requireLocal false and cloud off: refuses, and the message says cloud is off` (e.g. `architect unavailable: cloud off`); no cloud entry is ever returned while `snap.cloud` is false.
  - existing slot tests keep passing unchanged.
- [ ] **Step 2: Run** `bun test test/policy.test.ts` — new tests fail.
- [ ] **Step 3: Implement** in `choose`: compute verdicts as today; stickiness unchanged; then rank: eligible local entries by most free slots (existing rule), if any → route; else eligible non-overflow cloud entries by `headroom` desc (earliest on ties); else eligible overflow entries by headroom; else the fallback list in order using `judge` on a `Fallback` viewed as an `Entry` (ceiling from the fallback, `overflow` by provider as for entries) plus its `onlyWhenCloudOff` rule; else refuse with the existing message assembly (skips from `models` and from the fallback list). Keep `allLocalBusy`, `onlyDroppedCloud`, `DROPPED_REMEDY` working over the list.
- [ ] **Step 4: Run** `bun test && bunx tsc --noEmit` — green.
- [ ] **Step 5: Commit** `feat: models are equals ranked by headroom; fallback is an ordered list`.

### Task 3: Everything that reads `tier.fallback`

**Files:** Modify `src/wiring.ts` (validateTiers, providersIn, contextEntry), `src/router.ts` (provider ids), `src/check.ts`, `src/consumption.ts`; Tests `test/wiring.test.ts`, `test/check.test.ts`, `test/consumption.test.ts`, `test/router.test.ts`.

**Interfaces:**
- Consumes: Task 1–2.
- Produces: `validateTiers` drops registry-missing fallback entries individually and records them in `tier.dropped`; the "no local model left" rule honours `requireLocal`; `providersIn` includes every fallback provider; `checkTiers` reports, per tier, `fallback a, b` and `(only when cloud is off)` per entry, and new errors: `tier "<t>": requireLocal is true but no local model in "models" or "fallback"` is NOT needed (parse already drops it); instead report `tier "<t>": has no local model (requireLocal false)` as a **warning**; the old `onlyWhenCloudOff` + local-in-models error stays.

- [ ] **Step 1: Write failing tests**: validateTiers with a two-entry fallback where the first is not in the registry (dropped, second used, dropped named); `providersIn` returns the fallback providers; `contextEntry` and routing line unchanged for a `via: "fallback"` route to a cloud fallback entry — the context sentence must not say "local fallback" when the model is a cloud provider (`the fallback <model>`); check: a tier with `requireLocal: false` and no local model yields a warning not an error and `RESULT: valid`; check prints each fallback entry; consumption: a tier on a cloud fallback shows `on fallback <model> now`.
- [ ] **Step 2: Run** the four test files — new tests fail.
- [ ] **Step 3: Implement** the adaptations (`router.ts:331` collects all fallback providers; `wiring.ts` iterates the list; `check.ts` formatting and the warning; `consumption.ts` uses the first eligible fallback exactly as `choose` returns it).
- [ ] **Step 4: Run** `bun test && bunx tsc --noEmit` — green.
- [ ] **Step 5: Commit** `feat: wiring, check and consumption follow the fallback list`.

### Task 4: Docs and the update-agent-models skill

**Files:** Modify `README.md` (configuration, policy, local-only operation), `skills/update-agent-models/SKILL.md` (tier-behaviour table, fixed rules, example), `docs/superpowers/specs/2026-12-16-budget-pacing-design.md` (addendum item 6 corrected: the old list format is *read* as before but its `models` are now equals).

- [ ] **Step 1:** Update the README: `models` are equals (headroom, weight, local first, overflow last); `fallback` ordered list (entries may be cloud, per-entry `ceiling` and `onlyWhenCloudOff`); `requireLocal`; an example of the target tier table from the spec addendum; the breaking change note ("a list that used to be a ladder is now a set of equals; move the weaker entries to `fallback`").
- [ ] **Step 2:** Update the skill: the behaviour table rows for equals and fallback list; fixed rule 1 becomes "every tier has a local model unless the owner set `requireLocal: false` for it"; fixed rule 2 unchanged (principal keeps `onlyWhenCloudOff` on its local fallback; architect has none by owner decision — say so as an example, not a rule for all runs); the worked example uses a `fallback` list. Keep the skill under ~2000 words.
- [ ] **Step 3: Skill test cycle** (writing-skills): dispatch one `general` subagent with the skill and the scenario "propose tiers for ChatGPT Plus, Claude Max, two local hosts" (figures given inline, config copy in the scratchpad, no web fetch) and check the proposal puts weaker entries in `fallback`, keeps equals in `models`, and passes `check-tiers`. If it does not, fix the wording and re-run once.
- [ ] **Step 4: Run** `bun test` (the skill test reads SKILL.md) — green.
- [ ] **Step 5: Commit** `docs: README and update-agent-models for equals and fallback lists`.

### Task 5: Live check in the isolated instance

**Files:** Test record in `test/live/README.md`; extend `scripts/isolated.sh` only if needed (no secrets printed).

- [ ] **Step 1:** Using `scripts/isolated.sh` with `--cloud-entries` style options as needed, check: (a) a tier with two cloud equals routes new sessions to the one with more headroom (use two fake cloud providers whose readings the isolated setup controls, or document why not possible and cover it by the unit tests); (b) a tier with `models: [local]` and a cloud `fallback` with a ceiling falls to the cloud entry when the local host is closed (`--closed-local`) and the routing line says `fallback:`; (c) a `requireLocal: false` tier with `cloud:false` refuses. Cloud on with a real login is never combined with `--cloud-entries` (see the script's header).
- [ ] **Step 2:** Record results (what was run, what was seen) in `test/live/README.md` under "Tier semantics, 2026-12-16"; commit `test: live check of equals and fallback lists`.

### Task 6: Release and migrate (controller)

Done by the controller, not an implementer: merge `feat/tier-semantics` (fast-forward) into `main`, run `bun test`, tag `v0.3.0`, move the pinned copy, back up `opencode.jsonc` (`.bak-2026-12-16-5`), rewrite `options.tiers` to the target table in the spec addendum, `check-tiers` must end `RESULT: valid`, `router_status` shows every tier resolving, one dispatch per tier, no plugin ERROR in the log. Record in the migration log (not in this repo).
