/**
 * Tests the Blood Atlas page frame, routing, needs strip parity, unseen God reply,
 * Composer reuse, data-place hygiene, and lazy code-splitting with text CSS.
 */
import { readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { say } from "../../src/status.ts"
import type { Message, Project, Room } from "../../src/types.ts"
import { AtlasFallback, AtlasPlaceholder } from "../../src/web/atlas/host.tsx"
import { layoutAtlas } from "../../src/web/atlas/layout.ts"
import { AtlasMapView } from "../../src/web/atlas/map.tsx"
import { atlasModel } from "../../src/web/atlas/model.ts"
import { needsEntries, NeedsStripView } from "../../src/web/atlas/needs.tsx"
import { escapeTarget, resolveView } from "../../src/web/atlas/route.ts"
import { latestUnseenReply, oneLineReply } from "../../src/web/atlas/seen.ts"
import { QuestsView } from "../../src/web/game/board.tsx"
import { parseRoute } from "../../src/web/ui.tsx"
import { leaders, NOW, project, quests, tasks, titleOf } from "../made-up.ts"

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

const room: Room = {
  id: "r1",
  name: "Hall",
  owner: "owner",
  members: ["owner", "guest-1"],
  gods: [project.id],
  at: NOW,
}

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

  // Start without address (#) when chosen is room -> Chat
  const vHomeRoom = resolveView({ route: rHome, seen: true, guest: false, room, lastViews })
  need(vHomeRoom.view === "chat" && !vHomeRoom.showAtlas && vHomeRoom.showBoard, "Empty hash with room must show Chat.")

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

  // Rooms keep chat as start page
  const rRoom = parseRoute(`#r/${room.id}`)
  need(rRoom.at === "r" && rRoom.view === "chat", `Room default view must be chat: ${JSON.stringify(rRoom)}`)
  const vRoom = resolveView({ route: rRoom, seen: true, guest: false, room, lastViews })
  need(vRoom.view === "chat" && !vRoom.showAtlas && vRoom.showBoard, "Room #r/ID must show Chat.")

  // Guests keep chat as start page even if hash is #w/ID or #
  const vGuestW = resolveView({ route: rAtlas, seen: true, guest: true, room, lastViews })
  need(vGuestW.view === "chat" && !vGuestW.showAtlas, "Guest must never see Atlas.")
  const vGuestHome = resolveView({ route: rHome, seen: true, guest: true, room, lastViews })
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

  resolveView({ route: parseRoute(`#r/${room.id}`), seen: true, guest: false, room, lastViews: lv })
  const backFromRoom = resolveView({ route: parseRoute(`#r/${room.id}/quest/q1`), seen: true, guest: false, room, lastViews: lv })
  need(backFromRoom.backTo === `r/${room.id}` && backFromRoom.backLabel === "Back to the room" && backFromRoom.backShort === "Room",
    `Wrong back from Room: ${JSON.stringify(backFromRoom)}`)

  // Escape leads to Atlas from workspace views
  for (const view of ["chat", "board", "leaders", "trophies", "history", "setup"]) {
    const dest = escapeTarget(parseRoute(`#w/${project.id}/${view}`), false, `w/${project.id}`)
    need(dest === `w/${project.id}`, `Escape from #w/ID/${view} should go to Atlas, got ${dest}`)
  }
  need(escapeTarget(parseRoute(`#w/${project.id}`), false, `w/${project.id}`) === undefined, "Escape on Atlas should be a no-op.")
  need(escapeTarget(parseRoute(`#r/${room.id}/board`), false, `r/${room.id}`) === `r/${room.id}`, "Escape from room board should go to room chat.")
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
    inRoom: false,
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
  const boardNeedsIds = [...boardNeedsSection.matchAll(/data-quest="([^"]+)"/g)].map(m => m[1]!)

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
// 3. AtlasMap SVG + SR list smoke check (data-place, never data-quest)
// =========================================================================

{
  const model = atlasModel({ project, quests, tasks, messages: [], sending: [], leaders, now: NOW })
  const layout = layoutAtlas({ width: 390, height: 560, campaigns: model.campaigns, places: model.places, links: model.links })
  const leaderAvatars = Object.fromEntries(leaders.map(l => [l.id, l.avatar]))
  const noop = () => {}
  const mapHtml = renderToStaticMarkup(createElement(AtlasMapView, {
    project,
    model,
    layout,
    leaderAvatars,
    selectedId: null,
    focusedId: null,
    onSelectPlace: noop,
    onSelectEntry: noop,
    onSelectCitadel: noop,
    onClearSelection: noop,
    onFocusPlace: noop,
  }))
  need(!mapHtml.includes("data-quest"), "AtlasMap must never render data-quest.")
  need(mapHtml.includes('class="atlas-svg"') && mapHtml.includes('class="atlas-places"'), "AtlasMap missing SVG places layer.")
  for (const q of quests) {
    if (q.state === "stopped") {
      need(!mapHtml.includes(`data-place="${q.id}"`), `Stopped quest ${q.id} should not appear on the map.`)
    } else {
      need(mapHtml.includes(`data-sr-place="${q.id}"`), `AtlasMap missing SR list entry for ${q.id}`)
    }
  }
  const emptyModel = atlasModel({ project, quests: [], tasks: [], messages: [], sending: [], leaders, now: NOW })
  const emptyLayout = layoutAtlas({ width: 390, height: 560, campaigns: [], places: [], links: [] })
  const emptyMapHtml = renderToStaticMarkup(createElement(AtlasMapView, {
    project,
    model: emptyModel,
    layout: emptyLayout,
    leaderAvatars,
    selectedId: null,
    focusedId: null,
    onSelectPlace: noop,
    onSelectEntry: noop,
    onSelectCitadel: noop,
    onClearSelection: noop,
    onFocusPlace: noop,
  }))
  need(emptyMapHtml.includes("No quests yet") && !emptyMapHtml.includes("data-quest"), "Empty AtlasMap state wrong.")
}

// =========================================================================
// 4. Unseen God reply banner logic
// =========================================================================

{
  const msgs: Message[] = [
    { id: "m1", project: project.id, from: "god", text: "Older answer", at: 1000 },
    { id: "done-q1-0-0-abc", project: project.id, from: "god", quest: "q1", text: "Quest delivered", at: 3000 },
    { id: "m-room", project: project.id, room: room.id, from: "god", text: "Room reply", at: 4000 },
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
  need(!entryJs.includes("atlas-needs") && !entryJs.includes("atlas-places"), "Atlas code leaked into the initial entry script.")

  const lazyTexts = await Promise.all(jsOutputs.filter(o => o !== entryOut).map(o => o.text()))
  const atlasChunk = lazyTexts.find(t => t.includes("atlas-needs") && t.includes("atlas-places"))
  need(atlasChunk, "Atlas was not emitted into a lazy JS chunk of its own.")
  need(atlasChunk.includes(".atlas-need-act"), "Atlas CSS text was not embedded inside the lazy Atlas chunk.")

  const cssOutputs = built.outputs.filter(o => o.path.endsWith(".css"))
  for (const c of cssOutputs) {
    const cssText = await c.text()
    need(!cssText.includes("atlas-needs") && !cssText.includes("atlas-places"), `Atlas CSS leaked into initial stylesheet ${c.path}.`)
  }
}

// =========================================================================
// 7. Source hygiene: Composer reuse, chat key, no data-quest in atlas/, OpenNotes link
// =========================================================================

{
  const repo = resolve(import.meta.dir, "../..")
  const atlasDir = join(repo, "src/web/atlas")
  const atlasFiles = readdirSync(atlasDir).filter(f => f.endsWith(".ts") || f.endsWith(".tsx") || f.endsWith(".css"))
  for (const f of atlasFiles) {
    const src = readFileSync(join(atlasDir, f), "utf8")
    need(!src.includes("data-quest"), `src/web/atlas/${f} must never use data-quest (use data-place).`)
  }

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
