/** Making and installing the Ichor app against a made-up GitHub: every way it can go wrong, what each person sees, and events. */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { fakeGithub } from "../github-fake.ts"
import { fakeTs } from "../fake-ts.ts"
import { freePort } from "../side.ts"

const root = mkdtempSync("/tmp/ichor-github-app-"), port = freePort(), origin = `http://127.0.0.1:${port}`
const g = fakeGithub()
const ts = fakeTs()
Object.assign(process.env, { ICHOR_HOME: `${root}/home`, ICHOR_PORT: `${port}`, ICHOR_ORIGIN: origin, ICHOR_OWNER: "boss@example.com", ICHOR_EMPTY: "1", ICHOR_GITHUB_API: g.url, ICHOR_GITHUB_URL: g.url, ICHOR_TEST: "1", ...ts.env })
delete process.env.GITHUB_TOKEN

const logged: string[] = []
for (const how of ["log", "error"] as const) { const old = console[how]; console[how] = (...x: unknown[]) => { logged.push(x.map(String).join(" ")); old(...x) } }

const { save } = await import("../../src/store.ts")
const auth = await import("../../src/auth.ts")
const { privateTable } = await import("../../src/private-store.ts")
const gh = await import("../../src/github.ts")
const app = await import("../../src/github-app.ts")
await import("../../src/main.ts")
type State = import("../../src/github-app.ts").State
const sessionsTable = privateTable<{ hash: string; user: string; email: string; via: string; until: number }>("sessions")

let passed = 0
function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what); passed++ }
const project = (id: string, url: string, members: string[] = []) => save("project", { id, name: id, url, branch: "main", rule: "any", servers: [], push: "ask", members, models: { god: "", leader: "", party: "", judge: "", helper: "" } })
project("Ichor", "git@github.com:Owner/Ichor.git"); project("Bryta", "git@github.com:Bryta-Tech/bryta.git", ["raf"]); project("Scale", "https://github.com/TerraScale/terrascale")
g.repos = [["Owner/Ichor", true], ["Bryta-Tech/bryta", true], ["TerraScale/terrascale", false]].map(([full, priv]) => ({ full: full as string, private: priv as boolean, pushed: "2026-12-25T10:00:00Z" }))

const session = (id: string, email: string, role: "owner" | "guest") => {
  save("user", { id, name: id, email, role, at: 1 })
  const t = auth.token()
  const hash = auth.sha(t)
  sessionsTable.set(hash, { hash, user: id, email, via: "ts", until: Date.now() + 1e7 })
  return `ichor=${t}`
}
const boss = session("boss", "boss@example.com", "owner"), other = session("boss2", "boss@example.com", "owner"), raf = session("raf", "raf@example.com", "guest")
const get = (path: string, cookie = boss) => fetch(path.startsWith("http") ? path : `${origin}${path}`, { headers: { cookie }, redirect: "manual" })
const make = (cookie = boss, from = origin) => fetch(`${origin}/github/make`, { method: "POST", headers: { cookie, origin: from }, redirect: "manual" })
const state = async (cookie = boss, fresh = true) => await (await get(`/github/state${fresh ? "?fresh" : ""}`, cookie)).json() as State
async function owner() { const s = await state(); if (s.role !== "owner") throw new Error("Not the owner."); return s }
/** Tries are limited by address, and this test makes more of them in a minute than a person. */
let ip = 1
const realFetch = globalThis.fetch
globalThis.fetch = ((u: string, i: RequestInit = {}) => realFetch(u, String(u).startsWith(origin) ? { ...i, headers: { "x-forwarded-for": `9.9.${ip++ >> 8}.${ip & 255}`, ...i.headers as object } } : i)) as typeof fetch

/** What the browser does with the page that goes to GitHub: it sends the form. */
async function toGithub(cookie = boss) {
  const r = await make(cookie), text = await r.text()
  if (r.status !== 200) return { status: r.status, text, way: "" }
  const un = (s: string) => s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
  const to = un(/action="([^"]+)"/.exec(text)![1]!), value = un(/name="manifest" value="([^"]+)"/.exec(text)![1]!)
  const form = new FormData(); form.set("manifest", value)
  need((await fetch(to, { method: "POST", body: form })).status === 200, "GitHub does not take the form.")
  return { status: 200, text, way: g.create(), policy: r.headers.get("content-security-policy") ?? "" }
}

// Who may.
need((await make("")).status === 401 && (await make(raf)).status === 403 && (await make(boss, "https://evil.example")).status === 403, "Somebody else can make the app.")
need((await get("/github/make")).status === 404 && (await get("/github/state", "")).status === 401, "A link alone makes the app, or strangers see the state.")
const before = await owner()
need(!before.app && JSON.stringify(await state(raf)) === '{"role":"member","rows":[{"id":"Bryta","name":"Bryta","works":false}]}', "The start is wrong, or a member sees more than their workspace.")

// The form.
const one = await toGithub(), m = g.form!.manifest
need(one.policy!.includes(`form-action ${g.url};`) && one.policy!.includes("script-src 'nonce-"), "The page to GitHub has the wrong policy.")
need(JSON.stringify(m.default_permissions) === '{"contents":"write","metadata":"read"}' && JSON.stringify(m.default_events) === '["push"]' && m.public === true, "The app asks for something else.")
need(m.redirect_url === `${origin}/github/made` && m.hook_attributes.url === `${origin}/github/hook` && m.name === "Ichor Gods" && m.name.length <= 34, "The addresses or the name are wrong.")

// Ways back that are not good: another state, none, another person, no code.
const bad = async (url: string, cookie = boss) => { const r = await get(url, cookie); return r.status >= 400 && !gh.known() }
need(await bad(one.way.replace(/state=.*/, "state=wrong")) && await bad(one.way.replace(/&state=.*/, "")), "A wrong state is taken.")
need(await bad(one.way, raf) && await bad(one.way, ""), "Somebody else than the owner can come back from GitHub.")
need(await bad(one.way.replace(/code=\w+/, "code=")), "A way back without a code is taken.")

// GitHub is silent when the keys are fetched: the same address works once it is back.
g.mode = "down"
const late = await get(one.way)
need(late.status === 502 && (await late.text()).includes("Try again") && !gh.known(), "A silent GitHub loses the app.")
g.mode = ""
const twice = await Promise.all([get(one.way, other), get(one.way)])
need(twice.some(r => r.status === 303 && r.headers.get("location") === "/#settings/github"), "The app is not taken over.")
need(gh.known()?.slug === "ichor-gods" && !readFileSync(`${root}/home/github-app.json`, "utf8").includes("client-secret"), "The wrong things are kept.")
need((await get(one.way)).status === 303 && (await make()).status === 409, "A used state does harm, or a second app can be made.")
// A state from a form that was opened twice does not put another app in place of this one.
need((await get(`/github/made?code=${"a".repeat(20)}&state=x`)).status === 303 && gh.known()?.slug === "ichor-gods", "The app is replaced.")

// Not installed: one button for each account, with the repository named and chosen where its number can be known.
process.env.GITHUB_TOKEN = "a-key-that-has-ended"
let s = await owner()
delete process.env.GITHUB_TOKEN
const at = (name: string) => s.accounts.find(a => a.account === name)!
need(s.accounts.length === 3 && s.accounts.every(a => !a.works && a.fix), "An account is missing.")
need(at("Bryta-Tech").fix!.label === "Install on Bryta-Tech" && at("Bryta-Tech").hint!.includes("bryta"), "The repository to choose is not named.")
need(at("TerraScale").fix!.url!.includes("/apps/ichor-gods/installations/new/permissions?suggested_target_id=") && at("TerraScale").fix!.url!.includes("repository_ids"), "A public repository is not chosen already.")
need(at("Bryta-Tech").fix!.url!.includes("suggested_target_id") && !at("Bryta-Tech").fix!.url!.includes("repository_ids"), "A hidden repository is named by a number that nobody knows.")

g.asked = ["Bryta-Tech"]; g.installed = [{ id: 1, account: "Owner", repos: ["Owner/Ichor"] }, { id: 2, account: "TerraScale", repos: ["TerraScale/other"] }]
s = await owner()
need(at("Owner").works && at("Bryta-Tech").rows[0]!.why!.includes("approve") && at("TerraScale").fix!.label === "Choose terrascale" && at("TerraScale").fix!.url!.endsWith("/settings/installations/2"), "Waiting or not chosen is not shown.")
need(s.accounts.at(-1)!.account === "Owner", "What works stands above what does not.")
g.asked = []; g.installed.push({ id: 3, account: "Bryta-Tech", repos: "all" }); g.installed[1]!.repos = ["TerraScale/terrascale"]

// Adding a workspace lists what the app may use, on all accounts, and looks at a hidden one with a token for it alone.
g.repos.push({ full: "Bryta-Tech/site", private: true, pushed: "2026-12-26T10:00:00Z" })
const repos = await (await get("/add/repos")).json() as import("../../src/add.ts").ReposReply
need(repos.app && repos.repos.map(x => x.name).join() === "Bryta-Tech/site,Owner/Ichor,Bryta-Tech/bryta,TerraScale/terrascale".split(",").sort((a, b) => Number(b.endsWith("site")) - Number(a.endsWith("site")) || a.localeCompare(b)).join(), `The wrong repositories are listed: ${repos.repos.map(x => x.name)}`)
need(repos.repos.find(x => x.name === "Owner/Ichor")!.there === "Ichor" && !repos.repos[0]!.there, "A workspace that is there already is not marked.")
const look = async (text: string) => await (await fetch(`${origin}/add/look`, { method: "POST", headers: { cookie: boss, origin }, body: JSON.stringify({ text }) })).json() as import("../../src/add.ts").Look
const site = await look("Bryta-Tech/site")
need(site.ok && site.private && !site.notes?.some(x => x.includes("key")) && g.minted.at(-1)!.repos.join() === "bryta-tech/site" && g.minted.at(-1)!.rights.contents === "read", `A hidden repository is not found with the app: ${JSON.stringify(site)}`)
need((await look("Owner/Secret")).fault?.text.includes("The Ichor app may not use"), "A repository that the app may not use is not explained.")
g.repos.pop()

// Events: only signed ones, each once, only of workspaces.
const moved: string[] = []
app.onMoved(x => moved.push(`${x.project.id} ${x.commit.slice(0, 4)}`))
let n = 0
const send = (event: string, x: unknown, more: Record<string, string> = {}, body = JSON.stringify(x)) => fetch(`${origin}/github/hook`, { method: "POST", body, headers: { "x-github-event": event, "x-github-delivery": `delivery-${++n}`, "x-hub-signature-256": g.sign(body), "content-type": "application/json", ...more } })
const push = (full: string, ref = "refs/heads/main", more = {}) => ({ ref, after: "abcd".repeat(10), deleted: false, repository: { full_name: full }, ...more })
need((await send("ping", {})).status === 202, "The first greeting of GitHub is refused.")
// Before the event the page still knows the old answer; the event alone makes it new.
await state(boss, false)
g.installed = g.installed.filter(i => i.account !== "Owner")
need((await send("installation", { action: "deleted" })).status === 202, "An event of the installation is refused.")
let now = await state(boss, false)
need(now.role === "owner" && !now.accounts.find(a => a.account === "Owner")!.works && now.accounts.filter(a => a.works).length === 2, "An app that was taken off still counts.")
g.installed.push({ id: 4, account: "Owner", repos: "all" }); await send("installation_repositories", { action: "added" })
now = await state(boss, false)
need(now.role === "owner" && now.accounts.every(a => a.works), "An app that is back is not seen.")
need(JSON.stringify(await state(raf)) === '{"role":"member","rows":[{"id":"Bryta","name":"Bryta","works":true}]}', "A member sees more than whether it works.")

need((await send("push", push("owner/ichor"))).status === 202 && moved.join() === "Ichor abcd", "A push to main is not told.")
const same = { "x-github-delivery": `delivery-${n}` }
need((await send("push", push("owner/ichor"), same)).status === 200 && moved.length === 1, "The same event counts twice.")
await send("push", push("Owner/Ichor", "refs/heads/ichor/q1")); await send("push", push("stranger/thing")); await send("push", push("Owner/Ichor", "refs/heads/main", { deleted: true }))
need(moved.length === 1, "Another branch, another repository or a deleted branch counts.")
need((await send("push", push("Owner/Ichor"), { "x-hub-signature-256": g.sign("something else") })).status === 401, "A wrong signature is taken.")
need((await send("push", push("Owner/Ichor"), { "x-hub-signature-256": g.sign(JSON.stringify(push("Owner/Ichor")), "other key") })).status === 401 && (await send("push", {}, { "x-hub-signature-256": "" })).status === 401, "Another key, or no signature, is taken.")
need((await send("push", null, {}, "not json")).status === 400 && moved.length === 1, "What cannot be read is taken.")
need((await send("push", push("Bryta-Tech/bryta"))).status === 202 && moved.at(-1) === "Bryta abcd", "After bad events a good one is refused.")

// GitHub is away, and then the app is deleted there: another one can be made.
g.mode = "down"
s = await owner()
need(s.quiet && s.accounts.every(a => !a.fix) && (await make()).status === 409, "A GitHub that is away looks like a missing installation.")
g.mode = ""; g.app = undefined
need((await owner()).gone, "A deleted app is not seen.")
const next = await toGithub()
need(next.status === 200 && (await get(next.way)).status === 303 && !(await owner()).gone, "No new app can be made after the old one was deleted.")

// Anybody can open where GitHub sends people after installing. It says thanks, and nothing else.
need((await get("/github/installed?installation_id=99", "")).status === 200 && (await get("/github/installed?installation_id=99")).status === 303, "The way back after installing is wrong.")
const all = [g.hook, g.pem.split("\n")[1]!, "client-secret-never-kept", ...g.minted.map(x => x.token)]
const shown = JSON.stringify([await owner(), await state(raf)])
need(!all.some(x => shown.includes(x) || logged.join("\n").includes(x)), "A key is on the page or in the log.")
need(!readdirSync(`${root}/home`).some(f => /\.db(-wal|-shm)?$/.test(f)), "Unexpected legacy .db file on disk.")
const storeDump = JSON.stringify([ts.docs("project"), ts.privateRows("github_states"), ts.privateRows("github_events"), ts.privateRows("sessions")])
need(!all.some(x => storeDump.includes(x)), "A key is in TerraScale storage.")

console.log(`Making and installing the Ichor app: ${passed} checks.`)
ts.close()
g.stop()
rmSync(root, { recursive: true, force: true })
process.exit(0)
