/**
 * OpenCode wiring: the only file that imports `@opencode/plugin`. It adapts the
 * plugin API to the plain modules and holds no routing logic of its own.
 */
import { readFile } from "node:fs/promises"
import { randomBytes } from "node:crypto"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { Model, Plugin, Provider } from "@opencode/plugin"
import { describeError, LimitBoard, type LimitSource, type LocalProbe, type StreamSource } from "./board.ts"
import { parseOptions } from "./options.ts"
import { quietWindow } from "./quiet.ts"
import { createRouter, RouterFault, RouterRefusal, type PromptOutcome, type RetryEvent, type RouterDeps } from "./router.ts"
import { claudeHasLogin, claudeSource, refreshClaudeViaDoctor } from "./sources/claude.ts"
import { loadCodexToken, nodeCodexFs } from "./sources/codex-auth.ts"
import { bounded, TIMEOUT } from "./sources/bounded.ts"
import { localProbe } from "./sources/local.ts"
import { hostStatusSource, type HostStatusSource } from "./hoststatus.ts"
import { eventStream, type EventStream } from "./eventstream.ts"
import { createHistory, linuxBoot } from "./history.ts"
import { DEFAULT_FIVE_HOUR_PCT_PER_SLOT_H, DEFAULT_PCT_PER_SLOT_H, FIVE_HOUR_PCT_PER_SLOT_H, WEEKLY_PCT_PER_SLOT_H } from "./pacing.ts"
import { openaiSource } from "./sources/openai.ts"
import { openRouterSource } from "./sources/openrouter.ts"
import { nodeSkillFs, scanSkills } from "./skills.ts"
import { recordStepEvent, sharedContexts } from "./contexts.ts"
import { sessionSource, sharedPlacements } from "./sessions.ts"
import { formatStatus, withPacing } from "./status.ts"
import { isCloud, TIER_PROVIDER, type ModelRef, type Options } from "./types.ts"
import { childSessionID, cloudSwitch, CONTEXT_ENTRY_KEY, contextEntry, providersIn, validateTiers, withRoutingLine } from "./wiring.ts"

/** A closed local port: a tier model the router did not resolve fails at once instead of reaching anything. */
const CLOSED_BASE_URL = "http://127.0.0.1:9/v1"
const LOG = "[tier-router]"
const REGISTRY_TIMEOUT_MS = 5_000
const ENTRY_TIMEOUT_MS = 2_000
/** Going idle waits at most this long for the re-check of the session's model. */
const IDLE_ROUTE_TIMEOUT_MS = 5_000
/** A lost `session.step.ended` subscription is retried after this long. */
const STEP_RESUBSCRIBE_MS = 5_000
const STATUS_ASK = "Show me this tier router status exactly as it is, in a code block, with no commentary and no tool calls:\n\n"

const readText = (p: string) => readFile(p, "utf8")
/** The plugin's own package directory (this file is `<dir>/src/index.ts`); its skills are in `<dir>/skills`. */
const PLUGIN_DIR = dirname(dirname(fileURLToPath(import.meta.url)))

/** Live in-flight event streams, keyed by provider+url: a plugin reload stops the previous stream for the same key instead of leaking one. */
const activeStreams = new Map<string, EventStream>()
const streamKey = (providerID: string, url: string): string => `${providerID}\u0000${url}`

/** Set once the "no subagent tool" warning has been logged, so a reload does not repeat it. */
let warnedNoSubagentTool = false

export default Plugin.define({
  id: "tier-router",
  async setup(ctx) {
    // 1. Options.
    const parsed = parseOptions(ctx.options)
    const errors = [...parsed.errors]

    // 2. The placeholder provider, one model per configured tier.
    const tierID = Provider.ID.make(TIER_PROVIDER)
    await ctx.provider.transform((editor) => {
      editor.add({
        info: {
          ...Provider.Info.empty(tierID),
          name: "Tier router",
          activation: "enabled",
          package: "aisdk:@ai-sdk/openai-compatible",
          settings: { baseURL: CLOSED_BASE_URL },
        },
        models: Object.keys(parsed.options.tiers).map((name) => ({ ...Model.Info.default(tierID, Model.ID.make(name)), name })),
      })
    })

    // 3. Entries the model registry does not know are dropped with a warning. During setup the
    //    registry lists only OpenCode's built-in models (config providers come later), so the check
    //    runs when a tier-managed session prompts and for each status; it also heals after a late login.
    //    Until one check has succeeded no entry counts as checked: no tier is available and no
    //    provider is read. A failed or timed-out check keeps the previous checked result.
    let options: Options = { ...parsed.options, tiers: {} }
    let inUse = new Set<string>() // providers of the entries that passed the last successful check
    let checkedErrors: string[] = [] // warnings of the last successful check
    let registryErrors: string[] = ["model registry not read yet; no tier is available until it is"]
    let checkedOnce = false
    let checking: Promise<void> | undefined
    const runCheck = async (): Promise<void> => {
      let failure: string
      try {
        const listed = await bounded(REGISTRY_TIMEOUT_MS, () => ctx.model.list())
        if (listed !== TIMEOUT) {
          const known = new Set(listed.data.map((m) => `${m.providerID}/${m.id}`))
          const checked = validateTiers(parsed.options.tiers, (m) => known.has(`${m.providerID}/${m.id}`))
          options = { ...parsed.options, tiers: checked.tiers }
          inUse = providersIn(checked.tiers)
          checkedErrors = checked.errors
          registryErrors = checkedErrors
          checkedOnce = true
          return
        }
        failure = `no answer within ${REGISTRY_TIMEOUT_MS / 1000} s`
      } catch (err) {
        failure = describeError(err)
      }
      console.error(LOG, "could not read the model registry:", failure)
      registryErrors = checkedOnce
        ? [...checkedErrors, `model registry check failed (${failure}); the previous check stays in force`]
        : [`model registry not read yet (${failure}); no tier is available until it is`]
    }
    /** Never throws; concurrent callers share the check in flight. */
    const checkRegistry = (): Promise<void> => {
      checking ??= runCheck().finally(() => {
        checking = undefined
      })
      return checking
    }
    const registry: RouterDeps["registry"] = {
      refresh: checkRegistry,
      missing: (tier) => Object.hasOwn(parsed.options.tiers, tier) && !Object.hasOwn(options.tiers, tier),
    }

    // 4. Limit sources for the cloud providers configured, a liveness probe per local provider.
    //    The board reads only those still in use after the registry check.
    const used = providersIn(parsed.options.tiers)
    used.delete(TIER_PROVIDER)
    const credentialsPath = join(homedir(), ".claude", ".credentials.json")
    const openRouterKey = async (): Promise<string | undefined> => {
      const connection = await ctx.integration.connection.active("openrouter")
      if (!connection) return undefined
      const credential = await ctx.integration.connection.resolve(connection)
      return credential?.type === "key" ? credential.key : undefined
    }
    const all: LimitSource[] = [
      claudeSource({ fetch, credentialsPath, readFile: readText, refresh: () => refreshClaudeViaDoctor({ bin: process.env.CLAUDE_CLI ?? "claude" }) }),
      openaiSource({
        fetch,
        token: () =>
          loadCodexToken({
            dir: options.codexHome,
            fetch,
            now: Date.now,
            fs: nodeCodexFs,
            onSaveFailed: (name) => console.error(LOG, "could not save the Codex login:", name),
          }),
      }),
      openRouterSource({ fetch, key: openRouterKey }),
    ]
    const sources = all.filter((s) => used.has(s.providerID))
    // The base URL is read at every check, so a provider configured or started later heals without a reload.
    const baseURLOf = (providerID: string) => async (): Promise<string | undefined> => {
      const url: unknown = (await ctx.provider.get({ providerID })).data.settings?.baseURL
      return typeof url === "string" ? url : undefined
    }
    const probes: LocalProbe[] = [...used]
      .filter((id) => !isCloud(id))
      .map((providerID) =>
        localProbe({
          fetch,
          providerID,
          baseURL: baseURLOf(providerID),
          quiet: () => quietWindow(providerID, Date.now(), options.quietHours) !== undefined,
        }),
      )
    // Host busy endpoints for the local providers that configure one; quiet-gated like the probes.
    const hostStatus: HostStatusSource[] = [...used]
      .filter((id) => !isCloud(id) && Object.hasOwn(options.hostStatus, id))
      .flatMap((providerID) => {
        const cfg = options.hostStatus[providerID]
        if (cfg.kind === "events") return [] // kinds "slots"/"queue" are polled below; "events" streams
        return [
          hostStatusSource({
            fetch,
            providerID,
            url: cfg.url,
            kind: cfg.kind,
            quiet: () => quietWindow(providerID, Date.now(), options.quietHours) !== undefined,
          }),
        ]
      })
    // Live in-flight streams for the providers whose hostStatus kind is "events": the board reads
    // their ours/total counts on every snapshot; quiet-gated like every other request to the host.
    const streams: EventStream[] = []
    for (const providerID of [...used]) {
      if (isCloud(providerID) || !Object.hasOwn(options.hostStatus, providerID)) continue
      const cfg = options.hostStatus[providerID]
      if (cfg.kind !== "events") continue
      const key = streamKey(providerID, cfg.url)
      activeStreams.get(key)?.stop() // a reload must not leak a second stream to the same host
      const stream = eventStream({
        fetch,
        providerID,
        url: cfg.url,
        quiet: () => quietWindow(providerID, Date.now(), options.quietHours) !== undefined,
      })
      activeStreams.set(key, stream)
      streams.push(stream)
    }

    // 5. Whether a cloud provider has a login at all.
    const hasLogin = async (providerID: string): Promise<boolean> => {
      if (providerID === "claude-agent") return claudeHasLogin(readText, credentialsPath)
      if (providerID === "openai" || providerID === "openrouter") {
        return (await ctx.integration.connection.active(providerID)) !== undefined
      }
      return false
    }

    // Consumption history: built before the board (the board emits to it). The router reference is
    // assigned right after createRouter — flushes happen on prompts, long after setup, so the
    // closure never sees a half-built generation; before that it falls back to the parsed option.
    const instanceId = randomBytes(8).toString("hex")
    let routerRef: { cloud(): boolean } | undefined
    const history = createHistory({
      path: parsed.options.historyPath,
      cloudOn: () => routerRef?.cloud() ?? parsed.options.cloud,
      now: Date.now,
      instanceId,
      maxRunningMs: parsed.options.maxRunningMinutes * 60_000,
      seeds: { weekly: DEFAULT_PCT_PER_SLOT_H, fiveHour: DEFAULT_FIVE_HOUR_PCT_PER_SLOT_H },
      overrides: { weekly: WEEKLY_PCT_PER_SLOT_H, fiveHour: FIVE_HOUR_PCT_PER_SLOT_H },
      log: (line) => console.error(line),
      boot: linuxBoot,
    })

    // OpenCode's own record of running sessions, read last on every snapshot; the placements bridge
    // the gap until OpenCode marks a session running. The map is shared by every location of this
    // server and survives a plugin reload, which is exactly what the in-memory counts cannot do.
    const sessions = sessionSource({
      list: (input) => ctx.session.list(input),
      now: Date.now,
      maxIdleMs: parsed.options.maxRunningMinutes * 60_000,
      log: (line) => console.error(line),
    })

    const board = new LimitBoard({
      sources,
      probes,
      hostStatus,
      streams,
      sessions,
      placements: sharedPlacements(),
      hasLogin,
      now: Date.now,
      active: (providerID) => inUse.has(providerID),
      quiet: (providerID, at) => quietWindow(providerID, at, options.quietHours) !== undefined,
      minMarkMs: parsed.options.cooldownMinutes * 60_000,
      maxRunningMs: parsed.options.maxRunningMinutes * 60_000,
      kvHoldSeconds: parsed.options.kvHoldSeconds,
      history,
      log: (line) => console.error(line),
    })
    // Step sizes for held-KV admission: the only feed into the shared contexts map.
    // A lost subscription would silently read held KV as 0, so it is logged once per
    // outage, flagged for the status, and retried after STEP_RESUBSCRIBE_MS.
    let stepEventsDown = false
    let stopStepSubscription = false
    // Aborted in cleanup so an active subscription ends at once, instead of
    // waiting for the next retry slice; the stop flag still guards resubscribes.
    const stepAbort = new AbortController()
    void (async () => {
      let outageLogged = false
      while (!stopStepSubscription) {
        try {
          for await (const event of ctx.event.subscribe({ types: ["session.step.ended"], signal: stepAbort.signal })) {
            if (event?.type !== "session.step.ended") continue
            stepEventsDown = false
            outageLogged = false
            recordStepEvent(sharedContexts(), event, Date.now())
          }
        } catch {
          // A throw and a normal end are the same outage: fall through to the retry.
        }
        if (stopStepSubscription) break
        if (!outageLogged) {
          console.error(LOG, "session.step.ended subscription lost; held KV may read 0")
          outageLogged = true
        }
        stepEventsDown = true
        // Wait out the retry delay in slices, so cleanup stops the loop at once.
        for (let waited = 0; waited < STEP_RESUBSCRIBE_MS && !stopStepSubscription; waited += 100) {
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
      }
    })()

    const store: RouterDeps["store"] = {
      get: (key) => ctx.storage.get(key),
      set: (key, value) => ctx.storage.set(key, value as Parameters<typeof ctx.storage.set>[1]),
      remove: (key) => ctx.storage.remove(key),
    }
    const router = createRouter(() => options, {
      async getSession(sessionID) {
        const s = await ctx.session.get({ sessionID })
        // No model recorded: never a tier model, and never the model the router set.
        const model: ModelRef = s.model ?? { providerID: "", id: "" }
        const agent = typeof s.agent === "string" && s.agent !== "" ? s.agent : undefined
        if (s.parentID === undefined) return { id: s.id, model, ...(agent === undefined ? {} : { agent }) }
        return { id: s.id, parentID: s.parentID, model, ...(agent === undefined ? {} : { agent }) }
      },
      async switchModel(sessionID, m) {
        const model = m.variant === undefined ? { providerID: m.providerID, id: m.id } : { providerID: m.providerID, id: m.id, variant: m.variant }
        await ctx.session.switchModel({ sessionID, model })
      },
      async removeSession(sessionID) {
        await ctx.session.remove({ sessionID })
      },
      // Live on 2.5.1: when a child's first prompt is admitted, its context is empty (the prompt is
      // stored after the hook); a later prompt sees model-switched, user, assistant and idle messages.
      // Every stored message counts, bookkeeping included; the admitted one is excluded in case it is stored first.
      async hasHistory(sessionID, admittedMessageID) {
        const messages = await ctx.session.context({ sessionID })
        return messages.some((m) => m.id !== admittedMessageID)
      },
      registry,
      store,
      board,
      now: Date.now,
      log: (line) => console.error(line),
    })
    routerRef = router // the history cloud gate follows the live switch from here on
    await router.load() // the `/router cloud on|off` switch survives a reload

    const statusText = async (): Promise<string> => {
      await checkRegistry()
      const snap = await board.snapshot(router.cloud())
      // The record's absence is fail-open, but it is not silent: the status names the fallback —
      // the last good list while it is under 60 s old, the router's own count after that.
      const warnings = [...errors, ...registryErrors]
      if (sessions.failing()) {
        const age = board.recordAgeMs()
        warnings.push(
          age === undefined
            ? "session list not readable; slots use the router's own count"
            : `session list not readable; slots use the list read ${Math.floor(age / 1000)} s ago`,
        )
      }
      if (stepEventsDown) warnings.push("session.step.ended events not flowing; held KV may be understated")
      return withPacing(formatStatus(snap, options, warnings, router.managedCount()), snap, options)
    }

    // 6. Session hooks.
    // A primary session has no subagent result to carry its routing line. A route that is not sticky
    // (first route, new model, fallback, overflow, return) is logged, and the model is told through the
    // session's `tier-router` instruction entry, which a release removes. (Live on 2.5.1 a synthetic
    // message reached the model but no client showed it.) A failing or silent entry call is logged
    // and never holds or fails the prompt.
    const entry = async (call: () => Promise<void>): Promise<void> => {
      try {
        const done = await bounded(ENTRY_TIMEOUT_MS, call)
        if (done === TIMEOUT) console.error(LOG, "context entry failed:", `no answer within ${ENTRY_TIMEOUT_MS / 1000} s`)
      } catch (err) {
        console.error(LOG, "context entry failed:", describeError(err))
      }
    }
    const announce = async (sessionID: string, outcome: PromptOutcome | undefined): Promise<void> => {
      if (outcome === undefined || !outcome.primary) return
      if (outcome.kind === "released") {
        await entry(() => ctx.session.instructions.entry.remove({ sessionID, key: CONTEXT_ENTRY_KEY }))
        return
      }
      router.takeRoutingLine(sessionID) // no subagent result will take it
      if (outcome.sticky) return
      console.error(`${LOG} session ${sessionID}: ${outcome.line}`)
      await entry(() => ctx.session.instructions.entry.put({ sessionID, key: CONTEXT_ENTRY_KEY, value: contextEntry(outcome) }))
    }
    await ctx.session.hook("prompt", async (event) => {
      try {
        await announce(event.sessionID, await router.onPrompt(event.sessionID, event.messageID))
      } catch (err) {
        if (err instanceof RouterRefusal) throw err
        // A tier session must not run unresolved; any other session goes on as it is.
        const fault = err instanceof RouterFault
        const short = describeError(fault ? err.cause : err)
        console.error(LOG, "routing failed:", short)
        // The throw is a defect to OpenCode — session hooks run as bare promises — and ends the
        // turn when another tool call of the same step is still running. The wrapper in 7b routes
        // a subagent's launch through the promise adapter, so there it is a tool error instead.
        if (fault) throw new Error(`tier router failed: ${short}`)
      }
    })
    await ctx.session.hook("experimental.idle", async (event) => {
      router.onIdle(event.sessionID)
      // A subagent's result wakes the session without the prompt hook, so its model is checked now.
      try {
        await bounded(IDLE_ROUTE_TIMEOUT_MS, async (signal) => announce(event.sessionID, await router.onIdleRoute(event.sessionID, signal)))
      } catch (err) {
        console.error(LOG, "idle hook failed:", describeError(err))
      }
    })
    await ctx.session.hook("retry", async (event) => {
      try {
        const e: RetryEvent = { model: event.model, error: event.error, decision: { ...event.decision } }
        const capped = router.onRetry(e)
        if (event.decision.retry && !e.decision.retry) event.decision = { retry: false }
        if (!capped) return
        // OpenCode selects the session's model again for each attempt, so a switch made here serves the
        // retry, on any provider, and the turn goes on. (Live on 2.6.7; see test/live/README.md.)
        const outcome = await router.onCapped(event.sessionID, event.model)
        if (outcome === undefined) return
        event.decision = { retry: true, delay: 0 }
        if (outcome.kind !== "routed") return
        if (outcome.primary) return await announce(event.sessionID, outcome)
        router.takeRoutingLine(event.sessionID) // the launch receipt has gone out; a later result must not carry this line
        console.error(`${LOG} session ${event.sessionID}: ${outcome.line}`)
      } catch (err) {
        console.error(LOG, "retry hook failed:", describeError(err))
      }
    })
    // A 2xx from a provider is real model work on it: confirms any unverified recovery.
    await ctx.session.hook("http.response", (event) => {
      try {
        if (event.response.ok) board.noteSuccess(event.model.providerID)
      } catch {
        // never throws
      }
    })

    // 7. The routing line, in front of a subagent's result.
    await ctx.tool.hook("execute.after", (event) => {
      try {
        if (event.tool !== "subagent" || event.status !== "completed") return
        const childID = childSessionID(event.result.output)
        if (childID === undefined) return
        const line = router.takeRoutingLine(childID)
        if (line === undefined) return
        const content = withRoutingLine(event.result.content, line)
        if (content !== undefined) event.result = { ...event.result, content }
      } catch (err) {
        console.error(LOG, "routing line failed:", describeError(err))
      }
    })

    // 7b. Wrap the built-in `subagent` tool's execute. When a launch is refused — or fails for
    // any other reason — the router's error is thrown from the `prompt` hook, where OpenCode runs
    // session hooks as a bare promise and treats a throw as a defect; a defect ends the
    // orchestrator's whole turn whenever another tool call of the same step is still running.
    // Replacing `execute` with a NEW function routes the call through OpenCode's promise adapter,
    // which converts any rejection into a `Tool.Error` for that call alone, so a refused launch
    // returns the router's exact text as a tool error and the turn goes on. The replacement MUST
    // be a new function: left as it is, the adapter keeps the original and the refusal stays a
    // turn-ending defect. It looks like a no-op and is not. Installing it must never throw (a
    // throw would disable the whole plugin), and a missing tool is warned about once, not per reload.
    await ctx.tool.transform((editor) => {
      try {
        if (editor.get("subagent") === undefined) {
          if (!warnedNoSubagentTool) {
            warnedNoSubagentTool = true
            console.error(LOG, "no subagent tool to wrap; a refused launch may end the turn")
          }
          return
        }
        editor.update("subagent", (tool) => {
          const inner = tool.execute
          tool.execute = ((input: any, context: any) => inner(input, context)) as typeof inner
        })
      } catch (err) {
        console.error(LOG, "subagent wrapper not installed:", describeError(err))
      }
    })

    // 8. The status tool.
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "router_status",
        description:
          "Tier router status: per provider its state, used %, reset time, running sessions and overflow spend today; " +
          "per tier the model it would use now and why; config warnings.",
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: async () => {
          try {
            return { content: await statusText() }
          } catch (err) {
            console.error(LOG, "status failed:", describeError(err))
            return { content: `router status failed: ${describeError(err)}` }
          }
        },
      })
    })

    // 9. The /router command: `cloud on|off` switches cloud use; then the status is posted as a
    //    normal prompt, so the model shows it at once. A prompt passes the prompt hook, so this
    //    also works on a tier/* session. (A synthetic message only waits in the inbox for the next
    //    turn, and one that resumes the session skips the prompt hook.)
    await ctx.command.transform((editor) => {
      editor.add({
        name: "router",
        description: "Tier router status; `/router cloud off` or `/router cloud on` switches cloud use",
        execute: async ({ sessionID, prompt, delivery }) => {
          try {
            const on = cloudSwitch(prompt.text)
            if (on !== undefined) await router.setCloud(on)
            // The cloud_off close-out is the one write history accepts after the flip (spec §1.7):
            // the counted sessions stay, their intervals close.
            if (on === false) board.closeOpenIntervals("cloud_off")
            const head = on === undefined ? "" : `cloud switched ${on ? "on" : "off"}\n`
            let status: string
            try {
              status = await statusText()
            } catch (err) {
              status = `tier router status failed: ${describeError(err)}`
            }
            await ctx.session.prompt({ sessionID, text: STATUS_ASK + head + status, delivery })
          } catch (err) {
            console.error(LOG, "/router failed:", describeError(err))
          }
        },
      })
    })
    // 10. The bundled skills, `skills/<id>/SKILL.md`. The bundled version replaces a skill of the same id
    //     that the editor holds when this runs (a built-in or another plugin's). Live on 2.5.1, skill
    //     directories such as ~/.agents/skills are merged after every plugin transform (also after
    //     `ctx.skill.reload()`) and win on the same id; the editor never sees them. Nothing here fails
    //     setup: a throw escaping the editor callback would disable the whole plugin, so each skill is
    //     added on its own.
    try {
      const bundled = await scanSkills(join(PLUGIN_DIR, "skills"), nodeSkillFs)
      for (const e of bundled.errors) console.error(LOG, e)
      await ctx.skill.transform((editor) => {
        for (const skill of bundled.skills) {
          try {
            if (editor.get(skill.id) !== undefined) {
              editor.remove(skill.id)
              console.error(`${LOG} skill "${skill.id}": the bundled version replaces the one registered elsewhere`)
            }
            editor.add(skill as Parameters<typeof editor.add>[0])
          } catch (err) {
            console.error(LOG, `skill "${skill.id}" not registered:`, describeError(err))
          }
        }
      })
    } catch (err) {
      console.error(LOG, "skills not registered:", describeError(err))
    }
    // Registrations are disposed by OpenCode when the plugin unloads. The event streams are ours:
    // OpenCode awaits the cleanup returned here when this generation is replaced or unloaded, so a
    // config change (which re-runs setup with the new options) never leaks a stream. The module
    // registry above is the backstop for the same reason. The consumption history closes with the
    // generation: open intervals end as "unload", the queue drains, then the DB closes.
    return () => {
      stopStepSubscription = true
      stepAbort.abort()
      for (const s of streams) s.stop()
      board.closeOpenIntervals("unload")
      history.flushSync()
      history.close()
    }
  },
})
