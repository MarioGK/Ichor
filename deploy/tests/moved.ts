/**
 * Main has moved. The follower of beta: told by Ichor it puts a version live at once and asks GitHub seldom; told nothing it looks every two
 * seconds as before. The quests: a signed event of GitHub reaches the open ones, but not those that Ichor brought to main itself.
 */
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { createHmac } from "node:crypto"
import { dirname, join } from "node:path"
import { freePort } from "../side.ts"

let passed = 0
function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what); passed++ }
const root = mkdtempSync("/tmp/ichor-moved-"), here = join(import.meta.dir, ".."), port = freePort()

// --- The follower ---

const sh = (cmd: string[], cwd = root) => { const p = Bun.spawnSync(cmd, { cwd, env: { PATH: process.env.PATH!, HOME: root, GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@a", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@a" } }); if (p.exitCode) throw new Error(`${cmd.join(" ")}: ${p.stderr}`); return p.stdout.toString().trim() }
const repo = `${root}/repo`, followReleases = `${root}/releases-follow`, hookReleases = `${root}/releases-hook`
for (const d of ["src/web", "deploy"]) mkdirSync(`${repo}/${d}`, { recursive: true })
mkdirSync(followReleases); mkdirSync(hookReleases); mkdirSync(`${root}/bin`)
sh(["git", "init", "-q", "-b", "main", repo])
cpSync(`${here}/follow.ts`, `${repo}/deploy/follow.ts`)
writeFileSync(`${repo}/deploy/starts.ts`, "")
writeFileSync(`${repo}/package.json`, `{"name":"tiny"}`)
writeFileSync(`${repo}/src/web/index.html`, "<p>")
writeFileSync(`${repo}/src/main.ts`, `Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.ICHOR_PORT), fetch: () => Response.json({ version: process.env.ICHOR_VERSION }) }); process.on("SIGTERM", () => process.exit(0))`)
let n = 0
const commit = () => { writeFileSync(`${repo}/n`, `${++n}`); sh(["git", "add", "-A"], repo); sh(["git", "commit", "-qm", `v${n}`], repo); return sh(["git", "rev-parse", "HEAD"], repo) }
// Every question to "GitHub" is counted.
const git = Bun.which("git")!
writeFileSync(`${root}/bin/git`, `#!/bin/sh\n[ "$1" = ls-remote ] && echo x >> ${root}/asked\nexec ${git} "$@"\n`); chmodSync(`${root}/bin/git`, 0o755)
const asked = () => existsSync(`${root}/asked`) ? readFileSync(`${root}/asked`, "utf8").length / 2 : 0
const runs = () => fetch(`http://127.0.0.1:${port}/health`).then(r => r.json() as Promise<{ version: string }>, () => undefined).then(x => x?.version)
const live = async (c: string, ms = 25_000) => { const at = Date.now(); while (await runs() !== c) { if (Date.now() - at > ms) throw new Error(`${c.slice(0, 7)} does not go live.`); await Bun.sleep(50) } return Date.now() - at }
const tell = (c: string) => { writeFileSync(`${followReleases}/moved.part`, c); renameSync(`${followReleases}/moved.part`, `${followReleases}/moved`) }

const followed = (async () => {
const first = commit()
const follower = Bun.spawn([process.execPath, `${here}/follow.ts`], { stdout: process.env.LOUD ? "inherit" : "ignore", stderr: "inherit", env: { PATH: `${root}/bin:${dirname(process.execPath)}:${process.env.PATH}`, HOME: root, ICHOR_REPO: repo, ICHOR_RELEASES: followReleases, ICHOR_PORT: `${port}`, ICHOR_SELDOM_MS: "6000", ICHOR_FOLLOW_GAP_MS: "0" } })
try {
  await live(first)
  // Nothing was ever told: it looks as before.
  let before = asked()
  await Bun.sleep(5_500)
  need(asked() - before >= 2, `Without events it looks only ${asked() - before} times in 5.5 s.`)
  await live(commit())
  // Told: live at once, and then it is quiet.
  const third = commit(); tell(third)
  await live(third)
  await Bun.sleep(1_000)
  before = asked()
  await Bun.sleep(4_500)
  need(asked() - before <= 1, `Although it is told, it asks ${asked() - before} times in 4.5 s.`)
  // Events stop: the seldom look finds the new version, and from then on it looks often again.
  await live(commit())
  await Bun.sleep(500)
  before = asked()
  await Bun.sleep(5_000)
  need(asked() - before >= 2, `After an event was missed it looks only ${asked() - before} times in 5 s.`)
} finally { follower.kill("SIGTERM"); await follower.exited }
})()

// --- The quests ---

const own = freePort(), origin = `http://127.0.0.1:${own}`
Object.assign(process.env, { ICHOR_HOME: `${root}/home`, ICHOR_PORT: `${own}`, ICHOR_ORIGIN: origin, ICHOR_EMPTY: "1", ICHOR_TOGETHER_MS: "3000", ICHOR_RELEASES: hookReleases, ICHOR_REPO: "https://github.com/Owner/One" })
const { get, save } = await import("../../src/store.ts"), gh = await import("../../src/github.ts"), { fakeGithub } = await import("../github-fake.ts")
await import("../../src/main.ts")
const g = fakeGithub()
gh.keepApp({ id: 77, client: "c", slug: "s", name: "S", owner: "Owner", made: 1, pem: g.pem, hook: g.hook })
for (const [id, name] of [["one", "One"], ["two", "Two"]] as const) save("project", { id, name, url: `git@github.com:Owner/${name}.git`, branch: "main", rule: "any", servers: [], push: "alone", models: { god: "", leader: "", party: "", judge: "", helper: "" } } as never)
const quest = (id: string, project: string, state: string, commit?: string) => save("quest", { id, n: 1, project, title: id, goal: "", state, round: 1, at: 1, events: [], commit } as never)
quest("works", "one", "working"); quest("other", "two", "working"); quest("over", "one", "delivered", "a".repeat(40)); quest("paused", "one", "paused")
const moved = (id: string) => (get("quest", id) as never as { moved?: { at: number; by?: string } }).moved
let m = 0
const push = async (after: string, message = "Somebody else's work\n\nmore", repo = "Owner/One") => {
  const body = JSON.stringify({ ref: "refs/heads/main", after, repository: { full_name: repo }, head_commit: { message } })
  return (await fetch(`${origin}/github/hook`, { method: "POST", body, headers: { "x-github-event": "push", "x-github-delivery": `delivery-${++m}`, "x-hub-signature-256": `sha256=${createHmac("sha256", g.hook).update(body).digest("hex")}` } })).status
}
need(await push("a".repeat(40)) === 202 && !moved("works"), "A quest hears of what Ichor brought to main itself.")
need(readFileSync(`${hookReleases}/moved`, "utf8") === "a".repeat(40), "The follower is not told.")
need(await push("b".repeat(40)) === 202 && moved("works")?.by === "main: Somebody else's work" && !!moved("paused"), `An open quest does not hear at once: ${JSON.stringify(moved("works"))}`)
need(!moved("other") && !moved("over"), "A quest of another workspace, or one that is over, hears it.")
const at = moved("works")!.at
await push("c".repeat(40), "One more")
need(moved("works")!.at === at, "Pushes right after each other are not taken in together.")
await push("a".repeat(40))
for (const end = Date.now() + 8_000; moved("works")!.at === at && Date.now() < end;) await Bun.sleep(50)
need(moved("works")!.by === "main: One more", "A push that was held back is lost when Ichor pushes itself.")
await push("d".repeat(40), "Another repository", "Owner/Two")
need(readFileSync(`${hookReleases}/moved`, "utf8") === "a".repeat(40) && moved("other")?.by === "main: Another repository", "Another repository puts Ichor live, or its own quests do not hear it.")

await followed
console.log(`Main has moved: ${passed} checks.`)
g.stop(); rmSync(root, { recursive: true, force: true }); process.exit(0)
