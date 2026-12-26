import { deepStrictEqual, equal, notEqual } from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { openNeeds } from "../../src/needs.ts"
import type { Message, Quest, User } from "../../src/types.ts"
import { atlasModel } from "../../src/web/atlas/model.ts"
import { counts } from "../../src/web/counts.ts"
import { collectGoldItems, GodHead, NeedsBar } from "../../src/web/game/chat.tsx"
import { PhoneBar } from "../../src/web/game/menu.tsx"
import { liveSnapshot } from "../../src/web/live.ts"
import { parseRoute } from "../../src/web/routes.ts"
import { byKey, leaders, NOW, project } from "../made-up.ts"

const help = { n: 3, reasons: [], total: 1 }
const failed = byKey.stuck_error!
const asked: Quest = {
  ...failed, id: "asked", n: 52,
  help: { ...help, state: "asked", question: "Try again?" },
}
const looking: Quest = { ...failed, id: "looking", n: 53, help: { ...help, state: "looking" } }
const waiting: Quest = { ...failed, id: "waiting", n: 54, help: { ...help, state: "waiting", after: looking.n } }
const blocked: Quest = { ...byKey.planning!, behind: [looking.n], leader: undefined }
const override: Quest = { ...byKey.planning!, id: "override", n: 55, behind: [looking.n], anyway: true }
const plan = { ...byKey.asking!, n: 56 }

function mapOf(quests: Quest[]) {
  return atlasModel({ project, quests, leaders, tasks: [], messages: [], sending: [], now: NOW })
}

const mixed = [blocked, waiting, failed, override, plan, looking, asked]
const map = mapOf(mixed)
deepStrictEqual(map.places.map(p => [p.id, p.state, p.sub.split(" · ")[0], p.needs, p.hero]), [
  [blocked.id, "waiting", "Waiting", false, undefined],
  [failed.id, "stuck", "Stuck", true, undefined],
  [asked.id, "stuck", "Stuck", true, undefined],
  [looking.id, "building", "Looking", false, undefined],
  [waiting.id, "waiting", "Waiting", false, undefined],
  [override.id, "building", "Planning", false, override.hero],
  [plan.id, "needs-plan", "Plan ready", true, undefined],
])
deepStrictEqual(map.list.map(p => [p.id, p.group]), [
  [asked.id, "needs"], [failed.id, "needs"], [plan.id, "needs"],
  [override.id, "running"], [looking.id, "running"],
  [waiting.id, "waiting"], [blocked.id, "waiting"],
])
deepStrictEqual(map.needs.map(p => p.id), [asked.id, failed.id, plan.id])
deepStrictEqual(map.citadel.stuckIds, [failed.id, asked.id])
equal(map.citadel.stuck, 2)
equal(map.citadel.active, 2)
notEqual(map.modelKey, mapOf(mixed.map(q => q === blocked ? { ...q, anyway: true } : q)).modelKey)
// The two places exchange symbols without changing any citadel totals.
const swapped = mapOf(mixed.map(q => {
  if (q === looking) return { ...q, help: { ...help, state: "waiting" as const } }
  if (q === waiting) return { ...q, help: looking.help }
  return q
}))
deepStrictEqual(swapped.citadel, map.citadel)
notEqual(swapped.modelKey, map.modelKey)

const owner: User = { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: NOW - 1000 }
const mirror: Message = {
  id: `fix-${asked.id}-${asked.help!.n}`, project: project.id, quest: asked.id,
  from: "god", asks: true, text: asked.help!.question!, at: NOW - 1,
}
const other: Message = { id: "separate", project: project.id, from: "god", asks: true, text: "Which colour?", at: NOW }
const noop = () => {}

function checkChat(messages: Message[], expected: number) {
  const input = {
    quests: [asked], projects: [project], users: [owner], tasks: [], messages, guest: false, now: NOW,
  }
  const keys = [`${asked.id}:stuck::${asked.at}`]
  if (expected === 2) keys.push(`ask:${other.id}`)
  deepStrictEqual(openNeeds(input).map(n => n.key), keys)
  const shared = counts(input)
  const scope = shared.forProject(project.id)
  equal(shared.all.needsYou, expected)
  equal(scope.needsYou, expected)
  deepStrictEqual(scope.needs.map(n => n.key), keys)

  const label = expected === 1 ? "1 needs you" : "2 need you"
  for (const countsScope of [scope, undefined]) {
    const header = renderToStaticMarkup(createElement(GodHead, {
      ...input, project, gods: [project], countsScope, thinking: [], onBack: noop, onBoard: noop,
    }))
    equal(header.match(/class="gchat-head-line"[^>]*>([^<]*)</)?.[1], label)
    equal(header.match(/<b class="count">(\d+)<\/b>/)?.[1], String(expected))

    const items = collectGoldItems({ ...input, meId: owner.id, scope: countsScope })
    const targets = [["quest", asked.id]]
    if (expected === 2) targets.unshift(["msg", other.id])
    deepStrictEqual(items.map(item => [item.targetType, item.targetId]), targets)
    const bar = renderToStaticMarkup(createElement(NeedsBar, { items, total: scope.needsYou, onJump: noop }))
    equal(bar.match(/class="gchat-needs-badge-short"[^>]*>(\d+)</)?.[1], String(expected))
    equal(bar.match(/class="gchat-needs-badge-full">([^<]*)</)?.[1], expected === 1 ? "Needs you" : label)
  }

  const live = {
    ...liveSnapshot(), me: owner, user: input.users, project: input.projects, quest: input.quests, message: messages,
  }
  const phone = renderToStaticMarkup(createElement(PhoneBar, {
    route: parseRoute(`w/${project.id}/chat`), view: "chat", project, live, tasks: input.tasks,
  }))
  const badge = phone.match(/>Quests<\/span><span class="mn-ptab-badge"[^>]*aria-label="([^"]+)">(\d+)</)
  equal(badge?.[1], label)
  equal(badge?.[2], String(expected))
}

checkChat([mirror], 1)
checkChat([mirror, other], 2)
console.log("Atlas waits, owner priority and citadel damage agree. Chat and phone show one linked need, then two.")
