import { expect, test } from "bun:test"
import { nodeSkillFs, parseFrontmatter, scanSkills, type SkillFs } from "../src/skills.ts"

/** A fake filesystem: directories map to their entries, files to their text; anything else is missing. */
function fakeFs(tree: { dirs: Record<string, string[]>; files: Record<string, string>; unreadable?: string[] }): SkillFs {
  const isDir = (p: string) => Object.hasOwn(tree.dirs, p)
  return {
    async readdir(dir) {
      if (!isDir(dir)) throw Object.assign(new Error(`ENOENT: no such file or directory, scandir '${dir}'`), { code: "ENOENT" })
      return tree.dirs[dir]!.map((name) => ({ name, isDirectory: isDir(`${dir}/${name}`) }))
    },
    async readFile(p) {
      if (tree.unreadable?.includes(p)) throw Object.assign(new Error(`EACCES: permission denied, open '${p}'`), { code: "EACCES" })
      const text = tree.files[p]
      if (text === undefined) throw Object.assign(new Error(`ENOENT: no such file or directory, open '${p}'`), { code: "ENOENT" })
      return text
    },
  }
}

const SKILL = "---\nname: alpha\ndescription: Does alpha things.\n---\n# Alpha\n\nBody line.\n"

// parseFrontmatter

test("parseFrontmatter splits name, description and the body", () => {
  expect(parseFrontmatter(SKILL)).toEqual({ fields: { name: "alpha", description: "Does alpha things." }, body: "# Alpha\n\nBody line.\n" })
})

test("parseFrontmatter: CRLF, quoted values, a folded multi-line description", () => {
  const text = '---\r\nname: "beta"\r\ndescription: >\r\n  Line one\r\n  line two.\r\n---\r\nBody\r\n'
  expect(parseFrontmatter(text)).toEqual({ fields: { name: "beta", description: "Line one line two." }, body: "Body\r\n" })
})

test("parseFrontmatter: no frontmatter block → undefined", () => {
  expect(parseFrontmatter("# Just a body\n")).toBeUndefined()
  expect(parseFrontmatter("---\nname: x\nno closing fence\n")).toBeUndefined()
})

// scanSkills

const ROOT = "/plug/skills"

test("scanSkills: every <id>/SKILL.md becomes a skill with id, name, description, absolute path and the body as content", async () => {
  const fs = fakeFs({
    dirs: { [ROOT]: ["alpha", "beta", "README.md", ".hidden"], [`${ROOT}/alpha`]: ["SKILL.md"], [`${ROOT}/beta`]: ["SKILL.md", "scripts"], [`${ROOT}/beta/scripts`]: [], [`${ROOT}/.hidden`]: ["SKILL.md"] },
    files: {
      [`${ROOT}/alpha/SKILL.md`]: SKILL,
      [`${ROOT}/beta/SKILL.md`]: "---\nname: beta\n---\nBeta body\n",
      [`${ROOT}/.hidden/SKILL.md`]: SKILL,
    },
  })
  const out = await scanSkills(ROOT, fs)
  expect(out.errors).toEqual([])
  expect(out.skills).toEqual([
    { id: "alpha", name: "alpha", description: "Does alpha things.", path: `${ROOT}/alpha/SKILL.md`, content: "# Alpha\n\nBody line.\n" },
    { id: "beta", name: "beta", path: `${ROOT}/beta/SKILL.md`, content: "Beta body\n" },
  ])
})

test("scanSkills: a missing skills directory is one error and no skill; never throws", async () => {
  const out = await scanSkills(ROOT, fakeFs({ dirs: {}, files: {} }))
  expect(out.skills).toEqual([])
  expect(out.errors).toEqual([`skills directory ${ROOT} not readable (ENOENT); no bundled skill registered`])
})

// ---- the bundled skills on disk ----
// The reporting skills must keep a rendered Markdown-table output format: a
// silent revert to a code-block / aligned-CLI example is a regression, and
// these guard it without pinning example numbers.

const SKILLS_DIR = new URL("../skills", import.meta.url).pathname

async function bundledSkill(id: string) {
  const parsed = parseFrontmatter(await Bun.file(`${SKILLS_DIR}/${id}/SKILL.md`).text())!
  return { id, ...parsed }
}

/** Split a `| … |` row on unescaped pipes, dropping the empty ends. */
function cells(row: string): string[] {
  return row
    .replace(/\\\|/g, "\u0000")
    .split("|")
    .slice(1, -1)
    .map((c) => c.trim().replaceAll("\u0000", "|"))
}

/** Contiguous `|` blocks in the body, as cell arrays (separator rows included). */
function tables(body: string): string[][][] {
  const out: string[][][] = []
  let block: string[][] = []
  for (const line of body.split("\n")) {
    if (line.startsWith("|")) block.push(cells(line))
    else if (block.length) { out.push(block); block = [] }
  }
  if (block.length) out.push(block)
  return out
}

function tableWithHeader(body: string, header: string[]): string[][] {
  for (const t of tables(body)) if (t[0]!.join(" ") === header.join(" ")) return t
  throw new Error(`no table with header ${header.join(" | ")}`)
}

test("bundled skills on disk: all three register cleanly, named after their directory, described as 'Use when…'", async () => {
  const out = await scanSkills(SKILLS_DIR, nodeSkillFs)
  expect(out.errors).toEqual([])
  expect(out.skills.map((s) => s.id)).toEqual(["capacity", "provider-consumption", "update-agent-models"])
  for (const s of out.skills) {
    expect(s.name).toBe(s.id)
    expect(s.description!.startsWith("Use when")).toBe(true)
    expect(s.path).toBe(`${SKILLS_DIR}/${s.id}/SKILL.md`)
    expect(s.content.trim().length).toBeGreaterThan(0)
    expect(s.content).not.toContain(`name: ${s.id}`) // frontmatter is not part of the content
  }
})

test("bundled skills on disk: every Markdown table is rectangular", async () => {
  for (const id of ["capacity", "provider-consumption", "update-agent-models"]) {
    const { body } = await bundledSkill(id)
    for (const t of tables(body)) {
      expect(t.length).toBeGreaterThanOrEqual(3) // header, separator, at least one row
      expect(new Set(t.map((r) => r.length))).toEqual(new Set([t[0]!.length]))
    }
  }
})

test("capacity: an Output format with an 8-column provider table and a rendered example, not a CLI block", async () => {
  const { body } = await bundledSkill("capacity")
  expect(body).toContain("## Output format")
  const header = ["Provider", "Kind", "State", "Usage", "Running", "Resets", "Slots / mode", "Notes"]
  const spec = tableWithHeader(body, header)
  expect(spec[0]).toEqual(header)
  const example = tableWithHeader(body.slice(body.indexOf("## Example")), header)
  expect(example.length).toBeGreaterThanOrEqual(3) // header + separator + rows
  const rows = example.slice(2)
  expect(rows.some((r) => r[1] === "local · auto" && /KV .+ held\//.test(r[3]!))).toBe(true)
  expect(rows.some((r) => r[1] === "local" && r[6] === "1 free" && r[7]!.includes("not free"))).toBe(true)
  expect(rows.some((r) => r[1] === "cloud" && /\d+ slots? · (conserve|normal|burst)/.test(r[6]!))).toBe(true)
  expect(body).toContain("Never paste the raw status")
  expect(body).not.toMatch(/^ {2}basalt\s+running/m) // no aligned CLI example left
  expect(body).not.toMatch(/```\nLocal/m)
})

test("provider-consumption: Providers and Tiers tables with a rendered example, not a script dump", async () => {
  const { body } = await bundledSkill("provider-consumption")
  expect(body).toContain("## Output format")
  expect(body).toContain("Render the output as Markdown")
  const providers = tableWithHeader(body, ["Provider", "Window", "Used", "Resets", "Pace / projection", "Notes"])
  expect(providers.length).toBeGreaterThanOrEqual(3)
  const example = body.slice(body.indexOf("## Example"))
  const pExample = tableWithHeader(example, ["Provider", "Window", "Used", "Resets", "Pace / projection", "Notes"])
  expect(pExample.slice(2).some((r) => r[1] === "weekly" && r[3]!.includes("last usable"))).toBe(true)
  expect(pExample.slice(2).some((r) => r[4]!.includes("exhausted until"))).toBe(true)
  const tExample = tableWithHeader(example, ["Tier", "Now", "Leaves", "Then"])
  expect(tExample.slice(2).some((r) => r[3] === "refuses")).toBe(true)
  expect(body).not.toMatch(/```\nPROVIDERS/m) // no aligned script output in a code block
  expect(body).not.toMatch(/^PROVIDERS\n {2}basalt/m)
})

test("update-agent-models: Step 6 keeps its one-row-per-entry table", async () => {
  const { body } = await bundledSkill("update-agent-models")
  const header = ["Tier", "Role", "Model", "Ceiling", "AA", "Cost/task", "Regime", "Change"]
  const spec = tableWithHeader(body, header)
  expect(spec.length).toBeGreaterThanOrEqual(3)
  expect(body).toContain("**Table**, one row per entry")
})

test("scanSkills: an unreadable or missing SKILL.md and bad frontmatter are each one error; the rest is registered", async () => {
  const fs = fakeFs({
    dirs: { [ROOT]: ["good", "locked", "nofile", "nofm", "noname"], ...Object.fromEntries(["good", "locked", "nofile", "nofm", "noname"].map((d) => [`${ROOT}/${d}`, []])) },
    files: {
      [`${ROOT}/good/SKILL.md`]: "---\nname: good\ndescription: d\n---\nok\n",
      [`${ROOT}/locked/SKILL.md`]: SKILL,
      [`${ROOT}/nofm/SKILL.md`]: "no frontmatter\n",
      [`${ROOT}/noname/SKILL.md`]: "---\ndescription: d\n---\nbody\n",
    },
    unreadable: [`${ROOT}/locked/SKILL.md`],
  })
  const out = await scanSkills(ROOT, fs)
  expect(out.skills.map((s) => s.id)).toEqual(["good"])
  expect(out.errors).toEqual([
    'skill "locked": SKILL.md not readable (EACCES); skipped',
    'skill "nofile": SKILL.md not readable (ENOENT); skipped',
    'skill "nofm": SKILL.md has no frontmatter block; skipped',
    'skill "noname": SKILL.md frontmatter has no "name"; skipped',
  ])
})
