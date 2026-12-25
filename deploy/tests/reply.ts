/**
 * Checks for server-side replies, quoted context, room routing, unread marks (`look`), and `older` with `since`:
 * - pure `src/reply.ts` helpers (`snippet`, `exact`, `lookKey`) with no server/React imports, `isStateLine` from `src/status.ts`, and `prompts.GOD` length guard
 * - real server over `/live` and `POST /api/say` with owner (2 sockets) and 2 guests (guest1 with 2 sockets):
 *   - server builds `re` snapshot ignoring spoofed client fields; supports messages, quests, and state lines
 *   - cross-scope refusals in both directions (chat <-> room, workspace <-> workspace, room <-> room),
 *     identical error for missing and out-of-scope, final refusal (no `again`), resend still confirmed
 *   - room routing with two Gods (quest God + @mentions, God message reply with no @, archived God fallback, person talk)
 *   - guest sees `re` only in own rooms and `looked` only for themself
 *   - `look` syncs across two sockets of the same user, never goes back, clamps future times,
 *     ignores archived chats, survives archiving/unarchiving and sign-in (`keep`), drops deleted chat keys,
 *     creates missing user doc
 *   - `older` with `since` reaches `REACH_BEFORE` before first `at > since` up to `before`, caps at newest `REACH_MAX`,
 *     excludes room messages from workspace chat, enforces guest rules
 * - `god.ts` (`formatNotes`, `apply`) for quoted blocks, quest steer fallback, answer quest link, and quest words/media
 */
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { exact, lookKey, snippet } from "../../src/reply.ts"
import { isStateLine } from "../../src/status.ts"
import type { Message, Project, Quest } from "../../src/types.ts"
import { freePort } from "../side.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

// --- 1. Pure src/reply.ts checks ---

const replySrc = readFileSync(`${import.meta.dir}/../../src/reply.ts`, "utf8")
need(!/from\s+["']react["']|from\s+["']\.\/(store|auth|rooms|god|main|quests|media)\.ts["']/.test(replySrc),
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
need(lookKey({ project: "p1" }) === "w:p1" && lookKey({ room: "r1" }) === "r:r1", "lookKey mismatch")

// --- 2. Real server over /live and /api/say ---

const home = mkdtempSync("/tmp/ichor-reply-"), port = freePort(), url = `http://127.0.0.1:${port}`

let oauthUser = { sub: "guest-1", email: "guest1@example.com", name: "Guest One" }
let asked = new URLSearchParams()
const fakeOAuth = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(r): Promise<Response> {
    const path = new URL(r.url).pathname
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
    TS_URL: terrascale, TS_OAUTH: JSON.stringify({ client_id: "ichor", client_secret: "secret" }),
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

  // Create two workspaces (Alpha, Beta) and two rooms (Hall with both Gods, SideRoom).
  owner1.order("project", { url: "https://example.invalid/alpha.git", name: "Alpha" })
  const alpha = await owner1.until("Alpha created", m => m.kind === "project" && m.doc?.name === "Alpha" && m.doc)
  owner1.order("project", { url: "https://example.invalid/beta.git", name: "Beta" })
  const beta = await owner1.until("Beta created", m => m.kind === "project" && m.doc?.name === "Beta" && m.doc)

  owner1.order("room", { name: "Hall", gods: [alpha.id, beta.id] })
  const hall = await owner1.until("Hall created", m => m.kind === "room" && m.doc?.name === "Hall" && m.doc)
  owner1.order("room", { name: "Side", gods: [alpha.id] })
  const side = await owner1.until("Side created", m => m.kind === "room" && m.doc?.name === "Side" && m.doc)

  // Invite and sign in two guests into Hall.
  owner1.order("room.invite", { id: hall.id })
  const inv = await owner1.until("Hall invite", m => m.invite?.room === hall.id && m.invite)
  const guest1Cookie = await oauthSignIn(new URL(inv.url).pathname, { sub: "guest-1", email: "g1@example.com", name: "Guest One" })
  const guest2Cookie = await oauthSignIn(new URL(inv.url).pathname, { sub: "guest-2", email: "g2@example.com", name: "Guest Two" })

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

  // Seed quests, a God message in Hall (from Beta), a state line in Alpha and Hall, and a Side room message, then restart.
  owner1.close(); owner2.close(); g1a.close(); g1b.close(); g2.close()
  app.kill()
  await app.exited

  const db = new Database(`${home}/ichor.db`)
  const now = Date.now()
  const putDoc = (kind: string, doc: { id: string }) =>
    db.run("INSERT OR REPLACE INTO docs VALUES (?, ?, ?)", [kind, doc.id, JSON.stringify(doc)])

  const qAlphaOwner: Quest = { id: "q-alpha-owner", n: 1, project: alpha.id, title: "Owner private quest", goal: "Private goal", state: "working", round: 1, at: now - 5000 }
  const qAlphaHall: Quest = { id: "q-alpha-hall", n: 2, project: alpha.id, room: hall.id, title: "Hall Alpha quest", goal: "Hall goal", state: "working", round: 1, at: now - 4000 }
  const stateLineAlpha: Message = { id: `stuck-${qAlphaOwner.id}-1-1-aaa`, project: alpha.id, from: "god", quest: qAlphaOwner.id, text: "Quest 1 is stuck.", at: now - 3500 }
  const betaGodHallMsg: Message = { id: "reply-hall-beta-1", project: beta.id, room: hall.id, from: "god", text: "Beta God speaks in Hall.", at: now - 3000 }
  const alphaStateHall: Message = { id: `asking-${qAlphaHall.id}-1-1-bbb`, project: alpha.id, room: hall.id, from: "god", quest: qAlphaHall.id, text: "Plan for Hall quest is ready.", at: now - 2500 }
  const sideMsg: Message = { id: "200000000000000000000001", project: alpha.id, room: side.id, from: "you", by: "owner", text: "Message in Side room.", at: now - 2000 }

  putDoc("quest", qAlphaOwner)
  putDoc("quest", qAlphaHall)
  putDoc("message", stateLineAlpha)
  putDoc("message", betaGodHallMsg)
  putDoc("message", alphaStateHall)
  putDoc("message", sideMsg)

  // Also seed stale looked key on owner to test cleanup on write.
  const ownerRow = db.query<{ json: string }, [string]>("SELECT json FROM docs WHERE kind = 'user' AND id = ?").get("owner")!
  const ownerUser = JSON.parse(ownerRow.json)
  ownerUser.looked = { "w:deleted-workspace": now - 10_000, "r:deleted-room": now - 9_000 }
  putDoc("user", ownerUser)
  db.close()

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
    ["ws-from-room", o1, { id: "400000000000000000000003", project: alpha.id, text: "x", re: { message: betaGodHallMsg.id } }],
    ["room-from-owner-chat", o1, { id: "400000000000000000000004", room: hall.id, text: "x", re: { message: alphaMsgId } }],
    ["room-from-owner-quest", o1, { id: "400000000000000000000005", room: hall.id, text: "x", re: { quest: qAlphaOwner.id } }],
    ["room-from-other-room", o1, { id: "400000000000000000000006", room: hall.id, text: "x", re: { message: sideMsg.id } }],
    ["guest-from-owner-chat", u1a, { id: "400000000000000000000007", room: hall.id, text: "x", re: { message: alphaMsgId } }],
    ["guest-missing", u1a, { id: "400000000000000000000008", room: hall.id, text: "x", re: { message: "does-not-exist" } }],
    ["guest-both-fields", u1a, { id: "400000000000000000000009", room: hall.id, text: "x", re: { message: betaGodHallMsg.id, quest: qAlphaHall.id } }],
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

  // Room routing with two Gods (Alpha & Beta):
  // 1) Guest replies to Beta God's message without @mention -> ONLY Beta gets an open note!
  const hallReBetaId = "500000000000000000000001"
  u1a.order("say", { id: hallReBetaId, room: hall.id, text: "Can you clarify that?", re: { message: betaGodHallMsg.id } })
  const hallReBeta = await u1a.until("guest reply to Beta God", m => m.kind === "message" && m.doc?.id === hallReBetaId && m.doc)
  need(hallReBeta.project === beta.id && hallReBeta.note === "open" && hallReBeta.re?.message === betaGodHallMsg.id,
    `Reply to Beta God should route to Beta: ${JSON.stringify(hallReBeta)}`)
  await Bun.sleep(40)
  const extraAlphaForBeta = o1.told.filter(m => m.kind === "message" && m.doc?.room === hall.id && m.doc?.text === "Can you clarify that?")
  need(extraAlphaForBeta.length === 1 && extraAlphaForBeta[0]!.doc.project === beta.id,
    `Reply to Beta God with no @ must not go to Alpha, got ${extraAlphaForBeta.length} messages`)

  // 2) Guest replies to Alpha's quest state line AND mentions @Beta -> BOTH Alpha and Beta hear it with same `re`!
  const hallReQuestBothId = "500000000000000000000002"
  u1a.order("say", { id: hallReQuestBothId, room: hall.id, text: "@Beta check this quest too", re: { message: alphaStateHall.id } })
  await o1.until("Both Gods receive quest reply", (_, all) =>
    all.filter(m => m.kind === "message" && m.doc?.room === hall.id && m.doc?.text === "@Beta check this quest too").length === 2)
  const bothCopies = o1.told.filter(m => m.kind === "message" && m.doc?.room === hall.id && m.doc?.text === "@Beta check this quest too").map(m => m.doc as Message)
  const alphaCopy = bothCopies.find(m => m.project === alpha.id)
  const betaCopy = bothCopies.find(m => m.project === beta.id)
  need(alphaCopy && betaCopy, "Both Alpha and Beta must get copies.")
  need(alphaCopy.note === "open" && betaCopy.note === "open", "Both copies must be open notes.")
  need(alphaCopy.re?.quest === qAlphaHall.id && betaCopy.re?.quest === qAlphaHall.id && alphaCopy.re?.message === alphaStateHall.id && betaCopy.re?.message === alphaStateHall.id,
    `Derived copy must carry the same re: alpha=${JSON.stringify(alphaCopy.re)} beta=${JSON.stringify(betaCopy.re)}`)

  // 3) Guest replies to a person's message with nobody named in 2-God room -> talk among people (no open note), keeps `re`.
  const personReplyId = "500000000000000000000003"
  u2.order("say", { id: personReplyId, room: hall.id, text: "I agree with you.", re: { message: hallReBetaId } })
  const personReply = await u1a.until("guest1 sees guest2 reply", m => m.kind === "message" && m.doc?.id === personReplyId && m.doc)
  need(!personReply.note && personReply.re?.message === hallReBetaId && personReply.re?.from === "you",
    `Person-to-person reply in 2-God room should not wake Gods: ${JSON.stringify(personReply)}`)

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
  u1a.order("look", { room: hall.id, at: gt1 })
  const u1bLook = await u1b.until("guest1 socket 2 gets looked", m => m.kind === "user" && m.doc?.id === "guest-1" && m.doc?.looked?.[`r:${hall.id}`] === gt1 && m.doc)
  need(u1bLook.looked[`r:${hall.id}`] === gt1, "guest1 socket 2 looked mismatch")
  await Bun.sleep(60)
  const g2SawG1Looked = u2.told.some(m => m.kind === "user" && m.doc?.id === "guest-1" && m.doc?.looked !== undefined)
  need(!g2SawG1Looked, "Guest 2 must never see Guest 1's looked marks!")

  // Guest refused look on workspace or non-member room.
  u1a.order("look", { project: alpha.id, at: Date.now() })
  await u1a.until("guest refused workspace look", m => m.wrong === "There is no such workspace.")
  u1a.order("look", { room: side.id, at: Date.now() })
  await u1a.until("guest refused non-member room look", m => m.wrong === "There is no such room.")

  // Archiving and bringing back workspace & room never change looked; look on archived chat does nothing.
  o1.order("project", { id: alpha.id, archived: true })
  await o1.until("Alpha archived", m => m.kind === "project" && m.doc?.id === alpha.id && !!m.doc?.archived)
  const beforeArchLook = o2.told.filter(m => m.kind === "user" && m.doc?.id === "owner").length
  o1.order("look", { project: alpha.id, at: Date.now() })
  await Bun.sleep(60)
  need(o2.told.filter(m => m.kind === "user" && m.doc?.id === "owner").length === beforeArchLook, "look on archived workspace must do nothing.")
  o1.order("project", { id: alpha.id, archived: false })
  await o1.until("Alpha unarchived", m => m.kind === "project" && m.doc?.id === alpha.id && !m.doc?.archived)

  // Archived Beta God fallback in Hall: archive Beta, then guest replies to Beta's old message without @ -> Alpha is sole active God so Alpha hears it.
  o1.order("project", { id: beta.id, archived: true })
  await o1.until("Beta archived", m => m.kind === "project" && m.doc?.id === beta.id && !!m.doc?.archived)
  const afterArchReplyId = "500000000000000000000004"
  u1a.order("say", { id: afterArchReplyId, room: hall.id, text: "Following up after archive", re: { message: betaGodHallMsg.id } })
  const afterArchReply = await u1a.until("reply after Beta archived", m => m.kind === "message" && m.doc?.id === afterArchReplyId && m.doc)
  need(afterArchReply.project === alpha.id && afterArchReply.note === "open", `Expected fallback to sole active God Alpha, got ${JSON.stringify(afterArchReply)}`)
  o1.order("project", { id: beta.id, archived: false })
  await o1.until("Beta unarchived", m => m.kind === "project" && m.doc?.id === beta.id && !m.doc?.archived)

  // Archive and bring back Hall -> guest's mark stays intact!
  o1.order("room", { id: hall.id, archived: true })
  await o1.until("Hall archived", m => m.kind === "room" && m.doc?.id === hall.id && !!m.doc?.archived)
  o1.order("look", { room: hall.id, at: Date.now() })
  await Bun.sleep(40)
  o1.order("room", { id: hall.id, archived: false })
  await o1.until("Hall unarchived", m => m.kind === "room" && m.doc?.id === hall.id && !m.doc?.archived)

  // Sign-in survival (`keep()` in src/auth.ts): re-sign-in owner and guest-1, then verify `hello.me.looked` preserved!
  const ownerCookie2 = cookieOf(await stay(`/open/${key}`), "ichor")
  const ownerAfterLogin = live(ownerCookie2)
  const ownerHello = await ownerAfterLogin.until("owner hello after re-login", m => m.hello && m)
  need(ownerHello.me?.looked?.[`w:${alpha.id}`] === clampedVal, `Owner looked did not survive sign-in: ${JSON.stringify(ownerHello.me)}`)
  ownerAfterLogin.close()

  const guest1Cookie2 = await oauthSignIn("/auth/login", { sub: "guest-1", email: "g1@example.com", name: "Guest One Renamed" })
  const g1AfterLogin = live(guest1Cookie2)
  const g1Hello = await g1AfterLogin.until("guest1 hello after re-login", m => m.hello && m)
  need(g1Hello.me?.looked?.[`r:${hall.id}`] === gt1, `Guest looked did not survive sign-in: ${JSON.stringify(g1Hello.me)}`)
  g1AfterLogin.close()

  // Missing user doc created on `look` (remove user row, restart, send look).
  o1.close(); o2.close(); u1a.close(); u1b.close(); u2.close()
  app.kill()
  await app.exited

  const db2 = new Database(`${home}/ichor.db`)
  db2.run("DELETE FROM docs WHERE kind = 'user' AND id = 'owner'")
  // Seed 5,400 workspace messages in Beta + 5 room messages with project=beta.id to test `older` with `since`!
  const baseAt = now - 60_000_000
  const ins = db2.query("INSERT OR REPLACE INTO docs VALUES ('message', ?, ?)")
  const tx = db2.transaction(() => {
    for (let i = 0; i < 5_400; i++) {
      const m: Message = { id: `ms-${String(i).padStart(4, "0")}`, project: beta.id, from: "you", by: "owner", text: `Msg ${i}`, at: baseAt + i * 1000 }
      ins.run(m.id, JSON.stringify(m))
    }
    for (let i = 0; i < 5; i++) {
      const m: Message = { id: `mr-${i}`, project: beta.id, room: hall.id, from: "you", by: "guest-1", text: `Room msg ${i}`, at: baseAt + (100 + i) * 1000 }
      ins.run(m.id, JSON.stringify(m))
    }
  })
  tx()
  db2.close()

  app = spawnApp()
  await waitReady()

  const o3 = live(ownerCookie2)
  await o3.until("o3 hello", m => m.docs)
  const createdAt = Date.now() - 2_000
  o3.order("look", { project: beta.id, at: createdAt })
  const createdUser = await o3.until("missing user created by look", m => m.kind === "user" && m.doc?.id === "owner" && m.doc?.looked?.[`w:${beta.id}`] === createdAt && m.doc)
  need(createdUser.looked[`w:${beta.id}`] === createdAt, "Missing user doc not created on look.")

  // `older` with `since`: contiguous from REACH_BEFORE (20) before first at > since up to before, excluding room messages.
  // First unread is ms-4900 (at = baseAt + 4900*1000), before = baseAt + 5100*1000 (ms-5100).
  o3.order("older", { project: beta.id, before: baseAt + 5100 * 1000, since: baseAt + 4899 * 1000 })
  const sinceSmall = await o3.until("older(since) small", m => Array.isArray(m.older) && m.older)
  need(sinceSmall.length === 221, `Expected 221 messages (ms-4880..ms-5100), got ${sinceSmall.length}`)
  need(sinceSmall[0].id === "ms-4880" && sinceSmall.at(-1).id === "ms-5100", `Unexpected bounds: ${sinceSmall[0]?.id}..${sinceSmall.at(-1)?.id}`)
  need(sinceSmall.every((m: Message) => !m.room), "Workspace older(since) must exclude room messages.")

  // `older` with `since` > REACH_MAX (5,000): returns newest 5,000 up to `before` (no gap to before)!
  o3.told.length = 0
  o3.order("older", { project: beta.id, before: baseAt + 5300 * 1000, since: baseAt + 50 * 1000 })
  const sinceCapped = await o3.until("older(since) capped", m => Array.isArray(m.older) && m.older)
  need(sinceCapped.length === 5_000, `Expected 5,000 capped messages, got ${sinceCapped.length}`)
  need(sinceCapped[0].id === "ms-0301" && sinceCapped.at(-1).id === "ms-5300",
    `Capped older(since) must return newest 5,000 up to before (ms-0301..ms-5300), got ${sinceCapped[0]?.id}..${sinceCapped.at(-1)?.id}`)

  // Guest `older` with `since` in own room works and filters through guest().
  const g1Check = live(guest1Cookie2)
  await g1Check.until("g1Check hello", m => m.docs)
  g1Check.order("older", { room: hall.id, before: baseAt + 104 * 1000, since: baseAt + 101 * 1000 })
  const guestSince = await g1Check.until("guest older(since)", m => Array.isArray(m.older) && m.older)
  need(guestSince.some((m: Message) => m.id === "mr-2") && guestSince.every((m: Message) => m.room === hall.id),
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
    const roomsMod = await import("../../src/rooms.ts")

    const p: Project = store.save("project", {
      id: "p-unit", name: "UnitApp", url: "https://example.invalid/u.git", branch: "main",
      rule: "any", servers: [], push: "ask",
      models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
    })
    store.save("user", { id: "u-alice", name: "Alice", email: "a@example.com", role: "owner", at: now })
    const origMedia = store.save("media", { id: "med-orig", name: "banner.png", type: "image/png", size: 42, by: "u-alice", at: now - 10_000, project: p.id })
    const origMsg = store.save("message", { id: "m-orig-1", project: p.id, from: "you", by: "u-alice", text: "First line\nSecond line of original", media: [origMedia.id], at: now - 10_000 })
    const reMsg = roomsMod.resolveReply({ message: origMsg.id }, { project: p.id })!
    const noteMsg = god.wish(p, { id: "a00000000000000000000001", text: "Make this one bigger", by: "u-alice", re: reMsg })

    const formatted = god.formatNotes(p, undefined, [noteMsg])[0]!
    need(formatted.includes("quoted, not a new wish"), `Missing quoted marker:\n${formatted}`)
    need(formatted.includes("Alice") && formatted.includes("UTC"), `Missing who/when:\n${formatted}`)
    need(formatted.includes("    > First line\n    > Second line of original"), `Missing indented exact text:\n${formatted}`)
    need(formatted.includes("banner.png"), `Missing quoted file name:\n${formatted}`)

    // Deleted original falls back to stored snippet.
    store.remove("message", origMsg.id)
    const formattedGone = god.formatNotes(p, undefined, [noteMsg])[0]!
    need(formattedGone.includes("First line Second line of original") && formattedGone.includes("1 file"),
      `Fallback to stored snippet failed:\n${formattedGone}`)

    // Restore original and test quest reply: steer without valid quest number -> uses re.quest; answer -> message.quest = re.quest, became.quest undefined.
    store.save("message", origMsg)
    const qUnit = store.save("quest", {
      id: "q-unit-1", n: 4, project: p.id, title: "Fix header", goal: "Fix the header layout",
      media: [origMedia.id], state: "working", round: 1, at: now - 5_000,
    })
    const reQ = roomsMod.resolveReply({ quest: qUnit.id }, { project: p.id })!
    const steerNote = god.wish(p, { id: "a00000000000000000000002", text: "Make the logo larger too", by: "u-alice", re: reQ })
    const qFormatted = god.formatNotes(p, undefined, [steerNote])[0]!
    need(qFormatted.includes('quest 4 "Fix header"') && qFormatted.includes("Steer that quest or answer"), `Quest note format wrong:\n${qFormatted}`)

    const fakeRun = { server: "alpha", thread: "t1", link: "t3://1", model: "m", started: now }
    const left1 = god.apply(p, undefined, [steerNote], {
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
    const left2 = god.apply(p, undefined, [ansNote], {
      reply: "Builders are on it.", asks: false,
      notes: [{ id: ansNote.id.slice(-6), became: "answer" }],
      steer: [], quests: [],
    }, fakeRun)
    need(left2.length === 0, "Answer note should close.")
    const closedAns = store.get("message", ansNote.id)!
    need(closedAns.became?.kind === "answer" && closedAns.became.quest === undefined && closedAns.quest === qUnit.id,
      `Answer note must keep message.quest = re.quest and leave became.quest undefined: ${JSON.stringify(closedAns)}`)

    // Note creating a new quest from a message reply carries exact words + bracketed quote + original media.
    const left3 = god.apply(p, undefined, [noteMsg], {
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

    // Room quest privacy: a room quest without a plan steered from the owner's own chat, and the follow-up of a delivered room quest,
    // must never leak owner's own-chat words (or private media count) into a room God's prompt or into questWords().
    store.save("user", { id: "u-guest", name: "Nora", email: "n@example.com", role: "guest", at: now })
    const roomUnit = store.save("room", { id: "r-unit", name: "Unit Hall", owner: "u-alice", members: ["u-alice", "u-guest"], gods: [p.id], at: now })
    const privMedia = store.save("media", { id: "med-priv", name: "secret-spec.png", type: "image/png", size: 12, by: "u-alice", at: now, project: p.id })

    // (a) Room quest without a plan or built, steered from the owner's own chat.
    const nextQuestN = () => 1 + Math.max(0, ...store.all("quest").map(q => q.n))
    const nNoPlan = nextQuestN()
    const qRoomNoPlan = store.save("quest", {
      id: "q-room-noplan", n: nNoPlan, project: p.id, room: roomUnit.id, title: "Room search bar",
      goal: "PRIVATE_ROOM_GOAL_TEXT", state: "planning", round: 1, at: now - 4_000,
    })
    const ownerSteerRoomQ = god.wish(p, {
      id: "a00000000000000000000004", text: `For quest ${nNoPlan}: PRIVATE_OWN_CHAT_STEER_SECRET`, by: "u-alice", media: [privMedia.id],
    })
    const leftSteerRoom = god.apply(p, undefined, [ownerSteerRoomQ], {
      reply: `Steered quest ${nNoPlan}.`, asks: false,
      notes: [{ id: ownerSteerRoomQ.id.slice(-6), became: "steer", quest: nNoPlan }],
      steer: [{ quest: nNoPlan, do: "add", text: "" }], quests: [],
    }, fakeRun)
    need(leftSteerRoom.length === 0, "Owner steer of room quest should close.")
    const qRoomSteered = store.get("quest", qRoomNoPlan.id)!
    need(qRoomSteered.words?.some(w => w.includes("PRIVATE_OWN_CHAT_STEER_SECRET")),
      `Expected own-chat steer in quest.words: ${JSON.stringify(qRoomSteered.words)}`)

    const reRoomNoPlan = roomsMod.resolveReply({ quest: qRoomNoPlan.id }, { room: roomUnit.id })!
    need(reRoomNoPlan.files === undefined, `Room quest reply must not count owner private media: ${JSON.stringify(reRoomNoPlan)}`)
    const guestReplyNoPlan = god.wish(p, { id: "a00000000000000000000005", room: roomUnit.id, text: "Any update on search?", by: "u-guest", re: reRoomNoPlan })
    const formattedNoPlan = god.formatNotes(p, roomUnit.id, [guestReplyNoPlan])[0]!
    need(formattedNoPlan.includes(`quest ${nNoPlan} "Room search bar"`) && formattedNoPlan.includes("    > Room search bar"),
      `Room quest quote must include title:\n${formattedNoPlan}`)
    need(!formattedNoPlan.includes("PRIVATE_OWN_CHAT_STEER_SECRET") && !formattedNoPlan.includes("PRIVATE_ROOM_GOAL_TEXT"),
      `Room God prompt leaked private own-chat words or goal:\n${formattedNoPlan}`)
    need(!formattedNoPlan.includes("secret-spec.png"), `Room God prompt leaked private media name:\n${formattedNoPlan}`)

    // Applying the guest's reply as a new quest in the room must also not copy private words via questWords().
    const leftGuestNoPlan = god.apply(p, roomUnit.id, [guestReplyNoPlan], {
      reply: "Opened a note for you.", asks: false,
      notes: [{ id: guestReplyNoPlan.id.slice(-6), became: "quest" }],
      quests: [{ title: "Guest room follow-up", goal: "Handle guest question", notes: [guestReplyNoPlan.id.slice(-6)] }],
      steer: [],
    }, fakeRun)
    need(leftGuestNoPlan.length === 0, "Guest reply quest should close.")
    const guestMadeQ = store.all("quest").find(q => q.title === "Guest room follow-up")!
    need(guestMadeQ && !guestMadeQ.words?.some(w => w.includes("PRIVATE_OWN_CHAT_STEER_SECRET") || w.includes("PRIVATE_ROOM_GOAL_TEXT")),
      `questWords() leaked private own-chat words into room quest: ${JSON.stringify(guestMadeQ?.words)}`)

    // (b) Follow-up of a delivered room quest created by add() from the owner's own chat.
    const nDelivered = nextQuestN()
    const qRoomDelivered = store.save("quest", {
      id: "q-room-done", n: nDelivered, project: p.id, room: roomUnit.id, title: "Room footer links",
      goal: "Add footer links", built: "Added footer links for guests.", state: "delivered", round: 1, at: now - 3_000,
    })
    const ownerFollowRoomQ = god.wish(p, {
      id: "a00000000000000000000006", text: `For quest ${nDelivered}: PRIVATE_DELIVERED_FOLLOWUP_SECRET`, by: "u-alice",
    })
    const leftFollow = god.apply(p, undefined, [ownerFollowRoomQ], {
      reply: `Started a follow-up to quest ${nDelivered}.`, asks: false,
      notes: [{ id: ownerFollowRoomQ.id.slice(-6), became: "steer", quest: nDelivered }],
      steer: [{ quest: nDelivered, do: "add", text: "" }], quests: [],
    }, fakeRun)
    need(leftFollow.length === 0, "Owner follow-up steer of delivered room quest should close.")
    const qFollowUp = store.all("quest").find(q => q.id !== qRoomDelivered.id && q.room === roomUnit.id && q.title === "Room footer links")!
    need(qFollowUp && qFollowUp.words?.some(w => w.includes("PRIVATE_DELIVERED_FOLLOWUP_SECRET")),
      `Expected follow-up room quest with owner words: ${JSON.stringify(qFollowUp)}`)

    const reFollowUp = roomsMod.resolveReply({ quest: qFollowUp.id }, { room: roomUnit.id })!
    const guestReplyFollow = god.wish(p, { id: "a00000000000000000000007", room: roomUnit.id, text: "Can we include Help link?", by: "u-guest", re: reFollowUp })
    const formattedFollow = god.formatNotes(p, roomUnit.id, [guestReplyFollow])[0]!
    need(formattedFollow.includes("    > Room footer links"), `Follow-up room quest quote must include title:\n${formattedFollow}`)
    need(!formattedFollow.includes("PRIVATE_DELIVERED_FOLLOWUP_SECRET"),
      `Room God prompt leaked follow-up own-chat words:\n${formattedFollow}`)

    const leftGuestFollow = god.apply(p, roomUnit.id, [guestReplyFollow], {
      reply: "Added your request.", asks: false,
      notes: [{ id: guestReplyFollow.id.slice(-6), became: "steer", quest: qFollowUp.n }],
      steer: [{ quest: qFollowUp.n, do: "add", text: "" }], quests: [],
    }, fakeRun)
    need(leftGuestFollow.length === 0, "Guest reply steer on follow-up quest should close.")
    const updatedFollow = store.get("quest", qFollowUp.id)!
    const guestWord = updatedFollow.words?.find(w => w.includes("Can we include Help link?"))
    need(guestWord && !guestWord.includes("PRIVATE_DELIVERED_FOLLOWUP_SECRET"),
      `questWords() leaked follow-up own-chat words on steer: ${JSON.stringify(guestWord)}`)

    // (c) Room quest with plan.summary or built still quotes title + built/plan.summary, and never words.
    const qRoomPlan = store.save("quest", {
      id: "q-room-plan", n: nextQuestN(), project: p.id, room: roomUnit.id, title: "Room dark mode",
      goal: "PRIVATE_GOAL_PLAN", words: ["PRIVATE_WORDS_PLAN"],
      plan: { summary: "Add a dark theme toggle.", tests: [], risks: [], assumed: [] },
      state: "asking", round: 1, at: now - 2_000,
    })
    const guestReplyPlan = god.wish(p, {
      id: "a00000000000000000000008", room: roomUnit.id, text: "Looks good!", by: "u-guest",
      re: roomsMod.resolveReply({ quest: qRoomPlan.id }, { room: roomUnit.id })!,
    })
    const formattedPlan = god.formatNotes(p, roomUnit.id, [guestReplyPlan])[0]!
    need(formattedPlan.includes("    > Room dark mode\n    > Add a dark theme toggle."),
      `Room quest with plan.summary must quote title and summary:\n${formattedPlan}`)
    need(!formattedPlan.includes("PRIVATE_WORDS_PLAN") && !formattedPlan.includes("PRIVATE_GOAL_PLAN"),
      `Room quest with plan.summary leaked private text:\n${formattedPlan}`)

    const guestReplyBuilt = god.wish(p, {
      id: "a00000000000000000000009", room: roomUnit.id, text: "Nice work!", by: "u-guest",
      re: roomsMod.resolveReply({ quest: qRoomDelivered.id }, { room: roomUnit.id })!,
    })
    const formattedBuilt = god.formatNotes(p, roomUnit.id, [guestReplyBuilt])[0]!
    need(formattedBuilt.includes("    > Room footer links\n    > Added footer links for guests."),
      `Delivered room quest must quote title and built:\n${formattedBuilt}`)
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
  rmSync(home, { recursive: true, force: true })
}
process.exit(code)
