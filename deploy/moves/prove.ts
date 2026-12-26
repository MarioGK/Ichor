/**
 * Everything the engine is tried with, on the split version of the newest main, before it goes live: bun deploy/moves/prove.ts engine [--jobs 5] [--at COMMIT] [--quick: without the scenarios]
 * In a work tree of its own: the moves, the start, the types, all scenarios. What fails is played once more alone, and on main without the move:
 * only what fails there too was not the move.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { join } from "node:path"

const root = join(import.meta.dir, "../.."), args = process.argv.slice(2)
const flag = (name: string) => { const i = args.indexOf(name); return i < 0 ? undefined : args.splice(i, 2)[1] }
const quick = args.includes("--quick"); if (quick) args.splice(args.indexOf("--quick"), 1)
const jobs = flag("--jobs") ?? "5", at = flag("--at") ?? "origin/main", names = args
if (!names.length) throw new Error("Which moves? For example: bun deploy/moves/prove.ts engine")
const base = join(process.env.HOME!, "ichor/own"), dir = (mkdirSync(base, { recursive: true }), mkdtempSync(join(base, "prove-"))), began = Date.now()
const say = (text: string) => console.log(`${String(Math.round((Date.now() - began) / 1000)).padStart(5)} s  ${text}`)
async function go(cwd: string, cmd: string[], env: Record<string, string> = {}) {
  const p = Bun.spawn(cmd, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" })
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
  return { ok: await p.exited === 0, text: out + err }
}
const tree = async (name: string) => {
  const to = join(dir, name), r = await go(root, ["git", "worktree", "add", "-q", "--detach", to, at])
  if (!r.ok) throw new Error(r.text)
  symlinkSync(join(root, "node_modules"), join(to, "node_modules"))
  return to
}
/** The scenarios of a tree, by their names, and which of them failed. */
const failedIn = async (tree: string, text: string) => {
  const files = ["deploy/trial.ts", ...[...new Bun.Glob("deploy/trials/*.ts").scanSync(tree)]]
  const names = (await Promise.all(files.map(f => Bun.file(join(tree, f)).text()))).flatMap(s => [...s.matchAll(/^\s*await scenario\("([^"]+)"/gm)].map(m => m[1]!))
  return names.filter(n => text.includes(`FAIL ${n}: `))
}
let bad = 0
try {
  const now = await tree("split"), old = await tree("main")
  cpSync(join(root, "deploy/moves"), join(now, "deploy/moves"), { recursive: true })
  for (const n of names) { const r = await go(now, [process.execPath, "deploy/moves/run.ts", n]); say(`${n}: ${r.ok ? `${r.text.trim().split("\n").length} files` : r.text.slice(0, 400)}`); if (!r.ok) process.exit(1) }
  const own = join(root, "deploy/starts.ts")
  const start = existsSync(own) ? await go(now, [process.execPath, "deploy/starts.ts"]) : { ok: true, text: "" }
  say(`start: ${start.ok ? "yes" : start.text.slice(-400)}`); if (!start.ok) bad++
  const tsc = (cwd: string) => go(cwd, [process.execPath, "node_modules/typescript/bin/tsc", "--noEmit"]).then(r => r.text.split("\n").filter(l => l.includes("error TS")))
  const [mine, before] = await Promise.all([tsc(now), tsc(old)]), fresh = mine.filter(l => !before.some(b => b.replace(/.*?: error/, "") === l.replace(/.*?: error/, "")))
  say(`types: ${fresh.length ? fresh.slice(0, 5).join("\n") : `nothing new (${before.length} on main)`}`); bad += fresh.length
  if (quick) { say(bad ? "Not proven." : "It starts and its types are right. The scenarios were not played."); process.exitCode = bad ? 1 : 0; throw "quick" }
  const all = await go(now, [process.execPath, "deploy/trial.ts"], { ICHOR_TRIAL_JOBS: jobs })
  await Bun.write(join(base, "prove-last.txt"), all.text)
  say(`scenarios: ${/^\d+\/\d+ passed.*$/m.exec(all.text)?.[0] ?? all.text.slice(-300)}`)
  for (const name of await failedIn(now, all.text)) {
    const again = await go(now, [process.execPath, "deploy/trial.ts", name]); if (again.ok) { say(`passes alone: ${name}`); continue }
    const there = await go(old, [process.execPath, "deploy/trial.ts", name]); if (there.ok) bad++
    say(`${there.ok ? "THE MOVE BREAKS" : "fails on main too"}: ${name}\n${/^FAIL .*$/m.exec(again.text)?.[0].slice(0, 300) ?? ""}`)
  }
  say(bad ? "Not proven." : "Proven: the split version does all that main does.")
} catch (e) { if (e !== "quick") throw e } finally {
  for (const n of ["split", "main"]) await go(root, ["git", "worktree", "remove", "--force", join(dir, n)])
  rmSync(dir, { recursive: true, force: true })
}
process.exit(bad ? 1 : 0)
