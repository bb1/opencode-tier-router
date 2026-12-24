/**
 * Consumption and runway: per usage window, how much of it has elapsed, the pace so far and where
 * that pace leads by the reset; per tier, the model the policy picks now and how long it lasts at
 * this pace. Pure: a snapshot (with each provider's windows) and the options come in, a report comes
 * out. The only time input is `snap.at`. Eligibility is never reimplemented: `choose` decides.
 */
import { activeMs, addActive, lastUsable } from "./offhours.ts"
import { BUFFER_RELEASE_MS, choose, fiveHourBuffer, formatReset, scopeApplies } from "./policy.ts"
import { windowPace, type PaceMode } from "./pacing.ts"
import { formatModel, isCloud, sameModel, type Entry, type Options, type ProviderState, type Snapshot, type Tier, type UsageWindow } from "./types.ts"

/** Under this share of a window elapsed, its pace says nothing yet. */
const MIN_ELAPSED = 0.05
const DAY = 86_400_000

export type WindowNote = "projected" | "hits-full" | "just-reset" | "exhausted" | "unknown-length"
export type WindowView = UsageWindow & {
  note: WindowNote
  elapsed?: number // 0..1
  pace?: number // usedPct / elapsed %; 1 = on track to reach exactly 100% at the reset
  projectedPct?: number // usedPct at the reset at this pace, when ≤ 100
  fullAt?: number // when 100% is reached at this pace, when before the reset
  beforeResetMs?: number // resetsAt − fullAt
  lastUsableAt?: number // when the off-hours start, when the reset falls inside them and they are still ahead
  targetPct?: number // the pacing target for this window, when it is a pacing window
  mode?: PaceMode // the pacing mode for this window, when it is a pacing window
}
export type ProviderView = {
  id: string
  kind: "local" | "cloud"
  state: ProviderState["state"]
  detail: string
  hasLogin: boolean
  usedPct?: number
  resetsAt?: number
  windows: WindowView[]
  spendTodayUSD?: number
  capUSD?: number
  creditLimitUSD?: number
  creditRemainingUSD?: number
}
export type TierView = {
  name: string
  status: "local" | "cloud" | "fallback" | "refuses"
  model?: string
  text: string // the line after the tier name
  window?: string // the window the runway is measured on
  runwayMs?: number // crossesAt − now
  crossesAt?: number // when usage crosses the entry's ceiling (or 100%) at this pace
  beforeReset?: boolean // whether that is before the window's reset
  next?: string // what the tier uses after the crossing: a model, "fallback <model>", or "refuses"
  backAt?: number // on the fallback: when the first blocked entry's windows have reset
  unusable?: string[] // entries made unusable by unknown usage (ceiling < 100)
}
export type ConsumptionReport = { at: number; cloud: boolean; providers: ProviderView[]; tiers: TierView[]; notes: string[] }

export const NOTES = [
  "The pace is the window's average so far: a projection, not a promise.",
  "Usage figures are the providers' own and count all your devices and sessions.",
  "Running sessions are not counted here; use /router for them.",
]

/** "5d 5h" from a day up, else "3h 58m"; whole units, rounded down; never negative. */
export function formatDuration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  return days > 0 ? `${days}d ${hours}h` : `${hours}h ${minutes % 60}m`
}

/** When the window started, if its length and reset are known. */
const startOf = (w: UsageWindow): number | undefined =>
  w.resetsAt !== undefined && w.lengthMs !== undefined && w.lengthMs > 0 ? w.resetsAt - w.lengthMs : undefined

/**
 * How a window's time is counted: `past` and `left` are the hours the machine is on before and after
 * now, tonight included when the report runs during the off-hours. In a window shorter than a day the
 * past is the wall clock: its use so far came from work, whatever the hour, and must not look faster
 * once 08:00 has passed. `reaches` is when that use, continued at its average rate, comes to `limit`.
 */
function clockOf(start: number, resetsAt: number, now: number, off: string | undefined) {
  const past = resetsAt - start < DAY ? Math.max(0, now - start) : activeMs(start, now, off, now)
  const left = activeMs(now, resetsAt, off, now)
  return {
    elapsed: past + left > 0 ? past / (past + left) : 0,
    reaches: (limit: number, usedPct: number): number => addActive(now, (limit / usedPct - 1) * past, off, now),
  }
}

/**
 * elapsed = (now − start) / length; pace = usedPct / (elapsed × 100); projected at reset = usedPct / elapsed.
 * At 100% the window is exhausted; without length or reset it is unknown; under 5% elapsed the pace
 * is not meaningful. A projection over 100% gives the time 100% is reached and how long before the reset.
 * With off-hours every span is active time (see `clockOf`).
 */
export function viewWindow(w: UsageWindow, now: number, off?: string): WindowView {
  const view: WindowView = { ...w, note: "unknown-length" }
  const last = w.resetsAt === undefined ? undefined : lastUsable(w.resetsAt, off)
  if (last !== undefined && last < w.resetsAt! && last > now) view.lastUsableAt = last
  if (w.usedPct >= 100) return { ...view, note: "exhausted" }
  const start = startOf(w)
  if (start === undefined) return view
  const clock = clockOf(start, w.resetsAt!, now, off)
  const elapsed = clock.elapsed
  view.elapsed = elapsed
  if (elapsed < MIN_ELAPSED) return { ...view, note: "just-reset" }
  view.pace = w.usedPct / (elapsed * 100)
  const projected = w.usedPct / elapsed
  if (projected <= 100) return { ...view, note: "projected", projectedPct: projected }
  const fullAt = clock.reaches(100, w.usedPct)
  return { ...view, note: "hits-full", fullAt, beforeResetMs: w.resetsAt! - fullAt }
}

/** The windows of a provider that apply to a model: the provider-wide ones and its matching scoped caps. */
const applicable = (st: ProviderState, modelId: string): UsageWindow[] =>
  (st.windows ?? []).filter((w) => w.scope === undefined || scopeApplies(modelId, w.scope))

/** A copy of the snapshot in which the crossed window is full: the policy then says what comes next. */
function withWindowFull(snap: Snapshot, providerID: string, w: UsageWindow): Snapshot {
  const st = snap.providers[providerID]!
  const full: ProviderState = w.scope !== undefined
    ? { ...st, scoped: { ...(st.scoped ?? {}), [w.scope]: 100 } }
    : { ...st, state: "exhausted", usedPct: 100 }
  return { ...snap, providers: { ...snap.providers, [providerID]: full } }
}

function nextAfter(tier: Tier, snap: Snapshot, opts: Options): string {
  const d = choose(tier, snap, opts)
  if (d.kind === "refuse") return "refuses"
  return d.via === "fallback" ? `fallback ${formatModel(d.model)}` : formatModel(d.model)
}

/** When a blocked cloud entry is usable again: the latest reset among its windows over its limit. */
function backAtOf(entry: Entry, snap: Snapshot): number | undefined {
  const st = snap.providers[entry.model.providerID]
  if (!snap.cloud || st === undefined || !st.hasLogin || st.state === "unknown") return undefined
  const limit = Math.min(entry.ceiling, 100)
  const blocking = applicable(st, entry.model.id).filter((w) => w.usedPct >= 100 || w.usedPct > limit)
  const resets = blocking.map((w) => w.resetsAt).filter((t): t is number => t !== undefined)
  const base = resets.length > 0 ? Math.max(...resets) : st.state === "exhausted" ? st.resetsAt : undefined
  // The 5-hour buffer can block an entry no window exceeds: it comes back at the buffer release.
  const buf = fiveHourBuffer(st, snap.at, entry.model.providerID)
  const bufBack = buf !== undefined && buf.resetsAt !== undefined ? buf.resetsAt - BUFFER_RELEASE_MS : undefined
  if (bufBack === undefined) return base
  return base === undefined ? bufBack : Math.max(base, bufBack)
}

function tierView(tier: Tier, snap: Snapshot, opts: Options): TierView {
  const now = snap.at
  // Entries of `models` and of the fallback list alike: both are judged with their ceiling.
  const unusable = snap.cloud
    ? [...tier.models, ...tier.fallback]
      .filter((e) => isCloud(e.model.providerID) && e.ceiling < 100)
      .filter((e) => {
        const st = snap.providers[e.model.providerID]
        return st !== undefined && st.hasLogin && st.state === "unknown"
      })
    : []
  const unknownNote = (view: TierView): TierView => {
    if (unusable.length === 0) return view
    const providers = [...new Set(unusable.map((e) => e.model.providerID))].join(", ")
    const list = unusable.map((e) => `${formatModel(e.model)} (ceiling ${e.ceiling})`)
    return { ...view, unusable: list, text: `${view.text}; usage unknown for ${providers}, so unusable: ${list.join(", ")}` }
  }

  const d = choose(tier, snap, opts)
  if (d.kind === "refuse") {
    const prefix = `${tier.name} unavailable: `
    const why = d.message.startsWith(prefix) ? d.message.slice(prefix.length) : d.message
    return unknownNote({ name: tier.name, status: "refuses", text: `refuses now: ${why}` })
  }
  const model = formatModel(d.model)
  if (d.via === "fallback") {
    const backs = tier.models.map((e) => backAtOf(e, snap)).filter((t): t is number => t !== undefined)
    const backAt = backs.length > 0 ? Math.min(...backs) : undefined
    const view: TierView = { name: tier.name, status: "fallback", model, text: `on fallback ${model} now: ${d.fallbackWhy ?? d.reason}` }
    if (backAt !== undefined) {
      view.backAt = backAt
      view.text += `; back at ${formatReset(backAt, now)}`
    }
    return unknownNote(view)
  }
  const providerID = d.model.providerID
  if (!isCloud(providerID)) return unknownNote({ name: tier.name, status: "local", model, text: `${model} now; local, no limit` })

  const st = snap.providers[providerID]!
  if (st.state === "unknown") return unknownNote({ name: tier.name, status: "cloud", model, text: `${model} now; usage unknown` })
  const entry = tier.models.find((e) => sameModel(e.model, d.model))!
  const limit = Math.min(entry.ceiling, 100)
  const limitText = entry.ceiling < 100 ? `ceiling ${entry.ceiling}` : "at 100%"

  // Each applicable window with a usable pace: when it crosses the limit.
  type Crossing = { w: UsageWindow; at: number; beforeReset: boolean }
  const crossings: Crossing[] = []
  let paced = 0
  for (const w of applicable(st, d.model.id)) {
    const v = viewWindow(w, now, opts.offHours)
    if (v.pace === undefined) continue
    paced++
    if (w.usedPct <= 0) continue
    const start = startOf(w)!
    const at = clockOf(start, w.resetsAt!, now, opts.offHours).reaches(limit, w.usedPct)
    crossings.push({ w, at, beforeReset: at < w.resetsAt! })
  }
  const view: TierView = { name: tier.name, status: "cloud", model, text: "" }
  if (paced === 0) {
    view.text = `${model} now; runway unknown (${(st.windows ?? []).length > 0 ? "no window with a usable pace yet" : "no usage windows"})`
    return unknownNote(view)
  }
  const before = crossings.filter((c) => c.beforeReset).sort((a, b) => a.at - b.at)
  const first = before[0] ?? [...crossings].sort((a, b) => a.at - b.at)[0]
  if (first !== undefined) {
    view.window = first.w.name
    view.crossesAt = first.at
    view.runwayMs = first.at - now
    view.beforeReset = first.beforeReset
  } else {
    view.beforeReset = false
  }
  if (first === undefined || !first.beforeReset) {
    view.text = `${model} now; ${providerID} lasts to its reset at this pace`
    return unknownNote(view)
  }
  view.next = nextAfter(tier, withWindowFull(snap, providerID, first.w), opts)
  view.text =
    `${model} now; leaves ${providerID} (${first.w.name}, ${limitText}) in ~${formatDuration(first.at - now)} at this pace, ` +
    `${formatDuration(first.w.resetsAt! - first.at)} before the reset; then ${view.next}`
  return unknownNote(view)
}

/** The report over a snapshot read from the providers (running counts are not part of it). */
export function buildReport(snap: Snapshot, opts: Options): ConsumptionReport {
  const providers: ProviderView[] = Object.entries(snap.providers).map(([id, st]) => {
    const view: ProviderView = { id, kind: st.kind, state: st.state, detail: st.detail, hasLogin: st.hasLogin, windows: (st.windows ?? []).map((w) => {
      const v = viewWindow(w, snap.at, opts.offHours)
      const pace = windowPace(w, st, snap.at, id, opts.offHours)
      return pace === undefined ? v : { ...v, targetPct: pace.targetPct, mode: pace.mode }
    }) }
    if (st.usedPct !== undefined) view.usedPct = st.usedPct
    if (st.resetsAt !== undefined) view.resetsAt = st.resetsAt
    if (st.spendTodayUSD !== undefined) {
      view.spendTodayUSD = st.spendTodayUSD
      view.capUSD = opts.overflow.dailyCapUSD
    }
    if (st.creditLimitUSD !== undefined) view.creditLimitUSD = st.creditLimitUSD
    if (st.creditRemainingUSD !== undefined) view.creditRemainingUSD = st.creditRemainingUSD
    return view
  })
  const tierOpts = { ...opts, cloud: snap.cloud }
  const tiers = Object.values(opts.tiers).map((t) => tierView(t, snap, tierOpts))
  return { at: snap.at, cloud: snap.cloud, providers, tiers, notes: opts.offHours === undefined ? [...NOTES] : [...NOTES, `Pace and runway leave out the off-hours ${opts.offHours}, when the machine is normally off.`] }
}

const pct = (n: number): string => `${Math.round(n)}%`
const usd = (n: number): string => (Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`)
const paceText = (p: number): string => `${Number(p.toPrecision(2))}x`

function windowCells(w: WindowView, now: number): string[] {
  const cells = [`${pct(w.usedPct)} used`]
  if (w.resetsAt !== undefined) cells.push(`resets ${formatReset(w.resetsAt, now)} (in ${formatDuration(w.resetsAt - now)}${w.lastUsableAt === undefined ? "" : `, last usable ${formatReset(w.lastUsableAt, now)}`})`)
  switch (w.note) {
    case "exhausted":
      cells.push(w.resetsAt !== undefined ? `exhausted until ${formatReset(w.resetsAt, now)}` : "exhausted")
      break
    case "unknown-length":
      cells.push("window length unknown")
      break
    case "just-reset":
      cells.push(`window ${pct(w.elapsed! * 100)} elapsed`, "just after reset, pace not meaningful yet")
      break
    case "projected":
      cells.push(`window ${pct(w.elapsed! * 100)} elapsed`, `pace ${paceText(w.pace!)}`, `projected ${pct(w.projectedPct!)} at reset`)
      break
    case "hits-full":
      cells.push(
        `window ${pct(w.elapsed! * 100)} elapsed`,
        `pace ${paceText(w.pace!)}`,
        `100% in ~${formatDuration(w.fullAt! - now)}, ${formatDuration(w.beforeResetMs!)} before the reset`,
      )
      break
  }
  return cells
}

/** Rows of [provider, label, …cells]: one per window, or one per provider without windows. */
function providerRows(p: ProviderView, now: number): string[][] {
  if (p.kind === "local") return [[p.id, p.state === "ok" ? "up" : `down${p.detail ? ` (${p.detail})` : ""}`]]
  if (p.state === "unknown") return [[p.id, `unknown: ${p.detail}`]]
  if (p.windows.length > 0) return p.windows.map((w) => [p.id, w.name, ...windowCells(w, now)])
  if (p.spendTodayUSD !== undefined) {
    const cells = [p.id, "today", `${usd(p.spendTodayUSD)} of ${usd(p.capUSD!)} cap`]
    if (p.creditLimitUSD !== undefined && p.creditRemainingUSD !== undefined) {
      cells.push(`key credit ${usd(p.creditRemainingUSD)} of ${usd(p.creditLimitUSD)} left`)
    }
    if (p.state === "exhausted") cells.push(p.detail)
    return [cells]
  }
  const cells = [p.id, p.state]
  if (p.usedPct !== undefined) cells.push(`${pct(p.usedPct)} used`)
  if (p.resetsAt !== undefined) cells.push(`resets ${formatReset(p.resetsAt, now)}`)
  return [cells]
}

/** Plain text: `cloud: off (config)` when off, then PROVIDERS, TIERS, NOTES. Times are local, as in the status view. */
export function formatReport(r: ConsumptionReport): string {
  const rows = r.providers.flatMap((p) => providerRows(p, r.at))
  const idWidth = Math.max(0, ...rows.map((row) => row[0]!.length))
  const labelWidth = Math.max(0, ...rows.filter((row) => row.length > 2).map((row) => row[1]!.length))
  const providerLines = rows.map((row) =>
    row.length > 2
      ? `  ${row[0]!.padEnd(idWidth)}   ${row[1]!.padEnd(labelWidth)}   ${row.slice(2).join("   ")}`
      : `  ${row[0]!.padEnd(idWidth)}   ${row[1]}`,
  )
  const nameWidth = Math.max(0, ...r.tiers.map((t) => t.name.length))
  return [
    ...(r.cloud ? [] : ["cloud: off (config)"]),
    "PROVIDERS",
    ...(providerLines.length > 0 ? providerLines : ["  none"]),
    "TIERS",
    ...(r.tiers.length > 0 ? r.tiers.map((t) => `  ${t.name.padEnd(nameWidth)}   ${t.text}`) : ["  none"]),
    "NOTES",
    ...r.notes.map((n) => `  ${n}`),
  ].join("\n")
}
