import assert from "node:assert/strict"
import { inner, words } from "../../src/address.ts"
import { citadelRoute } from "../../src/web/atlas/citadel-route.ts"
import { atlasStage, dismissAtlasSheet } from "../../src/web/atlas/index.tsx"
import { escapeTarget, resolveView } from "../../src/web/atlas/route.ts"
import { citadelPath, cityPath, parseRoute } from "../../src/web/routes.ts"
import { project as fixture } from "../made-up.ts"

const project = { ...fixture, id: "a/b ?#", name: "Red Keep" }
const base = "w/a%2Fb%20%3F%23"
const path = citadelPath(project.id)
assert.equal(path, base + "/citadel")
const route = parseRoute("#" + path)
assert.deepEqual(route, {
  name: "workspace-atlas", at: "w", id: project.id, view: "citadel",
  quest: "", raw: path, matched: true,
})
assert.equal(words(path, [project], []), "/red-keep/citadel")
assert.deepEqual(inner("/red-keep/citadel", [project], []), { to: path, found: true })

const lastViews = new Map<string, string>()
const options = { route, project, seen: true, guest: false, lastViews }
assert.equal(resolveView({ ...options, guest: true }).showAtlas, false)
assert.equal(resolveView({ ...options, project: undefined }).activeRoute, "home")
assert.equal(lastViews.size, 0)
const view = resolveView(options)
assert.equal(view.activeRoute, "workspace-atlas")
assert.equal(view.showAtlas, true)
assert.equal(atlasStage(route, project.id, []).kind, "world")
assert.equal(citadelRoute(route, "other"), null)
const sheet = citadelRoute(route, project.id)
assert.ok(sheet)
assert.deepEqual(sheet.selection, { kind: "citadel" })
assert.equal(sheet.closeTo, base)
assert.equal(escapeTarget(route, false, view.backTo), base)

const event = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" })
let destination = ""
dismissAtlasSheet(event as KeyboardEvent, sheet.selection !== null, () => { destination = sheet.closeTo })
assert.ok(event.defaultPrevented)
assert.equal(destination, base)
const world = parseRoute(destination)
assert.equal(citadelRoute(world, project.id), null)
assert.equal(escapeTarget(world, false, base), undefined)
assert.equal(atlasStage(world, project.id, []).kind, "world")

const city = cityPath(project.id, "Quest page", "q1")
assert.equal(atlasStage(parseRoute(city), project.id, []).kind, "city")
for (const address of [city, path, base, path, city, path]) {
  const visit = parseRoute(address)
  assert.ok(resolveView({ ...options, route: visit }).showAtlas)
  assert.deepEqual(citadelRoute(visit, project.id), address === path ? sheet : null)
}
for (const bad of ["w//citadel", "w/p//citadel", path + "/extra", path + "//q", path + "/a/b"]) {
  assert.equal(parseRoute(bad).matched, false, bad)
  assert.equal(citadelRoute(parseRoute(bad), project.id), null)
}
console.log("Citadel links select the workspace sheet. Close and Escape return to the encoded world.")
