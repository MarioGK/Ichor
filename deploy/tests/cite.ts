/**
 * Checks for server-side cited passages (`Message.cites`):
 * - pure `src/cite.ts` helpers (limits, cutting at word boundaries, total budget water-fill,
 *   readable formatting, add() 20k fitting, and Markdown matching against real `<Markdown>` output)
 * - real server over `/live` and `POST /api/say` with owner and members:
 *   - every supported place (messages, state lines, quests, quest parts, tasks), multiple cites with comments,
 *     combined with `re`, cites-only messages, resend confirmation, and Quest 15 (agent/turn/change) plain refusal
 *   - spoofed client `where`, `from`, `by`, `project`, `of` are ignored
 *   - shared-God scope and member visibility rules (members see and cite their shared God's messages, quests and tasks;
 *     other Gods, cross-God messages, Quest 15 items, hidden link targets and invented passages are all refused
 *     finally with the exact same sentence)
 *   - members receive cites only in their shared God; secrets in passages and comments are hidden
 *   - 11 cites refused; 50,000-character passage cut to <= 2,000 with `of`; 10 long cites water-filled to <= 12,000
 * - `god.ts`, `quests.ts`, `push.ts`, `needs.ts` and `prompts.GOD` unchanged:
 *   - prints the exact block that the God gets (message, task, changed line with commit, cut passage, comments)
 *   - `m.text` slicing never cuts into cites; `chatOf` gets a short hint only; `NOTES_CHARS` counts cites
 *   - `post()` and `add()` carry exact words + cites block; cites-only messages work; `add()` shortens only passages
 *     when > 20,000 chars; single cited quest steers when quest number is invalid; dedup guards keep working
 *   - push & needs show `Cited: ...` instead of an empty line for cites-only messages
 */
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import {
  CITE_HEADER,
  MAX_CITE_CHARS,
  MAX_CITE_NOTE,
  MAX_CITES,
  MAX_CITES_TOTAL,
  citePreview,
  cut,
  fitAddText,
  fitCites,
  formatChangeWhere,
  formatCites,
  formatMessageCites,
  standsInMarkdown,
} from "../../src/cite.ts"
import type { Cite, Leader, Media, Message, Project, Quest, Task, User } from "../../src/types.ts"
import { Markdown } from "../../src/web/markdown.tsx"
import { freePort } from "../side.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function htmlVisibleText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<title[\s\S]*?<\/title>/gi, "")
    .replace(/<\/(?:p|li|tr|h[1-6]|pre|div|figcaption|th|td)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replaceAll("&#39;", "'")
    .replace(/\n{2,}/g, "\n")
    .trim()
}

// --- 1. Pure src/cite.ts checks ---

const citeSrc = readFileSync(`${import.meta.dir}/../../src/cite.ts`, "utf8")
need(!/from\s+["']react["']|from\s+["']\.\/(store|auth|shared|god|main|quests|media|push)\.ts["']/.test(citeSrc),
  "src/cite.ts must stay pure with no server or React imports.")

need(MAX_CITES === 10 && MAX_CITE_CHARS === 2_000 && MAX_CITES_TOTAL === 12_000 && MAX_CITE_NOTE === 500,
  `Unexpected limits: ${JSON.stringify({ MAX_CITES, MAX_CITE_CHARS, MAX_CITES_TOTAL, MAX_CITE_NOTE })}`)

{
  const short = "Keep the font readable."
  const cShort = cut(short)
  need(cShort.text === short && cShort.of === undefined, `Short cut failed: ${JSON.stringify(cShort)}`)

  const longPassage = Array.from({ length: 1_200 }, (_, i) => `word${String(i).padStart(4, "0")}`).join(" ")
  need(longPassage.length > 8_400, "Test passage must exceed 8,400 chars.")
  const exact8400 = longPassage.slice(0, 8_400).trimEnd()
  const cLong = cut(exact8400)
  need(cLong.text.length <= MAX_CITE_CHARS && cLong.text.includes(" [...] "), `cut() failed: len=${cLong.text.length}`)
  need(cLong.of === exact8400.length, `cut().of mismatch: expected ${exact8400.length}, got ${cLong.of}`)
  const [head = "", tail = ""] = cLong.text.split(" [...] ")
  need(exact8400.startsWith(head) && exact8400.endsWith(tail), "cut() must keep beginning and end.")
  need(exact8400[head.length] === " " && exact8400[exact8400.length - tail.length - 1] === " ", "cut() must cut at word boundaries.")

  // fitCites water-fills to 12,000 while keeping short passages intact.
  const tenCites: Cite[] = [
    { from: "you", where: "Short", text: "Short passage stays intact." },
    ...Array.from({ length: 9 }, (_, i) => ({
      from: "god" as const,
      where: `Long ${i + 1}`,
      text: Array.from({ length: 280 }, (_, j) => `item${i}_${j}`).join(" "),
    })),
  ]
  const fitted = fitCites(tenCites)
  const totalLen = fitted.reduce((s, c) => s + c.text.length, 0)
  need(totalLen <= MAX_CITES_TOTAL, `fitCites exceeded ${MAX_CITES_TOTAL}: ${totalLen}`)
  need(fitted[0]!.text === "Short passage stays intact." && fitted[0]!.of === undefined, "fitCites must not cut short passages.")
  need(fitted.slice(1).every(c => c.of !== undefined && c.of > c.text.length && c.text.includes("[...]")), "fitCites must mark cut passages with of.")

  // formatCites cut notice, numbering, commit, quotation, comment, and single header.
  const sampleBlock = formatCites([
    { from: "god", where: "The God, 14:05 UTC", text: cLong.text, of: cLong.of, note: "Trim this." },
    {
      from: "quest",
      quest: "q12",
      change: { view: "quest", path: "src/a.ts", line: 10, to: 14, side: "new", commit: "abc1234def56" },
      where: formatChangeWhere({ view: "quest", path: "src/a.ts", line: 10, to: 14, side: "new", commit: "abc1234def56" }, { n: 12 }),
      text: "const size = 14\nconst pad = 8",
      note: "Use 16 here.",
    },
  ])
  need(sampleBlock.split(CITE_HEADER).length === 2, "formatCites must say quoted-not-wishes header exactly once.")
  need(sampleBlock.includes(`cut: ${cLong.text.length.toLocaleString("en-US")} of ${cLong.of!.toLocaleString("en-US")} characters`),
    `Missing cut notice:\n${sampleBlock}`)
  need(sampleBlock.includes("2. src/a.ts, lines 10 to 14, changes of quest 12 (commit abc1234def56):"),
    `Missing file/line/commit header:\n${sampleBlock}`)
  need(sampleBlock.includes("> const size = 14\n> const pad = 8"), `Missing indented multiline quotation:\n${sampleBlock}`)
  need(sampleBlock.includes("Person's comment: Use 16 here."), `Missing marked comment:\n${sampleBlock}`)
  need(citePreview([{ from: "god", where: "The God", text: "Hello cited world" }]) === "Cited: Hello cited world", "citePreview mismatch.")

  // formatMessageCites & fitAddText preserve person's words and comments when > 20,000 chars.
  const personWords = "PERSON_START " + "keep ".repeat(3_400) + "PERSON_END"
  const bigCites: Cite[] = [
    { from: "god", where: "The God, 14:05 UTC", text: Array.from({ length: 260 }, (_, i) => `alpha${i}`).join(" "), note: "COMMENT_ONE_INTACT" },
    { from: "quest", where: "Quest 12: Larger font, task 3", text: Array.from({ length: 260 }, (_, i) => `beta${i}`).join(" "), note: "COMMENT_TWO_INTACT" },
  ]
  const combined = formatMessageCites(personWords, bigCites, 20_000)
  need(combined.length <= 20_000, `formatMessageCites exceeded 20,000: ${combined.length}`)
  need(combined.includes("PERSON_START") && combined.includes("PERSON_END"), "formatMessageCites cut person's words!")
  need(combined.includes("COMMENT_ONE_INTACT") && combined.includes("COMMENT_TWO_INTACT"), "formatMessageCites cut comments!")
  need(combined.includes("[...]") && /cut: [\d,]+ of [\d,]+ characters/.test(combined), "formatMessageCites must show cut notice.")

  const rawTooLong = `${personWords}\n${formatCites(bigCites)}`
  need(rawTooLong.length > 20_000, "Raw add text should exceed 20,000 chars.")
  const fittedAdd = fitAddText(rawTooLong, 20_000)
  need(fittedAdd.length <= 20_000, `fitAddText exceeded 20,000: ${fittedAdd.length}`)
  need(fittedAdd.includes("PERSON_START") && fittedAdd.includes("PERSON_END"), "fitAddText cut person's words!")
  need(fittedAdd.includes("COMMENT_ONE_INTACT") && fittedAdd.includes("COMMENT_TWO_INTACT"), "fitAddText cut comments!")
  need(/cut: [\d,]+ of [\d,]+ characters/.test(fittedAdd), "fitAddText must show cut notice.")

  // Extreme probe: 19,400-char person words + 10 cites with 490-char comments (words + comments alone > 20,000):
  // passages are cut to 0 chars (no 1-char scraps, explicit cut: 0 of N), and NEITHER person words NOR any comment is cut!
  const hugePerson = "HUGE_START " + "w".repeat(19_380) + " HUGE_END"
  need(hugePerson.length === 19_400, `Expected 19,400 chars, got ${hugePerson.length}`)
  const tenHeavyCites: Cite[] = Array.from({ length: 10 }, (_, i) => ({
    from: "god" as const,
    where: `The God, 14:0${i} UTC`,
    text: `PASSAGE_BODY_${i} ` + "p".repeat(600),
    note: `NOTE${i} ` + "c".repeat(480) + ` END${i}`,
  }))
  const heavyOut = formatMessageCites(hugePerson, tenHeavyCites, 20_000)
  need(heavyOut.includes("HUGE_START") && heavyOut.includes("HUGE_END"), "formatMessageCites cut 19,400-char person words!")
  for (let i = 0; i < 10; i++) {
    need(heavyOut.includes(`NOTE${i}`) && heavyOut.includes(`END${i}`), `formatMessageCites dropped comment NOTE${i}!`)
    need(heavyOut.includes(`(cut: 0 of ${tenHeavyCites[i]!.text.length} characters)`), `Expected cut: 0 of N for cite ${i}`)
    need(!heavyOut.includes(`> P`), `fitCites(cites, 0) must not leave 1-char passage scraps:\n${heavyOut.slice(19_400)}`)
  }
  const heavyRaw = `${hugePerson}\n${formatCites(tenHeavyCites)}`
  const heavyAdd = fitAddText(heavyRaw, 20_000)
  need(heavyAdd === heavyOut && fitAddText(heavyAdd, 20_000) === heavyOut, "fitAddText must match formatMessageCites and be idempotent without cutting comments!")

  // Real <Markdown> component matching: links, bare URLs, bold, italic, inline code, lists, fenced code, table.
  const mdSource = [
    "## Release checklist",
    "",
    "Read [the deployment guide](https://hidden-target.example/secret-slug) and visit https://ichor.example/live/status for **bold *nested italic* and `inline_code`**.",
    "",
    "- First bullet item with **strong** words",
    "- Second bullet item",
    "  continued on next line",
    "",
    "1. Ordered step one",
    "2. Ordered step two",
    "",
    "```typescript",
    "const fontSize = 16",
    "const lineHeight = 1.4",
    "```",
    "",
    "| Metric | Value |",
    "| --- | ---: |",
    "| Latency | 42ms |",
  ].join("\n")

  const renderedHtml = renderToStaticMarkup(createElement(Markdown, { text: mdSource }))
  const renderedVisible = htmlVisibleText(renderedHtml)
  need(standsInMarkdown(renderedVisible, mdSource), `Full rendered <Markdown> text must match source.\nVisible:\n${renderedVisible}`)
  for (const snippetText of [
    "Release checklist",
    "the deployment guide and visit ichor.example/live/status",
    "bold nested italic and inline_code",
    "First bullet item with strong words",
    "Second bullet item\ncontinued on next line",
    "Ordered step one\nOrdered step two",
    "const fontSize = 16\nconst lineHeight = 1.4",
    "Metric\nValue\nLatency\n42ms",
    cut(renderedVisible, 140).text,
  ]) {
    need(standsInMarkdown(snippetText, mdSource), `Rendered Markdown passage was not found in source: ${JSON.stringify(snippetText)}`)
  }
  for (const hiddenOrFake of [
    "hidden-target.example",
    "secret-slug",
    "https://ichor.example",
    "typescript",
    "completely invented sentence",
    "Release checklist [...] completely invented",
  ]) {
    need(!standsInMarkdown(hiddenOrFake, mdSource), `Hidden or invented text falsely matched Markdown source: ${JSON.stringify(hiddenOrFake)}`)
  }
}

// --- 2. Real server over /live and /api/say ---

const home = mkdtempSync("/tmp/ichor-cite-"), port = freePort(), url = `http://127.0.0.1:${port}`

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
      for (const end = Date.now() + 10_000; Date.now() < end; await Bun.sleep(5)) {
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

  const o0 = live(ownerCookie)
  await o0.until("o0 hello", m => m.docs)

  const make = async (name: string) => {
    o0.order("project", { url: `https://example.invalid/${name.toLowerCase()}.git`, name })
    return await o0.until(`${name} created`, m => m.kind === "project" && m.doc?.name === name && m.doc)
  }
  const alpha = await make("Alpha"), beta = await make("Beta"), hall = await make("Hall")
  for (const email of ["g1@example.com", "g2@example.com", "g3@example.com", "g4@example.com", "g5@example.com"]) o0.order("people.add", { project: hall.id, email })
  await o0.until("All guests let in", m => m.kind === "project" && m.doc?.id === hall.id && m.doc?.expected?.length === 5)
  const guest1Cookie = await oauthSignIn("/auth/login", { sub: "guest-1", email: "g1@example.com", name: "Guest One" })
  const guest2Cookie = await oauthSignIn("/auth/login", { sub: "guest-2", email: "g2@example.com", name: "Guest Two" })
  const guest3Cookie = await oauthSignIn("/auth/login", { sub: "guest-3", email: "g3@example.com", name: "Guest Three" })
  const guest4Cookie = await oauthSignIn("/auth/login", { sub: "guest-4", email: "g4@example.com", name: "Guest Four" })
  const guest5Cookie = await oauthSignIn("/auth/login", { sub: "guest-5", email: "g5@example.com", name: "Guest Five" })
  o0.close()

  // Seed messages, quests, findings, and tasks in DB, then restart.
  app.kill()
  await app.exited

  const db = new Database(`${home}/ichor.db`)
  const now = Date.UTC(2026, 4, 10, 14, 5, 17, 321)
  const putDoc = (kind: string, doc: { id: string }) =>
    db.run("INSERT OR REPLACE INTO docs VALUES (?, ?, ?)", [kind, doc.id, JSON.stringify(doc)])

  const ownerRow = db.query<{ json: string }, [string]>("SELECT json FROM docs WHERE kind = 'user' AND id = ?").get("owner")!
  putDoc("user", { ...JSON.parse(ownerRow.json), name: "Mario" })

  const godTurnAt = now - 120_000
  const alphaRow = db.query<{ json: string }, [string]>("SELECT json FROM docs WHERE kind = 'project' AND id = ?").get(alpha.id)!
  putDoc("project", {
    ...JSON.parse(alphaRow.json),
    godTurns: [{ started: godTurnAt, ended: godTurnAt + 5_000, thread: "thr-god-alpha-1", server: "local", model: "claude/opus", state: "done" }],
  })
  const hallRow = db.query<{ json: string }, [string]>("SELECT json FROM docs WHERE kind = 'project' AND id = ?").get(hall.id)!
  putDoc("project", {
    ...JSON.parse(hallRow.json),
    godTurns: [{ started: now, ended: now + 5_000, thread: "thr-god-hall-1", server: "local", model: "claude/opus", state: "done" }],
  })

  const alphaOwnerMsg: Message = { id: "100000000000000000000001", project: alpha.id, from: "you", by: "owner", text: "Owner private secret message in Alpha.", at: now - 60_000 }
  const alphaGodMsg: Message = { id: "reply-alpha-god-1", project: alpha.id, from: "god", text: "The God checked **header spacing** and [the spec](https://secret-docs.example/spec).", at: now }
  const betaOwnerMsg: Message = { id: "100000000000000000000002", project: beta.id, from: "you", by: "owner", text: "Owner message in Beta.", at: now - 50_000 }
  const qAlphaTip = "1111111222222233333334444444555555566666"
  const tAlpha3Commit = "9999999888888877777776666666555555544444"
  const qAlpha: Quest = {
    id: "q-alpha-12", n: 12, project: alpha.id, title: "Larger font", goal: "Increase heading size across pages.",
    words: ["Make titles readable on phone."],
    plan: { summary: "Bump heading sizes in CSS.", tests: ["Check 360px"], risks: [], assumed: [] },
    built: "Increased heading sizes to 24px.",
    evidence: ["Verified on phone sheet."],
    findings: [{ n: 1, text: "Sidebar title still 14px.", weight: "must", rounds: [1, 2], open: true }],
    tip: qAlphaTip,
    commit: "aaaaaaa1111111bbbbbbb2222222ccccccc33333",
    agents: [{ thread: "thr-alpha-builder-3", role: "builder", n: 3, server: "local", model: "claude/opus", started: now - 35_000, ended: now - 30_000, state: "done" }],
    state: "working", round: 2, at: now - 40_000,
  }
  const tAlpha3: Task = {
    id: "q-alpha-12-3", quest: qAlpha.id, n: 3, title: "Update header CSS",
    brief: "Set heading font-size to 24px in style.css.", done_means: "Headings are 24px.",
    commit: tAlpha3Commit,
    after: [], state: "done", tries: 1,
  }
  const stateLineAlpha: Message = { id: `stuck-${qAlpha.id}-1-1-aaa`, project: alpha.id, from: "god", quest: qAlpha.id, text: "Quest 12 is waiting.", at: now + 60_000 }

  const qHall: Quest = {
    id: "q-hall-15", n: 15, project: hall.id, title: "Hall search bar",
    goal: "Shared hall search goal.",
    words: ["Add search bar to hall."],
    plan: { summary: "Add a **search input** to the hall header.", tests: [], risks: [], assumed: [] },
    built: "Added the search input to the top bar.",
    findings: [{ n: 1, text: "Search input alignment off by 2px.", weight: "must", rounds: [1], open: true }],
    tip: "2222222333333344444445555555666666677777",
    agents: [{ thread: "thr-1", role: "builder", n: 1, server: "local", model: "claude/opus", started: now - 25_000, ended: now - 20_000, state: "done" }],
    state: "working", round: 1, at: now - 30_000,
  }
  const tHall1: Task = {
    id: "q-hall-15-1", quest: qHall.id, n: 1, title: "Wire hall search input",
    brief: "Render the hall search input cleanly.", done_means: "ok", after: [], state: "running", tries: 1,
  }
  const hallGodMdMsg: Message = {
    id: "reply-hall-god-md", project: hall.id, from: "god",
    text: "Check [the release notes](https://hidden-link.example/private-id) and https://ichor.example/hall with **bold `code_bit`**.\n\n- Bullet alpha\n- Bullet beta",
    at: now,
  }
  const hallFromBeta: Message = {
    id: "200000000000000000000001", project: hall.id, from: "you", by: beta.id, back: true, other: beta.id,
    text: "Beta answers Hall privately.", at: now - 20_000,
  }

  // Seed member-visibility proof, media, timeline (current & legacy) and filtered-title fixtures.
  const userRows = db.query<{ id: string; json: string }, []>("SELECT id, json FROM docs WHERE kind = 'user'").all()
  const guest1Id = userRows.find(r => JSON.parse(r.json).email === "g1@example.com")?.id
  need(guest1Id, "Guest One user record not found.")

  const userOutsider: User = {
    id: "user-outsider-99", name: "HiddenOutsiderUser", email: "outsider@example.com", role: "guest", at: now - 100_000,
  }
  const leaderHall: Leader = {
    id: "leader-hall-1", project: hall.id, name: "Ariadne", field: "search", avatar: 1, xp: 10, level: 2, delivered: 3, memory: [], skills: [], at: now - 100_000,
  }
  const leaderAlpha: Leader = {
    id: "leader-alpha-1", project: alpha.id, name: "SecretAlphaLeader", field: "core", avatar: 2, xp: 10, level: 2, delivered: 1, memory: [], skills: [], at: now - 100_000,
  }

  const mediaDir = `${home}/media`
  mkdirSync(mediaDir, { recursive: true })
  const seedMedia = (id: string, project: string, type: string, content: string | null): Media => {
    const size = content !== null ? Buffer.byteLength(content, "utf8") : 64
    if (content !== null) writeFileSync(`${mediaDir}/${id}`, content, "utf8")
    return { id, name: `${id}.txt`, type, size, by: "ichor", at: now, project }
  }
  const mQLinkedNow = seedMedia("m_q_linked_now", hall.id, "text/plain", "QUEST_LINKED_NOW_OUTPUT_VISIBLE passed without Alpha")
  const mQLinkedBefore = seedMedia("m_q_linked_before", hall.id, "text/plain", "QUEST_LINKED_BEFORE_OUTPUT_VISIBLE failed without Beta")
  const mQUnlinkedNow = seedMedia("m_q_unlinked_now", hall.id, "text/plain", "UNLINKED_PROOF_OUTPUT_HIDDEN")
  const mT1Now = seedMedia("m_t1_now", hall.id, "text/plain", "TASK_ONE_NOW_OUTPUT_VISIBLE checked against Alpha at 10.0.0.42")
  const mT1Before = seedMedia("m_t1_before", hall.id, "text/plain", "TASK_ONE_BEFORE_OUTPUT_VISIBLE failed on Beta with /home/ops/secrets/db.env")
  const mT2Now = seedMedia("m_t2_now", hall.id, "text/plain", "TASK_TWO_NOW_OUTPUT_VISIBLE footer green")
  const mAlphaOnly = seedMedia("m_alpha_only", alpha.id, "text/plain", "ALPHA_PROJECT_MEDIA_SECRET_LINE")
  const mHallBin = seedMedia("m_hall_bin", hall.id, "application/octet-stream", "HALL_BINARY_MEDIA_SECRET_LINE")
  const mHallMissing = seedMedia("m_hall_missing", hall.id, "text/plain", null)

  const qHallProof: Quest = {
    id: "q-hall-16", n: 16, project: hall.id,
    title: "Verify Hall search against Alpha 10.0.0.42",
    goal: "Keep hall proof and timeline citations scoped to visible text.",
    words: ["TIMELINE_NOTE_VISIBLE_EXCERPT for Alpha"],
    why: "Status paused for [hall checklist](https://hidden-status-link.example/private-why) after Alpha",
    hero: leaderHall.id,
    plan: { summary: "Verify hall proof plan summary.", tests: [], risks: [], assumed: [] },
    proofs: [
      {
        id: "Q_LINKED",
        what: { run: "bun test hall-linked-proof", before: true },
        state: "ok",
        now: { key: "ql-now", commit: "1234567890abcdef", tree: "tq1", code: 0, ms: 3_000, at: now, server: "local", last: "linked now last", out: mQLinkedNow.id },
        before: { key: "ql-before", commit: "fedcba0987654321", tree: "tq1b", code: 1, ms: 2_000, at: now - 5_000, server: "local", last: "linked before last", out: mQLinkedBefore.id },
      },
      {
        id: "Q_UNLINKED",
        what: { run: "bun test unlinked-secret-command" },
        state: "ok",
        why: "UNLINKED_PROOF_WHY_HIDDEN",
        now: { key: "qu-now", commit: "0000111122223333", tree: "tqu1", code: 0, ms: 1_000, at: now, server: "local", last: "UNLINKED_PROOF_LAST_HIDDEN", out: mQUnlinkedNow.id },
      },
      {
        id: "Q_BAD_MEDIA",
        what: { run: "bun test hall-unavailable-media" },
        state: "ok",
        now: { key: "qbm-now", commit: "4444555566667777", tree: "tqbm1", code: 0, ms: 1_000, at: now, server: "local", last: "", out: mAlphaOnly.id },
        before: { key: "qbm-before", commit: "88889999aaaabbbb", tree: "tqbm1b", code: 1, ms: 1_000, at: now - 2_000, server: "local", last: "", out: mHallMissing.id },
      },
    ],
    asked: [
      { of: 1, what: "Hall search proof row visible description", there: true, saw: "Angel observed linked proof passing", proofs: ["Q_LINKED"] },
      { of: 2, what: "Unavailable output proof row", there: true, saw: "Angel checked unavailable media", proofs: ["Q_BAD_MEDIA"] },
    ],
    events: [
      { at: now - 50_000, what: "posted" },
      { at: now - 45_000, what: "taken", who: leaderHall.id },
      { at: now - 42_000, what: "step", step: "branch", why: "SKIPPED_STEP_EVENT_SECRET_TEXT" },
      { at: now - 40_000, what: "begun", n: 1 },
      { at: now - 35_000, what: "added", direct: true, who: guest1Id, why: "TIMELINE_NOTE_VISIBLE_EXCERPT for Alpha" },
      { at: now - 30_000, what: "back", n: 1, why: "See [the timeline checklist](https://hidden-timeline-link.example/private-ref) and fix **spacing** against Beta" },
      { at: now - 25_000, what: "added", who: userOutsider.id, why: "Outsider event note" },
      { at: now - 20_000, what: "taken", who: leaderAlpha.id },
      { at: now - 15_000, what: "delivered" },
    ],
    state: "delivered", round: 1, at: now - 50_000, ended: now - 15_000,
  }
  const tProof1: Task = {
    id: "q-hall-16-1", quest: qHallProof.id, n: 1, role: "builder",
    title: "Task one checks Beta /home/ops/secrets/api.key",
    plain: "Confirm search query proof passes",
    brief: "TASK_ONE_BRIEF_ONLY_MARKER",
    done_means: "Task one proof passes.",
    proofs: [
      {
        id: "T1_P1", n: 1,
        what: { run: "bun test task-one-check", before: true },
        state: "ok",
        now: { key: "t1-now", commit: "aaaa1111bbbb2222", tree: "tt1", code: 0, ms: 2_000, at: now, server: "local", last: "t1 now last", out: mT1Now.id },
        before: { key: "t1-before", commit: "cccc3333dddd4444", tree: "tt1b", code: 1, ms: 1_500, at: now - 10_000, server: "local", last: "t1 before last", out: mT1Before.id },
      },
      {
        id: "T1_P2", n: 1,
        what: { run: "bun test task-one-inaccessible" },
        state: "ok",
        now: { key: "t1-bad1", commit: "1111aaaa2222bbbb", tree: "tt1x", code: 0, ms: 1_000, at: now, server: "local", last: "", out: mAlphaOnly.id },
        before: { key: "t1-bad2", commit: "3333cccc4444dddd", tree: "tt1y", code: 1, ms: 1_000, at: now - 2_000, server: "local", last: "", out: mHallBin.id },
      },
      {
        id: "T1_P3", n: 1,
        what: { run: "bun test task-one-missing-file" },
        state: "ok",
        now: { key: "t1-miss", commit: "5555eeee6666ffff", tree: "tt1z", code: 0, ms: 1_000, at: now, server: "local", last: "", out: mHallMissing.id },
      },
    ],
    after: [], state: "done", tries: 1,
  }
  const tProof2: Task = {
    id: "q-hall-16-2", quest: qHallProof.id, n: 2, role: "builder",
    title: "Task two updates footer",
    plain: "Confirm footer proof passes",
    brief: "TASK_TWO_BRIEF_ONLY_MARKER",
    done_means: "Task two proof passes.",
    proofs: [
      {
        id: "T2_P1", n: 2,
        what: { run: "bun test task-two-footer" },
        state: "ok",
        now: { key: "t2-now", commit: "eeee5555ffff6666", tree: "tt2", code: 0, ms: 1_000, at: now, server: "local", last: "t2 now last", out: mT2Now.id },
      },
    ],
    after: [], state: "done", tries: 1,
  }
  const stateLineHallProof: Message = {
    id: `stuck-${qHallProof.id}-1-1-bbb`, project: hall.id, from: "god", quest: qHallProof.id,
    text: "Quest 16 is waiting.", at: now + 60_000,
  }

  const qHallLegacy: Quest = {
    id: "q-hall-17", n: 17, project: hall.id,
    title: "Legacy Hall cleanup",
    goal: "Keep legacy timeline citations working.",
    hero: leaderHall.id,
    large: { at: now - 85_000, why: "LEGACY_LARGE_VISIBLE_WHY without [secret guide](https://legacy-hidden-href.example/private-doc) and Alpha" },
    leader: { server: "local", thread: "thr-leg-1", link: "", model: "claude/opus", started: now - 80_000, ended: now - 70_000 },
    judge: { server: "local", thread: "thr-leg-j", link: "", model: "claude/opus", started: now - 30_000, ended: now - 20_000 },
    found: ["LEGACY_UNDATED_FOUND_VISIBLE with [link text](https://undated-hidden.example/private-note) and Beta"],
    state: "delivered", round: 1, at: now - 90_000, ended: now - 10_000,
  }
  const tLegacy1: Task = {
    id: "q-hall-17-1", quest: qHallLegacy.id, n: 1, role: "builder",
    title: "Legacy task Alpha",
    brief: "Clean legacy widgets.",
    run: { server: "local", thread: "thr-leg-t1", link: "", model: "claude/opus", started: now - 60_000, ended: now - 40_000 },
    after: [], state: "done", tries: 1,
  }

  for (const [k, d] of [
    ["message", alphaOwnerMsg],
    ["message", alphaGodMsg],
    ["message", betaOwnerMsg],
    ["message", stateLineAlpha],
    ["message", hallGodMdMsg],
    ["message", hallFromBeta],
    ["message", stateLineHallProof],
    ["user", userOutsider],
    ["leader", leaderHall],
    ["leader", leaderAlpha],
    ["media", mQLinkedNow],
    ["media", mQLinkedBefore],
    ["media", mQUnlinkedNow],
    ["media", mT1Now],
    ["media", mT1Before],
    ["media", mT2Now],
    ["media", mAlphaOnly],
    ["media", mHallBin],
    ["media", mHallMissing],
    ["quest", qAlpha],
    ["quest", qHall],
    ["quest", qHallProof],
    ["quest", qHallLegacy],
    ["task", tAlpha3],
    ["task", tHall1],
    ["task", tProof1],
    ["task", tProof2],
    ["task", tLegacy1],
  ] as const) putDoc(k, d)
  db.close()

  app = spawnApp()
  await waitReady()

  const o1 = live(ownerCookie)
  const g1 = live(guest1Cookie)
  const g2 = live(guest2Cookie)
  const g3 = live(guest3Cookie)
  const g4 = live(guest4Cookie)
  const g5 = live(guest5Cookie)
  await o1.until("o1 hello", m => m.docs)
  await g1.until("g1 hello", m => m.docs)
  await g2.until("g2 hello", m => m.docs)
  await g3.until("g3 hello", m => m.docs)
  await g4.until("g4 hello", m => m.docs)
  await g5.until("g5 hello", m => m.docs)

  // 2a. Owner cites every supported place in Alpha, with spoofed where/from/by/project/of -> server ignores spoofed values!
  const multiId = "300000000000000000000001"
  o1.order("say", {
    id: multiId,
    project: alpha.id,
    text: "Fix all of these.",
    re: { message: alphaGodMsg.id },
    cites: [
      {
        message: alphaGodMsg.id,
        text: "The God checked header spacing",
        note: "Check mobile too",
        where: "SPOOFED_WHERE",
        sourceAt: now - 86_400_000,
        from: "you",
        by: "evil",
        project: beta.id,
        of: 999999,
      },
      {
        message: stateLineAlpha.id,
        text: "Quest 12 is waiting.",
        where: "SPOOFED_STATE",
      },
      {
        quest: qAlpha.id,
        text: "Larger font",
        note: "Whole quest ref",
        from: "god",
        project: beta.id,
      },
      {
        quest: qAlpha.id,
        part: "plan",
        text: "Bump heading sizes in CSS.",
      },
      {
        quest: qAlpha.id,
        part: "asked",
        text: "Make titles readable on phone.",
      },
      {
        quest: qAlpha.id,
        part: "built",
        text: "Increased heading sizes to 24px.",
      },
      {
        quest: qAlpha.id,
        part: "finding-1",
        text: "Sidebar title still 14px.",
        note: "Fix sidebar first",
      },
      {
        quest: qAlpha.id,
        part: "evidence",
        text: "Verified on phone sheet.",
      },
      {
        quest: qAlpha.id,
        part: "later",
        text: "Check footer too.",
      },
      {
        quest: qAlpha.id,
        task: tAlpha3.id,
        text: "Set heading font-size to 24px in style.css.",
        note: "Also set line-height",
        where: "SPOOFED_TASK",
      },
    ],
  })
  const multiMsg = await o1.until("multi cites saved", m => m.kind === "message" && m.doc?.id === multiId && m.doc) as Message
  need(multiMsg.cites?.length === 10 && multiMsg.re?.message === alphaGodMsg.id, `Expected 10 cites + re: ${JSON.stringify(multiMsg)}`)
  need(multiMsg.cites[0]!.sourceAt === alphaGodMsg.at && multiMsg.cites[1]!.sourceAt === stateLineAlpha.at,
    `Wrong source times for message and state line: ${JSON.stringify(multiMsg.cites.slice(0, 2))}`)
  need(multiMsg.cites[0]!.where === "The God, 14:05 UTC" && multiMsg.cites[0]!.from === "god" && multiMsg.cites[0]!.project === alpha.id && multiMsg.cites[0]!.by === undefined && multiMsg.cites[0]!.of === undefined,
    `Server trusted spoofed message cite fields: ${JSON.stringify(multiMsg.cites[0])}`)
  need(multiMsg.cites[1]!.quest === qAlpha.id && multiMsg.cites[1]!.where.includes("Quest 12: Larger font"),
    `State line cite wrong: ${JSON.stringify(multiMsg.cites[1])}`)
  need(multiMsg.cites[2]!.where === "Quest 12: Larger font" && multiMsg.cites[2]!.from === "quest" && multiMsg.cites[2]!.project === alpha.id,
    `Quest cite wrong: ${JSON.stringify(multiMsg.cites[2])}`)
  need(multiMsg.cites[6]!.where === "Quest 12: Larger font, finding of the Angel in round 2" && multiMsg.cites[6]!.part === "finding-1",
    `Finding cite where wrong: ${JSON.stringify(multiMsg.cites[6])}`)
  need(multiMsg.cites[9]!.where.startsWith("Quest 12: Larger font, task 3") && multiMsg.cites[9]!.task === tAlpha3.id && multiMsg.cites[9]!.note === "Also set line-height",
    `Task cite wrong: ${JSON.stringify(multiMsg.cites[9])}`)
  need(!JSON.stringify(multiMsg.cites).includes("SPOOFED"), `Spoofed string leaked into cites: ${JSON.stringify(multiMsg.cites)}`)
  need(!/t3\s*code/i.test(JSON.stringify(multiMsg.cites)), "Server-built where must never mention T3 Code.")

  // 2b. Message of ONLY cites (no text, no media) + resend confirmation.
  const onlyCiteId = "300000000000000000000002"
  o1.order("say", {
    id: onlyCiteId,
    project: alpha.id,
    text: "",
    cites: [{ quest: qAlpha.id, task: tAlpha3.id, text: "Set heading font-size to 24px.", note: "Do this now" }],
  })
  const onlyCiteMsg = await o1.until("only-cite saved", m => m.kind === "message" && m.doc?.id === onlyCiteId && m.doc) as Message
  need(onlyCiteMsg.text === "" && onlyCiteMsg.cites?.length === 1 && onlyCiteMsg.cites[0]!.note === "Do this now",
    `Only-cite message wrong: ${JSON.stringify(onlyCiteMsg)}`)
  o1.order("say", { id: onlyCiteId, project: alpha.id, text: "", cites: [{ message: "gone-id", text: "x" }] })
  await o1.until("only-cite resend confirmed", (_, all) => all.filter(m => m.got === onlyCiteId).length >= 2)

  // POST /api/say with cites-only message.
  const apiCiteId = "300000000000000000000003"
  const apiRes = await fetch(`${url}/api/say`, {
    method: "POST", headers: bearer,
    body: JSON.stringify({ id: apiCiteId, project: alpha.id, cites: [{ message: alphaOwnerMsg.id, text: "Owner private secret message in Alpha.", where: "FAKE" }] }),
  })
  const apiDoc = await apiRes.json() as Message
  need(apiRes.ok && apiDoc.cites?.[0]?.where === "Mario, 14:04 UTC" && apiDoc.cites[0].by === "owner" && apiDoc.cites[0].sourceAt === alphaOwnerMsg.at,
    `POST /api/say cite failed: ${JSON.stringify(apiDoc)}`)

  // 2c. Quest 15 live: owner cites agent work, God's turn, and changed lines (with server-resolved commit & where).
  const q15OkId = "310000000000000000000001"
  o1.order("say", {
    id: q15OkId,
    project: alpha.id,
    text: "Check agent, turn, and diff lines.",
    cites: [
      { quest: qAlpha.id, agent: "thr-alpha-builder-3", text: "Builder verified 24px heading.", note: "Check spacing", where: "SPOOFED_AGENT" },
      { turn: godTurnAt, text: "God planned quest 12.", note: "Check reasoning", where: "SPOOFED_TURN", sourceAt: now },
      { quest: qAlpha.id, change: { view: "quest", path: "src/a.ts", line: 10, to: 14, side: "new", commit: "fakecommit" }, text: "+const headingPx = 24", note: "Keep constant exported" },
      { quest: qAlpha.id, change: { view: "task-3", path: "src/style.css", line: 22, side: "old" }, text: "font-size: 14px;" },
    ],
  })
  const q15Msg = await o1.until("Q15 owner cites saved", m => m.kind === "message" && m.doc?.id === q15OkId && m.doc) as Message
  need(q15Msg.cites?.length === 4, `Expected 4 Q15 cites: ${JSON.stringify(q15Msg.cites)}`)
  need(q15Msg.cites[0]!.agent === "thr-alpha-builder-3" && q15Msg.cites[0]!.where === "Quest 12: Larger font, Task 3" && q15Msg.cites[0]!.note === "Check spacing",
    `Agent cite wrong: ${JSON.stringify(q15Msg.cites[0])}`)
  need(q15Msg.cites[1]!.turn === godTurnAt && q15Msg.cites[1]!.from === "god" && q15Msg.cites[1]!.sourceAt === undefined && q15Msg.cites[1]!.where === "God's turn, 14:03 UTC" && q15Msg.cites[1]!.note === "Check reasoning",
    `God turn cite wrong: ${JSON.stringify(q15Msg.cites[1])}`)
  need(q15Msg.cites[2]!.change?.commit === qAlphaTip && q15Msg.cites[2]!.change?.path === "src/a.ts" && q15Msg.cites[2]!.change?.line === 10 && q15Msg.cites[2]!.change?.to === 14 && q15Msg.cites[2]!.where === "src/a.ts, lines 10 to 14, changes of quest 12",
    `Quest change cite wrong: ${JSON.stringify(q15Msg.cites[2])}`)
  need(q15Msg.cites[3]!.change?.commit === tAlpha3Commit && q15Msg.cites[3]!.change?.side === "old" && q15Msg.cites[3]!.where === "src/style.css, line 22, old, changes of quest 12",
    `Task change cite wrong: ${JSON.stringify(q15Msg.cites[3])}`)
  need(!JSON.stringify(q15Msg.cites).includes("SPOOFED") && !JSON.stringify(q15Msg.cites).includes("fakecommit"),
    `Spoofed fields leaked in Q15 cites: ${JSON.stringify(q15Msg.cites)}`)
  const q15Formatted = formatCites(q15Msg.cites)
  need(q15Formatted.includes("2. God's turn, 14:03 UTC:"), `Wrong turn prompt label:\n${q15Formatted}`)
  need(q15Formatted.includes(`src/a.ts, lines 10 to 14, changes of quest 12 (commit ${qAlphaTip}):`) && q15Formatted.includes("Person's comment: Keep constant exported"),
    `Formatted Q15 change cite wrong:\n${q15Formatted}`)

  // Owner invalid Q15 cites (unknown agent, unknown turn, secret path, traversal path, unknown task view) refused with BAD_CITE.
  for (const [label, pid, cite] of [
    ["unknown-agent", "310000000000000000000002", { quest: qAlpha.id, agent: "thr-missing", text: "x" }],
    ["unknown-turn", "310000000000000000000003", { turn: godTurnAt - 55_000, text: "x" }],
    ["secret-env", "310000000000000000000004", { quest: qAlpha.id, change: { view: "quest", path: ".env", line: 1, side: "new" }, text: "API_KEY=1" }],
    ["traversal-path", "310000000000000000000005", { quest: qAlpha.id, change: { view: "quest", path: "../etc/passwd", line: 1, side: "new" }, text: "root" }],
    ["unknown-task-view", "310000000000000000000006", { quest: qAlpha.id, change: { view: "task-99", path: "src/a.ts", line: 1, side: "new" }, text: "x" }],
  ] as const) {
    o1.order("say", { id: pid, project: alpha.id, text: "Check", cites: [cite] })
    const err = await o1.until(`Q15 invalid refusal for ${label}`, m => m.wrong && m.id === pid && m)
    need(!err.again && err.wrong === "What you cited is not here.", `Expected BAD_CITE for ${label}: ${JSON.stringify(err)}`)
  }

  // 2d. Secret key in passage and comment is hidden; comment > 500 chars trimmed to 500.
  const fakeKey = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"
  const secId = "300000000000000000000004"
  o1.order("say", {
    id: secId,
    project: alpha.id,
    text: "Look at this.",
    cites: [{
      message: alphaOwnerMsg.id,
      text: `Use token ${fakeKey} in header`,
      note: `Do not leak ${fakeKey} ` + "z".repeat(600),
    }],
  })
  const secMsg = await o1.until("secret cite saved", m => m.kind === "message" && m.doc?.id === secId && m.doc) as Message
  need(!JSON.stringify(secMsg.cites).includes(fakeKey), `Secret leaked in cite: ${JSON.stringify(secMsg.cites)}`)
  need(secMsg.cites![0]!.text.includes("(hidden)") && secMsg.cites![0]!.note!.includes("(hidden)"),
    `Expected (hidden) replacement: ${JSON.stringify(secMsg.cites)}`)
  need(secMsg.cites![0]!.note!.length <= MAX_CITE_NOTE, `Comment exceeded 500 chars: ${secMsg.cites![0]!.note!.length}`)

  // 2e. 11 cites refused; 50,000-character passage accepted and cut with `of`; 10 long cites capped to 12,000 total.
  const elevenId = "300000000000000000000005"
  o1.order("say", {
    id: elevenId,
    project: alpha.id,
    text: "Too many",
    cites: Array.from({ length: 11 }, (_, i) => ({ message: alphaOwnerMsg.id, text: `Passage ${i}` })),
  })
  const elevenErr = await o1.until("11 cites refused", m => m.wrong && m.id === elevenId && m)
  need(!elevenErr.again && /10/.test(elevenErr.wrong), `Expected 10-cite limit refusal: ${JSON.stringify(elevenErr)}`)

  const fiftyK = Array.from({ length: 6_300 }, (_, i) => `tok${String(i).padStart(4, "0")}`).join(" ")
  need(fiftyK.length >= 50_000, `Expected >= 50,000 chars, got ${fiftyK.length}`)
  const exact50k = fiftyK.slice(0, 50_000).trimEnd()
  const bigId = "300000000000000000000006"
  o1.order("say", {
    id: bigId,
    project: alpha.id,
    text: "Long passage",
    cites: [{ message: alphaOwnerMsg.id, text: exact50k }],
  })
  const bigMsg = await o1.until("50k cite saved", m => m.kind === "message" && m.doc?.id === bigId && m.doc) as Message
  need(bigMsg.cites![0]!.text.length <= MAX_CITE_CHARS && bigMsg.cites![0]!.text.includes("[...]") && bigMsg.cites![0]!.of === exact50k.length,
    `50k passage not cut properly: len=${bigMsg.cites![0]!.text.length} of=${bigMsg.cites![0]!.of}`)

  const totalCapId = "300000000000000000000007"
  const each1800 = Array.from({ length: 260 }, (_, i) => `seg${String(i).padStart(3, "0")}`).join(" ").slice(0, 1_800).trimEnd()
  o1.order("say", {
    id: totalCapId,
    project: alpha.id,
    text: "Ten long",
    cites: Array.from({ length: 10 }, () => ({ message: alphaOwnerMsg.id, text: each1800 })),
  })
  const totalCapMsg = await o1.until("10 long cites saved", m => m.kind === "message" && m.doc?.id === totalCapId && m.doc) as Message
  const sumCap = totalCapMsg.cites!.reduce((s, c) => s + c.text.length, 0)
  need(sumCap <= MAX_CITES_TOTAL && totalCapMsg.cites!.every(c => c.of === each1800.length),
    `10 long cites exceeded ${MAX_CITES_TOTAL}: sum=${sumCap}`)

  // 2f. Shared God rules: valid member cites (Markdown message, quest plan/built, task), live to all members & owner.
  const sharedMemberCiteId = "400000000000000000000001"
  g1.order("say", {
    id: sharedMemberCiteId,
    project: hall.id,
    text: "Look at this passage.",
    cites: [
      { message: hallGodMdMsg.id, text: "the release notes and ichor.example/hall with bold code_bit", note: "Agree with this", where: "SPOOF", sourceAt: 1 },
      { quest: qHall.id, part: "plan", text: "Add a search input to the hall header." },
      { quest: qHall.id, part: "built", text: "Added the search input to the top bar." },
      { quest: qHall.id, task: tHall1.id, text: "Render the hall search input cleanly.", note: "Check task 1" },
    ],
  })
  const sharedMemberMsg = await g1.until("member cite saved", m => m.kind === "message" && m.doc?.id === sharedMemberCiteId && m.doc) as Message
  need(sharedMemberMsg.note === "open" && sharedMemberMsg.cites?.length === 4 && sharedMemberMsg.cites[0]!.sourceAt === hallGodMdMsg.at && sharedMemberMsg.cites[0]!.where === "The God, 14:05 UTC",
    `Member shared-God cite wrong: ${JSON.stringify(sharedMemberMsg.cites)}`)
  // Guest 2 and owner in Hall also see the cites live.
  for (const [who, sock] of [["member 2", g2], ["owner", o1]] as const) {
    const saw = await sock.until(`${who} sees hall cites`, m => m.kind === "message" && m.doc?.id === sharedMemberCiteId && m.doc) as Message
    need(saw.cites?.length === 4 && saw.cites[0]!.sourceAt === hallGodMdMsg.at && saw.cites[0]!.note === "Agree with this" && saw.cites[3]!.task === tHall1.id,
      `${who} missing cites: ${JSON.stringify(saw)}`)
  }

  // 2g. Scope & member refusals: ALL must be final (no `again`) and return the EXACT SAME sentence!
  const refusalCases: [string, ReturnType<typeof live>, object][] = [
    ["owner-other-god-msg", o1, { id: "500000000000000000000001", project: hall.id, text: "x", cites: [{ message: alphaOwnerMsg.id, text: "Owner private secret message in Alpha." }] }],
    ["member-from-alpha-chat", g1, { id: "500000000000000000000002", project: hall.id, text: "x", cites: [{ message: alphaOwnerMsg.id, text: "Owner private secret message in Alpha." }] }],
    ["member-from-beta-chat", g1, { id: "500000000000000000000003", project: hall.id, text: "x", cites: [{ message: betaOwnerMsg.id, text: "Owner message in Beta." }] }],
    ["member-hidden-cross-god", g1, { id: "500000000000000000000004", project: hall.id, text: "x", cites: [{ message: hallFromBeta.id, text: "Beta answers Hall privately." }] }],
    ["member-missing-msg", g1, { id: "500000000000000000000005", project: hall.id, text: "x", cites: [{ message: "does-not-exist", text: "Anything" }] }],
    ["owner-other-god-quest", o1, { id: "500000000000000000000006", project: hall.id, text: "x", cites: [{ quest: qAlpha.id, text: "Larger font" }] }],
    ["member-other-god-quest", g1, { id: "500000000000000000000007", project: hall.id, text: "x", cites: [{ quest: qAlpha.id, text: "Larger font" }] }],
    ["member-other-god-task", g1, { id: "500000000000000000000008", project: hall.id, text: "x", cites: [{ quest: qAlpha.id, task: tAlpha3.id, text: "Set heading font-size to 24px in style.css." }] }],
    ["member-change", g1, { id: "500000000000000000000009", project: hall.id, text: "x", cites: [{ quest: qHall.id, change: { view: "quest", path: "src/a.ts", line: 10, side: "new" }, text: "const x = 1" }] }],
    ["member-agent", g1, { id: "50000000000000000000000a", project: hall.id, text: "x", cites: [{ quest: qHall.id, agent: "thr-1", text: "agent text" }] }],
    ["member-turn", g1, { id: "50000000000000000000000b", project: hall.id, text: "x", cites: [{ turn: now, text: "turn text" }] }],
    ["member-invented-msg", g1, { id: "50000000000000000000000c", project: hall.id, text: "x", cites: [{ message: hallGodMdMsg.id, text: "Completely invented passage" }] }],
    ["member-hidden-href", g1, { id: "50000000000000000000000d", project: hall.id, text: "x", cites: [{ message: hallGodMdMsg.id, text: "hidden-link.example/private-id" }] }],
    ["member-invented-quest", g1, { id: "50000000000000000000000e", project: hall.id, text: "x", cites: [{ quest: qHall.id, part: "plan", text: "Invented plan sentence not in Hall" }] }],
    ["member-invented-task", g1, { id: "50000000000000000000000f", project: hall.id, text: "x", cites: [{ quest: qHall.id, task: tHall1.id, text: "Invented task text not in Hall" }] }],
  ]
  const refusalSentences = new Set<string>()
  for (const [label, sock, payload] of refusalCases) {
    const pid = (payload as { id: string }).id
    sock.order("say", payload)
    const err = await sock.until(`Refusal expected for ${label}`, m => m.wrong && m.id === pid && m)
    need(!err.again, `Refusal for ${label} must be final (no again).`)
    refusalSentences.add(err.wrong)
  }
  need(refusalSentences.size === 1, `All cite refusals must share one exact sentence, got: ${[...refusalSentences].join(" | ")}`)

  // 2h. Member proof, proof output, current & legacy timeline validation, plus safe stored labels.
  const guestPool = [g2, g3, g4, g5]
  let guestIdx = 0
  const nextGuest = () => guestPool[guestIdx++ % guestPool.length]!

  const expectedQuestTitle = "Verify Hall search against another God (a server)"
  const expectedTask1Title = "Task one checks another God (hidden)"
  const checkCleanLabels = (label: string, cites: Cite[] | undefined, expectedWhere: string[]) => {
    need(cites && cites.length === expectedWhere.length, `${label}: expected ${expectedWhere.length} cites, got ${JSON.stringify(cites)}`)
    for (let i = 0; i < expectedWhere.length; i++) {
      const w = cites[i]!.where
      need(w === expectedWhere[i], `${label} cite ${i} where mismatch: expected ${JSON.stringify(expectedWhere[i])}, got ${JSON.stringify(w)}`)
      need(!/Alpha|Beta|10\.0\.0\.42|\/home\/ops\/secrets\/api\.key/.test(w), `${label} cite ${i} leaked filtered words into stored where: ${JSON.stringify(w)}`)
    }
  }

  // Accepted member cites: quest linked proof (description, Angel saw, command, cleaned now & before outputs).
  const proofQuestCiteId = "410000000000000000000001"
  {
    const g = nextGuest()
    g.order("say", {
      id: proofQuestCiteId,
      project: hall.id,
      text: "Check linked quest proof excerpts.",
      cites: [
        { quest: qHallProof.id, part: "proof", text: "Hall search proof row visible description" },
        { quest: qHallProof.id, part: "proof", text: "Angel observed linked proof passing" },
        { quest: qHallProof.id, part: "proof", text: "bun test hall-linked-proof" },
        { quest: qHallProof.id, part: "proof", text: "QUEST_LINKED_NOW_OUTPUT_VISIBLE passed without another God" },
        { quest: qHallProof.id, part: "proof", text: "QUEST_LINKED_BEFORE_OUTPUT_VISIBLE failed without another God" },
      ],
    })
    await g.until("quest proof cite ack", m => m.got === proofQuestCiteId)
    const ownerSaw = await o1.until("owner sees quest proof cites", m => m.kind === "message" && m.doc?.id === proofQuestCiteId && m.doc) as Message
    checkCleanLabels("owner feed quest proof", ownerSaw.cites, Array<string>(5).fill(`Quest 16: ${expectedQuestTitle}, proof`))
  }

  // Accepted member cites: task-scoped proofs across two tasks (command, description, cleaned now & before outputs).
  const proofTaskCiteId = "410000000000000000000002"
  {
    const g = nextGuest()
    g.order("say", {
      id: proofTaskCiteId,
      project: hall.id,
      text: "Check task proof excerpts.",
      cites: [
        { quest: qHallProof.id, part: "proof", task: tProof1.id, text: "Confirm search query proof passes" },
        { quest: qHallProof.id, part: "proof", task: tProof1.id, text: "bun test task-one-check" },
        { quest: qHallProof.id, part: "proof", task: tProof1.id, text: "TASK_ONE_NOW_OUTPUT_VISIBLE checked against another God at (a server)" },
        { quest: qHallProof.id, part: "proof", task: tProof1.id, text: "TASK_ONE_BEFORE_OUTPUT_VISIBLE failed on another God with (hidden)" },
        { quest: qHallProof.id, part: "proof", task: tProof2.id, text: "TASK_TWO_NOW_OUTPUT_VISIBLE footer green" },
      ],
    })
    await g.until("task proof cite ack", m => m.got === proofTaskCiteId)
    const ownerSaw = await o1.until("owner sees task proof cites", m => m.kind === "message" && m.doc?.id === proofTaskCiteId && m.doc) as Message
    const t1Where = `Quest 16: ${expectedQuestTitle}, task 1: ${expectedTask1Title}`
    const t2Where = `Quest 16: ${expectedQuestTitle}, task 2: Task two updates footer`
    checkCleanLabels("owner feed task proof", ownerSaw.cites, [t1Where, t1Where, t1Where, t1Where, t2Where])
  }

  // Accepted member cites: current timeline (leader, filtered task title, user, cleaned note, Markdown link text) and legacy timeline.
  const timelineCiteId = "410000000000000000000003"
  {
    const g = nextGuest()
    g.order("say", {
      id: timelineCiteId,
      project: hall.id,
      text: "Check current and legacy timeline excerpts.",
      cites: [
        { quest: qHallProof.id, part: "timeline", text: "Ariadne took the quest" },
        { quest: qHallProof.id, part: "timeline", text: `Part #1, ${expectedTask1Title} began` },
        { quest: qHallProof.id, part: "timeline", text: "Guest One added a note" },
        { quest: qHallProof.id, part: "timeline", text: "TIMELINE_NOTE_VISIBLE_EXCERPT for another God" },
        { quest: qHallProof.id, part: "timeline", text: "See the timeline checklist and fix spacing against another God" },
        { quest: qHallLegacy.id, part: "timeline", text: "Ariadne started planning" },
        { quest: qHallLegacy.id, part: "timeline", text: "LEGACY_LARGE_VISIBLE_WHY without secret guide and another God" },
        { quest: qHallLegacy.id, part: "timeline", text: "LEGACY_UNDATED_FOUND_VISIBLE with link text and another God" },
        { quest: qHallLegacy.id, part: "timeline", text: "Part #1, Legacy task another God is done" },
      ],
    })
    await g.until("timeline cite ack", m => m.got === timelineCiteId)
    const ownerSaw = await o1.until("owner sees timeline cites", m => m.kind === "message" && m.doc?.id === timelineCiteId && m.doc) as Message
    checkCleanLabels("owner feed timeline", ownerSaw.cites, [
      ...Array<string>(5).fill(`Quest 16: ${expectedQuestTitle}, timeline`),
      ...Array<string>(4).fill("Quest 17: Legacy Hall cleanup, timeline"),
    ])
  }

  // Accepted member cites: whole quest, task without part, status, rounds and state-line message store only visible filtered titles.
  const safeLabelCiteId = "410000000000000000000004"
  {
    const g = nextGuest()
    g.order("say", {
      id: safeLabelCiteId,
      project: hall.id,
      text: "Check safe labels on quest, task, status, rounds and state line.",
      cites: [
        { quest: qHallProof.id, text: expectedQuestTitle },
        { quest: qHallProof.id, task: tProof1.id, text: "TASK_ONE_BRIEF_ONLY_MARKER" },
        { message: stateLineHallProof.id, text: "Quest 16 is waiting." },
        { quest: qHallProof.id, part: "why", text: "Status paused for hall checklist after another God" },
        { quest: qHallProof.id, part: "rounds", text: "See the timeline checklist and fix spacing against another God" },
        { quest: qHallProof.id, part: "round:1", text: "See the timeline checklist and fix spacing against another God" },
      ],
    })
    await g.until("safe label cite ack", m => m.got === safeLabelCiteId)
    const ownerSaw = await o1.until("owner sees safe label cites", m => m.kind === "message" && m.doc?.id === safeLabelCiteId && m.doc) as Message
    checkCleanLabels("owner feed safe labels", ownerSaw.cites, [
      `Quest 16: ${expectedQuestTitle}`,
      `Quest 16: ${expectedQuestTitle}, task 1: ${expectedTask1Title}`,
      `The God (Quest 16: ${expectedQuestTitle}), 14:06 UTC`,
      `Quest 16: ${expectedQuestTitle}, status`,
      `Quest 16: ${expectedQuestTitle}, Angel round 1`,
      `Quest 16: ${expectedQuestTitle}, Angel round 1`,
    ])
  }

  // Owner control on qHallProof: owner still cites freely and keeps unfiltered owner titles in where.
  const ownerProofControlId = "420000000000000000000001"
  o1.order("say", {
    id: ownerProofControlId,
    project: hall.id,
    text: "Owner control check.",
    cites: [
      { quest: qHallProof.id, part: "proof", text: "Owner free-form proof excerpt" },
      { quest: qHallProof.id, part: "proof", task: tProof1.id, text: "Owner free-form task proof excerpt" },
      { quest: qHallProof.id, part: "timeline", text: "Owner free-form timeline excerpt" },
    ],
  })
  const ownerControlMsg = await o1.until("owner control cites saved", m => m.kind === "message" && m.doc?.id === ownerProofControlId && m.doc) as Message
  need(
    ownerControlMsg.cites?.length === 3
    && ownerControlMsg.cites[0]!.where === `Quest 16: ${qHallProof.title}, proof`
    && ownerControlMsg.cites[1]!.where === `Quest 16: ${qHallProof.title}, task 1: ${tProof1.title}`
    && ownerControlMsg.cites[2]!.where === `Quest 16: ${qHallProof.title}, timeline`,
    `Owner control cites wrong: ${JSON.stringify(ownerControlMsg.cites)}`,
  )

  // Refused member proof/output/timeline/bypass cases: ALL must return the exact same final BAD_CITE refusal and save no message.
  const memberVisibilityRefusalSpecs: [string, object][] = [
    ["member-proof-invented", { quest: qHallProof.id, part: "proof", text: "Completely invented proof words" }],
    ["member-proof-unlinked-cmd", { quest: qHallProof.id, part: "proof", text: "bun test unlinked-secret-command" }],
    ["member-proof-unlinked-out", { quest: qHallProof.id, part: "proof", text: "UNLINKED_PROOF_OUTPUT_HIDDEN" }],
    ["member-proof-unlinked-why", { quest: qHallProof.id, part: "proof", text: "UNLINKED_PROOF_WHY_HIDDEN" }],
    ["member-proof-hidden-now-god", { quest: qHallProof.id, part: "proof", text: "QUEST_LINKED_NOW_OUTPUT_VISIBLE passed without Alpha" }],
    ["member-proof-hidden-before-god", { quest: qHallProof.id, part: "proof", text: "QUEST_LINKED_BEFORE_OUTPUT_VISIBLE failed without Beta" }],
    ["member-proof-cross-project-media", { quest: qHallProof.id, part: "proof", text: "ALPHA_PROJECT_MEDIA_SECRET_LINE" }],
    ["member-proof-missing-media", { quest: qHallProof.id, part: "proof", text: "INVENTED_MISSING_MEDIA_PASSAGE" }],
    ["member-task-proof-invented", { quest: qHallProof.id, part: "proof", task: tProof1.id, text: "Invented task proof passage" }],
    ["member-task-proof-hidden-ip", { quest: qHallProof.id, part: "proof", task: tProof1.id, text: "10.0.0.42" }],
    ["member-task-proof-hidden-secret-path", { quest: qHallProof.id, part: "proof", task: tProof1.id, text: "/home/ops/secrets/db.env" }],
    ["member-task-proof-binary-media", { quest: qHallProof.id, part: "proof", task: tProof1.id, text: "HALL_BINARY_MEDIA_SECRET_LINE" }],
    ["member-task-proof-cross-project-media", { quest: qHallProof.id, part: "proof", task: tProof1.id, text: "ALPHA_PROJECT_MEDIA_SECRET_LINE" }],
    ["member-task-proof-wrong-task-1-on-2", { quest: qHallProof.id, part: "proof", task: tProof2.id, text: "TASK_ONE_NOW_OUTPUT_VISIBLE" }],
    ["member-task-proof-wrong-task-2-on-1", { quest: qHallProof.id, part: "proof", task: tProof1.id, text: "TASK_TWO_NOW_OUTPUT_VISIBLE" }],
    ["member-task-proof-wrong-quest-task", { quest: qHallProof.id, part: "proof", task: tHall1.id, text: "QUEST_LINKED_NOW_OUTPUT_VISIBLE" }],
    ["member-task-proof-other-god-task", { quest: qHallProof.id, part: "proof", task: tAlpha3.id, text: "QUEST_LINKED_NOW_OUTPUT_VISIBLE" }],
    ["member-task-proof-bypass-brief", { quest: qHallProof.id, part: "proof", task: tProof1.id, text: "TASK_ONE_BRIEF_ONLY_MARKER" }],
    ["member-task-proof-hidden-now-last", { quest: qHallProof.id, part: "proof", task: tProof1.id, text: "t1 now last" }],
    ["member-task-no-part-hidden-now-last", { quest: qHallProof.id, task: tProof1.id, text: "t1 now last" }],
    ["member-task-no-part-hidden-before-last", { quest: qHallProof.id, task: tProof1.id, text: "t1 before last" }],
    ["member-timeline-invented", { quest: qHallProof.id, part: "timeline", text: "Invented timeline event never happened" }],
    ["member-timeline-skipped-step", { quest: qHallProof.id, part: "timeline", text: "SKIPPED_STEP_EVENT_SECRET_TEXT" }],
    ["member-timeline-hidden-href", { quest: qHallProof.id, part: "timeline", text: "hidden-timeline-link.example/private-ref" }],
    ["member-timeline-hidden-god", { quest: qHallProof.id, part: "timeline", text: "TIMELINE_NOTE_VISIBLE_EXCERPT for Alpha" }],
    ["member-timeline-hidden-outsider-user", { quest: qHallProof.id, part: "timeline", text: "HiddenOutsiderUser" }],
    ["member-timeline-hidden-other-leader", { quest: qHallProof.id, part: "timeline", text: "SecretAlphaLeader" }],
    ["member-timeline-task-bypass", { quest: qHallProof.id, part: "timeline", task: tProof1.id, text: "TASK_ONE_BRIEF_ONLY_MARKER" }],
    ["member-timeline-wrong-task-visible", { quest: qHallProof.id, part: "timeline", task: tProof2.id, text: `Part #1, ${expectedTask1Title} began` }],
    ["member-timeline-own-task-incompatible", { quest: qHallProof.id, part: "timeline", task: tProof1.id, text: `Part #1, ${expectedTask1Title} began` }],
    ["member-plan-task-bypass", { quest: qHallProof.id, part: "plan", task: tProof1.id, text: "TASK_ONE_BRIEF_ONLY_MARKER" }],
    ["member-plan-task-visible-incompatible", { quest: qHallProof.id, part: "plan", task: tProof2.id, text: "Verify hall proof plan summary." }],
    ["member-why-skipped-step", { quest: qHallProof.id, part: "why", text: "SKIPPED_STEP_EVENT_SECRET_TEXT" }],
    ["member-why-timeline-href", { quest: qHallProof.id, part: "why", text: "hidden-timeline-link.example/private-ref" }],
    ["member-why-own-hidden-href", { quest: qHallProof.id, part: "why", text: "hidden-status-link.example/private-why" }],
    ["member-rounds-skipped-step", { quest: qHallProof.id, part: "rounds", text: "SKIPPED_STEP_EVENT_SECRET_TEXT" }],
    ["member-rounds-added-event", { quest: qHallProof.id, part: "rounds", text: "TIMELINE_NOTE_VISIBLE_EXCERPT for another God" }],
    ["member-rounds-hidden-href", { quest: qHallProof.id, part: "rounds", text: "hidden-timeline-link.example/private-ref" }],
    ["member-round-1-skipped-step", { quest: qHallProof.id, part: "round:1", text: "SKIPPED_STEP_EVENT_SECRET_TEXT" }],
    ["member-round-1-hidden-href", { quest: qHallProof.id, part: "round:1", text: "hidden-timeline-link.example/private-ref" }],
    ["member-round-2-wrong-round", { quest: qHallProof.id, part: "round:2", text: "See the timeline checklist and fix spacing against another God" }],
    ["member-legacy-timeline-invented", { quest: qHallLegacy.id, part: "timeline", text: "Invented legacy timeline sentence" }],
    ["member-legacy-timeline-hidden-large-href", { quest: qHallLegacy.id, part: "timeline", text: "legacy-hidden-href.example/private-doc" }],
    ["member-legacy-timeline-hidden-found-href", { quest: qHallLegacy.id, part: "timeline", text: "undated-hidden.example/private-note" }],
    ["member-legacy-timeline-hidden-task-title", { quest: qHallLegacy.id, part: "timeline", text: "Legacy task Alpha" }],
  ]
  const refusedIds: string[] = refusalCases.map(([, , payload]) => (payload as { id: string }).id)
  for (let i = 0; i < memberVisibilityRefusalSpecs.length; i++) {
    const [label, cite] = memberVisibilityRefusalSpecs[i]!
    const pid = `60${String(i + 1).padStart(22, "0")}`
    refusedIds.push(pid)
    const sock = nextGuest()
    sock.order("say", { id: pid, project: hall.id, text: "Check", cites: [cite] })
    const err = await sock.until(`Refusal expected for ${label}`, m => m.wrong && m.id === pid && m)
    need(!err.again, `Refusal for ${label} must be final (no again): ${JSON.stringify(err)}`)
    need(err.wrong === "What you cited is not here.", `Unexpected refusal for ${label}: ${JSON.stringify(err)}`)
    refusalSentences.add(err.wrong)
    need(!sock.told.some(m => m.got === pid || (m.kind === "message" && m.doc?.id === pid)),
      `Refused cite ${label} must not be acknowledged or echoed to member.`)
    need(!o1.told.some(m => m.kind === "message" && m.doc?.id === pid),
      `Refused cite ${label} must not appear in owner feed.`)
  }
  need(refusalSentences.size === 1, `All cite refusals must share one exact sentence, got: ${[...refusalSentences].join(" | ")}`)

  // Member NEVER received Alpha/Beta private messages or hidden cross-God messages.
  const g1Dump = JSON.stringify(g1.told)
  need(!g1Dump.includes("Owner private secret") && !g1Dump.includes("Beta answers Hall") && !g1Dump.includes("SPOOFED") && !g1Dump.includes("Update header CSS"),
    "Member received data outside their shared God!")

  o1.close(); g1.close(); g2.close(); g3.close(); g4.close(); g5.close()
  app.kill()
  await app.exited

  // Inspect SQLite directly so member-side cleaning cannot mask stored label leaks or saved refused messages.
  const checkDb = new Database(`${home}/ichor.db`, { readonly: true })
  try {
    for (const [label, mid, expectedWhere] of [
      ["db quest proof", proofQuestCiteId, Array<string>(5).fill(`Quest 16: ${expectedQuestTitle}, proof`)],
      ["db task proof", proofTaskCiteId, [
        `Quest 16: ${expectedQuestTitle}, task 1: ${expectedTask1Title}`,
        `Quest 16: ${expectedQuestTitle}, task 1: ${expectedTask1Title}`,
        `Quest 16: ${expectedQuestTitle}, task 1: ${expectedTask1Title}`,
        `Quest 16: ${expectedQuestTitle}, task 1: ${expectedTask1Title}`,
        `Quest 16: ${expectedQuestTitle}, task 2: Task two updates footer`,
      ]],
      ["db timeline", timelineCiteId, [
        ...Array<string>(5).fill(`Quest 16: ${expectedQuestTitle}, timeline`),
        ...Array<string>(4).fill("Quest 17: Legacy Hall cleanup, timeline"),
      ]],
      ["db safe labels", safeLabelCiteId, [
        `Quest 16: ${expectedQuestTitle}`,
        `Quest 16: ${expectedQuestTitle}, task 1: ${expectedTask1Title}`,
        `The God (Quest 16: ${expectedQuestTitle}), 14:06 UTC`,
        `Quest 16: ${expectedQuestTitle}, status`,
        `Quest 16: ${expectedQuestTitle}, Angel round 1`,
        `Quest 16: ${expectedQuestTitle}, Angel round 1`,
      ]],
    ] as const) {
      const row = checkDb.query<{ json: string }, [string]>("SELECT json FROM docs WHERE kind = 'message' AND id = ?").get(mid)
      need(row, `${label}: message ${mid} missing from DB`)
      const saved = JSON.parse(row.json) as Message
      checkCleanLabels(label, saved.cites, [...expectedWhere])
    }
    for (const pid of refusedIds) {
      const leaked = checkDb.query<{ id: string }, [string]>("SELECT id FROM docs WHERE kind = 'message' AND id = ?").get(pid)
      need(!leaked, `Refused message ${pid} was saved in DB!`)
    }

    const row = checkDb.query<{ json: string }, [string]>("SELECT json FROM docs WHERE kind = 'message' AND id = ?")
    const citesOf = (id: string) => (JSON.parse(row.get(id)!.json) as Message).cites!
    const ownerCites = citesOf(multiId)
    need(ownerCites[0]!.sourceAt === alphaGodMsg.at && ownerCites[1]!.sourceAt === stateLineAlpha.at,
      "Saved owner citations lost the message or state line time.")
    need(citesOf(sharedMemberCiteId)[0]!.sourceAt === hallGodMdMsg.at, "Saved member citation lost the message time.")
    const turn = citesOf(q15OkId)[1]!
    need(turn.turn === godTurnAt && turn.sourceAt === undefined, "Saved God turn must use its exact start time alone.")
  } finally {
    checkDb.close()
  }

  // --- 3. In-process checks for god.ts, quests.ts, push.ts, needs.ts, prompts.GOD ---

  const unitHome = mkdtempSync("/tmp/ichor-cite-unit-")
  try {
    process.env.ICHOR_HOME = unitHome
    const prompts = await import("../../src/prompts.ts")
    const store = await import("../../src/store.ts")
    const god = await import("../../src/god.ts")
    const sharedMod = await import("../../src/shared.ts")
    const questsMod = await import("../../src/quests.ts")
    const pushMod = await import("../../src/push.ts")
    const needsMod = await import("../../src/needs.ts")

    need(prompts.GOD.length <= prompts.GOD_LIMIT && prompts.GOD_LIMIT === 400,
      `prompts.GOD must stay within 400 chars: ${prompts.GOD.length}`)

    const p: Project = store.save("project", {
      id: "p-cite-unit", name: "CiteApp", url: "https://example.invalid/c.git", branch: "main",
      rule: "any", servers: [], push: "ask", members: ["u-guest"],
      models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
    })
    store.save("user", { id: "u-owner", name: "Mario", email: "m@example.com", role: "owner", at: now })
    store.save("user", { id: "u-guest", name: "Nora", email: "n@example.com", role: "guest", at: now })

    const qU1 = store.save("quest", { id: "q-u-1", n: 12, project: p.id, title: "Larger font", goal: "Bigger font", state: "working", round: 2, at: now - 10_000 })
    const qU2 = store.save("quest", { id: "q-u-2", n: 13, project: p.id, title: "Other quest", goal: "Other", state: "working", round: 1, at: now - 9_000 })
    const tU3 = store.save("task", { id: "q-u-1-3", quest: qU1.id, n: 3, title: "Header font", brief: "Make header 24px", after: [], state: "done", tries: 1 })
    const mU1 = store.save("message", { id: "m-u-god-1", project: p.id, from: "god", text: "The header is currently 14px.", at: now })

    const ownerMe = { id: "u-owner", owner: true, session: "" }
    const resolvedTwo = (await sharedMod.resolveCites(ownerMe, [
      { message: mU1.id, text: "The header is currently 14px.", note: "Change this to 24px." },
      { quest: qU1.id, task: tU3.id, text: "Make header 24px", note: "Keep mobile tight." },
    ], p.id))!
    const cutSample = cut(Array.from({ length: 1_100 }, (_, i) => `val${i}`).join(" "))
    const changeCite: Cite = {
      quest: qU1.id,
      project: p.id,
      from: "quest",
      change: { view: "quest", path: "src/a.ts", line: 10, to: 14, side: "new", commit: "abc1234def56" },
      where: formatChangeWhere({ view: "quest", path: "src/a.ts", line: 10, to: 14, side: "new", commit: "abc1234def56" }, { n: qU1.n }),
      text: cutSample.text,
      of: cutSample.of,
      note: "Bump constant to 24.",
    }
    const noteWith3 = god.wish(p, {
      id: "b00000000000000000000001",
      text: "Update these three places.\n" + "x".repeat(9_000),
      by: "u-owner",
      cites: [...resolvedTwo, changeCite],
    })

    const godBlock = god.formatNotes(p, [noteWith3])[0]!
    console.log("--- BLOCK THE GOD GETS ---")
    console.log(godBlock.replace(/x{50,}/, "x...(trimmed for display)"))
    console.log("--- END BLOCK ---")

    need(godBlock.includes("Cited passages (quoted, not new wishes):"), "God block missing single quoted-not-wishes notice.")
    need(godBlock.includes("    1. The God, 14:05 UTC:") && godBlock.includes("    > The header is currently 14px.") && godBlock.includes("    Person's comment: Change this to 24px."),
      `God block missing cite 1:\n${godBlock}`)
    need(godBlock.includes("    2. Quest 12: Larger font, task 3: Header font:") && godBlock.includes("    > Make header 24px") && godBlock.includes("    Person's comment: Keep mobile tight."),
      `God block missing cite 2:\n${godBlock}`)
    need(godBlock.includes("    3. src/a.ts, lines 10 to 14, changes of quest 12 (commit abc1234def56)") && godBlock.includes("cut:") && godBlock.includes("    Person's comment: Bump constant to 24."),
      `God block missing cite 3 (file/line/commit/cut):\n${godBlock}`)
    // Notice: m.text was 9,000+ chars (> 8,000 slice), yet ALL 3 cites survived untouched after the slice!
    need(godBlock.endsWith("    Person's comment: Bump constant to 24."), "m.text slice must never cut into cites!")

    // chatOf gets a short hint only, NOT the full passage.
    store.save("message", {
      id: "m-past-cite", project: p.id, from: "you", by: "u-owner", text: "Earlier note.",
      cites: [{ from: "god", where: "The God, 14:05 UTC", text: "VERY_LONG_EARLIER_PASSAGE " + "detail ".repeat(80) + "UNIQUE_TAIL_TOKEN" }],
      at: now - 1_000, note: "done",
    })
    const followNote = god.wish(p, { id: "b00000000000000000000002", text: "Next question", by: "u-owner" })
    const built = god.buildTurn(p, [followNote], "", { on: false, skills: [] }, undefined)
    need(built.message.includes("(cited The God, 14:05 UTC:") && !built.message.includes("UNIQUE_TAIL_TOKEN"),
      `chatOf must show a short hint only, not the full passage:\n${built.message}`)

    // Apply: cite-only message creates a quest whose words carry the full cites block.
    const fakeRun = { server: "alpha", thread: "t1", link: "t3://1", model: "m", started: now }
    const citeOnlyNote = god.wish(p, {
      id: "b00000000000000000000003", text: "", by: "u-owner", cites: [resolvedTwo[0]!, changeCite],
    })
    const leftQ = god.apply(p, [citeOnlyNote], {
      reply: "Started.", asks: false,
      notes: [{ id: citeOnlyNote.id.slice(-6), became: "quest" }],
      quests: [{ title: "Cite-only quest", goal: "Fix cited places", notes: [citeOnlyNote.id.slice(-6)] }],
      steer: [],
    }, fakeRun)
    need(leftQ.length === 0, "Cite-only quest note should close.")
    const createdQ = store.all("quest").find(q => q.title === "Cite-only quest")!
    need(createdQ && createdQ.words?.[0]?.includes("The header is currently 14px.") && createdQ.words[0].includes("src/a.ts, lines 10 to 14, changes of quest 12 (commit abc1234def56)") && createdQ.words[0].includes("Person's comment: Bump constant to 24."),
      `Created quest words wrong: ${JSON.stringify(createdQ?.words)}`)

    // Steer with invalid quest number (quest: 0) when note cites a single quest -> routes to qU1!
    const singleCiteSteer = god.wish(p, {
      id: "b00000000000000000000004", text: "Also adjust padding.", by: "u-owner",
      cites: [resolvedTwo[1]!],
    })
    const leftSteer = god.apply(p, [singleCiteSteer], {
      reply: "Added to quest 12.", asks: false,
      notes: [{ id: singleCiteSteer.id.slice(-6), became: "steer", quest: 0 }],
      steer: [{ quest: 0, do: "add", text: "" }], quests: [],
    }, fakeRun)
    need(leftSteer.length === 0, "Single-cite steer with invalid quest number should close via cited quest.")
    const steeredQ = store.get("quest", qU1.id)!
    need(steeredQ.words?.some(w => w.includes("Also adjust padding.") && w.includes("Make header 24px") && w.includes("Keep mobile tight.")),
      `Steered quest missing words + cite: ${JSON.stringify(steeredQ.words)}`)

    // Steer with invalid quest number when note cites TWO different quests -> does NOT guess!
    const twoQuestSteer = god.wish(p, {
      id: "b00000000000000000000005", text: "Ambiguous steer.", by: "u-owner",
      cites: [
        { quest: qU1.id, project: p.id, from: "quest", where: "Quest 12: Larger font", text: "Larger font" },
        { quest: qU2.id, project: p.id, from: "quest", where: "Quest 13: Other quest", text: "Other quest" },
      ],
    })
    const leftAmb = god.apply(p, [twoQuestSteer], {
      reply: "Tried.", asks: false,
      notes: [{ id: twoQuestSteer.id.slice(-6), became: "steer", quest: 0 }],
      steer: [{ quest: 0, do: "add", text: "" }], quests: [],
    }, fakeRun)
    need(leftAmb.length === 1, "Ambiguous two-quest cite steer with quest:0 must NOT guess a quest.")

    // quests.add() with > 20,000 chars of person words + cites keeps person words & comments and shortens only passages.
    const longAddText = "ADD_WORDS_START " + "keep ".repeat(3_900) + "ADD_WORDS_END\n" + formatCites([
      { from: "god", where: "The God, 14:05 UTC", text: Array.from({ length: 280 }, (_, i) => `passage${i}`).join(" "), note: "KEEP_ADD_COMMENT" },
    ])
    need(longAddText.length > 20_000, "Test add text must exceed 20,000 chars.")
    const addedQ = questsMod.add(qU2, longAddText)
    const addedWord = addedQ.words?.at(-1) ?? ""
    need(addedWord.length <= 20_000 && addedWord.includes("ADD_WORDS_START") && addedWord.includes("ADD_WORDS_END") && addedWord.includes("KEEP_ADD_COMMENT") && /cut: [\d,]+ of [\d,]+ characters/.test(addedWord),
      `quests.add() did not shorten only passages: len=${addedWord.length}`)
    // Dedup: adding the exact same text again does not duplicate.
    const beforeCount = addedQ.words!.length
    const addedAgain = questsMod.add(addedQ, longAddText)
    need(addedAgain.words!.length === beforeCount, "quests.add() dedup failed.")

    // quests.add() with 19,400-char person words + 10 cites with 490-char comments never cuts person words or NOTE0..NOTE9.
    const probePerson = "PROBE_START " + "w".repeat(19_378) + " PROBE_END"
    const probeCites: Cite[] = Array.from({ length: 10 }, (_, i) => ({
      from: "god" as const,
      where: `The God, 14:0${i} UTC`,
      text: `BODY_${i} ` + "p".repeat(500),
      note: `NOTE${i} ` + "c".repeat(480) + ` TAIL${i}`,
    }))
    const probeAddedQ = questsMod.add(qU2, `${probePerson}\n${formatCites(probeCites)}`)
    const probeWord = probeAddedQ.words?.at(-1) ?? ""
    need(probeWord.includes("PROBE_START") && probeWord.includes("PROBE_END"), "quests.add() cut person words in heavy probe!")
    for (let i = 0; i < 10; i++) {
      need(probeWord.includes(`NOTE${i}`) && probeWord.includes(`TAIL${i}`), `quests.add() dropped comment NOTE${i} in heavy probe!`)
    }
    need(!probeWord.includes("\n> "), "quests.add() should have cut all passages to 0 chars in heavy probe.")
    need(probeWord.includes("(cut: 0 of "), "quests.add() must report cut: 0 of N characters in heavy probe.")

    // Push & needs: cites-only message shows "Cited: <first words>" instead of empty body.
    const citedSharedMsg = store.save("message", {
      id: "m-push-cite-only", project: p.id, from: "you", by: "u-owner", text: "",
      cites: [{ from: "god", where: "The God, 14:05 UTC", text: "First words of the cited passage." }],
      at: now,
    })
    const calledPayload = pushMod.buildCalledPayload({ id: "u-guest", owner: false, session: "s" }, citedSharedMsg.id)
    need(calledPayload && calledPayload.payload.body === "Cited: First words of the cited passage.",
      `Push called body for cite-only message wrong: ${JSON.stringify(calledPayload)}`)

    const failedCiteOnly = store.save("message", {
      id: "m-need-cite-only", project: p.id, from: "you", by: "u-owner", text: "",
      cites: [{ from: "god", where: "The God, 14:05 UTC", text: "Unread cited note preview." }],
      at: now, note: "open", state: "failed",
    })
    const needs = needsMod.openNeeds({
      quests: [], messages: [failedCiteOnly], projects: [p], users: store.all("user"),
    })
    const unreadNeed = needs.find(n => n.key === `note:${failedCiteOnly.id}`)
    need(unreadNeed && unreadNeed.body === "Cited: Unread cited note preview.",
      `Needs unread body for cite-only message wrong: ${JSON.stringify(unreadNeed)}`)
  } finally {
    rmSync(unitHome, { recursive: true, force: true })
  }

  console.log("All cite checks passed.")
} catch (e) {
  console.error(e)
  code = 1
} finally {
  try { app.kill() } catch {}
  fakeOAuth.stop(true)
  rmSync(home, { recursive: true, force: true })
}
process.exit(code)
