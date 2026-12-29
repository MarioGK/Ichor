/**
 * The choice of affected checks never lets a check rest that would now fail. In a small repository every way to depend on a file is
 * broken once: the check then really fails, and it must have been chosen. Beside it stands what a choice by imports alone would have missed.
 */
import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { factsOf } from "../affected-facts.ts"
import { Graph, snapshot } from "../affected-graph.ts"
import { LASTS, Ledger, watchPasses } from "../affected-ledger.ts"
import { runAffected } from "../affected.ts"
import { pool, type RunPart } from "../side.ts"

const root = mkdtempSync(join(tmpdir(), "affected-")), text = (f: string) => readFileSync(join(root, f), "utf8")
const put = (f: string, t: string) => { mkdirSync(dirname(join(root, f)), { recursive: true }); writeFileSync(join(root, f), t) }
const git = (...a: string[]) => { const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "core.hooksPath=/dev/null", "-C", root, ...a], { stdout: "pipe", stderr: "pipe" }); assert.equal(r.exitCode, 0, r.stderr.toString()); return r.stdout.toString() }
const head = `import assert from "node:assert/strict"\nimport { readFileSync, readdirSync, existsSync } from "node:fs"\nimport { join, resolve } from "node:path"\n`

/** Each check, and the change that breaks it. `imports`: whether following imports alone would have found it. */
const cases: Record<string, { check: string; files?: Record<string, string>; break: () => void; imports?: boolean }> = {
  "import": { check: `import { a } from "../../src/a.ts"\nassert.equal(a, 1)`, files: { "src/a.ts": "export const a: number = 1\n" }, break: () => put("src/a.ts", "export const a: number = 2\n"), imports: true },
  "import-far": { check: `import { b } from "../../src/b.ts"\nassert.equal(b, 1)`, files: { "src/b.ts": `export { c as b } from "./deep/c"\n`, "src/deep/c.ts": "export const c = 1\n" }, break: () => put("src/deep/c.ts", "export const c = 2\n"), imports: true },
  "import-shadowed": { check: `import { s } from "../../src/shadow"\nassert.equal(s, 1)`, files: { "src/shadow.tsx": "export const s = 1\n", "src/shadow.ts": "export const s = 2\n" }, break: () => unlinkSync(join(root, "src/shadow.tsx")) },
  "import-later": { check: `const m = await import("../../src/later.ts")\nassert.equal(m.v, 1)`, files: { "src/later.ts": "export const v = 1\n" }, break: () => put("src/later.ts", "export const v = 2\n"), imports: true },
  "read-joined": { check: `const root = join(import.meta.dir, "..", "..")\nassert.match(readFileSync(join(root, "docs", "guide.md"), "utf8"), /good/)`, files: { "docs/guide.md": "good\n" }, break: () => put("docs/guide.md", "bad\n") },
  "read-url": { check: `assert.match(readFileSync(new URL("../../src/look.css", import.meta.url), "utf8"), /good/)`, files: { "src/look.css": "/* good */\n" }, break: () => put("src/look.css", "/* bad */\n") },
  "read-by-helper": { check: `const read = (f: string) => readFileSync(resolve(import.meta.dir, "../../docs", f + ".md"), "utf8")\nfor (const f of ["one", "two"]) assert.match(read(f), /good/)`, files: { "docs/one.md": "good\n", "docs/two.md": "good\n" }, break: () => put("docs/two.md", "bad\n") },
  "read-by-name": { check: `const name = process.env.NOPE ?? ["dat", "a"].join("")\nassert.match(readFileSync(\`\${import.meta.dir}/../../samples/\${name}.txt\`, "utf8"), /good/)`, files: { "samples/data.txt": "good\n" }, break: () => put("samples/data.txt", "bad\n") },
  "constant-of-another-file": { check: `import { ROOT } from "../kit.ts"\nassert.match(readFileSync(ROOT + "/docs/kit.md", "utf8"), /good/)`, files: { "deploy/kit.ts": `import { join } from "node:path"\nexport const ROOT = join(import.meta.dir, "..")\n`, "docs/kit.md": "good\n" }, break: () => put("docs/kit.md", "bad\n") },
  "folder-new-file": { check: `assert.equal(readdirSync(join(import.meta.dir, "../../list")).length, 1)`, files: { "list/a.txt": "a" }, break: () => put("list/b.txt", "b") },
  "folder-file-gone": { check: `assert.equal(readdirSync(join(import.meta.dir, "../../gone")).length, 2)`, files: { "gone/a.txt": "a", "gone/b.txt": "b" }, break: () => unlinkSync(join(root, "gone/b.txt")) },
  "folder-renamed-file": { check: `assert.ok(readdirSync(join(import.meta.dir, "../../named")).includes("a.txt"))`, files: { "named/a.txt": "a" }, break: () => renameSync(join(root, "named/a.txt"), join(root, "named/z.txt")) },
  "pattern-new-file": { check: `const cwd = resolve(import.meta.dir, "../..")\nassert.equal([...new Bun.Glob("parts/**/*.tsx").scanSync(cwd)].length, 1)`, files: { "parts/x/a.tsx": "export {}\n" }, break: () => put("parts/y/b.tsx", "export {}\n") },
  "found-by-itself": { check: `import { sum } from "../../src/orders.ts"\nassert.equal(await sum(), 1)`, files: { "src/orders.ts": `import { readdirSync } from "node:fs"\nimport { join } from "node:path"\nexport async function sum() { let n = 0; for (const f of readdirSync(join(import.meta.dir, "orders"))) n += (await import(\`./orders/\${f}\`)).n; return n }\n`, "src/orders/a.ts": `export { n } from "../order-help.ts"\n`, "src/order-help.ts": "export const n = 1\n" }, break: () => put("src/order-help.ts", "export const n = 2\n") },
  "program": { check: `const r = Bun.spawnSync([process.execPath, "src/tool.ts"], { cwd: \`\${import.meta.dir}/../..\` })\nassert.equal(r.stdout.toString().trim(), "1")`, files: { "src/tool.ts": `import { t } from "./tool-help.ts"\nconsole.log(t)\n`, "src/tool-help.ts": "export const t = 1\n" }, break: () => put("src/tool-help.ts", "export const t = 2\n") },
  "program-as-text": { check: "const path = resolve(import.meta.dir, \"../../src/inline.ts\")\nconst r = Bun.spawnSync([process.execPath, \"-e\", `import { i } from \"${path}\"; console.log(i)`])\nassert.equal(r.stdout.toString().trim(), \"1\")", files: { "src/inline.ts": "export const i = 1\n" }, break: () => put("src/inline.ts", "export const i = 2\n") },
  "shell-program": { check: `const r = Bun.spawnSync(["sh", join(import.meta.dir, "../run.sh")], { cwd: join(import.meta.dir, "../..") })\nassert.equal(r.stdout.toString().trim(), "good")`, files: { "deploy/run.sh": "cat data/from-shell.txt\n", "data/from-shell.txt": "good\n" }, break: () => put("data/from-shell.txt", "bad\n") },
  "page": { check: `const r = await Bun.build({ entrypoints: [join(import.meta.dir, "../../src/web/index.html")] })\nassert.ok(r.success && (await Promise.all(r.outputs.map(o => o.text()))).join("").includes("good-page"))`, files: { "src/web/index.html": `<div id="app"></div><script type="module" src="./main.ts"></script>\n`, "src/web/main.ts": `import { w } from "./words.ts"\ndocument.title = w\n`, "src/web/words.ts": `export const w = "good-page"\n` }, break: () => put("src/web/words.ts", `export const w = "bad-page"\n`) },
  "not-there-yet": { check: `assert.ok(!existsSync(join(import.meta.dir, "../../docs/retired.md")))`, break: () => put("docs/retired.md", "back\n") },
  "ignored-file": { check: `assert.ok(!existsSync(join(import.meta.dir, "../../local.db")))`, break: () => put("local.db", "x") },
  "given-to-other-code": { check: `import { count } from "../count.ts"\nassert.equal(count(join(import.meta.dir, "../..")), 0)`, files: { "deploy/count.ts": `import { readdirSync } from "node:fs"\nexport const count = (dir: string) => readdirSync(dir).filter(f => f.endsWith(".bak")).length\n` }, break: () => put("x.bak", "x") },
  "git-list": { check: `const r = Bun.spawnSync(["git", "ls-files", "-o", "--exclude-standard", "stray"], { cwd: join(import.meta.dir, "../..") })\nassert.equal(r.stdout.toString(), "")`, break: () => put("stray/file.txt", "x") },
  "link": { check: `assert.match(readFileSync(join(import.meta.dir, "../../links/now.md"), "utf8"), /good/)`, files: { "links/a.md": "good\n", "links/b.md": "bad\n" }, break: () => { unlinkSync(join(root, "links/now.md")); symlinkSync("b.md", join(root, "links/now.md")) } },
  "may-be-run": { check: `assert.equal(Bun.spawnSync(["test", "-x", join(import.meta.dir, "../../bin/tool")]).exitCode, 0)`, files: { "bin/tool": "#!/bin/sh\n" }, break: () => chmodSync(join(root, "bin/tool"), 0o644) },
  "packages": { check: `assert.equal(JSON.parse(readFileSync("package.json", "utf8")).type, "module")`, break: () => put("package.json", `{ "type": "commonjs" }\n`) },
  "itself": { check: `assert.equal(1, 1)`, break: () => put("deploy/tests/itself.ts", `${head}assert.equal(1, 2)\n`), imports: true },
}

const part = (name: string): RunPart => ({ name: `deploy/tests/${name}.ts`, cmd: [process.execPath, join(root, "deploy/tests", `${name}.ts`)], cwd: root, env: { PATH: process.env.PATH!, HOME: root } })
const parts = Object.keys(cases).map(part), passes = async (p: RunPart) => await Bun.spawn(p.cmd, { cwd: root, env: p.env, stdout: "ignore", stderr: "ignore" }).exited === 0
const chosen = async (opts = {}) => (await Ledger.open(root)).choose(parts, opts).filter(c => c.run).map(c => c.part.name.slice(13, -3))
const quiet = async (run: () => Promise<number>) => { 
  const { log, error } = console, out = process.stdout.write, err = process.stderr.write, said: string[] = []
  console.log = console.error = (...a) => void said.push(a.join(" "))
  process.stdout.write = process.stderr.write = ((t: string) => { said.push(String(t)); return true }) as typeof process.stdout.write
  try { return { code: await run(), said: said.join("\n") } } finally { Object.assign(console, { log, error }); process.stdout.write = out; process.stderr.write = err }
}
/** What following imports alone finds, for comparison. */
const byImports = (entry: string) => {
  const seen = new Set<string>(), queue = [entry]
  while (queue.length) { const f = queue.pop()!; if (seen.has(f)) continue; seen.add(f); try { for (const i of factsOf(f, text(f)).imports) if (i.startsWith(".")) { const at = resolve("/", dirname(f), i).slice(1); queue.push(/\.\w+$/.test(at) ? at : `${at}.ts`) } } catch {} }
  return seen
}

try {
  put(".gitignore", ".cache/\n*.db\n"); put("package.json", `{ "type": "module" }\n`); put("tsconfig.json", "{}\n"); put("README.md", "words\n")
  for (const [name, c] of Object.entries(cases)) { put(`deploy/tests/${name}.ts`, `${head}${c.check}\n`); for (const [f, t] of Object.entries(c.files ?? {})) put(f, t) }
  chmodSync(join(root, "bin/tool"), 0o755)
  symlinkSync("a.md", join(root, "links/now.md"))
  git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-q", "-m", "good")

  // The first time all run. Then nothing does, and a file that nobody can reach wakes only those who look at every file.
  assert.equal((await chosen()).length, parts.length)
  const first = await quiet(() => runAffected(root, parts, { jobs: 4 }))
  assert.equal(first.code, 0, first.said)
  assert.deepEqual(await chosen(), [], "nothing changed, so nothing runs")
  const wide = ["given-to-other-code", "git-list"]
  put("README.md", "other words\n")
  assert.deepEqual((await chosen()).sort(), [...wide].sort())
  put("README.md", "words\n")
  assert.deepEqual(await chosen(), [], "the same text again is the same input")

  // Every way to depend on a file, broken once.
  let missed = 0, rested = 0
  for (const [name, c] of Object.entries(cases)) {
    c.break()
    const now = await chosen(), based = await chosen({ base: "HEAD" })
    assert.ok(!await passes(part(name)), `${name}: this change was meant to break the check`)
    assert.ok(now.includes(name), `${name}: the check would fail now and was not chosen`)
    // Git ignores local.db, so a commit cannot say anything about it. Only the pass here can.
    if (name !== "ignored-file") assert.ok(based.includes(name), `${name}: the check would fail now and was excused by the commit`)
    const rest = parts.filter(p => !now.includes(p.name.slice(13, -3)))
    rested += rest.length
    await pool(rest, 8, async p => assert.ok(await passes(p), `${name}: ${p.name} rests and fails`))
    const changed = new Set([...git("diff", "--name-only", "-z", "HEAD").split("\0"), ...git("ls-files", "-z", "-o", "--exclude-standard").split("\0")].filter(Boolean))
    const naive = [...byImports(`deploy/tests/${name}.ts`)].some(f => changed.has(f))
    assert.equal(naive, !!c.imports, `${name}: what imports alone find`)
    if (!naive) missed++
    git("checkout", "-q", "--", "."); git("clean", "-fdxq", "-e", ".cache")
    assert.deepEqual((await chosen()).filter(n => !wide.includes(n)), [], `${name}: all rests again after it was taken back`)
  }

  // Doubt means run.
  const p = part("read-url"), only = [p], file = join(root, ".cache/affected/passes/deploy_tests_read-url.ts.json")
  const why = async (opts = {}) => { const [c] = (await Ledger.open(root)).choose(only, opts); return `${c!.run ? "runs" : "rests"}: ${c!.why}` }
  assert.equal(await why(), "rests: passed on the same inputs")
  assert.match(await why({ now: Date.now() + LASTS + 1 }), /^runs: its pass is too old/)
  assert.match(await why({ now: Date.now() - LASTS }), /^runs/, "a pass from the future is none")
  const good = readFileSync(file, "utf8")
  for (const bad of ["", "{", "null", good.replace("read-url", "read-xxx"), good.replace(/"digest":"./, `"digest":"_`)]) { writeFileSync(file, bad); assert.match(await why(), /^runs/, `a broken pass: ${bad.slice(0, 20)}`) }
  writeFileSync(file, good)
  for (const f of ["facts", "stamps"]) { writeFileSync(join(root, `.cache/affected/${f}.json`), `{"version":13,"sum":"x","kept":{},"rows":[]}`); assert.match(await why(), /^rests/, `${f} are read anew`) }
  process.env.ICHOR_AFFECTED_TRY = "1"
  assert.match(await why(), /^runs/, "another setting is another input")
  delete process.env.ICHOR_AFFECTED_TRY

  // A failure is remembered, also when the commit would excuse it, until it passes at once.
  put("src/look.css", "/* bad */\n")
  assert.equal((await quiet(() => runAffected(root, only))).code, 1)
  put("src/look.css", "/* good */\n")
  assert.match(await why({ base: "HEAD" }), /^runs: failed last time/)
  assert.equal((await quiet(() => runAffected(root, only))).code, 0)
  assert.match(await why(), /^rests/)
  await assert.rejects(why({ base: "no-such-commit" }), /Cannot compare/)

  // A file that is touched while a check runs: also when its text is the same at the end.
  put("deploy/tests/slow.ts", `import { utimesSync } from "node:fs"\nimport "../../src/a.ts"\nutimesSync(import.meta.dir + "/../../src/a.ts", new Date(), new Date())\n`)
  const slow = part("slow"), moving = await quiet(() => runAffected(root, [slow]))
  assert.equal(moving.code, 75, moving.said)
  assert.ok((await Ledger.open(root)).choose([slow])[0]!.run, "a pass on moving ground is none")
  unlinkSync(join(root, "deploy/tests/slow.ts"))

  // The whole check teaches the choice: only what passed, and only when nothing moved.
  rmSync(join(root, ".cache"), { recursive: true })
  const two = [part("import"), part("read-url")], learn = await watchPasses(root, two)
  learn([{ name: two[0]!.name, ok: true, code: 0, ms: 1 }, { name: two[1]!.name, ok: false, code: 1, ms: 1 }])
  assert.deepEqual((await Ledger.open(root)).choose(two).map(c => c.run), [false, true])
  const late = await watchPasses(root, two)
  utimesSync(join(root, "src/a.ts"), 1, 1)
  rmSync(join(root, ".cache/affected/passes"), { recursive: true })
  late([{ name: two[0]!.name, ok: true, code: 0, ms: 1 }])
  assert.ok((await Ledger.open(root)).choose(two)[0]!.run)

  // Code that cannot be read reaches everything, and types depend on all code.
  put("src/a.ts", "export const = \n")
  const now = snapshot(root), graph = await Graph.open(root, now)
  assert.match(graph.reach("deploy/tests/import.ts").whole ?? "", /cannot be read/)
  git("checkout", "-q", "--", ".")
  const types: RunPart = { name: "tsc --noEmit", cmd: ["true"], cwd: root, env: {} }
  ;(await watchPasses(root, [types]))([{ name: types.name, ok: true, code: 0, ms: 1 }])
  assert.equal((await Ledger.open(root)).choose([types])[0]!.run, false)
  put("src/new-type.ts", "export type T = 1\n")
  assert.equal((await Ledger.open(root)).choose([types])[0]!.run, true)

  console.log(`Affected checks: ${parts.length} changes that break a check were all chosen (${missed} of them are missed by imports alone), and ${rested} checks that rested still passed.`)
} finally { rmSync(root, { recursive: true, force: true }) }
