# History model attribution — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Record the model `choose()` routed each cloud busy interval on with — `busy.model`, validated at the recorder boundary — and surface it through one opt-in reader grouping (`--busy --by-model`), as a revision-4 amendment to the capacity-scaling spec.

**Architecture:** The routing decision already holds `decision.model` at the exact `board.started()` call site (`src/router.ts:208–210`); the board forwards it on the busy-open emit; `history.ts` (the only DB module) validates and formats it into a string at the hook boundary and enqueues it with the row. The live DB migrates additively — no `schema_version` bump — via a lock-serialized `ALTER TABLE` inside the existing `open()` transient-retry path. Calibration sees only provider/role/start/end, unchanged.

**Tech Stack:** TypeScript on Bun; `bun:sqlite`; existing test suite (673 tests at plan time). No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-21-capacity-scaling-design.md` — amended to revision 4 by Task 1 (the amendment is the binding design record; owner ruling verbatim: "We should collect the model routed though. That's enough."; architect gate verdict of 2026-12-21 approved the design within the boundaries below).

## Global Constraints

- **Branch:** all work on `feat/history-model-attribution`, created from `fix/history-hardening` HEAD (`487fc54`). No merge, deploy, tag, or service restart during the build — deployment is the owner's call.
- **TDD:** every task red-first; `bun test && bunx tsc --noEmit` green after each task (baseline 673 pass + the new tests; never weaker).
- **Real DB invariant:** tests only ever use temp paths; `bun test` must never create or modify `~/.local/share/opencode-tier-router/consumption.sqlite`.
- **Untouched files:** `src/burn.ts`, `src/pacing.ts`, `src/policy.ts`, `choose()`, `src/wiring.ts`, the PACE protocol. No new dimensions on `readings`, `events`, or `calibrations`. Calibration projections (runtime `recompute` and reader replay) keep projecting only provider, role, start_ms, end_ms.
- **Hook contract:** hooks stay O(1), never throw, never do synchronous DB I/O; validation is bounded (patterns + length caps, no loops over input); nothing is logged about rejected values.
- **One commit per task**, existing message style (`feat:` / `fix:` / `docs:`).
- **Scope discipline:** collection + audit visibility only. NO per-model or per-tier calibration, NO weighting changes, NO UPDATE-on-restart. The architect explicitly declined those extensions.

## Review Focus

Input classes the spec implies that a reasonable person would expect to bite — each is pinned by tests in the owning task:

1. **A pre-migration v1 file meets the new code** (five instances, mixed generations during a hot reload; an old writer's insert without the model column): the lazy `ALTER` must serialize under contention, keep existing rows, and the read-only reader must project `NULL AS model` without migrating. → Task 4 tests (contention, old-style insert, idempotence) + Task 5 test (pre-migration reader).
2. **A model ref that is not a routed truth** (`tier/*` synthetics, provider/id mismatch, malformed separators, credential- or session-shaped components, overlength): must store NULL, keep the busy row, and never appear in logs or the DB. → Task 3 tests.
3. **Attribution semantics:** a same-provider variant re-route must NOT re-emit (the interval keeps its opening model); a provider move opens a fresh interval with the new model; a failed model switch still closes the interval `failed` with the opening-model row intact. → Task 2 tests.
4. **Real routed formats must survive validation** — `claude-agent/claude-fable-5-2[1m]#medium` (the `[1m]` suffix) and `openrouter/openai/gpt-6.3-astra#high` (nested id): an over-narrow pattern would silently NULL legitimate models. → Task 3 tests (valid-shape table).
5. **`--by-model` hygiene:** the flag outside `--busy` is an error; the NULL model is its own bucket rendered `–` (table) / `null` (JSON); by-model hours reconcile with the ordinary `--busy` totals; a pre-migration file renders all-NULL. → Task 5 tests.

## File Structure

- `src/router.ts` — route path; passes `decision.model` into the existing `board.started()` call (one line).
- `src/board.ts` — sole owner of interval transitions; `started()` gains `model?: ModelRef` in opts and forwards it on the open emit; never interprets or stores it.
- `src/history.ts` — the only SQLite module: hook type gains `model?: ModelRef` on the open event; `busyModel()` validates/formats at the boundary; `Queued.busyOpen` carries `model: string | null`; `SCHEMA` busy gains `model TEXT`; `writeItem` persists it; `open()` gains `ensureModelColumn()` (additive v1 migration).
- `scripts/consumption-history.ts` — read-only audit reader: `--by-model` flag (busy-only), `busyView` grouping + `NULL AS model` projection for un-migrated files, usage text.
- Tests: `test/router.test.ts`, `test/board.test.ts`, `test/history.test.ts`, `test/consumption-history.test.ts`.
- Docs: the spec (revision 4, Task 1), `docs/superpowers/plans/2026-12-21-capacity-scaling.md` (supersession note, Task 6), `README.md`, `test/live/README.md` (Task 6).

---

### Task 1: Revision-4 spec amendment + plan record

**Files:**
- Modify: `docs/superpowers/specs/2026-12-21-capacity-scaling-design.md`
- Create (already on disk from planning): `docs/superpowers/plans/2026-12-21-history-model-attribution.md`

**Interfaces:**
- Consumes: nothing (docs).
- Produces: the binding revision-4 text that Tasks 2–6 implement against; the revised boundary sentence quoted in every later doc touch.

- [ ] **Step 1: Create the branch**

```bash
git checkout -b feat/history-model-attribution   # from fix/history-hardening HEAD (487fc54)
```

- [ ] **Step 2: Amend the spec inline, at exactly these places**

1. **Status header (line 3) + revision list:** add revision 4 — architect design, 2026-12-21, owner-directed amendment: routed-model attribution on busy intervals. Owner ruling verbatim: **"We should collect the model routed though. That's enough."** Revision 4 supersedes revision 3's model exclusion, including the §1.3 "no model ids" prohibition.
2. **New section "Revision 4 amendment: the routed model on busy intervals"** (after the revision-3 amendment section, mirroring its structure): the verbatim ruling; changes 1–8 — (1) `busy.model` nullable column, `formatModel` form, no index; (2) capture at `board.started` from `decision.model`, forwarded on the open emit, validated+formatted in the recorder; (3) allowlist rules (provider equality + cloud gate, id pattern, variant pattern, OpenRouter-only second segment, `tier/*` rejected, `[1m]` allowed, ≤160 chars, session-shaped/credential-shaped rejected → NULL, row kept, nothing logged); (4) open-time attribution — selected-at-open, not proof of inference (`started` precedes `switchModel`; a failed switch closes `failed`); same-provider re-start does not re-emit; moves carry the new model; cloud-only; (5) additive v1 migration — no version bump, `PRAGMA table_info` check, `BEGIN IMMEDIATE` + recheck + `ALTER` + `COMMIT`, transient locks ride the existing open retry, handle unpublished until initialized, reader projects `NULL AS model` on un-extended files and never migrates; (6) calibration inputs exclude the model exactly as they exclude session ids; (7) reader `--busy --by-model` opt-in, NULL its own bucket, limitations stated (hours by selected model ≠ consumption per model; tiers sharing a model indistinguishable); (8) live check becomes column-aware (the blanket dump-grep false-positives on `PRIMARY KEY`/`plan_key`).
3. **§1.2:** the `onBusy` open event signature gains `model?: ModelRef`.
4. **§1.3 Allowlist:** replace "Nothing else: no model ids, detail text, message content, tokens, URLs or emails." with the revised boundary sentence:

   > The local consumption DB may store validated OpenCode session IDs only in `busy.session_id` and validated routed cloud model references, including optional variants, only in `busy.model` at interval open; both are nullable, and no tier names, free-text detail, message content, credentials, URLs or emails are collected. Retention remains 90 days, mode 0600.

   Keep the session-id pattern rules; add the model rules from change (3) above.
5. **§1.4:** open-time attribution semantics from change (4), including the cloud-only scope and the failed-switch note.
6. **§1.6:** state explicitly that `calibrate` inputs exclude `model` alongside session ids (provider, role, start, end only).
7. **§1.7:** add the additive v1 migration contract from change (5); revise the busy-row size estimate (a `formatModel` string, ≤160 chars, mostly NULL).
8. **§1.9:** reader behavior from change (7) + legacy-v1 compatibility from change (5).
9. **Part 3 test lists:** replace the "it contains no model ids…" assertion line with model-confinement assertions (model values appear only in `busy.model`; rejected values appear nowhere, including logs); add the migration, attribution, and `--by-model` cases from Tasks 2–5.
10. **N1 (line ~525):** replace "There are no models and no content in this DB" with the revised boundary sentence's model clause; keep "no content".
11. **Next steps 7–8:** update the reader description (`--by-model`) and the live-check description (column-aware model confinement; model-hours verification via `--busy --by-model`).

- [ ] **Step 3: Verify no stale boundary language remains**

Run: `grep -n "no model ids\|no models and no content\|There are no models" docs/superpowers/specs/2026-12-21-capacity-scaling-design.md`
Expected: no matches outside the revision-3 amendment section's historical text (which stays as history) and the superseded-by notes.

- [ ] **Step 4: Commit**

```bash
git add docs/superpowers/specs/2026-12-21-capacity-scaling-design.md docs/superpowers/plans/2026-12-21-history-model-attribution.md
git commit -m "docs: revision 4 — routed-model attribution on busy intervals"
```

---

### Task 2: Capture — board forwards the routed model; router passes the decision

**Files:**
- Modify: `src/board.ts:194–209` (`started` + the open emit)
- Modify: `src/router.ts:210` (the `started` call)
- Modify: `src/history.ts:22` (the `HistoryHooks.onBusy` open-event type only — no behavior)
- Test: `test/board.test.ts`, `test/router.test.ts`

**Interfaces:**
- Consumes: `ModelRef` from `src/types.ts` (`{ providerID: string; id: string; variant?: string }`).
- Produces:
  - `LimitBoard.started(sessionID: string, providerID: string, opts?: { subagent?: boolean; model?: ModelRef }): void`
  - `HistoryHooks["onBusy"]` open event: `{ kind: "open"; id: string; sessionID: string; providerID: string; role: "subagent" | "primary"; atMs: number; model?: ModelRef }`
  - `router.ts` passes `model: decision.model` at the `started` call.
  - Later tasks rely on: the open emit carrying `model` (Task 3 validates it), and `calls.startedModels` in the router test fake.

- [ ] **Step 1: Write the failing board tests** (`test/board.test.ts`, using the existing `LimitBoard` construction with a hooks stub that captures `onBusy` events)

- `test("started forwards the routed model on the open emit")` — `started("ses_m1", "openai", { subagent: true, model: { providerID: "openai", id: "gpt-6.3-astra", variant: "medium" } })` → the captured open event's `model` deep-equals that ref.
- `test("a same-provider re-start does not re-emit; the opening model stands")` — `started` twice on the same provider with different `model` variants → exactly one open emit, carrying the FIRST model.
- `test("a provider move opens with the new model")` — `started("ses_m2", "claude-agent", { model: claudeRef })` then `started("ses_m2", "openai", { model: openaiRef })` → a `moved` close, then an open whose `model` deep-equals `openaiRef`.
- `test("started without a model emits no model field")` — opts `{}` → open event `model` is `undefined` (existing emits unchanged).

- [ ] **Step 2: Run to verify they fail**

Run: `bun test test/board.test.ts`
Expected: FAIL — `model` missing from the open event / opts type.

- [ ] **Step 3: Write the failing router tests** (`test/router.test.ts`)

- Extend the fake board's recording (in `setup()`): add `startedModels: [] as (ModelRef | undefined)[]` to `calls`, and push `opts?.model` inside the fake `started`.
- `test("the route passes the chosen model, not the session's")` — route a session whose initial model differs from the decision → `calls.startedModels.at(-1)` deep-equals the decision's `ModelRef` (from `choose`), not the initial.
- `test("no routed model is ever a tier synthetic")` — for every entry in `calls.startedModels`: `providerID !== "tier"` and `!id.startsWith("tier/")`.

- [ ] **Step 4: Run to verify they fail**

Run: `bun test test/router.test.ts`
Expected: FAIL — `startedModels` entries `undefined` (router does not pass a model yet).

- [ ] **Step 5: Implement**

- `src/board.ts`: `started(sessionID, providerID, opts?: { subagent?: boolean; model?: ModelRef })`; the open emit gains `model: opts?.model`. The board does not store, compare, or interpret the model (it is not added to `Counted`). Import `type ModelRef`.
- `src/router.ts:210`: `deps.board.started(sessionID, decision.model.providerID, { subagent: session.parentID !== undefined, model: decision.model })`.
- `src/history.ts`: the `HistoryHooks.onBusy` open-event variant gains `model?: ModelRef` (type-only; `import type { ModelRef }` alongside the existing `./types.ts` import). No behavior change.

- [ ] **Step 6: Run tests, full suite, tsc**

Run: `bun test && bunx tsc --noEmit`
Expected: PASS (673 baseline + 6 new), tsc clean.

- [ ] **Step 7: Commit**

```bash
git add src/board.ts src/router.ts src/history.ts test/board.test.ts test/router.test.ts
git commit -m "feat: forward the routed model on the busy-open emit"
```

---

### Task 3: Recorder — validate, format, persist `busy.model`

**Files:**
- Modify: `src/history.ts` — hook handler (~:386), `Queued` busyOpen (~:53), `writeItem` busyOpen case (~:186), `SCHEMA` busy line (~:61), constants area (~:30), private `busyModel()`
- Test: `test/history.test.ts`

**Interfaces:**
- Consumes: Task 2's open-event `model?: ModelRef`; `formatModel` and `isCloud` (already imported or importable from `src/types.ts`); `SESSION_ID_PATTERN` (already in this file).
- Produces:
  - `busyModel(model: ModelRef | undefined, providerID: string): string | null` — private; returns the `formatModel` string or `null`.
  - `Queued` busyOpen: `{ kind: "busyOpen"; id: string; sessionId: string | null; provider: string; role: "subagent" | "primary"; atMs: number; model: string | null }`.
  - Fresh-schema `busy` table ends with `…, end_reason TEXT, model TEXT)`.
  - The `writeItem` busyOpen INSERT persists the model column (explicit column list).
  - Later tasks rely on: the column existing on fresh DBs (Task 4 migrates old ones); the reader projecting it (Task 5).

**Validation rules (exact — reject → NULL, row kept, never logged, never truncated or coerced):**
- `model === undefined` → NULL.
- `model.providerID !== providerID` → NULL (the interval's provider already passed the `isCloud` gate before enqueue; equality carries the cloud gate to the model).
- Component types checked before formatting: `providerID`, `id` strings; `variant` string or undefined.
- `id`: must match `^[A-Za-z0-9][A-Za-z0-9._-]{0,95}(?:\[1m\])?$` (single segment), or the two-segment form `^[A-Za-z0-9][A-Za-z0-9._-]{0,95}/[A-Za-z0-9][A-Za-z0-9._-]{0,95}(?:\[1m\])?$` **only when `providerID === "openrouter"`**; any segment equal to `tier`, or the id starting with `tier/`, is rejected.
- `variant`: undefined, or `^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$`.
- Any component (id segments, variant) matching `SESSION_ID_PATTERN` → reject; any matching `/^sk-/` → reject (credential-shaped).
- The formatted result must be ≤160 characters.

- [ ] **Step 1: Write the failing tests** (`test/history.test.ts` — behavioral, through `onBusy` open + `flushSync` + `rowsOf(p, "busy")`; the `mk`/`cloudState` helpers and `logs` option pattern already exist in the file)

- `test("stores the formatted routed model for valid cloud refs")` — table-driven opens on matching cloud intervals, asserting the stored string:
  - `{providerID: "openai", id: "gpt-6.3-astra", variant: "medium"}` → `"openai/gpt-6.3-astra#medium"`
  - `{providerID: "openai", id: "gpt-6.3-astra"}` → `"openai/gpt-6.3-astra"`
  - `{providerID: "claude-agent", id: "claude-fable-5-2[1m]", variant: "medium"}` → `"claude-agent/claude-fable-5-2[1m]#medium"`
  - `{providerID: "openrouter", id: "openai/gpt-6.3-astra", variant: "high"}` → `"openrouter/openai/gpt-6.3-astra#high"`
- `test("stores NULL for refs that are not valid routed cloud models, keeping the row")` — each of these opens a row whose `model` is NULL, `id`/`provider` intact, and the rejected value appears in NO log line:
  - provider mismatch: interval `openai`, model `{providerID: "claude-agent", id: "x"}`
  - tier provider: `{providerID: "tier", id: "mid"}` on an `openai` interval
  - tier-namespace id: `{providerID: "openai", id: "tier/gpt"}`; two-segment id on non-openrouter: `{providerID: "claude-agent", id: "a/b"}`
  - malformed: `{providerID: "openai", id: "gpt#x"}`, `{providerID: "openai", id: " gpt"}`, `{providerID: "openai", id: "http://x"}`, `{providerID: "openai", id: "u@x"}`
  - credential-shaped: `{providerID: "openai", id: "sk-ant-abc123456"}`; `{providerID: "openai", id: "gpt", variant: "sk-live"}`
  - session-shaped: `{providerID: "openai", id: "ses_abcdefgh12345"}` (would otherwise pass the id pattern)
  - overlength: id segment of 97 chars; variant of 33 chars; formatted total >160
  - wrong types: `{providerID: "openai", id: 42 as unknown as string}`
- `test("an absent model stores NULL and keeps the row")` — existing open-event shape (no `model`) → row with `model` NULL (pins the optional-field path).
- `test("a rejected model value never reaches the logs")` — run the mismatch/credential-shaped opens with the `logs` recorder; assert no log line contains the rejected id or variant string.
- `test("routed model refs never appear outside busy.model")` — the architect's confinement test (the existing dump test at `test/history.test.ts:103–128` does NOT prohibit models — keep it unchanged). After a mixed workload — valid opens on `openai` (`gpt-6.3-astra#medium`) and `claude-agent` (`claude-fable-5-2[1m]#medium`), one rejected open with a distinctive session-shaped id (`ses_marker123456`), a reading with a scoped window, and an event — assert: `JSON.stringify` of every `readings`/`events`/`calibrations` row and of the busy columns `id`, `instance`, `session_id`, `end_reason` contains neither `"gpt-6.3-astra"`, nor `"claude-fable"`, nor `"marker123456"`; the formatted refs appear only in `busy.model`.

- [ ] **Step 2: Run to verify they fail**

Run: `bun test test/history.test.ts`
Expected: FAIL — no `model` column in the fresh schema / NULL everywhere.

- [ ] **Step 3: Implement in `src/history.ts`**

- Add `MODEL_ID_PATTERN`, `MODEL_ID_OPENROUTER_PATTERN` (or one pattern + segment logic), `MODEL_VARIANT_PATTERN`, `MODEL_MAX_LEN = 160`, `MODEL_SEGMENT_MAX = 96`, `MODEL_VARIANT_MAX = 32` beside the existing pattern constants; import `formatModel`, `type ModelRef` from `./types.ts`.
- `busyModel(model, providerID)` per the rules above: undefined/type checks → equality check → id pattern (+ openrouter-only second segment + tier rejection) → variant pattern → session-shaped/`sk-` component rejection → format → length cap → string or null. No logging inside.
- `Queued` busyOpen gains `model: string | null`; the open handler enqueues `model: busyModel(e.model, e.providerID)` (alongside the existing session-id validation line).
- `SCHEMA` busy line ends `…, end_reason TEXT, model TEXT)`.
- `writeItem` busyOpen: `INSERT INTO busy(id, session_id, instance, provider, role, start_ms, end_ms, end_reason, model) VALUES(?,?,?,?,?,?,NULL,NULL,?)`.

- [ ] **Step 4: Run tests, full suite, tsc**

Run: `bun test && bunx tsc --noEmit`
Expected: PASS, tsc clean. (Fresh temp DBs only — migration is Task 4.)

- [ ] **Step 5: Commit**

```bash
git add src/history.ts test/history.test.ts
git commit -m "feat: validate and persist the routed model on busy intervals"
```

---

### Task 4: Additive v1 migration in `open()`

**Files:**
- Modify: `src/history.ts` — `open()` (between `d.exec(SCHEMA)` + meta insert and `db = d`); private `ensureModelColumn(d: Database): void`
- Test: `test/history.test.ts`

**Interfaces:**
- Consumes: Task 3's schema/insert; `open()`'s existing `"opened" | "retry" | "failed"` contract and `isBusyErr` classification; `LOCK_TIMEOUT_MS`, `BUSY_RETRY_MS`.
- Produces: any v1 file without `busy.model` gains the column on the first successful writer open, under a write lock, handle unpublished until done; transient locks ride the existing retry path (queue intact); other errors are permanent (`failed`). The `schema_version > 1` rejection stays BEFORE schema changes and migration.

- [ ] **Step 1: Write the failing tests** (`test/history.test.ts`)

Build a pre-model v1 fixture with raw `bun:sqlite`: the current busy DDL WITHOUT the model column (`CREATE TABLE IF NOT EXISTS busy(id TEXT PRIMARY KEY, session_id TEXT, instance TEXT NOT NULL, provider TEXT NOT NULL, role TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER, end_reason TEXT)`), `meta` with `schema_version='1'`, one pre-existing busy row and one reading row.

- `test("migrates a populated pre-model v1 file on first open, keeping existing rows")` — `createHistory` on the fixture → `onBusy` open (with a valid model) + `onReading` → `flushSync` → the pre-existing row is present with `model` NULL; the new row carries the formatted model; the reading is present.
- `test("repeated opens are idempotent")` — close, reopen, flush again → no error, column still there, rows intact, no duplicate ALTER effect.
- `test("old-style inserts without the model column still work after migration")` — after migration, a raw `INSERT INTO busy(id, session_id, instance, provider, role, start_ms, end_ms, end_reason) VALUES(…)` (no model) succeeds and reads back `model` NULL.
- `test("a transient lock during migration retries, not fails")` — blocker `BEGIN IMMEDIATE` on the pre-model fixture → `onBusy` + `flushSync` → nothing written, no "consumption history disabled" log → blocker `ROLLBACK` → `flushSync` → migration completes and the row is written. (The blocker may make the meta insert fail first — that is fine: both are transient under the same `open()` catch; assert only on queue survival + eventual write.)
- Existing `schema_version > 1` rejection test unchanged (version check stays before migration).

- [ ] **Step 2: Run to verify they fail**

Run: `bun test test/history.test.ts`
Expected: FAIL — the v1 fixture's inserts hit "no such column: model" (or rows lack the column).

- [ ] **Step 3: Implement `ensureModelColumn` in `src/history.ts`**

```ts
const ensureModelColumn = (d: Database): void => {
  const has = d.query("SELECT name FROM pragma_table_info('busy') WHERE name='model'").get() != null
  if (has) return
  d.exec("BEGIN IMMEDIATE")
  try {
    // Recheck UNDER the write lock: a racing instance may have migrated between the check and the lock.
    const still = d.query("SELECT name FROM pragma_table_info('busy') WHERE name='model'").get() == null
    if (still) d.exec("ALTER TABLE busy ADD COLUMN model TEXT")
    d.exec("COMMIT")
  } catch (err) {
    try { d.exec("ROLLBACK") } catch { /* a failed BEGIN needs no rollback */ }
    throw err // open()'s catch classifies: BUSY → "retry" (queue intact), anything else → "failed"
  }
}
```

Call it in `open()` after `d.exec(SCHEMA)` + the meta insert, BEFORE `db = d` (handle unpublished until initialized). Fresh DBs: `SCHEMA` already created the column → the check is a no-op. Do NOT bump `schema_version`; keep the `> 1` rejection before this.

- [ ] **Step 4: Run tests, full suite, tsc**

Run: `bun test && bunx tsc --noEmit`
Expected: PASS, tsc clean.

- [ ] **Step 5: Commit**

```bash
git add src/history.ts test/history.test.ts
git commit -m "feat: additive v1 migration for busy.model — lock-serialized, no version bump"
```

---

### Task 5: Reader — `--busy --by-model`, legacy-compatible

**Files:**
- Modify: `scripts/consumption-history.ts` — `Args` (~:48), `parseArgs` (~:63–108), `busyView` (~:175–197), `BusyRec`, usage text (~:332) and header comment (~:5–28)
- Test: `test/consumption-history.test.ts`

**Interfaces:**
- Consumes: Task 3/4's `busy.model` column; the existing `busyView` semantics (UTC start-day grouping, role split, `--provider`/`--since`/`--until` filters, open-interval cap at `min(now, start + maxRunningMs)`); the reader opens `readonly: true`.
- Produces:
  - `Args.byModel?: boolean`; `--by-model` flag; outside `--busy` → parse error `"--by-model applies to --busy only"`.
  - `busyView` rows: unchanged shape when `byModel` is unset; when set, each row gains `model: string | null` and grouping is per provider+day+model (NULL its own bucket).
  - Legacy projection: when `busy` lacks the column (un-migrated v1 file), the SELECT uses `NULL AS model` — the reader NEVER migrates.
  - Rendering: table column `model` (`–` for NULL); `--json` carries `null`/string.

- [ ] **Step 1: Write the failing tests** (`test/consumption-history.test.ts` — the `fixture()` helper with `insertBusy`/`insertReading` exists; add a `model` parameter to `insertBusy` and a pre-model fixture builder for the legacy test)

- `test("--by-model splits intervals by the model selected at open")` — same provider+day, clean 1h intervals: variant A ×2, variant B ×1, NULL ×1 → four rows; `subagentH` per row exact (2, 1, 1).
- `test("the NULL model is its own bucket, rendered – in the table and null in JSON")`.
- `test("by-model hours reconcile with the ordinary --busy totals")` — with clean hour values, per provider+day the summed `subagentH`/`primaryH` and `intervals` across model rows equal the ordinary `--busy` row exactly.
- `test("--by-model outside --busy is an error")` — with `--intervals`, `--calibration`, `--events`, `--landing`, and with no view flag → nonzero exit + the error string.
- `test("filters and the open-interval cap apply to by-model rows")` — `--provider`, `--since`/`--until`, and `--max-running-minutes` with an open interval (counts to the cap, split by its model).
- `test("a pre-migration v1 file renders all-NULL models without migrating it")` — legacy fixture (busy without the column, rows present) → `--by-model` prints one NULL bucket with the right hours; afterwards `pragma_table_info('busy')` still shows NO model column (read-only, reader did not migrate).
- `test("--json includes the model")` — string and null values verbatim.

- [ ] **Step 2: Run to verify they fail**

Run: `bun test test/consumption-history.test.ts`
Expected: FAIL — unknown flag / no model column in rows.

- [ ] **Step 3: Implement in `scripts/consumption-history.ts`**

- `Args` gains `byModel?: boolean`; `parseArgs` accepts `--by-model` (no value) and, after the loop, rejects it when `args.view !== "busy"`.
- `busyView`: `const hasModel = db.query("SELECT name FROM pragma_table_info('busy') WHERE name='model'").get() != null`; SELECT lists `id, provider, role, start_ms, end_ms` plus `hasModel ? "model" : "NULL AS model"`. When `byModel`: group key appends a third `\u0000`-joined part using sentinel `"\u0001"` for NULL model (validated model strings never contain control chars); rows carry `model` (sentinel → `null`). When not: output shape is byte-identical to today (no model part in the key, no model field).
- Rendering: add the `model` column to the `--busy` table only when `byModel` (`–` for null); `--json` carries rows verbatim.
- Usage text + header comment: document `--by-model`, the NULL bucket, the legacy projection, and the limitation verbatim from the spec: hours are by the model selected at interval open — not consumption per model, and two tiers sharing a model are indistinguishable.

- [ ] **Step 4: Run tests, full suite, tsc**

Run: `bun test && bunx tsc --noEmit`
Expected: PASS, tsc clean.

- [ ] **Step 5: Commit**

```bash
git add scripts/consumption-history.ts test/consumption-history.test.ts
git commit -m "feat: reader --busy --by-model — hours by the model selected at open"
```

---

### Task 6: Docs — README, live check, plan supersession

**Files:**
- Modify: `README.md` (~:386–395 busy/allowlist bullets, ~:402–410 reader examples)
- Modify: `test/live/README.md` (~:372–394, live-check steps 2–4)
- Modify: `docs/superpowers/plans/2026-12-21-capacity-scaling.md` (supersession note at the top only)

**Interfaces:**
- Consumes: the revision-4 boundary sentence (Task 1); the reader flags (Task 5); the live migration behavior (Task 4).
- Produces: owner-runnable documentation; the live check's model-confinement queries (verified against a fixture in this task, not just written).

- [ ] **Step 1: README.md**

- Busy-intervals bullet: add "and the **model routed at open** (`busy.model`, allowlist-validated; NULL when absent or invalid)".
- Allowlist bullet: replace "no model ids, no detail text, no tokens or URLs" with the revised boundary sentence (session ids in `busy.session_id`, routed cloud model refs in `busy.model`, both nullable; no tier names, free text, content, credentials, URLs or emails).
- Reader example block: add `bun scripts/consumption-history.ts --busy --by-model   # hours by the model selected at open`.

- [ ] **Step 2: test/live/README.md — replace step 2, strengthen 3–4**

The blanket `.dump | grep` goes: it false-positives on `PRIMARY KEY` and `plan_key` schema text. Replace with column-aware queries (pin the exact SQL in the doc):

1. **Model confinement:** `SELECT provider, model FROM busy WHERE model IS NOT NULL ORDER BY start_ms DESC LIMIT 5;` — well-formed `provider/id[#variant]` refs; NULL is legitimate for historical and invalid-ref rows. `SELECT count(*) FROM busy WHERE model IS NOT NULL AND (model NOT GLOB '*/*' OR model LIKE 'tier/%' OR model LIKE '%@%' OR model LIKE '%http%' OR model LIKE 'sk-%' OR length(model) > 160);` — expect 0.
2. **No model refs elsewhere:** `SELECT count(*) FROM calibrations WHERE window NOT IN ('weekly','5-hour');` — 0; `SELECT count(*) FROM events WHERE kind NOT IN ('mark_set','mark_expired','mark_cleared','quota_error','contradiction_set','recovery_verified');` — 0; `SELECT count(*) FROM busy WHERE instance LIKE '%gpt%' OR instance LIKE '%claude-%' OR instance LIKE '%opus%' OR end_reason LIKE '%gpt%';` — 0. (Provider ids and `<slug> cap` window names are legitimate — exclude them from any fragment grep, as the old step noted.)
3. **Session confinement (keep + strengthen):** existing `ses_`-only-in-`busy.session_id` check plus `SELECT count(*) FROM busy WHERE session_id IS NOT NULL AND session_id NOT GLOB 'ses_*';` — 0.
4. **Model hours (new, into step 4):** after a few cloud turns, `bun scripts/consumption-history.ts --busy --by-model` shows non-NULL models with plausible hours.

- [ ] **Step 3: Supersession note on the old plan**

At the top of `docs/superpowers/plans/2026-12-21-capacity-scaling.md`: a short note — revision 4 (2026-12-21) supersedes the old model-exclusion rule in this historical execution record; see `2026-12-21-capacity-scaling-design.md` (revision 4) and `2026-12-21-history-model-attribution.md`. Do NOT rewrite the historical plan body.

- [ ] **Step 4: Verify the new live-check queries actually run**

Build a temp fixture DB (migrated schema, a model row, a legacy-shaped row) with `bun -e`, run every query from Step 2 against it, and confirm the expected results (confined models, zero elsewhere, counts match). Run the README's reader commands verbatim against the fixture.

- [ ] **Step 5: Full suite, tsc, commit**

Run: `bun test && bunx tsc --noEmit`
Expected: PASS, tsc clean.

```bash
git add README.md test/live/README.md docs/superpowers/plans/2026-12-21-capacity-scaling.md
git commit -m "docs: revision 4 — routed-model docs and column-aware live check"
```

---

## After the build (owner's call, not this plan's)

- Whole-branch review (qa/qa-deep) before merge, as with the capacity build.
- Deploy ritual when the owner says so: merge → tag → push → move the pin → hot reload. The migration runs lazily on the first writer open after deploy; the revised live check verifies it.
- Outstanding from the hardening round: whether `fix/history-hardening` ships stacked with this branch (one hot-reload cycle) or independently; and the stale `writeAll` comment fix ("ONE retry" → continuous retry), still awaiting owner consent — NOT part of this plan.