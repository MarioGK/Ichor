/** Tokens of the GitHub App, against a made-up GitHub, and real Git of a rented machine through the relay with them. */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs"
import { fakeGithub } from "../github-fake.ts"
import { fakeTs } from "../fake-ts.ts"
import { freePort } from "../side.ts"

const root = mkdtempSync("/tmp/ichor-github-"), port = freePort(), origin = `http://127.0.0.1:${port}`
const g = fakeGithub(`${root}/github`)
const ts = fakeTs()
Object.assign(process.env, { ICHOR_HOME: `${root}/home`, ICHOR_PORT: `${port}`, ICHOR_ORIGIN: origin, ICHOR_EMPTY: "1", ICHOR_GITHUB_API: g.url, ICHOR_GITHUB_URL: g.url, ...ts.env })
delete process.env.GITHUB_TOKEN

const logged: string[] = []
for (const how of ["log", "error"] as const) { const old = console[how]; console[how] = (...x: unknown[]) => { logged.push(x.map(String).join(" ")); old(...x) } }

const { save, remove } = await import("../../src/store.ts")
const gh = await import("../../src/github.ts")
const relay = await import("../../src/relay.ts")
const { hide } = await import("../../src/secret.ts")
await import("../../src/main.ts")

let passed = 0
function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what); passed++ }
const made = () => g.minted.length
const lack = async (p: Promise<unknown>) => p.then(() => "none", (e: unknown) => e instanceof gh.NoToken ? e.lack : `fault ${e}`)
const project = (id: string, url: string) => save("project", { id, name: id, url, branch: "main", rule: "any", servers: [], push: "ask", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
project("one", "git@github.com:Owner/One.git"); project("two", "https://github.com/bryta-tech/two")
g.repos = ["Owner/One", "Owner/Other", "bryta-tech/two"].map(full => ({ full, private: true, pushed: "2026-12-25T10:00:00Z" }))

// Without an app: the personal key, or nothing.
need(await lack(gh.tokenFor("owner/one", "read")) === "no-app" && !gh.ready(), "There is a token without an app.")
process.env.GITHUB_TOKEN = "personal-key-0123456789"
const key = await gh.tokenFor("owner/one", "write")
need(key.by === "key" && key.token === "personal-key-0123456789" && key.why && gh.ready(), "The personal key is not the second way.")

g.app = { id: 77, client_id: "Iv23liTest", slug: "ichor-test", name: "Ichor test" }
gh.keepApp({ id: 77, client: "Iv23liTest", slug: "ichor-test", name: "Ichor test", owner: "Owner", made: 1, pem: g.pem, hook: g.hook })
need((statSync(`${root}/home/github-app.json`).mode & 0o777) === 0o600, "Others may read the key of the app.")
need(!JSON.stringify(gh.known()).includes("PRIVATE") && !JSON.stringify(gh.known()).includes(g.hook), "What is told of the app holds its key.")

// Each thing that can be missing has its own name.
need(await lack(gh.appToken("owner/one", "read")) === "not-installed", "Not installed is not seen.")
g.asked = ["Owner"]; gh.forgetAll()
need(await lack(gh.appToken("owner/one", "read")) === "waits", "Waiting for the owner of an account is not seen.")
g.asked = []; g.installed = [{ id: 5, account: "Owner", repos: ["Owner/Other"] }]
need(await lack(gh.appToken("owner/one", "read")) === "waits", "A no is asked again at once.")
gh.forgetAll()
need(await lack(gh.appToken("owner/one", "read")) === "not-chosen", "A repository that was not chosen is not seen.")
g.installed = [{ id: 5, account: "Owner", repos: "all", off: true }]; gh.forgetAll()
need(await lack(gh.appToken("owner/one", "read")) === "off", "An app that is switched off is not seen.")
g.installed = [{ id: 5, account: "Owner", repos: "all", rights: "read" }]; gh.forgetAll()
need(await lack(gh.appToken("owner/one", "write")) === "rights", "Missing rights are not seen.")
g.installed = [{ id: 5, account: "Owner", repos: "all" }, { id: 6, account: "bryta-tech", repos: ["bryta-tech/two"] }]; gh.forgetAll()

// One repository, one use, and only once while it is good.
g.minted.length = 0
const [a, b] = await Promise.all([gh.tokenFor("Owner/One", "read"), gh.tokenFor("owner/one", "read")])
need(a.by === "app" && a.token === b.token && g.minted.length === 1, "Two at once make two tokens.")
need(JSON.stringify(g.minted[0]!.repos) === '["owner/one"]' && JSON.stringify(g.minted[0]!.rights) === '{"contents":"read","metadata":"read"}', "A token for reading may do more.")
const w = await gh.tokenFor("owner/one", "write")
need(w.token !== a.token && g.minted[1]!.rights.contents === "write", "Writing has no token of its own.")
need(await lack(gh.tokenFor("owner/other", "write")) === "foreign", "A repository of no workspace can be written.")
for (const bad of ["owner", "../app", "owner/..", "a/b/c", "a/b?c"]) need(await lack(gh.tokenFor(bad, "read")) === "foreign", `${bad} is taken for a repository.`)
need((await gh.tokenFor("owner/one", "read")).token === a.token, "A good token is made again.")
gh.forget("Owner/One")
need((await gh.tokenFor("owner/one", "read")).token !== a.token, "A refused token is given again.")
g.lifeMs = 5 * 60_000; gh.forgetAll()
const short = await gh.tokenFor("owner/one", "read")
need((await gh.tokenFor("owner/one", "read")).token !== short.token, "A token that ends soon is given again.")
g.lifeMs = 3_600_000
need(hide(`the token ${a.token} was here`) === "the token (hidden) was here", `A token of the app is not hidden: ${hide(a.token)}`)

// GitHub does not answer: soon tried again, and the personal key helps meanwhile.
g.mode = "down"; gh.forgetAll()
need(await lack(gh.appToken("owner/one", "read")) === "quiet" && (await gh.tokenFor("owner/one", "read")).by === "key", "A GitHub that is down is not seen.")
g.mode = ""; gh.forgetAll()
delete process.env.GITHUB_TOKEN

// --- Real Git of a rented machine ---

const run = async (cmd: string[], cwd = root) => {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH!, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@a", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@a" } })
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
  return { ok: await p.exited === 0, out, err }
}
const must = async (cmd: string[], cwd?: string) => { const r = await run(cmd, cwd); if (!r.ok) throw new Error(`${cmd.join(" ")}: ${r.err}`); return r.out.trim() }
mkdirSync(`${root}/github/owner`, { recursive: true })
await must(["git", "init", "-q", "--bare", "-b", "main", `${root}/github/owner/one.git`])
await must(["git", "init", "-q", "-b", "main", "work"])
await must(["git", "commit", "-q", "--allow-empty", "-m", "first"], `${root}/work`)
await must(["git", "push", "-q", `${root}/github/owner/one.git`, "main"], `${root}/work`)
save("settings", { id: "main", rent: { on: true, most: 1, day_usd: 1, month_usd: 1, cpu: 1, memory_gb: 1, disk_gb: 1, idle_min: 1, delete_days: 1 } })
save("server", { id: "a37-t", ssh: null, on: true, rented: { instance: "i-t", state: "awake", made: 0, project: "one" } })
const mine = relay.issue("i-t"), url = `http://x:${mine}@127.0.0.1:${port}/relay/git/Owner/One.git`
g.minted.splice(0)
await must(["git", "clone", "-q", url, "clone"])
need(made() === 1 && g.minted[0]!.rights.contents === "read", "A clone has more than a token for reading.")
await must(["git", "commit", "-q", "--allow-empty", "-m", "second"], `${root}/clone`)
await must(["git", "push", "-q", "origin", "HEAD:refs/heads/ichor/try"], `${root}/clone`)
need(made() === 2 && g.minted[1]!.rights.contents === "write", "A push has no token for writing.")
need(await must(["git", "rev-parse", "ichor/try"], `${root}/github/owner/one.git`) === await must(["git", "rev-parse", "HEAD"], `${root}/clone`), "The push did not arrive.")
const main = await run(["git", "push", "origin", "HEAD:refs/heads/main"], `${root}/clone`)
need(!main.ok && main.err.includes("only to branches that begin with ichor/"), "A machine may push to main.")

// GitHub ends a token before its hour: Ichor makes a new one, and Git notices nothing.
for (const m of g.minted) m.until = 0
await must(["git", "fetch", "-q", "origin"], `${root}/clone`)
await must(["git", "push", "-q", "origin", "HEAD:refs/heads/ichor/try-2"], `${root}/clone`)
// It ends between the question and the push itself: that push fails, and the next one works.
await must(["git", "commit", "-q", "--allow-empty", "-m", "third"], `${root}/clone`)
const before = g.seen.length
const watch = setInterval(() => { if (g.seen.slice(before).some(s => s.path.endsWith("info/refs"))) for (const m of g.minted) m.until = 0 }, 0)
const half = await run(["git", "push", "origin", "HEAD:refs/heads/ichor/try-3"], `${root}/clone`)
clearInterval(watch)
if (!half.ok) await must(["git", "push", "-q", "origin", "HEAD:refs/heads/ichor/try-3"], `${root}/clone`)
passed++

// Taken off the account, the app gone, and GitHub not there: a sentence each, and no token.
g.installed = []; gh.forgetAll()
const off = await fetch(`${origin}/relay/git/Owner/One.git/info/refs?service=git-upload-pack`, { headers: { authorization: `Basic ${btoa(`x:${mine}`)}` } })
need(off.status === 503 && (await off.text()).includes("not installed on owner"), "An app that was taken off is not told.")
g.app = undefined; gh.forgetAll()
need(await lack(gh.tokenFor("owner/one", "read")) === "gone", "An app that was deleted is not seen.")
remove("project", "two")
need(!gh.workspacesOf("bryta-tech/two").length, "A workspace that is gone still counts.")

const secrets = [g.hook, g.pem.split("\n")[1]!, ...g.minted.map(m => m.token)]
need(!secrets.some(s => logged.join("\n").includes(s)), "A key or a token is in the log.")
// The store at TerraScale knows nothing of the app, and no legacy .db files leak secrets on disk.
need(!readdirSync(`${root}/home`).some(f => /\.db(-wal|-shm)?$/.test(f)), "Unexpected legacy .db file on disk.")
const storeDump = JSON.stringify([ts.docs("project"), ts.docs("settings"), ts.docs("server"), [...ts.rawCollection("private_kv").values()]])
need(!secrets.some(s => storeDump.includes(s)), "A key or a token is in TerraScale storage.")
gh.dropApp()
need(!gh.known(), "The app is still there.")
console.log(`Tokens of the GitHub App: ${passed} checks.`)
ts.close()
g.stop()
rmSync(root, { recursive: true, force: true })
process.exit(0)
