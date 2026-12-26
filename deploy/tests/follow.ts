/** The follower on beta: it goes live, survives empty files after a power cut, and goes back when a version ends at once. */
import { $ } from "bun"
import { mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, truncateSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { freePort } from "../side.ts"

const t = mkdtempSync(join(tmpdir(), "ichor-follow-")), repo = join(t, "repo"), root = join(t, "releases"), port = freePort()
const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }
const git = async (...a: string[]) => (await $`git ${a}`.cwd(repo).quiet().text()).trim()
/** A tiny Ichor: it answers with its version, or ends at once. */
const version = async (n: number, ends = false) => {
  writeFileSync(join(repo, "src/main.ts"), ends ? "process.exit(0)\n" : `Bun.serve({ port: Number(process.env.ICHOR_PORT), fetch: () => Response.json({ version: process.env.ICHOR_VERSION, n: ${n}, pid: process.pid }) })\n`)
  await git("add", "-A"); await git("commit", "-qm", `v${n}`)
  return git("rev-parse", "HEAD")
}
await $`mkdir -p ${repo}/src/web ${repo}/deploy && git init -q -b main ${repo}`.quiet()
await git("config", "user.name", "x"); await git("config", "user.email", "x@localhost"); await git("config", "uploadpack.allowAnySHA1InWant", "true")
writeFileSync(join(repo, "package.json"), '{"name":"tiny","dependencies":{"dep":"file:./dep"}}')
writeFileSync(join(repo, "src/web/index.html"), "<p>"); writeFileSync(join(repo, "deploy/starts.ts"), "process.exit(0)\n")
writeFileSync(join(repo, "deploy/follow.ts"), readFileSync(new URL("../follow.ts", import.meta.url)))
await $`mkdir -p dep`.cwd(repo)
writeFileSync(join(repo, "dep/package.json"), '{"name":"dep","version":"1.0.0"}'); writeFileSync(join(repo, ".gitignore"), "node_modules\n")
await $`${process.execPath} install`.cwd(repo).env({ PATH: `${dirname(process.execPath)}:${process.env.PATH}`, HOME: t }).quiet()
const log: string[] = []
let p: Bun.Subprocess<"ignore", "pipe", "inherit"> | undefined
const run = () => { p = Bun.spawn([process.execPath, new URL("../follow.ts", import.meta.url).pathname], { env: { PATH: `${dirname(process.execPath)}:${process.env.PATH}`, HOME: t, ICHOR_REPO: `file://${repo}`, ICHOR_RELEASES: root, ICHOR_PORT: `${port}`, ICHOR_FOLLOW_SOON_MS: "300", ICHOR_FOLLOW_GAP_MS: "0" }, stdout: "pipe", stderr: "inherit", stdin: "ignore" }); void (async () => { for await (const c of p!.stdout as unknown as AsyncIterable<Uint8Array>) log.push(new TextDecoder().decode(c)) })() }
/** It answers, and is written down as the current one. */
const marked = (commit: string) => { try { return readlinkSync(join(root, "current")) === commit } catch { return false } }
const answers = async (commit: string, what: string) => { for (const end = Date.now() + 40_000; Date.now() < end; await Bun.sleep(100)) if ((await fetch(`http://127.0.0.1:${port}/health`).then(r => r.json() as Promise<{ version: string }>, () => undefined))?.version === commit && marked(commit)) return; throw new Error(`${what}\n${log.join("")}`) }
const end = async () => { p?.kill("SIGTERM"); await p?.exited }
let code = 0
try {
  const one = await version(1); run(); await answers(one, "The first version is not live.")
  const two = await version(2); await answers(two, "The second version is not live.")
  // Only a test changed: the same Ichor runs on and says the new version. The next real one starts it again.
  const pid = async () => (await fetch(`http://127.0.0.1:${port}/health`).then(r => r.json() as Promise<{ pid: number }>)).pid, before = await pid()
  await $`mkdir -p ${repo}/deploy/tests`; writeFileSync(join(repo, "deploy/tests/x.ts"), "1\n"); await git("add", "-A"); await git("commit", "-qm", "a test")
  const same = await git("rev-parse", "HEAD")
  for (const end = Date.now() + 20_000; !marked(same) && Date.now() < end; await Bun.sleep(100));
  need(marked(same) && await pid() === before && readFileSync(join(root, "same"), "utf8") === `${two} ${same}`, "A version that changes only a test must not start Ichor again.")
  await git("reset", "-q", "--hard", two)
  for (const end = Date.now() + 20_000; !marked(two) && Date.now() < end; await Bun.sleep(100));
  need(marked(two) && await pid() === before, "Nor does the way back.")
  await end()
  rmSync(join(root, same), { recursive: true, force: true })
  // The power goes: every file of the newest version is empty, and GitHub cannot be reached yet.
  for (const f of ["src/main.ts", "package.json", "src/web/index.html", "deploy/follow.ts"]) truncateSync(join(root, two, f), 0)
  await $`mv ${repo} ${repo}.away`; run(); await answers(one, "After a power cut the last good version must run.")
  await $`mv ${repo}.away ${repo}`; await answers(two, "The empty version must be fetched again.")
  await end()
  // A version that is whole but ends at once: three times, then the one before.
  writeFileSync(join(root, two, "src/main.ts"), "process.exit(0)\n"); await $`mv ${repo} ${repo}.away`; run()
  await answers(one, "A version that ends at once must give way to the one before.")
  need(readlinkSync(join(root, "current")) === one && !readdirSync(root).includes(two), "The broken version must be gone and the good one current.")
  // A version that does not start is tried twice and written down, and the one before runs on.
  await end(); await $`mv ${repo}.away ${repo}`; run(); await answers(two, "The good version must come back.")
  writeFileSync(join(repo, "deploy/starts.ts"), "process.exit(1)\n")
  const three = await version(3), wrote = () => { try { return JSON.parse(readFileSync(join(root, "failed.json"), "utf8")) as { commit: string; times: number } } catch { return undefined } }
  for (const end = Date.now() + 40_000; Date.now() < end && (wrote()?.times ?? 0) < 2; await Bun.sleep(100));
  need(wrote()?.commit === three && wrote()!.times === 2, `What does not start must be written down after two tries: ${JSON.stringify(wrote())}`)
  await answers(two, "The version before must run on.")
  console.log("The follower goes live, survives empty files, and goes back when a version ends at once.")
} catch (e) { console.error(e); code = 1 } finally { await end(); rmSync(t, { recursive: true, force: true }) }
process.exit(code)
