import {
  formatModel,
  isCloud,
  sameModel,
  type Decision,
  type Entry,
  type ModelRef,
  type Options,
  type ProviderState,
  type Snapshot,
  type Tier,
} from "./types.ts"

type Verdict = { ok: true; note: string } | { ok: false; cause: string }

const pass = (note: string): Verdict => ({ ok: true, note })
const skip = (cause: string): Verdict => ({ ok: false, cause })

/**
 * Picks the model that serves `tier` now. Pure: the only time input is `snap.at`.
 * 1. eligibility per entry (see `judge`);
 * 2. `current`, if it is an eligible entry of `models`, wins ("sticky");
 * 3. else walk `models` in order; consecutive local entries form one group, in which
 *    the eligible entry with the fewest running sessions wins (earliest on ties);
 * 4. else the tier's local fallback, when its provider is ok and its condition holds;
 * 5. else refuse, naming every skipped provider with its cause and reset time.
 */
export function choose(tier: Tier, snap: Snapshot, opts: Options, current?: ModelRef): Decision {
  const verdicts = tier.models.map((entry) => judge(entry, snap, opts))
  const route = (i: number, reason: string): Decision => ({ kind: "route", model: tier.models[i].model, via: "models", reason })

  if (current) {
    const i = tier.models.findIndex((e) => sameModel(e.model, current))
    if (i >= 0 && verdicts[i].ok) return route(i, "sticky")
  }

  const local = (i: number) => !isCloud(tier.models[i].model.providerID)
  const running = (i: number) => snap.providers[tier.models[i].model.providerID]?.running ?? 0
  for (let i = 0; i < tier.models.length; ) {
    if (!local(i)) {
      const v = verdicts[i]
      if (v.ok) return route(i, v.note)
      i++
      continue
    }
    let best = -1
    let j = i
    for (; j < tier.models.length && local(j); j++) {
      if (verdicts[j].ok && (best < 0 || running(j) < running(best))) best = j
    }
    if (best >= 0) {
      const v = verdicts[best]
      return route(best, v.ok ? v.note : "")
    }
    i = j
  }

  const skips = [
    ...new Set(verdicts.flatMap((v, i) => (v.ok ? [] : [`${tier.models[i].model.providerID} ${v.cause}`]))),
  ]
  const fallbackBlocked = fallbackCause(tier, snap)
  if (tier.fallback && fallbackBlocked === undefined) {
    const why = skips.length > 0 ? skips.join(", ") : "no models"
    return { kind: "route", model: tier.fallback.model, via: "fallback", reason: `fallback: ${why}` }
  }
  const causes = fallbackBlocked === undefined ? skips : [...skips, fallbackBlocked]
  return { kind: "refuse", message: `${tier.name} unavailable: ${causes.length > 0 ? causes.join(", ") : "no models"}` }
}

/**
 * Entry eligibility (rule 1, as amended by the ledger ruling for Task 2):
 * - absent from `snap.providers`: not eligible ("no data");
 * - local: state is "ok";
 * - cloud: `snap.cloud`, `hasLogin`, state not "exhausted", and either
 *   (a) state "unknown" and `ceiling >= 100`, or
 *   (b) state known and `effectivePct < 100` and `effectivePct <= ceiling`,
 *   where `effectivePct` is the max of `usedPct` (missing counts as 0) and every
 *   `scoped[key]` whose key is a substring of the lower-cased model id;
 * - overflow: additionally `spendTodayUSD < opts.overflow.dailyCapUSD` (unknown spend fails).
 */
function judge(entry: Entry, snap: Snapshot, opts: Options): Verdict {
  const providerID = entry.model.providerID
  const st = snap.providers[providerID]
  if (!isCloud(providerID)) {
    if (!st) return skip("no data")
    return st.state === "ok" ? pass(`${providerID} ${st.running} running`) : skip(st.state)
  }

  if (!snap.cloud) return skip("cloud off")
  if (!st) return skip("no data")
  if (!st.hasLogin) return skip("no login")

  let note: string
  if (st.state === "unknown") {
    if (entry.ceiling < 100) return skip(`usage unknown, ceiling ${entry.ceiling}%`)
    note = `${providerID} usage unknown`
  } else if (st.state === "ok") {
    const usage = effectiveUsage(entry.model, st)
    const pct = Math.round(usage.pct)
    const what = usage.scope === undefined ? `${pct}% used` : `${usage.scope} weekly cap ${pct}%`
    // A scoped cap's reset is not `resetsAt` (that belongs to the highest unscoped window).
    const known = usage.scope === undefined
    if (usage.pct >= 100) return skip(`${what}${known ? resetSuffix(st, snap.at, " until") : ""}`)
    if (usage.pct > entry.ceiling) {
      return skip(`${what} > ceiling ${entry.ceiling}%${known ? resetSuffix(st, snap.at, ", resets") : ""}`)
    }
    note = `${providerID} ${what}`
  } else {
    return skip(`${st.state}${resetSuffix(st, snap.at, " until")}`) // "exhausted" (or a misreported "down")
  }

  if (entry.overflow) {
    const cap = opts.overflow.dailyCapUSD
    if (st.spendTodayUSD === undefined) return skip("spend today unknown, overflow needs it")
    if (st.spendTodayUSD >= cap) return skip(`daily overflow cap $${cap} reached`)
    note = `${providerID} overflow, $${st.spendTodayUSD.toFixed(2)} of $${cap} today`
  }
  return pass(note)
}

function effectiveUsage(model: ModelRef, st: ProviderState): { pct: number; scope?: string } {
  const id = model.id.toLowerCase()
  let best: { pct: number; scope?: string } = { pct: st.usedPct ?? 0 }
  for (const [key, pct] of Object.entries(st.scoped ?? {})) {
    if (key !== "" && id.includes(key) && pct > best.pct) best = { pct, scope: key }
  }
  return best
}

/** Why the fallback cannot be used, or undefined when it can (or there is none). */
function fallbackCause(tier: Tier, snap: Snapshot): string | undefined {
  const fb = tier.fallback
  if (!fb) return undefined
  const name = `fallback ${formatModel(fb.model)}`
  const st = snap.providers[fb.model.providerID]
  if (!st) return `${name} no data`
  if (st.state !== "ok") return `${name} ${st.state}`
  const anyCloudLogin = tier.models.some(
    (e) => isCloud(e.model.providerID) && snap.providers[e.model.providerID]?.hasLogin === true,
  )
  if (fb.onlyWhenCloudOff && snap.cloud && anyCloudLogin) return `${name} only when cloud is off`
  return undefined
}

function resetSuffix(st: ProviderState, at: number, lead: string): string {
  return st.resetsAt === undefined ? "" : `${lead} ${formatReset(st.resetsAt, at)}`
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
const pad = (n: number) => String(n).padStart(2, "0")

/** Local time: "HH:MM" on the same local day as `at`, else "Ddd HH:MM". */
function formatReset(ms: number, at: number): string {
  const d = new Date(ms)
  const now = new Date(at)
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const sameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  return sameDay ? hm : `${WEEKDAYS[d.getDay()]} ${hm}`
}
