/**
 * The llama-swap in-flight event stream: a long-lived consumer of `GET /api/events` (SSE) that keeps
 * a live map of the requests the host is processing right now, split by who sent them.
 *
 * Wire shape (verified against the live server 2026-12-17): SSE frames of
 *   event:message
 *   data:{"type":"<messageType>","data":"<json string>"}
 * Only `"inflight"` envelopes matter; their payload is
 *   { operation: "snapshot" | "upsert" | "remove", requests?: entry[], request?: entry, id?: string }
 * A new subscriber is sent the full current snapshot immediately, then one message per change, so a
 * missed message self-heals at the next snapshot (reconnect). An entry counts as *ours* when its
 * `User-Agent` header (matched case-insensitively) starts with `opencode/` — OpenCode hardcodes that
 * prefix on every model request, hermes and manual clients send their own.
 *
 * `counts()` reports `{ ours, total }` while connected and `undefined` otherwise — the board falls
 * back to its internal session counts whenever the stream is down (fail-open, never a refusal).
 */

export type InflightCounts = { ours: number; total: number }

export interface EventStream {
  readonly providerID: string
  /** Latest counts, or `undefined` when disconnected or not yet synced. Never throws. */
  counts(): InflightCounts | undefined
  stop(): void
}

export interface EventStreamDeps {
  fetch: typeof fetch
  providerID: string
  url: string
  quiet: () => boolean
  /** Minimum gap between reconnect attempts, ms. Default 5000. */
  retryMs?: number
  /** Lifecycle check interval, ms. Default 1000. */
  tickMs?: number
  /** A connect that sends no response headers within this is aborted and retried, ms. Default 5000. */
  connectTimeoutMs?: number
}

const OURS_UA_PREFIX = "opencode/"

/** An in-flight entry is ours when its User-Agent starts with `opencode/`, case-insensitively. */
function isOurs(reqHeaders: unknown): boolean {
  if (typeof reqHeaders !== "object" || reqHeaders === null || Array.isArray(reqHeaders)) return false
  for (const [key, value] of Object.entries(reqHeaders as Record<string, unknown>)) {
    if (key.toLowerCase() === "user-agent" && typeof value === "string" && value.toLowerCase().startsWith(OURS_UA_PREFIX)) return true
  }
  return false
}

export function eventStream(deps: EventStreamDeps): EventStream {
  const entries = new Map<string, boolean>() // request id -> ours
  let connected = false
  let connecting = false
  let stopped = false
  let controller: AbortController | undefined
  let lastAttemptAt = 0

  const retryMs = deps.retryMs ?? 5_000
  const tickMs = deps.tickMs ?? 1_000
  const connectTimeoutMs = deps.connectTimeoutMs ?? 5_000

  const addEntry = (r: unknown): void => {
    if (typeof r !== "object" || r === null) return
    const rec = r as { id?: unknown; req_headers?: unknown }
    if (typeof rec.id !== "string" || rec.id === "") return
    entries.set(rec.id, isOurs(rec.req_headers))
  }

  const applyPayload = (payload: unknown): void => {
    if (typeof payload !== "object" || payload === null) return
    const o = payload as { operation?: unknown; requests?: unknown; request?: unknown; id?: unknown }
    if (o.operation === "snapshot") {
      if (!Array.isArray(o.requests)) return // wrong shape: keep the previous map
      entries.clear()
      for (const r of o.requests) addEntry(r)
    } else if (o.operation === "upsert") {
      if (typeof o.request === "object" && o.request !== null) addEntry(o.request)
    } else if (o.operation === "remove") {
      if (typeof o.id === "string") entries.delete(o.id)
    }
  }

  /** One SSE frame: the `data:` lines (joined per the SSE spec) carry a JSON envelope. */
  const handleFrame = (frameText: string): void => {
    let data: string | undefined
    for (const line of frameText.split("\n")) {
      if (!line.startsWith("data:")) continue
      const payload = line.slice(5).replace(/^ /, "")
      data = data === undefined ? payload : `${data}\n${payload}`
    }
    if (data === undefined || data === "") return
    let envelope: unknown
    try {
      envelope = JSON.parse(data)
    } catch {
      return // malformed envelope: ignore this frame
    }
    if (typeof envelope !== "object" || envelope === null) return
    const env = envelope as { type?: unknown; data?: unknown }
    if (env.type !== "inflight" || typeof env.data !== "string") return
    let payload: unknown
    try {
      payload = JSON.parse(env.data)
    } catch {
      return // malformed payload: ignore
    }
    applyPayload(payload)
  }

  const consume = async (body: ReadableStream<Uint8Array>): Promise<void> => {
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let sep = buffer.indexOf("\n\n")
      while (sep >= 0) {
        handleFrame(buffer.slice(0, sep))
        buffer = buffer.slice(sep + 2)
        sep = buffer.indexOf("\n\n")
      }
    }
  }

  const disconnect = (): void => {
    connected = false
    entries.clear() // a stale map must not outlive the connection
    controller?.abort()
    controller = undefined
  }

  const connect = async (): Promise<void> => {
    if (stopped || connected || connecting || deps.quiet()) return
    connecting = true
    lastAttemptAt = Date.now()
    const ac = new AbortController()
    controller = ac
    const timeout = setTimeout(() => ac.abort(), connectTimeoutMs)
    try {
      const res = await deps.fetch(deps.url, { headers: { accept: "text/event-stream" }, signal: ac.signal })
      clearTimeout(timeout)
      if (deps.quiet()) {
        ac.abort() // the window opened while connecting: nothing stays connected
        return
      }
      if (!res.ok || res.body === null) return // the tick retries
      connected = true
      await consume(res.body)
      // the stream ended on its own
    } catch {
      // aborted or dead
    } finally {
      connecting = false
      if (connected) disconnect() // stream ended or died: drop the reading; the tick retries unless quiet/stopped
    }
  }

  // One lifecycle tick: close inside a quiet window, (re)connect outside it, gated by retryMs.
  const timer = setInterval(() => {
    if (stopped) return
    if (deps.quiet()) {
      if (connected) controller?.abort() // closed within one tick; an open socket sends no requests
      return
    }
    if (!connected && Date.now() - lastAttemptAt >= retryMs) void connect()
  }, tickMs)
  // The tick must not hold a process open by itself; a live server has its own handles, and tests
  // must be able to exit.
  ;(timer as unknown as { unref?: () => void }).unref?.()

  if (!deps.quiet()) void connect()

  return {
    providerID: deps.providerID,
    counts(): InflightCounts | undefined {
      if (!connected) return undefined
      let ours = 0
      for (const o of entries.values()) if (o) ours++
      return { ours, total: entries.size }
    },
    stop(): void {
      stopped = true
      clearInterval(timer)
      disconnect()
    },
  }
}