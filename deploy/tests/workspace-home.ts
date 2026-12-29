/** Workspace home, readable addresses, old bookmarks, visibility and return paths, without a browser. */
import assert from "node:assert/strict"
import { inner, spoken, within, words } from "../../src/address.ts"
import type { Message, Project } from "../../src/types.ts"
import { godAt, readDevice } from "../../src/web/device.ts"
import { canSee, parseRoute, routeByName } from "../../src/web/routes.ts"

// Assert the previous behavior first so the regression fails before loading new modules.
assert.equal(parseRoute("#w/p").view, "chat", "bare workspace must open God chat")
assert.equal(parseRoute("w/p").name, "workspace-home")
assert.equal(routeByName["workspace-home"].view, "chat")
const { chooseWorkspace, escapeTarget, resolveView, showsChat } = await import("../../src/web/workspace-view.ts")
const { latestUnseenReply } = await import("../../src/web/chat-seen.ts")

const p = { id: "a/b", name: "Harbor", names: ["port"] } as Project
const other = { id: "b", name: "Anchor" } as Project
const projects = [other, p]
const quests = [{ id: "q/?#", project: p.id, n: 1 }, { id: "other", project: other.id, n: 1 }]
const base = "w/a%2Fb", chat = base + "/chat", quest = base + "/quest/q%2F%3F%23"
const key = encodeURIComponent("UX / café?#")
const lastViews = new Map<string, string>()
function open(path: string, guest = false, member = false, world = false) {
  const route = parseRoute(path)
  const project = chooseWorkspace(projects, guest, route, "w/a/b")
  return resolveView({ route, seen: true, guest, member, project, lastViews, world })
}

for (const old of ["map", "chat", "unknown"]) {
  assert.deepEqual(readDevice(JSON.stringify({ enter: "line", start: old, read: "large" })), { enter: "line", read: "large" })
}
assert.equal(godAt(p.id), chat)
assert.equal(chooseWorkspace(projects, false, parseRoute("menu"), "w/a/b"), p)
assert.equal(chooseWorkspace(projects, false, parseRoute(""), "w/gone"), other)
assert.equal(chooseWorkspace([{ ...p, archived: 1 }, other], false, parseRoute(""), "w/a/b"), other)
assert.equal(chooseWorkspace(projects, false, parseRoute("w/gone"), "w/b"), undefined)
assert.equal(chooseWorkspace(projects, true, parseRoute(chat), "w/b"), undefined)
assert.equal(open("", false, false, true).page, "world")
assert.equal(open("").view, "chat")
assert.equal(open("").showBoard, true)
assert.equal(open("menu").showBoard, false)
assert.equal(open(base, false, true).activeRoute, "workspace-home")
assert.equal(open(chat, true).activeRoute, "home")
assert.equal(open(quest, true).questOpen, false)
assert.equal(open("w/gone/quest/other", false, true).questOpen, false)
assert.equal(open(base + "/todo", false, true).activeRoute, "home")
assert.equal(canSee("workspace-agent", false, true), false)
assert.equal(open(base + "/setup/people", false, true).page, "setup")

for (const prefix of ["/harbor", "/port", "/" + base, "#" + base, "/#" + base]) {
  for (const suffix of ["", "/", "/chat", "/atlas", "/map", "/citadel", "/city", "/city/" + key, "/city/%ZZ/missing", "/city/x/other"]) {
    const address = prefix + suffix
    assert.equal(within(address, projects, quests).to, chat, address)
    assert.equal(spoken(address, projects, quests), "/harbor/chat", address)
  }
  const bookmark = prefix + "/city/" + key + "/q%2F%3F%23"
  assert.equal(within(bookmark, projects, quests).to, quest)
  assert.equal(spoken(bookmark, projects, quests), "/harbor/1")
  assert.equal(open(within(bookmark, projects, quests).to, false, true).questOpen, true)
  assert.equal(spoken(bookmark, [other], quests), bookmark)
  for (const suffix of ["/quests", "/quests/"]) {
    const alias = prefix + suffix
    assert.equal(within(alias, projects, quests).to, base + "/board", alias)
    assert.equal(spoken(alias, projects, quests), "/harbor/board", alias)
    assert.equal(open(within(alias, projects, quests).to, false, true).activeRoute, "workspace-board", alias)
  }
  assert.equal(parseRoute(within(prefix + "/quests/bogus", projects, quests).to).matched, false, prefix + "/quests/bogus stays unmatched")
}
assert.equal(inner("/harbor-2/city/x/q%2F%3F%23", projects, quests).found, false)
assert.equal(inner("/harbor-2/1", projects, quests).found, false)
assert.equal(inner("/harbor-2/quest/q%2F%3F%23", projects, quests).found, false)
assert.equal(inner("/anchor/1", projects, quests).to, "w/b/quest/other")
assert.equal(inner("/harbor/1", projects, quests).to, quest)
assert.equal(parseRoute(chat + "/m%2F1").quest, "m/1")
assert.equal(parseRoute(quest + "/proof").target, "proof")
assert.equal(open(quest + "/agent/th").agentOpen, true)
assert.equal(open(base + "/god/123").godOpen, true)
assert.equal(showsChat("chat", false, false), true)
assert.equal(showsChat("chat", true, true), false)
assert.equal(showsChat("board", false, false), false)
assert.equal(showsChat("board", false, true), true)
for (const view of ["page", "menu", "quest"] as const) assert.equal(showsChat(view, false, true), false)
const reply = { project: p.id, id: "m", from: "god", at: 10, text: "Done" } as Message
assert.equal(latestUnseenReply(p.id, [reply, { ...reply, at: 12, questChat: "q" }, { ...reply, at: 13, project: other.id }], 9), reply)
assert.equal(latestUnseenReply(p.id, [reply], 10), undefined)

// Browser Back and Forward revisit canonical entries, including a focused chat.
const history = ["/harbor/chat/m%2F1", "#" + base + "/city/" + key + "/q%2F%3F%23", "/anchor/map"]
  .map(address => spoken(address, projects, quests))
assert.deepEqual(history, ["/harbor/chat/m%2F1", "/harbor/1", "/anchor/chat"])
for (const index of [2, 1, 0, 1, 2]) {
  const url = history[index]!
  assert.equal(spoken(url, projects, quests), url)
  assert.equal(within(url, projects, quests).to, [chat + "/m%2F1", quest, "w/b/chat"][index])
}

for (const tab of ["chat", "board", "leaders", "trophies", "todo", "history"]) {
  const origin = base + "/" + tab
  const url = words(origin, projects, quests)!
  assert.equal(inner(url, projects, quests).to, origin)
  open(origin)
  open("w/b/board")
  const detail = open(quest)
  assert.equal(detail.backTo, origin)
  assert.equal(escapeTarget(parseRoute(quest), true, detail.backTo), origin)
  assert.equal(escapeTarget(parseRoute(origin), false, ""), tab === "chat" ? undefined : chat)
}
open(base + "/todo")
assert.equal(open(quest, false, true).backTo, chat)
assert.equal(escapeTarget(parseRoute(base + "/setup/models"), false, ""), base + "/setup")
assert.equal(escapeTarget(parseRoute(chat + "/message"), false, ""), chat)
console.log("Workspace chat, scoped bookmarks, access, visibility, Back and Escape passed")
