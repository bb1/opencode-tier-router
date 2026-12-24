import { expect, test } from "bun:test"
import { parseOptions } from "../src/options.ts"
import type { ModelRef } from "../src/types.ts"
import {
  childSessionID,
  cloudSwitch,
  contextEntry,
  providersIn,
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
  expect(out.tiers.senior!.fallback[0]!.model).toEqual({ providerID: "basalt", id: "q" })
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

// ---- final review A2: the registry check keeps what it dropped ----

test("A2: entries missing from the registry are kept per tier as `dropped`; none dropped → no field", () => {
  const tiers = tiersOf({
    principal: { models: ["openai/astra#high", "claude-agent/opus#high"], fallback: { model: "basalt/q", onlyWhenCloudOff: true } },
    mid: { models: ["basalt/q", "tier/senior"] },
  })
  const out = validateTiers(tiers, registry("basalt/q", "claude-agent/opus"))
  expect(out.tiers.principal!.models.map((e) => e.model.id)).toEqual(["opus"])
  expect(out.tiers.principal!.dropped).toEqual([{ providerID: "openai", id: "astra", variant: "high" }])
  expect(out.tiers.mid!.dropped).toBeUndefined() // a tier model is a config error, not a registry miss
})

// contextEntry: what a primary session's model is told about its route

test("contextEntry, normal route", () => {
  expect(contextEntry({ tier: "mid", model: { providerID: "basalt", id: "q", variant: "low" }, via: "models" }))
    .toBe('This session uses tier "mid", currently served by basalt/q#low.')
})

test("contextEntry, fallback route", () => {
  expect(contextEntry({ tier: "senior", model: { providerID: "basalt", id: "q" }, via: "fallback", fallbackWhy: "openai exhausted until 14:10" }))
    .toBe(
      'This session uses tier "senior", currently served by the local fallback basalt/q because openai exhausted until 14:10. ' +
        "Answers may be weaker than usual for this tier; say so when it matters.",
    )
})

test("contextEntry, overflow route", () => {
  expect(contextEntry({ tier: "principal", model: { providerID: "openrouter", id: "openai/astra" }, via: "models", overflow: { spendUSD: 3.2, capUSD: 10 } }))
    .toBe(
      'This session uses tier "principal", currently served by the paid overflow model openrouter/openai/astra ($3.20 of $10 spent today). ' +
        "Mention the cost if the user asks for long or repeated work.",
    )
})

// ---- tier semantics: the fallback list ----

test("TS: a fallback entry not in the registry is dropped on its own; the next one is kept and the dropped one named", () => {
  const tiers = tiersOf({ senior: { models: ["openai/sol"], fallback: ["claude-agent/gone#medium", "basalt/q"] } })
  const out = validateTiers(tiers, registry("openai/sol", "basalt/q"))
  expect(out.errors).toEqual(['tier "senior": fallback "claude-agent/gone#medium" is not in the model registry; fallback skipped'])
  expect(out.tiers.senior!.fallback.map((f) => f.model.providerID)).toEqual(["basalt"])
  expect(out.tiers.senior!.dropped).toEqual([{ providerID: "claude-agent", id: "gone", variant: "medium" }])
})

test("TS: a tier with requireLocal false and no local model survives the registry check", () => {
  const tiers = tiersOf({ architect: { models: ["claude-agent/fable#medium", "openai/gone#high"], requireLocal: false } })
  const out = validateTiers(tiers, registry("claude-agent/fable"))
  expect(out.errors).toEqual(['tier "architect": "openai/gone#high" is not in the model registry; entry skipped'])
  expect(out.tiers.architect).toMatchObject({ requireLocal: false, fallback: [], dropped: [{ providerID: "openai", id: "gone", variant: "high" }] })
  expect(out.tiers.architect!.models.map((e) => e.model.id)).toEqual(["fable"])
})

test("TS: providersIn includes every provider of the fallback list", () => {
  const tiers = tiersOf({ senior: { models: ["openai/sol"], fallback: ["claude-agent/sonnet", "basalt/q", "corridor/q"] } })
  expect([...providersIn(tiers)]).toEqual(["openai", "claude-agent", "basalt", "corridor"])
})

test("TS: contextEntry on a cloud fallback says `the fallback`, not `the local fallback`", () => {
  expect(contextEntry({ tier: "senior", model: { providerID: "claude-agent", id: "sonnet", variant: "medium" }, via: "fallback", fallbackWhy: "openai exhausted" }))
    .toBe(
      'This session uses tier "senior", currently served by the fallback claude-agent/sonnet#medium because openai exhausted. ' +
        "Answers may be weaker than usual for this tier; say so when it matters.",
    )
})

// ---- the orchestrator's delegation and pacing protocol ----

test("contextEntry: an orchestrator session carries the delegation and pacing protocol", () => {
  const text = contextEntry({ tier: "orchestrator", model: { providerID: "claude-agent", id: "opus", variant: "high" }, via: "models", agent: "orchestrator" })
  expect(text).toContain("Delegation protocol")
  expect(text).toContain("you do not implement, research or verify work yourself")
  expect(text).toContain("tier/* agent")
  expect(text).toContain("immediately dispatch its follow-up")
  expect(text).toContain("or whenever you need to know whether capacity is free")
  expect(text).toContain("CONSERVE never means stop")
  expect(text).toContain("local lanes keep running")
  expect(text).toContain("only optional cloud-bound work is deferred")
  expect(text).not.toContain("defer optional work even when capacity is free")
  expect(text).toContain("requires. Pacing protocol")
  expect(text).toContain("stop and report")
  expect(text).toContain("router_status")
  expect(text).toContain("PACE")
  expect(text).toContain("You make no budget calculations yourself.")
  // The orchestrator's cloud signal is the total slot count; it never reasons about providers.
  expect(text).toContain("total cloud slots the PACE block states")
  expect(text).toContain("you do not choose or reason about providers")
  // Near the off-hours it winds down and hands the rest over instead of starting it.
  expect(text).toContain("When `router_status` says off-hours are near or have begun, dispatch only short tasks")
  expect(text).toContain("list what is left")
})

test("contextEntry: other sessions carry no delegation or pacing protocol", () => {
  const facts = { tier: "mid", model: { providerID: "basalt", id: "q", variant: "low" }, via: "models" } as const
  expect(contextEntry(facts)).not.toContain("router_status")
  expect(contextEntry(facts)).not.toContain("Delegation protocol")
  expect(contextEntry({ ...facts, agent: "build" })).not.toContain("router_status")
  expect(contextEntry({ ...facts, agent: "build" })).not.toContain("Delegation protocol")
})
