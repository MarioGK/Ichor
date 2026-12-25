/** The follower after a power cut: a version whose files were left empty never runs, the one before does, and the newest is fetched again. */
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { freePort } from "../side.ts"
const tmp = mkdtempSync("/tmp/ichor-follow-"), repo = join(tmp, "repo"), root = join(tmp, "releases"), port = await freePort()
// The bun that runs this comes first: elsewhere it can be a launcher that needs the real home.
const env = { PATH: `${dirname(process.execPath)}:${process.env.PATH}`, HOME: tmp, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" }
const git = (...a: string[]) => { const r = Bun.spawnSync(["git", "-C", repo, ...a], { env }); if (r.exitCode) throw new Error(r.stderr.toString()); return r.stdout.toString().trim() }
for (const d of ["src", "deploy"]) mkdirSync(join(repo, d), { recursive: true })
mkdirSync(join(repo, "dep")); writeFileSync(join(repo, "dep/package.json"), '{"name":"dep","version":"1.0.0"}')
writeFileSync(join(repo, "package.json"), '{"name":"t","version":"1.0.0","dependencies":{"dep":"file:./dep"}}'); writeFileSync(join(repo, ".gitignore"), "node_modules\n"); writeFileSync(join(repo, "deploy/starts.ts"), "")
// The same follower as the one that runs, so that it stays.
copyFileSync(join(import.meta.dir, "../follow.ts"), join(repo, "deploy/follow.ts"))
writeFileSync(join(repo, "src/main.ts"), "Bun.serve({ port: Number(process.env.ICHOR_PORT), hostname: \"127.0.0.1\", fetch: () => Response.json({ version: process.env.ICHOR_VERSION }) })\n")
Bun.spawnSync([process.execPath, "install"], { cwd: repo, env, stdout: "ignore", stderr: "ignore" })
git("init", "-q", "-b", "main"); git("add", "."); git("commit", "-qm", "one")
const commit = (text: string) => { writeFileSync(join(repo, "note.txt"), text); git("add", "."); git("commit", "-qm", text); return git("rev-parse", "HEAD") }
let bad = 0, log = "", p: Bun.Subprocess<"ignore", "pipe", "inherit"> | undefined
const ok = (what: string, yes: unknown, more: unknown = "") => { console.log(`${yes ? "ok  " : "FAIL"} ${what}${more === "" ? "" : `: ${more}`}`); if (!yes) bad++ }
const follow = () => { log = ""; const q = p = Bun.spawn([process.execPath, join(import.meta.dir, "../follow.ts")], { env: { ...env, ICHOR_REPO: `file://${repo}`, ICHOR_RELEASES: root, ICHOR_PORT: `${port}` }, stdin: "ignore", stdout: "pipe", stderr: "inherit" }); void (async () => { const r = q.stdout.getReader(), d = new TextDecoder(); for (let x = await r.read(); !x.done; x = await r.read()) log += d.decode(x.value) })() }
const end = async () => { p?.kill("SIGTERM"); await p?.exited; p = undefined }
const version = () => fetch(`http://127.0.0.1:${port}/`).then(r => r.json() as Promise<{ version: string }>).then(x => x.version, () => "")
const until = async (want: string, ms = 12_000) => { for (const stop = Date.now() + ms; Date.now() < stop; await Bun.sleep(100)) if (await version() === want) return true; return false }
/** Until the follower has written down that this one is live. */
const noted = async (c: string) => { for (const stop = Date.now() + 5_000; Date.now() < stop; await Bun.sleep(50)) if (log.includes(`${c.slice(0, 9)} is live`)) return true; return false }
const empty = (dir: string) => { for (const f of readdirSync(dir, { recursive: true, withFileTypes: true })) if (f.isFile() && !f.parentPath.includes("/.git")) truncateSync(join(f.parentPath, f.name)) }
try {
  const one = git("rev-parse", "HEAD")
  follow(); ok("the first version goes live", await until(one) && await noted(one)); await end()
  const two = commit("two")
  follow(); ok("the next one goes live", await until(two) && await noted(two)); await end()
  empty(join(root, two))
  follow()
  ok("after a power cut that emptied the newest, the one before runs at once", await until(one, 6_000))
  ok("and the newest is fetched again and live", await until(two)); await Bun.sleep(300)
  ok("whole", statSync(join(root, two, "src/main.ts")).size > 0 && /is damaged/.test(log), log.split("\n").find(l => /damaged/.test(l))?.slice(25))
  await end()
} catch (e) { console.error(e); bad++ } finally { await end(); rmSync(tmp, { recursive: true, force: true }) }
if (bad) console.log(log)
console.log(bad ? `FAIL: ${bad} wrong` : "The follower holds.")
process.exit(bad ? 1 : 0)
