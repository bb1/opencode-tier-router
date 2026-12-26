import { expect, test } from "bun:test"
import { homedir } from "node:os"
import { join } from "node:path"
import { refreshClaudeViaDoctor, type DoctorRun } from "../src/sources/claude.ts"

type RunCall = { bin: string; args: readonly string[]; opts: { timeout: number; cwd: string } }

function recordingRun(respond: (call: RunCall) => Promise<void>) {
  const calls: RunCall[] = []
  const run: DoctorRun = async (bin, args, opts) => {
    const call = { bin, args, opts }
    calls.push(call)
    await respond(call)
  }
  return { calls, run }
}

const enoent = () => Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT" })

test("runs claude doctor once, fixed args, bounded timeout", async () => {
  const { calls, run } = recordingRun(async () => {})
  await refreshClaudeViaDoctor({ run, cwd: "/home/u" })
  expect(calls).toEqual([{ bin: "claude", args: ["doctor"], opts: { timeout: 30_000, cwd: "/home/u" } }])
})

test("retries once at ~/.local/bin/claude on ENOENT", async () => {
  const { calls, run } = recordingRun(async (call) => {
    if (calls.length === 1) throw enoent()
  })
  await refreshClaudeViaDoctor({ run, cwd: "/home/u" })
  expect(calls).toHaveLength(2)
  expect(calls[1]!.bin).toBe(join(homedir(), ".local", "bin", "claude"))
  expect(calls[1]!.args).toEqual(["doctor"])
})

test("swallows a non-ENOENT failure and does not retry", async () => {
  const { calls, run } = recordingRun(async () => {
    throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })
  })
  await expect(refreshClaudeViaDoctor({ run, cwd: "/home/u" })).resolves.toBeUndefined()
  expect(calls).toHaveLength(1)
})

test("swallows a non-zero exit (rejected run)", async () => {
  const { calls, run } = recordingRun(async () => {
    throw Object.assign(new Error("Command failed: claude doctor"), { code: 1 })
  })
  await expect(refreshClaudeViaDoctor({ run, cwd: "/home/u" })).resolves.toBeUndefined()
  expect(calls).toHaveLength(1)
})

test("does not retry on ENOENT when the configured bin is not plain claude", async () => {
  const { calls, run } = recordingRun(async () => { throw enoent() })
  await expect(refreshClaudeViaDoctor({ run, bin: "/opt/claude", cwd: "/home/u" })).resolves.toBeUndefined()
  expect(calls).toHaveLength(1)
})
