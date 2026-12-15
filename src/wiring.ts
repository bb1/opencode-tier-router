/**
 * Small pieces of the OpenCode wiring that need no OpenCode to run, kept here
 * so `index.ts` stays adaptation only and these stay unit-tested.
 */
import { formatModel, isCloud, type Entry, type ModelRef, type Tier } from "./types.ts"

/** The provider whose model ids are tier names (also used by the router). */
export const TIER_PROVIDER = "tier"
const MAX_ERROR_TEXT = 120

/**
 * Keeps entries and fallbacks whose provider and model id are in the registry
 * (`has`; the variant is not checked) and that are not tier models themselves.
 * Each one dropped adds a warning; a tier left without a local model, in
 * `models` or as `fallback`, is dropped too. The input is not modified.
 */
export function validateTiers(
  tiers: Record<string, Tier>,
  has: (model: ModelRef) => boolean,
): { tiers: Record<string, Tier>; errors: string[] } {
  const errors: string[] = []
  const out: Record<string, Tier> = {}
  const problem = (m: ModelRef): string | undefined =>
    m.providerID === TIER_PROVIDER ? "is a tier model, not a real one" : has(m) ? undefined : "is not in the model registry"

  for (const [name, tier] of Object.entries(tiers)) {
    const where = `tier "${name}"`
    const models: Entry[] = []
    for (const entry of tier.models) {
      const why = problem(entry.model)
      if (why === undefined) models.push(entry)
      else errors.push(`${where}: "${formatModel(entry.model)}" ${why}; entry skipped`)
    }
    let fallback = tier.fallback
    if (fallback) {
      const why = problem(fallback.model)
      if (why !== undefined) {
        errors.push(`${where}: fallback "${formatModel(fallback.model)}" ${why}; fallback skipped`)
        fallback = undefined
      }
    }
    if (!models.some((e) => !isCloud(e.model.providerID)) && fallback === undefined) {
      errors.push(`${where}: has no local model left in "models" or "fallback"; tier dropped`)
      continue
    }
    out[name] = fallback ? { ...tier, models, fallback } : { name: tier.name, models }
  }
  return { tiers: out, errors }
}

/** Every provider named by an entry or a fallback, once, in first-seen order. */
export function providersIn(tiers: Record<string, Tier>): Set<string> {
  const ids = new Set<string>()
  for (const tier of Object.values(tiers)) {
    for (const e of tier.models) ids.add(e.model.providerID)
    if (tier.fallback) ids.add(tier.fallback.model.providerID)
  }
  return ids
}

/** The router's own rejections, which must reach the user unchanged: a policy refusal or an unknown tier. */
export function isRefusal(message: string, tierNames: readonly string[]): boolean {
  return message.startsWith('unknown tier "') || tierNames.some((t) => message.startsWith(`${t} unavailable: `))
}

/** Error class name and the first line of its message, with URLs and bearer tokens removed, for logs and errors. */
export function shortError(err: unknown): string {
  if (!(err instanceof Error)) return "non-Error thrown"
  const name = err.constructor?.name || err.name || "Error"
  const message = (err.message.split("\n")[0] ?? "")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>")
    .replace(/\bBearer\s+\S+/gi, "Bearer <redacted>")
    .trim()
  const short = message.length > MAX_ERROR_TEXT ? `${message.slice(0, MAX_ERROR_TEXT)}…` : message
  return short === "" ? name : `${name}: ${short}`
}

type Text = { type: "text"; text: string }

/**
 * A tool result's content with the routing line in front, as a text item.
 * String content becomes two text items. Missing content gives undefined:
 * the result is then left as it is rather than having its content replaced.
 */
export function withRoutingLine<C>(content: string | readonly C[] | undefined, line: string): (C | Text)[] | undefined {
  if (content === undefined) return undefined
  const head: Text = { type: "text", text: line }
  return typeof content === "string" ? [head, { type: "text", text: content }] : [head, ...content]
}

/** The child session ID in a completed subagent tool result's `output`. */
export function childSessionID(output: unknown): string | undefined {
  if (typeof output !== "object" || output === null) return undefined
  const id = (output as { sessionID?: unknown }).sessionID
  return typeof id === "string" && id !== "" ? id : undefined
}

/** `/router cloud on` → true, `/router cloud off` → false, anything else → undefined. */
export function cloudSwitch(text: string): boolean | undefined {
  const m = /^cloud\s+(on|off)$/i.exec(text.trim())
  return m ? m[1]!.toLowerCase() === "on" : undefined
}
