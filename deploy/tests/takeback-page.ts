/**
 * "Take it back" on the page of a quest:
 * - undoView() for every state and every warning, without Git words and without "safe"
 * - the rendered page for each state; no button for a guest, a member, an archived workspace or a report
 * - a taken back quest reads "Taken back", never "Stopped" or "Live", also in the history
 * - with Chromium, at 360x640, 390x844 and 1440x900 at once: sizes, nothing covered, no button text cut,
 *   the orders, the kept words, live preview fetch, cancellation, late responses, stale tokens and slow loads
 * `--words-only` runs only the non-browser assertions.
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
import { undoView, type UndoPreview } from "../../src/undo-words.ts"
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

type FoundWithPreview = UndoFound & { preview?: UndoPreview }
const found = (over: Partial<FoundWithPreview> = {}): UndoFound =>
  ({ main: "made-up", can: "yes", newer: [], data: "no", payments: "no", ...over }) as UndoFound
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
  // Evidence-based preview states (appended so earlier quest numbers stay unchanged).
  previewIsolated: {
    state: "asks",
    at: NOW,
    found: found({
      preview: {
        removes: ["The quick filter above the quest board"],
        stays: [],
        risks: [],
        incomplete: false,
      },
    }),
  },
  previewDependentData: {
    state: "asks",
    at: NOW,
    found: found({
      newer: [{ n: 25, title: "Annual billing totals" }, { n: 26, title: "Discount coupon field" }, outside],
      more: 2,
      data: "yes",
      payments: "yes",
      preview: {
        removes: ["The new price banner on the checkout page", "The discount summary line in the receipt"],
        stays: [{ n: 24, title: "Mobile receipt layout" }],
        risks: [
          { n: 25, title: "Annual billing totals", reason: "builds" },
          { n: 26, title: "Discount coupon field", reason: "overlap" },
          { title: "A change made outside of a quest", reason: "outside" },
        ],
        incomplete: false,
      },
    }),
  },
  previewInseparable: {
    state: "asks",
    at: NOW,
    found: found({
      can: "clash",
      with: [{ n: 27, title: "Keyboard shortcuts" }, { n: 28, title: "Saved filters" }],
      newer: [{ n: 29, title: "Header spacing polish" }],
      preview: {
        removes: ["The shared search header"],
        stays: [{ n: 27, title: "Keyboard shortcuts" }, { n: 28, title: "Saved filters" }],
        risks: [{ n: 29, title: "Header spacing polish", reason: "overlap" }],
        incomplete: false,
      },
    }),
  },
  previewUnknown: {
    state: "asks",
    at: NOW,
    found: found({
      can: "unknown",
      data: "unsure",
      payments: "unsure",
      preview: {
        removes: [],
        stays: [],
        risks: [],
        incomplete: true,
      },
    }),
  },
  previewIncomplete: {
    state: "asks",
    at: NOW,
    found: found({
      can: "yes",
      data: "unsure",
      payments: "no",
      preview: {
        removes: ["The new filter toggle"],
        stays: [],
        risks: [],
        incomplete: true,
      },
    }),
  },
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

  // Evidence-based preview words, uncertainty, inseparable quests and blocked actions.
  const iso = view("previewIsolated")
  eq(iso.sections?.map(s => s.heading), ["Behavior lost", "Work retained", "Possible breakage", "Irreversible stored changes"], "previewIsolated headings")
  eq(iso.sections?.[0]?.items, ["The quick filter above the quest board"], "previewIsolated removes")
  need(iso.sections?.[2]?.note?.includes("does not rule out other effects"), "previewIsolated never promises zero risk")
  need(iso.sections?.[3]?.items.some(l => l.includes("would not be reversed")), "previewIsolated notes irreversible stored data")
  eq(iso.warns, [], "previewIsolated warns")
  eq(iso.yes, "Take it back", "previewIsolated yes label")
  eq(iso.no, "Keep it live", "previewIsolated no label")

  const dep = view("previewDependentData")
  eq(dep.sections?.map(s => s.heading), ["Behavior lost", "Work retained", "Possible breakage", "Irreversible stored changes"], "previewDependentData headings")
  eq(dep.sections?.[0]?.items.length, 2, "previewDependentData removes")
  eq(dep.sections?.[1]?.items, ["Quest 24 (Mobile receipt layout) stays."], "previewDependentData retained")
  need(dep.sections?.[2]?.items.some(l => l.includes("Quest 25") && l.includes("builds on this quest")), "previewDependentData builds risk")
  need(dep.sections?.[2]?.items.some(l => l.includes("Quest 26") && l.includes("may not keep working")), "previewDependentData overlap risk")
  need(dep.sections?.[2]?.items.some(l => l.includes("A change made outside of a quest") && l.includes("may stop working")), "previewDependentData outside risk")
  need(dep.sections?.[2]?.items.some(l => l.includes("2 more later changes")), "previewDependentData more count")
  need(dep.sections?.[2]?.note?.includes("may stop working"), "previewDependentData never promises overlap still works")
  eq(dep.sections?.[3]?.tone, "bad", "previewDependentData data tone")
  need(dep.sections?.[3]?.items.some(l => l.includes("does not reverse stored data")), "previewDependentData irreversible data")
  need(dep.sections?.[3]?.items.some(l => l.includes("Payments already made stay")), "previewDependentData payments")
  need(dep.warns.filter(w => w.includes("Quest 25") || w.includes("quest 25")).length === 1, "previewDependentData does not duplicate risk warning")
  eq(dep.yes, "Take it back anyway", "previewDependentData yes label")
  eq(dep.no, "Keep it live", "previewDependentData no label")

  const insep = view("previewInseparable")
  eq(insep.title, "It cannot be taken back by itself", "previewInseparable title")
  need(insep.sections?.[1]?.items.some(l => l.includes("Quest 27") && l.includes("cannot be separated")), "previewInseparable names quest 27")
  need(insep.sections?.[1]?.items.some(l => l.includes("Quest 28") && l.includes("cannot be separated")), "previewInseparable names quest 28")
  eq(insep.sections?.[1]?.items.length, 2, "previewInseparable deduplicates mates in retained")
  eq(insep.sections?.[2]?.tone, "bad", "previewInseparable overlap tone")
  eq(insep.yes, undefined, "previewInseparable blocks direct yes")
  eq(insep.make, "Make a quest for it", "previewInseparable keeps follow-up action")
  eq(insep.no, "Close", "previewInseparable close label")

  const unk = view("previewUnknown")
  eq(unk.title, "It cannot be taken back by itself", "previewUnknown title")
  need(unk.sections?.[0]?.note?.includes("could not list"), "previewUnknown missing lost evidence")
  need(unk.sections?.[1]?.note?.includes("could not confirm"), "previewUnknown missing retained evidence")
  need(unk.sections?.[2]?.note?.includes("not ruled out"), "previewUnknown refuses to rule out breakage")
  eq(unk.sections?.[3]?.tone, "you", "previewUnknown data unsure tone")
  need(unk.warns.some(w => w.includes("could not check everything")), "previewUnknown warns on incomplete")
  need(unk.warns.some(w => w.includes("not sure whether it changed stored data")), "previewUnknown warns on unsure data")
  need(unk.warns.some(w => w.includes("not sure whether it touches payments")), "previewUnknown warns on unsure payments")
  eq(unk.yes, undefined, "previewUnknown blocks direct yes")
  eq(unk.no, "Close", "previewUnknown close label")

  const inc = view("previewIncomplete")
  need(inc.sections?.[2]?.note?.includes("not ruled out"), "previewIncomplete never infers no risk")
  need(inc.warns.some(w => w.includes("could not check everything")), "previewIncomplete warns")
  eq(inc.yes, "Take it back anyway", "previewIncomplete escalates yes label")

  for (const name of NAMES.slice(1)) {
    const v = view(name)
    const sectionText = (v.sections ?? []).flatMap(s => [s.heading, ...s.items, s.note])
    const text = [v.title, ...v.lines, ...v.warns, ...sectionText, v.yes, v.no, v.repair, v.make].join(" ")
    need(!/\b(safe|commit|branch|merge|revert|push|main)\b|\.tsx?\b/i.test(text), `${name}: forbidden word in ${text}`)
    need(!/\b(no risk|still works|still functions)\b/i.test(text), `${name}: misleading guarantee in ${text}`)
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
    previewIsolated: ["yes", "no"], previewDependentData: ["yes", "no"], previewInseparable: ["quest", "no"],
    previewUnknown: ["no"], previewIncomplete: ["yes", "no"],
  }
  for (const name of NAMES) {
    const q = questOf(name), html = page(q)
    eq(answers(html), wanted[name], `${name}: answers`)
    eq(html.includes("tb-open"), name === "live", `${name}: the quiet button`)
    const v = undoView(q, { live: true })
    if (v) need(html.includes(v.title) && html.includes('role="status"'), `${name}: the card with its title`)
    if (v?.sections) {
      for (const sec of v.sections) {
        need(html.includes(`data-section="${sec.id}"`) && html.includes(sec.heading), `${name}: section ${sec.id}`)
      }
      need(!html.includes('data-preview="local"'), `${name}: persisted state is not marked local`)
    }
    need(!html.includes(">Try again<"), `${name}: no "Try again"`)

    for (const [who, out] of [
      ["guest", page(q, { guest: true })],
      ["member", page({ ...q, may: moves({ by: "maya", state: q.state }, "maya") })],
      ["archived", page(q, { locked: true })],
      ["report", card({ ...q, report: {} as Quest["report"] })],
    ] as const) {
      need(!acts(out), `${name}: no button for ${who}`)
      need(!out.includes("Take it back") && !out.includes("Keep it live"), `${name}: no question for ${who}`)
      need(!out.includes("Behavior lost") && !out.includes("Irreversible stored changes"), `${name}: no preview for ${who}`)
      eq(out.includes('class="tb-title">Taken back<'), q.state === "stopped", `${name}: ${who} reads only "Taken back"`)
    }
  }
  need(page(questOf("live")).includes("Take it back"), "the button on a live quest")
  need(page(questOf("previewDependentData")).includes('data-section="data" data-tone="bad"') || page(questOf("previewDependentData")).includes('data-tone="bad" data-section="data"'), "dependent data warning emphasis")
  need(page(questOf("previewInseparable")).includes("Blocked") && page(questOf("previewInseparable")).includes("Went live together"), "inseparable tags")
  need(page(questOf("previewUnknown")).includes("Blocked") && page(questOf("previewUnknown")).includes("Incomplete check"), "unknown tags")
  need(page(questOf("previewIncomplete")).includes("Incomplete check"), "incomplete tag")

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
if (process.argv.includes("--words-only")) {
  console.log("All take-back words, preview sections, access, history and static page checks passed (--words-only).")
  process.exit(0)
}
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

/** Orders about quests are only noted; takeback-preview fetches can be stubbed per scenario. */
const SPY = `(() => {
  window.__sent = [];
  window.__previewQueue = [];
  window.__previewCalls = [];
  const realWs = WebSocket.prototype.send;
  WebSocket.prototype.send = function (data) {
    try { const o = JSON.parse(data); if (o.order === "quest") { window.__sent.push(o); return } } catch {}
    return realWs.call(this, data);
  };
  const realFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (/\\/changes\\/[^/]+\\/takeback-preview(?:\\?|$)/.test(url)) {
      const spec = window.__previewQueue.shift() || { mode: "auto", status: 500, json: { error: "No stub queued." } };
      const call = { url, aborted: false, settled: false, resolve: null };
      if (init && init.signal) {
        if (init.signal.aborted) call.aborted = true;
        else init.signal.addEventListener("abort", () => { call.aborted = true; }, { once: true });
      }
      const makeRes = (r) => new Response(JSON.stringify(r.json), { status: r.status || 200, headers: { "content-type": "application/json" } });
      window.__previewCalls.push(call);
      if (spec.mode === "defer") {
        return new Promise((res) => {
          call.resolve = (r) => {
            if (call.settled) return;
            call.settled = true;
            res(makeRes(r));
          };
        });
      }
      call.settled = true;
      return Promise.resolve(makeRes(spec));
    }
    return realFetch(input, init);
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
      const tbScroll = card.querySelector(".tb-scroll");
      const bar = document.querySelector(".tabbar")?.getBoundingClientRect();
      return {
        top: r.top, bottom: r.bottom, from: sr.top, to: Math.min(sr.bottom, innerHeight, bar && bar.height ? bar.top : innerHeight),
        wide: Math.max(
          document.documentElement.scrollWidth - innerWidth,
          scroll.scrollWidth - scroll.clientWidth,
          card.scrollWidth - card.clientWidth,
          tbScroll ? tbScroll.scrollWidth - tbScroll.clientWidth : 0,
        ),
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
    if (name.startsWith("train") || name.startsWith("preview")) {
      const cut = await tab.eval<string[]>(`[...document.querySelectorAll(".tb-focus .gk-btn-label")]
        .filter(l => l.scrollWidth > l.clientWidth + 1 || l.scrollHeight > l.clientHeight + 1).map(l => l.textContent)`)
      eq(cut, [], `${at} ${name}: cut button texts`)
    }
    if (["live", "asks", "warns", "clash", "taken", "bad", "mixed", "trainAsks", "trainClash", "trainMade", "previewIsolated", "previewDependentData", "previewInseparable", "previewUnknown"].includes(name)) await picture(name)
    if (name === "warns") await longText()
  }

  // Live preview flows: local state, GET /changes/<id>/takeback-preview, exact confirmation payloads, cancellation, late responses, stale tokens, and retained drafts.
  const draftKey = "text quest q-tb-live repair"
  const draftWords = "Keep my repair draft."
  await tab.eval(`localStorage.setItem(${JSON.stringify(draftKey)}, ${JSON.stringify(draftWords)})`)
  // The effects counter flushes 1.5s after a gesture. Seed its key before comparing storage across taps.
  await tab.eval(`if (localStorage.getItem("effects-met") === null) {
    localStorage.setItem("effects-met", JSON.stringify({ day: window.__ichorEffects.met().day, moments: {}, moves: {} }))
  }`)
  const storageKeysBefore = await tab.eval<string[]>(`Object.keys(localStorage).filter(k => k !== "last").sort()`)
  const assertStorageUnchanged = async (why: string) => {
    eq(await tab.eval<string | null>(`localStorage.getItem(${JSON.stringify(draftKey)})`), draftWords, `${at} ${why}: repair draft preserved`)
    eq(await tab.eval<string[]>(`Object.keys(localStorage).filter(k => k !== "last").sort()`), storageKeysBefore, `${at} ${why}: no extra storage written`)
  }
  const resetLive = async () => {
    await open("asks")
    await open("live")
    await tab.eval(`window.__sent = []; window.__previewQueue = []; window.__previewCalls = [];`)
  }

  // 1) Slow load + isolated preview + exact tokenized confirmation.
  await resetLive()
  await tab.eval(`window.__previewQueue.push({ mode: "defer" })`)
  await tap(".tb-open button")
  await tab.waitFor(`document.querySelector('.tb-focus [data-undo="looking"][data-preview="local"]')`, `${at}: slow loading preview`)
  eq(await tab.eval<number>(`window.__sent.length`), 0, `${at}: opening preview sends no order`)
  eq(await tab.eval<number>(`window.__previewCalls.length`), 1, `${at}: opening preview calls GET endpoint`)
  need(await tab.eval<boolean>(`window.__previewCalls[0].url.includes("/changes/q-tb-live/takeback-preview")`), `${at}: preview URL`)
  await fits("preview-slow")
  await picture("preview-slow")
  await tab.eval(`window.__previewCalls[0].resolve({ status: 200, json: ${JSON.stringify({ undo: UNDOS.previewIsolated, token: "tok-iso" })} })`)
  await tab.waitFor(`document.querySelector('.tb-focus [data-undo="asks"][data-preview="local"] [data-section="lost"]')`, `${at}: isolated preview loaded`)
  await fits("preview-isolated")
  await assertStorageUnchanged("isolated")
  await picture("preview-isolated")
  await sends('[data-answer="yes"]', "yes\ntok-iso", "live")

  // 2) Dependent + data preview + cancellation sends no order and restores focus.
  await resetLive()
  await tab.eval(`window.__previewQueue.push({ mode: "auto", status: 200, json: ${JSON.stringify({ undo: UNDOS.previewDependentData, token: "tok-dep" })} })`)
  await tap(".tb-open button")
  await tab.waitFor(`document.querySelector('.tb-focus [data-undo="asks"][data-preview="local"] [data-section="data"][data-tone="bad"]')`, `${at}: dependent+data preview loaded`)
  need(await tab.eval<boolean>(`Boolean(document.querySelector('.tb-focus [data-answer="yes"]')?.textContent?.includes("Take it back anyway"))`), `${at}: escalated confirm label`)
  await fits("preview-dependent-data")
  await picture("preview-dependent-data")
  await tap('[data-answer="no"]')
  await tab.waitFor(`document.querySelector(".tb-open button")`, `${at}: canceled back to button`)
  await tab.waitFor(`document.activeElement === document.querySelector(".tb-open button")`, `${at}: focus restored after Keep it live`)
  await Bun.sleep(80)
  eq(await tab.eval<number>(`window.__sent.length`), 0, `${at}: canceling dependent+data sends no order`)
  await assertStorageUnchanged("canceled dependent+data")
  await picture("preview-canceled")

  // 3) Inseparable preview: Close cancels cleanly; Make a quest for it sends exact tokenized quest order.
  await resetLive()
  await tab.eval(`window.__previewQueue.push({ mode: "auto", status: 200, json: ${JSON.stringify({ undo: UNDOS.previewInseparable, token: "tok-insep" })} })`)
  await tap(".tb-open button")
  await tab.waitFor(`document.querySelector('.tb-focus [data-undo="asks"][data-preview="local"] [data-answer="quest"]')`, `${at}: inseparable preview loaded`)
  need(await tab.eval<boolean>(`!document.querySelector('.tb-focus [data-answer="yes"]')`), `${at}: inseparable hides direct yes`)
  need(await tab.eval<boolean>(`Boolean(document.querySelector('.tb-focus [data-section="retained"]')?.textContent?.includes("Quest 27") && document.querySelector('.tb-focus [data-section="retained"]')?.textContent?.includes("Quest 28"))`), `${at}: inseparable names quests`)
  await fits("preview-inseparable")
  await picture("preview-inseparable")
  await tap('[data-answer="no"]')
  await tab.waitFor(`document.activeElement === document.querySelector(".tb-open button")`, `${at}: focus restored after Close`)
  await Bun.sleep(80)
  eq(await tab.eval<number>(`window.__sent.length`), 0, `${at}: closing inseparable sends no order`)
  await tab.eval(`window.__previewQueue.push({ mode: "auto", status: 200, json: ${JSON.stringify({ undo: UNDOS.previewInseparable, token: "tok-insep-2" })} })`)
  await tap(".tb-open button")
  await tab.waitFor(`document.querySelector('.tb-focus [data-answer="quest"]')`, `${at}: inseparable reopened`)
  await sends('[data-answer="quest"]', "quest\ntok-insep-2", "live")
  need(await tab.eval<boolean>(`document.querySelector('[data-answer="quest"]').disabled`), `${at}: no second preview quest order`)

  // 4) Unknown preview: blocks confirmation and shows uncertainty.
  await resetLive()
  await tab.eval(`window.__previewQueue.push({ mode: "auto", status: 200, json: ${JSON.stringify({ undo: UNDOS.previewUnknown })} })`)
  await tap(".tb-open button")
  await tab.waitFor(`document.querySelector('.tb-focus [data-undo="asks"][data-preview="local"] [data-section="risks"]')`, `${at}: unknown preview loaded`)
  need(await tab.eval<boolean>(`!document.querySelector('.tb-focus [data-answer="yes"]') && !document.querySelector('.tb-focus [data-answer="quest"]')`), `${at}: unknown blocks actions`)
  await fits("preview-unknown")
  await picture("preview-unknown")
  await tap('[data-answer="no"]')
  await tab.waitFor(`document.activeElement === document.querySelector(".tb-open button")`, `${at}: focus restored after unknown Close`)
  eq(await tab.eval<number>(`window.__sent.length`), 0, `${at}: unknown Close sends no order`)

  // 5) Stale / missing token & HTTP error: never sends untokened yes, Look again re-fetches.
  await resetLive()
  await tab.eval(`window.__previewQueue.push({ mode: "auto", status: 200, json: ${JSON.stringify({ undo: UNDOS.previewIsolated })} })`)
  await tap(".tb-open button")
  await tab.waitFor(`document.querySelector('.tb-focus [data-answer="yes"]')?.textContent?.includes("Look again")`, `${at}: missing token forces Look again`)
  await tab.eval(`window.__previewQueue.push({ mode: "auto", status: 200, json: ${JSON.stringify({ undo: UNDOS.previewIsolated, token: "tok-fresh" })} })`)
  await tap('[data-answer="yes"]')
  await tab.waitFor(`document.querySelector('.tb-focus [data-answer="yes"]')?.textContent?.includes("Take it back")`, `${at}: Look again fetches fresh token`)
  eq(await tab.eval<number>(`window.__sent.length`), 0, `${at}: missing token Look again sends no order`)
  eq(await tab.eval<number>(`window.__previewCalls.length`), 2, `${at}: Look again re-fetched preview`)

  await resetLive()
  await tab.eval(`window.__previewQueue.push({ mode: "auto", status: 409, json: { error: "Something changed meanwhile. Look again." } })`)
  await tap(".tb-open button")
  await tab.waitFor(`document.querySelector('.tb-focus')?.textContent?.includes("Something changed meanwhile. Look again.")`, `${at}: stale HTTP error shown`)
  await tap('[data-answer="no"]')
  await tab.waitFor(`document.querySelector(".tb-open button")`, `${at}: dismissed HTTP error`)
  eq(await tab.eval<number>(`window.__sent.length`), 0, `${at}: HTTP error Close sends no order`)

  // 6) Canceled in-flight request aborts and ignores late response.
  await resetLive()
  await tab.eval(`window.__previewQueue.push({ mode: "defer" })`)
  await tap(".tb-open button")
  await tab.waitFor(`document.querySelector('.tb-focus [data-undo="looking"][data-preview="local"]')`, `${at}: pending request before cancel`)
  await tap('[data-answer="no"]')
  await tab.waitFor(`document.activeElement === document.querySelector(".tb-open button")`, `${at}: focus restored after abort`)
  eq(await tab.eval<boolean>(`window.__previewCalls[0].aborted`), true, `${at}: canceling in-flight preview aborts fetch`)
  await tab.eval(`window.__previewCalls[0].resolve({ status: 200, json: ${JSON.stringify({ undo: UNDOS.previewDependentData, token: "tok-late" })} })`)
  await Bun.sleep(100)
  need(await tab.eval<boolean>(`!document.querySelector(".tb-focus") && !!document.querySelector(".tb-open button")`), `${at}: late response ignored after cancel`)
  eq(await tab.eval<number>(`window.__sent.length`), 0, `${at}: aborted late response sends no order`)
  await assertStorageUnchanged("canceled in-flight")

  // 7) Quest change while loading aborts and ignores late response for previous quest.
  await resetLive()
  await tab.eval(`window.__previewQueue.push({ mode: "defer" })`)
  await tap(".tb-open button")
  await tab.waitFor(`document.querySelector('.tb-focus [data-undo="looking"][data-preview="local"]')`, `${at}: pending request before quest switch`)
  await open("asks")
  eq(await tab.eval<boolean>(`window.__previewCalls[0].aborted`), true, `${at}: switching quest aborts in-flight preview`)
  await tab.eval(`window.__previewCalls[0].resolve({ status: 200, json: ${JSON.stringify({ undo: UNDOS.previewDependentData, token: "tok-late-q" })} })`)
  await Bun.sleep(100)
  need(await tab.eval<boolean>(`!document.querySelector('[data-preview="local"]') && !document.querySelector('[data-section="lost"]')`), `${at}: late response ignored after quest switch`)
  await assertStorageUnchanged("quest change in-flight")
  await tab.eval(`localStorage.removeItem(${JSON.stringify(draftKey)})`)

  // Legacy persisted recovery states keep their exact existing answer orders.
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
