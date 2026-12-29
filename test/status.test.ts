import { expect, test } from "bun:test"
import { parseOptions } from "../src/options.ts"
import { formatStatus, withPacing } from "../src/status.ts"
import type { ProviderState, Snapshot } from "../src/types.ts"

const AT = Date.parse("2026-12-15T12:00:00Z")
const HOUR = 3_600_000

// The Task 2 tiers (test/policy.test.ts), in one options object.
const { options, errors: parseErrors } = parseOptions({
  tiers: {
    mid: { models: ["basalt/q#xhigh", "corridor-inference/q", { model: "claude-agent/sonnet#medium", ceiling: 70 }] },
    senior: { models: [{ model: "openai/sol#medium", ceiling: 90 }, { model: "claude-agent/opus#high", ceiling: 90 }], fallback: "basalt/q#xhigh" },
    principal: {
      models: ["openai/astra#high", "claude-agent/opus#high", { model: "openrouter/openai/astra", overflow: true }],
      fallback: { model: "basalt/q#xhigh", onlyWhenCloudOff: true },
    },
    architect: {
      models: ["claude-agent/claude-fable-5-2#medium", "openai/astra#high"],
      fallback: { model: "basalt/q#xhigh", onlyWhenCloudOff: true },
    },
  },
})

const p = (kind: "local" | "cloud", state: ProviderState["state"], extra: Partial<ProviderState> = {}): ProviderState => ({
  kind, state, hasLogin: true, running: 0, detail: "", ...extra,
})

// openai exhausted with a known reset, claude full, openrouter at the daily cap, basalt running 2.
const snap: Snapshot = {
  at: AT,
  cloud: true,
  providers: {
    basalt: p("local", "ok", { running: 2, detail: "alive" }),
    "corridor-inference": p("local", "ok", { detail: "alive" }),
    "claude-agent": p("cloud", "exhausted", { usedPct: 100, resetsAt: AT + 3 * HOUR, detail: "claude 100% used" }),
    openai: p("cloud", "exhausted", { usedPct: 100, resetsAt: AT + 2 * HOUR, detail: "openai plan limit reached" }),
    openrouter: p("cloud", "ok", { usedPct: 0, spendTodayUSD: 10, detail: "openrouter $10.00 spent today" }),
  },
}

test("the Task 2 tiers parse without errors", () => {
  expect(parseErrors).toEqual([])
})

test("one line per provider, with state, use, reset, running sessions and spend", () => {
  const out = formatStatus(snap, options, [], 0)
  expect(out).toMatch(/^openai\s+exhausted/m)
  expect(out).toMatch(/^basalt\s+ok.*running 2/m)
  expect(out).toMatch(/^openai\s+exhausted\s+100%\s+resets \S+/m)
  expect(out).toMatch(/^openrouter\s+ok.*spend \$10\.00 of \$10 today/m)
})

test("a blank line, then one line per tier: the model chosen now and why, or unavailable", () => {
  const out = formatStatus(snap, options, [], 0)
  expect(out).toMatch(/^senior → basalt\/q#xhigh \(fallback: /m)
  expect(out).toMatch(/^principal: unavailable/m)
  expect(out).toMatch(/^mid → corridor-inference\/q \(/m)
  const [providers, tiers] = out.split("\n\n")
  expect(providers.split("\n")).toHaveLength(6) // the cloud line, then 5 providers
  expect(tiers.split("\n")).toEqual([
    expect.stringMatching(/^mid /),
    expect.stringMatching(/^senior /),
    expect.stringMatching(/^principal: /),
    expect.stringMatching(/^architect: /),
  ])
})

test("no warnings section without errors", () => {
  expect(formatStatus(snap, options, [], 0)).not.toContain("warnings:")
})

test("options errors are listed last under warnings:", () => {
  expect(formatStatus(snap, options, ["x"], 0).endsWith("warnings:\n  x")).toBe(true)
})

test("a refused tier keeps its reasons without repeating the tier name", () => {
  const line = formatStatus(snap, options, [], 0).split("\n").find((l) => l.startsWith("principal:"))!
  expect(line).toMatch(/^principal: unavailable \(.*openai exhausted.*\)$/)
  expect(line).not.toContain("principal unavailable")
})

test("the first line says whether cloud is on (F5)", () => {
  expect(formatStatus(snap, options, [], 0).split("\n")[0]).toBe("cloud: on")
})

test("with cloud off the first line says so and the local providers follow (F5)", () => {
  const local: Snapshot = { at: AT, cloud: false, providers: { basalt: snap.providers.basalt!, "corridor-inference": snap.providers["corridor-inference"]! } }
  const lines = formatStatus(local, options, [], 0).split("\n")
  expect(lines[0]).toBe("cloud: off")
  expect(lines[1]).toMatch(/^basalt\s+ok/)
})

// ---- final review A4 ----

test("A4: after the tiers, a line `managed sessions: N`; warnings still come last", () => {
  const out = formatStatus(snap, options, ["x"], 3)
  const [, tiers, managed] = out.split("\n\n")
  expect(tiers!.split("\n")).toHaveLength(4)
  expect(managed).toBe("managed sessions: 3")
  expect(out.endsWith("managed sessions: 3\n\nwarnings:\n  x")).toBe(true)
})

test("slots: a provider with slots shows running N/M, one without shows running N", () => {
  const { options: o } = parseOptions({ slots: { basalt: 3 }, tiers: {} })
  const out = formatStatus(snap, o, [], 0)
  expect(out).toMatch(/^basalt\s+ok\s+running 2\/3$/m)
  expect(out).toMatch(/^corridor-inference\s+ok\s+running 0$/m)
})

test("host status: the running count names its source — (host) when the host reported, (sessions) when it fell back", () => {
  const { options: o } = parseOptions({ slots: { basalt: 3, "corridor-inference": 1 }, tiers: {} })
  const s: Snapshot = {
    at: AT,
    cloud: false,
    providers: {
      basalt: p("local", "ok", { running: 1, hostBusy: 1, source: "host" }),
      "corridor-inference": p("local", "ok", { running: 1, source: "sessions" }),
    },
  }
  const out = formatStatus(s, o, [], 0)
  expect(out).toMatch(/^basalt\s+ok\s+running 1\/3 \(host\)$/m)
  expect(out).toMatch(/^corridor-inference\s+ok\s+running 1\/1 \(sessions\)$/m)
})

// ---- slots: "auto" (live KV) ----

test("auto: with the host's KV reading the line shows the live slot count and the KV occupancy", () => {
  const { options: o } = parseOptions({ slots: { basalt: "auto" }, tiers: {} })
  const s: Snapshot = {
    at: AT,
    cloud: false,
    providers: { basalt: p("local", "ok", { running: 1, kvUsed: 506347, kvBudget: 1048576, kvSlots: 6 }) },
  }
  expect(formatStatus(s, o, [], 0)).toMatch(/^basalt\s+ok\s+running 1\/6 \(host, KV 506k\/1M\)$/m)
})

test("auto: held context shows as `KV <used> + <held> held/<budget>`; absent or <= used keeps today's form", () => {
  const { options: o } = parseOptions({ slots: { basalt: "auto" }, tiers: {} })
  const held = formatStatus(
    { at: AT, cloud: false, providers: { basalt: p("local", "ok", { running: 1, kvUsed: 100_000, kvBudget: 1_048_576, kvSlots: 10, kvCommitted: 450_000 }) } },
    o, [], 0,
  )
  expect(held).toMatch(/^basalt\s+ok\s+running 1\/10 \(host, KV 100k \+ 350k held\/1M\)$/m)
  const absent = formatStatus(
    { at: AT, cloud: false, providers: { basalt: p("local", "ok", { running: 1, kvUsed: 100_000, kvBudget: 1_048_576, kvSlots: 10 }) } },
    o, [], 0,
  )
  expect(absent).toMatch(/^basalt\s+ok\s+running 1\/10 \(host, KV 100k\/1M\)$/m)
  const atOrBelow = formatStatus(
    { at: AT, cloud: false, providers: { basalt: p("local", "ok", { running: 1, kvUsed: 100_000, kvBudget: 1_048_576, kvSlots: 10, kvCommitted: 100_000 }) } },
    o, [], 0,
  )
  expect(atOrBelow).toMatch(/^basalt\s+ok\s+running 1\/10 \(host, KV 100k\/1M\)$/m)
})

test("auto: without a KV reading the line says KV unknown and shows no denominator", () => {
  const { options: o } = parseOptions({ slots: { basalt: "auto" }, tiers: {} })
  const s: Snapshot = { at: AT, cloud: false, providers: { basalt: p("local", "ok", { running: 1 }) } }
  const out = formatStatus(s, o, [], 0)
  expect(out).toContain("running 1 (KV unknown)")
  expect(out).not.toContain("/6")
})

test("numeric slots render unchanged next to an auto provider", () => {
  const { options: o } = parseOptions({ slots: { basalt: "auto", "corridor-inference": 3 }, tiers: {} })
  const s: Snapshot = {
    at: AT,
    cloud: false,
    providers: {
      basalt: p("local", "ok", { running: 1, kvUsed: 506347, kvBudget: 1048576, kvSlots: 6 }),
      "corridor-inference": p("local", "ok", { running: 2 }),
    },
  }
  const out = formatStatus(s, o, [], 0)
  expect(out).toMatch(/^corridor-inference\s+ok\s+running 2\/3$/m)
  expect(out).toMatch(/^basalt\s+ok\s+running 1\/6 \(host, KV 506k\/1M\)$/m)
})

// ---- the PACE block ----

test("withPacing appends the PACE block when cloud is on and a provider is paced", () => {
  const s: Snapshot = {
    at: AT, cloud: true,
    providers: { openai: p("cloud", "ok", { usedPct: 10, windows: [{ name: "weekly", usedPct: 10, resetsAt: AT + 3 * 24 * HOUR, lengthMs: 7 * 24 * HOUR }] }) },
  }
  const status = formatStatus(s, options, [], 0)
  const out = withPacing(status, s, options)
  expect(out.startsWith(status)).toBe(true)
  expect(out).toContain("PACE:")
  expect(out).toContain("openai:")
})

test("withPacing leaves the status untouched when cloud is off", () => {
  const s: Snapshot = { at: AT, cloud: false, providers: {} }
  const status = formatStatus(s, options, [], 0)
  expect(withPacing(status, s, options)).toBe(status)
})

test("attribution: a provider with stream counts shows used against the cap and the host total", () => {
  const { options: o } = parseOptions({ slots: { basalt: 2 }, tiers: {} })
  const s: Snapshot = {
    at: AT,
    cloud: false,
    providers: { basalt: p("local", "ok", { running: 3, used: 2, hostBusy: 3, source: "host", detail: "alive" }) },
  }
  const out = formatStatus(s, o, [], 0)
  expect(out).toMatch(/^basalt\s+ok\s+running 2\/2 \(host 3\)$/m)
})

test("attribution: used without a cap shows used and the host total", () => {
  const { options: o } = parseOptions({ tiers: {} })
  const s: Snapshot = {
    at: AT,
    cloud: false,
    providers: { basalt: p("local", "ok", { running: 3, used: 2, hostBusy: 3, source: "host", detail: "alive" }) },
  }
  const out = formatStatus(s, o, [], 0)
  expect(out).toMatch(/^basalt\s+ok\s+running 2 \(host 3\)$/m)
})

test("attribution: three sessions on the only slot with no request in flight show running 3/1 (host 0)", () => {
  const { options: o } = parseOptions({ slots: { "corridor-inference": 1 }, tiers: {} })
  const s: Snapshot = {
    at: AT,
    cloud: false,
    providers: { "corridor-inference": p("local", "ok", { running: 3, used: 3, hostBusy: 0, source: "host", detail: "alive" }) },
  }
  const out = formatStatus(s, o, [], 0)
  expect(out).toMatch(/^corridor-inference\s+ok\s+running 3\/1 \(host 0\)$/m)
})

test("attribution: without stream counts the existing rendering is unchanged", () => {
  const { options: o } = parseOptions({ slots: { basalt: 2 }, tiers: {} })
  const s: Snapshot = {
    at: AT,
    cloud: false,
    providers: { basalt: p("local", "ok", { running: 2, source: "host", detail: "alive" }) },
  }
  const out = formatStatus(s, o, [], 0)
  expect(out).toMatch(/^basalt\s+ok\s+running 2\/2 \(host\)$/m)
})

test("withPacing ends with the wind-down line near and during the off-hours, cloud on or off", () => {
  const { options: o } = parseOptions({ offHours: "23:00-08:00", tiers: {} })
  const local = (h: number, m = 0): number => new Date(2026, 11, 28, h, m).getTime()
  for (const cloud of [true, false]) {
    const last = (at: number) => withPacing("status", { at, cloud, providers: {} }, o).split("\n").at(-1)!
    expect(last(local(21, 59))).not.toContain("Off-hours")
    expect(last(local(22))).toStartWith("Off-hours start at 23:00")
    expect(last(local(23, 30))).toStartWith("Off-hours since 23:00")
  }
})
