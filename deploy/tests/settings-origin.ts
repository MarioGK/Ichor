/** Exercise the history written by go(), including independent entries for identical URLs. */
import { strict as assert } from "node:assert"
import { project } from "../made-up.ts"
import { within, words } from "../../src/address.ts"
import type { User } from "../../src/types.ts"
import { useLiveStore } from "../../src/web/live.ts"
import { go } from "../../src/web/where.ts"

const owner: User = { id: "one", name: "Owner", role: "owner", email: "", at: 1 }
const harbor = { ...project, id: "harbor", name: "Harbor" }
const projects = [harbor, project]
const initial = useLiveStore.getState()
function signIn(me = owner, accessible = projects) {
  const snap = { ...initial.snap, seen: true, me, project: accessible }
  useLiveStore.setState({ ...snap, snap })
}

type Entry = Record<string, unknown> | null
const browser = {
  state: null as Entry,
  pushState(state: Entry) { this.state = state },
  replaceState(state: Entry) { this.state = state },
}
const globals = { history: browser, location: new URL("https://example.test/"), HashChangeEvent: Event, dispatchEvent: () => true }
const descriptors = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
function arrive(address: string, state: Entry = null) {
  go(address, true)
  browser.state = state
}

try {
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true })
  signIn()
  arrive("w/lantern/chat")
  go("menu")
  go("settings")
  // Check the router before loading the readers, which didn't exist on the original revision.
  const origin = browser.state?.ichorSettings as { workspace?: string } | undefined
  assert.equal(origin?.workspace, "lantern", "Settings must retain the launching workspace through the menu")
  const { folderWorkspace, scheduleWorkspace, settingsReturn, settingsWorkspace } = await import("../../src/web/settings/origin.ts")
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
  for (const destination of ["skills", "schedules"] as const) {
    const global = `settings/${destination}/open`
    const workspace = "w/lantern/setup/routines/schedules"
    arrive("w/harbor/chat")
    go("menu")
    go(global)
    go(destination)
    const viaMenu: Entry = structuredClone(browser.state)
    assert.equal(settingsReturn(destination), global)
    assert.equal(settingsWorkspace(), "harbor")
    assert.equal(scheduleWorkspace(), destination === "schedules" ? "harbor" : undefined)

    arrive(workspace)
    go(destination)
    const viaWorkspace: Entry = structuredClone(browser.state)
    assert.equal(settingsReturn(destination), workspace)
    assert.equal(settingsWorkspace(), project.id)
    go("inbox")
    go(destination)
    assert.equal(settingsReturn(destination), undefined)
    assert.equal(scheduleWorkspace(), undefined)
    for (const entry of [viaMenu, viaWorkspace]) {
      arrive(destination, entry)
      assert.equal(settingsReturn(destination), entry === viaMenu ? global : workspace)
      const id: string = entry === viaMenu ? harbor.id : project.id
      assert.equal(settingsWorkspace(), id)
      signIn({ ...owner, id: "two" })
      assert.equal(settingsReturn(destination), undefined)
      assert.equal(scheduleWorkspace(), undefined)
      signIn(owner, projects.filter(p => p.id !== id))
      assert.equal(settingsReturn(destination), undefined)
      assert.equal(settingsWorkspace(), undefined)
      assert.equal(scheduleWorkspace(), destination === "schedules" ? id : undefined, "Missing workspace must constrain a new routine")
      signIn(owner, projects.map(p => p.id === id ? { ...p, archived: 1 } : p))
      assert.equal(settingsReturn(destination), undefined)
      assert.equal(scheduleWorkspace(), destination === "schedules" ? id : undefined)
      signIn()
      assert.equal(settingsReturn(destination), entry === viaMenu ? global : workspace)
    }
    for (const back of ["inbox", "w/harbor/setup/routines", "settings/a/b/c", 42]) {
      arrive(destination, { ichorSettings: { account: owner.id, workspace: project.id, destination, back } })
      assert.equal(settingsReturn(destination), undefined, "Ignore stale or malformed return addresses")
      assert.equal(scheduleWorkspace(), undefined)
    }
    arrive(destination)
    assert.equal(settingsWorkspace(), undefined)
    assert.equal(settingsReturn(destination), undefined)
    assert.equal(scheduleWorkspace(), undefined)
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
  for (const key of Object.keys(globals)) {
    const descriptor = descriptors.get(key)
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
}
