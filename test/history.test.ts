import { afterAll, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { createHistory, linuxBoot, type History } from "../src/history.ts"
import type { ModelRef, ProviderState } from "../src/types.ts"

const HOUR = 3_600_000
const DAY = 86_400_000
const T0 = Date.parse("2026-12-15T12:00:00Z")

let nowMs = T0
const clock = (): number => nowMs
const dirs: string[] = []
afterAll(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

const tmpPath = (): string => {
  const d = mkdtempSync(join(tmpdir(), "tier-router-history-"))
  dirs.push(d)
  return join(d, "consumption.sqlite")
}

const cloudState = (over: Partial<ProviderState> = {}): ProviderState =>
  ({ kind: "cloud", state: "ok", hasLogin: true, running: 0, detail: "", ...over })
const weeklyWin = (usedPct: number, resetsAtMs?: number) => ({ name: "weekly", usedPct, ...(resetsAtMs === undefined ? {} : { resetsAt: resetsAtMs }) })

type MkOpts = { cloud?: boolean; maxRunningMs?: number; logs?: string[] }
const mk = (p: string, o: MkOpts = {}): History => {
  let cloud = o.cloud ?? true
  return createHistory({
    path: p,
    cloudOn: () => cloud,
    now: clock,
    instanceId: "inst0000000000001",
    maxRunningMs: o.maxRunningMs ?? 2 * HOUR,
    seeds: { weekly: 3, fiveHour: 8 },
    log: (l) => o.logs?.push(l),
  })
}

const rowsOf = (p: string, table: string): Record<string, unknown>[] => {
  const d = new Database(p, { readonly: true })
  try {
    return d.query(`SELECT * FROM ${table}`).all() as Record<string, unknown>[]
  } finally {
    d.close()
  }
}
const countOf = (p: string, table: string): number => rowsOf(p, table).length

// A full dump of every table as JSON — the allowlist audit scans this.
const dumpAll = (p: string): string => {
  const d = new Database(p, { readonly: true })
  try {
    const tables = (d.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((t) => t.name)
    return tables.map((t) => JSON.stringify(rowsOf(p, t))).join("\n")
  } finally {
    d.close()
  }
}

test("creates the schema with mode 0600 and WAL; writes schema_version", () => {
  const p = tmpPath()
  nowMs = T0
  const h = mk(p)
  h.onReading("openai", cloudState({ usedPct: 10, windows: [weeklyWin(10, T0 + DAY)] }), T0)
  h.flushSync()
  expect(existsSync(p)).toBe(true)
  expect(statSync(p).mode & 0o777).toBe(0o600)
  const d = new Database(p, { readonly: true })
  try {
    const mode = d.query("PRAGMA journal_mode").get() as { journal_mode: string }
    expect(mode.journal_mode).toBe("wal")
    const v = d.query("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string }
    expect(v.value).toBe("1")
    const tables = (d.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((t) => t.name)
    for (const t of ["meta", "readings", "busy", "events", "calibrations"]) expect(tables).toContain(t)
  } finally {
    d.close()
  }
  h.close()
})

test("a newer schema_version gives a no-op recorder", () => {
  const p = tmpPath()
  nowMs = T0
  const seed = new Database(p)
  seed.exec("CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT)")
  seed.query("INSERT INTO meta(key, value) VALUES('schema_version', '2')").run()
  seed.close()
  const logs: string[] = []
  const h = mk(p, { logs })
  h.onReading("openai", cloudState({ usedPct: 10 }), T0)
  h.flushSync() // must not throw, must not write
  expect(h.calibration()).toBeUndefined()
  expect(logs.some((l) => l.includes(p))).toBe(true)
  const tables = (new Database(p, { readonly: true }).query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((t) => t.name)
  expect(tables).not.toContain("readings")
  h.close()
})

test("a dump contains session ids only in busy.session_id, and no detail, tokens or URLs", () => {
  const p = tmpPath()
  nowMs = T0
  const h = mk(p)
  h.onBusy({ kind: "open", id: "aaaaaaaaaaaaaaaa", sessionID: "ses_VALIDid0001", providerID: "openai", role: "subagent", atMs: T0 })
  h.onBusy({ kind: "open", id: "bbbbbbbbbbbbbbbb", sessionID: "bad id!", providerID: "openai", role: "primary", atMs: T0 })
  h.onReading("openai", cloudState({ usedPct: 10, planKey: "BAD KEY!", detail: "Bearer sk-secret-token https://evil.example/x", windows: [weeklyWin(10, T0 + DAY)] }), T0)
  h.onEvent("openai", "quota_error", T0)
  h.flushSync()
  const dump = dumpAll(p)
  expect(dump).toContain("ses_VALIDid0001")
  for (const t of ["meta", "readings", "events", "calibrations"]) {
    expect(rowsOf(p, t).some((r) => JSON.stringify(r).includes("ses_VALIDid0001"))).toBe(false)
  }
  expect(dump).not.toContain("sk-secret-token")
  expect(dump).not.toContain("evil.example")
  expect(dump).not.toContain("Bearer")
  // A bad plan_key is stored as NULL; a bad session id is stored as NULL with the interval still recorded.
  const wk = rowsOf(p, "readings").find((r) => r.window === "weekly")!
  expect(wk.plan_key).toBeNull()
  const busyRows = rowsOf(p, "busy")
  expect(busyRows.length).toBe(2)
  expect(busyRows.find((r) => r.id === "aaaaaaaaaaaaaaaa")!.session_id).toBe("ses_VALIDid0001")
  expect(busyRows.find((r) => r.id === "bbbbbbbbbbbbbbbb")!.session_id).toBeNull()
  h.close()
})

test("the readings throttle: same values within 5 min write once; a change or 5 min writes again", () => {
  const p = tmpPath()
  nowMs = T0
  const h = mk(p)
  const st = () => cloudState({ usedPct: 10, windows: [weeklyWin(10, T0 + DAY)] })
  h.onReading("openai", st(), T0)
  h.flushSync()
  expect(countOf(p, "readings")).toBe(2) // weekly + overall
  nowMs = T0 + 60_000
  h.onReading("openai", st(), T0 + 60_000) // same values, 1 min later: throttled
  h.flushSync()
  expect(countOf(p, "readings")).toBe(2)
  nowMs = T0 + 4 * 60_000
  h.onReading("openai", cloudState({ usedPct: 11, windows: [weeklyWin(11, T0 + DAY)] }), T0 + 4 * 60_000) // changed: written
  h.flushSync()
  expect(countOf(p, "readings")).toBe(4)
  nowMs = T0 + 6 * 60_000
  h.onReading("openai", st(), T0 + 6 * 60_000) // unchanged, but ≥5 min since the last write of this provider+window
  h.flushSync()
  expect(countOf(p, "readings")).toBe(6)
  h.close()
})

test("busy close-outs: idle, and the cloud_off close after the flip", () => {
  const p = tmpPath()
  nowMs = T0
  let cloud = true
  const h = createHistory({ path: p, cloudOn: () => cloud, now: clock, instanceId: "i2", maxRunningMs: 2 * HOUR, seeds: { weekly: 3, fiveHour: 8 }, log: () => {} })
  h.onBusy({ kind: "open", id: "c1", sessionID: "ses_x1", providerID: "openai", role: "subagent", atMs: T0 })
  h.flushSync()
  nowMs = T0 + HOUR
  h.onBusy({ kind: "close", id: "c1", atMs: nowMs, reason: "idle" })
  h.onBusy({ kind: "open", id: "c2", sessionID: "ses_x2", providerID: "openai", role: "subagent", atMs: nowMs })
  h.flushSync()
  nowMs = T0 + 2 * HOUR
  cloud = false // the flip; the close-out is the only write allowed after it
  h.onBusy({ kind: "close", id: "c2", atMs: nowMs, reason: "cloud_off" })
  h.flushSync()
  const rows = rowsOf(p, "busy")
  expect(rows.find((r) => r.id === "c1")!.end_reason).toBe("idle")
  expect(rows.find((r) => r.id === "c2")!.end_reason).toBe("cloud_off")
  expect(rows.find((r) => r.id === "c2")!.end_ms).toBe(T0 + 2 * HOUR)
  h.close()
})

test("events are unthrottled and carry the fixed kinds", () => {
  const p = tmpPath()
  nowMs = T0
  const h = mk(p)
  for (const kind of ["mark_set", "mark_expired", "mark_cleared", "quota_error", "contradiction_set", "recovery_verified"] as const) {
    h.onEvent("claude-agent", kind, T0)
    h.onEvent("claude-agent", kind, T0) // unthrottled: the same kind twice writes twice
  }
  h.flushSync()
  const rows = rowsOf(p, "events")
  expect(rows.length).toBe(12)
  expect(new Set(rows.map((r) => r.kind))).toEqual(new Set(["mark_set", "mark_expired", "mark_cleared", "quota_error", "contradiction_set", "recovery_verified"]))
  h.close()
})

test("cloud off: no file, no writes; on: resumes", () => {
  const p = tmpPath()
  nowMs = T0
  let cloud = false
  const h = createHistory({ path: p, cloudOn: () => cloud, now: clock, instanceId: "i", maxRunningMs: 2 * HOUR, seeds: { weekly: 3, fiveHour: 8 }, log: () => {} })
  h.onReading("openai", cloudState({ usedPct: 10 }), T0)
  h.onBusy({ kind: "open", id: "z1", sessionID: "ses_z1", providerID: "openai", role: "subagent", atMs: T0 })
  h.onEvent("openai", "quota_error", T0)
  h.flushSync()
  expect(existsSync(p)).toBe(false)
  cloud = true
  h.onReading("openai", cloudState({ usedPct: 10 }), T0 + 1000)
  h.flushSync()
  expect(existsSync(p)).toBe(true)
  expect(countOf(p, "readings")).toBe(1) // the overall row of the post-flip reading only
  h.close()
})

test("hooks never throw and never touch SQLite synchronously", async () => {
  const p = tmpPath()
  nowMs = T0
  const h = mk(p)
  h.onReading("openai", cloudState({ usedPct: 10 }), T0) // no windows, no usedPct edge: must not throw
  h.onBusy({ kind: "close", id: "unknown-id", atMs: T0, reason: "idle" }) // closes nothing
  expect(existsSync(p)).toBe(false) // nothing on the hook path touches SQLite
  await new Promise((r) => setImmediate(r))
  expect(existsSync(p)).toBe(true) // the deferred flush ran
  h.close()
})

test("an invalid or unwritable path, or a corrupt file, degrades to a no-op recorder", () => {
  const d = mkdtempSync(join(tmpdir(), "tier-router-history-"))
  dirs.push(d)
  const blocker = join(d, "a-file")
  writeFileSync(blocker, "x")
  const logs: string[] = []
  const h1 = createHistory({ path: join(blocker, "sub.sqlite"), cloudOn: () => true, now: clock, instanceId: "i", maxRunningMs: 2 * HOUR, seeds: { weekly: 3, fiveHour: 8 }, log: (l) => logs.push(l) })
  h1.onReading("openai", cloudState({ usedPct: 10 }), T0)
  h1.flushSync()
  expect(h1.calibration()).toBeUndefined()
  expect(logs.length).toBeGreaterThan(0)
  h1.close()
  const p2 = tmpPath()
  writeFileSync(p2, "this is not a sqlite database, not even close")
  const logs2: string[] = []
  const h2 = createHistory({ path: p2, cloudOn: () => true, now: clock, instanceId: "i", maxRunningMs: 2 * HOUR, seeds: { weekly: 3, fiveHour: 8 }, log: (l) => logs2.push(l) })
  h2.onReading("openai", cloudState({ usedPct: 10 }), T0)
  h2.flushSync()
  expect(h2.calibration()).toBeUndefined()
  expect(logs2.length).toBeGreaterThan(0)
  h2.close()
})

test("real contention: a held write lock keeps the queue, recovers on the 2 s retry, no stall", async () => {
  const p = tmpPath()
  nowMs = T0
  const h = mk(p)
  h.onReading("openai", cloudState({ usedPct: 10, windows: [weeklyWin(10)] }), T0)
  h.flushSync() // open + schema + first write, no lock
  expect(countOf(p, "readings")).toBe(2)
  const blocker = new Database(p)
  blocker.exec("BEGIN IMMEDIATE")
  nowMs = T0 + 60_000
  h.onReading("openai", cloudState({ usedPct: 12, windows: [weeklyWin(12)] }), T0 + 60_000)
  const t0 = Date.now()
  h.flushSync() // hits SQLITE_BUSY after the 50 ms wait; must not stall and must not throw
  expect(Date.now() - t0).toBeLessThan(1000)
  expect(countOf(p, "readings")).toBe(2) // the queue is kept, nothing written
  blocker.exec("ROLLBACK")
  await new Promise((r) => setTimeout(r, 2200)) // the one-shot retry
  expect(countOf(p, "readings")).toBe(4)
  h.close()
  blocker.close()
})

test("a bounded queue drops the oldest readings first, with one log line", () => {
  const p = tmpPath()
  nowMs = T0
  const logs: string[] = []
  const h = mk(p, { logs })
  for (let i = 0; i < 10_005; i++) {
    h.onReading("openai", cloudState({ usedPct: i % 100 }), T0 + i) // a distinct value each time: never throttled
    nowMs = T0 + i
  }
  expect(logs.filter((l) => l.includes("queue full")).length).toBe(1)
  h.flushSync()
  expect(countOf(p, "readings")).toBe(10_000)
  h.close()
})

test("retention deletes rows older than 90 days on open", () => {
  const p = tmpPath()
  nowMs = T0
  const h1 = mk(p)
  h1.onReading("openai", cloudState({ usedPct: 50, windows: [weeklyWin(50)] }), T0 - 100 * DAY) // an ancient observation
  h1.onEvent("openai", "quota_error", T0 - 200 * DAY)
  h1.flushSync()
  h1.close()
  nowMs = T0
  const logs: string[] = []
  const h2 = mk(p, { logs })
  h2.onReading("openai", cloudState({ usedPct: 5, windows: [weeklyWin(5)] }), T0)
  h2.flushSync() // the lazy open runs the retention
  const readings = rowsOf(p, "readings")
  expect(readings.some((r) => (r.read_at_ms as number) < T0 - 90 * DAY)).toBe(false)
  expect(readings.some((r) => (r.read_at_ms as number) === T0)).toBe(true)
  expect(rowsOf(p, "events").length).toBe(0)
  expect(logs.some((l) => l.includes("pruned"))).toBe(true)
  h2.close()
})

test("a recompute after a flush respects RECALIBRATE_MS; calibration() is the cached value", () => {
  const p = tmpPath()
  nowMs = T0
  const h = mk(p)
  h.onBusy({ kind: "open", id: "w1", sessionID: "ses_w1", providerID: "openai", role: "subagent", atMs: T0 - 2 * HOUR })
  h.onBusy({ kind: "close", id: "w1", atMs: T0 - HOUR, reason: "idle" })
  h.onReading("openai", cloudState({ usedPct: 0, windows: [weeklyWin(0)] }), T0 - 2 * HOUR)
  h.onReading("openai", cloudState({ usedPct: 10, windows: [weeklyWin(10)] }), T0 - HOUR)
  h.flushSync() // first flush → first recompute
  const first = h.calibration()
  expect(first).toBeDefined()
  expect(first!["openai"]!.weekly!.source).toBe("measured")
  // A change within 5 min: the cache must NOT update (recompute skipped).
  nowMs = T0 + 60_000
  h.onReading("openai", cloudState({ usedPct: 60, windows: [weeklyWin(60)] }), T0 + 60_000)
  h.flushSync()
  expect(h.calibration()).toBe(first) // same cached object
  // Past 5 min: the next flush recomputes.
  nowMs = T0 + 6 * 60_000
  h.onReading("openai", cloudState({ usedPct: 70, windows: [weeklyWin(70)] }), T0 + 6 * 60_000)
  h.flushSync()
  expect(h.calibration()).not.toBe(first)
  expect(h.calibration()!["openai"]!.weekly!.source).toBe("measured")
  h.close()
})

test("a failed recompute keeps the last cached calibration", () => {
  const p = tmpPath()
  nowMs = T0
  const logs: string[] = []
  const h = mk(p, { logs })
  h.onReading("openai", cloudState({ usedPct: 0, windows: [weeklyWin(0)] }), T0 - HOUR)
  h.onReading("openai", cloudState({ usedPct: 10, windows: [weeklyWin(10)] }), T0)
  h.flushSync()
  const first = h.calibration()
  expect(first).toBeDefined()
  // Break the query path under it: drop the busy table from a second connection.
  const saboteur = new Database(p)
  saboteur.exec("DROP TABLE busy")
  nowMs = T0 + 6 * 60_000
  h.onReading("openai", cloudState({ usedPct: 20, windows: [weeklyWin(20)] }), T0 + 6 * 60_000)
  h.flushSync() // the reading insert succeeds; the recompute query throws
  expect(h.calibration()).toBe(first) // the last cache survives
  expect(logs.some((l) => l.includes("recompute"))).toBe(true)
  h.close()
  saboteur.close()
})

test("calibrations are logged on a source change or a >2% value change, not below", () => {
  const p = tmpPath()
  nowMs = T0
  const h = mk(p)
  // Cycle 1: readings only, no busy time → source "seed".
  h.onReading("openai", cloudState({ usedPct: 0, windows: [weeklyWin(0)] }), T0 - HOUR)
  h.onReading("openai", cloudState({ usedPct: 10, windows: [weeklyWin(10)] }), T0)
  h.flushSync()
  expect(rowsOf(p, "calibrations").length).toBe(1)
  // Cycle 2 (past the recompute gate): add busy time → source "measured" → a source change logs again.
  nowMs = T0 + 6 * 60_000
  h.onBusy({ kind: "open", id: "w2", sessionID: "ses_w2", providerID: "openai", role: "subagent", atMs: nowMs - 2 * HOUR })
  h.onBusy({ kind: "close", id: "w2", atMs: nowMs - HOUR, reason: "idle" })
  h.onReading("openai", cloudState({ usedPct: 12, windows: [weeklyWin(12)] }), nowMs - HOUR)
  h.flushSync()
  const logged = rowsOf(p, "calibrations")
  expect(logged.length).toBe(2)
  expect(logged[1]!.source).toBe("measured")
  // Cycle 3: a recompute with identical data logs nothing (the >2% threshold never fires on no change).
  nowMs += 6 * 60_000
  h.onEvent("openai", "quota_error", nowMs) // an event write triggers the flush + recompute
  h.flushSync()
  expect(rowsOf(p, "calibrations").length).toBe(2)
  h.close()
})

test("busy rows carry the instance id and the provider role; non-cloud intervals are ignored", () => {
  const p = tmpPath()
  nowMs = T0
  const h = mk(p)
  h.onBusy({ kind: "open", id: "n1", sessionID: "ses_n1", providerID: "openai", role: "subagent", atMs: T0 })
  h.onBusy({ kind: "open", id: "n2", sessionID: "ses_n2", providerID: "basalt", role: "subagent", atMs: T0 }) // local: ignored (§1.4)
  h.flushSync()
  const rows = rowsOf(p, "busy")
  expect(rows.length).toBe(1)
  expect(rows[0]!.instance).toBe("inst0000000000001")
  expect(rows[0]!.role).toBe("subagent")
  expect(rows[0]!.provider).toBe("openai")
  h.close()
})
// ---- post-deploy hardening (fix/history-hardening: DB-layer review findings) ----

const tableCount = (p: string, table: string): number => {
  try {
    return countOf(p, table)
  } catch {
    return 0 // no such table yet
  }
}

test("a transient lock during open is retried by the next flush, not a permanent no-op", () => {
  const p = tmpPath()
  const logs: string[] = []
  const h = mk(p, { logs })
  // A peer writer holds the database: BEGIN IMMEDIATE on a fresh file keeps a RESERVED lock, so
  // the recorder's WAL conversion and schema writes hit SQLITE_BUSY mid-initialization.
  const blocker = new Database(p)
  blocker.exec("BEGIN IMMEDIATE")
  try {
    h.onReading("openai", cloudState({ usedPct: 10, windows: [weeklyWin(10)] }), nowMs)
    h.flushSync()
    expect(tableCount(p, "readings")).toBe(0) // nothing written while locked
    blocker.exec("ROLLBACK")
    h.flushSync() // the retry: the queue survived, so the open succeeds now
    expect(tableCount(p, "readings")).toBe(2) // the weekly window AND the overall reading
  } finally {
    try { blocker.exec("ROLLBACK") } catch { /* already rolled back in the try block */ }
    blocker.close()
    h.close()
  }
  expect(logs.some((l) => l.includes("consumption history disabled"))).toBe(false)
})

test("readings with window names that fail the allowlist pattern are not persisted", () => {
  const p = tmpPath()
  const h = mk(p)
  const st = cloudState({
    usedPct: 40,
    windows: [
      { name: "https://evil.example/track?id=1", usedPct: 10 }, // a URL in a response-provided scope
      { name: "ses_abcdefgh12345", usedPct: 20 }, // a session-id-shaped scope
      { name: "fable cap", usedPct: 6 }, // the legitimate scoped name
      { name: "weekly", usedPct: 40 },
    ],
  })
  h.onReading("claude-agent", st, nowMs)
  h.flushSync()
  const windows = rowsOf(p, "readings").map((r) => String(r.window))
  expect(windows).toContain("fable cap")
  expect(windows).toContain("weekly")
  expect(windows).toContain("overall")
  expect(windows.some((w) => w.includes("evil"))).toBe(false)
  expect(windows.some((w) => w.startsWith("ses_"))).toBe(false)
  h.close()
})

test("the database directory and file are private from creation, not tightened after the fact", () => {
  const d = mkdtempSync(join(tmpdir(), "tier-router-history-"))
  dirs.push(d)
  const p = join(d, "fresh", "h.sqlite") // "fresh" must be created by the recorder itself
  const h = mk(p)
  h.onReading("openai", cloudState({ usedPct: 10, windows: [weeklyWin(10)] }), nowMs)
  h.flushSync()
  expect(statSync(join(d, "fresh")).mode & 0o777).toBe(0o700)
  expect(statSync(p).mode & 0o777).toBe(0o600)
  h.close()
})

test("a cloud_off close-out writes its matching queued open, so no phantom interval survives", () => {
  const p = tmpPath()
  let cloud = true
  const h = createHistory({ path: p, cloudOn: () => cloud, now: clock, instanceId: "i", maxRunningMs: 2 * HOUR, seeds: { weekly: 3, fiveHour: 8 }, log: () => {} })
  h.onBusy({ kind: "open", id: "iv1", sessionID: "ses_pair1", providerID: "openai", role: "subagent", atMs: nowMs })
  cloud = false // flipped before any flush wrote the open
  h.onBusy({ kind: "close", id: "iv1", atMs: nowMs + 1000, reason: "cloud_off" })
  h.flushSync()
  let rows = rowsOf(p, "busy")
  expect(rows).toHaveLength(1)
  expect(rows[0]!.end_reason).toBe("cloud_off")
  cloud = true
  h.flushSync() // the queued open must NOT resurrect as a phantom
  rows = rowsOf(p, "busy")
  expect(rows).toHaveLength(1)
  h.close()
})

test("close() reports the observations its final flush could not write", () => {
  const p = tmpPath()
  const logs: string[] = []
  const h = mk(p, { logs })
  const blocker = new Database(p)
  blocker.exec("BEGIN IMMEDIATE")
  try {
    h.onReading("openai", cloudState({ usedPct: 10, windows: [weeklyWin(10)] }), nowMs)
    h.close() // the final flush hits the lock: the queue cannot drain
    expect(logs.some((l) => l.includes("discarded") && l.includes("2"))).toBe(true) // weekly + overall
  } finally {
    blocker.exec("ROLLBACK")
    blocker.close()
  }
})

test("the calibrations log stores the canonical window name (5-hour, not fiveHour)", () => {
  const p = tmpPath()
  const h = mk(p)
  const st = cloudState({ usedPct: 50, windows: [{ name: "5-hour", usedPct: 50, resetsAt: nowMs + 2 * HOUR }] })
  h.onReading("openai", st, nowMs)
  h.onBusy({ kind: "open", id: "iv1", sessionID: "ses_c1", providerID: "openai", role: "subagent", atMs: nowMs - HOUR })
  h.onBusy({ kind: "close", id: "iv1", atMs: nowMs, reason: "idle" })
  h.flushSync() // the flush recomputes and logs the calibration
  const windows = rowsOf(p, "calibrations").map((r) => String(r.window))
  expect(windows).toContain("5-hour")
  expect(windows).not.toContain("fiveHour")
  h.close()
})

// ---- revision 4: the routed model on busy intervals ----

test("stores the formatted routed model for valid cloud refs", () => {
  const p = tmpPath()
  const h = mk(p)
  const cases: Array<[ModelRef, string]> = [
    [{ providerID: "openai", id: "gpt-6.3-astra", variant: "medium" }, "openai/gpt-6.3-astra#medium"],
    [{ providerID: "openai", id: "gpt-6.3-astra" }, "openai/gpt-6.3-astra"],
    [{ providerID: "claude-agent", id: "claude-fable-5-2[1m]", variant: "medium" }, "claude-agent/claude-fable-5-2[1m]#medium"],
    [{ providerID: "openrouter", id: "openai/gpt-6.3-astra", variant: "high" }, "openrouter/openai/gpt-6.3-astra#high"],
  ]
  cases.forEach(([model], i) => {
    h.onBusy({ kind: "open", id: `iv_v${i}`, sessionID: `ses_v${i}`, providerID: model.providerID, role: "subagent", atMs: nowMs, model })
  })
  h.flushSync()
  const rows = rowsOf(p, "busy")
  expect(rows).toHaveLength(4)
  for (let i = 0; i < cases.length; i++) expect(rows[i]!.model).toBe(cases[i]![1])
  h.close()
})

test("stores NULL for refs that are not valid routed cloud models, keeping the row", () => {
  const p = tmpPath()
  const logs: string[] = []
  const h = mk(p, { logs })
  const cases: Array<[ModelRef, string, string]> = [
    [{ providerID: "claude-agent", id: "misrefm9" }, "openai", "misrefm9"],                       // provider mismatch
    [{ providerID: "tier", id: "tierprovem9" }, "openai", "tierprovem9"],                           // tier provider
    [{ providerID: "openai", id: "tier/gptmarker9" }, "openai", "gptmarker9"],                      // tier namespace in the id
    [{ providerID: "claude-agent", id: "twosegm9/a" }, "claude-agent", "twosegm9"],                 // two segments, not openrouter
    [{ providerID: "openai", id: "hashm9#x" }, "openai", "hashm9"],                                 // # inside the id
    [{ providerID: "openai", id: "spacem9 gpt" }, "openai", "spacem9"],                             // whitespace
    [{ providerID: "openai", id: "urlm9://x" }, "openai", "urlm9"],                                 // URL-shaped
    [{ providerID: "openai", id: "emailm9@x" }, "openai", "emailm9"],                               // email-shaped
    [{ providerID: "openai", id: "sk-credm9ant" }, "openai", "credm9"],                             // credential-shaped id
    [{ providerID: "openai", id: "gpt-ok1", variant: "sk-variantcredm9" }, "openai", "variantcredm9"], // credential-shaped variant
    [{ providerID: "openai", id: "ses_sesshape123456" }, "openai", "sesshape123456"],               // session-id-shaped id
    [{ providerID: "openai", id: "longidm9" + "a".repeat(89) }, "openai", "longidm9"],              // id segment of 97
    [{ providerID: "openai", id: "gpt", variant: "longvarm9" + "v".repeat(24) }, "openai", "longvarm9"], // variant of 33
    [{ providerID: "openrouter", id: "overlenm9" + "a".repeat(87) + "/" + "b".repeat(96) }, "openrouter", "overlenm9"], // formatted > 160
  ]
  cases.forEach(([model, intervalProvider], i) => {
    h.onBusy({ kind: "open", id: `iv_bad${i}`, sessionID: `ses_bad${i}`, providerID: intervalProvider, role: "subagent", atMs: nowMs, model })
  })
  // component type checks come before formatting
  h.onBusy({ kind: "open", id: "iv_badtype", sessionID: "ses_badtype", providerID: "openai", role: "subagent", atMs: nowMs, model: { providerID: "openai", id: 42 as unknown as string } })
  h.flushSync()
  const rows = rowsOf(p, "busy")
  expect(rows).toHaveLength(cases.length + 1)
  for (const row of rows) {
    expect(row.model).toBeNull() // the row is kept; only the model is NULL
    expect(row.role).toBe("subagent")
    expect(String(row.provider)).toBeTruthy()
  }
  const text = JSON.stringify(rows) + "\n" + logs.join("\n")
  for (const [, , marker] of cases) expect(text).not.toContain(marker)
  h.close()
})

test("an absent model stores NULL and keeps the row", () => {
  const p = tmpPath()
  const h = mk(p)
  h.onBusy({ kind: "open", id: "iv_nomodel", sessionID: "ses_nomodel", providerID: "openai", role: "subagent", atMs: nowMs })
  h.onBusy({ kind: "open", id: "iv_withmodel", sessionID: "ses_wm", providerID: "openai", role: "subagent", atMs: nowMs, model: { providerID: "openai", id: "gpt-5", variant: "low" } })
  h.flushSync()
  const rows = rowsOf(p, "busy")
  expect(rows).toHaveLength(2)
  expect(rows[0]!.model).toBeNull()
  expect(rows[1]!.model).toBe("openai/gpt-5#low")
  h.close()
})

test("a rejected model value never reaches the logs", () => {
  const p = tmpPath()
  const logs: string[] = []
  const h = mk(p, { logs })
  h.onBusy({ kind: "open", id: "iv_bad1", sessionID: "ses_bad1", providerID: "openai", role: "subagent", atMs: nowMs, model: { providerID: "openai", id: "sk-logmarker9ant" } })
  h.onBusy({ kind: "open", id: "iv_bad2", sessionID: "ses_bad2", providerID: "openai", role: "subagent", atMs: nowMs, model: { providerID: "claude-agent", id: "mismatchlogm9" } })
  h.flushSync()
  const rows = rowsOf(p, "busy")
  h.close()
  expect(rows).toHaveLength(2)
  const text = logs.join("\n") + "\n" + JSON.stringify(rows)
  expect(text).not.toContain("logmarker9")
  expect(text).not.toContain("mismatchlogm9")
})

test("routed model refs never appear outside busy.model", () => {
  const p = tmpPath()
  const h = mk(p)
  h.onReading("openai", cloudState({ usedPct: 40, windows: [{ name: "weekly", usedPct: 40 }, { name: "testscope cap", usedPct: 6 }] }), nowMs)
  h.onBusy({ kind: "open", id: "iv_c1", sessionID: "ses_c1", providerID: "claude-agent", role: "subagent", atMs: nowMs, model: { providerID: "claude-agent", id: "claude-fable-5-2[1m]", variant: "medium" } })
  h.onBusy({ kind: "open", id: "iv_c2", sessionID: "ses_c2", providerID: "openai", role: "subagent", atMs: nowMs, model: { providerID: "openai", id: "gpt-6.3-astra", variant: "high" } })
  h.onBusy({ kind: "open", id: "iv_c3", sessionID: "ses_c3", providerID: "openai", role: "subagent", atMs: nowMs, model: { providerID: "openai", id: "ses_marker123456" } }) // rejected: session-shaped
  h.onBusy({ kind: "close", id: "iv_c1", atMs: nowMs + 1000, reason: "idle" })
  h.onEvent("openai", "mark_set", nowMs)
  h.flushSync()
  const busyRows = rowsOf(p, "busy")
  const busySansModel = busyRows.map((r) => ({ id: r.id, session_id: r.session_id, instance: r.instance, provider: r.provider, role: r.role, start_ms: r.start_ms, end_ms: r.end_ms, end_reason: r.end_reason }))
  const others = [...rowsOf(p, "readings"), ...rowsOf(p, "events"), ...rowsOf(p, "calibrations")]
  const everything = JSON.stringify({ busySansModel, others })
  expect(everything).not.toContain("gpt-6.3-astra")
  expect(everything).not.toContain("claude-fable")
  expect(everything).not.toContain("marker123456")
  expect(busyRows.find((r) => r.id === "iv_c1")!.model).toBe("claude-agent/claude-fable-5-2[1m]#medium")
  expect(busyRows.find((r) => r.id === "iv_c2")!.model).toBe("openai/gpt-6.3-astra#high")
  expect(busyRows.find((r) => r.id === "iv_c3")!.model).toBeNull()
  h.close()
})

// ---- revision 4: the additive v1 migration (busy.model without a version bump) ----

/** A populated pre-model v1 file: the old busy DDL, schema_version 1, one legacy interval + reading. */
const legacyV1Path = (): string => {
  const d = mkdtempSync(join(tmpdir(), "tier-router-history-"))
  dirs.push(d)
  const p = join(d, "consumption.sqlite")
  const db = new Database(p)
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS readings(read_at_ms INTEGER NOT NULL, ts_ms INTEGER NOT NULL, provider TEXT NOT NULL, window TEXT NOT NULL, used_pct REAL, resets_at_ms INTEGER, state TEXT NOT NULL, plan_key TEXT);
    CREATE INDEX IF NOT EXISTS readings_pw ON readings(provider, window, read_at_ms);
    CREATE TABLE IF NOT EXISTS busy(id TEXT PRIMARY KEY, session_id TEXT, instance TEXT NOT NULL, provider TEXT NOT NULL, role TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER, end_reason TEXT);
    CREATE INDEX IF NOT EXISTS busy_ps ON busy(provider, start_ms);
    CREATE INDEX IF NOT EXISTS busy_sid ON busy(session_id);
    CREATE TABLE IF NOT EXISTS events(ts_ms INTEGER NOT NULL, provider TEXT NOT NULL, kind TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS events_pt ON events(provider, ts_ms);
    CREATE TABLE IF NOT EXISTS calibrations(ts_ms INTEGER NOT NULL, provider TEXT NOT NULL, window TEXT NOT NULL, pct_per_subagent_h REAL NOT NULL, basis_h REAL NOT NULL, background_pct_h REAL NOT NULL, source TEXT NOT NULL);
    INSERT INTO meta(key, value) VALUES('schema_version', '1');
    INSERT INTO busy(id, session_id, instance, provider, role, start_ms, end_ms, end_reason) VALUES('iv_legacy', 'ses_legacy1', 'legacyinst', 'openai', 'subagent', ${T0 - HOUR}, ${T0 - HOUR / 2}, 'idle');
    INSERT INTO readings(read_at_ms, ts_ms, provider, window, used_pct, resets_at_ms, state, plan_key) VALUES(${T0}, ${T0}, 'openai', 'weekly', 42, ${T0 + DAY}, 'ok', 'plus');
  `)
  db.close()
  return p
}

const modelOf = (p: string, id: string): unknown => {
  const db = new Database(p, { readonly: true })
  // SELECT *: an un-migrated file has no model column at all, and a missing row must read undefined too.
  const row = db.query("SELECT * FROM busy WHERE id=?").get(id) as Record<string, unknown> | null
  db.close()
  return row === null ? undefined : row.model
}

test("migrates a populated pre-model v1 file on first open, keeping existing rows", () => {
  const p = legacyV1Path()
  const h = mk(p)
  h.onBusy({ kind: "open", id: "iv_new", sessionID: "ses_new1", providerID: "openai", role: "subagent", atMs: nowMs, model: { providerID: "openai", id: "gpt-6.3-astra", variant: "medium" } })
  h.flushSync()
  const rows = rowsOf(p, "busy")
  expect(rows).toHaveLength(2)
  const legacy = rows.find((r) => r.id === "iv_legacy")!
  expect(legacy.model).toBeNull() // the existing row is kept, its model NULL
  expect(legacy.end_reason).toBe("idle")
  expect(rows.find((r) => r.id === "iv_new")!.model).toBe("openai/gpt-6.3-astra#medium")
  expect(rowsOf(p, "readings")).toHaveLength(1) // the pre-existing reading survives
  h.close()
})

test("repeated opens are idempotent", () => {
  const p = legacyV1Path()
  const h = mk(p)
  h.onBusy({ kind: "open", id: "iv_a", sessionID: "ses_a", providerID: "openai", role: "subagent", atMs: nowMs, model: { providerID: "openai", id: "gpt-5" } })
  h.flushSync()
  h.close()
  const h2 = mk(p)
  h2.onBusy({ kind: "open", id: "iv_b", sessionID: "ses_b", providerID: "openai", role: "subagent", atMs: nowMs, model: { providerID: "openai", id: "gpt-6" } })
  h2.flushSync()
  const rows = rowsOf(p, "busy")
  expect(rows).toHaveLength(3) // the legacy fixture row + iv_a + iv_b
  expect(rows.find((r) => r.id === "iv_a")!.model).toBe("openai/gpt-5")
  expect(rows.find((r) => r.id === "iv_b")!.model).toBe("openai/gpt-6")
  h2.close()
})

test("old-style inserts without the model column still work after migration", () => {
  const p = legacyV1Path()
  const h = mk(p)
  h.onBusy({ kind: "open", id: "iv_m", sessionID: "ses_m", providerID: "openai", role: "subagent", atMs: nowMs, model: { providerID: "openai", id: "gpt-5" } })
  h.flushSync() // the migration ran
  const db = new Database(p)
  db.query("INSERT INTO busy(id, session_id, instance, provider, role, start_ms, end_ms, end_reason) VALUES('iv_oldstyle', 'ses_old', 'oldstyle', 'openai', 'subagent', ?, NULL, NULL)")
    .run(nowMs - 1000)
  db.close()
  const rows = rowsOf(p, "busy")
  expect(rows).toHaveLength(3) // the legacy fixture row + iv_m + iv_oldstyle
  expect(rows.find((r) => r.id === "iv_oldstyle")!.model).toBeNull()
  h.close()
})

test("a transient lock during migration retries, not fails", () => {
  const p = legacyV1Path()
  const logs: string[] = []
  const h = mk(p, { logs })
  const blocker = new Database(p)
  blocker.exec("BEGIN IMMEDIATE")
  try {
    h.onBusy({ kind: "open", id: "iv_lock", sessionID: "ses_lock", providerID: "openai", role: "subagent", atMs: nowMs, model: { providerID: "openai", id: "gpt-5" } })
    h.flushSync() // the open hits the lock: nothing written, the queue survives
    expect(modelOf(p, "iv_lock")).toBeUndefined()
    expect(logs.some((l) => l.includes("consumption history disabled"))).toBe(false)
    blocker.exec("ROLLBACK")
    h.flushSync() // the retry: the migration completes and the row lands
    expect(modelOf(p, "iv_lock")).toBe("openai/gpt-5")
  } finally {
    try { blocker.exec("ROLLBACK") } catch { /* already rolled back in the try block */ }
    blocker.close()
    h.close()
  }
})

// ---- review fix pass (qa-deep, revision-4 release): Importants 1–6 + re-graded window names ----

test("an existing parent directory keeps its permissions; only recorder-created ones become private", () => {
  const d = mkdtempSync(join(tmpdir(), "tier-router-history-"))
  dirs.push(d)
  const parent = join(d, "owned-by-someone-else")
  mkdirSync(parent)
  chmodSync(parent, 0o750)
  const p = join(parent, "h.sqlite")
  const h = mk(p)
  h.onReading("openai", cloudState({ usedPct: 10, windows: [weeklyWin(10)] }), nowMs)
  h.flushSync()
  expect(statSync(parent).mode & 0o777).toBe(0o750) // preserved — not the recorder's directory to tighten
  expect(statSync(p).mode & 0o777).toBe(0o600)
  h.close()
  const d2 = mkdtempSync(join(tmpdir(), "tier-router-history-"))
  dirs.push(d2)
  const fresh = join(d2, "recorder-owned")
  const h2 = mk(join(fresh, "h.sqlite"))
  h2.onReading("openai", cloudState({ usedPct: 10, windows: [weeklyWin(10)] }), nowMs)
  h2.flushSync()
  expect(statSync(fresh).mode & 0o777).toBe(0o700) // a directory the recorder creates is still private
  h2.close()
})

test("a null or hostile model ref stores NULL without throwing", () => {
  const p = tmpPath()
  const logs: string[] = []
  const h = mk(p, { logs })
  let reads = 0
  const flipRef = { providerID: "openai", variant: "low", get id() { reads++; return reads === 1 ? "gpt-ok" : "sk-fake" } } as unknown as ModelRef
  h.onBusy({ kind: "open", id: "iv_null", sessionID: "ses_null", providerID: "openai", role: "subagent", atMs: nowMs, model: null as unknown as ModelRef })
  h.onBusy({ kind: "open", id: "iv_throw", sessionID: "ses_throw", providerID: "openai", role: "subagent", atMs: nowMs, model: { get providerID() { throw new Error("hostile getter") }, id: "x" } as unknown as ModelRef })
  h.onBusy({ kind: "open", id: "iv_flip", sessionID: "ses_flip", providerID: "openai", role: "subagent", atMs: nowMs, model: flipRef })
  h.flushSync()
  const rows = rowsOf(p, "busy")
  expect(rows).toHaveLength(3)
  expect(rows.find((r) => r.id === "iv_null")!.model).toBeNull()
  expect(rows.find((r) => r.id === "iv_throw")!.model).toBeNull()
  expect(rows.find((r) => r.id === "iv_flip")!.model).toBe("openai/gpt-ok#low") // what was validated is what is stored
  expect(logs.join("\n")).not.toContain("sk-fake")
  h.close()
})

test("the [1m] suffix cannot smuggle a reserved or session-shaped component past the exclusions", () => {
  const p = tmpPath()
  const h = mk(p)
  const cases: Array<[ModelRef, string]> = [
    [{ providerID: "openai", id: "ses_probe123[1m]" }, "openai"],
    [{ providerID: "openai", id: "tier[1m]" }, "openai"],
    [{ providerID: "openrouter", id: "x/ses_probe123[1m]" }, "openrouter"],
    [{ providerID: "openrouter", id: "x/tier[1m]" }, "openrouter"],
    [{ providerID: "claude-agent", id: "sk-probe[1m]" }, "claude-agent"],
  ]
  cases.forEach(([model, providerID], i) => {
    h.onBusy({ kind: "open", id: `iv_1m${i}`, sessionID: `ses_1m${i}`, providerID, role: "subagent", atMs: nowMs, model })
  })
  // the legitimate [1m] ref still stores
  h.onBusy({ kind: "open", id: "iv_1m_ok", sessionID: "ses_1m_ok", providerID: "claude-agent", role: "subagent", atMs: nowMs, model: { providerID: "claude-agent", id: "claude-fable-5-2[1m]", variant: "medium" } })
  h.flushSync()
  const rows = rowsOf(p, "busy")
  expect(rows).toHaveLength(6)
  for (let i = 0; i < cases.length; i++) expect(rows.find((r) => r.id === `iv_1m${i}`)!.model).toBeNull()
  expect(rows.find((r) => r.id === "iv_1m_ok")!.model).toBe("claude-agent/claude-fable-5-2[1m]#medium")
  h.close()
})

test("scoped window keys and plan keys reject session- and credential-shaped values", () => {
  const p = tmpPath()
  const h = mk(p)
  const st = cloudState({
    usedPct: 40,
    planKey: "ses_probe123", // session-shaped plan key → NULL
    windows: [
      { name: "ses_probe123 cap", usedPct: 10 }, // scoped key smuggles a session id → dropped
      { name: "sk-test cap", usedPct: 10 },      // credential-shaped scoped key → dropped
      { name: "fable cap", usedPct: 6 },         // the legitimate scoped name survives
    ],
  })
  h.onReading("claude-agent", st, nowMs)
  h.flushSync()
  const rows = rowsOf(p, "readings")
  const windows = rows.map((r) => String(r.window))
  expect(windows).toContain("fable cap")
  expect(windows).not.toContain("ses_probe123 cap")
  expect(windows).not.toContain("sk-test cap")
  expect(rows.length).toBeGreaterThan(0)
  expect(rows.every((r) => r.plan_key === null)).toBe(true)
  h.close()
})

test("openai's source-generated window names survive the allowlist", () => {
  const p = tmpPath()
  const h = mk(p)
  const st = cloudState({ usedPct: 30, windows: [{ name: "primary", usedPct: 30 }, { name: "secondary", usedPct: 20 }, { name: "24-hour", usedPct: 15 }, { name: "168-hour", usedPct: 10 }] })
  h.onReading("openai", st, nowMs)
  h.flushSync()
  const windows = rowsOf(p, "readings").map((r) => String(r.window))
  expect(windows).toContain("primary")
  expect(windows).toContain("secondary")
  expect(windows).toContain("24-hour")
  expect(windows).toContain("168-hour")
  expect(windows).toContain("overall")
  h.close()
})

test("a cloud_off close-out open skips retention pruning; the next cloud-on flush runs it", () => {
  const p = legacyV1Path()
  { // expired rows: older than the 90-day retention
    const db = new Database(p)
    const old = T0 - 100 * DAY
    db.query("INSERT INTO busy(id, session_id, instance, provider, role, start_ms, end_ms, end_reason) VALUES('iv_expired', NULL, 'expired', 'openai', 'subagent', ?, ?, 'idle')").run(old, old + 1000)
    db.query("INSERT INTO readings(read_at_ms, ts_ms, provider, window, used_pct, resets_at_ms, state, plan_key) VALUES(?,?,?,?,?,?,?,?)").run(old, old, "openai", "weekly", 50, old + DAY, "ok", null)
    db.close()
  }
  let cloud = true
  const logs: string[] = []
  const h = createHistory({ path: p, cloudOn: () => cloud, now: clock, instanceId: "closeout", maxRunningMs: 2 * HOUR, seeds: { weekly: 3, fiveHour: 8 }, log: (l) => logs.push(l) })
  h.onBusy({ kind: "open", id: "iv_q", sessionID: "ses_q", providerID: "openai", role: "subagent", atMs: nowMs, model: { providerID: "openai", id: "gpt-5" } })
  cloud = false // flipped before any flush
  h.onBusy({ kind: "close", id: "iv_q", atMs: nowMs + 1000, reason: "cloud_off" })
  h.flushSync() // the close-out opens the DB: schema + migration (needed for the write), NO pruning
  const rows = rowsOf(p, "busy")
  expect(rows.find((r) => r.id === "iv_q")!.end_reason).toBe("cloud_off")
  expect(rows.find((r) => r.id === "iv_q")!.model).toBe("openai/gpt-5")
  expect(rows.find((r) => r.id === "iv_expired")).toBeDefined() // pruning deferred, not run
  const check = new Database(p, { readonly: true })
  expect(check.query("SELECT name FROM pragma_table_info('busy') WHERE name='model'").get()).toBeDefined() // migration ran (ledgered ruling: needed for the write)
  check.close()
  cloud = true
  h.flushSync() // cloud back on: the deferred prune runs
  const rows2 = rowsOf(p, "busy")
  expect(rows2.find((r) => r.id === "iv_expired")).toBeUndefined()
  expect(rows2.find((r) => r.id === "iv_q")).toBeDefined()
  h.close()
})

// ---- release follow-ups: bounded validation, migration race (review round) ----

test("the model validation is bounded and its accept boundary is exact", () => {
  const p = tmpPath()
  const h = mk(p)
  // formatted = provider + "/" + id: "openrouter" (10) + "/" + 96 + "/" + 52 = exactly 160 → stored
  h.onBusy({ kind: "open", id: "iv_cap_ok", sessionID: "ses_cap_ok", providerID: "openrouter", role: "subagent", atMs: nowMs, model: { providerID: "openrouter", id: "a".repeat(96) + "/" + "b".repeat(52) } })
  // one char more → 161 → NULL
  h.onBusy({ kind: "open", id: "iv_cap_over", sessionID: "ses_cap_over", providerID: "openrouter", role: "subagent", atMs: nowMs, model: { providerID: "openrouter", id: "a".repeat(96) + "/" + "b".repeat(53) } })
  // a pathological id never stores (and the guard rejects it before any split or pattern scan)
  h.onBusy({ kind: "open", id: "iv_huge", sessionID: "ses_huge", providerID: "openai", role: "subagent", atMs: nowMs, model: { providerID: "openai", id: "x".repeat(200_000) } })
  h.flushSync()
  const rows = rowsOf(p, "busy")
  expect(rows.find((r) => r.id === "iv_cap_ok")!.model).toBe(`openrouter/${"a".repeat(96)}/${"b".repeat(52)}`)
  expect(rows.find((r) => r.id === "iv_cap_over")!.model).toBeNull()
  expect(rows.find((r) => r.id === "iv_huge")!.model).toBeNull()
  h.close()
})

test("concurrent recorders on one legacy file migrate it once and keep every row", () => {
  const p = legacyV1Path()
  const mkWriter = (inst: string) => createHistory({ path: p, cloudOn: () => true, now: clock, instanceId: inst, maxRunningMs: 2 * HOUR, seeds: { weekly: 3, fiveHour: 8 }, log: () => {} })
  const writers = ["w1", "w2", "w3"].map(mkWriter)
  writers.forEach((h, i) => h.onBusy({ kind: "open", id: `iv_w${i}`, sessionID: `ses_w${i}`, providerID: "openai", role: "subagent", atMs: nowMs, model: { providerID: "openai", id: `gpt-w${i}` } }))
  writers.forEach((h) => h.flushSync()) // the opens race the migration: one ALTERs, the others see the column under lock
  writers.forEach((h) => h.close())
  const rows = rowsOf(p, "busy")
  expect(rows).toHaveLength(4) // the legacy fixture row + three writers
  for (let i = 0; i < 3; i++) expect(rows.find((r) => r.id === `iv_w${i}`)!.model).toBe(`openai/gpt-w${i}`)
  const check = new Database(p, { readonly: true })
  expect((check.query("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check).toBe("ok")
  check.close()
})

// ---- a reboot cuts intervals off (docs/superpowers/specs/2026-12-24-off-hours-design.md) ----

const BOOT_A = "11111111-1111-4111-8111-111111111111"
const BOOT_B = "22222222-2222-4222-8222-222222222222"
const mkBoot = (p: string, boot: { id: string; atMs: number } | undefined, instanceId = "inst0000000000001"): History =>
  createHistory({ path: p, cloudOn: () => true, now: clock, instanceId, maxRunningMs: 2 * HOUR, seeds: { weekly: 3, fiveHour: 8 }, log: () => {}, boot: () => boot })
const openBusy = (h: History, id: string, atMs: number) =>
  h.onBusy({ kind: "open", id, sessionID: "ses_abc", providerID: "openai", role: "subagent", atMs })
const reading = (h: History, usedPct: number, atMs: number) => {
  nowMs = atMs
  h.onReading("openai", cloudState({ usedPct, windows: [weeklyWin(usedPct, T0 + 3 * DAY)] }), atMs)
}
const busyRow = (p: string, id: string) => rowsOf(p, "busy").find((r) => r.id === id)!
const bootIdOf = (p: string) => rowsOf(p, "meta").find((r) => r.key === "boot_id")?.value

/** An evening that ends with the machine going off: "early" runs past the crash bound, "late" is cut off. */
const evening = (p: string, boot: { id: string; atMs: number } | undefined): void => {
  nowMs = T0
  const h = mkBoot(p, boot)
  openBusy(h, "early", T0)
  openBusy(h, "done", T0)
  h.onBusy({ kind: "close", id: "done", atMs: T0 + HOUR, reason: "idle" })
  reading(h, 10, T0 + 3 * HOUR)
  openBusy(h, "late", T0 + 2.5 * HOUR)
  h.flushSync() // no close(): the machine just goes off
}

test("reboot: a new boot id closes what the last boot left open at the last observation, within the crash bound", () => {
  const p = tmpPath()
  evening(p, { id: BOOT_A, atMs: T0 - HOUR })
  expect(bootIdOf(p)).toBe(BOOT_A)
  const boot = { id: BOOT_B, atMs: T0 + 12 * HOUR }
  const h = mkBoot(p, boot)
  nowMs = T0 + 13 * HOUR
  openBusy(h, "morning", nowMs)
  h.flushSync()
  expect(busyRow(p, "late")).toMatchObject({ end_ms: T0 + 3 * HOUR, end_reason: "reboot" })
  expect(busyRow(p, "early")).toMatchObject({ end_ms: T0 + 2 * HOUR, end_reason: "reboot" }) // start + maxRunning
  expect(busyRow(p, "done")).toMatchObject({ end_ms: T0 + HOUR, end_reason: "idle" })
  expect(busyRow(p, "morning")).toMatchObject({ end_ms: null, end_reason: null })
  expect(bootIdOf(p)).toBe(BOOT_B)
  // The cut itself, for calibration: the last observation, whatever the crash bound made of the ends.
  expect(rowsOf(p, "events").filter((e) => e.kind === "reboot")).toEqual([{ ts_ms: T0 + 3 * HOUR, provider: "openai", kind: "reboot" }])
  h.close()
})

test("reboot: rows another instance wrote after the boot stay open and are no evidence of the evening", () => {
  const p = tmpPath()
  evening(p, { id: BOOT_A, atMs: T0 - HOUR })
  const old = mkBoot(p, undefined, "inst0000000000002") // an older build: it knows no boot id
  nowMs = T0 + 12.5 * HOUR
  openBusy(old, "live", nowMs)
  reading(old, 12, T0 + 12.6 * HOUR)
  old.flushSync()
  const h = mkBoot(p, { id: BOOT_B, atMs: T0 + 12 * HOUR })
  reading(h, 13, T0 + 13 * HOUR)
  h.flushSync()
  expect(busyRow(p, "live")).toMatchObject({ end_ms: null })
  expect(busyRow(p, "late")).toMatchObject({ end_ms: T0 + 3 * HOUR, end_reason: "reboot" })
  h.close(); old.close()
})

test("reboot: a second instance of the same boot closes nothing", () => {
  const p = tmpPath()
  const boot = { id: BOOT_A, atMs: T0 - HOUR }
  evening(p, boot)
  const h = mkBoot(p, boot, "inst0000000000002")
  reading(h, 20, T0 + 4 * HOUR)
  h.flushSync()
  expect(busyRow(p, "late")).toMatchObject({ end_ms: null })
  h.close()
})

test("reboot: the first run only stores the id; an unreadable or malformed one does nothing", () => {
  const p = tmpPath()
  evening(p, undefined)
  expect(bootIdOf(p)).toBeUndefined()
  for (const boot of [undefined, { id: "not a boot id", atMs: T0 + 12 * HOUR }, { id: BOOT_B, atMs: T0 + 12 * HOUR }]) {
    const h = mkBoot(p, boot)
    reading(h, 30, nowMs + HOUR)
    h.flushSync()
    h.close()
    expect(busyRow(p, "late")).toMatchObject({ end_ms: null })
  }
  expect(bootIdOf(p)).toBe(BOOT_B)
})

test("reboot: the machine's own boot is readable here", () => {
  const boot = linuxBoot()
  if (process.platform !== "linux") return expect(boot).toBeUndefined()
  expect(boot!.id).toMatch(/^[0-9a-f-]{36}$/)
  expect(boot!.atMs).toBeLessThanOrEqual(Date.now())
})
