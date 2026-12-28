/** Two independent owner sessions and a member of both Gods, before and after a real restart. */
import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { fakeTs } from "../fake-ts.ts"
import type { Message, Project, Question, Quest } from "../../src/types.ts"
import type { State } from "../../src/web/live.ts"

if (!process.env.ICHOR_INBOX_CHILD) {
  const home = mkdtempSync(join(tmpdir(), "ichor-inbox-"))
  let code = 1
  try {
    const child = Bun.spawnSync([process.execPath, import.meta.path], {
      env: { PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home, T3CODE_HOME: join(home, "t3"), ICHOR_INBOX_CHILD: "1" },
      stdout: "inherit", stderr: "inherit",
    })
    code = child.exitCode ?? 1
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
  process.exit(code)
}

const { freePort } = await import("../side.ts")
const { project } = await import("../made-up.ts")
const { openNeeds, inInbox } = await import("../../src/needs.ts")
const { parseRoute, canSee } = await import("../../src/web/routes.ts")
const { resolveView, escapeTarget } = await import("../../src/web/workspace-view.ts")
const { liveSnapshot } = await import("../../src/web/live.ts")
const { hasInbox } = await import("../../src/web/decisions.ts")
const { Menu, PhoneBar } = await import("../../src/web/game/menu.tsx")
const { isOwner } = await import("../../src/rights.ts")

let checks = 0
function check(ok: unknown, label: string) {
  if (!ok) throw new Error(label)
  console.log("ok", label)
  checks++
}

for (const [hash, name, id] of [["#inbox", "inbox", ""], ["#inbox/a%2Fb%20c", "inbox-entry", "a/b c"]] as const) {
  const route = parseRoute(hash)
  const view = (member: boolean) => resolveView({ route, seen: true, guest: false, member, project, lastViews: new Map() })
  check(route.name === name && route.at === "inbox" && route.id === id && view(false).page === "inbox", hash + " opens the owner's Inbox")
  check(escapeTarget(route, false, "w/lantern") === "", hash + " goes home on Escape")
  check(!canSee(name, true) && !canSee(name, false, true) && view(true).activeRoute === "home", hash + " is private and sends a member home")
}

const ownerEmail = "owner@example.invalid"
const memberEmail = "ines@example.invalid"
const ts = fakeTs()
function session(user: string, email: string) {
  const token = randomUUID()
  ts.seedSession({ token, user, email, via: "ts", until: Date.now() + 600_000 })
  return token
}
const firstToken = session("owner", ownerEmail)
const secondToken = session("owner", ownerEmail)
const memberToken = session("member-ines", memberEmail)

function put(kind: string, doc: { id: string } & Record<string, unknown>) {
  ts.seed(kind, doc)
}
const now = Date.now()
put("user", { id: "owner", name: "Owner", email: ownerEmail, role: "owner", at: now })
put("user", { id: "member-ines", name: "Ines", email: memberEmail, role: "guest", at: now })
const texts = ["Which lantern finish?", "Which wick length?", "Which hearth stone?"]
function question(n: number): Question {
  return {
    id: "ask-" + n, n, who: "task", task: n, thread: "thread-" + n, server: "north", at: now - 5000 + n,
    parts: [{ text: texts[n - 1]!, choices: n === 1 ? ["Brass", "Copper"] : [] }],
    about: "other", kind: "asked", state: "open",
  }
}
for (const [n, id, name, questions] of [
  [1, "lantern", "Lantern", [question(1), question(2)]],
  [2, "hearth", "Hearth", [question(3)]],
] as const) {
  const god: Project = { ...project, id, name, members: ["member-ines"] }
  const quest: Quest = { id: "work-" + n, n, project: id, title: name, goal: name, state: "working", round: 1, at: now - 6000, questions: [...questions] }
  put("project", god)
  put("quest", quest)
  for (const q of questions) {
    const message: Message = { id: "ask-" + q.id, project: id, from: "god", asks: true, quest: quest.id, question: q.id, text: q.parts[0]!.text, at: q.at }
    put("message", message)
  }
}
const note: Message = { id: "where", project: "hearth", from: "god", asks: true, text: "Where should I put it?", answers: ["By the door", "By the window"], at: now }
put("message", note)

const home = process.env.ICHOR_HOME!
const port = freePort()
const origin = "http://127.0.0.1:" + port
const start = () => Bun.spawn([process.execPath, "src/main.ts"], {
  cwd: resolve(import.meta.dir, "../.."), stdout: "ignore", stderr: "inherit",
  env: {
    PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home, ICHOR_EMPTY: "1", ICHOR_OWNER: ownerEmail,
    ICHOR_PORT: String(port), ICHOR_HOST: "127.0.0.1", ICHOR_ORIGIN: origin,
    ...ts.env,
  },
})

async function until(label: string, ready: () => boolean | Promise<boolean>) {
  const end = Date.now() + 25_000
  while (!await ready()) {
    if (Date.now() > end) throw new Error("Timed out waiting for " + label)
    await Bun.sleep(25)
  }
}

function inbox(live: State) {
  return openNeeds({
    projects: live.project, quests: live.quest, messages: live.message, tasks: live.task, users: live.user,
    settings: live.settings[0], member: isOwner(live.me) ? undefined : live.me?.id,
  }).filter(inInbox)
}

function device(token: string) {
  // No since parameter, so the server sends whole documents on this socket.
  const socket = new WebSocket(origin.replace("http:", "ws:") + "/live", { headers: { origin, cookie: "ichor=" + token } } as never)
  let live = liveSnapshot()
  const frames: string[] = []
  const errors: string[] = []
  socket.onmessage = event => {
    const raw = String(event.data)
    frames.push(raw)
    const m = JSON.parse(raw)
    if (m.hello) live = { ...live, ...m.docs, me: m.me, seen: true, state: "open" }
    if (m.wrong) errors.push(m.wrong)
    if (m.kind === "quest" || m.kind === "message") {
      const kind: "quest" | "message" = m.kind
      const rest = live[kind].filter(d => d.id !== (m.doc?.id ?? m.gone))
      live = { ...live, [kind]: m.doc ? [...rest, m.doc] : rest }
    }
  }
  const ids = () => inbox(live).map(n => n.question ?? n.message).sort().join(",")
  return { socket, frames, errors, ids, state: () => live, send: (order: object) => socket.send(JSON.stringify(order)) }
}

function navigation(live: State) {
  const owner = isOwner(live.me)
  const route = parseRoute(owner ? "#inbox/ask-2" : "#menu")
  const menu = renderToStaticMarkup(createElement(Menu, { live, route, tasks: live.task }))
  const bar = renderToStaticMarkup(createElement(PhoneBar, {
    live, route, tasks: live.task, project: live.project.find(p => p.id === "lantern"), view: owner ? "page" : "menu",
    onOpenInbox: hasInbox(live.me, live.project) ? () => {} : undefined, inboxActive: owner, inboxCount: inbox(live).length,
  }))
  const buttons = bar.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? []
  const links = buttons.map(button => button.match(/data-nav="([^"]+)"/)?.[1])
  const expected = ["menu", "w/lantern/chat", "w/lantern/board"]
  if (owner) expected.push("inbox")
  check(links.join() === expected.join() && bar.includes(`data-cols="${expected.length}"`),
    `${owner ? "Owner" : "Member"} phone tabs link to ${expected.join(", ")}`)
  if (!owner) {
    check(!menu.includes(">Inbox<") && !bar.includes(">Inbox<") && buttons[0]?.includes('aria-current="page"'), "Member has Gods selected and no Inbox row")
    return
  }
  const label = 'aria-label="4 need you">4<'
  const inboxButton = menu.match(/<button\b[^>]*\bdata-nav="inbox"[^>]*>[\s\S]*?<\/button>/)?.[0]
  check(inboxButton?.includes("mn-inbox") && inboxButton.includes('aria-current="page"') && inboxButton.includes(label), "Desktop highlights Inbox with four waiting items")
  const phoneInbox = buttons[3]
  check(phoneInbox?.includes(">Inbox<") && phoneInbox.includes('aria-current="page"') && phoneInbox.includes(label), "Owner phone highlights Inbox with four waiting items")
  check(bar.match(/aria-current="page"/g)?.length === 1 && bar.match(/mn-ptab-badge/g)?.length === 1, "Only Inbox is current and no waiting item counts twice")
  const plans = live.quest.map(q => ({ ...q, id: "plan-" + q.id, questions: undefined, state: "asking" as const }))
  const mixed = renderToStaticMarkup(createElement(PhoneBar, {
    live: { ...live, quest: [...live.quest, ...plans] }, route, view: "page", project: live.project[0],
    onOpenInbox: () => {}, inboxCount: 6, inboxActive: true,
  }))
  check(mixed.match(/mn-ptab-badge/g)?.length === 1 && mixed.includes('aria-label="6 need you">6<'), "One unified count sits on Inbox for four questions plus two pending plans")
  const empty = { ...live, quest: [], message: [] }
  const row = renderToStaticMarkup(createElement(Menu, { live: empty, route })).split("mn-inbox")[1]?.split("</button>")[0]
  check(row?.includes(">Inbox<") && !row.includes("mn-badge"), "Empty Inbox keeps its row without a number")
}

async function run(restarted: boolean) {
  const app = start()
  const devices: ReturnType<typeof device>[] = []
  try {
    await until("Ichor", () => fetch(origin + "/health").then(r => r.ok, () => false))
    const first = device(firstToken), second = device(secondToken), member = device(memberToken)
    devices.push(first, second, member)
    await until("three greetings", () => devices.every(d => d.state().seen))
    check(first.state().me?.role === "owner" && second.state().me?.role === "owner" && member.state().me?.role === "member" && member.state().quest.length === 2,
      "Two owners and a member of both Gods connected" + (restarted ? " after restart" : ""))
    const both = (ids: string) => first.ids() === ids && second.ids() === ids
    const answer = { order: "answer", quest: "work-1", question: "ask-1", text: "Brass" }
    if (!restarted) {
      check(both("ask-1,ask-2,ask-3,where"), "Both owners see the same four entries across two Gods")
      navigation(first.state())
      navigation(member.state())
      first.send(answer)
      await until("three entries on both devices", () => both("ask-2,ask-3,where"))
      check(second.state().quest.find(q => q.id === answer.quest)?.questions?.[0]?.answer === "Brass", "The other socket received the answer on its own and both show three")
      second.send({ ...answer, text: "Copper" })
      await until("duplicate refusal", () => !!second.errors.length)
      check(second.errors[0] === "This question was already answered.", "The other device cannot overwrite the answer")
      second.send({ order: "say", project: note.project, re: { message: note.id }, text: "By the door" })
      await until("God reply on both devices", () => both("ask-2,ask-3"))
      check([first, second].every(d => d.state().message.some(m => m.re?.message === note.id && m.text === "By the door")), "Both see the targeted reply and only two entries remain")
      await until("persisted answer and reply", () =>
        ts.get<Quest>("quest", answer.quest)?.questions?.[0]?.answer === "Brass" &&
        ts.docs<Message>("message").some(m => m.re?.message === note.id && m.text === "By the door"))
    } else {
      check(both("ask-2,ask-3"), "The same two entries remain on both devices after restart")
    }
    member.send({ ...answer, question: "ask-2", text: "Short" })
    await until("member refusal", () => !!member.errors.length)
    check(member.errors[0] === "Only the owner can do that." && both("ask-2,ask-3"), "Member cannot answer an open question")
    check(!member.ids() && member.frames.every(frame => !/"questions"\s*:/.test(frame) && !texts.some(text => frame.includes(text))), "No member frame contains a questions field or agent question text")
  } finally {
    for (const d of devices) d.socket.close()
    app.kill()
    await app.exited
  }
}

try {
  await run(false)
  await run(true)
} finally {
  await ts.close()
}
if (checks < 25) throw new Error("Incomplete Inbox trial: " + checks)
