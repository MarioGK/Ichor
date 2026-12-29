/**
 * Keeps global-scope augmentations (`declare global`) out of implementation .ts/.tsx files so
 * incremental `tsc --noEmit` edits to active modules never mark `affectsGlobalScope` and force
 * a full-repository recheck. Also verifies retained Window diagnostics in an isolated fixture.
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import ts from "typescript"

const root = resolve(import.meta.dir, "../..")

function hasGlobalAugmentation(filePath: string): boolean {
  const text = readFileSync(filePath, "utf8")
  if (!text.includes("declare") && !text.includes("global")) return false
  const kind = filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, false, kind)
  for (const stmt of sf.statements) {
    if (ts.isModuleDeclaration(stmt) && (stmt.flags & ts.NodeFlags.GlobalAugmentation) !== 0) return true
  }
  return false
}

const offenders: string[] = []
for (const area of ["src", "deploy"]) {
  for (const rel of readdirSync(join(root, area), { recursive: true }) as string[]) {
    if (!/\.(?:[cm]?ts|tsx)$/i.test(rel) || rel.endsWith(".d.ts")) continue
    const relPath = `${area}/${rel}`
    if (hasGlobalAugmentation(join(root, relPath))) offenders.push(relPath)
  }
}
assert.deepEqual(offenders, [], `Move top-level \`declare global\` out of implementation files into a .d.ts file: ${offenders.join(", ")}`)

// Exercise real tsc incremental invalidation and retained Window type checking in an isolated fixture.
const dir = mkdtempSync(join(tmpdir(), "ichor-tsc-global-"))
try {
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"))
  mkdirSync(join(dir, "src"), { recursive: true })
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({
    compilerOptions: {
      target: "ESNext", module: "Preserve", moduleResolution: "bundler", lib: ["ESNext", "DOM"],
      strict: true, noEmit: true, skipLibCheck: true, types: [], allowImportingTsExtensions: true,
      incremental: true, tsBuildInfoFile: ".cache/tsconfig.tsbuildinfo",
    },
    include: ["src"],
  }))
  writeFileSync(join(dir, "src/unrelated.ts"), "export const answer: number = 42\n")
  writeFileSync(join(dir, "src/app-window.d.ts"), "export {}\ndeclare global { interface Window { __probe?: { count: number } } }\n")
  writeFileSync(join(dir, "src/app.ts"), "export const ok = true\nwindow.__probe = { count: 1 }\n")

  const tsc = () => spawnSync(process.execPath, ["--bun", "x", "tsc", "--noEmit", "--pretty", "false"], { cwd: dir, encoding: "utf8" })
  assert.equal(tsc().status, 0, "clean fixture should pass")

  const readBuild = () => JSON.parse(readFileSync(join(dir, ".cache/tsconfig.tsbuildinfo"), "utf8")) as {
    fileNames: string[]; fileInfos: (string | { version: string; signature?: string; affectsGlobalScope?: boolean })[]
  }
  const infoOf = (name: string) => {
    const b = readBuild()
    const i = b.fileNames.indexOf(`../${name}`)
    assert.ok(i >= 0, `missing ${name} in tsbuildinfo`)
    return b.fileInfos[i]!
  }
  const appInfo = infoOf("src/app.ts")
  const dtsInfo = infoOf("src/app-window.d.ts")
  assert.equal(typeof appInfo === "object" && !!appInfo.affectsGlobalScope, false, "implementation file must not affect global scope")
  assert.equal(typeof dtsInfo === "object" && !!dtsInfo.affectsGlobalScope, true, "ambient .d.ts owns the global augmentation")

  // Export edit on app.ts must not touch unrelated.ts's cached build info.
  const unrelatedBefore = infoOf("src/unrelated.ts")
  writeFileSync(join(dir, "src/app.ts"), "export const ok = true\nexport const extra = 2\nwindow.__probe = { count: 1 }\n")
  assert.equal(tsc().status, 0)
  assert.deepEqual(infoOf("src/unrelated.ts"), unrelatedBefore, "unrelated file was invalidated by implementation export edit")

  // Type errors against the global Window augmentation are still enforced.
  writeFileSync(join(dir, "src/app.ts"), "export const ok = true\nwindow.__probe = { count: 'bad' }\n")
  const bad = tsc()
  assert.notEqual(bad.status, 0)
  assert.match(bad.stdout + bad.stderr, /src\/app\.ts\(2,20\): error TS2322: Type 'string' is not assignable to type 'number'\./)
  console.log("Global augmentations stay in .d.ts files, avoiding full-program invalidation while preserving Window type errors.")
} finally {
  rmSync(dir, { recursive: true, force: true })
}
