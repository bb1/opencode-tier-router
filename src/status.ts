import { windDownLine } from "./offhours.ts"
import { pacingReport, pacingText } from "./pacing.ts"
import { choose, formatReset, formatTokens } from "./policy.ts"
import { formatModel, slotsOf, type Options, type ProviderState, type Snapshot } from "./types.ts"

/**
 * The router's status as plain text, in this order: `cloud: on` or `cloud: off`;
 * one line per provider in snapshot order
 * (`name  state  used%  resets <time>  running N  spend $x of $cap today`, `running N/M` for a
 * provider with M slots — for one with `slots: "auto"`, `running N/M (host, KV <used>/<budget>)`,
 * or `running N (KV unknown)` when the host reports no KV reading,
 * each part only when known, plus the detail when the state is not ok); a blank
 * line; one line per tier with the model `choose` picks now (no current model)
 * and why, or why it is unavailable; a blank line and `managed sessions: N`; then
 * `warnings:` with each options error.
 */
export function formatStatus(snap: Snapshot, opts: Options, errors: string[], managed: number): string {
  const providers = Object.entries(snap.providers)
  const nameWidth = Math.max(0, ...providers.map(([name]) => name.length))
  const stateWidth = Math.max(0, ...providers.map(([, st]) => st.state.length))
  const lines = [`cloud: ${snap.cloud ? "on" : "off"}`]
  for (const [name, st] of providers) {
    lines.push([name.padEnd(nameWidth), st.state.padEnd(stateWidth), ...providerParts(name, st, snap.at, opts)].join("  ").trimEnd())
  }

  lines.push("")
  for (const tier of Object.values(opts.tiers)) {
    const d = choose(tier, snap, opts)
    if (d.kind === "route") {
      lines.push(`${tier.name} → ${formatModel(d.model)} (${d.reason})`)
    } else {
      const prefix = `${tier.name} unavailable: `
      const why = d.message.startsWith(prefix) ? d.message.slice(prefix.length) : d.message
      lines.push(`${tier.name}: unavailable (${why})`)
    }
  }

  lines.push("", `managed sessions: ${managed}`)
  if (errors.length > 0) lines.push("", "warnings:", ...errors.map((e) => `  ${e}`))
  return lines.join("\n")
}

function providerParts(name: string, st: ProviderState, at: number, opts: Options): string[] {
  const parts: string[] = []
  if (st.usedPct !== undefined) parts.push(Number.isFinite(st.usedPct) ? `${Math.round(st.usedPct)}%` : "?%")
  if (st.resetsAt !== undefined) parts.push(`resets ${formatReset(st.resetsAt, at)}`)
  const slots = slotsOf(opts, name)
  if (slots === "auto") {
    // Live-KV admission: the count (sessions and in-flight requests, whichever is higher) against
    // the server's live slot count, the host's live KV occupancy in parens; with no KV reading the
    // denominator is unknown, never guessed.
    const count = st.used ?? st.running
    if (st.kvUsed === undefined || st.kvBudget === undefined || st.kvSlots === undefined || st.kvSlots <= 0) {
      parts.push(`running ${count} (KV unknown)`)
    } else {
      const held = Math.max(0, (st.kvCommitted ?? 0) - st.kvUsed)
      parts.push(held > 0
        ? `running ${count}/${st.kvSlots} (host, KV ${formatTokens(st.kvUsed)} + ${formatTokens(held)} held/${formatTokens(st.kvBudget)})`
        : `running ${count}/${st.kvSlots} (host, KV ${formatTokens(st.kvUsed)}/${formatTokens(st.kvBudget)})`)
    }
  } else if (st.used !== undefined) {
    // Attribution: the cap's count — the sessions running there and the in-flight OpenCode
    // requests, whichever is higher — against the slots, the host's total in parens.
    const total = st.hostBusy ?? st.used
    parts.push(slots === undefined ? `running ${st.used} (host ${total})` : `running ${st.used}/${slots} (host ${total})`)
  } else {
    const src = st.source === undefined ? "" : ` (${st.source})`
    parts.push(slots === undefined ? `running ${st.running}${src}` : `running ${st.running}/${slots}${src}`)
  }
  if (st.spendTodayUSD !== undefined) {
    const spend = Number.isFinite(st.spendTodayUSD) ? `$${st.spendTodayUSD.toFixed(2)}` : "$?"
    parts.push(`spend ${spend} of $${opts.overflow.dailyCapUSD} today`)
  }
  if (st.state !== "ok" && st.detail !== "") parts.push(`(${st.detail})`)
  return parts
}

/**
 * The status with the PACE block appended (none when cloud is off: no pacing without cloud), then the
 * wind-down line near and during the off-hours, cloud or not: local work stops with the machine too.
 */
export function withPacing(status: string, snap: Snapshot, opts: Options): string {
  const windDown = windDownLine(snap.at, opts.offHours)
  return [status, ...(snap.cloud ? [pacingText(pacingReport(snap, opts), snap)] : []), ...(windDown === undefined ? [] : [windDown])].join("\n")
}
