import { existsSync, readFileSync } from "node:fs"
import assert from "node:assert/strict"

// The before checkout gets only the three audit files. Diagnose missing product coverage
// before resolving any new imports (including the isolated fixture).
if (!existsSync("src/capabilities/registry.ts"))
  throw Error("Absent capability coverage: no registry for settings, orders, moves or outside controls")

const { audit, discover, identity, observations, sites, checkSites } = await import("../capability-audit.ts")
const { capabilityFixture } = await import("../capability-fixture.ts")
const fixture = await capabilityFixture()
const { required, totals, rows, orders } = await discover()
console.log("Discovered", JSON.stringify(totals))
const { registry, exclusions } = await import("../../src/capabilities/registry.ts")
audit(required, registry, exclusions)
const context = fixture.context(fixture.owner, { project: fixture.project.id, quest: fixture.quest.id, audience: "private" })
observations(registry, context)

function rejects(label: string, run: () => unknown) {
  assert.throws(run, error => {
    if (!(error instanceof Error) || !error.message.includes(label)) return false
    console.log("Rejected", error.message)
    return true
  })
}

// Remove a single source, even when multiple settings share an adapter.
for (const key of [
  "setting.ichor.skills.library", "setting.ichor.schedules.schedules", "setting.god.routines.schedules",
  "setting.ichor.about.keys", "setting.ichor.rent.on", "setting.god.rent.key",
  "order.project:partyOrder", "control.models.partyOrder", "order.quests.older", "order.watch.servers",
  "order.inbox.snooze", "control.quest.releaseGoal", "control.nav.agents", "setting.god.general.repos",
  "setting.god.models.fallback", "order.project", "order.skills.gateway", "move.pause", "control.voice.speed", "control.effects.offered",
  "order.rent:cpu", "order.brainstorm:retry", "control.home.local.read", "order.brainstorm:reviewed", "order.quest.deadline",
  "control.quest.deadline.edit", "control.quest.deadline.cancel", "control.quest.deadline.latest",
  "order.quest.retryPreview", "move.again",
  "control.quest.retry.confirm", "control.quest.retry.cancel", "control.quest.retry.reload", "control.quest.retry.expand",
  "control.plan.reasoning", "control.search.dates", "control.search.literal",
  "order.brainstorm:resume", "control.plan.resume",
  "order.brainstorm:template", "control.plan.template", "control.plan.useFresh", "control.search.decision", "control.search.source",
  "control.plan.history", "control.plan.save", "control.plan.attach", "control.quest.deliveryRecovery", "control.chat.fold",
  "control.chat.unread", "control.chat.retryUnread", "control.chat.latest",
  "control.answer.choose", "control.answer.inspect", "control.output.view", "control.output.expand", "control.output.copy",
  "control.inbox.impact", "control.schedule.runs.more", "control.schedule.runs.all", "control.schedule.runs.fewer",
]) {
  assert(required.has(key), "missing fixture identity " + key)
  const entries = registry.map(e => ({ ...e, sources: e.sources.filter(s => identity(s) !== key) }))
  rejects("missing source " + key, () => audit(required, entries, exclusions.filter(e => identity(e.source) !== key)))
}
// The union stays identical, but the protected routing field must never be
// claimed by the writable Party model adapter or vice versa.
for (const [key, from, to] of [
  ["order.project:partyOrder", "order.project.partyOrder", "setting.god.models.party"],
  ["setting.god.models.party", "setting.god.models.party", "order.project.partyOrder"],
  ["order.project:repos", "setting.god.general.repos", "setting.god.general.url"],
] as const) {
  const source = registry.find(e => e.id === from)?.sources.find(s => identity(s) === key)
  assert(source, key)
  const moved = registry.map(e => e.id === from ? { ...e, sources: e.sources.filter(s => s !== source) }
    : e.id === to ? { ...e, sources: [...e.sources, source] } : e)
  rejects("missing assignment " + key + " -> " + from, () => audit(required, moved, exclusions))
}
const partyOrder = registry.find(e => e.id === "order.project.partyOrder")!
assert.equal(partyOrder.audience, "owner")
assert.equal(partyOrder.adapter.intent.kind, "protected-ui")
assert.equal(partyOrder.adapter.inspect(context).current, null)
assert.equal(partyOrder.adapter.inspect(context).effective, "auto")
assert.equal(partyOrder.adapter.validate(context, { id: partyOrder.id, value: "configured" }).ok, false)

fixture.store.save("project", { ...fixture.project, partyOrder: "configured" })
const scope = { project: fixture.project.id, audience: "private" } as const
const configured = partyOrder.adapter.inspect(fixture.context(fixture.owner, scope))
assert.equal(configured.current, "configured")
assert.equal(configured.effective, "configured")
for (const hidden of [fixture.context(fixture.member, scope), fixture.context(fixture.owner, { ...scope, audience: "shared" })]) {
  assert.equal(hidden.project?.partyOrder, undefined)
  assert.equal(partyOrder.adapter.inspect(hidden).freshness, "unknown")
}

for (const id of ["setting.ichor.skills.library", "setting.ichor.schedules.schedules"]) {
  const launcher = registry.find(e => e.id === id)!
  assert.equal(launcher.scope, "global")
  assert.equal(launcher.audience, "owner")
  assert.equal(launcher.adapter.intent.kind, "inspect")
  assert.equal(launcher.adapter.inspect(context).freshness, "fresh")
  assert.equal(launcher.adapter.inspect(fixture.context(fixture.member, scope)).freshness, "unknown")
  assert.equal(launcher.adapter.validate(context, { id, value: true }).ok, false)
}

const extraSetting = "setting.god.models.unclassified"
assert(!required.has(extraSetting))
rejects("missing source " + extraSetting, () => audit(new Set([...required, extraSetting]), registry, exclusions))

const operations = "orders/brainstorm.ts"
const variants = rows.get(operations)!
assert(variants.includes("operation:reviewed"))
rejects("operation:reviewed", () => checkSites(new Map(rows).set(operations, variants.filter(v => v !== "operation:reviewed")), orders))
rejects("operation:unclassified", () => checkSites(new Map(rows).set(operations, [...variants, "operation:unclassified"]), orders))

// The invitation is recorded only when presented. Its navigation listener lives separately.
const offer = "web/effects/say.ts"
const gesture = "web/effects/offer-gesture.ts"
const write = "present/savePrefs:{ offered: true }"
const listeners = rows.get(gesture)!
assert(listeners.includes('guardOffer/addEventListener:"hashchange", leave, true @ window'))
assert(listeners.some(site => site.startsWith("listen/addEventListener:type,")))
assert(rows.get(offer)!.includes(write))
const withoutOffer = rows.get(offer)!.filter(site => site !== write)
rejects("stale control.effects.offered", () => checkSites(new Map(rows).set(offer, withoutOffer), orders))
const withoutGesture = new Map(rows)
withoutGesture.delete(gesture)
rejects(`stale site src/${gesture} guardOffer/addEventListener:"hashchange"`, () => checkSites(withoutGesture, orders))

// Before the gesture guard, offerSound both recorded the invitation and handled navigation.
// All losses and additions must survive a single failed comparison.
const oldOffer = sites(offer, `function offerSound() {
  savePrefs({ offered: true })
  addEventListener("hashchange", gone)
}`)
const historical = new Map(withoutGesture).set(offer, [...withoutOffer, ...oldOffer].sort())
assert.throws(() => checkSites(historical, orders), error => {
  assert(error instanceof Error)
  const lines = error.message.split("\n")
  for (const diagnostic of [
    ...listeners.map(site => `-1 stale site src/${gesture} ${site}`),
    `-1 stale site src/${offer} ${write}`,
    `+1 unclassified site src/${offer} offerSound/savePrefs:{ offered: true }`,
    `+1 unclassified site src/${offer} offerSound/addEventListener:"hashchange", gone`,
    `stale control.effects.offered src/${offer} ${write}`,
  ]) assert(lines.includes(diagnostic), diagnostic)
  console.log("Rejected", error.message)
  return true
})

// Exercise a real reviewed button through both the site comparison and the control links.
// Locate the action by handler so tomorrow's copy change doesn't break this regression.
const plan = "web/game/brainstorm.tsx"
const source = readFileSync("src/" + plan, "utf8")
const renamed = source.replace(/onClick=\{close\}[^>]*>/, "$&Draft · ")
assert.notEqual(renamed, source)
const same = sites(plan, renamed)
assert.deepEqual(same, rows.get(plan))
assert(checkSites(new Map(rows).set(plan, same), orders).has("control.plan.save"))
const changed = sites(plan, renamed.replace("onClick={close}", "onClick={erase}"))
rejects("onClick={erase}", () => checkSites(new Map(rows).set(plan, changed), orders))

// Start each mutation from deployed source. Require the entire sorted inventory
// to change by just the intended occurrence, even when two buttons look alike.
function rejectSiteChange(file: string, from: string, to: string, anchor = from) {
  const original = readFileSync("src/" + file, "utf8")
  const mutated = original.replace(from, () => to)
  assert.notEqual(mutated, original, from)
  const expected = [...rows.get(file)!]
  const matches = expected.filter(site => site.includes(anchor))
  assert.equal(matches.length, 1, anchor)
  const old = matches[0]!
  expected.splice(expected.indexOf(old), 1)
  let diagnostic = `-1 stale site src/${file} ${old}`
  if (to) {
    const next = old.replace(from, () => to)
    assert.notEqual(next, old, anchor)
    expected.push(next)
    diagnostic = `+1 unclassified site src/${file} ${next}`
  }
  const actual = sites(file, mutated)
  assert.deepEqual(actual, expected.sort(), from)
  rejects(diagnostic, () => checkSites(new Map(rows).set(file, actual), orders))
}

rejectSiteChange("web/skills.tsx", 'href="#settings/folder/home"', 'href="#menu"')
rejectSiteChange("web/game/skill-inventory.tsx", "data-setting={setting}", 'data-setting="other"')
rejectSiteChange("web/schedules.tsx", "data-setting={setting}", 'data-setting="other"')
rejectSiteChange("web/settings/schedules-shared.tsx", 'href="#schedules"', 'href="#menu"')
rejectSiteChange("web/habits.tsx", "wish: e.target.value", "wish: wish")
rejectSiteChange("web/game/inbox-snooze-control.tsx", 'kind: "quest", questId: q.id', 'kind: "quest", questId: other.id')
rejectSiteChange("web/party-order.tsx", "onChange={() => void apply(opt.value)}", "onChange={() => void apply(value)}")
rejectSiteChange("web/game/inbox-snooze-control.tsx", "onClick={() => submit(null)}", "onClick={() => submit(0)}")
const overview = "web/game/agents-overview.tsx"
const overviewSource = readFileSync("src/" + overview, "utf8")
const retry = overviewSource.match(/<Button[^>]*onClick=\{refresh\}[^>]*>[^<]*<\/Button>/)?.[0]
assert(retry)
const doubled = sites(overview, overviewSource.replace(retry, () => "<>" + retry + retry + "</>"))
rejects("+1 unclassified site src/" + overview + " AgentsOverview/Button.onClick:onClick={refresh}",
  () => checkSites(new Map(rows).set(overview, doubled), orders))

const replay = "web/game/retry-preview-host.tsx"
const diverted = sites(replay, readFileSync("src/" + replay, "utf8").replace("handler.order(call.raw)", "other.order(call.raw)"))
rejects("unresolved dynamic dispatch src/" + replay + " takeQueuedRetryCalls/dynamic:call.raw",
  () => checkSites(new Map(rows).set(replay, diverted), orders))

const policies = "web/game/policies.tsx"
rejectSiteChange(policies, 'onChange={() => setKind("ask")}', 'onChange={() => setKind("replace")}')
rejectSiteChange(policies, 'onChange={() => setKind("replace")}', 'onChange={() => setKind("ask")}')
rejectSiteChange(policies, 'update("recoveryMinutes", e.target.value)', 'update("cooldownMinutes", e.target.value)')
const authorization = "disabled={!acked || stale || !connected || busy}"
rejectSiteChange(policies, authorization, "disabled={!acked || !connected || busy}")
rejectSiteChange(policies, authorization, "disabled={stale || !connected || busy}")
rejectSiteChange(policies, "disabled={stale || !connected || busy}", "disabled={!connected || busy}")
rejectSiteChange(policies, "onClick={() => onUndo(entry)}", "onClick={() => undefined}")
rejectSiteChange(policies, "onUndo={undo}", "onUndo={() => undefined}")

const model = "web/game/policy-model.ts"
const draftKey = "draftStorageKey(actorId, projectId)"
rejectSiteChange(model, `sessionStorage.setItem(${draftKey}, JSON.stringify(form))`, "",
  `saveDraftToStorage/setItem:${draftKey}, JSON.stringify(form) @ sessionStorage`)
rejectSiteChange(model, `sessionStorage.removeItem(${draftKey})`, "",
  `clearSavedDraft/removeItem:${draftKey} @ sessionStorage`)

const heroes = "web/game/heroes.tsx"
rejectSiteChange(heroes, "onOpenSkillDraft?.()", "onOpenPicker?.()")
rejectSiteChange(heroes, "setDraft({ projectId: project.id, heroId: selectedId, ownerId: me.id })", "setDraft(undefined)")
const sheet = "web/game/skill-draft.tsx"
const sheetSource = readFileSync("src/" + sheet, "utf8")
const closeButton = sheetSource.match(/<Button kind="main" onClick=\{onClose\}>[^<]*<\/Button>/)?.[0]
assert(closeButton)
const closeSite = "SkillDraftSheet/Button.onClick:onClick={onClose}"
const otherSites = rows.get(sheet)!.filter(site => site !== closeSite)
assert.equal(rows.get(sheet)!.length - otherSites.length, 2)
for (const [replacement, count, diagnostic] of [
  ["null", 1, "-1 stale"],
  [`<>${closeButton}${closeButton}</>`, 3, "+1 unclassified"],
] as const) {
  const actual = sites(sheet, sheetSource.replace(closeButton, () => replacement))
  assert.deepEqual(actual, [...otherSites, ...Array<string>(count).fill(closeSite)].sort())
  rejects(`${diagnostic} site src/${sheet} ${closeSite}`, () => checkSites(new Map(rows).set(sheet, actual), orders))
}

const first = exclusions[0]!
rejects("invalid exclusion " + identity(first.source), () => audit(required, registry, [{ ...first, reason: "" }, ...exclusions.slice(1)]))
rejects("wildcard exclusion control.*", () => audit(required, registry, [{ ...first, source: { kind: "control", id: "*" } }, ...exclusions.slice(1)]))
rejects("duplicate source", () => audit(required, registry, [...exclusions, first]))
rejects("stale source control.old", () => audit(required, registry, [...exclusions, { ...first, source: { kind: "control", id: "old" } }]))
const entry = registry[0]!
const stub = { ...entry, adapter: { ...entry.adapter, inspect: () => ({ freshness: "unknown" as const, unknown: "Unknown", evidence: [] }) } }
rejects("placeholder observation " + entry.id, () => observations([stub], context))
rejects("empty adapter " + entry.id, () => audit(required, [{ ...entry, adapter: { ...entry.adapter, validate: undefined! } }, ...registry.slice(1)], exclusions))

for (const [code, anchor] of [
  ['function NewAction(){return <button onClick={erase}>Erase</button>}', "NewAction/button.onClick"],
  ['const NewForm = <form onSubmit={save} />', "NewForm/form.onSubmit"],
  ['const NewChoice = <CustomChoice save={accept} />', "NewChoice/CustomChoice.save"],
  ['localStorage.setItem("newPreference", value)', 'module/setItem:"newPreference"'],
  ['const actions = [{command: "ship", run: send}]', 'command: "ship"'],
  ['import { order as send } from "./live.ts"; send(input.name)', "unresolved dynamic dispatch"],
  ['fetch("/new/action")', 'module/fetch:"/new/action"'],
] as const) {
  const file = "web/new-control.tsx"
  rejects(anchor, () => checkSites(new Map(rows).set(file, sites(file, code)), orders))
}
// The retry intercept takes a payload. Other receivers must still resolve an order name.
const live = "web/live.ts"
const transport = readFileSync("src/" + live, "utf8")
const redirected = sites(live, transport.replace('sendOrder("quest", x)', 'sendOrder("other", x)'))
rejects('confirmQuestRetryOrder/call:sendOrder("other", x)', () => checkSites(new Map(rows).set(live, redirected), orders))
const unknown = sites(live, transport + "\nother.order(input.name, payload)")
rejects("unresolved dynamic dispatch", () => checkSites(new Map(rows).set(live, unknown), orders))

const routes = new Map(rows)
routes.set("main.ts", [...rows.get("main.ts")!, ...sites("main.ts", 'const routes = { "/new/direct": { POST: save } }')])
rejects("route:/new/direct", () => checkSites(routes, orders))
const repeated = new Map(rows)
const repeatedFile = "web/game/takeback.tsx"
repeated.set(repeatedFile, [...rows.get(repeatedFile)!, ...rows.get(repeatedFile)!])
rejects("unclassified site src/" + repeatedFile, () => checkSites(repeated, orders))
console.log(`Covered ${required.size} distinct sources with ${registry.length} entries and ${exclusions.length} exclusions`)
