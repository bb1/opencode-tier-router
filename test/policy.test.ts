import { expect, test } from "bun:test"
import { parseModel, parseOptions } from "../src/options.ts"
import { choose, formatReset } from "../src/policy.ts"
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

test("senior, openai 50% → openai/sol#medium", () => {
  const s = snap(true, { openai: p("cloud", "ok", { usedPct: 50 }), "claude-agent": p("cloud", "ok", { usedPct: 20 }), basalt: p("local", "ok") })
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

test("principal, openai unknown → openai/astra#high (ceiling 100 admits unknown)", () => {
  const s = snap(true, { openai: p("cloud", "unknown"), "claude-agent": p("cloud", "ok", { usedPct: 10 }), openrouter: p("cloud", "ok", { spendTodayUSD: 0 }), basalt: p("local", "ok") })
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

test("slots: most free slots wins, not fewest running: basalt 1/3 (2 free) beats corridor 0/1 (1 free)", () => {
  const d = expectRoute(choose(mid, snap(false, locals(1, 0)), S31), "basalt/q#xhigh")
  expect(routed(d).reason).toBe("basalt 1/3 running")
})

test("slots: equal free slots → earliest; basalt wins over a free corridor only with more free slots", () => {
  // basalt first: 2/3 (1 free) vs corridor 0/1 (1 free) → tie → basalt (earliest)
  expectRoute(choose(mid, snap(false, locals(2, 0)), S31), "basalt/q#xhigh")
  // corridor first: the same tie → corridor; basalt with 2 free → basalt
  const cfirst = tier("cfirst", ["corridor-inference/q", "basalt/q#xhigh"])
  expectRoute(choose(cfirst, snap(false, locals(2, 0)), S31), "corridor-inference/q")
  expectRoute(choose(cfirst, snap(false, locals(1, 0)), S31), "basalt/q#xhigh")
})

test("slots: a sticky session on a full host stays (it holds one of the slots)", () => {
  const s = snap(false, locals(3, 0))
  const d = expectRoute(choose(mid, s, S31, m("basalt/q#xhigh"), "basalt"), "basalt/q#xhigh")
  expect(routed(d).sticky).toBe(true)
})

test("slots: the held slot counts once: corridor 1/1 held by this session stays eligible; 2/1 does not", () => {
  const plain = tier("plain", ["corridor-inference/q"])
  expectRoute(choose(plain, snap(false, locals(0, 1)), S31, m("corridor-inference/q"), "corridor-inference"), "corridor-inference/q")
  expectRefuse(choose(plain, snap(false, locals(0, 2)), S31, m("corridor-inference/q"), "corridor-inference"))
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

test("slots: an unlimited provider next to a limited one counts as the most free slots", () => {
  const o = slotted({ basalt: 3 })
  expectRoute(choose(mid, snap(false, locals(0, 7)), o), "corridor-inference/q")
  expectRoute(choose(mid, snap(false, locals(3, 0)), o), "corridor-inference/q")
  const cfirst = tier("cfirst", ["corridor-inference/q", "basalt/q#xhigh"])
  expectRoute(choose(cfirst, snap(false, locals(0, 7)), o), "corridor-inference/q")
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

test("slots: no slots anywhere → fewest running as before, and the plain running note", () => {
  const d = expectRoute(choose(mid, snap(false, locals(2, 1)), opts), "corridor-inference/q")
  expect(routed(d).reason).toBe("corridor-inference 1 running")
})
