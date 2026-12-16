import {
  formatModel,
  isCloud,
  sameModel,
  slotsOf,
  type Decision,
  type Entry,
  type ModelRef,
  type Options,
  type OverflowSpend,
  type ProviderState,
  type Snapshot,
  type Tier,
} from "./types.ts"

/** `busy` ("3/3") only when a local provider was skipped because every one of its slots is taken. */
type Verdict = { ok: true; note: string; overflow?: OverflowSpend } | { ok: false; cause: string; busy?: string }

const pass = (note: string, overflow?: OverflowSpend): Verdict => (overflow ? { ok: true, note, overflow } : { ok: true, note })
const skip = (cause: string): Verdict => ({ ok: false, cause })

/** A local provider's slot use as this session sees it. `others` leaves out the slot this session holds. */
type SlotView = { slots?: number; others: number; free: number }

function slotView(providerID: string, snap: Snapshot, opts: Options, held: string | undefined): SlotView {
  const running = snap.providers[providerID]?.running ?? 0
  const others = held === providerID ? running - 1 : running
  const slots = slotsOf(opts, providerID)
  return slots === undefined ? { others, free: Infinity } : { slots, others, free: slots - others }
}

/** Why a live local provider is not eligible for its slots, or undefined when it has a free slot (or no limit). */
function slotsBusy(st: ProviderState, view: SlotView): Verdict | undefined {
  if (view.slots === undefined || view.others < view.slots) return undefined
  const busy = `${st.running}/${view.slots}`
  return { ok: false, cause: `${busy} slots busy`, busy }
}

/**
 * Picks the model that serves `tier` now. Pure: the only time input is `snap.at`.
 * 1. eligibility per entry (see `judge`);
 * 2. `current`, if it is an eligible, non-overflow entry of `models`, wins ("sticky");
 *    a session on its fallback or on a paid overflow entry is not sticky;
 * 3. else walk `models` in order; consecutive local entries form one group, in which
 *    the eligible entry with the most free slots wins (a provider without `slots` counts as
 *    unlimited, the most); among unlimited ones the fewest running sessions; earliest on ties;
 * 4. else the tier's local fallback, when its provider is ok, has a free slot and its condition holds;
 * 5. else refuse, naming every skipped provider with its cause and reset time; when every local
 *    entry and the fallback were skipped only because their slots are taken, the message is
 *    `<tier> unavailable: all local slots busy: basalt 3/3, corridor-inference 1/1`.
 * Slots: a local provider with `slots` is eligible only while fewer sessions than that run on it.
 * `held` is the provider this session already counts as running on: that slot is its own, so
 * it is left out of the count there (a sticky session on a full host stays).
 * Entries the registry check dropped (`tier.dropped`) are named in the fallback reason and the
 * refusal as `<model> not in the model registry`; a dropped cloud entry still makes the tier
 * cloud-configured, so an `onlyWhenCloudOff` fallback is not used while cloud is on.
 */
export function choose(tier: Tier, snap: Snapshot, opts: Options, current?: ModelRef, held?: string): Decision {
  const verdicts = tier.models.map((entry) => judge(entry, snap, opts, held))
  const route = (i: number, sticky = false): Decision => {
    const v = verdicts[i]
    const d: Decision = { kind: "route", model: tier.models[i].model, via: "models", reason: sticky ? "sticky" : v.ok ? v.note : "", sticky }
    return v.ok && v.overflow ? { ...d, overflow: v.overflow } : d
  }

  if (current) {
    const i = tier.models.findIndex((e) => sameModel(e.model, current))
    if (i >= 0 && verdicts[i].ok && !tier.models[i].overflow) return route(i, true)
  }

  const local = (i: number) => !isCloud(tier.models[i].model.providerID)
  const running = (i: number) => snap.providers[tier.models[i].model.providerID]?.running ?? 0
  const free = (i: number) => slotView(tier.models[i].model.providerID, snap, opts, held).free
  const better = (j: number, best: number) =>
    free(j) > free(best) || (free(j) === Infinity && free(best) === Infinity && running(j) < running(best))
  for (let i = 0; i < tier.models.length; ) {
    if (!local(i)) {
      if (verdicts[i].ok) return route(i)
      i++
      continue
    }
    let best = -1
    let j = i
    for (; j < tier.models.length && local(j); j++) {
      if (verdicts[j].ok && (best < 0 || better(j, best))) best = j
    }
    if (best >= 0) return route(best)
    i = j
  }

  const skips = [
    ...new Set(verdicts.flatMap((v, i) => (v.ok ? [] : [`${tier.models[i].model.providerID} ${v.cause}`]))),
    ...(tier.dropped ?? []).map((model) => `${formatModel(model)} not in the model registry`),
  ]
  const blocked = fallbackCause(tier, snap, opts, held)
  const fallbackBlocked = blocked?.cause
  const first = tier.fallback[0]
  if (first && blocked === undefined) {
    const why = skips.length > 0 ? skips.join(", ") : "no models"
    return { kind: "route", model: first.model, via: "fallback", reason: `fallback: ${why}`, sticky: false, fallbackWhy: why }
  }
  const busy = allLocalBusy(tier, verdicts, blocked)
  if (busy !== undefined) return { kind: "refuse", message: `${tier.name} unavailable: all local slots busy: ${busy.join(", ")}` }
  const causes = fallbackBlocked === undefined ? skips : [...skips, fallbackBlocked]
  const message = `${tier.name} unavailable: ${causes.length > 0 ? causes.join(", ") : "no models"}`
  return { kind: "refuse", message: onlyDroppedCloud(tier, fallbackBlocked) ? message + DROPPED_REMEDY : message }
}

/**
 * When the tier refuses only because local slots are taken: every local entry of `models` and the
 * fallback (if any) were skipped for their slots, and no local entry was dropped by the registry
 * check. Then the full hosts, once each, as "basalt 3/3"; else undefined. Cloud entries are not
 * named: they were not eligible, and the orchestrator's answer to a full host is to retry later.
 */
function allLocalBusy(tier: Tier, verdicts: Verdict[], fallback: { busy?: string } | undefined): string[] | undefined {
  const hosts = new Map<string, string>()
  for (const [i, entry] of tier.models.entries()) {
    if (isCloud(entry.model.providerID)) continue
    const v = verdicts[i]
    if (v.ok || v.busy === undefined) return undefined
    hosts.set(entry.model.providerID, v.busy)
  }
  if ((tier.dropped ?? []).some((model) => !isCloud(model.providerID))) return undefined
  const first = tier.fallback[0]
  if (first) {
    if (fallback?.busy === undefined) return undefined
    if (!hosts.has(first.model.providerID)) hosts.set(first.model.providerID, fallback.busy)
  }
  return hosts.size > 0 ? [...hosts].map(([id, busy]) => `${id} ${busy}`) : undefined
}

const ONLY_WHEN_CLOUD_OFF = "only when cloud is off"
const DROPPED_REMEDY = " — remove or correct the entry, or switch cloud off with /router cloud off"

/**
 * The tier refuses only because cloud is on: its `onlyWhenCloudOff` fallback is blocked, and every
 * cloud entry it was configured with was dropped by the registry check. Then the refusal says how
 * to resolve it.
 */
function onlyDroppedCloud(tier: Tier, fallbackBlocked: string | undefined): boolean {
  return fallbackBlocked !== undefined && fallbackBlocked.endsWith(ONLY_WHEN_CLOUD_OFF) &&
    !tier.models.some((e) => isCloud(e.model.providerID)) &&
    (tier.dropped ?? []).some((model) => isCloud(model.providerID))
}

/**
 * Entry eligibility (rule 1, as amended by the ledger ruling for Task 2):
 * - absent from `snap.providers`: not eligible ("no data");
 * - local: state is "ok", and with `slots` fewer sessions running there than slots (not counting
 *   the one `held` by this session);
 * - cloud: `snap.cloud`, `hasLogin`, state not "exhausted", and either
 *   (a) state "unknown" and `ceiling >= 100`, or
 *   (b) state known and `effectivePct < 100` and `effectivePct <= ceiling`,
 *   where `effectivePct` is the max of `usedPct` (missing counts as 0) and every
 *   `scoped[key]` whose key is a substring of the lower-cased model id;
 * - overflow: additionally `spendTodayUSD < opts.overflow.dailyCapUSD` (unknown spend fails).
 */
function judge(entry: Entry, snap: Snapshot, opts: Options, held: string | undefined): Verdict {
  const providerID = entry.model.providerID
  const st = snap.providers[providerID]
  if (!isCloud(providerID)) {
    if (!st) return skip("no data")
    if (st.state !== "ok") return skip(st.state)
    const view = slotView(providerID, snap, opts, held)
    const busy = slotsBusy(st, view)
    if (busy) return busy
    return pass(view.slots === undefined ? `${providerID} ${st.running} running` : `${providerID} ${st.running}/${view.slots} running`)
  }

  if (!snap.cloud) return skip("cloud off")
  if (!st) return skip("no data")
  if (!st.hasLogin) return skip("no login")

  // Every limit check is written as "skip unless <condition holds>", so a NaN fails closed.
  let note: string
  if (st.state === "unknown") {
    if (!(entry.ceiling >= 100)) return skip(`usage unknown, ceiling ${entry.ceiling}%`)
    note = `${providerID} usage unknown`
  } else if (st.state === "ok") {
    const usage = effectiveUsage(entry.model, st)
    if (!(usage.pct < 100 && usage.pct <= entry.ceiling)) return skip(usageCause(usage, entry.ceiling, st, snap.at))
    note = `${providerID} ${usageText(usage)}`
  } else {
    return skip(`${st.state}${resetSuffix(st, snap.at, " until")}`) // "exhausted" (or a misreported "down")
  }

  if (entry.overflow) {
    const cap = opts.overflow.dailyCapUSD
    const spend = st.spendTodayUSD
    if (spend === undefined) return skip("spend today unknown, overflow needs it")
    if (!(spend < cap)) return skip(Number.isNaN(spend) ? "spend today unreadable" : `daily overflow cap $${cap} reached`)
    return pass(`overflow: $${spend.toFixed(2)} of $${cap} today`, { spendUSD: spend, capUSD: cap })
  }
  return pass(note)
}

type Usage = { pct: number; scope?: string }

/** Whether a per-model cap keyed `key` (lower-case) applies to a model id: the key is part of the lower-cased id. */
export const scopeApplies = (modelId: string, key: string): boolean => key !== "" && modelId.toLowerCase().includes(key)

/** Max of `usedPct` (missing = 0) and the matching scoped caps. A NaN anywhere wins. */
function effectiveUsage(model: ModelRef, st: ProviderState): Usage {
  const id = model.id.toLowerCase()
  let best: Usage = { pct: st.usedPct ?? 0 }
  for (const [key, pct] of Object.entries(st.scoped ?? {})) {
    if (Number.isNaN(best.pct)) break
    if (scopeApplies(id, key) && (Number.isNaN(pct) || pct > best.pct)) best = { pct, scope: key }
  }
  return best
}

const usageText = (u: Usage): string => {
  const pct = Number.isNaN(u.pct) ? "unreadable" : `${Math.round(u.pct)}%`
  return u.scope === undefined ? `${pct} used` : `${u.scope} weekly cap ${pct}`
}

/** Why a known usage reading is not eligible. A scoped cap's reset is not `resetsAt`, so it gets none. */
function usageCause(u: Usage, ceiling: number, st: ProviderState, at: number): string {
  if (Number.isNaN(u.pct)) return usageText(u)
  const reset = (lead: string) => (u.scope === undefined ? resetSuffix(st, at, lead) : "")
  if (u.pct >= 100) return `${usageText(u)}${reset(" until")}`
  return `${usageText(u)} > ceiling ${ceiling}%${reset(", resets")}`
}

/**
 * Why the fallback cannot be used, or undefined when it can (or there is none). `busy` ("3/3") only
 * when its slots are all taken and nothing else blocks it.
 */
function fallbackCause(tier: Tier, snap: Snapshot, opts: Options, held: string | undefined): { cause: string; busy?: string } | undefined {
  const fb = tier.fallback[0]
  if (!fb) return undefined
  const name = `fallback ${formatModel(fb.model)}`
  if (isCloud(fb.model.providerID)) {
    const v = judge({ model: fb.model, ceiling: fb.ceiling, overflow: false, weight: 1 }, snap, opts, held)
    return v.ok ? undefined : { cause: `${name} ${v.cause}` }
  }
  const st = snap.providers[fb.model.providerID]
  if (!st) return { cause: `${name} no data` }
  if (st.state !== "ok") return { cause: `${name} ${st.state}` }
  const anyCloudLogin = tier.models.some(
    (e) => isCloud(e.model.providerID) && snap.providers[e.model.providerID]?.hasLogin === true,
  )
  // A cloud entry the registry does not list is still configured cloud: its login is never read.
  const droppedCloud = (tier.dropped ?? []).some((model) => isCloud(model.providerID))
  if (fb.onlyWhenCloudOff && snap.cloud && (anyCloudLogin || droppedCloud)) return { cause: `${name} ${ONLY_WHEN_CLOUD_OFF}` }
  const busy = slotsBusy(st, slotView(fb.model.providerID, snap, opts, held))
  if (busy && !busy.ok) return { cause: `${name} ${busy.cause}`, ...(busy.busy === undefined ? {} : { busy: busy.busy }) }
  return undefined
}

function resetSuffix(st: ProviderState, at: number, lead: string): string {
  return st.resetsAt === undefined ? "" : `${lead} ${formatReset(st.resetsAt, at)}`
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
const pad = (n: number) => String(n).padStart(2, "0")

/** Local time: "HH:MM" on the same local day as `at`, else "Ddd HH:MM". */
export function formatReset(ms: number, at: number): string {
  const d = new Date(ms)
  const now = new Date(at)
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const sameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  return sameDay ? hm : `${WEEKDAYS[d.getDay()]} ${hm}`
}
