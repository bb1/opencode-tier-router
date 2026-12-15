import { expect, test } from "bun:test"
import { parseOptions } from "../src/options.ts"
import type { ModelRef } from "../src/types.ts"
import {
  childSessionID,
  cloudSwitch,
  isRefusal,
  providersIn,
  shortError,
  validateTiers,
  withRoutingLine,
} from "../src/wiring.ts"

const tiersOf = (raw: Record<string, unknown>) => {
  const { options, errors } = parseOptions({ tiers: raw })
  if (errors.length > 0) throw new Error(errors.join("; "))
  return options.tiers
}
const registry = (...models: string[]) => (m: ModelRef) => models.includes(`${m.providerID}/${m.id}`)

// validateTiers

test("entries and fallbacks found in the registry are kept unchanged; the variant is not checked", () => {
  const tiers = tiersOf({ mid: { models: ["basalt/q#xhigh", "claude-agent/sonnet#medium"], fallback: "corridor/q" } })
  const out = validateTiers(tiers, registry("basalt/q", "claude-agent/sonnet", "corridor/q"))
  expect(out.errors).toEqual([])
  expect(out.tiers).toEqual(tiers)
})

test("an entry not in the registry is dropped with a warning naming tier and model", () => {
  const tiers = tiersOf({ mid: { models: ["basalt/q", " openai/x", "basalt/typo"] } })
  const out = validateTiers(tiers, registry("basalt/q", "openai/x"))
  expect(out.tiers.mid!.models.map((e) => e.model.id)).toEqual(["q"])
  expect(out.errors).toEqual([
    'tier "mid": " openai/x" is not in the model registry; entry skipped',
    'tier "mid": "basalt/typo" is not in the model registry; entry skipped',
  ])
})

test("a fallback not in the registry is dropped; a tier left without a local model is dropped", () => {
  const tiers = tiersOf({ senior: { models: ["openai/sol"], fallback: "basalt/gone" } })
  const out = validateTiers(tiers, registry("openai/sol"))
  expect(out.tiers).toEqual({})
  expect(out.errors).toEqual([
    'tier "senior": fallback "basalt/gone" is not in the model registry; fallback skipped',
    'tier "senior": has no local model left in "models" or "fallback"; tier dropped',
  ])
})

test("a tier keeping a local fallback survives the loss of every entry", () => {
  const tiers = tiersOf({ senior: { models: ["openai/gone"], fallback: "basalt/q" } })
  const out = validateTiers(tiers, registry("basalt/q"))
  expect(out.tiers.senior!.models).toEqual([])
  expect(out.tiers.senior!.fallback!.model).toEqual({ providerID: "basalt", id: "q" })
})

test("an entry on the tier provider itself is dropped even though the registry lists it", () => {
  const tiers = tiersOf({ mid: { models: ["tier/senior", "basalt/q"] } })
  const out = validateTiers(tiers, registry("tier/senior", "basalt/q"))
  expect(out.tiers.mid!.models.map((e) => e.model.providerID)).toEqual(["basalt"])
  expect(out.errors).toEqual(['tier "mid": "tier/senior" is a tier model, not a real one; entry skipped'])
})

test("the input tiers are not modified", () => {
  const tiers = tiersOf({ mid: { models: ["basalt/q", "basalt/gone"] } })
  validateTiers(tiers, registry("basalt/q"))
  expect(tiers.mid!.models).toHaveLength(2)
})

// providersIn

test("providersIn lists each provider of entries and fallbacks once", () => {
  const tiers = tiersOf({
    mid: { models: ["basalt/q", "corridor/q", "claude-agent/s"] },
    senior: { models: ["openai/sol"], fallback: "basalt/q" },
    x: { models: ["lmstudio/m"], fallback: "lmstudio/n" },
  })
  expect([...providersIn(tiers)]).toEqual(["basalt", "corridor", "claude-agent", "openai", "lmstudio"])
})

// isRefusal

test("refusals and unknown tiers are recognised; other errors are not", () => {
  const names = ["mid", "principal"]
  expect(isRefusal("principal unavailable: openai exhausted", names)).toBe(true)
  expect(isRefusal('unknown tier "huge"', names)).toBe(true)
  expect(isRefusal("senior unavailable: x", names)).toBe(false)
  expect(isRefusal("connection refused", names)).toBe(false)
  expect(isRefusal("", names)).toBe(false)
})

// shortError

test("shortError gives the class name and the first line, with URLs and bearer tokens removed", () => {
  expect(shortError(new TypeError("fetch https://x.example/a?key=s3cret failed\nstack"))).toBe("TypeError: fetch <url> failed")
  expect(shortError(new Error("Authorization: Bearer abc.def"))).toBe("Error: Authorization: Bearer <redacted>")
  expect(shortError(new RangeError(""))).toBe("RangeError")
  expect(shortError("a string")).toBe("non-Error thrown")
  expect(shortError(new Error("y".repeat(300))).length).toBeLessThanOrEqual(130)
})

// withRoutingLine

test("a text item is prepended to array content", () => {
  const file = { type: "file" as const, uri: "file:///a", mime: "text/plain" }
  expect(withRoutingLine([{ type: "text", text: "done" }, file], "[router] mid → b/q (x)")).toEqual([
    { type: "text", text: "[router] mid → b/q (x)" },
    { type: "text", text: "done" },
    file,
  ])
})

test("string content becomes two text items; missing content is left alone", () => {
  expect(withRoutingLine("done", "L")).toEqual([{ type: "text", text: "L" }, { type: "text", text: "done" }])
  expect(withRoutingLine(undefined, "L")).toBeUndefined()
})

// childSessionID

test("childSessionID reads output.sessionID when it is a non-empty string", () => {
  expect(childSessionID({ sessionID: "ses_1", other: 1 })).toBe("ses_1")
  expect(childSessionID({ sessionID: "" })).toBeUndefined()
  expect(childSessionID({ sessionID: 5 })).toBeUndefined()
  expect(childSessionID(null)).toBeUndefined()
  expect(childSessionID("ses_1")).toBeUndefined()
})

// cloudSwitch

test("cloudSwitch reads `cloud on` / `cloud off`; anything else is no switch", () => {
  expect(cloudSwitch("cloud off")).toBe(false)
  expect(cloudSwitch("  Cloud   ON ")).toBe(true)
  expect(cloudSwitch("")).toBeUndefined()
  expect(cloudSwitch("status")).toBeUndefined()
  expect(cloudSwitch("cloud offline")).toBeUndefined()
})
