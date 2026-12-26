/**
 * Regression tests for Quest 18 Task 7:
 * 1. checkTakeLimit refunds on VoiceRetryError (200 retries of a 12 s piece as guest & owner stay accepted; real limits stay)
 * 2. Real Retry-After up to 3600 s, server-side long cooldown refuses immediately without hitting proxy,
 *    short 429 keeps quick retry, quota_exhausted / >30 s marks used: true with exact message
 * 3. Persistent late voice jobs on Media (oldest first, one at a time, resumes across restart, waits as service says,
 *    7-day expiry, guest never receives voice field, never writes words twice)
 * 4. Late words reach the God (open & unread -> updates old message; done or currently reading -> one new open note)
 * 5. Real built-in vocabulary + words.ts rules leave favicon.ico, 'an ico file', 'Intel i-core', links, paths, code,
 *    and ordinary EN/PT sentences (core, icon, eco, eye) intact while 'itcher' becomes 'Ichor'.
 */
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { fakeTs } from "../fake-ts.ts"
import { right, type Word } from "../../src/words.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

async function runEval(script: string, env: Record<string, string>): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, "-e", script], {
    cwd: `${import.meta.dir}/../..`,
    stdout: "pipe",
    stderr: "pipe",
    env,
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { exitCode, stdout, stderr }
}

const onlyArgIdx = process.argv.indexOf("--only")
const only = onlyArgIdx >= 0 ? process.argv[onlyArgIdx + 1] : undefined
const runSection = (id: string) => !only || only === id

async function freePort(): Promise<number> {
  return await new Promise((ok, fail) => {
    const s = createServer()
    s.once("error", fail)
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address()
      const p = typeof addr === "object" && addr ? addr.port : 0
      s.close(() => ok(p))
    })
  })
}

function makeWav(seconds: number, amplitude = 0.25): Uint8Array {
  const sampleRate = 16_000
  const frames = Math.round(seconds * sampleRate)
  const dataSize = frames * 2
  const buf = new ArrayBuffer(44 + dataSize)
  const view = new DataView(buf)
  const writeStr = (off: number, s: string) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)) }
  writeStr(0, "RIFF")
  view.setUint32(4, 36 + dataSize, true)
  writeStr(8, "WAVE")
  writeStr(12, "fmt ")
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeStr(36, "data")
  view.setUint32(40, dataSize, true)
  for (let i = 0; i < frames; i++) {
    const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * amplitude * 32767)
    view.setInt16(44 + i * 2, val, true)
  }
  return new Uint8Array(buf)
}

// =========================================================================
// SECTION 1: 200 retries of a 12 s piece on 429 Retry-After 864 (guest & owner),
//            proxy called only once during cooldown, real retry & used: true,
//            plus real length/piece limits still enforced when pieces succeed.
// =========================================================================
if (runSection("1")) {
  const home = mkdtempSync("/tmp/ichor-vq-s1-")
  let proxyCalls = 0
  let proxyMode: "quota" | "ok" = "quota"
  const fakeStt = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r) {
      if (new URL(r.url).pathname !== "/v1/audio/transcriptions") return new Response("not found", { status: 404 })
      proxyCalls++
      await r.formData()
      if (proxyMode === "quota") {
        return Response.json(
          { error: { code: "quota_exhausted", message: "Quota exhausted" } },
          { status: 429, headers: { "retry-after": "864" } },
        )
      }
      return Response.json({
        text: "ok",
        language: "english",
        segments: [{ text: "ok", no_speech_prob: 0.02, avg_logprob: -0.2, compression_ratio: 1.0 }],
      })
    },
  })

  try {
    // Run in a fresh Bun subprocess so module-level cooldown/takes start clean.
    const script = `
      import { transcribePiece, VoiceBadError, VoiceRetryError } from "./src/speech.ts"
      import { save } from "./src/store.ts"

      const wav12s = (() => {
        const sr = 16000, frames = 12 * sr, dataSize = frames * 2
        const buf = new ArrayBuffer(44 + dataSize), view = new DataView(buf)
        const w = (o, s) => { for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i)) }
        w(0, "RIFF"); view.setUint32(4, 36 + dataSize, true); w(8, "WAVE"); w(12, "fmt ")
        view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
        view.setUint32(24, sr, true); view.setUint32(28, sr * 2, true); view.setUint16(32, 2, true)
        view.setUint16(34, 16, true); w(36, "data"); view.setUint32(40, dataSize, true)
        for (let i = 0; i < frames; i++) view.setInt16(44 + i * 2, Math.round(Math.sin((2 * Math.PI * 440 * i) / sr) * 0.25 * 32767), true)
        return new Uint8Array(buf)
      })()

      const owner = { id: "u-owner", owner: true, session: "s1" }
      const guest = { id: "u-guest", owner: false, session: "s2" }
      save("project", { id: "p1", name: "Orion", url: "https://example.invalid/o.git", branch: "main", rule: "any", servers: [], push: "ask", models: {}, members: ["u-guest"] })

      const check = async (me, take, opts) => {
        let lastErr
        for (let i = 1; i <= 200; i++) {
          try {
            await transcribePiece(wav12s, { me, take, n: 0, ...opts })
            throw new Error("Expected VoiceRetryError on try " + i)
          } catch (e) {
            if (!(e instanceof VoiceRetryError)) {
              throw new Error((me.owner ? "owner" : "guest") + " failed on try " + i + ": " + e.constructor.name + ": " + e.message)
            }
            lastErr = e
          }
        }
        return { retry: lastErr.retry, used: lastErr.used, message: lastErr.message }
      }

      const gRes = await check(guest, "a".repeat(24), { project: "p1" })
      const oRes = await check(owner, "b".repeat(24), {})
      console.log(JSON.stringify({ gRes, oRes }))
    `
    const run = await runEval(script, {
      PATH: process.env.PATH!,
      HOME: home,
      ICHOR_HOME: home,
      SPEECH: JSON.stringify({ url: `http://127.0.0.1:${fakeStt.port}/v1`, token: "tok" }),
    })
    if (run.exitCode !== 0) {
      throw new Error(`Section 1 retry subprocess failed:\n${run.stderr}${run.stdout}`)
    }
    const { gRes, oRes } = JSON.parse(run.stdout.trim()) as {
      gRes: { retry: number; used?: boolean; message: string }
      oRes: { retry: number; used?: boolean; message: string }
    }
    need(proxyCalls === 1, `Proxy must be asked only once while cooldown runs, got ${proxyCalls} calls`)
    need(gRes.retry >= 860 && gRes.retry <= 864, `Guest retry should be ~864, got ${gRes.retry}`)
    need(oRes.retry >= 860 && oRes.retry <= 864, `Owner retry should be ~864, got ${oRes.retry}`)
    need(gRes.used === true && oRes.used === true, `Expected used: true, got guest=${gRes.used} owner=${oRes.used}`)
    const expectedMsg = "The speech service has reached its limit for now. Your recording is safe and the text comes by itself in about 15 minutes."
    need(gRes.message === expectedMsg, `Unexpected guest message: ${JSON.stringify(gRes.message)}`)
    need(oRes.message === expectedMsg, `Unexpected owner message: ${JSON.stringify(oRes.message)}`)

    // Also verify real limits STILL apply when pieces succeed!
    proxyMode = "ok"
    const limitScript = `
      import { transcribePiece, VoiceBadError } from "./src/speech.ts"
      import { save } from "./src/store.ts"

      const make = (sec) => {
        const sr = 16000, frames = Math.round(sec * sr), dataSize = frames * 2
        const buf = new ArrayBuffer(44 + dataSize), view = new DataView(buf)
        const w = (o, s) => { for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i)) }
        w(0, "RIFF"); view.setUint32(4, 36 + dataSize, true); w(8, "WAVE"); w(12, "fmt ")
        view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
        view.setUint32(24, sr, true); view.setUint32(28, sr * 2, true); view.setUint16(32, 2, true)
        view.setUint16(34, 16, true); w(36, "data"); view.setUint32(40, dataSize, true)
        for (let i = 0; i < frames; i++) view.setInt16(44 + i * 2, Math.round(Math.sin((2 * Math.PI * 440 * i) / sr) * 0.25 * 32767), true)
        return new Uint8Array(buf)
      }
      const wav12s = make(12)
      const wav1s = make(1)
      const owner = { id: "u-owner", owner: true, session: "s1" }
      const guest = { id: "u-guest", owner: false, session: "s2" }
      save("project", { id: "p1", name: "Orion", url: "https://example.invalid/o.git", branch: "main", rule: "any", servers: [], push: "ask", models: {}, members: ["u-guest"] })

      // Guest length limit: 25 x 12 s = 300 s OK, 26th -> VoiceBadError
      let guestLenAt = -1
      for (let i = 1; i <= 27; i++) {
        try { await transcribePiece(wav12s, { me: guest, take: "1".repeat(24), n: i, project: "p1" }) }
        catch (e) { if (e instanceof VoiceBadError) { guestLenAt = i; break } throw e }
      }
      // Guest count limit: 120 x 1 s OK, 121st -> VoiceBadError
      let guestCntAt = -1
      for (let i = 1; i <= 122; i++) {
        try { await transcribePiece(wav1s, { me: guest, take: "2".repeat(24), n: i, project: "p1" }) }
        catch (e) { if (e instanceof VoiceBadError) { guestCntAt = i; break } throw e }
      }
      // Owner length limit: 150 x 12 s = 1800 s OK, 151st -> VoiceBadError
      let ownerLenAt = -1
      for (let i = 1; i <= 152; i++) {
        try { await transcribePiece(wav12s, { me: owner, take: "3".repeat(24), n: i }) }
        catch (e) { if (e instanceof VoiceBadError) { ownerLenAt = i; break } throw e }
      }
      console.log(JSON.stringify({ guestLenAt, guestCntAt, ownerLenAt }))
    `
    const limRun = await runEval(limitScript, {
      PATH: process.env.PATH!,
      HOME: home,
      ICHOR_HOME: home,
      SPEECH: JSON.stringify({ url: `http://127.0.0.1:${fakeStt.port}/v1`, token: "tok" }),
    })
    if (limRun.exitCode !== 0) {
      throw new Error(`Section 1 limit subprocess failed:\n${limRun.stderr}${limRun.stdout}`)
    }
    const lims = JSON.parse(limRun.stdout.trim()) as { guestLenAt: number; guestCntAt: number; ownerLenAt: number }
    need(lims.guestLenAt === 26, `Expected guest length limit at 26th answered 12 s piece, got ${lims.guestLenAt}`)
    need(lims.guestCntAt === 121, `Expected guest count limit at 121st answered 1 s piece, got ${lims.guestCntAt}`)
    need(lims.ownerLenAt === 151, `Expected owner length limit at 151st answered 12 s piece, got ${lims.ownerLenAt}`)
    console.log("Section 1 passed: 200 retries accepted for guest & owner (1 proxy call), real limits enforced (26/121/151).")
  } finally {
    fakeStt.stop(true)
    rmSync(home, { recursive: true, force: true })
  }
}

// =========================================================================
// SECTION 2: HTTP POST /voice real Retry-After up to 3600 s, short 429 quick retry,
//            long cooldown refuses immediately with remaining time & used: true.
// =========================================================================
if (runSection("2")) {
  const home = mkdtempSync("/tmp/ichor-vq-s2-")
  const port = await freePort()
  const baseUrl = `http://127.0.0.1:${port}`
  let sttMode: "short-once" | "short-5" | "long-45" | "quota-864" | "cap-7200" = "short-once"
  let shortRemaining = 1
  let sttCalls = 0

  const fakeStt = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r) {
      if (new URL(r.url).pathname !== "/v1/audio/transcriptions") return new Response("not found", { status: 404 })
      sttCalls++
      await r.formData()
      if (sttMode === "short-once" && shortRemaining > 0) {
        shortRemaining--
        return new Response("Busy", { status: 429, headers: { "retry-after": "1" } })
      }
      if (sttMode === "short-5") {
        return new Response("Busy", { status: 429, headers: { "retry-after": "5" } })
      }
      if (sttMode === "long-45") {
        return new Response("Rate limit", { status: 429, headers: { "retry-after": "45" } })
      }
      if (sttMode === "quota-864") {
        return Response.json(
          { error: { code: "quota_exhausted", message: "Quota exhausted" } },
          { status: 429, headers: { "retry-after": "864" } },
        )
      }
      if (sttMode === "cap-7200") {
        return Response.json(
          { code: "quota_exhausted" },
          { status: 429, headers: { "retry-after": "7200" } },
        )
      }
      return Response.json({
        text: "quick retry worked",
        language: "english",
        segments: [{ text: "quick retry worked", no_speech_prob: 0.02, avg_logprob: -0.2, compression_ratio: 1.0 }],
      })
    },
  })

  const spawnApp = () => Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: `${import.meta.dir}/../..`,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH!,
      HOME: home,
      ICHOR_HOME: home,
      ICHOR_HOST: "127.0.0.1",
      ICHOR_PORT: String(port),
      ICHOR_ORIGIN: baseUrl,
      ICHOR_OWNER: "owner@example.invalid",
      ICHOR_EMPTY: "1",
      SPEECH: JSON.stringify({ url: `http://127.0.0.1:${fakeStt.port}/v1`, token: "tok" }),
    },
  })

  const waitHealthy = async (p: ReturnType<typeof Bun.spawn>) => {
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      if (await fetch(`${baseUrl}/health`).then(r => r.ok, () => false)) return
      need(p.exitCode === null, "Ichor exited before becoming healthy")
      await Bun.sleep(25)
    }
    throw new Error("Ichor failed to become healthy within 30 s")
  }

  let app = spawnApp()
  try {
    await waitHealthy(app)
    const key = readFileSync(`${home}/key`, "utf8").trim()
    const cookieOf = (r: Response, name: string) => r.headers.getSetCookie().find(c => c.startsWith(`${name}=`))?.split(";")[0] ?? ""
    const ownerCookie = cookieOf(await fetch(`${baseUrl}/open/${key}`, { redirect: "manual" }), "ichor")
    need(ownerCookie, "Owner sign-in failed")

    const wav = makeWav(1.0)
    const postVoice = (n: number, early = 0) => fetch(`${baseUrl}/voice?take=${"d".repeat(24)}&n=${n}&early=${early}`, {
      method: "POST",
      headers: { cookie: ownerCookie, origin: baseUrl, "content-type": "audio/wav" },
      body: wav as BodyInit,
    })

    // 2a. Short 429 (Retry-After: 1) keeps quick retry and succeeds
    sttMode = "short-once"
    shortRemaining = 1
    const rQuick = await postVoice(0)
    need(rQuick.ok && ((await rQuick.json()) as { text: string }).text === "quick retry worked", `Short 429 quick retry failed: ${rQuick.status}`)

    // 2b. Short 429 (Retry-After: 5) returns retry: 5 without used: true
    sttMode = "short-5"
    const rShort5 = await postVoice(1)
    const bShort5 = await rShort5.json() as { wrong?: string; retry?: number; used?: boolean }
    need(rShort5.status === 429 && bShort5.retry === 5 && !bShort5.used, `Short 429 should return retry: 5 without used: ${JSON.stringify(bShort5)}`)

    // 2c. Quota exhausted with Retry-After: 864 -> returns retry: 864, used: true, exact sentence, and caches cooldown
    sttMode = "quota-864"
    sttCalls = 0
    const rQuota1 = await postVoice(2)
    const bQuota1 = await rQuota1.json() as { wrong?: string; retry?: number; used?: boolean }
    const hdrQuota1 = Number(rQuota1.headers.get("retry-after"))
    need(rQuota1.status === 429, `Expected 429, got ${rQuota1.status}`)
    need(bQuota1.retry === 864 && hdrQuota1 === 864, `Expected retry=864 & Retry-After=864, got body=${JSON.stringify(bQuota1)} hdr=${hdrQuota1}`)
    need(bQuota1.used === true, `Expected used: true, got ${JSON.stringify(bQuota1)}`)
    need(
      bQuota1.wrong === "The speech service has reached its limit for now. Your recording is safe and the text comes by itself in about 15 minutes.",
      `Unexpected quota message: ${JSON.stringify(bQuota1.wrong)}`,
    )
    need(sttCalls === 1, `Expected 1 proxy call, got ${sttCalls}`)

    // Subsequent calls (both normal and early=1) refuse at once without hitting proxy
    await Bun.sleep(1_100)
    const t0 = Date.now()
    const rQuota2 = await postVoice(2, 0)
    const rQuota3 = await postVoice(3, 1)
    const elapsed = Date.now() - t0
    const bQuota2 = await rQuota2.json() as { wrong?: string; retry?: number; used?: boolean }
    const bQuota3 = await rQuota3.json() as { wrong?: string; retry?: number; used?: boolean }
    need(sttCalls === 1, `Proxy must NOT be called during active cooldown, got ${sttCalls} calls`)
    need(elapsed < 500, `Server cooldown refusal should be immediate, took ${elapsed} ms`)
    need(rQuota2.status === 429 && bQuota2.used === true && typeof bQuota2.retry === "number" && bQuota2.retry <= 863 && bQuota2.retry >= 858,
      `Cooldown follow-up should return remaining time & used: true, got ${JSON.stringify(bQuota2)}`)
    need(rQuota3.status === 429 && bQuota3.used === true && typeof bQuota3.retry === "number" && bQuota3.retry <= 863 && bQuota3.retry >= 858,
      `Early cooldown follow-up should return remaining time & used: true, got ${JSON.stringify(bQuota3)}`)

    // 2d. Verify cap at 3600 s (7200 -> 3600) and Retry-After > 30 s (45 -> used: true, 1 minute)
    const probeRetry = async (mode: "cap-7200" | "long-45") => {
      sttMode = mode
      const h = mkdtempSync("/tmp/ichor-vq-s2p-")
      try {
        const res = await runEval(`
          import { transcribePiece, VoiceRetryError } from "./src/speech.ts"
          const sr = 16000, frames = sr, dataSize = frames * 2
          const buf = new ArrayBuffer(44 + dataSize), view = new DataView(buf)
          const w = (o, s) => { for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i)) }
          w(0, "RIFF"); view.setUint32(4, 36 + dataSize, true); w(8, "WAVE"); w(12, "fmt ")
          view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
          view.setUint32(24, sr, true); view.setUint32(28, sr * 2, true); view.setUint16(32, 2, true)
          view.setUint16(34, 16, true); w(36, "data"); view.setUint32(40, dataSize, true)
          for (let i = 0; i < frames; i++) view.setInt16(44 + i * 2, Math.round(Math.sin((2 * Math.PI * 440 * i) / sr) * 0.25 * 32767), true)
          try {
            await transcribePiece(new Uint8Array(buf), { me: { id: "u", owner: true, session: "" }, take: "e".repeat(24), n: 0 })
          } catch (e) {
            if (e instanceof VoiceRetryError) console.log(JSON.stringify({ retry: e.retry, used: e.used, wrong: e.message }))
            else throw e
          }
        `, {
          PATH: process.env.PATH!,
          HOME: h,
          ICHOR_HOME: h,
          SPEECH: JSON.stringify({ url: `http://127.0.0.1:${fakeStt.port}/v1`, token: "tok" }),
        })
        need(res.exitCode === 0, `probe ${mode} failed: ${res.stderr}${res.stdout}`)
        return JSON.parse(res.stdout.trim()) as { retry: number; used: boolean; wrong: string }
      } finally {
        rmSync(h, { recursive: true, force: true })
      }
    }

    const bCap = await probeRetry("cap-7200")
    need(bCap.retry === 3600 && bCap.used === true, `Expected cap at 3600 with used: true, got ${JSON.stringify(bCap)}`)
    need(
      bCap.wrong === "The speech service has reached its limit for now. Your recording is safe and the text comes by itself in about 60 minutes.",
      `Unexpected 60-min message: ${JSON.stringify(bCap.wrong)}`,
    )

    const bLong = await probeRetry("long-45")
    need(bLong.retry === 45 && bLong.used === true, `Expected >30 s wait to mark used: true, got ${JSON.stringify(bLong)}`)
    need(
      bLong.wrong === "The speech service has reached its limit for now. Your recording is safe and the text comes by itself in about 1 minute.",
      `Unexpected 1-min message: ${JSON.stringify(bLong.wrong)}`,
    )

    console.log("Section 2 passed: short 429 quick retry, real Retry-After up to 3600 s, immediate cooldown refusal, used: true & message.")
  } finally {
    app.kill()
    await app.exited
    fakeStt.stop(true)
    rmSync(home, { recursive: true, force: true })
  }
}

// =========================================================================
// SECTION 3: Persistent late voice jobs across restart (oldest first, one at a time,
//            guest never receives voice field, never writes words twice).
// =========================================================================
if (runSection("3")) {
  const home = mkdtempSync("/tmp/ichor-vq-s3-")
  const port = await freePort()
  const baseUrl = `http://127.0.0.1:${port}`

  let sttMode: "quota" | "retry-once" | "ok" = "quota"
  let retryOnceLeft = 0
  let inFlight = 0
  let maxInFlight = 0
  const transcribedFiles: string[] = []

  const fakeStt = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r) {
      if (new URL(r.url).pathname !== "/v1/audio/transcriptions") return new Response("not found", { status: 404 })
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      try {
        const form = await r.formData()
        const file = form.get("file") as File | null
        const fname = file?.name ?? "unknown"
        if (sttMode === "quota") {
          return Response.json(
            { error: { code: "quota_exhausted" } },
            { status: 429, headers: { "retry-after": "864" } },
          )
        }
        if (sttMode === "retry-once" && retryOnceLeft > 0) {
          retryOnceLeft--
          return new Response("Busy", { status: 429, headers: { "retry-after": "1" } })
        }
        await Bun.sleep(120)
        transcribedFiles.push(fname)
        const text = fname.includes("first")
          ? "oldest recording on itcher"
          : fname.includes("third")
            ? "third after retry wait"
            : "second guest recording on terascale"
        return Response.json({ text })
      } finally {
        inFlight--
      }
    },
  })

  const ts = fakeTs()
  let asked = new URLSearchParams()
  let oauthUrl = ""
  const fakeOAuth = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r): Promise<Response> {
      const { pathname: path, search } = new URL(r.url)
      if (!path.startsWith("/oauth/")) return fetch(new Request(ts.url + path + search, r))
      if (path === "/oauth/userinfo") {
        return Response.json({ sub: "late-guest", email: "late@example.invalid", email_verified: true, name: "Sofia" })
      }
      const form = new URLSearchParams(await r.text())
      if (path !== "/oauth/token" || createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== asked.get("code_challenge")) {
        return new Response(null, { status: 400 })
      }
      const claims = { iss: oauthUrl, aud: "ichor", exp: Date.now() / 1000 + 60, sub: "late-guest", nonce: asked.get("nonce") }
      return Response.json({ access_token: "t", id_token: `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x` })
    },
  })
  oauthUrl = `http://127.0.0.1:${fakeOAuth.port}`

  const spawnApp = () => Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: `${import.meta.dir}/../..`,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH!,
      HOME: home,
      ICHOR_HOME: home,
      ICHOR_HOST: "127.0.0.1",
      ICHOR_PORT: String(port),
      ICHOR_ORIGIN: baseUrl,
      ICHOR_OWNER: "owner@example.invalid",
      ICHOR_EMPTY: "1",
      ...ts.env,
      TS_URL: oauthUrl,
      TS_OAUTH: JSON.stringify({ client_id: "ichor", client_secret: "secret" }),
      SPEECH: JSON.stringify({ url: `http://127.0.0.1:${fakeStt.port}/v1`, token: "tok" }),
    },
  })

  const waitHealthy = async (p: ReturnType<typeof Bun.spawn>) => {
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      if (await fetch(`${baseUrl}/health`).then(r => r.ok, () => false)) return
      need(p.exitCode === null, "Ichor exited before becoming healthy")
      await Bun.sleep(25)
    }
    throw new Error("Ichor failed to become healthy within 30 s")
  }

  const connectWs = (cookie: string) => {
    const told: any[] = []
    const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie, origin: baseUrl } } as never)
    ws.onmessage = e => told.push(JSON.parse(String(e.data)))
    return {
      told,
      async until<T>(what: string, find: (m: any) => T, ms = 15_000): Promise<NonNullable<T>> {
        for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(15)) {
          for (const m of told) { const hit = find(m); if (hit) return hit as NonNullable<T> }
        }
        throw new Error(what)
      },
      order: (order: string, x: object) => ws.send(JSON.stringify({ order, ...x })),
      close: () => ws.close(),
    }
  }

  async function persisted(what: string, check: () => boolean) {
    const end = Date.now() + 5000
    while (!check()) {
      need(Date.now() < end, what)
      await Bun.sleep(25)
    }
  }

  let app = spawnApp()
  try {
    await waitHealthy(app)
    const key = readFileSync(`${home}/key`, "utf8").trim()
    const cookieOf = (r: Response, name: string) => r.headers.getSetCookie().find(c => c.startsWith(`${name}=`))?.split(";")[0] ?? ""
    const ownerCookie = cookieOf(await fetch(`${baseUrl}/open/${key}`, { redirect: "manual" }), "ichor")
    need(ownerCookie, "Owner sign-in failed")

    const owner = connectWs(ownerCookie)
    await owner.until("hello", m => m.docs)
    owner.order("project", { url: "https://example.invalid/late.git", name: "Nova" })
    const proj = await owner.until("project", m => m.kind === "project" && m.doc?.name === "Nova" && m.doc)
    owner.order("people.add", { project: proj.id, email: "late@example.invalid" })
    await owner.until("nobody was added", m => (m.kind === "project" && (m.doc?.expected ?? m.set?.expected)?.length) || undefined)

    const gStart = await fetch(`${baseUrl}/auth/login`, { redirect: "manual" })
    const loginCookie = cookieOf(gStart, "ichor-login")
    asked = new URL(gStart.headers.get("location") ?? baseUrl).searchParams
    const gBack = await fetch(`${baseUrl}/auth/callback?code=1&state=${asked.get("state")}`, { redirect: "manual", headers: { cookie: loginCookie } })
    const guestCookie = cookieOf(gBack, "ichor")
    need(guestCookie, "Guest sign-in failed")
    const guest = connectWs(guestCookie)
    await guest.until("guest hello", m => m.docs)

    const wav = makeWav(1.0)
    // Upload first (older) recording as owner while proxy is exhausted
    const up1 = await fetch(`${baseUrl}/media?name=first.wav&project=${proj.id}&voice=later`, {
      method: "POST",
      headers: { cookie: ownerCookie, origin: baseUrl, "content-type": "audio/wav" },
      body: wav as BodyInit,
    })
    need(up1.ok, `Upload 1 failed: ${up1.status}`)
    const m1 = await up1.json() as { id: string; voice?: unknown }
    const msg1Id = "1".repeat(24)
    owner.order("say", { id: msg1Id, project: proj.id, text: "", media: [m1.id] })
    await owner.until("msg1 saved", m => m.got === msg1Id)

    await Bun.sleep(50)

    // Upload second (newer) recording as member while proxy is exhausted
    const up2 = await fetch(`${baseUrl}/media?name=second.wav&project=${proj.id}&voice=later`, {
      method: "POST",
      headers: { cookie: guestCookie, origin: baseUrl, "content-type": "audio/wav" },
      body: wav as BodyInit,
    })
    need(up2.ok, `Upload 2 failed: ${up2.status}`)
    const m2 = await up2.json() as { id: string; voice?: unknown }
    need(!("voice" in m2), `Guest POST /media response must not expose voice field: ${JSON.stringify(m2)}`)

    // Verify guest live feed does NOT expose `voice` on the Media doc!
    const guestMediaEvt = await guest.until("guest media event", m => m.kind === "media" && m.doc?.id === m2.id && m.doc)
    need(!("voice" in guestMediaEvt), `Guest WebSocket media doc must not expose voice field: ${JSON.stringify(guestMediaEvt)}`)

    const msg2Id = "2".repeat(24)
    guest.order("say", { id: msg2Id, project: proj.id, text: "", media: [m2.id] })
    await guest.until("msg2 saved", m => m.got === msg2Id)

    // Verify owner DOES see the persisted job on Media (proving it's stored on Media doc)
    const ownerMedia1 = await owner.until("owner media1 voice field", m => m.kind === "media" && m.doc?.id === m1.id && m.doc?.voice && m.doc)
    need(ownerMedia1.voice.since > 0 && ownerMedia1.voice.by, `Expected voice metadata on Media doc, got ${JSON.stringify(ownerMedia1)}`)

    owner.close()
    guest.close()

    await persisted("Queued jobs have not reached TerraScale", () =>
      !!ts.get("media", m1.id)?.voice && !!ts.get("media", m2.id)?.voice
      && !!ts.get("message", msg1Id) && !!ts.get("message", msg2Id),
    )

    // Kill and restart Ichor! Now proxy works -> open jobs MUST resume after restart, oldest first, one after the other!
    app.kill()
    await app.exited
    sttMode = "ok"
    maxInFlight = 0
    transcribedFiles.length = 0

    app = spawnApp()
    await waitHealthy(app)

    const owner2 = connectWs(ownerCookie)
    const hello2 = await owner2.until("owner2 hello", m => m.docs && m)
    const guest2 = connectWs(guestCookie)
    const gHello2 = await guest2.until("guest2 hello", m => m.docs && m)
    for (const dm of gHello2.docs.media as Record<string, unknown>[]) {
      need(!("voice" in dm), `Guest initial docs.media leaked voice field: ${JSON.stringify(dm)}`)
    }

    const waitMsgText = async (ws: ReturnType<typeof connectWs>, initialDocs: any[], id: string, want: string) => {
      const init = initialDocs.find(m => m.id === id)
      if (init?.text === want) return init
      return await ws.until(`msg ${id} text=${want}`, m => m.kind === "message" && (m.doc?.id ?? m.id) === id && (m.doc?.text ?? m.set?.text) === want, 8_000)
    }

    await waitMsgText(owner2, hello2.docs.message, msg1Id, "Oldest recording on Ichor")
    await waitMsgText(owner2, hello2.docs.message, msg2Id, "Second guest recording on TerraScale")

    need(transcribedFiles.length === 2, `Expected exactly 2 proxy transcriptions, got ${JSON.stringify(transcribedFiles)}`)
    need(transcribedFiles[0] === "first.wav" && transcribedFiles[1] === "second.wav",
      `Expected oldest first (first.wav then second.wav), got ${JSON.stringify(transcribedFiles)}`)
    need(maxInFlight === 1, `Late jobs must run one after the other (maxInFlight=1), got ${maxInFlight}`)

    owner2.close()
    guest2.close()

    await persisted("Completed jobs have not reached TerraScale", () =>
      !ts.get("media", m1.id)?.voice && !ts.get("media", m2.id)?.voice
      && ts.get("message", msg1Id)?.text === "Oldest recording on Ichor"
      && ts.get("message", msg2Id)?.text === "Second guest recording on TerraScale",
    )

    // Restart a SECOND time with an 8-day-old expired job in TerraScale:
    // completed jobs must NOT run twice, and the expired job must be dropped without hitting the proxy.
    app.kill()
    await app.exited
    ts.seed("media", {
      id: "expired_late_voice_doc",
      name: "expired.wav",
      type: "audio/wav",
      size: 100,
      by: "owner",
      at: Date.now() - 8 * 86_400_000,
      voice: { by: "owner", owner: true, since: Date.now() - 8 * 86_400_000 },
    })

    app = spawnApp()
    await waitHealthy(app)
    await Bun.sleep(400)
    need(transcribedFiles.length === 2, `Jobs ran again or expired job called proxy! Calls: ${JSON.stringify(transcribedFiles)}`)

    const owner3 = connectWs(ownerCookie)
    const hello3 = await owner3.until("owner3 hello", m => m.docs && m)
    const expiredDoc = hello3.docs.media.find((m: any) => m.id === "expired_late_voice_doc")
    need(expiredDoc && !expiredDoc.voice, `Expired 8-day-old late voice job was not cleared: ${JSON.stringify(expiredDoc)}`)
    const finalMsg1 = hello3.docs.message.find((m: any) => m.id === msg1Id)
    const finalMsg2 = hello3.docs.message.find((m: any) => m.id === msg2Id)
    need(finalMsg1?.text === "Oldest recording on Ichor", `msg1 altered or duplicated: ${JSON.stringify(finalMsg1)}`)
    need(finalMsg2?.text === "Second guest recording on TerraScale", `msg2 altered or duplicated: ${JSON.stringify(finalMsg2)}`)

    // Verify waiting as long as the service says (429 Retry-After: 1 -> waits ~1 s -> succeeds)
    sttMode = "retry-once"
    retryOnceLeft = 1
    const up3 = await fetch(`${baseUrl}/media?name=third.wav&project=${proj.id}&voice=later`, {
      method: "POST",
      headers: { cookie: ownerCookie, origin: baseUrl, "content-type": "audio/wav" },
      body: wav as BodyInit,
    })
    need(up3.ok, `Upload 3 failed: ${up3.status}`)
    const m3 = await up3.json() as { id: string }
    const msg3Id = "3".repeat(24)
    owner3.order("say", { id: msg3Id, project: proj.id, text: "", media: [m3.id] })
    await owner3.until("msg3 saved", m => m.got === msg3Id)
    await owner3.until("msg3 transcribed after retry", m => m.kind === "message" && (m.doc?.id ?? m.id) === msg3Id && (m.doc?.text ?? m.set?.text) === "Third after retry wait", 6_000)

    owner3.close()

    console.log("Section 3 passed: late jobs survive restart, run oldest-first one-by-one, wait Retry-After, hide voice from guests, never duplicate.")
  } finally {
    app.kill()
    await app.exited
    fakeStt.stop(true)
    fakeOAuth.stop(true)
    await ts.close()
    rmSync(home, { recursive: true, force: true })
  }
}

// =========================================================================
// SECTION 4: Late words reaching the God (open+unread updates old message;
//            done or currently reading creates ONE new open note in same chat).
// =========================================================================
if (runSection("4")) {
  const home = mkdtempSync("/tmp/ichor-vq-s4-")
  try {
    const script = `
      import * as god from "./src/god.ts"
      import * as voice from "./src/voice.ts"
      import { all, get, save } from "./src/store.ts"

      if (typeof voice.deliverText !== "function") {
        throw new Error("voice.deliverText is missing")
      }

      const models = {
        god: "claudeAgent/claude-opus-5-6:medium",
        leader: "claudeAgent/claude-opus-5-6:high",
        party: "claudeAgent/claude-opus-5-6:medium",
        judge: "claudeAgent/claude-opus-5-6:high",
        helper: "claudeAgent/claude-haiku-5-5:low",
      }
      const proj = save("project", {
        id: "p-late",
        name: "Orion",
        url: "https://example.invalid/orion.git",
        branch: "main",
        rule: "any",
        servers: [],
        push: "ask",
        models,
      })
      // 4a. Note is STILL OPEN and no turn is reading it -> updates old message in place, no extra note!
      const openMsg = god.wish(proj, { id: "a".repeat(24), text: "", by: "u-owner", media: ["m-open"] })
      const ok1 = voice.deliverText("m-open", "Deploy the fix now.")
      if (!ok1) throw new Error("4a: deliverText returned false")
      if (get("message", openMsg.id)?.text !== "Deploy the fix now.") {
        throw new Error("4a: open unread message was not updated: " + JSON.stringify(get("message", openMsg.id)))
      }
      if (all("message").filter(m => m.project === proj.id).length !== 1) {
        throw new Error("4a: should not create a new note when original is still open and unread")
      }
      // Idempotency
      voice.deliverText("m-open", "Deploy the fix now.")
      if (get("message", openMsg.id)?.text !== "Deploy the fix now.") {
        throw new Error("4a: duplicate delivery altered text")
      }

      // 4b. Note is ALREADY DONE in workspace chat -> creates ONE new open note for the God!
      const doneMsg = god.wish(proj, { id: "b".repeat(24), text: "", by: "u-owner", media: ["m-done"] })
      save("message", { ...doneMsg, note: "done", became: { kind: "answer" } })
      const beforeDoneCount = all("message").length
      voice.deliverText("m-done", "Late words for a done note.")
      voice.deliverText("m-done", "Late words for a done note.") // must never create twice!
      const afterDone = all("message")
      if (afterDone.length !== beforeDoneCount + 1) {
        throw new Error("4b: expected exactly 1 new note for done message, got delta=" + (afterDone.length - beforeDoneCount))
      }
      const newDoneNote = afterDone.find(m => m.text === "Late words for a done note.")
      if (!newDoneNote || newDoneNote.note !== "open" || newDoneNote.project !== proj.id || newDoneNote.by !== "u-owner") {
        throw new Error("4b: bad new note: " + JSON.stringify(newDoneNote))
      }
      if (get("message", doneMsg.id)?.text !== "") {
        throw new Error("4b: old done message should not duplicate the words")
      }

      // 4c. A member's note that is ALREADY DONE -> ONE new open note, still by that member
      const doneRoomMsg = god.wish(proj, { id: "c".repeat(24), text: "", by: "u-guest", media: ["m-room-done"] })
      save("message", { ...doneRoomMsg, note: "done", became: { kind: "answer" } })
      const beforeRoomCount = all("message").length
      voice.deliverText("m-room-done", "Late words of a member.")
      voice.deliverText("m-room-done", "Late words of a member.")
      const afterRoom = all("message")
      if (afterRoom.length !== beforeRoomCount + 1) {
        throw new Error("4c: expected 1 new note, got delta=" + (afterRoom.length - beforeRoomCount))
      }
      const newRoomNote = afterRoom.find(m => m.text === "Late words of a member.")
      if (!newRoomNote || newRoomNote.note !== "open" || newRoomNote.project !== proj.id || newRoomNote.by !== "u-guest") {
        throw new Error("4c: bad new room note: " + JSON.stringify(newRoomNote))
      }

      // 4d. Note is still open, BUT the God is CURRENTLY READING IT (project.reading includes its id) -> creates ONE new open note!
      const readingMsg = god.wish(proj, { id: "d".repeat(24), text: "", by: "u-owner", media: ["m-reading"] })
      save("project", { ...get("project", proj.id), reading: [readingMsg.id] })
      const beforeReadCount = all("message").length
      voice.deliverText("m-reading", "Late words while God is reading.")
      voice.deliverText("m-reading", "Late words while God is reading.")
      const afterRead = all("message")
      if (afterRead.length !== beforeReadCount + 1) {
        throw new Error("4d: expected 1 new note when God is reading old note, got delta=" + (afterRead.length - beforeReadCount))
      }
      const newReadNote = afterRead.find(m => m.text === "Late words while God is reading.")
      if (!newReadNote || newReadNote.note !== "open" || newReadNote.project !== proj.id) {
        throw new Error("4d: bad new note while reading: " + JSON.stringify(newReadNote))
      }

      // 4e. Note is still open, BUT carried inside project.turns -> creates ONE new open note!
      const carriedMsg = god.wish(proj, { id: "e".repeat(24), text: "", by: "u-owner", media: ["m-carried"] })
      save("project", {
        ...get("project", proj.id),
        reading: undefined,
        turns: { owner: { notes: [carriedMsg.id], started: Date.now(), reads: 1, saveRetries: 0, done: {}, refused: [] } },
      })
      const beforeCarryCount = all("message").length
      voice.deliverText("m-carried", "Late words during carried turn.")
      voice.deliverText("m-carried", "Late words during carried turn.")
      const afterCarry = all("message")
      if (afterCarry.length !== beforeCarryCount + 1) {
        throw new Error("4e: expected 1 new note for carried turn, got delta=" + (afterCarry.length - beforeCarryCount))
      }
      const newCarryNote = afterCarry.find(m => m.text === "Late words during carried turn.")
      if (!newCarryNote || newCarryNote.note !== "open" || newCarryNote.project !== proj.id) {
        throw new Error("4e: bad new note for carried turn: " + JSON.stringify(newCarryNote))
      }

      console.log("ok")
    `
    const run = await runEval(script, { PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home })
    if (run.exitCode !== 0) {
      throw new Error(`Section 4 failed:\n${run.stderr}${run.stdout}`)
    }
    console.log("Section 4 passed: open+unread updates old message; done or currently-reading creates one new open note in same chat.")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

// =========================================================================
// SECTION 5: Real built-in vocabulary + words.ts rules:
//            favicon.ico, 'an ico file', 'Intel i-core', links, paths, code,
//            and ordinary EN/PT sentences (core, icon, eco, eye) stay intact,
//            while 'itcher' becomes 'Ichor'.
// =========================================================================
if (runSection("5")) {
  const home = mkdtempSync("/tmp/ichor-vq-s5-")
  try {
    const script = `
      import { vocabulary } from "./src/speech.ts"
      import { right } from "./src/words.ts"

      const words = vocabulary({ id: "owner", owner: true, session: "" })
      const cases = [
        ["Change the favicon.ico file.", "en", "Change the favicon.ico file."],
        ["We need an ico file for the app.", "en", "We need an ico file for the app."],
        ["an ico file", "en", "An ico file"],
        ["Intel i-core", "en", "Intel i-core"],
        ["Run it on an Intel i-core server.", "en", "Run it on an Intel i-core server."],
        ["Open main.ts and src/web/app.tsx for itcher.", "en", "Open main.ts and src/web/app.tsx for Ichor."],
        ["main.ts calls checkTakeLimit() on itcher.", "en", "main.ts calls checkTakeLimit() on Ichor."],
        ["See https://example.com/favicon.ico?v=2&lang=en and git@github.com:MarioGK/ichor.git.", "en", "See https://example.com/favicon.ico?v=2&lang=en and git@github.com:MarioGK/ichor.git."],
        ["The core icon has an eco mode and catches the eye.", "en", "The core icon has an eco mode and catches the eye."],
        ["O core do sistema tem um ícone novo, modo eco e olho clínico no itcher.", "pt", "O core do sistema tem um ícone novo, modo eco e olho clínico no Ichor."],
        ["Muda o favicon.ico e o src/web/app.tsx no itcher sem quebrar o main.ts.", "pt", "Muda o favicon.ico e o src/web/app.tsx no Ichor sem quebrar o main.ts."],
        ["Keep \`itcher\` and \`favicon.ico\` inside code ticks while itcher outside becomes Ichor.", "en", "Keep \`itcher\` and \`favicon.ico\` inside code ticks while Ichor outside becomes Ichor."],
      ]
      const failures = []
      for (const [input, lang, want] of cases) {
        const got = right([{ text: input, lang }], words)
        if (got !== want) failures.push({ input, got, want })
      }
      if (failures.length) {
        console.error(JSON.stringify(failures, null, 2))
        process.exit(1)
      }
      console.log("ok")
    `
    const run = await runEval(script, { PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home })
    if (run.exitCode !== 0) {
      throw new Error(`Section 5 failed:\n${run.stderr}${run.stdout}`)
    }
    console.log("Section 5 passed: built-in vocabulary + words.ts protect filenames/paths/links/code and ordinary EN/PT words while fixing itcher -> Ichor.")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

console.log("Voice quota, persistence, God delivery, and word-safety checks passed.")
