import { expect, test } from "bun:test"
import { parseFrontmatter, scanSkills, type SkillFs } from "../src/skills.ts"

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
