/**
 * Consumption history recorder: the ONLY module that touches the SQLite database. The board and
 * the router hand it observations through the HistoryHooks; every hook only enqueues — nothing on
 * the routing path awaits the DB, and failures are logged and never affect routing (spec §1.2).
 *
 * The DB holds raw observations (readings, busy intervals with session ids, lifecycle events) plus
 * a write-only log of the calibrations the router used. Q and Q5 are recomputed from the rows by
 * the pure `calibrate` (src/burn.ts) after a flush — at most every RECALIBRATE_MS — and cached;
 * `calibration()` returns the cache synchronously. Session ids never reach burn.ts (revision 3).
 */
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs"
import { uptime } from "node:os"
import { dirname } from "node:path"
import { Database } from "bun:sqlite"
import { BURN, calibrate, type BusyRow, type Calibration, type Cut, type ReadingRow } from "./burn.ts"
import { formatModel, isCloud, type ModelRef, type ProviderState } from "./types.ts"

export type BusyEndReason = "idle" | "failed" | "moved" | "expired" | "unload" | "cloud_off"
/** What the DB records; "reboot" is written only by the sweep at open, never by a hook. */
export type RecordedEndReason = BusyEndReason | "reboot"
/** The running kernel's identity and when it started. */
export type Boot = { id: string; atMs: number }
export type EventKind = "mark_set" | "mark_expired" | "mark_cleared" | "quota_error" | "contradiction_set" | "recovery_verified"
/** "reboot", at the last observation before it, is written only by the sweep at open, never by a hook. */
export type RecordedEventKind = EventKind | "reboot"

export type HistoryHooks = {
  onReading(providerID: string, st: Omit<ProviderState, "running">, readAtMs: number): void
  onBusy(e: { kind: "open"; id: string; sessionID: string; providerID: string; role: "subagent" | "primary"; atMs: number; model?: ModelRef }
    | { kind: "close"; id: string; atMs: number; reason: BusyEndReason }): void
  onEvent(providerID: string, kind: EventKind, atMs: number): void
  calibration(): Calibration | undefined // cached; never touches disk
}
export type History = HistoryHooks & { flushSync(): void; close(): void }

/** OpenCode session ids (revision 3): allowed in `busy.session_id` only; a non-match stores NULL. */
export const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9]{1,64}$/
const BOOT_ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
export const PLAN_KEY_PATTERN = /^[a-z0-9_.-]{1,40}$/

/** Window names allowed in `readings.window`: the canonical kinds a source may emit ("session" is
 *  a real claude limits[] kind; "primary"/"secondary" are openai's fallback names), openai's
 *  computed "<n>-hour" names, and the scoped "<scope-key> cap" names the claude source derives —
 *  but a scoped key that is session- or credential-shaped never persists (review fix pass).
 *  Everything else is response-provided free text and never persists (DB-layer review, 2026-12-21). */
const CANONICAL_WINDOWS = new Set(["weekly", "5-hour", "session", "overall", "primary", "secondary"])
const SCOPED_WINDOW_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,38} cap$/
const WINDOW_DURATION_PATTERN = /^[0-9]{1,3}-hour$/
const acceptableWindow = (name: string): boolean => {
  if (CANONICAL_WINDOWS.has(name) || WINDOW_DURATION_PATTERN.test(name)) return true
  if (!SCOPED_WINDOW_PATTERN.test(name)) return false
  const slug = name.slice(0, -" cap".length)
  return !SESSION_ID_PATTERN.test(slug) && !slug.startsWith("sk-")
}
const acceptablePlanKey = (key: string): boolean =>
  PLAN_KEY_PATTERN.test(key) && !SESSION_ID_PATTERN.test(key) && !key.startsWith("sk-")

/** Routed-model allowlist (revision 4): `busy.model` only, at interval open. The id pattern with
 *  the [1m] suffix; the two-segment form only for openrouter; a `tier` segment rejected anywhere;
 *  session-shaped and credential-shaped components rejected; the formatted value ≤ 160 chars.
 *  Anything else becomes NULL — the row is kept, nothing is logged. */
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}(?:\[1m\])?$/
const MODEL_SEGMENTED_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}(?:\[1m\])?$/
const MODEL_VARIANT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/
const MODEL_MAX_LEN = 160
const MODEL_CREDENTIAL_PATTERN = /^sk-/

/** The formatModel string for a routed model at interval open, or null when it fails the allowlist.
 *  Each component is snapshotted once inside a non-throwing boundary, and formatting uses a freshly
 *  built ref of those primitives: a hostile or accessor-backed ref can neither throw out of the
 *  hook nor change value between validation and persistence (review fix pass). */
const busyModel = (model: ModelRef | undefined, providerID: string): string | null => {
  if (model === undefined || model === null || typeof model !== "object") return null
  let provider: string
  let id: string
  let variant: string | undefined
  try {
    provider = model.providerID
    id = model.id
    variant = model.variant
  } catch {
    return null
  }
  if (typeof provider !== "string" || typeof id !== "string") return null
  if (variant !== undefined && typeof variant !== "string") return null
  if (provider !== providerID) return null // the interval's provider passed the isCloud gate; equality carries it to the model
  // Bounded work: the formatted value is capped at MODEL_MAX_LEN and formatted = provider + "/" + id
  // [+ "#variant"], so an id longer than the cap can never yield a valid stored value — reject it
  // before splitting or pattern-scanning (review follow-up; acceptance unchanged).
  if (id.length > MODEL_MAX_LEN) return null
  // The [1m] suffix is checked through as well as stripped: a reserved or session-shaped component
  // must not smuggle past the exclusions by carrying it (review fix pass).
  const base = (seg: string): string => (seg.endsWith("[1m]") ? seg.slice(0, -4) : seg)
  const segments = id.split("/")
  const idOk = segments.length === 1
    ? MODEL_ID_PATTERN.test(id)
    : segments.length === 2 && providerID === "openrouter" && MODEL_SEGMENTED_ID_PATTERN.test(id)
  if (!idOk || segments.some((seg) => seg === "tier" || base(seg) === "tier")) return null
  if (variant !== undefined && !MODEL_VARIANT_PATTERN.test(variant)) return null
  const components = variant === undefined ? segments : [...segments, variant]
  for (const comp of components) {
    if (SESSION_ID_PATTERN.test(comp) || SESSION_ID_PATTERN.test(base(comp)) || MODEL_CREDENTIAL_PATTERN.test(comp) || MODEL_CREDENTIAL_PATTERN.test(base(comp))) return null
  }
  const formatted = formatModel({ providerID: provider, id, ...(variant === undefined ? {} : { variant }) })
  return formatted.length <= MODEL_MAX_LEN ? formatted : null
}

const RETENTION_DAYS = 90
const DAY = 86_400_000
const QUEUE_MAX = 10_000
const LOCK_TIMEOUT_MS = 50
const BUSY_RETRY_MS = 2_000
const RECALIBRATE_MS = 5 * 60_000
const READ_THROTTLE_MS = 5 * 60_000
const CALIBRATION_LOG_DELTA_PCT = 2
const SLOW_RECOMPUTE_MS = 50
const LOG = "[tier-router]"

type Queued =
  | { kind: "reading"; readAtMs: number; tsMs: number; provider: string; window: string; usedPct: number; resetsAtMs: number | null; state: string; planKey: string | null }
  | { kind: "busyOpen"; id: string; sessionId: string | null; provider: string; role: "subagent" | "primary"; atMs: number; model: string | null }
  | { kind: "busyClose"; id: string; atMs: number; reason: BusyEndReason }
  | { kind: "event"; tsMs: number; provider: string; kindName: EventKind }

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS readings(read_at_ms INTEGER NOT NULL, ts_ms INTEGER NOT NULL, provider TEXT NOT NULL, window TEXT NOT NULL, used_pct REAL, resets_at_ms INTEGER, state TEXT NOT NULL, plan_key TEXT);
CREATE INDEX IF NOT EXISTS readings_pw ON readings(provider, window, read_at_ms);
CREATE TABLE IF NOT EXISTS busy(id TEXT PRIMARY KEY, session_id TEXT, instance TEXT NOT NULL, provider TEXT NOT NULL, role TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER, end_reason TEXT, model TEXT);
CREATE INDEX IF NOT EXISTS busy_ps ON busy(provider, start_ms);
CREATE INDEX IF NOT EXISTS busy_sid ON busy(session_id);
CREATE TABLE IF NOT EXISTS events(ts_ms INTEGER NOT NULL, provider TEXT NOT NULL, kind TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS events_pt ON events(provider, ts_ms);
CREATE TABLE IF NOT EXISTS calibrations(ts_ms INTEGER NOT NULL, provider TEXT NOT NULL, window TEXT NOT NULL, pct_per_subagent_h REAL NOT NULL, basis_h REAL NOT NULL, background_pct_h REAL NOT NULL, source TEXT NOT NULL);
`

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err))
/** bun:sqlite reports a held lock as code SQLITE_BUSY with the message "database is locked". */
const isBusyErr = (err: unknown): boolean =>
  /SQLITE_BUSY|database is locked/i.test(`${errText(err)} ${(err as { code?: string }).code ?? ""}`)

/** This machine's boot, or undefined where the kernel does not say (anything but Linux). */
export function linuxBoot(): Boot | undefined {
  try {
    return { id: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(), atMs: Date.now() - uptime() * 1000 }
  } catch {
    return undefined
  }
}

export function createHistory(deps: {
  path: string
  cloudOn: () => boolean
  now: () => number
  instanceId: string
  maxRunningMs: number
  seeds: { weekly: number; fiveHour: number }
  overrides?: { weekly?: Record<string, number>; fiveHour?: Record<string, number> }
  log: (line: string) => void
  /** The machine's boot (`linuxBoot`); absent or undefined, intervals cut off by a reboot keep the crash bound. */
  boot?: () => Boot | undefined
}): History {
  const { path, cloudOn, now, instanceId, maxRunningMs, seeds, overrides, log, boot } = deps

  let db: Database | null = null
  let openFailed = false
  let openLogged = false
  let recomputeLogged = false
  let overflowLogged = false
  let writeLogged = false
  let closed = false
  let scheduled = false
  let retryScheduled = false
  let openRetryScheduled = false
  let prunePending = false // a close-out open skipped retention; the next cloud-on flush runs it
  let cache: Calibration | undefined
  let lastRecompute: number | undefined

  const queue: Queued[] = []
  /** Throttle memory: the last WRITTEN value per provider+window (spec §1.5). */
  const lastReading = new Map<string, { usedPct: number | null; state: string; resetsAtMs: number | null; planKey: string | null; at: number }>()
  const lastLogged = new Map<string, { pct: number; source: string }>()

  // ---- the database ----

  const prune = (d: Database): void => {
    const cut = now() - RETENTION_DAYS * DAY
    let pruned = 0
    for (const [table, col] of [["readings", "read_at_ms"], ["busy", "start_ms"], ["events", "ts_ms"], ["calibrations", "ts_ms"]] as const) {
      pruned += Number(d.query(`DELETE FROM ${table} WHERE ${col} < ?`).run(cut).changes)
    }
    if (pruned > 0) log(`${LOG} consumption history: pruned ${pruned} rows older than ${RETENTION_DAYS} days`)
  }

  /** Additive v1 migration (revision 4): a busy table without the model column gains it here,
   *  under a write lock, before the handle is published. No schema_version bump — a bump would
   *  disable older recorders; the column is nullable and every write lists columns explicitly. */
  const ensureModelColumn = (d: Database): void => {
    const has = d.query("SELECT name FROM pragma_table_info('busy') WHERE name='model'").get() != null
    if (has) return
    d.exec("BEGIN IMMEDIATE")
    try {
      // Recheck UNDER the write lock: a racing instance may have migrated between check and lock.
      const still = d.query("SELECT name FROM pragma_table_info('busy') WHERE name='model'").get() == null
      if (still) d.exec("ALTER TABLE busy ADD COLUMN model TEXT")
      d.exec("COMMIT")
    } catch (err) {
      try { d.exec("ROLLBACK") } catch { /* a failed BEGIN needs no rollback */ }
      throw err // open()'s catch classifies: BUSY → "retry" (queue intact), anything else → "failed"
    }
  }

  /**
   * Intervals still open from before this boot belong to turns the machine going off cut short. On
   * the first open after a boot they end at the last observation from before it, never past the
   * crash bound. The id is compared and stored under the write lock, before the handle is
   * published, so of several instances exactly one sweeps; rows written since the boot (another
   * instance, an older build) are neither closed nor taken as evidence. Without a stored id (first
   * run) nothing says which boot the open rows are from: only the id is stored.
   */
  const sweepReboot = (d: Database): void => {
    const b = boot?.()
    if (b === undefined || !BOOT_ID_PATTERN.test(b.id) || !Number.isFinite(b.atMs)) return
    const stored = (): string | undefined => (d.query("SELECT value FROM meta WHERE key='boot_id'").get() as { value: string } | null)?.value
    if (stored() === b.id) return
    d.exec("BEGIN IMMEDIATE")
    let closed = 0
    try {
      const last = stored() // again under the lock: a racing instance may have swept
      if (last !== undefined && last !== b.id) {
        const seen = d.query(`SELECT MAX(t) AS t FROM (
          SELECT MAX(ts_ms) AS t FROM readings WHERE ts_ms < ?1 UNION ALL SELECT MAX(ts_ms) FROM events WHERE ts_ms < ?1
          UNION ALL SELECT MAX(start_ms) FROM busy WHERE start_ms < ?1 UNION ALL SELECT MAX(end_ms) FROM busy WHERE end_ms < ?1)`).get(b.atMs) as { t: number | null }
        // The cut itself, per provider with a subagent open: the ends below may be capped long before it.
        d.query("INSERT INTO events(ts_ms, provider, kind) SELECT DISTINCT ?1, provider, 'reboot' FROM busy WHERE end_ms IS NULL AND role = 'subagent' AND start_ms < ?2")
          .run(seen.t ?? 0, b.atMs)
        closed = Number(d.query("UPDATE busy SET end_ms = MIN(start_ms + ?1, MAX(start_ms, ?2)), end_reason = 'reboot' WHERE end_ms IS NULL AND start_ms < ?3")
          .run(maxRunningMs, seen.t ?? 0, b.atMs).changes)
      }
      if (last !== b.id) d.query("INSERT OR REPLACE INTO meta(key, value) VALUES('boot_id', ?)").run(b.id)
      d.exec("COMMIT")
    } catch (err) {
      try { d.exec("ROLLBACK") } catch { /* a failed BEGIN needs no rollback */ }
      throw err // open()'s catch classifies it, as for the model column
    }
    if (closed > 0) log(`${LOG} consumption history: closed ${closed} busy interval(s) cut off by a reboot`)
  }

  /**
   * Open (or reuse) the database. "retry" means a transient lock another writer holds: the queue
   * stays intact and a deferred retry is scheduled — a busy startup must NOT disable the recorder
   * for the generation (DB-layer review, 2026-12-21). "failed" means permanent (schema newer than
   * this build, unwritable path): the generation goes no-op and the seeds stay in charge.
   */
  const open = (maintenance = true): "opened" | "retry" | "failed" => {
    if (db !== null) return "opened"
    if (openFailed) return "failed"
    let d: Database | null = null
    try {
      const dir = dirname(path)
      const existed = existsSync(dir)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      // Only a directory the recorder itself creates is tightened: chmod-ing a pre-existing parent
      // (a custom historyPath's parent, or "." for a relative path) would be a persistent side
      // effect on a directory this recorder does not own (review fix pass).
      if (!existed) {
        try { chmodSync(dir, 0o700) } catch { /* best effort */ }
      }
      // Create the file 0600 BEFORE SQLite opens it, so the restrictive mode never depends on the
      // process umask (DB-layer review, 2026-12-21); the -wal/-shm siblings inherit it.
      if (!existsSync(path)) {
        try { closeSync(openSync(path, "wx", 0o600)) } catch { /* a racing peer won: SQLite opens theirs */ }
      }
      d = new Database(path)
      d.exec(`PRAGMA busy_timeout=${LOCK_TIMEOUT_MS}`) // first: every statement below may block
      d.exec("PRAGMA journal_mode=WAL")
      const hasMeta = d.query("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'").get() != null
      const meta = hasMeta ? (d.query("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string } | null) : null
      if (hasMeta) {
        const v = meta === null || meta === undefined ? NaN : Number(meta.value)
        if (Number.isFinite(v) && v > 1) {
          d.close()
          d = null
          throw new Error(`schema_version ${meta?.value} is newer than this build`)
        }
      }
      d.exec(SCHEMA)
      d.query("INSERT OR REPLACE INTO meta(key, value) VALUES('schema_version', '1')").run()
      ensureModelColumn(d) // revision 4: additive v1 migration, before the handle is published
      sweepReboot(d)
      db = d
      d = null
      try { chmodSync(path, 0o600) } catch { /* best effort */ }
      for (const suffix of ["-wal", "-shm"]) {
        try { chmodSync(path + suffix, 0o600) } catch { /* may not exist yet */ }
      }
      if (maintenance) {
        try {
          prune(db) // best effort: a pruning failure must not disable recording
        } catch (err) {
          log(`${LOG} consumption history: retention pruning failed: ${errText(err)}`)
        }
      } else {
        // The cloud_off close-out writes only its own rows: retention waits for the next cloud-on
        // flush (review fix pass). Schema creation and the model migration are NOT deferred — they
        // are needed for the close-out write itself (ledgered ruling).
        prunePending = true
      }
      return "opened"
    } catch (err) {
      try { d?.close() } catch { /* closing a half-opened handle is best effort */ }
      if (isBusyErr(err)) {
        if (!openRetryScheduled) {
          openRetryScheduled = true
          const t = setTimeout(() => { openRetryScheduled = false; flush() }, BUSY_RETRY_MS)
          ;(t as unknown as { unref?: () => void }).unref?.()
        }
        return "retry"
      }
      openFailed = true // a no-op recorder for this generation: the seeds stay in charge
      if (!openLogged) {
        openLogged = true
        log(`${LOG} consumption history disabled: could not open ${path}: ${errText(err)}`)
      }
      return "failed"
    }
  }

  const writeItem = (d: Database, it: Queued): void => {
    switch (it.kind) {
      case "reading":
        d.query("INSERT INTO readings(read_at_ms, ts_ms, provider, window, used_pct, resets_at_ms, state, plan_key) VALUES(?,?,?,?,?,?,?,?)")
          .run(it.readAtMs, it.tsMs, it.provider, it.window, it.usedPct, it.resetsAtMs, it.state, it.planKey)
        break
      case "busyOpen":
        d.query("INSERT INTO busy(id, session_id, instance, provider, role, start_ms, end_ms, end_reason, model) VALUES(?,?,?,?,?,?,NULL,NULL,?)")
          .run(it.id, it.sessionId, instanceId, it.provider, it.role, it.atMs, it.model)
        break
      case "busyClose":
        d.query("UPDATE busy SET end_ms=?, end_reason=? WHERE id=? AND end_ms IS NULL").run(it.atMs, it.reason, it.id)
        break
      case "event":
        d.query("INSERT INTO events(ts_ms, provider, kind) VALUES(?,?,?)").run(it.tsMs, it.provider, it.kindName)
        break
    }
  }

  /** Write `items` in one transaction. On a busy lock the items go back to the queue front and a
   *  retry is scheduled after 2 s — one outstanding timer, re-armed on each failure, so the queue
   *  keeps retrying until it drains; any other error is logged once and the items are dropped. */
  const writeAll = (items: Queued[]): void => {
    if (items.length === 0 || db === null) return
    try {
      db.exec("BEGIN")
      for (const it of items) writeItem(db, it)
      db.exec("COMMIT")
    } catch (err) {
      try { db.exec("ROLLBACK") } catch { /* a failed BEGIN needs no rollback */ }
      if (isBusyErr(err)) {
        queue.unshift(...items)
        if (!retryScheduled) {
          retryScheduled = true
          const t = setTimeout(() => { retryScheduled = false; flush() }, BUSY_RETRY_MS)
          ;(t as unknown as { unref?: () => void }).unref?.()
        }
      } else if (!writeLogged) {
        writeLogged = true
        log(`${LOG} consumption history write failed; dropped ${items.length} queued item(s): ${errText(err)}`)
      }
    }
  }

  // ---- calibration ----

  const recompute = (): Calibration => {
    const at = now()
    const cut = at - BURN.CALIBRATION_LOOKBACK_DAYS * DAY
    const rrows = db!.query("SELECT read_at_ms, provider, window, used_pct, resets_at_ms, state, plan_key FROM readings WHERE read_at_ms >= ?")
      .all(cut) as Array<{ read_at_ms: number; provider: string; window: string; used_pct: number | null; resets_at_ms: number | null; state: string; plan_key: string | null }>
    const readings: ReadingRow[] = rrows.map((r) => ({
      readAtMs: r.read_at_ms, provider: r.provider, window: r.window,
      usedPct: r.used_pct ?? undefined, resetsAtMs: r.resets_at_ms ?? undefined, state: r.state as ReadingRow["state"],
      planKey: r.plan_key ?? undefined,
    }))
    const brows = db!.query("SELECT provider, role, start_ms, end_ms FROM busy WHERE end_ms IS NULL OR end_ms >= ?")
      .all(cut) as Array<{ provider: string; role: "subagent" | "primary"; start_ms: number; end_ms: number | null }>
    const busy: BusyRow[] = brows.map((r) => ({ provider: r.provider, role: r.role, startMs: r.start_ms, endMs: r.end_ms ?? undefined }))
    const cuts = db!.query("SELECT provider, ts_ms AS atMs FROM events WHERE kind = 'reboot' AND ts_ms >= ?").all(cut) as Cut[]
    return calibrate({ readings, busy, cuts, now: at, maxRunningMs, seeds, overrides })
  }

  const logCalibrations = (cal: Calibration): void => {
    if (db === null) return
    for (const [provider, entry] of Object.entries(cal)) {
      for (const kind of ["weekly", "fiveHour"] as const) {
        const est = entry[kind]
        if (est === undefined) continue
        const key = `${provider}\u0000${kind}`
        const last = lastLogged.get(key)
        if (last !== undefined && est.source === last.source
          && (Math.abs(est.pctPerSubagentH - last.pct) / Math.max(Math.abs(last.pct), 0.0001)) * 100 <= CALIBRATION_LOG_DELTA_PCT) continue
        db.query("INSERT INTO calibrations(ts_ms, provider, window, pct_per_subagent_h, basis_h, background_pct_h, source) VALUES(?,?,?,?,?,?,?)")
          .run(now(), provider, kind === "fiveHour" ? "5-hour" : kind, est.pctPerSubagentH, est.basisH, est.backgroundPctH, est.source) // the persisted name is canonical
        lastLogged.set(key, { pct: est.pctPerSubagentH, source: est.source })
      }
    }
  }

  const maybeRecompute = (): void => {
    if (!cloudOn() || db === null) return
    if (lastRecompute !== undefined && now() - lastRecompute < RECALIBRATE_MS) return
    const t0 = Date.now()
    try {
      cache = recompute()
      lastRecompute = now()
      logCalibrations(cache)
      const ms = Date.now() - t0
      if (ms > SLOW_RECOMPUTE_MS) log(`${LOG} consumption history recompute took ${ms} ms`)
    } catch (err) {
      // Keep the last cached calibration; the seeds and the previous estimate stay in charge.
      if (!recomputeLogged) {
        recomputeLogged = true
        log(`${LOG} consumption history recompute failed; keeping the last calibration: ${errText(err)}`)
      }
    }
  }

  // ---- flushing ----

  const flush = (): void => {
    if (closed) return
    try {
      if (!cloudOn()) {
        // The one write allowed after the flip (spec §1.7): the cloud_off close-out. Each close is
        // paired with its queued open so the row exists to be closed — an open replayed AFTER its
        // close would resurrect as phantom busy time (DB-layer review, 2026-12-21). Everything else
        // queued before the flip stays queued; if cloud returns, the next flush writes it.
        const closingIds = new Set<string>()
        for (const q of queue) if (q.kind === "busyClose" && q.reason === "cloud_off") closingIds.add(q.id)
        if (closingIds.size === 0) return
        const batch: Queued[] = []
        const rest: Queued[] = []
        for (const q of queue) {
          if ((q.kind === "busyOpen" && closingIds.has(q.id)) || (q.kind === "busyClose" && q.reason === "cloud_off")) batch.push(q)
          else rest.push(q)
        }
        if (db === null && !batch.some((q) => q.kind === "busyOpen")) return // nothing to close, nothing to pair: the queue waits for cloud to return
        if (db === null) {
          const opened = open(false) // the close-out exception may open the DB to persist its rows — without unrelated maintenance
          if (opened === "failed") {
            queue.length = 0 // the no-op recorder: nothing can ever be written this generation
            return
          }
          if (opened === "retry") return // the queue stays intact; the deferred retry re-runs this branch
        }
        queue.length = 0
        queue.push(...rest)
        writeAll(batch)
        return
      }
      if (prunePending && db !== null) {
        prunePending = false
        try {
          prune(db)
        } catch (err) {
          log(`${LOG} consumption history: retention pruning failed: ${errText(err)}`)
        }
      }
      if (queue.length === 0) return
      const opened = open()
      if (opened === "failed") {
        queue.length = 0 // the no-op recorder: nothing can ever be written this generation
        return
      }
      if (opened === "retry") return // transient lock: the queue stays intact for the deferred retry
      const items = queue.splice(0)
      writeAll(items)
      maybeRecompute()
    } catch (err) {
      // Never throw out of the flush: it runs on the event loop, off the routing path.
      try { log(`${LOG} consumption history flush failed; routing unaffected: ${errText(err)}`) } catch { /* the log itself failed */ }
    }
  }

  const schedule = (): void => {
    if (closed || scheduled) return
    scheduled = true
    setImmediate(() => {
      scheduled = false
      flush()
    })
  }

  const enqueue = (item: Queued): void => {
    if (closed) return
    if (queue.length >= QUEUE_MAX) {
      // Bounded: the oldest READING rows drop first (spec §1.2), one log line per generation.
      const i = queue.findIndex((q) => q.kind === "reading")
      if (i >= 0) queue.splice(i, 1)
      else queue.shift()
      if (!overflowLogged) {
        overflowLogged = true
        log(`${LOG} consumption history queue full; dropping the oldest readings`)
      }
    }
    queue.push(item)
    schedule()
  }

  // ---- the hooks: O(1), never throw, never touch SQLite ----

  const onReading = (providerID: string, st: Omit<ProviderState, "running">, readAtMs: number): void => {
    if (closed || !cloudOn() || !isCloud(providerID)) return
    const at = now()
    const planKey = st.planKey !== undefined && acceptablePlanKey(st.planKey) ? st.planKey : null
    const state = st.state
    const candidates: Array<{ window: string; usedPct: number; resetsAtMs: number | null }> = []
    for (const w of st.windows ?? []) {
      if (!Number.isFinite(w.usedPct)) continue
      // Window names are response-provided: only the allowlisted kinds, openai's source-generated
      // names and scoped "<key> cap" names (key not session-/credential-shaped) persist.
      if (!acceptableWindow(w.name)) continue
      candidates.push({ window: w.name, usedPct: w.usedPct, resetsAtMs: w.resetsAt ?? null })
    }
    if (st.usedPct !== undefined && Number.isFinite(st.usedPct)) candidates.push({ window: "overall", usedPct: st.usedPct, resetsAtMs: st.resetsAt ?? null })
    for (const c of candidates) {
      const key = `${providerID}\u0000${c.window}`
      const last = lastReading.get(key)
      const changed = last === undefined || last.usedPct !== c.usedPct || last.state !== state || last.resetsAtMs !== c.resetsAtMs || last.planKey !== planKey
      if (last !== undefined && !changed && at - last.at < READ_THROTTLE_MS) continue // throttled: no calibration information is lost (§1.5)
      lastReading.set(key, { usedPct: c.usedPct, state, resetsAtMs: c.resetsAtMs, planKey, at })
      enqueue({ kind: "reading", readAtMs, tsMs: at, provider: providerID, window: c.window, usedPct: c.usedPct, resetsAtMs: c.resetsAtMs, state, planKey })
    }
  }

  const onBusy = (e: Parameters<HistoryHooks["onBusy"]>[0]): void => {
    if (closed) return
    if (e.kind === "close" && e.reason === "cloud_off") {
      enqueue({ kind: "busyClose", id: e.id, atMs: e.atMs, reason: "cloud_off" }) // allowed after the flip (spec §1.7)
      return
    }
    if (!cloudOn()) return
    if (e.kind === "open") {
      if (!isCloud(e.providerID)) return // cloud providers only (§1.4)
      enqueue({ kind: "busyOpen", id: e.id, sessionId: SESSION_ID_PATTERN.test(e.sessionID) ? e.sessionID : null, provider: e.providerID, role: e.role, atMs: e.atMs, model: busyModel(e.model, e.providerID) })
    } else {
      enqueue({ kind: "busyClose", id: e.id, atMs: e.atMs, reason: e.reason })
    }
  }

  const onEvent = (providerID: string, kindName: EventKind, atMs: number): void => {
    if (closed || !cloudOn()) return
    enqueue({ kind: "event", tsMs: atMs, provider: providerID, kindName })
  }

  const calibration = (): Calibration | undefined => cache

  const flushSync = (): void => {
    if (closed) return
    flush()
  }

  const close = (): void => {
    if (closed) return
    flushSync() // drain what is queued (the cloud gate applies), then go inert
    if (queue.length > 0) log(`${LOG} consumption history closed with ${queue.length} queued observation(s) undelivered; discarded (best-effort telemetry)`)
    closed = true
    try { db?.close() } catch { /* closing a broken handle is best effort */ }
    db = null
  }

  return { onReading, onBusy, onEvent, calibration, flushSync, close }
}