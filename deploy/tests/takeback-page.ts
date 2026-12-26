/**
 * "Take it back" on the page of a quest:
 * - undoView() for every state and every warning, without Git words and without "safe"
 * - the rendered page for each state; no button for a guest, a member, an archived workspace or a report
 * - a taken back quest reads "Taken back", never "Stopped" or "Live", also in the history
 * - with Chromium, at 360x640, 390x844 and 1440x900 at once: sizes, nothing covered, no button text cut,
 *   the orders, the kept words
 * `--shots DIR` saves pictures.
 */
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { past } from "../../src/history.ts"
import { moves } from "../../src/rights.ts"
import { badge } from "../../src/status.ts"
import type { Project, Quest, Undo, UndoFound } from "../../src/types.ts"
import { undoView } from "../../src/undo-words.ts"
import { questGlance, QuestPageView } from "../../src/web/game/quest.tsx"
import { TakeBack } from "../../src/web/game/takeback.tsx"
import { NOW, project as sample } from "../made-up.ts"
import { findChromium, startBrowser, startIchor, type BrowserPage, type SeedDoc } from "../page.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq(actual: unknown, expected: unknown, what: string) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

const project: Project = { ...sample, id: "p-tb", name: "Made Up", live: "https://example.invalid/health", archived: undefined }

const found = (over: Partial<UndoFound> = {}): UndoFound => ({ main: "made-up", can: "yes", newer: [], data: "no", payments: "no", ...over })
const fiveLong = [15, 16, 17, 18, 19].map(n => ({ n, title: `Averyveryverylongnamewithoutanyspaces and then even more words about quest ${n}` }))

const outside = { title: "A change made outside of a quest" }
const mixed = [{ n: 2, title: "Summer prices" }, outside]

/** One quest for each state of the card; `live` has not been asked about. */
const UNDOS: Record<string, Undo | undefined> = {
  live: undefined,
  looking: { state: "looking", at: NOW },
  asks: { state: "asks", at: NOW, found: found() },
  warns: { state: "asks", at: NOW, found: found({ newer: fiveLong, more: 2, data: "yes", payments: "yes" }) },
  clash: { state: "asks", at: NOW, found: found({ can: "clash", newer: [{ n: 15, title: "New prices" }] }) },
  unknown: { state: "asks", at: NOW, found: found({ can: "unknown" }) },
  failed: { state: "asks", at: NOW, why: "The project storage did not answer." },
  taking: { state: "taking", at: NOW, found: found() },
  taken: { state: "taken", at: NOW, back: "made-up" },
  bringing: { state: "bringing", at: NOW },
  bad: { state: "taken", at: NOW, back: "made-up", seen: true, bad: true },
  mixed: { state: "asks", at: NOW, found: found({ newer: mixed }) },
  // Quests that went live together with others. New states go at the end: the numbers of the quests come from the order.
  trainAsks: { state: "asks", at: NOW, found: found({ with: [{ n: 8, title: "New prices" }, { n: 9, title: "A shorter form" }] }) },
  trainClash: { state: "asks", at: NOW, found: found({ can: "clash", with: fiveLong.slice(0, 4), newer: [{ n: 21, title: "New colours" }] }) },
  trainUnknown: { state: "asks", at: NOW, found: found({ can: "unknown", with: [{ n: 8, title: "New prices" }, { n: 9, title: "A shorter form" }] }) },
  trainMade: { state: "asks", at: NOW, made: 23, found: found({ can: "clash", with: [{ n: 8, title: "New prices" }] }) },
}
const NAMES = Object.keys(UNDOS)

const questOf = (name: string): Quest => {
  const undo = UNDOS[name]
  return {
    id: `q-tb-${name}`,
    n: 7 + NAMES.indexOf(name),
    project: project.id,
    title: `Made-up quest ${name}`,
    goal: "A made-up change.",
    built: "A made-up change is there.",
    state: undo?.state === "taken" || undo?.state === "bringing" ? "stopped" : "delivered",
    round: 1,
    at: NOW - 3_600_000,
    ended: NOW - 60_000,
    ...(undo && { undo }),
  }
}

// --- 1. The words ---
{
  const view = (name: string, live = true) => undoView(questOf(name), { live })!
  const asked = (over: Partial<UndoFound>, why?: string) =>
    undoView({ n: 7, undo: { state: "asks", at: NOW, found: found(over), ...(why && { why }) } }, { live: true })!
  const out = "What it changed goes out. Everything else stays."
  const data = "Data that was changed does not come back with it."

  eq(undoView(questOf("live"), { live: true }), undefined, "no words before anybody asked")
  eq(view("looking"), { title: "Take quest 8 back?", lines: ["Ichor looks at what was built since then."], warns: [], no: "Keep it live", busy: true }, "looking")
  eq(asked({}), { title: "Take quest 7 back?", lines: [out, data], warns: [], yes: "Take it back", no: "Keep it live" }, "asks")

  const newer = asked({ newer: [{ n: 15, title: "A" }, { n: 16, title: "B" }], more: 2 })
  eq(newer.warns, ["Newer work is built on it: quest 15 (A), quest 16 (B) and 2 more. It may stop working."], "newer")
  eq(newer.yes, "Take it back anyway", "yes with a warning")
  eq(asked({ newer: [{ n: 15, title: "A" }, { n: 16, title: "B" }] }).warns, ["Newer work is built on it: quest 15 (A) and quest 16 (B). It may stop working."], "two newer")
  eq(view("mixed").warns, ["Newer work is built on it: quest 2 (Summer prices) and a change made outside of a quest. It may stop working."], "mixed warning")
  eq(asked({ can: "clash", newer: mixed }).lines, ["Newer work changed the same places: quest 2 (Summer prices) and a change made outside of a quest. Nothing was changed."], "mixed clash")
  eq(asked({ newer: [outside] }).warns, ["Newer work is built on it: a change made outside of a quest. It may stop working."], "outside warning")
  eq(asked({ can: "clash", newer: [outside] }).lines, ["Newer work changed the same places: a change made outside of a quest. Nothing was changed."], "outside clash")
  eq(outside.title, "A change made outside of a quest", "stored label stays capitalized")
  eq(asked({ data: "yes" }).warns, ["This quest changed stored data. The version before may not fit it."], "data yes")
  eq(asked({ data: "unsure" }).warns, ["Ichor is not sure whether it changed stored data."], "data unsure")
  eq(asked({ payments: "yes" }).warns, ["It touches payments. Payments already made stay."], "payments yes")
  eq(asked({ payments: "unsure" }).warns, ["Ichor is not sure whether it touches payments."], "payments unsure")
  for (const over of [{ data: "yes" }, { data: "unsure" }, { payments: "yes" }, { payments: "unsure" }] as const) {
    eq(asked(over).yes, "Take it back anyway", `yes with ${JSON.stringify(over)}`)
  }
  eq(asked({ data: "yes" }, "It changed meanwhile.").warns[0], "It changed meanwhile.", "why stands first")
  need(view("warns").warns[0]!.length < 400, "long names are cut")

  eq(view("clash"), { title: "It cannot be taken back by itself", lines: ["Newer work changed the same places: quest 15 (New prices). Nothing was changed."], warns: [], no: "Close" }, "clash")
  eq(view("unknown"), { title: "It cannot be taken back by itself", lines: ["Ichor does not know exactly what this quest changed. Nothing was changed."], warns: [], no: "Close" }, "unknown")
  eq(view("failed"), { title: "Take quest 13 back?", lines: ["The project storage did not answer."], warns: [], yes: "Look again", no: "Close" }, "asks without found")
  eq(view("taking"), { title: "Taking quest 14 back", lines: ["It is being taken back."], warns: [], busy: true }, "taking")
  eq(view("taken").lines, ["It is not live any more.", "The version before comes back now.", "Data that was changed stays as it is."], "taken, not seen")
  eq(undoView({ n: 7, undo: { state: "taken", at: NOW, seen: true } }, { live: true })!.lines[1], "The version before runs again.", "taken, seen")
  eq(view("taken", false).lines, ["It is not live any more.", "Data that was changed stays as it is."], "taken without a live address")
  eq([view("taken").title, view("taken").repair], ["Taken back", "Have it repaired"], "taken")
  eq(undoView({ n: 7, undo: { state: "taken", at: NOW, why: "The server did not answer." } }, {})!.warns, ["The server did not answer."], "taken with a why")
  eq([view("bringing").lines, view("bringing").busy], [["Its work is brought back for the repair."], true], "bringing")

  // A quest that went live together with others.
  const a = { n: 8, title: "A" }, b = { n: 9, title: "B" }
  const both = "quest 8 (A) and quest 9 (B)"
  eq(asked({ with: [a] }), { title: "Take quest 7 back?", lines: [out, "Quest 8 (A) went live together with it and stays.", data], warns: [], yes: "Take it back", no: "Keep it live" }, "train, one other")
  eq(asked({ with: [a, b] }).lines, [out, "Quest 8 (A) and quest 9 (B) went live together with it and stay.", data], "train, several")
  eq(asked({ with: [] }).lines, [out, data], "train, nobody to name")
  eq(asked({ with: [a], data: "yes" }).yes, "Take it back anyway", "train with a warning")

  const stuck = "It cannot be taken back by itself"
  const clashes = "Other work changed the same places, so it does not come out alone. Nothing was changed."
  const unsure = "Ichor does not know exactly which changes are its own, so it does not come out alone. Nothing was changed."
  const offer = "A new quest can take it out and keep the others and all newer work."
  const make = "Make a quest for it"
  eq(asked({ can: "clash", with: [a, b] }), { title: stuck, lines: [`It went live together with ${both}.`, clashes, offer], warns: [], no: "Close", make }, "train clash")
  eq(asked({ can: "clash", with: [a], newer: [{ n: 15, title: "New prices" }] }).lines,
    ["It went live together with quest 8 (A).", clashes, "Newer work in the same files: quest 15 (New prices).", offer], "train clash with newer work")
  eq(asked({ can: "unknown", with: [a, b], newer: [{ n: 15, title: "New prices" }] }), { title: stuck, lines: [`It went live together with ${both}.`, unsure, offer], warns: [], no: "Close", make }, "train unknown")
  eq(asked({ can: "unknown", with: [] }).lines, ["It went live together with other quests.", unsure, offer], "train, unknown who")
  eq(asked({ can: "clash", with: [a] }, "It changed meanwhile.").warns, ["It changed meanwhile."], "train with a why")
  eq(view("trainMade"), {
    title: stuck,
    lines: ["It went live together with quest 8 (New prices).", clashes, "Quest 23 takes it out and keeps the others. This one stays live until then."],
    warns: [], no: "Close",
  }, "train, a quest was made")
  need(view("trainClash").lines[0]!.length < 300, "long names of the others are cut")

  for (const name of NAMES.slice(1)) {
    const v = view(name)
    const text = [v.title, ...v.lines, ...v.warns, v.yes, v.no, v.repair, v.make].join(" ")
    need(!/\b(safe|commit|branch|merge|revert|push|main)\b|\.tsx?\b/i.test(text), `${name}: forbidden word in ${text}`)
  }
}

// --- 2. The page ---
const tell = () => true
const page = (q: Quest, over: { guest?: boolean; locked?: boolean } = {}) =>
  renderToStaticMarkup(createElement(QuestPageView, {
    q, tasks: [], quests: [q], allTasks: [], project, leaders: [], users: [], media: [],
    backTo: "w/p-tb/board", backLabel: "Back to the quest board", backShort: "Board", now: NOW, tell, ...over,
  }))
const card = (q: Quest, canAct = true) => renderToStaticMarkup(createElement(TakeBack, { q, live: true, canAct, tell }))
const answers = (html: string) => [...html.matchAll(/data-answer="(\w+)"/g)].map(m => m[1])
const acts = (html: string) => html.includes("tb-open") || answers(html).length > 0

{
  const wanted: Record<string, string[]> = {
    live: [], looking: ["no"], asks: ["yes", "no"], warns: ["yes", "no"], clash: ["no"], unknown: ["no"],
    failed: ["yes", "no"], taking: [], taken: ["repair"], bringing: [], bad: ["repair"], mixed: ["yes", "no"],
    trainAsks: ["yes", "no"], trainClash: ["quest", "no"], trainUnknown: ["quest", "no"], trainMade: ["no"],
  }
  for (const name of NAMES) {
    const q = questOf(name), html = page(q)
    eq(answers(html), wanted[name], `${name}: answers`)
    eq(html.includes("tb-open"), name === "live", `${name}: the quiet button`)
    const v = undoView(q, { live: true })
    if (v) need(html.includes(v.title) && html.includes('role="status"'), `${name}: the card with its title`)
    need(!html.includes(">Try again<"), `${name}: no "Try again"`)

    for (const [who, out] of [
      ["guest", page(q, { guest: true })],
      ["member", page({ ...q, may: moves({ by: "maya", state: q.state }, "maya") })],
      ["archived", page(q, { locked: true })],
      ["report", card({ ...q, report: {} as Quest["report"] })],
    ] as const) {
      need(!acts(out), `${name}: no button for ${who}`)
      need(!out.includes("Take it back") && !out.includes("Keep it live"), `${name}: no question for ${who}`)
      eq(out.includes('class="tb-title">Taken back<'), q.state === "stopped", `${name}: ${who} reads only "Taken back"`)
    }
  }
  need(page(questOf("live")).includes("Take it back"), "the button on a live quest")

  for (const name of ["taken", "bringing", "bad"]) {
    const q = questOf(name)
    eq(badge(q), "Taken back", `${name}: badge`)
    eq(questGlance(q, { tasks: [], project, quests: [q], leaders: [], servers: [], now: NOW, guest: false }).state, "Taken back", `${name}: glance`)
    for (const html of [page(q), page(q, { guest: true })]) {
      need(!/>\s*Stopped\s*</.test(html), `${name}: the page never says Stopped`)
      need(!/class="gk-tag-text">Live</.test(html), `${name}: the page never says Live`)
    }
    eq(past(q, [], NOW).takenBack, true, `${name}: history`)
  }
  eq(past({ ...questOf("live"), state: "stopped" }, [], NOW).takenBack, undefined, "an ordinary stop")
}

// --- 3. In a browser ---
const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Chromium not installed; the words and the rendered pages passed, the browser checks were left out.")
  process.exit(0)
}

const shotsAt = process.argv.indexOf("--shots")
const shots = shotsAt > 0 ? process.argv[shotsAt + 1] : undefined
if (shots) mkdirSync(shots, { recursive: true })

const docs: SeedDoc[] = [
  { kind: "user", doc: { id: "owner", name: "Owner", email: "owner@example.com", role: "owner", at: NOW } },
  { kind: "project", doc: { ...project } },
  ...NAMES.map(name => ({ kind: "quest", doc: { ...questOf(name) } })),
]

/** Orders about quests are only noted: the engine must not move the made-up quests. */
const SPY = `(() => {
  window.__sent = [];
  const real = WebSocket.prototype.send;
  WebSocket.prototype.send = function (data) {
    try { const o = JSON.parse(data); if (o.order === "quest") { window.__sent.push(o); return } } catch {}
    return real.call(this, data);
  };
})()`

async function check(tab: BrowserPage, width: number, height: number, url: string, key: string) {
  const mobile = width < 760, at = `${width}x${height}`
  const ready = () => tab.waitFor(`location.pathname === "/" && document.querySelector("#app")?.childElementCount`, `${at}: the app`, 30_000)
  await tab.goto(`${url}/open/${encodeURIComponent(key)}`)
  await ready()
  await tab.eval(SPY)

  const open = async (name: string) => {
    await tab.eval(`location.hash = "#w/p-tb/quest/q-tb-${name}"`)
    await tab.waitFor(`document.querySelector('.gq-page[data-quest="q-tb-${name}"] :is(.tb-open, .tb-focus)')`, `${at}: ${name}`)
    await Bun.sleep(120)
  }
  const fits = async (name: string) => {
    const m = await tab.eval<{ top: number; bottom: number; from: number; to: number; wide: number; buttons: { text: string; top: number; bottom: number; height: number; label: { wide: number; room: number; tall: number; high: number } }[] }>(`(() => {
      const card = document.querySelector(".tb-focus, .tb-open");
      card.scrollIntoView({ block: "nearest" });
      const scroll = document.querySelector(".gq-scroll"), sr = scroll.getBoundingClientRect(), r = card.getBoundingClientRect();
      const bar = document.querySelector(".tabbar")?.getBoundingClientRect();
      return {
        top: r.top, bottom: r.bottom, from: sr.top, to: Math.min(sr.bottom, innerHeight, bar && bar.height ? bar.top : innerHeight),
        wide: Math.max(document.documentElement.scrollWidth - innerWidth, scroll.scrollWidth - scroll.clientWidth, card.scrollWidth - card.clientWidth),
        buttons: [...card.querySelectorAll("button.gk-btn")].map(b => {
          const x = b.getBoundingClientRect(), l = b.querySelector(".gk-btn-label");
          return { text: b.textContent.trim(), top: x.top, bottom: x.bottom, height: x.height, label: { wide: l.scrollWidth, room: l.clientWidth, tall: l.scrollHeight, high: l.clientHeight } };
        }),
      };
    })()`)
    need(m.wide <= 1, `${at} ${name}: scrolls sideways by ${m.wide}`)
    for (const b of m.buttons) {
      const l = b.label
      need(l.wide <= l.room + 1 && l.tall <= l.high + 1, `${at} ${name}: the text of "${b.text}" is cut (${l.wide}x${l.tall} in ${l.room}x${l.high})`)
    }
    need(m.top >= m.from - 1 && m.bottom <= m.to + 1, `${at} ${name}: the question does not fit the screen (${Math.round(m.top)}..${Math.round(m.bottom)} in ${Math.round(m.from)}..${Math.round(m.to)})`)
    for (const b of m.buttons) {
      need(b.height >= 43.5, `${at} ${name}: "${b.text}" is ${b.height} px high`)
      need(b.top >= m.from - 1 && b.bottom <= m.to + 1, `${at} ${name}: "${b.text}" is covered`)
    }
  }
  /** A text wider than the card wraps inside its button. */
  const longText = async () => {
    const label = `document.querySelector('.tb-focus [data-answer="yes"] .gk-btn-label')`
    const write = (text: string) => tab.eval(`${label}.firstChild.nodeValue = ${JSON.stringify(text)}`)
    const before = await tab.eval<string>(`${label}.firstChild.nodeValue`)
    await write("Take it back anyway, although newer work is built on it and may stop working")
    await fits("warns, a long text")
    if (mobile) need(await tab.eval<boolean>(`${label}.clientHeight > 30`), `${at}: a long text wraps`)
    await write(before)
  }
  const tap = async (selector: string) => {
    const p = await tab.eval<{ x: number; y: number }>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      el.scrollIntoView({ block: "nearest" });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`)
    if (mobile) await tab.touchTap(p.x, p.y)
    else await tab.mouseClick(p.x, p.y)
  }
  const sends = async (selector: string, text: string, id: string) => {
    await tab.eval(`window.__sent = []`)
    await tap(selector)
    await tab.waitFor(`window.__sent.length`, `${at}: an order from ${selector}`)
    await Bun.sleep(60)
    const sent = await tab.eval<{ id: string; what: string; text?: string }[]>(`window.__sent`)
    eq(sent.map(o => [o.id, o.what, o.text ?? ""]), [[`q-tb-${id}`, "back", text]], `${at}: the order of ${selector}`)
  }
  const picture = async (name: string) => { if (shots) await tab.screenshot(join(shots, `takeback-${width}-${name}.png`)) }

  for (const name of NAMES) {
    await open(name)
    await fits(name)
    if (name.startsWith("train")) {
      const cut = await tab.eval<string[]>(`[...document.querySelectorAll(".tb-focus .gk-btn-label")]
        .filter(l => l.scrollWidth > l.clientWidth + 1 || l.scrollHeight > l.clientHeight + 1).map(l => l.textContent)`)
      eq(cut, [], `${at} ${name}: cut button texts`)
    }
    if (["live", "asks", "warns", "clash", "taken", "bad", "mixed", "trainAsks", "trainClash", "trainMade"].includes(name)) await picture(name)
    if (name === "warns") await longText()
  }

  await open("live")
  await sends(".tb-open button", "", "live")
  need(await tab.eval<boolean>(`document.querySelector(".tb-open button").disabled`), `${at}: it cannot be tapped twice`)
  await open("asks")
  await sends('[data-answer="yes"]', "yes", "asks")
  await open("warns")
  await sends('[data-answer="no"]', "no", "warns")
  await open("failed")
  await sends('[data-answer="yes"]', "", "failed")
  await open("trainClash")
  await sends('[data-answer="quest"]', "quest", "trainClash")
  need(await tab.eval<boolean>(`document.querySelector('[data-answer="quest"]').disabled`), `${at}: no second quest`)

  const kept = `localStorage.getItem("text quest q-tb-taken repair")`
  const words = "The prices must stay as before."
  await open("taken")
  await tap('[data-answer="repair"]')
  await tab.waitFor(`document.activeElement?.classList.contains("tb-text")`, `${at}: the field has the focus`)
  need(await tab.eval<boolean>(`document.querySelector('.tb-form button[type="submit"]').disabled`), `${at}: no Send without words`)
  eq(await tab.eval(`getComputedStyle(document.querySelector(".tb-text")).fontSize`), "16px", `${at}: text field`)
  await tab.type(words)
  await tab.waitFor(`${kept} === ${JSON.stringify(words)}`, `${at}: the words are kept`)
  await fits("repair")
  await picture("repair")

  await tab.eval(`window.__before = true`)
  await tab.reload()
  // While the page loads anew, asking it may fail.
  const back = `!window.__before && document.querySelector(".tb-text")?.value === ${JSON.stringify(words)}`
  for (const end = Date.now() + 30_000; !await tab.eval<boolean>(`Boolean(${back})`).catch(() => false);) {
    need(Date.now() < end, `${at}: the words after a reload`)
    await Bun.sleep(50)
  }
  await tab.eval(SPY)
  await sends('.tb-form button[type="submit"]', `repair\n${words}`, "taken")
  await tab.waitFor(`${kept} === null`, `${at}: sent words are cleared`)
}

const app = await startIchor({ docs, ownerEmail: "owner@example.com" })
const browser = await startBrowser({ chromeBin })
try {
  await Promise.all(([[360, 640], [390, 844], [1440, 900]] as const).map(async ([width, height]) => {
    const tab = await browser.newPage({ width, height, mobile: width < 760, theme: "dark" })
    await check(tab, width, height, app.url, app.key)
  }))
} finally {
  await browser.close()
  await app.close()
}
console.log("All take-back page checks passed (words, pages, who sees what, 360, 390 and 1440 px).")
process.exit(0)
