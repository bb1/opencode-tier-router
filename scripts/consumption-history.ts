#!/usr/bin/env bun
/**
 * consumption-history: the read-only audit of the tier router's consumption DB (src/history.ts).
 *
 *   bun scripts/consumption-history.ts [--path <sqlite>] [--provider <id>] [--since <ISO|ms>]
 *                                      [--until <ISO|ms>] [--json] [--max-running-minutes <n>]
 *                                      [readings | --busy | --intervals | --events | --calibration | --landing]
 *
 * Read-only: it never creates the file — a missing or empty DB prints "no history yet" and exits 0.
 * The default path is the plugin's `historyPath` default (~/.local/share/opencode-tier-router/
 * consumption.sqlite); --path reads another one.
 *
 * Views:
 *   (default)    the readings time table: per provider and window, read time, age, used %, reset,
 *                state and plan key.
 *   --busy       subagent and primary hours per provider per day — the aggregate, WITHOUT session
 *                ids (revision 3: they live in --intervals only). Open intervals count to now,
 *                capped at maxRunningMs, the same crash bound calibrate uses.
 *   --by-model   (with --busy only) groups the same aggregate by the model the interval opened
 *                with; NULL is its own bucket. Limitation: hours by the model SELECTED at open —
 *                not consumption per model, and two tiers sharing a model are indistinguishable.
 *                Hours are rounded per row, so the buckets reconcile with the ordinary --busy
 *                totals within per-row rounding (±0.001 h per bucket).
 *   --intervals  the raw interval rows — id, start, end, provider, role, end reason, instance,
 *                session id — as a table or --json. The join-ready export for later attribution
 *                against opencode.db.
 *   --events     the mark and contradiction story.
 *   --calibration[--at <ms>]
 *                the same burn.calibrate the router runs, over the rows as they were at --at
 *                (default: now): readings up to --at; busy intervals that started before --at are
 *                included — one closing after --at was open at the replay point and is truncated at
 *                min(--at, start + maxRunningMs), like any open interval. This reproduces exactly
 *                what the router used.
 *   --landing    per weekly and 5-hour window instance (provider + window + resets_at): when usage
 *                first reached ≥ 99% (or the provider's 5-hour cap), minutes before the reset, and
 *                the % at the reset — "did it land at ±30m?" and "why did the budget run dry?".
 *
 * Exit 1 only on bad arguments or a query failure; an unreadable or empty DB is not an error.
 */
import { Database } from "bun:sqlite"
import { homedir } from "node:os"
import { join } from "node:path"
import { calibrate, sameWindowInstance, type BusyRow, type Calibration, type Cut, type ReadingRow } from "../src/burn.ts"
import { fiveHourCapFor } from "../src/policy.ts"
import { DEFAULT_FIVE_HOUR_PCT_PER_SLOT_H, DEFAULT_PCT_PER_SLOT_H, FIVE_HOUR_PCT_PER_SLOT_H, WEEKLY_PCT_PER_SLOT_H } from "../src/pacing.ts"

const MIN = 60_000
const HOUR = 3_600_000
const DEFAULT_MAX_RUNNING_MINUTES = 120
const LANDING_TOLERANCE_MIN = 30
const VIEWS = ["busy", "intervals", "events", "calibration", "landing"] as const
type View = typeof VIEWS[number] | "readings"

export type Args = {
  path: string
  view: View
  provider?: string
  sinceMs?: number
  untilMs?: number
  json: boolean
  at: number
  maxRunningMs: number
  byModel?: boolean
}

/** ISO or milliseconds; NaN when neither parses. */
const parseTime = (s: string): number => (/^\d+$/.test(s) ? Number(s) : Date.parse(s))

export function parseArgs(argv: string[], now: number): { args?: Args; error?: string } {
  const args: Args = { path: defaultHistoryPath(), view: "readings", json: false, at: now, maxRunningMs: DEFAULT_MAX_RUNNING_MINUTES * MIN }
  let views = 0
  const need = (i: number, flag: string): string | undefined => {
    if (argv[i + 1] === undefined || argv[i + 1]!.startsWith("--")) return `${flag} needs a value`
    return undefined
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === "--json") args.json = true
    else if (a === "--path") {
      const missing = need(i, "--path")
      if (missing !== undefined) return { error: missing }
      args.path = argv[++i]!
    } else if (a === "--provider") {
      const missing = need(i, "--provider")
      if (missing !== undefined) return { error: missing }
      args.provider = argv[++i]!
    } else if (a === "--since" || a === "--until") {
      const missing = need(i, a)
      if (missing !== undefined) return { error: missing }
      const t = parseTime(argv[++i]!)
      if (!Number.isFinite(t)) return { error: `${a}: not a timestamp (ISO or ms)` }
      if (a === "--since") args.sinceMs = t
      else args.untilMs = t
    } else if (a === "--at") {
      const missing = need(i, "--at")
      if (missing !== undefined) return { error: missing }
      const t = Number(argv[++i])
      if (!Number.isFinite(t)) return { error: "--at: not a number of milliseconds" }
      args.at = t
    } else if (a === "--max-running-minutes") {
      const missing = need(i, "--max-running-minutes")
      if (missing !== undefined) return { error: missing }
      const n = Number(argv[++i])
      if (!Number.isFinite(n) || n <= 0) return { error: "--max-running-minutes: not a positive number" }
      args.maxRunningMs = n * MIN
    } else if (a === "--by-model") {
      args.byModel = true
    } else if (a.startsWith("--") && (VIEWS as readonly string[]).includes(a.slice(2))) {
      views++
      args.view = a.slice(2) as View
    } else {
      return { error: `unknown or incomplete argument: ${a}` }
    }
  }
  if (views > 1) return { error: "pick one view: --busy, --intervals, --events, --calibration or --landing" }
  if (args.byModel && args.view !== "busy") return { error: "--by-model applies to --busy only" }
  return { args }
}

/** The plugin's default DB location — the same path `historyPath` defaults to (src/options.ts). */
function defaultHistoryPath(): string {
  return join(homedir(), ".local/share/opencode-tier-router/consumption.sqlite")
}

type Row = Record<string, unknown>

/** Read-only open; undefined when the file is missing, empty or has no schema — never creates. */
export function openDb(path: string): Database | undefined {
  try {
    const db = new Database(path, { readonly: true })
    const any = db.query("SELECT name FROM sqlite_master WHERE type='table' LIMIT 1").get()
    if (any === undefined || any === null) {
      db.close()
      return undefined
    }
    return db
  } catch {
    return undefined
  }
}

type Filters = { provider?: string; sinceMs?: number; untilMs?: number }

/** The shared WHERE clause: provider equality plus a time column's since/until window. */
const where = (col: string, f: Filters): { sql: string; params: Array<string | number> } => {
  const clauses: string[] = []
  const params: Array<string | number> = []
  if (f.provider !== undefined) {
    clauses.push("provider = ?")
    params.push(f.provider)
  }
  if (f.sinceMs !== undefined) {
    clauses.push(`${col} >= ?`)
    params.push(f.sinceMs)
  }
  if (f.untilMs !== undefined) {
    clauses.push(`${col} <= ?`)
    params.push(f.untilMs)
  }
  return { sql: clauses.length === 0 ? "" : "WHERE " + clauses.join(" AND "), params }
}

type ReadingRec = { read_at_ms: number; provider: string; window: string; used_pct: number | null; resets_at_ms: number | null; state: string; plan_key: string | null }
type BusyRec = { id: string; provider: string; role: string; start_ms: number; end_ms: number | null; end_reason: string | null; instance: string; session_id: string | null }
type EventRec = { ts_ms: number; provider: string; kind: string }

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString())
const round = (n: number): number => Math.round(n * 1000) / 1000

export function readingsView(db: Database, args: Args, now: number): Row[] {
  const w = where("read_at_ms", args)
  const rows = db.query(`SELECT read_at_ms, provider, window, used_pct, resets_at_ms, state, plan_key FROM readings ${w.sql} ORDER BY read_at_ms`).all(...w.params) as ReadingRec[]
  return rows.map((r) => ({
    provider: r.provider,
    window: r.window,
    readAt: iso(r.read_at_ms),
    ageMin: round((now - r.read_at_ms) / MIN),
    usedPct: r.used_pct,
    resetAt: iso(r.resets_at_ms),
    state: r.state,
    planKey: r.plan_key,
  }))
}

export function busyView(db: Database, args: Args, now: number): Row[] {
  const w = where("start_ms", args)
  // A pre-migration v1 file has no model column: project NULL, never migrate (the reader is read-only).
  const hasModel = db.query("SELECT name FROM pragma_table_info('busy') WHERE name='model'").get() != null
  const modelCol = hasModel ? "model" : "NULL AS model"
  const rows = db.query(`SELECT id, provider, role, start_ms, end_ms, ${modelCol} FROM busy ${w.sql} ORDER BY start_ms`).all(...w.params) as Array<Omit<BusyRec, "end_reason" | "instance" | "session_id"> & { model: string | null }>
  const agg = new Map<string, { subagentH: number; primaryH: number; intervals: number; model: string | null }>()
  for (const r of rows) {
    // An open interval counts to now, capped at maxRunningMs — the same crash bound calibrate uses.
    const end = r.end_ms ?? Math.min(now, r.start_ms + args.maxRunningMs)
    const hours = Math.max(0, end - r.start_ms) / HOUR
    const day = new Date(r.start_ms).toISOString().slice(0, 10)
    // --by-model groups by the model selected at interval open; NULL is its own bucket (sentinel \u0001).
    const model = args.byModel ? r.model ?? null : null
    const key = args.byModel ? `${r.provider}\u0000${day}\u0000${model ?? "\u0001"}` : `${r.provider}\u0000${day}`
    const cell = agg.get(key) ?? { subagentH: 0, primaryH: 0, intervals: 0, model }
    if (r.role === "subagent") cell.subagentH += hours
    else cell.primaryH += hours
    cell.intervals++
    agg.set(key, cell)
  }
  // Sort on the typed key parts before boxing into Row, so the comparator stays string-typed.
  const entries = [...agg.entries()].map(([key, c]) => ({ parts: key.split("\u0000"), c }))
  entries.sort((x, y) => x.parts[1]!.localeCompare(y.parts[1]!) || x.parts[0]!.localeCompare(y.parts[0]!))
  return entries.map(({ parts, c }) => {
    const row: Row = { provider: parts[0]!, day: parts[1]!, subagentH: round(c.subagentH), primaryH: round(c.primaryH), intervals: c.intervals }
    if (args.byModel) row.model = parts[2] === "\u0001" ? null : parts[2]!
    return row
  })
}

export function intervalsView(db: Database, args: Args): Row[] {
  const w = where("start_ms", args)
  const rows = db.query(`SELECT id, start_ms, end_ms, provider, role, end_reason, instance, session_id FROM busy ${w.sql} ORDER BY start_ms`).all(...w.params) as BusyRec[]
  return rows.map((r) => ({
    id: r.id,
    start: iso(r.start_ms),
    end: iso(r.end_ms),
    provider: r.provider,
    role: r.role,
    endReason: r.end_reason,
    instance: r.instance,
    sessionId: r.session_id, // revision 3: the session ids live here and nowhere else
  }))
}

export function eventsView(db: Database, args: Args): Row[] {
  const w = where("ts_ms", args)
  const rows = db.query(`SELECT ts_ms, provider, kind FROM events ${w.sql} ORDER BY ts_ms`).all(...w.params) as EventRec[]
  return rows.map((r) => ({ at: iso(r.ts_ms), provider: r.provider, kind: r.kind }))
}

/**
 * The same `burn.calibrate` the router runs, over the rows as they were at `at`: readings up to
 * `at`; a busy interval that started before `at` is included even when it closed after — it was
 * open at the replay point, so its end maps to "open" and calibrate truncates it at
 * min(now, start + maxRunningMs) itself. Seeds and overrides are the wiring's, so this is
 * exactly what the plugin would have computed at that moment.
 */
export function calibrationAt(
  db: Database,
  opts: { provider?: string; sinceMs?: number; untilMs?: number; at: number; maxRunningMs: number },
): Calibration {
  const rw = where("read_at_ms", opts)
  const rClauses = [...(rw.sql === "" ? [] : [rw.sql.replace("WHERE ", "")]), "read_at_ms <= ?"]
  const rParams = [...rw.params, opts.at]
  const readings = db
    .query(`SELECT read_at_ms, provider, window, used_pct, resets_at_ms, state, plan_key FROM readings ${rClauses.length ? "WHERE " + rClauses.join(" AND ") : ""} ORDER BY read_at_ms`)
    .all(...rParams) as ReadingRec[]
  const bw = where("start_ms", opts)
  // An interval that started before --at belongs to the replay even when it closed AFTER: it was
  // open at --at, so its end maps to "open" and calibrate's crash cap bounds it — dropping it
  // entirely would lose the busy hours it covers (DB-layer review, 2026-12-21).
  const bClauses = [...(bw.sql === "" ? [] : [bw.sql.replace("WHERE ", "")]), "start_ms <= ?"]
  const bParams = [...bw.params, opts.at]
  const busy = db
    .query(`SELECT provider, role, start_ms, end_ms FROM busy ${bClauses.length ? "WHERE " + bClauses.join(" AND ") : ""} ORDER BY start_ms`)
    .all(...bParams) as Array<{ provider: string; role: string; start_ms: number; end_ms: number | null }>
  const cuts = db.query("SELECT provider, ts_ms AS atMs FROM events WHERE kind = 'reboot' AND ts_ms <= ?").all(opts.at) as Cut[]
  return calibrate({
    readings: readings.map(
      (r): ReadingRow => ({
        readAtMs: r.read_at_ms,
        provider: r.provider,
        window: r.window,
        ...(r.used_pct === null ? {} : { usedPct: r.used_pct }),
        ...(r.resets_at_ms === null ? {} : { resetsAtMs: r.resets_at_ms }),
        state: r.state as ReadingRow["state"],
        ...(r.plan_key === null ? {} : { planKey: r.plan_key }),
      }),
    ),
    busy: busy.map((r): BusyRow => ({ provider: r.provider, role: r.role as BusyRow["role"], startMs: r.start_ms, ...(r.end_ms === null || r.end_ms > opts.at ? {} : { endMs: r.end_ms }) })),
    cuts,
    now: opts.at,
    maxRunningMs: opts.maxRunningMs,
    seeds: { weekly: DEFAULT_PCT_PER_SLOT_H, fiveHour: DEFAULT_FIVE_HOUR_PCT_PER_SLOT_H },
    overrides: { weekly: WEEKLY_PCT_PER_SLOT_H, fiveHour: FIVE_HOUR_PCT_PER_SLOT_H },
  })
}

export function calibrationView(db: Database, args: Args): Row[] {
  const cal = calibrationAt(db, args)
  const rows: Row[] = []
  for (const [provider, windows] of Object.entries(cal)) {
    for (const [name, est] of [["weekly", windows.weekly], ["5-hour", windows.fiveHour]] as const) {
      if (est === undefined) continue
      rows.push({ provider, window: name, pctPerSubagentH: round(est.pctPerSubagentH), basisH: round(est.basisH), backgroundPctH: round(est.backgroundPctH), source: est.source })
    }
  }
  return rows.sort((a, b) => String(a.provider).localeCompare(String(b.provider)) || String(a.window).localeCompare(String(b.window)))
}

export function landingView(db: Database, args: Args): Row[] {
  const w = where("read_at_ms", args)
  const rows = db
    .query(`SELECT provider, window, used_pct, read_at_ms, resets_at_ms FROM readings ${w.sql} ORDER BY read_at_ms`)
    .all(...w.params) as Array<{ provider: string; window: string; used_pct: number | null; read_at_ms: number; resets_at_ms: number | null }>
  // Instances group by reset proximity, not exact equality: source timestamps jitter (Claude's by
  // microseconds), and a one-millisecond spread must not split one instance into several verdicts.
  // The group key is the first reading's reset; `sameWindowInstance` is the codebase's 2-minute rule.
  const groups: Array<{ provider: string; window: string; resetsAt: number; series: typeof rows }> = []
  for (const r of rows) {
    const resetsAtMs = r.resets_at_ms
    if ((r.window !== "weekly" && r.window !== "5-hour") || r.used_pct === null || resetsAtMs === null) continue
    let g = groups.find((x) => x.provider === r.provider && x.window === r.window && sameWindowInstance(x.resetsAt, resetsAtMs))
    if (g === undefined) groups.push((g = { provider: r.provider, window: r.window, resetsAt: resetsAtMs, series: [] }))
    g.series.push(r)
  }
  const out: Row[] = []
  for (const { provider, window, resetsAt, series } of groups) {
    // The weekly landing aims at ~100%; the 5-hour window at the provider's cap (claude 80).
    const threshold = window === "5-hour" ? fiveHourCapFor(provider) : 99
    const hit = series.find((r) => r.used_pct! >= threshold)
    const last = series[series.length - 1]!
    const minutesBeforeReset = hit === undefined ? null : (resetsAt - hit.read_at_ms) / MIN
    const verdict =
      hit === undefined
        ? `not reached (last ${round(last.used_pct!)}%)`
        : Math.abs(minutesBeforeReset!) <= LANDING_TOLERANCE_MIN
          ? "landed ±30m" // a hit far AFTER the reset is a stale reset stamp, not a landing
          : minutesBeforeReset! > 0
            ? `early by ${Math.round(minutesBeforeReset!)}m`
            : `late by ${Math.round(-minutesBeforeReset!)}m`
    out.push({ provider, window, resetAt: iso(resetsAt), firstHitAt: iso(hit?.read_at_ms ?? null), minutesBeforeReset: minutesBeforeReset === null ? null : round(minutesBeforeReset), lastUsedPct: last.used_pct, verdict })
  }
  return out.sort((a, b) => String(a.provider).localeCompare(String(b.provider)) || String(b.resetAt).localeCompare(String(a.resetAt)))
}

/** An aligned table; `--json` gets the rows verbatim. */
export function render(view: View, rows: Row[], json: boolean): string {
  if (json) return JSON.stringify(rows, null, 2)
  if (rows.length === 0) return `(${view}: no rows)`
  const cols = Object.keys(rows[0]!)
  const cell = (r: Row, c: string): string => {
    const v = r[c]
    return v === null || v === undefined ? "–" : String(v)
  }
  const widths = cols.map((c) => Math.max(c.length, ...rows.map((r) => cell(r, c).length)))
  const line = (cells: string[]) => cells.map((s, i) => s.padEnd(widths[i]!)).join("  ").trimEnd()
  return [line(cols), line(cols.map((c) => "-".repeat(widths[cols.indexOf(c)]!))), ...rows.map((r) => line(cols.map((c) => cell(r, c))))].join("\n")
}

/** The whole script as a function: argv in, output lines out, exit code returned. Testable. */
export function run(argv: string[], out: (line: string) => void, now: () => number = Date.now): number {
  const parsed = parseArgs(argv, now())
  if (parsed.error !== undefined || parsed.args === undefined) {
    out(`consumption-history: ${parsed.error ?? "bad arguments"}`)
    out("usage: bun scripts/consumption-history.ts [--path <sqlite>] [--provider <id>] [--since <ISO|ms>] [--until <ISO|ms>] [--json] [--max-running-minutes <n>] [--by-model (with --busy)] [--busy|--intervals|--events|--calibration [--at <ms>]|--landing]")
    return 1
  }
  const args = parsed.args
  const db = openDb(args.path)
  if (db === undefined) {
    out("no history yet")
    return 0
  }
  try {
    const at = now()
    let rows: Row[]
    switch (args.view) {
      case "busy": rows = busyView(db, args, at); break
      case "intervals": rows = intervalsView(db, args); break
      case "events": rows = eventsView(db, args); break
      case "calibration": rows = calibrationView(db, args); break
      case "landing": rows = landingView(db, args); break
      default: rows = readingsView(db, args, at)
    }
    out(render(args.view, rows, args.json))
    return 0
  } catch (err) {
    out(`consumption-history: query failed: ${err instanceof Error ? err.message : String(err)}`)
    return 1
  } finally {
    db.close()
  }
}

if (import.meta.main) {
  process.exit(run(process.argv.slice(2), (line) => console.log(line)))
}
