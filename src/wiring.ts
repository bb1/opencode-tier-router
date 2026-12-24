/**
 * Small pieces of the OpenCode wiring that need no OpenCode to run, kept here
 * so `index.ts` stays adaptation only and these stay unit-tested.
 */
import { formatModel, hasLocalModel, isCloud, TIER_PROVIDER, type Entry, type ModelRef, type OverflowSpend, type Tier } from "./types.ts"

/**
 * Keeps entries and fallback entries whose provider and model id are in the registry
 * (`has`; the variant is not checked) and that are not tier models themselves.
 * Each one dropped adds a warning; entries and fallback entries dropped because the
 * registry does not list them are kept in the tier's `dropped`, so the policy can name
 * them and still treat the tier as cloud-configured. A tier left without a local model,
 * in `models` or in `fallback`, is dropped too, unless it says `requireLocal: false`.
 * The input is not modified.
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
    const fallback = tier.fallback.filter((fb) => {
      const why = problem(fb.model)
      if (why !== undefined) errors.push(`${where}: fallback "${formatModel(fb.model)}" ${why}; fallback skipped`)
      if (why !== undefined && fb.model.providerID !== TIER_PROVIDER) dropped.push(fb.model)
      return why === undefined
    })
    if (tier.requireLocal && !hasLocalModel(models, fallback)) {
      errors.push(`${where}: has no local model left in "models" or "fallback"; tier dropped`)
      continue
    }
    const kept: Tier = { name: tier.name, models, fallback, requireLocal: tier.requireLocal }
    out[name] = dropped.length > 0 ? { ...kept, dropped } : kept
  }
  return { tiers: out, errors }
}

/** Every provider named by an entry or a fallback entry, once, in first-seen order. */
export function providersIn(tiers: Record<string, Tier>): Set<string> {
  const ids = new Set<string>()
  for (const tier of Object.values(tiers)) {
    for (const e of tier.models) ids.add(e.model.providerID)
    for (const f of tier.fallback) ids.add(f.model.providerID)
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
export type RouteFacts = { tier: string; model: ModelRef; via: "models" | "fallback"; fallbackWhy?: string; overflow?: OverflowSpend; agent?: string }

/** The delegation and pacing protocol an orchestrator session is told; static guidance, never budget data. */
const ORCHESTRATOR_PROTOCOL =
  " Delegation protocol: you plan, dispatch, review and decide; you do not implement, research or verify work yourself. " +
  "Every unit of work goes to a subagent on a tier/* agent, matched to its complexity; touch files only as far as planning a dispatch, writing one, or reviewing a result requires. " +
  "Pacing protocol: before a substantial dispatch wave, after any quota failure, or whenever you need to know whether capacity is free, call `router_status` and follow its PACE block. " +
  "When a child reports back, immediately dispatch its follow-up, or the next task in your plan when none is obvious, and keep dispatching while capacity is free: " +
  "a local slot with room (its running count below its M), or cloud-bound work up to the total cloud slots the PACE block states — that total is your whole cloud signal; you do not choose or reason about providers, the router places each cloud subagent for you. " +
  "When capacity is exhausted, wait for the next completion before dispatching more; when the plan has nothing left to delegate, stop and report. " +
  "CONSERVE never means stop: local lanes keep running — dispatch local subagents while their slots have room — and only optional cloud-bound work is deferred. Never drop a required gate or downgrade required expertise. " +
  "When `router_status` says off-hours are near or have begun, dispatch only short tasks; list what is left for the user instead of starting it, unless they ask you to go on. " +
  "You make no budget calculations yourself."

/**
 * The text of the `tier-router` context entry: one or two sentences naming the tier and the model
 * serving it; on a fallback ("the local fallback" or, on a cloud one, "the fallback"), why and that
 * answers may be weaker; on paid overflow, today's spend. An `orchestrator` session additionally
 * carries the delegation and pacing protocol.
 */
export function contextEntry(r: RouteFacts): string {
  const head = `This session uses tier "${r.tier}", currently served by`
  const model = formatModel(r.model)
  let text: string
  if (r.via === "fallback") {
    text = `${head} the ${isCloud(r.model.providerID) ? "" : "local "}fallback ${model} because ${r.fallbackWhy ?? "no model in the tier is available"}. ` +
      "Answers may be weaker than usual for this tier; say so when it matters."
  } else if (r.overflow) {
    text = `${head} the paid overflow model ${model} ($${r.overflow.spendUSD.toFixed(2)} of $${r.overflow.capUSD} spent today). ` +
      "Mention the cost if the user asks for long or repeated work."
  } else {
    text = `${head} ${model}.`
  }
  return r.agent === "orchestrator" ? text + ORCHESTRATOR_PROTOCOL : text
}
