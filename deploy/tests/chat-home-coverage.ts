import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { within } from "../../src/address.ts"
import { canSee, parseRoute, resolveRouteName, routeByName } from "../../src/web/routes.ts"

const source = (file: string) => readFileSync(new URL("../" + file, import.meta.url), "utf8")
const home = parseRoute("#w/harbor")
assert.equal(routeByName[home.name].view, "chat", "Opening a workspace must enter God chat")
const { bookmarks, frames, retiredCode, retiredResource, scenes } = await import("./chat-home-page.ts")
for (const path of bookmarks) {
  const to = within(path, [{ id: "harbor", name: "Harbor" }], []).to
  const route = parseRoute("#" + to)
  assert.ok(route.matched && route.id === "harbor", path)
  assert.equal(routeByName[route.name].view, "chat", path)
  assert.equal(resolveRouteName(route, true, { project: true }), "home", path)
  assert.equal(resolveRouteName(route, false, { project: false }), "home", path)
}
for (const [path, name] of [["chat/m1", "workspace-chat"], ["board", "workspace-board"], ["todo", "workspace-todo"],
  ["quest/q1/proof", "workspace-quest"]] as const) assert.equal(parseRoute("#w/harbor/" + path).name, name)
assert.ok(canSee("inbox", false, true, true) && !canSee("inbox", false, true))
assert.ok(!canSee("workspace-todo", false, true, true) && !canSee("workspace-todo", true))
assert.deepEqual(frames.map(([w]) => w), [360, 390, 1440])
const browser = source("tests/chat-home-page.ts")
for (const scene of scenes) assert.ok(browser.includes(`shot("${scene}")`), scene)
for (const file of ["phone.ts", "fake-live.ts", "effect-transition-proof.ts", "question-shots.ts", "counts-shots.ts", ...[
  "message-progress-page", "workspace-priorities-page", "answer-stability", "context-menu", "dictation-place", "outage-page", "sound-gods", "quest-joined", "question-drafts", "ui-fresh",
].map(name => "tests/" + name + ".ts")]) {
  assert.doesNotMatch(source(file), /[.]atlas[- "'\)]|wd-place|workspace-atlas|web\/atlas\//, file)
}
for (const name of ["party", "companions", "weather", "realm"]) {
  const ext = ["party", "companions"].includes(name) ? "png" : "webp"
  assert.ok(retiredResource(`/${name}-v1.${ext}?old`), name)
}
for (const name of ["atlas", "map"]) assert.ok(retiredResource(`/${name}-123.js`))
for (const url of ["/harbor/city/old", "/harbor/citadel", "/chunk-123.js", "/logo.png"]) assert.ok(!retiredResource(url), url)
assert.ok(retiredCode.test('className:"atlas-world"'))
console.log("Workspace home, legacy addresses, access, captures and browser fixtures checked.")
