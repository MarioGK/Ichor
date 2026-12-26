/**
 * One clock for all built-in schedules ("memory", "learn", "threads"): defaults, validation, DST-safe slots,
 * quiet-moment waits with 6-hour fallback, single retry on failure, manual Run now (including owner habits),
 * and Take back dispatch.
 */
import * as care from "./care.ts"
import { wish } from "./god.ts"
import { defaultZone, habitMessageId, parseWhen } from "./habits.ts"
import { all, get, newId, save } from "./store.ts"
import * as threads from "./threads.ts"
import type { Message, Project, Routine, Schedule, ScheduleId, SchedulePlace, When } from "./types.ts"
import { ALL_DAYS, checkWhen, nextRun, validZone } from "./when.ts"

export const SCHEDULE_IDS: readonly ScheduleId[] = ["memory", "learn", "threads"]
export const RETRY_MS = 5 * 60_000
export const FORCE_MS = 6 * 60 * 60_000

const DEFAULT_WHEN: Record<ScheduleId, When> = {
  memory: { days: [...ALL_DAYS], at: "03:00" },
  learn: { days: [...ALL_DAYS], at: "03:30" },
  threads: { days: [...ALL_DAYS], every: 360 },
}

const CARE_KIND: Record<"memory" | "learn", "tidy" | "improve"> = {
  memory: "tidy",
  learn: "improve",
}

/** Replaceable in unit tests so tests never start real models or touch real T3 threads. */
export const scheduleHooks = {
  begin: (p: Project, kind: "tidy" | "improve", opts?: { at?: number }) => care.begin(p, kind, opts),
  clearThreads: (r: Routine) => threads.clearThreads(r),
}

const no = (why: string): never => { throw new Error(why) }
/** Whether care comes here by itself. With "Care at night" off it runs only when the owner presses Run now. */
const byItself = (p: Project) => !p.archived && p.care !== false
const isScheduleId = (v: unknown): v is ScheduleId => typeof v === "string" && (SCHEDULE_IDS as readonly string[]).includes(v)

function normalizePlaces(places?: Record<string, SchedulePlace>): Record<string, SchedulePlace> | undefined {
  if (!places) return undefined
  const out: Record<string, SchedulePlace> = {}
  for (const pid of Object.keys(places).sort()) {
    const pl = places[pid]
    if (!pl) continue
    const next: SchedulePlace = {}
    if (pl.waits) next.waits = { since: pl.waits.since, why: pl.waits.why }
    if (pl.skipped) next.skipped = { at: pl.skipped.at, why: pl.skipped.why }
    if (next.waits || next.skipped) out[pid] = next
  }
  return Object.keys(out).length ? out : undefined
}

function normalizeSchedule(s: Schedule): Schedule {
  const out: Schedule = {
    id: s.id,
    on: s.on,
    tz: s.tz,
    when: s.when,
    from: s.from,
  }
  if (s.slot !== undefined) out.slot = s.slot
  if (s.next !== undefined) out.next = s.next
  if (s.last !== undefined) out.last = s.last
  if (s.said !== undefined) out.said = s.said
  const places = normalizePlaces(s.places)
  if (places) out.places = places
  if (s.keep !== undefined) out.keep = s.keep
  if (s.own !== undefined) out.own = s.own
  return out
}

/** Saves a schedule document only when something actually changed. */
function saveIfChanged(old: Schedule | undefined, next: Schedule): Schedule {
  const clean = normalizeSchedule(next)
  if (old && JSON.stringify(normalizeSchedule(old)) === JSON.stringify(clean)) return old
  return save("schedule", clean)
}

function patchSchedule(id: ScheduleId, fn: (cur: Schedule) => Schedule): Schedule | undefined {
  const cur = get("schedule", id)
  if (!cur) return undefined
  return saveIfChanged(cur, fn(cur))
}

/** Creates the three built-in schedules once when missing. Never overwrites existing ones. */
export function ensureDefaults(now = Date.now()): Schedule[] {
  const tz = defaultZone()
  const out: Schedule[] = []
  for (const id of SCHEDULE_IDS) {
    const cur = get("schedule", id)
    if (cur) { out.push(cur); continue }
    const when = DEFAULT_WHEN[id]
    out.push(save("schedule", {
      id,
      on: true,
      tz,
      when,
      from: now,
      next: nextRun(when, tz, now),
    }))
  }
  return out
}

/** Updates one built-in schedule. Turning on or changing the time sets `from` to `now` so earlier slots never run. */
export function setSchedule(
  x: { id: unknown; on?: unknown; when?: unknown; tz?: unknown },
  now = Date.now(),
): Schedule {
  if (!isScheduleId(x.id)) return no("There is no such schedule.")
  ensureDefaults(now)
  const old = get("schedule", x.id)!
  const on = x.on !== undefined ? (typeof x.on === "boolean" ? x.on : no("That is a yes or a no.")) : old.on
  const tz = x.tz !== undefined ? (validZone(x.tz) ? x.tz : no("That is not a known IANA time zone.")) : old.tz
  const when = x.when !== undefined ? parseWhen(x.when) : old.when

  const scheduleChanged = tz !== old.tz || JSON.stringify(when) !== JSON.stringify(old.when)
  const turnedOn = !old.on && on
  const turnedOff = old.on && !on

  const from = turnedOn || scheduleChanged ? now : old.from
  const slot = turnedOff || turnedOn || scheduleChanged ? undefined : old.slot
  const next = !on ? undefined : (turnedOn || scheduleChanged || old.next === undefined) ? nextRun(when, tz, from) : old.next

  let places = old.places
  if (places && (turnedOff || turnedOn || scheduleChanged)) {
    const kept: Record<string, SchedulePlace> = {}
    for (const [pid, pl] of Object.entries(places)) {
      if (pl.skipped) kept[pid] = { skipped: pl.skipped }
    }
    places = Object.keys(kept).length ? kept : undefined
  }

  return saveIfChanged(old, {
    ...old,
    on,
    tz,
    when,
    from,
    slot,
    next,
    places,
  })
}

/** Computes the active due slot (> from, <= now) and the next upcoming slot (> now). */
function computeSlot(s: Schedule, now: number): { slot?: number; next: number } {
  let cur = s.slot !== undefined && s.slot > s.from && s.slot <= now ? s.slot : s.from
  let slot = s.slot !== undefined && s.slot > s.from && s.slot <= now ? s.slot : undefined

  // Every valid When repeats within 7 days; avoid long walks if now is far ahead of cur.
  if (now - cur > 14 * 86_400_000) cur = now - 10 * 86_400_000

  let next = nextRun(s.when, s.tz, cur)
  while (next <= now) {
    slot = next
    next = nextRun(s.when, s.tz, slot)
  }
  return { slot, next }
}

type SlotStatus = "running" | "done" | "retry" | "gave-up" | "pending"

function slotStatus(project: string, kind: Routine["kind"], slot: number): SlotStatus {
  const inSlot = all("routine").filter(r => r.project === project && r.kind === kind && r.at >= slot)
  if (inSlot.some(r => r.state === "running")) return "running"
  if (inSlot.some(r => r.state === "done" || r.state === "undone")) return "done"
  const fails = inSlot.filter(r => r.state === "failed").length
  if (fails >= 2) return "gave-up"
  if (fails === 1) return "retry"
  return "pending"
}

const isStatusNote = (c: string) => c.startsWith("God's folder ") || c.startsWith("Note: ")

function runSummary(parts: string[]): string {
  const limit = 200
  let text = ""
  for (const part of parts) {
    const next = text ? `${text}; ${part}` : part
    if (next.length > limit) {
      if (text) return text
      const start = part.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "")
      return start.trimEnd() + "…"
    }
    text = next
  }
  return text
}

function failedSummary(why?: string): string {
  return why ? runSummary([`Failed: ${why}`]) : "Failed."
}

function summarizeCareSlot(kind: "tidy" | "improve", since: number, fallback?: Routine): string {
  const rs = all("routine").filter(r => r.kind === kind && r.at >= since && r.state !== "running")
  const list = rs.length ? rs : fallback ? [fallback] : []
  if (!list.length) return "Nothing to do."
  const done = list.filter(r => r.state === "done" || r.state === "undone")
  const real = done.flatMap(r => (r.changes ?? []).filter(c => !isStatusNote(c)))
  if (real.length > 0) {
    if (done.length === 1 && real.length === 1) return runSummary(real)
    return `${real.length} ${real.length === 1 ? "change" : "changes"}.`
  }
  const allNotes = done.flatMap(r => r.changes ?? [])
  if (allNotes.length === 1) return runSummary(allNotes)
  if (done.length) {
    if (kind === "improve") return "Nothing new to learn."
    if (done.every(r => r.why)) return "Nothing to do."
    return "Nothing had to change."
  }
  const lastFail = list.sort((a, b) => b.at - a.at)[0]
  return failedSummary(lastFail?.why)
}

function summarizeThreads(r: Routine): string {
  if (r.state === "failed") return failedSummary(r.why)
  return runSummary(r.changes?.length ? r.changes : [r.why || "Nothing to do."])
}

function advanceSlot(id: ScheduleId, now: number): number | undefined {
  const s = get("schedule", id)
  if (!s || !s.on || !validZone(s.tz) || checkWhen(s.when)) return undefined
  const { slot, next } = computeSlot(s, now)

  let places = s.places ? { ...s.places } : undefined

  if (id === "memory" || id === "learn") {
    const kind = CARE_KIND[id]
    const active = all("project").filter(byItself)
    const activeIds = new Set(active.map(p => p.id))

    // Drop stale active waits for workspaces that are archived, removed or have care switched off.
    if (places) {
      for (const pid of Object.keys(places)) {
        if (!activeIds.has(pid) && places[pid]?.waits) {
          const { skipped } = places[pid]!
          if (skipped) places[pid] = { skipped }
          else delete places[pid]
        }
      }
    }

    // When a newer slot arrives before an older slot finished for a workspace, record it as skipped with time and reason.
    const movedPastOldSlot = s.slot !== undefined && slot !== undefined && slot > s.slot
    const missedWhileAway = s.slot === undefined && s.next !== undefined && slot !== undefined && s.next < slot
    if (movedPastOldSlot || missedWhileAway) {
      const prevSlot = movedPastOldSlot ? s.slot! : s.next!
      places ??= {}
      for (const p of active) {
        const st = slotStatus(p.id, kind, prevSlot)
        const prev = places[p.id]
        if (st !== "done" && st !== "gave-up" && st !== "running") {
          const why = prev?.waits?.why
            ?? (missedWhileAway
              ? "Ichor was away until the next run."
              : st === "retry"
                ? "Failed earlier and did not finish before the next run."
                : "Could not run before the next run.")
          places[p.id] = { skipped: { at: now, why } }
        } else if (prev?.waits) {
          if (prev.skipped) places[p.id] = { skipped: prev.skipped }
          else delete places[p.id]
        }
      }
    }
  }

  saveIfChanged(s, { ...s, slot, next, places })
  return slot
}

function setWait(id: "memory" | "learn", projectId: string, now: number, why: string) {
  patchSchedule(id, s => {
    const prev = s.places?.[projectId]
    const since = prev?.waits?.since ?? now
    if (prev?.waits?.since === since && prev.waits.why === why) return s
    return {
      ...s,
      places: {
        ...s.places,
        [projectId]: { ...(prev?.skipped ? { skipped: prev.skipped } : {}), waits: { since, why } },
      },
    }
  })
}

function clearWait(id: "memory" | "learn", projectId: string, last: number, said: string) {
  patchSchedule(id, s => {
    const prev = s.places?.[projectId]
    let places = s.places
    if (prev?.waits) {
      places = { ...s.places }
      if (prev.skipped) places[projectId] = { skipped: prev.skipped }
      else delete places[projectId]
    }
    return { ...s, last: Math.max(s.last ?? 0, last), said, places }
  })
}

function recordNothingToDo(id: "memory" | "learn", p: Project, kind: "tidy" | "improve", now: number, why: string, slot?: number): Routine {
  const r = save("routine", { id: newId(), project: p.id, kind, state: "done", at: now, ended: now, changes: [], why })
  care.pruneRoutines(p.id, kind)
  clearWait(id, p.id, now, summarizeCareSlot(kind, slot ?? now, r))
  return r
}

async function stepCareWorkspace(id: "memory" | "learn", slot: number, projectId: string, now: number): Promise<void> {
  const kind = CARE_KIND[id]
  const p = get("project", projectId)
  if (!p || !byItself(p)) return

  const st = slotStatus(p.id, kind, slot)
  if (st === "done" || st === "running" || st === "gave-up") return

  const sched = get("schedule", id)
  const waitedSince = sched?.places?.[p.id]?.waits?.since ?? slot
  const force = now - waitedSince >= FORCE_MS

  const busy = care.idle(p, { force })
  if (busy) {
    setWait(id, p.id, now, busy)
    return
  }

  const nothingWhy = care.nothing(p, kind)
  if (nothingWhy) {
    recordNothingToDo(id, p, kind, now, nothingWhy, slot)
    return
  }

  if (!care.ownServer(p)) {
    setWait(id, p.id, now, "No own server has room")
    return
  }

  // Clear active wait as the run begins; if it fails once, the next look() retries it in the same slot.
  patchSchedule(id, s => {
    const prev = s.places?.[p.id]
    if (!prev?.waits) return s
    const places = { ...s.places }
    if (prev.skipped) places[p.id] = { skipped: prev.skipped }
    else delete places[p.id]
    return { ...s, places }
  })

  try {
    const { routine, done } = scheduleHooks.begin(p, kind, { at: now })
    const res = (await done) ?? get("routine", routine.id) ?? routine
    clearWait(id, p.id, now, summarizeCareSlot(kind, slot, res))
  } catch (e) {
    const why = String(e instanceof Error ? e.message : e).slice(0, 300)
    const r = save("routine", { id: newId(), project: p.id, kind, state: "failed", at: now, ended: now, why })
    care.pruneRoutines(p.id, kind)
    clearWait(id, p.id, now, summarizeCareSlot(kind, slot, r))
  }
}

async function runThreads(now: number, slot?: number): Promise<Routine> {
  if (all("routine").some(r => r.kind === "threads" && r.state === "running")) {
    return no("Clearing threads is already under way.")
  }
  const r = save("routine", { id: newId(), project: "", kind: "threads", state: "running", at: now })
  care.pruneRoutines("", "threads")
  let final: Routine
  try {
    const res = await scheduleHooks.clearThreads(r)
    const ended = Math.max(Date.now(), now)
    final = save("routine", { ...(get("routine", r.id) ?? r), state: "done", ended, ...res })
  } catch (e) {
    const ended = Math.max(Date.now(), now)
    final = save("routine", {
      ...(get("routine", r.id) ?? r),
      state: "failed",
      ended,
      why: String(e instanceof Error ? e.message : e).slice(0, 300),
    })
  }
  care.pruneRoutines("", "threads")
  const finishedAt = final.ended ?? Math.max(Date.now(), now)
  patchSchedule("threads", s => ({
    ...s,
    last: Math.max(s.last ?? 0, slot !== undefined ? now : finishedAt),
    said: summarizeThreads(final),
  }))
  return final
}

async function stepThreads(slot: number, now: number): Promise<void> {
  const st = slotStatus("", "threads", slot)
  if (st === "done" || st === "running" || st === "gave-up") return
  await runThreads(now, slot)
}

/** One clock step across all built-in schedules. Tests may call this with any timestamp `now`. */
export async function look(now = Date.now()): Promise<void> {
  ensureDefaults(now)

  const careTask = (async () => {
    const readyCare: { id: "memory" | "learn"; slot: number }[] = []
    for (const id of ["memory", "learn"] as const) {
      const slot = advanceSlot(id, now)
      if (slot !== undefined) readyCare.push({ id, slot })
    }
    if (!readyCare.length) return
    const active = all("project").filter(byItself).sort((a, b) => a.id.localeCompare(b.id))
    if (!active.length) {
      for (const { id, slot } of readyCare) {
        patchSchedule(id, s => (s.last !== undefined && s.last >= slot ? s : { ...s, last: now, said: "Nothing to do." }))
      }
      return
    }
    // One run at a time per workspace; different workspaces may run side by side.
    await Promise.all(active.map(async p => {
      for (const { id, slot } of readyCare) {
        await stepCareWorkspace(id, slot, p.id, now)
      }
    }))
  })()

  // The threads job never waits for care.
  const threadsTask = (async () => {
    const slot = advanceSlot("threads", now)
    if (slot !== undefined) await stepThreads(slot, now)
  })()

  await Promise.all([careTask, threadsTask])
}

/** Runs one built-in schedule or an owner habit ("habit:<id>") right now. */
export function runNow(id: string, project?: string): Routine | Routine[] | Message {
  const now = Date.now()
  if (id.startsWith("habit:")) {
    const habitId = id.slice("habit:".length)
    const h = get("habit", habitId) ?? no("There is no such routine.")
    const p = get("project", h.project) ?? no("There is no such workspace.")
    if (p.archived) return no("This workspace is archived. Bring it back first.")
    const prevOpen = (h.last !== undefined && get("message", habitMessageId(h.id, h.last))?.note === "open")
      || all("message").some(m => m.habit === h.id && m.note === "open")
    if (prevOpen) return no("The last run of this routine is still open on the God's board.")
    const msg = wish(p, { id: newId(), text: h.text, by: h.by, habit: h.id })
    save("habit", { ...h, last: now, skipped: undefined })
    return msg
  }

  if (!isScheduleId(id)) return no("There is no such schedule.")
  ensureDefaults(now)

  if (id === "threads") {
    if (all("routine").some(r => r.kind === "threads" && r.state === "running")) {
      return no("Clearing threads is already under way.")
    }
    const r = save("routine", { id: newId(), project: "", kind: "threads", state: "running", at: now })
    care.pruneRoutines("", "threads")
    void (async () => {
      let final: Routine
      try {
        const res = await scheduleHooks.clearThreads(r)
        const ended = Math.max(Date.now(), now)
        final = save("routine", { ...(get("routine", r.id) ?? r), state: "done", ended, ...res })
      } catch (e) {
        const ended = Math.max(Date.now(), now)
        final = save("routine", {
          ...(get("routine", r.id) ?? r),
          state: "failed",
          ended,
          why: String(e instanceof Error ? e.message : e).slice(0, 300),
        })
      }
      care.pruneRoutines("", "threads")
      patchSchedule("threads", s => ({ ...s, last: Math.max(s.last ?? 0, final.ended ?? now), said: summarizeThreads(final) }))
    })().catch(e => console.error("Thread cleanup failed", e))
    return r
  }

  const kind = CARE_KIND[id]
  const launchOne = (p: Project): Routine => {
    if (p.archived) return no("This workspace is archived. Bring it back first.")
    if (all("routine").some(r => r.project === p.id && r.state === "running")) return no("A routine of this workspace runs already.")
    const nothingWhy = care.nothing(p, kind)
    if (nothingWhy) return recordNothingToDo(id, p, kind, now, nothingWhy)
    const { routine, done } = scheduleHooks.begin(p, kind, { at: now })
    done.then(res => {
      const final = res ?? get("routine", routine.id) ?? routine
      clearWait(id, p.id, final.ended ?? Math.max(Date.now(), now), summarizeCareSlot(kind, now, final))
    }).catch(e => console.error("A scheduled care run failed", e))
    return routine
  }

  if (project !== undefined) {
    const p = get("project", project) ?? no("There is no such workspace.")
    return launchOne(p)
  }

  const active = all("project").filter(p => !p.archived).sort((a, b) => a.id.localeCompare(b.id))
  if (!active.length) return no("There is no active workspace.")
  const started: Routine[] = []
  let lastError: string | undefined
  for (const p of active) {
    try { started.push(launchOne(p)) } catch (e) { lastError = e instanceof Error ? e.message : String(e) }
  }
  if (!started.length) return no(lastError ?? "Nothing could start right now.")
  return started
}

/** Takes back a routine: sends tidy/improve/fresh to care.undo and threads to takeBackThreads. */
export async function takeBack(routineId: string): Promise<Routine> {
  const r = get("routine", routineId) ?? no("There is no such routine.")
  if (r.kind === "threads") return await threads.takeBackThreads(r)
  return await care.undo(r)
}

function nextSleepMs(now = Date.now()): number {
  let wait = RETRY_MS
  for (const id of SCHEDULE_IDS) {
    const s = get("schedule", id)
    if (s?.on && s.next !== undefined && s.next > now) {
      wait = Math.min(wait, Math.max(5_000, s.next - now))
    }
  }
  return wait
}

/** Background loop started alongside the other loops in main.ts. */
export async function schedules(): Promise<never> {
  ensureDefaults()
  for (;;) {
    await look().catch(e => console.error("Schedules:", e))
    await Bun.sleep(nextSleepMs())
  }
}
