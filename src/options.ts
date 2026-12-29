import { realpathSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve, sep } from "node:path"
import { POLL_BACKENDS } from "./hoststatus.ts"
import { parseQuietHours, parseWindow } from "./quiet.ts"
import { formatModel, hasLocalModel, isCloud, TIER_PROVIDER, type Entry, type Fallback, type HostStatusConfig, type ModelRef, type Options, type Tier } from "./types.ts"

/** Splits "provider/id#variant" on the first "/" and the last "#". Throws when there is no "/". */
export function parseModel(s: string): ModelRef {
  const slash = s.indexOf("/")
  if (slash < 0) throw new Error(`model "${s}" must be "provider/id" or "provider/id#variant"`)
  const providerID = s.slice(0, slash)
  const rest = s.slice(slash + 1)
  const hash = rest.lastIndexOf("#")
  const id = hash < 0 ? rest : rest.slice(0, hash)
  const variant = hash < 0 ? undefined : rest.slice(hash + 1)
  if (providerID === "" || id === "" || variant === "") {
    throw new Error(`model "${s}" has an empty provider, id or variant`)
  }
  return variant === undefined ? { providerID, id } : { providerID, id, variant }
}

const DEFAULTS = {
  cloud: true,
  overflow: { provider: "openrouter", dailyCapUSD: 10 },
  cooldownMinutes: 15,
  maxRunningMinutes: 120,
  kvHoldSeconds: 45,
} as const

const defaultCodexHome = (home: string): string => join(home, ".local/share/opencode-tier-router/codex")
const defaultHistoryPath = (home: string): string => join(home, ".local/share/opencode-tier-router/consumption.sqlite")

/** Where the user's home is, and how a path's symlinks are resolved (undefined when it does not exist). */
export type OptionsEnv = { home: string; realpath: (p: string) => string | undefined }

const defaultEnv = (): OptionsEnv => ({
  home: homedir(),
  realpath: (p) => {
    try {
      return realpathSync(p)
    } catch {
      return undefined
    }
  },
})

/** Whether `dir`, lexically or after following symlinks, is or is inside the real Codex or Claude login. */
function isRealLoginDir(dir: string, env: OptionsEnv): boolean {
  const forbidden = [".codex", ".claude"].flatMap((name) => {
    const p = join(env.home, name)
    const real = env.realpath(p)
    return real === undefined ? [p] : [p, real]
  })
  const lexical = resolve(dir)
  const candidates = [lexical, env.realpath(lexical)].filter((p): p is string => p !== undefined)
  return candidates.some((c) => forbidden.some((f) => c === f || c.startsWith(f + sep)))
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

const isNonNegative = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0

/**
 * Parses plugin options. Never throws: each bad setting or entry adds one string
 * to `errors` and is skipped (settings fall back to their default). A tier left
 * without a local model, in `models` or in `fallback`, is dropped unless it says
 * `requireLocal: false`.
 */
export function parseOptions(raw: unknown, env: OptionsEnv = defaultEnv()): { options: Options; errors: string[] } {
  const errors: string[] = []
  const options: Options = {
    cloud: DEFAULTS.cloud,
    overflow: { ...DEFAULTS.overflow },
    cooldownMinutes: DEFAULTS.cooldownMinutes,
    maxRunningMinutes: DEFAULTS.maxRunningMinutes,
    kvHoldSeconds: DEFAULTS.kvHoldSeconds,
    codexHome: defaultCodexHome(env.home),
    historyPath: defaultHistoryPath(env.home),
    slots: {},
    hostStatus: {},
    quietHours: {},
    tiers: {},
  }
  if (!isRecord(raw)) {
    errors.push("options must be an object with a \"tiers\" object")
    return { options, errors }
  }

  if (raw.cloud !== undefined) {
    if (typeof raw.cloud === "boolean") options.cloud = raw.cloud
    else errors.push("\"cloud\" must be true or false")
  }
  if (raw.cooldownMinutes !== undefined) {
    if (isNonNegative(raw.cooldownMinutes)) options.cooldownMinutes = raw.cooldownMinutes
    else errors.push("\"cooldownMinutes\" must be a number >= 0")
  }
  if (raw.maxRunningMinutes !== undefined) {
    const v = raw.maxRunningMinutes
    if (typeof v === "number" && Number.isInteger(v) && v >= 1) options.maxRunningMinutes = v
    else errors.push("\"maxRunningMinutes\" must be a whole number >= 1")
  }
  if (raw.kvHoldSeconds !== undefined) {
    const v = raw.kvHoldSeconds
    if (typeof v === "number" && Number.isInteger(v) && v >= 0) options.kvHoldSeconds = v
    else errors.push("\"kvHoldSeconds\" must be a whole number >= 0")
  }
  if (raw.codexHome !== undefined) {
    if (typeof raw.codexHome !== "string" || raw.codexHome === "") errors.push("\"codexHome\" must be a non-empty path")
    else if (isRealLoginDir(raw.codexHome, env)) {
      errors.push("\"codexHome\" must not be ~/.codex or ~/.claude or inside them (the real logins); the default is used")
    } else options.codexHome = raw.codexHome
  }
  if (raw.historyPath !== undefined) {
    if (typeof raw.historyPath !== "string" || raw.historyPath === "") errors.push("\"historyPath\" must be a non-empty path")
    else if (isRealLoginDir(raw.historyPath, env)) {
      errors.push("\"historyPath\" must not be ~/.codex or ~/.claude or inside them (the real logins); the default is used")
    } else options.historyPath = raw.historyPath
  }
  if (raw.overflow !== undefined) parseOverflow(raw.overflow, options, errors)
  if (raw.slots !== undefined) options.slots = parseSlots(raw.slots, errors)
  if (raw.hostStatus !== undefined) options.hostStatus = parseHostStatus(raw.hostStatus, errors)
  checkAutoSlots(options, errors)
  if (raw.quietHours !== undefined) options.quietHours = parseQuietHours(raw.quietHours, errors)
  if (raw.offHours !== undefined) {
    if (typeof raw.offHours === "string" && parseWindow(raw.offHours) !== undefined) options.offHours = raw.offHours
    else errors.push("\"offHours\" must be \"HH:MM-HH:MM\" in local time with two different ends; ignored")
  }

  if (!isRecord(raw.tiers)) {
    errors.push("\"tiers\" must be an object of tier name to tier")
    return { options, errors }
  }
  for (const [name, value] of Object.entries(raw.tiers)) {
    const tier = parseTier(name, value, options.overflow.provider, errors)
    if (tier) options.tiers[name] = tier
  }
  return { options, errors }
}

function parseOverflow(raw: unknown, options: Options, errors: string[]): void {
  if (!isRecord(raw)) {
    errors.push("\"overflow\" must be an object")
    return
  }
  if (raw.provider !== undefined) {
    if (typeof raw.provider === "string" && raw.provider !== "") options.overflow.provider = raw.provider
    else errors.push("\"overflow.provider\" must be a provider name")
  }
  if (raw.dailyCapUSD !== undefined) {
    if (isNonNegative(raw.dailyCapUSD)) options.overflow.dailyCapUSD = raw.dailyCapUSD
    else errors.push("\"overflow.dailyCapUSD\" must be a number >= 0")
  }
}

/**
 * `{ "<local provider>": "auto" | <whole number >= 1> }`. A key on a cloud provider (or the tier
 * placeholder) or with any other value is an error, and that key is ignored. Keys are stored as own
 * properties, so `__proto__` or `constructor` are plain provider names.
 */
function parseSlots(raw: unknown, errors: string[]): Record<string, number | "auto"> {
  if (!isRecord(raw)) {
    errors.push("\"slots\" must be an object of local provider to \"auto\" or a whole number >= 1; ignored")
    return {}
  }
  const kept: [string, number | "auto"][] = []
  for (const [providerID, value] of Object.entries(raw)) {
    if (isCloud(providerID) || providerID === TIER_PROVIDER) {
      errors.push(`"slots.${providerID}": only local providers have slots; ignored`)
    } else if (value !== "auto" && (typeof value !== "number" || !Number.isInteger(value) || value < 1)) {
      errors.push(`"slots.${providerID}" must be "auto" or a whole number >= 1; ignored`)
    } else {
      kept.push([providerID, value])
    }
  }
  return Object.fromEntries(kept)
}

/**
 * `{ "<local provider>": { url, kind } }`. An entry whose `url` is not http(s), whose `kind` is not
 * one of the polled kinds in `POLL_BACKENDS` or "events", or that is not an object at all, is one
 * error naming the provider and is skipped; the rest are kept. Keys are stored as own properties.
 */
function parseHostStatus(raw: unknown, errors: string[]): Record<string, HostStatusConfig> {
  if (!isRecord(raw)) {
    errors.push("\"hostStatus\" must be an object of provider to { url, kind }; ignored")
    return {}
  }
  const kept: [string, HostStatusConfig][] = []
  for (const [providerID, value] of Object.entries(raw)) {
    const entry = parseHostStatusEntry(providerID, value, errors)
    if (entry) kept.push([providerID, entry])
  }
  return Object.fromEntries(kept)
}

function parseHostStatusEntry(providerID: string, value: unknown, errors: string[]): HostStatusConfig | undefined {
  const where = `"hostStatus.${providerID}"`
  if (!isRecord(value)) {
    errors.push(`${where}: must be an object { url, kind }; ignored`)
    return undefined
  }
  const { url, kind } = value
  if (typeof url !== "string" || !/^https?:\/\//.test(url)) {
    errors.push(`${where}: "url" must start with http:// or https://; ignored`)
    return undefined
  }
  const kinds = [...Object.keys(POLL_BACKENDS), "events"] as HostStatusConfig["kind"][]
  if (typeof kind === "string" && (kinds as readonly string[]).includes(kind)) {
    return { url, kind: kind as HostStatusConfig["kind"] }
  }
  const quoted = kinds.map((k) => `"${k}"`).join(", ").replace(/, ([^,]*)$/, " or $1")
  errors.push(`${where}: "kind" must be ${quoted}; ignored`)
  return undefined
}

/**
 * An `auto` provider is admitted by the live KV totals, which only a polled backend with
 * `reportsKv` reports. With no hostStatus entry — or a non-KV one such as `queue`/`events` —
 * every new session is refused `KV unknown` forever, indistinguishable from a transient
 * outage, so warn here. The `auto` key itself is kept: dropping it would make the provider
 * unlimited, which is worse.
 */
function checkAutoSlots(options: Options, errors: string[]): void {
  for (const [providerID, value] of Object.entries(options.slots)) {
    if (value !== "auto") continue
    const host = options.hostStatus[providerID]
    const backend = host === undefined || host.kind === "events" ? undefined : POLL_BACKENDS[host.kind]
    if (backend?.reportsKv) continue
    errors.push(`"slots.${providerID}": "auto" requires a hostStatus "${providerID}" entry of kind "slots"; without one every new session is refused "KV unknown"`)
  }
}

function parseTier(name: string, raw: unknown, overflowProvider: string, errors: string[]): Tier | undefined {
  const where = `tier "${name}"`
  if (!isRecord(raw)) {
    errors.push(`${where}: must be an object with "models"; tier dropped`)
    return undefined
  }
  const models: Entry[] = []
  if (Array.isArray(raw.models)) {
    raw.models.forEach((value, i) => {
      const entry = parseEntry(value, `${where}: models[${i}]`, overflowProvider, errors)
      if (entry) models.push(entry)
    })
  } else if (raw.models !== undefined) {
    errors.push(`${where}: "models" must be a list`)
  }
  const fallback = raw.fallback === undefined ? [] : parseFallbacks(raw.fallback, `${where}: fallback`, errors)
  let requireLocal = true
  if (raw.requireLocal !== undefined) {
    if (typeof raw.requireLocal === "boolean") requireLocal = raw.requireLocal
    else errors.push(`${where}: "requireLocal" must be true or false; ignored`)
  }

  if (requireLocal && !hasLocalModel(models, fallback)) {
    errors.push(`${where}: has no local model in "models" or "fallback"; tier dropped`)
    return undefined
  }
  return { name, models, fallback, requireLocal }
}

/**
 * Every entry on the overflow provider is an overflow entry, flag or not: money is
 * never spent uncapped. `overflow: true` on any other provider is an error.
 */
function parseEntry(raw: unknown, where: string, overflowProvider: string, errors: string[]): Entry | undefined {
  if (typeof raw === "string") {
    const model = tryParseModel(raw, where, errors)
    return model && { model, ceiling: 100, overflow: model.providerID === overflowProvider, weight: 1 }
  }
  if (!isRecord(raw) || typeof raw.model !== "string") {
    errors.push(`${where}: must be a model string or { model, ceiling?, overflow?, weight? }; entry skipped`)
    return undefined
  }
  const model = tryParseModel(raw.model, where, errors)
  if (!model) return undefined
  const ceiling = parseCeiling(raw, where, errors, "entry")
  if (ceiling === undefined) return undefined
  const weight = raw.weight === undefined ? 1 : raw.weight
  if (typeof weight !== "number" || !Number.isFinite(weight) || weight <= 0) {
    errors.push(`${where}: "weight" must be a number > 0; entry skipped`)
    return undefined
  }
  const flag = raw.overflow ?? false
  if (typeof flag !== "boolean") {
    errors.push(`${where}: "overflow" must be true or false; entry skipped`)
    return undefined
  }
  const overflow = model.providerID === overflowProvider
  if (flag && !overflow) {
    errors.push(`${where}: "${formatModel(model)}" has "overflow": true, but only "${overflowProvider}" entries are overflow; entry skipped`)
    return undefined
  }
  return { model, ceiling, overflow, weight }
}

/** `ceiling` of an entry or fallback object: 0–100, default 100; else an error and undefined. */
function parseCeiling(raw: Record<string, unknown>, where: string, errors: string[], what: "entry" | "fallback"): number | undefined {
  const ceiling = raw.ceiling ?? 100
  if (!isNonNegative(ceiling) || ceiling > 100) {
    errors.push(`${where}: "ceiling" must be a number from 0 to 100; ${what} skipped`)
    return undefined
  }
  return ceiling
}

/**
 * The ordered fallback list. The old single forms (a model string, `{ model, onlyWhenCloudOff }`)
 * give a one-element list. In a list each element is parsed on its own; a malformed one is
 * reported as `fallback[i]` and skipped. Fallbacks may be local or cloud.
 */
function parseFallbacks(raw: unknown, where: string, errors: string[]): Fallback[] {
  if (!Array.isArray(raw)) {
    const one = parseFallback(raw, where, errors)
    return one ? [one] : []
  }
  return raw.flatMap((value, i) => {
    const one = parseFallback(value, `${where}[${i}]`, errors)
    return one ? [one] : []
  })
}

function parseFallback(raw: unknown, where: string, errors: string[]): Fallback | undefined {
  if (typeof raw === "string") {
    const model = tryParseModel(raw, where, errors)
    return model && { model, onlyWhenCloudOff: false, ceiling: 100 }
  }
  if (!isRecord(raw) || typeof raw.model !== "string") {
    errors.push(`${where}: must be a model string or { model, ceiling?, onlyWhenCloudOff? }; fallback skipped`)
    return undefined
  }
  const model = tryParseModel(raw.model, where, errors)
  if (!model) return undefined
  const flag = raw.onlyWhenCloudOff ?? false
  if (typeof flag !== "boolean") {
    errors.push(`${where}: "onlyWhenCloudOff" must be true or false; fallback skipped`)
    return undefined
  }
  const ceiling = parseCeiling(raw, where, errors, "fallback")
  if (ceiling === undefined) return undefined
  return { model, onlyWhenCloudOff: flag, ceiling }
}

function tryParseModel(s: string, where: string, errors: string[]): ModelRef | undefined {
  try {
    return parseModel(s)
  } catch (e) {
    errors.push(`${where}: ${(e as Error).message}; skipped`)
    return undefined
  }
}
