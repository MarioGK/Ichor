/**
 * End-to-end checks for server speech endpoints and logic (src/speech.ts + src/main.ts):
 * - GET /voice/words: owner vocabulary (built-ins, workspace, own list, leaders, open quest names, servers)
 *   vs guest isolation (ONLY room Gods, room people, room open quest titles; never owner's list, servers,
 *   leaders, other workspaces, or other rooms)
 * - POST /voice: WAV checks (16 kHz mono 16-bit PCM, header vs bytes, 0.2..20 s, <= 700 KB),
 *   silence never hits proxy, verbose_json filtering (no_speech_prob, avg_logprob, compression_ratio,
 *   doubtful hallucinations, prompt echo, real spoken "Thank you." survives), unexpected-language hint retry,
 *   429 Retry-After retry & retry payload, concurrency gate (<= 3 at proxy, <= 2 per user, early=1 immediate 429),
 *   hide() on output, no secret/proxy URL/token leakage
 * - POST /voice/right: rules ('um so itcher and terascale' -> Ichor & TerraScale; PT 'um' & 'é' preserved),
 *   fast model via MODEL_URL/MODEL_KEY (workspace claudeAgent helper model, default claude-haiku-5-5),
 *   aloud self-corrections ('no, I mean ...', 'quer dizer ...'), code validation rejecting answers/preambles/
 *   translations/lost numbers/lost negations/slow/500 with fallback to rules, 20k chars & 1000 parts limits,
 *   hide() before model and on output
 */
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import type { Part } from "../../src/words.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const unitHome = mkdtempSync("/tmp/ichor-speech-unit-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = unitHome

const { acceptModelOutput, buildPrompt, inspectWav, rightModelFor, vocabulary } = await import("../../src/speech.ts")
const { save } = await import("../../src/store.ts")

/** Synthesizes a valid PCM WAV buffer with configurable format and amplitude. */
function makeWav(opts: {
  seconds?: number
  sampleRate?: number
  channels?: number
  bits?: number
  amplitude?: number
  freq?: number
} = {}): Uint8Array {
  const seconds = opts.seconds ?? 1.0
  const sampleRate = opts.sampleRate ?? 16_000
  const channels = opts.channels ?? 1
  const bits = opts.bits ?? 16
  const amp = opts.amplitude ?? 0.25
  const freq = opts.freq ?? 440
  const frames = Math.round(seconds * sampleRate)
  const blockAlign = channels * (bits / 8)
  const dataSize = frames * blockAlign
  const buf = new ArrayBuffer(44 + dataSize)
  const view = new DataView(buf)
  const writeStr = (off: number, s: string) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)) }
  writeStr(0, "RIFF")
  view.setUint32(4, 36 + dataSize, true)
  writeStr(8, "WAVE")
  writeStr(12, "fmt ")
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * blockAlign, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, bits, true)
  writeStr(36, "data")
  view.setUint32(40, dataSize, true)

  if (bits === 16) {
    for (let i = 0; i < frames; i++) {
      const val = Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * amp * 32767)
      for (let c = 0; c < channels; c++) view.setInt16(44 + (i * channels + c) * 2, val, true)
    }
  } else if (bits === 8) {
    for (let i = 0; i < frames * channels; i++) view.setUint8(44 + i, 128)
  }
  return new Uint8Array(buf)
}

// --- Direct unit checks for inspectWav & acceptModelOutput ---
{
  const spoken = inspectWav(makeWav({ seconds: 1, amplitude: 0.2 }))
  need(!spoken.silent && spoken.seconds === 1, `Expected spoken WAV, got ${JSON.stringify(spoken)}`)
  const silent = inspectWav(makeWav({ seconds: 1, amplitude: 0 }))
  need(silent.silent, `Expected silent WAV, got ${JSON.stringify(silent)}`)
  const hiss = inspectWav(makeWav({ seconds: 1, amplitude: 0.001 }))
  need(hiss.silent, `Expected low-level hiss to count as silence, got ${JSON.stringify(hiss)}`)

  const vocab = [{ word: "Ichor", heard: ["itcher"] }, { word: "TerraScale", heard: ["terascale"] }]
  need(acceptModelOutput("Check deploy at 3pm, no, I mean 4pm on Ichor", "Check deploy at 4pm on Ichor.", vocab), "Valid self-correction should pass.")
  need(!acceptModelOutput("What is the capital of France?", "The capital of France is Paris.", vocab), "Answered question must be rejected.")
  need(!acceptModelOutput("Deploy Ichor now", "Here is the corrected text: Deploy Ichor now.", vocab), "Preamble must be rejected.")
  need(!acceptModelOutput("Preciso corrigir o bug no Ichor hoje.", "I need to fix the bug in Ichor today.", vocab), "Translation must be rejected.")
  need(!acceptModelOutput("Set timeout to 45 seconds and retries to 3.", "Set timeout to 45 seconds and retries.", vocab), "Dropped number must be rejected.")
  need(!acceptModelOutput("Do not push to main now.", "Push to main now.", vocab), "Dropped negation must be rejected.")
  need(!acceptModelOutput("Deploy Ichor.", "Deploy Ichor. Also remember to check staging, monitor logs, and notify everyone on Slack!", vocab), "Added content must be rejected.")

  // Direct vocabulary() checks: leaders, open quest names vs delivered quests, guest room quests, 300 cap, prompt < 200 tokens, ICHOR_RIGHT_MODEL
  const models = { god: "claudeAgent/claude-opus-5-6:medium", leader: "claudeAgent/claude-opus-5-6:high", party: "claudeAgent/claude-opus-5-6:medium", judge: "claudeAgent/claude-opus-5-6:high", helper: "claudeAgent/claude-haiku-5-5:low" }
  save("user", { id: "u-owner", name: "Mario", email: "m@example.com", role: "owner", at: 1 })
  save("user", { id: "u-guest", name: "Beatriz", email: "b@example.com", role: "guest", at: 2 })
  save("project", { id: "p-unit", name: "Zephyr", url: "https://example.invalid/z.git", branch: "main", rule: "any", servers: [], push: "ask", models })
  save("project", { id: "p-other", name: "Obsidian", url: "https://example.invalid/o.git", branch: "main", rule: "any", servers: [], push: "ask", models })
  save("room", { id: "r-unit", name: "Guest Room", owner: "u-owner", members: ["u-owner", "u-guest"], gods: ["p-unit"], at: 3 })
  save("leader", { id: "l-unit", project: "p-unit", name: "Valkyrie", field: "Voice", avatar: 1, xp: 0, level: 1, delivered: 0, memory: [], skills: [], at: 4 })
  save("quest", { id: "q-open-owner", n: 1, project: "p-unit", title: "Integrate WebSocket AudioWorklet", goal: "g", state: "working", round: 1, at: 5 })
  save("quest", { id: "q-done-owner", n: 2, project: "p-unit", title: "Old ClosedQuestToken work", goal: "g", state: "delivered", round: 1, at: 6 })
  save("quest", { id: "q-open-room", n: 3, project: "p-unit", room: "r-unit", title: "Fix LanternWidget layout", goal: "g", state: "working", round: 1, at: 7 })
  save("server", { id: "omega-box", ssh: "omega", on: true })
  save("settings", { id: "main", rent: { on: false, most: 0, day_usd: 0, month_usd: 0, cpu: 2, memory_gb: 4, disk_gb: 20, idle_min: 30, delete_days: 7 }, words: [{ word: "MyCustomLib", heard: ["my custom"] }] })

  const ownerMe = { id: "u-owner", owner: true, session: "s1" }
  const guestMe = { id: "u-guest", owner: false, session: "s2" }
  const ov = vocabulary(ownerMe, { project: "p-unit" })
  const on = ov.map(w => w.word)
  need(on[0] === "Zephyr" && on[1] === "MyCustomLib", `Expected workspace then own words first, got ${on.slice(0, 4)}`)
  need(on.includes("Valkyrie"), "Owner vocabulary must include Leaders.")
  need(on.includes("WebSocket") && on.includes("AudioWorklet"), "Owner vocabulary must include distinctive names from open quest titles.")
  need(!on.includes("ClosedQuestToken"), "Delivered quest titles must not be added to open-quest vocabulary.")
  need(on.includes("Obsidian") && on.includes("omega-box"), "Owner vocabulary must include other workspaces and servers.")

  const gv = vocabulary(guestMe, { room: "r-unit" })
  const gn = gv.map(w => w.word)
  need(gn.includes("Zephyr") && gn.includes("Beatriz") && gn.includes("LanternWidget"), `Guest vocab missing room items: ${JSON.stringify(gn)}`)
  need(!gn.includes("Valkyrie") && !gn.includes("WebSocket") && !gn.includes("Obsidian") && !gn.includes("omega-box") && !gn.includes("MyCustomLib"),
    `Guest vocab leaked private owner items: ${JSON.stringify(gn)}`)

  // 300-word cap & < 200-token prompt check
  for (let i = 0; i < 350; i++) save("server", { id: `srv-cap-${i}`, ssh: null, on: true })
  const capped = vocabulary(ownerMe, { project: "p-unit" })
  need(capped.length === 300, `Vocabulary must cap at 300, got ${capped.length}`)
  const prompt = buildPrompt(capped)
  need(prompt.length <= 560 && prompt.startsWith("Zephyr, MyCustomLib"), `Prompt too long or wrong order: len=${prompt.length}, start=${prompt.slice(0, 40)}`)

  // ICHOR_RIGHT_MODEL override check
  process.env.ICHOR_RIGHT_MODEL = "claude-custom-override"
  need(rightModelFor("p-unit") === "claude-custom-override", "ICHOR_RIGHT_MODEL must override model selection.")
  delete process.env.ICHOR_RIGHT_MODEL
}

// --- Live server test with made-up OAuth, STT proxy, and Model proxy ---

const home = mkdtempSync("/tmp/ichor-speech-test-")
const port = 22_000 + Math.floor(Math.random() * 18_000)
const url = `http://127.0.0.1:${port}`
const PROXY_TOKEN = "stt-secret-token-xyz-999"
const MODEL_TOKEN = "model-secret-token-abc-888"

// 1. Made-up OAuth server (for signing in a guest)
let asked = new URLSearchParams()
const fakeOAuth = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(r): Promise<Response> {
    const path = new URL(r.url).pathname
    if (path === "/oauth/userinfo") {
      return Response.json({ sub: "guest-voice-1", email: "guest@example.com", email_verified: true, name: "Camila" })
    }
    const form = new URLSearchParams(await r.text())
    if (path !== "/oauth/token" || createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== asked.get("code_challenge")) {
      return new Response(null, { status: 400 })
    }
    const claims = { iss: oauthUrl, aud: "ichor", exp: Date.now() / 1000 + 60, sub: "guest-voice-1", nonce: asked.get("nonce") }
    return Response.json({ access_token: "token", id_token: `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x` })
  },
})
const oauthUrl = `http://127.0.0.1:${fakeOAuth.port}`

// 2. Made-up STT proxy
let sttMode = "normal"
let sttCalls = 0
let sttInFlight = 0
let sttMaxInFlight = 0
let sttLastPrompt = ""
let sttLastLang = ""
let stt429Remaining = 0
let sttDelayMs = 0

const fakeStt = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(r): Promise<Response> {
    const path = new URL(r.url).pathname
    if (path !== "/audio/transcriptions") return new Response("Not found", { status: 404 })
    if (r.headers.get("authorization") !== `Bearer ${PROXY_TOKEN}`) return new Response("Unauthorized", { status: 401 })

    sttCalls++
    sttInFlight++
    sttMaxInFlight = Math.max(sttMaxInFlight, sttInFlight)
    try {
      const form = await r.formData()
      sttLastPrompt = String(form.get("prompt") ?? "")
      sttLastLang = String(form.get("language") ?? "")

      if (sttDelayMs > 0) await Bun.sleep(sttDelayMs)

      if (sttMode === "429-always") {
        return new Response("Rate limited", { status: 429, headers: { "retry-after": "5" } })
      }
      if (sttMode === "429-once" && stt429Remaining > 0) {
        stt429Remaining--
        return new Response("Rate limited", { status: 429, headers: { "retry-after": "1" } })
      }
      if (sttMode === "hallucinate-doubtful-thanks") {
        return Response.json({
          text: "Thank you.",
          language: "english",
          segments: [{ text: "Thank you.", no_speech_prob: 0.72, avg_logprob: -0.9, compression_ratio: 1.0 }],
        })
      }
      if (sttMode === "real-thanks") {
        return Response.json({
          text: "Thank you.",
          language: "english",
          segments: [{ text: "Thank you.", no_speech_prob: 0.05, avg_logprob: -0.2, compression_ratio: 1.0 }],
        })
      }
      if (sttMode === "hallucinate-amara") {
        return Response.json({
          text: "Legendas pela comunidade Amara.org",
          language: "portuguese",
          segments: [{ text: "Legendas pela comunidade Amara.org", no_speech_prob: 0.2, avg_logprob: -0.3, compression_ratio: 1.1 }],
        })
      }
      if (sttMode === "no-speech-segment") {
        return Response.json({
          text: "ghost words real words",
          language: "english",
          segments: [
            { text: "ghost words", no_speech_prob: 0.91, avg_logprob: -0.4, compression_ratio: 1.0 },
            { text: "loop loop loop loop", no_speech_prob: 0.1, avg_logprob: -0.3, compression_ratio: 3.1 },
            { text: "real words", no_speech_prob: 0.08, avg_logprob: -0.25, compression_ratio: 1.1 },
          ],
        })
      }
      if (sttMode === "echo-prompt") {
        return Response.json({
          text: sttLastPrompt,
          language: "english",
          segments: [{ text: sttLastPrompt, no_speech_prob: 0.2, avg_logprob: -0.4, compression_ratio: 1.0 }],
        })
      }
      if (sttMode === "wrong-lang-retry") {
        if (!sttLastLang) {
          return Response.json({
            text: "cyfarchion",
            language: "welsh",
            segments: [{ text: "cyfarchion", no_speech_prob: 0.1, avg_logprob: -0.4, compression_ratio: 1.0 }],
          })
        }
        return Response.json({
          text: "deploy itcher now",
          language: sttLastLang,
          segments: [{ text: "deploy itcher now", no_speech_prob: 0.05, avg_logprob: -0.2, compression_ratio: 1.0 }],
        })
      }
      if (sttMode === "secret-text") {
        const fakeKey = ["sk", "live", "1234567890abcdef1234"].join("_")
        return Response.json({
          text: `use ${fakeKey} please`,
          language: "english",
          segments: [{ text: `use ${fakeKey} please`, no_speech_prob: 0.05, avg_logprob: -0.2, compression_ratio: 1.0 }],
        })
      }

      return Response.json({
        text: "um so itcher and terascale",
        language: "english",
        segments: [{ text: "um so itcher and terascale", no_speech_prob: 0.04, avg_logprob: -0.18, compression_ratio: 1.05 }],
      })
    } finally {
      sttInFlight--
    }
  },
})
const sttUrl = `http://127.0.0.1:${fakeStt.port}`

// 3. Made-up Model proxy (/v1/messages)
let modelMode = "good"
let modelCalls = 0
let modelLastModel = ""
let modelLastBody = ""

const fakeModel = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(r): Promise<Response> {
    if (new URL(r.url).pathname !== "/v1/messages") return new Response("Not found", { status: 404 })
    if (r.headers.get("x-api-key") !== MODEL_TOKEN) return new Response("Unauthorized", { status: 401 })
    modelCalls++
    const body = await r.json() as { model: string; messages: { content: string }[] }
    modelLastModel = body.model
    modelLastBody = JSON.stringify(body)

    if (modelMode === "500") return new Response("Upstream error", { status: 500 })
    if (modelMode === "slow") {
      await Bun.sleep(3_200)
      return Response.json({ content: [{ type: "text", text: "Too late." }] })
    }
    if (modelMode === "answer-question") {
      return Response.json({ content: [{ type: "text", text: "The capital of France is Paris." }] })
    }
    if (modelMode === "preamble") {
      return Response.json({ content: [{ type: "text", text: "Here is the corrected text: So Ichor and TerraScale." }] })
    }
    if (modelMode === "translate") {
      return Response.json({ content: [{ type: "text", text: "I need a coffee and a test on Ichor." }] })
    }
    if (modelMode === "drop-number") {
      return Response.json({ content: [{ type: "text", text: "Set retries and check Ichor." }] })
    }
    if (modelMode === "drop-negation") {
      return Response.json({ content: [{ type: "text", text: "Push to main now." }] })
    }
    if (modelMode === "self-correct-en") {
      return Response.json({ content: [{ type: "text", text: "Deploy at 4pm on Ichor." }] })
    }
    if (modelMode === "self-correct-pt") {
      return Response.json({ content: [{ type: "text", text: "Manda para o servidor beta, sem reiniciar." }] })
    }
    if (modelMode === "polish") {
      return Response.json({ content: [{ type: "text", text: "So, Ichor and TerraScale." }] })
    }
    return Response.json({ content: [{ type: "text", text: "" }] })
  },
})
const modelUrl = `http://127.0.0.1:${fakeModel.port}`

// Capture server output to ensure secrets/URLs/spoken text are never logged
let serverLogs = ""
const app = Bun.spawn([process.execPath, "src/main.ts"], {
  cwd: `${import.meta.dir}/../..`,
  stdout: "pipe",
  stderr: "pipe",
  env: {
    PATH: process.env.PATH!,
    HOME: home,
    ICHOR_HOME: home,
    ICHOR_PORT: `${port}`,
    ICHOR_HOST: "127.0.0.1",
    ICHOR_ORIGIN: url,
    ICHOR_OWNER: "owner@example.com",
    ICHOR_EMPTY: "1",
    ICHOR_SERVERS: "gamma-node,secret-delta",
    TS_URL: oauthUrl,
    TS_OAUTH: JSON.stringify({ client_id: "ichor", client_secret: "secret" }),
    SPEECH: JSON.stringify({ url: sttUrl, token: PROXY_TOKEN, model: "whisper-large-v3-turbo" }),
    MODEL_URL: `${modelUrl}/v1`,
    MODEL_KEY: MODEL_TOKEN,
  },
})

async function drain(stream: ReadableStream<Uint8Array> | null) {
  if (!stream) return
  const reader = stream.getReader()
  const dec = new TextDecoder()
  try {
    for (;;) {
      const x = await reader.read()
      if (x.done) break
      serverLogs += dec.decode(x.value, { stream: true })
    }
  } catch {}
}
void drain(app.stdout)
void drain(app.stderr)

async function waitReady() {
  const end = Date.now() + 30_000
  while (Date.now() < end) {
    if (await fetch(`${url}/health`).then(r => r.ok, () => false)) return
    need(app.exitCode === null, `Ichor did not start.\n${serverLogs}`)
    await Bun.sleep(25)
  }
  throw new Error(`Ichor did not start.\n${serverLogs}`)
}

function live(cookie: string) {
  const told: any[] = []
  const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie, origin: url } } as never)
  ws.onmessage = e => { told.push(JSON.parse(String(e.data))) }
  return {
    told,
    async until<T>(what: string, find: (m: any, all: any[]) => T): Promise<NonNullable<T>> {
      for (const end = Date.now() + 15_000; Date.now() < end; await Bun.sleep(5)) {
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

let code = 0
try {
  await waitReady()

  const key = readFileSync(`${home}/key`, "utf8")
  const ownerCookie = cookieOf(await stay(`/open/${key}`), "ichor")
  need(ownerCookie, "Owner sign-in failed.")

  const owner = live(ownerCookie)
  const hello = await owner.until("Owner live hello missing.", m => m.docs && m)
  need(hello.speech === true, "Hello should report speech: true when SPEECH secret is set.")

  // Create two workspaces: one in guest's room, one owner-only secret workspace
  owner.order("project", {
    url: "https://example.invalid/atlas.git",
    name: "Atlas",
    models: { helper: "claudeAgent/claude-sonnet-4-5:high" },
  })
  const atlas = await owner.until("Atlas workspace not created.", m => m.kind === "project" && m.doc?.name === "Atlas" && m.doc)

  owner.order("project", {
    url: "https://example.invalid/vault.git",
    name: "SecretVault",
    models: { helper: "codex/gpt-5-mini:low" },
  })
  const vault = await owner.until("SecretVault workspace not created.", m => m.kind === "project" && m.doc?.name === "SecretVault" && m.doc)

  // Save owner's custom word list via WebSocket order
  owner.order("words", {
    words: [{ word: "OwnerSpecialTerm", heard: ["owner special"] }],
  })
  await owner.until("Owner custom words not saved.", m => m.kind === "settings" && m.doc?.words?.length === 1)
  owner.order("word.add", { word: "OpenTofu", heard: "open tofu" })
  await owner.until("word.add did not merge.", m => m.kind === "settings" && m.doc?.words?.length === 2)

  // Create a room with Atlas only, invite guest
  owner.order("room", { name: "Public Hall", gods: [atlas.id] })
  const room = await owner.until("Room not created.", m => m.kind === "room" && m.doc)
  owner.order("room.invite", { id: room.id })
  const invite = await owner.until("Invite not created.", m => m.invite)

  const start = await stay(new URL(invite.url).pathname), loginCookie = cookieOf(start, "ichor-login")
  asked = new URL(start.headers.get("location") ?? url).searchParams
  const back = await stay(`/auth/callback?code=1&state=${asked.get("state")}`, { headers: { cookie: loginCookie } })
  const guestCookie = cookieOf(back, "ichor")
  need(back.status === 303 && guestCookie, "Guest sign-in failed.")

  // Also seed a Leader, an owner quest, and a room quest directly into sqlite? No, server is live in memory!
  // Let's create a second room that the guest is NOT in, to verify room isolation too.
  owner.order("room", { name: "Private Room", gods: [vault.id] })
  const privateRoom = await owner.until("Private room not created.", m => m.kind === "room" && m.doc?.name === "Private Room" && m.doc)

  // Guest cannot call owner-only `words` or `word.add` orders
  const guest = live(guestCookie)
  await guest.until("Guest live hello missing.", m => m.docs)
  guest.order("words", { words: [{ word: "Hack", heard: [] }] })
  await guest.until("Guest was allowed to edit words.", m => m.wrong === "Only the owner can do that.")

  // --- 1. GET /voice/words: Auth, origin, owner vocabulary, guest isolation ---
  need((await fetch(`${url}/voice/words?project=${atlas.id}`)).status === 401, "GET /voice/words must require session.")
  need((await fetch(`${url}/voice/words?project=${atlas.id}`, { headers: { cookie: ownerCookie, origin: "https://evil.example" } })).status === 403, "GET /voice/words must reject wrong origin.")

  const ownerWordsRes = await fetch(`${url}/voice/words?project=${atlas.id}`, { headers: { cookie: ownerCookie } })
  need(ownerWordsRes.ok, `Owner GET /voice/words failed: ${ownerWordsRes.status}`)
  const ownerWords = (await ownerWordsRes.json() as { words: { word: string; heard: string[] }[] }).words
  const ownerNames = ownerWords.map(w => w.word)
  need(ownerNames[0] === "Atlas", `Expected current workspace first, got ${ownerNames[0]}`)
  need(ownerNames.includes("OwnerSpecialTerm"), "Owner words must include owner's custom word list.")
  need(ownerNames.includes("OpenTofu"), "Owner words must include word.add entry.")
  need(ownerNames.includes("Ichor") && ownerNames.includes("TerraScale"), "Owner words must include built-ins.")
  need(ownerNames.includes("SecretVault"), "Owner words must include other workspaces.")
  need(ownerNames.includes("gamma-node") && ownerNames.includes("secret-delta"), "Owner words must include servers.")

  // Guest requesting a project or another room is refused
  need((await fetch(`${url}/voice/words?project=${atlas.id}`, { headers: { cookie: guestCookie } })).status === 403, "Guest must not access project vocabulary.")
  need((await fetch(`${url}/voice/words?room=${privateRoom.id}`, { headers: { cookie: guestCookie } })).status === 400, "Guest must not access unowned room vocabulary.")

  // Guest requesting their own room gets ONLY room Gods, room people, built-ins — NEVER owner's list, servers, or other workspaces!
  const guestWordsRes = await fetch(`${url}/voice/words?room=${room.id}`, { headers: { cookie: guestCookie } })
  need(guestWordsRes.ok, `Guest GET /voice/words failed: ${guestWordsRes.status}`)
  const guestWords = (await guestWordsRes.json() as { words: { word: string; heard: string[] }[] }).words
  const guestNames = guestWords.map(w => w.word)
  need(guestNames.includes("Atlas"), "Guest vocabulary must include room's God.")
  need(guestNames.includes("Camila"), "Guest vocabulary must include room member's name.")
  need(guestNames.includes("Ichor") && guestNames.includes("TerraScale"), "Guest vocabulary must include built-ins.")
  need(!guestNames.includes("SecretVault"), "Guest vocabulary leaked another workspace!")
  need(!guestNames.includes("OwnerSpecialTerm") && !guestNames.includes("OpenTofu"), "Guest vocabulary leaked owner's word list!")
  need(!guestNames.includes("gamma-node") && !guestNames.includes("secret-delta"), "Guest vocabulary leaked server names!")

  // --- 2. POST /voice: WAV checks, silence, spoken, hallucinations, prompt echo, lang retry, 429, concurrency gate ---
  const spokenWav = makeWav({ seconds: 1.0, amplitude: 0.25 })
  const silentWav = makeWav({ seconds: 1.0, amplitude: 0 })
  const take1 = "111111111111111111111111"
  const postVoice = (params: string, body: Uint8Array | string, cookie = ownerCookie, headers: Record<string, string> = {}) =>
    fetch(`${url}/voice?${params}`, {
      method: "POST",
      headers: { cookie, origin: url, "content-type": "audio/wav", ...headers },
      body: body as BodyInit,
    })

  // Auth & origin checks
  need((await fetch(`${url}/voice?take=${take1}&n=0&project=${atlas.id}`, { method: "POST", headers: { cookie: ownerCookie }, body: spokenWav as BodyInit })).status === 403, "POST /voice must require origin.")
  need((await postVoice(`take=${take1}&n=0&project=${atlas.id}`, spokenWav, "")).status === 401, "POST /voice must require session.")
  need((await postVoice(`take=${take1}&n=0&project=${atlas.id}`, spokenWav, guestCookie)).status === 403, "Guest must not POST /voice to a project.")

  // Bad pieces -> 400 / 413
  need((await postVoice(`take=bad&n=0&project=${atlas.id}`, spokenWav)).status === 400, "Bad take id must return 400.")
  need((await postVoice(`take=${take1}&n=1000&project=${atlas.id}`, spokenWav)).status === 400, "n > 999 must return 400.")
  need((await postVoice(`take=${take1}&n=0&early=2&project=${atlas.id}`, spokenWav)).status === 400, "Bad early flag must return 400.")
  need((await postVoice(`take=${take1}&n=0&project=${atlas.id}`, "not a wav")).status === 400, "Non-WAV must return 400.")
  need((await postVoice(`take=${take1}&n=0&project=${atlas.id}`, makeWav({ channels: 2 }))).status === 400, "Stereo WAV must return 400.")
  need((await postVoice(`take=${take1}&n=0&project=${atlas.id}`, makeWav({ sampleRate: 44_100 }))).status === 400, "44.1 kHz WAV must return 400.")
  need((await postVoice(`take=${take1}&n=0&project=${atlas.id}`, makeWav({ bits: 8 }))).status === 400, "8-bit WAV must return 400.")
  need((await postVoice(`take=${take1}&n=0&project=${atlas.id}`, makeWav({ seconds: 0.1 }))).status === 400, "WAV < 0.2s must return 400.")
  need((await postVoice(`take=${take1}&n=0&project=${atlas.id}`, makeWav({ seconds: 21 }))).status === 400, "WAV > 20s must return 400.")
  // Truncated WAV (valid header claiming 1 s, only 200 bytes sent)
  need((await postVoice(`take=${take1}&n=0&project=${atlas.id}`, spokenWav.slice(0, 200))).status === 400, "Truncated WAV must return 400.")
  // Over 700 KB -> 413
  need((await postVoice(`take=${take1}&n=0&project=${atlas.id}`, new Uint8Array(701 * 1024))).status === 413, "Body > 700 KB must return 413.")

  // Silence -> empty text, proxy NEVER called!
  const callsBeforeSilence = sttCalls
  const silRes = await postVoice(`take=${take1}&n=0&early=0&lang=en&project=${atlas.id}`, silentWav)
  need(silRes.ok, `Silent POST /voice failed: ${silRes.status}`)
  const silJson = await silRes.json() as { text: string; lang: string }
  need(silJson.text === "" && sttCalls === callsBeforeSilence, `Silence must return empty text and never hit proxy (calls: ${sttCalls - callsBeforeSilence}).`)

  // Spoken piece -> returns text & lang, prompt starts with present workspace & own words!
  sttMode = "normal"
  const spRes = await postVoice(`take=${take1}&n=1&early=0&project=${atlas.id}`, spokenWav)
  need(spRes.ok, `Spoken POST /voice failed: ${spRes.status}`)
  const spJson = await spRes.json() as { text: string; lang: string }
  need(spJson.text === "um so itcher and terascale" && spJson.lang === "en", `Unexpected spoken result: ${JSON.stringify(spJson)}`)
  need(sttLastPrompt.startsWith("Atlas, OwnerSpecialTerm, OpenTofu"), `Prompt should put current workspace and own words first, got: ${sttLastPrompt}`)

  // Guest spoken piece -> prompt sent to proxy NEVER contains owner's private names!
  const gSpRes = await postVoice(`take=${take1}&n=1&early=0&room=${room.id}`, spokenWav, guestCookie)
  need(gSpRes.ok, `Guest spoken POST /voice failed: ${gSpRes.status}`)
  need(sttLastPrompt.includes("Atlas") && !sttLastPrompt.includes("SecretVault") && !sttLastPrompt.includes("OwnerSpecialTerm") && !sttLastPrompt.includes("gamma-node"),
    `Guest proxy prompt leaked owner names: ${sttLastPrompt}`)

  // verbose_json filtering: doubtful "Thank you." dropped, real spoken "Thank you." survives!
  sttMode = "hallucinate-doubtful-thanks"
  const h1 = await (await postVoice(`take=${take1}&n=2&project=${atlas.id}`, spokenWav)).json() as { text: string }
  need(h1.text === "", `Doubtful 'Thank you.' should be dropped, got: ${JSON.stringify(h1)}`)

  sttMode = "real-thanks"
  const h2 = await (await postVoice(`take=${take1}&n=3&project=${atlas.id}`, spokenWav)).json() as { text: string }
  need(h2.text === "Thank you.", `Real spoken 'Thank you.' must survive, got: ${JSON.stringify(h2)}`)

  sttMode = "hallucinate-amara"
  const h3 = await (await postVoice(`take=${take1}&n=4&project=${atlas.id}`, spokenWav)).json() as { text: string }
  need(h3.text === "", `Amara subtitle hallucination must be dropped, got: ${JSON.stringify(h3)}`)

  sttMode = "no-speech-segment"
  const h4 = await (await postVoice(`take=${take1}&n=5&project=${atlas.id}`, spokenWav)).json() as { text: string }
  need(h4.text === "real words", `Bad segments must be filtered out, got: ${JSON.stringify(h4)}`)

  sttMode = "echo-prompt"
  const h5 = await (await postVoice(`take=${take1}&n=6&project=${atlas.id}`, spokenWav)).json() as { text: string }
  need(h5.text === "", `Prompt echo must be stripped, got: ${JSON.stringify(h5)}`)

  // Unexpected language (Welsh) retries once with hinted language ("en")
  sttMode = "wrong-lang-retry"
  const callsBeforeRetry = sttCalls
  const retryLangRes = await (await postVoice(`take=${take1}&n=7&lang=en&project=${atlas.id}`, spokenWav)).json() as { text: string; lang: string }
  need(retryLangRes.text === "deploy itcher now" && retryLangRes.lang === "en" && sttCalls === callsBeforeRetry + 2,
    `Unexpected language should retry once with hint: ${JSON.stringify(retryLangRes)}, calls=${sttCalls - callsBeforeRetry}`)

  // Secrets in transcribed text go through hide()
  sttMode = "secret-text"
  const secRes = await (await postVoice(`take=${take1}&n=8&project=${atlas.id}`, spokenWav)).json() as { text: string }
  need(secRes.text === "use (hidden) please", `Secret in voice output was not hidden: ${JSON.stringify(secRes)}`)

  // 429 handling: transient 429 retries and succeeds; persistent 429 returns 429 with { wrong, retry }
  sttMode = "429-once"
  stt429Remaining = 1
  const r429Ok = await postVoice(`take=${take1}&n=9&project=${atlas.id}`, spokenWav)
  need(r429Ok.ok, `Transient 429 should succeed after retry, got ${r429Ok.status}`)

  sttMode = "429-always"
  const r429Fail = await postVoice(`take=${take1}&n=10&project=${atlas.id}`, spokenWav)
  const r429Body = await r429Fail.json() as { wrong?: string; retry?: number }
  need(r429Fail.status === 429 && typeof r429Body.wrong === "string" && r429Body.retry === 5,
    `Persistent 429 must return 429 with { wrong, retry: 5 }, got ${r429Fail.status} ${JSON.stringify(r429Body)}`)

  // Concurrency gate: NEVER more than 3 in-flight at proxy (2 per user), and early=1 refused immediately with 429 when busy!
  // Wait for the 429 cooldown from the previous test? No, only early=1 checks cooldownUntil, normal requests acquire slots directly.
  // Let's test concurrency cleanly with slow normal responses!
  sttMode = "normal"
  sttDelayMs = 250
  sttMaxInFlight = 0
  const take2 = "222222222222222222222222"
  const burst = [
    postVoice(`take=${take2}&n=0&project=${atlas.id}`, spokenWav, ownerCookie),
    postVoice(`take=${take2}&n=1&project=${atlas.id}`, spokenWav, ownerCookie),
    postVoice(`take=${take2}&n=2&project=${atlas.id}`, spokenWav, ownerCookie),
    postVoice(`take=${take2}&n=3&project=${atlas.id}`, spokenWav, ownerCookie),
    postVoice(`take=${take2}&n=0&room=${room.id}`, spokenWav, guestCookie),
    postVoice(`take=${take2}&n=1&room=${room.id}`, spokenWav, guestCookie),
    postVoice(`take=${take2}&n=2&room=${room.id}`, spokenWav, guestCookie),
  ]
  await Bun.sleep(40)
  // While owner already has 2 slots busy, an early=1 piece MUST be refused immediately with 429!
  const earlyRes = await postVoice(`take=${take2}&n=99&early=1&project=${atlas.id}`, spokenWav, ownerCookie)
  const earlyBody = await earlyRes.json() as { wrong?: string; retry?: number }
  need(earlyRes.status === 429 && typeof earlyBody.retry === "number" && earlyBody.retry >= 1,
    `early=1 while gate busy must return 429 with retry, got ${earlyRes.status} ${JSON.stringify(earlyBody)}`)

  const burstResults = await Promise.all(burst)
  need(burstResults.every(r => r.ok), `All queued normal pieces should complete, statuses: ${burstResults.map(r => r.status)}`)
  need(sttMaxInFlight <= 3, `Proxy concurrency exceeded 3! Saw maxInFlight=${sttMaxInFlight}`)
  sttDelayMs = 0

  // Per-user concurrency check: single user firing 5 concurrent requests never exceeds 2 in-flight at proxy
  sttMode = "normal"
  sttDelayMs = 200
  sttMaxInFlight = 0
  const singleBurst = await Promise.all([0, 1, 2, 3, 4].map(n => postVoice(`take=333333333333333333333333&n=${n}&project=${atlas.id}`, spokenWav, ownerCookie)))
  need(singleBurst.every(r => r.ok), "Single-user burst should succeed.")
  need(sttMaxInFlight <= 2, `Single-user concurrency exceeded 2! Saw maxInFlight=${sttMaxInFlight}`)
  sttDelayMs = 0

  // Fallback POST /media with WAV audio uses moved transcribe() and returns text
  sttMode = "normal"
  const mediaRes = await fetch(`${url}/media?name=voice.wav&project=${atlas.id}`, {
    method: "POST",
    headers: { cookie: ownerCookie, origin: url, "content-type": "audio/wav" },
    body: spokenWav as BodyInit,
  })
  const mediaJson = await mediaRes.json() as { id?: string; text?: string }
  need(mediaRes.ok && !!mediaJson.id && mediaJson.text === "um so itcher and terascale", `POST /media fallback transcribe failed: ${JSON.stringify(mediaJson)}`)

  // --- 3. POST /voice/right: rules, model, model selection, validation & fallbacks, limits, secrets ---
  const postRight = (payload: object, cookie = ownerCookie) =>
    fetch(`${url}/voice/right`, {
      method: "POST",
      headers: { cookie, origin: url, "content-type": "application/json" },
      body: JSON.stringify(payload),
    })

  // Auth, origin, limits
  need((await fetch(`${url}/voice/right`, { method: "POST", headers: { cookie: ownerCookie, "content-type": "application/json" }, body: '{"parts":[]}' })).status === 403, "POST /voice/right must require origin.")
  need((await postRight({ parts: [{ text: "hello" }], project: atlas.id }, "")).status === 401, "POST /voice/right must require session.")
  need((await postRight({ parts: [{ text: "hello" }], project: atlas.id }, guestCookie)).status === 403, "Guest must not use project on /voice/right.")
  need((await postRight({ parts: [{ text: "a".repeat(20_001) }], project: atlas.id })).status === 400, ">20,000 chars must return 400.")
  need((await postRight({ parts: Array.from({ length: 1_001 }, () => ({ text: "a" })), project: atlas.id })).status === 400, ">1000 parts must return 400.")

  // Model path: 'um so itcher and terascale' + workspace claudeAgent helper model selection
  modelMode = "polish"
  const r1 = await (await postRight({ parts: [{ text: "um so itcher and terascale", lang: "en" }], project: atlas.id })).json() as { text: string; by: string }
  need(r1.by === "model" && r1.text.includes("Ichor") && r1.text.includes("TerraScale") && !/\bum\b/i.test(r1.text), `Unexpected model right result: ${JSON.stringify(r1)}`)
  need(modelLastModel === "claude-sonnet-4-5", `Expected workspace claudeAgent helper stripped to claude-sonnet-4-5, got ${modelLastModel}`)

  // Workspace with non-claudeAgent helper falls back to default claude-haiku-5-5
  await postRight({ parts: [{ text: "um so itcher and terascale", lang: "en" }], project: vault.id })
  need(String(modelLastModel) === "claude-haiku-5-5", `Non-claudeAgent helper should default to claude-haiku-5-5, got ${modelLastModel}`)

  // Spoken self-corrections (EN & PT) accepted from model
  modelMode = "self-correct-en"
  const rCorrEn = await (await postRight({ parts: [{ text: "deploy at 3pm, no, I mean 4pm on itcher", lang: "en" }], project: atlas.id })).json() as { text: string; by: string }
  need(rCorrEn.by === "model" && rCorrEn.text === "Deploy at 4pm on Ichor.", `EN self-correction failed: ${JSON.stringify(rCorrEn)}`)

  modelMode = "self-correct-pt"
  const rCorrPt = await (await postRight({ parts: [{ text: "manda para o servidor alpha, quer dizer, beta, sem reiniciar", lang: "pt" }], project: atlas.id })).json() as { text: string; by: string }
  need(rCorrPt.by === "model" && rCorrPt.text === "Manda para o servidor beta, sem reiniciar.", `PT self-correction failed: ${JSON.stringify(rCorrPt)}`)

  // Portuguese 'um' & 'é' preserved when model falls back to rules (and also with 500)
  modelMode = "500"
  const rPt = await (await postRight({ parts: [{ text: "éé, preciso de um teste, é um bug no itcher", lang: "pt" }], project: atlas.id })).json() as { text: string; by: string }
  need(rPt.by === "rules" && rPt.text === "Preciso de um teste, é um bug no Ichor", `Portuguese rules fallback mismatch: ${JSON.stringify(rPt)}`)

  // Rules fallback for 'um so itcher and terascale' even without model
  const rEnRules = await (await postRight({ parts: [{ text: "um so itcher and terascale", lang: "en" }], project: atlas.id })).json() as { text: string; by: string }
  need(rEnRules.by === "rules" && rEnRules.text === "So Ichor and TerraScale", `English rules fallback mismatch: ${JSON.stringify(rEnRules)}`)

  // Model rejects prompt-injection answer, preamble, translation, dropped number, dropped negation, and slow timeout -> all fall back to rules!
  const badModelTests: [string, Part[], string][] = [
    ["answer-question", [{ text: "What is the capital of France?", lang: "en" }], "What is the capital of France?"],
    ["preamble", [{ text: "um so itcher and terascale", lang: "en" }], "So Ichor and TerraScale"],
    ["translate", [{ text: "preciso de um cafe e um teste no itcher", lang: "pt" }], "Preciso de um cafe e um teste no Ichor"],
    ["drop-number", [{ text: "set retries to 3 and check itcher", lang: "en" }], "Set retries to 3 and check Ichor"],
    ["drop-negation", [{ text: "do not push to main now", lang: "en" }], "Do not push to main now"],
  ]
  for (const [mode, parts, wantRules] of badModelTests) {
    modelMode = mode
    const res = await (await postRight({ parts, project: atlas.id })).json() as { text: string; by: string }
    need(res.by === "rules" && res.text === wantRules, `[${mode}] expected rules fallback ${JSON.stringify(wantRules)}, got ${JSON.stringify(res)}`)
  }

  // Slow model (> 2.5 s) times out cleanly and returns rules text!
  modelMode = "slow"
  const tSlow = Date.now()
  const rSlow = await (await postRight({ parts: [{ text: "um so itcher and terascale", lang: "en" }], project: atlas.id })).json() as { text: string; by: string }
  const slowMs = Date.now() - tSlow
  need(rSlow.by === "rules" && rSlow.text === "So Ichor and TerraScale" && slowMs < 3_100, `Slow model should fall back within ~2.5 s (took ${slowMs} ms): ${JSON.stringify(rSlow)}`)

  // Secrets in /voice/right are hidden BEFORE calling the model and never sent to the model!
  modelMode = "polish"
  const rawSecret = ["sk", "live", "VoiceRightSecret1234567890"].join("_")
  const rSec = await (await postRight({ parts: [{ text: `deploy with ${rawSecret} on itcher`, lang: "en" }], project: atlas.id })).json() as { text: string; by: string }
  need(!rSec.text.includes(rawSecret) && rSec.text.includes("(hidden)"), `Secret was not hidden in /voice/right: ${JSON.stringify(rSec)}`)
  need(!modelLastBody.includes(rawSecret), "Secret leaked to model proxy request!")

  // Privacy: proxy URL, proxy token, model token, and spoken secrets must never appear in server logs
  need(!serverLogs.includes(PROXY_TOKEN), "STT proxy token appeared in server logs!")
  need(!serverLogs.includes(MODEL_TOKEN), "Model key appeared in server logs!")
  need(!serverLogs.includes(sttUrl), "STT proxy URL appeared in server logs!")
  need(!serverLogs.includes(rawSecret), "Spoken secret appeared in server logs!")

  owner.close()
  guest.close()
  console.log("Speech server checks passed (vocabulary, guest isolation, WAV & silence, verbose_json, 429, gate <= 3, /voice/right rules + model validation + timeout).")
} catch (e) {
  console.error(e)
  code = 1
} finally {
  app.kill()
  await app.exited
  fakeOAuth.stop(true)
  fakeStt.stop(true)
  fakeModel.stop(true)
  rmSync(home, { recursive: true, force: true })
  rmSync(unitHome, { recursive: true, force: true })
}
process.exit(code)
