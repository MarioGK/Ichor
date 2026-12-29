/** Tests Web Push end-to-end: VAPID, aes128gcm encryption, endpoint allowlist, openNeeds-driven notifications,
 *  v2 prefs, guest limits, visibility ("looking"), quiet hours, retries, 410 removal, sign-out, restart,
 *  quick answer route and zero secret leaks. */
import { createDecipheriv, createHash, createHmac } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { fakeTs } from "./fake-ts.ts"
import { spoken } from "../src/address.ts"
import { waitForEvent } from "./pace.ts"
import { ownTmp } from "./own-tmp.ts"
import { pushUnit, startupWork } from "./startup-work.ts"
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
// PART 1: Isolated in-process verification (protocol, quiet hours, openNeeds, guest limits, retries)
// =================================================================================================

await ownTmp()
const work = startupWork("push")
const { home: subHome, other: unitHome } = work
let code = 0

try {
  pushUnit(unitHome)
  process.env.ICHOR_OWNER = "owner@example.com"
  process.env.ICHOR_ORIGIN = "https://ichor.example.test"

  const pkg = JSON.parse(readFileSync(`${import.meta.dir}/../package.json`, "utf8")) as { dependencies: Record<string, string> }
  const expectedDeps = [
    "@modelcontextprotocol/sdk", "@pierre/diffs", "@terrascale/sdk", "ajv", "fast-xml-parser",
    "fflate", "file-type", "image-size", "libheif-js", "marked", "pdfjs-dist",
    "react", "react-dom", "valibot", "wouter", "zustand",
  ].sort().join(",")
  need(Object.keys(pkg.dependencies).sort().join(",") === expectedDeps, "package.json has an unexpected dependency.")
  need(pkg.dependencies["pdfjs-dist"] === "6.4.299", "pdfjs-dist must be pinned to 6.4.299.")

  const prompts = await import("../src/prompts.ts")
  need(prompts.GOD.length <= 400, `GOD prompt is too long: ${prompts.GOD.length} > 400`)
  need(prompts.GOD.includes('"asks":false'), "GOD prompt misses asks field.")

  const webpush = await import("../src/webpush.ts")
  const auth = await import("../src/auth.ts")
  const { privateTable } = await import("../src/private-store.ts")
  const store = await import("../src/store.ts")
  const god = await import("../src/god.ts")
  const push = await import("../src/push.ts")
  const status = await import("../src/status.ts")
  const notifyMod = await import("../src/web/notify.tsx")
  const madeUp = await import("./made-up.ts")

  const sessionsTable = privateTable<{ hash: string; user: string; email: string; via: string; until: number }>("sessions")
  const devicesTable = privateTable<{ id: string; user: string; session: string; endpoint: string; p256dh: string; auth: string; tz: string; prefs: string; at: number; v: number }>("push_devices")
  const queueTable = privateTable<{ device: string; tag: string; payload: string; kind: string; due: number; tries: number }>("push_queue")
  const toldTable = privateTable<{ device: string; key: string; told: number; reminded: number; tag: string }>("push_told")
  const queueKey = (device: string, tag: string) => `${device}\0${tag}`

  // Verify src/push.ts has no isAsk, no trailing "?" rule, and no own list of quest states (asking/push?/stuck).
  const pushSrc = readFileSync(`${import.meta.dir}/../src/push.ts`, "utf8")
  need(!pushSrc.includes("isAsk"), "src/push.ts must not contain isAsk.")
  need(!pushSrc.includes('endsWith("?")'), "src/push.ts must not contain a question-mark fallback.")
  need(!pushSrc.includes('"asking"') && !pushSrc.includes('"push?"'), "src/push.ts must not keep its own list of quest states.")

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

  const secretText = JSON.stringify({ title: "Ichor: may the team start 'Deploy widget'?", body: "Deploy the widget", tag: "need-1", url: "/#w/p1/quest/q1", badge: 1, kind: "needs" })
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
  work.fakes.add(redirectSrv)
  const prevEmpty = process.env.ICHOR_EMPTY
  process.env.ICHOR_EMPTY = "1"
  process.env.ICHOR_PUSH_URL = `http://127.0.0.1:${redirectSrv.port}`
  const redirStatus = await webpush.send({ endpoint: allowed[0]!, p256dh: browser.p256dh, auth: browser.authB64 }, "hi", { keys: vapid, subject: "https://ichor.example.test", tag: "redir" })
  if (prevEmpty === undefined) delete process.env.ICHOR_EMPTY
  else process.env.ICHOR_EMPTY = prevEmpty
  delete process.env.ICHOR_PUSH_URL
  await redirectSrv.stop(true)
  work.fakes.delete(redirectSrv)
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

  // 4. Seed store BEFORE push.start() to prove pre-existing needs & messages are marked told on subscribe (no flood)
  let clock = Math.floor(Date.now() / 86_400_000 + 2) * 86_400_000 + 12 * 3_600_000 // 12:00 UTC after Date.now() (outside default 22:00-07:00 quiet hours)
  const oldProject = store.save("project", { id: "p-main", name: "Alpha", url: "https://example.invalid/a.git", branch: "main", rule: "any", servers: [], push: "ask", models: { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" } })
  const otherProject = store.save("project", { id: "p-other", name: "Beta", url: "https://example.invalid/b.git", branch: "main", rule: "any", servers: [], push: "ask", models: { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" } })
  store.save("user", { id: "owner", name: "Owner", email: "owner@example.com", role: "owner", at: clock })
  store.save("user", { id: "owner-ts", name: "Mario", email: "owner@example.com", role: "owner", at: clock })
  store.save("user", { id: "u-ann", name: "Ann", email: "ann@example.com", role: "guest", at: clock })
  store.save("user", { id: "u-annlee", name: "Ann Lee", email: "annlee@example.com", role: "guest", at: clock })
  store.savePeople(oldProject.id, ["u-ann", "u-annlee"], [])
  store.save("quest", { id: "q-old", n: 1, project: oldProject.id, title: "Old quest", goal: "old", state: "asking", round: 1, at: clock - 1_000 })
  store.save("message", { id: "m-old", project: oldProject.id, from: "god", text: "Old question?", asks: true, at: clock - 1_000 })

  // Sessions in private_kv
  const mkSession = (user: string, email: string, via: string) => {
    const hash = auth.sha(`tok-${user}-${Math.random()}`)
    sessionsTable.set(hash, { hash, user, email, via, until: Date.now() + 86_400_000 })
    return auth.live(hash)!
  }
  const key = readFileSync(`${unitHome}/key`, "utf8").trim()
  const byKey = `key:${auth.sha(key).slice(0, 16)}`
  const meOwnerKey = mkSession("owner", "", byKey)
  const meOwnerTs = mkSession("owner-ts", "owner@example.com", "ts")
  const meAnn = mkSession("u-ann", "ann@example.com", "ts")
  const meAnnLee = mkSession("u-annlee", "annlee@example.com", "ts")
  need(meOwnerKey.owner && meOwnerTs.owner && !meAnn.owner && !meAnnLee.owner, "Test sessions have wrong roles.")

  await push.start(false, () => clock)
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

  const ownerPrefs = await push.subscribe(meOwnerKey, { endpoint: epOwner1, p256dh: browser.p256dh, auth: browser.authB64, tz: "UTC", v: 2 }, clock)
  need(ownerPrefs.needs && !ownerPrefs.live && !ownerPrefs.called && ownerPrefs.quiet && ownerPrefs.from === "22:00" && ownerPrefs.to === "07:00", `Owner v2 defaults wrong: ${JSON.stringify(ownerPrefs)}`)
  await push.subscribe(meOwnerTs, { endpoint: epOwner2, p256dh: browser.p256dh, auth: browser.authB64, tz: "UTC", v: 2 }, clock)
  const unavailable = await push.sendTest(meOwnerKey, epOwner1, async () => 0)
  need(!unavailable.ok && unavailable.status === 502 && unavailable.wrong.includes("fcm.googleapis.com")
    && !unavailable.wrong.includes("owner-1") && unavailable.wrong.includes("Firefox"), "An unreachable service must identify the host and recovery option without revealing a device endpoint.")
  const annPrefs = await push.subscribe(meAnn, { endpoint: epAnn, p256dh: browser.p256dh, auth: browser.authB64, tz: "UTC", v: 2 }, clock)
  need(annPrefs.needs && annPrefs.live && annPrefs.called && annPrefs.quiet, `Member defaults wrong: ${JSON.stringify(annPrefs)}`)
  await push.subscribe(meAnnLee, { endpoint: epAnnLee, p256dh: browser.p256dh, auth: browser.authB64, tz: "UTC", v: 2 }, clock)

  // A member chooses each one alone; unknown/old pref keys are refused.
  const quietAnn = push.setPrefs(meAnn, epAnn, { needs: false, live: false }, undefined, clock)
  need(!quietAnn.needs && !quietAnn.live && quietAnn.called, `Choices of a member: ${JSON.stringify(quietAnn)}`)
  push.setPrefs(meAnn, epAnn, { needs: true, live: true }, undefined, clock)
  let badKeyThrew = false
  try { push.setPrefs(meOwnerKey, epOwner1, { delivered: true }, undefined, clock) } catch { badKeyThrew = true }
  need(badKeyThrew, "Old pref key 'delivered' was not rejected.")

  // Nothing from pre-existing needs/messages should be announced on a newly subscribed device.
  await push.flushOnce(clock + push.WAIT_MS + 10_000, mockSend)
  need(sent.length === 0, `Pre-existing items were announced: ${JSON.stringify(sent)}`)

  // 5. openNeeds-driven notifications, 2-minute settle window, replacement, live opt-in, god.apply asks (no ? fallback), guest @calls
  // 5a. Workspace quest -> asking, then replaced by push? before 2 minutes -> sends ready text after 2m (owners only).
  clock += 300_000
  const q2 = store.save("quest", { id: "q2", n: 2, project: oldProject.id, title: "Secret engine", goal: "SECRET_GOAL", state: "planning", round: 1, at: clock })
  store.save("quest", { ...q2, state: "asking", plan: { summary: "Plan A", tests: [], risks: [], assumed: [] } })
  await push.flushOnce(clock, mockSend)
  need(sent.length === 0, "Should wait 2 minutes before notifying.")
  store.save("quest", { ...q2, state: "push?", built: "Built the engine.", plan: { summary: "Plan A", tests: [], risks: [], assumed: [] } })
  await push.flushOnce(clock + 10_000, mockSend) // Records push? first-seen at clock+10s
  need(sent.length === 0, "push? should wait 2 minutes.")
  await push.flushOnce(clock + 10_000 + push.WAIT_MS, mockSend)
  need(sent.length === 2 && sent.every(s => s.endpoint === epOwner1 || s.endpoint === epOwner2), `Workspace quest should go only to owner devices: ${JSON.stringify(sent)}`)
  need(
    sent[0]!.payload.title === "Alpha: update the repository for 'Secret engine'?"
    && sent[0]!.payload.body === "Built the engine."
    && sent[0]!.payload.tag.startsWith("need-")
    && sent[0]!.payload.url === "/alpha/2"
    && sent[0]!.payload.kind === "needs"
    && sent[0]!.payload.badge === 3,
    `Wrong ready payload: ${JSON.stringify(sent[0])}`,
  )
  sent.length = 0

  // 5b. Quest settled before 2 minutes sends nothing.
  clock += 300_000
  const qDrop = store.save("quest", { id: "q-drop", n: 9, project: oldProject.id, title: "Transient", goal: "g", state: "asking", round: 1, at: clock })
  await push.flushOnce(clock, mockSend)
  store.save("quest", { ...qDrop, state: "working" })
  await push.flushOnce(clock + push.WAIT_MS, mockSend)
  need(sent.length === 0, "Quest that settled before 2 minutes should send nothing.")

  // 5c. Delivered quest: OFF by default for the owner, and never told to a member who did not wish for it; ON sends "Alpha: 'Shared widget' is live".
  const q3 = store.save("quest", { id: "q3", n: 3, project: oldProject.id, title: "Shared widget", goal: "g", state: "working", round: 1, at: clock })
  store.save("quest", { ...q3, state: "delivered", built: "Built the shared widget." })
  await push.flushOnce(clock + 5_000, mockSend)
  need(sent.length === 0, `Delivered must not notify when live is off: ${JSON.stringify(sent)}`)

  push.setPrefs(meOwnerKey, epOwner1, { live: true }, undefined, clock)
  const q3b = store.save("quest", { id: "q3b", n: 31, project: oldProject.id, title: "Dark mode", goal: "g", state: "working", round: 1, at: clock })
  store.save("quest", { ...q3b, state: "delivered", built: "Added dark theme." })
  await push.flushOnce(clock + 5_000, mockSend)
  need(
    sent.length === 1
    && sent[0]!.endpoint === epOwner1
    && sent[0]!.payload.kind === "live"
    && sent[0]!.payload.title === "Alpha: 'Dark mode' is live"
    && sent[0]!.payload.body === "Added dark theme."
    && sent[0]!.payload.tag === "live-q3b"
    && sent[0]!.urgency === "normal",
    `Opt-in live push wrong: ${JSON.stringify(sent)}`,
  )
  push.setPrefs(meOwnerKey, epOwner1, { live: false }, undefined, clock)
  sent.length = 0

  // 5d. God asks via god.apply: asks=true notifies with answers; asks=false or omitted asks with "?" NEVER notifies; god-to-god never asks.
  clock += 300_000
  const run = { server: "s1", thread: "t1", link: "", model: "a/b", started: clock }
  const noteNoAsk = god.wish(oldProject, { text: "Status?", by: "owner-ts" })
  god.apply(oldProject, [noteNoAsk], { reply: "Did you know? All done?", asks: false, notes: [{ id: noteNoAsk.id.slice(-6), became: "answer" }] }, run)
  const noteOmitted = god.wish(oldProject, { text: "Old thread", by: "owner-ts" })
  god.apply(oldProject, [noteOmitted], { reply: "Line 1.\nShall I also tidy tests?", notes: [{ id: noteOmitted.id.slice(-6), became: "answer" }] }, { ...run, started: run.started + 1 })
  const noteFromGod = god.wish(oldProject, { text: "Ping from Beta", by: otherProject.id })
  god.apply(oldProject, [noteFromGod], { reply: "Are you sure?", asks: true, notes: [{ id: noteFromGod.id.slice(-6), became: "answer" }] }, { ...run, started: run.started + 2 })
  await push.flushOnce(clock, mockSend)
  await push.flushOnce(clock + push.WAIT_MS, mockSend)
  need(sent.length === 0, `Non-asks / omitted-asks / god-to-god should never notify: ${JSON.stringify(sent)}`)

  const noteAsk = god.wish(oldProject, { text: "Do something", by: "owner-ts" })
  god.apply(oldProject, [noteAsk], { reply: "Which branch should I use?", asks: true, answers: ["main", "dev"], notes: [{ id: noteAsk.id.slice(-6), became: "answer" }] }, { ...run, started: run.started + 3 })
  clock += 10_000
  await push.flushOnce(clock, mockSend)
  await push.flushOnce(clock + push.WAIT_MS, mockSend)
  const askMsg = store.all("message").find(m => m.project === oldProject.id && m.from === "god" && m.text === "Which branch should I use?")
  need(
    askMsg
    && sent.length === 2
    && sent.every(s => s.payload.kind === "needs" && s.payload.title === "Alpha: Which branch should I use?" && s.payload.url === spoken(`/#inbox/${encodeURIComponent(askMsg.id)}`, [], []) && s.payload.actions?.length === 2),
    `asks=true with answers push wrong: ${JSON.stringify(sent)}`,
  )
  sent.length = 0

  // 5d-2. Agent question on a quest (with its ask-... message in store) makes ONE notification with its Inbox URL, and closes on answer.
  clock += 300_000
  const qAgentWs = store.save("quest", {
    id: "q-agent-ask-ws",
    n: 41,
    project: oldProject.id,
    title: "Choose export layout",
    goal: "Export layout",
    state: "working",
    round: 1,
    at: clock,
  })
  // A stored question must be visible after restart, before a new agent message arrives.
  const { openNeeds } = await import("../src/needs.ts")
  const restored = openNeeds({
    projects: [oldProject], messages: [], users: [],
    quests: [{ ...qAgentWs, questions: [{
      id: "restored", n: 1, who: "task", task: 1, server: "s1", thread: "thr-ask-ws", at: clock,
      parts: [{ text: "Which columns should appear in the export?", choices: ["All", "Summary"] }], about: "other", kind: "asked", state: "open",
    }] }],
  })
  need(restored.filter(n => n.quest === qAgentWs.id && n.kind === "question").length === 1,
    "A restored agent question needs one owner notification.")
  const askPath = `${import.meta.dir}/../src/ask.ts`
  const askMod = existsSync(askPath) ? await import("../src/ask.ts") : undefined
  let askQId = `${qAgentWs.id}-q1`
  if (askMod) {
    const recWs = askMod.recordQuestion(qAgentWs, {
      who: "task",
      task: 1,
      run: { server: "s1", thread: "thr-ask-ws", link: "", model: "a/b", started: clock },
      parts: [{ text: "Which columns should appear in the export?", choices: ["All", "Summary"] }],
      about: "other",
      kind: "asked",
    })
    askQId = recWs.question.id
  } else {
    // On base code before src/ask.ts existed, seed the quest question and ask-... message directly so
    // openNeeds and push delivery run and fail on the missing feature instead of failing to import.
    store.save("quest", {
      ...qAgentWs,
      questions: [{
        id: askQId,
        n: 1,
        who: "task",
        task: 1,
        thread: "thr-ask-ws",
        server: "s1",
        at: clock,
        parts: [{ text: "Which columns should appear in the export?", choices: ["All", "Summary"] }],
        about: "other",
        kind: "asked",
        state: "open",
      }],
    })
    store.save("message", {
      id: `ask-${askQId}`,
      project: oldProject.id,
      from: "god",
      text: "Quest 41: Choose export layout — The builder of task 1 asks:\nWhich columns should appear in the export?\n- All\n- Summary",
      asks: true,
      quest: qAgentWs.id,
      question: askQId,
      at: clock,
    })
  }
  need(store.get("message", `ask-${askQId}`), "ask-... conversation mirror message was not saved.")
  const wsNeedsForQ = push.currentNeeds().filter(n => n.quest === qAgentWs.id || n.message === `ask-${askQId}`)
  need(
    wsNeedsForQ.length === 1
    && wsNeedsForQ[0]!.kind === "question"
    && wsNeedsForQ[0]!.quest === qAgentWs.id
    && wsNeedsForQ[0]!.url === `/#inbox/${encodeURIComponent(askQId)}`,
    `Expected exactly 1 need with Inbox URL (not 2 with ask-...): ${JSON.stringify(wsNeedsForQ)}`,
  )
  await push.flushOnce(clock, mockSend)
  await push.flushOnce(clock + push.WAIT_MS, mockSend)
  need(
    sent.length === 2
    && sent.some(s => s.endpoint === epOwner1)
    && sent.some(s => s.endpoint === epOwner2)
    && sent.every(s => s.payload.url === spoken(wsNeedsForQ[0]!.url, [], [])
      && s.payload.title === "Alpha: Which columns should appear in the export?"
      && s.payload.kind === "needs" && s.payload.keys?.length === 1 && s.payload.keys[0] === wsNeedsForQ[0]!.key),
    `Agent question should send 1 notification per owner device with Inbox URL: ${JSON.stringify(sent)}`,
  )
  const wsPayload = sent[0]!.payload
  const wsQTag = wsPayload.tag as string
  sent.length = 0

  // Answering the question closes the notification on every device (server close push + client shouldCloseNotification).
  if (!askMod) throw new Error("Agent question module src/ask.ts is missing.")
  const { ownerAnswer } = await import("./owner-fixture.ts")
  const ansWs = ownerAnswer(qAgentWs.id, askQId, "Summary", "owner")
  need(ansWs.ok, `answerQuestion failed: ${ansWs.why}`)
  need(push.currentNeeds().filter(n => n.quest === qAgentWs.id || n.message === `ask-${askQId}`).length === 0,
    "Answered agent question must leave zero open needs.")
  need(
    notifyMod.shouldCloseNotification(
      { tag: wsQTag, data: wsPayload },
      { needs: push.currentNeeds(), quests: store.all("quest"), open: {}, visible: false },
    ),
    "shouldCloseNotification must close the notification on open devices once answered.",
  )
  await push.flushOnce(clock + push.WAIT_MS + 1_000, mockSend)
  need(
    sent.length === 2 && sent.every(s => s.payload.close === true && s.payload.tags?.includes(wsQTag)),
    `Answering must send close push to every owner device: ${JSON.stringify(sent)}`,
  )
  sent.length = 0

  // 5e. Guest @name calls: longest match (Ann Lee vs Ann), own message excluded, owners NEVER get called pushes.
  clock += 300_000
  store.save("message", { id: "m-call-1", project: oldProject.id, from: "you", by: "u-ann", text: "Hey @Ann Lee and @Mario check this", at: clock })
  await push.flushOnce(clock + 1_000, mockSend)
  need(
    sent.length === 1
    && sent[0]!.endpoint === epAnnLee
    && sent[0]!.payload.kind === "called"
    && sent[0]!.payload.tag === `call-${oldProject.id}`
    && sent[0]!.payload.badge === 0,
    `Guest @name longest match / owner exclusion failed: ${JSON.stringify(sent)}`,
  )
  sent.length = 0

  // 6. Looking (visibility per device): owner1 visible -> suppressed & counts as told; owner2 hidden -> delivered.
  clock += 300_000
  const fakeWs = {}
  push.look(meOwnerKey, epOwner1, true, fakeWs, clock)
  store.save("message", { id: "m-vis", project: oldProject.id, from: "god", text: "Which color?", asks: true, at: clock })
  await push.flushOnce(clock, mockSend)
  await push.flushOnce(clock + push.WAIT_MS, mockSend)
  need(sent.length === 1 && sent[0]!.endpoint === epOwner2, `Visible device got push or hidden missed it: ${JSON.stringify(sent)}`)
  sent.length = 0
  push.unlook(fakeWs)
  // After unlook, m-vis already counted as told on owner1 so no late push arrives!
  await push.flushOnce(clock + push.WAIT_MS + 10_000, mockSend)
  need(sent.length === 0, `Need told while visible was re-sent after unlook: ${JSON.stringify(sent)}`)

  // 7. Retries (6 times with 30s doubling on 429, drops on 7th) + 400 immediate drop + 410 removal
  clock += 300_000
  nextStatus = 429
  store.save("message", { id: "m-retry", project: oldProject.id, from: "god", text: "Retry me?", asks: true, at: clock })
  await push.flushOnce(clock, mockSend)
  let t = clock + push.WAIT_MS
  const pauses: number[] = []
  for (let i = 0; i < 6; i++) {
    await push.flushOnce(t, mockSend)
    const row = queueTable.get(queueKey(auth.sha(epOwner1), "needs"))
    need(row && row.tries === i + 1, `Expected tries=${i + 1}, got ${JSON.stringify(row)}`)
    pauses.push(row!.due - t)
    t = row!.due
  }
  need(pauses[0] === 30_000 && pauses[1] === 60_000 && pauses[5] === 960_000, `Retry pauses did not double as expected: ${pauses}`)
  await push.flushOnce(t, mockSend) // 7th attempt (tries === 6) -> dropped
  need(!queueTable.get(queueKey(auth.sha(epOwner1), "needs")), "Notification was not dropped after 6 retries.")
  sent.length = 0

  // 400 drops immediately
  clock = t + 300_000
  nextStatus = 400
  store.save("message", { id: "m-400", project: oldProject.id, from: "god", text: "Bad req?", asks: true, at: clock })
  await push.flushOnce(clock, mockSend)
  await push.flushOnce(clock + push.WAIT_MS, mockSend)
  need(!queueTable.get(queueKey(auth.sha(epOwner1), "needs")), "400 did not drop message.")
  // Next tick does not retry dropped 400 need
  sent.length = 0
  await push.flushOnce(clock + push.WAIT_MS + 60_000, mockSend)
  need(sent.length === 0, "400 dropped need was retried.")

  // 410 removes device + queue + told
  clock += 300_000
  nextStatus = 410
  store.save("message", { id: "m-410", project: oldProject.id, from: "god", text: "Gone?", asks: true, at: clock })
  await push.flushOnce(clock, mockSend)
  await push.flushOnce(clock + push.WAIT_MS, mockSend)
  need(!devicesTable.get(auth.sha(epOwner2)), "410 did not remove device.")
  need(!toldTable.all().some(r => r.device === auth.sha(epOwner2)), "410 did not remove push_told rows.")
  nextStatus = 201
  sent.length = 0

  // 8. Kicked guest receives nothing even if already queued
  clock += 300_000
  store.save("message", { id: "m-kick", project: oldProject.id, from: "you", by: "owner-ts", text: "Hey @Ann", at: clock })
  store.savePeople(oldProject.id, ["u-annlee"], [])
  await push.flushOnce(clock + 1_000, mockSend)
  need(!sent.some(s => s.endpoint === epAnn), "Kicked guest still received queued push.")
  sent.length = 0

  // 9. Max 20 devices per user evicts oldest
  for (let i = 0; i < 22; i++) {
    clock += 10
    await push.subscribe(meAnnLee, { endpoint: `https://fcm.googleapis.com/fcm/send/dev-${i}`, p256dh: browser.p256dh, auth: browser.authB64 }, clock)
  }
  const count = devicesTable.all().filter(d => d.user === "u-annlee").length
  need(count === 20, `Expected max 20 devices, got ${count}`)
  need(!devicesTable.get(auth.sha(epAnnLee)), "Oldest device was not evicted.")

  // 10. Made-up quests check: openNeeds() drives every quest notification; delivered quests use live format.
  store.save("project", madeUp.project)
  for (const tk of madeUp.tasks) store.save("task", tk)
  for (const q of madeUp.quests) store.save("quest", q)
  const madeUpNeeds = push.currentNeeds().filter(n => n.project === madeUp.project.id)
  need(madeUpNeeds.length > 0, "Expected open needs from made-up quests.")
  const testDev = {
    id: "dev-madeup", owner: true, endpoint: epOwner1, tz: "UTC", v: 2,
    prefs: { ...push.defaultPrefs(true), quiet: false }, visible: false, closesToday: 0,
  }
  for (const n of madeUpNeeds) {
    const dec = push.decide({ now: clock, device: testDev, needs: [n], seen: new Map([[n.key, clock - push.WAIT_MS]]), told: [] })
    need(dec.send?.payload.title === n.title && dec.send?.payload.body === n.body, `decide() mismatch for made-up need ${n.key}`)
  }
  const qDelivNoBuilt = store.save("quest", { ...madeUp.byKey.delivered!, id: "q-deliv-nobuilt", n: 91, built: undefined })
  const liveNoBuilt = push.buildLiveItem(qDelivNoBuilt)
  const expectedNoBuilt = status.say(qDelivNoBuilt, [], { ask: madeUp.project.push === "ask", live: !!madeUp.project.live })
  need(liveNoBuilt && liveNoBuilt.body === expectedNoBuilt.now, `Live without built should fall back to say().now: ${liveNoBuilt?.body}`)

  push.stop()

  // =================================================================================================
  // PART 2: Real src/main.ts subprocess: HTTP routes, fake push server, restart, 410, sign-out, leaks
  // =================================================================================================

  const received: { path: string; headers: Headers; body: Uint8Array }[] = []
  let pushReplyStatus = 201
  const fakePush = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(r) {
      received.push({ path: new URL(r.url).pathname, headers: r.headers, body: new Uint8Array(await r.arrayBuffer()) })
      return new Response(null, { status: pushReplyStatus })
    },
  })

  let asked = new URLSearchParams()
  work.fakes.add(fakePush)
  const ts = fakeTs()
  work.fakes.add({ stop: async () => ts.close() })
  const fakeTsServer: ReturnType<typeof Bun.serve> = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(r) {
      const path = new URL(r.url).pathname
      if (path === "/oauth/userinfo") return Response.json({ sub: "owner-ts", email: "owner@example.com", email_verified: true, name: "Owner" })
      if (path === "/oauth/token") {
        const form = new URLSearchParams(await r.text())
        if (createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== asked.get("code_challenge")) return new Response(null, { status: 400 })
        const claims = { iss: `http://127.0.0.1:${fakeTsServer.port}`, aud: "ichor", exp: Date.now() / 1000 + 60, sub: "owner-ts", nonce: asked.get("nonce") }
        return Response.json({ access_token: "token", id_token: `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x` })
      }
      const target = new URL(r.url)
      const upstream = `${ts.url}${target.pathname}${target.search}`
      const headers = new Headers(r.headers)
      headers.delete("host")
      return fetch(upstream, {
        method: r.method,
        headers,
        body: r.method === "GET" || r.method === "HEAD" ? undefined : await r.arrayBuffer(),
        signal: r.signal,
      })
    },
  })

  const port = freePort()
  const url = `http://127.0.0.1:${port}`
  work.fakes.add(fakeTsServer)
  const spawnApp = () => work.start(port, `http://127.0.0.1:${fakeTsServer.port}`, `http://127.0.0.1:${fakePush.port}`, "src/main.ts", 120_000, { TS_KEY: ts.apiKey, TS_DATABASE: ts.database })
  const waitFor = <T>(what: string, probe: (signal: AbortSignal) => T | undefined | Promise<T | undefined>) =>
    waitForEvent<T>(what, work.exited, probe)
  const cookieOf = (r: Response, name: string) => r.headers.getSetCookie().find(c => c.startsWith(`${name}=`))?.split(";")[0] ?? ""
  const postPush = (cookie: string, action: string, body: object, signal?: AbortSignal) => fetch(`${url}/push/${action}`, {
    method: "POST", signal, headers: { cookie, origin: url, "content-type": "application/json" }, body: JSON.stringify(body),
  })

  await spawnApp()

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

  // Valid subscribe with v:2, quiet:false + /push/status with v + /push/prefs rejects legacy names + test push (decrypted & VAPID-verified!)
  const realEp = "https://fcm.googleapis.com/fcm/send/subproc-device-1"
  const okSub = await postPush(ownerCookie, "subscribe", {
    endpoint: realEp,
    keys: { p256dh: browser.p256dh, auth: browser.authB64 },
    tz: "UTC",
    v: 2,
    prefs: { quiet: false },
  })
  need(okSub.ok, "Subscribe failed.")
  const statusCheck = await (await postPush(ownerCookie, "status", { endpoint: realEp, v: 2 })).json() as { subscribed: boolean; v: number; prefs: { needs: boolean; live: boolean; quiet: boolean } }
  need(statusCheck.subscribed && statusCheck.v === 2 && statusCheck.prefs.needs && !statusCheck.prefs.live && !statusCheck.prefs.quiet, `Unexpected /push/status: ${JSON.stringify(statusCheck)}`)
  const badPrefRes = await postPush(ownerCookie, "prefs", { endpoint: realEp, prefs: { waits: true } })
  need(badPrefRes.status === 400, `Legacy pref name in /push/prefs must be 400, got ${badPrefRes.status}`)

  const testRes = await postPush(ownerCookie, "test", { endpoint: realEp })
  need(testRes.ok, "Test push request failed.")
  const testHit = await waitFor("Test push did not arrive.", () => received.shift())
  await verifyVapid(testHit.headers.get("authorization") ?? "", pubKey1, "https://fcm.googleapis.com", "mailto:ichor@example.com")
  const testMsg = JSON.parse(await decryptAes128Gcm(testHit.body, browser))
  need(testMsg.test === true && testMsg.tag === "test" && testMsg.kind === "test" && testMsg.url === "/settings", `Bad test payload: ${JSON.stringify(testMsg)}`)

  // Verify zero leakage in WS hello and /api/state
  const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie: ownerCookie, origin: url } } as never)
  let helloText = ""
  ws.onmessage = e => { if (!helloText) helloText = String(e.data) }
  await waitFor("WS hello did not arrive.", () => helloText || undefined)
  const apiState = await (await fetch(`${url}/api/state`, { headers: { authorization: `Bearer ${subKey}` } })).text()
  const keyRow = await waitFor("VAPID key was not flushed to private_kv.", () => ts.privateRows<{ private: string }>("push_keys")[0])
  const privKey = keyRow.private
  const privD = (JSON.parse(privKey) as { d: string }).d
  for (const leak of [realEp, browser.p256dh, browser.authB64, privD]) {
    need(!helloText.includes(leak), "Push secret or endpoint leaked in WS hello.")
    need(!apiState.includes(leak), "Push secret or endpoint leaked in /api/state.")
  }
  ws.close()

  // Restart test: wait for device flush, stop app, seed a stuck quest whose push_seen is already >2m old (simulating crash before delivery)
  // AND an already-told quest -> restart app -> due need delivers with actions, already-told quest is NOT re-announced!
  const devId = createHash("sha256").update(realEp).digest("hex")
  await waitFor("Subscribed device was not flushed to private_kv.", () => ts.privateRows<{ id: string }>("push_devices").find(d => d.id === devId))
  await work.stop()

  const nowMs = Date.now()
  const q1At = nowMs - 180_000
  const qOldAt = nowMs - 300_000
  ts.seed("project", { id: "p1", name: "Forge", url: "https://example.invalid/f.git", branch: "main", rule: "any", servers: [], push: "ask", models: { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" } })
  ts.seed("quest", { id: "q1", n: 12, project: "p1", title: "Restart quest", goal: "g", state: "stuck", round: 1, at: q1At, events: [{ at: q1At, what: "stuck" }] })
  ts.seed("quest", { id: "q-old2", n: 11, project: "p1", title: "Already told", goal: "g", state: "asking", round: 1, at: qOldAt })
  const q1Key = `q1:stuck::${q1At}`
  const qOldKey = `q-old2:plan::${qOldAt}`
  ts.seedPrivate("push_seen", q1Key, { key: q1Key, at: nowMs - 125_000 })
  ts.seedPrivate("push_seen", qOldKey, { key: qOldKey, at: nowMs - 200_000 })
  ts.seedPrivate("push_told", `${devId}\0${qOldKey}`, { device: devId, key: qOldKey, told: nowMs - 60_000, reminded: nowMs - 60_000, tag: "" })

  await spawnApp()

  // Same VAPID key after restart
  const { key: pubKey2 } = await (await fetch(`${url}/push/key`, { headers: { cookie: ownerCookie } })).json() as { key: string }
  need(pubKey2 === pubKey1, "VAPID key changed across restart.")

  // Mature unseen-told need delivers after restart with quick-answer button, and q-old2 is NOT re-announced!
  const afterRestart = await waitFor("Mature need did not survive restart.", () => received.shift())
  const restartMsg = JSON.parse(await decryptAes128Gcm(afterRestart.body, browser))
  need(
    restartMsg.title === "Forge: 'Restart quest' is stuck. Try again?"
    && restartMsg.kind === "needs"
    && restartMsg.tag.startsWith("need-")
    && restartMsg.keys?.[0] === q1Key
    && restartMsg.actions?.[0]?.action === "0"
    && restartMsg.actions?.[0]?.title === "Try again"
    && restartMsg.badge === 2,
    `Wrong post-restart push: ${JSON.stringify(restartMsg)}`,
  )
  await Bun.sleep(1_200)
  need(received.length === 0, `Already-told quest was wrongly announced on restart: ${received.length}`)

  // POST /push/answer over HTTP on the real subprocess (Try again button on stuck q1 -> ok:true, second tap -> ok:false)
  const ansRes1 = await (await postPush(ownerCookie, "answer", { endpoint: realEp, key: q1Key, action: "0" })).json() as { ok: boolean }
  need(ansRes1.ok === true, `POST /push/answer failed: ${JSON.stringify(ansRes1)}`)
  const ansRes2 = await (await postPush(ownerCookie, "answer", { endpoint: realEp, key: q1Key, action: "0" })).json() as { ok: boolean; url?: string }
  need(ansRes2.ok === false && ansRes2.url === "/forge/12", `Second tap must return ok:false with url: ${JSON.stringify(ansRes2)}`)
  // Settled q1 triggers a close push for its tag!
  const closeHit = await waitFor("Close push did not arrive after settling via answer.", () => received.shift())
  const closeMsg = JSON.parse(await decryptAes128Gcm(closeHit.body, browser))
  need(closeMsg.close === true && closeMsg.tags?.includes(restartMsg.tag) && closeMsg.badge === 1, `Bad close payload: ${JSON.stringify(closeMsg)}`)

  // 410 removal end-to-end
  pushReplyStatus = 410
  await postPush(ownerCookie, "test", { endpoint: realEp })
  await waitFor("410 test push did not arrive.", () => received.shift())
  const stAfter410 = await waitFor("Device not removed after 410.", async signal => {
    const j = await (await postPush(ownerCookie, "status", { endpoint: realEp }, signal)).json() as { subscribed: boolean }
    return j.subscribed === false ? j : undefined
  })
  need(stAfter410.subscribed === false, "Device still subscribed after 410.")

  // Sign-out removes the session's push_devices, push_queue, push_told and push_closes rows, keeps other sessions' devices, and requires a tap after signing in again
  pushReplyStatus = 201
  need((await postPush(ownerCookie, "subscribe", { endpoint: realEp, keys: { p256dh: browser.p256dh, auth: browser.authB64 }, tz: "UTC", v: 2 })).ok, "Re-subscribe failed.")
  const otherOwnerCookie = cookieOf(await fetch(`${url}/open/${subKey}`, { redirect: "manual" }), "ichor")
  const jmtEp = "https://jmt17.google.com/fcm/send/abc"
  const jmtDevId = createHash("sha256").update(jmtEp).digest("hex")
  need((await postPush(otherOwnerCookie, "subscribe", { endpoint: jmtEp, keys: { p256dh: browser.p256dh, auth: browser.authB64 }, tz: "UTC", v: 2 })).ok, "jmt17.google.com subscribe failed.")
  need((await postPush(otherOwnerCookie, "test", { endpoint: jmtEp })).ok, "jmt17.google.com test push failed.")
  const jmtHit = await waitFor("jmt17.google.com test push did not arrive.", () => received.shift())
  await verifyVapid(jmtHit.headers.get("authorization") ?? "", pubKey1, "https://jmt17.google.com", "mailto:ichor@example.com")
  const jmtMsg = JSON.parse(await decryptAes128Gcm(jmtHit.body, browser))
  need(jmtMsg.test === true, "Bad jmt17.google.com test payload.")
  need((await postPush(otherOwnerCookie, "subscribe", { endpoint: "https://jmt17.google.com.evil.com/fcm/send/abc", keys: { p256dh: browser.p256dh, auth: browser.authB64 } })).status === 400, "jmt17 lookalike was not refused.")
  await waitFor("Re-subscribed devices were not flushed to private_kv.", () => {
    const devs = ts.privateRows<{ id: string }>("push_devices")
    return devs.some(d => d.id === devId) && devs.some(d => d.id === jmtDevId) ? devs : undefined
  })
  ts.seedPrivate("push_queue", `${devId}\0live-q1`, { device: devId, tag: "live-q1", payload: JSON.stringify({ ref: "live", id: "q1" }), kind: "live", due: Date.now() + 500, tries: 0 })
  ts.seedPrivate("push_closes", `${devId}\x002026-06-01`, { device: devId, day: "2026-06-01", n: 1 })
  await Bun.sleep(100)
  const out = await fetch(`${url}/auth/logout`, { method: "POST", headers: { cookie: ownerCookie, origin: url }, redirect: "manual" })
  need(out.status === 303, "Logout failed.")
  await waitFor("Logout did not remove push rows from private_kv.", () => {
    const devGone = !ts.privateRows<{ id: string }>("push_devices").some(d => d.id === devId)
    const queueGone = !ts.privateRows<{ device: string }>("push_queue").some(q => q.device === devId)
    const toldGone = !ts.privateRows<{ device: string }>("push_told").some(t => t.device === devId)
    const closesGone = !ts.privateRows<{ device: string }>("push_closes").some(c => c.device === devId)
    return devGone && queueGone && toldGone && closesGone ? true : undefined
  })
  need(ts.privateRows<{ id: string }>("push_devices").some(d => d.id === jmtDevId), "Other session's push_devices row was wrongly removed on /auth/logout.")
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
  need((await postPush(oauthCookie1, "subscribe", { endpoint: renewEp, keys: { p256dh: browser.p256dh, auth: browser.authB64 }, tz: "UTC", v: 2 })).ok, "OAuth subscribe failed.")
  const oauthCookie2 = await oauthSignIn(oauthCookie1)
  const statusAfterRenew = await (await postPush(oauthCookie2, "status", { endpoint: renewEp })).json() as { subscribed: boolean }
  need(statusAfterRenew.subscribed === true, "Renewed sign-in via /auth/callback lost the push device.")

  console.log("Web Push works: VAPID, aes128gcm, allowlist, openNeeds, v2 prefs, guest limits, visibility, quiet hours, retries, 410 removal, answer route, close, sign-out and restart.")
} catch (e) {
  console.error(e instanceof Error ? e.stack ?? e.message : e)
  code = 1
}

await work.finish(code)
