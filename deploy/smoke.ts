/** Starts Ichor with an empty home and looks at what must never break: the page, who gets in, what a guest sees, files and
 *  the API. It needs no network: a make-believe TerraScale on this machine signs the guest in. */
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"

const home = mkdtempSync("/tmp/ichor-smoke-"), port = 20_000 + Math.floor(Math.random() * 20_000), url = `http://127.0.0.1:${port}`
const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }

// Just enough of OAuth for one guest, and as strict as it has to be to notice a broken sign-in.
let asked = new URLSearchParams()
const fake = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(r): Promise<Response> {
    const path = new URL(r.url).pathname
    if (path === "/oauth/userinfo") return Response.json({ sub: "guest-1", email: "guest@example.com", email_verified: true, name: "Guest" })
    const form = new URLSearchParams(await r.text())
    if (path !== "/oauth/token" || createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== asked.get("code_challenge")) return new Response(null, { status: 400 })
    const claims = { iss: terrascale, aud: "ichor", exp: Date.now() / 1000 + 60, sub: "guest-1", nonce: asked.get("nonce") }
    return Response.json({ access_token: "token", id_token: `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x` })
  },
})
const terrascale = `http://127.0.0.1:${fake.port}`

// Nothing of the surroundings goes in, so that no real secret or service is ever touched.
const app = Bun.spawn([process.execPath, "src/main.ts"], {
  cwd: `${import.meta.dir}/..`, stdout: "inherit", stderr: "inherit",
  env: { PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home, ICHOR_PORT: `${port}`, ICHOR_HOST: "127.0.0.1", ICHOR_ORIGIN: url, ICHOR_OWNER: "owner@example.com", ICHOR_EMPTY: "1", TS_URL: terrascale, TS_OAUTH: JSON.stringify({ client_id: "ichor", client_secret: "secret" }) },
})

/** A page's live connection. `until` waits for something that it was told. */
function live(cookie: string) {
  const told: any[] = []
  const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie, origin: url } } as never)
  ws.onmessage = e => { told.push(JSON.parse(String(e.data))) }
  return {
    async until<T>(what: string, find: (m: any) => T): Promise<NonNullable<T>> {
      for (const end = Date.now() + 2_000; Date.now() < end; await Bun.sleep(5)) for (const m of told) { const x = find(m); if (x) return x as NonNullable<T> }
      throw new Error(what)
    },
    order: (order: string, x: object) => ws.send(JSON.stringify({ order, ...x })),
    close: () => ws.close(),
  }
}
const cookieOf = (r: Response, name: string) => r.headers.getSetCookie().find(c => c.startsWith(`${name}=`))?.split(";")[0] ?? ""
const stay = (path: string, init: RequestInit = {}) => fetch(url + path, { redirect: "manual", ...init })

let code = 0
try {
  for (let i = 0; ; i++) { if (await fetch(`${url}/health`).then(r => r.ok, () => false)) break; need(i < 200 && app.exitCode === null, "Ichor did not start."); await Bun.sleep(20) }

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
  await owner.until("The live connection sends no documents.", m => m.docs)
  owner.order("project", { url: "https://example.invalid/owners-own.git" })
  const project = await owner.until("A workspace cannot be added.", m => m.kind === "project" && m.doc)
  owner.order("say", { project: project.id, text: "Only for the owner." })
  await owner.until("The God gets no message.", m => m.kind === "message")
  owner.order("room", { name: "Hall", gods: [] })
  const room = await owner.until("A room cannot be made.", m => m.kind === "room" && m.doc)
  owner.order("room.invite", { id: room.id })
  const invite = await owner.until("There is no invitation.", m => m.invite)

  const start = await stay(new URL(invite.url).pathname), login = cookieOf(start, "ichor-login")
  asked = new URL(start.headers.get("location") ?? url).searchParams
  const back = await stay(`/auth/callback?code=1&state=${asked.get("state")}`, { headers: { cookie: login } })
  const guestCookie = cookieOf(back, "ichor")
  need(back.status === 303 && guestCookie, "An invited guest cannot sign in.")
  const guest = live(guestCookie)
  const sees = await guest.until("A guest gets no live connection.", m => m.docs && m)
  need(sees.me.role === "guest" && sees.docs.room.length === 1, "The guest is not in the room.")
  need(["project", "message", "server", "quest", "task", "leader", "tavern", "routine", "habit", "settings"].every(k => !sees.docs[k].length), "A guest sees the owner's workspace.")
  need(!JSON.stringify(sees).includes("owners-own") && !JSON.stringify(sees).includes("Only for the owner"), "A guest sees the owner's words.")

  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64")
  const up = await fetch(`${url}/media?name=dot.png&project=${project.id}`, { method: "POST", body: png, headers: { cookie, origin: url } })
  const file = await up.json() as { id: string; type: string }
  need(up.ok && file.type === "image/png", "A file cannot be sent.")
  const down = await fetch(`${url}/media/${file.id}`, { headers: { cookie } })
  need(Buffer.from(await down.arrayBuffer()).equals(png) && down.headers.get("x-content-type-options") === "nosniff", "A file does not come back as it was.")
  const part = await fetch(`${url}/media/${file.id}`, { headers: { cookie, range: "bytes=1-3" } })
  need(part.status === 206 && await part.text() === "PNG", "A part of a file cannot be had.")
  need((await stay(`/media/${file.id}`, { headers: { cookie: guestCookie } })).status === 404, "A guest gets the owner's file.")

  const bearer = { authorization: `Bearer ${key}`, "content-type": "application/json" }
  need((await stay("/api/state")).status === 401, "The API answers without the key.")
  need((await stay("/api/state", { headers: { cookie: guestCookie } })).status === 401, "The API answers a guest.")
  const state = await (await fetch(`${url}/api/state`, { headers: bearer })).json() as { projects: unknown[]; quests: unknown[]; servers: unknown[] }
  need(state.projects.length === 1 && state.quests && state.servers, "The API does not show the workspace.")
  const said = await (await fetch(`${url}/api/say`, { method: "POST", headers: bearer, body: JSON.stringify({ project: project.id, text: "From an agent." }) })).json() as { id: string }
  need((await fetch(`${url}/api/message/${said.id}`, { headers: bearer })).ok, "A message of the API is not there.")

  owner.close(); guest.close()
  console.log("Ichor starts, keeps strangers out, and its page, files and API work.")
} catch (e) { console.error(e instanceof Error ? e.message : e); code = 1 }
app.kill()
await app.exited
fake.stop(true)
rmSync(home, { recursive: true, force: true })
process.exit(code)
