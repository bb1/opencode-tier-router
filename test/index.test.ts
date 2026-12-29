import { afterEach, afterAll, beforeEach, expect, mock, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import plugin from "../src/index.ts"
import { sharedContexts } from "../src/contexts.ts"
import { sharedPlacements } from "../src/sessions.ts"

// A fake plugin context with just what setup uses. No OpenCode, no network: `fetch` is stubbed.

type Hook = (event: any) => Promise<void> | void
type Session = { id: string; parentID?: string; model?: { providerID: string; id: string; variant?: string } }

// Test safety: no case may ever create the real consumption DB (~/.local/share/opencode-tier-router).
// Every setup that does not pass an explicit historyPath gets a unique temp one.
const TEMP_HISTORY = mkdtempSync(join(tmpdir(), "tier-router-history-index-"))
const CLEANUP_DIRS: string[] = [TEMP_HISTORY]
afterAll(() => {
  for (const d of CLEANUP_DIRS.splice(0)) rmSync(d, { recursive: true, force: true })
})
let tempHistorySeq = 0

/** An event subscription that yields nothing and never returns (a live but quiet stream). */
async function* emptyAsyncIterable(): AsyncIterable<unknown> {
  await new Promise<never>(() => {})
}

function fakeContext(opts: {
  options: unknown; models: string[]; sessions: Record<string, Session>; baseURLs: Record<string, string | undefined>; loggedIn?: boolean
  subagent?: false | { execute?: (input: any, context: any) => any }
  eventSubscribe?: () => AsyncIterable<unknown>
}) {
  const options: Record<string, unknown> = { ...(opts.options as Record<string, unknown>) }
  if (options.historyPath === undefined) options.historyPath = join(TEMP_HISTORY, `db-${tempHistorySeq++}.sqlite`)
  const hooks: Record<string, Hook> = {}
  const added: { provider?: any; tool?: any; command?: any } = {}
  const storage = new Map<string, unknown>()
  const calls = { switchModel: [] as unknown[], synthetic: [] as any[], prompt: [] as any[], sessionGet: 0, providerGet: [] as string[], removed: [] as string[], context: [] as string[], modelList: 0, entries: [] as any[], sessionList: 0 }
  const contexts: Record<string, { id: string; type: string }[]> = {} // sessionID → stored messages
  const skills = new Map<string, any>() // the host's skill registry
  const skillEditor = {
    list: () => [...skills.values()],
    get: (id: string) => skills.get(id),
    add: (s: any) => void skills.set(s.id, s),
    update: () => {},
    remove: (id: string) => void skills.delete(id),
  }
  // The host's tool registry. Seeded with a `subagent` tool unless a test opts out, so the
  // plugin's subagent wrapper finds it; `subagent: { execute }` controls what the original does.
  const tools = new Map<string, any>()
  if (opts.subagent !== false) {
    tools.set("subagent", {
      name: "subagent",
      execute: (opts.subagent as { execute?: (i: any, c: any) => any } | undefined)?.execute ?? (async () => ({ output: { sessionID: "seed" }, content: [] })),
    })
  }
  const toolEditor = {
    list: () => [...tools.values()],
    get: (id: string) => tools.get(id),
    add: (t: any) => { tools.set(t.name, t); added.tool = t },
    update: (id: string, fn: (t: any) => void) => { const t = tools.get(id); if (t) fn(t) },
    remove: (id: string) => void tools.delete(id),
  }
  const reg = { dispose: async () => {} }
  const ctx = {
    options,
    provider: {
      transform: async (cb: (e: any) => void) => (cb({ add: (p: any) => (added.provider = p) }), reg),
      get: async ({ providerID }: { providerID: string }) => {
        calls.providerGet.push(providerID)
        return { location: {}, data: { id: providerID, settings: { baseURL: opts.baseURLs[providerID] } } }
      },
    },
    model: {
      list: async () => (calls.modelList++, { location: {}, data: opts.models.map((s) => ({ providerID: s.split("/")[0], id: s.slice(s.indexOf("/") + 1) })) }),
    },
    integration: {
      connection: {
        active: async (id: string) => (opts.loggedIn ? { integrationID: id } : undefined),
        resolve: async () => (opts.loggedIn ? { type: "key", key: "test-key" } : undefined),
      },
    },
    storage: {
      get: async (k: string) => storage.get(k),
      set: async (k: string, v: unknown) => void storage.set(k, v),
      remove: async (k: string) => void storage.delete(k),
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        calls.sessionGet++
        const s = opts.sessions[sessionID]
        if (!s) throw new Error(`session ${sessionID} not found`)
        return s
      },
      // OpenCode's own list of sessions, newest first; empty by default, tests set their own
      list: async (_input: { limit: number; order: "desc"; cursor?: string }): Promise<{ data: readonly unknown[]; cursor: { next?: string | null } }> => {
        calls.sessionList++
        return { data: [], cursor: { next: null } }
      },
      switchModel: async (input: { sessionID: string; model: Session["model"] }) => {
        calls.switchModel.push(input)
        opts.sessions[input.sessionID]!.model = input.model
      },
      synthetic: async (input: any) => void calls.synthetic.push(input),
      prompt: async (input: any) => void calls.prompt.push(input),
      remove: async ({ sessionID }: { sessionID: string }) => void calls.removed.push(sessionID),
      context: async ({ sessionID }: { sessionID: string }) => (calls.context.push(sessionID), contexts[sessionID] ?? []),
      instructions: {
        entry: {
          put: async (input: any) => void calls.entries.push({ op: "put", ...input }),
          remove: async (input: any) => void calls.entries.push({ op: "remove", ...input }),
          list: async () => [],
        },
      },
      hook: async (name: string, cb: Hook) => ((hooks[`session.${name}`] = cb), reg),
    },
    tool: {
      hook: async (name: string, cb: Hook) => ((hooks[`tool.${name}`] = cb), reg),
      transform: async (cb: (e: any) => void) => (cb(toolEditor), reg),
    },
    command: { transform: async (cb: (e: any) => void) => (cb({ add: (c: any) => (added.command = c) }), reg) },
    skill: { transform: async (cb: (e: any) => void) => (cb(skillEditor), reg) },
    event: { subscribe: opts.eventSubscribe ?? (() => emptyAsyncIterable()) },
  }
  return { ctx, hooks, added, storage, calls, contexts, skills, skillEditor, tools }
}

const OPTIONS = {
  cloud: false,
  codexHome: "/nonexistent/tier-router-test/codex",
  tiers: {
    mid: { models: ["basalt/q#xhigh", "basalt/typo"] },
    senior: { models: ["openai/sol"], fallback: "basalt/q" },
  },
}

let alive = true
const realFetch = globalThis.fetch
const realError = console.error
let logged: unknown[][] = []

beforeEach(() => {
  alive = true
  logged = []
  sharedPlacements().clear() // the map is process-wide: a placement of one test must not leak into the next
  sharedContexts().clear() // likewise: a step size of one test must not leak into the next
  globalThis.fetch = mock(async () => new Response("{}", { status: alive ? 200 : 503 })) as unknown as typeof fetch
  console.error = (...args: unknown[]) => void logged.push(args)
})
afterEach(() => {
  globalThis.fetch = realFetch
  console.error = realError
})

async function load(
  sessions: Record<string, Session>,
  extra: { options?: unknown; baseURLs?: Record<string, string | undefined>; loggedIn?: boolean; models?: string[]; subagent?: false | { execute?: (input: any, context: any) => any }; eventSubscribe?: () => AsyncIterable<unknown> } = {},
) {
  const f = fakeContext({
    options: extra.options ?? OPTIONS,
    models: extra.models ?? ["basalt/q", "openai/sol"],
    sessions,
    baseURLs: extra.baseURLs ?? { basalt: "http://basalt.test/v1" },
    loggedIn: extra.loggedIn,
    subagent: extra.subagent,
    eventSubscribe: extra.eventSubscribe,
  })
  const cleanup = await plugin.setup(f.ctx as any)
  if (typeof cleanup === "function") (f as unknown as { cleanup?: () => void }).cleanup = cleanup
  return f
}
const fetched = () => (globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls.map((c) => String(c[0]))

test("registers provider tier with one model per configured tier on a closed port", async () => {
  const { added } = await load({})
  expect(added.provider.info.id).toBe("tier")
  expect(added.provider.info.settings.baseURL).toBe("http://127.0.0.1:9/v1")
  expect(added.provider.models.map((m: any) => [m.providerID, m.id, m.name])).toEqual([
    ["tier", "mid", "mid"],
    ["tier", "senior", "senior"],
  ])
})

test("a session on tier/mid is switched to the local model in its prompt hook", async () => {
  const { hooks, calls } = await load({ s1: { id: "s1", model: { providerID: "tier", id: "mid" } } })
  await hooks["session.prompt"]!({ sessionID: "s1" })
  expect(calls.switchModel).toEqual([{ sessionID: "s1", model: { providerID: "basalt", id: "q", variant: "xhigh" } }])
})

test("a refusal reaches the caller unchanged", async () => {
  alive = false
  const { hooks } = await load({ s1: { id: "s1", model: { providerID: "tier", id: "mid" } } })
  await expect(hooks["session.prompt"]!({ sessionID: "s1" })).rejects.toThrow(/^mid unavailable: basalt down/)
})

test("an unknown tier reaches the caller unchanged", async () => {
  const { hooks } = await load({ s1: { id: "s1", model: { providerID: "tier", id: "huge" } } })
  await expect(hooks["session.prompt"]!({ sessionID: "s1" })).rejects.toThrow(/^unknown tier "huge"$/)
})

test("any other failure on a tier session becomes `tier router failed: …`", async () => {
  const f = await load({ s1: { id: "s1", model: { providerID: "tier", id: "mid" } } })
  f.ctx.session.switchModel = async () => {
    throw new Error("boom at https://host.test/x")
  }
  await expect(f.hooks["session.prompt"]!({ sessionID: "s1" })).rejects.toThrow("tier router failed: Error: boom at <url>")
})

test("a plugin fault on a session that is not on a tier model does not block its prompt", async () => {
  const f = await load({ s2: { id: "s2", model: { providerID: "basalt", id: "q" } } })
  f.ctx.storage.get = async () => {
    throw new Error("storage down")
  }
  await f.hooks["session.prompt"]!({ sessionID: "s2" })
  expect(logged).toEqual([["[tier-router]", "routing failed:", "Error: storage down"]])
})

test("a session the router cannot even read is not blocked", async () => {
  const { hooks } = await load({})
  await hooks["session.prompt"]!({ sessionID: "missing" })
  expect(logged).toHaveLength(1)
})

test("retries on provider tier are vetoed; others are left alone", async () => {
  const { hooks } = await load({})
  const tierEvent: { model: object; error: object; decision: { retry: boolean; delay?: number } } = {
    model: { providerID: "tier", id: "mid" },
    error: { type: "x", message: "refused" },
    decision: { retry: true, delay: 500 },
  }
  await hooks["session.retry"]!(tierEvent)
  expect(tierEvent.decision).toEqual({ retry: false })
  const other = { model: { providerID: "basalt", id: "q" }, error: { type: "x", message: "refused" }, decision: { retry: true, delay: 500 } }
  await hooks["session.retry"]!(other)
  expect(other.decision).toEqual({ retry: true, delay: 500 })
})

test("the routing line is prepended to the completed subagent result of that child session", async () => {
  const { hooks } = await load({ child: { id: "child", parentID: "p", model: { providerID: "tier", id: "mid" } } })
  await hooks["session.prompt"]!({ sessionID: "child" })
  const event = {
    tool: "subagent",
    status: "completed",
    result: { output: { sessionID: "child" }, content: [{ type: "text", text: "done" }], metadata: {} },
  }
  await hooks["tool.execute.after"]!(event)
  expect(event.result.content).toEqual([
    { type: "text", text: "[router] mid → basalt/q#xhigh (basalt 0 running)" },
    { type: "text", text: "done" },
  ])
  expect(event.result.metadata).toEqual({})
})

// ---- The subagent execute wrapper: a refused launch is a tool error, not a turn-ender ----

test("the subagent tool's execute is replaced by a different function that forwards input and context and returns the original's result", async () => {
  const seen: unknown[][] = []
  const original = async (input: unknown, context: unknown) => {
    seen.push([input, context])
    return { output: { sessionID: "c1" }, content: "ok" }
  }
  const { tools } = await load({}, { subagent: { execute: original } })
  const wrapped = tools.get("subagent").execute
  // A different function reference is the whole point: it is what routes the call through
  // OpenCode's promise adapter, which converts a rejection into a Tool.Error for that call alone.
  expect(wrapped).not.toBe(original)
  const input = { agent: "mid" }
  const context = { signal: undefined }
  expect(await wrapped(input, context)).toEqual({ output: { sessionID: "c1" }, content: "ok" })
  expect(seen).toEqual([[input, context]]) // forwarded unchanged
})

test("a rejection of the original subagent execute comes out with the same message", async () => {
  const msg = "mid unavailable: all local slots busy: basalt 3/3, corridor-inference 1/1"
  const rejecting = () => Promise.reject(new Error(msg))
  const { tools } = await load({}, { subagent: { execute: rejecting } })
  const wrapped = tools.get("subagent").execute
  expect(wrapped).not.toBe(rejecting)
  await expect(wrapped({}, {})).rejects.toThrow(msg)
})

test("with no subagent tool: setup completes, router_status registers, and the warning is logged once across rebuilds", async () => {
  const mkNoSubagent = () =>
    fakeContext({ options: OPTIONS, models: ["basalt/q", "openai/sol"], sessions: {}, baseURLs: { basalt: "http://basalt.test/v1" }, subagent: false })
  const f1 = mkNoSubagent()
  await plugin.setup(f1.ctx as any) // first load
  const f2 = mkNoSubagent()
  await plugin.setup(f2.ctx as any) // a rebuild
  expect(f1.added.tool.name).toBe("router_status") // setup completed and still registered the status tool
  const warnings = logged.filter((l) => String(l[1] ?? "").includes("no subagent tool"))
  expect(warnings).toHaveLength(1) // once, not once per rebuild
})

test("router_status lists providers, tiers and the dropped entry as a warning", async () => {
  const { added } = await load({})
  expect(added.tool.name).toBe("router_status")
  const { content } = await added.tool.execute({}, {})
  expect(content).toMatch(/^basalt\s+ok\s+running 0$/m)
  expect(content).toMatch(/^mid → basalt\/q#xhigh \(/m)
  expect(content).toContain('warnings:\n  tier "mid": "basalt/typo" is not in the model registry; entry skipped')
})

const ASK = "Show me this tier router status exactly as it is, in a code block, with no commentary and no tool calls:\n\n"

test("/router posts the status through session.prompt with the invocation's delivery; no synthetic", async () => {
  const { added, calls } = await load({})
  expect(added.command.name).toBe("router")
  await added.command.execute({ sessionID: "s1", prompt: { text: "" }, delivery: "queue" })
  expect(calls.synthetic).toEqual([])
  expect(calls.prompt).toHaveLength(1)
  expect(calls.prompt[0].sessionID).toBe("s1")
  expect(calls.prompt[0].delivery).toBe("queue")
  expect(calls.prompt[0].text).toStartWith(`${ASK}cloud: off\nbasalt`)
  expect(calls.prompt[0].text).toMatch(/^mid → basalt\/q#xhigh \(basalt 0 running\)$/m)
})

test("/router cloud on switches cloud; the status is preceded by `cloud switched on`", async () => {
  const { added, calls } = await load({})
  await added.command.execute({ sessionID: "s1", prompt: { text: "cloud on" }, delivery: "steer" })
  expect(calls.synthetic).toEqual([])
  expect(calls.prompt).toHaveLength(1)
  expect(calls.prompt[0].delivery).toBe("steer")
  expect(calls.prompt[0].text).toStartWith(`${ASK}cloud switched on\ncloud: on\n`)
  // openai has no login in this fake, so senior uses its fallback, and says why
  expect(calls.prompt[0].text).toMatch(/^senior → basalt\/q \(fallback: openai no login\)$/m)
})

test("/router cloud off switches cloud off; the status is preceded by `cloud switched off`", async () => {
  const { added, calls } = await load({}, { options: { ...OPTIONS, cloud: true } })
  await added.command.execute({ sessionID: "s1", prompt: { text: "cloud off" }, delivery: "steer" })
  expect(calls.prompt[0].text).toStartWith(`${ASK}cloud switched off\ncloud: off\n`)
  const { content } = await added.tool.execute({}, {}) // the switch stays in force
  expect(content).toStartWith("cloud: off\n")
})

test("/router whose status cannot be built posts `tier router status failed: <short error>`", async () => {
  const status = await import("../src/status.ts")
  const realFormat = status.formatStatus
  mock.module("../src/status.ts", () => ({ ...status, formatStatus: () => { throw new Error("bad at https://host.test/x") } }))
  try {
    const { added, calls } = await load({})
    await added.command.execute({ sessionID: "s1", prompt: { text: "cloud off" }, delivery: "steer" })
    expect(calls.synthetic).toEqual([])
    expect(calls.prompt.map((c: any) => c.text)).toEqual([`${ASK}cloud switched off\ntier router status failed: Error: bad at <url>`])
  } finally {
    mock.module("../src/status.ts", () => ({ ...status, formatStatus: realFormat }))
  }
})

test("/router: a failing session.prompt is logged, never thrown", async () => {
  const f = await load({})
  f.ctx.session.prompt = async () => { throw new Error("prompt rejected") }
  await f.added.command.execute({ sessionID: "s1", prompt: { text: "" }, delivery: "steer" })
  expect(logged).toEqual([["[tier-router]", "/router failed:", "Error: prompt rejected"]])
})

// ---- Task 7 fix round ----

test("tier session whose record cannot be written fails as `tier router failed: …`; no switch; one session read (I1)", async () => {
  const f = await load({ s1: { id: "s1", model: { providerID: "tier", id: "mid" } } })
  f.ctx.storage.set = async () => {
    throw new Error("store full")
  }
  await expect(f.hooks["session.prompt"]!({ sessionID: "s1" })).rejects.toThrow(/^tier router failed: Error: store full$/)
  expect(f.calls.switchModel).toEqual([])
  expect(f.calls.sessionGet).toBe(1)
  expect(logged).toEqual([["[tier-router]", "routing failed:", "Error: store full"]])
})

test("a refusal is rethrown as the very RouterRefusal, without a log line (I1)", async () => {
  alive = false
  const { hooks } = await load({ s1: { id: "s1", model: { providerID: "tier", id: "mid" } } })
  const err = await Promise.resolve(hooks["session.prompt"]!({ sessionID: "s1" })).then(() => undefined, (e: unknown) => e)
  expect((err as Error).name).toBe("RouterRefusal")
  expect(logged).toEqual([])
})

test("a local base URL missing at setup is read when the probe runs, so the provider heals (F4)", async () => {
  const baseURLs: Record<string, string | undefined> = { basalt: undefined }
  const { added, calls } = await load({}, { baseURLs })
  expect(calls.providerGet).toEqual([]) // nothing resolved at setup
  baseURLs.basalt = "http://basalt.test/v1"
  const { content } = await added.tool.execute({}, {})
  expect(content).toMatch(/^basalt\s+ok\s+running 0$/m)
  expect(fetched()).toEqual(["http://basalt.test/v1/models"])
})

test("a local provider without a base URL is shown down (F4)", async () => {
  const { added } = await load({}, { baseURLs: {} })
  const { content } = await added.tool.execute({}, {})
  expect(content).toMatch(/^basalt\s+down\s+running 0/m)
  expect(fetched()).toEqual([])
})

const CLOUDY = {
  cloud: false,
  codexHome: "/nonexistent/tier-router-test/codex",
  tiers: {
    mid: { models: ["basalt/q"] },
    principal: {
      models: ["openai/sol", { model: "openrouter/x", overflow: true }],
      fallback: { model: "basalt/q", onlyWhenCloudOff: true },
    },
  },
}

test("cloud: false → fetch only reaches local base URLs, though cloud logins exist (F6)", async () => {
  const f = await load(
    { s1: { id: "s1", model: { providerID: "tier", id: "principal" } } },
    { options: CLOUDY, loggedIn: true, models: ["basalt/q", "openai/sol", "openrouter/x"] },
  )
  await f.hooks["session.prompt"]!({ sessionID: "s1" })
  await f.added.tool.execute({}, {})
  await f.added.command.execute({ sessionID: "s1", prompt: { text: "" }, delivery: "steer" })
  expect(f.calls.switchModel).toEqual([{ sessionID: "s1", model: { providerID: "basalt", id: "q" } }])
  expect(fetched().length).toBeGreaterThan(0)
  expect(fetched().every((u) => u.startsWith("http://basalt.test/v1/"))).toBe(true)
  expect(f.calls.prompt[0].text).toStartWith(`${ASK}cloud: off\n`)
})

// ---- Task 8 live findings ----

test("the registry is incomplete during setup: entries are checked when a prompt is routed, not at load (live)", async () => {
  // Live on 2.5.1, model.list() in setup lists only OpenCode's built-in models; config providers appear later.
  const models: string[] = []
  const f = await load({ s1: { id: "s1", model: { providerID: "tier", id: "mid" } } }, { models })
  models.push("basalt/q", "openai/sol")
  await f.hooks["session.prompt"]!({ sessionID: "s1" })
  expect(f.calls.switchModel).toEqual([{ sessionID: "s1", model: { providerID: "basalt", id: "q", variant: "xhigh" } }])
  const { content } = await f.added.tool.execute({}, {})
  expect(content).toMatch(/^mid → basalt\/q#xhigh \(/m)
  expect(content).toContain('warnings:\n  tier "mid": "basalt/typo" is not in the model registry; entry skipped')
  expect(content).not.toContain("tier dropped")
})

test("registry warnings are replaced by each check, not accumulated (live)", async () => {
  const models = ["basalt/q", "openai/sol"]
  const f = await load({}, { models })
  await f.added.tool.execute({}, {})
  models.push("basalt/typo")
  const { content } = await f.added.tool.execute({}, {})
  expect(content).not.toContain("warnings:")
})

test("a cloud provider whose entries are all missing from the registry is neither read nor listed (live)", async () => {
  // Live: claude-agent was configured but not in the isolated registry, yet its usage was read.
  const f = await load({}, { options: { ...CLOUDY, cloud: true }, loggedIn: true, models: ["basalt/q", "openai/sol"] })
  const { content } = await f.added.tool.execute({}, {})
  expect(fetched().some((u) => u.startsWith("https://openrouter.ai/"))).toBe(false)
  expect(content).not.toMatch(/^openrouter /m)
  expect(content).toContain('"openrouter/x" is not in the model registry')
})

test("a refused child session is removed through session.remove (live: it lingered)", async () => {
  alive = false
  const { hooks, calls } = await load({ child: { id: "child", parentID: "p", model: { providerID: "tier", id: "mid" } } })
  await expect(hooks["session.prompt"]!({ sessionID: "child", messageID: "msg_1" })).rejects.toThrow(/^mid unavailable: basalt down/)
  expect(calls.context).toEqual(["child"])
  expect(calls.removed).toEqual(["child"])
})

test("I1: history is read from session.context; the admitted prompt alone is not history", async () => {
  alive = false
  const f = await load({ child: { id: "child", parentID: "p", model: { providerID: "tier", id: "mid" } } })
  f.contexts.child = [{ id: "msg_1", type: "user" }]
  await expect(f.hooks["session.prompt"]!({ sessionID: "child", messageID: "msg_1" })).rejects.toThrow(/^mid unavailable: /)
  expect(f.calls.removed).toEqual(["child"])
})

test("I1: a refused child with stored messages is kept", async () => {
  alive = false
  const f = await load({ child: { id: "child", parentID: "p", model: { providerID: "tier", id: "mid" } } })
  f.contexts.child = [{ id: "msg_0", type: "user" }, { id: "msg_a", type: "assistant" }]
  await expect(f.hooks["session.prompt"]!({ sessionID: "child", messageID: "msg_1" })).rejects.toThrow(/^mid unavailable: /)
  expect(f.calls.removed).toEqual([])
})

test("I1: a refused child whose context cannot be read is kept", async () => {
  alive = false
  const f = await load({ child: { id: "child", parentID: "p", model: { providerID: "tier", id: "mid" } } })
  f.ctx.session.context = async () => { throw new Error("no context") }
  await expect(f.hooks["session.prompt"]!({ sessionID: "child", messageID: "msg_1" })).rejects.toThrow(/^mid unavailable: /)
  expect(f.calls.removed).toEqual([])
})

test("control: the same setup with cloud on does contact the cloud usage endpoint (F6)", async () => {
  const f = await load({}, { options: { ...CLOUDY, cloud: true }, loggedIn: true, models: ["basalt/q", "openai/sol", "openrouter/x"] })
  await f.added.tool.execute({}, {})
  expect(fetched().some((u) => u.startsWith("https://openrouter.ai/"))).toBe(true)
})

// ---- Task 8 review F2/F3/F4: the registry check ----

const NOT_IN_REGISTRY = "mid unavailable: its models are not in the model registry right now"

test("F3: a session that is not tier-managed makes no registry call at all", async () => {
  const f = await load({ s2: { id: "s2", model: { providerID: "basalt", id: "q" } } })
  await f.hooks["session.prompt"]!({ sessionID: "s2", messageID: "m1" })
  await f.hooks["session.prompt"]!({ sessionID: "s2", messageID: "m2" })
  expect(f.calls.modelList).toBe(0)
  expect(fetched()).toEqual([])
})

test("F2: a short registry read leaves a recorded session untouched; the tier session is refused; both recover", async () => {
  const models = ["basalt/q", "openai/sol"]
  const f = await load({
    tierS: { id: "tierS", model: { providerID: "tier", id: "mid" } },
    rec: { id: "rec", model: { providerID: "tier", id: "mid" } },
  }, { models })
  await f.hooks["session.prompt"]!({ sessionID: "rec" }) // routed: record written, now on basalt/q#xhigh
  const record = f.storage.get("session/rec")
  expect(record).toMatchObject({ tier: "mid", current: { providerID: "basalt", id: "q", variant: "xhigh" } })

  models.length = 0 // the registry lists nothing for a while
  await f.hooks["session.prompt"]!({ sessionID: "rec" })
  expect(f.storage.get("session/rec")).toEqual(record)
  expect(f.calls.switchModel).toHaveLength(1)
  await expect(f.hooks["session.prompt"]!({ sessionID: "tierS" })).rejects.toThrow(NOT_IN_REGISTRY)

  models.push("basalt/q", "openai/sol")
  await f.hooks["session.prompt"]!({ sessionID: "tierS" })
  expect(f.calls.switchModel).toHaveLength(2)
  await f.hooks["session.prompt"]!({ sessionID: "rec" })
  expect(f.storage.get("session/rec")).toEqual(record)
})

test("F3: a failing registry read keeps the previous checked result; status says the check failed", async () => {
  const f = await load({ s1: { id: "s1", model: { providerID: "tier", id: "mid" } } })
  await f.added.tool.execute({}, {}) // one good check
  f.ctx.model.list = async () => { throw new Error("registry down") }
  await f.hooks["session.prompt"]!({ sessionID: "s1" })
  expect(f.calls.switchModel).toHaveLength(1)
  const { content } = await f.added.tool.execute({}, {})
  expect(content).toMatch(/^mid → basalt\/q#xhigh/m)
  expect(content).toContain('tier "mid": "basalt/typo" is not in the model registry; entry skipped') // previous warnings kept
  expect(content).toContain("model registry check failed (Error: registry down); the previous check stays in force")
})

test("F3: a registry read that hangs is abandoned after 5 s and the previous result is used", async () => {
  const f = await load({ s1: { id: "s1", model: { providerID: "tier", id: "mid" } } })
  await f.added.tool.execute({}, {})
  f.ctx.model.list = () => new Promise(() => {})
  const t0 = performance.now() // monotonic: the timeouts under test are monotonic too, and a wall-clock step would fake a slow timer
  await f.hooks["session.prompt"]!({ sessionID: "s1" })
  const took = performance.now() - t0
  expect(took).toBeGreaterThanOrEqual(4_900)
  expect(took).toBeLessThan(6_500)
  expect(f.calls.switchModel).toHaveLength(1)
}, 10_000)

test("F4: until one registry check succeeds, no tier is available and no cloud source is read", async () => {
  const f = await load(
    { s1: { id: "s1", model: { providerID: "tier", id: "mid" } } },
    { options: { ...CLOUDY, cloud: true }, loggedIn: true, models: ["basalt/q", "openai/sol", "openrouter/x"] },
  )
  f.ctx.model.list = async () => { throw new Error("registry down") }
  await expect(f.hooks["session.prompt"]!({ sessionID: "s1" })).rejects.toThrow(NOT_IN_REGISTRY)
  const { content } = await f.added.tool.execute({}, {})
  expect(fetched()).toEqual([])
  expect(content).toStartWith("cloud: on\n")
  expect(content).not.toMatch(/^(basalt|openai|openrouter) /m)
  expect(content).toContain("model registry not read yet (Error: registry down); no tier is available until it is")
  expect(f.calls.switchModel).toEqual([])
})

// ---- final review A6 ----

test("A6: a prompt on a local-only tier reads no cloud source; status reads all of them", async () => {
  const f = await load(
    { s1: { id: "s1", model: { providerID: "tier", id: "mid" } } },
    { options: { ...CLOUDY, cloud: true }, loggedIn: true, models: ["basalt/q", "openai/sol", "openrouter/x"] },
  )
  await f.hooks["session.prompt"]!({ sessionID: "s1" })
  expect(f.calls.switchModel).toEqual([{ sessionID: "s1", model: { providerID: "basalt", id: "q" } }])
  expect(fetched()).toEqual(["http://basalt.test/v1/models"])
  const { content } = await f.added.tool.execute({}, {})
  expect(fetched().some((u) => u.startsWith("https://openrouter.ai/"))).toBe(true)
  expect(content).toMatch(/^openrouter /m)
})

// ---- final review A2 ----

test("A2: a tier whose cloud entries are missing from the registry refuses while cloud is on instead of using its onlyWhenCloudOff fallback", async () => {
  const f = await load(
    { s1: { id: "s1", model: { providerID: "tier", id: "principal" } } },
    { options: { ...CLOUDY, cloud: true }, loggedIn: true, models: ["basalt/q"] },
  )
  await expect(f.hooks["session.prompt"]!({ sessionID: "s1" })).rejects.toThrow(
    "principal unavailable: openai/sol not in the model registry, openrouter/x not in the model registry, fallback basalt/q only when cloud is off",
  )
  expect(f.calls.switchModel).toEqual([])
})

// ---- final review A7 ----

test("A7: /router cloud off survives a plugin reload over the same storage", async () => {
  const f = await load({}, { options: { ...OPTIONS, cloud: true } })
  await f.added.command.execute({ sessionID: "s1", prompt: { text: "cloud off" }, delivery: "steer" })
  const g = fakeContext({ options: { ...OPTIONS, cloud: true }, models: ["basalt/q", "openai/sol"], sessions: {}, baseURLs: { basalt: "http://basalt.test/v1" } })
  g.ctx.storage = f.ctx.storage // the plugin's storage outlives a reload
  await plugin.setup(g.ctx as any)
  const { content } = await g.added.tool.execute({}, {})
  expect(content).toStartWith("cloud: off\n")
})

// ---- final review A4 ----

test("A4: status counts managed sessions; a hand-picked release is logged and uncounted", async () => {
  const sessions: Record<string, Session> = { s1: { id: "s1", model: { providerID: "tier", id: "mid" } } }
  const f = await load(sessions)
  await f.hooks["session.prompt"]!({ sessionID: "s1" })
  expect((await f.added.tool.execute({}, {})).content).toMatch(/^managed sessions: 1$/m)
  sessions.s1!.model = { providerID: "openai", id: "sol" }
  await f.hooks["session.prompt"]!({ sessionID: "s1" })
  expect(logged.filter(([line]) => String(line).includes("released"))).toEqual([
    ["[tier-router] released session s1: model changed by hand (recorded basalt/q#xhigh, session on openai/sol)"],
  ])
  expect((await f.added.tool.execute({}, {})).content).toMatch(/^managed sessions: 0$/m)
})

// ---- final review A5: a primary session's route is logged ----
// Live on 2.5.1, a synthetic message posted from the prompt hook is stored before the prompt and sent
// to the model, but neither the TUI nor mini shows it; so the line is logged, and nothing is posted.

test("A5: a primary session's first route logs one line and posts nothing; a sticky prompt logs none", async () => {
  const { hooks, calls } = await load({ s1: { id: "s1", model: { providerID: "tier", id: "mid" } } })
  await hooks["session.prompt"]!({ sessionID: "s1" })
  expect(logged).toEqual([["[tier-router] session s1: [router] mid → basalt/q#xhigh (basalt 0 running)"]])
  await hooks["session.prompt"]!({ sessionID: "s1" })
  expect(logged).toHaveLength(1)
  expect(calls.synthetic).toEqual([])
  expect(calls.prompt).toEqual([])
})

test("A5: a primary session on its fallback is logged on every prompt (a fallback is never silent)", async () => {
  const { hooks } = await load({ s1: { id: "s1", model: { providerID: "tier", id: "senior" } } })
  await hooks["session.prompt"]!({ sessionID: "s1" })
  await hooks["session.prompt"]!({ sessionID: "s1" })
  expect(logged).toEqual([
    ["[tier-router] session s1: [router] senior → basalt/q (fallback: openai cloud off)"],
    ["[tier-router] session s1: [router] senior → basalt/q (fallback: openai cloud off)"],
  ])
})

test("A5: a child session is not logged (its line goes on the subagent result)", async () => {
  const { hooks, calls } = await load({ child: { id: "child", parentID: "p", model: { providerID: "tier", id: "mid" } } })
  await hooks["session.prompt"]!({ sessionID: "child" })
  expect(logged).toEqual([])
  expect(calls.synthetic).toEqual([])
})

// ---- a primary session's route is given to the model as a context entry ----

const ENTRY_MID = 'This session uses tier "mid", currently served by basalt/q#xhigh.'

test("CE: a primary session's first route puts the tier-router entry; a sticky prompt does not rewrite it; the log line stays", async () => {
  const { hooks, calls } = await load({ s1: { id: "s1", model: { providerID: "tier", id: "mid" } } })
  await hooks["session.prompt"]!({ sessionID: "s1" })
  expect(calls.entries).toEqual([{ op: "put", sessionID: "s1", key: "tier-router", value: ENTRY_MID }])
  expect(logged).toEqual([["[tier-router] session s1: [router] mid → basalt/q#xhigh (basalt 0 running)"]])
  await hooks["session.prompt"]!({ sessionID: "s1" })
  expect(calls.entries).toHaveLength(1)
})

test("CE: a primary session on its fallback gets the fallback text on each prompt", async () => {
  const { hooks, calls } = await load({ s1: { id: "s1", model: { providerID: "tier", id: "senior" } } })
  await hooks["session.prompt"]!({ sessionID: "s1" })
  await hooks["session.prompt"]!({ sessionID: "s1" })
  const value =
    'This session uses tier "senior", currently served by the local fallback basalt/q because openai cloud off. ' +
    "Answers may be weaker than usual for this tier; say so when it matters."
  expect(calls.entries).toEqual([
    { op: "put", sessionID: "s1", key: "tier-router", value },
    { op: "put", sessionID: "s1", key: "tier-router", value },
  ])
})

test("CE: a child session gets no entry", async () => {
  const { hooks, calls } = await load({ child: { id: "child", parentID: "p", model: { providerID: "tier", id: "mid" } } })
  await hooks["session.prompt"]!({ sessionID: "child" })
  expect(calls.entries).toEqual([])
})

test("CE: releasing a primary session (model picked by hand) removes the entry; a released child gets no call", async () => {
  const sessions: Record<string, Session> = {
    s1: { id: "s1", model: { providerID: "tier", id: "mid" } },
    child: { id: "child", parentID: "p", model: { providerID: "tier", id: "mid" } },
  }
  const { hooks, calls } = await load(sessions)
  await hooks["session.prompt"]!({ sessionID: "s1" })
  await hooks["session.prompt"]!({ sessionID: "child" })
  sessions.s1!.model = { providerID: "openai", id: "sol" }
  sessions.child!.model = { providerID: "openai", id: "sol" }
  await hooks["session.prompt"]!({ sessionID: "s1" })
  await hooks["session.prompt"]!({ sessionID: "child" })
  expect(calls.entries.map((e: any) => [e.op, e.sessionID])).toEqual([["put", "s1"], ["remove", "s1"]])
  expect(calls.entries[1]).toEqual({ op: "remove", sessionID: "s1", key: "tier-router" })
})

test("CE: a failing put or remove is logged and never fails the prompt", async () => {
  const sessions: Record<string, Session> = { s1: { id: "s1", model: { providerID: "tier", id: "mid" } } }
  const f = await load(sessions)
  f.ctx.session.instructions.entry.put = async () => { throw new Error("put refused at https://h.test/x") }
  f.ctx.session.instructions.entry.remove = async () => { throw new Error("remove refused") }
  await f.hooks["session.prompt"]!({ sessionID: "s1" })
  expect(f.calls.switchModel).toHaveLength(1)
  sessions.s1!.model = { providerID: "openai", id: "sol" }
  await f.hooks["session.prompt"]!({ sessionID: "s1" })
  expect(logged.filter(([a]) => a === "[tier-router]")).toEqual([
    ["[tier-router]", "context entry failed:", "Error: put refused at <url>"],
    ["[tier-router]", "context entry failed:", "Error: remove refused"],
  ])
})

test("CE: a put that never answers does not hold the prompt past 2 s", async () => {
  const f = await load({ s1: { id: "s1", model: { providerID: "tier", id: "mid" } } })
  f.ctx.session.instructions.entry.put = () => new Promise(() => {})
  const t0 = performance.now() // monotonic, for the same reason as the F3 test above
  await f.hooks["session.prompt"]!({ sessionID: "s1" })
  expect(performance.now() - t0).toBeLessThan(3_000)
  expect(logged).toContainEqual(["[tier-router]", "context entry failed:", "no answer within 2 s"])
}, 10_000)

// ---- C1: the plugin registers its bundled skills ----

const SKILL_PATH = new URL("../skills/update-agent-models/SKILL.md", import.meta.url).pathname

test("C1: the bundled skill is registered with its absolute SKILL.md path, its frontmatter and its body as content", async () => {
  const { parseFrontmatter } = await import("../src/skills.ts")
  const onDisk = parseFrontmatter(await Bun.file(SKILL_PATH).text())! // the skill text itself is not pinned here
  const f = fakeContext({ options: OPTIONS, models: [], sessions: {}, baseURLs: {} })
  await plugin.setup(f.ctx as any)
  const skill = f.skills.get("update-agent-models")
  expect(skill).toMatchObject({ id: "update-agent-models", name: onDisk.fields.name, description: onDisk.fields.description, path: SKILL_PATH, content: onDisk.body })
  expect(skill.content.trim().length).toBeGreaterThan(0)
  expect(skill.content).not.toContain("name: update-agent-models") // the frontmatter is not part of the content
  expect(logged).toEqual([])
})

test("C1: a skill with the same id registered elsewhere is replaced, with one info line naming it", async () => {
  const f = fakeContext({ options: OPTIONS, models: [], sessions: {}, baseURLs: {} })
  f.skills.set("update-agent-models", { id: "update-agent-models", name: "update-agent-models", path: "/elsewhere/SKILL.md", content: "old" })
  await plugin.setup(f.ctx as any)
  expect(f.skills.get("update-agent-models").path).toBe(SKILL_PATH)
  expect(logged).toEqual([["[tier-router] skill \"update-agent-models\": the bundled version replaces the one registered elsewhere"]])
})

test("C1: a skill the host rejects is logged and skipped; setup still completes", async () => {
  const f = fakeContext({ options: OPTIONS, models: [], sessions: {}, baseURLs: {} })
  f.skillEditor.add = () => { throw new Error("schema mismatch") }
  await plugin.setup(f.ctx as any)
  expect(f.added.tool.name).toBe("router_status") // later setup steps ran
  // One line per bundled skill: each is added on its own.
  expect(logged).toEqual([
    ["[tier-router]", "skill \"capacity\" not registered:", "Error: schema mismatch"],
    ["[tier-router]", "skill \"provider-consumption\" not registered:", "Error: schema mismatch"],
    ["[tier-router]", "skill \"update-agent-models\" not registered:", "Error: schema mismatch"],
  ])
})

// ---- slot attribution: events-kind hostStatus wiring ----

const ATTRIBUTION_OPTIONS = {
  cloud: false,
  codexHome: "/nonexistent/tier-router-test/codex",
  slots: { basalt: 2 },
  hostStatus: { basalt: { url: "http://h/api/events", kind: "events" as const } },
  tiers: { mid: { models: ["basalt/q#xhigh"] } },
}

/** Routes the events URL to a controllable SSE stream; everything else keeps the default mock. */
function controllableEventsFetch() {
  const enc = new TextEncoder()
  const ctrls: ReadableStreamDefaultController<Uint8Array>[] = []
  const signals: AbortSignal[] = []
  const defaultFetch = globalThis.fetch
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === "http://h/api/events") {
      let ctrl!: ReadableStreamDefaultController<Uint8Array>
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          ctrl = c
          if (init?.signal) signals.push(init.signal)
        },
      })
      ctrls.push(ctrl)
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    return defaultFetch!(input, init)
  }) as unknown as typeof fetch
  globalThis.fetch = f
  const frame = (payload: unknown): string =>
    `event:message\ndata:${JSON.stringify({ type: "inflight", data: JSON.stringify(payload) })}\n\n`
  const waitFor = async (fn: () => boolean, timeoutMs = 2000): Promise<void> => {
    const until = Date.now() + timeoutMs
    while (!fn()) {
      if (Date.now() > until) throw new Error("waitFor: timed out")
      await new Promise((r) => setTimeout(r, 5))
    }
  }
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 10)) // let the stream consume frames
  return { ctrls, signals, frame, waitFor, settle }
}

test("attribution: an events-kind hostStatus feeds the board from the live stream", async () => {
  const t = controllableEventsFetch()
  const f = await load({ s1: { id: "s1", model: { providerID: "tier", id: "mid" } } }, { options: ATTRIBUTION_OPTIONS, models: ["basalt/q"] })
  await t.waitFor(() => t.ctrls.length >= 1) // the stream connected
  t.ctrls[0]!.enqueue(
    new TextEncoder().encode(
      t.frame({ operation: "snapshot", requests: [
        { id: "1", req_headers: { "User-Agent": "opencode/latest/2.6.1/cli" } },
        { id: "2", req_headers: { "User-Agent": "opencode/latest/2.6.1/cli" } },
      ] }),
    ),
  )
  await t.settle()
  const full = await f.added.tool.execute({}, {})
  expect(full.content).toContain("running 2/2 (host 2)")
  expect(full.content).toContain("all local slots busy: basalt 2/2")
  t.ctrls[0]!.enqueue(new TextEncoder().encode(t.frame({ operation: "remove", id: "2" })))
  await t.settle()
  const free = await f.added.tool.execute({}, {})
  expect(free.content).toContain("running 1/2 (host 1)")
  expect(free.content).toMatch(/^mid → basalt\/q#xhigh/m)
})

test("attribution: re-setup stops the previous stream for the same provider and url", async () => {
  const t = controllableEventsFetch()
  await load({ s1: { id: "s1", model: { providerID: "tier", id: "mid" } } }, { options: ATTRIBUTION_OPTIONS, models: ["basalt/q"] })
  await t.waitFor(() => t.signals.length >= 1)
  expect(t.signals[0]!.aborted).toBe(false)
  await load({ s1: { id: "s1", model: { providerID: "tier", id: "mid" } } }, { options: ATTRIBUTION_OPTIONS, models: ["basalt/q"] })
  expect(t.signals[0]!.aborted).toBe(true) // the first stream was stopped, not leaked
  await t.waitFor(() => t.signals.length >= 2)
  expect(t.signals[1]!.aborted).toBe(false)
})

test("config propagation: setup returns a cleanup that stops the streams it created", async () => {
  const t = controllableEventsFetch()
  const f = await load({ s1: { id: "s1", model: { providerID: "tier", id: "mid" } } }, { options: ATTRIBUTION_OPTIONS, models: ["basalt/q"] })
  await t.waitFor(() => t.signals.length >= 1)
  expect(typeof (f as { cleanup?: unknown }).cleanup).toBe("function")
  ;(f as unknown as { cleanup: () => void }).cleanup()
  expect(t.signals[0]!.aborted).toBe(true) // OpenCode awaits the cleanup when the generation is replaced
})

test("config propagation: the replacement sequence (cleanup, then setup) leaves exactly one live stream", async () => {
  const t = controllableEventsFetch()
  const f1 = await load({ s1: { id: "s1", model: { providerID: "tier", id: "mid" } } }, { options: ATTRIBUTION_OPTIONS, models: ["basalt/q"] })
  await t.waitFor(() => t.signals.length >= 1)
  ;(f1 as unknown as { cleanup: () => void }).cleanup()
  expect(t.signals[0]!.aborted).toBe(true)
  const f2 = await load({ s1: { id: "s1", model: { providerID: "tier", id: "mid" } } }, { options: ATTRIBUTION_OPTIONS, models: ["basalt/q"] })
  await t.waitFor(() => t.signals.length >= 2)
  expect(t.signals[1]!.aborted).toBe(false)
  ;(f2 as unknown as { cleanup: () => void }).cleanup()
  expect(t.signals[1]!.aborted).toBe(true)
})

// ---- slot caps count sessions: the session record wiring (spec 2026-12-23) ----

const SLOT_OPTIONS = {
  cloud: false,
  codexHome: "/nonexistent/tier-router-test/codex",
  slots: { basalt: 1 },
  tiers: { mid: { models: ["basalt/q"] } },
}

/** One session of OpenCode's list: `id` running on basalt since 5 s ago, active 1 s ago. */
const runningOnBasalt = (id: string) => ({
  id,
  model: { providerID: "basalt", id: "q" },
  time: { created: Date.now() - 60_000, updated: Date.now() - 1000, busy: Date.now() - 5000 },
})

const listWith = (rows: unknown[]) => async () => ({ data: rows, cursor: { next: null } })

test("slot caps: a launch is refused when the list shows a session running on the only slot", async () => {
  const f = await load({ s1: { id: "s1", model: { providerID: "tier", id: "mid" } } }, { options: SLOT_OPTIONS, models: ["basalt/q"] })
  f.ctx.session.list = listWith([runningOnBasalt("agent")])
  await expect(f.hooks["session.prompt"]!({ sessionID: "s1" })).rejects.toThrow(/^mid unavailable: all local slots busy: basalt 1\/1$/)
})

test("slot caps: setup run twice (reload) still refuses — the record, not the memory, holds the count", async () => {
  const extra = { options: SLOT_OPTIONS, models: ["basalt/q"] }
  const f1 = await load({ s1: { id: "s1", model: { providerID: "tier", id: "mid" } } }, extra)
  f1.ctx.session.list = listWith([]) // nothing running yet
  await f1.hooks["session.prompt"]!({ sessionID: "s1" }) // s1 is routed; the count lives in f1's memory
  // The reload: a fresh setup, and the shared placements cleared as a server restart would clear them.
  sharedPlacements().clear()
  const f2 = await load({ s2: { id: "s2", model: { providerID: "tier", id: "mid" } } }, extra)
  f2.ctx.session.list = listWith([runningOnBasalt("s1")]) // OpenCode records the session as running
  await expect(f2.hooks["session.prompt"]!({ sessionID: "s2" })).rejects.toThrow(/^mid unavailable: all local slots busy: basalt 1\/1$/)
})

test("slot caps: a rejecting list still routes, and the status names the fallback", async () => {
  const f = await load({ s1: { id: "s1", model: { providerID: "tier", id: "mid" } } }, { options: SLOT_OPTIONS, models: ["basalt/q"] })
  f.ctx.session.list = async () => {
    throw new Error("session table down")
  }
  await f.hooks["session.prompt"]!({ sessionID: "s1" }) // the router's own count carries the fallback
  const { content } = await f.added.tool.execute({}, {})
  expect(content).toContain("session list not readable; slots use the router's own count")
  expect(content).toContain("managed sessions: 1") // the launch routed on the fallback
})

test("slot caps: the list is read for a tier that names a local host, not for a cloud-only one", async () => {
  const cloudOnly = await load({}, {
    options: { ...SLOT_OPTIONS, cloud: true, tiers: { senior: { models: ["openai/sol"] } } },
    models: ["openai/sol"],
    loggedIn: true,
  })
  await cloudOnly.added.tool.execute({}, {})
  expect(cloudOnly.calls.sessionList).toBe(0) // a tier that names only cloud models never waits for it

  const withFallback = await load({}, {
    options: { ...SLOT_OPTIONS, cloud: true, tiers: { senior: { models: ["openai/sol"], fallback: "basalt/q" } } },
    models: ["openai/sol", "basalt/q"],
    loggedIn: true,
  })
  await withFallback.added.tool.execute({}, {})
  expect(withFallback.calls.sessionList).toBeGreaterThan(0) // the local fallback is a local host

  const noSlots = await load({}, {
    options: { cloud: false, codexHome: "/nonexistent/tier-router-test/codex", tiers: { mid: { models: ["basalt/q"] } } },
    models: ["basalt/q"],
  })
  await noSlots.added.tool.execute({}, {})
  expect(noSlots.calls.sessionList).toBeGreaterThan(0) // a local host, without slots
})

test("slot caps: the status during an outage names the last good list while it is used", async () => {
  // The age while the list is used, here; the router's own count once it is 60 s old is the
  // board's takeover (test/board.test.ts), and the no-list warning is the rejecting-list test above.
  const f = await load({}, { options: SLOT_OPTIONS, models: ["basalt/q"] })
  let fail = false
  f.ctx.session.list = async () => {
    if (fail) throw new Error("session table down")
    return { data: [runningOnBasalt("agent")], cursor: { next: null } }
  }
  const { content: withList } = await f.added.tool.execute({}, {})
  expect(withList).toMatch(/^basalt\s+ok\s+running 1\/1$/m)
  fail = true
  const { content: outage } = await f.added.tool.execute({}, {})
  expect(outage).toMatch(/session list not readable; slots use the list read \d+ s ago/)
  expect(outage).toMatch(/^basalt\s+ok\s+running 1\/1$/m) // the last good list still carries the count
})

test("slot caps: two setups launching at once share the placements — one is refused", async () => {
  // Two project directories, one launch each at once (the live check 7 shape): the placements are
  // shared process-wide, so the second launch sees the first even before OpenCode records it.
  const f1 = await load({ s1: { id: "s1", model: { providerID: "tier", id: "mid" } } }, { options: SLOT_OPTIONS, models: ["basalt/q"] })
  const f2 = await load({ s2: { id: "s2", model: { providerID: "tier", id: "mid" } } }, { options: SLOT_OPTIONS, models: ["basalt/q"] })
  const results = await Promise.allSettled([
    f1.hooks["session.prompt"]!({ sessionID: "s1" }),
    f2.hooks["session.prompt"]!({ sessionID: "s2" }),
  ])
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
  const refused = results.filter((r) => r.status === "rejected")
  expect(refused).toHaveLength(1)
  const err = refused[0]!.status === "rejected" ? refused[0]!.reason : undefined
  expect(err).toBeInstanceOf(Error)
  expect((err as Error).message).toBe("mid unavailable: all local slots busy: basalt 1/1")
})

test("slot caps: a stale running row does not block a launch, and its page is the last one", async () => {
  const f = await load({ s1: { id: "s1", model: { providerID: "tier", id: "mid" } } }, { options: SLOT_OPTIONS, models: ["basalt/q"] })
  const stale = Date.now() - 3 * 3_600_000 // three hours ago: older than maxRunningMinutes (120)
  let listCalls = 0
  f.ctx.session.list = async () => {
    listCalls++
    return listCalls === 1
      ? { data: [{ id: "old", model: { providerID: "basalt", id: "q" }, time: { created: stale - 60_000, updated: stale, busy: stale - 5000 } }], cursor: { next: "c2" } }
      : { data: [], cursor: { next: null } }
  }
  await f.hooks["session.prompt"]!({ sessionID: "s1" }) // admitted: the row is stale, not running
  expect(listCalls).toBe(1) // the walk stopped at the stale row: no second page
})

// ---- consumption history wiring (capacity-scaling task 6) ----

const DB_ROWS = (path: string, sql: string): Record<string, unknown>[] => {
  const db = new Database(path, { readonly: true })
  try {
    return db.query(sql).all() as Record<string, unknown>[]
  } finally {
    db.close()
  }
}

/** A decodable JWT with the given expiry: loadCodexToken returns a token with more than 24h of validity as is. */
const fakeJwt = (expMs: number): string =>
  `header.${Buffer.from(JSON.stringify({ exp: Math.floor(expMs / 1000) })).toString("base64url")}.sig`

const whamOk = () => ({
  plan_type: "plus",
  rate_limit: {
    allowed: true,
    limit_reached: false,
    primary_window: { used_percent: 0, limit_window_seconds: 18000, reset_after_seconds: 18000, reset_at: Math.floor(Date.now() / 1000) + 3600 },
    secondary_window: { used_percent: 48, limit_window_seconds: 604800, reset_after_seconds: 400000, reset_at: Math.floor(Date.now() / 1000) + 400000 },
  },
})

/**
 * A setup where a session can really route to openai: a codexHome with a fresh login and the wham
 * usage endpoint answering ok. The fetch mock serves the usage URL; everything else answers {}.
 */
async function cloudSetup(sessions: Record<string, Session>) {
  const dir = await mkdtemp(join(tmpdir(), "tier-router-cloud-"))
  CLEANUP_DIRS.push(dir)
  await writeFile(join(dir, "auth.json"), JSON.stringify({ tokens: { access_token: fakeJwt(Date.now() + 7 * 86400000), account_id: "acct" } }))
  globalThis.fetch = mock(async (input: RequestInfo | URL) =>
    String(input).startsWith("https://chatgpt.com/backend-api/wham/usage")
      ? new Response(JSON.stringify(whamOk()), { status: 200, headers: { "content-type": "application/json" } })
      : new Response("{}", { status: 200 }),
  ) as unknown as typeof fetch
  const f = await load(
    sessions,
    {
      options: {
        cloud: true,
        codexHome: dir,
        historyPath: join(dir, "h.sqlite"),
        tiers: {
          mid: { models: ["basalt/q"] },
          principal: { models: ["openai/sol", { model: "openrouter/x", overflow: true }], fallback: { model: "basalt/q", onlyWhenCloudOff: true } },
        },
      },
      loggedIn: true,
      models: ["basalt/q", "openai/sol", "openrouter/x"],
    },
  )
  return { f, dir }
}

test("the history wiring: the board's hooks record a cloud-routed session; dispose closes it as 'unload' and the DB", async () => {
  const { f, dir } = await cloudSetup({ s1: { id: "s1", model: { providerID: "tier", id: "principal" } } })
  try {
    await f.hooks["session.prompt"]!({ sessionID: "s1" })
    ;(f as unknown as { cleanup?: () => void }).cleanup!()
    const busy = DB_ROWS(join(dir, "h.sqlite"), "SELECT provider, role, end_reason FROM busy")
    expect(busy).toContainEqual({ provider: "openai", role: "primary", end_reason: "unload" })
    // The readings prove the hooks reach the DB: the fresh cloud read during routing is recorded.
    const readings = DB_ROWS(join(dir, "h.sqlite"), "SELECT DISTINCT provider FROM readings")
    expect(readings.map((r) => r.provider)).toContain("openai")
    // The machine's boot id is wired in: without it a reboot's cut-off intervals would never be closed.
    if (process.platform === "linux") {
      const id = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim()
      expect(DB_ROWS(join(dir, "h.sqlite"), "SELECT value FROM meta WHERE key = 'boot_id'")).toEqual([{ value: id }])
    }
  } finally {
    globalThis.fetch = realFetch
  }
})

test("/router cloud off closes the open intervals as 'cloud_off'; the dispose close-out does not overwrite it", async () => {
  const { f, dir } = await cloudSetup({ s1: { id: "s1", model: { providerID: "tier", id: "principal" } } })
  try {
    await f.hooks["session.prompt"]!({ sessionID: "s1" })
    await new Promise((r) => setTimeout(r, 0)) // the deferred flush writes the open while cloud is on
    await f.added.command.execute({ sessionID: "s1", prompt: { text: "cloud off" }, delivery: "steer" })
    ;(f as unknown as { cleanup?: () => void }).cleanup!()
    const busy = DB_ROWS(join(dir, "h.sqlite"), "SELECT provider, end_reason FROM busy")
    expect(busy).toContainEqual({ provider: "openai", end_reason: "cloud_off" })
  } finally {
    globalThis.fetch = realFetch
  }
})

test("a history path that cannot be opened is a no-op recorder: setup, prompts and dispose are unaffected", async () => {
  const f = await load({ s1: { id: "s1", model: { providerID: "tier", id: "mid" } } }, { options: { ...OPTIONS, cloud: true, historyPath: join(tmpdir(), "x".repeat(5000), "h.sqlite") } })
  await f.hooks["session.prompt"]!({ sessionID: "s1" })
  expect(f.calls.switchModel).toEqual([{ sessionID: "s1", model: { providerID: "basalt", id: "q", variant: "xhigh" } }])
  ;(f as unknown as { cleanup?: () => void }).cleanup!()
  expect(logged.some((l) => l.some((a) => String(a).includes("consumption history disabled")))).toBe(true)
})

// ---- mid-turn fallback (spec 2026-12-22) ----

const CAP_OPTIONS = { cloud: false, codexHome: OPTIONS.codexHome, tiers: { t: { models: ["basalt/q"], fallback: "backup/b" } } }
const loadCap = (session: Session) => load({ s1: session }, {
  options: CAP_OPTIONS, models: ["basalt/q", "backup/b"], baseURLs: { basalt: "http://basalt.test/v1", backup: "http://backup.test/v1" },
})
const capEvent = (model: string) => ({
  sessionID: "s1", model: { providerID: model.split("/")[0], id: model.split("/")[1], variant: "default" },
  error: { type: "provider.quota", message: "limit" }, decision: { retry: false } as { retry: boolean; delay?: number },
})

test("retry hook: a cap on a routed session switches it, asks for an immediate retry and announces the route", async () => {
  const { hooks, calls } = await loadCap({ id: "s1", model: { providerID: "tier", id: "t" } })
  await hooks["session.prompt"]!({ sessionID: "s1" })
  const e = capEvent("basalt/q")
  await hooks["session.retry"]!(e)
  expect(e.decision).toEqual({ retry: true, delay: 0 })
  expect(calls.switchModel.at(-1)).toEqual({ sessionID: "s1", model: { providerID: "backup", id: "b" } })
  expect(calls.entries.at(-1).value).toContain("fallback backup/b because basalt")
  expect(String(logged.at(-1))).toContain("session s1: [router] t → backup/b")
})

test("retry hook: every model capped → no retry", async () => {
  const { hooks } = await loadCap({ id: "s1", model: { providerID: "tier", id: "t" } })
  await hooks["session.prompt"]!({ sessionID: "s1" })
  await hooks["session.retry"]!(capEvent("basalt/q"))
  const e = capEvent("backup/b")
  await hooks["session.retry"]!(e)
  expect(e.decision).toEqual({ retry: false })
})

test("retry hook: a cap on an unmanaged session → no retry, no switch", async () => {
  const { hooks, calls } = await loadCap({ id: "s1", model: { providerID: "basalt", id: "q" } })
  const e = capEvent("basalt/q")
  await hooks["session.retry"]!(e)
  expect(e.decision).toEqual({ retry: false })
  expect(calls.switchModel).toEqual([])
})

test("idle hook: a capped provider is left before the next wake-up, with the route announced", async () => {
  const f = await loadCap({ id: "s1", model: { providerID: "tier", id: "t" } })
  await f.hooks["session.prompt"]!({ sessionID: "s1" })
  await f.hooks["session.retry"]!({ ...capEvent("basalt/q"), sessionID: "other" }) // another session hit the cap
  await f.hooks["session.experimental.idle"]!({ sessionID: "s1" })
  expect(f.calls.switchModel.at(-1)).toEqual({ sessionID: "s1", model: { providerID: "backup", id: "b" } })
  expect(f.calls.entries.at(-1).value).toContain("fallback backup/b")
})

test("idle hook never throws, also for an unknown session", async () => {
  const { hooks } = await loadCap({ id: "s1", model: { providerID: "tier", id: "t" } })
  await hooks["session.experimental.idle"]!({ sessionID: "missing" })
})

test("retry hook: a subagent's move is logged too, and leaves no line behind for its next tool result", async () => {
  const { hooks } = await loadCap({ id: "s1", parentID: "p", model: { providerID: "tier", id: "t" } })
  await hooks["session.prompt"]!({ sessionID: "s1" })
  await hooks["session.retry"]!(capEvent("basalt/q"))
  expect(String(logged.at(-1))).toContain("session s1: [router] t → backup/b")
  const event: any = { tool: "subagent", status: "completed", result: { output: { sessionID: "s1" }, content: "x" } }
  await hooks["tool.execute.after"]!(event)
  expect(event.result.content).toBe("x")
})

// ---- step-event subscription: held-KV sizes (KV admission, Task 5) ----

test("a session.step.ended event is recorded in the shared contexts after setup", async () => {
  const oneStep = async function* (): AsyncIterable<unknown> {
    yield {
      type: "session.step.ended",
      data: { sessionID: "s1", tokens: { input: 100, output: 50, reasoning: 30, cache: { read: 1_000, write: 200 } } },
    }
    await new Promise<never>(() => {}) // stay subscribed after the one event
  }
  await load({}, { eventSubscribe: () => oneStep() })
  const deadline = Date.now() + 2_000
  while (!sharedContexts().has("s1") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5))
  expect(sharedContexts().get("s1")?.tokens).toBe(1_380) // 100 + 1_000 + 200 + 50 + 30
})

test("a throwing step-event subscription logs once and warns in the status text", async () => {
  const f = await load({}, { eventSubscribe: () => { throw new Error("event stream down") } })
  expect(logged.filter((l) => String(l[1] ?? "").includes("session.step.ended subscription lost"))).toHaveLength(1)
  const { content } = await f.added.tool.execute({}, {})
  expect(content).toContain("session.step.ended events not flowing; held KV may be understated")
})

test("cleanup aborts an active step-event subscription", async () => {
  let captured: AbortSignal | undefined
  const f = await load({}, {
    eventSubscribe: (opts?: any) => {
      captured = opts?.signal
      return emptyAsyncIterable() // stays subscribed: an active subscription
    },
  })
  expect(captured).toBeDefined()
  expect(captured!.aborted).toBe(false)
  ;(f as unknown as { cleanup: () => void }).cleanup()
  expect(captured!.aborted).toBe(true)
})

test("cleanup stops the step-event resubscribe loop", async () => {
  let calls = 0
  const f = await load({}, {
    eventSubscribe: () => {
      calls++
      return (async function* (): AsyncIterable<unknown> {})() // ends at once: an outage, retried after 5 s
    },
  })
  expect(calls).toBe(1)
  ;(f as unknown as { cleanup: () => void }).cleanup()
  await new Promise((r) => setTimeout(r, 5_200)) // past the 5 s retry delay
  expect(calls).toBe(1)
}, 10_000)
