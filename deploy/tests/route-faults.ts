/** Addresses that open nothing here, and where Escape leads, without a browser. `route-faults-page.ts` tries them in Chrome. */
import assert from "node:assert/strict"
import type { Project } from "../../src/types.ts"
import { parseRoute } from "../../src/web/routes.ts"
import { chooseWorkspace, escapeTarget, resolveView } from "../../src/web/workspace-view.ts"

const harbor = { id: "harbor", name: "Harbor", was: ["old-room"] } as Project
const projects = [harbor]
const lastViews = new Map<string, string>()
type Who = { guest?: boolean; member?: boolean; scopedInbox?: boolean; seen?: boolean; moving?: boolean }
function open(path: string, { guest = false, member = false, scopedInbox = false, seen = true, moving = false }: Who = {}) {
  const route = parseRoute(path)
  return resolveView({ route, seen, guest, member, scopedInbox, moving, project: chooseWorkspace(projects, guest, route, "w/harbor"), lastViews, world: false })
}
const member = { member: true }

// Nothing in the table: no chat, no board and no remembered visit behind it.
lastViews.set("w/harbor", "board")
for (const path of ["totally-unknown", "w", "w/harbor/bogus", "w/harbor/quests/bogus", "w/harbor/quest", "w/harbor/setup/a/b/c", "servers/extra", "settings/a/b/c", "r/never", "%ZZ"]) {
  const view = open(path)
  assert.equal(view.gone, true, `${path} must say that it is not here`)
  assert.equal(view.page, "missing", path)
  assert.equal(view.view, "page", path)
  assert.equal(view.showBoard, false, path)
  assert.equal(escapeTarget(parseRoute(path), false, ""), "", `${path}: Escape leads home`)
}
assert.equal(lastViews.get("w/harbor"), "board", "a broken address must not count as a visit to the chat")

// What only the owner opens looks to a member exactly like what never was, including Escape.
const never = open("totally-unknown", member)
for (const path of ["skills", "schedules", "folder", "folder/god%2FINSTRUCTIONS.md", "menu/agents", "inbox", "inbox/ask", "w/harbor/todo", "w/harbor/quest/q/agent/t", "w/harbor/god/12"]) {
  const view = open(path, member)
  assert.deepEqual([view.gone, view.page, view.view, view.showBoard], [never.gone, never.page, never.view, never.showBoard], path)
  assert.equal(escapeTarget(parseRoute(path), false, "", view.gone), "", `${path}: Escape from denied page leads home`)
  assert.equal(open(path).gone, false, `${path} still opens for the owner`)
}

// A missing or hidden workspace uses the missing page layout and exits cleanly on Escape.
for (const path of ["w/never-was", "w/never-was/board", "w/never-was/quests", "w/never-was/setup/people", "w/cinder/chat", "w/cinder/todo"]) {
  for (const who of [{}, member]) {
    const view = open(path, who)
    assert.equal(view.page, "missing", `${path} uses missing page layout`)
    assert.equal(view.view, "page", `${path} uses page view`)
    assert.equal(view.showBoard, false, `${path} hides the board`)
    assert.equal(escapeTarget(parseRoute(path), false, "", true), "", `${path}: Escape leaves missing workspace`)
  }
}

// What still opens: notifications, roles, old addresses and the first moments before anything is known.
for (const path of ["", "?share=1", "menu", "servers", "quota", "settings", "settings/you", "settings/effects", "w/harbor", "w/harbor/", "w/harbor/chat/m1", "w/harbor/board", "w/harbor/quests",
  "w/harbor/quest/q", "w/harbor/quest/q/changes/a/b.ts", "w/harbor/history/notes", "w/harbor/tavern/n", "w/harbor/map", "w/harbor/city/a/q", "w/harbor/setup/people/add"]) {
  assert.equal(open(path).gone, false, `owner ${path}`)
  assert.equal(open(path, member).gone, false, `member ${path}`)
}
assert.equal(open("inbox/ask", { member: true, scopedInbox: true }).gone, false, "a project Owner opens an Inbox notification")
for (const path of ["totally-unknown", "inbox/ask", "w/harbor/todo"]) assert.equal(open(path, { member: true, seen: false }).gone, false, `${path} waits for the first snapshot`)
assert.equal(open("r/old-room", { moving: true }).gone, false, "an old room is on its way to its God")
for (const path of ["totally-unknown", "skills", "w/harbor/chat"]) assert.equal(open(path, { guest: true }).gone, false, "a guest keeps the one page that says what to do")

// Escape in the folder: a file to its list, the page itself to Settings when that opened it.
const { settingsPage } = await import("../../src/web/workspace-view.ts")
for (const [path, page] of [["folder", "folder"], ["folder/local", "folder"], ["folder/local%2Fharbor", "folder"], ["folder/god%2FINSTRUCTIONS.md", undefined],
  ["skills", "skills"], ["schedules", "schedules"], ["servers", undefined], ["settings/folder", undefined]] as const) {
  assert.equal(settingsPage(parseRoute(path)), page, path)
}
assert.equal(escapeTarget(parseRoute("folder/god%2FINSTRUCTIONS.md"), false, ""), "folder")
assert.equal(escapeTarget(parseRoute("folder"), false, ""), "")
console.log("Addresses that open nothing, access, old links and folder Escape passed")
