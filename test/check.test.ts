import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkTiers, formatCheck } from "../src/check.ts"

// Invented fixtures: providers "alpha" and "beta" are local, the cloud ones are the plugin's own constants.
const MODELS = ["alpha/q", "alpha/q-big", "beta/r", "claude-agent/opus", "openai/sol", "openrouter/vendor/astra"]
const ENV = { home: "/h", realpath: (p: string) => p }

function config(over: { tiers?: Record<string, unknown>; agents?: Record<string, unknown>; plugins?: unknown[]; providers?: Record<string, unknown> } = {}) {
  return {
    providers: over.providers ?? {
      alpha: { name: "Alpha", settings: { baseURL: "http://secret-host.invalid/v1", apiKey: "sk-INVENTED" }, models: { q: { variants: [{ id: "low", settings: {} }, { id: "xhigh", settings: {} }] }, "q-big": {} } },
      beta: { name: "Beta", models: { r: {} } },
    },
    plugins: over.plugins ?? [
      "some-other-plugin@1.0.0",
      {
        package: "/opt/x/opencode-tier-router",
        options: {
          cloud: true,
          tiers: over.tiers ?? {
            mid: { models: ["alpha/q#low", "beta/r", { model: "claude-agent/opus#high", ceiling: 70 }] },
            principal: { models: ["openai/sol#high", "openrouter/vendor/astra"], fallback: { model: "alpha/q#xhigh", onlyWhenCloudOff: true } },
          },
        },
      },
    ],
    agents: over.agents ?? {
      orchestrator: { mode: "primary", model: "tier/mid" },
      deep: { mode: "subagent", model: "tier/principal" },
      compaction: { model: "alpha/q" },
    },
  }
}

test("a clean config: tiers and agents listed, no errors, no warnings beyond the cloud variants", () => {
  const r = checkTiers(config(), MODELS, ENV)
  expect(r.errors).toEqual([])
  expect(r.tiers).toEqual([
    "mid: alpha/q#low, beta/r, claude-agent/opus#high (ceiling 70)",
    "principal: openai/sol#high, openrouter/vendor/astra (overflow); fallback alpha/q#xhigh (only when cloud is off)",
  ])
  expect(r.agents).toEqual(["deep → tier/principal (subagent)", "orchestrator → tier/mid (primary)"])
  expect(r.fixedAgents).toEqual(["compaction → alpha/q (mode unset)"])
  expect(r.warnings).toEqual(["cloud variants cannot be verified from the model list: claude-agent/opus#high, openai/sol#high"])
})

test("formatCheck: sections in order, `none` for empty ones, and the result line", () => {
  const out = formatCheck(checkTiers(config(), MODELS, ENV))
  expect(out).toBe(
    [
      "TIERS",
      "  mid: alpha/q#low, beta/r, claude-agent/opus#high (ceiling 70)",
      "  principal: openai/sol#high, openrouter/vendor/astra (overflow); fallback alpha/q#xhigh (only when cloud is off)",
      "AGENTS",
      "  deep → tier/principal (subagent)",
      "  orchestrator → tier/mid (primary)",
      "FIXED AGENTS",
      "  compaction → alpha/q (mode unset)",
      "ERRORS",
      "  none",
      "WARNINGS",
      "  cloud variants cannot be verified from the model list: claude-agent/opus#high, openai/sol#high",
      "RESULT: valid",
    ].join("\n"),
  )
  expect(out).not.toContain("secret-host")
  expect(out).not.toContain("sk-INVENTED")
})

test("no tier router entry, or more than one, is an error", () => {
  const none = checkTiers(config({ plugins: ["x@1", { package: "/opt/other", options: {} }] }), MODELS, ENV)
  expect(none.errors).toEqual(["no tier router entry in \"plugins\""])
  const entry = { package: "/home/u/.local/share/opencode-tier-router/plugin", options: { tiers: { mid: { models: ["alpha/q"] } } } }
  const two = checkTiers(config({ plugins: [entry, { package: "/elsewhere/thing", options: { tiers: {} } }] }), MODELS, ENV)
  expect(two.errors).toEqual(["2 tier router entries in \"plugins\"; expected one"])
  expect(formatCheck(two).endsWith("RESULT: invalid (1 errors)")).toBe(true)
})

test("an entry is found by a package ending in opencode-tier-router/plugin, or by options holding tiers", () => {
  const byPlugin = checkTiers(config({ plugins: [{ package: "/home/u/.local/share/opencode-tier-router/plugin/", options: { tiers: { t: { models: ["beta/r"] } } } }] }), MODELS, ENV)
  expect(byPlugin.tiers).toEqual(["t: beta/r"])
  const byTiers = checkTiers(config({ plugins: [{ package: "/somewhere/router-fork", options: { tiers: { t: { models: ["beta/r"] } } } }] }), MODELS, ENV)
  expect(byTiers.tiers).toEqual(["t: beta/r"])
})

test("every parseOptions error is an error", () => {
  const r = checkTiers(config({ tiers: { mid: { models: ["alpha/q", { model: "openai/sol", overflow: true }, "nomodel"] } }, agents: {} }), MODELS, ENV)
  expect(r.errors).toEqual([
    'tier "mid": models[1]: "openai/sol" has "overflow": true, but only "openrouter" entries are overflow; entry skipped',
    'tier "mid": models[2]: model "nomodel" must be "provider/id" or "provider/id#variant"; skipped',
  ])
})

test("an entry or fallback not in the model list is an error naming tier and entry (variant ignored)", () => {
  const r = checkTiers(config({ tiers: { mid: { models: ["alpha/q#low", "alpha/gone#low", "openai/old"], fallback: "beta/missing" } }, agents: {} }), MODELS, ENV)
  expect(r.errors).toEqual([
    'tier "mid": entry "alpha/gone#low" is not in the model list',
    'tier "mid": entry "openai/old" is not in the model list',
    'tier "mid": fallback "beta/missing" is not in the model list',
  ])
})

test("a tier with no local model at all is an error; an onlyWhenCloudOff fallback counts as local", () => {
  const r = checkTiers(config({
    tiers: {
      cloudy: { models: ["openai/sol", "claude-agent/opus"] },
      guarded: { models: ["openai/sol"], fallback: { model: "alpha/q", onlyWhenCloudOff: true } },
    },
    agents: {},
  }), MODELS, ENV)
  expect(r.errors).toEqual(['tier "cloudy": has no local model in "models" or "fallback"; tier dropped'])
  expect(r.tiers).toEqual([
    'cloudy: openai/sol, claude-agent/opus [dropped: has no local model in "models" or "fallback"]',
    "guarded: openai/sol; fallback alpha/q (only when cloud is off)",
  ])
})

test("an agent on tier/<name> that is not a configured tier is an error; a dropped tier is named as such", () => {
  const r = checkTiers(config({
    tiers: { mid: { models: ["alpha/q"] }, cloudy: { models: ["openai/sol"] } },
    agents: { a: { mode: "subagent", model: "tier/huge" }, b: { mode: "subagent", model: "tier/cloudy" } },
  }), MODELS, ENV)
  expect(r.errors).toContain('agent "a": model tier/huge is not a configured tier')
  expect(r.errors).toContain('agent "b": model tier/cloudy names a tier that was dropped (see above)')
})

test("a primary agent on a tier with an overflow entry is an error", () => {
  const r = checkTiers(config({ agents: { boss: { mode: "primary", model: "tier/principal" }, helper: { mode: "subagent", model: "tier/principal" } } }), MODELS, ENV)
  expect(r.errors).toEqual(['agent "boss": primary agent on tier "principal", which has an overflow entry (no in-session notice when it spends)'])
})

test("warning: a local #variant not declared in the provider block's variants for that model; none when the model declares no variants", () => {
  const r = checkTiers(config({ tiers: { mid: { models: ["alpha/q#medium", "alpha/q-big#low", "beta/r#x"], fallback: "alpha/q#turbo" } }, agents: {} }), MODELS, ENV)
  expect(r.errors).toEqual([])
  expect(r.warnings).toEqual([
    'tier "mid": entry "alpha/q#medium": variant "medium" is not declared for alpha/q',
    'tier "mid": fallback "alpha/q#turbo": variant "turbo" is not declared for alpha/q',
  ])
})

test("warning: variants declared as strings or as an object are read too", () => {
  const providers = { alpha: { models: { q: { variants: ["low"] }, "q-big": { variants: { high: {} } } } }, beta: { models: { r: {} } } }
  const r = checkTiers(config({ providers, tiers: { mid: { models: ["alpha/q#low", "alpha/q-big#high", "alpha/q-big#low"] } }, agents: {} }), MODELS, ENV)
  expect(r.warnings).toEqual(['tier "mid": entry "alpha/q-big#low": variant "low" is not declared for alpha/q-big'])
})

test("warning: a cloud #variant is listed once, however many tiers use it", () => {
  const r = checkTiers(config({ tiers: { a: { models: ["alpha/q", "openai/sol#high"] }, b: { models: ["beta/r", "openai/sol#high", "openai/sol"] } }, agents: {} }), MODELS, ENV)
  expect(r.warnings).toEqual(["cloud variants cannot be verified from the model list: openai/sol#high"])
})

test("warning: a fixed-model agent whose model is also a tier entry, except the four exempt agents", () => {
  const r = checkTiers(config({
    tiers: { mid: { models: ["alpha/q#low", "beta/r"] }, junior: { models: ["beta/r#x"] } },
    agents: {
      fixed: { mode: "subagent", model: "beta/r" },
      fixedVariant: { mode: "subagent", model: "alpha/q#xhigh" },
      other: { mode: "subagent", model: "alpha/q-big" },
      compaction: { model: "beta/r" }, research: { model: "beta/r" }, "untrusted-web": { model: "beta/r" }, "untrusted-mail": { model: "beta/r" },
    },
  }), MODELS, ENV)
  expect(r.warnings).toEqual([
    'agent "fixed": fixed-model agent, not routed (beta/r is an entry of tiers "mid", "junior")',
    'agent "fixedVariant": fixed-model agent, not routed (alpha/q is an entry of tier "mid")',
  ])
})

// scripts/check-tiers.ts end to end, on invented files

test("the script reads --config (JSONC) and --models, prints the report and exits 0 when valid, 1 when not", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-tiers-"))
  try {
    const cfg = join(dir, "opencode.jsonc")
    const list = join(dir, "models.txt")
    writeFileSync(cfg, `// a comment\n${JSON.stringify(config({ agents: { orchestrator: { mode: "primary", model: "tier/mid" } } }), null, 2)}\n`)
    writeFileSync(list, `${MODELS.join("\n")}\nsome other line\n`)
    const script = new URL("../scripts/check-tiers.ts", import.meta.url).pathname
    const ok = Bun.spawnSync(["bun", script, "--config", cfg, "--models", list], { stdout: "pipe", stderr: "pipe" })
    expect(ok.exitCode).toBe(0)
    const out = ok.stdout.toString()
    expect(out.startsWith("TIERS\n")).toBe(true)
    expect(out.trimEnd().endsWith("RESULT: valid")).toBe(true)
    expect(out).not.toContain("secret-host")
    expect(out).not.toContain("sk-INVENTED")

    writeFileSync(list, "alpha/q\n")
    const bad = Bun.spawnSync(["bun", script, "--config", cfg, "--models", list], { stdout: "pipe", stderr: "pipe" })
    expect(bad.exitCode).toBe(1)
    expect(bad.stdout.toString()).toMatch(/RESULT: invalid \(\d+ errors\)\n?$/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- follow-up: dropped tiers, FIXED AGENTS, onlyWhenCloudOff with a local entry ----

test("a dropped tier stays in TIERS, printed from its configured values with the reason", () => {
  const r = checkTiers(config({
    tiers: {
      mid: { models: ["alpha/q"] },
      gone: { models: ["openai/sol#high", { model: "claude-agent/opus", ceiling: 60 }, "openrouter/vendor/astra"], fallback: { model: "openai/sol", onlyWhenCloudOff: true } },
      junk: "nope",
    },
    agents: {},
  }), MODELS, ENV)
  expect(r.tiers).toEqual([
    "mid: alpha/q",
    'gone: openai/sol#high, claude-agent/opus (ceiling 60), openrouter/vendor/astra (overflow); fallback openai/sol (only when cloud is off) [dropped: has no local model in "models" or "fallback"]',
    'junk: (not a tier object) [dropped: must be an object with "models"]',
  ])
})

test("FIXED AGENTS lists every agent not on tier/*, with mode; one missing from the model list is marked and is an error; no model → omitted", () => {
  const r = checkTiers(config({
    tiers: { mid: { models: ["alpha/q"] } },
    agents: {
      orchestrator: { mode: "primary", model: "tier/mid" },
      compaction: { model: "alpha/q-big" },
      helper: { mode: "subagent", model: "beta/r#fast" },
      stale: { mode: "subagent", model: "beta/retired#low" },
      bare: { mode: "subagent" },
    },
  }), MODELS, ENV)
  expect(r.fixedAgents).toEqual([
    "compaction → alpha/q-big (mode unset)",
    "helper → beta/r#fast (subagent)",
    "stale → beta/retired#low (subagent) [not in the model list]",
  ])
  expect(r.errors).toEqual(['agent "stale": model "beta/retired#low" is not in the model list'])
  expect(formatCheck(r)).toContain("AGENTS\n  orchestrator → tier/mid (primary)\nFIXED AGENTS\n  compaction → alpha/q-big (mode unset)\n")
})

test("a local entry in models of a tier whose fallback is onlyWhenCloudOff is an error", () => {
  const r = checkTiers(config({
    tiers: {
      leaky: { models: ["openai/sol", "beta/r#x"], fallback: { model: "alpha/q", onlyWhenCloudOff: true } },
      fine: { models: ["beta/r"], fallback: "alpha/q" },
    },
    agents: {},
  }), MODELS, ENV)
  expect(r.errors).toEqual(['tier "leaky": local entry "beta/r#x" in "models" defeats the onlyWhenCloudOff fallback'])
})

// ---- tier semantics: weights, the fallback list, requireLocal ----

test("TS: each fallback entry is printed in order with its marks; weights are shown", () => {
  const r = checkTiers(config({
    tiers: {
      senior: { models: [{ model: "openai/sol#low", weight: 2 }, "claude-agent/opus#high"], fallback: [{ model: "claude-agent/opus#medium", ceiling: 70 }, "alpha/q", { model: "beta/r", onlyWhenCloudOff: true }] },
    },
    agents: {},
  }), MODELS, ENV)
  expect(r.tiers).toEqual([
    "senior: openai/sol#low (weight 2), claude-agent/opus#high; fallback claude-agent/opus#medium (ceiling 70), alpha/q, beta/r (only when cloud is off)",
  ])
})

test("TS: every fallback entry is checked against the model list", () => {
  const r = checkTiers(config({ tiers: { senior: { models: ["openai/sol"], fallback: ["claude-agent/gone", "alpha/q", "beta/missing"] } }, agents: {} }), MODELS, ENV)
  expect(r.errors).toEqual([
    'tier "senior": fallback "claude-agent/gone" is not in the model list',
    'tier "senior": fallback "beta/missing" is not in the model list',
  ])
})

test("TS: a tier with requireLocal false and no local model is a warning, not an error", () => {
  const r = checkTiers(config({ tiers: { mid: { models: ["alpha/q"] }, architect: { models: ["claude-agent/opus", "openai/sol"], requireLocal: false } }, agents: {} }), MODELS, ENV)
  expect(r.errors).toEqual([])
  expect(r.warnings).toEqual(['tier "architect": has no local model (requireLocal false)'])
  expect(formatCheck(r).endsWith("RESULT: valid")).toBe(true)
})

test("TS: a dropped tier prints its fallback list as configured", () => {
  const r = checkTiers(config({ tiers: { cloudy: { models: ["openai/sol"], fallback: [{ model: "claude-agent/opus", ceiling: 70 }, { model: "openai/sol", onlyWhenCloudOff: true }] } }, agents: {} }), MODELS, ENV)
  expect(r.tiers).toEqual([
    'cloudy: openai/sol; fallback claude-agent/opus (ceiling 70), openai/sol (only when cloud is off) [dropped: has no local model in "models" or "fallback"]',
  ])
})

test("TS: the onlyWhenCloudOff error also names a local entry in models when the flagged fallback is later in the list", () => {
  const r = checkTiers(config({ tiers: { leaky: { models: ["openai/sol", "beta/r"], fallback: ["claude-agent/opus", { model: "alpha/q", onlyWhenCloudOff: true }] } }, agents: {} }), MODELS, ENV)
  expect(r.errors).toEqual(['tier "leaky": local entry "beta/r" in "models" defeats the onlyWhenCloudOff fallback'])
})

test("TS: a primary agent on a tier with an overflow fallback entry is an error", () => {
  const r = checkTiers(config({
    tiers: { top: { models: ["openai/sol"], fallback: ["openrouter/vendor/astra", "alpha/q"] } },
    agents: { boss: { mode: "primary", model: "tier/top" } },
  }), MODELS, ENV)
  expect(r.errors).toEqual(['agent "boss": primary agent on tier "top", which has an overflow entry (no in-session notice when it spends)'])
})

test("TS: a cloud fallback entry with onlyWhenCloudOff is a warning: it can never be used", () => {
  const r = checkTiers(config({ tiers: { t: { models: ["alpha/q"], fallback: [{ model: "openai/sol", onlyWhenCloudOff: true }] } }, agents: {} }), MODELS, ENV)
  expect(r.errors).toEqual([])
  expect(r.warnings).toEqual(['tier "t": fallback "openai/sol" is a cloud model with onlyWhenCloudOff, so it is never used'])
})
