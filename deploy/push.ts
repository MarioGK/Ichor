/** Tests Web Push end-to-end: VAPID, aes128gcm encryption, endpoint allowlist, all five kinds, guest limits,
 *  visibility ("looking"), quiet hours, replacement, 410 removal, retries, sign-out, restart and zero secret leaks. */
import { createDecipheriv, createHash, createHmac } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { Database } from "bun:sqlite"
import { freePort } from "./side.ts"

const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }

// --- Independent RFC 8291 & 8188 decryptor using node:crypto (to cross-check WebCrypto in src/webpush.ts) ---

const hmac = (key: Uint8Array, msg: Uint8Array) => new Uint8Array(createHmac("sha256", key).update(msg).digest())
function hkdfExpand(prk: Uint8Array, info: Uint8Array, len: number) {
  const input = new Uint8Array(info.length + 1)
  input.set(info, 0)
  input[info.length] = 1
  return hmac(prk, input).slice(0, len)
}

async function makeBrowserKeys() {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))
  const auth = crypto.getRandomValues(new Uint8Array(16))
  return {
    pair,
    pub,
    auth,
    p256dh: Buffer.from(pub).toString("base64url"),
    authB64: Buffer.from(auth).toString("base64url"),
  }
}

async function decryptAes128Gcm(body: Uint8Array, browser: Awaited<ReturnType<typeof makeBrowserKeys>>): Promise<string> {
  need(body.length > 86 + 17, "Encrypted body is too short.")
  const salt = body.slice(0, 16)
  const rs = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(16, false)
  const idlen = body[20]
  need(rs >= 4096 && idlen === 65, "Invalid aes128gcm header.")
  const asPublic = body.slice(21, 86)
  need(asPublic[0] === 4, "Invalid ephemeral P-256 public key.")
  const cipherAndTag = body.slice(86)
  const asKey = await crypto.subtle.importKey("raw", asPublic, { name: "ECDH", namedCurve: "P-256" }, false, [])
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: asKey }, browser.pair.privateKey, 256))
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), browser.pub, asPublic])
  const ikm = hkdfExpand(hmac(browser.auth, ecdh), keyInfo, 32)
  const prk = hmac(salt, ikm)
  const cek = hkdfExpand(prk, Buffer.from("Content-Encoding: aes128gcm\0"), 16)
  const nonce = hkdfExpand(prk, Buffer.from("Content-Encoding: nonce\0"), 12)
  const cipher = cipherAndTag.slice(0, -16), tag = cipherAndTag.slice(-16)
  const dec = createDecipheriv("aes-128-gcm", cek, nonce)
  dec.setAuthTag(tag)
  const padded = Buffer.concat([dec.update(cipher), dec.final()])
  let end = padded.length - 1
  while (end >= 0 && padded[end] === 0) end--
  need(end >= 0 && padded[end] === 2, "Missing RFC 8188 final record delimiter 0x02.")
  return padded.subarray(0, end).toString("utf8")
}

async function verifyVapid(authHeader: string, expectedPub: string, expectedAud: string, expectedSub: string) {
  const m = /^vapid t=([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+), k=([A-Za-z0-9_-]+)$/.exec(authHeader)
  need(m, `Bad Authorization header: ${authHeader}`)
  const [, jwt, key] = m!
  need(key === expectedPub, "VAPID public key mismatch.")
  const [h, p, s] = jwt!.split(".")
  const header = JSON.parse(Buffer.from(h!, "base64url").toString("utf8"))
  const claims = JSON.parse(Buffer.from(p!, "base64url").toString("utf8"))
  need(header.typ === "JWT" && header.alg === "ES256", "Wrong VAPID JWT header.")
  need(claims.aud === expectedAud, `Wrong VAPID aud: ${claims.aud}`)
  need(claims.sub === expectedSub, `Wrong VAPID sub: ${claims.sub}`)
  const now = Math.floor(Date.now() / 1000)
  need(claims.exp > now && claims.exp <= now + 12 * 3600 + 5, `VAPID exp out of range: ${claims.exp - now}s`)
  const rawPub = new Uint8Array(Buffer.from(key!, "base64url"))
  const pubKey = await crypto.subtle.importKey("raw", rawPub, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"])
  const sig = new Uint8Array(Buffer.from(s!, "base64url"))
  const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pubKey, sig, new TextEncoder().encode(`${h}.${p}`))
  need(ok, "VAPID JWT signature did not verify.")
}

// =================================================================================================
// PART 1: Isolated in-process verification (protocol, quiet hours, 5 kinds, guest limits, retries)
// =================================================================================================

const unitHome = mkdtempSync("/tmp/ichor-push-unit-")
const subHome = mkdtempSync("/tmp/ichor-push-sub-")
let code = 0
let app: ReturnType<typeof Bun.spawn> | undefined
let fakePush: ReturnType<typeof Bun.serve> | undefined
let fakeTs: ReturnType<typeof Bun.serve> | undefined

try {
  process.env.ICHOR_HOME = unitHome
  process.env.ICHOR_OWNER = "owner@example.com"
  process.env.ICHOR_ORIGIN = "https://ichor.example.test"

  const pkg = JSON.parse(readFileSync(`${import.meta.dir}/../package.json`, "utf8")) as { dependencies: Record<string, string> }
  need(Object.keys(pkg.dependencies).sort().join(",") === "@terrascale/sdk,pdfjs-dist,react,react-dom", "package.json has a new dependency.")
  need(pkg.dependencies["pdfjs-dist"] === "6.4.299", "pdfjs-dist must be pinned to 6.4.299.")

  const prompts = await import("../src/prompts.ts")
  need(prompts.GOD.length <= 400, `GOD prompt is too long: ${prompts.GOD.length} > 400`)
  need(prompts.GOD.includes('"asks":false'), "GOD prompt misses asks field.")

  const webpush = await import("../src/webpush.ts")
  const auth = await import("../src/auth.ts")
  const store = await import("../src/store.ts")
  const god = await import("../src/god.ts")
  const push = await import("../src/push.ts")
  const status = await import("../src/status.ts")
  const madeUp = await import("./made-up.ts")

  // 1. Endpoint allowlist / denylist
  const allowed = [
    "https://fcm.googleapis.com/fcm/send/abc123",
    "https://updates.push.services.mozilla.com/wpush/v2/abc123",
    "https://web.push.apple.com/Q1234",
    "https://api.push.apple.com/3/device/abc",
    "https://wns2-am3p.notify.windows.com/w/?token=abc",
    "https://jmt17.google.com/fcm/send/abc",
  ]
  for (const ep of allowed) need(webpush.pushHost(ep), `Allowed endpoint refused: ${ep}`)

  const refused = [
    "http://fcm.googleapis.com/fcm/send/abc",
    "http://jmt17.google.com/fcm/send/abc",
    "https://user:pass@fcm.googleapis.com/fcm/send/abc",
    "https://user@fcm.googleapis.com/fcm/send/abc",
    "https://fcm.googleapis.com:8443/fcm/send/abc",
    "https://fcm.googleapis.com:443/fcm/send/abc",
    "https://jmt17.google.com:443/fcm/send/abc",
    `https://fcm.googleapis.com/${"a".repeat(2000)}`,
    "https://127.0.0.1/push",
    "https://localhost/push",
    "https://evil.example.com/push",
    "https://fcm.googleapis.com.evil.com/push",
    "https://sub.fcm.googleapis.com/push",
    "https://jmt17.google.com.evil.com/fcm/send/abc",
    "https://sub.jmt17.google.com/fcm/send/abc",
    "https://google.com/fcm/send/abc",
    "https://www.google.com/fcm/send/abc",
    "https://fcm.google.com/fcm/send/abc",
    "https://a.b.push.apple.com/push",
    "https://push.apple.com/push",
    "https://a.b.notify.windows.com/push",
    "https://notify.windows.com/push",
    "https://bad_host.notify.windows.com/push",
    "https://fcm.googleapis.com./push",
    "https://jmt17.google.com./fcm/send/abc",
    "javascript:alert(1)",
    "",
  ]
  for (const ep of refused) need(!webpush.pushHost(ep), `Refused endpoint was accepted: ${ep}`)

  // 2. VAPID & aes128gcm encryption & send() headers / redirect / refused endpoint
  const vapid = await webpush.makeVapid()
  const browser = await makeBrowserKeys()
  const jwtHttps = await webpush.vapidToken(vapid, allowed[0]!, "https://ichor.example.test/ignored")
  await verifyVapid(`vapid t=${jwtHttps}, k=${vapid.publicKey}`, vapid.publicKey, "https://fcm.googleapis.com", "https://ichor.example.test")
  const jwtHttp = await webpush.vapidToken(vapid, allowed[1]!, "http://127.0.0.1:4100")
  await verifyVapid(`vapid t=${jwtHttp}, k=${vapid.publicKey}`, vapid.publicKey, "https://updates.push.services.mozilla.com", "mailto:ichor@example.com")
  const jwtNeverOwner = await webpush.vapidToken(vapid, allowed[2]!, "mailto:owner@example.com")
  await verifyVapid(`vapid t=${jwtNeverOwner}, k=${vapid.publicKey}`, vapid.publicKey, "https://web.push.apple.com", "mailto:ichor@example.com")

  const secretText = JSON.stringify({ title: "Quest 1 waits for your Go", body: "Deploy the widget", tag: "quest-1", url: "/#w/p1/board/q1", badge: 1 })
  const encrypted = await webpush.encrypt(secretText, browser.p256dh, browser.authB64)
  need(!Buffer.from(encrypted).toString("latin1").includes("Deploy the widget"), "Plaintext leaked in ciphertext.")
  need((await decryptAes128Gcm(encrypted, browser)) === secretText, "aes128gcm round-trip decryption failed.")

  // send() must refuse bad endpoints without calling fetch
  let fetchCalled = false
  let threw = false
  try {
    await webpush.send({ endpoint: "https://127.0.0.1/bad", p256dh: browser.p256dh, auth: browser.authB64 }, "hi", {
      keys: vapid, subject: "https://ichor.example.test", tag: "t", fetch: (async () => { fetchCalled = true; return new Response(null, { status: 201 }) }) as unknown as typeof fetch,
    })
  } catch { threw = true }
  need(threw && !fetchCalled, "send() did not refuse a disallowed endpoint.")

  // send() headers, Topic, TTL, Urgency, redirect: "manual"
  let seenInit: RequestInit | undefined
  const st = await webpush.send({ endpoint: allowed[0]!, p256dh: browser.p256dh, auth: browser.authB64 }, secretText, {
    keys: vapid, subject: "https://ichor.example.test", tag: "quest-very-long-tag-12345678901234567890", urgency: "high",
    fetch: (async (_u: unknown, init?: RequestInit) => { seenInit = init; return new Response(null, { status: 201 }) }) as unknown as typeof fetch,
  })
  need(st === 201 && seenInit?.redirect === "manual", "send() did not send with redirect: manual.")
  const hdrs = new Headers(seenInit!.headers)
  need(hdrs.get("ttl") === "86400" && hdrs.get("urgency") === "high" && hdrs.get("content-encoding") === "aes128gcm", "Missing Web Push headers.")
  const tpc = hdrs.get("topic") ?? ""
  need(tpc.length > 0 && tpc.length <= 32 && /^[A-Za-z0-9_-]+$/.test(tpc), `Invalid Topic header: ${tpc}`)
  await verifyVapid(hdrs.get("authorization") ?? "", vapid.publicKey, "https://fcm.googleapis.com", "https://ichor.example.test")
  const zeroStatus = await webpush.send({ endpoint: allowed[0]!, p256dh: browser.p256dh, auth: browser.authB64 }, "hi", {
    keys: vapid, subject: "https://ichor.example.test", tag: "x",
    fetch: (async () => { throw new Error("offline") }) as unknown as typeof fetch,
  })
  need(zeroStatus === 0, "Network error did not return 0.")

  // 302 redirect is never followed
  let redirectFollowed = false
  const redirectSrv = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(r) {
      if (new URL(r.url).pathname === "/nope") { redirectFollowed = true; return new Response("bad") }
      return new Response(null, { status: 302, headers: { location: new URL("/nope", r.url).href } })
    },
  })
  const prevEmpty = process.env.ICHOR_EMPTY, prevPushUrl = process.env.ICHOR_PUSH_URL
  process.env.ICHOR_EMPTY = "1"
  process.env.ICHOR_PUSH_URL = `http://127.0.0.1:${redirectSrv.port}`
  const redirStatus = await webpush.send({ endpoint: allowed[0]!, p256dh: browser.p256dh, auth: browser.authB64 }, "hi", { keys: vapid, subject: "https://ichor.example.test", tag: "redir" })
  process.env.ICHOR_EMPTY = prevEmpty
  if (prevPushUrl === undefined) delete process.env.ICHOR_PUSH_URL
  else process.env.ICHOR_PUSH_URL = prevPushUrl
  redirectSrv.stop(true)
  need(redirStatus === 302 && !redirectFollowed, `send() followed a redirect or wrong status: ${redirStatus}`)

  // 3. Quiet hours (with Intl, over midnight, time zones)
  const utc23 = Date.UTC(2026, 0, 15, 23, 30, 0) // 23:30 UTC
  const qEndUtc = push.quietUntil(utc23, "UTC", { quiet: true, from: "22:00", to: "07:00" })
  need(qEndUtc === Date.UTC(2026, 0, 16, 7, 0, 0), `Overnight quiet end wrong: ${qEndUtc}`)
  const utc02 = Date.UTC(2026, 0, 16, 2, 15, 0) // 02:15 UTC
  need(push.quietUntil(utc02, "UTC", { quiet: true, from: "22:00", to: "07:00" }) === Date.UTC(2026, 0, 16, 7, 0, 0), "Post-midnight quiet end wrong.")
  need(push.quietUntil(Date.UTC(2026, 0, 16, 7, 0, 0), "UTC", { quiet: true, from: "22:00", to: "07:00" }) === undefined, "Quiet did not end at 07:00.")
  // At 02:00 UTC: America/Sao_Paulo is 23:00 (quiet), Asia/Tokyo is 11:00 (not quiet)
  const utc0200 = Date.UTC(2026, 0, 16, 2, 0, 0)
  need(push.quietUntil(utc0200, "America/Sao_Paulo", { quiet: true, from: "22:00", to: "07:00" }) === Date.UTC(2026, 0, 16, 10, 0, 0), "Sao Paulo quiet hours wrong.")
  need(push.quietUntil(utc0200, "Asia/Tokyo", { quiet: true, from: "22:00", to: "07:00" }) === undefined, "Tokyo should not be quiet at 11:00.")
  // Daytime quiet range 13:00-15:00
  need(push.quietUntil(Date.UTC(2026, 0, 16, 13, 30, 0), "UTC", { quiet: true, from: "13:00", to: "15:00" }) === Date.UTC(2026, 0, 16, 15, 0, 0), "Daytime quiet hours wrong.")
  need(push.quietUntil(Date.UTC(2026, 0, 16, 15, 0, 0), "UTC", { quiet: true, from: "13:00", to: "15:00" }) === undefined, "Daytime quiet did not end at 15:00.")

  // 4. Seed store BEFORE push.start() to prove old quests & messages are never announced
  const oldProject = store.save("project", { id: "p-main", name: "Alpha", url: "https://example.invalid/a.git", branch: "main", rule: "any", servers: [], push: "ask", models: { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" } })
  const otherProject = store.save("project", { id: "p-other", name: "Beta", url: "https://example.invalid/b.git", branch: "main", rule: "any", servers: [], push: "ask", models: { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" } })
  store.save("user", { id: "owner", name: "Owner", email: "owner@example.com", role: "owner", at: Date.now() })
  store.save("user", { id: "owner-ts", name: "Mario", email: "owner@example.com", role: "owner", at: Date.now() })
  store.save("user", { id: "u-ann", name: "Ann", email: "ann@example.com", role: "guest", at: Date.now() })
  store.save("user", { id: "u-annlee", name: "Ann Lee", email: "annlee@example.com", role: "guest", at: Date.now() })
  const room = store.save("room", { id: "r1", name: "Hall", owner: "owner-ts", members: ["owner-ts", "u-ann", "u-annlee"], gods: [oldProject.id], at: Date.now() })
  store.save("quest", { id: "q-old", n: 1, project: oldProject.id, title: "Old quest", goal: "old", state: "asking", round: 1, at: Date.now() - 1000 })
  store.save("message", { id: "m-old", project: oldProject.id, from: "god", text: "Old question?", asks: true, at: Date.now() - 1000 })

  // Sessions in auth.db
  const mkSession = (user: string, email: string, via: string) => {
    const hash = auth.sha(`tok-${user}-${Math.random()}`)
    auth.db.run("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)", [hash, user, email, via, Date.now() + 86_400_000])
    return auth.live(hash)!
  }
  const key = readFileSync(`${unitHome}/key`, "utf8").trim()
  const byKey = `key:${auth.sha(key).slice(0, 16)}`
  const meOwnerKey = mkSession("owner", "", byKey)
  const meOwnerTs = mkSession("owner-ts", "owner@example.com", "ts")
  const meAnn = mkSession("u-ann", "ann@example.com", "ts")
  const meAnnLee = mkSession("u-annlee", "annlee@example.com", "ts")
  need(meOwnerKey.owner && meOwnerTs.owner && !meAnn.owner && !meAnnLee.owner, "Test sessions have wrong roles.")

  await push.start(false) // Keep listener active; drive flushOnce() deterministically in Part 1 without background timer.
  const sent: { endpoint: string; payload: any; tag: string; urgency?: string }[] = []
  let nextStatus = 201
  const mockSend: typeof webpush.send = async (sub, payload, opts) => {
    sent.push({ endpoint: sub.endpoint, payload: JSON.parse(String(payload)), tag: opts.tag, urgency: opts.urgency })
    return nextStatus
  }

  const epOwner1 = "https://fcm.googleapis.com/fcm/send/owner-1"
  const epOwner2 = "https://updates.push.services.mozilla.com/wpush/v2/owner-2"
  const epAnn = "https://web.push.apple.com/ann"
  const epAnnLee = "https://wns2-am3p.notify.windows.com/w/?token=annlee"

  const ownerPrefs = await push.subscribe(meOwnerKey, { endpoint: epOwner1, p256dh: browser.p256dh, auth: browser.authB64, tz: "UTC" })
  need(ownerPrefs.waits && ownerPrefs.stuck && ownerPrefs.delivered && ownerPrefs.asks && ownerPrefs.called && !ownerPrefs.quiet, "Owner defaults wrong.")
  await push.subscribe(meOwnerTs, { endpoint: epOwner2, p256dh: browser.p256dh, auth: browser.authB64, tz: "UTC" })
  const annPrefs = await push.subscribe(meAnn, { endpoint: epAnn, p256dh: browser.p256dh, auth: browser.authB64, tz: "UTC" })
  need(!annPrefs.waits && !annPrefs.stuck && annPrefs.delivered && annPrefs.asks && annPrefs.called && !annPrefs.quiet, "Guest defaults wrong.")
  await push.subscribe(meAnnLee, { endpoint: epAnnLee, p256dh: browser.p256dh, auth: browser.authB64, tz: "UTC" })

  // Nothing from pre-start quests/messages should be queued.
  await push.flushOnce(Date.now() + 10_000, mockSend)
  need(sent.length === 0, `Pre-existing items were announced: ${JSON.stringify(sent)}`)

  // 5. All five kinds + guest limits + badge + replacement + god.apply asks + @name longest match
  // 5a. Workspace quest (owner only, never guest) -> asking, then replaced by push? before 2s!
  const q2 = store.save("quest", { id: "q2", n: 2, project: oldProject.id, title: "Secret engine", goal: "SECRET_GOAL", state: "planning", round: 1, at: Date.now() })
  store.save("quest", { ...q2, state: "asking", plan: { summary: "Plan A", tests: [], risks: [], assumed: [] } })
  const q2Push = store.save("quest", { ...q2, state: "push?", plan: { summary: "Plan A", tests: [], risks: [], assumed: [] } })
  await push.flushOnce(Date.now() + 5_000, mockSend)
  const q2Say = status.say(q2Push, [], { ask: true, live: false })
  need(sent.length === 2 && sent.every(s => s.endpoint === epOwner1 || s.endpoint === epOwner2), "Workspace quest should go only to owner devices, once each after replacement.")
  need(
    sent[0]!.payload.title === "Quest 2: Secret engine"
    && sent[0]!.payload.body === `${q2Say.now} ${q2Say.you}`
    && sent[0]!.payload.tag === "quest-q2"
    && sent[0]!.payload.url === `/#w/${oldProject.id}/board/q2`
    && sent[0]!.payload.badge === 2,
    `Wrong push? payload: ${JSON.stringify(sent[0])}`,
  )
  sent.length = 0

  // 5b. State no longer holds (asking -> working) or choice turned off before send -> dropped!
  const qDrop = store.save("quest", { id: "q-drop", n: 9, project: oldProject.id, title: "Transient", goal: "g", state: "planning", round: 1, at: Date.now() })
  store.save("quest", { ...qDrop, state: "asking" })
  store.save("quest", { ...qDrop, state: "working" })
  await push.flushOnce(Date.now() + 5_000, mockSend)
  need(sent.length === 0, "Quest that moved out of asking before send should be dropped.")

  // Long body capped at 300 chars, and turning off choice before send drops queued notification
  store.save("message", { id: "m-long", project: oldProject.id, from: "god", text: `${"word ".repeat(100)}?`, asks: true, at: Date.now() })
  push.setPrefs(meOwnerTs, epOwner2, { asks: false })
  await push.flushOnce(Date.now() + 5_000, mockSend)
  need(sent.length === 1 && sent[0]!.endpoint === epOwner1 && sent[0]!.payload.body.length <= 300, "Body cap or pre-send pref re-check failed.")
  push.setPrefs(meOwnerTs, epOwner2, { asks: true })
  sent.length = 0

  // 5c. Room quest stuck -> Ann turns on stuck, MUST NOT see `why`, `goal`, cause, plan detail or server, gets badge 0 and /#r/... URL; Owner sees say() sentence and /#w/... URL.
  push.setPrefs(meAnn, epAnn, { stuck: true })
  const q3 = store.save("quest", { id: "q3", n: 3, project: oldProject.id, room: room.id, title: "Room widget", goal: "TOP_SECRET_GOAL", state: "working", round: 1, at: Date.now() })
  const q3Stuck = store.save("quest", {
    ...q3,
    state: "stuck",
    why: "TOP_SECRET_WHY",
    plan: { summary: "TOP_SECRET_PLAN_DETAIL", tests: [], risks: [], assumed: [] },
    events: [{ at: Date.now(), what: "stuck", cause: "plans", server: "gamma", why: "TOP_SECRET_WHY" }],
  })
  await push.flushOnce(Date.now() + 5_000, mockSend)
  const annStuck = sent.find(s => s.endpoint === epAnn)
  const ownerStuck = sent.find(s => s.endpoint === epOwner1)
  const q3OwnerSay = status.say(q3Stuck, [], { ask: true, live: false })
  const q3GuestSay = status.say(q3Stuck, [], { guest: true, ask: true, live: false })
  need(annStuck && ownerStuck && !sent.some(s => s.endpoint === epAnnLee), "Wrong recipients for room stuck quest.")
  need(annStuck!.payload.title === "Quest 3: Room widget" && annStuck!.payload.body === `${q3GuestSay.now} ${q3GuestSay.you}`, `Guest stuck payload wrong: ${JSON.stringify(annStuck)}`)
  need(
    !annStuck!.payload.body.includes("TOP_SECRET_WHY")
    && !annStuck!.payload.body.includes("TOP_SECRET_GOAL")
    && !annStuck!.payload.body.includes("TOP_SECRET_PLAN_DETAIL")
    && !annStuck!.payload.body.includes("gamma")
    && !annStuck!.payload.body.includes("Two plans"),
    `Guest saw private fields or reason: ${JSON.stringify(annStuck)}`,
  )
  need(annStuck!.payload.url === `/#r/${room.id}/board/q3` && annStuck!.payload.badge === 0, "Guest URL or badge wrong.")
  need(
    ownerStuck!.payload.title === "Quest 3: Room widget"
    && ownerStuck!.payload.body === `${q3OwnerSay.now} ${q3OwnerSay.you}`
    && !ownerStuck!.payload.body.includes("TOP_SECRET_WHY")
    && ownerStuck!.payload.url === `/#w/${oldProject.id}/board/q3`
    && ownerStuck!.payload.badge === 3,
    `Owner stuck payload wrong: ${JSON.stringify(ownerStuck)}`,
  )
  sent.length = 0

  // 5c. Room quest delivered -> owner and guests (default on) receive title + what was built (as today)
  store.save("quest", { ...q3, state: "delivered", why: undefined, built: "Built the room widget.", plan: { summary: "Shipped cleanly", tests: [], risks: [], assumed: [] } })
  await push.flushOnce(Date.now() + 5_000, mockSend)
  need(
    sent.length === 4
    && sent.every(s => s.payload.title === "Quest 3: Room widget" && s.payload.body === "Built the room widget." && s.urgency === "normal"),
    `Delivered push wrong: ${JSON.stringify(sent)}`,
  )
  sent.length = 0

  // 5d. God asks via god.apply: explicit asks=true, explicit asks=false, missing asks with ?, and god-to-god never asks
  const run = { server: "s1", thread: "t1", link: "", model: "a/b", started: Date.now() }
  const notePerson = god.wish(oldProject, { text: "Do something", by: "owner-ts" })
  god.apply(oldProject, undefined, [notePerson], { reply: "Which branch should I use", asks: true, notes: [{ id: notePerson.id.slice(-6), became: "answer" }] }, run)
  await push.flushOnce(Date.now() + 5_000, mockSend)
  const askMsg = store.all("message").find(m => m.project === oldProject.id && m.from === "god" && m.text === "Which branch should I use")
  need(askMsg && sent.length === 2 && sent.every(s => s.payload.tag === `chat-${oldProject.id}` && s.payload.url === `/#w/${oldProject.id}/chat/${askMsg.id}`), "Workspace asks push wrong.")
  sent.length = 0

  const noteNoAsk = god.wish(oldProject, { text: "Status?", by: "owner-ts" })
  god.apply(oldProject, undefined, [noteNoAsk], { reply: "Did you know? All done?", asks: false, notes: [{ id: noteNoAsk.id.slice(-6), became: "answer" }] }, { ...run, started: run.started + 1 })
  await push.flushOnce(Date.now() + 5_000, mockSend)
  need(sent.length === 0, "asks: false should not notify even with ?.")

  const noteLegacy = god.wish(oldProject, { text: "Old thread", by: "owner-ts" })
  god.apply(oldProject, undefined, [noteLegacy], { reply: "Line 1.\nShould I proceed?", notes: [{ id: noteLegacy.id.slice(-6), became: "answer" }] }, { ...run, started: run.started + 2 })
  await push.flushOnce(Date.now() + 5_000, mockSend)
  need(sent.length === 2, "Missing asks fallback ending with ? did not notify.")
  sent.length = 0

  const noteFromGod = god.wish(oldProject, { text: "Ping from Beta", by: otherProject.id })
  god.apply(oldProject, undefined, [noteFromGod], { reply: "Are you sure?", asks: true, notes: [{ id: noteFromGod.id.slice(-6), became: "answer" }] }, { ...run, started: run.started + 3 })
  await push.flushOnce(Date.now() + 5_000, mockSend)
  need(sent.length === 0, "Reply to another God must never notify as asks.")

  // 5e. @name calls: longest match (Ann Lee vs Ann), dual owner id (owner + owner-ts), own message ignored, called-before-asks
  store.save("message", { id: "m-call-1", project: oldProject.id, room: room.id, from: "you", by: "u-ann", text: "Hey @Ann Lee and @Mario check this", at: Date.now() })
  await push.flushOnce(Date.now() + 5_000, mockSend)
  // Ann wrote it (own message) AND @Ann Lee must NOT match Ann; Ann Lee + BOTH owner devices (owner & owner-ts) get called!
  need(sent.length === 3 && !sent.some(s => s.endpoint === epAnn), `Call longest-match / dual-owner failed: ${JSON.stringify(sent)}`)
  need(sent.every(s => s.payload.tag === `call-${room.id}` && s.payload.url === `/#r/${room.id}`), "Call tag/url wrong.")
  sent.length = 0

  // Owner writes from owner-ts mentioning @Mario and @Owner -> NEITHER owner device gets notified!
  store.save("message", { id: "m-call-own", project: oldProject.id, room: room.id, from: "you", by: "owner-ts", text: "Note to @Mario and @Owner", at: Date.now() })
  await push.flushOnce(Date.now() + 5_000, mockSend)
  need(sent.length === 0, "Owner was notified of own message across dual user ids.")

  // God message in room with BOTH @Ann AND asks=true: Ann gets ONLY `called` (1 notification), Ann Lee & owners get `asks`.
  store.save("message", { id: "m-both", project: oldProject.id, room: room.id, from: "god", text: "@Ann can you confirm?", asks: true, at: Date.now() })
  await push.flushOnce(Date.now() + 5_000, mockSend)
  const annMsgs = sent.filter(s => s.endpoint === epAnn)
  const annLeeMsgs = sent.filter(s => s.endpoint === epAnnLee)
  need(annMsgs.length === 1 && annMsgs[0]!.payload.tag === `call-${room.id}`, `called must win over asks with 1 push: ${JSON.stringify(annMsgs)}`)
  need(annLeeMsgs.length === 1 && annLeeMsgs[0]!.payload.tag === `chat-${room.id}`, `Unmentioned member should get asks: ${JSON.stringify(annLeeMsgs)}`)
  sent.length = 0

  // Old message (> 10 minutes old) is never announced
  store.save("message", { id: "m-ancient", project: oldProject.id, from: "god", text: "Very old?", asks: true, at: Date.now() - 11 * 60_000 })
  await push.flushOnce(Date.now() + 5_000, mockSend)
  need(sent.length === 0, "Message older than 10 minutes was announced.")

  // 6. Looking (visibility per device): owner1 visible -> suppressed; owner2 hidden -> delivered
  const fakeWs = {}
  push.look(meOwnerKey, epOwner1, true, fakeWs)
  store.save("message", { id: "m-vis", project: oldProject.id, from: "god", text: "Visible test?", asks: true, at: Date.now() })
  await push.flushOnce(Date.now() + 5_000, mockSend)
  need(sent.length === 1 && sent[0]!.endpoint === epOwner2, `Visible device got push or hidden missed it: ${JSON.stringify(sent)}`)
  sent.length = 0
  push.unlook(fakeWs)
  store.save("message", { id: "m-vis2", project: oldProject.id, from: "god", text: "After unlook?", asks: true, at: Date.now() })
  await push.flushOnce(Date.now() + 5_000, mockSend)
  need(sent.length === 2, "Device did not receive push after unlook.")
  sent.length = 0

  // 7. Quiet hours in queue: stays queued during quiet hours, delivers after quiet hours
  push.setPrefs(meOwnerKey, epOwner1, { quiet: true, from: "00:00", to: "23:59" })
  const nowQ = Date.UTC(2026, 5, 1, 12, 0, 0)
  // Put owner1 in quiet hours 10:00-14:00 UTC and schedule a quest at 12:00 UTC
  push.setPrefs(meOwnerKey, epOwner1, { quiet: true, from: "10:00", to: "14:00" })
  const qQuiet = store.save("quest", { id: "q-quiet", n: 4, project: oldProject.id, title: "Night work", goal: "g", state: "planning", round: 1, at: Date.now() })
  store.save("quest", { ...qQuiet, state: "asking" })
  // Force due to nowQ (inside 10:00-14:00) and flush at nowQ -> must stay queued and reschedule to 14:00
  auth.db.run("UPDATE push_queue SET due = ? WHERE device = ? AND tag = ?", [nowQ, auth.sha(epOwner1), "quest-q-quiet"])
  await push.flushOnce(nowQ, mockSend)
  need(!sent.some(s => s.endpoint === epOwner1), "Push sent during quiet hours.")
  const queued = auth.db.query<{ due: number }, [string, string]>("SELECT due FROM push_queue WHERE device = ? AND tag = ?").get(auth.sha(epOwner1), "quest-q-quiet")
  need(queued && queued.due === Date.UTC(2026, 5, 1, 14, 0, 0), `Quiet reschedule wrong: ${queued?.due}`)
  await push.flushOnce(Date.UTC(2026, 5, 1, 14, 0, 0), mockSend)
  need(sent.some(s => s.endpoint === epOwner1 && s.payload.tag === "quest-q-quiet"), "Push did not send after quiet hours ended.")
  push.setPrefs(meOwnerKey, epOwner1, { quiet: false })
  sent.length = 0

  // 8. Retries (6 times with growing pauses on 429, drops on 7th) + 400 immediate drop + 410 removal
  nextStatus = 429
  store.save("message", { id: "m-retry", project: oldProject.id, from: "god", text: "Retry me?", asks: true, at: Date.now() })
  let t = Date.now() + 5_000
  const pauses: number[] = []
  let prevDue = t
  for (let i = 0; i < 6; i++) {
    await push.flushOnce(t, mockSend)
    const row = auth.db.query<{ due: number; tries: number }, [string, string]>("SELECT due, tries FROM push_queue WHERE device = ? AND tag = ?").get(auth.sha(epOwner1), `chat-${oldProject.id}`)
    need(row && row.tries === i + 1, `Expected tries=${i + 1}, got ${JSON.stringify(row)}`)
    pauses.push(row!.due - t)
    prevDue = row!.due
    t = prevDue
  }
  need(pauses[0] === 30_000 && pauses[1] === 60_000 && pauses[5] === 960_000, `Retry pauses did not grow as expected: ${pauses}`)
  await push.flushOnce(t, mockSend) // 7th attempt (tries === 6) -> dropped
  const afterDrop = auth.db.query("SELECT 1 FROM push_queue WHERE device = ? AND tag = ?").get(auth.sha(epOwner1), `chat-${oldProject.id}`)
  need(!afterDrop, "Notification was not dropped after 6 retries.")
  sent.length = 0

  // 400 drops immediately
  nextStatus = 400
  store.save("message", { id: "m-400", project: oldProject.id, from: "god", text: "Bad req?", asks: true, at: Date.now() })
  await push.flushOnce(Date.now() + 5_000, mockSend)
  need(!auth.db.query("SELECT 1 FROM push_queue WHERE device = ? AND tag = ?").get(auth.sha(epOwner1), `chat-${oldProject.id}`), "400 did not drop message.")
  sent.length = 0

  // 410 removes device + queue
  nextStatus = 410
  store.save("message", { id: "m-410", project: oldProject.id, from: "god", text: "Gone?", asks: true, at: Date.now() })
  await push.flushOnce(Date.now() + 5_000, mockSend)
  need(!auth.db.query("SELECT 1 FROM push_devices WHERE id = ?").get(auth.sha(epOwner2)), "410 did not remove device.")
  nextStatus = 201
  sent.length = 0

  // 9. Kicked guest receives nothing even if already queued
  const qKick = store.save("quest", { id: "q-kick", n: 5, project: oldProject.id, room: room.id, title: "Kick test", goal: "g", state: "working", round: 1, at: Date.now() })
  store.save("quest", { ...qKick, state: "delivered" })
  store.save("room", { ...room, members: room.members.filter(m => m !== "u-ann") })
  await push.flushOnce(Date.now() + 5_000, mockSend)
  need(!sent.some(s => s.endpoint === epAnn), "Kicked guest still received queued push.")
  sent.length = 0

  // 10. Max 20 devices per user evicts oldest
  for (let i = 0; i < 22; i++) {
    await push.subscribe(meAnnLee, { endpoint: `https://fcm.googleapis.com/fcm/send/dev-${i}`, p256dh: browser.p256dh, auth: browser.authB64 })
    await Bun.sleep(1)
  }
  const count = auth.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM push_devices WHERE user = ?").get("u-annlee")!.n
  need(count === 20, `Expected max 20 devices, got ${count}`)
  need(!auth.db.query("SELECT 1 FROM push_devices WHERE id = ?").get(auth.sha(epAnnLee)), "Oldest device was not evicted.")

  // 11. Every quest of deploy/made-up.ts that makes a notification carries the exact sentence of say(),
  //     and guest notifications never carry a reason, plan detail or server name.
  store.save("project", madeUp.project)
  const madeUpRoom = store.save("room", {
    id: "r-madeup",
    name: "Lantern Hall",
    owner: "owner-ts",
    members: ["owner-ts", "u-annlee"],
    gods: [madeUp.project.id],
    at: Date.now(),
  })
  for (const t of madeUp.tasks) store.save("task", t)
  for (const q of madeUp.quests) store.save("quest", { ...q, room: madeUpRoom.id })

  const guestStuckBodies = new Set<string>()
  let checkedNotify = 0
  for (const q of madeUp.quests) {
    const qTasks = madeUp.tasks.filter(t => t.quest === q.id)
    const kind =
      q.state === "asking" || q.state === "push?" ? "waits" as const
        : q.state === "stuck" ? "stuck" as const
          : q.state === "delivered" ? "delivered" as const
            : undefined
    if (!kind) {
      need(!push.buildPayload(meOwnerKey, "waits", { ref: "quest", id: q.id, state: q.state }), `Non-notifying quest ${q.id} built a waits payload.`)
      need(!push.buildPayload(meOwnerKey, "stuck", { ref: "quest", id: q.id, state: q.state }), `Non-notifying quest ${q.id} built a stuck payload.`)
      continue
    }
    checkedNotify++
    const ownerBuilt = push.buildPayload(meOwnerKey, kind, { ref: "quest", id: q.id, state: q.state })
    const guestBuilt = push.buildPayload(meAnnLee, kind, { ref: "quest", id: q.id, state: q.state })
    need(ownerBuilt && guestBuilt, `Missing push payload for made-up quest ${q.id}`)
    const ownerExpected = status.say(q, qTasks, {
      ask: madeUp.project.push === "ask",
      live: !!madeUp.project.live,
      title: madeUp.titleOf,
    })
    const guestExpected = status.say(q, [], {
      guest: true,
      ask: madeUp.project.push === "ask",
      live: !!madeUp.project.live,
    })
    const expectedTitle = `Quest ${q.n}: ${q.title}`
    need(ownerBuilt!.payload.title === expectedTitle, `Made-up owner title mismatch for ${q.id}: ${ownerBuilt!.payload.title}`)
    need(guestBuilt!.payload.title === expectedTitle, `Made-up guest title mismatch for ${q.id}: ${guestBuilt!.payload.title}`)
    if (kind === "delivered") {
      need(ownerBuilt!.urgency === "normal" && guestBuilt!.urgency === "normal", `Delivered urgency wrong for ${q.id}`)
      const expectedOwnerBody = (q.built?.trim() ? q.built : ownerExpected.now).replace(/\s+/g, " ").trim().slice(0, 300)
      const expectedGuestBody = (q.built?.trim() ? q.built : guestExpected.now).replace(/\s+/g, " ").trim().slice(0, 300)
      need(ownerBuilt!.payload.body === expectedOwnerBody, `Delivered owner body mismatch for ${q.id}: ${ownerBuilt!.payload.body}`)
      need(guestBuilt!.payload.body === expectedGuestBody, `Delivered guest body mismatch for ${q.id}: ${guestBuilt!.payload.body}`)
    } else {
      need(ownerBuilt!.urgency === "high" && guestBuilt!.urgency === "high", `Urgency wrong for ${q.id}`)
      need(ownerBuilt!.payload.body.includes(ownerExpected.now), `Made-up owner body missing say().now for ${q.id}: ${ownerBuilt!.payload.body}`)
      need(guestBuilt!.payload.body.includes(guestExpected.now), `Made-up guest body missing guest say().now for ${q.id}: ${guestBuilt!.payload.body}`)
      need(ownerBuilt!.payload.body.includes(ownerExpected.you), `Made-up owner body missing say().you for ${q.id}: ${ownerBuilt!.payload.body}`)
      need(guestBuilt!.payload.body.includes(guestExpected.you), `Made-up guest body missing guest say().you for ${q.id}: ${guestBuilt!.payload.body}`)
    }
    need(ownerBuilt!.payload.body.length <= 300 && guestBuilt!.payload.body.length <= 300, `Body length exceeded 300 for ${q.id}`)
    if (q.why && q.why.length >= 16) {
      need(!ownerBuilt!.payload.body.includes(q.why), `Owner notification leaked raw why for ${q.id}`)
      need(!guestBuilt!.payload.body.includes(q.why), `Guest notification leaked raw why for ${q.id}`)
    }
    if (q.plan?.summary) {
      need(!guestBuilt!.payload.body.includes(q.plan.summary), `Guest notification leaked plan detail for ${q.id}`)
    }
    for (const srv of ["north", "south", "west"]) {
      need(!guestBuilt!.payload.body.toLowerCase().includes(srv), `Guest notification leaked server ${srv} for ${q.id}`)
    }
    if (q.state === "stuck") guestStuckBodies.add(guestBuilt!.payload.body)
  }
  need(checkedNotify >= 20, `Expected at least 20 notifying made-up quests, checked ${checkedNotify}`)
  need(guestStuckBodies.size === 1, `Guest stuck notifications must not vary by stuck reason: ${JSON.stringify([...guestStuckBodies])}`)

  // Long title (>120 chars) is not artificially capped, and a delivered quest without `built` falls back to say().now.
  const qLongAsk = store.save("quest", { ...madeUp.byKey.long_title!, id: "q-long-ask", n: 90, state: "asking", room: madeUpRoom.id })
  const builtLong = push.buildPayload(meOwnerKey, "waits", { ref: "quest", id: qLongAsk.id, state: "asking" })
  need(builtLong && builtLong.payload.title === `Quest 90: ${qLongAsk.title}` && builtLong.payload.title.length > 120, `Long title was wrongly capped: ${builtLong?.payload.title}`)
  const qDelivNoBuilt = store.save("quest", { ...madeUp.byKey.delivered!, id: "q-deliv-nobuilt", n: 91, built: undefined, room: madeUpRoom.id })
  const builtNoBuilt = push.buildPayload(meOwnerKey, "delivered", { ref: "quest", id: qDelivNoBuilt.id, state: "delivered" })
  const expectedNoBuilt = status.say(qDelivNoBuilt, [], { ask: madeUp.project.push === "ask", live: !!madeUp.project.live })
  need(builtNoBuilt && builtNoBuilt.payload.body === expectedNoBuilt.now, `Delivered without built should fall back to say().now: ${builtNoBuilt?.payload.body}`)

  push.stop()

  // =================================================================================================
  // PART 2: Real src/main.ts subprocess: HTTP routes, fake push server, restart, 410, sign-out, leaks
  // =================================================================================================

  const received: { path: string; headers: Headers; body: Uint8Array }[] = []
  let pushReplyStatus = 201
  fakePush = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(r) {
      received.push({ path: new URL(r.url).pathname, headers: r.headers, body: new Uint8Array(await r.arrayBuffer()) })
      return new Response(null, { status: pushReplyStatus })
    },
  })

  let asked = new URLSearchParams()
  fakeTs = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(r) {
      const path = new URL(r.url).pathname
      if (path === "/oauth/userinfo") return Response.json({ sub: "owner-ts", email: "owner@example.com", email_verified: true, name: "Owner" })
      const form = new URLSearchParams(await r.text())
      if (path !== "/oauth/token" || createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== asked.get("code_challenge")) return new Response(null, { status: 400 })
      const claims = { iss: `http://127.0.0.1:${fakeTs!.port}`, aud: "ichor", exp: Date.now() / 1000 + 60, sub: "owner-ts", nonce: asked.get("nonce") }
      return Response.json({ access_token: "token", id_token: `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x` })
    },
  })

  const port = freePort()
  const url = `http://127.0.0.1:${port}`
  const spawnApp = () => Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: `${import.meta.dir}/..`, stdout: "ignore", stderr: "inherit",
    env: {
      PATH: process.env.PATH!, HOME: subHome, ICHOR_HOME: subHome, ICHOR_PORT: `${port}`, ICHOR_HOST: "127.0.0.1",
      ICHOR_ORIGIN: url, ICHOR_OWNER: "owner@example.com", ICHOR_EMPTY: "1",
      ICHOR_PUSH_URL: `http://127.0.0.1:${fakePush!.port}`,
      TS_URL: `http://127.0.0.1:${fakeTs!.port}`,
      TS_OAUTH: JSON.stringify({ client_id: "ichor", client_secret: "secret" }),
    },
  })
  const waitUp = async () => {
    for (let i = 0; ; i++) {
      if (await fetch(`${url}/health`).then(r => r.ok, () => false)) break
      need(i < 200 && app!.exitCode === null, "Ichor subprocess did not start.")
      await Bun.sleep(20)
    }
  }
  const waitFor = async <T>(what: string, fn: () => T | undefined | Promise<T | undefined>, ms = 6_000): Promise<T> => {
    for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(25)) { const x = await fn(); if (x !== undefined) return x }
    throw new Error(what)
  }
  const cookieOf = (r: Response, name: string) => r.headers.getSetCookie().find(c => c.startsWith(`${name}=`))?.split(";")[0] ?? ""
  const postPush = (cookie: string, action: string, body: object) => fetch(`${url}/push/${action}`, {
    method: "POST", headers: { cookie, origin: url, "content-type": "application/json" }, body: JSON.stringify(body),
  })

  app = spawnApp()
  await waitUp()

  const subKey = readFileSync(`${subHome}/key`, "utf8").trim()
  const ownerCookie = cookieOf(await fetch(`${url}/open/${subKey}`, { redirect: "manual" }), "ichor")
  need(ownerCookie, "Subprocess owner sign-in failed.")

  // Auth & key check
  need((await fetch(`${url}/push/key`)).status === 401, "/push/key is open without session.")
  const { key: pubKey1 } = await (await fetch(`${url}/push/key`, { headers: { cookie: ownerCookie } })).json() as { key: string }
  need(pubKey1.length > 60, "Missing VAPID public key.")

  // Refused endpoint rejected by HTTP API
  const badSub = await postPush(ownerCookie, "subscribe", { endpoint: "https://127.0.0.1/ssrf", keys: { p256dh: browser.p256dh, auth: browser.authB64 } })
  need(badSub.status === 400, `Expected 400 for bad endpoint, got ${badSub.status}`)

  // Valid subscribe + test push (decrypted & VAPID-verified!)
  const realEp = "https://fcm.googleapis.com/fcm/send/subproc-device-1"
  const okSub = await postPush(ownerCookie, "subscribe", { endpoint: realEp, keys: { p256dh: browser.p256dh, auth: browser.authB64 }, tz: "UTC" })
  need(okSub.ok, "Subscribe failed.")
  const testRes = await postPush(ownerCookie, "test", { endpoint: realEp })
  need(testRes.ok, "Test push request failed.")
  const testHit = await waitFor("Test push did not arrive.", () => received.shift())
  await verifyVapid(testHit.headers.get("authorization") ?? "", pubKey1, "https://fcm.googleapis.com", "mailto:ichor@example.com")
  const testMsg = JSON.parse(await decryptAes128Gcm(testHit.body, browser))
  need(testMsg.test === true && testMsg.tag === "test" && testMsg.url === "/#settings", `Bad test payload: ${JSON.stringify(testMsg)}`)

  // Verify zero leakage in WS hello and /api/state
  const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie: ownerCookie, origin: url } } as never)
  let helloText = ""
  ws.onmessage = e => { if (!helloText) helloText = String(e.data) }
  await waitFor("WS hello did not arrive.", () => helloText || undefined)
  const apiState = await (await fetch(`${url}/api/state`, { headers: { authorization: `Bearer ${subKey}` } })).text()
  const authDbRead = new Database(`${subHome}/auth.db`, { readonly: true })
  const privKey = authDbRead.query<{ private: string }, []>("SELECT private FROM push_keys WHERE id = 'vapid'").get()!.private
  const privD = (JSON.parse(privKey) as { d: string }).d
  authDbRead.close()
  for (const leak of [realEp, browser.p256dh, browser.authB64, privD]) {
    need(!helloText.includes(leak), "Push secret or endpoint leaked in WS hello.")
    need(!apiState.includes(leak), "Push secret or endpoint leaked in /api/state.")
  }
  ws.close()

  // Restart test: stop app, seed a quest + queued push in DBs (simulating crash before delivery), restart app!
  app.kill()
  await app.exited

  const ichorDb = new Database(`${subHome}/ichor.db`)
  ichorDb.run("INSERT OR REPLACE INTO docs VALUES ('project', 'p1', ?)", [JSON.stringify({ id: "p1", name: "Forge", url: "https://example.invalid/f.git", branch: "main", rule: "any", servers: [], push: "ask", models: { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" } })])
  ichorDb.run("INSERT OR REPLACE INTO docs VALUES ('quest', 'q1', ?)", [JSON.stringify({ id: "q1", n: 12, project: "p1", title: "Restart quest", goal: "g", state: "asking", round: 1, at: Date.now() })])
  ichorDb.run("INSERT OR REPLACE INTO docs VALUES ('quest', 'q-old2', ?)", [JSON.stringify({ id: "q-old2", n: 11, project: "p1", title: "Already asking before start", goal: "g", state: "asking", round: 1, at: Date.now() })])
  ichorDb.close()
  const authDb = new Database(`${subHome}/auth.db`)
  const devId = createHash("sha256").update(realEp).digest("hex")
  authDb.run("INSERT OR REPLACE INTO push_queue VALUES (?, 'quest-q1', ?, 'waits', ?, 0)", [devId, JSON.stringify({ ref: "quest", id: "q1", state: "asking" }), Date.now() + 200])
  authDb.close()

  app = spawnApp()
  await waitUp()

  // Same VAPID key after restart
  const { key: pubKey2 } = await (await fetch(`${url}/push/key`, { headers: { cookie: ownerCookie } })).json() as { key: string }
  need(pubKey2 === pubKey1, "VAPID key changed across restart.")

  // Queued notification delivers after restart, and q-old2 is NOT re-announced!
  const afterRestart = await waitFor("Queued push did not survive restart.", () => received.shift())
  const restartMsg = JSON.parse(await decryptAes128Gcm(afterRestart.body, browser))
  need(
    restartMsg.title === "Quest 12: Restart quest"
    && restartMsg.body === "The plan is ready for your review. Read the plan and press Go."
    && restartMsg.tag === "quest-q1"
    && restartMsg.badge === 2,
    `Wrong post-restart push: ${JSON.stringify(restartMsg)}`,
  )
  await Bun.sleep(1_200)
  need(received.length === 0, `Pre-existing quest was wrongly announced on restart: ${received.length}`)

  // 410 removal end-to-end
  pushReplyStatus = 410
  await postPush(ownerCookie, "test", { endpoint: realEp })
  await waitFor("410 test push did not arrive.", () => received.shift())
  const stAfter410 = await waitFor("Device not removed after 410.", async () => {
    const j = await (await postPush(ownerCookie, "status", { endpoint: realEp })).json() as { subscribed: boolean }
    return j.subscribed === false ? j : undefined
  })
  need(stAfter410.subscribed === false, "Device still subscribed after 410.")

  // Sign-out removes the session's push_devices and push_queue rows, keeps other sessions' devices, and requires a tap after signing in again
  pushReplyStatus = 201
  need((await postPush(ownerCookie, "subscribe", { endpoint: realEp, keys: { p256dh: browser.p256dh, auth: browser.authB64 }, tz: "UTC" })).ok, "Re-subscribe failed.")
  const otherOwnerCookie = cookieOf(await fetch(`${url}/open/${subKey}`, { redirect: "manual" }), "ichor")
  const jmtEp = "https://jmt17.google.com/fcm/send/abc"
  const jmtDevId = createHash("sha256").update(jmtEp).digest("hex")
  need((await postPush(otherOwnerCookie, "subscribe", { endpoint: jmtEp, keys: { p256dh: browser.p256dh, auth: browser.authB64 }, tz: "UTC" })).ok, "jmt17.google.com subscribe failed.")
  need((await postPush(otherOwnerCookie, "test", { endpoint: jmtEp })).ok, "jmt17.google.com test push failed.")
  const jmtHit = await waitFor("jmt17.google.com test push did not arrive.", () => received.shift())
  await verifyVapid(jmtHit.headers.get("authorization") ?? "", pubKey1, "https://jmt17.google.com", "mailto:ichor@example.com")
  const jmtMsg = JSON.parse(await decryptAes128Gcm(jmtHit.body, browser))
  need(jmtMsg.test === true, "Bad jmt17.google.com test payload.")
  need((await postPush(otherOwnerCookie, "subscribe", { endpoint: "https://jmt17.google.com.evil.com/fcm/send/abc", keys: { p256dh: browser.p256dh, auth: browser.authB64 } })).status === 400, "jmt17 lookalike was not refused.")
  const authDb2 = new Database(`${subHome}/auth.db`)
  authDb2.run("INSERT OR REPLACE INTO push_queue VALUES (?, 'quest-q1', ?, 'waits', ?, 0)", [devId, JSON.stringify({ ref: "quest", id: "q1", state: "asking" }), Date.now() + 500])
  authDb2.close()
  const out = await fetch(`${url}/auth/logout`, { method: "POST", headers: { cookie: ownerCookie, origin: url }, redirect: "manual" })
  need(out.status === 303, "Logout failed.")
  const authDbAfterLogout = new Database(`${subHome}/auth.db`, { readonly: true })
  need(!authDbAfterLogout.query("SELECT 1 FROM push_devices WHERE id = ?").get(devId), "push_devices row remained after /auth/logout.")
  need(!authDbAfterLogout.query("SELECT 1 FROM push_queue WHERE device = ?").get(devId), "push_queue row remained after /auth/logout.")
  need(!!authDbAfterLogout.query("SELECT 1 FROM push_devices WHERE id = ?").get(jmtDevId), "Other session's push_devices row was wrongly removed on /auth/logout.")
  authDbAfterLogout.close()
  await Bun.sleep(1_500)
  need(received.length === 0, "Notification was sent after sign-out.")
  const ownerCookieAfterSignIn = cookieOf(await fetch(`${url}/open/${subKey}`, { redirect: "manual" }), "ichor")
  need(ownerCookieAfterSignIn, "Re-sign-in failed.")
  const statusAfterSignIn = await (await postPush(ownerCookieAfterSignIn, "status", { endpoint: realEp })).json() as { subscribed: boolean }
  need(statusAfterSignIn.subscribed === false, "Expected subscribed:false after /auth/logout and signing in again.")

  // Renewed sign-in via /auth/callback (which calls logout() internally) must keep the device subscribed
  const oauthSignIn = async (existingCookie?: string) => {
    const start = await fetch(`${url}/auth/login`, { redirect: "manual" })
    const loginCookie = cookieOf(start, "ichor-login")
    asked = new URL(start.headers.get("location") ?? url).searchParams
    const cookie = existingCookie ? `${existingCookie}; ${loginCookie}` : loginCookie
    const back = await fetch(`${url}/auth/callback?code=1&state=${asked.get("state")}`, { headers: { cookie }, redirect: "manual" })
    need(back.status === 303, "OAuth callback failed.")
    return cookieOf(back, "ichor")
  }
  const oauthCookie1 = await oauthSignIn()
  const renewEp = "https://updates.push.services.mozilla.com/wpush/v2/renew-device"
  need((await postPush(oauthCookie1, "subscribe", { endpoint: renewEp, keys: { p256dh: browser.p256dh, auth: browser.authB64 }, tz: "UTC" })).ok, "OAuth subscribe failed.")
  const oauthCookie2 = await oauthSignIn(oauthCookie1)
  const statusAfterRenew = await (await postPush(oauthCookie2, "status", { endpoint: renewEp })).json() as { subscribed: boolean }
  need(statusAfterRenew.subscribed === true, "Renewed sign-in via /auth/callback lost the push device.")

  console.log("Web Push works: VAPID, aes128gcm, allowlist, all five kinds, guest limits, visibility, quiet hours, replacement, retries, 410 removal, sign-out and restart.")
} catch (e) {
  console.error(e instanceof Error ? e.stack ?? e.message : e)
  code = 1
}

if (app) { app.kill(); await app.exited }
fakePush?.stop(true)
fakeTs?.stop(true)
rmSync(unitHome, { recursive: true, force: true })
rmSync(subHome, { recursive: true, force: true })
process.exit(code)
