/**
 * Tests for main.ts orders (`project` God model notice, `quest.model` owner-only/validation/guest privacy),
 * push suppression for `model-` notices, and BALANCED default models.
 */
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { freePort } from "../side.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const root = process.env.ICHOR_MODELS_TEST_ROOT
if (!root) {
  const tmp = mkdtempSync("/tmp/ichor-models-test-")
  const child = Bun.spawn([process.execPath, import.meta.path], {
    cwd: `${import.meta.dir}/../..`,
    stdout: "inherit",
    stderr: "inherit",
    env: {
      PATH: process.env.PATH!,
      HOME: tmp,
      ICHOR_HOME: `${tmp}/ichor`,
      T3CODE_HOME: `${tmp}/t3`,
      ICHOR_MODELS_TEST_ROOT: tmp,
    },
  })
  let code = 1
  try { code = await child.exited } finally { rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
  process.exit(code)
}

const { BALANCED, FLASH_ANGEL } = await import("../../src/model-sets.ts")
const { openNeeds } = await import("../../src/needs.ts")
const { member } = await import("../../src/member.ts")

// 1. A model- notice never needs the owner (even if its text ends in '?'), so it never notifies.
need(openNeeds({
  quests: [], users: [],
  projects: [{ id: "p1", name: "Lantern" } as never],
  messages: [{ id: "model-p1-0-abc", project: "p1", from: "god", text: "From your next message on I think with Foo?", at: Date.now() }],
}).length === 0, "A model- message must not be an open need.")

// 2. What a member gets of a quest never includes `own`.
const mine = member({ me: { id: "g1" }, gods: new Set(["p1"]), people: new Set() }, "quest", {
  id: "q1", n: 1, project: "p1", title: "T", goal: "G", state: "working", round: 1, at: Date.now(),
  own: { party: "antigravity/gemini-4-neon:high" },
}) as Record<string, unknown> | undefined
need(mine && !("own" in mine), `A member's quest must never include own: ${JSON.stringify(mine)}`)

// 3. Live server test for `project` (BALANCED default + God model notice collapsing) and `quest.model` order (owner-only, validation, null, finished quest, guest isolation).
import { fakeTs } from "../fake-ts.ts"
const ts = fakeTs()
let asked = new URLSearchParams()
const fakeOAuth = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(r): Promise<Response> {
    const u = new URL(r.url)
    const p = u.pathname
    if (p === "/oauth/userinfo") return Response.json({ sub: "guest-1", email: "guest@example.com", email_verified: true, name: "Guest" })
    if (p !== "/oauth/token") {
      return fetch(`${ts.url}${p}${u.search}`, { method: r.method, headers: r.headers, body: r.method === "GET" || r.method === "HEAD" ? undefined : await r.arrayBuffer() })
    }
    const form = new URLSearchParams(await r.text())
    if (createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== asked.get("code_challenge")) return new Response(null, { status: 400 })
    const claims = { iss: oauthUrl, aud: "ichor", exp: Date.now() / 1000 + 60, sub: "guest-1", nonce: asked.get("nonce") }
    return Response.json({ access_token: "token", id_token: `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x` })
  },
})
const oauthUrl = `http://127.0.0.1:${fakeOAuth.port}`
const appHome = `${root}/app-home`
mkdirSync(appHome, { recursive: true })
const port = freePort()
const appUrl = `http://127.0.0.1:${port}`
const app = Bun.spawn([process.execPath, "src/main.ts"], {
  cwd: `${import.meta.dir}/../..`,
  stdout: "pipe",
  stderr: "pipe",
  env: {
    PATH: process.env.PATH!,
    HOME: root,
    ICHOR_HOME: appHome,
    ICHOR_PORT: `${port}`,
    ICHOR_HOST: "127.0.0.1",
    ICHOR_ORIGIN: appUrl,
    ICHOR_OWNER: "owner@example.com",
    ICHOR_EMPTY: "1",
    TS_URL: oauthUrl,
    TS_KEY: ts.apiKey,
    TS_DATABASE: ts.database,
    TS_OAUTH: JSON.stringify({ client_id: "ichor", client_secret: "secret" }),
  },
})

const cookieOf = (r: Response, name: string) => r.headers.getSetCookie().find(c => c.startsWith(`${name}=`))?.split(";")[0] ?? ""
const stay = (path: string, init: RequestInit = {}) => fetch(appUrl + path, { redirect: "manual", ...init })

let exitCode = 0
try {
  for (let i = 0; ; i++) {
    if (await fetch(`${appUrl}/health`).then(r => r.ok, () => false)) break
    need(i < 600 && app.exitCode === null, "Ichor app did not start.")
    await Bun.sleep(25)
  }

  const key = readFileSync(`${appHome}/key`, "utf8").trim()
  const ownerCookie = cookieOf(await stay(`/open/${key}`), "ichor")
  need(ownerCookie, "Owner sign-in failed.")

  const connectWs = (cookie: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie, origin: appUrl } } as never)
    const msgs: any[] = []
    ws.onmessage = e => msgs.push(JSON.parse(String(e.data)))
    const until = async <T>(what: string, fn: (m: any) => T): Promise<NonNullable<T>> => {
      for (const end = Date.now() + 15_000; Date.now() < end; await Bun.sleep(10)) {
        for (const m of msgs) { const hit = fn(m); if (hit) return hit as NonNullable<T> }
      }
      throw new Error(what)
    }
    return { ws, msgs, until }
  }

  const owner = connectWs(ownerCookie)
  await owner.until("owner hello", m => m.hello)

  // Creating a workspace uses BALANCED defaults and posts no model- notice.
  owner.ws.send(JSON.stringify({ order: "project", name: "Alpha", url: "https://example.com/alpha.git" }))
  const proj = await owner.until("project saved", m => m.kind === "project" && m.doc?.name === "Alpha" && m.doc)
  need(proj.fallback === "auto", "New workspaces should automatically try an approved alternative.")
  need(JSON.stringify(proj.models) === JSON.stringify({ ...BALANCED, judge: FLASH_ANGEL }), `New workspace models must use Flash for the Angel: ${JSON.stringify(proj.models)}`)
  await Bun.sleep(50)
  need(!owner.msgs.some(m => m.kind === "message" && m.doc?.id?.startsWith("model-")), "Creating workspace must not post a model- notice.")

  owner.ws.send(JSON.stringify({ order: "project", id: proj.id, models: { judge: BALANCED.leader }, allowed: { judge: [FLASH_ANGEL] } }))
  await owner.until("owner picked an Angel and alternative", m => m.kind === "project" && m.doc?.models.judge === BALANCED.leader && m.doc.allowed?.judge?.[0] === FLASH_ANGEL)
  owner.msgs.length = 0

  // Saving project without changing god model posts no notice.
  owner.ws.send(JSON.stringify({ order: "project", id: proj.id, name: "Alpha2" }))
  const renamed = await owner.until("project renamed", m => m.kind === "project" && m.doc?.name === "Alpha2" && m.doc)
  need(renamed.models.judge === BALANCED.leader && renamed.allowed?.judge?.[0] === FLASH_ANGEL, "An unrelated edit must preserve the Angel settings.")
  await Bun.sleep(50)
  need(!owner.msgs.some(m => m.kind === "message" && m.doc?.id?.startsWith("model-")), "Unchanged god model must not post a model- notice.")

  // Changing god model twice before next message leaves only the last notice.
  owner.ws.send(JSON.stringify({ order: "project", id: proj.id, models: { god: "antigravity/gemini-4-neon:low" } }))
  const firstNotice = await owner.until("first god model notice", m => m.kind === "message" && m.doc?.id?.startsWith("model-") && m.doc)
  owner.ws.send(JSON.stringify({ order: "project", id: proj.id, models: { god: "antigravity/gemini-4-neon:high" } }))
  await owner.until("first notice removed", m => m.kind === "message" && m.gone === firstNotice.id)
  const secondNotice = await owner.until("second god model notice", m => m.kind === "message" && m.doc?.id?.startsWith("model-") && m.doc.id !== firstNotice.id && m.doc)
  need(secondNotice.text.startsWith("From your next message on I think with ") && secondNotice.text.endsWith("high."),
    `Unexpected notice text: ${secondNotice.text}`)

  // Let somebody in, who then signs in.
  owner.ws.send(JSON.stringify({ order: "people.add", project: proj.id, email: "guest@example.com" }))
  await owner.until("person let in", m => m.kind === "project" && m.doc?.id === proj.id && m.doc.expected?.length)

  const j1 = await stay("/auth/login")
  const oauthCookie = cookieOf(j1, "ichor-login")
  asked = new URL(j1.headers.get("location")!).searchParams
  const cb = await stay(`/auth/callback?code=ok&state=${asked.get("state")}`, { headers: { cookie: oauthCookie } })
  const guestCookie = cookieOf(cb, "ichor")
  need(guestCookie, "Guest sign-in failed.")

  const guest = connectWs(guestCookie)
  const gHello = await guest.until("guest hello", m => m.hello && m)
  need(gHello.docs.message.some((m: any) => m.id === secondNotice.id), "All who share a God see which model it thinks with.")

  // Seed a quest directly via SQLite? No, we can test quest.model validation and guest rejection directly!
  // Guest calling quest.model gets rejected as owner-only.
  guest.ws.send(JSON.stringify({ order: "quest.model", id: "nonexistent", tier: "party", model: "antigravity/gemini-4-neon:high" }))
  const gWrong = await guest.until("guest quest.model rejected", m => m.wrong)
  need(/owner/i.test(gWrong), `Guest quest.model must be owner-only, got: ${gWrong}`)

  // Owner calling quest.model with tier "god" or bad model syntax gets rejected.
  owner.ws.send(JSON.stringify({ order: "quest.model", id: "missing", tier: "god", model: "antigravity/gemini-4-neon:high" }))
  await owner.until("missing quest error", m => typeof m.wrong === "string")

  // Restart with a seeded active quest to test quest.model set, null, invalid tier, and guest hiding `own`.
  owner.ws.close()
  guest.ws.close()
  app.kill("SIGTERM")
  await app.exited

  const qActive = { id: "q-active", n: 1, project: proj.id, title: "Active", goal: "Do work", state: "working", round: 1, at: Date.now() }
  const qDone = { id: "q-done", n: 2, project: proj.id, title: "Done", goal: "Finished", state: "delivered", round: 1, at: Date.now(), ended: Date.now() }
  ts.seed("quest", qActive)
  ts.seed("quest", qDone)

  const app2 = Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: `${import.meta.dir}/../..`,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH!,
      HOME: root,
      ICHOR_HOME: appHome,
      ICHOR_PORT: `${port}`,
      ICHOR_HOST: "127.0.0.1",
      ICHOR_ORIGIN: appUrl,
      ICHOR_OWNER: "owner@example.com",
      ICHOR_EMPTY: "1",
      TS_URL: oauthUrl,
      TS_KEY: ts.apiKey,
      TS_DATABASE: ts.database,
      TS_OAUTH: JSON.stringify({ client_id: "ichor", client_secret: "secret" }),
    },
  })
  try {
    for (let i = 0; ; i++) {
      if (await fetch(`${appUrl}/health`).then(r => r.ok, () => false)) break
      need(i < 600 && app2.exitCode === null, "Restarted Ichor app did not start.")
      await Bun.sleep(25)
    }
    const o2 = connectWs(ownerCookie)
    const g2 = connectWs(guestCookie)
    await o2.until("owner2 hello", m => m.hello)
    await g2.until("guest2 hello", m => m.hello)

    // Invalid tier "god" rejected.
    o2.msgs.length = 0
    o2.ws.send(JSON.stringify({ order: "quest.model", id: "q-active", tier: "god", model: "antigravity/gemini-4-neon:high" }))
    const badTier = await o2.until("bad tier rejected", m => m.wrong)
    need(/choices/i.test(badTier), `tier='god' must be rejected, got: ${badTier}`)

    // Invalid model syntax rejected.
    o2.msgs.length = 0
    o2.ws.send(JSON.stringify({ order: "quest.model", id: "q-active", tier: "party", model: "bad model" }))
    const badModel = await o2.until("bad model rejected", m => m.wrong)
    need(/provider\/model/i.test(badModel), `bad model must be rejected, got: ${badModel}`)

    // Finished quest rejected.
    o2.msgs.length = 0
    o2.ws.send(JSON.stringify({ order: "quest.model", id: "q-done", tier: "party", model: "antigravity/gemini-4-neon:high" }))
    const doneErr = await o2.until("finished quest rejected", m => m.wrong)
    need(/finished/i.test(doneErr), `finished quest must refuse quest.model, got: ${doneErr}`)

    // Valid quest.model sets `own`, and guest NEVER receives `own`.
    o2.msgs.length = 0
    g2.msgs.length = 0
    o2.ws.send(JSON.stringify({ order: "quest.model", id: "q-active", tier: "party", model: "antigravity/gemini-4-neon:high" }))
    const updated = await o2.until("quest own updated", m => m.kind === "quest" && m.doc?.id === "q-active" && m.doc.own?.party === "antigravity/gemini-4-neon:high" && m.doc)
    need(updated.own.party === "antigravity/gemini-4-neon:high", "Owner must see updated quest.own.")
    await Bun.sleep(60)
    need(!g2.msgs.some(m => m.doc && "own" in m.doc), `Guest must never receive quest.own: ${JSON.stringify(g2.msgs)}`)

    // null takes it back.
    o2.msgs.length = 0
    o2.ws.send(JSON.stringify({ order: "quest.model", id: "q-active", tier: "party", model: null }))
    const cleared = await o2.until("quest own cleared", m => m.kind === "quest" && m.doc?.id === "q-active" && !m.doc.own && m.doc)
    need(cleared.own === undefined, "null must clear quest.own.")

    o2.ws.close()
    g2.ws.close()
  } finally {
    app2.kill("SIGTERM")
    await app2.exited
  }
} catch (e) {
  exitCode = 1
  console.error("FAIL deploy/tests/models.ts:", e instanceof Error ? e.message : e)
} finally {
  fakeOAuth.stop(true)
  ts.close()
  if (app.exitCode === null) { app.kill("SIGTERM"); await app.exited }
}

if (exitCode === 0) console.log("All model order and isolation checks passed.")
process.exit(exitCode)
