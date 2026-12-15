/**
 * Checks a tier configuration: the tier router's entry in an OpenCode config, against the list of
 * models OpenCode offers. Pure: the parsed config object and the model list come in, a structured
 * result goes out. It never echoes a provider block, a URL, a header or an option value other than
 * the tier lists.
 */
import { parseOptions, parseModel, type OptionsEnv } from "./options.ts"
import { formatModel, isCloud, TIER_PROVIDER, type ModelRef, type Options, type Tier } from "./types.ts"

export type CheckResult = { tiers: string[]; agents: string[]; errors: string[]; warnings: string[] }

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

function tierLine(t: Tier): string {
  const entries = t.models.map((e) => {
    const marks = [...(e.ceiling < 100 ? [`ceiling ${e.ceiling}`] : []), ...(e.overflow ? ["overflow"] : [])]
    return marks.length > 0 ? `${formatModel(e.model)} (${marks.join(", ")})` : formatModel(e.model)
  })
  const head = `${t.name}: ${entries.length > 0 ? entries.join(", ") : "(no entries)"}`
  if (!t.fallback) return head
  const condition = t.fallback.onlyWhenCloudOff ? " (only when cloud is off)" : ""
  return `${head}; fallback ${formatModel(t.fallback.model)}${condition}`
}

/**
 * Errors: every `parseOptions` error (which includes a tier without any local model); an entry or
 * fallback whose `provider/model` is not in `models`; an agent on an unknown or dropped `tier/<name>`;
 * a primary agent on a tier with an overflow entry; no tier router entry, or more than one.
 * Warnings: a local variant its provider block does not declare (when it declares any for the model);
 * each cloud variant once; a fixed-model agent whose model is a tier entry (except four agents).
 */
export function checkTiers(config: unknown, models: readonly string[], env?: OptionsEnv): CheckResult {
  const result: CheckResult = { tiers: [], agents: [], errors: [], warnings: [] }
  const cfg = isRecord(config) ? config : {}
  const entries = (Array.isArray(cfg.plugins) ? cfg.plugins : []).filter(isRouterEntry)
  if (entries.length === 0) {
    result.errors.push('no tier router entry in "plugins"')
    return result
  }
  if (entries.length > 1) {
    result.errors.push(`${entries.length} tier router entries in "plugins"; expected one`)
    return result
  }
  const rawOptions = entries[0]!.options
  const parsed = env === undefined ? parseOptions(rawOptions) : parseOptions(rawOptions, env)
  const options: Options = parsed.options
  result.errors.push(...parsed.errors)
  const rawTiers = isRecord(rawOptions) && isRecord(rawOptions.tiers) ? rawOptions.tiers : {}

  const known = new Set(models.map((s) => s.trim()).filter((s) => s !== ""))
  const cloudVariants = new Set<string>()
  const tierOf = new Map<string, string>() // provider/model of an entry → first tier naming it
  for (const tier of Object.values(options.tiers)) {
    result.tiers.push(tierLine(tier))
    const checks: [string, ModelRef][] = [
      ...tier.models.map((e): [string, ModelRef] => ["entry", e.model]),
      ...(tier.fallback ? [["fallback", tier.fallback.model] as [string, ModelRef]] : []),
    ]
    for (const [kind, m] of checks) {
      const where = `tier "${tier.name}": ${kind} "${formatModel(m)}"`
      if (!known.has(base(m))) result.errors.push(`${where} is not in the model list`)
      if (kind === "entry" && !tierOf.has(base(m))) tierOf.set(base(m), tier.name)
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
  for (const v of cloudVariants) result.warnings.push(`${v}: cloud variant, not verifiable from the model list`)

  const agents = isRecord(cfg.agents) ? cfg.agents : isRecord(cfg.agent) ? cfg.agent : {}
  for (const name of Object.keys(agents).sort()) {
    const agent = agents[name]
    if (!isRecord(agent) || typeof agent.model !== "string") continue
    let model: ModelRef
    try {
      model = parseModel(agent.model)
    } catch {
      continue // not ours to judge
    }
    const mode = typeof agent.mode === "string" ? agent.mode : "mode unset"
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
    const inTier = tierOf.get(base(model))
    if (inTier !== undefined && !FIXED_BY_DESIGN.has(name)) {
      result.warnings.push(`agent "${name}": fixed-model agent, not routed (${base(model)} is an entry of tier "${inTier}")`)
    }
  }
  return result
}

/** Plain text: TIERS, AGENTS, ERRORS, WARNINGS (each item indented, `none` when empty), then the result line. */
export function formatCheck(r: CheckResult): string {
  const section = (title: string, items: string[]) => [title, ...(items.length > 0 ? items : ["none"]).map((i) => `  ${i}`)]
  return [
    ...section("TIERS", r.tiers),
    ...section("AGENTS", r.agents),
    ...section("ERRORS", r.errors),
    ...section("WARNINGS", r.warnings),
    r.errors.length === 0 ? "RESULT: valid" : `RESULT: invalid (${r.errors.length} errors)`,
  ].join("\n")
}
