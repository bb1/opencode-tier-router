import { expect, test } from "bun:test"
import { parseModel, parseOptions } from "../src/options.ts"

test("parseModel splits provider, id and variant", () => {
  expect(parseModel("openrouter/openai/gpt-6.3-astra#high")).toEqual({ providerID: "openrouter", id: "openai/gpt-6.3-astra", variant: "high" })
  expect(parseModel("corridor-inference/qwen4-35b-a3b")).toEqual({ providerID: "corridor-inference", id: "qwen4-35b-a3b" })
  expect(() => parseModel("nomodel")).toThrow()
})

test("defaults", () => {
  const { options, errors } = parseOptions({ tiers: { mid: { models: ["basalt/q#xhigh"] } } })
  expect(errors).toEqual([])
  expect(options.cloud).toBe(true)
  expect(options.overflow).toEqual({ provider: "openrouter", dailyCapUSD: 10 })
  expect(options.cooldownMinutes).toBe(15)
  expect(options.codexHome.endsWith("/.local/share/opencode-tier-router/codex")).toBe(true)
  expect(options.tiers.mid!.models[0]).toEqual({ model: { providerID: "basalt", id: "q", variant: "xhigh" }, ceiling: 100, overflow: false })
})

test("string and object fallback", () => {
  const { options } = parseOptions({
    tiers: {
      senior: { models: [{ model: "openai/a#medium", ceiling: 90 }], fallback: "basalt/q#xhigh" },
      principal: { models: ["openai/a#high"], fallback: { model: "basalt/q#xhigh", onlyWhenCloudOff: true } },
    },
  })
  expect(options.tiers.senior!.models[0]!.ceiling).toBe(90)
  expect(options.tiers.senior!.fallback).toEqual({ model: { providerID: "basalt", id: "q", variant: "xhigh" }, onlyWhenCloudOff: false })
  expect(options.tiers.principal!.fallback!.onlyWhenCloudOff).toBe(true)
})

test("a tier without a local model is an error and is dropped", () => {
  const { options, errors } = parseOptions({ tiers: { senior: { models: ["openai/a"] } } })
  expect(errors[0]).toContain("senior")
  expect(options.tiers.senior).toBeUndefined()
})

test("a cloud fallback is an error", () => {
  const { errors } = parseOptions({ tiers: { senior: { models: ["basalt/q"], fallback: "openai/a" } } })
  expect(errors[0]).toContain("fallback")
})

test("garbage input yields no tiers and an error, never throws", () => {
  expect(parseOptions(undefined).options.tiers).toEqual({})
  expect(parseOptions({ tiers: { mid: { models: ["nomodel", 7] } } }).errors.length).toBeGreaterThan(0)
})

test("each bad entry is one error and is skipped; the rest of the tier survives", () => {
  const { options, errors } = parseOptions({
    tiers: { mid: { models: ["basalt/q", { model: "openai/a", ceiling: 150 }, { model: "openai/b", overflow: "yes" }, "corridor-inference/r"] } },
  })
  expect(errors.length).toBe(2)
  expect(options.tiers.mid!.models.map((e) => e.model.providerID)).toEqual(["basalt", "corridor-inference"])
})

test("a local fallback alone keeps a tier; overflow entries are marked", () => {
  const { options, errors } = parseOptions({
    tiers: { principal: { models: [{ model: "openrouter/openai/x", overflow: true }], fallback: "basalt/q" } },
  })
  expect(errors).toEqual([])
  expect(options.tiers.principal!.name).toBe("principal")
  expect(options.tiers.principal!.models[0]).toEqual({ model: { providerID: "openrouter", id: "openai/x" }, ceiling: 100, overflow: true })
})

test("bad settings are errors and keep their defaults", () => {
  const { options, errors } = parseOptions({ cloud: "yes", cooldownMinutes: -1, overflow: { dailyCapUSD: "10" }, codexHome: 3, tiers: {} })
  expect(errors.length).toBe(4)
  expect(options.cloud).toBe(true)
  expect(options.cooldownMinutes).toBe(15)
  expect(options.overflow.dailyCapUSD).toBe(10)
  expect(options.codexHome.endsWith("/.local/share/opencode-tier-router/codex")).toBe(true)
})

test("explicit settings override defaults", () => {
  const { options } = parseOptions({ cloud: false, cooldownMinutes: 5, overflow: { dailyCapUSD: 2 }, codexHome: "/x", tiers: {} })
  expect(options.cloud).toBe(false)
  expect(options.cooldownMinutes).toBe(5)
  expect(options.overflow).toEqual({ provider: "openrouter", dailyCapUSD: 2 })
  expect(options.codexHome).toBe("/x")
})

// ---- final review A1: overflow entries are forced by provider ----

test("A1: a plain string on the overflow provider is an overflow entry", () => {
  const { options, errors } = parseOptions({ tiers: { principal: { models: ["basalt/q", "openrouter/openai/astra"] } } })
  expect(errors).toEqual([])
  expect(options.tiers.principal!.models[1]).toEqual({ model: { providerID: "openrouter", id: "openai/astra" }, ceiling: 100, overflow: true })
  expect(options.tiers.principal!.models[0]!.overflow).toBe(false)
})

test("A1: the object form on the overflow provider without the flag (or with false) is an overflow entry, no error", () => {
  const { options, errors } = parseOptions({
    tiers: { principal: { models: ["basalt/q", { model: "openrouter/a", ceiling: 80 }, { model: "openrouter/b", overflow: false }] } },
  })
  expect(errors).toEqual([])
  expect(options.tiers.principal!.models.map((e) => e.overflow)).toEqual([false, true, true])
})

test("A1: overflow: true on another provider is an error naming tier and entry; the entry is skipped", () => {
  const { options, errors } = parseOptions({ tiers: { principal: { models: ["basalt/q", { model: "openai/sol#high", overflow: true }] } } })
  expect(errors).toHaveLength(1)
  expect(errors[0]).toContain('tier "principal"')
  expect(errors[0]).toContain("models[1]")
  expect(errors[0]).toContain("openai/sol#high")
  expect(errors[0]).toContain("entry skipped")
  expect(options.tiers.principal!.models.map((e) => e.model.providerID)).toEqual(["basalt"])
})

test("A1: a custom overflow.provider is honoured", () => {
  const { options, errors } = parseOptions({
    overflow: { provider: "openai" },
    tiers: { mid: { models: ["basalt/q", "openai/x", "openrouter/y", { model: "openrouter/z", overflow: true }] } },
  })
  expect(errors).toHaveLength(1)
  expect(errors[0]).toContain("openrouter/z")
  expect(options.tiers.mid!.models.map((e) => [e.model.providerID, e.overflow])).toEqual([["basalt", false], ["openai", true], ["openrouter", false]])
})

// ---- final review B2: codexHome must not be the real Codex or Claude login ----

test("B2: a codexHome at or inside <home>/.codex or <home>/.claude is an error and the default is used", () => {
  const env = { home: "/h", realpath: (p: string) => p }
  for (const bad of ["/h/.codex", "/h/.codex/", "/h/.claude", "/h/.claude/sub/dir", "/h/x/../.codex"]) {
    const { options, errors } = parseOptions({ codexHome: bad, tiers: {} }, env)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('"codexHome"')
    expect(options.codexHome).toBe("/h/.local/share/opencode-tier-router/codex")
  }
})

test("B2: a codexHome that resolves through a symlink into <home>/.codex is rejected", () => {
  const env = { home: "/h", realpath: (p: string) => (p === "/data/link" ? "/h/.codex" : p) }
  const { options, errors } = parseOptions({ codexHome: "/data/link", tiers: {} }, env)
  expect(errors).toHaveLength(1)
  expect(options.codexHome).toBe("/h/.local/share/opencode-tier-router/codex")
})

test("B2: neighbours of the forbidden directories are accepted", () => {
  const env = { home: "/h", realpath: (p: string) => p }
  for (const ok of ["/h/.codexx", "/h/.local/share/x/codex", "/other/.codex"]) {
    const { options, errors } = parseOptions({ codexHome: ok, tiers: {} }, env)
    expect(errors).toEqual([])
    expect(options.codexHome).toBe(ok)
  }
})

// ---- slots: concurrent-session limits of local providers ----

test("slots: default is {} (every provider unlimited)", () => {
  const { options, errors } = parseOptions({ tiers: {} })
  expect(errors).toEqual([])
  expect(options.slots).toEqual({})
})

test("slots: whole numbers >= 1 on local providers are kept", () => {
  const { options, errors } = parseOptions({ slots: { basalt: 3, "corridor-inference": 1 }, tiers: {} })
  expect(errors).toEqual([])
  expect(options.slots).toEqual({ basalt: 3, "corridor-inference": 1 })
})

test("slots: a non-object is an error and the default stays", () => {
  for (const bad of [3, "basalt", [1], null]) {
    const { options, errors } = parseOptions({ slots: bad, tiers: {} })
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('"slots"')
    expect(options.slots).toEqual({})
  }
})

test("slots: a cloud provider is an error and only that key is ignored", () => {
  const { options, errors } = parseOptions({ slots: { basalt: 2, openai: 3, "claude-agent": 1, openrouter: 1 }, tiers: {} })
  expect(errors).toHaveLength(3)
  expect(errors[0]).toContain('"slots.openai"')
  expect(errors[0]).toContain("local")
  expect(options.slots).toEqual({ basalt: 2 })
})

test("slots: the tier placeholder provider is an error", () => {
  const { options, errors } = parseOptions({ slots: { tier: 1 }, tiers: {} })
  expect(errors).toHaveLength(1)
  expect(options.slots).toEqual({})
})

test("slots: a value that is not a whole number >= 1 is an error and that key is ignored", () => {
  const { options, errors } = parseOptions({ slots: { a: 0, b: -1, c: 1.5, d: "2", e: Number.NaN, f: Infinity, g: null, basalt: 1 }, tiers: {} })
  expect(errors).toHaveLength(7)
  for (const e of errors) expect(e).toContain("whole number >= 1")
  expect(options.slots).toEqual({ basalt: 1 })
})

test("slots: a reserved key such as __proto__ or constructor is stored as an own key", () => {
  const { options, errors } = parseOptions(JSON.parse('{"slots":{"__proto__":2,"constructor":1},"tiers":{}}'))
  expect(errors).toEqual([])
  expect(Object.hasOwn(options.slots, "__proto__")).toBe(true)
  expect(Object.hasOwn(options.slots, "constructor")).toBe(true)
})

// ---- maxRunningMinutes ----

test("maxRunningMinutes: default 120; a whole number >= 1 is kept", () => {
  expect(parseOptions({ tiers: {} }).options.maxRunningMinutes).toBe(120)
  const { options, errors } = parseOptions({ maxRunningMinutes: 30, tiers: {} })
  expect(errors).toEqual([])
  expect(options.maxRunningMinutes).toBe(30)
})

test("maxRunningMinutes: anything else is an error and the default stays", () => {
  for (const bad of [0, -5, 1.5, "60", null, Infinity]) {
    const { options, errors } = parseOptions({ maxRunningMinutes: bad, tiers: {} })
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('"maxRunningMinutes"')
    expect(options.maxRunningMinutes).toBe(120)
  }
})
