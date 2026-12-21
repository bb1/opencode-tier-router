# Consumption history: a local SQLite record of provider readings

> **SUPERSEDED 2026-12-21.** The owner answered O5: "B. Redesign the old DB spec to serve our slot calibration needs." This design is folded into `2026-12-21-capacity-scaling-design.md` Part 1, which is now the only spec for the DB.
> - **Carried over unchanged:** the path, `bun:sqlite`, readings with `read_at_ms`, the throttle, events from real transitions, the allowlist (extended there in revision 3: OpenCode session ids on busy intervals), mode 0600, the runtime cloud gate, failures never affecting routing, 90-day retention, and the reader script.
> - **Changed there:**
>   - the DB becomes the calibration store, with new `busy` intervals, a `calibrations` log, `plan_key` and `meta`;
>   - the lock wait is 50 ms, with a deferred flush that never runs on the routing path;
>   - `success` events become `recovery_verified` / `contradiction_set`;
>   - readings are recorded on fresh reads from the board, not by wrapping `snapshot`;
>   - a `historyPath` option is added.
>
> Do not build from this document. The text below is kept as history.

Status (historical): short design, substance agreed with the owner in conversation 2026-12-17 ("Let's include everything"). Never built (checked 2026-12-21): no recorder in `src/`, no reader script, no `consumption.sqlite` on disk. Motivation: readings are ephemeral today — nothing records when a weekly window crossed 50%, so "why did the budget run dry?" is unanswerable after the fact; pacing projections work from a single previous reading.

## Intent

Persist every provider reading the router takes (state, used %, windows, reset times, marks) into a local SQLite file, so consumption can be analysed over time and pacing can project from real history.

## Design

- File: `~/.local/share/opencode-tier-router/consumption.sqlite`, created on first write. `bun:sqlite` (built into Bun — no dependency).
- Schema:
  - `readings(ts_ms INTEGER, provider TEXT, window TEXT, used_pct REAL, resets_at_ms INTEGER, state TEXT, detail TEXT)` — one row per recorded window reading; `window` is the window name (`5-hour`, `weekly`, …) or `overall` for the provider state row.
  - `events(ts_ms INTEGER, provider TEXT, kind TEXT, detail TEXT)` — `quota_error`, `success`, `mark_set`, `mark_expired`; the contradiction story becomes queryable.
- Writer: the plugin, at the points it already learns things — after each board snapshot (readings) and on the same events the contradiction lifecycle uses (events). Throttled: a reading is written only when the used % changed or ≥ 5 minutes passed since the last write for that provider+window, so snapshot-per-prompt cannot bloat the file. Writes are synchronous-but-tiny; failures are logged and never affect routing.
- `cloud: false` → nothing is written (no readings exist). No secrets: `detail` strings are the existing sanitised ones (URLs/bearer tokens stripped); no tokens, keys or emails.
- Retention: rows older than 90 days are deleted on plugin start (one `DELETE`, logged count).
- Reader: `scripts/consumption-history.ts` — `--provider`, `--since/--until`, table output (per-window usage over time) and `--json`; plus the existing `consumption.ts` gains nothing in this build. Pacing keeps using the snapshot + previous reading for now; real history feeding pacing is a later candidate (the DB makes it possible).

## Non-goals

- No token-level tracking (that is the token-attribution skill's job, against OpenCode's own DB).
- No cross-device data; this machine only.
- No pushing history into model context or tool results beyond what the reader prints on demand.

## Left to the builder

Exact throttle internals; whether `router_status` gains a one-line "history: N rows, oldest …" (proposal: no, keep the tool output stable); index choices (proposal: `(provider, window, ts_ms)`).

## Revision 1 (architect review, 2026-12-17)

- Lifecycle events are emitted from the **actual transitions** via an injected `onEvent` hook on the board (mark set, mark expiry, early clearance) and from the router (quota error; successful inference completion). Prompt admission and idle are **not** success. The wrapper observes readings only.
- Every write and the lazy open are gated on the **runtime** cloud switch (including `/router cloud off` mid-run); while off, no file is created.
- `describeError` does not remove arbitrary keys or emails: persist **allowlisted fields only** (timestamps, provider ids, window names, percentages, state enums, reset times, fixed event kinds) — no free-text detail. File mode 0600.
- SQLite lock waits bounded (default 1 s); open failures and lock contention degrade to a no-op/skip recorder, tested with real contention.
- Rows carry `read_at_ms` so cached observations are distinguishable from fresh ones; a reset-time change counts as a throttle-breaking change.
