import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import type { Context } from "../../src/capabilities/types.ts"
import { readDevice } from "../../src/web/device.ts"
import { parseRoute } from "../../src/web/routes.ts"

// Before sparse inspection, the page decoder was the only way to read the stored choice.
const preferences = existsSync(new URL("../../src/device-preferences.ts", import.meta.url))
  ? await import("../../src/device-preferences.ts") : undefined
const inspectSaved = preferences?.savedDevice ?? readDevice
assert.notDeepEqual(inspectSaved(null), inspectSaved('{"enter":"send","read":"usual"}'),
  "Inspection must distinguish missing preferences from explicitly saved defaults")
assert.ok(preferences)
const { normalizePrefs, parseSpeed, readEffects, savedDevice, savedEffects, savedPush, savedSpeed } = preferences
const { bindVerifiedPreferences, deviceIntent, entries, exclusions, preferenceScope } = await import("../../src/capabilities/personal.ts")
const { settings } = await import("../../src/capabilities/settings.generated.ts")

for (const raw of [null, "", "{", "null", "[]", "false", '{"enter":"bad","read":7,"sound":"yes","strength":"bad","volume":"80"}']) {
  assert.deepEqual(savedDevice(raw), {})
  assert.deepEqual(savedEffects(raw), {})
  assert.deepEqual(readDevice(raw), { enter: "send", read: "usual" })
  assert.equal(readEffects(raw).volume, 60)
}
assert.equal(readEffects('{"bloom":false}').strength, "none")
assert.equal(readEffects('{"volume":103}').volume, 100)
assert.equal(readEffects('{"volume":-7}').volume, 0)
assert.equal(readEffects('{"volume":20.7}').volume, 21)
assert.deepEqual(savedPush({ from: "24:00", to: "7:00", needs: 1, live: false }), { live: false })
assert.equal(normalizePrefs(undefined, false).live, true)
assert.equal(savedSpeed("3"), undefined)
assert.equal(parseSpeed("3"), 1)

const me = { owner: true, id: "alice", session: "private-session" }
const phone: Context = { me, audience: "private", now: 100, device: "phone-private", snapshot: {
  device: "phone-private", effects: '{"sound":true}', endpoint: "secret-endpoint", user: { id: me.id, inboxPriority: { p: 2 } },
} }
const shared: Context = { ...phone, audience: "shared" }
const laptop: Context = { ...phone, device: "laptop-private" }
const get = (id: string) => {
  const e = entries.find(e => e.id === id)
  assert.ok(e, id)
  return e
}
const setting = (key: string) => get("setting.ichor." + key)
for (const s of settings) {
  if (s.place !== "ichor" || !s.item || !["you", "notifications", "look", "voice", "about"].includes(s.tab)) continue
  const e = setting(s.tab + "." + s.item)
  assert.equal(e.link, "#settings/" + s.tab + "/" + s.item)
  assert.equal(parseRoute(e.link).target, s.item)
}
const sources = [...entries.flatMap(e => e.sources), ...exclusions.map(e => e.source)]
for (const name of ["look", "push.look", "words", "word", "word.add", "word.gone", "god.captionStyle", "inbox.priority"])
  assert.equal(sources.filter(s => s.kind === "order" && s.name === name).length, 1, name)
for (const e of entries) {
  assert.ok(parseRoute(e.link).matched, e.link)
  assert.equal(e.policyEligible, false)
  if (e.scope !== "device") continue
  for (const c of [phone, { ...phone, device: undefined }]) {
    const result = e.adapter.inspect(c)
    assert.ok(result.unknown?.includes(e.link))
    assert.equal(result.current, undefined)
    assert.equal(result.effective, undefined)
  }
}
const enter = setting("you.enter"), sound = setting("look.sound"), volume = setting("look.volume")
assert.equal(preferenceScope(enter), "browser")
assert.equal(preferenceScope(setting("notifications.from")), "device")
assert.equal(preferenceScope(setting("you.account")), "account")
const caption = setting("you.godCaptionStyle")
assert.equal(preferenceScope(caption), "account")
assert.equal(caption.audience, "own")
assert.equal(caption.risk, "protected")
assert.equal(caption.adapter.intent.kind, "protected-ui")
assert.deepEqual(caption.choices.map(c => [c.value, c.label]), [["fold", "Fold into header"], ["flag", "Side flag"]])
assert.deepEqual(caption.sources, [
  { kind: "setting", place: "ichor", tab: "you", item: "godCaptionStyle" },
  { kind: "order", name: "god.captionStyle" },
])
for (const c of [phone, { ...phone, me: { ...me, owner: false } }, shared]) {
  for (const value of ["fold", "flag"]) {
    const proposal = { id: caption.id, value }
    assert.equal(caption.adapter.validate(c, proposal).ok, false)
    assert.equal(caption.adapter.simulate(c, proposal).eligible, false)
    assert.equal(deviceIntent(c, proposal), undefined)
  }
}
const change = { id: enter.id, value: "send" }
const forged = { device: "phone-private", deviceStorage: '{"enter":"line"}' }
bindVerifiedPreferences(phone, forged)
assert.equal(enter.adapter.inspect(phone).current, undefined)
assert.equal(deviceIntent(phone, change), undefined)
bindVerifiedPreferences(phone, {
  deviceStorage: '{"enter":"line","read":"fake"}', effects: '{"strength":"wild","anyway":false,"sound":true,"volume":0}',
  speed: "1.5", subscribed: true, push: { from: "23:05", to: "95:80" }, reducedMotion: true,
})
assert.equal(enter.adapter.inspect(phone).current, "line")
assert.equal(enter.adapter.inspect(laptop).current, undefined)
assert.equal(enter.adapter.inspect({ ...phone }).current, undefined)
assert.equal(enter.adapter.inspect(phone, phone.device).current, undefined)
assert.equal(setting("look.read").adapter.inspect(phone).current, undefined)
assert.equal(sound.adapter.inspect(phone).current, true)
assert.equal(sound.adapter.inspect(phone).effective, false)
assert.equal(setting("look.strength").adapter.inspect(phone).effective, "none")
assert.equal(setting("notifications.from").adapter.inspect(phone).current, "23:05")
assert.equal(setting("notifications.to").adapter.inspect(phone).current, undefined)
assert.equal(get("control.voice.speed").adapter.inspect(phone).current, 1.5)
bindVerifiedPreferences(laptop, { deviceStorage: '{"enter":"send"}', effects: '{"volume":101}' })
assert.equal(enter.adapter.inspect(laptop).current, "send")
assert.equal(volume.adapter.inspect(laptop).current, undefined)
assert.equal(enter.adapter.simulate(phone, change).after.current, "send")
assert.equal(enter.adapter.inspect(phone).current, "line")
assert.deepEqual(deviceIntent(phone, change), { kind: "device", field: "enter", value: "send", requires: "verified-origin-acknowledgement" })
for (const bad of [{ ...change, target: phone.device }, { ...change, device: phone.device }, { ...change, value: { device: "phone" } }])
  assert.equal(deviceIntent(phone, bad), undefined)
for (const value of [null, "1", -1, 101, 3.2, Infinity]) assert.equal(deviceIntent(phone, { id: volume.id, value }), undefined)
const project = { id: "p" } as NonNullable<Context["project"]>
const priority = get("order.inbox.priority")
assert.equal(priority.adapter.inspect({ ...phone, project }).current, 2)
assert.equal(priority.adapter.inspect({ ...shared, project }).current, undefined)
const unranked = priority.adapter.inspect({ ...phone, project, snapshot: { user: { id: me.id, inboxPriority: {} } } })
assert.equal(unranked.current, undefined)
assert.equal(unranked.effective, 0)
assert.equal(priority.adapter.inspect({ ...phone, project, me: { ...me, id: "other" } }).current, undefined)
assert.equal(priority.adapter.inspect({ ...phone, project, me: { ...me, owner: false } }).current, undefined)
bindVerifiedPreferences(shared, { deviceStorage: '{"enter":"line"}' })
for (const e of entries) {
  const preview = e.adapter.simulate(shared, { id: e.id, value: "private-canary" })
  assert.equal(preview.eligible, false)
  assert.ok(preview.before.unknown)
  assert.equal(preview.after.current, undefined)
  assert.doesNotMatch(JSON.stringify([preview, e.adapter.inspect(phone)]), /private-canary|phone-private|private-session|secret-endpoint/)
}
console.log("Personal settings, links, sparse storage, private previews and originating-device isolation passed.")
