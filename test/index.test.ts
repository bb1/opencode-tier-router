import { afterEach, beforeEach, expect, mock, test } from "bun:test"
import plugin from "../src/index.ts"

// A fake plugin context with just what setup uses. No OpenCode, no network: `fetch` is stubbed.

type Hook = (event: any) => Promise<void> | void
type Session = { id: string; parentID?: string; model?: { providerID: string; id: string; variant?: string } }

function fakeContext(opts: { options: unknown; models: string[]; sessions: Record<string, Session>; baseURLs: Record<string, string> }) {
  const hooks: Record<string, Hook> = {}
  const added: { provider?: any; tool?: any; command?: any } = {}
  const storage = new Map<string, unknown>()
  const calls = { switchModel: [] as unknown[], synthetic: [] as any[] }
  const reg = { dispose: async () => {} }
  const ctx = {
    options: opts.options,
    provider: {
      transform: async (cb: (e: any) => void) => (cb({ add: (p: any) => (added.provider = p) }), reg),
      get: async ({ providerID }: { providerID: string }) => ({ location: {}, data: { id: providerID, settings: { baseURL: opts.baseURLs[providerID] } } }),
    },
    model: {
      list: async () => ({ location: {}, data: opts.models.map((s) => ({ providerID: s.split("/")[0], id: s.slice(s.indexOf("/") + 1) })) }),
    },
    integration: { connection: { active: async () => undefined, resolve: async () => undefined } },
    storage: {
      get: async (k: string) => storage.get(k),
      set: async (k: string, v: unknown) => void storage.set(k, v),
      remove: async (k: string) => void storage.delete(k),
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const s = opts.sessions[sessionID]
        if (!s) throw new Error(`session ${sessionID} not found`)
        return s
      },
      switchModel: async (input: { sessionID: string; model: Session["model"] }) => {
        calls.switchModel.push(input)
        opts.sessions[input.sessionID]!.model = input.model
      },
      synthetic: async (input: any) => void calls.synthetic.push(input),
      hook: async (name: string, cb: Hook) => ((hooks[`session.${name}`] = cb), reg),
    },
    tool: {
      hook: async (name: string, cb: Hook) => ((hooks[`tool.${name}`] = cb), reg),
      transform: async (cb: (e: any) => void) => (cb({ add: (t: any) => (added.tool = t) }), reg),
    },
    command: { transform: async (cb: (e: any) => void) => (cb({ add: (c: any) => (added.command = c) }), reg) },
  }
  return { ctx, hooks, added, storage, calls }
}

const OPTIONS = {
  cloud: false,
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
  globalThis.fetch = mock(async () => new Response("{}", { status: alive ? 200 : 503 })) as unknown as typeof fetch
  console.error = (...args: unknown[]) => void logged.push(args)
})
afterEach(() => {
  globalThis.fetch = realFetch
  console.error = realError
})

async function load(sessions: Record<string, Session>) {
  const f = fakeContext({ options: OPTIONS, models: ["basalt/q", "openai/sol"], sessions, baseURLs: { basalt: "http://basalt.test/v1" } })
  await plugin.setup(f.ctx as any)
  return f
}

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

test("router_status lists providers, tiers and the dropped entry as a warning", async () => {
  const { added } = await load({})
  expect(added.tool.name).toBe("router_status")
  const { content } = await added.tool.execute({}, {})
  expect(content).toMatch(/^basalt\s+ok\s+running 0$/m)
  expect(content).toMatch(/^mid → basalt\/q#xhigh \(/m)
  expect(content).toContain('warnings:\n  tier "mid": "basalt/typo" is not in the model registry; entry skipped')
})

test("/router cloud on switches cloud and posts the status without starting a model turn", async () => {
  const { added, calls } = await load({})
  expect(added.command.name).toBe("router")
  await added.command.execute({ sessionID: "s1", prompt: { text: "cloud on" }, delivery: "steer" })
  expect(calls.synthetic).toHaveLength(1)
  expect(calls.synthetic[0].sessionID).toBe("s1")
  expect(calls.synthetic[0].resume).toBe(false)
  expect(calls.synthetic[0].text).toStartWith("cloud switched on\n\n")
  expect(calls.synthetic[0].text).toMatch(/^senior → openai\/sol|^senior → basalt\/q/m)
})
