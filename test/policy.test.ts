import { expect, test } from "bun:test"
import { parseModel, parseOptions } from "../src/options.ts"
import { choose, fiveHourBuffer, formatReset, headroom } from "../src/policy.ts"
import { isCloud, type ProviderState, type Snapshot, type Tier } from "../src/types.ts"

const AT = Date.parse("2026-12-15T12:00:00Z")
const HOUR = 3_600_000
const opts = parseOptions({ tiers: {} }).options // dailyCapUSD 10

function tier(name: string, models: unknown[], fallback?: unknown): Tier {
  const { options, errors } = parseOptions({ tiers: { [name]: fallback === undefined ? { models } : { models, fallback } } })
  if (errors.length > 0) throw new Error(errors.join("; "))
  return options.tiers[name]!
}
const snap = (cloud: boolean, providers: Record<string, ProviderState>): Snapshot => ({ at: AT, cloud, providers })
const p = (kind: "local" | "cloud", state: ProviderState["state"], extra: Partial<ProviderState> = {}): ProviderState => ({
  kind, state, hasLogin: true, running: 0, detail: "", ...extra,
})
const m = parseModel

const mid = tier("mid", ["basalt/q#xhigh", "corridor-inference/q", { model: "claude-agent/sonnet#medium", ceiling: 70 }])
const senior = tier("senior", [{ model: "openai/sol#medium", ceiling: 90 }, { model: "claude-agent/opus#high", ceiling: 90 }], "basalt/q#xhigh")
const principal = tier("principal", ["openai/astra#high", "claude-agent/opus#high", { model: "openrouter/openai/astra", overflow: true }], { model: "basalt/q#xhigh", onlyWhenCloudOff: true })
const architect = tier("architect", ["claude-agent/claude-fable-5-2#medium", "openai/astra#high"], { model: "basalt/q#xhigh", onlyWhenCloudOff: true })

function expectRoute(d: ReturnType<typeof choose>, model: string, via: "models" | "fallback" = "models") {
  expect(d.kind).toBe("route")
  if (d.kind !== "route") return d
  expect(d.model).toEqual(m(model))
  expect(d.via).toBe(via)
  return d
}
function expectRefuse(d: ReturnType<typeof choose>): string {
  expect(d.kind).toBe("refuse")
  return d.kind === "refuse" ? d.message : ""
}

test("fiveHourBuffer caps claude-agent at 80 (headroom reserve) and everyone else at 100 (owner 2026-12-21, flipped)", () => {
  const with5h = (pct: number) =>
    p("cloud", "ok", { usedPct: pct, windows: [{ name: "5-hour", usedPct: pct, lengthMs: 5 * 3_600_000, resetsAt: AT + 2 * 3_600_000 }] })
  expect(fiveHourBuffer(with5h(79), AT, "claude-agent")).toBeUndefined() // 79 < 80: still eligible
  expect(fiveHourBuffer(with5h(80), AT, "claude-agent")).toBeDefined() // 80 >= 80: blocked
  expect(fiveHourBuffer(with5h(90), AT, "openrouter")).toBeUndefined() // flipped default: 90 < 100
  expect(fiveHourBuffer(with5h(99), AT, "openai")).toBeUndefined() // 99 < 100: the default target
  expect(fiveHourBuffer(with5h(100), AT, "openai")).toBeDefined() // 100 >= 100: blocked
})

test("mid, both locals ok, basalt running 2, corridor 0 → corridor-inference/q via models", () => {
  const s = snap(true, { basalt: p("local", "ok", { running: 2 }), "corridor-inference": p("local", "ok"), "claude-agent": p("cloud", "ok", { usedPct: 10 }) })
  expectRoute(choose(mid, s, opts), "corridor-inference/q", "models")
})

test("mid, both locals ok, equal running → basalt/q#xhigh (earliest wins the tie)", () => {
  const s = snap(true, { basalt: p("local", "ok", { running: 1 }), "corridor-inference": p("local", "ok", { running: 1 }), "claude-agent": p("cloud", "ok", { usedPct: 10 }) })
  expectRoute(choose(mid, s, opts), "basalt/q#xhigh")
})

test("mid, basalt down, corridor ok → corridor-inference/q", () => {
  const s = snap(true, { basalt: p("local", "down"), "corridor-inference": p("local", "ok", { running: 5 }), "claude-agent": p("cloud", "ok", { usedPct: 10 }) })
  expectRoute(choose(mid, s, opts), "corridor-inference/q")
})

test("mid, both locals down, claude 40% → claude-agent/sonnet#medium", () => {
  const s = snap(true, { basalt: p("local", "down"), "corridor-inference": p("local", "down"), "claude-agent": p("cloud", "ok", { usedPct: 40 }) })
  expectRoute(choose(mid, s, opts), "claude-agent/sonnet#medium")
})

test("mid, both locals down, claude 71% → refuse naming every provider", () => {
  const s = snap(true, { basalt: p("local", "down"), "corridor-inference": p("local", "down"), "claude-agent": p("cloud", "ok", { usedPct: 71 }) })
  const msg = expectRefuse(choose(mid, s, opts))
  expect(msg).toContain("basalt")
  expect(msg).toContain("corridor-inference")
  expect(msg).toContain("claude-agent")
})

test("mid, both locals down, cloud off → refuse starting \"mid unavailable: \"", () => {
  const s = snap(false, { basalt: p("local", "down"), "corridor-inference": p("local", "down") })
  const msg = expectRefuse(choose(mid, s, opts))
  expect(msg.startsWith("mid unavailable: ")).toBe(true)
  expect(msg).toContain("claude-agent cloud off")
  expect(msg).toContain("basalt down")
  expect(msg).toContain("corridor-inference down")
})

test("senior, openai 50%, claude 60% → openai/sol#medium (more headroom: 40 vs 30)", () => {
  const s = snap(true, { openai: p("cloud", "ok", { usedPct: 50 }), "claude-agent": p("cloud", "ok", { usedPct: 60 }), basalt: p("local", "ok") })
  expectRoute(choose(senior, s, opts), "openai/sol#medium")
})

test("senior, openai 91%, claude 20% → claude-agent/opus#high", () => {
  const s = snap(true, { openai: p("cloud", "ok", { usedPct: 91 }), "claude-agent": p("cloud", "ok", { usedPct: 20 }), basalt: p("local", "ok") })
  expectRoute(choose(senior, s, opts), "claude-agent/opus#high")
})

test("senior, openai exhausted, claude unknown → basalt/q#xhigh via fallback", () => {
  const s = snap(true, { openai: p("cloud", "exhausted", { usedPct: 100 }), "claude-agent": p("cloud", "unknown"), basalt: p("local", "ok") })
  const d = expectRoute(choose(senior, s, opts), "basalt/q#xhigh", "fallback")
  expect(d.kind === "route" && d.reason.startsWith("fallback: ")).toBe(true)
  expect(d.kind === "route" && d.reason).toContain("openai exhausted")
})

test("senior, cloud off → basalt/q#xhigh via fallback", () => {
  const s = snap(false, { basalt: p("local", "ok") })
  expectRoute(choose(senior, s, opts), "basalt/q#xhigh", "fallback")
})

test("senior, openai ok but hasLogin false, claude hasLogin false → basalt/q#xhigh via fallback", () => {
  const s = snap(true, { openai: p("cloud", "ok", { usedPct: 0, hasLogin: false }), "claude-agent": p("cloud", "ok", { usedPct: 0, hasLogin: false }), basalt: p("local", "ok") })
  expectRoute(choose(senior, s, opts), "basalt/q#xhigh", "fallback")
})

test("senior, current = claude-agent/opus#high, both clouds ok → stays, reason sticky", () => {
  const s = snap(true, { openai: p("cloud", "ok", { usedPct: 10 }), "claude-agent": p("cloud", "ok", { usedPct: 10 }), basalt: p("local", "ok") })
  const d = expectRoute(choose(senior, s, opts, m("claude-agent/opus#high")), "claude-agent/opus#high")
  expect(d.kind === "route" && d.reason).toBe("sticky")
})

test("senior, current = claude-agent/opus#high, claude 95% → openai/sol#medium", () => {
  const s = snap(true, { openai: p("cloud", "ok", { usedPct: 10 }), "claude-agent": p("cloud", "ok", { usedPct: 95 }), basalt: p("local", "ok") })
  expectRoute(choose(senior, s, opts, m("claude-agent/opus#high")), "openai/sol#medium")
})

test("principal, openai unknown, claude exhausted → openai/astra#high (ceiling 100 admits unknown)", () => {
  const s = snap(true, { openai: p("cloud", "unknown"), "claude-agent": p("cloud", "exhausted"), openrouter: p("cloud", "ok", { spendTodayUSD: 0 }), basalt: p("local", "ok") })
  expectRoute(choose(principal, s, opts), "openai/astra#high")
})

test("principal, openai+claude exhausted, openrouter spend 3 → openrouter/openai/astra", () => {
  const s = snap(true, { openai: p("cloud", "exhausted"), "claude-agent": p("cloud", "exhausted"), openrouter: p("cloud", "ok", { usedPct: 0, spendTodayUSD: 3 }), basalt: p("local", "ok") })
  expectRoute(choose(principal, s, opts), "openrouter/openai/astra")
})

test("principal, openai+claude exhausted, openrouter spend 10 → refuse mentioning the cap", () => {
  const s = snap(true, { openai: p("cloud", "exhausted"), "claude-agent": p("cloud", "exhausted"), openrouter: p("cloud", "ok", { usedPct: 0, spendTodayUSD: 10 }), basalt: p("local", "ok") })
  expect(expectRefuse(choose(principal, s, opts))).toContain("cap")
})

test("principal, all cloud exhausted (cloud on, logins present) → refuse, not fallback, with a reset time", () => {
  const s = snap(true, {
    openai: p("cloud", "exhausted", { usedPct: 100, resetsAt: AT + 2 * HOUR }),
    "claude-agent": p("cloud", "exhausted", { usedPct: 100, resetsAt: AT + 3 * 24 * HOUR }),
    openrouter: p("cloud", "exhausted"),
    basalt: p("local", "ok"),
  })
  const msg = expectRefuse(choose(principal, s, opts))
  expect(msg.startsWith("principal unavailable: ")).toBe(true)
  expect(msg).toMatch(/\d\d:\d\d/)
  expect(msg).toMatch(/claude-agent exhausted until (Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d\d:\d\d/) // not the same local day
})

test("principal, cloud off → basalt/q#xhigh via fallback", () => {
  const s = snap(false, { basalt: p("local", "ok") })
  expectRoute(choose(principal, s, opts), "basalt/q#xhigh", "fallback")
})

test("architect, claude usedPct 9, scoped { fable: 100 }, openai ok → openai/astra#high", () => {
  const providers = { "claude-agent": p("cloud", "ok", { usedPct: 9, scoped: { fable: 100 } }), openai: p("cloud", "ok", { usedPct: 30 }), basalt: p("local", "ok") }
  expectRoute(choose(architect, snap(true, providers), opts), "openai/astra#high")
  // The full per-model cap is named as such when it is a skip reason.
  const msg = expectRefuse(choose(architect, snap(true, { ...providers, openai: p("cloud", "exhausted") }), opts))
  expect(msg).toContain("fable weekly cap 100%")
})

test("architect, claude creditsExhausted, openai ok → openai/astra#high (fable is credit-blocked)", () => {
  const providers = { "claude-agent": p("cloud", "ok", { usedPct: 9, creditsExhausted: true }), openai: p("cloud", "ok", { usedPct: 30 }), basalt: p("local", "ok") }
  expectRoute(choose(architect, snap(true, providers), opts), "openai/astra#high")
  // The credit block is named as such when it is a skip reason.
  const msg = expectRefuse(choose(architect, snap(true, { ...providers, openai: p("cloud", "exhausted") }), opts))
  expect(msg).toContain("usage credits exhausted")
})

test("claude creditsExhausted leaves opus eligible — only the credit-gated model is blocked", () => {
  const s = snap(true, { openai: p("cloud", "exhausted"), "claude-agent": p("cloud", "ok", { usedPct: 9, creditsExhausted: true }) })
  expectRoute(choose(senior, s, opts), "claude-agent/opus#high")
})

test("senior, openai exhausted + claude exhausted, basalt down → refuse naming basalt", () => {
  const s = snap(true, { openai: p("cloud", "exhausted"), "claude-agent": p("cloud", "exhausted"), basalt: p("local", "down") })
  expect(expectRefuse(choose(senior, s, opts))).toContain("basalt")
})

// Review fixes: garbage numbers fail closed (F1); overflow is not sticky (F2).

test("a cloud provider with usedPct NaN (known state) is not eligible", () => {
  const s = snap(true, { openai: p("cloud", "ok", { usedPct: NaN }), "claude-agent": p("cloud", "ok", { usedPct: 20 }), basalt: p("local", "ok") })
  expectRoute(choose(senior, s, opts), "claude-agent/opus#high")
})

test("a matching scoped cap of NaN makes the entry not eligible", () => {
  const s = snap(true, { "claude-agent": p("cloud", "ok", { usedPct: 9, scoped: { fable: NaN } }), openai: p("cloud", "ok", { usedPct: 30 }), basalt: p("local", "ok") })
  expectRoute(choose(architect, s, opts), "openai/astra#high")
})

test("an overflow provider with spendTodayUSD NaN is not eligible", () => {
  const s = snap(true, { openai: p("cloud", "exhausted"), "claude-agent": p("cloud", "exhausted"), openrouter: p("cloud", "ok", { usedPct: 0, spendTodayUSD: NaN }), basalt: p("local", "ok") })
  expect(expectRefuse(choose(principal, s, opts))).toContain("openrouter")
})

test("an overflow provider with unknown spend is not eligible", () => {
  const s = snap(true, { openai: p("cloud", "exhausted"), "claude-agent": p("cloud", "exhausted"), openrouter: p("cloud", "ok", { usedPct: 0 }), basalt: p("local", "ok") })
  expect(expectRefuse(choose(principal, s, opts))).toContain("openrouter spend today unknown")
})

test("principal, current = openrouter/openai/astra, openai ok again, spend under cap → openai/astra#high (overflow is not sticky)", () => {
  const s = snap(true, { openai: p("cloud", "ok", { usedPct: 10 }), "claude-agent": p("cloud", "exhausted"), openrouter: p("cloud", "ok", { usedPct: 0, spendTodayUSD: 3 }), basalt: p("local", "ok") })
  const d = expectRoute(choose(principal, s, opts, m("openrouter/openai/astra")), "openai/astra#high")
  expect(d.kind === "route" && d.reason).not.toBe("sticky")
})

test("formatReset: HH:MM on the same local day, else weekday and HH:MM (exported for the status)", () => {
  const at = new Date(2026, 11, 15, 12, 0).getTime() // local Tue 15 Dec 2026, 12:00
  expect(formatReset(new Date(2026, 11, 15, 14, 5).getTime(), at)).toBe("14:05")
  expect(formatReset(new Date(2026, 11, 16, 9, 30).getTime(), at)).toBe("Wed 09:30")
})

// ---- final review A2: cloud entries dropped by the registry check still count as cloud configured ----

/** The tier as the registry check leaves it when none of its cloud entries is in the registry. */
const droppedAll = (t: Tier): Tier => ({
  ...t,
  models: t.models.filter((e) => !isCloud(e.model.providerID)),
  dropped: t.models.map((e) => e.model).filter((x) => isCloud(x.providerID)),
})

test("A2: principal-style, every cloud entry dropped, cloud on → refuse naming each dropped entry, not the onlyWhenCloudOff fallback", () => {
  const msg = expectRefuse(choose(droppedAll(principal), snap(true, { basalt: p("local", "ok") }), opts))
  expect(msg).toBe(
    "principal unavailable: openai/astra#high not in the model registry, claude-agent/opus#high not in the model registry, " +
      "openrouter/openai/astra not in the model registry, fallback basalt/q#xhigh only when cloud is off" +
      " — remove or correct the entry, or switch cloud off with /router cloud off",
  )
})

test("A2: principal-style, one cloud entry kept without login and one dropped, cloud on → refuse", () => {
  const t: Tier = { ...principal, models: [principal.models[0]!], dropped: [m("claude-agent/opus#high")] }
  const msg = expectRefuse(choose(t, snap(true, { openai: p("cloud", "unknown", { hasLogin: false }), basalt: p("local", "ok") }), opts))
  expect(msg).toContain("claude-agent/opus#high not in the model registry")
  expect(msg).toContain("only when cloud is off")
})

test("A2: principal-style, every cloud entry dropped, cloud off → fallback whose reason names the dropped entries", () => {
  const d = expectRoute(choose(droppedAll(principal), snap(false, { basalt: p("local", "ok") }), opts), "basalt/q#xhigh", "fallback")
  expect(d.kind === "route" && d.reason).toBe(
    "fallback: openai/astra#high not in the model registry, claude-agent/opus#high not in the model registry, openrouter/openai/astra not in the model registry",
  )
})

test("A2: senior-style (plain fallback), every cloud entry dropped → fallback naming them, cloud on and off", () => {
  for (const cloud of [true, false]) {
    const d = expectRoute(choose(droppedAll(senior), snap(cloud, { basalt: p("local", "ok") }), opts), "basalt/q#xhigh", "fallback")
    expect(d.kind === "route" && d.reason).toBe("fallback: openai/sol#medium not in the model registry, claude-agent/opus#high not in the model registry")
  }
})

// ---- final review A5: the overflow routing line shows today's spend against the cap ----

test("A5: an overflow route's reason is `overflow: $<spend today> of $<cap> today`", () => {
  const s = snap(true, { openai: p("cloud", "exhausted"), "claude-agent": p("cloud", "exhausted"), openrouter: p("cloud", "ok", { usedPct: 0, spendTodayUSD: 3 }), basalt: p("local", "ok") })
  const d = expectRoute(choose(principal, s, opts), "openrouter/openai/astra")
  expect(d.kind === "route" && d.reason).toBe("overflow: $3.00 of $10 today")
})

// ---- re-review R2: the dropped-entries refusal says how to resolve it ----

const REMEDY = " — remove or correct the entry, or switch cloud off with /router cloud off"

test("R2: every cloud entry dropped, onlyWhenCloudOff fallback, cloud on → the refusal ends with the remedy", () => {
  const msg = expectRefuse(choose(droppedAll(architect), snap(true, { basalt: p("local", "ok") }), opts))
  expect(msg.endsWith(REMEDY)).toBe(true)
  expect(msg).toBe(
    "architect unavailable: claude-agent/claude-fable-5-2#medium not in the model registry, openai/astra#high not in the model registry, " +
      "fallback basalt/q#xhigh only when cloud is off" + REMEDY,
  )
})

test("R2: other refusals carry no remedy", () => {
  // one cloud entry kept (no login), one dropped
  const kept: Tier = { ...principal, models: [principal.models[0]!], dropped: [m("claude-agent/opus#high")] }
  const a = expectRefuse(choose(kept, snap(true, { openai: p("cloud", "unknown", { hasLogin: false }), basalt: p("local", "ok") }), opts))
  // cloud configured and dry, nothing dropped
  const b = expectRefuse(choose(principal, snap(true, { openai: p("cloud", "exhausted"), "claude-agent": p("cloud", "exhausted"), openrouter: p("cloud", "exhausted"), basalt: p("local", "ok") }), opts))
  // every cloud entry dropped, but the fallback's provider is down
  const c = expectRefuse(choose(droppedAll(principal), snap(true, { basalt: p("local", "down") }), opts))
  // local tier refused
  const d = expectRefuse(choose(mid, snap(false, { basalt: p("local", "down"), "corridor-inference": p("local", "down") }), opts))
  for (const msg of [a, b, c, d]) expect(msg).not.toContain("/router cloud off")
})

// ---- context entry: the decision carries typed facts, not only text ----

test("CE: a sticky route has sticky: true; any other route sticky: false", () => {
  const s = snap(true, { openai: p("cloud", "ok", { usedPct: 10 }), "claude-agent": p("cloud", "ok", { usedPct: 10 }), basalt: p("local", "ok") })
  const sticky = expectRoute(choose(senior, s, opts, m("claude-agent/opus#high")), "claude-agent/opus#high")
  expect(sticky.kind === "route" && sticky.sticky).toBe(true)
  const fresh = expectRoute(choose(senior, s, opts), "openai/sol#medium")
  expect(fresh.kind === "route" && fresh.sticky).toBe(false)
})

test("CE: a fallback route carries fallbackWhy, the reason without its `fallback: ` prefix", () => {
  const s = snap(true, { openai: p("cloud", "exhausted"), "claude-agent": p("cloud", "unknown", { hasLogin: false }), basalt: p("local", "ok") })
  const d = expectRoute(choose(senior, s, opts), "basalt/q#xhigh", "fallback")
  if (d.kind !== "route") return
  expect(d.reason).toBe(`fallback: ${d.fallbackWhy}`)
  expect(d.fallbackWhy).toBe("openai exhausted, claude-agent no login")
  expect(d.sticky).toBe(false)
  expect(d.overflow).toBeUndefined()
})

test("CE: an overflow route carries today's spend and the cap as numbers", () => {
  const s = snap(true, { openai: p("cloud", "exhausted"), "claude-agent": p("cloud", "exhausted"), openrouter: p("cloud", "ok", { usedPct: 0, spendTodayUSD: 3.2 }), basalt: p("local", "ok") })
  const d = expectRoute(choose(principal, s, opts), "openrouter/openai/astra")
  if (d.kind !== "route") return
  expect(d.overflow).toEqual({ spendUSD: 3.2, capUSD: 10 })
  expect(d.fallbackWhy).toBeUndefined()
})

// ---- slots: concurrent-session limits of local providers ----

const slotted = (slots: Record<string, number>) => parseOptions({ slots, tiers: {} }).options
const routed = (d: ReturnType<typeof choose>) => {
  if (d.kind !== "route") throw new Error(`expected a route, got: ${d.message}`)
  return d
}
const S31 = slotted({ basalt: 3, "corridor-inference": 1 })
const junior = tier("junior", ["basalt/q#low", "corridor-inference/q#low", { model: "claude-agent/haiku#medium", ceiling: 70 }])
const locals = (basalt: number, corridor: number, extra: Record<string, ProviderState> = {}) => ({
  basalt: p("local", "ok", { running: basalt }), "corridor-inference": p("local", "ok", { running: corridor }), ...extra,
})

test("slots: 3 basalt + 1 corridor running, claude over its ceiling → junior and mid refuse: all local slots busy", () => {
  const s = snap(true, locals(3, 1, { "claude-agent": p("cloud", "ok", { usedPct: 80 }) }))
  expect(expectRefuse(choose(mid, s, S31))).toBe("mid unavailable: all local slots busy: basalt 3/3, corridor-inference 1/1")
  expect(expectRefuse(choose(junior, s, S31))).toBe("junior unavailable: all local slots busy: basalt 3/3, corridor-inference 1/1")
})

test("slots: the same with cloud off → the same message", () => {
  const s = snap(false, locals(3, 1))
  expect(expectRefuse(choose(mid, s, S31))).toBe("mid unavailable: all local slots busy: basalt 3/3, corridor-inference 1/1")
})

test("slots: every local entry full but the cloud entry eligible → the cloud entry, not a refusal", () => {
  const s = snap(true, locals(3, 1, { "claude-agent": p("cloud", "ok", { usedPct: 10 }) }))
  expectRoute(choose(mid, s, S31), "claude-agent/sonnet#medium")
})

test("slots: a full local entry is skipped, a free one in the same group is used", () => {
  const s = snap(false, locals(3, 0))
  expectRoute(choose(mid, s, S31), "corridor-inference/q")
  expectRoute(choose(mid, snap(false, locals(2, 1)), S31), "basalt/q#xhigh")
})

test("slots: fewest running wins, so both hosts stay busy: corridor 0/1 beats basalt 1/3", () => {
  const d = expectRoute(choose(mid, snap(false, locals(1, 0)), S31), "corridor-inference/q")
  expect(routed(d).reason).toBe("corridor-inference 0/1 running")
})

test("slots: equal running → the earliest entry, slots play no part in ranking", () => {
  // 1 running each → tie → earliest (basalt listed first); free-slot counts are irrelevant
  expectRoute(choose(mid, snap(false, locals(1, 1)), S31), "basalt/q#xhigh")
  // 0 running each → earliest again
  expectRoute(choose(mid, snap(false, locals(0, 0)), S31), "basalt/q#xhigh")
  // basalt 2/3 still has a free slot, but corridor is emptier — running decides, not free slots
  expectRoute(choose(mid, snap(false, locals(2, 0)), S31), "corridor-inference/q")
  // equal caps and equal running → the earliest entry decides
  const equal = slotted({ basalt: 1, "corridor-inference": 1 })
  const cfirst = tier("cfirst", ["corridor-inference/q", "basalt/q#xhigh"])
  expectRoute(choose(cfirst, snap(false, locals(0, 0)), equal), "corridor-inference/q")
})

test("slots: an unlimited provider is balanced by running count, not automatically first", () => {
  const o = slotted({ basalt: 3 })
  // an idle basalt beats a corridor already serving 7
  expectRoute(choose(mid, snap(false, locals(0, 7)), o), "basalt/q#xhigh")
  // a full basalt is skipped, the unlimited corridor serves
  expectRoute(choose(mid, snap(false, locals(3, 0)), o), "corridor-inference/q")
  // equal running → the earliest entry, unlimited or not
  expectRoute(choose(mid, snap(false, locals(1, 1)), o), "basalt/q#xhigh")
})

test("slots: balance ranks by the merged running count: a held slot does not skew it", () => {
  // basalt shows 1 running (this session holds it) vs corridor 0 → the emptier host serves
  expectRoute(choose(mid, snap(false, locals(1, 0)), S31, undefined, "basalt"), "corridor-inference/q")
})

test("slots: a sticky session on a full host stays (it holds one of the slots)", () => {
  const s = snap(false, locals(3, 0))
  const d = expectRoute(choose(mid, s, S31, m("basalt/q#xhigh"), "basalt"), "basalt/q#xhigh")
  expect(routed(d).sticky).toBe(true)
})

test("slots: a session never needs a second slot where it runs: the holder stays at 1/1 and at 2/1", () => {
  const plain = tier("plain", ["corridor-inference/q"])
  expectRoute(choose(plain, snap(false, locals(0, 1)), S31, m("corridor-inference/q"), "corridor-inference"), "corridor-inference/q")
  expectRoute(choose(plain, snap(false, locals(0, 2)), S31, m("corridor-inference/q"), "corridor-inference"), "corridor-inference/q")
})

test("slots: a current model on a full host that the session does not hold a slot on is not sticky", () => {
  // the session went idle (no longer counted); three others fill basalt
  const d = expectRoute(choose(mid, snap(false, locals(3, 0)), S31, m("basalt/q#xhigh")), "corridor-inference/q")
  expect(routed(d).sticky).toBe(false)
  expect(expectRefuse(choose(mid, snap(false, locals(3, 1)), S31, m("basalt/q#xhigh")))).toBe(
    "mid unavailable: all local slots busy: basalt 3/3, corridor-inference 1/1",
  )
})

test("slots: a held slot frees a place only on the provider that holds it", () => {
  // all full; the session holds corridor's slot → corridor; holds one of basalt's → basalt
  expectRoute(choose(mid, snap(false, locals(3, 1)), S31, undefined, "corridor-inference"), "corridor-inference/q")
  expectRoute(choose(mid, snap(false, locals(3, 1)), S31, undefined, "basalt"), "basalt/q#xhigh")
  // a slot held on a provider outside the group frees nothing here
  expectRefuse(choose(mid, snap(false, locals(3, 1)), S31, undefined, "live-orchestrator"))
})

test("slots: two unlimited entries in a group keep fewest running", () => {
  const o = slotted({ other: 1 })
  expectRoute(choose(mid, snap(false, locals(2, 1)), o), "corridor-inference/q")
  expectRoute(choose(mid, snap(false, locals(1, 1)), o), "basalt/q#xhigh")
})

test("slots: a full fallback → the tier refuses naming the full host", () => {
  const s = snap(true, {
    openai: p("cloud", "exhausted", { usedPct: 100 }), "claude-agent": p("cloud", "ok", { usedPct: 95 }), basalt: p("local", "ok", { running: 3 }),
  })
  expect(expectRefuse(choose(senior, s, S31))).toBe("senior unavailable: all local slots busy: basalt 3/3")
})

test("slots: a fallback the session holds a slot on is still used", () => {
  const s = snap(false, { basalt: p("local", "ok", { running: 3 }) })
  expectRoute(choose(senior, s, S31, undefined, "basalt"), "basalt/q#xhigh", "fallback")
})

test("slots: full local entries named in the fallback reason when the fallback has a free slot", () => {
  const t = tier("t", ["corridor-inference/q"], "basalt/q#xhigh")
  const d = expectRoute(choose(t, snap(false, locals(0, 1)), S31), "basalt/q#xhigh", "fallback")
  expect(routed(d).reason).toBe("fallback: corridor-inference 1/1 slots busy")
})

test("slots: mixed causes list the slot reason with the others", () => {
  const s = snap(false, { basalt: p("local", "down"), "corridor-inference": p("local", "ok", { running: 1 }) })
  expect(expectRefuse(choose(mid, s, S31))).toBe(
    "mid unavailable: basalt down, corridor-inference 1/1 slots busy, claude-agent cloud off",
  )
})

test("host status: a host-reported full cap names the host source in the skip cause", () => {
  const s = snap(false, { basalt: p("local", "down"), "corridor-inference": p("local", "ok", { running: 1, hostBusy: 1, source: "host" }) })
  expect(expectRefuse(choose(mid, s, S31))).toContain("corridor-inference 1/1 slots busy (host)")
})

test("slots: no slots anywhere → fewest running as before, and the plain running note", () => {
  const d = expectRoute(choose(mid, snap(false, locals(2, 1)), opts), "corridor-inference/q")
  expect(routed(d).reason).toBe("corridor-inference 1 running")
})

// ---- slots: "auto" — admission by the live KV occupancy, new sessions only ----

const AUTO = parseOptions({ slots: { basalt: "auto" }, tiers: {} }).options
const AUTO_MIXED = parseOptions({ slots: { basalt: "auto", "corridor-inference": 1 }, tiers: {} }).options
const autoTier = tier("autoTier", ["basalt/q#xhigh"])
/** A basalt host as the `/slots` poll sees it: a 1M-token KV budget and six server slots. */
const kvBasalt = (extra: Partial<ProviderState> = {}): ProviderState =>
  p("local", "ok", { kvUsed: 0, kvBudget: 1_048_576, kvSlots: 6, ...extra })

test("auto: admits a new session at exactly budget − reserve KV (943718 = 1048576 − 104858)", () => {
  const s = snap(false, { basalt: kvBasalt({ kvUsed: 943_718 }) })
  const d = expectRoute(choose(autoTier, s, AUTO), "basalt/q#xhigh")
  expect(routed(d).reason).toBe("basalt 0/6 running, KV 944k/1M")
})

test("auto: refuses over the KV budget, named 950k/1M KV", () => {
  const s = snap(false, { basalt: kvBasalt({ kvUsed: 950_000 }) })
  expect(expectRefuse(choose(autoTier, s, AUTO))).toBe("autoTier unavailable: all local slots busy: basalt 950k/1M KV")
})

test("auto: the over-budget cause names used, reserve and budget", () => {
  const t = tier("autoMix", ["basalt/q#xhigh", "corridor-inference/q"])
  const s = snap(false, { basalt: kvBasalt({ kvUsed: 950_000 }), "corridor-inference": p("local", "down") })
  expect(expectRefuse(choose(t, s, AUTO))).toBe(
    "autoMix unavailable: basalt KV 950k + 105k reserve over 1M, corridor-inference down",
  )
})

test("auto: the live slot count is a hard ceiling — 6 in-flight requests refuse even with KV to spare", () => {
  const s = snap(false, { basalt: kvBasalt({ kvUsed: 1_000, hostBusy: 6 }) })
  expect(expectRefuse(choose(autoTier, s, AUTO))).toBe("autoTier unavailable: all local slots busy: basalt 6/6")
})

test("auto: reserved sessions at the slot count do not block — the ceiling counts in-flight requests", () => {
  const s = snap(false, { basalt: kvBasalt({ kvUsed: 500_000, running: 6, hostBusy: 0 }) })
  const d = expectRoute(choose(autoTier, s, AUTO), "basalt/q#xhigh")
  expect(routed(d).reason).toBe("basalt 6/6 running, KV 500k/1M")
})

test("auto: refuses KV unknown when the host reports no KV — fail closed, and not as busy slots", () => {
  const s = snap(false, { basalt: p("local", "ok", { kvBudget: 1_048_576, kvSlots: 6 }) })
  expect(expectRefuse(choose(autoTier, s, AUTO))).toBe("autoTier unavailable: basalt KV unknown")
})

test("auto: a held session routes despite over-budget KV — auto gates new sessions only", () => {
  const s = snap(false, { basalt: kvBasalt({ kvUsed: 1_000_000 }) })
  const d = expectRoute(choose(autoTier, s, AUTO, undefined, "basalt"), "basalt/q#xhigh")
  expect(routed(d).reason).toBe("basalt 0/6 running, KV 1M/1M")
  const sticky = expectRoute(choose(autoTier, s, AUTO, m("basalt/q#xhigh"), "basalt"), "basalt/q#xhigh")
  expect(routed(sticky).sticky).toBe(true)
})

test("auto: a held session on a provider with no KV data routes with the plain note — never NaN", () => {
  const s = snap(false, { basalt: p("local", "ok", { running: 2 }) })
  const d = expectRoute(choose(autoTier, s, AUTO, undefined, "basalt"), "basalt/q#xhigh")
  expect(routed(d).reason).toBe("basalt 2 running")
  expect(routed(d).reason).not.toContain("NaN")
  expect(routed(d).reason).not.toContain("undefined")
})

test("auto: an over-budget auto provider and a full numeric provider refuse naming both", () => {
  const s = snap(false, { basalt: kvBasalt({ kvUsed: 950_000 }), "corridor-inference": p("local", "ok", { running: 1 }) })
  expect(expectRefuse(choose(mid, s, AUTO_MIXED))).toBe(
    "mid unavailable: all local slots busy: basalt 950k/1M KV, corridor-inference 1/1",
  )
})

test("auto: one request below the slot ceiling is admitted while the KV has headroom", () => {
  // hostBusy 5 of 6 slots (kvSlots − 1): the ceiling only blocks at 6; the KV gate admits 1k used.
  const s = snap(false, { basalt: kvBasalt({ kvUsed: 1_000, hostBusy: 5, running: 5 }) })
  const d = expectRoute(choose(autoTier, s, AUTO), "basalt/q#xhigh")
  expect(routed(d).reason).toBe("basalt 5/6 running, KV 1k/1M")
})

test("auto: one token over the reserve boundary is refused (kvUsed = budget − reserve + 1)", () => {
  // budget 1048576, reserve ceil(104857.6) = 104858; 943718 is the last admitted token, 943719 is not.
  const s = snap(false, { basalt: kvBasalt({ kvUsed: 943_719 }) })
  expect(expectRefuse(choose(autoTier, s, AUTO))).toBe("autoTier unavailable: all local slots busy: basalt 944k/1M KV")
})

test("auto: held context admits while active + held + reserve fits the budget", () => {
  const s = snap(false, { basalt: kvBasalt({ kvUsed: 100_000, kvCommitted: 450_000 }) })
  const d = expectRoute(choose(autoTier, s, AUTO), "basalt/q#xhigh")
  expect(routed(d).reason).toBe("basalt 0/6 running, KV 100k + 350k held/1M")
})

test("auto: held context over budget refuses naming active + held against the budget", () => {
  const s = snap(false, { basalt: kvBasalt({ kvUsed: 500_000, kvCommitted: 950_000 }) })
  expect(expectRefuse(choose(autoTier, s, AUTO))).toBe("autoTier unavailable: all local slots busy: basalt 950k/1M KV")
  const t = tier("autoMix", ["basalt/q#xhigh", "corridor-inference/q"])
  const mixed = snap(false, { basalt: kvBasalt({ kvUsed: 500_000, kvCommitted: 950_000 }), "corridor-inference": p("local", "down") })
  expect(expectRefuse(choose(t, mixed, AUTO))).toBe(
    "autoMix unavailable: basalt KV 500k + 450k held + 105k reserve over 1M, corridor-inference down",
  )
})

test("auto: a session charged on the provider passes the KV gate (self-exemption)", () => {
  const s = snap(false, { basalt: kvBasalt({ kvUsed: 500_000, kvCommitted: 950_000 }) })
  const d = expectRoute(choose(autoTier, s, AUTO, undefined, undefined, [], new Set(["basalt"])), "basalt/q#xhigh")
  expect(routed(d).reason).toBe("basalt 0/6 running, KV 500k + 450k held/1M")
})

test("auto: a charged session still refuses when hostBusy reaches kvSlots — the KV exemption does not lift the slot ceiling", () => {
  const s = snap(false, { basalt: kvBasalt({ kvUsed: 100_000, kvCommitted: 450_000, hostBusy: 6 }) })
  expect(expectRefuse(choose(autoTier, s, AUTO, undefined, undefined, [], new Set(["basalt"])))).toBe(
    "autoTier unavailable: all local slots busy: basalt 6/6",
  )
  // One below the ceiling, the same charged session routes.
  const below = snap(false, { basalt: kvBasalt({ kvUsed: 100_000, kvCommitted: 450_000, hostBusy: 5 }) })
  expectRoute(choose(autoTier, below, AUTO, undefined, undefined, [], new Set(["basalt"])), "basalt/q#xhigh")
})

test("auto: a charged session still fails closed on KV unknown when kvUsed or kvBudget is missing", () => {
  for (const extra of [{ kvSlots: 6 }, { kvUsed: 100_000, kvSlots: 6 }] as Partial<ProviderState>[]) {
    const s = snap(false, { basalt: p("local", "ok", extra) })
    expect(expectRefuse(choose(autoTier, s, AUTO, undefined, undefined, [], new Set(["basalt"])))).toBe(
      "autoTier unavailable: basalt KV unknown",
    )
  }
})

test("auto: a charged session passes the KV gate through a fallback entry", () => {
  const t = tier("autoFb", ["openai/sol#low"], "basalt/q#xhigh")
  const dry = { openai: p("cloud", "exhausted", { usedPct: 100 }) }
  const s = snap(true, { ...dry, basalt: kvBasalt({ kvUsed: 500_000, kvCommitted: 950_000 }) })
  const d = expectRoute(choose(t, s, AUTO, undefined, undefined, [], new Set(["basalt"])), "basalt/q#xhigh", "fallback")
  expect(routed(d).reason).toBe("fallback: openai exhausted")
  // Without the charge the same state refuses the fallback.
  expect(expectRefuse(choose(t, s, AUTO))).toBe("autoFb unavailable: all local slots busy: basalt 950k/1M KV")
})

test("auto: kvCommitted at or below kvUsed behaves as held 0 — today's texts unchanged", () => {
  const admitted = expectRoute(choose(autoTier, snap(false, { basalt: kvBasalt({ kvUsed: 100_000, kvCommitted: 50_000 }) }), AUTO), "basalt/q#xhigh")
  expect(routed(admitted).reason).toBe("basalt 0/6 running, KV 100k/1M")
  const s = snap(false, { basalt: kvBasalt({ kvUsed: 950_000, kvCommitted: 50_000 }) })
  expect(expectRefuse(choose(autoTier, s, AUTO))).toBe("autoTier unavailable: all local slots busy: basalt 950k/1M KV")
  const t = tier("autoMix", ["basalt/q#xhigh", "corridor-inference/q"])
  const mixed = snap(false, { basalt: kvBasalt({ kvUsed: 950_000, kvCommitted: 50_000 }), "corridor-inference": p("local", "down") })
  expect(expectRefuse(choose(t, mixed, AUTO))).toBe(
    "autoMix unavailable: basalt KV 950k + 105k reserve over 1M, corridor-inference down",
  )
})

test("auto as a fallback entry: KV headroom routes through it, over budget refuses naming it", () => {
  const t = tier("autoFb", ["openai/sol#low"], "basalt/q#xhigh")
  const dry = { openai: p("cloud", "exhausted", { usedPct: 100 }) }
  const ok = expectRoute(choose(t, snap(true, { ...dry, basalt: kvBasalt({ kvUsed: 1_000 }) }), AUTO), "basalt/q#xhigh", "fallback")
  expect(routed(ok).reason).toBe("fallback: openai exhausted")
  const msg = expectRefuse(choose(t, snap(true, { ...dry, basalt: kvBasalt({ kvUsed: 950_000 }) }), AUTO))
  expect(msg).toBe("autoFb unavailable: all local slots busy: basalt 950k/1M KV")
})

// ---- tier semantics: `models` are equals ranked by headroom; `fallback` is an ordered list ----

function tierOf(name: string, raw: Record<string, unknown>): Tier {
  const { options, errors } = parseOptions({ tiers: { [name]: raw } })
  if (errors.length > 0) throw new Error(errors.join("; "))
  return options.tiers[name]!
}
const pair = tierOf("principal", { models: ["claude-agent/opus#high", "openai/astra#medium"], fallback: "basalt/q" })
const reason = (d: ReturnType<typeof choose>) => routed(d).reason

test("equals: the cloud entry with more headroom wins", () => {
  const s = snap(true, { "claude-agent": p("cloud", "ok", { usedPct: 60 }), openai: p("cloud", "ok", { usedPct: 20 }), basalt: p("local", "ok") })
  expectRoute(choose(pair, s, opts), "openai/astra#medium")
})

test("equals: weight scales headroom", () => {
  const s = snap(true, { "claude-agent": p("cloud", "ok", { usedPct: 60 }), openai: p("cloud", "ok", { usedPct: 20 }), basalt: p("local", "ok") })
  const weighted = tierOf("principal", { models: [{ model: "claude-agent/opus#high", weight: 3 }, "openai/astra#medium"], fallback: "basalt/q" })
  expectRoute(choose(weighted, s, opts), "claude-agent/opus#high") // 40 × 3 = 120 > 80
  const light = tierOf("principal", { models: [{ model: "claude-agent/opus#high", weight: 1.5 }, "openai/astra#medium"], fallback: "basalt/q" })
  expectRoute(choose(light, s, opts), "openai/astra#medium") // 40 × 1.5 = 60 < 80
})

test("equals: an equal pair with the same headroom picks the earlier entry", () => {
  const s = snap(true, { "claude-agent": p("cloud", "ok", { usedPct: 30 }), openai: p("cloud", "ok", { usedPct: 30 }), basalt: p("local", "ok") })
  expectRoute(choose(pair, s, opts), "claude-agent/opus#high")
  const swapped = tierOf("principal", { models: ["openai/astra#medium", "claude-agent/opus#high"], fallback: "basalt/q" })
  expectRoute(choose(swapped, s, opts), "openai/astra#medium")
})

test("equals: known usage beats unknown usage", () => {
  const s = snap(true, { "claude-agent": p("cloud", "unknown"), openai: p("cloud", "ok", { usedPct: 90 }), basalt: p("local", "ok") })
  expectRoute(choose(pair, s, opts), "openai/astra#medium")
  // even a known reading at exactly its ceiling (headroom 0) beats an unknown one listed first
  const capped = tierOf("principal", { models: ["claude-agent/opus#high", { model: "openai/astra#medium", ceiling: 90 }], fallback: "basalt/q" })
  expectRoute(choose(capped, s, opts), "openai/astra#medium")
  // with only the unknown one eligible, it is used (ceiling 100 admits unknown usage)
  expectRoute(choose(pair, snap(true, { ...s.providers, openai: p("cloud", "exhausted") }), opts), "claude-agent/opus#high")
})

test("equals: an entry over its ceiling is skipped, not ranked last", () => {
  const t = tierOf("principal", { models: [{ model: "claude-agent/opus#high", ceiling: 50 }, "openai/astra#medium"], fallback: "basalt/q" })
  const s = snap(true, { "claude-agent": p("cloud", "ok", { usedPct: 55 }), openai: p("cloud", "ok", { usedPct: 97 }), basalt: p("local", "ok") })
  expectRoute(choose(t, s, opts), "openai/astra#medium")
  // when none is left, the fallback list applies, and its reason names the entry over its ceiling
  const none = snap(true, { ...s.providers, openai: p("cloud", "exhausted") })
  const d = expectRoute(choose(t, none, opts), "basalt/q", "fallback")
  expect(reason(d)).toBe("fallback: claude-agent 55% used > ceiling 50%, openai exhausted")
})

test("mixed tier: an eligible local entry beats any cloud entry", () => {
  const t = tierOf("mid", { models: [{ model: "claude-agent/sonnet#medium", ceiling: 70 }, "openai/sol#low", "basalt/q#xhigh", "corridor-inference/q"] })
  const s = snap(true, { ...locals(2, 0), "claude-agent": p("cloud", "ok", { usedPct: 0 }), openai: p("cloud", "ok", { usedPct: 0 }) })
  expectRoute(choose(t, s, S31), "corridor-inference/q") // 0 running beats basalt's 2; cloud entries listed first do not matter
  // with every local full, the cloud entry with the most headroom wins: sonnet 70 − 40 = 30, sol 100 − 50 = 50
  const full = snap(true, { ...locals(3, 1), "claude-agent": p("cloud", "ok", { usedPct: 40 }), openai: p("cloud", "ok", { usedPct: 50 }) })
  expectRoute(choose(t, full, S31), "openai/sol#low")
})

test("overflow entries rank after every eligible non-overflow entry", () => {
  const t = tierOf("principal", { models: ["openrouter/openai/astra", "claude-agent/opus#high"], fallback: { model: "basalt/q", onlyWhenCloudOff: true } })
  const s = snap(true, { openrouter: p("cloud", "ok", { usedPct: 0, spendTodayUSD: 0 }), "claude-agent": p("cloud", "ok", { usedPct: 95 }), basalt: p("local", "ok") })
  expectRoute(choose(t, s, opts), "claude-agent/opus#high")
  // only overflow left → overflow
  const dry = snap(true, { ...s.providers, "claude-agent": p("cloud", "exhausted") })
  const d = expectRoute(choose(t, dry, opts), "openrouter/openai/astra")
  expect(routed(d).overflow).toEqual({ spendUSD: 0, capUSD: 10 })
  // and an overflow entry is still not sticky
  const back = expectRoute(choose(t, s, opts, m("openrouter/openai/astra")), "claude-agent/opus#high")
  expect(routed(back).sticky).toBe(false)
})

test("sticky: the current model stays while eligible even if another has more headroom", () => {
  const s = snap(true, { "claude-agent": p("cloud", "ok", { usedPct: 80 }), openai: p("cloud", "ok", { usedPct: 10 }), basalt: p("local", "ok") })
  const d = expectRoute(choose(pair, s, opts, m("claude-agent/opus#high")), "claude-agent/opus#high")
  expect(routed(d).sticky).toBe(true)
  expect(reason(d)).toBe("sticky")
})

test("sticky: a session on a cloud entry stays there when a local entry of the tier frees up", () => {
  const t = tierOf("mid", { models: ["basalt/q#xhigh", { model: "claude-agent/sonnet#medium", ceiling: 70 }] })
  const s = snap(true, { basalt: p("local", "ok", { running: 0 }), "claude-agent": p("cloud", "ok", { usedPct: 30 }) })
  const d = expectRoute(choose(t, s, S31, m("claude-agent/sonnet#medium"), "claude-agent"), "claude-agent/sonnet#medium")
  expect(routed(d).sticky).toBe(true)
  // a new session goes local
  expectRoute(choose(t, s, S31), "basalt/q#xhigh")
})

const ladder = tierOf("senior", { models: ["openai/sol#low"], fallback: [{ model: "claude-agent/sonnet#medium", ceiling: 70 }, "basalt/q#xhigh"] })

test("fallback list is walked in order and the first eligible entry wins", () => {
  const base = { openai: p("cloud", "exhausted", { usedPct: 100 }), basalt: p("local", "ok") }
  const below = expectRoute(choose(ladder, snap(true, { ...base, "claude-agent": p("cloud", "ok", { usedPct: 60 }) }), opts), "claude-agent/sonnet#medium", "fallback")
  expect(reason(below)).toBe("fallback: openai exhausted")
  expect(routed(below).fallbackWhy).toBe("openai exhausted")
  expect(routed(below).sticky).toBe(false)
  const above = expectRoute(choose(ladder, snap(true, { ...base, "claude-agent": p("cloud", "ok", { usedPct: 75 }) }), opts), "basalt/q#xhigh", "fallback")
  expect(reason(above)).toBe("fallback: openai exhausted, fallback claude-agent/sonnet#medium 75% used > ceiling 70%")
})

test("fallback: an entry on a provider that is also in models is allowed", () => {
  const t = tierOf("principal", { models: [{ model: "claude-agent/opus#high", ceiling: 90 }], fallback: ["claude-agent/sonnet#medium", "basalt/q"] })
  const s = snap(true, { "claude-agent": p("cloud", "ok", { usedPct: 95 }), basalt: p("local", "ok") })
  const d = expectRoute(choose(t, s, opts), "claude-agent/sonnet#medium", "fallback")
  expect(reason(d)).toBe("fallback: claude-agent 95% used > ceiling 90%")
})

test("fallback: a session on a fallback entry is not sticky, even on a cloud fallback", () => {
  const s = snap(true, { openai: p("cloud", "ok", { usedPct: 10 }), "claude-agent": p("cloud", "ok", { usedPct: 10 }), basalt: p("local", "ok") })
  const d = expectRoute(choose(ladder, s, opts, m("claude-agent/sonnet#medium")), "openai/sol#low")
  expect(routed(d).sticky).toBe(false)
})

test("fallback entry with onlyWhenCloudOff is skipped while cloud is on and used when cloud is off", () => {
  const t = tierOf("principal", { models: ["claude-agent/opus#high"], fallback: [{ model: "basalt/q", onlyWhenCloudOff: true }, "corridor-inference/q"] })
  const dry = { "claude-agent": p("cloud", "exhausted"), basalt: p("local", "ok"), "corridor-inference": p("local", "ok") }
  const on = expectRoute(choose(t, snap(true, dry), opts), "corridor-inference/q", "fallback")
  expect(reason(on)).toBe("fallback: claude-agent exhausted, fallback basalt/q only when cloud is off")
  expectRoute(choose(t, snap(false, dry), opts), "basalt/q", "fallback")
  // the old single form keeps refusing while cloud is on
  expect(expectRefuse(choose(principal, snap(true, { openai: p("cloud", "exhausted"), "claude-agent": p("cloud", "exhausted"), openrouter: p("cloud", "exhausted"), basalt: p("local", "ok") }), opts)))
    .toContain("fallback basalt/q#xhigh only when cloud is off")
})

test("fallback: a cloud fallback on the overflow provider respects the daily cap", () => {
  const t = tierOf("principal", { models: ["claude-agent/opus#high"], fallback: ["openrouter/openai/astra", "basalt/q"] })
  const s = (spend: number) => snap(true, { "claude-agent": p("cloud", "exhausted"), openrouter: p("cloud", "ok", { usedPct: 0, spendTodayUSD: spend }), basalt: p("local", "ok") })
  const paid = expectRoute(choose(t, s(3), opts), "openrouter/openai/astra", "fallback")
  expect(routed(paid).overflow).toEqual({ spendUSD: 3, capUSD: 10 })
  const capped = expectRoute(choose(t, s(10), opts), "basalt/q", "fallback")
  expect(reason(capped)).toBe("fallback: claude-agent exhausted, fallback openrouter/openai/astra daily overflow cap $10 reached")
})

test("fallback: the refusal names the skips from models and from every fallback entry", () => {
  const s = snap(true, { openai: p("cloud", "exhausted"), "claude-agent": p("cloud", "ok", { usedPct: 80 }), basalt: p("local", "down") })
  expect(expectRefuse(choose(ladder, s, opts))).toBe(
    "senior unavailable: openai exhausted, fallback claude-agent/sonnet#medium 80% used > ceiling 70%, fallback basalt/q#xhigh down",
  )
})

test("fallback: every local fallback full and the cloud fallback ineligible → all local slots busy", () => {
  const t = tierOf("senior", { models: ["openai/sol#low"], fallback: [{ model: "claude-agent/sonnet#medium", ceiling: 70 }, "basalt/q", "corridor-inference/q"] })
  const s = snap(true, { ...locals(3, 1), openai: p("cloud", "exhausted"), "claude-agent": p("cloud", "ok", { usedPct: 90 }) })
  expect(expectRefuse(choose(t, s, S31))).toBe("senior unavailable: all local slots busy: basalt 3/3, corridor-inference 1/1")
})

const arch = tierOf("architect", { models: ["claude-agent/claude-fable-5-2#medium", "openai/astra#high"], requireLocal: false })

test("requireLocal false and cloud off: refuses, and the message says cloud is off", () => {
  const msg = expectRefuse(choose(arch, snap(false, {}), opts))
  expect(msg).toBe("architect unavailable: cloud off and the tier has no local model — switch cloud on with /router cloud on")
  // with a cloud fallback too: still no cloud entry is ever returned while cloud is off
  const withFb = tierOf("architect", { models: ["openai/astra#high"], fallback: ["claude-agent/sonnet#medium"], requireLocal: false })
  const providers = { openai: p("cloud", "ok", { usedPct: 0 }), "claude-agent": p("cloud", "ok", { usedPct: 0 }) }
  expect(expectRefuse(choose(withFb, snap(false, providers), opts))).toStartWith("architect unavailable: cloud off")
  // cloud on: it routes as usual
  expectRoute(choose(withFb, snap(true, providers), opts), "openai/astra#high")
})

test("requireLocal false with cloud on and every entry dry: the usual refusal", () => {
  const s = snap(true, { "claude-agent": p("cloud", "exhausted"), openai: p("cloud", "ok", { usedPct: 100 }) })
  expect(expectRefuse(choose(arch, s, opts))).toBe("architect unavailable: claude-agent exhausted, openai 100% used")
})

test("headroom: (ceiling − used) × weight; unknown usage counts 0; never negative", () => {
  const e = (ceiling: number, weight = 1) => ({ model: m("openai/sol#low"), ceiling, overflow: false, weight })
  expect(headroom(e(100), p("cloud", "ok", { usedPct: 20 }))).toBe(80)
  expect(headroom(e(90, 2), p("cloud", "ok", { usedPct: 20 }))).toBe(140)
  expect(headroom(e(100), p("cloud", "ok"))).toBe(100) // missing usedPct counts 0 used
  expect(headroom(e(100), p("cloud", "unknown"))).toBe(0)
  expect(headroom(e(50), p("cloud", "ok", { usedPct: 70 }))).toBe(0)
  expect(headroom(e(100), p("cloud", "ok", { usedPct: Number.NaN }))).toBe(0)
  // a matching per-model cap counts
  expect(headroom({ ...e(100), model: m("claude-agent/claude-fable-5-2#medium") }, p("cloud", "ok", { usedPct: 10, scoped: { fable: 60 } }))).toBe(40)
})

// ---- quiet hours: a provider in its window is never assigned and never contacted ----

/** Local wall-clock "HH:MM" at `at` offset by `offsetMin` minutes — TZ-independent windows. */
const hhmm = (at: number, offsetMin: number): string => {
  const t = new Date(at + offsetMin * 60_000)
  return `${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}`
}
const optsQuiet = (providerID: string, window: string) =>
  parseOptions({ quietHours: { [providerID]: window }, tiers: {} }).options

test("quiet hours: a quiet local provider is skipped even when it would win the balance", () => {
  const opts = optsQuiet("corridor-inference", `${hhmm(AT, -30)}-${hhmm(AT, 30)}`)
  // corridor would normally win mid (0 running vs basalt 1); quiet, basalt takes it
  const s = snap(true, { basalt: p("local", "ok", { running: 1 }), "corridor-inference": p("local", "ok"), "claude-agent": p("cloud", "ok", { usedPct: 10 }) })
  expectRoute(choose(mid, s, opts), "basalt/q#xhigh")
})

test("quiet hours: outside the window the provider routes as usual", () => {
  const opts = optsQuiet("corridor-inference", `${hhmm(AT, 12 * 60)}-${hhmm(AT, 13 * 60)}`) // far from AT
  const s = snap(true, { basalt: p("local", "ok", { running: 1 }), "corridor-inference": p("local", "ok"), "claude-agent": p("cloud", "ok", { usedPct: 10 }) })
  expectRoute(choose(mid, s, opts), "corridor-inference/q")
})

test("quiet hours: a sticky session on a quiet provider is re-routed, not sticky", () => {
  const opts = optsQuiet("corridor-inference", `${hhmm(AT, -30)}-${hhmm(AT, 30)}`)
  const s = snap(true, { basalt: p("local", "ok"), "corridor-inference": p("local", "ok", { running: 1 }) })
  const d = choose(mid, s, opts, m("corridor-inference/q"), "corridor-inference")
  expect(d0(d)).toBe("route")
  if (d.kind !== "route") return
  expect(d.model).toEqual(m("basalt/q#xhigh"))
  expect(d.sticky).toBe(false)
})
const d0 = (d: { kind: string }) => d.kind

test("quiet hours: the fallback walk skips a quiet entry and routes to the next", () => {
  const opts = optsQuiet("corridor-inference", `${hhmm(AT, -30)}-${hhmm(AT, 30)}`)
  const t = tier("q", [{ model: "openai/sol#low", ceiling: 90 }], ["corridor-inference/q", "basalt/q"])
  const s = snap(true, { openai: p("cloud", "ok", { usedPct: 95 }), "corridor-inference": p("local", "ok"), basalt: p("local", "ok") })
  expectRoute(choose(t, s, opts), "basalt/q", "fallback")
})

test("quiet hours: a refusal names the quiet provider with its window", () => {
  const window = `${hhmm(AT, -30)}-${hhmm(AT, 30)}`
  const opts = optsQuiet("corridor-inference", window)
  const s = snap(true, { "corridor-inference": p("local", "ok", { running: 1 }) })
  const msg = expectRefuse(choose(tier("q", ["corridor-inference/q"]), s, opts))
  expect(msg).toContain("corridor-inference")
  expect(msg).toContain("quiet hours")
  expect(msg).not.toContain("slots busy")
})

// ---- 5-hour buffer gate (owner rule, design item 10, flipped 2026-12-21): 100% is the default
// 5-hour target for every provider; claude-agent keeps a headroom reserve and gates at 80%. These
// tests gate a claude-agent entry (the reserve) and openai entries (the default). ----

const w5 = (pct: number, resetsInMin: number | null): { name: string; usedPct: number; resetsAt?: number; lengthMs: number } => ({
  name: "5-hour", usedPct: pct, ...(resetsInMin === null ? {} : { resetsAt: AT + resetsInMin * 60_000 }), lengthMs: 5 * 3_600_000,
})

// A tier whose only cloud entry is a claude-agent model, so the buffer gate decides routing.
const gateTier = tier("gateTier", [{ model: "claude-agent/opus#high", ceiling: 90 }], "basalt/q#xhigh")

test("5h buffer: 84% on the 5-hour window 40m from reset skips the cloud entry", () => {
  const s = snap(true, {
    "claude-agent": p("cloud", "ok", { usedPct: 84, windows: [w5(84, 40), { name: "weekly", usedPct: 30 }] }),
    basalt: p("local", "down"),
  })
  const msg = expectRefuse(choose(gateTier, s, opts))
  expect(msg).toContain("5h buffer 84% used until")
  expect(msg).toMatch(/5h buffer 84% used until \d{2}:\d{2}/)
})

test("5h buffer: the last 15 minutes release it", () => {
  const s = snap(true, { "claude-agent": p("cloud", "ok", { usedPct: 84, windows: [w5(84, 14)] }), basalt: p("local", "down") })
  expectRoute(choose(gateTier, s, opts), "claude-agent/opus#high")
})

test("5h buffer: release does not lift the entry's own ceiling", () => {
  const s = snap(true, { "claude-agent": p("cloud", "ok", { usedPct: 95, windows: [w5(95, 14)] }), basalt: p("local", "down") })
  const msg = expectRefuse(choose(gateTier, s, opts))
  expect(msg).not.toContain("5h buffer")
})

test("5h buffer: boundary — buffered at 16m out, released at exactly 15m and inside", () => {
  const at16 = snap(true, { "claude-agent": p("cloud", "ok", { usedPct: 84, windows: [w5(84, 16)] }), basalt: p("local", "down") })
  expect(expectRefuse(choose(gateTier, at16, opts))).toContain("5h buffer")
  const at15 = snap(true, { "claude-agent": p("cloud", "ok", { usedPct: 84, windows: [w5(84, 15)] }), basalt: p("local", "down") })
  expectRoute(choose(gateTier, at15, opts), "claude-agent/opus#high")
  const at14 = snap(true, { "claude-agent": p("cloud", "ok", { usedPct: 84, windows: [w5(84, 14)] }), basalt: p("local", "down") })
  expectRoute(choose(gateTier, at14, opts), "claude-agent/opus#high")
})

test("5h buffer: missing resetsAt never releases (fail closed)", () => {
  const s = snap(true, { "claude-agent": p("cloud", "ok", { usedPct: 84, windows: [w5(84, null)] }), basalt: p("local", "down") })
  expect(expectRefuse(choose(gateTier, s, opts))).toContain("5h buffer 84% used")
})

test("5h buffer: 99% is not buffer-blocked — 100% is the default target (owner 2026-12-21, flipped)", () => {
  const oaiTier = tier("oaiTier", [{ model: "openai/sol#medium", ceiling: 100 }], "basalt/q#xhigh")
  const s = snap(true, { openai: p("cloud", "ok", { usedPct: 99, windows: [w5(99, 40)] }), basalt: p("local", "down") })
  expectRoute(choose(oaiTier, s, opts), "openai/sol#medium")
})

test("5h buffer: no 5-hour window, no gate", () => {
  const s = snap(true, {
    openai: p("cloud", "ok", { usedPct: 30, windows: [{ name: "weekly", usedPct: 30, resetsAt: AT + 3 * 24 * 3_600_000, lengthMs: 7 * 24 * 3_600_000 }] }),
    basalt: p("local", "down"),
  })
  expectRoute(choose(senior, s, opts), "openai/sol#medium")
})

test("5h buffer: a full weekly window alone does not fire the gate", () => {
  const s = snap(true, {
    openai: p("cloud", "ok", { usedPct: 84, windows: [{ name: "weekly", usedPct: 84, resetsAt: AT + 24 * 3_600_000, lengthMs: 7 * 24 * 3_600_000 }, w5(20, 40)] }),
    basalt: p("local", "down"),
  })
  expectRoute(choose(senior, s, opts), "openai/sol#medium")
})

test("5h buffer: claude-agent windows gate too (at its 80% headroom reserve, owner 2026-12-21 flipped)", () => {
  const cl = tier("cl", [{ model: "claude-agent/opus#high", ceiling: 90 }], "basalt/q#xhigh")
  const s = snap(true, {
    "claude-agent": p("cloud", "ok", { usedPct: 80, windows: [w5(80, 40)] }),
    basalt: p("local", "down"),
  })
  expect(expectRefuse(choose(cl, s, opts))).toContain("5h buffer")
})

// ---- slot attribution: the cap count (used) of stream providers ----

const streamState = (running: number, used: number, total: number) => p("local", "ok", { running, used, hostBusy: total })

test("slots: with a live stream, a host at used 3 of 3 is full for a session that does not hold it", () => {
  const s = snap(true, {
    basalt: streamState(3, 3, 3),
    "corridor-inference": p("local", "ok", { running: 0 }), // free: the full host is skipped, the free one serves
    "claude-agent": p("cloud", "ok", { usedPct: 80 }), // over the 70 ceiling
  })
  expectRoute(choose(mid, s, S31), "corridor-inference/q")
})

test("slots: used at the cap is busy, named like any full host", () => {
  const s = snap(true, {
    basalt: streamState(3, 3, 3),
    "corridor-inference": p("local", "ok", { running: 1 }),
    "claude-agent": p("cloud", "ok", { usedPct: 80 }),
  })
  expect(expectRefuse(choose(mid, s, S31))).toBe("mid unavailable: all local slots busy: basalt 3/3, corridor-inference 1/1")
})

test("slots: a holder stays on a stream-full host at 3/3 — the cap counts sessions, not in-flight requests", () => {
  const s = snap(false, {
    basalt: streamState(3, 3, 3),
    "corridor-inference": p("local", "ok", { running: 0 }),
  })
  const d = expectRoute(choose(mid, s, S31, m("basalt/q#xhigh"), "basalt"), "basalt/q#xhigh")
  expect(routed(d).sticky).toBe(true)
})

test("slots: a holder stays even over the cap, at 4/3 — its slot is its own however full the host is", () => {
  const s = snap(false, {
    basalt: streamState(4, 4, 4),
    "corridor-inference": p("local", "ok", { running: 0 }),
  })
  const d = expectRoute(choose(mid, s, S31, m("basalt/q#xhigh"), "basalt"), "basalt/q#xhigh")
  expect(routed(d).sticky).toBe(true)
})

test("slots: used without a slots config is unlimited", () => {
  const o = slotted({ basalt: 3 }) // corridor unlimited
  const s = snap(false, {
    basalt: p("local", "down"),
    "corridor-inference": p("local", "ok", { running: 9, used: 9, hostBusy: 9 }),
  })
  expectRoute(choose(mid, s, o), "corridor-inference/q")
})

test("slots: balance still ranks by the merged running count, not used", () => {
  const o = slotted({ basalt: 3, "corridor-inference": 3 })
  const s = snap(false, {
    basalt: streamState(1, 1, 1),
    "corridor-inference": p("local", "ok", { running: 2, used: 0, hostBusy: 2 }), // hermes' load counts for balance
  })
  expectRoute(choose(mid, s, o), "basalt/q#xhigh")
})

// ---- a model that just hit its cap (spec 2026-12-22) ----

test("failed: the model is skipped in every variant, and the tier still counts as cloud-configured", () => {
  const { options, errors } = parseOptions({ tiers: { t: { models: ["claude-agent/fable#high"], fallback: [{ model: "basalt/q", onlyWhenCloudOff: true }] } } })
  expect(errors).toEqual([])
  const snapshot: Snapshot = {
    at: Date.parse("2026-12-15T12:00:00Z"), cloud: true,
    providers: {
      "claude-agent": { kind: "cloud", state: "ok", hasLogin: true, usedPct: 10, running: 0, detail: "" },
      basalt: { kind: "local", state: "ok", hasLogin: true, running: 0, detail: "" },
    },
  }
  const failed = { providerID: "claude-agent", id: "fable", variant: "medium" }
  const d = choose(options.tiers.t!, snapshot, options, undefined, undefined, [failed])
  expect(d).toEqual({ kind: "refuse", message: "t unavailable: claude-agent hit its limit, fallback basalt/q only when cloud is off" })
})
