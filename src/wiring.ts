/**
 * Small pieces of the OpenCode wiring that need no OpenCode to run, kept here
 * so `index.ts` stays adaptation only and these stay unit-tested.
 */
import { formatModel, isCloud, TIER_PROVIDER, type Entry, type ModelRef, type OverflowSpend, type Tier } from "./types.ts"

/**
 * Keeps entries and fallbacks whose provider and model id are in the registry
 * (`has`; the variant is not checked) and that are not tier models themselves.
 * Each one dropped adds a warning; entries dropped because the registry does not
 * list them are kept in the tier's `dropped`, so the policy can name them and
 * still treat the tier as cloud-configured. A tier left without a local model,
 * in `models` or as `fallback`, is dropped too. The input is not modified.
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
    const dropped: ModelRef[] = []
    for (const entry of tier.models) {
      const why = problem(entry.model)
      if (why === undefined) models.push(entry)
      else errors.push(`${where}: "${formatModel(entry.model)}" ${why}; entry skipped`)
      if (why !== undefined && entry.model.providerID !== TIER_PROVIDER) dropped.push(entry.model)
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
    const kept: Tier = fallback ? { name: tier.name, models, fallback } : { name: tier.name, models }
    out[name] = dropped.length > 0 ? { ...kept, dropped } : kept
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

/** Key of the session instruction entry that tells a primary session's model its route. */
export const CONTEXT_ENTRY_KEY = "tier-router"

/** The facts of a route that a primary session's model is told. */
export type RouteFacts = { tier: string; model: ModelRef; via: "models" | "fallback"; fallbackWhy?: string; overflow?: OverflowSpend }

/**
 * The text of the `tier-router` context entry: one or two sentences naming the tier and the model
 * serving it; on a fallback, why and that answers may be weaker; on paid overflow, today's spend.
 */
export function contextEntry(r: RouteFacts): string {
  const head = `This session uses tier "${r.tier}", currently served by`
  const model = formatModel(r.model)
  if (r.via === "fallback") {
    return `${head} the local fallback ${model} because ${r.fallbackWhy ?? "no model in the tier is available"}. ` +
      "Answers may be weaker than usual for this tier; say so when it matters."
  }
  if (r.overflow) {
    return `${head} the paid overflow model ${model} ($${r.overflow.spendUSD.toFixed(2)} of $${r.overflow.capUSD} spent today). ` +
      "Mention the cost if the user asks for long or repeated work."
  }
  return `${head} ${model}.`
}
