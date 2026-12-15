import { expect, test } from "bun:test"
import { formatModel, isCloud, sameModel } from "../src/types.ts"

test("only claude-agent, openai and openrouter are cloud", () => {
  expect(isCloud("claude-agent")).toBe(true)
  expect(isCloud("openai")).toBe(true)
  expect(isCloud("openrouter")).toBe(true)
  expect(isCloud("basalt")).toBe(false)
  expect(isCloud("corridor-inference")).toBe(false)
  expect(isCloud("lmstudio")).toBe(false)
})

test("sameModel compares provider, id and variant", () => {
  const a = { providerID: "openai", id: "x", variant: "high" }
  expect(sameModel(a, { ...a })).toBe(true)
  expect(sameModel(a, { ...a, variant: "medium" })).toBe(false)
  expect(sameModel(a, { providerID: "openai", id: "x" })).toBe(false)
  expect(sameModel(a, { ...a, providerID: "openrouter" })).toBe(false)
  expect(sameModel({ providerID: "basalt", id: "q" }, { providerID: "basalt", id: "q" })).toBe(true)
})

test("formatModel writes provider/id with an optional #variant", () => {
  expect(formatModel({ providerID: "openrouter", id: "openai/gpt-6.3-astra", variant: "high" })).toBe("openrouter/openai/gpt-6.3-astra#high")
  expect(formatModel({ providerID: "basalt", id: "q" })).toBe("basalt/q")
})
