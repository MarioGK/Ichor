/**
 * Deterministic tests for src/push.ts scheduling, bundling, reminders, quiet hours, DST clock change,
 * two devices (one looking), model limit re-occurrence after 30 min, settled-elsewhere close,
 * Apple / v<2 / 4-per-day limits, v1->v2 migration, guests, 30-day cleanup, and POST /push/answer.
 * Uses a made-up clock and a recording sender: zero waiting.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import type { Need } from "../../src/needs.ts"
import type { DeviceView } from "../../src/push.ts"

const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }
const eq = <T>(a: T, b: T, what: string) => {
  if (a !== b) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`)
}

const tmp = mkdtempSync("/tmp/ichor-push-when-")
let code = 0

try {
  process.env.ICHOR_HOME = tmp
  process.env.ICHOR_OWNER = "owner@example.com"
  process.env.ICHOR_ORIGIN = "https://ichor.example.test"

  const auth = await import("../../src/auth.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const store = await import("../../src/store.ts")
  const push = await import("../../src/push.ts")
  const webpush = await import("../../src/webpush.ts")
  const sessions = privateTable<{ hash: string; user: string; email: string; via: string; until: number }>("sessions")
  const pushDevices = privateTable<{ id: string; user: string; session: string; endpoint: string; p256dh: string; auth: string; tz: string; prefs: string; at: number; v: number }>("push_devices")
  const pushQueue = privateTable<{ device: string; tag: string; payload: string; kind: string; due: number; tries: number }>("push_queue")
  const pushSeen = privateTable<{ key: string; at: number }>("push_seen")

  async function makeKeys() {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])
    const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))
    const secret = crypto.getRandomValues(new Uint8Array(16))
    return {
      p256dh: Buffer.from(pub).toString("base64url"),
      auth: Buffer.from(secret).toString("base64url"),
    }
  }

  const keys = await makeKeys()
  const key = readFileSync(`${tmp}/key`, "utf8").trim()
  const byKey = `key:${auth.sha(key).slice(0, 16)}`

  const mkSession = (user: string, email: string, via: string) => {
    const token = `tok-${user}-${Math.random()}`
    const hash = auth.sha(token)
    sessions.set(hash, { hash, user, email, via, until: Date.now() + 86_400_000 })
    return { me: auth.live(hash)!, cookie: `__Host-ichor=${token}` }
  }

  let clock = Date.UTC(2026, 5, 10, 12, 0, 0) // 2026-06-10 12:00 UTC

  // =========================================================================
  // PART 1: Pure decide() tests (no DB/store state required)
  // =========================================================================

  const mkNeed = (over: Partial<Need> & { key: string; kind: Need["kind"] }): Need => ({
    at: clock,
    project: "p1",
    title: `Ichor: need ${over.key}`,
    body: `Body of ${over.key}`,
    url: `/#w/p1/quest/${over.key}`,
    answers: [],
    ...over,
  })

  function devBase(over: Partial<DeviceView> = {}): DeviceView {
    return {
      id: "dev-1",
      owner: true,
      endpoint: "https://fcm.googleapis.com/fcm/send/dev-1",
      tz: "UTC",
      v: 2,
      prefs: { needs: true, live: false, called: false, quiet: true, from: "22:00", to: "07:00" },
      visible: false,
      closesToday: 0,
      ...over,
    }
  }

  // 1a. Pure: self-settling (model/stuck/owner/money) ALWAYS waits its own 2m even when plan is mature;
  //     non-self-settling (plan/ready/question/unread) bundles into the mature send.
  {
    const t0 = Date.UTC(2026, 5, 10, 12, 0, 0)
    const nPlan = mkNeed({ key: "k-plan", kind: "plan" })
    const nReady = mkNeed({ key: "k-ready", kind: "ready" })
    const nQ = mkNeed({ key: "k-q", kind: "question" })
    const nModel = mkNeed({ key: "k-model", kind: "model" })
    const nStuck = mkNeed({ key: "k-stuck", kind: "stuck" })
    const nOwner = mkNeed({ key: "k-owner", kind: "owner" })
    const nMoney = mkNeed({ key: "k-money", kind: "money", project: undefined, url: "/#servers" })
    const seen = new Map<string, number>([
      [nPlan.key, t0],
      [nReady.key, t0 + 60_000],
      [nQ.key, t0 + 90_000],
      [nModel.key, t0 + 60_000],
      [nStuck.key, t0 + 60_000],
      [nOwner.key, t0 + 60_000],
      [nMoney.key, t0 + 60_000],
    ])
    const allN = [nPlan, nReady, nQ, nModel, nStuck, nOwner, nMoney]
    // At t0 + 119s: nothing mature yet.
    need(!push.decide({ now: t0 + 119_000, device: devBase(), needs: allN, seen, told: [] }).send, "Nothing should send before 2 minutes.")
    // At t0 + 120s: nPlan is mature -> bundles nReady + nQ, leaves model/stuck/owner/money waiting!
    const d120 = push.decide({ now: t0 + 120_000, device: devBase(), needs: allN, seen, told: [] })
    need(d120.send, "Expected bundled send at t0+120s.")
    eq(d120.send!.toldKeys.join(","), "k-plan,k-ready,k-q", "Only plan/ready/question should bundle before 2m")
    eq(d120.send!.payload.title, "3 things need you", "Bundled title")
    eq(d120.send!.payload.tag, "needs", "Bundled tag")
    eq(d120.send!.payload.url, "/#w/p1/board", "Single-workspace bundled URL")
    need(!d120.send!.payload.actions, "Bundled notification must have no actions.")
    eq(d120.send!.payload.badge, 7, "Badge must equal openNeeds().length")

    // At t0 + 180s (after first 3 were told): the 4 self-settling needs are now 2m old -> bundle of 4 (3 titles + "and 1 more", multi-workspace -> /#menu)!
    const told3 = d120.send!.toldKeys.map(k => ({ key: k, told: t0 + 120_000, reminded: 0, tag: "needs" }))
    const d180 = push.decide({ now: t0 + 180_000, device: devBase(), needs: allN, seen, told: told3 })
    need(d180.send, "Expected self-settling needs at t0+180s.")
    eq(d180.send!.payload.title, "4 things need you", "4 bundled title")
    need(d180.send!.payload.body.includes("and 1 more"), `Expected 'and 1 more' in body: ${d180.send!.payload.body}`)
    eq(d180.send!.payload.url, "/#menu", "Multi-workspace/no-project bundled URL must be /#menu")
  }

  // 1b. Pure: actions only for single need with answers AND v >= 2
  {
    const t0 = Date.UTC(2026, 5, 10, 12, 0, 0)
    const nAns = mkNeed({
      key: "k-ans",
      kind: "question",
      answers: [{ label: "Use tabs", do: "say", text: "Use tabs" }, { label: "Use spaces", do: "say", text: "Use spaces" }],
    })
    const v2 = push.decide({ now: t0 + 120_000, device: devBase({ v: 2 }), needs: [nAns], seen: new Map([[nAns.key, t0]]), told: [] })
    eq(v2.send?.payload.actions?.length, 2, "v=2 must include actions")
    need(v2.send?.payload.actions?.[0]?.action !== v2.send?.payload.actions?.[1]?.action, "Distinct choices need distinct actions")
    eq(v2.send?.payload.actions?.[1]?.title, "Use spaces", "Second action title")
    const mixed = push.decide({
      now: t0 + 120_000, device: devBase(), seen: new Map([[nAns.key, t0]]), told: [],
      needs: [{ ...nAns, answers: [...nAns.answers, { label: "No", do: "say", text: "No" }] }],
    })
    need(mixed.send && !mixed.send.payload.actions, "A bare answer suppresses all buttons")
    const v1 = push.decide({ now: t0 + 120_000, device: devBase({ v: 1 }), needs: [nAns], seen: new Map([[nAns.key, t0]]), told: [] })
    need(v1.send && !v1.send.payload.actions, "v=1 must omit actions")
  }

  // 1c. Pure: DST clock changes (America/New_York spring forward & fall back) for quiet hours and morning reminders
  {
    // Spring forward: 2026-03-08 clocks jump 02:00 EST -> 03:00 EDT.
    // Quiet 22:00-07:00 starting 2026-03-07 23:00 EST (2026-03-08 04:00 UTC): ends at 07:00 EDT = 11:00 UTC (7 real hours later).
    const springNight = Date.UTC(2026, 2, 8, 4, 0, 0) // 23:00 EST
    const springEnd = push.quietUntil(springNight, "America/New_York", { quiet: true, from: "22:00", to: "07:00" })
    eq(springEnd, Date.UTC(2026, 2, 8, 11, 0, 0), "Spring-forward quiet end must be 07:00 EDT (11:00 UTC)")

    // Reminder for need told 2026-03-07 14:00 EST (19:00 UTC) -> next 07:00 is 2026-03-08 07:00 EDT (11:00 UTC).
    const nyDev = devBase({ tz: "America/New_York", prefs: { needs: true, live: false, called: false, quiet: false, from: "22:00", to: "07:00" } })
    const nDst = mkNeed({ key: "k-dst", kind: "plan" })
    const toldSpring = [{ key: nDst.key, told: Date.UTC(2026, 2, 7, 19, 0, 0), reminded: 0, tag: push.needTag(nDst.key) }]
    need(!push.decide({ now: Date.UTC(2026, 2, 8, 10, 59, 0), device: nyDev, needs: [nDst], seen: new Map(), told: toldSpring }).send, "Spring reminder too early at 06:59 EDT")
    need(!!push.decide({ now: Date.UTC(2026, 2, 8, 11, 0, 0), device: nyDev, needs: [nDst], seen: new Map(), told: toldSpring }).send, "Spring reminder must fire at 07:00 EDT (11:00 UTC)")

    // Fall back: 2026-11-01 clocks repeat 01:00-02:00 (EDT -> EST).
    // Quiet 22:00-07:00 starting 2026-10-31 23:00 EDT (2026-11-01 03:00 UTC): ends at 07:00 EST = 12:00 UTC (9 real hours later).
    const fallNight = Date.UTC(2026, 10, 1, 3, 0, 0) // 23:00 EDT
    const fallEnd = push.quietUntil(fallNight, "America/New_York", { quiet: true, from: "22:00", to: "07:00" })
    eq(fallEnd, Date.UTC(2026, 10, 1, 12, 0, 0), "Fall-back quiet end must be 07:00 EST (12:00 UTC)")

    const toldFall = [{ key: nDst.key, told: Date.UTC(2026, 9, 31, 18, 0, 0), reminded: 0, tag: push.needTag(nDst.key) }]
    need(!push.decide({ now: Date.UTC(2026, 10, 1, 11, 59, 0), device: nyDev, needs: [nDst], seen: new Map(), told: toldFall }).send, "Fall reminder too early at 06:59 EST")
    need(!!push.decide({ now: Date.UTC(2026, 10, 1, 12, 0, 0), device: nyDev, needs: [nDst], seen: new Map(), told: toldFall }).send, "Fall reminder must fire at 07:00 EST (12:00 UTC)")

    // Skipped wall time (02:30 during spring-forward) resolves cleanly to 03:00 EDT (07:00 UTC).
    const skippedEnd = push.quietUntil(springNight, "America/New_York", { quiet: true, from: "22:00", to: "02:30" })
    eq(skippedEnd, Date.UTC(2026, 2, 8, 7, 0, 0), "Skipped DST wall time 02:30 must resolve to 03:00 EDT (07:00 UTC)")
  }

  // 1d. Pure: close push limits (Apple, v<2, daily cap of 4)
  {
    const t0 = Date.UTC(2026, 5, 10, 12, 0, 0)
    const toldClosed = [{ key: "settled-1", told: t0 - 600_000, reminded: 0, tag: "need-111111111111" }]
    const okClose = push.decide({ now: t0, device: devBase({ v: 2, closesToday: 3 }), needs: [], seen: new Map(), told: toldClosed })
    eq(okClose.close?.payload.close, true, "v=2 non-Apple under cap must get close")
    eq(okClose.close?.payload.tags.join(","), "need-111111111111", "Close tags match")
    eq(okClose.close?.payload.badge, 0, "Close badge is 0")

    const atCap = push.decide({ now: t0, device: devBase({ v: 2, closesToday: 4 }), needs: [], seen: new Map(), told: toldClosed })
    need(!atCap.close && atCap.clearTags.includes("need-111111111111"), "4/day cap must suppress close push and clear tag")

    const v1Close = push.decide({ now: t0, device: devBase({ v: 1, closesToday: 0 }), needs: [], seen: new Map(), told: toldClosed })
    need(!v1Close.close && v1Close.clearTags.includes("need-111111111111"), "v<2 must never get close push")

    const appleClose = push.decide({ now: t0, device: devBase({ endpoint: "https://web.push.apple.com/Q123", v: 2 }), needs: [], seen: new Map(), told: toldClosed })
    need(!appleClose.close && appleClose.clearTags.includes("need-111111111111"), "web.push.apple.com must never get close push")
  }

  // =========================================================================
  // PART 2: Full store + DB + fake clock + recording sender scenarios
  // =========================================================================

  const p1 = store.save("project", {
    id: "p1", name: "Ichor", url: "https://example.invalid/i.git", branch: "main",
    rule: "any", servers: [], push: "ask", fallback: "ask",
    models: { god: "a/m1", leader: "a/m1", party: "a/m1", judge: "a/m1", helper: "a/m1" },
    allowed: { party: ["a/m2", "a/m3"] },
  })
  const p2 = store.save("project", {
    id: "p2", name: "Notes", url: "https://example.invalid/n.git", branch: "main",
    rule: "any", servers: [], push: "ask",
    models: { god: "a/m1", leader: "a/m1", party: "a/m1", judge: "a/m1", helper: "a/m1" },
  })
  store.save("user", { id: "owner", name: "Owner", email: "owner@example.com", role: "owner", at: clock })
  store.save("user", { id: "owner2", name: "Mario", email: "owner@example.com", role: "owner", at: clock })
  store.save("user", { id: "guest1", name: "Ann", email: "ann@example.com", role: "guest", at: clock })
  store.savePeople(p1.id, ["guest1"], [])

  const sOwner1 = mkSession("owner", "", byKey)
  const sOwner2 = mkSession("owner2", "owner@example.com", "ts")
  const sGuest = mkSession("guest1", "ann@example.com", "ts")

  // Seed an OLD v1 device row BEFORE push.start() to test migration + no flood of existing needs!
  const epOldV1 = "https://fcm.googleapis.com/fcm/send/old-v1-owner"
  const epOldGuest = "https://fcm.googleapis.com/fcm/send/old-v1-guest"
  const qPreExisting = store.save("quest", { id: "q-pre", n: 1, project: p1.id, title: "Pre-existing plan", goal: "g", state: "asking", round: 1, at: clock - 10_000 })
  pushDevices.set(auth.sha(epOldV1), {
    id: auth.sha(epOldV1), user: sOwner1.me.id, session: sOwner1.me.session, endpoint: epOldV1,
    p256dh: keys.p256dh, auth: keys.auth, tz: "UTC",
    prefs: JSON.stringify({ waits: true, stuck: true, delivered: true, asks: true, called: true, quiet: false, from: "23:15", to: "06:45" }),
    at: clock - 100_000, v: 1,
  })
  pushDevices.set(auth.sha(epOldGuest), {
    id: auth.sha(epOldGuest), user: sGuest.me.id, session: sGuest.me.session, endpoint: epOldGuest,
    p256dh: keys.p256dh, auth: keys.auth, tz: "UTC",
    prefs: JSON.stringify({ waits: false, stuck: true, delivered: true, asks: true, called: true, quiet: true, from: "21:00", to: "08:00" }),
    at: clock - 100_000, v: 1,
  })
  pushQueue.set(`${auth.sha(epOldV1)}\0quest-q-pre`, { device: auth.sha(epOldV1), tag: "quest-q-pre", payload: "{}", kind: "waits", due: clock, tries: 0 })

  // Start push -> migrates old v1 devices!
  await push.start(false, () => clock)

  // Verify Scenario 11: the change of old devices
  {
    const migratedOwner = JSON.parse(pushDevices.get(auth.sha(epOldV1))!.prefs)
    eq(migratedOwner.v, 3, "Old owner row migrated to v:3")
    eq(migratedOwner.needs, true, "Migrated owner needs=true")
    eq(migratedOwner.live, false, "Migrated owner live=false (delivered turned off)")
    eq(migratedOwner.called, false, "Migrated owner called=false")
    eq(migratedOwner.quiet, true, "Migrated owner quiet=true")
    eq(migratedOwner.from, "23:15", "Migrated owner preserved from")
    eq(migratedOwner.to, "06:45", "Migrated owner preserved to")
    need(!pushQueue.all().some(r => r.device === auth.sha(epOldV1)), "Legacy v1 queue row cleared on migration")

    const migratedGuest = JSON.parse(pushDevices.get(auth.sha(epOldGuest))!.prefs)
    eq(migratedGuest.v, 3, "Old member row migrated to v:3")
    eq(migratedGuest.needs, true, "A member hears what waits for them")
    eq(migratedGuest.live, true, "A member hears when their own wish is live")
    eq(migratedGuest.called, true, "Migrated guest called=true")
    eq(migratedGuest.quiet, true, "Migrated guest preserved quiet=true")
    eq(migratedGuest.from, "21:00", "Migrated guest preserved from")
    eq(migratedGuest.to, "08:00", "Migrated guest preserved to")
  }

  type Hit = { endpoint: string; payload: any; tag: string; urgency?: string }
  const sent: Hit[] = []
  const recordSend: typeof webpush.send = async (sub, payload, opts) => {
    sent.push({ endpoint: sub.endpoint, payload: JSON.parse(String(payload)), tag: opts.tag, urgency: opts.urgency })
    return 201
  }

  // Migrated old device must NOT get flooded with q-pre!
  await push.flushOnce(clock + push.WAIT_MS + 60_000, recordSend)
  eq(sent.length, 0, "Migrated device must not receive flood of pre-existing needs")
  // Clean up q-pre and remove old devices so remaining scenarios start crisp
  store.save("quest", { ...qPreExisting, state: "stopped" })
  push.unsubscribe(sOwner1.me, epOldV1)
  push.unsubscribe(sGuest.me, epOldGuest)

  // Subscribe fresh v2 devices: Chrome (devA), Apple (devApple), Owner2 Firefox (devB), Guest (devGuest)
  const epA = "https://fcm.googleapis.com/fcm/send/dev-a"
  const epApple = "https://web.push.apple.com/dev-apple"
  const epB = "https://updates.push.services.mozilla.com/wpush/v2/dev-b"
  const epGuest = "https://fcm.googleapis.com/fcm/send/dev-guest"
  await push.subscribe(sOwner1.me, { endpoint: epA, ...keys, tz: "UTC", v: 2 }, clock)
  await push.subscribe(sOwner1.me, { endpoint: epApple, ...keys, tz: "UTC", v: 2 }, clock)
  await push.subscribe(sOwner2.me, { endpoint: epB, ...keys, tz: "UTC", v: 2 }, clock)
  await push.subscribe(sGuest.me, { endpoint: epGuest, ...keys, tz: "UTC", v: 2 }, clock)

  // Scenario 1: Settled within two minutes -> nothing sent
  {
    const qFast = store.save("quest", { id: "q-fast", n: 2, project: p1.id, title: "Fast settle", goal: "g", state: "asking", round: 1, at: clock })
    await push.flushOnce(clock, recordSend)
    await push.flushOnce(clock + 60_000, recordSend)
    eq(sent.length, 0, "Nothing before 2m")
    store.save("quest", { ...qFast, state: "working" })
    await push.flushOnce(clock + 120_000, recordSend)
    await push.flushOnce(clock + 300_000, recordSend)
    eq(sent.length, 0, "Settled within 2 minutes must send nothing")
    store.save("quest", { ...qFast, state: "stopped" })
  }

  // Scenario 2: Three at once (within 2 minutes) -> ONE bundled notification "3 things need you"
  {
    clock += 600_000 // 12:10 UTC
    const qA = store.save("quest", { id: "q-3a", n: 3, project: p1.id, title: "Logo", goal: "g", state: "asking", round: 1, at: clock })
    await push.flushOnce(clock, recordSend)
    const qB = store.save("quest", { id: "q-3b", n: 4, project: p1.id, title: "Menu", goal: "g", state: "push?", built: "Built menu.", round: 1, at: clock + 30_000 })
    const mC = store.save("message", { id: "m-3c", project: p1.id, from: "god", text: "Which color?", asks: true, at: clock + 60_000 })
    await push.flushOnce(clock + 60_000, recordSend)
    eq(sent.length, 0, "Three within 2m wait for first to reach 2m")

    await push.flushOnce(clock + 120_000, recordSend)
    const hitsA = sent.filter(s => s.endpoint === epA)
    eq(hitsA.length, 1, "Three at once must become ONE notification per device")
    eq(hitsA[0]!.payload.title, "3 things need you", "Bundled title")
    eq(hitsA[0]!.payload.tag, "needs", "Bundled tag")
    eq(hitsA[0]!.payload.url, "/ichor/board", "Same-workspace bundle URL")
    eq(hitsA[0]!.payload.keys.length, 3, "Bundled keys count")
    need(!hitsA[0]!.payload.actions, "Bundled notification has no buttons")
    sent.length = 0

    // Settle all 3 -> verify Scenario 9 (settled elsewhere with close) & Scenario 10 (Apple without close)!
    store.save("quest", { ...qA, state: "stopped" })
    store.save("quest", { ...qB, state: "stopped" })
    store.save("message", { id: "m-3c-reply", project: p1.id, from: "you", by: "owner", text: "Blue", at: clock + 130_000 })
    await push.flushOnce(clock + 135_000, recordSend)
    const closeA = sent.filter(s => s.endpoint === epA)
    const closeB = sent.filter(s => s.endpoint === epB)
    const closeApple = sent.filter(s => s.endpoint === epApple)
    eq(closeA.length, 1, "Chrome v2 must receive 1 close push")
    eq(closeA[0]!.payload.close, true, "Close payload flag")
    eq(closeA[0]!.payload.tags.join(","), "needs", "Close tags")
    eq(closeA[0]!.payload.badge, 0, "Close badge is 0")
    eq(closeB.length, 1, "Firefox v2 must receive 1 close push")
    eq(closeApple.length, 0, "Apple push endpoint must NEVER receive close push")
    sent.length = 0
    // Next tick sends NO duplicate close!
    await push.flushOnce(clock + 140_000, recordSend)
    eq(sent.length, 0, "Close push must not repeat")
    void mC
  }

  // Scenario 3: One after another (>2m apart) -> two separate single notifications, each with its own tag & URL
  {
    clock += 600_000 // 12:20 UTC
    const qOne = store.save("quest", { id: "q-seq1", n: 5, project: p1.id, title: "First", goal: "g", state: "asking", round: 1, at: clock })
    await push.flushOnce(clock, recordSend)
    await push.flushOnce(clock + 120_000, recordSend)
    const hit1 = sent.find(s => s.endpoint === epA)
    need(hit1 && hit1.payload.title === "Ichor: may the team start 'First'?" && hit1.payload.tag.startsWith("need-"), `First sequential push wrong: ${JSON.stringify(hit1)}`)
    sent.length = 0

    const qTwo = store.save("quest", { id: "q-seq2", n: 6, project: p2.id, title: "Second", goal: "g", state: "asking", round: 1, at: clock + 200_000 })
    await push.flushOnce(clock + 200_000, recordSend)
    await push.flushOnce(clock + 320_000, recordSend)
    const hit2 = sent.find(s => s.endpoint === epA)
    need(hit2 && hit2.payload.title === "Notes: may the team start 'Second'?" && hit2.payload.tag !== hit1!.payload.tag, `Second sequential push wrong: ${JSON.stringify(hit2)}`)
    sent.length = 0

    // Settle both and clear close
    store.save("quest", { ...qOne, state: "stopped" })
    store.save("quest", { ...qTwo, state: "stopped" })
    await push.flushOnce(clock + 325_000, recordSend)
    // Both settled on same tick -> ONE combined close push with both tags!
    const closeBoth = sent.filter(s => s.endpoint === epA)
    eq(closeBoth.length, 1, "Multiple settled tags combine into 1 close push")
    eq(closeBoth[0]!.payload.tags.length, 2, "Combined close push carries both tags")
    sent.length = 0
  }

  // Scenario 4: Reminder once next morning (>= 8h, also when quiet is off), then NEVER again
  {
    // Day 1 at 14:00 UTC; turn quiet OFF on epA to verify reminder STILL fires at `to` (07:00 UTC) next morning.
    clock = Date.UTC(2026, 5, 11, 14, 0, 0)
    push.setPrefs(sOwner1.me, epA, { quiet: false, to: "07:00" }, undefined, clock)
    const qRem = store.save("quest", { id: "q-rem", n: 7, project: p1.id, title: "Still waiting", goal: "g", state: "asking", round: 1, at: clock })
    await push.flushOnce(clock, recordSend)
    await push.flushOnce(clock + 120_000, recordSend) // told at 14:02 Day 1
    eq(sent.filter(s => s.endpoint === epA).length, 1, "Initial send at 14:02")
    sent.length = 0

    // At 06:59 Day 2: still too early for morning reminder
    await push.flushOnce(Date.UTC(2026, 5, 12, 6, 59, 0), recordSend)
    eq(sent.filter(s => s.endpoint === epA).length, 0, "No reminder before 07:00")

    // At 07:00 Day 2 (16h58m >= 8h): ONE reminder fires!
    await push.flushOnce(Date.UTC(2026, 5, 12, 7, 0, 0), recordSend)
    const remHits = sent.filter(s => s.endpoint === epA)
    eq(remHits.length, 1, "One morning reminder at 07:00 Day 2")
    eq(remHits[0]!.payload.title, "Ichor: may the team start 'Still waiting'?", "Reminder carries need title")
    sent.length = 0

    // Day 3, Day 4, Day 5 at 07:00: NEVER again!
    await push.flushOnce(Date.UTC(2026, 5, 13, 7, 0, 0), recordSend)
    await push.flushOnce(Date.UTC(2026, 5, 14, 7, 0, 0), recordSend)
    eq(sent.filter(s => s.endpoint === epA).length, 0, "Reminder must never repeat on later mornings")

    // Also verify <8h rule: need told at 23:30 (with quiet:false) skips 07:00 Day+1 (7.5h < 8h) and reminds at 07:00 Day+2!
    store.save("quest", { ...qRem, state: "stopped" })
    await push.flushOnce(Date.UTC(2026, 5, 14, 8, 0, 0), recordSend)
    sent.length = 0

    clock = Date.UTC(2026, 5, 14, 23, 28, 0)
    const qLate = store.save("quest", { id: "q-late", n: 8, project: p1.id, title: "Late night", goal: "g", state: "asking", round: 1, at: clock })
    await push.flushOnce(clock, recordSend)
    await push.flushOnce(Date.UTC(2026, 5, 14, 23, 30, 0), recordSend) // told at 23:30
    eq(sent.filter(s => s.endpoint === epA).length, 1, "Initial send at 23:30 with quiet:false")
    sent.length = 0
    await push.flushOnce(Date.UTC(2026, 5, 15, 7, 0, 0), recordSend) // only 7.5h later -> must NOT remind!
    eq(sent.filter(s => s.endpoint === epA).length, 0, "Must not remind less than 8 hours after told")
    await push.flushOnce(Date.UTC(2026, 5, 16, 7, 0, 0), recordSend) // next morning >= 8h -> reminds!
    eq(sent.filter(s => s.endpoint === epA).length, 1, "Reminds on next morning >= 8h after told")
    store.save("quest", { ...qLate, state: "stopped" })
    push.setPrefs(sOwner1.me, epA, { quiet: true }, undefined, Date.UTC(2026, 5, 16, 8, 0, 0))
    await push.flushOnce(Date.UTC(2026, 5, 16, 8, 0, 0), recordSend)
    sent.length = 0
  }

  // Scenario 5: Night (quiet hours 22:00-07:00) -> nothing at night, ONE morning summary combining untold + reminder + live!
  {
    clock = Date.UTC(2026, 5, 17, 15, 0, 0)
    push.setPrefs(sOwner1.me, epA, { quiet: true, live: true, from: "22:00", to: "07:00" }, undefined, clock)
    const qOldDay = store.save("quest", { id: "q-n-rem", n: 9, project: p1.id, title: "Daytime plan", goal: "g", state: "asking", round: 1, at: clock })
    await push.flushOnce(clock, recordSend)
    await push.flushOnce(clock + 120_000, recordSend) // told at 15:02 -> will remind at 07:00
    sent.length = 0

    // At 23:00 (inside quiet hours): new need + delivered quest arrive!
    clock = Date.UTC(2026, 5, 17, 23, 0, 0)
    const qNightNeed = store.save("quest", { id: "q-n-new", n: 10, project: p1.id, title: "Night plan", goal: "g", state: "asking", round: 1, at: clock })
    const qNightLive = store.save("quest", { id: "q-n-live", n: 11, project: p1.id, title: "Night ship", goal: "g", state: "working", round: 1, at: clock })
    store.save("quest", { ...qNightLive, state: "delivered", built: "Shipped overnight." })
    await push.flushOnce(clock, recordSend)
    await push.flushOnce(Date.UTC(2026, 5, 18, 2, 0, 0), recordSend)
    await push.flushOnce(Date.UTC(2026, 5, 18, 6, 59, 0), recordSend)
    eq(sent.filter(s => s.endpoint === epA).length, 0, "Nothing may go out during quiet hours")

    // At 07:00: ONE single summary combining untold qNightNeed + reminder qOldDay + live qNightLive!
    await push.flushOnce(Date.UTC(2026, 5, 18, 7, 0, 0), recordSend)
    const morning = sent.filter(s => s.endpoint === epA)
    eq(morning.length, 1, "Morning must send ONE combined summary")
    eq(morning[0]!.payload.title, "2 things need you", "Morning summary counts untold + reminder")
    need(morning[0]!.payload.body.includes("Night ship"), `Morning summary missing overnight live quest: ${morning[0]!.payload.body}`)
    eq(morning[0]!.payload.keys.length, 2, "Morning summary tracks both need keys")
    sent.length = 0

    // Clean up
    push.setPrefs(sOwner1.me, epA, { live: false }, undefined, Date.UTC(2026, 5, 18, 8, 0, 0))
    store.save("quest", { ...qOldDay, state: "stopped" })
    store.save("quest", { ...qNightNeed, state: "stopped" })
    await push.flushOnce(Date.UTC(2026, 5, 18, 8, 0, 0), recordSend)
    sent.length = 0
  }

  // Scenario 7: Two devices, one looking (isVisible) -> looking gets none and counts as told, other device still gets its push!
  {
    clock = Date.UTC(2026, 5, 19, 12, 0, 0)
    const ws = {}
    push.look(sOwner1.me, epA, true, ws, clock)
    const qTwo = store.save("quest", { id: "q-two-dev", n: 12, project: p1.id, title: "Two devices", goal: "g", state: "asking", round: 1, at: clock })
    await push.flushOnce(clock, recordSend)
    await push.flushOnce(clock + 120_000, recordSend)
    eq(sent.filter(s => s.endpoint === epA).length, 0, "Looking device must get no notification")
    eq(sent.filter(s => s.endpoint === epB).length, 1, "Other owner device must still get notification")
    sent.length = 0

    push.unlook(ws)
    // After stopping looking, it still counts as told on epA -> no late send!
    await push.flushOnce(clock + 180_000, recordSend)
    eq(sent.filter(s => s.endpoint === epA).length, 0, "Need counted as told on looking device must not send after unlook")

    store.save("quest", { ...qTwo, state: "stopped" })
    await push.flushOnce(clock + 190_000, recordSend)
    // epB got the push so epB gets close; epA was looking (never showed notification) so epA gets NO close!
    eq(sent.filter(s => s.endpoint === epA).length, 0, "Device that never showed notification must not get close")
    eq(sent.filter(s => s.endpoint === epB).length, 1, "Device that showed notification gets close")
    sent.length = 0
  }

  // Scenario 8: Model limit once although it temporarily clears and comes back 30 minutes later!
  {
    clock = Date.UTC(2026, 5, 20, 12, 0, 0)
    const qLim = store.save("quest", {
      id: "q-lim-30", n: 13, project: p1.id, title: "Limit retry", goal: "g", state: "working", round: 1, at: clock,
      wants: { tier: "party", model: "a/m1", models: [{ model: "a/m2" }, { model: "a/m3" }] },
      why: "The model a/m1 has reached its limit.",
      events: [{ at: clock, what: "waits", cause: "owner" }],
    })
    await push.flushOnce(clock, recordSend)
    await push.flushOnce(clock + 120_000, recordSend)
    const firstLim = sent.filter(s => s.endpoint === epA)
    eq(firstLim.length, 1, "Model limit notifies once after 2 minutes")
    eq(firstLim[0]!.payload.actions?.length, 2, "Model limit carries up to 2 model choice buttons")
    sent.length = 0

    // 15 minutes later: limit temporarily clears while Ichor retries
    store.save("quest", { ...qLim, wants: undefined, why: undefined, events: [...qLim.events!, { at: clock + 15 * 60_000, what: "on" }] })
    await push.flushOnce(clock + 15 * 60_000, recordSend)
    sent.length = 0 // ignore close push for the temporary clear

    // 30 minutes after initial limit: limit hits AGAIN with the same tier/model and no person action in between -> SAME key!
    store.save("quest", {
      ...qLim,
      wants: { tier: "party", model: "a/m1", models: [{ model: "a/m2" }] },
      why: "The model a/m1 has reached its limit.",
      events: [...qLim.events!, { at: clock + 15 * 60_000, what: "on" }, { at: clock + 30 * 60_000, what: "waits", cause: "owner" }],
    })
    await push.flushOnce(clock + 30 * 60_000, recordSend)
    await push.flushOnce(clock + 32 * 60_000, recordSend)
    eq(sent.filter(s => s.endpoint === epA).length, 0, "Returning model limit after 30m must NOT notify a second time")

    store.save("quest", { ...qLim, state: "stopped", wants: undefined })
    await push.flushOnce(clock + 33 * 60_000, recordSend)
    sent.length = 0
  }

  // Scenario 12: A member hears of their own wishes, of what they are asked, of answers and of @name, and never of quests of others. Owners get NO @name calls
  {
    clock = Date.UTC(2026, 5, 21, 12, 0, 0)
    // A quest that waits for the owner, and one that went live -> a member gets NOTHING
    const qShared = store.save("quest", { id: "q-shared-g", n: 14, project: p1.id, title: "Shared work", goal: "g", state: "asking", round: 1, at: clock })
    await push.flushOnce(clock, recordSend)
    await push.flushOnce(clock + 120_000, recordSend)
    eq(sent.filter(s => s.endpoint === epGuest).length, 0, "A member is told of a quest of somebody else that waits")
    store.save("quest", { ...qShared, state: "delivered", built: "Done" })
    await push.flushOnce(clock + 125_000, recordSend)
    eq(sent.filter(s => s.endpoint === epGuest).length, 0, "A member is told that a quest of somebody else is live")
    // One of somebody else that is stuck: they could help, and it does not call them.
    const qOther = store.save("quest", { id: "q-other-stuck", n: 41, project: p1.id, title: "Not mine", goal: "g", state: "stuck", by: "owner", round: 1, at: clock, events: [{ at: clock, what: "stuck" }] })
    await push.flushOnce(clock + 126_000, recordSend); await push.flushOnce(clock + 126_000 + push.WAIT_MS, recordSend)
    eq(sent.filter(s => s.endpoint === epGuest).length, 0, "A member is told that a quest of somebody else is stuck")
    store.save("quest", { ...qOther, state: "stopped" }); await push.flushOnce(clock + 126_000 + push.WAIT_MS + 1, recordSend)
    sent.length = 0

    // Owner mentions @Ann and @Mario -> ONLY guest Ann gets called, owner Mario gets NOTHING!
    store.save("message", { id: "m-g-call", project: p1.id, from: "you", by: "owner", text: "Hi @Ann and @Mario", at: clock + 130_000 })
    await push.flushOnce(clock + 131_000, recordSend)
    eq(sent.length, 1, "Only guest should get @name call")
    eq(sent[0]!.endpoint, epGuest, "Guest device gets call")
    eq(sent[0]!.payload.kind, "called", "Call kind")
    eq(sent[0]!.payload.tag, `call-${p1.id}`, "Call tag")
    eq(sent[0]!.payload.badge, 0, "Nothing waits for the member")
    sent.length = 0
    // The God asks the member something -> they are told, and the owner is not.
    store.save("message", { id: "m-g-asks", project: p1.id, from: "god", asks: true, to: "guest1", text: "Round or square?", at: clock + 140_000 })
    await push.flushOnce(clock + 141_000, recordSend)
    await push.flushOnce(clock + 141_000 + 120_000, recordSend)
    eq(sent.map(s => s.endpoint).join(), epGuest, "A question to a member goes to the member alone")
    need(sent[0]!.payload.title === `${p1.name}: Round or square?` && sent[0]!.payload.badge === 1, `A question to a member: ${JSON.stringify(sent[0]!.payload)}`)
    sent.length = 0
    store.save("message", { id: "m-g-round", project: p1.id, from: "you", by: "guest1", text: "Round.", note: "done", at: clock + 300_000 })
    await push.flushOnce(clock + 301_000, recordSend); sent.length = 0

    // Their own wish waits, is stuck, and is delivered. What it says of another God stays unnamed.
    const day = clock + 400_000
    store.save("project", { ...p1, id: "p-quarry", name: "Quarry", url: "https://example.invalid/granite.git", members: [] })
    const mine = store.save("quest", { id: "q-mine", n: 42, project: p1.id, title: "Paint it like Quarry", goal: "g", state: "asking", by: "guest1", round: 1, at: day, plan: { summary: "Red, as in Quarry.", tests: [], risks: [], assumed: [] }, events: [{ at: day, what: "planned" }] })
    const toMember = async (at: number) => { sent.length = 0; await push.flushOnce(at, recordSend); return sent.filter(s => s.endpoint === epGuest).map(s => s.payload) }
    eq((await toMember(day)).length, 0, "Two minutes pass first")
    const [plan] = await toMember(day + push.WAIT_MS)
    need(plan?.kind === "needs" && plan.title.includes("may the team start 'Paint it like another God") && plan.url === "/ichor/42", `Their plan waits: ${JSON.stringify(plan)}`)
    store.save("quest", { ...mine, state: "stuck", events: [...mine.events!, { at: day + 200_000, what: "go" }, { at: day + 210_000, what: "stuck" }] })
    await toMember(day + 210_000)
    const [stuck] = (await toMember(day + 210_000 + push.WAIT_MS)).filter(p => !p.close)
    need(stuck?.title.endsWith("is stuck. Try again?") && stuck.actions?.[0]?.title === "Try again", `Their quest is stuck: ${JSON.stringify(stuck)}`)
    store.save("quest", { ...mine, state: "delivered", built: "Red like Quarry.", ended: day + 400_000 })
    const [isLive] = (await toMember(day + 400_000)).filter(p => !p.close)
    need(isLive?.kind === "live" && isLive.title.endsWith("was delivered") && isLive.badge === 0, `Their quest was delivered: ${JSON.stringify(isLive)}`)
    need(!/quarry|granite/i.test(JSON.stringify([plan, stuck, isLive])), `A notification names another God: ${JSON.stringify([plan, stuck, isLive])}`)

    // Somebody answers their message, without calling them by name. An answer to somebody else is not theirs.
    store.save("message", { id: "m-g-back", project: p1.id, from: "you", by: "owner", text: "Good idea.", re: { message: "m-g-round", from: "you", text: "Round." }, at: day + 500_000 })
    const [back] = await toMember(day + 500_000)
    need(back?.kind === "called" && back.title === `Owner answered you in ${p1.name}`, `An answer to a member: ${JSON.stringify(back)}`)
    store.save("message", { id: "m-g-back2", project: p1.id, from: "you", by: "owner", text: "Mine again.", re: { message: "m-g-call", from: "you", text: "Hi" }, at: day + 510_000 })
    eq((await toMember(day + 510_000)).length, 0, "An answer to somebody else reaches a member")
    // They can turn it off.
    push.setPrefs(sGuest.me, epGuest, { live: false }, undefined, day)
    store.save("quest", { ...mine, id: "q-mine2", n: 43, state: "working" }); store.save("quest", { ...mine, id: "q-mine2", n: 43, state: "delivered", ended: day + 520_000 })
    eq((await toMember(day + 520_000)).length, 0, "What a member turned off comes anyway")
    push.setPrefs(sGuest.me, epGuest, { live: true }, undefined, day)
    // Taken out of the God, nothing comes any more.
    store.savePeople(p1.id, [], [])
    store.save("quest", { ...mine, id: "q-mine3", n: 44, state: "stuck", events: [{ at: day + 530_000, what: "stuck" }] })
    await toMember(day + 530_000)
    eq((await toMember(day + 530_000 + push.WAIT_MS)).length, 0, "Somebody who was taken out still hears of the God")
    store.savePeople(p1.id, ["guest1"], []); store.save("quest", { ...mine, id: "q-mine3", n: 44, state: "stopped" })
    sent.length = 0
  }

  // Scenario 13: POST /push/answer (model, again, say, closed need, wrong device, guest, second tap, forbidden actions)
  {
    clock = Date.UTC(2026, 5, 22, 12, 0, 0)
    const callAnswer = (cookie: string, body: object) => push.route(
      new Request("https://ichor.example.test/push/answer", {
        method: "POST",
        headers: { cookie, origin: "https://ichor.example.test", "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      "answer",
      true,
      false,
    )

    // 13a. Model choice via answer route
    const qAnsMod = store.save("quest", {
      id: "q-ans-mod", n: 15, project: p1.id, title: "Pick model", goal: "g", state: "working", round: 1, at: clock,
      wants: { tier: "party", model: "a/m1", models: [{ model: "a/m2" }] },
      events: [{ at: clock, what: "waits", cause: "owner" }],
    })
    const modNeed = push.currentNeeds().find(n => n.quest === qAnsMod.id)!
    need(modNeed && modNeed.answers[0]?.do === "model", "Missing model need")

    // A member cannot answer what waits for somebody else, and can what waits for them.
    eq(((await (await callAnswer(sGuest.cookie, { endpoint: epGuest, key: modNeed.key, action: "0" })).json()) as { ok: boolean }).ok, false, "A member answers for the owner")
    eq(store.get("quest", qAnsMod.id)?.instead, undefined, "A member chose the model of somebody else's quest")
    store.save("quest", { id: "q-ans-own", n: 45, project: p1.id, title: "Mine stuck", goal: "g", state: "stuck", by: "guest1", round: 1, at: clock, events: [{ at: clock, what: "stuck" }] })
    const ownNeed = push.needsFor(sGuest.me).find(n => n.quest === "q-ans-own")!
    eq(((await (await callAnswer(sGuest.cookie, { endpoint: epGuest, key: ownNeed.key, action: "0" })).json()) as { ok: boolean }).ok, true, "A member cannot try their own quest again")
    need(store.get("quest", "q-ans-own")?.state !== "stuck", "Their quest did not go on")
    const retry = store.get("quest", "q-ans-own")?.events?.find(e => e.decision)?.decision
    eq(retry?.actor.id, sGuest.me.id, "The signed-in Member chose retry")
    eq(retry?.action, "again", "The notification recorded the accepted retry")
    store.save("quest", { ...store.get("quest", "q-ans-own")!, state: "stopped" })
    // Wrong device (owner1 passing owner2's endpoint) -> 403
    eq((await callAnswer(sOwner1.cookie, { endpoint: epB, key: modNeed.key, action: "0" })).status, 403, "Wrong device must be 403")
    // Forbidden/unknown action ("go", "push", "stop", "9") -> ok:false
    for (const bad of ["go", "push", "stop", "9"]) {
      const rBad = await (await callAnswer(sOwner1.cookie, { endpoint: epA, key: modNeed.key, action: bad })).json() as { ok: boolean; url?: string }
      eq(rBad.ok, false, `Action '${bad}' must be rejected`)
      eq(rBad.url, "/ichor/15", `Rejected action '${bad}' returns need url`)
    }
    eq((await callAnswer(sOwner1.cookie, { endpoint: epA, key: modNeed.key, action: "0", actor: sOwner2.me.id })).status,
      400, "A notification cannot supply an actor")
    // Valid action "0" -> picks a/m2 via act()!
    const rModOk = await (await callAnswer(sOwner1.cookie, { endpoint: epA, key: modNeed.key, action: "0" })).json() as { ok: boolean }
    eq(rModOk.ok, true, "Model answer should succeed")
    eq(store.get("quest", qAnsMod.id)?.instead?.party, "a/m2", "act('model') must set quest.instead.party")
    // Second tap on now-closed need -> { ok: false, url }
    const rModClosed = await (await callAnswer(sOwner1.cookie, { endpoint: epA, key: modNeed.key, action: "0" })).json() as { ok: boolean; url?: string }
    eq(rModClosed.ok, false, "Closed need must return ok:false")
    const choices = store.get("quest", qAnsMod.id)?.events?.filter(e => e.decision) ?? []
    eq(choices.length, 1, "One notification choice survived the repeated tap")
    eq(choices[0]?.decision?.actor.id, sOwner1.me.id, "Only the device owner chose the model")
    eq(choices[0]?.decision?.action, "model", "Model choice recorded")
    eq(rModClosed.url, "/ichor/15", "Closed need returns quest URL")

    // 13b. Stuck quest "Try again" via answer route
    const qAnsStuck = store.save("quest", {
      id: "q-ans-stuck", n: 16, project: p1.id, title: "Stuck work", goal: "g", state: "stuck", round: 1, at: clock,
      events: [{ at: clock, what: "stuck" }],
    })
    const stuckNeed = push.currentNeeds().find(n => n.quest === qAnsStuck.id)!
    const rStuckOk = await (await callAnswer(sOwner1.cookie, { endpoint: epA, key: stuckNeed.key, action: "0" })).json() as { ok: boolean }
    eq(rStuckOk.ok, true, "Stuck 'Try again' answer should succeed")
    const afterAgain = store.get("quest", qAnsStuck.id)?.state
    need(afterAgain === "posted" || afterAgain === "planning", `act('again') must resume stuck quest, got ${afterAgain}`)

    // 13c. God question "say" via answer route + second tap does nothing twice!
    const mAsk = store.save("message", {
      id: "m-ans-ask", project: p1.id, from: "god", text: "Dark or light?", asks: true, answers: ["Dark", "Light"], at: Date.now() - 1_000,
    })
    const askNeed = push.currentNeeds().find(n => n.message === mAsk.id)!
    eq(askNeed.url, "/#inbox/m-ans-ask", "Owner notification points to the question")
    const beforeMsgs = store.all("message").length
    const action = push.decide({
      now: clock, device: devBase(), needs: [askNeed], seen: new Map([[askNeed.key, clock - 120_000]]), told: [],
    }).send!.payload.actions![1]!.action
    const rSay1 = await (await callAnswer(sOwner1.cookie, { endpoint: epA, key: askNeed.key, action })).json() as { ok: boolean }
    eq(rSay1.ok, true, "Say answer should succeed")
    eq(store.all("message").length, beforeMsgs + 1, "Say answer creates exactly one message")
    const replyMsg = store.get("message", auth.sha(`push-answer:${askNeed.key}`).slice(0, 24))
    need(replyMsg?.re?.message === mAsk.id && replyMsg.text === "Light" && replyMsg.from === "you", `Deterministic reply message wrong: ${JSON.stringify(replyMsg)}`)
    // Second tap does nothing twice!
    const rSay2 = await (await callAnswer(sOwner1.cookie, { endpoint: epA, key: askNeed.key, action })).json() as { ok: boolean; url?: string }
    eq(rSay2.ok, false, "Second tap on say must return ok:false")
    eq(store.all("message").length, beforeMsgs + 1, "Second tap must not create a second message")

    // 13d. Asking / push? quests have NO answers, so /push/answer NEVER executes go or push!
    const qPlan = store.save("quest", { id: "q-no-go", n: 17, project: p1.id, title: "Plan only", goal: "g", state: "asking", round: 1, at: clock })
    const planNeed = push.currentNeeds().find(n => n.quest === qPlan.id)!
    const rPlan = await (await callAnswer(sOwner1.cookie, { endpoint: epA, key: planNeed.key, action: "0" })).json() as { ok: boolean; url?: string }
    eq(rPlan.ok, false, "Plan approval cannot be done via /push/answer")
    eq(store.get("quest", qPlan.id)?.state, "asking", "Plan quest state must remain asking")
  }

  // Scenario 14: 30-day cleanup clears settled rows in push_seen & push_told, preserves open needs
  {
    const openNeed = push.currentNeeds()[0]!
    need(!!openNeed, "Expected at least one open need (q-no-go)")
    const now30 = clock + 31 * 86_400_000
    await push.flushOnce(now30, recordSend)
    need(!pushSeen.get(`q-fast:plan::${Date.UTC(2026, 5, 10, 12, 0, 0)}`), "Old settled push_seen row was not cleared after 30 days")
    need(!!pushSeen.get(openNeed.key), "Still-open need must NOT be cleared from push_seen after 30 days")
  }

  // Scenario 15: ICHOR_PUSH_WAIT_MS only works with ICHOR_EMPTY and never changes normal WAIT_MS
  {
    const prevEmpty = process.env.ICHOR_EMPTY
    const prevWait = process.env.ICHOR_PUSH_WAIT_MS
    try {
      delete process.env.ICHOR_EMPTY
      process.env.ICHOR_PUSH_WAIT_MS = "3000"
      eq(push.WAIT_MS, 120_000, "WAIT_MS stays 2 minutes")
      eq(push.effectiveWaitMs(), 120_000, "ICHOR_PUSH_WAIT_MS must be ignored without ICHOR_EMPTY")
      process.env.ICHOR_EMPTY = "1"
      eq(push.effectiveWaitMs(), 3000, "ICHOR_PUSH_WAIT_MS works with ICHOR_EMPTY")
      process.env.ICHOR_PUSH_WAIT_MS = "100"
      eq(push.effectiveWaitMs(), 120_000, "Too-small ICHOR_PUSH_WAIT_MS falls back to WAIT_MS")
      process.env.ICHOR_PUSH_WAIT_MS = "999999"
      eq(push.effectiveWaitMs(), 120_000, "Too-large ICHOR_PUSH_WAIT_MS falls back to WAIT_MS")
      process.env.ICHOR_PUSH_WAIT_MS = "abc"
      eq(push.effectiveWaitMs(), 120_000, "Non-numeric ICHOR_PUSH_WAIT_MS falls back to WAIT_MS")
    } finally {
      if (prevEmpty === undefined) delete process.env.ICHOR_EMPTY
      else process.env.ICHOR_EMPTY = prevEmpty
      if (prevWait === undefined) delete process.env.ICHOR_PUSH_WAIT_MS
      else process.env.ICHOR_PUSH_WAIT_MS = prevWait
    }
  }

  // Scenario 16: Two different owner blocks in the same quest one after the other through flushOnce
  // (first 'disk is full' told and reminded, then solved, then 'Permission denied' -> must notify again!)
  {
    const tDisk = Date.UTC(2026, 7, 1, 12, 0, 0) // 2026-08-01 12:00 UTC
    // Stop q-no-go from Scenario 13d so only our quest is open
    const qOld = store.get("quest", "q-no-go")
    if (qOld) store.save("quest", { ...qOld, state: "stopped" })
    await push.flushOnce(tDisk - 60_000, recordSend)
    sent.length = 0

    const qOwn = store.save("quest", {
      id: "q-two-owner-blocks", n: 18, project: p1.id, title: "Two blocks", goal: "g", state: "working", round: 1, at: tDisk,
      why: "The disk is full on every server. Free some space.",
      events: [{ at: tDisk, what: "posted" }, { at: tDisk, what: "waits", cause: "owner", why: "The disk is full on every server. Free some space." }],
    })
    await push.flushOnce(tDisk, recordSend)
    await push.flushOnce(tDisk + 120_000, recordSend)
    const diskHit = sent.filter(s => s.endpoint === epA)
    eq(diskHit.length, 1, "First owner block (disk is full) must notify once after 2m")
    need(diskHit[0]!.payload.title.includes("free disk space"), `Expected disk title, got: ${diskHit[0]!.payload.title}`)
    sent.length = 0

    // Next morning reminder for disk block
    const tNextMorning = Date.UTC(2026, 7, 2, 7, 0, 0)
    await push.flushOnce(tNextMorning, recordSend)
    eq(sent.filter(s => s.endpoint === epA).length, 1, "First owner block reminds once next morning")
    sent.length = 0

    // Disk block is solved (no go/added/resumed person event, only "on")
    const tSolved = Date.UTC(2026, 7, 2, 10, 0, 0)
    store.save("quest", {
      ...qOwn,
      why: undefined,
      events: [...qOwn.events!, { at: tSolved, what: "on" }],
    })
    await push.flushOnce(tSolved, recordSend)
    sent.length = 0

    // Different owner block in the same quest: Permission denied -> MUST notify after 2m!
    const tGit = Date.UTC(2026, 7, 2, 11, 0, 0)
    const qOwnGit = store.save("quest", {
      ...qOwn,
      why: "Git waits: Permission denied (publickey).",
      events: [...qOwn.events!, { at: tSolved, what: "on" }, { at: tGit, what: "waits", cause: "owner", why: "Git waits: Permission denied (publickey)." }],
    })
    await push.flushOnce(tGit, recordSend)
    await push.flushOnce(tGit + 120_000, recordSend)
    const gitHit = sent.filter(s => s.endpoint === epA)
    eq(gitHit.length, 1, "Second different owner block (Permission denied) in the same quest must notify after 2m")
    need(gitHit[0]!.payload.title.includes("fix project access"), `Expected git access title, got: ${gitHit[0]!.payload.title}`)
    sent.length = 0

    // Same block kind (git-access) repeating after a temporary clear without person action stays quiet
    const tGitRetry = Date.UTC(2026, 7, 2, 12, 0, 0)
    store.save("quest", {
      ...qOwnGit,
      why: undefined,
      events: [...qOwnGit.events!, { at: tGit + 300_000, what: "on" }],
    })
    await push.flushOnce(tGit + 300_000, recordSend)
    sent.length = 0
    store.save("quest", {
      ...qOwnGit,
      why: "Git waits: fatal: Authentication failed for 'https://example.invalid/i.git'",
      events: [...qOwnGit.events!, { at: tGit + 300_000, what: "on" }, { at: tGitRetry, what: "waits", cause: "owner" }],
    })
    await push.flushOnce(tGitRetry, recordSend)
    await push.flushOnce(tGitRetry + 120_000, recordSend)
    eq(sent.filter(s => s.endpoint === epA).length, 0, "Repeating same owner block kind (git-access) must not notify again")

    store.save("quest", { ...qOwnGit, state: "stopped", why: undefined })
    await push.flushOnce(tGitRetry + 180_000, recordSend)
    sent.length = 0
  }

  // Scenario 17: Money month limit & past due across two months through flushOnce
  // (25 June told, 26 June reminded -> 22 July reached again (< 30d) must notify!)
  {
    const jun25 = Date.UTC(2027, 5, 25, 12, 0, 0)
    const jun26 = Date.UTC(2027, 5, 26, 7, 0, 0)
    const jun27 = Date.UTC(2027, 5, 27, 12, 0, 0)
    const jul22 = Date.UTC(2027, 6, 22, 12, 0, 0)
    const jul23 = Date.UTC(2027, 6, 23, 7, 0, 0)
    const rentBase = { on: true, most: 2, day_usd: 1, month_usd: 10, cpu: 4, memory_gb: 8, disk_gb: 20, idle_min: 10, delete_days: 3 }

    const qRentWait = store.save("quest", {
      id: "q-rent-months", n: 19, project: p1.id, title: "Waiting for rented server", goal: "g", state: "working", round: 1, at: jun25,
      events: [{ at: jun25, what: "posted" }, { at: jun25, what: "waits", cause: "room" }],
    })

    // 17a. Month limit hit on 25 June -> told on 25 June, reminded on 26 June
    store.save("settings", {
      id: "main",
      rent: rentBase,
      rent_state: { at: jun25, day_usd: 0.5, month_usd: 10, why: "The limit for this month (10 USD) is used up.", owner: true },
    })
    await push.flushOnce(jun25, recordSend)
    await push.flushOnce(jun25 + 120_000, recordSend)
    eq(sent.filter(s => s.endpoint === epA).length, 1, "June month limit must notify on 25 June")
    sent.length = 0

    await push.flushOnce(jun26, recordSend)
    eq(sent.filter(s => s.endpoint === epA).length, 1, "June month limit must remind once on 26 June")
    sent.length = 0

    // Still in June on 27 June -> quiet!
    store.save("settings", {
      id: "main",
      rent: rentBase,
      rent_state: { at: jun27, day_usd: 0.5, month_usd: 10, why: "The limit for this month (10 USD) is used up.", owner: true },
    })
    await push.flushOnce(jun27 + 5 * 60_000, recordSend)
    eq(sent.filter(s => s.endpoint === epA).length, 0, "June month limit stays quiet after reminder")

    // 22 July (< 30 days after 26 June; even without an intervening clear) -> MUST notify for July!
    store.save("settings", {
      id: "main",
      rent: rentBase,
      rent_state: { at: jul22, day_usd: 0.5, month_usd: 10, why: "The limit for this month (10 USD) is used up.", owner: true },
    })
    await push.flushOnce(jul22, recordSend)
    eq(sent.filter(s => s.endpoint === epA && !s.payload.close).length, 0, "July month limit waits 2m before alerting")
    sent.length = 0
    await push.flushOnce(jul22 + 120_000, recordSend)
    const julHit = sent.filter(s => s.endpoint === epA && !s.payload.close)
    eq(julHit.length, 1, "July month limit on 22 July must notify even within 30 days of June reminder")
    need(julHit[0]!.payload.title.includes("monthly rented server limit"), `Expected month limit title, got: ${julHit[0]!.payload.title}`)
    sent.length = 0

    await push.flushOnce(jul23, recordSend)
    eq(sent.filter(s => s.endpoint === epA && !s.payload.close).length, 1, "July month limit reminds once on 23 July")
    sent.length = 0

    // 17b. Past due told & reminded in August, paid (cleared), then past due again in August (via since) and September (via period)
    const aug10 = Date.UTC(2027, 7, 10, 12, 0, 0)
    const aug11 = Date.UTC(2027, 7, 11, 7, 0, 0)
    const aug12 = Date.UTC(2027, 7, 12, 12, 0, 0)
    const aug20 = Date.UTC(2027, 7, 20, 12, 0, 0)
    const sep05 = Date.UTC(2027, 8, 5, 12, 0, 0)

    store.save("settings", {
      id: "main",
      rent: rentBase,
      rent_state: { at: aug10, day_usd: 0, month_usd: 0, why: "The account at Agent 37 is past due.", owner: true, since: aug10 },
    })
    await push.flushOnce(aug10, recordSend)
    sent.length = 0
    await push.flushOnce(aug10 + 120_000, recordSend)
    eq(sent.filter(s => s.endpoint === epA && !s.payload.close).length, 1, "First past-due must notify on 10 Aug")
    sent.length = 0

    await push.flushOnce(aug11, recordSend)
    eq(sent.filter(s => s.endpoint === epA && !s.payload.close).length, 1, "First past-due reminds once on 11 Aug")
    sent.length = 0

    // Paid on 12 Aug -> cleared; past due again on 20 Aug (same month, new since) -> must notify!
    store.save("settings", { id: "main", rent: rentBase, rent_state: { at: aug12, day_usd: 0, month_usd: 0 } })
    await push.flushOnce(aug12, recordSend)
    sent.length = 0

    store.save("settings", {
      id: "main",
      rent: rentBase,
      rent_state: { at: aug20, day_usd: 0, month_usd: 0, why: "The account at Agent 37 is past due.", owner: true, since: aug20 },
    })
    await push.flushOnce(aug20, recordSend)
    sent.length = 0
    await push.flushOnce(aug20 + 120_000, recordSend)
    eq(sent.filter(s => s.endpoint === epA && !s.payload.close).length, 1, "Second past-due occurrence after being paid must notify")
    sent.length = 0

    // Also past due in next month without explicit since -> period fallback separates months!
    store.save("settings", {
      id: "main",
      rent: rentBase,
      rent_state: { at: sep05, day_usd: 0, month_usd: 0, why: "The account at Agent 37 is past due.", owner: true },
    })
    await push.flushOnce(sep05, recordSend)
    sent.length = 0
    await push.flushOnce(sep05 + 120_000, recordSend)
    eq(sent.filter(s => s.endpoint === epA && !s.payload.close).length, 1, "Past due in next month (without since) must notify")
    sent.length = 0

    store.save("quest", { ...qRentWait, state: "stopped" })
    store.save("settings", { id: "main", rent: { ...rentBase, on: false } })
  }

  push.stop()
  console.log("All push-when tests passed: 2m settle, bundling, sequential, reminders, quiet night summary, DST clock change, two devices, 30m model limit, close + Apple/cap limits, v1->v2 migration, guests, /push/answer, 30-day cleanup, sequential owner blocks, and multi-month money limits.")
} catch (e) {
  console.error(e instanceof Error ? e.stack ?? e.message : e)
  code = 1
}

rmSync(tmp, { recursive: true, force: true })
process.exit(code)
