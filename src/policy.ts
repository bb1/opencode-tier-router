import {
  formatModel,
  hasLocalModel,
  isCloud,
  sameModel,
  slotsOf,
  type Decision,
  type Entry,
  type Fallback,
  type ModelRef,
  type Options,
  type OverflowSpend,
  type ProviderState,
  type Snapshot,
  type Tier,
  type UsageWindow,
} from "./types.ts"
import { quietWindow } from "./quiet.ts"

/** `busy` ("3/3", "950k/1M KV") only when a local provider was skipped because its slots are taken. */
type Verdict = { ok: true; note: string; overflow?: OverflowSpend } | { ok: false; cause: string; busy?: string }

const pass = (note: string, overflow?: OverflowSpend): Verdict => (overflow ? { ok: true, note, overflow } : { ok: true, note })
const skip = (cause: string): Verdict => ({ ok: false, cause })

/** A local provider's slot view as this session sees it: the numeric cap, `auto` for live-KV admission, and whether this session holds it or is charged on it. */
type SlotView = { slots?: number; auto: boolean; held: boolean; charged: boolean }

function slotView(providerID: string, opts: Options, held: string | undefined, charged: ReadonlySet<string> | undefined): SlotView {
  const slots = slotsOf(opts, providerID)
  return { slots: slots === "auto" ? undefined : slots, auto: slots === "auto", held: held === providerID, charged: charged?.has(providerID) ?? false }
}

/** The KV reserve a new `auto` session must leave free: one tenth of the live budget, rounded up. */
export const kvReserve = (budget: number): number => Math.ceil(budget / 10)

/** A token count in human form: `999 → "999"`, `506347 → "506k"`, `1048576 → "1M"`. */
export const formatTokens = (n: number): string => {
  if (n < 1000) return `${n}`
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`
  return `${Math.round((n / 1_000_000) * 10) / 10}M`
}

/**
 * The number the slot cap counts for a provider: the sessions running there and the in-flight
 * OpenCode requests (`used`, set for a provider with a live event stream), whichever is higher;
 * `running` alone without a stream. Serves the gate, the routing note, the refusal and the status.
 */
export const slotsUsed = (st: ProviderState): number => st.used ?? st.running

/**
 * Why a live local provider is not eligible for its slots, or undefined when it has a free slot (or no limit).
 * A session never needs a second slot where it already runs: the check passes for the provider it
 * holds, however full the host is. Otherwise the cap counts `slotsUsed` — other clients' load
 * never consumes the budget. An `auto` provider admits by the live KV instead: a new session fits
 * while `kvUsed + held + kvReserve(kvBudget) ≤ kvBudget`, where `held` is the committed context of
 * holding sessions beyond what is already in flight (`max(0, kvCommitted − kvUsed)`); the server's
 * slot count caps concurrent requests (`hostBusy ≥ kvSlots` blocks), reserved sessions alone never
 * do. A session charged on the provider passes the KV gate — it never competes with itself.
 * With the KV data unknown it fails closed for new sessions.
 */
function slotsBusy(st: ProviderState, view: SlotView): Verdict | undefined {
  if (view.held) return undefined // a session never needs a second slot where it already runs
  if (view.auto) {
    const { kvUsed, kvBudget, kvSlots } = st
    if (kvUsed === undefined || kvBudget === undefined) return skip("KV unknown")
    const held = Math.max(0, (st.kvCommitted ?? 0) - kvUsed)
    if (!view.charged && kvUsed + held + kvReserve(kvBudget) > kvBudget) {
      const busy = `${formatTokens(kvUsed + held)}/${formatTokens(kvBudget)} KV`
      const cause = held > 0
        ? `KV ${formatTokens(kvUsed)} + ${formatTokens(held)} held + ${formatTokens(kvReserve(kvBudget))} reserve over ${formatTokens(kvBudget)}`
        : `KV ${formatTokens(kvUsed)} + ${formatTokens(kvReserve(kvBudget))} reserve over ${formatTokens(kvBudget)}`
      return { ok: false, cause, busy }
    }
    const { hostBusy } = st
    if (kvSlots !== undefined && hostBusy !== undefined && hostBusy >= kvSlots) return countBusy(st, hostBusy, kvSlots)
    return undefined
  }
  if (view.slots === undefined) return undefined
  if (slotsUsed(st) < view.slots) return undefined
  return countBusy(st, slotsUsed(st), view.slots)
}

/** The count-busy verdict at or over `cap`: "<count>/<cap> slots busy", naming the host source when it reported. */
function countBusy(st: ProviderState, count: number, cap: number): Verdict {
  const busy = `${count}/${cap}`
  const src = st.source === undefined ? "" : ` (${st.source})`
  return { ok: false, cause: `${busy} slots busy${src}`, busy }
}

/**
 * The routing note for an `auto` provider: the sessions against the server's live slot count, then
 * the live KV occupancy. A held session skips the KV gate, so this can be reached without the KV
 * fields; when any is missing the note falls back to the plain running note (never "NaN"/"undefined").
 */
function autoNote(providerID: string, st: ProviderState): string {
  const { kvUsed, kvBudget, kvSlots } = st
  if (kvUsed === undefined || kvBudget === undefined || kvSlots === undefined) return `${providerID} ${st.running} running`
  const held = Math.max(0, (st.kvCommitted ?? 0) - kvUsed)
  if (held > 0) return `${providerID} ${slotsUsed(st)}/${kvSlots} running, KV ${formatTokens(kvUsed)} + ${formatTokens(held)} held/${formatTokens(kvBudget)}`
  return `${providerID} ${slotsUsed(st)}/${kvSlots} running, KV ${formatTokens(kvUsed)}/${formatTokens(kvBudget)}`
}

/**
 * Picks the model that serves `tier` now. Pure: the only time input is `snap.at`.
 * 1. eligibility per entry (see `judge`);
 * 2. `current`, if it is an eligible, non-overflow entry of `models`, wins ("sticky"), even when
 *    another entry has more headroom or a local entry is free again; a session on a fallback
 *    entry or on a paid overflow entry is not sticky;
 * 3. else the entries of `models` are equals, ranked:
 *    a. eligible local entries first (locals cost nothing): the least loaded one serves — the
 *       merged running count (host-reported busy or the router's session count, whichever is
 *       higher), so the local hosts stay balanced; `slots` takes no part in the ranking, it only
 *       decides eligibility; ties go to the earliest entry;
 *    b. else eligible cloud entries that are not overflow, by `headroom` (most first); on equal
 *       headroom a known reading beats an unknown one, then the earliest entry;
 *    c. else eligible overflow entries, ranked the same way;
 * 4. else the fallback list, in order: the first entry that is eligible as an entry would be
 *    (its own `ceiling`; overflow by provider) and whose `onlyWhenCloudOff` condition holds;
 *    its reason names why `models` (and any earlier fallback entry) was not usable;
 * 5. else refuse, naming every skipped provider and fallback entry with its cause and reset time:
 *    - with cloud off and no local model in the tier (`requireLocal: false`):
 *      `<tier> unavailable: cloud off and the tier has no local model — switch cloud on with /router cloud on`;
 *    - when every local entry and local fallback entry was skipped only because their slots are
 *      taken: `<tier> unavailable: all local slots busy: basalt 3/3, corridor-inference 1/1`.
 * Slots: a local provider with `slots` is eligible only while fewer sessions than that run on it;
 * with `"auto"` a new session is admitted by the live KV occupancy instead (see `slotsBusy`).
 * `held` is the provider this session already runs on: its slot check passes there, however full
 * the host is — a session never needs a second slot where it already runs (a sticky session on a
 * full host stays, and a follow-up to a running agent is never refused or moved for slots).
 * `failed` holds the models that hit their cap in this turn: each is skipped in every variant, whatever
 * its provider's reading says. They stay in the tier, so the tier still counts as cloud-configured.
 * `charged` holds the providers this session's own context is charged on: an `auto` provider in
 * `charged` passes the KV gate, so a session never competes with itself.
 * Entries the registry check dropped (`tier.dropped`) are named in the fallback reason and the
 * refusal as `<model> not in the model registry`; a dropped cloud entry still makes the tier
 * cloud-configured, so an `onlyWhenCloudOff` fallback entry is not used while cloud is on.
 */
export function choose(tier: Tier, snap: Snapshot, opts: Options, current?: ModelRef, held?: string, failed: readonly ModelRef[] = [], charged?: ReadonlySet<string>): Decision {
  const verdicts = tier.models.map((entry) => judge(entry, snap, opts, held, failed, charged))
  const route = (i: number, sticky = false): Decision => {
    const v = verdicts[i]
    const d: Decision = { kind: "route", model: tier.models[i].model, via: "models", reason: sticky ? "sticky" : v.ok ? v.note : "", sticky }
    return v.ok && v.overflow ? { ...d, overflow: v.overflow } : d
  }

  if (current) {
    const i = tier.models.findIndex((e) => sameModel(e.model, current))
    if (i >= 0 && verdicts[i].ok && !tier.models[i].overflow) return route(i, true)
  }

  const eligible = tier.models.flatMap((_, i) => (verdicts[i].ok ? [i] : []))
  const local = (i: number) => !isCloud(tier.models[i].model.providerID)
  // Balance the local hosts: the least loaded one serves — the merged running count (host-reported
  // busy or the router's session count, whichever is higher), exactly as the status shows it.
  // Slots play no part in the ranking; they only decide eligibility above. Ties go to the
  // earliest entry.
  const running = (i: number) => snap.providers[tier.models[i].model.providerID]?.running ?? 0
  const emptier = (j: number, best: number) => running(j) < running(best)
  const firstBest = (ids: number[], better: (j: number, best: number) => boolean): number =>
    ids.reduce((best, j) => (best < 0 || better(j, best) ? j : best), -1)

  const bestLocal = firstBest(eligible.filter(local), emptier)
  if (bestLocal >= 0) return route(bestLocal)

  const st = (i: number) => snap.providers[tier.models[i].model.providerID]!
  const room = (i: number) => headroom(tier.models[i], st(i))
  const known = (i: number) => st(i).state !== "unknown"
  const moreHeadroom = (j: number, best: number) => room(j) > room(best) || (room(j) === room(best) && known(j) && !known(best))
  for (const overflow of [false, true]) {
    const best = firstBest(eligible.filter((i) => !local(i) && tier.models[i].overflow === overflow), moreHeadroom)
    if (best >= 0) return route(best)
  }

  const skips = [
    ...new Set(verdicts.flatMap((v, i) => (v.ok ? [] : [`${tier.models[i].model.providerID} ${v.cause}`]))),
    ...(tier.dropped ?? []).map((model) => `${formatModel(model)} not in the model registry`),
  ]
  const fallbackSkips: FallbackSkip[] = []
  for (const fb of tier.fallback) {
    const v = judgeFallback(tier, fb, snap, opts, held, failed, charged)
    if (!v.ok) {
      fallbackSkips.push(v)
      continue
    }
    const causes = [...skips, ...fallbackSkips.map((f) => f.cause)]
    const why = causes.length > 0 ? causes.join(", ") : "no models"
    const d: Decision = { kind: "route", model: fb.model, via: "fallback", reason: `fallback: ${why}`, sticky: false, fallbackWhy: why }
    return v.overflow ? { ...d, overflow: v.overflow } : d
  }

  if (!snap.cloud && !hasLocalModel(tier.models, tier.fallback) && !(tier.dropped ?? []).some((model) => !isCloud(model.providerID))) {
    return { kind: "refuse", message: `${tier.name} unavailable: ${CLOUD_OFF_NO_LOCAL}` }
  }
  const busy = allLocalBusy(tier, verdicts, fallbackSkips)
  if (busy !== undefined) return { kind: "refuse", message: `${tier.name} unavailable: all local slots busy: ${busy.join(", ")}` }
  const causes = [...skips, ...fallbackSkips.map((f) => f.cause)]
  const message = `${tier.name} unavailable: ${causes.length > 0 ? causes.join(", ") : "no models"}`
  return { kind: "refuse", message: onlyDroppedCloud(tier, fallbackSkips) ? message + DROPPED_REMEDY : message }
}

/**
 * How much room a cloud entry has: `(ceiling − effective used %) × weight`, where the effective
 * use is the provider's fullest window together with the per-model caps that match the model.
 * Unknown usage (eligible only with ceiling 100), a missing provider or an unreadable value
 * count as 0. Never negative. Used to rank eligible cloud entries; locals rank by slots instead.
 */
export function headroom(entry: Entry, st: ProviderState | undefined): number {
  if (st === undefined || st.state === "unknown") return 0
  const room = (entry.ceiling - effectiveUsage(entry.model, st).pct) * entry.weight
  return Number.isFinite(room) && room > 0 ? room : 0
}

/** A fallback entry that cannot be used: its cause as named in reasons, and `busy` ("3/3") only for full slots. */
type FallbackSkip = { ok: false; model: ModelRef; cause: string; busy?: string }

/**
 * A fallback entry viewed as an entry of `models` (its own `ceiling`; overflow when it is on the
 * overflow provider; weight 1), plus its `onlyWhenCloudOff` condition: such an entry is not used
 * while cloud is on and the tier is cloud-configured (a cloud entry, in `models` or the fallback
 * list, has a login, or a cloud entry was dropped by the registry check). A provider that is down
 * or has no data is named for that first; full slots only when nothing else blocks the entry.
 */
function judgeFallback(tier: Tier, fb: Fallback, snap: Snapshot, opts: Options, held: string | undefined, failed: readonly ModelRef[], charged?: ReadonlySet<string>): Extract<Verdict, { ok: true }> | FallbackSkip {
  const name = `fallback ${formatModel(fb.model)}`
  const entry: Entry = { model: fb.model, ceiling: fb.ceiling, overflow: fb.model.providerID === opts.overflow.provider, weight: 1 }
  const v = judge(entry, snap, opts, held, failed, charged)
  if (!v.ok && v.busy === undefined) return { ok: false, model: fb.model, cause: `${name} ${v.cause}` }
  if (fb.onlyWhenCloudOff && snap.cloud && cloudConfigured(tier, snap)) return { ok: false, model: fb.model, cause: `${name} ${ONLY_WHEN_CLOUD_OFF}` }
  if (!v.ok) return { ok: false, model: fb.model, cause: `${name} ${v.cause}`, ...(v.busy === undefined ? {} : { busy: v.busy }) }
  return v
}

/** A cloud entry of the tier (in `models` or the fallback list) has a login, or one was dropped by the registry check. */
function cloudConfigured(tier: Tier, snap: Snapshot): boolean {
  const models = [...tier.models.map((e) => e.model), ...tier.fallback.map((f) => f.model)]
  const anyCloudLogin = models.some((m) => isCloud(m.providerID) && snap.providers[m.providerID]?.hasLogin === true)
  // A cloud entry the registry does not list is still configured cloud: its login is never read.
  return anyCloudLogin || (tier.dropped ?? []).some((model) => isCloud(model.providerID))
}

/**
 * When the tier refuses only because local slots are taken: every local entry of `models` and every
 * local fallback entry were skipped for their slots, and no local entry was dropped by the registry
 * check. Then the full hosts, once each, as "basalt 3/3"; else undefined. Cloud entries (in `models`
 * or the fallback list) are not named: they were not eligible, and the orchestrator's answer to a
 * full host is to retry later.
 */
function allLocalBusy(tier: Tier, verdicts: Verdict[], fallbackSkips: FallbackSkip[]): string[] | undefined {
  const hosts = new Map<string, string>()
  for (const [i, entry] of tier.models.entries()) {
    if (isCloud(entry.model.providerID)) continue
    const v = verdicts[i]
    if (v.ok || v.busy === undefined) return undefined
    hosts.set(entry.model.providerID, v.busy)
  }
  if ((tier.dropped ?? []).some((model) => !isCloud(model.providerID))) return undefined
  for (const fb of fallbackSkips) {
    if (isCloud(fb.model.providerID)) continue
    if (fb.busy === undefined) return undefined
    if (!hosts.has(fb.model.providerID)) hosts.set(fb.model.providerID, fb.busy)
  }
  return hosts.size > 0 ? [...hosts].map(([id, busy]) => `${id} ${busy}`) : undefined
}

const ONLY_WHEN_CLOUD_OFF = "only when cloud is off"
const DROPPED_REMEDY = " — remove or correct the entry, or switch cloud off with /router cloud off"
const CLOUD_OFF_NO_LOCAL = "cloud off and the tier has no local model — switch cloud on with /router cloud on"

/**
 * The tier refuses only because cloud is on: an `onlyWhenCloudOff` fallback entry is blocked, the
 * tier keeps no cloud entry (in `models` or the fallback list), and a cloud entry it was configured
 * with was dropped by the registry check. Then the refusal says how to resolve it.
 */
function onlyDroppedCloud(tier: Tier, fallbackSkips: FallbackSkip[]): boolean {
  return fallbackSkips.some((f) => f.cause.endsWith(ONLY_WHEN_CLOUD_OFF)) &&
    !tier.models.some((e) => isCloud(e.model.providerID)) &&
    !tier.fallback.some((f) => isCloud(f.model.providerID)) &&
    (tier.dropped ?? []).some((model) => isCloud(model.providerID))
}

/**
 * Entry eligibility (rule 1, as amended by the ledger ruling for Task 2):
 * - a `failed` model (it hit its cap in this turn) is skipped first, with `hit its limit`;
 * - quiet hours: a provider inside its `quietHours` window is skipped with `quiet hours <window>`,
 *   before anything else — a session sticky on it is re-routed at its next prompt;
 * - 5-hour buffer (owner rule, design item 10): a cloud provider over 80% used on its 5-hour window
 *   is skipped with `5h buffer <pct>% used until <reset>`, except in the last 15 minutes before the
 *   reset; a missing reset time keeps it blocked;
 * - absent from `snap.providers`: not eligible ("no data");
 * - local: state is "ok", and either `held` is the provider — the check passes for it, however
 *   full the host is — or `slotsUsed(st)`, the sessions running there and the in-flight OpenCode
 *   requests whichever is higher, is under `slots`. With `slots: "auto"` the cap is the live KV
 *   occupancy instead: eligible while `kvUsed + held + kvReserve(kvBudget) ≤ kvBudget`
 *   (`held = max(0, kvCommitted − kvUsed)`); the live
 *   `kvSlots` count caps concurrent requests (`hostBusy`), reserved sessions alone never block;
 *   unknown KV fails closed (`KV unknown`), and `held` or a `charged` provider bypasses the KV gate;
 * - cloud: `snap.cloud`, `hasLogin`, state not "exhausted", and either
 *   (a) state "unknown" and `ceiling >= 100`, or
 *   (b) state known and `effectivePct < 100` and `effectivePct <= ceiling`,
 *   where `effectivePct` is the max of `usedPct` (missing counts as 0) and every
 *   `scoped[key]` whose key is a substring of the lower-cased model id;
 * - overflow: additionally `spendTodayUSD < opts.overflow.dailyCapUSD` (unknown spend fails).
 */
function judge(entry: Entry, snap: Snapshot, opts: Options, held: string | undefined, failed: readonly ModelRef[], charged?: ReadonlySet<string>): Verdict {
  const providerID = entry.model.providerID
  if (failed.some((f) => f.providerID === providerID && f.id === entry.model.id)) return skip("hit its limit")
  const quiet = quietWindow(providerID, snap.at, opts.quietHours ?? {})
  if (quiet !== undefined) return skip(`quiet hours ${quiet}`)
  const st = snap.providers[providerID]
  if (!isCloud(providerID)) {
    if (!st) return skip("no data")
    if (st.state !== "ok") return skip(st.state)
    const view = slotView(providerID, opts, held, charged)
    const busy = slotsBusy(st, view)
    if (busy) return busy
    if (view.auto) return pass(autoNote(providerID, st))
    return pass(view.slots === undefined ? `${providerID} ${st.running} running` : `${providerID} ${slotsUsed(st)}/${view.slots} running`)
  }

  if (!snap.cloud) return skip("cloud off")
  if (!st) return skip("no data")
  if (!st.hasLogin) return skip("no login")

  // Owner rule (design item 10, flipped 2026-12-21): a cloud provider above its 5-hour cap (100% for
  // everyone by default; claude-agent 80% — its headroom reserve) is blocked for every tier until the
  // last 15 minutes before its reset; a missing reset time keeps it blocked.
  const gate = fiveHourBuffer(st, snap.at, providerID)
  if (gate !== undefined) {
    return skip(gate.resetsAt === undefined
      ? `5h buffer ${gate.usedPct}% used (reset unknown)`
      : `5h buffer ${gate.usedPct}% used until ${formatReset(gate.resetsAt, snap.at)}`)
  }

  // Owner 2026-12-21: the claude usage-credit pool is separate from the plan windows. When it is
  // out, the credit-gated models (fable) are unavailable; opus/sonnet ride the plan windows and are
  // unaffected, and the provider itself is not marked exhausted (no contradiction, no recovery flag).
  if (st.creditsExhausted === true && scopeApplies(entry.model.id, CREDIT_GATED_SCOPE)) {
    return skip("usage credits exhausted")
  }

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

const FULL_WINDOW_PCT = 100
/** Owner 2026-12-21 (flipped): 100% is the default 5-hour target for every provider. Claude keeps a
 *  headroom reserve — it is buffer-blocked and paced against 80%, and its 80–100% band stays
 *  architect-only via the tier ceiling. */
const HEADROOM_CAP: Record<string, number> = { "claude-agent": 80 }
export const BUFFER_RELEASE_MS = 15 * 60_000
const FIVE_HOURS_MS = 5 * 3_600_000

/** The 5-hour ceiling a cloud provider is buffer-blocked and paced against: 100% for everyone by default; claude-agent 80% (its headroom reserve, owner 2026-12-21 flipped). */
export const fiveHourCapFor = (providerID: string): number => HEADROOM_CAP[providerID] ?? FULL_WINDOW_PCT

/** The provider's 5-hour window: by stated length first, then by name. */
function fiveHourWindow(st: ProviderState): UsageWindow | undefined {
  return (st.windows ?? []).find((w) => w.lengthMs === FIVE_HOURS_MS || w.name === "5-hour")
}

/**
 * The 5-hour buffer rule as a gate: defined when a cloud provider is at or over its 5-hour cap
 * (`fiveHourCapFor`: 100% for everyone by default; claude-agent 80% — its headroom reserve) and not
 * in the last 15 minutes before the reset; a missing reset time keeps it blocked. Also used by the
 * consumption report to say when a buffer-blocked entry comes back.
 */
export function fiveHourBuffer(st: ProviderState, at: number, providerID: string): { usedPct: number; resetsAt?: number } | undefined {
  const w = fiveHourWindow(st)
  if (w === undefined || !(w.usedPct >= fiveHourCapFor(providerID))) return undefined
  if (w.resetsAt === undefined) return { usedPct: w.usedPct }
  if (at >= w.resetsAt - BUFFER_RELEASE_MS) return undefined
  return { usedPct: w.usedPct, resetsAt: w.resetsAt }
}

/** Whether a per-model cap keyed `key` (lower-case) applies to a model id: the key is part of the lower-cased id. */
export const scopeApplies = (modelId: string, key: string): boolean => key !== "" && modelId.toLowerCase().includes(key)

/** The claude models gated by the separate usage-credit pool (owner 2026-12-21): fable. A credit-out blocks only these. */
const CREDIT_GATED_SCOPE = "fable"

/**
 * Whether a model is gated by the claude usage-credit pool (fable). Its quota errors are credit
 * signals, not provider-health signals: the router vetoes the retry but must not mark the provider,
 * which would take opus/sonnet down with it.
 */
export const isCreditGated = (model: ModelRef): boolean => scopeApplies(model.id, CREDIT_GATED_SCOPE)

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
