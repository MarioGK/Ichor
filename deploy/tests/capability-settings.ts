import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { parseRoute } from "../../src/web/routes.ts"
import { addressOf as browserAddress, may, seesTab, type Seen } from "../../src/web/settings/tab.ts"
import { tabs } from "../../src/web/settings/tabs.ts"

// Exercise the existing browser entry point before loading modules introduced with the registry.
const link = browserAddress("god", "a/b", "models", "fallback")
assert.equal(parseRoute("#" + link).id, "a/b", "A Settings link must preserve the whole workspace ID")

const { generatedSettings, metadata } = await import("../capability-settings.ts")
const { serverSettings } = await import("../../src/server-settings.ts")
const { settings, settingSource } = await import("../../src/capabilities/settings.generated.ts")
const { addressOf, seesSetting } = await import("../../src/setting-metadata.ts")
assert.equal(addressOf, browserAddress)

const file = new URL("../../src/capabilities/settings.generated.ts", import.meta.url)
assert.equal(readFileSync(file, "utf8"), generatedSettings(), "Run bun deploy/capability-settings.ts --write")
assert.equal(settings.length, tabs.reduce((n, t) => n + 1 + Object.keys(t.items).length, 0))
assert.throws(() => metadata([...tabs, tabs[0]!]), /Duplicate Settings tab/)
assert.throws(() => metadata([{ ...tabs[0]!, shows: () => true }]), /Unhandled shows predicate/)
assert.throws(() => settingSource("god", "models", "missing"), /Unknown setting/)

for (const tab of tabs) {
  for (const item of [undefined, ...Object.values(tab.items)]) {
    const row = settingSource(tab.place, tab.id, item?.id)
    assert.equal(row.tabName, tab.name)
    assert.equal(row.tabWho, tab.who)
    assert.equal(row.scope, tab.scope)
    assert.equal(row.name, (item ?? tab).name)
    assert.equal(row.what, (item ?? tab).what)
    assert.equal(row.words, item?.words)
    assert.equal(row.help, item?.help)
    assert.equal(row.who, item?.who ?? tab.who)
    for (const key of ["now", "View", "shows", "value"]) assert.ok(!(key in row))
    const link = addressOf(row.place, "x/y #1", row.tab, row.item)
    const route = parseRoute("#" + link)
    assert.ok(route.matched, link)
    if (tab.place === "god") assert.equal(route.id, "x/y #1")
    assert.equal(tab.place === "god" ? route.quest : route.id, tab.id)
    assert.equal(route.target, item?.id)
  }
}

for (const id of ["teach", "servers", "archive"]) {
  const global = settingSource("ichor", id), local = settingSource("god", id)
  assert.equal(addressOf(global.place, "p", global.tab), `settings/${id}`)
  assert.equal(addressOf(local.place, "p", local.tab), `w/p/setup/${id}`)
}
assert.equal(addressOf("god", "a/b", "c d", "é#?%"), "w/a%2Fb/setup/c%20d/%C3%A9%23%3F%25")

assert(!settings.some(s => s.tab === "rent" || s.tab === "about"))
for (const place of ["ichor", "god"] as const) {
  assert.throws(() => settingSource(place, "rent"), /Unknown setting/)
  assert.equal(settingSource(place, "rent", "on").who, "owner")
}
assert.equal(settingSource("ichor", "about", "keys").who, "owner")
for (const role of ["guest", "member", "owner"] as const) for (const projectOwner of [false, true]) {
  for (const speech of [false, true]) for (const archived of [false, true]) {
    const s = { role, p: { projectOwner }, live: { speech, project: archived ? [{}, { archived: 1 }] : [{}] } } as unknown as Seen
    for (const row of serverSettings) {
      const resolved = settingSource(row.place, row.tab, row.item)
      const publicInfo = row.place === "ichor" && row.tab === "about" && (row.item === "version" || row.item === "data")
      assert.equal(seesSetting(resolved, s), publicInfo || role === "owner", JSON.stringify({ row, role, projectOwner }))
    }
    for (const tab of tabs) {
      const visible = seesTab(tab, s)
      assert.equal(seesSetting(settingSource(tab.place, tab.id), s), visible)
      for (const item of Object.values(tab.items)) {
        const row = settingSource(tab.place, tab.id, item.id)
        assert.equal(seesSetting(row, s), visible && may(item.who, role, s.p), JSON.stringify({ row, s }))
      }
    }
    assert.equal(seesSetting(settingSource("ichor", "voice", "words"), s), role === "owner" && speech)
    for (const item of ["back", "deleted"]) assert.equal(seesSetting(settingSource("ichor", "archive", item), s), role === "owner")
    assert.equal(seesSetting(settingSource("god", "routines"), s), role === "owner")
    assert.equal(seesSetting(settingSource("god", "archive"), s), role === "owner")
    assert.equal(seesSetting(settingSource("god", "people", "add"), s), role === "owner" || (role === "member" && projectOwner))
  }
}
console.log(`Settings match ${tabs.length} tabs, ${settings.length - tabs.length} named items and ${serverSettings.length} server-only items across roles, speech and archive states.`)
