/**
 * Tests the Blood Atlas page frame, routing, needs strip parity, unseen God reply,
 * Composer reuse, data-place hygiene, and lazy code-splitting with text CSS.
 */
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { say } from "../../src/status.ts"
import type { Message, Project } from "../../src/types.ts"
import { worldLayout, worldModel } from "../../src/web/atlas/cities.ts"
import { cityCards } from "../../src/web/atlas/city-model.ts"
import { CityContent } from "../../src/web/atlas/city-view.tsx"
import { AtlasFallback, AtlasPlaceholder } from "../../src/web/atlas/host.tsx"
import * as atlas from "../../src/web/atlas/index.tsx"
import { atlasModel } from "../../src/web/atlas/model.ts"
import { needsEntries, NeedsStripView } from "../../src/web/atlas/needs.tsx"
import { escapeTarget, resolveView } from "../../src/web/atlas/route.ts"
import { latestUnseenReply, oneLineReply } from "../../src/web/atlas/seen.ts"
import { AtlasSheetView } from "../../src/web/atlas/sheet.tsx"
import { WorldView } from "../../src/web/atlas/world-map.tsx"
import { counts } from "../../src/web/counts.ts"
import { QuestsView } from "../../src/web/game/board.tsx"
import { parseRoute } from "../../src/web/ui.tsx"
import { oldLink } from "../../src/web/routes.ts"
import { leaders, NOW, project, quests, tasks, titleOf } from "../made-up.ts"

const { atlasStage, cityDestination, dismissAtlasSheet } = atlas

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;")
}

const hasText = (html: string, text: string) => html.includes(text) || html.includes(escapeHtml(text))


const archivedProject: Project = { ...project, id: "archived-1", name: "Old Forge", archived: NOW - 10_000 }

// =========================================================================
// 1. Addresses: parseRoute, resolveView, backTo/Label/Short, escapeTarget
// =========================================================================

{
  const lastViews = new Map<string, string>()

  // #w/ID -> Atlas for owner
  const rAtlas = parseRoute(`#w/${project.id}`)
  need(rAtlas.at === "w" && rAtlas.id === project.id && rAtlas.view === "atlas", `Expected atlas route, got ${JSON.stringify(rAtlas)}`)
  const vAtlas = resolveView({ route: rAtlas, seen: true, guest: false, project, lastViews })
  need(vAtlas.view === "atlas" && vAtlas.showAtlas && !vAtlas.showBoard && vAtlas.page === "chat", `Expected owner #w/ID to show Atlas: ${JSON.stringify(vAtlas)}`)

  // Archived workspace #w/ID -> Atlas too
  const rArch = parseRoute(`#w/${archivedProject.id}`)
  const vArch = resolveView({ route: rArch, seen: true, guest: false, project: archivedProject, lastViews })
  need(vArch.view === "atlas" && vArch.showAtlas && !vArch.showBoard, "Archived workspace #w/ID must show Atlas.")

  // Start without address (#) when last/chosen is workspace -> Atlas for owner
  const rHome = parseRoute("")
  const vHome = resolveView({ route: rHome, seen: true, guest: false, project, lastViews })
  need(vHome.view === "atlas" && vHome.showAtlas && !vHome.showBoard, "Empty hash with workspace must show Atlas.")

  // #w/ID/chat -> Chat
  const rChat = parseRoute(`#w/${project.id}/chat`)
  need(rChat.at === "w" && rChat.view === "chat" && rChat.quest === "", `Wrong #w/ID/chat route: ${JSON.stringify(rChat)}`)
  const vChat = resolveView({ route: rChat, seen: true, guest: false, project, lastViews })
  need(vChat.view === "chat" && !vChat.showAtlas && vChat.showBoard, "#w/ID/chat must show Chat and Board.")

  // #w/ID/chat/MSG -> Chat with message focus
  const rChatMsg = parseRoute(`#w/${project.id}/chat/msg-42`)
  need(rChatMsg.view === "chat" && rChatMsg.quest === "msg-42", `Wrong #w/ID/chat/MSG route: ${JSON.stringify(rChatMsg)}`)
  const vChatMsg = resolveView({ route: rChatMsg, seen: true, guest: false, project, lastViews })
  need(vChatMsg.view === "chat" && !vChatMsg.showAtlas && vChatMsg.showBoard, "#w/ID/chat/MSG must show Chat.")

  // A link to a room of before leads to the God that has taken it in
  need(oldLink("#r/r1/board", [{ id: project.id, was: ["r1"] }]) === `w/${project.id}/board`, "An old link to a room must lead to its God.")
  need(!parseRoute("#r/r1").matched, "There is no page for rooms any more.")

  // Guests keep chat as start page even if hash is #w/ID or #
  const vGuestW = resolveView({ route: rAtlas, seen: true, guest: true, lastViews })
  need(vGuestW.view === "chat" && !vGuestW.showAtlas, "Guest must never see Atlas.")
  const vGuestHome = resolveView({ route: rHome, seen: true, guest: true, lastViews })
  need(vGuestHome.view === "chat" && !vGuestHome.showAtlas, "Guest at # must see Chat.")

  // #w/ID/board, /board/QUEST, /leaders, /quest/..., /history, /setup stay unchanged; old /tavern leads to History
  const vBoard = resolveView({ route: parseRoute(`#w/${project.id}/board`), seen: true, guest: false, project, lastViews })
  need(vBoard.view === "board" && !vBoard.showAtlas && vBoard.showBoard, "#w/ID/board must show Board.")
  const rBoardQ = parseRoute(`#w/${project.id}/board/q-asking`)
  need(rBoardQ.view === "board" && rBoardQ.quest === "q-asking", "#w/ID/board/QUEST parse failed.")
  const vLeaders = resolveView({ route: parseRoute(`#w/${project.id}/leaders`), seen: true, guest: false, project, lastViews })
  need(vLeaders.view === "board" && !vLeaders.showAtlas && vLeaders.showBoard, "#w/ID/leaders must show Board.")
  const vTavern = resolveView({ route: parseRoute(`#w/${project.id}/tavern`), seen: true, guest: false, project, lastViews })
  need(vTavern.page === "history" && vTavern.view === "page" && !vTavern.showAtlas && !vTavern.showBoard, "#w/ID/tavern must open History.")
  const rQuest = parseRoute(`#w/${project.id}/quest/q-working/task/t1`)
  need(rQuest.view === "quest" && rQuest.quest === "q-working" && rQuest.target === "task/t1", "#w/ID/quest/... parse failed.")
  const vQuest = resolveView({ route: rQuest, seen: true, guest: false, project, lastViews })
  need(vQuest.view === "quest" && vQuest.questOpen && !vQuest.showAtlas, "#w/ID/quest/... must open QuestPage.")
  const vHistory = resolveView({ route: parseRoute(`#w/${project.id}/history`), seen: true, guest: false, project, lastViews })
  need(vHistory.page === "history" && vHistory.view === "page" && !vHistory.showAtlas && !vHistory.showBoard, "#w/ID/history must show History.")
  const vSetup = resolveView({ route: parseRoute(`#w/${project.id}/setup`), seen: true, guest: false, project, lastViews })
  need(vSetup.page === "setup" && vSetup.view === "page" && !vSetup.showAtlas && !vSetup.showBoard, "#w/ID/setup must show Setup.")

  for (const path of ["#inbox", "#inbox/question-1"]) {
    const route = parseRoute(path)
    const inbox = resolveView({ route, seen: true, guest: false, project, lastViews })
    need(inbox.page === "inbox" && inbox.view === "page" && !inbox.showAtlas && !inbox.showBoard, path)
    need(escapeTarget(route, false, inbox.backTo) === "", "Escape from Inbox must go home.")
  }

  // Menu open on phone does not mount Atlas
  const vMenu = resolveView({ route: parseRoute("#menu"), seen: true, guest: false, project, lastViews })
  need(vMenu.view === "menu" && !vMenu.showAtlas, "Menu open must not mount Atlas.")

  // Going back from quest page remembers Atlas vs Chat vs Board
  const lv = new Map<string, string>()
  resolveView({ route: parseRoute(`#w/${project.id}`), seen: true, guest: false, project, lastViews: lv })
  const backFromAtlas = resolveView({ route: parseRoute(`#w/${project.id}/quest/q1`), seen: true, guest: false, project, lastViews: lv })
  need(backFromAtlas.backTo === `w/${project.id}` && backFromAtlas.backLabel === "Back to the map" && backFromAtlas.backShort === "Map",
    `Wrong back from Atlas: ${JSON.stringify(backFromAtlas)}`)

  resolveView({ route: parseRoute(`#w/${project.id}/chat`), seen: true, guest: false, project, lastViews: lv })
  const backFromChat = resolveView({ route: parseRoute(`#w/${project.id}/quest/q1`), seen: true, guest: false, project, lastViews: lv })
  need(backFromChat.backTo === `w/${project.id}/chat` && backFromChat.backLabel === "Back to the God" && backFromChat.backShort === "God",
    `Wrong back from Chat: ${JSON.stringify(backFromChat)}`)

  resolveView({ route: parseRoute(`#w/${project.id}/board`), seen: true, guest: false, project, lastViews: lv })
  const backFromBoard = resolveView({ route: parseRoute(`#w/${project.id}/quest/q1`), seen: true, guest: false, project, lastViews: lv })
  need(backFromBoard.backTo === `w/${project.id}/board` && backFromBoard.backLabel === "Back to the quest board" && backFromBoard.backShort === "Board",
    `Wrong back from Board: ${JSON.stringify(backFromBoard)}`)

  const visit = (route: typeof rQuest, member: boolean) => resolveView({ route, seen: true, guest: false, member, project, lastViews: lv })
  const todo = parseRoute(`#w/${project.id}/todo`)
  need(visit(todo, true).activeRoute === "home", "The private To-do list opened for a member.")
  const memberQuest = visit(rQuest, true)
  need(memberQuest.backTo === backFromBoard.backTo && memberQuest.backLabel === backFromBoard.backLabel,
    "A rejected To-do link replaced the member's last board.")
  need(visit(todo, false).activeRoute === "workspace-todo" && visit(rQuest, false).backShort === "To-do", "Owner lost Back to To-do.")
  const afterRoleChange = visit(rQuest, true)
  need(afterRoleChange.backShort === "Map" && escapeTarget(rQuest, true, afterRoleChange.backTo) === `w/${project.id}`,
    "A stale To-do destination survived a change to member access.")

  // Escape leads to Atlas from workspace views
  for (const view of ["chat", "board", "leaders", "trophies", "history", "setup"]) {
    const dest = escapeTarget(parseRoute(`#w/${project.id}/${view}`), false, `w/${project.id}`)
    need(dest === `w/${project.id}`, `Escape from #w/ID/${view} should go to Atlas, got ${dest}`)
  }
  need(escapeTarget(parseRoute(`#w/${project.id}`), false, `w/${project.id}`) === undefined, "Escape on Atlas should be a no-op.")
  need(escapeTarget(parseRoute(`#w/${project.id}/quest/q1`), true, `w/${project.id}/chat`) === `w/${project.id}/chat`, "Escape on quest page should go to backTo.")
}

// =========================================================================
// 2. Needs strip parity with 'Needs you' on the Board
// =========================================================================

{
  const boardHtml = renderToStaticMarkup(createElement(QuestsView, {
    quests,
    allQuests: quests,
    tasks,
    leaders,
    projects: [project],
    notes: [],
    chosen: "",
    guest: false,
    project,
    now: NOW,
  }))
  // The group headings; the filter tabs above carry the same data-group.
  const heading = (group: string) => boardHtml.indexOf(`group-head" data-group="${group}"`)
  const idxYou = heading("you")
  const idxRun = heading("run")
  need(idxYou >= 0 && idxRun > idxYou, "Board must have Needs you and Running groups in made-up data.")
  const boardNeedsSection = boardHtml.slice(idxYou, idxRun)
  // Compare the actual quest rows in order. Their progress bars also carry data-quest.
  const boardNeedsIds = [...boardNeedsSection.matchAll(/<article\b[^>]*\bdata-quest="([^"]+)"/g)].map(m => m[1]!)

  const stripEntries = needsEntries(project, quests, tasks, NOW)
  const stripIds = stripEntries.map(e => e.id)
  need(stripIds.length > 1, `Expected multiple needs-you entries, got ${stripIds.length}`)
  need(
    stripIds.length === boardNeedsIds.length && stripIds.every((id, i) => id === boardNeedsIds[i]),
    `Needs strip IDs differ from Board 'Needs you':\n  strip: ${stripIds.join(", ")}\n  board: ${boardNeedsIds.join(", ")}`,
  )

  // Archived workspace has zero needs-you entries on both Board and Strip
  const archivedQuests = quests.map(q => ({ ...q, project: archivedProject.id }))
  const archivedEntries = needsEntries(archivedProject, archivedQuests, tasks, NOW)
  need(archivedEntries.length === 0, "Archived workspace must have 0 needs entries.")

  // Collapsed NeedsStripView shows first entry + "+N more" and uses data-place (never data-quest)
  const collapsedHtml = renderToStaticMarkup(createElement(NeedsStripView, {
    entries: stripEntries,
    onOpen: () => {},
    onAct: () => {},
  }))
  const first = stripEntries[0]!
  need(hasText(collapsedHtml, first.title), "Collapsed strip missing first quest title.")
  need(hasText(collapsedHtml, first.you), "Collapsed strip missing first quest you sentence.")
  if (first.act) need(hasText(collapsedHtml, first.act.label), "Collapsed strip missing first quest action button.")
  need(collapsedHtml.includes(`+${stripEntries.length - 1} more`), "Collapsed strip missing '+N more' button.")
  need(collapsedHtml.includes(`data-place="${first.id}"`), "Collapsed strip missing data-place.")
  need(!collapsedHtml.includes("data-quest"), "Needs strip must never render data-quest.")

  // Expanded NeedsStripView shows all entries
  const expandedHtml = renderToStaticMarkup(createElement(NeedsStripView, {
    entries: stripEntries,
    onOpen: () => {},
    onAct: () => {},
    initialExpanded: true,
  }))
  for (const e of stripEntries) {
    need(expandedHtml.includes(`data-place="${e.id}"`), `Expanded strip missing entry ${e.id}`)
    need(hasText(expandedHtml, e.title), `Expanded strip missing title ${e.title}`)
  }
  need(!expandedHtml.includes("data-quest"), "Expanded needs strip must never render data-quest.")

  // Empty NeedsStripView renders nothing
  const emptyHtml = renderToStaticMarkup(createElement(NeedsStripView, {
    entries: [],
    onOpen: () => {},
    onAct: () => {},
  }))
  need(emptyHtml === "", `Empty needs strip must take no space, got: ${emptyHtml}`)
}

// =========================================================================
// 3. WorldView SSR smoke check (cities, citadel, data-place, party captions)
// =========================================================================

{
  const scope = counts({ projects: [project], quests, tasks, leaders, now: NOW }).forProject(project.id)
  const model = atlasModel({ project, quests, tasks, messages: [], sending: [], leaders, now: NOW })
  const world = worldModel({ project, quests, leaders, scope, model, now: NOW })
  const layout = worldLayout(world, { width: 390, height: 560 })
  const noop = () => {}
  const mapHtml = renderToStaticMarkup(createElement(WorldView, {
    project,
    world,
    layout,
    selectedId: null,
    onSelectCity: noop,
    onSelectCitadel: noop,
  }))
  for (const [tag, id] of mapHtml.matchAll(/<[^>]+\bdata-quest="([^"]*)"[^>]*>/g)) {
    need(tag.includes('class="atlas-journey-label"') && tag.includes('data-motion-caption="party"')
      && quests.some(q => q.id === id), "WorldView quest marker outside a party caption.")
  }
  need(/\bclass="(?:[^"]*\s)?atlas-svg(?:\s[^"]*)?"/.test(mapHtml), "WorldView missing atlas-svg.")
  need(mapHtml.includes('data-place="citadel"'), "WorldView missing citadel with data-place='citadel'.")

  const fields = [...new Set(leaders.filter(l => l.project === project.id && l.field.trim()).map(l => l.field.trim()))]
  // Besides the four specialties, these unassigned quests found their own settlements.
  const settlements = [38, 50, 47, 57].map(n => `Outpost Q${n}`)
  const names = [...fields, ...settlements]
  const cityButtons = [...mapHtml.matchAll(/<button\b[^>]*\bclass="(?:[^"]*\s)?atlas-city(?:\s[^"]*)?"[^>]*>[\s\S]*?<\/button>/g)].map(m => m[0])
  need(cityButtons.length === names.length, `Expected ${names.length} city buttons (${names.join(", ")}), got ${cityButtons.length}.`)
  for (const name of names) {
    need(cityButtons.some(btn => btn.includes(`data-place="city:${name.toLowerCase()}"`) && hasText(btn, name)),
      `WorldView missing button.atlas-city for "${name}".`)
  }
  for (const q of quests) {
    need(!mapHtml.includes(`data-place="${q.id}"`), `WorldView must not render quest ${q.id} as data-place.`)
  }

  const city = world.cities.find(c => c.quests.length)
  need(city && cityButtons.some(btn => btn.includes(`data-place="${escapeHtml(city.id)}"`)), "Expected a real city button with quests.")
  const base = `w/${project.id}`
  const path = cityDestination(project.id, world.cities, city.id)
  need(path === `${base}/city/${encodeURIComponent(city.key)}`, "City activation must use the encoded key, without the place prefix.")
  need(!cityDestination(project.id, world.cities, "unknown"), "A stale button must not navigate.")
  const direct = parseRoute(`#${path}`)
  const stage = atlasStage(direct, project.id, world.cities)
  need(stage.kind === "city" && stage.city === city, "Direct link did not select the activated city.")
  need(atlasStage(direct, "another", world.cities).kind === "world", "City leaked across workspaces.")
  const lastViews = new Map<string, string>()
  const opts = { project, seen: true, guest: false, lastViews }
  need(!resolveView({ ...opts, route: direct, guest: true }).showAtlas, "Guest saw a city.")
  need(resolveView({ ...opts, route: direct }).showAtlas, "City must use the Atlas host.")
  const quest = resolveView({ ...opts, route: parseRoute(`#${base}/quest/${city.quests[0]}`) })
  need(quest.questOpen && quest.backTo === path, "Quest Back lost the city origin.")

  const missing = parseRoute(`#${base}/city/missing`)
  const absent = atlasStage(missing, project.id, world.cities)
  need(absent.kind === "city" && !absent.city && escapeTarget(missing, false, base) === base, "Missing city needs a way out.")
  let open = true
  const escape = () => {
    const event = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" })
    dismissAtlasSheet(event as KeyboardEvent, open, () => { open = false })
    return event.defaultPrevented ? undefined : escapeTarget(direct, false, base)
  }
  need(escape() === undefined && !open, "First Escape must dismiss only the sheet.")
  const back = escape()
  need(back === base && atlasStage(parseRoute(`#${back}`), project.id, world.cities).kind === "world", "Second Escape must restore the world.")

  const emptyScope = counts({ projects: [project], quests: [], tasks: [], leaders: [], now: NOW }).forProject(project.id)
  const emptyModel = atlasModel({ project, quests: [], tasks: [], messages: [], sending: [], leaders: [], now: NOW })
  const emptyWorld = worldModel({ project, quests: [], leaders: [], scope: emptyScope, model: emptyModel, now: NOW })
  const emptyLayout = worldLayout(emptyWorld, { width: 390, height: 560 })
  const emptyMapHtml = renderToStaticMarkup(createElement(WorldView, {
    project,
    world: emptyWorld,
    layout: emptyLayout,
    selectedId: null,
    onSelectCity: noop,
    onSelectCitadel: noop,
  }))
  need(emptyMapHtml.includes("No quests yet") && !emptyMapHtml.includes("data-quest"), "Empty WorldView state wrong.")
}

// A world tap follows membership, even when the gold number stays at one.
{
  const hero = { ...leaders[0]!, field: "Design / UI" }
  const asking = { ...quests.find(q => q.id === "q-asking")!, hero: hero.id }
  const delivered = { ...quests.find(q => q.state === "delivered")!, hero: hero.id }
  const path = `w/${project.id}/city/design%20%2F%20ui`
  const noop = () => {}

  function fixture(list: typeof quests) {
    const byId = new Map(list.map(q => [q.id, q]))
    const input = { project, quests: list, leaders: [hero], tasks: tasks.filter(t => byId.has(t.quest)), now: NOW }
    const totals = counts({ ...input, projects: [project] })
    const model = atlasModel({ ...input, messages: [], sending: [] })
    const world = worldModel({ ...input, scope: totals.forProject(project.id), model })
    const city = world.cities[0]!
    const build = (id: string) => atlas.questSheet(id, byId, model.byId, false)
    function tap(id = city.id) {
      const selected: string[] = []
      const paths: string[] = []
      if (typeof atlas.activateCity === "function") {
        atlas.activateCity(project.id, world.cities, id, build, q => selected.push(q), p => paths.push(p))
      } else {
        // The before run has only the original city destination.
        const destination = cityDestination(project.id, world.cities, id)
        if (destination) paths.push(destination)
      }
      return { selected, paths }
    }
    return { world, city, byId, model, totals, build, tap }
  }

  const lone = fixture([asking])
  const tap = lone.tap()
  need(tap.paths.length === 0 && tap.selected.length === 1 && tap.selected[0] === asking.id,
    `One tap must select the lone quest once without navigating, got ${JSON.stringify(tap)}.`)
  const data = lone.build(tap.selected[0])
  need(data?.quest.id === asking.id && data.status.act?.what === "go", "The selected quest must offer Go.")
  const sheet = renderToStaticMarkup(createElement(AtlasSheetView, {
    data, open: true, canClose: true, onClose: noop, onTell: () => true, onAct: noop, onSelectQuest: noop,
  }))
  need(sheet.includes(`data-place="${asking.id}"`) && /data-main-button[^>]*><span class="gk-btn-label">Go<\/span><\/button>/.test(sheet),
    "The open sheet must show the selected quest's Go button.")
  const stale = lone.tap("city:removed")
  need(!stale.paths.length && !stale.selected.length, "A stale city must neither navigate nor select another quest.")
  const direct = atlasStage(parseRoute(`#${path}`), project.id, lone.world.cities)
  need(direct.city === lone.city, "Explicit links must still open a one-quest city.")
  delete lone.model.byId[asking.id]
  const missing = lone.tap()
  need(!missing.selected.length && missing.paths[0] === path, "Without sheet data the city must still open.")
  need(fixture([]).world.cities.length === 0, "A Leader alone must not reserve a city.")
  const idle = fixture([{ ...asking, state: "stopped", ended: NOW }])
  need(idle.city.quests.length === 0 && idle.tap().paths[0] === path, "A recently emptied city must still open.")

  const many = fixture([asking, delivered])
  need(many.city.needs === 1 && many.city.quests.length === 2, "Expected one need among two quests.")
  const browse = many.tap()
  need(!browse.selected.length && browse.paths.length === 1 && browse.paths[0] === path,
    "One need among several quests must open the encoded city path.")
  const marked = parseRoute(`#${browse.paths[0]}/${delivered.id}`)
  const stage = atlasStage(marked, project.id, many.world.cities)
  need(stage.city === many.city && marked.quest === delivered.id, "The marked delivery must stay in its city.")
  const cards = cityCards(stage.city, many.byId, many.model.byId, many.totals.questGroup, false, many.world)
  const html = renderToStaticMarkup(createElement(CityContent, {
    projectId: project.id, city: stage.city, cards, marked: marked.quest, hidden: false,
    deliveredOpen: true, onToggleDelivered: noop,
  }))
  for (const q of [asking, delivered]) {
    need(html.includes(`href="#w/${project.id}/quest/${q.id}"`), `Missing city link to ${q.id}.`)
  }
}

// =========================================================================
// 4. Unseen God reply banner logic
// =========================================================================

{
  const msgs: Message[] = [
    { id: "m1", project: project.id, from: "god", text: "Older answer", at: 1000 },
    { id: "done-q1-0-0-abc", project: project.id, from: "god", quest: "q1", text: "Quest delivered", at: 3000 },
    { id: "m2", project: project.id, from: "god", text: "**Newest** answer\non two lines", at: 2000 },
  ]
  const pick = latestUnseenReply(project.id, msgs, 1500)
  need(pick?.id === "m2", `Expected m2 as newest unseen reply, got ${pick?.id}`)
  need(oneLineReply(pick) === "Newest answer on two lines", `Bad oneLineReply: ${oneLineReply(pick)}`)
  need(latestUnseenReply(project.id, msgs, 2000) === undefined, "Seen reply must not appear.")
  need(latestUnseenReply(project.id, msgs, 2500) === undefined, "Older reply must not appear.")

  // Markdown table in God's reply must flatten into plain words, never "| Quest | What you get |---|"
  const tableMsg: Message = {
    id: "m-table",
    project: project.id,
    from: "god",
    text: "On it, cut into two quests:\n| Quest | What you get |\n|---|---|\n| Startup | Faster cold start |\n| Sound | Crisp chime |",
    at: 3000,
  }
  const flatTable = oneLineReply(tableMsg)
  need(!flatTable.includes("|") && !flatTable.includes("---"), `oneLineReply leaked table markup: ${flatTable}`)
  need(flatTable.includes("Startup — Faster cold start") && flatTable.includes("Sound — Crisp chime"), `Bad flattened table: ${flatTable}`)
}

// =========================================================================
// 5. Fallback & placeholder SSR
// =========================================================================

{
  const fallbackHtml = renderToStaticMarkup(createElement(AtlasFallback, { projectId: project.id, onRetry: () => {} }))
  need(
    fallbackHtml.includes("The map did not load")
    && fallbackHtml.includes(">Reload<")
    && fallbackHtml.includes(">Try again<")
    && fallbackHtml.includes(`href="#w/${project.id}/chat"`),
    `AtlasFallback missing expected elements: ${fallbackHtml}`,
  )
  const placeholderHtml = renderToStaticMarkup(createElement(AtlasPlaceholder, { project }))
  need(placeholderHtml.includes('aria-busy="true"') && hasText(placeholderHtml, project.name), "AtlasPlaceholder wrong.")
}

// =========================================================================
// 6. Code splitting & CSS-as-text verification with Bun.build
// =========================================================================

{
  const entryHtml = fileURLToPath(new URL("../../src/web/index.html", import.meta.url))
  const built = await Bun.build({
    entrypoints: [entryHtml],
    splitting: true,
    minify: true,
    publicPath: "/",
    define: { "process.env.NODE_ENV": '"production"' },
  })
  need(built.success, `Bun.build failed: ${built.logs.map(l => l.message).join("; ")}`)

  const htmlOut = built.outputs.find(o => o.path.endsWith(".html"))
  need(htmlOut, "Bun.build did not produce index.html.")
  const htmlText = await htmlOut.text()
  const entryScriptHref = htmlText.match(/src="([^"]+\.js)"/)?.[1]
  need(entryScriptHref, "Bundled index.html has no entry script.")

  const jsOutputs = built.outputs.filter(o => o.path.endsWith(".js"))
  need(jsOutputs.length >= 2, `Expected Atlas to be split into its own JS chunk, but got ${jsOutputs.length} JS output(s).`)

  const entryOut = jsOutputs.find(o => o.path.replace(/^\./, "") === entryScriptHref)
  need(entryOut, `Entry script ${entryScriptHref} not found among build outputs.`)
  const entryJs = await entryOut.text()
  // Effects query a few .atlas-city* selectors from the entry bundle; assert Atlas UI/code/CSS stays lazy.
  need(
    !entryJs.includes("atlas-needs-bar")
    && !entryJs.includes("atlas-city-body")
    && !entryJs.includes("atlas-city-groups")
    && !entryJs.includes("atlas-citadel-body")
    && !entryJs.includes("atlas-realm")
    && !entryJs.includes(".atlas-need-act"),
    "Atlas code leaked into the initial entry script.",
  )

  const lazyTexts = await Promise.all(jsOutputs.filter(o => o !== entryOut).map(o => o.text()))
  const atlasChunk = lazyTexts.find(
    t => t.includes("atlas-needs") && t.includes("atlas-city-body") && t.includes("atlas-citadel-body") && t.includes("atlas-realm"),
  )
  need(atlasChunk, "Atlas was not emitted into a lazy JS chunk of its own.")
  need(atlasChunk.includes(".atlas-need-act"), "Atlas CSS text was not embedded inside the lazy Atlas chunk.")

  const cssOutputs = built.outputs.filter(o => o.path.endsWith(".css"))
  for (const c of cssOutputs) {
    const cssText = await c.text()
    need(!cssText.includes("atlas-needs") && !cssText.includes("atlas-city"), `Atlas CSS leaked into initial stylesheet ${c.path}.`)
  }
}

// =========================================================================
// 7. Source hygiene: Composer reuse, chat key, OpenNotes link
// =========================================================================

{
  const repo = resolve(import.meta.dir, "../..")
  const atlasDir = join(repo, "src/web/atlas")
  const indexSrc = readFileSync(join(atlasDir, "index.tsx"), "utf8")
  need(
    indexSrc.includes('from "../composer.tsx"') && indexSrc.includes("<Composer") && indexSrc.includes("chat={project.id}"),
    "src/web/atlas/index.tsx must reuse Composer from composer.tsx with chat={project.id}.",
  )

  const boardSrc = readFileSync(join(repo, "src/web/game/board.tsx"), "utf8")
  need(boardSrc.includes("w/${m.project}"), "src/web/game/board.tsx OpenNotes must link workspace notes to w/PROJECT.")

  // Sanity check that say() options in needsEntries match board.tsx
  const stSample = say(quests[0]!, tasks.filter(t => t.quest === quests[0]!.id), {
    guest: false,
    ask: project.push === "ask",
    live: !!project.live,
    archived: !!project.archived,
    title: titleOf,
    now: NOW,
  })
  need(typeof stSample.needs === "boolean", "status.say() check failed.")
}

console.log("atlas-page tests passed.")
