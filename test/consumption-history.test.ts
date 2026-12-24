import { afterAll, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { calibrationAt, run } from "../scripts/consumption-history.ts"
import { calibrate, type BusyRow, type ReadingRow } from "../src/burn.ts"
import { createHistory } from "../src/history.ts"
import { DEFAULT_FIVE_HOUR_PCT_PER_SLOT_H, DEFAULT_PCT_PER_SLOT_H, FIVE_HOUR_PCT_PER_SLOT_H, WEEKLY_PCT_PER_SLOT_H } from "../src/pacing.ts"

// ---- fixtures ----

const T0 = Date.parse("2026-12-15T12:00:00Z")
const MIN = 60_000
const HOUR = 3_600_000

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/**
 * A fixture DB: createHistory materialises the schema (one flush of a schema-seed event no query
 * asks for), then direct inserts shape the rows the tests need.
 */
const fixture = () => {
  const dir = mkdtempSync(join(tmpdir(), "tier-router-reader-"))
  dirs.push(dir)
  const path = join(dir, "consumption.sqlite")
  const h = createHistory({
    path,
    cloudOn: () => true,
    now: () => T0,
    instanceId: "fixture",
    maxRunningMs: 120 * MIN,
    seeds: { weekly: DEFAULT_PCT_PER_SLOT_H, fiveHour: DEFAULT_FIVE_HOUR_PCT_PER_SLOT_H },
    log: () => {},
  })
  h.onEvent("schema-seed", "mark_set", T0)
  h.flushSync()
  h.close()
  const db = new Database(path)
  const insertReading = (r: { at: number; provider: string; window: string; usedPct?: number; resetsAtMs?: number; state?: string; planKey?: string }) =>
    db
      .query("INSERT INTO readings(read_at_ms, ts_ms, provider, window, used_pct, resets_at_ms, state, plan_key) VALUES(?,?,?,?,?,?,?,?)")
      .run(r.at, r.at, r.provider, r.window, r.usedPct ?? null, r.resetsAtMs ?? null, r.state ?? "ok", r.planKey ?? null)
  const insertBusy = (r: { id: string; provider: string; role: string; startMs: number; endMs?: number; endReason?: string; sessionId?: string; model?: string | null }) =>
    db
      .query("INSERT INTO busy(id, session_id, instance, provider, role, start_ms, end_ms, end_reason, model) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(r.id, r.sessionId ?? null, "fixture", r.provider, r.role, r.startMs, r.endMs ?? null, r.endReason ?? null, r.model ?? null)
  const insertEvent = (r: { at: number; provider: string; kind: string }) =>
    db.query("INSERT INTO events(ts_ms, provider, kind) VALUES(?,?,?)").run(r.at, r.provider, r.kind)
  return { dir, path, db, insertReading, insertBusy, insertEvent }
}

/** Run the script with a fixed clock; collect its output lines. */
const cli = (argv: string[], now = T0) => {
  const out: string[] = []
  const code = run(argv, (l) => out.push(l), () => now)
  return { code, text: out.join("\n") }
}

const jsonOf = <T>(text: string): T => JSON.parse(text) as T

// ---- the tests ----

test("a missing or empty file prints 'no history yet' and exits 0, creating nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "tier-router-reader-"))
  dirs.push(dir)
  const missing = join(dir, "nope.sqlite")
  const m = cli(["--path", missing])
  expect(m.code).toBe(0)
  expect(m.text).toContain("no history yet")
  expect(existsSync(missing)).toBe(false) // read-only: it never creates the file
  const empty = join(dir, "empty.sqlite")
  writeFileSync(empty, "")
  const e = cli(["--path", empty])
  expect(e.code).toBe(0)
  expect(e.text).toContain("no history yet")
})

test("the default view is the readings time table; --provider, --since/--until and --json filter it", () => {
  const f = fixture()
  const R = T0 + 3 * 24 * HOUR
  f.insertReading({ at: T0 - 2 * HOUR, provider: "openai", window: "weekly", usedPct: 10, resetsAtMs: R, planKey: "plus" })
  f.insertReading({ at: T0 - HOUR, provider: "openai", window: "5-hour", usedPct: 20, resetsAtMs: T0 + 4 * HOUR })
  f.insertReading({ at: T0, provider: "claude-agent", window: "weekly", usedPct: 30, resetsAtMs: R })
  const all = jsonOf<Array<Record<string, unknown>>>(cli(["--path", f.path, "--json"]).text)
  expect(all).toHaveLength(3)
  expect(all[2]).toMatchObject({ provider: "claude-agent", window: "weekly", state: "ok" })
  expect(typeof all[2]!.readAt).toBe("string")
  expect(all[2]!.ageMin).toBe(0)
  const oai = jsonOf<Array<Record<string, unknown>>>(cli(["--path", f.path, "--json", "--provider", "openai"]).text)
  expect(oai).toHaveLength(2)
  // --since takes ISO or ms; both carve the same window.
  const sinceMs = jsonOf<Array<unknown>>(cli(["--path", f.path, "--json", "--since", String(T0 - 90 * MIN)]).text)
  const sinceIso = jsonOf<Array<unknown>>(cli(["--path", f.path, "--json", "--since", "2026-12-15T11:00:00Z"]).text)
  expect(sinceMs).toHaveLength(2)
  expect(sinceIso).toHaveLength(2)
  const until = jsonOf<Array<unknown>>(cli(["--path", f.path, "--json", "--until", String(T0 - 90 * MIN)]).text)
  expect(until).toHaveLength(1)
  // The table view names the providers and windows.
  const table = cli(["--path", f.path]).text
  expect(table).toContain("openai")
  expect(table).toContain("weekly")
})

test("--busy aggregates subagent and primary hours per provider per day, without session ids", () => {
  const f = fixture()
  f.insertBusy({ id: "b1", provider: "openai", role: "subagent", startMs: T0 - 4 * HOUR, endMs: T0 - 2 * HOUR, endReason: "idle", sessionId: "ses_secret1" })
  f.insertBusy({ id: "b2", provider: "openai", role: "subagent", startMs: T0 - HOUR, endMs: T0, endReason: "idle" })
  f.insertBusy({ id: "b3", provider: "openai", role: "primary", startMs: T0 - 30 * MIN, endMs: T0, endReason: "idle" })
  // An open interval counts to now, capped at maxRunningMs: 5h old → 2h counted.
  f.insertBusy({ id: "b4", provider: "claude-agent", role: "subagent", startMs: T0 - 5 * HOUR, sessionId: "ses_secret2" })
  const rows = jsonOf<Array<{ provider: string; day: string; subagentH: number; primaryH: number }>>(cli(["--path", f.path, "--json", "--busy"]).text)
  const oai = rows.find((r) => r.provider === "openai")!
  expect(oai.subagentH).toBeCloseTo(3, 6)
  expect(oai.primaryH).toBeCloseTo(0.5, 6)
  expect(oai.day).toBe("2026-12-15")
  const cl = rows.find((r) => r.provider === "claude-agent")!
  expect(cl.subagentH).toBeCloseTo(2, 6) // capped at maxRunningMs
  // Revision 3: the aggregate never carries session ids.
  const text = cli(["--path", f.path, "--busy"]).text
  expect(text).not.toContain("ses_secret1")
  expect(text).not.toContain("ses_secret2")
})

test("--intervals exports the raw rows with the session id; --busy does not carry it", () => {
  const f = fixture()
  f.insertBusy({ id: "b1", provider: "openai", role: "subagent", startMs: T0 - 2 * HOUR, endMs: T0 - HOUR, endReason: "moved", sessionId: "ses_abc123" })
  f.insertBusy({ id: "b2", provider: "openai", role: "primary", startMs: T0 - 30 * MIN }) // open
  const rows = jsonOf<Array<Record<string, unknown>>>(cli(["--path", f.path, "--json", "--intervals"]).text)
  expect(rows).toHaveLength(2)
  const closed = rows.find((r) => r.endReason === "moved")!
  expect(closed).toMatchObject({ provider: "openai", role: "subagent", sessionId: "ses_abc123", instance: "fixture" })
  const open = rows.find((r) => r.id === "b2")!
  expect(open.end).toBeNull()
  expect(cli(["--path", f.path, "--busy"]).text).not.toContain("ses_abc123")
})

test("--events shows the mark and contradiction story", () => {
  const f = fixture()
  f.insertEvent({ at: T0 - HOUR, provider: "claude-agent", kind: "mark_set" })
  f.insertEvent({ at: T0 - 50 * MIN, provider: "claude-agent", kind: "quota_error" })
  f.insertEvent({ at: T0 - 40 * MIN, provider: "claude-agent", kind: "contradiction_set" })
  f.insertEvent({ at: T0 - 30 * MIN, provider: "claude-agent", kind: "recovery_verified" })
  const rows = jsonOf<Array<{ kind: string; provider: string }>>(cli(["--path", f.path, "--json", "--events", "--provider", "claude-agent"]).text)
  expect(rows.map((r) => r.kind)).toEqual(["mark_set", "quota_error", "contradiction_set", "recovery_verified"])
  const other = jsonOf<Array<unknown>>(cli(["--path", f.path, "--json", "--events", "--provider", "openai"]).text)
  expect(other).toHaveLength(0)
})

test("--calibration runs the same burn.calibrate over the rows at --at", () => {
  const f = fixture()
  const AT = T0
  // Ten hours of weekly readings (+1.5% every 30 min) under ten hours of subagent busy time.
  for (let i = 20; i >= 0; i--) {
    f.insertReading({ at: AT - i * 30 * MIN, provider: "openai", window: "weekly", usedPct: (20 - i) * 1.5, resetsAtMs: AT + 3 * 24 * HOUR, planKey: "plus" })
  }
  for (let i = 0; i < 10; i++) {
    f.insertBusy({ id: `b${i}`, provider: "openai", role: "subagent", startMs: AT - (10 - i) * HOUR, endMs: AT - (9 - i) * HOUR, endReason: "idle" })
  }
  // The script's replay equals calibrate() run by hand over the same rows, at the same --at.
  const cal = calibrationAt(f.db, { provider: undefined, sinceMs: undefined, untilMs: undefined, at: AT, maxRunningMs: 120 * MIN })
  const readings = (f.db.query("SELECT read_at_ms, provider, window, used_pct, resets_at_ms, state, plan_key FROM readings WHERE read_at_ms <= ? ORDER BY read_at_ms").all(AT) as Array<{
    read_at_ms: number; provider: string; window: string; used_pct: number | null; resets_at_ms: number | null; state: string; plan_key: string | null
  }>).map(
    (r): ReadingRow => ({
      readAtMs: r.read_at_ms, provider: r.provider, window: r.window,
      ...(r.used_pct === null ? {} : { usedPct: r.used_pct }), ...(r.resets_at_ms === null ? {} : { resetsAtMs: r.resets_at_ms }),
      state: r.state as ReadingRow["state"], ...(r.plan_key === null ? {} : { planKey: r.plan_key }),
    }),
  )
  const busy = (f.db.query("SELECT provider, role, start_ms, end_ms FROM busy WHERE start_ms <= ? AND (end_ms IS NULL OR end_ms <= ?) ORDER BY start_ms").all(AT, AT) as Array<{
    provider: string; role: string; start_ms: number; end_ms: number | null
  }>).map((r): BusyRow => ({ provider: r.provider, role: r.role as BusyRow["role"], startMs: r.start_ms, ...(r.end_ms === null ? {} : { endMs: r.end_ms }) }))
  const direct = calibrate({
    readings, busy, now: AT, maxRunningMs: 120 * MIN,
    seeds: { weekly: DEFAULT_PCT_PER_SLOT_H, fiveHour: DEFAULT_FIVE_HOUR_PCT_PER_SLOT_H },
    overrides: { weekly: WEEKLY_PCT_PER_SLOT_H, fiveHour: FIVE_HOUR_PCT_PER_SLOT_H },
  })
  expect(cal).toEqual(direct)
  // The fixture is rich enough to be measured, not a seed.
  const rows = jsonOf<Array<{ provider: string; window: string; pctPerSubagentH: number; basisH: number; source: string }>>(
    cli(["--path", f.path, "--json", "--calibration", "--at", String(AT)]).text,
  )
  const weekly = rows.find((r) => r.provider === "openai" && r.window === "weekly")!
  expect(weekly.source).toBe("measured")
  expect(weekly.basisH).toBeGreaterThan(0)
})

test("--landing: a window that lands at the reset, one that runs dry early, and the 5-hour cap", () => {
  const f = fixture()
  const R = T0 + 24 * HOUR
  // openai weekly: 99.5% ten minutes before the reset → landed ±30m.
  for (const s of [
    { off: 300, pct: 50 }, { off: 240, pct: 70 }, { off: 120, pct: 85 }, { off: 30, pct: 95 }, { off: 10, pct: 99.5 }, { off: 2, pct: 100 },
  ]) {
    f.insertReading({ at: R - s.off * MIN, provider: "openai", window: "weekly", usedPct: s.pct, resetsAtMs: R })
  }
  // claude weekly: dry five hours early.
  const R2 = T0 + 48 * HOUR
  for (const s of [{ off: 600, pct: 60 }, { off: 420, pct: 80 }, { off: 300, pct: 100 }, { off: 120, pct: 100 }]) {
    f.insertReading({ at: R2 - s.off * MIN, provider: "claude-agent", window: "weekly", usedPct: s.pct, resetsAtMs: R2 })
  }
  // claude 5-hour: the threshold is the provider's cap (80), reached five minutes out → landed.
  const R3 = T0 + 5 * HOUR
  f.insertReading({ at: R3 - 60 * MIN, provider: "claude-agent", window: "5-hour", usedPct: 40, resetsAtMs: R3 })
  f.insertReading({ at: R3 - 5 * MIN, provider: "claude-agent", window: "5-hour", usedPct: 80, resetsAtMs: R3 })
  const rows = jsonOf<Array<{ provider: string; window: string; firstHitAt: string | null; minutesBeforeReset: number | null; lastUsedPct: number | null; verdict: string }>>(
    cli(["--path", f.path, "--json", "--landing"]).text,
  )
  expect(rows).toHaveLength(3)
  const oaiW = rows.find((r) => r.provider === "openai" && r.window === "weekly")!
  expect(oaiW.minutesBeforeReset).toBe(10)
  expect(oaiW.lastUsedPct).toBe(100)
  expect(oaiW.verdict).toContain("landed")
  const clW = rows.find((r) => r.provider === "claude-agent" && r.window === "weekly")!
  expect(clW.minutesBeforeReset).toBe(300)
  expect(clW.verdict).toContain("early")
  const cl5 = rows.find((r) => r.provider === "claude-agent" && r.window === "5-hour")!
  expect(cl5.minutesBeforeReset).toBe(5)
  expect(cl5.verdict).toContain("landed")
})

test("--landing treats reset timestamps within 2 minutes as one window instance (jitter)", () => {
  const f = fixture()
  const R = T0 + 24 * HOUR
  // One weekly instance whose reset timestamp jitters by milliseconds across readings — the same
  // 2-minute rule the calibration uses (source timestamps jitter; Claude's by microseconds).
  f.insertReading({ at: R - 120 * MIN, provider: "openai", window: "weekly", usedPct: 50, resetsAtMs: R })
  f.insertReading({ at: R - 60 * MIN, provider: "openai", window: "weekly", usedPct: 80, resetsAtMs: R + 900 })
  f.insertReading({ at: R - 10 * MIN, provider: "openai", window: "weekly", usedPct: 99.5, resetsAtMs: R + 300 })
  // A genuinely different instance a week later.
  f.insertReading({ at: R + 24 * HOUR, provider: "openai", window: "weekly", usedPct: 5, resetsAtMs: R + 7 * 24 * HOUR })
  const rows = jsonOf<Array<{ resetAt: string; minutesBeforeReset: number | null; verdict: string }>>(cli(["--path", f.path, "--json", "--landing"]).text)
  expect(rows).toHaveLength(2) // jitter does not split the first instance; the week-later reset is one
  const first = rows.find((r) => r.resetAt === new Date(R).toISOString())!
  expect(first.minutesBeforeReset).toBe(10)
  expect(first.verdict).toContain("landed")
  const second = rows.find((r) => r.resetAt === new Date(R + 7 * 24 * HOUR).toISOString())!
  expect(second.minutesBeforeReset).toBeNull()
  expect(second.verdict).toContain("not reached")
})

test("an unknown or incomplete argument is an error", () => {
  expect(cli(["--bogus"]).code).toBe(1)
  expect(cli(["--path"]).code).toBe(1)
  expect(cli(["--busy", "--intervals"]).code).toBe(1)
  expect(cli(["--at", "soon"]).code).toBe(1)
})

test("--calibration includes intervals that straddle --at: they were open at the replay time", () => {
  const f = fixture()
  const AT = T0
  // Steady weekly burn: one reading per hour up to the replay point, four closed 1h subagent
  // intervals, plus a fifth interval that starts BEFORE the replay point and closes AFTER it. At
  // --at that fifth interval is open (mid-flight), so calibrate's crash cap — not the reader —
  // must bound it. The old predicate dropped it entirely.
  const readingsIn: ReadingRow[] = []
  for (let i = 0; i <= 8; i++) {
    const at = AT - (8 - i) * HOUR
    f.insertReading({ at, provider: "openai", window: "weekly", usedPct: (i + 1) * 2, resetsAtMs: AT + 3 * 24 * HOUR, planKey: "plus" })
    readingsIn.push({ readAtMs: at, provider: "openai", window: "weekly", usedPct: (i + 1) * 2, resetsAtMs: AT + 3 * 24 * HOUR, state: "ok", planKey: "plus" })
  }
  const baseBusy: BusyRow[] = []
  for (let i = 0; i < 4; i++) {
    const startMs = AT - (5 - i) * HOUR
    const endMs = AT - (4 - i) * HOUR
    f.insertBusy({ id: `s${i}`, provider: "openai", role: "subagent", startMs, endMs, endReason: "idle" })
    baseBusy.push({ provider: "openai", role: "subagent", startMs, endMs })
  }
  f.insertBusy({ id: "straddle", provider: "openai", role: "subagent", startMs: AT - 0.5 * HOUR, endMs: AT + HOUR, endReason: "idle" })

  const rows = jsonOf<Array<{ provider: string; window: string; pctPerSubagentH: number; basisH: number; source: string }>>(
    cli(["--path", f.path, "--json", "--calibration", "--at", String(AT)]).text,
  )
  const weekly = rows.find((r) => r.provider === "openai" && r.window === "weekly")!
  expect(weekly.source).toBe("measured")

  // Independent replay: with the straddling interval mapped as open-at---at (calibrate caps it),
  // and with it dropped entirely (the old reader behaviour), the script must match the former and
  // sit strictly above the latter.
  const opts = {
    now: AT,
    maxRunningMs: 120 * MIN,
    seeds: { weekly: DEFAULT_PCT_PER_SLOT_H, fiveHour: DEFAULT_FIVE_HOUR_PCT_PER_SLOT_H },
    overrides: { weekly: WEEKLY_PCT_PER_SLOT_H, fiveHour: FIVE_HOUR_PCT_PER_SLOT_H },
  }
  const withStraddle = calibrate({ readings: readingsIn, busy: [...baseBusy, { provider: "openai", role: "subagent", startMs: AT - 0.5 * HOUR }], ...opts })
  const withoutStraddle = calibrate({ readings: readingsIn, busy: baseBusy, ...opts })
  expect(weekly.basisH).toBeCloseTo(withStraddle["openai"]!.weekly!.basisH, 2) // the CLI rounds to 3 decimals
  expect(weekly.basisH).toBeGreaterThan(withoutStraddle["openai"]!.weekly!.basisH + 0.1)
})

// ---- revision 4: --busy --by-model ----

type BusyModelRow = { provider: string; day: string; model: string | null; subagentH: number; primaryH: number; intervals: number }

const byModelRows = (path: string, extra: string[] = [], now = T0): BusyModelRow[] =>
  jsonOf<BusyModelRow[]>(cli(["--path", path, "--json", "--busy", "--by-model", ...extra], now).text)

test("--by-model splits intervals by the model selected at open", () => {
  const f = fixture()
  const A = "openai/gpt-6.3-astra#medium"
  const B = "openai/gpt-6.3-astra#high"
  f.insertBusy({ id: "m1", provider: "openai", role: "subagent", startMs: T0 - 3 * HOUR, endMs: T0 - 2 * HOUR, endReason: "idle", model: A })
  f.insertBusy({ id: "m2", provider: "openai", role: "subagent", startMs: T0 - 2 * HOUR, endMs: T0 - HOUR, endReason: "idle", model: A })
  f.insertBusy({ id: "m3", provider: "openai", role: "subagent", startMs: T0 - HOUR, endMs: T0, endReason: "idle", model: B })
  f.insertBusy({ id: "m4", provider: "openai", role: "subagent", startMs: T0 - 4 * HOUR, endMs: T0 - 3 * HOUR, endReason: "idle" }) // model NULL
  const rows = byModelRows(f.path)
  expect(rows).toHaveLength(3)
  const nullRow = rows.find((r) => r.model === null)!
  expect(nullRow.subagentH).toBe(1)
  expect(nullRow.intervals).toBe(1)
  const a = rows.find((r) => r.model === A)!
  expect(a.subagentH).toBe(2)
  expect(a.intervals).toBe(2)
  const b = rows.find((r) => r.model === B)!
  expect(b.subagentH).toBe(1)
  expect(b.intervals).toBe(1)
  for (const r of rows) expect(r.primaryH).toBe(0)
})

test("the NULL model is its own bucket, rendered – in the table and null in JSON", () => {
  const f = fixture()
  f.insertBusy({ id: "n1", provider: "openai", role: "subagent", startMs: T0 - HOUR, endMs: T0, endReason: "idle" })
  f.insertBusy({ id: "n2", provider: "openai", role: "subagent", startMs: T0 - 2 * HOUR, endMs: T0 - HOUR, endReason: "idle", model: "openai/gpt-5#low" })
  const table = cli(["--path", f.path, "--busy", "--by-model"]).text
  expect(table).toContain("model") // the column header
  expect(table.split("\n").find((l) => l.includes("openai") && l.includes("–"))).toBeDefined()
  const json = jsonOf<Array<unknown>>(cli(["--path", f.path, "--json", "--busy", "--by-model"]).text)
  expect(json).toHaveLength(2)
  expect(byModelRows(f.path).find((r) => r.model === null)!.subagentH).toBe(1)
})

test("by-model hours reconcile with the ordinary --busy totals", () => {
  const f = fixture()
  f.insertBusy({ id: "r1", provider: "openai", role: "subagent", startMs: T0 - 3 * HOUR, endMs: T0 - 2 * HOUR, endReason: "idle", model: "openai/gpt-a#low" })
  f.insertBusy({ id: "r2", provider: "openai", role: "subagent", startMs: T0 - 2 * HOUR, endMs: T0 - HOUR, endReason: "idle", model: "openai/gpt-b#low" })
  f.insertBusy({ id: "r3", provider: "openai", role: "primary", startMs: T0 - HOUR, endMs: T0, endReason: "idle" })
  const plain = jsonOf<Array<{ subagentH: number; primaryH: number; intervals: number }>>(cli(["--path", f.path, "--json", "--busy"]).text)
  const byModel = byModelRows(f.path)
  expect(plain).toHaveLength(1)
  expect(byModel).toHaveLength(3)
  expect(byModel.reduce((s, r) => s + r.subagentH, 0)).toBe(plain[0]!.subagentH)
  expect(byModel.reduce((s, r) => s + r.primaryH, 0)).toBe(plain[0]!.primaryH)
  expect(byModel.reduce((s, r) => s + r.intervals, 0)).toBe(plain[0]!.intervals)
})

test("--by-model outside --busy is an error", () => {
  const f = fixture()
  for (const view of ["--intervals", "--events", "--calibration", "--landing"]) {
    const r = cli(["--path", f.path, "--by-model", view])
    expect(r.code).toBe(1)
    expect(r.text).toContain("--by-model applies to --busy only")
  }
  const noView = cli(["--path", f.path, "--by-model"])
  expect(noView.code).toBe(1)
  expect(noView.text).toContain("--by-model applies to --busy only")
})

test("filters and the open-interval cap apply to by-model rows", () => {
  const f = fixture()
  // Open five hours back: the default 120m cap makes it 2h — an implementation that ignored the
  // cap would report 5h, so the assertion distinguishes capped from uncapped.
  f.insertBusy({ id: "o1", provider: "openai", role: "subagent", startMs: T0 - 5 * HOUR, model: "openai/gpt-a#low" })
  f.insertBusy({ id: "o2", provider: "openai", role: "subagent", startMs: T0 - 3 * HOUR, endMs: T0 - 2 * HOUR, endReason: "idle", model: "openai/gpt-b#low" })
  f.insertBusy({ id: "o3", provider: "claude-agent", role: "subagent", startMs: T0 - HOUR, endMs: T0, endReason: "idle", model: "claude-agent/claude-fable-5-2[1m]#medium" })
  f.insertBusy({ id: "s1", provider: "openai", role: "subagent", startMs: T0 - 30 * MIN, endMs: T0 - 15 * MIN, endReason: "idle", model: "openai/gpt-c#low" })
  const all = byModelRows(f.path)
  expect(all).toHaveLength(4)
  expect(all.find((r) => r.model === "openai/gpt-a#low")!.subagentH).toBe(2) // the crash cap, not the 5h open span
  // an explicit shorter cap changes the answer: start + 30m = 0.5h
  const capped = byModelRows(f.path, ["--max-running-minutes", "30"])
  expect(capped.find((r) => r.model === "openai/gpt-a#low")!.subagentH).toBe(0.5)
  const only = byModelRows(f.path, ["--provider", "claude-agent"])
  expect(only).toHaveLength(1)
  expect(only[0]!.model).toBe("claude-agent/claude-fable-5-2[1m]#medium")
  // --since is inclusive (start_ms >= X): T0-45m admits s1 (T0-30m) and excludes o3 (T0-60m).
  const since = byModelRows(f.path, ["--since", String(T0 - 45 * MIN)])
  expect(since).toHaveLength(1)
  expect(since[0]!.model).toBe("openai/gpt-c#low")
  // --until narrows by start too: o1 (T0-5h) and o2 (T0-3h) start at or before T0-90m.
  const until = byModelRows(f.path, ["--until", String(T0 - 90 * MIN)])
  expect(until).toHaveLength(2)
})

test("--landing calls a hit far after the reset late, not landed", () => {
  const f = fixture()
  const R = T0 + 24 * HOUR
  f.insertReading({ at: R - 60 * MIN, provider: "openai", window: "weekly", usedPct: 50, resetsAtMs: R })
  f.insertReading({ at: R + 45 * MIN, provider: "openai", window: "weekly", usedPct: 100, resetsAtMs: R }) // stale reset stamp: the hit lands 45m AFTER
  const rows = jsonOf<Array<{ provider: string; verdict: string; minutesBeforeReset: number | null }>>(cli(["--path", f.path, "--json", "--landing"]).text)
  const row = rows.find((r) => r.provider === "openai")!
  expect(row.minutesBeforeReset).toBe(-45)
  expect(row.verdict).toBe("late by 45m")
})

test("a pre-migration v1 file renders all-NULL models without migrating it", () => {
  const dir = mkdtempSync(join(tmpdir(), "tier-router-reader-"))
  dirs.push(dir)
  const path = join(dir, "legacy.sqlite")
  const db = new Database(path)
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS busy(id TEXT PRIMARY KEY, session_id TEXT, instance TEXT NOT NULL, provider TEXT NOT NULL, role TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER, end_reason TEXT);
    INSERT INTO meta(key, value) VALUES('schema_version', '1');
    INSERT INTO busy(id, session_id, instance, provider, role, start_ms, end_ms, end_reason) VALUES('l1', NULL, 'legacy', 'openai', 'subagent', ${T0 - HOUR}, ${T0}, 'idle');
  `)
  db.close()
  const rows = byModelRows(path)
  expect(rows).toHaveLength(1)
  expect(rows[0]!.model).toBeNull()
  expect(rows[0]!.subagentH).toBe(1)
  // read-only in, read-only out: the reader never migrates
  const check = new Database(path, { readonly: true })
  const cols = check.query("SELECT name FROM pragma_table_info('busy') WHERE name='model'").all()
  check.close()
  expect(cols).toHaveLength(0)
})

test("--calibration replays a reboot cut exactly as the recorder used it", () => {
  const dir = mkdtempSync(join(tmpdir(), "tier-router-reboot-"))
  dirs.push(dir)
  const path = join(dir, "c.sqlite")
  let at = T0
  const make = (id: string, bootAt: number) => createHistory({
    path, cloudOn: () => true, now: () => at, instanceId: "i", maxRunningMs: 2 * HOUR, log: () => {},
    seeds: { weekly: DEFAULT_PCT_PER_SLOT_H, fiveHour: DEFAULT_FIVE_HOUR_PCT_PER_SLOT_H }, boot: () => ({ id, atMs: bootAt }),
  })
  const read = (h: ReturnType<typeof make>, usedPct: number, t: number) => {
    at = t
    h.onReading("openai", { kind: "cloud", state: "ok", hasLogin: true, detail: "", windows: [{ name: "weekly", usedPct, resetsAt: T0 + 72 * HOUR }] }, t)
  }
  const evening = make("11111111-1111-4111-8111-111111111111", T0 - HOUR)
  read(evening, 0, T0)
  evening.onBusy({ kind: "open", id: "x", sessionID: "ses_x", providerID: "openai", role: "subagent", atMs: T0 })
  read(evening, 4, T0 + HOUR)
  evening.flushSync()
  const morning = make("22222222-2222-4222-8222-222222222222", T0 + 10 * HOUR)
  read(morning, 9, T0 + 11 * HOUR)
  morning.flushSync()
  const used = morning.calibration()!["openai"]!.weekly!
  morning.close()
  const db = new Database(path, { readonly: true })
  try {
    const replay = calibrationAt(db, { at, maxRunningMs: 2 * HOUR })["openai"]!.weekly!
    expect(replay).toEqual(used)
    expect(replay.backgroundPctH).toBe(0) // the night taught nothing
    expect(replay.pctPerSubagentH).toBeCloseTo((4 + 2 * 3) / (1 + 2), 9)
  } finally {
    db.close()
  }
})
