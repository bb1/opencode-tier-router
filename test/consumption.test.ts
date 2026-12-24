import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildReport, formatDuration, formatReport, viewWindow } from "../src/consumption.ts"
import { parseOptions } from "../src/options.ts"
import { formatReset } from "../src/policy.ts"
import type { Options, ProviderState, Snapshot, UsageWindow } from "../src/types.ts"

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0)
const H = 3_600_000
const H5 = 5 * H
const WEEK = 7 * 24 * H

/** A window `elapsed` (0..1) of the way through its length, `used` % used. */
const win = (name: string, used: number, elapsed: number, lengthMs: number, extra: Partial<UsageWindow> = {}): UsageWindow => ({
  name, usedPct: used, resetsAt: NOW + (1 - elapsed) * lengthMs, lengthMs, ...extra,
})
const p = (kind: "local" | "cloud", state: ProviderState["state"], extra: Partial<ProviderState> = {}): ProviderState => ({
  kind, state, hasLogin: true, running: 0, detail: "", ...extra,
})
/** A cloud provider whose overall usedPct/resetsAt follow its fullest window, as the sources report it. */
const cloud = (windows: UsageWindow[], extra: Partial<ProviderState> = {}): ProviderState => {
  const top = windows.filter((w) => w.scope === undefined).reduce((a, b) => (b.usedPct > a.usedPct ? b : a))
  const scoped = Object.fromEntries(windows.filter((w) => w.scope !== undefined).map((w) => [w.scope!, w.usedPct]))
  return p("cloud", top.usedPct >= 100 ? "exhausted" : "ok", { usedPct: top.usedPct, resetsAt: top.resetsAt, scoped, windows, ...extra })
}
const snap = (providers: Record<string, ProviderState>, on = true): Snapshot => ({ at: NOW, cloud: on, providers })
function options(tiers: Record<string, unknown>, extra: Record<string, unknown> = {}): Options {
  const { options, errors } = parseOptions({ ...extra, tiers })
  if (errors.length > 0) throw new Error(errors.join("; "))
  return options
}
const tierOf = (r: ReturnType<typeof buildReport>, name: string) => r.tiers.find((t) => t.name === name)!

// ---- formatDuration ----

test("formatDuration: days and hours from a day up, else hours and minutes", () => {
  expect(formatDuration((5 * 24 + 5) * H + 20 * 60_000)).toBe("5d 5h")
  expect(formatDuration(3 * H + 58 * 60_000)).toBe("3h 58m")
  expect(formatDuration(25 * 60_000)).toBe("0h 25m")
  expect(formatDuration(-5)).toBe("0h 0m")
})

// ---- viewWindow ----

test("viewWindow: elapsed, pace and the projection at reset when it stays under 100%", () => {
  const v = viewWindow(win("weekly", 21, 0.25, WEEK), NOW)
  expect(v.elapsed).toBeCloseTo(0.25, 9)
  expect(v.pace).toBeCloseTo(0.84, 9)
  expect(v.projectedPct).toBeCloseTo(84, 9)
  expect(v.note).toBe("projected")
  expect(v.fullAt).toBeUndefined()
})

test("viewWindow: a pace that reaches 100% before the reset gives the time and how long before the reset", () => {
  const v = viewWindow(win("5-hour", 91, 0.21, H5), NOW)
  const start = NOW - 0.21 * H5
  expect(v.note).toBe("hits-full")
  expect(v.pace).toBeCloseTo(91 / 21, 9)
  expect(v.fullAt).toBeCloseTo(start + (100 / 91) * (NOW - start), 3)
  expect(v.beforeResetMs).toBeCloseTo(NOW + 0.79 * H5 - v.fullAt!, 3)
})

test("viewWindow: under 5% elapsed the pace is not meaningful; at 100% it is exhausted; without a length or reset it is unknown", () => {
  const fresh = viewWindow(win("5-hour", 3, 0.04, H5), NOW)
  expect(fresh.note).toBe("just-reset")
  expect(fresh.pace).toBeUndefined()
  expect(viewWindow(win("weekly", 100, 0.6, WEEK), NOW).note).toBe("exhausted")
  const monthly = viewWindow({ name: "monthly", usedPct: 40, resetsAt: NOW + H }, NOW)
  expect(monthly.note).toBe("unknown-length")
  expect(monthly.elapsed).toBeUndefined()
  expect(viewWindow({ name: "weekly", usedPct: 40, lengthMs: WEEK }, NOW).note).toBe("unknown-length")
})

// ---- tier runway ----

const ORCH = { models: [{ model: "claude-agent/opus#high", ceiling: 90 }, { model: "openai/sol#medium", ceiling: 90 }], fallback: "basalt/q#xhigh" }

test("runway: the picked entry crosses its ceiling before the reset → when, how long before the reset, and what comes next", () => {
  const opts = options({ orchestrator: ORCH })
  // equals: opus has more headroom (90 − 60) than sol (90 − 70), so opus is picked
  const r = buildReport(snap({ "claude-agent": cloud([win("weekly", 60, 0.5, WEEK)]), openai: cloud([win("weekly", 70, 0.5, WEEK)]), basalt: p("local", "ok") }), opts)
  const t = tierOf(r, "orchestrator")
  expect(t).toMatchObject({ status: "cloud", model: "claude-agent/opus#high", runwayMs: 0.25 * WEEK, crossesAt: NOW + 0.25 * WEEK, beforeReset: true, next: "openai/sol#medium" })
  expect(t.text).toBe("claude-agent/opus#high now; leaves claude-agent (weekly, ceiling 90) in ~1d 18h at this pace, 1d 18h before the reset; then openai/sol#medium")
})

test("runway: a pace that does not reach the ceiling before the reset → the provider lasts to its reset", () => {
  const r = buildReport(snap({ "claude-agent": cloud([win("weekly", 21, 0.25, WEEK)]), openai: cloud([win("weekly", 80, 0.5, WEEK)]), basalt: p("local", "ok") }), options({ orchestrator: ORCH }))
  const t = tierOf(r, "orchestrator")
  expect(t.text).toBe("claude-agent/opus#high now; claude-agent lasts to its reset at this pace")
  expect(t.beforeReset).toBe(false)
  expect(t.next).toBeUndefined()
})

test("runway: the earliest crossing over the provider's windows counts (a 5-hour window before the weekly one)", () => {
  const r = buildReport(snap({ "claude-agent": cloud([win("5-hour", 50, 0.5, H5), win("weekly", 30, 0.5, WEEK)]), openai: cloud([win("weekly", 60, 0.5, WEEK)]), basalt: p("local", "ok") }), options({ orchestrator: ORCH }))
  const t = tierOf(r, "orchestrator")
  // 5-hour: 90% at start + 1.8 × 2.5 h = now + 2 h, before its reset (now + 2.5 h); weekly: 90% after its reset
  expect(t.crossesAt).toBeCloseTo(NOW + 2 * H, 3)
  expect(t.beforeReset).toBe(true)
  expect(t.text).toContain("leaves claude-agent (5-hour, ceiling 90) in ~2h 0m")
})

test("runway: a scoped cap counts only for a matching model; crossing it moves to another model of the same provider", () => {
  const arch = options({
    // equals: fable's weight makes it the pick ((100 − 80) × 5 = 100 > opus 80 > astra 5)
    architect: { models: [{ model: "claude-agent/claude-fable-5-2#medium", weight: 5 }, "claude-agent/opus#high", "openai/astra#high"], fallback: { model: "basalt/q#xhigh", onlyWhenCloudOff: true } },
    principal: { models: ["claude-agent/opus#high"], fallback: { model: "basalt/q#xhigh", onlyWhenCloudOff: true } },
  })
  const claude = cloud([win("weekly", 20, 0.5, WEEK), win("fable cap", 80, 0.5, WEEK, { scope: "fable" })])
  const r = buildReport(snap({ "claude-agent": claude, openai: cloud([win("weekly", 95, 0.5, WEEK)]), basalt: p("local", "ok") }), arch)
  const a = tierOf(r, "architect")
  expect(a).toMatchObject({ model: "claude-agent/claude-fable-5-2#medium", crossesAt: NOW + 0.125 * WEEK, beforeReset: true, next: "claude-agent/opus#high" })
  expect(a.text).toContain("leaves claude-agent (fable cap, at 100%)")
  expect(tierOf(r, "principal").text).toBe("claude-agent/opus#high now; claude-agent lasts to its reset at this pace")
})

test("runway: what comes next when no other entry is eligible: the plain fallback, or `refuses` for onlyWhenCloudOff", () => {
  const providers = { "claude-agent": cloud([win("weekly", 60, 0.5, WEEK)]), basalt: p("local", "ok") }
  const opts = options({
    plain: { models: [{ model: "claude-agent/opus#high", ceiling: 90 }], fallback: "basalt/q#xhigh" },
    strict: { models: [{ model: "claude-agent/opus#high", ceiling: 90 }], fallback: { model: "basalt/q#xhigh", onlyWhenCloudOff: true } },
  })
  const r = buildReport(snap(providers), opts)
  expect(tierOf(r, "plain").next).toBe("fallback basalt/q#xhigh")
  expect(tierOf(r, "strict").next).toBe("refuses")
})

test("runway: a tier on its fallback says why and when the blocking window resets", () => {
  const five = win("5-hour", 91, 0.21, H5)
  const r = buildReport(snap({ "claude-agent": cloud([five, win("weekly", 9, 0.3, WEEK)]), basalt: p("local", "ok") }), options({ senior: { models: [{ model: "claude-agent/opus#high", ceiling: 90 }], fallback: "basalt/q#xhigh" } }))
  const t = tierOf(r, "senior")
  expect(t).toMatchObject({ status: "fallback", model: "basalt/q#xhigh", backAt: five.resetsAt })
  expect(t.text).toBe(`on fallback basalt/q#xhigh now: claude-agent 5h buffer 91% used until ${formatReset(five.resetsAt!, NOW)}; back at ${formatReset(five.resetsAt!, NOW)}`)
})

test("runway: a tier on local entries has no limit", () => {
  const r = buildReport(snap({ basalt: p("local", "ok"), "corridor-inference": p("local", "ok") }), options({ mid: { models: ["basalt/q#xhigh", "corridor-inference/q"] } }))
  expect(tierOf(r, "mid")).toMatchObject({ status: "local", model: "basalt/q#xhigh", text: "basalt/q#xhigh now; local, no limit" })
})

test("runway: unknown usage → said, with the entries it makes unusable (ceiling < 100)", () => {
  const opts = options({
    senior: { models: [{ model: "openai/sol#medium", ceiling: 90 }], fallback: "basalt/q#xhigh" },
    principal: { models: ["openai/astra#high"], fallback: "basalt/q#xhigh" },
  })
  const r = buildReport(snap({ openai: p("cloud", "unknown", { detail: "openai usage: HTTP 500" }), basalt: p("local", "ok") }), opts)
  expect(tierOf(r, "senior").text).toEndWith("; usage unknown for openai, so unusable: openai/sol#medium (ceiling 90)")
  expect(tierOf(r, "principal").text).toBe("openai/astra#high now; usage unknown")
})

test("runway: a refusing tier says so with the policy's reasons", () => {
  const r = buildReport(snap({ openai: cloud([win("weekly", 100, 0.5, WEEK)]), basalt: p("local", "ok") }), options({ principal: { models: ["openai/astra#high"], fallback: { model: "basalt/q#xhigh", onlyWhenCloudOff: true } } }))
  const t = tierOf(r, "principal")
  expect(t.status).toBe("refuses")
  expect(t.text).toStartWith("refuses now: openai exhausted")
})

// ---- the report as text ----

test("formatReport: providers per window, openrouter spend and credit, locals, tiers, and the standing notes; nothing secret-shaped", () => {
  const opts = options({ orchestrator: ORCH, principal: { models: ["openrouter/vendor/astra"], fallback: "basalt/q" } }, { overflow: { dailyCapUSD: 10 } })
  const providers = {
    basalt: p("local", "ok", { detail: "alive" }),
    "corridor-inference": p("local", "down", { detail: "not responding" }),
    "claude-agent": cloud([win("weekly", 21, 0.25, WEEK), win("fable cap", 6, 0.25, WEEK, { scope: "fable" })]),
    openai: cloud([win("5-hour", 91, 0.21, H5), { name: "monthly", usedPct: 9, resetsAt: NOW + 2 * WEEK }]),
    openrouter: p("cloud", "ok", { usedPct: 7, spendTodayUSD: 0.07, creditLimitUSD: 1, creditRemainingUSD: 0.93 }),
  }
  const out = formatReport(buildReport(snap(providers), opts))
  const lines = out.split("\n")
  expect(lines[0]).toBe("PROVIDERS")
  expect(out).toMatch(/^ {2}claude-agent\s+weekly\s+21% used\s+resets \S+ \S+ \(in 5d 6h\)\s+window 25% elapsed\s+pace 0\.84x\s+projected 84% at reset$/m)
  expect(out).toMatch(/^ {2}openai\s+5-hour\s+91% used\s+resets .+window 21% elapsed\s+pace 4\.3x\s+100% in ~0h 6m, 3h 50m before the reset$/m)
  expect(out).toMatch(/^ {2}openai\s+monthly\s+9% used\s+resets .+window length unknown$/m)
  expect(out).toMatch(/^ {2}openrouter\s+today\s+\$0\.07 of \$10 cap\s+key credit \$0\.93 of \$1 left$/m)
  expect(out).toMatch(/^ {2}basalt\s+up$/m)
  expect(out).toMatch(/^ {2}corridor-inference\s+down \(not responding\)$/m)
  expect(lines).toContain("TIERS")
  expect(out).toMatch(/^ {2}orchestrator\s+claude-agent\/opus#high now; /m)
  expect(lines).toContain("NOTES")
  expect(out).toContain("The pace is the window's average so far: a projection, not a promise.")
  expect(out).toContain("Usage figures are the providers' own and count all your devices and sessions.")
  expect(out).toContain("Running sessions are not counted here; use /router for them.")
  expect(out).not.toMatch(/https?:|Bearer|sk-|@/)
})

test("formatReport: a cloud source that failed shows its short error on its line", () => {
  const out = formatReport(buildReport(snap({ "claude-agent": p("cloud", "unknown", { detail: "claude usage: HTTP 401" }), basalt: p("local", "ok") }), options({ orchestrator: ORCH })))
  expect(out).toMatch(/^ {2}claude-agent\s+unknown: claude usage: HTTP 401$/m)
})

test("cloud off (config): the first line says so; only local providers and the tier lines", () => {
  const out = formatReport(buildReport(snap({ basalt: p("local", "ok") }, false), options({ orchestrator: ORCH })))
  expect(out.split("\n")[0]).toBe("cloud: off (config)")
  expect(out.split("TIERS")[0]).not.toMatch(/claude-agent|openai/)
  expect(out).toMatch(/^ {2}orchestrator\s+on fallback basalt\/q#xhigh now: claude-agent cloud off, openai cloud off$/m)
})

test("the report object carries the facts for --json: providers with windows, tiers with runwayMs, crossesAt, beforeReset, next", () => {
  const r = buildReport(snap({ "claude-agent": cloud([win("weekly", 60, 0.5, WEEK)]), openai: cloud([win("weekly", 70, 0.5, WEEK)]), basalt: p("local", "ok") }), options({ orchestrator: ORCH }))
  const json = JSON.parse(JSON.stringify(r))
  expect(json.cloud).toBe(true)
  expect(json.providers.find((x: any) => x.id === "claude-agent").windows[0]).toMatchObject({ name: "weekly", usedPct: 60, elapsed: 0.5, pace: 1.2 })
  expect(json.tiers[0]).toMatchObject({ name: "orchestrator", runwayMs: 0.25 * WEEK, crossesAt: NOW + 0.25 * WEEK, beforeReset: true, next: "openai/sol#medium" })
  expect(json.notes).toHaveLength(3)
})

// ---- scripts/consumption.ts end to end (cloud off, a closed local port: no network beyond loopback) ----

test("the script: cloud off → only local lines and tiers, exit 0; a config without a tier router entry → exit 1", () => {
  const dir = mkdtempSync(join(tmpdir(), "consumption-"))
  try {
    const cfg = join(dir, "opencode.jsonc")
    const script = new URL("../scripts/consumption.ts", import.meta.url).pathname
    writeFileSync(cfg, `// invented\n${JSON.stringify({
      providers: { basalt: { settings: { baseURL: "http://127.0.0.1:9/v1" }, models: { q: {} } } },
      plugins: [{ package: "/x/opencode-tier-router", options: { cloud: false, codexHome: join(dir, "codex"), tiers: { mid: { models: ["basalt/q", "openai/sol"] } } } }],
    })}\n`)
    const run = Bun.spawnSync(["bun", script, "--config", cfg], { stdout: "pipe", stderr: "pipe" })
    expect(run.exitCode).toBe(0)
    const out = run.stdout.toString()
    expect(out.startsWith("cloud: off (config)\nPROVIDERS\n  basalt")).toBe(true)
    expect(out).toMatch(/^ {2}basalt\s+down/m)
    expect(out).not.toContain("openai  ")
    expect(out).not.toContain("127.0.0.1")
    const json = Bun.spawnSync(["bun", script, "--config", cfg, "--json"], { stdout: "pipe", stderr: "pipe" })
    expect(JSON.parse(json.stdout.toString()).cloud).toBe(false)

    writeFileSync(cfg, JSON.stringify({ plugins: ["something@1"] }))
    const bad = Bun.spawnSync(["bun", script, "--config", cfg], { stdout: "pipe", stderr: "pipe" })
    expect(bad.exitCode).toBe(1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 20_000)

// ---- tier semantics: a cloud fallback ----

test("TS: a tier on a cloud fallback shows `on fallback <model> now` with why, and the entry it falls back from", () => {
  const five = win("5-hour", 95, 0.5, H5)
  const opts = options({ senior: { models: [{ model: "claude-agent/opus#high", ceiling: 90 }], fallback: [{ model: "openai/sol#medium", ceiling: 90 }, "basalt/q"] } })
  const r = buildReport(snap({ "claude-agent": cloud([five]), openai: cloud([win("weekly", 30, 0.5, WEEK)]), basalt: p("local", "ok") }), opts)
  const t = tierOf(r, "senior")
  expect(t).toMatchObject({ status: "fallback", model: "openai/sol#medium", backAt: five.resetsAt })
  expect(t.text).toBe(`on fallback openai/sol#medium now: claude-agent 5h buffer 95% used until ${formatReset(five.resetsAt!, NOW)}; back at ${formatReset(five.resetsAt!, NOW)}`)
})

test("TS: unknown usage makes a cloud fallback entry with a ceiling unusable, and the report says so", () => {
  const opts = options({ senior: { models: ["basalt/q"], fallback: [{ model: "claude-agent/sonnet#medium", ceiling: 70 }] } })
  const r = buildReport(snap({ "claude-agent": p("cloud", "unknown", { detail: "claude usage: HTTP 500" }), basalt: p("local", "ok") }), opts)
  expect(tierOf(r, "senior").text).toBe("basalt/q now; local, no limit; usage unknown for claude-agent, so unusable: claude-agent/sonnet#medium (ceiling 70)")
})

// ---- pacing in the consumption report ----

test("windows carry the pacing target and mode", () => {
  const r = buildReport(snap({ openai: cloud([win("5-hour", 40, 0.5, H5), win("weekly", 30, 0.3, WEEK)]) }), options({}))
  const view = r.providers.find((pv) => pv.id === "openai")!
  const five = view.windows.find((w) => w.name === "5-hour")!
  expect(five.targetPct).toBe(100)
  expect(five.mode).toBe("normal") // 40 < 80
  const weekly = view.windows.find((w) => w.name === "weekly")!
  expect(five.targetPct).toBe(100)
  expect(weekly.targetPct).toBeCloseTo(80 * 2.1 / 6, 5) // 30% of 7d elapsed = 2.1 days of the 6-day ramp
  expect(weekly.mode).toBe("normal") // 30 <= 28 + 5
})

test("runway: a tier blocked only by the 5-hour buffer comes back at the buffer release", () => {
  const five = win("5-hour", 84, 0.9, H5) // resets in 30 minutes
  const r = buildReport(
    snap({ "claude-agent": cloud([five]), basalt: p("local", "ok") }),
    options({ senior: { models: [{ model: "claude-agent/opus#high", ceiling: 100 }], fallback: "basalt/q#xhigh" } }),
  )
  const t = tierOf(r, "senior")
  expect(t.status).toBe("fallback")
  expect(t.backAt).toBe(five.resetsAt! - 15 * 60_000)
})

// ---- slot attribution: the consumption report is quota/window data only ----

test("attribution: running and stream counts stay out of the consumption report", () => {
  const opts = options({ mid: { models: ["basalt/q#xhigh"] } })
  const plain = snap({ basalt: p("local", "ok"), "corridor-inference": p("local", "ok") })
  const attributed = snap({
    basalt: p("local", "ok", { running: 3, used: 2, hostBusy: 3, source: "host" }),
    "corridor-inference": p("local", "ok", { running: 1, used: 1, hostBusy: 1, source: "host" }),
  })
  expect(formatReport(buildReport(attributed, opts))).toBe(formatReport(buildReport(plain, opts)))
})

// ---- off-hours: the machine is off 23:00-08:00 ----

const NIGHT = "23:00-08:00"
const local = (day: number, h: number, m = 0): number => new Date(2026, 11, day, h, m).getTime()
const until = (name: string, usedPct: number, resetsAt: number, lengthMs: number): UsageWindow => ({ name, usedPct, resetsAt, lengthMs })

test("off-hours: elapsed, pace and the crossing count the hours the machine is on (measured 2026-12-23)", () => {
  // Claude weekly 46.2% at Wed 19:40, window Tue 03:00 to Tue 03:00: 26h40 of 105 usable hours gone.
  const w = until("weekly", 46.2, local(29, 3), WEEK)
  const v = viewWindow(w, local(23, 19, 40), NIGHT)
  expect(v.elapsed).toBeCloseTo((26 + 2 / 3) / 105, 9)
  expect(v.note).toBe("hits-full")
  expect(new Date(v.fullAt!).getHours()).toBeGreaterThanOrEqual(8)
  expect(new Date(v.fullAt!).getHours()).toBeLessThan(23)
  expect(v.lastUsableAt).toBe(local(28, 23))
  expect(viewWindow(w, local(23, 19, 40)).lastUsableAt).toBeUndefined()

  const at = local(23, 19, 40)
  const tiers = { orchestrator: { models: [{ model: "claude-agent/opus#high", ceiling: 80 }], fallback: ["basalt/q"] } }
  const s = (): Snapshot => ({ at, cloud: true, providers: { "claude-agent": cloud([w]), basalt: p("local", "ok") } })
  const asleep = tierOf(buildReport(s(), options(tiers, { offHours: NIGHT })), "orchestrator")
  expect(asleep.crossesAt!).toBeGreaterThan(local(25, 9))
  expect(asleep.crossesAt!).toBeLessThan(local(25, 9, 20))
  const always = tierOf(buildReport(s(), options(tiers)), "orchestrator")
  expect(always.crossesAt!).toBeLessThan(local(25, 2)) // what it said before: the middle of the night
})

test("off-hours: the report names the last usable hour of a night reset and what the pace counts", () => {
  const at = local(24, 12)
  const s: Snapshot = { at, cloud: true, providers: { "claude-agent": cloud([until("weekly", 20, local(29, 3), WEEK)]), openai: cloud([until("weekly", 20, local(28, 12), WEEK)]) } }
  const out = formatReport(buildReport(s, options({}, { offHours: NIGHT })))
  expect(out).toMatch(/claude-agent .*resets Tue 03:00 \(in 4d 15h, last usable Mon 23:00\)/)
  expect(out).toMatch(/openai .*resets Mon 12:00 \(in 4d 0h\)/)
  expect(out).toContain("Pace and runway leave out the off-hours 23:00-08:00")
  expect(formatReport(buildReport(s, options({})))).not.toContain("off-hours")
})

test("off-hours: a window that lies wholly in the night still gives finite numbers", () => {
  const w = until("5-hour", 30, local(25, 5, 30), H5) // 00:30-05:30
  const during = viewWindow(w, local(25, 2), NIGHT) // working late: the machine is on, so the wall clock counts
  expect(during.elapsed).toBeCloseTo(0.3, 9)
  expect(during.projectedPct).toBeCloseTo(100, 6)
  const stale = viewWindow(w, local(25, 8, 30), NIGHT) // read before its refresh the next morning
  expect(stale.elapsed).toBe(1)
  expect(stale.pace).toBeCloseTo(0.3, 9)
})

test("off-hours: a reset later the same night is not announced as last usable in the past", () => {
  const w = until("weekly", 90, local(29, 3), WEEK)
  expect(viewWindow(w, local(28, 22), NIGHT).lastUsableAt).toBe(local(28, 23))
  expect(viewWindow(w, local(29, 0, 30), NIGHT).lastUsableAt).toBeUndefined()
})

test("off-hours: work begun before 08:00 keeps counting after 08:00", () => {
  // 5-hour window 07:00-12:00 at a steady 16%/h: always heading for 80%, never a false alarm.
  for (const [h, m] of [[7, 59], [8, 0], [8, 15], [9, 0], [11, 0]] as const) {
    const at = local(24, h, m)
    const used = (16 * (at - local(24, 7))) / H
    const w = until("5-hour", used, local(24, 12), H5)
    expect(viewWindow(w, at, NIGHT).projectedPct).toBeCloseTo(80, 6)
  }
})

test("off-hours: late work's crossing time counts tonight as on, and the report's target knows the nights", () => {
  // 22:30-03:30, 40% at 23:30: 100% comes 1.5 h later, at 01:00, not the next morning.
  const v = viewWindow(until("5-hour", 40, local(25, 3, 30), H5), local(24, 23, 30), NIGHT)
  expect(v.fullAt).toBeCloseTo(local(25, 1), 0)
  const s: Snapshot = { at: local(28, 8), cloud: true, providers: { openai: cloud([until("weekly", 50, local(29, 3), WEEK)]) } }
  expect(buildReport(s, options({}, { offHours: NIGHT })).providers[0]!.windows[0]!.targetPct).toBeCloseTo(80, 9)
})
