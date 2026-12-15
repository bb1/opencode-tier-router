/**
 * The skills bundled with the plugin: every `skills/<id>/SKILL.md` in the plugin's own package
 * directory. Plain module: the filesystem is injected, nothing here throws, and `index.ts` only
 * hands the result to OpenCode.
 */
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"

export type SkillFs = {
  readdir(dir: string): Promise<{ name: string; isDirectory: boolean }[]>
  readFile(path: string): Promise<string>
}

/** The shape OpenCode's `Skill.Info` takes: `path` is absolute, `content` is the body without frontmatter. */
export type BundledSkill = { id: string; name: string; description?: string; path: string; content: string }

export const nodeSkillFs: SkillFs = {
  readdir: async (dir) => (await readdir(dir, { withFileTypes: true })).map((d) => ({ name: d.name, isDirectory: d.isDirectory() })),
  readFile: (path) => readFile(path, "utf8"),
}

/**
 * Splits a `---` frontmatter block from the body. Top-level `key: value` lines only; an indented
 * line continues the previous value (YAML `>`/`|` markers carry no text of their own); one pair of
 * matching surrounding quotes is removed. Undefined when there is no complete block.
 */
export function parseFrontmatter(text: string): { fields: Record<string, string>; body: string } | undefined {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text)
  if (!m) return undefined
  const fields: Record<string, string> = {}
  let last: string | undefined
  for (const raw of m[1]!.split("\n")) {
    const line = raw.replace(/\r$/, "")
    const colon = line.indexOf(":")
    if (colon > 0 && !/^\s/.test(line)) {
      last = line.slice(0, colon).trim()
      const value = line.slice(colon + 1).trim()
      fields[last] = /^[>|][+-]?$/.test(value) ? "" : value
    } else if (last !== undefined && line.trim() !== "") {
      fields[last] = `${fields[last]} ${line.trim()}`.trim()
    }
  }
  for (const key of Object.keys(fields)) fields[key] = fields[key]!.replace(/^(["'])([\s\S]*)\1$/, "$2")
  return { fields, body: m[2]! }
}

/** The error's code (ENOENT, EACCES, …) or class name; never its message, which carries paths. */
const why = (err: unknown): string => {
  const code = (err as { code?: unknown })?.code
  return typeof code === "string" ? code : err instanceof Error ? err.name : "unknown error"
}

/**
 * Reads every `<dir>/<id>/SKILL.md` (directories starting with "." are ignored). Each problem —
 * an unreadable `dir`, an unreadable or missing SKILL.md, no frontmatter block, no `name` — is one
 * string in `errors`, and that skill is skipped. Never throws.
 */
export async function scanSkills(dir: string, fs: SkillFs): Promise<{ skills: BundledSkill[]; errors: string[] }> {
  const skills: BundledSkill[] = []
  const errors: string[] = []
  let entries: { name: string; isDirectory: boolean }[]
  try {
    entries = await fs.readdir(dir)
  } catch (err) {
    return { skills, errors: [`skills directory ${dir} not readable (${why(err)}); no bundled skill registered`] }
  }
  for (const entry of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (!entry.isDirectory || entry.name.startsWith(".")) continue
    const id = entry.name
    const path = join(dir, id, "SKILL.md")
    let text: string
    try {
      text = await fs.readFile(path)
    } catch (err) {
      errors.push(`skill "${id}": SKILL.md not readable (${why(err)}); skipped`)
      continue
    }
    const parsed = parseFrontmatter(text)
    if (!parsed) {
      errors.push(`skill "${id}": SKILL.md has no frontmatter block; skipped`)
      continue
    }
    const name = parsed.fields.name
    if (!name) {
      errors.push(`skill "${id}": SKILL.md frontmatter has no "name"; skipped`)
      continue
    }
    const description = parsed.fields.description
    skills.push({ id, name, ...(description ? { description } : {}), path, content: parsed.body })
  }
  return { skills, errors }
}
