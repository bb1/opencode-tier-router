import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync, statSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { createHistory, type History } from "../src/history.ts"
import type { ProviderState } from "../src/types.ts"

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