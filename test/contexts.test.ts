import { expect, test } from "bun:test"
import {
  committedByProvider,
  contextTokensFromStep,
  holdingSessions,
  pruneContexts,
  recordStepEvent,
  sharedContexts,
  type ContextSizes,
} from "../src/contexts.ts"
import type { SessionRecord, SessionRow } from "../src/sessions.ts"
import { TIER_PROVIDER } from "../src/types.ts"

const NOW = 1_000_000_000
const HOLD_MS = 45_000

const TOKENS = { input: 100, output: 50, reasoning: 30, cache: { read: 1_000, write: 200 } }
// 100 + 1_000 + 200 + 50 + 30
const TOKENS_SUM = 1_380

const stepEvent = (sessionID: unknown, tokens: unknown = TOKENS) => ({
  type: "session.step.ended",
  data: { sessionID, tokens },
})

const row = (id: string, providerID: string, over: Partial<SessionRow> = {}): SessionRow => ({
  id,
  providerID,
  updated: NOW - 1_000,
  ...over,
})

const rec = (...rows: SessionRow[]): SessionRecord => new Map(rows.map((r) => [r.id, r]))

// ---- contextTokensFromStep ----

test("contextTokensFromStep: sums input, cache.read, cache.write, output and reasoning", () => {
  expect(contextTokensFromStep({ tokens: TOKENS })).toBe(TOKENS_SUM)
  expect(contextTokensFromStep({ tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } })).toBe(0)
})

test("contextTokensFromStep: undefined unless every field it uses is a finite number >= 0", () => {
  expect(contextTokensFromStep({ tokens: { ...TOKENS, input: -1 } })).toBeUndefined()
  expect(contextTokensFromStep({ tokens: { ...TOKENS, output: "50" } })).toBeUndefined()
  expect(contextTokensFromStep({ tokens: { ...TOKENS, reasoning: Number.NaN } })).toBeUndefined()
  expect(contextTokensFromStep({ tokens: { ...TOKENS, cache: { read: Number.POSITIVE_INFINITY, write: 200 } } })).toBeUndefined()
  expect(contextTokensFromStep({ tokens: { input: 100, output: 50, reasoning: 30 } })).toBeUndefined() // no cache
  expect(contextTokensFromStep({ tokens: { ...TOKENS, cache: { read: 1_000 } } })).toBeUndefined() // no cache.write
  expect(contextTokensFromStep({})).toBeUndefined()
  expect(contextTokensFromStep(null)).toBeUndefined()
  expect(contextTokensFromStep(42)).toBeUndefined()
  expect(contextTokensFromStep("tokens")).toBeUndefined()
})

// ---- recordStepEvent ----

test("recordStepEvent: stores the step size and returns true for a well-formed event", () => {
  const contexts: ContextSizes = new Map()
  expect(recordStepEvent(contexts, stepEvent("s1"), NOW)).toBe(true)
  expect(contexts.get("s1")).toEqual({ tokens: TOKENS_SUM, at: NOW })
})

test("recordStepEvent: returns false and stores nothing when sessionID is missing or not a non-empty string", () => {
  const contexts: ContextSizes = new Map()
  expect(recordStepEvent(contexts, { type: "session.step.ended", data: { tokens: TOKENS } }, NOW)).toBe(false)
  expect(recordStepEvent(contexts, stepEvent(""), NOW)).toBe(false)
  expect(recordStepEvent(contexts, stepEvent(7), NOW)).toBe(false)
  expect(contexts.size).toBe(0)
})

test("recordStepEvent: returns false and stores nothing for negative or string token fields", () => {
  const contexts: ContextSizes = new Map()
  expect(recordStepEvent(contexts, stepEvent("s1", { ...TOKENS, input: -1 }), NOW)).toBe(false)
  expect(recordStepEvent(contexts, stepEvent("s1", { ...TOKENS, output: "50" }), NOW)).toBe(false)
  expect(recordStepEvent(contexts, stepEvent("s1", { ...TOKENS, cache: { read: 1_000, write: -5 } }), NOW)).toBe(false)
  expect(contexts.size).toBe(0)
})

test("recordStepEvent: never throws on malformed events", () => {
  const contexts: ContextSizes = new Map()
  for (const event of [null, undefined, 42, "session.step.ended", {}, { data: null }, { data: {} }, { data: { sessionID: "s1" } }]) {
    expect(recordStepEvent(contexts, event, NOW)).toBe(false)
  }
  expect(contexts.size).toBe(0)
})

const ZERO_TOKENS = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

test("recordStepEvent: an all-zero event preserves a previous good size and returns false", () => {
  const contexts: ContextSizes = new Map()
  expect(recordStepEvent(contexts, stepEvent("s1"), NOW - 1_000)).toBe(true)
  expect(recordStepEvent(contexts, stepEvent("s1", ZERO_TOKENS), NOW)).toBe(false)
  expect(contexts.get("s1")).toEqual({ tokens: TOKENS_SUM, at: NOW - 1_000 })
})

test("recordStepEvent: an all-zero event with no previous entry stores nothing", () => {
  const contexts: ContextSizes = new Map()
  expect(recordStepEvent(contexts, stepEvent("s1", ZERO_TOKENS), NOW)).toBe(false)
  expect(contexts.size).toBe(0)
})

test("recordStepEvent: a smaller positive step overwrites, and individual zero fields are fine", () => {
  const contexts: ContextSizes = new Map()
  expect(recordStepEvent(contexts, stepEvent("s1"), NOW - 1_000)).toBe(true)
  // One field (output) zero, the rest positive: still a real size.
  const smaller = { input: 10, output: 0, reasoning: 0, cache: { read: 20, write: 0 } }
  expect(recordStepEvent(contexts, stepEvent("s1", smaller), NOW)).toBe(true)
  expect(contexts.get("s1")).toEqual({ tokens: 30, at: NOW })
})

test("recordStepEvent: a later, smaller step overwrites the earlier one (compaction)", () => {
  const contexts: ContextSizes = new Map()
  expect(recordStepEvent(contexts, stepEvent("s1", { input: 900, output: 100, reasoning: 0, cache: { read: 10_000, write: 0 } }), NOW - 1_000)).toBe(true)
  const small = { input: 10, output: 5, reasoning: 0, cache: { read: 20, write: 0 } }
  expect(recordStepEvent(contexts, stepEvent("s1", small), NOW)).toBe(true)
  expect(contexts.get("s1")).toEqual({ tokens: 35, at: NOW })
  expect(contexts.size).toBe(1)
})

// ---- holdingSessions ----

test("holdingSessions: a running child marks its parent and grandparent as holders", () => {
  const record = rec(
    row("grandparent", "basalt", { idle: NOW - 100_000 }),
    row("parent", "basalt", { parentID: "grandparent", idle: NOW - 100_000 }),
    row("child", "corridor-inference", { parentID: "parent", busy: NOW - 500 }),
  )
  const holders = holdingSessions(record, new Map([["child", "corridor-inference"]]), NOW, HOLD_MS)
  expect([...holders].sort()).toEqual(["child", "grandparent", "parent"])
})

test("holdingSessions: an ancestor discovered from a running child holds even without its own row", () => {
  const record = rec(row("child", "basalt", { parentID: "ghost", busy: NOW - 500 }))
  const holders = holdingSessions(record, new Map([["child", "basalt"]]), NOW, HOLD_MS)
  expect([...holders].sort()).toEqual(["child", "ghost"])
})

test("holdingSessions: a finished subagent is not a holder even within holdMs", () => {
  const record = rec(
    row("parent", "basalt", { idle: NOW - 100_000 }),
    row("subagent", "basalt", { parentID: "parent", idle: NOW - 1_000 }), // recently finished, but a subagent
  )
  expect(holdingSessions(record, new Map(), NOW, HOLD_MS).has("subagent")).toBe(false)
})

test("holdingSessions: a primary holds only while now - idle < holdMs, and never when holdMs is 0", () => {
  const within = rec(row("primary", "basalt", { idle: NOW - HOLD_MS + 1 }))
  expect(holdingSessions(within, new Map(), NOW, HOLD_MS).has("primary")).toBe(true)
  const atBoundary = rec(row("primary", "basalt", { idle: NOW - HOLD_MS }))
  expect(holdingSessions(atBoundary, new Map(), NOW, HOLD_MS).has("primary")).toBe(false)
  const pastBoundary = rec(row("primary", "basalt", { idle: NOW - HOLD_MS - 1 }))
  expect(holdingSessions(pastBoundary, new Map(), NOW, HOLD_MS).has("primary")).toBe(false)
  const recent = rec(row("primary", "basalt", { idle: NOW - 1_000 }))
  expect(holdingSessions(recent, new Map(), NOW, 0).has("primary")).toBe(false)
  const noIdle = rec(row("primary", "basalt")) // idle undefined: rule 3 does not apply
  expect(holdingSessions(noIdle, new Map(), NOW, HOLD_MS).has("primary")).toBe(false)
})

test("holdingSessions: a parentID cycle terminates", () => {
  const record = rec(
    row("a", "basalt", { parentID: "b" }),
    row("b", "basalt", { parentID: "a" }),
  )
  expect([...holdingSessions(record, new Map([["a", "basalt"]]), NOW, HOLD_MS)].sort()).toEqual(["a", "b"])
  const selfCycle = rec(row("s", "basalt", { parentID: "s" }))
  expect([...holdingSessions(selfCycle, new Map([["s", "basalt"]]), NOW, HOLD_MS)]).toEqual(["s"])
})

test("holdingSessions: with no record only running sessions hold", () => {
  const holders = holdingSessions(undefined, new Map([["child", "basalt"]]), NOW, HOLD_MS)
  expect([...holders]).toEqual(["child"])
})

// ---- committedByProvider ----

test("committedByProvider: sums two holders on one provider, keeps a running child on another separate, ignores holders with no recorded size", () => {
  const record = rec(
    row("parent", "basalt"),
    row("other", "basalt"),
    row("child", "basalt", { parentID: "parent" }), // row says basalt, but it is running on corridor-inference
    row("nosize", "basalt"),
  )
  const contexts: ContextSizes = new Map([
    ["parent", { tokens: 450_000, at: NOW }],
    ["other", { tokens: 100_000, at: NOW }],
    ["child", { tokens: 200_000, at: NOW }],
    // "nosize" has no entry
  ])
  const committed = committedByProvider(record, new Map([["child", "corridor-inference"]]), new Set(["parent", "other", "child", "nosize"]), contexts)
  expect(committed.get("basalt")).toBe(550_000)
  expect(committed.get("corridor-inference")).toBe(200_000)
  expect(committed.size).toBe(2)
})

test("committedByProvider: a holder whose only provider is the tier placeholder contributes nothing", () => {
  const record = rec(row("s1", TIER_PROVIDER))
  const contexts: ContextSizes = new Map([["s1", { tokens: 10_000, at: NOW }]])
  expect(committedByProvider(record, new Map(), new Set(["s1"]), contexts).size).toBe(0)
})

test("committedByProvider: with no record only running providers are known", () => {
  const contexts: ContextSizes = new Map([
    ["running", { tokens: 5_000, at: NOW }],
    ["unknown", { tokens: 9_000, at: NOW }],
  ])
  const committed = committedByProvider(undefined, new Map([["running", "basalt"]]), new Set(["running", "unknown"]), contexts)
  expect([...committed]).toEqual([["basalt", 5_000]])
})

// ---- pruneContexts ----

test("pruneContexts: drops an old non-holder, keeps an old holder and a recent non-holder", () => {
  const contexts: ContextSizes = new Map([
    ["old-non-holder", { tokens: 1, at: NOW - 60_001 }],
    ["old-holder", { tokens: 2, at: NOW - 60_001 }],
    ["recent-non-holder", { tokens: 3, at: NOW - 1_000 }],
    ["at-boundary", { tokens: 4, at: NOW - 60_000 }], // exactly maxIdleMs old: not older than it
  ])
  pruneContexts(contexts, new Set(["old-holder"]), NOW, 60_000)
  expect([...contexts.keys()].sort()).toEqual(["at-boundary", "old-holder", "recent-non-holder"])
})

// ---- sharedContexts ----

test("sharedContexts: one map for the whole process", () => {
  expect(sharedContexts()).toBe(sharedContexts())
  expect(sharedContexts()).toBeInstanceOf(Map)
})
