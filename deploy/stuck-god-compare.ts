/**
 * Strict before/after store and bare-repository comparison for `deploy/stuck-god.ts`.
 * Takes full `structuredClone` snapshots of every store kind except `server`
 * (whose load is renewed by the harness) and checks that a God wake turn only
 * makes the exact writes Ichor performs for the decision taken.
 */
import type { Docs, Happened, Kind, Quest } from "../src/types.ts"

export type ComparedKind = Exclude<Kind, "server">

/** Compile-time exhaustive map of every store document kind except `server` (excluded because the harness renews server load). */
const COMPARED_KIND_MAP = {
  project: true,
  message: true,
  quest: true,
  task: true,
  leader: true,
  tavern: true,
  user: true,
  room: true,
  media: true,
  routine: true,
  habit: true,
  todo: true,
  schedule: true,
  settings: true,
} satisfies Record<ComparedKind, true>

/** Every store document kind except `server` (excluded because the harness renews server load). */
export const COMPARED_KINDS = Object.keys(COMPARED_KIND_MAP) as ComparedKind[]

/**
 * Fields on the God's own workspace document that a God wake turn itself writes.
 * Every other field on that workspace — including `memory` — is compared strictly.
 */
export const GOD_TURN_PROJECT_FIELDS = {
  god: "God thread run state, link, timestamps, and RunTold snapshot updated by setTurn() during godStep().",
  reading: "Open note IDs currently being read, set on turn start and cleared by setTurn() when the turn finishes.",
  turns: "Per-lane multi-step RunTurn state updated or cleared by setTurn() during godStep().",
} as const

const GOD_TURN_PROJECT_FIELD_SET: ReadonlySet<string> = new Set(Object.keys(GOD_TURN_PROJECT_FIELDS))

const WAKE_NOTE_MUTABLE_FIELDS: ReadonlySet<string> = new Set(["note", "state", "became", "quest", "missed"])

const FORBIDDEN_STUCK_EVENTS: ReadonlySet<Happened["what"]> = new Set(["added", "paused", "stopped"])

export type StoreSnapshot = {
  docs: { [K in ComparedKind]: Docs[K][] }
  bareFiles: Record<string, string>
}

export type FixDecision = "repair" | "smaller" | "model" | "wait" | "ichor" | "ask"

export type CompareContext = {
  godProjectId: string
  ichorProjectId: string
  stuckQuestId: string
  wakeNoteId: string
  fixChatId: string
  decision: FixDecision
}

/** Captures a full `structuredClone` snapshot of every non-`server` store collection plus the bare folder repo. */
export function captureStoreSnapshot(
  store: { all: <K extends Kind>(kind: K) => Docs[K][] },
  bareFiles: Record<string, string>,
): StoreSnapshot {
  const docs = {} as { [K in ComparedKind]: Docs[K][] }
  for (const kind of COMPARED_KINDS) {
    let items: unknown[] = []
    try {
      items = store.all(kind)
    } catch {
      items = []
    }
    ;(docs as Record<string, unknown[]>)[kind] = structuredClone(items)
  }
  return {
    docs,
    bareFiles: structuredClone(bareFiles),
  }
}

function fmtVal(v: unknown): string {
  if (typeof v === "string") {
    if (/^[a-z0-9._-]+$/i.test(v) && v.length <= 40) return v
    const cut = v.length > 80 ? `${v.slice(0, 77)}...` : v
    return JSON.stringify(cut)
  }
  if (typeof v === "number" || typeof v === "boolean" || v === null || v === undefined) return String(v)
  try {
    const s = JSON.stringify(v)
    return s.length > 100 ? `${s.slice(0, 97)}...` : s
  } catch {
    return String(v)
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false
    return true
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    for (const k of keys) {
      const av = a[k], bv = b[k]
      if (av === undefined && bv === undefined) continue
      if (!deepEqual(av, bv)) return false
    }
    return true
  }
  return false
}

function diffField(label: string, path: string, bv: unknown, av: unknown): string | undefined {
  if (bv === undefined && av === undefined) return undefined
  if (bv === undefined) return `${label}: ${path} added (${fmtVal(av)})`
  if (av === undefined) return `${label}: ${path} removed (was ${fmtVal(bv)})`
  if (deepEqual(bv, av)) return undefined

  if (Array.isArray(bv) && Array.isArray(av)) {
    if (av.length > bv.length && bv.every((x, i) => deepEqual(x, av[i]))) {
      const extra = av.slice(bv.length).map(fmtVal).join(", ")
      return `${label}: ${path} changed (length ${bv.length} -> ${av.length}, added ${extra})`
    }
    if (av.length !== bv.length) {
      return `${label}: ${path} changed (length ${bv.length} -> ${av.length})`
    }
    for (let i = 0; i < bv.length; i++) {
      const sub = diffField(label, `${path}[${i}]`, bv[i], av[i])
      if (sub) return sub
    }
  }
  if (isPlainObject(bv) && isPlainObject(av)) {
    const keys = new Set([...Object.keys(bv), ...Object.keys(av)])
    for (const k of keys) {
      const sub = diffField(label, `${path}.${k}`, bv[k], av[k])
      if (sub) return sub
    }
  }
  return `${label}: ${path} changed from ${fmtVal(bv)} to ${fmtVal(av)}`
}

function diffObject(
  label: string,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  opts?: { ignore?: ReadonlySet<string>; priority?: readonly string[] },
): string | undefined {
  const seen = new Set<string>()
  const ordered: string[] = []
  for (const k of opts?.priority ?? []) {
    if (!opts?.ignore?.has(k) && !seen.has(k)) { seen.add(k); ordered.push(k) }
  }
  for (const k of [...Object.keys(before), ...Object.keys(after)]) {
    if (!opts?.ignore?.has(k) && !seen.has(k)) { seen.add(k); ordered.push(k) }
  }
  for (const k of ordered) {
    const err = diffField(label, k, before[k], after[k])
    if (err) return err
  }
  return undefined
}

function validateStuckEvents(before: Quest, after: Quest, decision: FixDecision): string | undefined {
  const label = `quest ${before.n}`
  const bEvents = before.events ?? []
  const aEvents = after.events ?? []
  if (aEvents.length < bEvents.length) {
    return `${label}: events shortened from ${bEvents.length} to ${aEvents.length}`
  }
  for (let i = 0; i < bEvents.length; i++) {
    if (!deepEqual(bEvents[i], aEvents[i])) {
      return `${label}: events[${i}] changed`
    }
  }
  const added = aEvents.slice(bEvents.length)
  for (const e of added) {
    if (FORBIDDEN_STUCK_EVENTS.has(e.what)) {
      return `${label}: unexpected event "${e.what}"${e.why ? ` (${fmtVal(e.why)})` : ""}`
    }
  }

  // `applyWakeAnswer` for ask, wait, ichor (and disallowed model -> asked) saves only `help`, never events.
  const noReopen = decision === "ask"
    || decision === "wait"
    || decision === "ichor"
    || (decision === "model" && after.help?.state === "asked")

  if (noReopen) {
    if (added.length > 0) {
      return `${label}: unexpected event "${added[0]!.what}" for decision "${decision}"`
    }
    return undefined
  }

  // `reopenQuest` on an already-pushed quest writes `resumed` + `pushing` (or `delivered`).
  if (before.pushed && before.commit) {
    const ok = added.length === 2 && added[0]!.what === "resumed" && (added[1]!.what === "pushing" || added[1]!.what === "delivered")
    if (!ok) {
      return `${label}: unexpected events [${added.map(e => e.what).join(", ")}] for pushed reopen`
    }
    return undefined
  }

  // `reopenQuest` with `forSmaller` writes exactly `resumed`, then `step(branch)`.
  if (decision === "smaller") {
    const ok = added.length === 2
      && added[0]!.what === "resumed"
      && added[1]!.what === "step"
      && added[1]!.step === "branch"
    if (!ok) {
      return `${label}: unexpected events [${added.map(e => e.what).join(", ")}] for decision "smaller"`
    }
    return undefined
  }

  // `reopenQuest` + `claim` for `repair` / allowed `model`:
  // 1) `resumed` (from reopenQuest)
  // 2) optional `taken` (from claim, when !alreadyTaken)
  // 3) optional `step` with step="branch" | "join" (from claim)
  let idx = 0
  if (added[idx]?.what !== "resumed") {
    return `${label}: expected first new event "resumed", got ${added[idx] ? `"${added[idx]!.what}"` : "none"}`
  }
  idx++
  if (added[idx]?.what === "taken") idx++
  if (added[idx]?.what === "step" && (added[idx]!.step === "branch" || added[idx]!.step === "join")) idx++
  if (idx !== added.length) {
    return `${label}: unexpected event "${added[idx]!.what}" for decision "${decision}"`
  }
  return undefined
}

function indexById<T extends { id: string }>(items: readonly T[]): Map<string, T> {
  return new Map(items.map(x => [x.id, x]))
}

/**
 * Compares the full before/after snapshots and returns all violation messages (empty when clean).
 * Every error names the document and the field (e.g. `quest 20: state changed from paused to stopped`).
 */
export function compareStore(
  before: StoreSnapshot,
  after: StoreSnapshot,
  ctx: CompareContext,
): string[] {
  const errors: string[] = []

  // 1. Quests: every pre-existing quest except the stuck one is wholly the same;
  //    stuck quest keeps title, goal, words, media and only decision-matching events;
  //    new quests are none, or exactly the one urgent quest in the `ichor` case.
  const bQuests = indexById(before.docs.quest)
  const aQuests = indexById(after.docs.quest)

  let urgentQuest: Quest | undefined
  for (const [id, bq] of bQuests) {
    const aq = aQuests.get(id)
    if (!aq) {
      errors.push(`quest ${bq.n}: removed`)
      continue
    }
    if (id === ctx.stuckQuestId) {
      const label = `quest ${bq.n}`
      for (const field of ["id", "n", "project", "at", "by", "title", "goal", "words", "media"] as const) {
        const err = diffField(label, field, bq[field], aq[field])
        if (err) errors.push(err)
      }
      const evErr = validateStuckEvents(bq, aq, ctx.decision)
      if (evErr) errors.push(evErr)
    } else {
      const err = diffObject(
        `quest ${bq.n}`,
        bq as unknown as Record<string, unknown>,
        aq as unknown as Record<string, unknown>,
        { priority: ["state", "title", "goal", "words", "media", "events"] },
      )
      if (err) errors.push(err)
    }
  }

  const newQuests: Quest[] = []
  for (const [id, aq] of aQuests) {
    if (!bQuests.has(id)) newQuests.push(aq)
  }
  if (ctx.decision === "ichor") {
    const matching = newQuests.filter(q => q.project === ctx.ichorProjectId && q.fault === ctx.stuckQuestId)
    if (matching.length === 1) urgentQuest = matching[0]
    for (const q of newQuests) {
      if (q !== urgentQuest) {
        errors.push(`quest ${q.n}: unexpected new quest ${fmtVal(q.title)}`)
      }
    }
  } else {
    for (const q of newQuests) {
      errors.push(`quest ${q.n}: unexpected new quest ${fmtVal(q.title)}`)
    }
  }

  // 2. Tasks: tasks of other quests are wholly the same; done tasks on the stuck quest stay the same;
  //    no tasks added or changed on the stuck quest for ask/wait/ichor.
  const bTasks = indexById(before.docs.task)
  const aTasks = indexById(after.docs.task)
  const stuckNoTaskChanges = ctx.decision === "ask" || ctx.decision === "wait" || ctx.decision === "ichor"
  for (const [id, bt] of bTasks) {
    const at = aTasks.get(id)
    if (bt.quest !== ctx.stuckQuestId) {
      if (!at) { errors.push(`task ${id}: removed`); continue }
      const err = diffObject(`task ${id}`, bt as unknown as Record<string, unknown>, at as unknown as Record<string, unknown>)
      if (err) errors.push(err)
    } else if (stuckNoTaskChanges || bt.state === "done") {
      if (!at) { errors.push(`task ${id}: removed`); continue }
      const err = diffObject(`task ${id}`, bt as unknown as Record<string, unknown>, at as unknown as Record<string, unknown>)
      if (err) errors.push(err)
    }
  }
  for (const [id, at] of aTasks) {
    if (bTasks.has(id)) continue
    if (at.quest !== ctx.stuckQuestId) {
      errors.push(`task ${id}: unexpected new task on quest ${at.quest}`)
    } else if (stuckNoTaskChanges) {
      errors.push(`task ${id}: unexpected new task for decision "${ctx.decision}"`)
    }
  }

  // 3. Workspaces (projects): other workspaces wholly the same;
  //    God's own workspace compares every field except GOD_TURN_PROJECT_FIELDS (`memory` always compared).
  const bProjects = indexById(before.docs.project)
  const aProjects = indexById(after.docs.project)
  for (const [id, bp] of bProjects) {
    const ap = aProjects.get(id)
    const label = `project ${bp.id} (${bp.name})`
    if (!ap) { errors.push(`${label}: removed`); continue }
    const err = diffObject(
      label,
      bp as unknown as Record<string, unknown>,
      ap as unknown as Record<string, unknown>,
      id === ctx.godProjectId
        ? { ignore: GOD_TURN_PROJECT_FIELD_SET, priority: ["memory"] }
        : { priority: ["memory"] },
    )
    if (err) errors.push(err)
  }
  for (const [id, ap] of aProjects) {
    if (!bProjects.has(id)) errors.push(`project ${id} (${ap.name}): unexpected new workspace`)
  }

  // 4. Messages: existing messages unchanged (except wakeNote closing fields);
  //    new messages are only `fixChatId`, plus what Ichor itself writes for the urgent quest.
  const bMessages = indexById(before.docs.message)
  const aMessages = indexById(after.docs.message)
  for (const [id, bm] of bMessages) {
    const am = aMessages.get(id)
    if (!am) { errors.push(`message ${id}: removed`); continue }
    const err = diffObject(
      `message ${id}`,
      bm as unknown as Record<string, unknown>,
      am as unknown as Record<string, unknown>,
      id === ctx.wakeNoteId ? { ignore: WAKE_NOTE_MUTABLE_FIELDS } : undefined,
    )
    if (err) errors.push(err)
  }
  for (const [id, am] of aMessages) {
    if (bMessages.has(id)) continue
    const isFixChat = id === ctx.fixChatId
    const isUrgentIchorMsg = !!urgentQuest
      && am.from === "god"
      && am.quest === urgentQuest.id
      && am.project === urgentQuest.project
    if (!isFixChat && !isUrgentIchorMsg) {
      errors.push(`message ${id}: unexpected new message on project ${am.project}`)
    }
  }

  // 5. Leaders: wholly the same, except when `post()` -> `claim()` assigns a Leader to the urgent quest.
  const bLeaders = indexById(before.docs.leader)
  const aLeaders = indexById(after.docs.leader)
  for (const [id, bl] of bLeaders) {
    const al = aLeaders.get(id)
    const label = `leader ${bl.id} (${bl.name})`
    if (!al) { errors.push(`${label}: removed`); continue }
    if (urgentQuest && urgentQuest.hero === id) {
      const err = diffObject(
        label,
        bl as unknown as Record<string, unknown>,
        al as unknown as Record<string, unknown>,
        { ignore: new Set(["quest"]) },
      )
      if (err) errors.push(err)
      if (al.quest !== bl.quest && al.quest !== urgentQuest.id) {
        errors.push(`${label}: quest changed from ${fmtVal(bl.quest)} to ${fmtVal(al.quest)}`)
      }
    } else {
      const err = diffObject(label, bl as unknown as Record<string, unknown>, al as unknown as Record<string, unknown>)
      if (err) errors.push(err)
    }
  }
  for (const [id, al] of aLeaders) {
    if (bLeaders.has(id)) continue
    const isUrgentRecruit = !!urgentQuest
      && al.id === urgentQuest.hero
      && al.project === urgentQuest.project
      && al.quest === urgentQuest.id
    if (!isUrgentRecruit) {
      errors.push(`leader ${id} (${al.name}): unexpected new leader`)
    }
  }

  // 6. All other non-server collections: wholly the same.
  const handled = new Set<ComparedKind>(["quest", "task", "project", "message", "leader"])
  const exactKinds = COMPARED_KINDS.filter(k => !handled.has(k))
  for (const kind of exactKinds) {
    const bMap = indexById(before.docs[kind] as { id: string }[])
    const aMap = indexById(after.docs[kind] as { id: string }[])
    for (const [id, bd] of bMap) {
      const ad = aMap.get(id)
      if (!ad) { errors.push(`${kind} ${id}: removed`); continue }
      const err = diffObject(`${kind} ${id}`, bd as unknown as Record<string, unknown>, ad as unknown as Record<string, unknown>)
      if (err) errors.push(err)
    }
    for (const [id] of aMap) {
      if (!bMap.has(id)) errors.push(`${kind} ${id}: unexpected new ${kind}`)
    }
  }

  // 7. Bare folder repository: wholly the same.
  const barePaths = new Set([...Object.keys(before.bareFiles), ...Object.keys(after.bareFiles)])
  for (const path of [...barePaths].sort()) {
    const bv = before.bareFiles[path]
    const av = after.bareFiles[path]
    if (bv === undefined) errors.push(`bare repo: file ${JSON.stringify(path)} added`)
    else if (av === undefined) errors.push(`bare repo: file ${JSON.stringify(path)} removed`)
    else if (bv !== av) errors.push(`bare repo: file ${JSON.stringify(path)} changed`)
  }

  return errors
}
