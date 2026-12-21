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
import { chmodSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { Database } from "bun:sqlite"
import { BURN, calibrate, type BusyRow, type Calibration, type ReadingRow } from "./burn.ts"
import { isCloud, type ProviderState } from "./types.ts"

export type BusyEndReason = "idle" | "failed" | "moved" | "expired" | "unload" | "cloud_off"
export type EventKind = "mark_set" | "mark_expired" | "mark_cleared" | "quota_error" | "contradiction_set" | "recovery_verified"

export type HistoryHooks = {
  onReading(providerID: string, st: Omit<ProviderState, "running">, readAtMs: number): void
  onBusy(e: { kind: "open"; id: string; sessionID: string; providerID: string; role: "subagent" | "primary"; atMs: number }
    | { kind: "close"; id: string; atMs: number; reason: BusyEndReason }): void
  onEvent(providerID: string, kind: EventKind, atMs: number): void
  calibration(): Calibration | undefined // cached; never touches disk
}
export type History = HistoryHooks & { flushSync(): void; close(): void }

/** OpenCode session ids (revision 3): allowed in `busy.session_id` only; a non-match stores NULL. */
export const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9]{1,64}$/
export const PLAN_KEY_PATTERN = /^[a-z0-9_.-]{1,40}$/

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
  | { kind: "busyOpen"; id: string; sessionId: string | null; provider: string; role: "subagent" | "primary"; atMs: number }
  | { kind: "busyClose"; id: string; atMs: number; reason: BusyEndReason }
  | { kind: "event"; tsMs: number; provider: string; kindName: EventKind }

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS readings(read_at_ms INTEGER NOT NULL, ts_ms INTEGER NOT NULL, provider TEXT NOT NULL, window TEXT NOT NULL, used_pct REAL, resets_at_ms INTEGER, state TEXT NOT NULL, plan_key TEXT);
CREATE INDEX IF NOT EXISTS readings_pw ON readings(provider, window, read_at_ms);
CREATE TABLE IF NOT EXISTS busy(id TEXT PRIMARY KEY, session_id TEXT, instance TEXT NOT NULL, provider TEXT NOT NULL, role TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER, end_reason TEXT);
CREATE INDEX IF NOT EXISTS busy_ps ON busy(provider, start_ms);
CREATE INDEX IF NOT EXISTS busy_sid ON busy(session_id);
CREATE TABLE IF NOT EXISTS events(ts_ms INTEGER NOT NULL, provider TEXT NOT NULL, kind TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS events_pt ON events(provider, ts_ms);
CREATE TABLE IF NOT EXISTS calibrations(ts_ms INTEGER NOT NULL, provider TEXT NOT NULL, window TEXT NOT NULL, pct_per_subagent_h REAL NOT NULL, basis_h REAL NOT NULL, background_pct_h REAL NOT NULL, source TEXT NOT NULL);
`

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export function createHistory(deps: {
  path: string
  cloudOn: () => boolean
  now: () => number
  instanceId: string
  maxRunningMs: number
  seeds: { weekly: number; fiveHour: number }
  overrides?: { weekly?: Record<string, number>; fiveHour?: Record<string, number> }
  log: (line: string) => void
}): History {
  const { path, cloudOn, now, instanceId, maxRunningMs, seeds, overrides, log } = deps

  let db: Database | null = null
  let openFailed = false
  let openLogged = false
  let recomputeLogged = false
  let overflowLogged = false
  let writeLogged = false
  let closed = false
  let scheduled = false
  let retryScheduled = false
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

  const open = (): boolean => {
    if (db !== null) return true
    if (openFailed) return false
    try {
      mkdirSync(dirname(path), { recursive: true })
      const d = new Database(path)
      d.exec("PRAGMA journal_mode=WAL")
      d.exec(`PRAGMA busy_timeout=${LOCK_TIMEOUT_MS}`)
      const hasMeta = d.query("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'").get() != null
      const meta = hasMeta ? (d.query("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string } | null) : null
      if (hasMeta) {
        const v = meta === null || meta === undefined ? NaN : Number(meta.value)
        if (Number.isFinite(v) && v > 1) {
          d.close()
          throw new Error(`schema_version ${meta?.value} is newer than this build`)
        }
      }
      d.exec(SCHEMA)
      d.query("INSERT OR REPLACE INTO meta(key, value) VALUES('schema_version', '1')").run()
      db = d
      try { chmodSync(path, 0o600) } catch { /* best effort */ }
      for (const suffix of ["-wal", "-shm"]) {
        try { chmodSync(path + suffix, 0o600) } catch { /* may not exist yet */ }
      }
      prune(d)
      return true
    } catch (err) {
      openFailed = true // a no-op recorder for this generation: the seeds stay in charge
      if (!openLogged) {
        openLogged = true
        log(`${LOG} consumption history disabled: could not open ${path}: ${errText(err)}`)
      }
      return false
    }
  }

  const writeItem = (d: Database, it: Queued): void => {
    switch (it.kind) {
      case "reading":
        d.query("INSERT INTO readings(read_at_ms, ts_ms, provider, window, used_pct, resets_at_ms, state, plan_key) VALUES(?,?,?,?,?,?,?,?)")
          .run(it.readAtMs, it.tsMs, it.provider, it.window, it.usedPct, it.resetsAtMs, it.state, it.planKey)
        break
      case "busyOpen":
        d.query("INSERT INTO busy(id, session_id, instance, provider, role, start_ms, end_ms, end_reason) VALUES(?,?,?,?,?,?,NULL,NULL)")
          .run(it.id, it.sessionId, instanceId, it.provider, it.role, it.atMs)
        break
      case "busyClose":
        d.query("UPDATE busy SET end_ms=?, end_reason=? WHERE id=? AND end_ms IS NULL").run(it.atMs, it.reason, it.id)
        break
      case "event":
        d.query("INSERT INTO events(ts_ms, provider, kind) VALUES(?,?,?)").run(it.tsMs, it.provider, it.kindName)
        break
    }
  }

  /** Write `items` in one transaction. On a busy lock the items go back to the queue front and ONE
   *  retry is scheduled after 2 s; any other error is logged once and the items are dropped. */
  const writeAll = (items: Queued[]): void => {
    if (items.length === 0 || db === null) return
    try {
      db.exec("BEGIN")
      for (const it of items) writeItem(db, it)
      db.exec("COMMIT")
    } catch (err) {
      try { db.exec("ROLLBACK") } catch { /* a failed BEGIN needs no rollback */ }
      // bun:sqlite reports the busy state as code SQLITE_BUSY with the message "database is locked".
      const text = `${errText(err)} ${(err as { code?: string }).code ?? ""}`
      if (/SQLITE_BUSY|database is locked/i.test(text)) {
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
    return calibrate({ readings, busy, now: at, maxRunningMs, seeds, overrides })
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
          .run(now(), provider, kind, est.pctPerSubagentH, est.basisH, est.backgroundPctH, est.source)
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
        // The one write allowed after the flip (spec §1.7): the cloud_off close-out. Items queued
        // before the flip stay queued; if cloud returns, the next flush writes them. An interval
        // whose open was never written closes as a no-op UPDATE — its row arrives later, open, and
        // calibrate caps it at start + maxRunningMs (a bounded, decaying over-count).
        const closes: Queued[] = []
        for (let i = queue.length - 1; i >= 0; i--) {
          const q = queue[i]!
          if (q.kind === "busyClose" && q.reason === "cloud_off") {
            closes.unshift(q)
            queue.splice(i, 1)
          }
        }
        if (closes.length === 0) return
        if (db === null) return // never opened while cloud was on: there is nothing to close
        writeAll(closes)
        return
      }
      if (queue.length === 0) return
      if (!open()) {
        queue.length = 0 // the no-op recorder: nothing can ever be written this generation
        return
      }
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
    const planKey = st.planKey !== undefined && PLAN_KEY_PATTERN.test(st.planKey) ? st.planKey : null
    const state = st.state
    const candidates: Array<{ window: string; usedPct: number; resetsAtMs: number | null }> = []
    for (const w of st.windows ?? []) {
      if (Number.isFinite(w.usedPct)) candidates.push({ window: w.name, usedPct: w.usedPct, resetsAtMs: w.resetsAt ?? null })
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
      enqueue({ kind: "busyOpen", id: e.id, sessionId: SESSION_ID_PATTERN.test(e.sessionID) ? e.sessionID : null, provider: e.providerID, role: e.role, atMs: e.atMs })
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
    closed = true
    try { db?.close() } catch { /* closing a broken handle is best effort */ }
    db = null
  }

  return { onReading, onBusy, onEvent, calibration, flushSync, close }
}