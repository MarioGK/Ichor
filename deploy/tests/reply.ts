/**
 * Checks for server-side replies, quoted context, unread marks (`look`), and `older` with `since`:
 * - pure `src/reply.ts` helpers (`snippet`, `exact`, `lookKey`) with no server/React imports, `isStateLine` from `src/status.ts`, and `prompts.GOD` length guard
 * - real server over `/live` and `POST /api/say` with owner (2 sockets) and 2 members (the first with 2 sockets):
 *   - server builds `re` snapshot ignoring spoofed client fields; supports messages, quests, and state lines
 *   - refusals of replies to another God, or to what a member may not see,
 *     identical error for missing and out-of-scope, final refusal (no `again`), resend still confirmed
 *   - a member sees `re` only in their God and `looked` only for themself
 *   - `look` syncs across two sockets of the same user, never goes back, clamps future times,
 *     ignores archived chats, survives archiving/unarchiving and sign-in (`keep`), drops deleted chat keys,
 *     creates missing user doc
 *   - `older` with `since` reaches `REACH_BEFORE` before first `at > since` up to `before`, caps at newest `REACH_MAX`,
 *     the same for a member
 * - `god.ts` (`formatNotes`, `apply`) for quoted blocks, quest steer fallback, answer quest link, and quest words/media
 */
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { exact, lookKey, snippet } from "../../src/reply.ts"
import { isStateLine } from "../../src/status.ts"
import type { Message, Project, Quest } from "../../src/types.ts"
import { fakeTs } from "../fake-ts.ts"
import { freePort } from "../side.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

// --- 1. Pure src/reply.ts checks ---

const replySrc = readFileSync(`${import.meta.dir}/../../src/reply.ts`, "utf8")
need(!/from\s+["']react["']|from\s+["']\.\/(store|auth|shared|god|main|quests|media)\.ts["']/.test(replySrc),
  "src/reply.ts must stay pure with no server or React imports.")

need(snippet("  hello\n\tworld  ") === "hello world", `snippet whitespace collapse failed: ${snippet("  hello\n\tworld  ")}`)
need(snippet("") === "", "snippet empty failed")
const longWords = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ")
const sn = snippet(longWords)
need(sn.length <= 160 && sn.endsWith("…") && !sn.includes("\n"), `snippet length/format failed: ${sn.length}`)
need(!/\bword\d*…$/.test(sn) || sn.endsWith("…"), "snippet ends with ellipsis")
const beforeEllipsis = sn.slice(0, -1)
need(longWords.startsWith(beforeEllipsis) && (longWords[beforeEllipsis.length] === " "), `snippet must cut at a word boundary: ${sn}`)
need(snippet("x".repeat(250)).length === 160 && snippet("x".repeat(250)).endsWith("…"), "snippet single long word failed")

const shortRaw = "Line 1\n  Line 2\n\nLine 3"
need(exact(shortRaw) === shortRaw, "exact() must keep short text verbatim including newlines.")
const longSingle = Array.from({ length: 300 }, (_, i) => `tok${i}`).join(" ")
const ex1 = exact(longSingle)
need(ex1.length <= 1500, `exact(1500) exceeded max: ${ex1.length}`)
need(ex1.includes("[...]"), "exact(1500) must include visible [...]")
const [exHead = "", exTail = ""] = ex1.split(" [...] ")
need(exHead.length >= 900 && exHead.length <= 1150, `exact head unexpected length: ${exHead.length}`)
need(exTail.length >= 200 && exTail.length <= 350, `exact tail unexpected length: ${exTail.length}`)
need(longSingle.startsWith(exHead) && longSingle[exHead.length] === " ", "exact head must cut at word boundary")
need(longSingle.endsWith(exTail) && longSingle[longSingle.length - exTail.length - 1] === " ", "exact tail must cut at word boundary")

const ex400 = exact(longSingle, 400)
need(ex400.length <= 400 && ex400.includes("[...]"), `exact(400) failed: len=${ex400.length}`)
const longMulti = Array.from({ length: 120 }, (_, i) => `line ${i} with some words here`).join("\n")
const exMulti = exact(longMulti)
need(exMulti.length <= 1500 && exMulti.includes("\n[...]\n"), `exact multiline failed: len=${exMulti.length}`)
need(exact("a".repeat(2000)).length <= 1500 && exact("a".repeat(2000)).includes("[...]"), "exact no-space text failed")

for (const prefix of ["stuck", "wait", "asking", "push", "done"]) {
  need(isStateLine({ id: `${prefix}-q1-0-0-abc`, from: "god", quest: "q1" }), `isStateLine should match ${prefix}-`)
}
need(!isStateLine({ id: "reply-abc-123", from: "god", quest: "q1" }), "reply- is not a state line")
need(!isStateLine({ id: "stuck-q1-0-0-abc", from: "you", quest: "q1" }), "person message is not a state line")
need(!isStateLine({ id: "stuck-q1-0-0-abc", from: "god" }), "missing quest is not a state line")
need(lookKey("p1") === "w:p1", "lookKey mismatch")

// --- 2. Real server over /live and /api/say ---

const home = mkdtempSync("/tmp/ichor-reply-"), port = freePort(), url = `http://127.0.0.1:${port}`

const ts = fakeTs()
let oauthUser = { sub: "guest-1", email: "guest1@example.com", name: "Guest One" }
let asked = new URLSearchParams()
const fakeOAuth = Bun.serve({
  hostname: "127.0.0.1", port: 0, idleTimeout: 0,
  async fetch(r): Promise<Response> {
    const path = new URL(r.url).pathname
    if (path.startsWith("/databases/") || path === "/buckets" || path.startsWith("/buckets/")) return fetch(new URL(path + new URL(r.url).search, ts.url), r)
    if (path === "/oauth/userinfo") return Response.json({ ...oauthUser, email_verified: true })
    const form = new URLSearchParams(await r.text())
    if (path !== "/oauth/token" || createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== asked.get("code_challenge")) return new Response(null, { status: 400 })
    const claims = { iss: terrascale, aud: "ichor", exp: Date.now() / 1000 + 60, sub: oauthUser.sub, nonce: asked.get("nonce") }
    return Response.json({ access_token: "token", id_token: `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x` })
  },
})
const terrascale = `http://127.0.0.1:${fakeOAuth.port}`

const spawnApp = () => Bun.spawn([process.execPath, "src/main.ts"], {
  cwd: `${import.meta.dir}/../..`, stdout: "inherit", stderr: "inherit",
  env: {
    PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home, ICHOR_PORT: `${port}`, ICHOR_HOST: "127.0.0.1",
    ICHOR_ORIGIN: url, ICHOR_OWNER: "owner@example.com", ICHOR_EMPTY: "1",
    TS_URL: terrascale, TS_KEY: ts.apiKey, TS_DATABASE: ts.database,
    TS_OAUTH: JSON.stringify({ client_id: "ichor", client_secret: "secret" }),
  },
})
let app = spawnApp()

async function waitReady() {
  for (let i = 0; ; i++) {
    if (await fetch(`${url}/health`).then(r => r.ok, () => false)) break
    need(i < 600 && app.exitCode === null, "Ichor did not start.")
    await Bun.sleep(20)
  }
}

function live(cookie: string) {
  const told: any[] = []
  const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie, origin: url } } as never)
  ws.onmessage = e => { told.push(JSON.parse(String(e.data))) }
  return {
    told,
    async until<T>(what: string, find: (m: any, all: any[]) => T): Promise<NonNullable<T>> {
      for (const end = Date.now() + 3_000; Date.now() < end; await Bun.sleep(5)) {
        for (const m of told) { const x = find(m, told); if (x) return x as NonNullable<T> }
      }
      throw new Error(what)
    },
    order: (order: string, x: object) => ws.send(JSON.stringify({ order, ...x })),
    close: () => ws.close(),
  }
}
const cookieOf = (r: Response, name: string) => r.headers.getSetCookie().find(c => c.startsWith(`${name}=`))?.split(";")[0] ?? ""
const stay = (path: string, init: RequestInit = {}) => fetch(url + path, { redirect: "manual", ...init })

async function oauthSignIn(path: string, who: typeof oauthUser) {
  oauthUser = who
  const start = await stay(path), loginCookie = cookieOf(start, "ichor-login")
  asked = new URL(start.headers.get("location") ?? url).searchParams
  const back = await stay(`/auth/callback?code=1&state=${asked.get("state")}`, { headers: { cookie: loginCookie } })
  const c = cookieOf(back, "ichor")
  need(back.status === 303 && c, `OAuth sign-in failed for ${who.sub}`)
  return c
}

let code = 0
try {
  await waitReady()
  const key = readFileSync(`${home}/key`, "utf8").trim()
  const bearer = { authorization: `Bearer ${key}`, "content-type": "application/json" }
  const ownerCookie = cookieOf(await stay(`/open/${key}`), "ichor")
  need(ownerCookie, "Owner could not open session.")

  const owner1 = live(ownerCookie)
  const owner2 = live(ownerCookie)
  await owner1.until("owner1 hello", m => m.docs)
  await owner2.until("owner2 hello", m => m.docs)

  // Three Gods: Alpha and Beta are the owner's alone, Hall is shared with two people.
  const make = async (name: string) => {
    owner1.order("project", { url: `https://example.invalid/${name.toLowerCase()}.git`, name })
    return await owner1.until(`${name} created`, m => m.kind === "project" && m.doc?.name === name && m.doc)
  }
  const alpha = await make("Alpha"), beta = await make("Beta"), hall = await make("Hall")
  for (const email of ["g1@example.com", "g2@example.com"]) owner1.order("people.add", { project: hall.id, email })
  await owner1.until("Both let in", m => m.kind === "project" && m.doc?.id === hall.id && m.doc?.expected?.length === 2)
  const guest1Cookie = await oauthSignIn("/auth/login", { sub: "guest-1", email: "g1@example.com", name: "Guest One" })
  const guest2Cookie = await oauthSignIn("/auth/login", { sub: "guest-2", email: "g2@example.com", name: "Guest Two" })

  const g1a = live(guest1Cookie)
  const g1b = live(guest1Cookie)
  const g2 = live(guest2Cookie)
  await g1a.until("g1a hello", m => m.docs)
  await g1b.until("g1b hello", m => m.docs)
  await g2.until("g2 hello", m => m.docs)

  // Upload a picture to Alpha and send an owner message with it.
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64")
  const upAlpha = await fetch(`${url}/media?name=shot.png&project=${alpha.id}`, { method: "POST", body: png, headers: { cookie: ownerCookie, origin: url } })
  const mediaAlpha = await upAlpha.json() as { id: string }
  need(upAlpha.ok && mediaAlpha.id, "Upload to Alpha failed.")

  const alphaMsgId = "100000000000000000000001"
  owner1.order("say", { id: alphaMsgId, project: alpha.id, text: "Owner private secret message in Alpha.\nSecond line here.", media: [mediaAlpha.id] })
  await owner1.until("Alpha message saved", m => m.kind === "message" && m.doc?.id === alphaMsgId)

  const betaMsgId = "100000000000000000000002"
  owner1.order("say", { id: betaMsgId, project: beta.id, text: "Owner message in Beta." })
  await owner1.until("Beta message saved", m => m.kind === "message" && m.doc?.id === betaMsgId)

  // Reply to Alpha message while sending spoofed fields -> server must rebuild snapshot from stored original!
  const alphaReplyId = "100000000000000000000003"
  owner1.order("say", {
    id: alphaReplyId, project: alpha.id, text: "Make this one bigger.",
    re: { message: alphaMsgId, text: "SPOOFED TEXT", from: "god", by: "evil", project: beta.id, files: 99 },
  })
  const alphaReply = await owner1.until("Alpha reply saved", m => m.kind === "message" && m.doc?.id === alphaReplyId && m.doc)
  need(alphaReply.re?.message === alphaMsgId, `re.message mismatch: ${JSON.stringify(alphaReply.re)}`)
  need(alphaReply.re?.from === "you" && alphaReply.re?.by === "owner", `Server trusted spoofed from/by: ${JSON.stringify(alphaReply.re)}`)
  need(alphaReply.re?.project === alpha.id, `Server trusted spoofed project: ${JSON.stringify(alphaReply.re)}`)
  need(alphaReply.re?.text === "Owner private secret message in Alpha. Second line here.", `re.text mismatch: ${JSON.stringify(alphaReply.re)}`)
  need(alphaReply.re?.files === 1, `re.files mismatch: ${JSON.stringify(alphaReply.re)}`)

  // Resend of already stored id with reply is still confirmed without duplicating.
  owner1.order("say", { id: alphaReplyId, project: alpha.id, text: "Duplicate send", re: { message: "nonexistent-id" } })
  await owner1.until("Resend confirmed twice", (_, all) => all.filter(m => m.got === alphaReplyId).length >= 2)

  // POST /api/say with valid re and invalid re.
  const apiReplyId = "100000000000000000000004"
  const apiOk = await fetch(`${url}/api/say`, {
    method: "POST", headers: bearer,
    body: JSON.stringify({ id: apiReplyId, project: alpha.id, text: "API reply.", re: { message: alphaMsgId, text: "SPOOF" } }),
  })
  const apiDoc = await apiOk.json() as Message
  need(apiOk.ok && apiDoc.re?.message === alphaMsgId && apiDoc.re?.text === "Owner private secret message in Alpha. Second line here.",
    `POST /api/say reply failed: ${JSON.stringify(apiDoc)}`)
  const apiBad = await fetch(`${url}/api/say`, {
    method: "POST", headers: bearer,
    body: JSON.stringify({ id: "100000000000000000000005", project: alpha.id, text: "Cross-workspace.", re: { message: betaMsgId } }),
  })
  need(apiBad.status === 400, `Expected 400 on cross-workspace POST /api/say, got ${apiBad.status}`)

  // Seed quests, a message of the God in Hall and one that it had from Beta, a state line in Alpha and Hall, then restart.
  owner1.close(); owner2.close(); g1a.close(); g1b.close(); g2.close()
  app.kill()
  await app.exited

  const now = Date.now()
  const putDoc = (kind: string, doc: Record<string, unknown>) => ts.seed(kind, doc)

  const qAlphaOwner: Quest = { id: "q-alpha-owner", n: 1, project: alpha.id, title: "Owner private quest", goal: "Private goal", state: "working", round: 1, at: now - 5000 }
  const qHall: Quest = { id: "q-hall", n: 2, project: hall.id, title: "Hall quest", goal: "Hall goal", state: "working", round: 1, at: now - 4000 }
  const stateLineAlpha: Message = { id: `stuck-${qAlphaOwner.id}-1-1-aaa`, project: alpha.id, from: "god", quest: qAlphaOwner.id, text: "Quest 1 is stuck.", at: now - 3500 }
  const hallGod: Message = { id: "reply-hall-1", project: hall.id, from: "god", text: "The God speaks in Hall.", at: now - 3000 }
  const hallState: Message = { id: `asking-${qHall.id}-1-1-bbb`, project: hall.id, from: "god", quest: qHall.id, text: "Plan for Hall quest is ready.", at: now - 2500 }
  const fromBeta: Message = { id: "200000000000000000000001", project: hall.id, from: "you", by: beta.id, back: true, other: beta.id, text: "Beta answers Hall.", at: now - 2000 }

  putDoc("quest", qAlphaOwner)
  putDoc("quest", qHall)
  putDoc("message", stateLineAlpha)
  putDoc("message", hallGod)
  putDoc("message", hallState)
  putDoc("message", fromBeta)

  // Also seed stale looked key on owner to test cleanup on write.
  const ownerUser = ts.get("user", "owner")!
  ownerUser.looked = { "w:deleted-workspace": now - 10_000, "r:deleted-room": now - 9_000 }
  putDoc("user", ownerUser)

  app = spawnApp()
  await waitReady()

  const o1 = live(ownerCookie)
  const o2 = live(ownerCookie)
  const u1a = live(guest1Cookie)
  const u1b = live(guest1Cookie)
  const u2 = live(guest2Cookie)
  await o1.until("o1 hello", m => m.docs)
  await o2.until("o2 hello", m => m.docs)
  await u1a.until("u1a hello", m => m.docs)
  await u1b.until("u1b hello", m => m.docs)
  await u2.until("u2 hello", m => m.docs)

  // Reply to quest card & God's state line in Alpha.
  const rQuestId = "300000000000000000000001"
  o1.order("say", { id: rQuestId, project: alpha.id, text: "Reply to quest card.", re: { quest: qAlphaOwner.id } })
  const rQuest = await o1.until("quest reply saved", m => m.kind === "message" && m.doc?.id === rQuestId && m.doc)
  need(rQuest.re?.quest === qAlphaOwner.id && rQuest.re?.from === "quest" && rQuest.re?.project === alpha.id && rQuest.re?.text === "Owner private quest",
    `Quest reply snapshot wrong: ${JSON.stringify(rQuest.re)}`)

  const rLineId = "300000000000000000000002"
  o1.order("say", { id: rLineId, project: alpha.id, text: "Reply to state line.", re: { message: stateLineAlpha.id } })
  const rLine = await o1.until("state line reply saved", m => m.kind === "message" && m.doc?.id === rLineId && m.doc)
  need(rLine.re?.message === stateLineAlpha.id && rLine.re?.quest === qAlphaOwner.id && rLine.re?.from === "god",
    `State line reply must set both re.message and re.quest: ${JSON.stringify(rLine.re)}`)

  // Cross-scope & missing refusals: ALL must return the exact same plain sentence and NO `again`.
  const refusalCases: [string, ReturnType<typeof live>, object][] = [
    ["ws-missing", o1, { id: "400000000000000000000001", project: alpha.id, text: "x", re: { message: "does-not-exist" } }],
    ["ws-other-ws", o1, { id: "400000000000000000000002", project: alpha.id, text: "x", re: { message: betaMsgId } }],
    ["another-god", o1, { id: "400000000000000000000003", project: alpha.id, text: "x", re: { message: hallGod.id } }],
    ["quest-of-another-god", o1, { id: "400000000000000000000005", project: hall.id, text: "x", re: { quest: qAlphaOwner.id } }],
    ["member-to-what-is-hidden", u1a, { id: "400000000000000000000006", project: hall.id, text: "x", re: { message: fromBeta.id } }],
    ["guest-from-owner-chat", u1a, { id: "400000000000000000000007", project: hall.id, text: "x", re: { message: alphaMsgId } }],
    ["guest-missing", u1a, { id: "400000000000000000000008", project: hall.id, text: "x", re: { message: "does-not-exist" } }],
    ["guest-both-fields", u1a, { id: "400000000000000000000009", project: hall.id, text: "x", re: { message: hallGod.id, quest: qHall.id } }],
  ]
  const refusalSentences = new Set<string>()
  for (const [label, sock, payload] of refusalCases) {
    const pid = (payload as { id: string }).id
    sock.order("say", payload)
    const err = await sock.until(`Refusal expected for ${label}`, m => m.wrong && m.id === pid && m)
    need(!err.again, `Refusal for ${label} must be final (no again).`)
    refusalSentences.add(err.wrong)
  }
  need(refusalSentences.size === 1, `Missing and out-of-scope refusals must use the exact same sentence, got: ${[...refusalSentences].join(" | ")}`)
  need(!JSON.stringify(u1a.told).includes("Owner private secret"), "Guest must never receive owner chat text.")

  // A member replies to the God and to the line of a quest: everybody sees it with the same quote, and it is a note of the God.
  const hallReId = "500000000000000000000001"
  u1a.order("say", { id: hallReId, project: hall.id, text: "Can you clarify that?", re: { message: hallGod.id } })
  for (const [who, sock] of [["themselves", u1b], ["the other member", u2], ["the owner", o2]] as const) {
    const m = await sock.until(`A member's reply does not reach ${who}`, m => m.kind === "message" && m.doc?.id === hallReId && m.doc)
    need(m.project === hall.id && m.note === "open" && m.by === "guest-1" && m.re?.message === hallGod.id && m.re.text === "The God speaks in Hall.", `Wrong reply for ${who}: ${JSON.stringify(m)}`)
  }
  const hallLineId = "500000000000000000000002"
  u2.order("say", { id: hallLineId, project: hall.id, text: "Go on with it", re: { message: hallState.id } })
  const onLine = await o1.until("Reply to a state line", m => m.kind === "message" && m.doc?.id === hallLineId && m.doc)
  need(onLine.re?.quest === qHall.id && onLine.re?.message === hallState.id, `A reply to a line of a quest must name the quest: ${JSON.stringify(onLine.re)}`)

  // --- 3. Order `look`: two sockets, monotonicity, clamping, archiving, sign-in survival, stale key cleanup ---

  const t1 = Date.now() - 5_000
  o1.order("look", { project: alpha.id, at: t1 })
  const o2Look1 = await o2.until("owner socket 2 gets looked", m => m.kind === "user" && m.doc?.id === "owner" && m.doc?.looked?.[`w:${alpha.id}`] === t1 && m.doc)
  need(!("w:deleted-workspace" in o2Look1.looked) && !("r:deleted-room" in o2Look1.looked),
    `Stale deleted chat keys must be dropped on write: ${JSON.stringify(o2Look1.looked)}`)

  // Never goes back and writes nothing when not growing.
  const ownerUserMsgsBefore = o2.told.filter(m => m.kind === "user" && m.doc?.id === "owner").length
  o1.order("look", { project: alpha.id, at: t1 - 1000 })
  o1.order("look", { project: alpha.id, at: t1 })
  await Bun.sleep(60)
  const ownerUserMsgsAfter = o2.told.filter(m => m.kind === "user" && m.doc?.id === "owner").length
  need(ownerUserMsgsAfter === ownerUserMsgsBefore, "Non-growing look must write nothing.")

  // Future timestamp clamped to <= now.
  const beforeClamp = Date.now()
  o1.order("look", { project: alpha.id, at: beforeClamp + 999_999_999 })
  const clamped = await o2.until("clamped look", m => m.kind === "user" && m.doc?.id === "owner" && m.doc?.looked?.[`w:${alpha.id}`] > t1 && m.doc)
  const clampedVal = clamped.looked[`w:${alpha.id}`] as number
  need(clampedVal >= beforeClamp && clampedVal <= Date.now() + 1000, `Future look not clamped: ${clampedVal}`)

  // Guest look syncs to guest's 2nd socket, NOT to guest 2!
  const gt1 = Date.now() - 3_000
  u1a.order("look", { project: hall.id, at: gt1 })
  const u1bLook = await u1b.until("guest1 socket 2 gets looked", m => m.kind === "user" && m.doc?.id === "guest-1" && m.doc?.looked?.[`w:${hall.id}`] === gt1 && m.doc)
  need(u1bLook.looked[`w:${hall.id}`] === gt1, "guest1 socket 2 looked mismatch")
  await Bun.sleep(60)
  const g2SawG1Looked = u2.told.some(m => m.kind === "user" && m.doc?.id === "guest-1" && m.doc?.looked !== undefined)
  need(!g2SawG1Looked, "Guest 2 must never see Guest 1's looked marks!")

  // Another God, and one that is not there, are refused in the same words.
  u1a.order("look", { project: alpha.id, at: Date.now() })
  await u1a.until("guest refused workspace look", m => m.wrong === "There is no such workspace.")
  u1a.told.length = 0
  u1a.order("look", { project: "nowhere", at: Date.now() })
  await u1a.until("guest refused a God that is not there", m => m.wrong === "There is no such workspace.")

  // Archiving and bringing back a workspace never changes looked; look on archived chat does nothing.
  o1.order("project", { id: alpha.id, archived: true })
  await o1.until("Alpha archived", m => m.kind === "project" && m.doc?.id === alpha.id && !!m.doc?.archived)
  const beforeArchLook = o2.told.filter(m => m.kind === "user" && m.doc?.id === "owner").length
  o1.order("look", { project: alpha.id, at: Date.now() })
  await Bun.sleep(60)
  need(o2.told.filter(m => m.kind === "user" && m.doc?.id === "owner").length === beforeArchLook, "look on archived workspace must do nothing.")
  o1.order("project", { id: alpha.id, archived: false })
  await o1.until("Alpha unarchived", m => m.kind === "project" && m.doc?.id === alpha.id && !m.doc?.archived)

  // Archive and bring back Hall -> guest's mark stays intact!
  o1.order("project", { id: hall.id, archived: true })
  await o1.until("Hall archived", m => m.kind === "project" && m.doc?.id === hall.id && !!m.doc?.archived)
  o1.order("look", { project: hall.id, at: Date.now() })
  await Bun.sleep(40)
  o1.order("project", { id: hall.id, archived: false })
  await o1.until("Hall unarchived", m => m.kind === "project" && m.doc?.id === hall.id && !m.doc?.archived)

  // Sign-in survival (`keep()` in src/auth.ts): re-sign-in owner and guest-1, then verify `hello.me.looked` preserved!
  const ownerCookie2 = cookieOf(await stay(`/open/${key}`), "ichor")
  const ownerAfterLogin = live(ownerCookie2)
  const ownerHello = await ownerAfterLogin.until("owner hello after re-login", m => m.hello && m)
  need(ownerHello.me?.looked?.[`w:${alpha.id}`] === clampedVal, `Owner looked did not survive sign-in: ${JSON.stringify(ownerHello.me)}`)
  ownerAfterLogin.close()

  const guest1Cookie2 = await oauthSignIn("/auth/login", { sub: "guest-1", email: "g1@example.com", name: "Guest One Renamed" })
  const g1AfterLogin = live(guest1Cookie2)
  const g1Hello = await g1AfterLogin.until("guest1 hello after re-login", m => m.hello && m)
  need(g1Hello.me?.looked?.[`w:${hall.id}`] === gt1, `Guest looked did not survive sign-in: ${JSON.stringify(g1Hello.me)}`)
  g1AfterLogin.close()

  // Missing user doc created on `look` (remove user row, restart, send look).
  o1.close(); o2.close(); u1a.close(); u1b.close(); u2.close()
  app.kill()
  await app.exited

  ts.remove("user", "owner")
  // Seed 5,400 workspace messages in Beta and 5 in Hall to test `older` with `since`!
  const baseAt = now - 60_000_000
  for (let i = 0; i < 5_400; i++) {
    const m: Message = { id: `ms-${String(i).padStart(4, "0")}`, project: beta.id, from: "you", by: "owner", text: `Msg ${i}`, at: baseAt + i * 1000 }
    ts.seed("message", m)
  }
  for (let i = 0; i < 5; i++) {
    const m: Message = { id: `mr-${i}`, project: hall.id, from: "you", by: "guest-1", text: `Hall msg ${i}`, at: baseAt + (100 + i) * 1000 }
    ts.seed("message", m)
  }

  app = spawnApp()
  await waitReady()

  const o3 = live(ownerCookie2)
  await o3.until("o3 hello", m => m.docs)
  const createdAt = Date.now() - 2_000
  o3.order("look", { project: beta.id, at: createdAt })
  const createdUser = await o3.until("missing user created by look", m => m.kind === "user" && m.doc?.id === "owner" && m.doc?.looked?.[`w:${beta.id}`] === createdAt && m.doc)
  need(createdUser.looked[`w:${beta.id}`] === createdAt, "Missing user doc not created on look.")

  // `older` with `since`: contiguous from REACH_BEFORE (20) before first at > since up to before, of this God only.
  // First unread is ms-4900 (at = baseAt + 4900*1000), before = baseAt + 5100*1000 (ms-5100).
  o3.order("older", { project: beta.id, before: baseAt + 5100 * 1000, since: baseAt + 4899 * 1000 })
  const sinceSmall = await o3.until("older(since) small", m => Array.isArray(m.older) && m.older)
  need(sinceSmall.length === 221, `Expected 221 messages (ms-4880..ms-5100), got ${sinceSmall.length}`)
  need(sinceSmall[0].id === "ms-4880" && sinceSmall.at(-1).id === "ms-5100", `Unexpected bounds: ${sinceSmall[0]?.id}..${sinceSmall.at(-1)?.id}`)
  need(sinceSmall.every((m: Message) => m.project === beta.id), "older(since) must bring one God only.")

  // `older` with `since` > REACH_MAX (5,000): returns newest 5,000 up to `before` (no gap to before)!
  o3.told.length = 0
  o3.order("older", { project: beta.id, before: baseAt + 5300 * 1000, since: baseAt + 50 * 1000 })
  const sinceCapped = await o3.until("older(since) capped", m => Array.isArray(m.older) && m.older)
  need(sinceCapped.length === 5_000, `Expected 5,000 capped messages, got ${sinceCapped.length}`)
  need(sinceCapped[0].id === "ms-0301" && sinceCapped.at(-1).id === "ms-5300",
    `Capped older(since) must return newest 5,000 up to before (ms-0301..ms-5300), got ${sinceCapped[0]?.id}..${sinceCapped.at(-1)?.id}`)

  // The same for a member, without what they may not see.
  const g1Check = live(guest1Cookie2)
  await g1Check.until("g1Check hello", m => m.docs)
  g1Check.order("older", { project: hall.id, before: baseAt + 104 * 1000, since: baseAt + 101 * 1000 })
  const guestSince = await g1Check.until("guest older(since)", m => Array.isArray(m.older) && m.older)
  need(guestSince.some((m: Message) => m.id === "mr-2") && guestSince.every((m: Message) => m.project === hall.id),
    `Guest older(since) wrong: ${JSON.stringify(guestSince.map((m: Message) => m.id))}`)
  g1Check.close()
  o3.close()

  app.kill()
  await app.exited

  // --- 4. In-process checks for god.ts (formatNotes, apply) ---
  const unitHome = mkdtempSync("/tmp/ichor-reply-unit-")
  try {
    process.env.ICHOR_HOME = unitHome
    const prompts = await import("../../src/prompts.ts")
    const cap = (prompts as { GOD_LIMIT?: number }).GOD_LIMIT ?? 1_132
    need(prompts.GOD.length <= cap, `prompts.GOD has ${prompts.GOD.length} characters, exceeding cap ${cap}.`)
    const store = await import("../../src/store.ts")
    const god = await import("../../src/god.ts")
    const { resolveReply } = await import("../../src/shared.ts")

    const p: Project = store.save("project", {
      id: "p-unit", name: "UnitApp", url: "https://example.invalid/u.git", branch: "main",
      rule: "any", servers: [], push: "ask",
      models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
    })
    store.save("user", { id: "u-alice", name: "Alice", email: "a@example.com", role: "owner", at: now })
    const origMedia = store.save("media", { id: "med-orig", name: "banner.png", type: "image/png", size: 42, by: "u-alice", at: now - 10_000, project: p.id })
    const origMsg = store.save("message", { id: "m-orig-1", project: p.id, from: "you", by: "u-alice", text: "First line\nSecond line of original", media: [origMedia.id], at: now - 10_000 })
    const reMsg = resolveReply({ id: "u-alice", owner: true, session: "" }, { message: origMsg.id }, p.id)!
    const noteMsg = god.wish(p, { id: "a00000000000000000000001", text: "Make this one bigger", by: "u-alice", re: reMsg })

    const formatted = god.formatNotes(p, [noteMsg])[0]!
    need(formatted.includes("quoted, not a new wish"), `Missing quoted marker:\n${formatted}`)
    need(formatted.includes("Alice") && formatted.includes("UTC"), `Missing who/when:\n${formatted}`)
    need(formatted.includes("    > First line\n    > Second line of original"), `Missing indented exact text:\n${formatted}`)
    need(formatted.includes("banner.png"), `Missing quoted file name:\n${formatted}`)

    // Deleted original falls back to stored snippet.
    store.remove("message", origMsg.id)
    const formattedGone = god.formatNotes(p, [noteMsg])[0]!
    need(formattedGone.includes("First line Second line of original") && formattedGone.includes("1 file"),
      `Fallback to stored snippet failed:\n${formattedGone}`)

    // Restore original and test quest reply: steer without valid quest number -> uses re.quest; answer -> message.quest = re.quest, became.quest undefined.
    store.save("message", origMsg)
    const qUnit = store.save("quest", {
      id: "q-unit-1", n: 4, project: p.id, title: "Fix header", goal: "Fix the header layout",
      media: [origMedia.id], state: "working", round: 1, at: now - 5_000,
    })
    const reQ = resolveReply({ id: "u-alice", owner: true, session: "" }, { quest: qUnit.id }, p.id)!
    const steerNote = god.wish(p, { id: "a00000000000000000000002", text: "Make the logo larger too", by: "u-alice", re: reQ })
    const qFormatted = god.formatNotes(p, [steerNote])[0]!
    need(qFormatted.includes('quest 4 "Fix header"') && qFormatted.includes("Steer that quest or answer"), `Quest note format wrong:\n${qFormatted}`)

    const fakeRun = { server: "alpha", thread: "t1", link: "t3://1", model: "m", started: now }
    const left1 = god.apply(p, [steerNote], {
      reply: "Added to quest 4.", asks: false,
      notes: [{ id: steerNote.id.slice(-6), became: "steer", quest: 0 }],
      steer: [], quests: [],
    }, fakeRun)
    need(left1.length === 0, "Steer note with invalid quest number should still close via re.quest.")
    const updatedQ = store.get("quest", qUnit.id)!
    need(updatedQ.words?.some(w => w.includes("Make the logo larger too") && w.includes("[In reply to quest 4")),
      `Quest words missing bracketed quote: ${JSON.stringify(updatedQ.words)}`)
    const closedSteer = store.get("message", steerNote.id)!
    need(closedSteer.became?.kind === "steer" && closedSteer.became.quest === qUnit.id && closedSteer.quest === qUnit.id,
      `Closed steer note wrong: ${JSON.stringify(closedSteer)}`)

    const ansNote = god.wish(p, { id: "a00000000000000000000003", text: "How far along is it?", by: "u-alice", re: reQ })
    const left2 = god.apply(p, [ansNote], {
      reply: "Builders are on it.", asks: false,
      notes: [{ id: ansNote.id.slice(-6), became: "answer" }],
      steer: [], quests: [],
    }, fakeRun)
    need(left2.length === 0, "Answer note should close.")
    const closedAns = store.get("message", ansNote.id)!
    need(closedAns.became?.kind === "answer" && closedAns.became.quest === undefined && closedAns.quest === qUnit.id,
      `Answer note must keep message.quest = re.quest and leave became.quest undefined: ${JSON.stringify(closedAns)}`)

    // Note creating a new quest from a message reply carries exact words + bracketed quote + original media.
    const left3 = god.apply(p, [noteMsg], {
      reply: "Started a quest.", asks: false,
      notes: [{ id: noteMsg.id.slice(-6), became: "quest" }],
      quests: [{ title: "Bigger banner", goal: "Make banner bigger", notes: [noteMsg.id.slice(-6)] }],
      steer: [],
    }, fakeRun)
    need(left3.length === 0, "Quest note should close.")
    const madeQ = store.all("quest").find(q => q.title === "Bigger banner")!
    need(madeQ && madeQ.words?.[0]?.includes("Make this one bigger") && madeQ.words?.[0]?.includes("[In reply to Alice: First line\nSecond line of original]"),
      `Created quest words wrong: ${JSON.stringify(madeQ?.words)}`)
    need(madeQ.media?.includes(origMedia.id), `Created quest missing original media: ${JSON.stringify(madeQ.media)}`)
    need(!store.all("message").some(m => m.asks && m.id.startsWith(`reply-${noteMsg.id}-`)), "Single picture needs no quest clarification")

    // Even a valid one-picture snapshot can become ambiguous before the proposal arrives.
    const second = store.save("media", { ...origMedia, id: "med-second", name: "other.png" })
    const before = store.all("quest").length
    for (const which of ["changed", "attached", "unrelated", "steer", "numbered"]) {
      store.save("message", origMsg)
      const ambiguous = god.wish(p, { text: which === "unrelated" ? "Update it to cover Safari" : noteMsg.text,
        by: origMsg.by, re: reMsg, media: which === "attached" ? [second.id] : [] })
      if (which === "changed") store.save("message", { ...origMsg, media: [origMedia.id, second.id] })
      god.apply(p, [ambiguous], {
        reply: "Started.", notes: [{ id: ambiguous.id, became: "quest" }],
        quests: [{ title: "Another banner", goal: which === "numbered" ? "Build on quest 4" : "Change banner", notes: [ambiguous.id] }],
        steer: which === "steer" ? [{ note: ambiguous.id, quest: qUnit.n, do: "add", text: "Change banner" }] : [],
      }, fakeRun)
      need(store.all("message").some(m => m.asks && m.id.startsWith(`reply-${ambiguous.id}-`)), `Expected clarification for ${which}`)
      need(store.all("quest").length === before && store.get("quest", qUnit.id)!.goal === updatedQ.goal,
        `Ambiguous reply changed work: ${which}`)
    }

  } finally {
    rmSync(unitHome, { recursive: true, force: true })
  }

  console.log("All reply and look checks passed.")
} catch (e) {
  console.error(e)
  code = 1
} finally {
  try { app.kill() } catch {}
  fakeOAuth.stop(true)
  ts.close()
  rmSync(home, { recursive: true, force: true })
}
process.exit(code)
