# Capacity scaling from measured burn, with the consumption DB as the calibration store: design

**Status.** Architect design, 2026-12-21, revision 4. **Revision 2 was owner-signed-off 2026-12-21** ("Go ahead"; N1 yes, O1–O4 and Q2/Q3 at their stated defaults). Revision 3 is a targeted, owner-directed amendment: session ids on busy intervals (see "Revision 3 amendment" below). Revision 4 is a targeted, owner-directed amendment: the routed model on busy intervals (see "Revision 4 amendment" below). Build plans: `docs/superpowers/plans/2026-12-21-capacity-scaling.md` (revision 3, executed) and `docs/superpowers/plans/2026-12-21-history-model-attribution.md` (revision 4).

- Revision 1 measured burn with an in-process estimator and a `burn-state.json` sidecar.
- The owner then answered O5: **"B. Redesign the old DB spec to serve our slot calibration needs."**
- Revision 2 makes the consumption DB the single store for calibration data and the source of Q and Q5. It **folds in and supersedes** `2026-12-17-consumption-db-design.md` and its unexecuted plan.
- Revision 3 records the OpenCode session id on every busy interval, so intervals can later be joined to OpenCode's own session data.
- Revision 4 records the model the router routed on every busy interval (`busy.model`), so the audit can see hours per model — the model mix behind Q/Q5 stops being invisible. Owner ruling 2026-12-21: "We should collect the model routed though. That's enough." Collection and audit visibility only; calibration is unchanged.

**Amended 2026-12-24 by `2026-12-24-off-hours-design.md`** (binding where the two differ): with `offHours` set, every span in §2 is active time. Claude's reserve releases in the last 3 **active** hours before the last usable instant, not the last 3 wall-clock hours before the reset, and the weekly line lands there. `busy.end_reason` gains `reboot`, `meta` gains `boot_id`, and calibration skips the segment a reboot cut.

## Revision 3 amendment: session ids on busy intervals (its model-exclusion boundary is superseded by revision 4)

**Owner (verbatim):** "Although lets add session ids for better attribution later on." N1 is answered yes, with session ids. Nothing is built yet, so this is a schema-v1 decision, not a migration.

**Changes, each applied inline in the sections named:**

1. **`busy.session_id`** (§1.3): a new column with an index `busy_sid (session_id)` for the later join against `opencode.db`.
   - The random 16-hex `busy.id` **stays the primary key**: one session has several intervals (one per turn, plus provider moves).
   - The value is the router's `sessionID` as given (opaque `ses_…`). It is validated against an id pattern; a non-matching value is stored as NULL, and the interval itself is still recorded so busy time is never lost.
2. **`events` stay provider-level** (no session id). Every event kind is a provider-state transition (mark, contradiction, recovery). The one session-caused kind, `quota_error`, comes from the retry hook, whose `RetryEvent` (`router.ts:28`) carries no session id, so adding it would need new plumbing. The failing session is already recoverable from `opencode.db` (the errored assistant message) by provider and time. YAGNI.
3. **Allowlist** (§1.3): OpenCode session ids become an allowed field, in `busy.session_id` only.
4. **Hook interface** (§1.2): `onBusy` `open` carries `sessionID`.
   - The board already keys its counted sessions by session id, so no new plumbing is needed.
   - `history` deps are unchanged.
   - **`burn.calibrate` does not receive session ids.** Its busy input is `{ provider, role, start_ms, end_ms }` only, and the Q/Q5 math is unchanged.
5. **Reader** (§1.9): `--busy` stays the per-day aggregate. A new `--intervals` lists raw interval rows including `session_id` (table or `--json`) as the join-ready export. A `--session <id>` filter is **not** added: YAGNI until the attribution tool that consumes the join is designed. Filtering the JSON covers ad-hoc use.
6. **Live check** (Next steps, step 8): the `ses_` grep is replaced. `ses_` is now expected, and only in `busy.session_id`. The grep for tokens, URLs, emails and model ids still finds nothing.
7. **Retention and size** (§1.7): unchanged. About 30 bytes per busy row plus its index; `busy` stays under about 1 MB over 90 days.
8. **Tests** (Part 3): `history`, `board` and reader tests gain session-id assertions.

**Not changed:** the runtime path (c), the calibration math, the slot model, the boundaries, and everything else signed off in revision 2.

## Revision 4 amendment: the routed model on busy intervals

**Owner (verbatim):** "We should collect the model routed though. That's enough." — collection and audit visibility only: no per-model or per-tier calibration, no weighting changes, no UPDATE-on-restart. The architect gate (2026-12-21) approved the design within the boundaries below. Revision 4 supersedes revision 3's model exclusion (§1.3's "no model ids" prohibition).

**Changes, each applied inline in the sections named:**

1. **`busy.model`** (§1.3): a new nullable column holding the `formatModel` form (`provider/id[#variant]`) of the model `choose()` routed at interval open. No index, no separate model/variant columns; `busy.provider` stays the aggregation key.
2. **Capture** (§1.2, §1.4): `board.started` gains `model?: ModelRef` in its opts; the router passes `decision.model` — the decision the route already holds, never the incoming session model. The board forwards it on the open emit and never interprets it. `history.ts` validates and formats it at the hook boundary; the queue retains no reference to the original object.
3. **Allowlist** (§1.3): provider equality with the interval's provider (the cloud gate carries over); the id pattern with the two-segment form allowed only for `openrouter` and no `tier` segment; the variant pattern; `[1m]` allowed; ≤160 formatted characters; session-id-shaped and credential-shaped components rejected. Invalid or absent → NULL, the row is kept, nothing is logged.
4. **Attribution** (§1.4): at open time. A same-provider re-start does not re-emit — the interval keeps its opening model. A move opens a fresh interval with the new model. This records the model **selected**, not proof of successful inference: `started` precedes `switchModel`, and a failed switch closes the interval `failed` with the row intact.
5. **Migration** (§1.7): additive v1 — no `schema_version` bump. On the first writer open of a file whose `busy` lacks the column: `PRAGMA table_info` check, `BEGIN IMMEDIATE`, recheck under the write lock, `ALTER TABLE busy ADD COLUMN model TEXT`, commit. Transient locks ride the existing busy retry; the handle stays unpublished until initialization succeeds. The read-only reader projects `NULL AS model` on un-extended files and never migrates.
6. **Calibration** (§1.6): `model` is excluded from `calibrate`'s inputs exactly as session ids are — provider, role, start, end only. Q/Q5 stay per-provider aggregates over all models.
7. **Reader** (§1.9): `--busy --by-model`, an opt-in grouping; NULL is its own bucket. The limitation is stated: hours by the model selected at open — not consumption per model; two tiers sharing a model are indistinguishable.
8. **Live check** (Next steps 8): column-aware queries replace the blanket dump-grep, which false-positives on `PRIMARY KEY` and `plan_key` schema text.

**Supersedes, once built:**
- From `2026-12-21-burst-pacing-design.md` Part A (built at `ca52ffe`):
  - §A2–§A3: the weekly landing *demand* used as the slot count;
  - `ROOM_PER_SLOT`;
  - `WEEKLY_HORIZON_H`;
  - the seeded-only Q.
- The whole of `2026-12-17-consumption-db-design.md`, and the plan `2026-12-17-consumption-db.md`.

**Keeps:**
- Part A §A4 (Claude L = 80 — **time-dependent since 2026-12-21**: it releases to 100% in the weekly window's last 3 hours, owner ruling, landed in Part A at `1f04dd2`), §A5 (the final-day band taper, the line the allowance aims at) and §A6 (the guards).
- The floor of 1, the cap of 15, `cloudSlotsTotal`, the PACE text format.
- `choose()` as the only routing authority.

## Owner direction (verbatim)

- "Bigger subscription → more parallel cloud slots, adapting from measured burn." (confirmed "Y")
- "B. Redesign the old DB spec to serve our slot calibration needs." (O5)
- "Although lets add session ids for better attribution later on." (N1, revision 3)
- "We should collect the model routed though. That's enough." (revision 4 — `busy.model` attribution; collection and audit visibility only, no per-model calibration.)
- "Regarding the percent: let's flip it. 100% is the default target.. For claude we reserve some headroom." (the 5-hour cap flip — implemented in `policy.ts` at `53e9ea2` **before this build**: every provider defaults to 100%; claude-agent is the one reserved provider at 80%. Weekly landing unchanged: L is 100 by default, 80 for claude; Q2 stays open at its default — the reserve stands.)
- "Although even with Claude I'll allow exhausting the consumption to 100% within the last 3 hours. But we should not aim towards this before that frame." (the **reserve release** — Q2 answered; implemented in Part A at `1f04dd2` **before this build**: `landingLimitFor` releases a capped L to 100 once the last 3 hours of the weekly window begin, gated on the hours left NOW, so nothing aims at the released limit before the frame. The 5-hour cap keeps its own 15-minute release; tier ceilings are untouched — the release is a pacing-level signal.)
- Still standing: "Don't burst more than the window can cover. At least not to an extreme." and "Try to exhaust the limit just on time or +-30m" (both windows).
- From 2026-12-17: "Let's include everything."

## Why one spec, not two

The consumption DB's purpose changes from "an audit trail that might feed pacing later" to "the calibration store pacing depends on". Its schema, the estimator that reads it and the slot model that consumes the estimate are one design, and they must be signed off and built together.

Keeping two specs would split one source of truth across two documents that can drift. So the 2026-12-17 spec is superseded and folded in here as Part 1. Its owner-agreed substance carries over unchanged where it still applies:
- local SQLite under `~/.local/share/opencode-tier-router/`, via `bun:sqlite`;
- readings recorded with `read_at_ms`;
- events from real transitions;
- allowlisted fields only, mode 0600;
- inert while cloud is off;
- failures never affect routing;
- 90-day retention;
- the reader script.

That spec stays in the repository as history, under a superseded banner.

## Findings that shape this design

1. **The consumption DB was never built.** No usage history exists, so nothing can be calibrated after the fact. Calibration starts when this ships.
2. **The router already observes both inputs.**
   - The board sees every usage reading per window.
   - The board counts every routed session per provider, cloud included: `started` at `router.ts:210`, `finished` at `router.ts:227/261`, and expiry after `maxRunningMinutes`.
   - The router knows whether a session is a subagent (`session.parentID`).
3. **More than one OpenCode instance can share one account.** Each plugin generation (or another OpenCode instance on this machine) has its own board and sees only its own sessions, while the usage % moves with all of them.
   - In-memory calibration per instance would credit one instance's busy time with everyone's burn, which biases Q upward.
   - A shared DB holding every instance's busy intervals is correct across instances by construction.
4. **Isolated live-test instances must not pollute calibration.** `scripts/isolated.sh` already overrides `codexHome` per instance. The DB path needs the same override, or fake readings would be recorded as real data.
5. **The providers expose plan identity and resolution.**
   - ChatGPT's usage body carries `plan_type`.
   - Claude carries `utilization_precise` / `percent_precise` (one decimal).
   - Claude Code's credentials file (`~/.claude/.credentials.json`) may carry `subscriptionType` / `rateLimitTier`; to be verified.

## The tension and its resolution (unchanged from revision 1)

**Part A's view:** slots = demand, "burn exactly what lands the budget at the reset". That pins concurrency to a 24/7 trickle (~1 mid-week whatever the plan).

**The owner's view:** slots = capacity, "as many as the plan can carry". On its own, that blasts early.

**Resolution:**

```
slots = clamp( min( C5 , A_W ), 1, 15 )        unless gated (conserve → 1, 5h-blocked → 0, …)
```

- **C5:** the 5-hour room spread evenly to its reset, using the measured Q5. It grows with the plan.
- **A_W:** the room up to the weekly conserve line over the next wave, using the measured Q. It grows with the plan mid-week, and shrinks to "the rest ÷ the time left" in the last hour.
- **The conserve mode is the hard gate.**

**Why not pure mode gating** (full capacity until conserve, then 1): a full-capacity wave just under the line overshoots by ≈2–3 weekly points per wave-hour, roughly independent of plan size. On the final day the line rises 0.625 points per hour, so that means running out about 4 hours early.

| | Part A (live) | This design |
|---|---|---|
| Mid-week slots | ~1 whatever the plan | scale with the plan: 1 (small) … 8+ (large) |
| Mid-week spending | tracks the ramp (about 5 points behind with intermittent work) | rides up to the conserve line (up to 5 points ahead): more front-loaded |
| Final approach | demand → "rest ÷ time left" | allowance → "rest ÷ time left" (same mechanism) |
| Landing precision | rests on a seeded Q | rests on a measured Q. Larger plans land more precisely. A 2× mis-measure lands up to ~1 hour early. |
| Before measurement | n/a | conservative seeds; slots ≈ Part A until about 2 subagent-hours of data exist |

"Exhaust at reset ±30m" survives as the target of the final approach. It is best-effort in practice: it needs a measured Q, and cloud work running near the reset.

## Part 1: The calibration store and the estimator

### 1.1 Definitions (unchanged)

- **Q(p):** weekly percentage points per subagent-busy-hour on provider p.
- **Q5(p):** 5-hour percentage points per subagent-busy-hour.
- A **subagent-busy-hour** is one routed subagent session in a running turn for one hour: from the routed prompt to idle, failure, expiry, or a move to another provider.
- Primary sessions are recorded too, but they are not in the denominator. Their burn is overhead that each slot carries.

### 1.2 Runtime path: decision (c), recompute from the DB, cached off the hot path

**Options considered:**

| Option | What it means | Verdict |
|---|---|---|
| (a) Query SQLite on every snapshot | Q and Q5 read at routing time | **Rejected.** `bun:sqlite` is synchronous: a lock wait (another instance writing) would stall the prompt hook. The router must never block routing on I/O. |
| (b) In-memory estimator, checkpointed to the DB | DB = durable copy of the decayed sums | **Rejected.** Two sources of truth (raw rows and checkpoints) that can drift. Per-instance memory misses other instances' busy time (finding 3). Checkpoint and merge rules add complexity. |
| **(c) DB = the observations; calibration = a pure projection, recomputed from the DB off the hot path and cached in memory** | Writers append observations. A recompute runs at first use and after writes (at most every 5 minutes). Snapshots read the cached value. | **Chosen.** One source of truth (raw rows), correct across instances, reproducible from the reader script with the same pure function. Routing only ever reads a cached value. |

**Data flow:**

```
router.ts  ── started(sessionID, provider, {subagent}) / finished ──▶ board.ts ──(onBusy: open/close)──┐
board.ts   ── fresh cloud read (refresh completed) ──(onReading)──────────────────────────────────────┤
board.ts / router.ts ── mark set/expired/cleared, contradiction, quota error ──(onEvent)──────────────┤
                                                                                                     ▼
                                     history.ts (the only SQLite importer): enqueue O(1), never throws
                                     deferred coalesced flush (setImmediate) → one transaction
                                     after a flush, if ≥ 5 min since the last: query → burn.calibrate() → cache
                                                                                                     │
board.snapshot() ── attaches calibration() (cached, synchronous, no I/O) as ProviderState.burn ◀────┘
pacing.ts ── slotsFor reads st.burn (pure)
```

**Purity and dependency-injection boundaries (unchanged in spirit, made exact):**
- `burn.ts` and `pacing.ts` are pure: no I/O, no clock reads (time is passed in).
- `history.ts` is the only module that imports `bun:sqlite` or touches the DB file.
- `index.ts` constructs `history` (path from options, the runtime cloud getter, the clock, `burn.calibrate`) and injects its hooks into the board and the router.
- The board and the router see only the `HistoryHooks` interface:

  ```
  type HistoryHooks = {
    onReading(providerID: string, st: ProviderState, readAtMs: number): void
    onBusy(e: { kind: "open"; id: string; sessionID: string; providerID: string; role: "subagent" | "primary"; atMs: number; model?: ModelRef }
             | { kind: "close"; id: string; atMs: number; reason: BusyEndReason }): void
    onEvent(providerID: string, kind: EventKind, atMs: number): void
    calibration(): Calibration | undefined        // cached; never touches disk
  }
  ```

  Tests inject fakes.

**Never block, never fail routing:**
- Every hook only enqueues; nothing on the routing path touches SQLite.
- The flush runs in a later macrotask, coalesced:
  - `busy_timeout = lockTimeoutMs`, default **50 ms**. The 2026-12-17 spec had 1 s; it is lowered because the flush runs on the event loop.
  - On `SQLITE_BUSY`, the queue is kept and one retry is scheduled after 2 s (a one-shot timer, not periodic).
  - The queue is bounded (10 000 items). When it is full, the oldest *reading* rows are dropped first, with one log line.
- A recompute is a bounded indexed range query (14-day lookback). WAL readers never wait on writers. A recompute slower than 50 ms logs once. A failed recompute keeps the last cached calibration, or the seeds.

### 1.3 What the DB stores: raw observations as the source, plus a calibration log

The router **never reads aggregates back**. Q and Q5 are always recomputed from raw rows, so there is exactly one source of truth.

The `calibrations` table is a write-only log of what the router used and when. It is for audit only: "why did it dispatch 8 at 14:10?"

```
meta(key TEXT PRIMARY KEY, value TEXT)                                   -- schema_version = 1

readings(read_at_ms INTEGER NOT NULL, ts_ms INTEGER NOT NULL,             -- observation time; write time
         provider TEXT NOT NULL, window TEXT NOT NULL,                    -- allowlisted names only: "5-hour" | "weekly" | "session" | "primary" | "secondary" | "<n>-hour" | "<key> cap" (key not session-/credential-shaped) | "overall"; other claude limits[] kinds are dropped (revision 4)
         used_pct REAL, resets_at_ms INTEGER, state TEXT NOT NULL,        -- state ∈ ok|exhausted|unknown
         plan_key TEXT)                                                   -- allowlisted ^[a-z0-9_.-]{1,40}$, not session-/credential-shaped, else NULL
  INDEX readings_pw (provider, window, read_at_ms)

busy(id TEXT PRIMARY KEY,                                                 -- random 16-hex interval id (a session has several intervals)
     session_id TEXT,                                                     -- OpenCode session id (ses_…), pattern-checked; NULL if it fails the pattern
     instance TEXT NOT NULL,                                              -- random 16-hex per plugin generation
     provider TEXT NOT NULL, role TEXT NOT NULL,                          -- role ∈ subagent|primary
     start_ms INTEGER NOT NULL, end_ms INTEGER, end_reason TEXT,          -- end_reason ∈ idle|failed|moved|expired|unload|cloud_off
     model TEXT)                                                          -- the routed cloud model at open (revision 4): formatModel form, pattern-checked; NULL if absent or invalid
  INDEX busy_ps (provider, start_ms)
  INDEX busy_sid (session_id)                                             -- the later join to opencode.db sessions/messages

events(ts_ms INTEGER NOT NULL, provider TEXT NOT NULL, kind TEXT NOT NULL)
  -- kind ∈ mark_set|mark_expired|mark_cleared|quota_error|contradiction_set|recovery_verified
  INDEX events_pt (provider, ts_ms)

calibrations(ts_ms INTEGER NOT NULL, provider TEXT NOT NULL, window TEXT NOT NULL,   -- window ∈ 5-hour|weekly
             pct_per_subagent_h REAL NOT NULL, basis_h REAL NOT NULL, background_pct_h REAL NOT NULL,
             source TEXT NOT NULL)                                        -- source ∈ measured|seed|override
```

**Changes from the 2026-12-17 schema:**
- **New:** `busy` (calibration, with `session_id` for later attribution, revision 3), `calibrations` (audit of derived values), `plan_key` on readings, `meta`.
- **`used_pct`:** carries the precise value.
- **`detail`:** stays removed (Revision 1 there: allowlisted fields only).
- **`events`:** `success` is replaced by `recovery_verified` (written only when a success clears a contradiction) and `contradiction_set` is added. The `http.response` hook fires on every 2xx, and recording each one would be unbounded. The audit-relevant transition is the recovery.

**Allowlist:** timestamps, provider ids, window names, percentages, state enums, reset times, plan keys matching the pattern, fixed enums, random opaque ids, **OpenCode session ids, in `busy.session_id` only** (revision 3), and **routed cloud model references, in `busy.model` only** (revision 4).

- Session ids must match `^ses_[A-Za-z0-9]{1,64}$`. Verify the alphabet against live ids before fixing it; widen only to the observed id alphabet, never to free text.
- Model refs (revision 4) must satisfy: `model.providerID` equals the interval's provider (the cloud gate carries over); the id matches `^[A-Za-z0-9][A-Za-z0-9._-]{0,95}(?:\[1m\])?$`, or the two-segment form `^[A-Za-z0-9][A-Za-z0-9._-]{0,95}/[A-Za-z0-9][A-Za-z0-9._-]{0,95}(?:\[1m\])?$` **only when `providerID === "openrouter"`**; no segment is `tier`; the variant, if present, matches `^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$`; no component is session-id-shaped or credential-shaped (`sk-…`); the formatted value is ≤ 160 characters. Anything else stores NULL — the row is kept, nothing is logged.
- The boundary, revised by revision 4: the local consumption DB may store validated OpenCode session IDs only in `busy.session_id` and validated routed cloud model references, including optional variants, only in `busy.model` at interval open; both are nullable, and no tier names, free-text detail, message content, credentials, URLs or emails are collected. Retention remains 90 days, mode 0600.
- Session ids are opaque and local-only, and already appear in the router's log lines. Their purpose is to make the timeline **joinable** to `opencode.db`, which holds content. This DB itself still holds none. The model ref's purpose: hours per model become visible (the arch-skew in Q/Q5 stops being invisible); it is audit metadata, never a calibration input.

### 1.4 Busy-time recording

- **Router:** `deps.board.started(sessionID, providerID, { subagent: session.parentID !== undefined, model: decision.model })` — the model `choose()` selected, from the decision the route already holds (revision 4).
- **The board owns the intervals.** It already holds the exact transitions. Each counted session (keyed by session id, as today) carries its open interval id.
  - **`started`, not counted yet** → open an interval (`onBusy open` with the session id; role from the flag).
  - **The open carries the routed model (revision 4).** Attribution is at open time: the model selected when the interval opens. A same-provider re-start does not re-emit — the interval keeps its opening model. This records the model **selected**, not proof of successful inference: `started` precedes `switchModel`, and a failed switch closes the interval `failed` with the row intact.
  - **`started`, already counted on the same provider** → the same interval stays open (idempotent, as the count is).
  - **`started` on another provider** → close the old interval as `moved` and open a new one with the same session id, carrying the new model (revision 4).
  - **`finished`** → close as `idle`.
  - **The router's catch path** → close as `failed`.
  - **Expiry** → close as `expired` at `markedAt + maxRunningMs` (the board's own notion of when it stopped counting).
- **Cloud providers only:** `history` ignores intervals on non-cloud providers. Local slot use is not a calibration input, and recording it would cut across the cloud-off gate.
- **Unload:** the plugin's dispose (the cleanup `index.ts` returns) closes this generation's open intervals as `unload`, flushes, and closes the DB.
- **Cloud switched off:** `/router cloud off` closes open cloud intervals as `cloud_off` and flushes, as the last writes before the recorder goes inert.
- **Crash (no dispose):** an interval left open is read as ending at `min(now, start + maxRunningMs)`. This mirrors the live board's expiry. It over-counts by at most 120 minutes per crashed session, and the decay washes it out.
- **No throttling.** Every interval is real busy time; dropping any would bias Q.

### 1.5 Readings recording and throttling

- `onReading` fires only on a **fresh** cloud read: in the board's `refresh` completion for a cloud cell. It never fires for a cached snapshot. This is more exact than the 2026-12-17 "wrap `snapshot`" approach.
- One row per reported window, plus `overall`.
- **Throttle** (per provider and window, unchanged from 2026-12-17 Revision 1): write when `used_pct`, `state`, `resets_at_ms` or `plan_key` changed, or ≥ 5 minutes since the last write.
- **Throttling loses no calibration information.** Consecutive *recorded* rows still telescope: the sum of Δused between rows is exact. Busy time is integrated over whatever interval the recorded rows span.

### 1.6 Calibration (`src/burn.ts`, pure): estimator math unchanged, now evaluated over rows

`calibrate({ readings, busy, now, maxRunningMs, seeds, overrides }) → Calibration`. The busy input is `{ provider, role, start_ms, end_ms }` only. Session ids never reach `burn.ts` and play no part in the math (revision 3); neither does the model (revision 4) — Q/Q5 stay per-provider aggregates over all models. Per cloud provider and window kind (`5-hour`, `weekly`):

1. **Segments.** Recorded readings of that provider and window, ordered by `read_at_ms` across all instances.
   - A consecutive pair forms a segment when both readings belong to the same window instance (`resets_at_ms` within 2 minutes) and Δused ≥ 0. Otherwise the segment is dropped.
   - Integer quantization adds at most about ±1 point per window instance.
2. **Busy per segment.** B = ∫ (count of `subagent` intervals on the provider) dt over the segment, from all instances.
   - An open interval ends at `min(now, start + maxRunningMs)`.
   - Segments with B > 0 are busy segments; B = 0 makes a background segment.
3. **Decay, exactly equivalent to revision 1's incremental λ.**
   - A busy segment's weight = 2^(−(busy-hours of all *later* segments) / HALF_LIFE_BUSY_H).
   - A background segment's weight = 2^(−(now − its end) / HALF_LIFE_BG_H).
4. **Plan change.** Segments that end before the provider's latest `plan_key` change are weighted × `PLAN_CHANGE_KEEP` (0.1).
5. **The same formulas as revision 1:**

   ```
   SU, SB, ST    = weighted sums over busy segments (Δused, B, Δt);  SUbg, STbg over background segments
   b             = STbg ≥ MIN_BG_H ? SUbg / STbg : 0
   net           = max(0.25·SU, SU − b·ST)
   Q_meas        = (net + PRIOR_BUSY_H · Q_seed) / (SB + PRIOR_BUSY_H)
   Q             = override ?? clamp(Q_meas, Q_MIN, Q_MAX)
   ```

6. **Lookback** `CALIBRATION_LOOKBACK_DAYS = 14`. At these half-lives, older data weighs under 3%.
7. **Output per provider and window:** `{ pctPerSubagentH, basisH: SB, backgroundPctH: b, source: "measured" | "seed" | "override" }`. It is attached as `ProviderState.burn` (same shape as revision 1) and appended to `calibrations` when it changes by more than 2% or its source changes.

**Constants (unchanged from revision 1, plus the lookback):**

| Constant | Weekly | 5-hour |
|---|---|---|
| `HALF_LIFE_BUSY_H` | 10 | 4 |
| `PRIOR_BUSY_H` | 2 | 1 |
| `HALF_LIFE_BG_H` | 72 | 72 |
| `MIN_BG_H` | 2 | 2 |
| `Q_MIN` / `Q_MAX` | 0.05 / 50 | 0.2 / 200 |
| Seed | Q = 3 | Q5 = 8 |

`PLAN_CHANGE_KEEP` = 0.1; `CALIBRATION_LOOKBACK_DAYS` = 14; recompute at most every `RECALIBRATE_MS` = 5 min.

**Precedence in `pacing.ts`:** the manual override maps (`WEEKLY_PCT_PER_SLOT_H`, `FIVE_HOUR_PCT_PER_SLOT_H`, empty by default) win over the measured `burn`, which wins over the seed.

### 1.7 Store lifecycle, gating, retention and size

- **Path:** a new option `historyPath`, default `~/.local/share/opencode-tier-router/consumption.sqlite`. It is validated like `codexHome` (not inside `~/.claude` or `~/.codex`). `scripts/isolated.sh` sets it inside the isolated directory, so live tests never write to the real calibration data.
- **Lazy open:** at the first flush or recompute while the runtime cloud switch is on.
  - It creates the directory, creates the file with mode **0600**, sets `PRAGMA journal_mode=WAL`, creates the schema and checks `schema_version`.
  - **Additive v1 migration (revision 4):** a `busy` table without the `model` column gains it on this open — `PRAGMA table_info` check, then `BEGIN IMMEDIATE`, recheck under the write lock, `ALTER TABLE busy ADD COLUMN model TEXT`, commit. No `schema_version` bump (a bump would disable older recorders); transient locks ride the busy retry; the handle stays unpublished until initialization succeeds. Fresh schemas carry the column from the start.
  - Nothing is read or created while cloud is off. A missing file just means seeds.
- **Cloud gate** (2026-12-17 Revision 1, unchanged): every enqueue, the lazy open and every recompute check the *runtime* switch. The only writes allowed after switching off are the `cloud_off` close-out described in §1.4.
- **Retention:** on open, one `DELETE` per table for rows older than **90 days**, for all four observation and log tables. The count is logged only when > 0.
- **Size (estimate):**

  | Table | Rows per day | 90-day total |
  |---|---|---|
  | `readings` | ≤ 3–4 k (throttled) | ~30 MB |
  | `busy` | hundreds | under 1 MB (including `session_id` and its index, about 30 bytes per row; `model` adds a `formatModel` string, ≤ 160 chars, mostly NULL) |
  | `events` | a handful | negligible |
  | `calibrations` | ≤ 12 per provider-window per hour while active | under 1 MB |

- **Failure modes:**

  | Case | Behaviour |
  |---|---|
  | Open fails (path, permissions, disk full, corrupt file) | No-op recorder for this generation, seeds, one log line naming the path. The file is never deleted or rewritten. |
  | Newer `schema_version` | Treated as unreadable: no-op, seeds. |
  | Lock busy | Kept queued; retried — one outstanding timer, re-armed on each failure — until the queue drains (the hardening pass, `487fc54`). |
  | Recompute throws | Keep the last cached calibration. |
  | Clock jump | Negative-Δt segments dropped. |

- **`burn-state.json`:** retired entirely. No cache file. The DB is the only durable store and the in-memory cache is a projection rebuilt from it at start.

### 1.8 Source parsing (unchanged from revision 1)

- **Claude:** prefer `utilization_precise` / `percent_precise`; the integer field is the fallback, and display rounds as today. Read `planKey` from `subscriptionType` / `rateLimitTier` in `~/.claude/.credentials.json` if present. Verify without printing the file. If absent, ship without a Claude plan key.
- **openai:** `planKey` from `plan_type`.
- Both go on `SourceReading.planKey?`.

### 1.9 The reader script (`scripts/consumption-history.ts`): the audit use case

Built on the 2026-12-17 Task 3, extended. It runs read-only and never creates the file.

- **Default:** a per-provider and per-window time table: read time, reading age, used %, reset, state, plan key.
- **`--busy`:** subagent and primary hours per provider per day (aggregate; no session ids).
- **`--busy --by-model`** (revision 4): the same aggregate grouped by the model the interval opened with. NULL is its own bucket (`–` in the table, `null` in JSON). The flag outside `--busy` is an error. Limitation, stated: hours are by the model **selected at open** — not consumption per model, and two tiers sharing a model are indistinguishable.
- **`--intervals`** (revision 3): raw interval rows (start, end, provider, role, end reason, instance, session id), as a table or `--json`. This is the join-ready export for later attribution against `opencode.db`. No `--session` filter (YAGNI until the attribution tool exists).
- **`--events`:** the mark and contradiction story.
- **`--calibration`:** runs the **same** `burn.calibrate` over the DB at a chosen `--at` time, printing Q, Q5, basis, background and source. This reproduces exactly what the router used.
- **`--landing`:** per weekly and 5-hour window instance, when usage first reached ≥ 99% (or the cap) against `resets_at`, and the % at the reset. This answers "did it land at ±30m?" and "why did the budget run dry?".
- **Filters:** `--provider`, `--since/--until`. **Output:** `--json`.
- An empty or missing DB prints one line ("no history yet") and exits 0.
- **Legacy files (revision 4):** an un-migrated v1 file (no `busy.model`) renders `NULL AS model` — the reader projects, it never migrates.

### 1.10 Biases and failure modes of the measurement

| Case | Effect | Bound or mitigation |
|---|---|---|
| Subagent waiting on its own child or a permission prompt | busy over-counted → Q low → over-grant | `Q_MIN`; 5-hour gate and projection; shrinkage |
| Aborted turn, or a crash with an interval left open | ≤ 120 min of over-count per session | the expiry rule; decay |
| Plugin reload mid-turn | the turn is under-counted until its next prompt | conservative (Q high → fewer slots) |
| Heavy outside use of the same accounts | raw Q high → under-grant | background correction; O1 |
| Several OpenCode instances on the account | **handled:** all instances' intervals are in one table | — |
| Model mix shifts | Q drifts | busy-time decay |
| A window resets mid-segment | segment dropped | — |

## Part 2: The capacity-aware slot model (unchanged from revision 1)

### 2.1 5-hour capacity C5 (folds in B1 and B2)

```
used5  = the "5-hour" window's %, or 0 when absent (no active window: it starts fresh at first use)
T5     = clamp(hours to the 5-hour reset, or 5 when absent, LANDING_TOLERANCE_H, 5)
C5     = floor( max(0, fiveHourCapFor(id) − used5) / (Q5 × T5) )
```

C5 spends the 5-hour room evenly up to its reset, which is the 5-hour landing. It replaces `ROOM_PER_SLOT`. The caps — 100% for every provider by default; claude-agent 80% (its headroom reserve; owner flip 2026-12-21, landed at `53e9ea2` before this build) — `fiveHourBuffer` and the last-15-minute release are as designed.

### 2.2 Weekly allowance A_W

```
line(τ)  = min( L(p, hoursLeft(now)), weeklyTargetAt(τ) + band(τ) )  // band = 5 × min(1, hoursLeft(τ)/24); L: claude 80, others 100; a capped L releases to 100 once the last 3 hours begin (gated on the hours left NOW — nothing aims at the released limit before the frame; owner ruling 2026-12-21, landed at 1f04dd2)
h        = clamp(hours to the weekly reset, LANDING_TOLERANCE_H, PACE_WAVE_H)     // 0.5 .. 1
A_W      = floor( max(0, line(now + h) − usedW) / (Q × h) )
```

- **Mid-week, on the curve:** A_W = floor(5.56 / Q).
- **Behind:** C5 binds, so a late deficit is caught up at the plan's 5-hour capacity. This folds in B5.
- **Last hour:** A_W = floor((L − used) / (Q × time left)).

### 2.3 The formula

```
slotsFor(p, id, now, opts):
  not paced                                 → 0
  overflow provider                         → 0       (§A6)
  fiveHourBuffer(st, now, id) blocks         → 0       (B3)
  contradiction                             → 1       (§A6)
  weekly reading expired (resetsAt ≤ now)   → 1       (§A6)
  provider mode = conserve                  → 1       (the gate)
  no weekly window                          → clamp(C5, 1, 15)
  otherwise                                 → clamp(min(C5, A_W), 1, 15)
cloudSlotsTotal = min(15, Σ slots)            (unchanged)
```

### 2.4 The 5-hour projection fix (folds in B4)

- The board keeps, per window, an in-memory baseline reading at least 15 minutes old, exposed as `ProviderState.windowBaselines`. It stays in memory, not in the DB: it is a hot-path projection input, not calibration.
- `fiveHourPace` projects from the same window and the same instance.
- It flags conserve only when exhaustion falls more than 30 minutes before the reset: `used + rate × (T5 − 0.5h) ≥ 100`.

### 2.5 How it scales (hypothetical measured values, for illustration)

| Claude-like plan | Q | Q5 | Mid-week on curve, fresh 5h | 5h at 40%, 2.5h left | Behind by 20 | Ahead (conserve) |
|---|---|---|---|---|---|---|
| small | 5 | 40 | 1 | 1 | 1 | 1 |
| 5× | 1 | 8 | **2** | 2 | 2 | 1 |
| 20× | 0.25 | 2 | **8** | 8 | 8 | 1 |

Part A gives 1 / 1 / 1.

### 2.6 Constants

| Constant | Value | Change vs. the built Part A |
|---|---|---|
| `PACE_WAVE_H` | 1 | new |
| `LANDING_TOLERANCE_H` | 0.5 | kept |
| `DEFAULT_PCT_PER_SLOT_H` (Q seed) | 3 | kept as the seed |
| `DEFAULT_FIVE_HOUR_PCT_PER_SLOT_H` (Q5 seed) | 8 | new |
| `WEEKLY_PCT_PER_SLOT_H`, `FIVE_HOUR_PCT_PER_SLOT_H` | `{}` | manual overrides |
| `CONSERVE_BAND_PCT`, `WEEKLY_LANDING_PCT`, `MAX_SLOTS` | 5, claude 80, 15 | kept |
| `ROOM_PER_SLOT`, `WEEKLY_HORIZON_H` | — | removed |

## Part 3: Tests

**`test/burn.test.ts`:** the pure `calibrate` over row fixtures.
- Synthetic chained readings with known Q and Q5 converge within 10%.
- Rows from two instances interleave correctly, and busy time sums across instances.
- An open interval ends at `min(now, start + maxRunning)`.
- A reset or negative Δ drops the segment.
- Throttled (sparser) rows give the same Q within quantization.
- Background is learned from idle segments and removed.
- Shrinkage: no rows → seed.
- Decay: a step change in Q is followed within about 2 half-lives, and decay-by-rows equals the incremental λ form on the same data.
- A plan-key change weighs older segments 0.1.
- Clamps.
- Overrides win.

**`test/history.test.ts`:** the recorder. Temp paths only, fake clock.
- The schema is created with mode 0600 and WAL; `schema_version` is written; a newer version gives a no-op recorder.
- Allowlisted columns only:
  - a dump contains session ids **only** in `busy.session_id`;
  - routed model refs appear only in `busy.model` (revision 4); rejected values appear in no table and no log line; detail text, tokens and URLs appear nowhere;
  - a bad `plan_key` is stored as NULL;
  - a session id failing the pattern is stored as NULL, with the interval still recorded.
- **Readings:** written only via `onReading`. The throttle: same values within 5 minutes → one row; a change in %, reset or plan → written; 5 minutes later → written.
- **Busy:** open/close rows carrying the session id; a dispose close-out (`unload`); a `cloud_off` close-out; the routed model stored for valid refs, with open-time attribution (a re-start does not re-emit, a move carries the new model), invalid or absent → NULL with the row kept (revision 4).
- **Migration (revision 4):** a populated pre-model v1 file gains the column on first open with existing rows kept; repeated opens are idempotent; old-style inserts without the column still work; a transient lock during migration retries, not fails; `schema_version > 1` is still rejected before any migration.
- **Events:** unthrottled; the fixed kinds only.
- **Cloud gate:** off → no file, no reads; on → resumes.
- **Hooks:** never throw and never touch SQLite synchronously (the queue is drained only by the deferred flush).
- **Failure handling:**
  - **real contention:** a second connection holding the write lock → the flush is kept and retried, with no throw and no stall over `lockTimeoutMs`;
  - an invalid or unwritable path, or a corrupt file → no-op recorder and seeds;
  - a bounded queue drops the oldest readings first.
- **Lifecycle:**
  - retention deletes rows older than 90 days on open;
  - a recompute after a flush respects `RECALIBRATE_MS`;
  - `calibration()` stays synchronous and cached;
  - `calibrations` rows are appended on a change above 2% or a source change.

**`test/board.test.ts` and router tests:**
- The `subagent` flag comes from `parentID`.
- Interval transitions: start, idempotent re-start, move, finish, failure (catch path), expiry at `markedAt + maxRunning`.
- `onBusy open` carries the session id, and a move opens the new interval with the same session id.
- `started` forwards the routed model on the open emit (revision 4); the router passes the decision's model, never a tier synthetic.
- `onReading` fires on fresh cloud reads only, never on cached snapshots.
- `burn` comes from `calibration()`; `windowBaselines` are maintained.
- A throwing hook never breaks `snapshot` or routing.

**Index wiring (fakes):**
- The `historyPath` option and its validation.
- Dispose closes intervals and the DB.
- `/router cloud off` close-out.
- `isolated.sh` sets `historyPath`.

**`test/pacing.test.ts`:** as in revision 1. Expected values at the seeds (Q = 3, Q5 = 8) unless a fixture sets `burn`.
- Changed values:
  - "tight 5-hour" → **0** (B3);
  - on-curve claude (5h 33% @2h, weekly 62% @2d) → **2**;
  - empty provider at week start → **1**.
- Every other value is re-derived by hand in a comment.
- **Plan scaling (the owner's acceptance test):** identical readings with small / 5× / 20× `burn` give **1 / 2 / 8**; an override proves precedence.
- **Invariant grid:**
  - I1: slots ≤ max(1, C5);
  - I2: slots ≤ max(1, floor((L − usedW) / (Q × 0.5)));
  - I4: paced and not blocked → slots ≥ 1;
  - I5: plan monotonicity;
  - I6: conserve → ≤ 1, buffer-blocked → 0.
- **Weekly landing simulations:** Q5 small, so C5 never binds. The four existing cases keep re-derived bounds, plus:
  - large plan (Q = 0.25, start 65): exhausted within [reset − 30m, reset], or not before the reset with used ≥ 98;
  - mis-measured (Q_set 1.5, Q_true 3): exhausted no earlier than reset − 1h.
- **5-hour simulation:** Q5 = 4, cap 80, fresh window; C5 stays 4, ≈76% at reset − 15m, never 80.
- A missed bound is reported back, not loosened.

**`test/consumption-history.test.ts`:**
- Table shape and filters, `--json`, empty or missing file.
- `--calibration` equals `burn.calibrate` on the same rows.
- `--intervals --json` includes `session_id`; `--busy` does not.
- `--by-model` (revision 4): variants split; the NULL bucket; totals reconcile with the ordinary `--busy`; outside `--busy` it is an error; a pre-migration file renders all-NULL without migrating.
- `--landing` on a fixture week.

`wiring.test.ts` stays unchanged (the protocol is untouched).

## Part 4: What changed from revision 1, section by section

| Revision 1 section | Status | Note |
|---|---|---|
| §1.1 definitions | unchanged | |
| §1.2 data sources | **amended** | the DB is the store; the board and router are the writers; multiple instances are covered |
| §1.3 segments | **amended** | formed from DB rows across instances; open intervals capped at `maxRunning` |
| §1.4 estimator formulas and constants | unchanged | evaluated over rows instead of incrementally; mathematically equivalent; 14-day lookback added |
| §1.5 plan change | **amended** | derived from the `plan_key` column instead of an in-memory event |
| §1.6 cadence and persistence (`burn-state.json`) | **superseded** | the DB is the only store; recompute ≤ every 5 min after writes |
| §1.7 flow into `slotsFor` | **amended** | `burn` comes from `history.calibration()`; same shape; same precedence |
| §1.8 biases | **amended** | multi-instance correct; crash, unload and cloud-off interval rules |
| §1.9 source parsing | unchanged | |
| Part 2 slot model (C5, A_W, gates, B3, B4) | unchanged | |
| Part 3 tests | **amended** | estimator tests over rows; new recorder, wiring and reader tests; pacing tests unchanged |
| Boundary constraints | unchanged, made exact | `history.ts` is the only SQLite importer; routing never awaits the DB |

**Part A's built code (`ca52ffe`) never touched persistence.** The DB decision changes nothing built. The only built code that changes is `pacing.ts`'s slot formula and its tests, exactly as revision 1 already planned (Part 2).

## Part 5: Spec and doc updates

Architect (with this revision):
- `2026-12-17-consumption-db-design.md` and `plans/2026-12-17-consumption-db.md`: superseded banners pointing here.
- `2026-12-21-burst-pacing-design.md` and `2026-12-21-capacity-redesign-design.md`: their amendment pointers now say "measured from the consumption DB".

Implementing agent (when the code lands):
- `README.md`: pacing, plus a short "Consumption history" section (what, where, 90 days, allowlist, `historyPath`, the reader script).
- `skills/provider-consumption/SKILL.md`: the `N slots` row.
- `src/pacing.ts` doc comments.
- `test/live/README.md`: the live check.

## Owner questions

O5 is answered: build it, integrated.

**Answered:**
- **N1 — Activity timeline: yes, with session ids** (revision 3). "Although lets add session ids for better attribution later on." The DB records when each routed cloud turn ran (start and end times, provider, subagent or primary) **and its OpenCode session id**, so the timeline can later be joined to `opencode.db`. Revision 4 adds the routed model (`busy.model`, validated, interval-open attribution): there is no message content in this DB; it is kept 90 days locally, mode 0600.

**Open at their defaults, unchanged by this revision:**
- **O1 — outside use of the same accounts.** *[Default: background correction only.]*
- **O2 — learning period near the seeds**, about 2 subagent-hours. The DB makes learning persist across restarts and instances, but does not shorten it. *[Default: learn; reset on plan-key change.]*
- **O3 — mid-week front-loading** up to the conserve line. *[Default: band 5.]*
- **O4 — best-effort landing**, up to about 1 hour early on a 2× mis-measure. *[Default: accept.]*
- **Q2 — answered by owner ruling 2026-12-21:** Claude's reserve releases to 100% in the weekly window's last 3 hours; nothing aims at the released limit before the frame (landed in Part A at `1f04dd2`; carried into the capacity model's `line`). Tier ceilings stay as they are — the release is a pacing-level signal.
- **Carried from Part A:** Q3 (per-provider steering; slots stay advisory).

## Next steps for the implementing agent (after owner sign-off)

Write one plan (superpowers:writing-plans) on `feat/capacity-redesign` with one commit per task and TDD throughout. Run `bun test && bunx tsc --noEmit` green after every task. Do not restart the OpenCode service.

1. **`src/burn.ts`.** The pure `calibrate` over row fixtures: segments, busy integration across instances, decay, background, shrinkage, plan change, clamps, overrides.
2. **`src/history.ts`.** The recorder (`bun:sqlite`):
   - schema v1, 0600, WAL, lazy open, the runtime cloud gate, the allowlist;
   - the readings throttle, busy open/close with `session_id` (pattern-checked, indexed), events, the `calibrations` log; `busy.model` with its boundary validation and the additive v1 migration (revision 4);
   - the queue with its deferred coalesced flush, the 50 ms lock wait with one retry, the bounded queue;
   - 90-day retention, the no-op fallback, `calibration()` with recompute ≤ every 5 min.

   Includes the real-contention test (the 2026-12-17 Task 1, extended).
3. **Board and router emission.**
   - `started(…, { subagent, model })` — the model forwarded on the open emit (revision 4);
   - busy interval transitions, carrying the session id on `open`, including expiry at `markedAt + maxRunning`;
   - `onReading` on fresh cloud reads;
   - `onEvent` at the real transitions, plus `quota_error` from the router;
   - `burn` attached from `calibration()`;
   - `windowBaselines` (B4).

   (The 2026-12-17 Task 2, extended.)
4. **Sources.** Precise %, and `planKey` (openai `plan_type`; the Claude credentials field if present, verified without printing the file).
5. **Wiring** (`index.ts`, `options.ts`, `scripts/isolated.sh`).
   - The `historyPath` option and its validation.
   - Construct `history` with the cloud getter and inject the hooks.
   - Dispose: close intervals, flush, close the DB. `/router cloud off`: the close-out.
   - `isolated.sh` sets `historyPath` inside the isolated directory.
6. **`src/pacing.ts`.** The Part 2 formula, B3, and B4 in `fiveHourPace`. Tests: plan scaling, invariants, landing and 5-hour simulations.
7. **`scripts/consumption-history.ts`.** The reader with `--busy` (+ `--by-model`, revision 4), `--intervals` (revision 3), `--events`, `--calibration`, `--landing` and `--json`. (The 2026-12-17 Task 3, extended.)
8. **Docs and live check** (the 2026-12-17 Task 4, extended).
   - README, skill, and comments.
   - After release, confirm the DB at the default path:
     - mode 0600, growing with activity;
     - column-aware allowlist queries (revision 4 — the blanket dump-grep false-positives on `PRIMARY KEY`/`plan_key`): model refs appear only in `busy.model` and match the allowlist; `readings`, `events`, `calibrations` and the other `busy` columns hold none;
     - `ses_` appears, and only in `busy.session_id` (revision 3);
     - `--busy --by-model` shows non-NULL models with plausible hours after a few cloud turns (revision 4);
     - `--calibration` shows plausible Q and Q5 after a few subagent-hours.
   - Record the first measured values in this spec.

**Boundaries throughout:** `choose()`, the `policy.ts` caps and buffer gate, the PACE text format and `wiring.ts` stay untouched. `burn.ts` and `pacing.ts` stay pure. Only `history.ts` touches SQLite, and nothing on the routing path awaits it.

## First measured values (recorded post-deploy, 2026-12-21)

The live check's "record the first measured values in this spec" — recorded after the v0.10.0 deploy, a few subagent-hours in, and re-read after v0.11.0:

- **claude-agent:** Q5 = 51.5 %/h (5-hour), Q = 6.1 %/h (weekly) — measured. The 5-hour estimate is arch-heavy per the owner's read (the DB carries no model dimension by design; revision 4's `busy.model` is the audit handle for exactly this skew). Decay self-corrects as ordinary work accumulates.
- **openai:** Q5 = 51.7 %/h, Q = 4.5 %/h — measured.
- **First landing verdict:** openai 5-hour "landed ±30m" (100% hit 13 minutes before its reset). The weekly verdicts await the first weekly reset.
- **First production model row (v0.11.0):** `openai/gpt-6.2-sol#low` — the release-verification subagent's interval, migration and attribution proven end-to-end on the live DB.

The column-aware live check in `test/live/README.md` is the procedure.
