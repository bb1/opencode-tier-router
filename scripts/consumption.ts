#!/usr/bin/env bun
/**
 * Consumption and runway, without OpenCode: reads the tier router's options from the config,
 * builds the same limit sources and local probes the plugin builds, reads every provider named in
 * any tier once, and prints per window the pace and projection and per tier its runway.
 *
 *   bun <plugin dir>/scripts/consumption.ts [--config <opencode.jsonc>] [--json]
 *
 * Read-only, apart from what the limit sources already do: the plugin's own Codex login may be
 * refreshed, and an expired Claude login via `claude doctor`, exactly as in the plugin. With
 * `cloud: false` no cloud host is contacted.
 * Outside OpenCode the OpenRouter key is taken from OPENROUTER_API_KEY, when set.
 * Exit 1 only when the config or the tier router entry cannot be read.
 */
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { LimitBoard, type LimitSource, type LocalProbe } from "../src/board.ts"
import { findRouterEntry } from "../src/check.ts"
import { buildReport, formatReport } from "../src/consumption.ts"
import { parseOptions } from "../src/options.ts"
import { quietWindow } from "../src/quiet.ts"
import { claudeHasLogin, claudeSource, refreshClaudeViaDoctor } from "../src/sources/claude.ts"
import { loadCodexToken, nodeCodexFs, type CodexToken } from "../src/sources/codex-auth.ts"
import { localProbe } from "../src/sources/local.ts"
import { openaiSource } from "../src/sources/openai.ts"
import { openRouterSource } from "../src/sources/openrouter.ts"
import { isCloud, TIER_PROVIDER } from "../src/types.ts"
import { providersIn } from "../src/wiring.ts"

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

let configPath = join(homedir(), ".config/opencode/opencode.jsonc")
let json = false
const args = process.argv.slice(2)
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--json") json = true
  else if (args[i] === "--config" && args[i + 1] !== undefined) configPath = args[++i]!
  else fail(`unknown or incomplete argument: ${args[i]}\nusage: bun scripts/consumption.ts [--config <opencode.jsonc>] [--json]`)
}

let config: unknown
try {
  config = Bun.JSONC.parse(await Bun.file(configPath).text())
} catch (err) {
  fail(`cannot read ${configPath} (${err instanceof Error ? err.name : "error"})`) // the parser's message may quote config text
}
const entry = findRouterEntry(config)
if ("error" in entry) fail(entry.error)
const { options } = parseOptions(entry.options)

const used = providersIn(options.tiers)
used.delete(TIER_PROVIDER)
const readText = (p: string) => readFile(p, "utf8")
const credentialsPath = join(homedir(), ".claude", ".credentials.json")

// One Codex token load per run, shared by the login check and the usage read.
let codexToken: Promise<CodexToken | undefined> | undefined
const token = () => (codexToken ??= loadCodexToken({
  dir: options.codexHome,
  fetch,
  now: Date.now,
  fs: nodeCodexFs,
  onSaveFailed: (name) => console.error("could not save the Codex login:", name),
}).catch(() => undefined))
const openRouterKey = async () => process.env.OPENROUTER_API_KEY || undefined

const sources: LimitSource[] = [
  claudeSource({ fetch, credentialsPath, readFile: readText, refresh: () => refreshClaudeViaDoctor({ bin: process.env.CLAUDE_CLI ?? "claude" }) }),
  openaiSource({ fetch, token }),
  openRouterSource({ fetch, key: openRouterKey }),
].filter((s) => used.has(s.providerID))

/** A local provider's base URL from its config block; never printed. */
const providerBlocks = (config as { providers?: Record<string, { settings?: { baseURL?: unknown } }> }).providers ?? {}
const probes: LocalProbe[] = [...used].filter((id) => !isCloud(id)).map((providerID) =>
  localProbe({
    fetch,
    providerID,
    baseURL: async () => {
      const url = providerBlocks[providerID]?.settings?.baseURL
      return typeof url === "string" ? url : undefined
    },
    quiet: () => quietWindow(providerID, Date.now(), options.quietHours) !== undefined,
  }),
)

const hasLogin = async (providerID: string): Promise<boolean> => {
  if (providerID === "claude-agent") return claudeHasLogin(readText, credentialsPath)
  if (providerID === "openai") return (await token()) !== undefined
  if (providerID === "openrouter") return (await openRouterKey()) !== undefined
  return false
}

const board = new LimitBoard({
  sources,
  probes,
  hasLogin,
  now: Date.now,
  // The quiet-hours rule covers every request path: a standalone run must not touch a host inside
  // its window either, so the same gate the plugin board uses is applied here.
  quiet: (providerID, at) => quietWindow(providerID, at, options.quietHours) !== undefined,
})
const report = buildReport(await board.snapshot(options.cloud, used), options)
if (!options.cloud) report.notes.push("cloud is off in the config, so no cloud usage was read; a /router cloud switch is not visible here.")
if (options.cloud && used.has("openrouter") && process.env.OPENROUTER_API_KEY === undefined) {
  report.notes.push("Outside OpenCode the OpenRouter key is read from OPENROUTER_API_KEY, which is not set.")
}
console.log(json ? JSON.stringify(report, null, 2) : formatReport(report))
