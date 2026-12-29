/**
 * The fake local host for the live checks in test/live/README.md. One Bun server on 127.0.0.1
 * that stands in for both local providers and their hostStatus endpoints, so a live check never
 * contacts a GPU host or a cloud model:
 *
 *   POST /v1/chat/completions  OpenAI-compatible streaming chat (and plain JSON), with the
 *                              scripted replies the checks need (see "Behavior" below). Every
 *                              request is logged; request headers are never logged (a provider
 *                              block may carry an API key).
 *   GET  /v1/models            the liveness probe of a local provider only needs a 2xx.
 *   GET  /slots                kind "slots": a JSON array; `is_processing` counts as busy, and
 *                              `ctx_used`/`n_ctx` carry the KV totals `slots: "auto"` reads.
 *                              The busy count is set by POST /control/slots, default 0.
 *   GET  /api/events           kind "events": the SSE wire format of src/eventstream.ts —
 *                              `event:message` frames whose `data:` line is
 *                              {"type":"inflight","data":"<json string>"} with the payload
 *                              {operation: "snapshot"|"upsert"|"remove", ...}. A new subscriber
 *                              is sent the full snapshot immediately, then one message per
 *                              change. In-flight chat requests are tracked and reported; the
 *                              consumer classifies an entry as ours by its User-Agent.
 *   GET  /health               { ok, pid, port }
 *
 * Control endpoints (loopback only, for the check drivers):
 *   POST /control/slots  {busy: n, ctxUsed?: n}   set the /slots busy count, and
 *                                                 optionally the ctx_used of processing entries
 *   POST /control/events {operation, id, user_agent?, ttl_ms?}   inject/remove an in-flight entry
 *   POST /control/child  {sessionID}              the child a follow-up (orch3) should target
 *   GET  /control/state                           dump the current state
 *
 * Behavior, chosen by the request `model` id and/or [[directives]] in the message contents:
 *   [[error]]    / model contains "error"   non-retryable HTTP 400 (invalid_request_error)
 *   [[tool]]     / model contains "tool"    a `shell` tool call (`sleep N`, [[sleep=N]]), then text
 *   [[subagent]] / model contains "subagent" a `subagent` tool call ([[child=agent]], [[childprompt=…]])
 *   [[orch2]]    / model contains "orch2"   TWO `subagent` tool calls in ONE message ([[children=a,b]])
 *   [[orch3]]    / model contains "orch3"   launch, then a follow-up to the launched child (its
 *                                            sessionID parsed from the tool result or taken from
 *                                            /control/child), then a summary once a
 *                                            <background-result> arrives
 *   [[launch]]   / model contains "launch"  a single `subagent` tool call, nothing after (for the
 *                                            permission and stop checks the turn is driven by hand)
 *   [[slow]]     / model contains "slow"    a slow stream ([[chunks=N]] [[delay=M]]), keeps a turn active
 *   [[text]]     / otherwise                plain text
 *
 * Start:  FAKE_HOST_LOG=/path/to.log FAKE_HOST_PORT=49521 bun scripts/fake-host.ts
 * Stop:   kill the PID it printed (it binds 127.0.0.1 only).
 */
import { appendFileSync } from "node:fs"

const PORT = Number(process.env.FAKE_HOST_PORT ?? "49321")
const HOST = "127.0.0.1"
const LOG = process.env.FAKE_HOST_LOG ?? "fake-host.log"

let seq = 0
const nextId = () => `chatcmpl-fake-${(seq += 1)}`
const nowSec = () => Math.floor(Date.now() / 1000)

function log(line: string) {
  const t = new Date().toISOString()
  try {
    appendFileSync(LOG, `${t} ${line}\n`)
  } catch {
    // a log that cannot be written must not take the server down
  }
}

// --------------------------------------------------------------------------- in-flight tracking

/** The child a follow-up (orch3) should target, set by POST /control/child. */
let controlChild: string | undefined
/** The /slots busy count, set by POST /control/slots. */
let slotsBusy = 0
/** ctx_used reported for processing /slots entries; POST /control/slots may override it. */
let slotsCtxUsed = 2_000

type Inflight = { id: string; userAgent: string }
const inflight = new Map<string, Inflight>()
const subscribers = new Set<(frame: string) => void>()

const entryOf = (r: Inflight) => ({ id: r.id, req_headers: { "user-agent": r.userAgent } })

function broadcast(payload: unknown) {
  const frame = `event:message\ndata:${JSON.stringify({ type: "inflight", data: JSON.stringify(payload) })}\n\n`
  for (const send of subscribers) send(frame)
}

function trackStart(req: Request): Inflight {
  const r: Inflight = { id: `req-${(seq += 1)}`, userAgent: req.headers.get("user-agent") ?? "" }
  inflight.set(r.id, r)
  broadcast({ operation: "upsert", request: entryOf(r) })
  return r
}

function trackEnd(r: Inflight) {
  if (!inflight.delete(r.id)) return
  broadcast({ operation: "remove", id: r.id })
}

/** Synthetic entries from /control/events, with an optional time-to-live. */
const synthetic = new Map<string, ReturnType<typeof setTimeout>>()

/**
 * Response delays for the checks: a delayed /slots (or /v1/models) answer holds every board
 * snapshot, and with it every admission, open — so a check can watch a launch in flight. Set with
 * POST /control/delay {"path": "slots" | "models", "ms": n}; 0 removes it.
 */
const delays = new Map<string, number>()
const delayOf = (path: string): number => delays.get(path) ?? 0

// --------------------------------------------------------------------------- behaviors

type Behavior = {
  kind: "text" | "tool" | "error" | "slow" | "subagent" | "orch2" | "orch3" | "launch"
  sleepSec: number
  chunks: number
  delayMs: number
  toolName: string
  children: string[]
  childPrompt: string
}

function textOf(msgs: unknown[]): string {
  const parts: string[] = []
  for (const m of msgs ?? []) {
    const c = (m as { content?: unknown })?.content
    if (typeof c === "string") parts.push(c)
    else if (Array.isArray(c)) for (const p of c) if (p && typeof (p as { text?: unknown }).text === "string") parts.push((p as { text: string }).text)
  }
  return parts.join("\n")
}

function hasToolResult(msgs: unknown[]): boolean {
  return (msgs ?? []).some((m) => (m as { role?: unknown })?.role === "tool")
}

function countToolResults(msgs: unknown[]): number {
  return (msgs ?? []).filter((m) => (m as { role?: unknown })?.role === "tool").length
}

/**
 * Whether a real <background-result> message is in the history. The tag also appears inside the
 * system prompt (the subagent tool's description) and inside launch receipts (tool results), so
 * only a non-system, non-tool, non-assistant message that STARTS with the tag counts.
 */
function hasBackgroundResult(msgs: unknown[]): boolean {
  for (const m of msgs ?? []) {
    const role = (m as { role?: unknown })?.role
    if (role === "system" || role === "tool" || role === "assistant") continue
    if (textOf([m]).trimStart().startsWith("<background-result")) return true
  }
  return false
}

/** The child session id named in a tool result: the launch receipt says "(sessionID: ses_…)". */
function childIDOf(msgs: unknown[]): string | undefined {
  for (const m of msgs ?? []) {
    if ((m as { role?: unknown })?.role !== "tool") continue
    const hit = textOf([m]).match(/sessionID:\s*(ses_[A-Za-z0-9]+)/)
    if (hit?.[1]) return hit[1]
  }
  return undefined
}

function decide(model: string | undefined, msgs: unknown[]): Behavior {
  const all = textOf(msgs)
  const m = (model ?? "").toLowerCase()
  const grab = (re: RegExp, d: number) => {
    const hit = all.match(re)
    return hit ? Number(hit[1]) : d
  }
  const sleepSec = grab(/\[\[sleep=(\d+)\]\]/, 20)
  const chunks = grab(/\[\[chunks=(\d+)\]\]/, 40)
  const delayMs = grab(/\[\[delay=(\d+)\]\]/, 60)
  const toolName = all.match(/\[\[tool=([\w.]+)\]\]/)?.[1] ?? "shell"
  const childrenRaw = all.match(/\[\[children=([\w.,]+)\]\]/)?.[1]
  const childAgent = all.match(/\[\[child=([\w.]+)\]\]/)?.[1] ?? "plain"
  const children = childrenRaw !== undefined ? childrenRaw.split(",") : [childAgent]
  // The child's prompt: built from parts, because a [[childprompt=…]] value cannot contain "]]".
  // [[childslow=N]] [[childdelay=M]] [[childtext=…]] → a slow stream; [[childtool=N]] → `sleep N`;
  // [[childprompt=…]] → taken as is.
  const childSlow = all.match(/\[\[childslow=(\d+)\]\]/)?.[1]
  const childDelay = all.match(/\[\[childdelay=(\d+)\]\]/)?.[1]
  const childTool = all.match(/\[\[childtool=(\d+)\]\]/)?.[1]
  const childText = all.match(/\[\[childtext=([^\]]+)\]\]/)?.[1] ?? "child reply"
  const childPromptRaw = all.match(/\[\[childprompt=([^\]]+)\]\]/)?.[1]
  const childPrompt =
    childSlow !== undefined ? `[[slow]] [[chunks=${childSlow}]] [[delay=${childDelay ?? "60"}]] [[text]] ${childText}`
    : childTool !== undefined ? `[[tool]] [[sleep=${childTool}]]`
    : childPromptRaw ?? "[[text]] child reply"

  let kind: Behavior["kind"]
  if (/\[\[error\]\]/.test(all) || m.includes("error")) kind = "error"
  else if (/\[\[orch3\]\]/.test(all) || m.includes("orch3")) kind = "orch3"
  else if (/\[\[orch2\]\]/.test(all) || m.includes("orch2")) kind = "orch2"
  else if (/\[\[launch\]\]/.test(all) || m.includes("launch")) kind = "launch"
  else if (/\[\[subagent\]\]/.test(all) || m.includes("subagent")) kind = "subagent"
  else if (/\[\[tool\]\]/.test(all) || m.includes("tool")) kind = "tool"
  else if (/\[\[slow\]\]/.test(all) || m.includes("slow")) kind = "slow"
  else kind = "text"
  // The resumed execution of a killed tool turn re-asks the model: make that call slow, so a
  // check can observe the session running across a server restart (live check 6).
  if (kind === "tool" && hasToolResult(msgs) && /\[\[resumeslow\]\]/.test(all)) kind = "slow"
  return { kind, sleepSec, chunks, delayMs, toolName, children, childPrompt }
}

/**
 * Non-zero usage for a completion, so OpenCode records real step tokens
 * (without it every `session.step.ended` has all-zero tokens and held KV
 * stays 0). Prompt tokens are estimated from the request body's text
 * (~4 chars/token); a `[[usage=N]]` directive in the messages pins the
 * prompt token count to N, for a check that needs a large held context.
 * Completion is a small fixed estimate; the step size the plugin records
 * is prompt + completion (plus reasoning, 0 here).
 */
function usageFor(msgs: unknown[]) {
  const all = textOf(msgs)
  const directed = all.match(/\[\[usage=(\d+)\]\]/)?.[1]
  const prompt = directed !== undefined ? Math.max(0, Number(directed)) : Math.max(1, Math.ceil(all.length / 4))
  const completion = 10
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    prompt_tokens_details: { cached_tokens: 0 },
    completion_tokens_details: { reasoning_tokens: 0 },
  }
}

/** A usage-only SSE chunk, sent just before `[DONE]`. */
const usageChunk = (id: string, model: string, msgs: unknown[]) =>
  sseChunk({ id, object: "chat.completion.chunk", created: nowSec(), model, choices: [], usage: usageFor(msgs) })

const sseChunk = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`

function baseChunk(id: string, model: string, delta: unknown, finish: string | null) {
  return { id, object: "chat.completion.chunk", created: nowSec(), model, choices: [{ index: 0, delta, finish_reason: finish }] }
}

type ToolCall = { index: number; id: string; type: "function"; function: { name: string; arguments: string } }

/** The tool-call chunks for one or two parallel `subagent` calls, then finish_reason=tool_calls. */
function* toolCallChunks(id: string, model: string, calls: Array<{ name: string; args: Record<string, unknown> }>, msgs: unknown[] = []): Generator<string> {
  const heads: ToolCall[] = calls.map((c, i) => ({ index: i, id: `call_fake_${seq}_${i}`, type: "function", function: { name: c.name, arguments: "" } }))
  yield sseChunk(baseChunk(id, model, { role: "assistant", tool_calls: heads }, null))
  for (let i = 0; i < calls.length; i++) {
    yield sseChunk(baseChunk(id, model, { tool_calls: [{ index: i, function: { arguments: JSON.stringify(calls[i].args) } }] }, null))
  }
  yield sseChunk(baseChunk(id, model, {}, "tool_calls"))
  yield usageChunk(id, model, msgs)
  yield "data: [DONE]\n\n"
}

const subagentArgs = (agent: string, description: string, prompt: string, sessionID?: string) =>
  ({ agent, description, prompt, ...(sessionID === undefined ? {} : { sessionID }) })

async function* sseStream(model: string, behavior: Behavior, msgs: unknown[]): AsyncGenerator<string> {
  const id = nextId()
  const toolResultSeen = hasToolResult(msgs)
  const all = textOf(msgs)
  if (behavior.kind === "subagent" && !toolResultSeen) {
    yield* toolCallChunks(id, model, [{ name: "subagent", args: subagentArgs(behavior.children[0] ?? "plain", "fake child", behavior.childPrompt) }], msgs)
    return
  }
  if (behavior.kind === "launch" && !toolResultSeen) {
    yield* toolCallChunks(id, model, [{ name: "subagent", args: subagentArgs(behavior.children[0] ?? "plain", "fake child", behavior.childPrompt) }], msgs)
    return
  }
  if (behavior.kind === "orch2" && !toolResultSeen) {
    const calls = behavior.children.map((agent) => ({ name: "subagent", args: subagentArgs(agent, `fake child ${agent}`, behavior.childPrompt) }))
    yield* toolCallChunks(id, model, calls, msgs)
    return
  }
  if (behavior.kind === "orch3") {
    if (hasBackgroundResult(msgs) || countToolResults(msgs) >= 2) {
      // A background result arrived, or the follow-up already went out: report and stop.
      const text = "orch3 done: the launch and the follow-up both reported"
      yield sseChunk(baseChunk(id, model, { role: "assistant", content: "" }, null))
      yield sseChunk(baseChunk(id, model, { content: text }, null))
      yield sseChunk(baseChunk(id, model, {}, "stop"))
      yield usageChunk(id, model, msgs)
      yield "data: [DONE]\n\n"
      return
    }
    if (countToolResults(msgs) === 1) {
      // The follow-up, once: the child of the launch, from the tool result or from /control/child.
      let child = childIDOf(msgs)
      if (child === undefined) child = controlChild
      if (child === undefined) {
        log(`orch3 follow-up: no child sessionID seen in the tool results; replying with a marker`)
        const text = "orch3 follow-up failed: no child sessionID seen"
        yield sseChunk(baseChunk(id, model, { role: "assistant", content: text }, null))
        yield sseChunk(baseChunk(id, model, {}, "stop"))
        yield usageChunk(id, model, msgs)
        yield "data: [DONE]\n\n"
        return
      }
      yield* toolCallChunks(id, model, [
        { name: "subagent", args: subagentArgs(behavior.children[0] ?? "plain", "fake child follow-up", "[[text]] follow-up reply", child) },
      ], msgs)
      return
    }
    yield* toolCallChunks(id, model, [{ name: "subagent", args: subagentArgs(behavior.children[0] ?? "plain", "fake child", behavior.childPrompt) }], msgs)
    return
  }
  if (behavior.kind === "tool" && !toolResultSeen) {
    yield* toolCallChunks(id, model, [{ name: behavior.toolName, args: { command: `sleep ${behavior.sleepSec}` } }], msgs)
    return
  }
  if (behavior.kind === "slow") {
    yield sseChunk(baseChunk(id, model, { role: "assistant", content: "" }, null))
    for (let i = 0; i < behavior.chunks; i++) {
      yield sseChunk(baseChunk(id, model, { content: `chunk${i} ` }, null))
      await new Promise((r) => setTimeout(r, behavior.delayMs))
    }
    yield sseChunk(baseChunk(id, model, { content: "slow stream done" }, null))
    yield sseChunk(baseChunk(id, model, {}, "stop"))
    yield usageChunk(id, model, msgs)
    yield "data: [DONE]\n\n"
    return
  }
  // plain text, in a few pieces so it is a real stream
  const text = behavior.kind === "tool" ? "tool finished; done." : `fake text reply ${id}`
  yield sseChunk(baseChunk(id, model, { role: "assistant", content: "" }, null))
  for (const p of text.split(" ")) {
    yield sseChunk(baseChunk(id, model, { content: p + " " }, null))
    await new Promise((r) => setTimeout(r, 2))
  }
  yield sseChunk(baseChunk(id, model, {}, "stop"))
  yield usageChunk(id, model, msgs)
  yield "data: [DONE]\n\n"
}

function completionJson(model: string, behavior: Behavior, msgs: unknown[]) {
  const id = nextId()
  const toolResultSeen = hasToolResult(msgs)
  if ((behavior.kind === "subagent" || behavior.kind === "launch" || behavior.kind === "orch2") && !toolResultSeen) {
    const calls =
      behavior.kind === "orch2"
        ? behavior.children.map((agent) => ({ id: `call_fake_${seq}`, type: "function" as const, function: { name: "subagent", arguments: JSON.stringify(subagentArgs(agent, "fake child", behavior.childPrompt)) } }))
        : [{ id: `call_fake_${seq}`, type: "function" as const, function: { name: "subagent", arguments: JSON.stringify(subagentArgs(behavior.children[0] ?? "plain", "fake child", behavior.childPrompt)) } }]
    return { id, object: "chat.completion", created: nowSec(), model, choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", tool_calls: calls } }], usage: usageFor(msgs) }
  }
  if (behavior.kind === "tool" && !toolResultSeen) {
    return {
      id, object: "chat.completion", created: nowSec(), model,
      choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", tool_calls: [{ id: `call_fake_${seq}`, type: "function", function: { name: behavior.toolName, arguments: JSON.stringify({ command: `sleep ${behavior.sleepSec}` }) } }] } }],
      usage: usageFor(msgs),
    }
  }
  const text = behavior.kind === "tool" ? "tool finished; done." : `fake text reply ${id}`
  return { id, object: "chat.completion", created: nowSec(), model, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: text } }], usage: usageFor(msgs) }
}

// --------------------------------------------------------------------------- control state

const server = Bun.serve({
  port: PORT,
  hostname: HOST,
  async fetch(req) {
    const url = new URL(req.url)
    const p = url.pathname

    if (req.method === "GET" && p === "/health") {
      const d = delayOf("health")
      if (d > 0) await new Promise((r) => setTimeout(r, d))
      return Response.json({ ok: true, pid: process.pid, port: PORT })
    }
    if (req.method === "GET" && p === "/v1/models") {
      const d = delayOf("models")
      if (d > 0) await new Promise((r) => setTimeout(r, d))
      return Response.json({ object: "list", data: [{ id: "qwen4-35b-a3b", object: "model" }, { id: "text", object: "model" }, { id: "tool", object: "model" }, { id: "slow", object: "model" }, { id: "error", object: "model" }] })
    }
    if (req.method === "GET" && p === "/slots") {
      const d = delayOf("slots")
      if (d > 0) await new Promise((r) => setTimeout(r, d))
      // kind "slots": an array; the board counts entries whose is_processing is exactly true.
      // Processing entries carry ctx_used `slotsCtxUsed` (default 2_000; POST /control/slots
      // may override it), idle entries 1_000 (ignored: an idle slot's KV is a cache that gives
      // way), every entry n_ctx 1_048_576 — so `slots: "auto"` reads KV.
      const entries = Array.from({ length: 6 }, (_, i) => ({
        name: `gpu-${i}`,
        is_processing: i < slotsBusy,
        ctx_used: i < slotsBusy ? slotsCtxUsed : 1_000,
        n_ctx: 1_048_576,
      }))
      return Response.json(entries)
    }
    if (req.method === "POST" && p === "/control/delay") {
      const body = (await req.json().catch(() => ({}))) as { path?: unknown; ms?: unknown }
      const path = typeof body.path === "string" ? body.path : ""
      const ms = typeof body.ms === "number" && Number.isFinite(body.ms) ? Math.max(0, Math.floor(body.ms)) : NaN
      if (!["slots", "models", "health"].includes(path) || Number.isNaN(ms)) return Response.json({ error: "path must be slots|models|health and ms a number" }, { status: 400 })
      if (ms === 0) delays.delete(path)
      else delays.set(path, ms)
      log(`control/delay ${path}=${ms}ms`)
      return Response.json({ ok: true, path, ms: delayOf(path) })
    }
    if (req.method === "POST" && p === "/control/slots") {
      const body = (await req.json().catch(() => ({}))) as { busy?: unknown; ctxUsed?: unknown }
      const n = typeof body.busy === "number" && Number.isFinite(body.busy) ? Math.max(0, Math.floor(body.busy)) : NaN
      if (Number.isNaN(n)) return Response.json({ error: "busy must be a number" }, { status: 400 })
      let ctxUsed: number | undefined
      if (body.ctxUsed !== undefined) {
        ctxUsed = typeof body.ctxUsed === "number" && Number.isFinite(body.ctxUsed) ? Math.max(0, Math.floor(body.ctxUsed)) : NaN
        if (Number.isNaN(ctxUsed)) return Response.json({ error: "ctxUsed must be a number >= 0" }, { status: 400 })
      }
      slotsBusy = n
      if (ctxUsed !== undefined) slotsCtxUsed = ctxUsed
      log(`control/slots busy=${n}${ctxUsed === undefined ? "" : ` ctxUsed=${ctxUsed}`}`)
      return Response.json({ ok: true, busy: slotsBusy, ctxUsed: slotsCtxUsed })
    }
    if (req.method === "POST" && p === "/control/events") {
      const body = (await req.json().catch(() => ({}))) as { operation?: unknown; id?: unknown; user_agent?: unknown; ttl_ms?: unknown }
      const id = typeof body.id === "string" ? body.id : ""
      if (id === "") return Response.json({ error: "id required" }, { status: 400 })
      const old = synthetic.get(id)
      if (old !== undefined) clearTimeout(old)
      synthetic.delete(id)
      if (body.operation === "upsert") {
        const r: Inflight = { id, userAgent: typeof body.user_agent === "string" ? body.user_agent : "fake-control/1.0" }
        inflight.set(id, r)
        broadcast({ operation: "upsert", request: entryOf(r) })
        const ttl = typeof body.ttl_ms === "number" && body.ttl_ms > 0 ? body.ttl_ms : undefined
        if (ttl !== undefined) synthetic.set(id, setTimeout(() => { synthetic.delete(id); trackEnd({ id, userAgent: r.userAgent }) }, ttl))
        log(`control/events upsert id=${id} ua=${r.userAgent}${ttl === undefined ? "" : ` ttl=${ttl}ms`}`)
      } else if (body.operation === "remove") {
        trackEnd({ id, userAgent: "" })
        log(`control/events remove id=${id}`)
      } else {
        return Response.json({ error: "operation must be upsert or remove" }, { status: 400 })
      }
      return Response.json({ ok: true })
    }
    if (req.method === "POST" && p === "/control/child") {
      const body = (await req.json().catch(() => ({}))) as { sessionID?: unknown }
      if (typeof body.sessionID !== "string" || body.sessionID === "") return Response.json({ error: "sessionID required" }, { status: 400 })
      controlChild = body.sessionID
      log(`control/child sessionID=${controlChild}`)
      return Response.json({ ok: true, sessionID: controlChild })
    }
    if (req.method === "GET" && p === "/control/state") {
      return Response.json({ pid: process.pid, port: PORT, log: LOG, slotsBusy, slotsCtxUsed, controlChild, inflight: [...inflight.values()] })
    }
    if (req.method === "GET" && p === "/api/events") {
      // kind "events": SSE in the wire format of src/eventstream.ts. A new subscriber gets the
      // full snapshot immediately, then one message per change.
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const enc = new TextEncoder()
          const send = (frame: string) => {
            try {
              controller.enqueue(enc.encode(frame))
            } catch {
              subscribers.delete(send)
            }
          }
          subscribers.add(send)
          send(`event:message\ndata:${JSON.stringify({ type: "inflight", data: JSON.stringify({ operation: "snapshot", requests: [...inflight.values()].map(entryOf) }) })}\n\n`)
          req.signal.addEventListener("abort", () => {
            subscribers.delete(send)
            try {
              controller.close()
            } catch {
              // already closed
            }
          })
        },
      })
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" } })
    }
    if (req.method === "POST" && (p === "/v1/chat/completions" || p === "/chat/completions")) {
      let body: { model?: unknown; messages?: unknown[]; stream?: unknown }
      try {
        body = (await req.json()) as typeof body
      } catch {
        body = {}
      }
      const model: string | undefined = typeof body.model === "string" ? body.model : undefined
      const msgs: unknown[] = Array.isArray(body.messages) ? body.messages : []
      const stream: boolean = body.stream !== false
      const behavior = decide(model, msgs)
      const toolResultSeen = hasToolResult(msgs)
      const tracked = trackStart(req)
      log(JSON.stringify({
        t: Date.now(), req: tracked.id, model, stream, nMessages: msgs.length, toolResultSeen,
        behavior: { kind: behavior.kind, sleepSec: behavior.sleepSec, chunks: behavior.chunks, delayMs: behavior.delayMs, children: behavior.children },
        ua: req.headers.get("user-agent"),
        lastUser: textOf(msgs).slice(-240),
      }))

      if (behavior.kind === "error") {
        // Non-retryable: HTTP 400 with an OpenAI-style error body. The AI SDK does not retry 4xx
        // (except 408/409/429), so the turn fails and the session records a failed execution.
        trackEnd(tracked)
        log(`error response for model=${model} req=${tracked.id}`)
        return new Response(JSON.stringify({ error: { message: "fake host non-retryable model error", type: "invalid_request_error", code: "fake_error", param: null } }), {
          status: 400, headers: { "content-type": "application/json" },
        })
      }

      if (stream) {
        const streamBody = new ReadableStream({
          async start(controller) {
            const enc = new TextEncoder()
            try {
              for await (const chunk of sseStream(model ?? "m", behavior, msgs)) {
                controller.enqueue(enc.encode(chunk))
              }
            } catch (e) {
              log(`stream error: ${String(e)} req=${tracked.id}`)
            } finally {
              trackEnd(tracked)
              controller.close()
            }
          },
        })
        return new Response(streamBody, { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" } })
      }
      const json = completionJson(model ?? "m", behavior, msgs)
      trackEnd(tracked)
      return Response.json(json)
    }
    // Anything else: a benign 404 so the client does not hang.
    log(`unhandled ${req.method} ${p}`)
    return new Response("not found", { status: 404 })
  },
})

log(`fake host listening on http://${HOST}:${PORT} pid=${process.pid}`)
console.log(`fake host on http://${HOST}:${PORT} pid=${process.pid} log=${LOG}`)
process.on("SIGTERM", () => {
  log(`fake host stopping pid=${process.pid}`)
  server.stop(true)
  process.exit(0)
})