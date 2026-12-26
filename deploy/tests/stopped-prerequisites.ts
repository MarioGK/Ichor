import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Quest } from "../../src/types.ts"
import { questGlance } from "../../src/web/game/glance.ts"
import { QuestPageView } from "../../src/web/game/quest.tsx"
import { leaders, NOW, project } from "../made-up.ts"

function prerequisite(n: number, id: string): Quest {
  return {
    id, n, project: project.id, title: `Part ${n}`, goal: `Finish part ${n}.`,
    state: "stopped", round: 1, at: NOW - 60_000,
  }
}

const first = prerequisite(12, "foundation")
const second = prerequisite(15, "print/copy")
const pool: Quest[] = [
  first, second,
  prerequisite(16, "no-longer-required"),
  { ...prerequisite(17, "restarted"), state: "working" },
  { ...first, project: "other", id: "wrong-workspace" },
  { ...prerequisite(18, "only-elsewhere"), project: "other" },
]
const waiting: Quest = {
  ...prerequisite(20, "summary"),
  state: "planning",
  behind: [12, 15, 12, 17, 18],
  behindStopped: [12, 12, 15, 16, 17, 18],
}
const ctx = { tasks: [], quests: pool, project, now: NOW }
const expected = [
  ["Open quest 12", "#w/lantern/quest/foundation"],
  ["Open quest 15", "#w/lantern/quest/print%2Fcopy"],
]

function page(q: Quest, target?: string) {
  return renderToStaticMarkup(createElement(QuestPageView, {
    ...ctx, q, target, leaders, users: [], media: [],
    backTo: `w/${project.id}/board`, backLabel: "Back to the board", backShort: "Board",
    tell: () => { throw new Error("Opening a prerequisite must never send an order") },
  }))
}

for (const state of ["planning", "working"] as const) {
  const q = { ...waiting, state }
  const you = questGlance(q, ctx).you
  assert.ok(you)
  const targets = you.moves.filter(m => m.target)
  assert.deepEqual(targets.map(m => [m.say, m.target?.href]), expected)
  assert.equal(new Set(targets.map(m => m.id)).size, 2)
  assert.equal(you.moves.find(m => m.id === "stop")?.asksFirst, true)
  assert.ok(!you.moves.some(m => m.id === "anyway"))

  const closed = page(q)
  const links = [...closed.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>(Open quest \d+)<\/a>/g)]
  assert.deepEqual(links.map(([, href, label]) => [label, href]), expected)
  assert.match(closed, /<button[^>]*data-kind="danger"[^>]*aria-live="polite"[^>]*><span[^>]*>Stop<\/span>/)
  assert.ok(closed.includes(">This one first<"))
  assert.ok(closed.includes('data-target="details"'))
  assert.ok(!closed.includes(">Start anyway<"))
  const details = page(q, "details")
  assert.match(details, /data-target="anyway"[\s\S]*?<button[^>]*><span[^>]*>Start anyway<\/span>/)
  const overridden = { ...q, anyway: true }
  assert.equal(questGlance(overridden, ctx).you, undefined)
  assert.doesNotMatch(page(overridden), />Open quest \d+</)
}

const missing = questGlance(waiting, { ...ctx, quests: [] }).you
assert.ok(missing)
assert.ok(missing.text.includes("12") && missing.text.includes("15"))
assert.ok(!missing.moves.some(m => m.target))
assert.equal(questGlance(waiting, { ...ctx, guest: true }).you, undefined)
assert.equal(questGlance({ ...waiting, may: ["stop"] }, ctx).you, undefined)
assert.equal(questGlance(waiting, { ...ctx, project: { ...project, archived: NOW } }).you, undefined)

// Same number, state and round, different id. A cached move must follow the new record.
questGlance(waiting, ctx)
const replaced = questGlance(waiting, { ...ctx, quests: pool.map(q => q === first ? { ...q, id: "replacement" } : q) })
assert.equal(replaced.you?.moves[0]?.target?.href, "#w/lantern/quest/replacement")
console.log("PASS stopped prerequisites, workspace links, restrictions, Stop and Details-only Start anyway")
