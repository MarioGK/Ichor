/**
 * Checks settings metadata, search, honest saving state machine, and ack-based socket `ask()`:
 * - list.ts & find.ts import no React
 * - every tab has 1 plain sentence, a valid icon from src/web/ui.tsx `paths`, and expected visibility
 * - every setting has a unique id, valid tab, 1-2 plain sentences of <= 220 chars, and obeys wording rules
 * - find() handles normal, accented, multi-word, no-hit, God-scoped and guest searches
 * - save.ts pure state machine handles saved, refused, no connection, no answer, late answer,
 *   two quick changes, debounced numbers/times, back to usual, deep equality, and localStorage verification
 * - ask() works against a made-up socket for ok, refused, offline, disconnect, timeout, late reply, and key hiding
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { attachSocket, ask, clearNotice, clearWrong, liveSnapshot, type LiveSocket } from "../../src/web/live.ts"
import { find, normalize } from "../../src/web/settings/find.ts"
import { settings, tabFor, tabs, type Place, type SettingId } from "../../src/web/settings/list.ts"
import {
  createSaveState,
  isChanged,
  localStore,
  reduceSave,
  same,
  verifyLocal,
  type SaveState,
  type StorageLike,
} from "../../src/web/settings/save.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

const root = join(import.meta.dir, "../..")

function countSentences(text: string): number {
  const trimmed = text.trim()
  if (!trimmed) return 0
  return trimmed
    .split(/[.!?]+(?:\s+|$)/)
    .map(s => s.trim())
    .filter(Boolean).length
}

// 1. list.ts and find.ts must not import React, and list.ts starts with a 5-line how-to comment.
{
  const listSrc = readFileSync(join(root, "src/web/settings/list.ts"), "utf8")
  const findSrc = readFileSync(join(root, "src/web/settings/find.ts"), "utf8")
  need(!/from\s+["']react(?:\/|["'-])/.test(listSrc), "src/web/settings/list.ts must not import React")
  need(!/from\s+["']react(?:\/|["'-])/.test(findSrc), "src/web/settings/find.ts must not import React")
  const headLines = listSrc.split("\n").slice(0, 5)
  need(headLines.every(l => l.startsWith("//")), "src/web/settings/list.ts must begin with a 5-line comment on how to add a setting")
}

// 2. Parse icon names directly from `const paths = { ... }` in src/web/ui.tsx.
const uiIcons = (() => {
  const uiSrc = readFileSync(join(root, "src/web/ui.tsx"), "utf8")
  const m = /const\s+paths\s*=\s*\{([\s\S]*?)\n\}/.exec(uiSrc)
  need(m, "Could not locate `const paths = { ... }` in src/web/ui.tsx")
  const names = new Set<string>()
  for (const hit of m[1]!.matchAll(/\b([a-z][a-z0-9_]*)\s*:/gi)) {
    names.add(hit[1]!)
  }
  need(names.size >= 15, `Unexpectedly few icons parsed from src/web/ui.tsx: ${names.size}`)
  return names
})()

// 3. Tabs validation: expected structure, unique (place, id), valid icon, 1 plain sentence, guest visibility.
{
  const expectedTabs: Record<Place, readonly string[]> = {
    ichor: ["you", "notifications", "look", "voice", "servers", "costs", "keys", "about"],
    god: ["general", "live", "models", "servers", "memory", "care", "archive"],
    room: ["general", "people", "archive"],
  }
  const guestIchorTabs = new Set(["you", "notifications", "look", "voice", "about"])
  const seenTabKeys = new Set<string>()

  for (const tab of tabs) {
    const key = `${tab.place}:${tab.id}`
    need(!seenTabKeys.has(key), `Duplicate tab ${key}`)
    seenTabKeys.add(key)
    need(uiIcons.has(tab.icon), `Tab ${key} uses unknown icon "${tab.icon}" (not in src/web/ui.tsx paths)`)
    need(tab.name.trim().length > 0, `Tab ${key} has empty name`)
    const sentences = countSentences(tab.what)
    eq(sentences, 1, `Tab ${key} \`what\` must be exactly 1 sentence (got "${tab.what}")`)
    need(/[.!?]$/.test(tab.what.trim()), `Tab ${key} \`what\` must end with punctuation`)
    need(!/\bmerge[ds]?\b|\bmerging\b/i.test(tab.what), `Tab ${key} \`what\` uses forbidden word "merge"`)
    need(!/\bjudg(?:e|es|ed|ing)\b/i.test(tab.what), `Tab ${key} \`what\` says "judge" instead of "Angel"`)
    if (tab.id !== "servers") {
      need(!/T3 Code/i.test(tab.what), `Tab ${key} \`what\` mentions "T3 Code" outside servers`)
    }
    if (tab.place === "ichor") {
      eq(tab.who, guestIchorTabs.has(tab.id) ? "both" : "owner", `Guest visibility mismatch on ichor tab "${tab.id}"`)
    } else if (tab.place === "god") {
      eq(tab.who, "owner", `God tab "${tab.id}" must be owner-only`)
    } else if (tab.place === "room") {
      eq(tab.who, tab.id === "people" ? "both" : "owner", `Guest visibility mismatch on room tab "${tab.id}"`)
    }
  }

  for (const [place, ids] of Object.entries(expectedTabs) as [Place, readonly string[]][]) {
    const actual = tabs.filter(t => t.place === place).map(t => t.id)
    eq(actual.join(","), ids.join(","), `Tabs for place "${place}"`)
  }
}

// 4. Settings validation: unique ids, valid tab, help 1-2 sentences <= 220 chars, wording rules, deep flags.
{
  const seenIds = new Set<string>()
  const countsByTab = new Map<string, number>()

  for (const s of settings) {
    need(!seenIds.has(s.id), `Duplicate setting id "${s.id}"`)
    seenIds.add(s.id)
    const tab = tabFor(s.place, s.tab)
    need(tab, `Setting "${s.id}" references missing tab ${s.place}/${s.tab}`)
    const tabKey = `${s.place}:${s.tab}`
    countsByTab.set(tabKey, (countsByTab.get(tabKey) ?? 0) + 1)

    need(s.name.trim().length > 0, `Setting "${s.id}" has empty name`)
    const help = s.help.trim()
    need(help.length > 0, `Setting "${s.id}" has empty help`)
    need(help.length <= 220, `Setting "${s.id}" help is ${help.length} chars (max 220): "${help}"`)
    const sentences = countSentences(help)
    need(sentences === 1 || sentences === 2, `Setting "${s.id}" help must be 1 or 2 sentences, got ${sentences}: "${help}"`)
    need(/[.!?]$/.test(help), `Setting "${s.id}" help must end with punctuation: "${help}"`)

    const visibleText = [s.name, help, ...(s.words ?? [])].join(" ")
    need(!/\bmerge[ds]?\b|\bmerging\b/i.test(visibleText), `Setting "${s.id}" uses forbidden word "merge"`)
    need(!/\bjudg(?:e|es|ed|ing)\b/i.test(visibleText), `Setting "${s.id}" says "judge" instead of "Angel"`)
    need(!/\b[a-z0-9_-]+\.(?:tsx?|jsx?|css|json|html|md)\b/i.test(visibleText), `Setting "${s.id}" contains a file name`)
    if (s.tab !== "servers") {
      need(!/T3 Code/i.test(visibleText), `Setting "${s.id}" mentions "T3 Code" outside a servers tab`)
    }
  }

  for (const tab of tabs) {
    const key = `${tab.place}:${tab.id}`
    need((countsByTab.get(key) ?? 0) > 0, `Tab ${key} has no settings`)
  }

  // Technical fields marked `deep: true`.
  const mustBeDeep: SettingId[] = ["god.branch", "god.live", "ichor.server.ssh", "ichor.rent.cpu", "ichor.rent.memory", "ichor.rent.disk"]
  for (const id of mustBeDeep) {
    const entry = settings.find(s => s.id === id)
    need(entry && "deep" in entry && entry.deep === true, `Setting "${id}" must have deep: true`)
  }
}

// 5. find() checks: good hits, name-first ranking, accented & case-insensitive, multi-word, no hits, from a God, as a guest.
{
  eq(normalize("Nötìfîcátìôns"), "notifications", "normalize strips accents")
  eq(normalize("  Café Straße  "), "cafe strasse", "normalize trims, lowercases, and folds accents/ß")

  // Good hit & name-first ranking
  const soundHits = find("sound", { guest: false })
  need(soundHits.length >= 2, "Expected hits for 'sound'")
  eq(soundHits[0]!.id, "ichor.sound", "Name hit 'ichor.sound' must rank first for 'sound'")
  eq(soundHits[0]!.tab, "look", "Hit reports its tab id")
  eq(soundHits[0]!.tabName, "Look and effects", "Hit reports its tab name")
  eq(soundHits[0]!.whose, "Ichor", "Hit reports whose setting it is")

  // Accented and mixed-case search
  const accented = find("LÓÚDNÈSS", { guest: false })
  need(accented.some(h => h.id === "ichor.sound.volume"), "Accented query 'LÓÚDNÈSS' must match Loudness")
  const accentedAngel = find("Ångél", { guest: false, god: "Ichor" })
  need(accentedAngel.some(h => h.id === "god.models.angel"), "Accented query 'Ångél' must match Angel model")

  // Multi-word search: every typed word must match
  const multi = find("quiet hours", { guest: false })
  need(multi.some(h => h.id === "ichor.notify.quiet"), "Multi-word 'quiet hours' must find quiet hours")
  eq(find("quiet hours elephant", { guest: false }).length, 0, "Missing word must yield no hits")
  const crossField = find("rented day", { guest: false })
  need(crossField.some(h => h.id === "ichor.rent.day"), "Multi-word query matches across name/help/words")

  // No hits
  eq(find("", { guest: false }).length, 0, "Empty query returns no hits")
  eq(find("   ", { guest: false }).length, 0, "Whitespace query returns no hits")
  eq(find("zzzznotasetting", { guest: false }).length, 0, "Unknown word returns no hits")

  // Searching from a God
  const fromGod = find("servers", { guest: false, god: "Bryta" })
  const godServerHit = fromGod.find(h => h.id === "god.servers.list")
  const ichorServerHit = fromGod.find(h => h.id === "ichor.server.add")
  need(godServerHit && ichorServerHit, "Searching 'servers' from a God finds both God and Ichor server settings")
  eq(godServerHit.whose, "Bryta", "God hit carries the God's name in `whose`")
  eq(godServerHit.here, true, "God hit is marked `here: true`")
  eq(ichorServerHit.whose, "Ichor", "Ichor hit says 'Ichor'")
  eq(ichorServerHit.here, false, "Ichor hit is marked `here: false` when searching from a God")

  const fromGodArchive = find("archive", { guest: false, god: "Bryta" })
  need(fromGodArchive.length >= 2, "Expected archive hits from God")
  eq(fromGodArchive[0]!.place, "god", "Active God's name hit ranks ahead of room/ichor on tie")

  // Explicitly no God (`god: false`)
  const noGod = find("branch", { guest: false, god: false })
  need(noGod.every(h => h.place !== "god"), "god: false must hide God settings")

  // Guest visibility: a guest NEVER finds owner-only tabs or owner-only settings, even if `god` is passed.
  for (const q of ["a", "e", "i", "o", "servers", "models", "branch", "rent", "keys", "costs", "needs", "live", "invite", "archive", "routine"]) {
    const hits = find(q, { guest: true, god: "Bryta" })
    for (const h of hits) {
      const tab = tabFor(h.place, h.tab)!
      need(tab.who === "both", `Guest found owner-only tab ${h.place}/${h.tab} via query "${q}"`)
      need(h.setting.who !== "owner", `Guest found owner-only setting "${h.id}" via query "${q}"`)
    }
  }
  const guestNotify = find("notify", { guest: true })
  need(guestNotify.some(h => h.id === "ichor.notify.on"), "Guest finds main notification switch")
  need(!guestNotify.some(h => h.id === "ichor.notify.needs" || h.id === "ichor.notify.live"), "Guest never finds owner notification switches")
  need(find("called", { guest: true }).some(h => h.id === "ichor.notify.called"), "Guest finds called-by-name notification switch")
  need(find("leave", { guest: true }).some(h => h.id === "room.people.leave"), "Guest finds Leave the room")
}

// 6. Pure save.ts state machine checks
{
  // Deep equality & changed
  need(same([1, 2, 3], [1, 2, 3]), "same() matches equal arrays")
  need(!same([1, 2, 3], [1, 3, 2]), "same() detects reordered arrays")
  need(same({ a: 1, b: ["x", { c: true }] }, { a: 1, b: ["x", { c: true }] }), "same() matches nested objects")
  need(!same({ a: 1, b: ["x", { c: true }] }, { a: 1, b: ["x", { c: false }] }), "same() detects nested diffs")
  need(same({ a: 1, b: undefined }, { a: 1 }), "same() ignores undefined keys")
  need(!isChanged([1, 2], [1, 2]), "isChanged false for equal lists")
  need(isChanged([1, 2], [1, 3]), "isChanged true for different lists")
  need(!isChanged("anything", undefined), "isChanged false when usual is undefined")

  // Helper to step state machine
  const step = <T,>(s: SaveState<T>, e: Parameters<typeof reduceSave<T>>[1]) => reduceSave(s, e)

  // 6a. Saved (text): buffers on edit, sends on blur/Enter, "Saved" only after {ok:true}, clears after 2s.
  {
    let s = createSaveState("main")
    let fx
    ;({ state: s, effects: fx } = step(s, { type: "edit", value: "release", kind: "text" }))
    eq(s.draft, "release", "text edit updates draft")
    eq(s.status, "idle", "text edit does not save on keystroke")
    need(!fx.some(f => f.type === "send"), "text edit emits no send")

    ;({ state: s, effects: fx } = step(s, { type: "commit", kind: "text" }))
    eq(s.status, "saving", "commit enters saving state")
    const sendFx = fx.find(f => f.type === "send")
    need(sendFx && sendFx.type === "send" && sendFx.value === "release", "commit emits send for 'release'")

    ;({ state: s, effects: fx } = step(s, { type: "result", seq: sendFx.seq, outcome: { ok: true } }))
    eq(s.status, "saved", "ok:true enters saved state")
    eq(s.label, "Saved", "label says Saved")
    eq(s.server, "release", "server value updated on ok:true")
    need(fx.some(f => f.type === "schedule-saved-clear" && f.seq === sendFx.seq), "schedules 2s saved clear")

    ;({ state: s } = step(s, { type: "saved-expired", seq: sendFx.seq }))
    eq(s.status, "idle", "saved clears back to idle after 2s")
    eq(s.label, "", "label clears after 2s")
  }

  // 6b. Refused (text): keeps typed value, ignores incoming sync meanwhile, retry resends same value.
  {
    let s = createSaveState("main")
    ;({ state: s } = step(s, { type: "edit", value: "bad branch!", kind: "text" }))
    const committed = step(s, { type: "commit", kind: "text" })
    s = committed.state
    const seq1 = committed.effects.find(f => f.type === "send")!
    need(seq1.type === "send", "expected send effect")

    ;({ state: s } = step(s, { type: "result", seq: seq1.seq, outcome: { ok: false, why: "That is no branch name." } }))
    eq(s.status, "error", "refusal enters error state")
    eq(s.label, "Not saved", "label says Not saved")
    eq(s.why, "That is no branch name.", "keeps refusal reason")
    eq(s.draft, "bad branch!", "typed text stays when not saved")

    // Incoming server value arrives meanwhile — must NOT overwrite what the user typed.
    ;({ state: s } = step(s, { type: "sync", value: "develop", kind: "text" }))
    eq(s.server, "develop", "server updates on sync")
    eq(s.draft, "bad branch!", "incoming value must not overwrite unsaved typed text")

    // Retry sends the same typed value again.
    const retried = step(s, { type: "retry" })
    s = retried.state
    eq(s.status, "saving", "retry enters saving state")
    const seq2 = retried.effects.find(f => f.type === "send")
    need(seq2 && seq2.type === "send" && seq2.value === "bad branch!", "retry sends the exact failed text")
  }

  // 6c. Refused / no connection / no answer (choice/switch): saves at once, reverts to server value on failure, retry works.
  {
    let s = createSaveState<"ask" | "alone">("ask")
    const edited = step<"ask" | "alone">(s, { type: "edit", value: "alone", kind: "choice" })
    s = edited.state
    eq(s.status, "saving", "choice saves immediately")
    eq(s.draft, "alone", "choice shows new value while saving")
    const seq1 = edited.effects.find(f => f.type === "send")!
    need(seq1.type === "send", "choice emits send immediately")

    // Offline / no connection refusal
    ;({ state: s } = step(s, { type: "result", seq: seq1.seq, outcome: { ok: false, why: "Ichor is not connected right now. Nothing was saved." } }))
    eq(s.status, "error", "no connection enters error state")
    eq(s.draft, "ask", "choice reverts back to what Ichor has")
    eq(s.why, "Ichor is not connected right now. Nothing was saved.", "keeps offline reason")

    // Retry tries "alone" again, and times out (no answer)
    const retried = step(s, { type: "retry" })
    s = retried.state
    const seq2 = retried.effects.find(f => f.type === "send")!
    need(seq2.type === "send" && seq2.value === "alone", "choice retry resends attempted value")
    ;({ state: s } = step(s, { type: "result", seq: seq2.seq, outcome: { ok: false, why: "Ichor did not answer in time." } }))
    eq(s.status, "error", "no answer enters error state")
    eq(s.draft, "ask", "choice reverts again on timeout")
  }

  // 6d. Late answer: old answer never says "Saved" for a newer value (both text re-edit and two quick choice changes).
  {
    // Text edited again before first save finishes
    let s = createSaveState("one")
    ;({ state: s } = step(s, { type: "edit", value: "two", kind: "text" }))
    const c1 = step(s, { type: "commit", kind: "text" })
    s = c1.state
    const seq1 = c1.effects.find(f => f.type === "send")!
    need(seq1.type === "send", "first commit sends")

    ;({ state: s } = step(s, { type: "edit", value: "three", kind: "text" }))
    ;({ state: s } = step(s, { type: "result", seq: seq1.seq, outcome: { ok: true } }))
    need(s.status !== "saved", "late ok:true must never say Saved for newer typed text")
    eq(s.draft, "three", "newer typed text stays intact")

    // Two quick changes on a choice: last one wins, first answer ignored.
    let c = createSaveState("calm")
    const e1 = step(c, { type: "edit", value: "strong", kind: "choice" })
    c = e1.state
    const s1 = e1.effects.find(f => f.type === "send")!
    need(s1.type === "send" && s1.value === "strong", "first quick change sends strong")

    const e2 = step(c, { type: "edit", value: "wild", kind: "choice" })
    c = e2.state
    const s2 = e2.effects.find(f => f.type === "send")!
    need(s2.type === "send" && s2.value === "wild", "second quick change sends wild")

    // Old answer arrives first — must be ignored!
    ;({ state: c } = step(c, { type: "result", seq: s1.seq, outcome: { ok: true } }))
    eq(c.status, "saving", "old ok:true must not mark newer change as saved")
    eq(c.draft, "wild", "latest choice stays visible")

    // Second answer arrives — now it is saved!
    ;({ state: c } = step(c, { type: "result", seq: s2.seq, outcome: { ok: true } }))
    eq(c.status, "saved", "latest change enters saved state")
    eq(c.server, "wild", "last change wins")
  }

  // 6e. Number / time: does not send on every key; sends once after debounce fires.
  {
    let s = createSaveState(10)
    let fx
    ;({ state: s, effects: fx } = step(s, { type: "edit", value: 2, kind: "number" }))
    need(!fx.some(f => f.type === "send") && fx.some(f => f.type === "schedule-debounce"), "number schedules debounce without sending")
    ;({ state: s, effects: fx } = step(s, { type: "edit", value: 25, kind: "number" }))
    need(!fx.some(f => f.type === "send") && fx.some(f => f.type === "schedule-debounce"), "second digit reschedules debounce")
    ;({ state: s, effects: fx } = step(s, { type: "debounce-fire", kind: "number" }))
    const sendFx = fx.find(f => f.type === "send")
    need(sendFx && sendFx.type === "send" && sendFx.value === 25, "debounce fire sends final value 25 once")
  }

  // 6f. Back to usual saves the usual value in the exact same way.
  {
    let s = createSaveState({ days: [1, 2], at: "09:00" })
    const usual = { days: [1, 2, 3, 4, 5], at: "08:00" }
    need(isChanged(s.draft, usual), "differs from usual before back()")
    const backed = step(s, { type: "save-now", value: usual, revertOnFail: false })
    s = backed.state
    eq(s.status, "saving", "back() enters saving")
    const sendFx = backed.effects.find(f => f.type === "send")!
    need(sendFx.type === "send" && same(sendFx.value, usual), "back() sends usual value")
    ;({ state: s } = step(s, { type: "result", seq: sendFx.seq, outcome: { ok: true } }))
    eq(s.status, "saved", "back() finishes saved")
    need(!isChanged(s.draft, usual), "no longer differs from usual after back()")
  }

  // 6g. Device localStorage: "Saved on this device" only when read-back matches, else "Kept only until you close this page".
  {
    const bag = new Map<string, string>()
    const goodStorage: StorageLike = {
      getItem: k => bag.get(k) ?? null,
      setItem: (k, v) => { bag.set(k, v) },
      removeItem: k => { bag.delete(k) },
    }
    const writeGood = localStore("ichor.test.pref", { storage: goodStorage })
    const outGood = writeGood({ sound: true, volume: 75 })
    need(outGood.ok && "local" in outGood && outGood.local === "stored", "good storage confirms read-back match")

    let s = createSaveState({ sound: false, volume: 60 })
    const e1 = step(s, { type: "save-now", value: { sound: true, volume: 75 } })
    const fx1 = e1.effects.find(f => f.type === "send")!
    need(fx1.type === "send", "local save emits send")
    const r1 = step(e1.state, { type: "result", seq: fx1.seq, outcome: outGood })
    eq(r1.state.status, "saved-device", "matching read-back enters saved-device")
    eq(r1.state.label, "Saved on this device", "matching read-back says Saved on this device")
    need(r1.effects.some(f => f.type === "schedule-saved-clear"), "saved-device clears after 2s")

    // Throwing storage (private mode / full quota)
    const brokenStorage: StorageLike = {
      getItem: () => null,
      setItem: () => { throw new Error("QuotaExceededError") },
      removeItem: () => {},
    }
    const outBroken = localStore("ichor.test.pref", { storage: brokenStorage })({ sound: true })
    need(outBroken.ok && "local" in outBroken && outBroken.local === "session", "throwing storage falls back to session")

    // Silent-drop storage (setItem succeeds without error, getItem returns null)
    const dropStorage: StorageLike = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    }
    const outDrop = localStore("ichor.test.pref", { storage: dropStorage })({ sound: true })
    need(outDrop.ok && "local" in outDrop && outDrop.local === "session", "silent-drop storage falls back to session")
    need(verifyLocal("ichor.test.pref", true, undefined, dropStorage), "verifyLocal runs cleanly on missing key")

    const r2 = step(e1.state, { type: "result", seq: fx1.seq, outcome: outDrop })
    eq(r2.state.status, "session-only", "failed read-back enters session-only")
    eq(r2.state.label, "Kept only until you close this page", "failed read-back says Kept only until you close this page")
    need(!r2.effects.some(f => f.type === "schedule-saved-clear"), "session-only notice stays visible")
  }
}

// 7. ask() against a made-up socket: ok, refused (no general notice), no connection, disconnect, timeout, late reply, key hiding.
{
  const makeFakeSocket = () => {
    const sent: Record<string, unknown>[] = []
    const sock: LiveSocket & { sent: Record<string, unknown>[] } = {
      readyState: 1,
      sent,
      onopen: null,
      onmessage: null,
      onclose: null,
      send(raw: string) {
        sent.push(JSON.parse(raw) as Record<string, unknown>)
      },
    }
    return sock
  }

  // 7a. No connection when no socket attached
  attachSocket(undefined)
  clearWrong()
  clearNotice()
  const offlineRes = await ask("project", { id: "p1", push: "alone" })
  eq(offlineRes.ok, false, "ask() without connection returns ok:false")
  await Bun.sleep(15)
  eq(liveSnapshot().wrong, "", "ask() offline must not set general wrong notice")

  // 7b. Successful ack
  const sock = makeFakeSocket()
  attachSocket(sock)
  const pOk = ask("project", { id: "p1", push: "alone" })
  eq(sock.sent.length, 1, "ask() sent one socket message")
  const msg1 = sock.sent[0]!
  eq(msg1.order, "project", "ask() sends order name")
  eq(msg1.push, "alone", "ask() sends payload fields")
  need(typeof msg1.ack === "string" && msg1.ack.length > 0, "ask() attaches an ack id")
  sock.onmessage?.({ data: JSON.stringify({ ack: msg1.ack, ok: true }) })
  const resOk = await pOk
  eq(resOk.ok, true, "ask() resolves {ok:true} on {ack, ok:true}")

  // 7c. Refused ack must NOT appear in general notice
  clearWrong()
  const pRefused = ask("project", { id: "p1", branch: "-bad" })
  const msg2 = sock.sent[1]!
  sock.onmessage?.({ data: JSON.stringify({ ack: msg2.ack, wrong: "That is no branch name." }) })
  const resRefused = await pRefused
  eq(resRefused.ok, false, "ask() resolves {ok:false} on {ack, wrong}")
  if (!resRefused.ok) eq(resRefused.why, "That is no branch name.", "ask() returns server refusal reason")
  await Bun.sleep(15)
  eq(liveSnapshot().wrong, "", "ack refusal must not show in general notice")

  // 7d. Timeout (no answer) and late refusal ignored without setting general notice
  const pTimeout = ask("project", { id: "p1", name: "Slow" }, { timeoutMs: 30 })
  const msg3 = sock.sent[2]!
  const resTimeout = await pTimeout
  eq(resTimeout.ok, false, "ask() times out to {ok:false}")
  sock.onmessage?.({ data: JSON.stringify({ ack: msg3.ack, wrong: "Late refusal" }) })
  await Bun.sleep(15)
  eq(liveSnapshot().wrong, "", "late ack refusal must not show in general notice")

  // 7e. Key hiding shared with order()
  const secretKey = "sk-live-1234567890abcdef123456"
  const pSecret = ask("project", { id: "p1", routing: `Use key ${secretKey} for builds` })
  const msg4 = sock.sent[3]!
  need(typeof msg4.routing === "string" && !msg4.routing.includes(secretKey) && msg4.routing.includes("(hidden)"),
    `ask() must hide keys in routing just like order(): got ${JSON.stringify(msg4.routing)}`)
  sock.onmessage?.({ data: JSON.stringify({ ack: msg4.ack, ok: true }) })
  eq((await pSecret).ok, true, "ask() with hidden key resolves ok:true")

  const ghToken = "ghp_1234567890abcdef123456"
  const pMem = ask("memory.add", { project: "p1", text: `Token is ${ghToken}` })
  const msg5 = sock.sent[4]!
  need(typeof msg5.text === "string" && !msg5.text.includes(ghToken) && msg5.text.includes("(hidden)"),
    `ask() must hide keys in memory.add text just like order(): got ${JSON.stringify(msg5.text)}`)
  sock.onmessage?.({ data: JSON.stringify({ ack: msg5.ack, ok: true }) })
  eq((await pMem).ok, true, "ask() memory.add resolves ok:true")

  // 7f. Connection closes before answer
  const pClose = ask("project", { id: "p1", name: "Dropped" })
  sock.readyState = 3
  sock.onclose?.()
  const resClose = await pClose
  eq(resClose.ok, false, "ask() resolves {ok:false} when socket closes before answer")

  attachSocket(undefined)
}

console.log(`All settings-list checks passed (${tabs.length} tabs, ${settings.length} settings, find, save machine, ask).`)
