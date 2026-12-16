/**
 * Checks a tier configuration: the tier router's entry in an OpenCode config, against the list of
 * models OpenCode offers. Pure: the parsed config object and the model list come in, a structured
 * result goes out. It never echoes a provider block, a URL, a header or an option value other than
 * the tier lists.
 */
import { parseOptions, parseModel, type OptionsEnv } from "./options.ts"
import { formatModel, isCloud, TIER_PROVIDER, type ModelRef, type Options, type Tier } from "./types.ts"

export type CheckResult = { tiers: string[]; agents: string[]; fixedAgents: string[]; errors: string[]; warnings: string[] }

/** Agents that keep a fixed model on purpose; never reported as "not routed". */
const FIXED_BY_DESIGN = new Set(["compaction", "research", "untrusted-web", "untrusted-mail"])

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const base = (m: ModelRef): string => `${m.providerID}/${m.id}`

/** The tier router's entry: a package ending in `opencode-tier-router` or `opencode-tier-router/plugin`, or options holding `tiers`. */
function isRouterEntry(p: unknown): p is { options?: unknown } {
  if (!isRecord(p)) return false
  const pkg = typeof p.package === "string" ? p.package.replace(/\/+$/, "") : ""
  if (pkg.endsWith("opencode-tier-router") || pkg.endsWith("opencode-tier-router/plugin")) return true
  return isRecord(p.options) && isRecord(p.options.tiers)
}

/** The tier router's plugin entry in a parsed OpenCode config: its raw options, or why there is none to use. */
export function findRouterEntry(config: unknown): { options: unknown } | { error: string } {
  const cfg = isRecord(config) ? config : {}
  const entries = (Array.isArray(cfg.plugins) ? cfg.plugins : []).filter(isRouterEntry)
  if (entries.length === 0) return { error: 'no tier router entry in "plugins"' }
  if (entries.length > 1) return { error: `${entries.length} tier router entries in "plugins"; expected one` }
  return { options: entries[0]!.options }
}

/** The variant names a provider block declares for a model, or undefined when it declares none. */
function declaredVariants(config: Record<string, unknown>, m: ModelRef): Set<string> | undefined {
  const providers = isRecord(config.providers) ? config.providers : isRecord(config.provider) ? config.provider : {}
  const block = providers[m.providerID]
  const models = isRecord(block) && isRecord(block.models) ? block.models : undefined
  const model = models?.[m.id]
  const variants = isRecord(model) ? model.variants : undefined
  if (Array.isArray(variants)) {
    return new Set(variants.flatMap((v) => (typeof v === "string" ? [v] : isRecord(v) && typeof v.id === "string" ? [v.id] : [])))
  }
  if (isRecord(variants)) return new Set(Object.keys(variants))
  return undefined
}

/** A configured entry as written, with the marks the plugin would give it; for a tier the plugin dropped. */
function rawEntry(v: unknown, overflowProvider: string): string {
  const spec = typeof v === "string" ? v : isRecord(v) && typeof v.model === "string" ? v.model : undefined
  if (spec === undefined) return "(invalid entry)"
  let provider: string | undefined
  try {
    provider = parseModel(spec).providerID
  } catch {
    provider = undefined
  }
  const ceiling = isRecord(v) && typeof v.ceiling === "number" && v.ceiling < 100 ? [`ceiling ${v.ceiling}`] : []
  const overflow = provider === overflowProvider || (isRecord(v) && v.overflow === true) ? ["overflow"] : []
  const marks = [...ceiling, ...overflow]
  return marks.length > 0 ? `${spec} (${marks.join(", ")})` : spec
}

/** A dropped tier's line, from its configured values. */
function droppedLine(name: string, raw: unknown, reason: string, overflowProvider: string): string {
  const suffix = ` [dropped: ${reason}]`
  if (!isRecord(raw)) return `${name}: (not a tier object)${suffix}`
  const entries = Array.isArray(raw.models) ? raw.models.map((v) => rawEntry(v, overflowProvider)) : []
  let line = `${name}: ${entries.length > 0 ? entries.join(", ") : "(no entries)"}`
  const fb = raw.fallback
  const fbSpec = typeof fb === "string" ? fb : isRecord(fb) && typeof fb.model === "string" ? fb.model : undefined
  if (fbSpec !== undefined) {
    line += `; fallback ${fbSpec}${isRecord(fb) && fb.onlyWhenCloudOff === true ? " (only when cloud is off)" : ""}`
  }
  return line + suffix
}

/** The reason `parseOptions` gave for dropping a tier: `tier "<name>": <reason>; tier dropped`. */
function dropReason(name: string, errors: readonly string[]): string {
  const head = `tier "${name}": `
  const tail = "; tier dropped"
  const e = errors.find((x) => x.startsWith(head) && x.endsWith(tail))
  return e === undefined ? "dropped by the options parser" : e.slice(head.length, -tail.length)
}

const quoteList = (names: readonly string[]): string => names.map((n) => `"${n}"`).join(", ")

function tierLine(t: Tier): string {
  const entries = t.models.map((e) => {
    const marks = [...(e.ceiling < 100 ? [`ceiling ${e.ceiling}`] : []), ...(e.overflow ? ["overflow"] : [])]
    return marks.length > 0 ? `${formatModel(e.model)} (${marks.join(", ")})` : formatModel(e.model)
  })
  const head = `${t.name}: ${entries.length > 0 ? entries.join(", ") : "(no entries)"}`
  const fb = t.fallback[0]
  if (!fb) return head
  const condition = fb.onlyWhenCloudOff ? " (only when cloud is off)" : ""
  return `${head}; fallback ${formatModel(fb.model)}${condition}`
}

/**
 * TIERS lists every configured tier; one the plugin drops is printed from its configured values with
 * ` [dropped: <reason>]`. FIXED AGENTS lists every agent with a model not on `tier/*`.
 * Errors: every `parseOptions` error (which includes a tier without any local model); an entry or
 * fallback whose `provider/model` is not in `models`; a local entry in `models` of a tier whose fallback
 * is `onlyWhenCloudOff`; an agent on an unknown or dropped `tier/<name>`; a primary agent on a tier
 * with an overflow entry; a fixed agent whose model is not in `models`; no tier router entry, or more
 * than one.
 * Warnings: a local variant its provider block does not declare (when it declares any for the model);
 * the cloud variants, in one line; a fixed-model agent whose model is an entry of some tiers (all
 * named), except four agents.
 */
export function checkTiers(config: unknown, models: readonly string[], env?: OptionsEnv): CheckResult {
  const result: CheckResult = { tiers: [], agents: [], fixedAgents: [], errors: [], warnings: [] }
  const cfg = isRecord(config) ? config : {}
  const entry = findRouterEntry(cfg)
  if ("error" in entry) {
    result.errors.push(entry.error)
    return result
  }
  const rawOptions = entry.options
  const parsed = env === undefined ? parseOptions(rawOptions) : parseOptions(rawOptions, env)
  const options: Options = parsed.options
  result.errors.push(...parsed.errors)
  const rawTiers = isRecord(rawOptions) && isRecord(rawOptions.tiers) ? rawOptions.tiers : {}

  const known = new Set(models.map((s) => s.trim()).filter((s) => s !== ""))
  const cloudVariants = new Set<string>()
  const tiersOf = new Map<string, string[]>() // provider/model of an entry → every tier naming it
  for (const name of Object.keys(rawTiers)) {
    const tier = Object.hasOwn(options.tiers, name) ? options.tiers[name] : undefined
    result.tiers.push(tier ? tierLine(tier) : droppedLine(name, rawTiers[name], dropReason(name, parsed.errors), options.overflow.provider))
  }
  for (const tier of Object.values(options.tiers)) {
    if (tier.fallback[0]?.onlyWhenCloudOff) {
      for (const e of tier.models) {
        if (!isCloud(e.model.providerID)) {
          result.errors.push(`tier "${tier.name}": local entry "${formatModel(e.model)}" in "models" defeats the onlyWhenCloudOff fallback`)
        }
      }
    }
    const checks: [string, ModelRef][] = [
      ...tier.models.map((e): [string, ModelRef] => ["entry", e.model]),
      ...(tier.fallback[0] ? [["fallback", tier.fallback[0].model] as [string, ModelRef]] : []),
    ]
    for (const [kind, m] of checks) {
      const where = `tier "${tier.name}": ${kind} "${formatModel(m)}"`
      if (!known.has(base(m))) result.errors.push(`${where} is not in the model list`)
      if (kind === "entry") {
        const names = tiersOf.get(base(m)) ?? []
        if (!names.includes(tier.name)) tiersOf.set(base(m), [...names, tier.name])
      }
      if (m.variant === undefined) continue
      if (isCloud(m.providerID)) {
        cloudVariants.add(formatModel(m))
        continue
      }
      const declared = declaredVariants(cfg, m)
      if (declared !== undefined && !declared.has(m.variant)) {
        result.warnings.push(`${where}: variant "${m.variant}" is not declared for ${base(m)}`)
      }
    }
  }
  if (cloudVariants.size > 0) result.warnings.push(`cloud variants cannot be verified from the model list: ${[...cloudVariants].join(", ")}`)

  const agents = isRecord(cfg.agents) ? cfg.agents : isRecord(cfg.agent) ? cfg.agent : {}
  for (const name of Object.keys(agents).sort()) {
    const agent = agents[name]
    if (!isRecord(agent) || typeof agent.model !== "string") continue
    const mode = typeof agent.mode === "string" ? agent.mode : "mode unset"
    let model: ModelRef
    try {
      model = parseModel(agent.model)
    } catch {
      result.fixedAgents.push(`${name} → ${agent.model} (${mode})`) // not a provider/model; listed, not judged
      continue
    }
    if (model.providerID === TIER_PROVIDER) {
      result.agents.push(`${name} → tier/${model.id} (${mode})`)
      const tier = Object.hasOwn(options.tiers, model.id) ? options.tiers[model.id] : undefined
      if (tier === undefined) {
        result.errors.push(
          Object.hasOwn(rawTiers, model.id)
            ? `agent "${name}": model tier/${model.id} names a tier that was dropped (see above)`
            : `agent "${name}": model tier/${model.id} is not a configured tier`,
        )
      } else if (mode === "primary" && tier.models.some((e) => e.overflow)) {
        result.errors.push(`agent "${name}": primary agent on tier "${tier.name}", which has an overflow entry (no in-session notice when it spends)`)
      }
      continue
    }
    const listed = known.has(base(model))
    result.fixedAgents.push(`${name} → ${formatModel(model)} (${mode})${listed ? "" : " [not in the model list]"}`)
    if (!listed) result.errors.push(`agent "${name}": model "${formatModel(model)}" is not in the model list`)
    const inTiers = tiersOf.get(base(model))
    if (inTiers !== undefined && !FIXED_BY_DESIGN.has(name)) {
      const which = inTiers.length === 1 ? `tier ${quoteList(inTiers)}` : `tiers ${quoteList(inTiers)}`
      result.warnings.push(`agent "${name}": fixed-model agent, not routed (${base(model)} is an entry of ${which})`)
    }
  }
  return result
}

/** Plain text: TIERS, AGENTS, FIXED AGENTS, ERRORS, WARNINGS (each item indented, `none` when empty), then the result line. */
export function formatCheck(r: CheckResult): string {
  const section = (title: string, items: string[]) => [title, ...(items.length > 0 ? items : ["none"]).map((i) => `  ${i}`)]
  return [
    ...section("TIERS", r.tiers),
    ...section("AGENTS", r.agents),
    ...section("FIXED AGENTS", r.fixedAgents),
    ...section("ERRORS", r.errors),
    ...section("WARNINGS", r.warnings),
    r.errors.length === 0 ? "RESULT: valid" : `RESULT: invalid (${r.errors.length} errors)`,
  ].join("\n")
}
