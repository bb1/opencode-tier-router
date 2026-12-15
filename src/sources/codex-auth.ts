import { randomUUID } from "node:crypto"
import { open, readFile, rename, unlink } from "node:fs/promises"
import { bounded, discard, errorName, TIMEOUT } from "./bounded.ts"

type Fetch = typeof fetch

/** The file access `loadCodexToken` needs. `writeAtomic` must replace the file in one step with the given mode. */
export type CodexFs = { read(p: string): Promise<string>; writeAtomic(p: string, data: string, mode: number): Promise<void> }
export type CodexToken = { accessToken: string; accountId: string }

const TOKEN_URL = "https://auth.openai.com/oauth/token"
const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
const REFRESH_WITHIN_MS = 24 * 3_600_000
const DEFAULT_TIMEOUT_MS = 10_000
const FILE_MODE = 0o600
const MERGED_FIELDS = ["access_token", "refresh_token", "id_token"] as const

/**
 * The plugin's own Codex login from `<dir>/auth.json`. With more than 24 h of
 * validity left the token is returned as is; otherwise it is refreshed and the
 * file rewritten atomically with mode 600 (retried once; a second failure goes
 * to `onSaveFailed`). A failed or timed-out refresh writes nothing; it, and a
 * 200 answer without an access token, yield the old token while it is still
 * valid, else undefined.
 * A missing or unreadable file yields undefined. Never throws, never logs.
 */
export async function loadCodexToken(deps: {
  dir: string; fetch: Fetch; now: () => number; fs: CodexFs; timeoutMs?: number
  onSaveFailed?: (errorClassName: string) => void
}): Promise<CodexToken | undefined> {
  const now = deps.now()
  const path = `${deps.dir}/auth.json`

  let file: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(await deps.fs.read(path))
    if (!isRecord(parsed)) return undefined
    file = parsed
  } catch {
    return undefined
  }
  const tokens = file.tokens
  if (!isRecord(tokens) || !isText(tokens.access_token) || !isText(tokens.account_id)) return undefined
  const current: CodexToken = { accessToken: tokens.access_token, accountId: tokens.account_id }

  const expiresAt = jwtExpiryMs(current.accessToken) // undecodable counts as expired
  if (expiresAt !== undefined && expiresAt - now > REFRESH_WITHIN_MS) return current
  const fallback = expiresAt !== undefined && expiresAt > now ? current : undefined

  if (!isText(tokens.refresh_token)) return fallback
  const answer = await requestRefresh(deps.fetch, tokens.refresh_token, deps.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  if (answer === undefined) return fallback

  const merged: Record<string, unknown> = { ...tokens }
  for (const field of MERGED_FIELDS) if (isText(answer[field])) merged[field] = answer[field]
  const next = { ...file, tokens: merged, last_refresh: new Date(now).toISOString() }
  // Saved even without a new access token: the answer may carry a rotated refresh_token.
  await save(deps.fs, path, `${JSON.stringify(next, null, 2)}\n`, deps.onSaveFailed)
  return isText(answer.access_token) ? { accessToken: answer.access_token, accountId: current.accountId } : fallback
}

/**
 * Writes the refreshed login, retrying once. If the server rotated the refresh
 * token, a lost write leaves the file holding a consumed one and every later
 * refresh fails, so a second failure is reported through `onSaveFailed` with
 * the error's class name only. Never throws.
 */
async function save(fs: CodexFs, path: string, data: string, onSaveFailed?: (errorClassName: string) => void): Promise<void> {
  let failure: unknown
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await fs.writeAtomic(path, data, FILE_MODE)
      return
    } catch (err) {
      failure = err
    }
  }
  try {
    onSaveFailed?.(errorName(failure))
  } catch {
    // A failing reporter must not lose the new token.
  }
}

/** The token endpoint's JSON answer on HTTP 200, else undefined (error status, timeout, network error, bad body). Never throws. */
async function requestRefresh(fetchFn: Fetch, refreshToken: string, timeoutMs: number): Promise<Record<string, unknown> | undefined> {
  try {
    const result = await bounded(timeoutMs, async (signal) => {
      const res = await fetchFn(TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ grant_type: "refresh_token", client_id: CLIENT_ID, refresh_token: refreshToken }),
        redirect: "error", // the refresh token must never follow a redirect to another host
        signal,
      })
      if (res.status !== 200) {
        discard(res)
        return undefined
      }
      const body: unknown = await res.json()
      return isRecord(body) ? body : undefined
    })
    return result === TIMEOUT ? undefined : result
  } catch {
    return undefined
  }
}

/** The `exp` claim of a JWT in epoch milliseconds, or undefined when it cannot be decoded. */
function jwtExpiryMs(token: string): number | undefined {
  const parts = token.split(".")
  if (parts.length !== 3) return undefined
  try {
    const payload: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))
    if (!isRecord(payload) || typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) return undefined
    return payload.exp * 1000
  } catch {
    return undefined
  }
}

/** The real filesystem: the write goes to a temp file in the same directory, made private, then renamed over the target. */
export const nodeCodexFs: CodexFs = {
  read: (p) => readFile(p, "utf8"),
  async writeAtomic(p, data, mode) {
    const tmp = `${p}.${randomUUID()}.tmp`
    try {
      const handle = await open(tmp, "wx", mode)
      try {
        await handle.chmod(mode) // the umask may have narrowed the mode given to open
        await handle.writeFile(data, "utf8")
        await handle.sync()
      } finally {
        await handle.close()
      }
      await rename(tmp, p)
    } catch (err) {
      await unlink(tmp).catch(() => {})
      throw err
    }
  },
}

const isText = (v: unknown): v is string => typeof v === "string" && v !== ""
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
