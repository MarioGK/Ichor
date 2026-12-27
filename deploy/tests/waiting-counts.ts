import { deepStrictEqual, equal } from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { openNeeds } from "../../src/needs.ts"
import type { Message, Quest, User } from "../../src/types.ts"
import { counts } from "../../src/web/counts.ts"
import { collectGoldItems, GodHead, NeedsBar } from "../../src/web/game/chat.tsx"
import { PhoneBar } from "../../src/web/game/menu.tsx"
import { liveSnapshot } from "../../src/web/live.ts"
import { parseRoute } from "../../src/web/routes.ts"
import { byKey, NOW, project } from "../made-up.ts"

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

const mixed = [blocked, waiting, failed, override, plan, looking, asked]

const groups = counts({ projects: [project], quests: mixed, tasks: [], messages: [], users: [], now: NOW }).forProject(project.id)
deepStrictEqual(groups.youQuests.map(q => q.id), [failed.id, plan.id, asked.id])
deepStrictEqual(groups.runningQuests.map(q => q.id), [override.id, looking.id])
deepStrictEqual(groups.waitingQuests.map(q => q.id), [blocked.id, waiting.id])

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
    equal(bar.match(/class="gchat-needs-badge-full">([^<]*)</)?.[1], label)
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
console.log("Waiting, running and owner decisions are counted separately. Chat and phone show one linked need, then two.")
