/** Starts Ichor with an empty home and looks at what must never break: the page, who gets in, what a guest sees, files,
 *  the API, confirmed messages, hidden keys, memory and the shared chat. It needs no network: a make-believe TerraScale on
 *  this machine signs the guest in. */
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { AVATARS } from "../src/level.ts"
import { hide, looksSecret } from "../src/secret.ts"
import { say } from "../src/status.ts"
import type { Message, Quest } from "../src/types.ts"
import { started, within } from "./pace.ts"
import { freePort } from "./side.ts"

const home = mkdtempSync("/tmp/ichor-smoke-"), port = freePort(), url = `http://127.0.0.1:${port}`
const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }

// --- Keys and passwords: every form in SECRET, ordinary text, URLs and speed ---

const secretCases: [string, string][] = [
  ["before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----\nafter", "before\n(hidden)\nafter"],
  ["before\n-----BEGIN PGP PRIVATE KEY BLOCK-----\nMIIEowIBAAKCAQEA\n-----END PGP PRIVATE KEY BLOCK-----\nafter", "before\n(hidden)\nafter"],
  ["leaked:\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk=", "leaked:\n(hidden)"],
  ["use sk_live_1234567890abcdef and rk-test-abcdef1234567890 ok", "use (hidden) and (hidden) ok"],
  ["ghp_1234567890ab github_pat_1234567890ab glpat-1234567890ab xoxb-1234567890ab npm_1234567890ab", "(hidden) (hidden) (hidden) (hidden) (hidden)"],
  ["aws AKIAIOSFODNN7EXAMPLE and AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe done", "aws (hidden) and (hidden) done"],
  ["jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U ok", "jwt (hidden) ok"],
  ["db postgres://alice:s3cr3t@db.local:5432/app ready", "db postgres://alice:(hidden)@db.local:5432/app ready"],
  ["db postgres://alice:p@ss123@db.local:5432/app ready", "db postgres://alice:(hidden)@db.local:5432/app ready"],
  ["Authorization: Bearer abcdefghij123456 please", "Authorization: Bearer (hidden) please"],
  ["the password is hunter2 and api_key=\"key_123456\" and token: tok!9876", "the password is (hidden) and api_key=\"(hidden)\" and token: (hidden)"],
  ["raw AbCdEfGhIjKlMnOpQrStUvWxYz012345 and AbCdEfGhIjKlMnOpQrStUvWxYz0123== end", "raw (hidden) and (hidden) end"],
  ["https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit?sig=9ZyXwVuTsRqPoNmLkJiHgFeDcBa0123456789&ok=1",
    "https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit?sig=(hidden)&ok=1"],
  ["https://x.test/cb?token=abc123456&next=/home", "https://x.test/cb?token=(hidden)&next=/home"],
  ["https://x.test/cb#access_token=abc123456&state=1", "https://x.test/cb#access_token=(hidden)&state=1"],
  ["https://x.test/a?file=ghp_1234567890abcdef&n=1", "https://x.test/a?file=(hidden)&n=1"],
  ["PASSWORD=abc12345&user=bob", "PASSWORD=(hidden)&user=bob"],
  ["password: ab&cd1234 is mine", "password: (hidden) is mine"],
  ["password: hunter22, then deploy", "password: (hidden), then deploy"],
  ["(password: hunter22) then", "(password: (hidden)) then"],
  ["password=Zx123456! and password is hunter2! ok", "password=(hidden) and password is (hidden) ok"],
]
for (const [raw, want] of secretCases) {
  const got = hide(raw)
  need(got === want, `hide() mismatch:\n  got:  ${got}\n  want: ${want}`)
  need(hide(got) === got, `hide() is not idempotent on: ${got}`)
  need(!looksSecret(got), `looksSecret() is still true after hide(): ${got}`)
}

const plainCases = [
  "commit 30f3aa73e8b0c44298fc1c149afbf4c8996fb924 and sha256 e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  "uuid 550e8400-e29b-41d4-a716-446655440000 in /home/user/projects/myApp/src/components/LongComponentName.tsx",
  "export function renderDashboardComponent(props: Props) { return props.password ? null : undefined }",
  "https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit?usp=sharing",
  "https://example.com:8080?email=alice@example.com",
  "Build it like https://drive.google.com/open?id=1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 please",
  "https://drive.google.com/uc?export=download&id=1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789",
  "https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/view?resourcekey=0-AbCdEfGhIjKlMnOpQr12",
  "https://www.youtube.com/playlist?list=PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf",
  "Set max_tokens: 128000, max_tokens = 200000 and tokens: 1,000,000 or token: 128k",
  "the password is required! access key: Ctrl+Shift+K",
]
for (const plain of plainCases) {
  need(hide(plain) === plain, `Ordinary text was changed: ${plain} -> ${hide(plain)}`)
  need(!looksSecret(plain), `Ordinary text looked like a secret: ${plain}`)
}

for (const [label, sample] of [
  ["dashes", "a-".repeat(10_000)],
  ["dots", "a.".repeat(10_000)],
  ["password=", "password=a".repeat(2_000)],
  ["PEM header", "-----BEGIN A ".repeat(1_540)],
] as const) {
  await within(`hide() on 20,000 characters (${label})`, 50, () => {
    const t0 = performance.now()
    hide(sample)
    return performance.now() - t0
  })
}

// --- Live server ---

// Just enough of OAuth for one guest, and as strict as it has to be to notice a broken sign-in.
let asked = new URLSearchParams()
let person = { sub: "guest-1", email: "guest@example.com", email_verified: true as boolean | undefined, name: "Guest" }
const fake = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(r): Promise<Response> {
    const path = new URL(r.url).pathname
    if (path === "/oauth/userinfo") return Response.json(person)
    const form = new URLSearchParams(await r.text())
    if (path !== "/oauth/token" || createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== asked.get("code_challenge")) return new Response(null, { status: 400 })
    const claims = { iss: terrascale, aud: "ichor", exp: Date.now() / 1000 + 60, sub: person.sub, nonce: asked.get("nonce") }
    return Response.json({ access_token: "token", id_token: `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x` })
  },
})
const terrascale = `http://127.0.0.1:${fake.port}`

// Nothing of the surroundings goes in, so that no real secret or service is ever touched.
const spawnApp = () => Bun.spawn([process.execPath, "src/main.ts"], {
  cwd: `${import.meta.dir}/..`, stdout: "inherit", stderr: "inherit",
  env: { PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home, ICHOR_PORT: `${port}`, ICHOR_HOST: "127.0.0.1", ICHOR_ORIGIN: url, ICHOR_OWNER: "owner@example.com", ICHOR_EMPTY: "1", TS_URL: terrascale, TS_OAUTH: JSON.stringify({ client_id: "ichor", client_secret: "secret" }) },
})
let app = spawnApp()
const waitReady = () => started(`${url}/health`, app.exited)

/** A page's live connection. `until` waits for something that it was told. */
function live(cookie: string) {
  const told: any[] = []
  const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie, origin: url } } as never)
  ws.onmessage = e => { told.push(JSON.parse(String(e.data))) }
  return {
    told,
    async until<T>(what: string, find: (m: any, all: any[]) => T): Promise<NonNullable<T>> {
      for (const end = Date.now() + 6_000; Date.now() < end; await Bun.sleep(5)) for (const m of told) { const x = find(m, told); if (x) return x as NonNullable<T> }
      throw new Error(what)
    },
    order: (order: string, x: object) => ws.send(JSON.stringify({ order, ...x })),
    close: () => ws.close(),
  }
}
const cookieOf = (r: Response, name: string) => r.headers.getSetCookie().find(c => c.startsWith(`${name}=`))?.split(";")[0] ?? ""
const stay = (path: string, init: RequestInit = {}) => fetch(url + path, { redirect: "manual", ...init })
const storedBytes = () => [readFileSync(`${home}/ichor.db`, "utf8"), ...["-wal", "-shm"].map(s => existsSync(`${home}/ichor.db${s}`) ? readFileSync(`${home}/ichor.db${s}`, "utf8") : "")].join("\n")

let code = 0
try {
  await waitReady()

  const page = await fetch(url), html = await page.text(), script = html.match(/src="([^"]+\.js)"/)?.[1]
  need(script && (await fetch(new URL(script, url))).ok, "The page has no script.")
  need(page.headers.get("content-security-policy")?.includes("script-src 'self';") && !/<script(?![^>]*\ssrc=)/.test(html), "The page is not guarded.")
  const sw = await fetch(`${url}/sw.js`)
  need(sw.ok && /javascript/i.test(sw.headers.get("content-type") ?? "") && /\bno-cache\b/i.test(sw.headers.get("cache-control") ?? ""), "The service worker is missing or misconfigured.")
  const badge = await fetch(`${url}/badge.png`), badgeBytes = new Uint8Array(await badge.arrayBuffer())
  need(badge.ok && badge.headers.get("content-type")?.startsWith("image/png") && badgeBytes[0] === 0x89 && badgeBytes[1] === 0x50, "The notification badge icon is missing.")
  const manifestHref = html.match(/rel="manifest"[^>]*href="([^"]+)"|href="([^"]+)"[^>]*rel="manifest"/)?.slice(1).find(Boolean)
  const manifestRes = manifestHref ? await fetch(new URL(manifestHref, url)) : undefined
  const manifest = manifestRes?.ok ? await manifestRes.json() as { share_target?: { action?: string; method?: string; enctype?: string; params?: { title?: string; text?: string; url?: string; files?: { name?: string; accept?: string | string[] }[] } } } : undefined
  const shareFiles = manifest?.share_target?.params?.files?.find(f => f.name === "files")
  const acceptsImages = Array.isArray(shareFiles?.accept) ? shareFiles.accept.includes("image/*") : shareFiles?.accept === "image/*"
  need(manifestHref && /-[a-z0-9]{6,}\.webmanifest$/i.test(manifestHref) && manifestRes?.headers.get("content-type")?.includes("application/manifest+json"), "The manifest is not bundled as application/manifest+json.")
  need(manifest?.share_target?.action === "/share" && manifest.share_target.method === "POST" && manifest.share_target.enctype === "multipart/form-data"
    && manifest.share_target.params?.title === "title" && manifest.share_target.params.text === "text" && manifest.share_target.params.url === "url" && acceptsImages, "The manifest has no share target.")
  const shareFallback = await stay("/share", { method: "POST", body: "ignored" })
  need(shareFallback.status === 303 && shareFallback.headers.get("location") === "/", "POST /share fallback does not redirect to /.")
  need((await stay("/live")).status === 401, "The live connection is open to everybody.")
  need((await stay("/open/wrong")).status === 403, "A wrong key opens Ichor.")

  const key = readFileSync(`${home}/key`, "utf8")
  const push = "/relay/git/owner/repo.git/info/refs?service=git-receive-pack"
  need((await stay("/relay/model/v1/messages", { method: "POST", body: "{}" })).status === 401 && (await stay(push)).status === 401, "The relay is open without a token.")
  need((await stay("/relay/model/v1/models", { headers: { authorization: `Bearer ${key}` } })).status === 401
    && (await stay(push, { headers: { authorization: `Basic ${btoa(`ichor:${key}`)}` } })).status === 403, "The relay takes a token that is none of a machine.")
  const cookie = cookieOf(await stay(`/open/${key}`), "ichor")
  need(cookie, "The right key opens nothing.")
  const owner = live(cookie)
  const ownerHello = await owner.until("The live connection sends no documents.", m => m.docs && m)
  need(ownerHello.home?.state === "off" && ownerHello.docs.settings?.[0]?.home === undefined,
    `ICHOR_EMPTY must leave Settings.home unset and folder off, got: ${JSON.stringify({ home: ownerHello.home, settings: ownerHello.docs.settings })}`)
  owner.order("project", { url: "https://example.invalid/owners-own.git" })
  const project = await owner.until("A workspace cannot be added.", m => m.kind === "project" && m.doc)
  owner.order("say", { project: project.id, text: "Only for the owner." })
  await owner.until("The God gets no message.", m => m.kind === "message")
  // A second God, which one other person shares. The first one stays the owner's alone.
  owner.order("project", { url: "https://example.invalid/hall.git", name: "Hall" })
  const hall = await owner.until("A second workspace cannot be added.", m => m.kind === "project" && m.doc?.name === "Hall" && m.doc)
  owner.order("say", { project: hall.id, text: "Written before anybody came." })
  owner.order("people.add", { project: hall.id, email: "guest@example.com" })
  await owner.until("Nobody can be let in.", m => m.kind === "project" && m.doc?.id === hall.id && m.doc?.expected?.length === 1)
  need((await stay("/join/abcdefghijklmnopqrstuvwxyz")).status === 404, "Invitation links still answer.")

  const start = await stay("/auth/login"), login = cookieOf(start, "ichor-login")
  asked = new URL(start.headers.get("location") ?? url).searchParams
  const back = await stay(`/auth/callback?code=1&state=${asked.get("state")}`, { headers: { cookie: login } })
  const guestCookie = cookieOf(back, "ichor")
  need(back.status === 303 && guestCookie, "Somebody who was let in cannot sign in.")
  const guest = live(guestCookie)
  const sees = await guest.until("A member gets no live connection.", m => m.docs && m)
  need(!("home" in sees), `A member is told of the God's folder: ${JSON.stringify(sees.home)}`)
  need(sees.me.role === "member" && sees.docs.project.length === 1 && sees.docs.project[0].id === hall.id, "The member is not in their God.")
  need(sees.docs.message.length === 1 && sees.docs.message[0].text === "Written before anybody came.", "A member does not see the chat from the first message.")
  need(["quest", "task", "leader", "tavern", "routine", "habit", "todo", "settings", "room"].every(k => !sees.docs[k].length), "A member sees more than their God.")
  need(!JSON.stringify(sees).includes("owners-own") && !JSON.stringify(sees).includes("Only for the owner"), "A member sees another God.")

  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64")
  const up = await fetch(`${url}/media?name=dot.png&project=${project.id}`, { method: "POST", body: png, headers: { cookie, origin: url } })
  const file = await up.json() as { id: string; type: string }
  need(up.ok && file.type === "image/png", "A file cannot be sent.")
  const down = await fetch(`${url}/media/${file.id}`, { headers: { cookie } })
  need(Buffer.from(await down.arrayBuffer()).equals(png) && down.headers.get("x-content-type-options") === "nosniff", "A file does not come back as it was.")
  const part = await fetch(`${url}/media/${file.id}`, { headers: { cookie, range: "bytes=1-3" } })
  need(part.status === 206 && await part.text() === "PNG", "A part of a file cannot be had.")
  need((await stay(`/media/${file.id}`, { headers: { cookie: guestCookie } })).status === 404, "A member gets a file of another God.")

  const bearer = { authorization: `Bearer ${key}`, "content-type": "application/json" }
  need((await stay("/api/state")).status === 401, "The API answers without the key.")
  need((await stay("/api/state", { headers: { cookie: guestCookie } })).status === 401, "The API answers a guest.")
  const state = await (await fetch(`${url}/api/state`, { headers: bearer })).json() as { projects: unknown[]; quests: unknown[]; servers: unknown[] }
  need(state.projects.length === 2 && state.quests && state.servers, "The API does not show the workspace.")
  const apiId = "aaaaaaaaaaaaaaaaaaaa0001"
  const said = await (await fetch(`${url}/api/say`, { method: "POST", headers: bearer, body: JSON.stringify({ id: apiId, project: project.id, text: "From an agent." }) })).json() as { id: string; text: string }
  const saidAgain = await (await fetch(`${url}/api/say`, { method: "POST", headers: bearer, body: JSON.stringify({ id: apiId, project: project.id, text: "Ignored second copy." }) })).json() as { id: string; text: string }
  need(said.id === apiId && saidAgain.id === apiId && saidAgain.text === "From an agent.", "POST /api/say with a known id did not keep the original message.")
  need((await fetch(`${url}/api/message/${said.id}`, { headers: bearer })).ok, "A message of the API is not there.")

  // Confirmed messages: same id twice in a workspace -> one message, two "got".
  const wsId = "bbbbbbbbbbbbbbbbbbbb0001"
  owner.order("say", { id: wsId, project: project.id, text: "Confirmed workspace note." })
  owner.order("say", { id: wsId, project: project.id, text: "Must not overwrite." })
  await owner.until("Workspace say did not confirm twice.", (_, all) => all.filter(m => m.got === wsId).length === 2)
  need(owner.told.filter(m => m.kind === "message" && m.doc?.id === wsId).length === 1, "Workspace say saved a duplicate message.")

  // Refused say with an id answers with wrong + id, without again.
  const badSayId = "bbbbbbbbbbbbbbbbbbbb0002"
  owner.order("say", { id: badSayId, project: "missing-workspace", text: "Hello" })
  const refused = await owner.until("Refused say did not echo its id.", m => m.wrong && m.id === badSayId && m)
  need(!refused.again, "Permanent refusal of say must not set again.")

  // Guest reusing an owner's message id cannot overwrite or read it.
  guest.order("say", { id: wsId, project: hall.id, text: "Overwrite attempt." })
  await guest.until("Guest duplicate id was not confirmed.", m => m.got === wsId)
  const kept = await (await fetch(`${url}/api/message/${wsId}`, { headers: bearer })).json() as { text: string }
  need(kept.text === "Confirmed workspace note.", "Guest overwrote an owner's message.")
  need(!JSON.stringify(guest.told).includes("Confirmed workspace note."), "Guest saw an owner's message content.")

  // Same id twice from a member -> one message, two "got". Both see it, with who wrote it.
  const hallId = "cccccccccccccccccccc0001"
  guest.order("say", { id: hallId, project: hall.id, text: "Said by a member." })
  guest.order("say", { id: hallId, project: hall.id, text: "Said by a member again." })
  await guest.until("A member's words were not confirmed twice.", (_, all) => all.filter(m => m.got === hallId).length === 2)
  need(guest.told.filter(m => m.kind === "message" && m.doc?.id === hallId).length === 1, "A member's words were saved twice.")
  const both = await owner.until("The owner does not see what a member wrote.", m => m.kind === "message" && m.doc?.id === hallId && m.doc)
  need(both.by === "guest-1" && both.text === "Said by a member." && both.note === "open", `A member's words are not a note of the God: ${JSON.stringify(both)}`)

  // Another God is refused in the same words as one that is not there, and without a project nothing is written.
  const noGod: string[] = []
  for (const [i, x] of [{ project: project.id }, { project: "nowhere" }].entries()) {
    const sid = `dddddddddddddddddddd000${i}`
    guest.order("say", { id: sid, text: "Let me in.", ...x })
    noGod.push((await guest.until("A member wrote to another God.", m => m.wrong && m.id === sid && m)).wrong)
  }
  need(noGod[0] === noGod[1], `"Not yours" and "not there" differ: ${noGod}`)

  // Keys in messages, tavern and routing are hidden on the wire and in the stored file.
  const secrets = ["sk_live_SmokeWorkspaceKey123456", "MemberSecret99!", "SmokeTavernBearer123456", "RoutePass99!"]
  owner.order("say", { id: "eeeeeeeeeeeeeeeeeeee0001", project: project.id, text: `Check ${secrets[0]} please` })
  await owner.until("Workspace secret message did not arrive.", m => m.kind === "message" && m.doc?.id === "eeeeeeeeeeeeeeeeeeee0001")
  guest.order("say", { id: "eeeeeeeeeeeeeeeeeeee0002", project: hall.id, text: `password is ${secrets[1]} ok` })
  await guest.until("A member's secret message did not arrive.", m => m.kind === "message" && m.doc?.id === "eeeeeeeeeeeeeeeeeeee0002")
  owner.order("tavern", { project: project.id, text: `Use Bearer ${secrets[2]} here` })
  const tav = await owner.until("Tavern message with key was dropped instead of hidden.", m => m.kind === "tavern" && m.doc?.kind === "you" && m.doc)
  need(tav.text === "Use Bearer (hidden) here", `Unexpected tavern text: ${tav.text}`)
  owner.order("project", { id: project.id, routing: `db postgres://u:${secrets[3]}@db.local/app` })
  await owner.until("Project routing was not updated.", m => m.kind === "project" && m.doc?.id === project.id && m.doc?.routing?.includes("(hidden)"))

  // God's memory: add (with key hidden, deduped), guest refused, forget.
  const memSecret = "sk_live_SmokeMemoryKey123456789"
  owner.order("memory.add", { project: project.id, text: `Always run tests without ${memSecret}` })
  const withMem = await owner.until("Memory was not added.", m => m.kind === "project" && m.doc?.id === project.id && m.doc?.memory?.length === 1 && m.doc)
  need(withMem.memory[0].from === "the owner" && withMem.memory[0].text === "Always run tests without (hidden)", `Unexpected memory note: ${JSON.stringify(withMem.memory[0])}`)
  owner.order("memory.add", { project: project.id, text: "always run tests without (hidden)" })
  guest.order("memory.add", { project: project.id, text: "Guest memory attempt." })
  await guest.until("Guest was allowed to add memory.", m => m.wrong === "Only the owner can do that.")
  guest.order("memory.forget", { project: project.id, memory: withMem.memory[0].id })
  await guest.until("Guest was allowed to forget memory.", (_, all) => all.filter(m => m.wrong === "Only the owner can do that.").length >= 2)
  owner.order("memory.forget", { project: project.id, memory: withMem.memory[0].id })
  await owner.until("Memory was not forgotten.", m => m.kind === "project" && m.doc?.id === project.id && m.doc?.memory?.length === 0)

  // Guest rate-limited say answers with wrong + id + again: true.
  let rateId = ""
  for (let i = 0; i < 22; i++) {
    rateId = `ffffffffffffffffffff00${i.toString(16).padStart(2, "0")}`
    guest.order("say", { id: rateId, project: hall.id, text: `burst ${i}` })
  }
  const limited = await guest.until("Rate-limited say did not set again: true.", m => m.wrong && m.id && m.again === true && m)
  need(limited.again === true, "Rate-limited say must set again: true.")

  // None of the secrets appeared on any socket or in the stored database files.
  const allWire = JSON.stringify(owner.told) + JSON.stringify(guest.told)
  const disk = storedBytes()
  for (const s of [...secrets, memSecret]) {
    need(!allWire.includes(s), `Secret leaked over socket: ${s}`)
    need(!disk.includes(s), `Secret leaked into ichor.db: ${s}`)
  }

  // Restart with runs of the God and quests in both, to check what a member gets of them, and that quest add() hides secrets.
  owner.close(); guest.close()
  app.kill()
  await app.exited

  const db = new Database(`${home}/ichor.db`)
  const pRow = db.query<{ json: string }, [string]>("SELECT json FROM docs WHERE kind = 'project' AND id = ?").get(hall.id)!
  const pDoc = JSON.parse(pRow.json)
  pDoc.god = { server: "gamma", thread: "t-owner", link: "https://t3.invalid/owner", model: "claude/opus", started: 100 }
  pDoc.folder = "secret-folder-slug"
  pDoc.memberGod = { server: "gamma", thread: "t-member", link: "https://t3.invalid/member", model: "claude/opus", started: 200, ended: 250 }
  db.run("UPDATE docs SET json = ? WHERE kind = 'project' AND id = ?", [JSON.stringify(pDoc), hall.id])
  const own = JSON.parse(db.query<{ json: string }, [string]>("SELECT json FROM docs WHERE kind = 'project' AND id = ?").get(project.id)!.json)
  own.god = { server: "gamma", thread: "t-owner", link: "https://t3.invalid/owner", model: "claude/opus", started: 100 }
  db.run("UPDATE docs SET json = ? WHERE kind = 'project' AND id = ?", [JSON.stringify(own), project.id])
  const smokeQuest1: Quest = { id: "q-smoke-1", n: 1, project: project.id, title: "Smoke", goal: "Test", state: "planning", round: 1, at: Date.now() }
  const hallQuest: Quest = { id: "q-hall-1", n: 2, project: hall.id, title: "Hall quest", goal: "Shared by both", state: "asking", round: 1, at: Date.now(), planFile: "plans/secret-folder-slug/2-hall-quest.md" }
  const smokeStuck: Quest = {
    id: "q-stuck",
    n: 3,
    project: project.id,
    title: "Stuck quest",
    goal: "SECRET_STUCK_GOAL",
    state: "stuck",
    why: "SECRET_STUCK_REASON",
    behind: [1],
    found: ["SECRET_JUDGE_FINDING"],
    findings: [{ n: 1, text: "SECRET_STRUCTURED_FINDING", weight: "later", rounds: [1], open: true }],
    left: { findings: [1], files: ["secret.ts"] },
    laterQuest: 99,
    wants: { tier: "party", model: "claude/opus", models: [{ model: "claude/opus" }] },
    round: 2,
    at: Date.now(),
    events: [{ at: Date.now(), what: "stuck", cause: "plans", server: "gamma", why: "SECRET_STUCK_REASON" }],
  }
  db.run("INSERT INTO docs VALUES ('quest', 'q-smoke-1', ?)", [JSON.stringify(smokeQuest1)])
  db.run("INSERT INTO docs VALUES ('quest', 'q-hall-1', ?)", [JSON.stringify(hallQuest)])
  db.run("INSERT INTO docs VALUES ('quest', 'q-stuck', ?)", [JSON.stringify(smokeStuck)])
  db.run("INSERT INTO docs VALUES ('leader', 'l-smoke-1', ?)", [JSON.stringify({ id: "l-smoke-1", project: project.id, name: "Ada", field: "Testing", avatar: 1, xp: 0, level: 1, delivered: 0, memory: [], skills: [], at: Date.now() })])
  db.close()

  app = spawnApp()
  await waitReady()
  const owner2 = live(cookie)
  await owner2.until("Owner did not reconnect.", m => m.docs)
  const guest2 = live(guestCookie)
  const sees2 = await guest2.until("Guest did not reconnect.", m => m.docs && m)
  const guestProj = sees2.docs.project.find((p: any) => p.id === hall.id)
  need(!("home" in sees2), "The hello to a member must not carry a home field.")
  need(guestProj && !("folder" in guestProj) && !("expected" in guestProj) && !("url" in guestProj), `A member sees the folder, who is invited or the repository: ${JSON.stringify(guestProj)}`)
  need(guestProj.god.started === 100 && guestProj.memberGod.ended === 250, "A member does not see when the God works.")
  const guestHallQuest = sees2.docs.quest.find((q: any) => q.id === "q-hall-1")
  need(guestHallQuest && !("planFile" in guestHallQuest), "A member sees where the plan of a quest is kept.")
  for (const secret of ["t-owner", "t-member", "t3.invalid", "secret-folder-slug", "SECRET_STUCK_REASON", "SECRET_STUCK_GOAL", "SECRET_JUDGE_FINDING", "SECRET_STRUCTURED_FINDING", "Smoke"])
    need(!JSON.stringify(sees2).includes(secret), `A member is told of ${secret}.`)

  // /api/state and /api/quest carry fresh `say` matching src/status.ts and never store it in ichor.db.
  const apiState2 = await (await fetch(`${url}/api/state`, { headers: bearer })).json() as { quests: (Quest & { say?: ReturnType<typeof say> })[] }
  const stateStuck = apiState2.quests.find(q => q.id === "q-stuck")
  const expectedStuckSay = say(smokeStuck, [], { ask: true, live: false })
  need(stateStuck?.say?.now === expectedStuckSay.now && stateStuck?.say?.next === expectedStuckSay.next && stateStuck?.say?.you === expectedStuckSay.you && stateStuck?.say?.needs === true && stateStuck?.say?.group === "you", `Bad /api/state say: ${JSON.stringify(stateStuck?.say)}`)
  const apiQuestStuck = await (await fetch(`${url}/api/quest/q-stuck`, { headers: bearer })).json() as Quest & { say?: ReturnType<typeof say> }
  need(apiQuestStuck.say?.now === expectedStuckSay.now && apiQuestStuck.say?.next === expectedStuckSay.next && apiQuestStuck.say?.you === expectedStuckSay.you, `Bad /api/quest say: ${JSON.stringify(apiQuestStuck.say)}`)
  need(!storedBytes().includes('"say":{'), "say must never be stored in ichor.db.")

  // Guest is refused every folder order; owner can set/clear Settings.home with strict git URL validation.
  const folderOrders: [string, object][] = [
    ["home", { url: "https://example.invalid/guest.git" }],
    ["home.list", {}],
    ["home.read", { path: "god/INSTRUCTIONS.md" }],
    ["home.save", { ops: [{ op: "write", path: "god/INSTRUCTIONS.md", text: "no" }], why: "nope" }],
    ["home.history", {}],
    ["home.takeBack", { version: "1234567" }],
    ["home.refresh", {}],
  ]
  const guestWrongsBefore = guest2.told.filter(m => m.wrong === "Only the owner can do that.").length
  for (const [ord, payload] of folderOrders) guest2.order(ord, payload)
  await guest2.until("Guest was not refused every folder order.", (_, all) =>
    all.filter(m => m.wrong === "Only the owner can do that.").length >= guestWrongsBefore + folderOrders.length)

  owner2.order("home", { url: "/tmp/not-a-git-url" })
  await owner2.until("Invalid home URL was not refused.", m => m.wrong === "Give the address of a Git repository.")
  owner2.order("home", { url: "https://example.invalid/god-home.git" })
  await owner2.until("Owner could not set home URL.", m => m.kind === "settings" && m.doc?.home === "https://example.invalid/god-home.git")
  owner2.order("home", { url: "" })
  await owner2.until("Owner could not turn home off.", m => m.kind === "settings" && m.doc?.home === "")

  const questSecret = "sk_live_SmokeQuestSecret1234567"
  const qRes = await (await fetch(`${url}/api/quest/q-smoke-1`, { method: "POST", headers: bearer, body: JSON.stringify({ what: "say", text: `Add note with ${questSecret} here` }) })).json() as { words?: string[]; say?: ReturnType<typeof say>; note?: string }
  need(qRes.words?.includes("Add note with (hidden) here") && !JSON.stringify(qRes).includes(questSecret), "Quest add() did not hide key.")
  need(qRes.say?.now === say(smokeQuest1, [], { ask: true, live: false }).now, `POST /api/quest missing say: ${JSON.stringify(qRes.say)}`)
  need(!qRes.note, "POST /api/quest say during planning must not create a note.")
  need(!storedBytes().includes(questSecret), "Quest secret leaked into ichor.db.")

  // A file that a member sends belongs to that God, and to no other.
  const hallUp = await fetch(`${url}/media?name=hall.png&project=${hall.id}`, { method: "POST", body: png, headers: { cookie: guestCookie, origin: url } })
  const hallFile = await hallUp.json() as { id: string }
  need(hallUp.ok && (await stay(`/media/${hallFile.id}`, { headers: { cookie } })).status === 200, "The owner does not get a file of a member.")
  for (const p of [project.id, "nowhere"]) need((await fetch(`${url}/media?name=x.png&project=${p}`, { method: "POST", body: png, headers: { cookie: guestCookie, origin: url } })).status === 403, "A member sent a file to another God.")
  need((await fetch(`${url}/media?name=x.png`, { method: "POST", body: png, headers: { cookie: guestCookie, origin: url } })).status === 403, "A member sent a file to no God.")

  // Archive and bring back a workspace: guest sees archived, messages/steers/tavern/care are refused, settings/memory work, CLI marks it.
  guest2.order("project", { id: project.id, archived: true })
  await guest2.until("Guest was allowed to archive workspace.", m => m.wrong === "Only the owner can do that.")
  owner2.order("project", { id: project.id, archived: true })
  const archProj = await owner2.until("Workspace was not archived.", m => m.kind === "project" && m.doc?.id === project.id && m.doc?.archived && m.doc)
  need(archProj.god?.ended && !archProj.reading, "Archiving workspace did not end running God turn.")

  const archSayId = "aaaaaaaaaaaaaaaaaaaa0099"
  owner2.order("say", { id: archSayId, project: project.id, text: "Should be refused." })
  const archRefused = await owner2.until("Say to archived workspace was not refused.", m => m.wrong && m.id === archSayId && m)
  need(!archRefused.again && /archived/i.test(archRefused.wrong), `Unexpected archived say refusal: ${JSON.stringify(archRefused)}`)
  // Resending a known id to an archived workspace confirms it instead of refusing.
  owner2.order("say", { id: wsId, project: project.id, text: "Confirmed workspace note." })
  await owner2.until("Resend of known id to archived workspace was not confirmed.", m => m.got === wsId)
  const apiArchSay = await fetch(`${url}/api/say`, { method: "POST", headers: bearer, body: JSON.stringify({ project: project.id, text: "API refused." }) })
  need(apiArchSay.status === 400 && /archived/i.test((await apiArchSay.json() as { wrong?: string }).wrong ?? ""), "POST /api/say to archived workspace was not refused.")
  const apiArchQuest = await fetch(`${url}/api/quest/q-smoke-1`, { method: "POST", headers: bearer, body: JSON.stringify({ what: "pause" }) })
  need(apiArchQuest.status === 400 && /archived/i.test((await apiArchQuest.json() as { wrong?: string }).wrong ?? ""), "POST /api/quest on archived workspace was not refused.")
  owner2.order("tavern", { project: project.id, text: "Refused tavern." })
  await owner2.until("Tavern on archived workspace was not refused.", m => m.wrong && !m.id && /archived/i.test(m.wrong))
  owner2.order("care", { project: project.id, kind: "tidy" })
  await owner2.until("Care on archived workspace was not refused.", (_, all) => all.filter(m => m.wrong && !m.id && /archived/i.test(m.wrong)).length >= 2)
  owner2.order("memory.add", { project: project.id, text: "Memory while archived." })
  await owner2.until("Memory could not be added on archived workspace.", m => m.kind === "project" && m.doc?.id === project.id && m.doc?.memory?.some((x: any) => x.text === "Memory while archived."))

  // byName() prefers a non-archived workspace when two share a name.
  owner2.order("project", { url: "https://example.invalid/owners-own-copy.git", name: "owners-own" })
  const dupProj = await owner2.until("Duplicate-named workspace could not be added.", m => m.kind === "project" && m.doc?.id !== project.id && m.doc?.name === "owners-own" && m.doc)
  const byNameState = await (await fetch(`${url}/api/state?project=owners-own`, { headers: bearer })).json() as { projects: { id: string }[] }
  need(byNameState.projects.length === 1 && byNameState.projects[0]?.id === dupProj.id, `byName() did not prefer non-archived workspace: ${JSON.stringify(byNameState.projects)}`)

  const cli = Bun.spawnSync([process.execPath, "deploy/ichor.ts", "state"], { cwd: `${import.meta.dir}/..`, env: { PATH: process.env.PATH!, HOME: home, ICHOR_URL: url, ICHOR_KEY: key } })
  const cliOut = cli.stdout.toString()
  need(cli.exitCode === 0 && cliOut.includes("owners-own (archived)") && !cliOut.includes("Q1 "), `Unexpected CLI state output:\n${cliOut}`)

  owner2.order("project", { id: project.id, archived: false })
  await owner2.until("Workspace was not brought back.", m => m.kind === "project" && m.doc?.id === project.id && m.doc?.archived === undefined && m.doc?.memory?.length === 1)
  const backSayId = "aaaaaaaaaaaaaaaaaaaa0098"
  owner2.order("say", { id: backSayId, project: project.id, text: "Back again." })
  await owner2.until("Say after bringing workspace back did not confirm.", m => m.got === backSayId)

  const cliLive = Bun.spawnSync([process.execPath, "deploy/ichor.ts", "state"], { cwd: `${import.meta.dir}/..`, env: { PATH: process.env.PATH!, HOME: home, ICHOR_URL: url, ICHOR_KEY: key } })
  const cliLiveOut = cliLive.stdout.toString()
  need(
    cliLive.exitCode === 0
    && cliLiveOut.includes("  Q3 stuck: Stuck quest")
    && !cliLiveOut.includes("SECRET_STUCK_REASON")
    && cliLiveOut.includes(`    Now: ${expectedStuckSay.now}`)
    && cliLiveOut.indexOf("Q3 stuck:") < cliLiveOut.indexOf("Q1 planning:"),
    `Unexpected active CLI state output:\n${cliLiveOut}`,
  )

  // An archived God is gone for its members at once, with all of it, and comes back whole.
  const hadMsg = sees2.docs.message.find((m: any) => m.id === hallId)?.id
  need(hadMsg, "The member lost the chat over a restart.")
  owner2.order("project", { id: hall.id, archived: true })
  for (const [kind, gone] of [["project", hall.id], ["message", hadMsg], ["quest", "q-hall-1"], ["media", hallFile.id]] as const)
    await guest2.until(`The member still has the ${kind} of an archived God.`, m => m.kind === kind && m.gone === gone)
  need((await stay(`/media/${hallFile.id}`, { headers: { cookie: guestCookie } })).status === 404, "A member reads a file of an archived God.")
  owner2.order("say", { id: hallId, project: hall.id, text: "Said by a member." })
  await owner2.until("A known id was not confirmed for an archived God.", m => m.got === hallId)
  guest2.told.length = 0
  owner2.order("project", { id: hall.id, archived: false })
  for (const [kind, id] of [["project", hall.id], ["message", hadMsg], ["quest", "q-hall-1"], ["media", hallFile.id]] as const)
    await guest2.until(`The member did not get the ${kind} back.`, m => m.kind === kind && m.doc?.id === id)
  need((await stay(`/media/${hallFile.id}`, { headers: { cookie: guestCookie } })).status === 200, "A member cannot read the file of a God that came back.")

  // POST /api/quest say on a working quest creates a note with about=quest.id and returns its id as `note`.
  const hallQuestGo = await fetch(`${url}/api/quest/q-hall-1`, { method: "POST", headers: bearer, body: JSON.stringify({ what: "go" }) })
  need(hallQuestGo.ok && (await hallQuestGo.json() as { state: string }).state === "working", "Hall quest did not move to working when approved.")
  const workSecret = "sk_live_WorkQuestSecret7654321"
  const workRes = await (await fetch(`${url}/api/quest/q-hall-1`, { method: "POST", headers: bearer, body: JSON.stringify({ what: "say", text: `Also add audit log with ${workSecret}` }) })).json() as { id?: string; note?: string; say?: ReturnType<typeof say> }
  need(workRes.id === "q-hall-1" && typeof workRes.note === "string" && workRes.note.length > 0 && !!workRes.say,
    `POST /api/quest say on working quest must return quest plus note id: ${JSON.stringify(workRes)}`)
  const workNote = await (await fetch(`${url}/api/message/${workRes.note}`, { headers: bearer })).json() as Message
  need(workNote.about === "q-hall-1" && workNote.note === "open" && workNote.project === hall.id && workNote.text === "Also add audit log with (hidden)",
    `Working quest addition note mismatch: ${JSON.stringify(workNote)}`)
  need(!storedBytes().includes(workSecret), "Working quest addition secret leaked into ichor.db.")

  // Engine tick: a quest goes on when its workspace is active, while the one of an archived workspace stays held.
  const tickHome = mkdtempSync("/tmp/ichor-tick-")
  try {
    const tickCheck = Bun.spawnSync([process.execPath, "-e", `
      import { get, save } from "./src/store.ts"
      import { tick } from "./src/quests.ts"
      const models = { god: "p/m", leader: "p/m", party: "p/m", judge: "p/m", helper: "p/m" }
      save("project", { id: "p-active", name: "Active", url: "https://example.invalid/a.git", branch: "main", rule: "any", servers: [], push: "ask", models })
      save("project", { id: "p-arch", name: "Archived", url: "https://example.invalid/b.git", branch: "main", rule: "any", servers: [], push: "ask", models, archived: Date.now() })
      save("quest", { id: "q-active", n: 1, project: "p-active", title: "Active quest", goal: "Still goes on", state: "posted", round: 1, at: Date.now() })
      save("quest", { id: "q-proj-arch", n: 2, project: "p-arch", title: "Workspace quest", goal: "Stays held", state: "posted", round: 1, at: Date.now() })
      tick()
      for (const end = Date.now() + 8_000; Date.now() < end && get("quest", "q-active")?.state === "posted";) { await Bun.sleep(20); tick() }
      const a = get("quest", "q-active")?.state, b = get("quest", "q-proj-arch")?.state
      if (a !== "planning" || b !== "posted") { console.error("Unexpected states:", { a, b }); process.exit(1) }
    `], { cwd: `${import.meta.dir}/..`, env: { PATH: process.env.PATH!, HOME: tickHome, ICHOR_HOME: tickHome } })
    need(tickCheck.exitCode === 0, `Engine archive check failed: ${tickCheck.stderr.toString()}`)
  } finally {
    rmSync(tickHome, { recursive: true, force: true })
  }

  // Archive, bring back, and owner-name a Leader's field.
  owner2.order("leader", { id: "l-smoke-1", archived: true })
  await owner2.until("Leader was not archived.", m => m.kind === "leader" && m.doc?.id === "l-smoke-1" && m.doc?.archived)
  owner2.order("leader", { id: "l-smoke-1", archived: false })
  const unarchivedLeader = await owner2.until("Leader was not brought back.", m => m.kind === "leader" && m.doc?.id === "l-smoke-1" && m.doc?.archived === undefined && m.doc)
  need(unarchivedLeader.named === undefined, `Archiving/restoring must not set named, got ${unarchivedLeader.named}.`)
  owner2.order("leader", { id: "l-smoke-1", field: "Testing" })
  owner2.order("leader", { id: "l-smoke-1", field: "Notifications" })
  const renamedLeader = await owner2.until("Leader field was not updated by owner.", m => m.kind === "leader" && m.doc?.id === "l-smoke-1" && m.doc?.field === "Notifications" && m.doc)
  need(renamedLeader.named === "owner", `Changing Leader field via order must set named='owner', got ${renamedLeader.named}.`)

  // The owner lets somebody in by address. Only that address gets in, only when TerraScale has checked it, and only into that God.
  const guestPerson = person
  const signIn = async (who: typeof person) => {
    person = who
    const go = await stay("/auth/login"), jar = cookieOf(go, "ichor-login")
    asked = new URL(go.headers.get("location") ?? url).searchParams
    const at = await stay(`/auth/callback?code=1&state=${asked.get("state")}`, { headers: { cookie: jar } })
    return { status: at.status, cookie: cookieOf(at, "ichor") }
  }
  const friend = { sub: "friend-1", email: "Friend@Example.com", email_verified: true as boolean | undefined, name: "Friend" }
  need((await signIn(friend)).status === 403, "Somebody who was not added got in.")
  owner2.order("people.add", { project: hall.id, email: " friend@example.com " })
  await owner2.until("The added address was not kept.", m => m.kind === "project" && m.doc?.id === hall.id && m.doc?.expected?.includes("friend@example.com"))
  need(!guest2.told.some(m => JSON.stringify(m).includes("friend@example.com")), "A member sees whom the owner expects.")
  need((await signIn({ ...friend, email_verified: undefined })).status === 403, "An address that TerraScale did not check opened the door.")
  need((await signIn({ ...friend, sub: "other-1", email: "other@example.com" })).status === 403, "Another address got in.")
  const came = await signIn(friend)
  need(came.status === 303 && came.cookie, `The added person cannot sign in: ${came.status}`)
  const joined = await owner2.until("The added person is not in the God.", m => m.kind === "project" && m.doc?.id === hall.id && m.doc?.members?.includes("friend-1") && m.doc)
  need(!joined.expected && joined.members.length === 2, "The address must not stay open after the person came.")
  await guest2.until("The others are not told that somebody came.", m => m.kind === "project" && m.doc?.id === hall.id && m.doc?.members?.includes("friend-1"))
  owner2.told.length = 0
  owner2.order("people.remove", { project: hall.id, user: "friend-1" })
  await owner2.until("The person was not taken out.", m => m.kind === "project" && m.doc?.id === hall.id && !m.doc?.members?.includes("friend-1"))
  need((await signIn(friend)).status === 403, "Somebody who was taken out got in again.")
  owner2.order("people.add", { project: hall.id, email: "not an address" })
  await owner2.until("A wrong address was kept.", m => m.wrong === "That is no email address.")
  // The owner lets somebody into a God itself: only that God, only by order of the owner, and never told to others.
  const hasFriend = (m: any) => m.kind === "project" && m.doc?.id === project.id && m.doc?.members?.includes("friend-1")
  owner2.told.length = 0
  owner2.order("people.add", { project: project.id, email: "New@Example.com " })
  await owner2.until("The address was not kept with the God.", m => m.kind === "project" && m.doc?.id === project.id && m.doc?.expected?.includes("new@example.com"))
  owner2.order("people.unadd", { project: project.id, email: "new@example.com" })
  await owner2.until("The invitation was not taken back.", m => m.kind === "project" && m.doc?.id === project.id && !m.doc?.expected)
  need((await signIn({ ...friend, sub: "new-1", email: "new@example.com" })).status === 403, "An invitation that was taken back opened the door.")
  owner2.order("people.add", { project: project.id, email: "friend@example.com" })
  await owner2.until("Somebody who is known was not let in at once.", hasFriend)
  const inGod = await signIn(friend)
  need(inGod.status === 303, `Somebody who belongs to a God cannot sign in: ${inGod.status}`)
  const inGodLive = live(inGod.cookie)
  const inGodSees = await inGodLive.until("Somebody who belongs to a God gets no live connection.", m => m.docs && m)
  need(inGodSees.docs.project.length === 1 && inGodSees.docs.project[0].id === project.id && inGodSees.docs.message.some((m: any) => m.text === "Only for the owner.") && !inGodSees.docs.settings.length && !JSON.stringify(inGodSees).includes("example.invalid"), "Somebody new in a God sees more or less than belongs to it.")
  for (const [order, x] of Object.entries({ "people.add": { email: "more@example.com" }, "people.unadd": { email: "a@example.com" }, "people.remove": { user: "friend-1" } })) {
    inGodLive.told.length = 0
    inGodLive.order(order, { project: project.id, ...x })
    await inGodLive.until(`Somebody who is not the owner could do ${order}.`, m => m.wrong === "Only the owner can do that.")
  }
  owner2.order("people.remove", { project: project.id, user: "friend-1" })
  await inGodLive.until("The open page still shows a God after its person was taken out.", m => m.kind === "project" && m.gone === project.id)
  need((await signIn(friend)).status === 403, "Somebody who was taken out of a God got in again.")
  need((await stay("/live", { headers: { cookie: inGod.cookie } })).status === 403, "The old session still opens the live connection.")
  need(![...guest2.told, ...inGodLive.told].some(m => m.kind === "project" && m.doc && "expected" in m.doc), "A member is told who is invited.")
  inGodLive.close()
  person = guestPerson

  // The owner chooses the face of a Leader, and it is kept. A face that nobody drew is refused.
  owner2.order("leader", { id: "l-smoke-1", avatar: AVATARS })
  await owner2.until("The chosen face was not saved.", m => m.kind === "leader" && m.doc?.id === "l-smoke-1" && m.doc?.avatar === AVATARS)
  owner2.order("leader", { id: "l-smoke-1", avatar: AVATARS + 1 })
  await owner2.until("A face that does not exist was not refused.", m => m.wrong === "There is no such face.")

  // Fresh start: a member is refused, the owner starts afresh (with forget + Undo), and a member sees only the line and its time.
  const guestWrongsBeforeFresh = guest2.told.filter(m => m.wrong === "Only the owner can do that.").length
  guest2.order("fresh", { project: hall.id, after: "" })
  guest2.order("fresh", { project: project.id, after: "" })
  await guest2.until("Guest was not refused fresh orders.", (_, all) =>
    all.filter(m => m.wrong === "Only the owner can do that.").length >= guestWrongsBeforeFresh + 2)

  // Workspace fresh start with forget + Undo; guest never sees Project.fresh, leaving, or Routine.
  owner2.order("fresh", { project: project.id, after: "", forget: true })
  const freshProj = await owner2.until("Workspace fresh start did not add line.", m => m.kind === "project" && m.doc?.id === project.id && m.doc?.fresh?.length === 1 && m.doc)
  const freshLine = freshProj.fresh[0]
  need(freshLine.id && typeof freshLine.at === "number" && freshLine.routine && freshProj.memory?.length === 0, `Bad workspace fresh state: ${JSON.stringify(freshProj)}`)
  need(freshProj.leaving?.some((r: any) => r.thread === "t-owner"), `Expected old god run in leaving, got: ${JSON.stringify(freshProj.leaving)}`)
  const freshRoutine = await owner2.until("Fresh routine was not created.", m => m.kind === "routine" && m.doc?.id === freshLine.routine && m.doc)
  need(freshRoutine.kind === "fresh" && freshRoutine.state === "done" && freshRoutine.changes?.[0] === "Forgot 1 fact", `Bad fresh routine: ${JSON.stringify(freshRoutine)}`)
  owner2.order("routine.undo", { id: freshRoutine.id })
  const restoredProj = await owner2.until("Undo did not restore workspace memory.", m => m.kind === "project" && m.doc?.id === project.id && m.doc?.memory?.some((x: any) => x.text === "Memory while archived.") && m.doc)
  need(restoredProj.memory.length === 1, `Expected 1 restored fact, got ${restoredProj.memory.length}`)

  owner2.order("fresh", { project: hall.id, after: "" })
  const hallFresh = await owner2.until("The shared chat did not start afresh.", m => m.kind === "project" && m.doc?.id === hall.id && m.doc?.fresh?.length === 1 && m.doc)
  need(hallFresh.fresh[0].kept > 0 && !hallFresh.memberGod && !hallFresh.god && hallFresh.leaving?.length === 2, `Both threads of the God must end with a fresh start: ${JSON.stringify(hallFresh)}`)
  const guestFresh = await guest2.until("The member does not see the fresh line.", m => m.kind === "project" && m.doc?.id === hall.id && m.doc?.fresh?.length === 1 && m.doc)
  need(JSON.stringify(guestFresh.fresh) === JSON.stringify([{ id: hallFresh.fresh[0].id, at: hallFresh.fresh[0].at }]) && !("leaving" in guestFresh), `A member sees more of a fresh start than its line: ${JSON.stringify(guestFresh)}`)

  // God's to-do list: owner-only order, guest refused and sees nothing of it.
  const guestWrongsBeforeTodo = guest2.told.filter(m => m.wrong === "Only the owner can do that.").length
  guest2.order("todo", { project: project.id, text: "Guest todo attempt" })
  await guest2.until("Guest was allowed to add a to-do.", (_, all) =>
    all.filter(m => m.wrong === "Only the owner can do that.").length >= guestWrongsBeforeTodo + 1)

  const todoSecret = ["sk_live", "SmokeTodoKey123456"].join("_")
  owner2.order("todo", { project: project.id, text: `Owner private todo ${todoSecret}` })
  const addedTodo = await owner2.until("Owner could not add a to-do.", m => m.kind === "todo" && m.doc?.project === project.id && m.doc)
  need(addedTodo.text === "Owner private todo (hidden)" && addedTodo.state === "open" && addedTodo.touched > 0 && addedTodo.news, `Unexpected added todo: ${JSON.stringify(addedTodo)}`)
  await owner2.until("Adding a to-do did not emit a chat line.", m => m.kind === "message" && Array.isArray(m.doc?.todos) && m.doc.todos.length > 0)
  owner2.order("todo", { id: addedTodo.id, state: "done" })
  await owner2.until("Owner could not tick a to-do.", m => m.kind === "todo" && m.doc?.id === addedTodo.id && m.doc?.state === "done")
  need(!guest2.told.some(m => m.kind === "todo" || JSON.stringify(m).includes("Owner private todo")), "Guest saw owner to-do.")
  need(!storedBytes().includes(todoSecret) && !JSON.stringify(owner2.told).includes(todoSecret), "To-do secret leaked.")

  owner2.close()
  guest2.close()
  console.log("Ichor starts, keeps strangers out, confirms messages, hides keys, manages memory, archives and restores, and its page, files and API work.")
} catch (e) { console.error(e instanceof Error ? e.message : e); code = 1 }
app.kill()
await app.exited
fake.stop(true)
rmSync(home, { recursive: true, force: true })
process.exit(code)
