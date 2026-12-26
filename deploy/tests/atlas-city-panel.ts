import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { City } from "../../src/web/atlas/cities.ts"
import { AtlasHead } from "../../src/web/atlas/index.tsx"
import { AtlasSheetView, type CitadelOverview, type SheetData } from "../../src/web/atlas/sheet.tsx"
import { NOW, project, quests } from "../made-up.ts"

function sheet(data: SheetData) {
  return renderToStaticMarkup(createElement(AtlasSheetView, {
    data, open: true, canClose: false,
    onClose() {}, onTell: () => true, onAct() {}, onSelectQuest() {},
  }))
}

function visible(html: string) {
  return html.replace(/<style[^>]*>[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
}

function activities(field: string): CitadelOverview {
  const now = Array.from({ length: 4 }, (_, i) => ({
    key: `${field}-worker-${i}`, who: `${field} worker ${i}`, kind: "builder" as const,
    does: `${field} work ${i}`, since: NOW - 60_000,
  }))
  return {
    now, clockNow: NOW,
    nowQuestByKey: Object.fromEntries(now.map((worker, i) => [worker.key, `${field}-work-${i}`])),
    nextLive: Array.from({ length: 6 }, (_, n) => ({
      id: `${field}-next-${n}`, n, title: `${field} upcoming ${n}`, state: "judging" as const,
      stateText: "With the Angel", eta: "~16 min", etaMin: 16,
    })),
    liveToday: Array.from({ length: 6 }, (_, n) => ({
      id: `${field}-live-${n}`, n, title: `${field} delivery ${n}`, at: NOW,
      href: `w/lantern/quest/${field}-live-${n}`,
    })),
    stats: [{ key: "all", name: "Workspace total", value: "99", tip: "All quests" }],
    servers: [{ name: "Workspace server", up: true, active: 1 }],
  }
}

const local = activities("Harbor")
const other = activities("Ridge")
const city: City = {
  id: "city:harbor", key: "harbor", name: "Harbor", slot: 1, stage: 1, founder: "l1",
  leaders: ["l1", "l2"], parties: [], holds: [], tone: "run", running: 17, waiting: 2, needs: 0,
  delivered: 25, eta: "~16 min",
  quests: [...Object.values(local.nowQuestByKey), ...local.nextLive.map(q => q.id), ...local.liveToday.map(q => q.id)],
}

// Give the old sheet a valid grouped list so it fails on missing visible content.
const data = {
  kind: "city" as const, city, archived: false, leaderNames: ["Sable", "Kestrel"], overview: local,
  quests: [{ quest: { ...quests[0]!, title: "Ridge grouped quest" }, sub: "Waiting", group: "wait" as const }],
}
const html = sheet(data)
const text = visible(html)
assert.match(text, /Leaders Sable Kestrel/, "The city panel must name its Leaders")
assert.match(html, /<h2[^>]*tabindex="-1"[^>]*>Harbor<\/h2>/i)
assert.match(text, /17 running · 2 waiting/)
assert.match(text, /Next live ~16 min/)
assert.match(text, /Harbor worker 0 Harbor work 0/)
assert.match(text, /With the Angel/)
assert.match(text, /\+1 more/)
assert.doesNotMatch(text, /Ridge|Workspace|Servers|Nothing happens|judge|Harbor worker 3|upcoming 4|delivery 5/i)
assert.doesNotMatch(html, /atlas-city-groups|atlas-fold-row|data-pulse|gk-live-pulse|<a\b/)
assert.equal(html.match(/<ul\b/g)?.length, 4)
for (const heading of ["Leaders", "Now", "Next to go live", "Live today"]) {
  assert.match(html, new RegExp(`<h3[^>]*>${heading}</h3>`))
}
const places = [...html.matchAll(/<button\b[^>]*data-place="([^"]+)"/g)].map(m => m[1])
assert.deepEqual(places, [
  "Harbor-work-0", "Harbor-work-1", "Harbor-work-2",
  "Harbor-next-0", "Harbor-next-1", "Harbor-next-2", "Harbor-next-3",
  "Harbor-live-0", "Harbor-live-1", "Harbor-live-2", "Harbor-live-3", "Harbor-live-4",
])
assert.match(text, /Harbor upcoming 3/)
assert.match(text, /Harbor delivery 4/)

const empty = sheet({
  ...data,
  city: { ...city, tone: "calm", running: 0, waiting: 0, delivered: 0, quests: [], eta: undefined },
  overview: { ...local, now: [], nowQuestByKey: {}, nextLive: [], liveToday: [] },
})
assert.equal(visible(empty), "Harbor Leaders Sable Kestrel Nothing happens here now.")
assert.equal(empty.match(/<section\b/g)?.length, 1)

const head = { project, runningCount: 17 }
const cityHead = renderToStaticMarkup(createElement(AtlasHead, { ...head, pulse: false }))
assert.match(visible(cityHead), /17 running/)
assert.doesNotMatch(cityHead, /data-pulse/)
assert.match(renderToStaticMarkup(createElement(AtlasHead, head)), /data-pulse="true"/)

const world = sheet({
  kind: "citadel", project, archived: false, delivered: 25, stuck: [],
  overview: { ...other, liveToday: other.liveToday.slice(0, 5) },
})
assert.match(visible(world), /Lantern Citadel/)
assert.match(visible(world), /Workspace total/)
assert.match(visible(world), /Workspace server/)
assert.match(visible(world), /Ridge worker 2/)
assert.doesNotMatch(visible(world), /Ridge worker 3|Ridge upcoming 4|Harbor/)
assert.match(world, /<button[^>]*data-place="Ridge-next-3"/)
assert.match(world, /<a[^>]*href="#w\/lantern\/quest\/Ridge-live-4"/)

// Atlas CSS stays mounted when an explicit quest replaces the overview.
const css = readFileSync(new URL("../../src/web/atlas/atlas.css", import.meta.url), "utf8")
const scope = 'main.atlas[data-in-city="true"] :is(.atlas-head, .atlas-sheet)'
const rule = css.slice(css.indexOf(scope)).split("}")[0]!
assert.ok(rule.includes(scope + " *,"), "Cover nested work indicators and sigils in every sheet and the head")
assert.match(rule, /::before/)
assert.match(rule, /::after/)
assert.match(rule, /animation:\s*none\s*!important/)
assert.doesNotMatch(rule, /atlas-city-view/)
console.log("City panel shows scoped Leaders, work and quest buttons, stays quiet and preserves world actions.")
