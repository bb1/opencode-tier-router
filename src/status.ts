import { choose } from "./policy.ts"
import { formatModel, type Options, type ProviderState, type Snapshot } from "./types.ts"

/**
 * The router's status as plain text, in this order: one line per provider in
 * snapshot order (`name  state  used%  resets <time>  running N  spend $x of $cap today`,
 * each part only when known, plus the detail when the state is not ok); a blank
 * line; one line per tier with the model `choose` picks now (no current model)
 * and why, or why it is unavailable; then `warnings:` with each options error.
 */
export function formatStatus(snap: Snapshot, opts: Options, errors: string[]): string {
  const providers = Object.entries(snap.providers)
  const nameWidth = Math.max(0, ...providers.map(([name]) => name.length))
  const stateWidth = Math.max(0, ...providers.map(([, st]) => st.state.length))
  const lines = providers.map(([name, st]) =>
    [name.padEnd(nameWidth), st.state.padEnd(stateWidth), ...providerParts(st, snap.at, opts)].join("  ").trimEnd(),
  )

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

  if (errors.length > 0) lines.push("", "warnings:", ...errors.map((e) => `  ${e}`))
  return lines.join("\n")
}

function providerParts(st: ProviderState, at: number, opts: Options): string[] {
  const parts: string[] = []
  if (st.usedPct !== undefined) parts.push(Number.isFinite(st.usedPct) ? `${Math.round(st.usedPct)}%` : "?%")
  if (st.resetsAt !== undefined) parts.push(`resets ${formatReset(st.resetsAt, at)}`)
  parts.push(`running ${st.running}`)
  if (st.spendTodayUSD !== undefined) {
    const spend = Number.isFinite(st.spendTodayUSD) ? `$${st.spendTodayUSD.toFixed(2)}` : "$?"
    parts.push(`spend ${spend} of $${opts.overflow.dailyCapUSD} today`)
  }
  if (st.state !== "ok" && st.detail !== "") parts.push(`(${st.detail})`)
  return parts
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
const pad = (n: number) => String(n).padStart(2, "0")

/** Local time: "HH:MM" on the same local day as `at`, else "Ddd HH:MM" (as in the policy's refusal text). */
function formatReset(ms: number, at: number): string {
  const d = new Date(ms)
  const now = new Date(at)
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const sameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  return sameDay ? hm : `${WEEKDAYS[d.getDay()]} ${hm}`
}
