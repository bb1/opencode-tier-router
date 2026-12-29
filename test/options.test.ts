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
  expect(options.tiers.mid!.models[0]).toEqual({ model: { providerID: "basalt", id: "q", variant: "xhigh" }, ceiling: 100, overflow: false, weight: 1 })
  expect(options.tiers.mid!.fallback).toEqual([])
  expect(options.tiers.mid!.requireLocal).toBe(true)
})

test("string and object fallback (each a one-element list)", () => {
  const { options } = parseOptions({
    tiers: {
      senior: { models: [{ model: "openai/a#medium", ceiling: 90 }], fallback: "basalt/q#xhigh" },
      principal: { models: ["openai/a#high"], fallback: { model: "basalt/q#xhigh", onlyWhenCloudOff: true } },
    },
  })
  expect(options.tiers.senior!.models[0]!.ceiling).toBe(90)
  expect(options.tiers.senior!.fallback).toEqual([{ model: { providerID: "basalt", id: "q", variant: "xhigh" }, onlyWhenCloudOff: false, ceiling: 100 }])
  expect(options.tiers.principal!.fallback[0]!.onlyWhenCloudOff).toBe(true)
})

test("a tier without a local model is an error and is dropped", () => {
  const { options, errors } = parseOptions({ tiers: { senior: { models: ["openai/a"] } } })
  expect(errors[0]).toContain("senior")
  expect(options.tiers.senior).toBeUndefined()
})

test("a cloud fallback is accepted (it used to be an error)", () => {
  const { options, errors } = parseOptions({ tiers: { senior: { models: ["basalt/q"], fallback: "openai/a" } } })
  expect(errors).toEqual([])
  expect(options.tiers.senior!.fallback.map((f) => f.model.providerID)).toEqual(["openai"])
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
  expect(options.tiers.principal!.models[0]).toEqual({ model: { providerID: "openrouter", id: "openai/x" }, ceiling: 100, overflow: true, weight: 1 })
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
  expect(options.tiers.principal!.models[1]).toEqual({ model: { providerID: "openrouter", id: "openai/astra" }, ceiling: 100, overflow: true, weight: 1 })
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

test('slots: "auto" on a local provider is kept', () => {
  const { options, errors } = parseOptions({
    slots: { basalt: "auto", "corridor-inference": 1 },
    hostStatus: { basalt: { url: "http://h:18080/slots", kind: "slots" } },
    tiers: {},
  })
  expect(errors).toEqual([])
  expect(options.slots).toEqual({ basalt: "auto", "corridor-inference": 1 })
})

// ---- "auto" needs a slots-kind hostStatus poll: without it every new session is refused "KV unknown" ----

test('auto: a slots-kind hostStatus entry needs no warning', () => {
  const { options, errors } = parseOptions({
    slots: { basalt: "auto" },
    hostStatus: { basalt: { url: "http://192.168.1.10:18080/slots", kind: "slots" } },
    tiers: {},
  })
  expect(errors).toEqual([])
  expect(options.slots).toEqual({ basalt: "auto" })
})

test("auto: with no hostStatus entry the key is kept and a warning names the provider and the requirement", () => {
  const { options, errors } = parseOptions({ slots: { basalt: "auto" }, tiers: {} })
  expect(errors).toHaveLength(1)
  expect(errors[0]).toContain("basalt")
  expect(errors[0]).toContain('"slots"')
  expect(errors[0]).toContain('kind "slots"')
  expect(errors[0]).toContain("KV unknown")
  expect(options.slots).toEqual({ basalt: "auto" }) // kept: dropping it would make the provider unlimited
})

test("auto: a queue or events hostStatus entry is not a slots poll — warning, key kept", () => {
  for (const kind of ["queue", "events"] as const) {
    const { options, errors } = parseOptions({
      slots: { basalt: "auto" },
      hostStatus: { basalt: { url: "http://h:5805/health", kind } },
      tiers: {},
    })
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain("basalt")
    expect(errors[0]).toContain('kind "slots"')
    expect(options.slots).toEqual({ basalt: "auto" })
  }
})

test("polled-backend table: auto requires a reportsKv kind, and an unknown kind names the provider", () => {
  // "queue" is polled but reportsKv is false: auto is kept, with a warning.
  const queue = parseOptions({
    slots: { basalt: "auto" },
    hostStatus: { basalt: { url: "http://h:5805/health", kind: "queue" } },
    tiers: {},
  })
  expect(queue.errors).toHaveLength(1)
  expect(queue.errors[0]).toContain("basalt")
  expect(queue.options.slots).toEqual({ basalt: "auto" })

  // "slots" reports KV: no warning.
  const slots = parseOptions({
    slots: { basalt: "auto" },
    hostStatus: { basalt: { url: "http://h:18080/slots", kind: "slots" } },
    tiers: {},
  })
  expect(slots.errors).toEqual([])
  expect(slots.options.slots).toEqual({ basalt: "auto" })

  // An unknown kind is rejected, naming the provider, and the entry is skipped.
  const unknown = parseOptions({ hostStatus: { basalt: { url: "http://h/s", kind: "nope" } }, tiers: {} })
  expect(unknown.errors).toHaveLength(1)
  expect(unknown.errors[0]).toContain('"hostStatus.basalt"')
  expect(unknown.options.hostStatus).toEqual({})
})

test("a numeric slot needs no hostStatus entry (unchanged behavior)", () => {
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
  // beside a whole number only the exact string "auto" is accepted; anything else drops the key
  for (const bad of ["AUTO", "3", true]) {
    const { options: o, errors: errs } = parseOptions({ slots: { basalt: bad }, tiers: {} })
    expect(errs).toHaveLength(1)
    expect(errs[0]).toContain('"auto"')
    expect(o.slots).toEqual({})
  }
})

test("slots: a reserved key such as __proto__ or constructor is stored as an own key", () => {
  const { options, errors } = parseOptions(JSON.parse('{"slots":{"__proto__":2,"constructor":1},"tiers":{}}'))
  expect(errors).toEqual([])
  expect(Object.hasOwn(options.slots, "__proto__")).toBe(true)
  expect(Object.hasOwn(options.slots, "constructor")).toBe(true)
})

// ---- hostStatus: per-provider host busy endpoints ----

test("hostStatus: default is {}", () => {
  const { options, errors } = parseOptions({ tiers: {} })
  expect(errors).toEqual([])
  expect(options.hostStatus).toEqual({})
})

test("hostStatus: valid { url, kind } entries are kept", () => {
  const { options, errors } = parseOptions({
    hostStatus: { basalt: { url: "http://192.168.1.10:18080/slots", kind: "slots" }, "corridor-inference": { url: "https://h:5805/health", kind: "queue" } },
    tiers: {},
  })
  expect(errors).toEqual([])
  expect(options.hostStatus).toEqual({
    basalt: { url: "http://192.168.1.10:18080/slots", kind: "slots" },
    "corridor-inference": { url: "https://h:5805/health", kind: "queue" },
  })
})

test("hostStatus: kind events is kept (the llama-swap in-flight event stream)", () => {
  const { options, errors } = parseOptions({
    hostStatus: { "corridor-inference": { url: "http://192.168.1.20:18020/api/events", kind: "events" } },
    tiers: {},
  })
  expect(errors).toEqual([])
  expect(options.hostStatus).toEqual({
    "corridor-inference": { url: "http://192.168.1.20:18020/api/events", kind: "events" },
  })
  // and an unknown kind names all three
  const { errors: unknownErrors } = parseOptions({ hostStatus: { basalt: { url: "http://h/s", kind: "nope" } }, tiers: {} })
  expect(unknownErrors[0]).toContain('"slots", "queue" or "events"')
})

test("hostStatus: a non-object is an error and the default stays", () => {
  for (const bad of [3, "basalt", [1], null, true]) {
    const { options, errors } = parseOptions({ hostStatus: bad, tiers: {} })
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('"hostStatus"')
    expect(options.hostStatus).toEqual({})
  }
})

test("hostStatus: a url that is not http(s) is an error naming the provider and the entry is skipped", () => {
  for (const bad of ["ftp://h/x", "ftp://h/x", "/slots", "basalt:18080/slots", "", 3, null]) {
    const { options, errors } = parseOptions({ hostStatus: { basalt: { url: bad, kind: "slots" } }, tiers: {} })
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('"hostStatus.basalt"')
    expect(options.hostStatus).toEqual({})
  }
})

test("hostStatus: an unknown kind is an error naming the provider and the entry is skipped", () => {
  for (const bad of ["metrics", "SLOTS", "", 1, null, undefined]) {
    const { options, errors } = parseOptions({ hostStatus: { basalt: { url: "http://h/slots", kind: bad } }, tiers: {} })
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('"hostStatus.basalt"')
    expect(options.hostStatus).toEqual({})
  }
})

test("hostStatus: a value missing url or kind is an error naming the provider and skipped", () => {
  for (const bad of [{}, { kind: "slots" }, { url: "http://h/slots" }, { url: 5, kind: "slots" }, { url: "http://h/slots", kind: 7 }, 3, "x", null]) {
    const { options, errors } = parseOptions({ hostStatus: { basalt: bad }, tiers: {} })
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('"hostStatus.basalt"')
    expect(options.hostStatus).toEqual({})
  }
})

test("hostStatus: one bad entry does not drop the good ones", () => {
  const { options, errors } = parseOptions({
    hostStatus: { basalt: { url: "http://h/slots", kind: "slots" }, corridor: { url: "ftp://h", kind: "queue" }, lmstudio: { url: "http://h/s", kind: "nope" } },
    tiers: {},
  })
  expect(errors).toHaveLength(2)
  expect(options.hostStatus).toEqual({ basalt: { url: "http://h/slots", kind: "slots" } })
})

// ---- maxRunningMinutes ----

test("maxRunningMinutes: default 120; a whole number >= 1 is kept", () => {
  expect(parseOptions({ tiers: {} }).options.maxRunningMinutes).toBe(120)
  const { options, errors } = parseOptions({ maxRunningMinutes: 30, tiers: {} })
  expect(errors).toEqual([])
  expect(options.maxRunningMinutes).toBe(30)
})

// ---- tier semantics: weights, an ordered fallback list, requireLocal ----

const B = { providerID: "basalt", id: "q" }
const SOL = { providerID: "openai", id: "sol", variant: "low" }
const SONNET = { providerID: "claude-agent", id: "sonnet", variant: "medium" }

test("TS: weight 2 parses to weight 2; an entry without weight has weight 1", () => {
  const { options, errors } = parseOptions({ tiers: { p: { models: [{ model: "openai/sol#low", weight: 2 }, "claude-agent/opus#high", { model: "basalt/q" }] } } })
  expect(errors).toEqual([])
  expect(options.tiers.p!.models.map((e) => e.weight)).toEqual([2, 1, 1])
})

test("TS: weight 0, -1 or \"2\" is an error naming the entry, and the entry is skipped", () => {
  for (const bad of [0, -1, "2", Number.NaN, Infinity, null]) {
    const { options, errors } = parseOptions({ tiers: { p: { models: ["basalt/q", { model: "openai/sol#low", weight: bad }] } } })
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('tier "p": models[1]')
    expect(errors[0]).toContain('"weight" must be a number > 0')
    expect(errors[0]).toContain("entry skipped")
    expect(options.tiers.p!.models.map((e) => e.model.providerID)).toEqual(["basalt"])
  }
})

test("TS: the old single fallback as a string parses to a one-element list", () => {
  const { options, errors } = parseOptions({ tiers: { s: { models: ["openai/sol#low"], fallback: "basalt/q" } } })
  expect(errors).toEqual([])
  expect(options.tiers.s!.fallback).toEqual([{ model: B, onlyWhenCloudOff: false, ceiling: 100 }])
})

test("TS: the old single fallback object { model, onlyWhenCloudOff } parses to a one-element list", () => {
  const { options, errors } = parseOptions({ tiers: { s: { models: ["openai/sol#low"], fallback: { model: "basalt/q", onlyWhenCloudOff: true } } } })
  expect(errors).toEqual([])
  expect(options.tiers.s!.fallback).toEqual([{ model: B, onlyWhenCloudOff: true, ceiling: 100 }])
})

test("TS: a fallback list of strings and objects parses in order; cloud entries are allowed", () => {
  const { options, errors } = parseOptions({
    tiers: { s: { models: ["openai/sol#low"], fallback: [{ model: "claude-agent/sonnet#medium", ceiling: 70 }, "basalt/q", { model: "openai/sol#low" }] } },
  })
  expect(errors).toEqual([])
  expect(options.tiers.s!.fallback).toEqual([
    { model: SONNET, onlyWhenCloudOff: false, ceiling: 70 },
    { model: B, onlyWhenCloudOff: false, ceiling: 100 },
    { model: SOL, onlyWhenCloudOff: false, ceiling: 100 },
  ])
})

test("TS: an invalid fallback element is an error naming fallback[i]; it is skipped and the rest kept", () => {
  const { options, errors } = parseOptions({
    tiers: {
      s: {
        models: ["openai/sol#low"],
        fallback: [{ model: "claude-agent/sonnet#medium", ceiling: 150 }, "basalt/q", { model: "basalt/r", onlyWhenCloudOff: "yes" }, 7, "nomodel", { model: "basalt/z", ceiling: -1 }],
      },
    },
  })
  expect(errors).toHaveLength(5)
  expect(errors[0]).toContain('tier "s": fallback[0]')
  expect(errors[0]).toContain('"ceiling" must be a number from 0 to 100')
  expect(errors[1]).toContain('tier "s": fallback[2]')
  expect(errors[1]).toContain('"onlyWhenCloudOff" must be true or false')
  expect(errors[2]).toContain('tier "s": fallback[3]')
  expect(errors[3]).toContain('tier "s": fallback[4]')
  expect(errors[4]).toContain('tier "s": fallback[5]')
  expect(options.tiers.s!.fallback).toEqual([{ model: B, onlyWhenCloudOff: false, ceiling: 100 }])
})

test("TS: a fallback that is neither a model, an object nor a list is an error", () => {
  const { options, errors } = parseOptions({ tiers: { s: { models: ["basalt/q"], fallback: 7 } } })
  expect(errors).toHaveLength(1)
  expect(errors[0]).toContain('tier "s": fallback')
  expect(options.tiers.s!.fallback).toEqual([])
})

test("TS: no fallback parses to an empty list", () => {
  const { options } = parseOptions({ tiers: { mid: { models: ["basalt/q"] }, e: { models: ["basalt/q"], fallback: [] } } })
  expect(options.tiers.mid!.fallback).toEqual([])
  expect(options.tiers.e!.fallback).toEqual([])
})

test("TS: requireLocal defaults to true; false is accepted", () => {
  const { options, errors } = parseOptions({ tiers: { mid: { models: ["basalt/q"] }, arch: { models: ["openai/sol#low"], requireLocal: false } } })
  expect(errors).toEqual([])
  expect(options.tiers.mid!.requireLocal).toBe(true)
  expect(options.tiers.arch!.requireLocal).toBe(false)
})

test("TS: a requireLocal that is not true or false is an error and is ignored (default true)", () => {
  const { options, errors } = parseOptions({ tiers: { mid: { models: ["basalt/q"], requireLocal: "no" }, arch: { models: ["openai/sol#low"], requireLocal: 0 } } })
  expect(errors).toContain('tier "mid": "requireLocal" must be true or false; ignored')
  expect(options.tiers.mid!.requireLocal).toBe(true)
  // ignored → the default applies, so a tier without a local model is dropped
  expect(errors).toContain('tier "arch": "requireLocal" must be true or false; ignored')
  expect(errors).toContain('tier "arch": has no local model in "models" or "fallback"; tier dropped')
  expect(options.tiers.arch).toBeUndefined()
})

test("TS: a tier with no local model in models or fallback is dropped unless requireLocal is false", () => {
  const raw = { models: ["claude-agent/fable#medium", "openai/astra#high"], fallback: ["claude-agent/sonnet#medium"] }
  const strict = parseOptions({ tiers: { arch: raw } })
  expect(strict.errors).toEqual(['tier "arch": has no local model in "models" or "fallback"; tier dropped'])
  expect(strict.options.tiers.arch).toBeUndefined()
  const loose = parseOptions({ tiers: { arch: { ...raw, requireLocal: false } } })
  expect(loose.errors).toEqual([])
  expect(loose.options.tiers.arch!.models.map((e) => e.model.providerID)).toEqual(["claude-agent", "openai"])
  expect(loose.options.tiers.arch!.fallback.map((f) => f.model.providerID)).toEqual(["claude-agent"])
})

test("TS: a local model anywhere in the fallback list keeps the tier", () => {
  const { options, errors } = parseOptions({ tiers: { s: { models: ["openai/sol#low"], fallback: ["claude-agent/sonnet#medium", "basalt/q"] } } })
  expect(errors).toEqual([])
  expect(options.tiers.s!.requireLocal).toBe(true)
  expect(options.tiers.s!.fallback).toHaveLength(2)
})

test("maxRunningMinutes: anything else is an error and the default stays", () => {
  for (const bad of [0, -5, 1.5, "60", null, Infinity]) {
    const { options, errors } = parseOptions({ maxRunningMinutes: bad, tiers: {} })
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('"maxRunningMinutes"')
    expect(options.maxRunningMinutes).toBe(120)
  }
})

// ---- kvHoldSeconds ----

test("kvHoldSeconds: defaults to 45; 0 and 30 are kept", () => {
  expect(parseOptions({ tiers: {} }).options.kvHoldSeconds).toBe(45)
  for (const ok of [0, 30]) {
    const { options, errors } = parseOptions({ kvHoldSeconds: ok, tiers: {} })
    expect(errors).toEqual([])
    expect(options.kvHoldSeconds).toBe(ok)
  }
})

test("kvHoldSeconds: a negative, fractional or string value is an error and the default stays", () => {
  for (const bad of [-1, 1.5, "45"]) {
    const { options, errors } = parseOptions({ kvHoldSeconds: bad, tiers: {} })
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('"kvHoldSeconds" must be a whole number >= 0')
    expect(options.kvHoldSeconds).toBe(45)
  }
})

// ---- quietHours: per-provider local-time windows during which the provider is not touched ----

test("quietHours: default is {}", () => {
  const { options, errors } = parseOptions({ tiers: {} })
  expect(errors).toEqual([])
  expect(options.quietHours).toEqual({})
})

test("quietHours: valid windows are kept as given, midnight-crossing included", () => {
  const { options, errors } = parseOptions({ quietHours: { "corridor-inference": "22:50-01:00", basalt: "09:00-17:00" }, tiers: {} })
  expect(errors).toEqual([])
  expect(options.quietHours).toEqual({ "corridor-inference": "22:50-01:00", basalt: "09:00-17:00" })
})

test("quietHours: malformed windows are reported per provider and skipped", () => {
  for (const bad of ["25:00-26:00", "22:50", "22:50-01:00-02:00", "22:60-23:00", "24:00-23:00", 5, null]) {
    const { options, errors } = parseOptions({ quietHours: { "corridor-inference": bad }, tiers: {} })
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain("quietHours")
    expect(options.quietHours).toEqual({})
  }
})

test("quietHours: a window that starts and ends at the same time is an error", () => {
  const { options, errors } = parseOptions({ quietHours: { "corridor-inference": "22:50-22:50" }, tiers: {} })
  expect(errors).toHaveLength(1)
  expect(errors[0]).toContain("quietHours")
  expect(options.quietHours).toEqual({})
})

test("quietHours: a non-object map is an error and ignored", () => {
  const { options, errors } = parseOptions({ quietHours: "22:50-01:00", tiers: {} })
  expect(errors).toHaveLength(1)
  expect(errors[0]).toContain("quietHours")
  expect(options.quietHours).toEqual({})
})

// ---- historyPath: where the consumption DB lives (capacity-scaling task 6) ----

test("historyPath defaults under ~/.local/share/opencode-tier-router", () => {
  const { options, errors } = parseOptions({ tiers: {} }, { home: "/h", realpath: (p: string) => p })
  expect(errors).toEqual([])
  expect(options.historyPath).toBe("/h/.local/share/opencode-tier-router/consumption.sqlite")
})

test("historyPath overrides; a non-string or empty one is an error and the default is used", () => {
  const env = { home: "/h", realpath: (p: string) => p }
  const ok = parseOptions({ historyPath: "/x/h.sqlite", tiers: {} }, env)
  expect(ok.errors).toEqual([])
  expect(ok.options.historyPath).toBe("/x/h.sqlite")
  for (const bad of [3, "", null]) {
    const { options, errors } = parseOptions({ historyPath: bad, tiers: {} }, env)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain("\"historyPath\"")
    expect(options.historyPath).toBe("/h/.local/share/opencode-tier-router/consumption.sqlite")
  }
})

test("review focus 5: a historyPath at or inside <home>/.codex or <home>/.claude is an error and the default is used", () => {
  const env = { home: "/h", realpath: (p: string) => p }
  for (const bad of ["/h/.codex", "/h/.codex/", "/h/.claude", "/h/.claude/history.sqlite", "/h/.claude/sub/dir/h.sqlite", "/h/x/../.codex/h.sqlite"]) {
    const { options, errors } = parseOptions({ historyPath: bad, tiers: {} }, env)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain("\"historyPath\"")
    expect(options.historyPath).toBe("/h/.local/share/opencode-tier-router/consumption.sqlite")
  }
})

test("review focus 5: a historyPath that resolves through a symlink into the login dirs is rejected", () => {
  const env = { home: "/h", realpath: (p: string) => (p === "/data/link" ? "/h/.claude" : p) }
  const { options, errors } = parseOptions({ historyPath: "/data/link", tiers: {} }, env)
  expect(errors).toHaveLength(1)
  expect(options.historyPath).toBe("/h/.local/share/opencode-tier-router/consumption.sqlite")
})

test("offHours: one window string; a malformed one is an error and means no off-hours", () => {
  const parse = (offHours: unknown) => parseOptions({ offHours, tiers: {} })
  expect(parse("23:00-08:00")).toMatchObject({ options: { offHours: "23:00-08:00" }, errors: [] })
  expect(parseOptions({ tiers: {} }).options.offHours).toBeUndefined()
  for (const bad of ["23-8", "24:00-08:00", "08:00-08:00", 23, { basalt: "23:00-08:00" }, null]) {
    const r = parse(bad)
    expect(r.options.offHours).toBeUndefined()
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0]).toContain("offHours")
  }
})
