/** Joins that understand code: set up only in Ichor's own copy, gone again when the tool is gone, and plain Git without it. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BOTH, STRUCTURE } from "../../src/structure.ts"

const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }
const root = mkdtempSync(join(tmpdir(), "ichor-structure-")), home = join(root, "home"), d = join(root, "copy")
mkdirSync(home); mkdirSync(d)
const env: Record<string, string | undefined> = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: join(home, "none"), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }
const sh = (script: string, path = process.env.PATH) => { const r = Bun.spawnSync(["bash", "-c", `set -e\nd=${d}\n${script}`], { env: { ...env, PATH: path }, stdout: "pipe", stderr: "pipe" }); return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() } }
const mine = join(d, ".git", "info", "attributes")
try {
  need(sh(`git init -q -b main "$d"`).code === 0, "git init")
  rmSync(mine, { force: true })
  // Without nix and without the tool nothing changes and nothing fails.
  const plain = ["/run/current-system/sw/bin", "/usr/bin", "/bin"].map(p => join(p, "git")).find(existsSync)
  const bare = join(root, "bare"); mkdirSync(bare)
  for (const t of ["git", "find", "mkdir", "rm", "bash", "setsid", "timeout"]) { const at = Bun.which(t); if (at) symlinkSync(at, join(bare, t)) }
  const without = sh(STRUCTURE, bare)
  need(plain === undefined || (without.code === 0 && !existsSync(mine) && !existsSync(join(home, "ichor"))), `Without the tool: ${without.out}`)
  // A stand-in for the tool that takes both sides.
  mkdirSync(join(home, "ichor/bin/mergiraf/bin"), { recursive: true })
  writeFileSync(join(home, "ichor/bin/mergiraf/bin/mergiraf"), `#!/usr/bin/env bash\n[ "$1" = merge ] && [ "$2" = --git ] || exit 1\nprintf 'both\\n' > "$6"\n`, { mode: 0o755 })
  need(sh(STRUCTURE).code === 0 && readFileSync(mine, "utf8").includes("*.tsx merge=mergiraf"), "The copy uses it.")
  const joined = sh(`cd "$d"; echo a > x.ts; echo a > x.md; git add .; git commit -qm a; git checkout -qb b; echo b > x.ts; git commit -qam b; git checkout -q main; echo c > x.ts; git commit -qam c; git merge -q --no-edit b; cat x.ts`)
  need(joined.code === 0 && joined.out.trim().endsWith("both"), `A clash in code is joined by it: ${joined.out}`)
  const text = sh(`cd "$d"; git checkout -q b; echo b > x.md; git commit -qam b2; git checkout -q main; echo c > x.md; git commit -qam c2; git merge -q --no-edit b`)
  need(text.code !== 0, "Plain text is still a clash.")
  sh(`cd "$d"; git merge --abort`)
  // What the tool leaves open: when both sides only added something, both stay. Everything else is still a clash.
  const awk = join(root, "both.awk"); writeFileSync(awk, BOTH)
  const both = (a: string, base: string, b: string, end = "") => { writeFileSync(join(root, "x"), `start\n<<<<<<< ours\n${a}||||||| base\n${base}=======\n${b}>>>>>>> theirs\n${end}`); const r = sh(`awk -f "${awk}" "${root}/x"`); return r.code === 0 ? r.out : undefined }
  need(both("  await one(() => {\n    same()\n  })\n", "", "  await two(() => {\n    same()\n  })\n", "}\n") === "start\n  await one(() => {\n    same()\n  })\n  await two(() => {\n    same()\n  })\n}\n", "Two new trials both stay.")
  need(both("a()\n", "old()\n", "b()\n") === undefined, "A changed line is a clash.")
  need(both("if (x) {\n", "", "b()\n") === undefined, "Half a block is a clash.")
  need(both('import { a } from "a"\n', "", 'import { a } from "a"\nimport { b } from "b"\n') === undefined, "The same added twice is a clash.")
  need(both('  "a"\n', "", '  "b"\n', "]\n") === undefined && both('  "a",\n', "", '  "b",\n', "]\n") !== undefined, "Without a comma between them it is a clash.")
  need(both("  a: 1\n", "", "  b: 2\n", "}\n") === undefined, "Nor two entries of an object.")
  writeFileSync(join(home, "ichor/bin/mergiraf/bin/mergiraf"), `#!/usr/bin/env bash\ngit merge-file --diff3 "$6" "$5" "$7"\n`, { mode: 0o755 })
  const grew = sh(`cd "$d"; printf 'one()\\n' > y.ts; git add .; git commit -qm y; git checkout -q -B b; echo 'two()' >> y.ts; git commit -qam y2; git checkout -q main; echo 'three()' >> y.ts; git commit -qam y3; git merge -q --no-edit b && cat y.ts`)
  need(grew.code === 0 && grew.out.trim().endsWith("one()\nthree()\ntwo()"), `Git itself joins it so: ${grew.out}`)
  // The tool is gone, such as after a cleanup of the disk: plain Git again, no broken joins.
  rmSync(join(home, "ichor/bin/mergiraf"), { recursive: true })
  writeFileSync(join(home, "ichor/bin/fetching"), "")
  need(sh(STRUCTURE).code === 0 && !existsSync(mine) && sh(`git -C "$d" config merge.mergiraf.driver`).code !== 0, "It is taken out again.")
  // Somebody's own rules are never touched.
  mkdirSync(join(home, "ichor/bin/mergiraf/bin"), { recursive: true })
  writeFileSync(join(home, "ichor/bin/mergiraf/bin/mergiraf"), "#!/bin/sh\n", { mode: 0o755 })
  writeFileSync(mine, "*.ts merge=ours\n")
  need(sh(STRUCTURE).code === 0 && readFileSync(mine, "utf8") === "*.ts merge=ours\n", "Rules that are there stay.")
  console.log("All structure tests passed.")
} finally { rmSync(root, { recursive: true, force: true }) }
