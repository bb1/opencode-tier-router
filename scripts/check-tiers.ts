#!/usr/bin/env bun
/**
 * Checks the tier router's configuration. Reads only; never writes.
 *
 *   bun <plugin dir>/scripts/check-tiers.ts [--config <opencode.jsonc>] [--models <file>]
 *
 * --config  default ~/.config/opencode/opencode.jsonc
 * --models  a file holding `opencode models` output, one provider/model per line;
 *           without it, `opencode models` is run.
 * Exit code 1 when the configuration has errors, 2 on bad arguments or unreadable input.
 */
import { homedir } from "node:os"
import { join } from "node:path"
import { checkTiers, formatCheck } from "../src/check.ts"

function usage(message: string): never {
  console.error(`${message}\nusage: bun scripts/check-tiers.ts [--config <opencode.jsonc>] [--models <file>]`)
  process.exit(2)
}

let configPath = join(homedir(), ".config/opencode/opencode.jsonc")
let modelsPath: string | undefined
const args = process.argv.slice(2)
for (let i = 0; i < args.length; i++) {
  const flag = args[i]
  const value = args[i + 1]
  if ((flag === "--config" || flag === "--models") && value !== undefined) {
    if (flag === "--config") configPath = value
    else modelsPath = value
    i++
  } else usage(`unknown or incomplete argument: ${flag}`)
}

let config: unknown
try {
  config = Bun.JSONC.parse(await Bun.file(configPath).text())
} catch (err) {
  // The parser's message may quote config text; only the class name is shown.
  usage(`cannot read ${configPath} (${err instanceof Error ? err.name : "error"})`)
}

let modelText: string
if (modelsPath !== undefined) {
  try {
    modelText = await Bun.file(modelsPath).text()
  } catch (err) {
    usage(`cannot read ${modelsPath} (${err instanceof Error ? err.name : "error"})`)
  }
} else {
  const run = Bun.spawnSync(["opencode", "models"], { stdout: "pipe", stderr: "ignore" })
  if (run.exitCode !== 0) usage(`\`opencode models\` failed (exit ${run.exitCode}); pass --models <file>`)
  modelText = run.stdout.toString()
}
// Only lines that look like provider/model; anything else `opencode models` prints is ignored.
const models = modelText.split("\n").map((l) => l.trim()).filter((l) => /^[^\s/]+\/\S+$/.test(l))

const result = checkTiers(config, models)
console.log(formatCheck(result))
process.exit(result.errors.length > 0 ? 1 : 0)
