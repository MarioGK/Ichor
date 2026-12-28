/** Exercise the same history payload as go(), including independent entries for identical URLs. */
import { strict as assert } from "node:assert"
import { project } from "../made-up.ts"
import { within, words } from "../../src/address.ts"
import type { User } from "../../src/types.ts"
import { useLiveStore } from "../../src/web/live.ts"
import { folderWorkspace, settingsEntry, settingsReturn, settingsWorkspace } from "../../src/web/settings/origin.ts"

const owner: User = { id: "one", name: "Owner", role: "owner", email: "", at: 1 }
const harbor = { ...project, id: "harbor", name: "Harbor" }
const projects = [harbor, project]
const initial = useLiveStore.getState()
function signIn(me = owner, accessible = projects) {
  const snap = { ...initial.snap, seen: true, me, project: accessible }
  useLiveStore.setState({ ...snap, snap })
}

const browser = { state: null as Record<string, unknown> | null }
const descriptor = Object.getOwnPropertyDescriptor(globalThis, "history")
Object.defineProperty(globalThis, "history", { value: browser, configurable: true })
let at = ""
function arrive(address: string, state: typeof browser.state = null) {
  at = address
  browser.state = state
}
function go(to: string, replace = false) {
  arrive(to, settingsEntry(at, to, replace))
}

try {
  signIn()
  arrive("w/lantern/chat")
  go("menu")
  go("settings")
  assert.equal(settingsWorkspace(), "lantern")
  const hit = "settings/folder/home"
  go(hit)
  go("folder/local")
  assert.equal(folderWorkspace(), "lantern")
  assert.equal(settingsReturn("folder"), hit)
  assert.equal(settingsReturn("skills"), undefined)
  const first = browser.state
  browser.state = { ...first, other: 7 }
  go("folder/local/harbor", true)
  assert.equal(browser.state?.other, 7)
  go("folder")
  go("folder/god%2FINSTRUCTIONS.md")
  go("folder")
  go("folder/local")
  assert.equal(folderWorkspace(), "harbor")
  assert.equal(settingsWorkspace(), "lantern")
  assert.equal(settingsReturn("folder"), hit)
  go(hit)
  go("settings", true)
  assert.equal(settingsWorkspace(), "lantern")

  arrive("w/harbor/board")
  go("settings/folder")
  go("folder/local")
  const second = browser.state
  assert.equal(folderWorkspace(), "harbor")
  arrive("folder/local", first)
  assert.equal(folderWorkspace(), "lantern")
  assert.equal(settingsReturn("folder"), hit)
  arrive("folder/local", second)
  assert.equal(settingsReturn("folder"), "settings/folder")

  const setup = "w/lantern/setup/routines/policies?policy=night"
  const url = words(setup, projects, [])!
  arrive(within(url, projects, []).to)
  go("folder/local/lantern")
  assert.equal(settingsReturn("folder"), setup)
  go("folder")
  assert.equal(settingsReturn("folder"), setup)
  go("inbox")
  go("folder")
  assert.equal(settingsReturn("folder"), undefined)
  assert.equal(settingsWorkspace(), undefined)

  for (const destination of ["folder", "skills", "schedules"] as const) {
    arrive("settings")
    go(destination)
    go(destination + "/detail")
    assert.equal(settingsReturn(destination), "settings")
    assert.equal(settingsWorkspace(), undefined)
    arrive(destination)
    assert.equal(settingsReturn(destination), undefined)
  }
  arrive("folder/local")
  assert.equal(folderWorkspace(), undefined)
  arrive("folder/local/lantern")
  go("folder")
  go("folder/local")
  assert.equal(folderWorkspace(), "lantern")
  assert.equal(settingsReturn("folder"), undefined)

  arrive("folder/local", first)
  signIn(owner, [harbor])
  assert.equal(settingsWorkspace(), undefined)
  assert.equal(settingsReturn("folder"), undefined)
  assert.equal(folderWorkspace(), null)
  signIn(owner, [harbor, { ...project, archived: 1 }])
  assert.equal(folderWorkspace(), null)
  for (const me of [{ ...owner, id: "two" }, { ...owner, role: "member" as const }, { ...owner, role: "guest" as const }]) {
    signIn(me)
    assert.equal(settingsReturn("folder"), undefined)
    assert.equal(settingsWorkspace(), undefined)
  }
  signIn({ ...owner, role: "member" })
  arrive("w/harbor/setup/general")
  go("folder/local")
  assert.equal(settingsReturn("folder"), undefined)
  assert.equal(folderWorkspace(), undefined)
  console.log("Settings origins passed for phone, desktop, history, bookmarks and access changes.")
} finally {
  useLiveStore.setState(initial, true)
  if (descriptor) Object.defineProperty(globalThis, "history", descriptor)
  else Reflect.deleteProperty(globalThis, "history")
}
