/**
 * OpenCode wiring: the only file that imports `@opencode/plugin`. It adapts the
 * plugin API to the plain modules and holds no routing logic of its own.
 */
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { Model, Plugin, Provider } from "@opencode/plugin"
import { LimitBoard, type LimitSource, type LocalProbe } from "./board.ts"
import { parseOptions } from "./options.ts"
import { createRouter, type RetryEvent, type RouterDeps } from "./router.ts"
import { claudeHasLogin, claudeSource } from "./sources/claude.ts"
import { loadCodexToken, nodeCodexFs } from "./sources/codex-auth.ts"
import { localProbe } from "./sources/local.ts"
import { openaiSource } from "./sources/openai.ts"
import { openRouterSource } from "./sources/openrouter.ts"
import { formatStatus } from "./status.ts"
import { isCloud, type ModelRef, type Options } from "./types.ts"
import {
  childSessionID,
  cloudSwitch,
  isRefusal,
  providersIn,
  shortError,
  TIER_PROVIDER,
  validateTiers,
  withRoutingLine,
} from "./wiring.ts"

/** A closed local port: a tier model the router did not resolve fails at once instead of reaching anything. */
const CLOSED_BASE_URL = "http://127.0.0.1:9/v1"
const LOG = "[tier-router]"

const readText = (p: string) => readFile(p, "utf8")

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

    // 3. Entries the model registry does not know are dropped with a warning.
    let options: Options = parsed.options
    try {
      const known = new Set((await ctx.model.list()).data.map((m) => `${m.providerID}/${m.id}`))
      const checked = validateTiers(parsed.options.tiers, (m) => known.has(`${m.providerID}/${m.id}`))
      options = { ...parsed.options, tiers: checked.tiers }
      errors.push(...checked.errors)
    } catch (err) {
      console.error(LOG, "could not read the model registry:", shortError(err))
      errors.push(`models not checked against the registry (${shortError(err)})`)
    }

    // 4. Limit sources for the cloud providers in use, a liveness probe per local provider.
    const used = providersIn(options.tiers)
    const credentialsPath = join(homedir(), ".claude", ".credentials.json")
    const openRouterKey = async (): Promise<string | undefined> => {
      const connection = await ctx.integration.connection.active("openrouter")
      if (!connection) return undefined
      const credential = await ctx.integration.connection.resolve(connection)
      return credential?.type === "key" ? credential.key : undefined
    }
    const all: LimitSource[] = [
      claudeSource({ fetch, credentialsPath, readFile: readText }),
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
    const probes = await Promise.all([...used].filter((id) => !isCloud(id)).map((id) => probeFor(id)))

    async function probeFor(providerID: string): Promise<LocalProbe> {
      let baseURL: unknown
      try {
        baseURL = (await ctx.provider.get({ providerID })).data.settings?.baseURL
      } catch (err) {
        console.error(LOG, `could not read provider ${providerID}:`, shortError(err))
      }
      if (typeof baseURL === "string" && baseURL !== "") return localProbe({ fetch, providerID, baseURL })
      return {
        providerID,
        alive: () => Promise.reject(new Error("no settings.baseURL for this provider")),
      }
    }

    // 5. Whether a cloud provider has a login at all.
    const hasLogin = async (providerID: string): Promise<boolean> => {
      if (providerID === "claude-agent") return claudeHasLogin(readText, credentialsPath)
      if (providerID === "openai" || providerID === "openrouter") {
        return (await ctx.integration.connection.active(providerID)) !== undefined
      }
      return false
    }

    const board = new LimitBoard({ sources, probes, hasLogin, now: Date.now })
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
        return s.parentID === undefined ? { id: s.id, model } : { id: s.id, parentID: s.parentID, model }
      },
      async switchModel(sessionID, m) {
        const model = m.variant === undefined ? { providerID: m.providerID, id: m.id } : { providerID: m.providerID, id: m.id, variant: m.variant }
        await ctx.session.switchModel({ sessionID, model })
      },
      store,
      board,
      now: Date.now,
    })

    const statusText = async (): Promise<string> => formatStatus(await board.snapshot(router.cloud()), options, errors)

    const onTier = async (sessionID: string): Promise<boolean> => {
      try {
        return (await ctx.session.get({ sessionID })).model?.providerID === TIER_PROVIDER
      } catch {
        return false
      }
    }

    // 6. Session hooks.
    await ctx.session.hook("prompt", async (event) => {
      try {
        await router.onPrompt(event.sessionID)
      } catch (err) {
        if (err instanceof Error && isRefusal(err.message, Object.keys(options.tiers))) throw err
        const short = shortError(err)
        console.error(LOG, "routing failed:", short)
        // A tier session must not run unresolved; any other session goes on as it is.
        if (await onTier(event.sessionID)) throw new Error(`tier router failed: ${short}`)
      }
    })
    await ctx.session.hook("experimental.idle", (event) => router.onIdle(event.sessionID))
    await ctx.session.hook("retry", (event) => {
      try {
        const e: RetryEvent = { model: event.model, error: event.error, decision: { ...event.decision } }
        router.onRetry(e)
        if (event.decision.retry && !e.decision.retry) event.decision = { retry: false }
      } catch (err) {
        console.error(LOG, "retry hook failed:", shortError(err))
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
        console.error(LOG, "routing line failed:", shortError(err))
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
            console.error(LOG, "status failed:", shortError(err))
            return { content: `router status failed: ${shortError(err)}` }
          }
        },
      })
    })

    // 9. The /router command: `cloud on|off` switches cloud use; any text then posts the status.
    await ctx.command.transform((editor) => {
      editor.add({
        name: "router",
        description: "Tier router status; `/router cloud off` or `/router cloud on` switches cloud use",
        execute: async ({ sessionID, prompt }) => {
          try {
            const on = cloudSwitch(prompt.text)
            if (on !== undefined) router.setCloud(on)
            const head = on === undefined ? "" : `cloud switched ${on ? "on" : "off"}\n\n`
            // resume: false only shows the status; a model turn here would bypass the prompt hook.
            await ctx.session.synthetic({ sessionID, text: head + (await statusText()), description: "tier router status", resume: false })
          } catch (err) {
            console.error(LOG, "/router failed:", shortError(err))
          }
        },
      })
    })
    // Registrations are disposed by OpenCode when the plugin unloads; nothing else to clean up.
  },
})
