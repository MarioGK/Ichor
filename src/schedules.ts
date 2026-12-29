/**
 * One clock for all built-in schedules ("memory", "learn", "threads"): defaults, validation, DST-safe slots,
 * quiet-moment waits with 6-hour fallback, single retry on failure, manual Run now (including owner habits),
 * and Take back dispatch.
 */
import * as care from "./care.ts"
import { wish } from "./god.ts"
import { defaultZone, habitMessageId, parseWhen } from "./habits.ts"
import { scheduleModel } from "./schedule-model.ts"
import { interrupt, original, recoveries, slotStatus, type Launch, type Recovery } from "./schedule-recovery.ts"
import { all, get, newId, save } from "./store.ts"
import { progressFor } from "./thread-progress.ts"
import * as threads from "./threads.ts"
import type { Message, Project, Routine, Schedule, ScheduleId, SchedulePlace, When } from "./types.ts"
import { ALL_DAYS, checkWhen, nextRun, validZone } from "./when.ts"
import { waitUpTo } from "./wait-up-to.ts"

export const SCHEDULE_IDS: readonly ScheduleId[] = ["memory", "learn", "threads"]
export const RETRY_MS = 5 * 60_000
export const FORCE_MS = 6 * 60 * 60_000

export const DEFAULT_WHEN: Record<ScheduleId, When> = {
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
  begin: (p: Project, kind: "tidy" | "improve", opts?: { at?: number } & Partial<Launch>, previous?: Routine) =>
    care.begin(p, kind, opts, { previous }),
  clearThreads: (r: Routine, paused?: () => boolean) => threads.clearThreads(r, { paused }),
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
  if (s.model !== undefined && s.id !== "threads") out.model = s.model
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

/** Missing schedules start paused. Only an explicit opt-in schedules a run. Never overwrites existing ones. */
export function ensureDefaults(now = Date.now()): Schedule[] {
  const tz = defaultZone()
  const out: Schedule[] = []
  for (const id of SCHEDULE_IDS) {
    const cur = get("schedule", id)
    if (cur) { out.push(cur); continue }
    const when = DEFAULT_WHEN[id]
    out.push(save("schedule", {
      id,
      on: false,
      tz,
      when,
      from: now,
    }))
  }
  return out
}

/** Updates one built-in schedule. Turning on or changing the time sets `from` to `now` so earlier slots never run. */
export function setSchedule(
  x: { id: unknown; on?: unknown; when?: unknown; tz?: unknown; model?: unknown },
  now = Date.now(),
): Schedule {
  if (!isScheduleId(x.id)) return no("There is no such schedule.")
  ensureDefaults(now)
  const old = get("schedule", x.id)!
  if (x.id === "threads" && x.model != null) return no("Clearing threads does not use a model.")
  const model = x.id === "threads" ? undefined : scheduleModel(x.model, old.model)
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
    model,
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
  const rs = all("routine").filter(r => r.kind === kind && (r.slot ?? r.at) >= since && r.state !== "running" && r.state !== "interrupted")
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
    if (s.last !== undefined && s.last > last) return { ...s, places }
    return { ...s, last, said, places }
  })
}

function recordNothingToDo(id: "memory" | "learn", p: Project, kind: "tidy" | "improve", now: number, why: string, launch: Launch): Routine {
  const r = save("routine", { id: newId(), project: p.id, kind, ...launch, state: "done", at: now, ended: now, changes: [], why })
  care.pruneRoutines(p.id, kind)
  clearWait(id, p.id, now, summarizeCareSlot(kind, launch.slot, r))
  return r
}

async function stepCareWorkspace(id: "memory" | "learn", launch: Launch, projectId: string, now: number, recovery?: Routine): Promise<void> {
  const kind = CARE_KIND[id]
  const { slot, manual } = launch
  const p = get("project", projectId)
  if (schedulesStopping || !p || p.archived || (!manual && !byItself(p))) return
  const sched = get("schedule", id)
  let previous = recovery
  if (!recovery) {
    if (!sched?.on || sched.slot !== slot) return
    const st = slotStatus(p.id, kind, slot)
    if (st !== "pending" && st !== "retry") return
    // A failed manual run can also satisfy this slot. Absence of a pin is itself a snapshot.
    if (st === "retry") previous = all("routine").find(r => r.project === p.id && r.kind === kind
      && r.state === "failed" && (r.slot ?? r.at) >= slot)
    launch = { ...launch, routineModel: previous ? previous.routineModel : sched.model }
  } else if (recovery.routineLaunch || (recovery.run && !recovery.run.ended)) {
    await care.resumeInterrupted(recovery)
    return
  }

  const waitedSince = sched?.places?.[p.id]?.waits?.since ?? slot
  const force = manual || now - waitedSince >= FORCE_MS
  const busy = care.idle(p, { force })
  if (busy) {
    setWait(id, p.id, now, busy)
    return
  }

  const nothingWhy = care.nothing(p, kind)
  if (nothingWhy) {
    recordNothingToDo(id, p, kind, now, nothingWhy, launch)
    return
  }

  const wait = care.placementWait(p, launch.routineModel, { previous })
  if (wait) {
    setWait(id, p.id, now, wait)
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

  await beginCare(id, p, launch, now, previous).done
}

function beginCare(id: "memory" | "learn", p: Project, launch: Launch, now: number, previous?: Routine) {
  const { routine, done } = scheduleHooks.begin(p, CARE_KIND[id], { at: now, ...launch }, previous)
  return { routine, done: finishCare(id, routine, done, launch, now) }
}

async function finishCare(id: "memory" | "learn", routine: Routine, done: Promise<Routine | undefined>, launch: Launch, now: number) {
  const kind = CARE_KIND[id]
  const { slot, manual } = launch
  let final: Routine
  try {
    final = (await done) ?? get("routine", routine.id) ?? routine
  } catch (e) {
    const cur = get("routine", routine.id)
    if (cur?.state !== "running") return
    final = save("routine", { ...cur, state: "failed", ended: Math.max(Date.now(), now), why: reason(e) })
    care.pruneRoutines(routine.project, kind)
  }
  if (final.state !== "done" && final.state !== "failed") return
  const said = final.state === "failed" ? failedSummary(final.why) : summarizeCareSlot(kind, slot, final)
  clearWait(id, routine.project, manual ? final.ended ?? now : now, said)
}

const reason = (e: unknown) => String(e instanceof Error ? e.message : e).slice(0, 300)
const clearing = () => !!threadRun || all("routine").some(r => r.kind === "threads" && r.state === "running")

let schedulesStopping = false
let threadRun: { id: string; done: Promise<void> } | undefined

/** Keep the process alive briefly for cleanup. Any unfinished cleanup remains recoverable after deployment. */
export async function drainSchedules(ms = 5_000) {
  schedulesStopping = true
  const active = threadRun
  if (!active) return
  await waitUpTo(active.done.catch(() => {}), ms)
  const r = get("routine", active.id)
  if (r?.state === "running") interrupt(r, Date.now(), true)
}

function beginThreads(now: number, launch: Launch, source?: Routine) {
  if (schedulesStopping) return no("Ichor is restarting. Try again in a moment.")
  if (clearing()) return no("Clearing threads is already under way.")
  const id = newId()
  const routine = save("routine", {
    id, project: "", kind: "threads", state: "running", at: now, ...launch,
    ...(source && { resumes: source.id }), threadProgress: progressFor(id, source),
  })
  care.pruneRoutines("", "threads")
  const active = Promise.withResolvers<void>()
  threadRun = { id, done: active.promise }
  void finishThreads(routine).then(active.resolve, active.reject)
  return { routine, done: active.promise }
}

async function finishThreads(r: Routine) {
  let result: Partial<Routine>
  try {
    result = { state: "done", ...await scheduleHooks.clearThreads(r, () => get("routine", r.id)?.state !== "running") }
  } catch (e) {
    result = { state: "failed", why: reason(e) }
  } finally {
    // Startup recovery can interrupt the record while its hook still owns remote operations.
    if (threadRun?.id === r.id) threadRun = undefined
  }
  const cur = get("routine", r.id)
  if (cur?.state !== "running") return
  const ended = Math.max(Date.now(), r.at)
  const final = save("routine", { ...cur, ...result, ended })
  care.pruneRoutines("", "threads")
  patchSchedule("threads", s => ({
    ...s, last: Math.max(s.last ?? 0, r.manual ? ended : r.at), said: summarizeThreads(final),
  }))
}

// No await between checking ownership and saving the new running record.
async function recover({ id, source, launch, due }: Recovery, now: number) {
  if (due > now || get("routine", source.id) !== source) return
  if (id === "threads") {
    if (!clearing()) await beginThreads(now, launch, source).done
  } else {
    await stepCareWorkspace(id, launch, source.project, now, source)
  }
}

/** One clock step across all built-in schedules. Tests may call this with any timestamp `now`. */
export async function look(now = Date.now()): Promise<void> {
  if (schedulesStopping) return
  ensureDefaults(now)

  care.checkPending(now)
  const waiting = recoveries()
  const retries = waiting.map(job => recover(job, now))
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
        if (waiting.some(job => job.id === id && job.source.project === p.id)) continue
        await stepCareWorkspace(id, original(slot), p.id, now)
      }
    }))
  })()

  // The threads job never waits for care.
  const threadsTask = (async () => {
    const slot = advanceSlot("threads", now)
    if (slot === undefined || waiting.some(job => job.id === "threads") || clearing()) return
    const st = slotStatus("", "threads", slot)
    if (st !== "pending" && st !== "retry") return
    const prior = st === "retry" ? all("routine").find(r => r.kind === "threads" && !r.manual
      && r.state === "failed" && (r.slot ?? r.at) === slot) : undefined
    await beginThreads(now, original(slot), prior).done
  })()

  await Promise.all([careTask, threadsTask, ...retries])
}

/** Runs one built-in schedule or an owner habit ("habit:<id>") right now. */
export function runNow(id: string, project?: string): Routine | Routine[] | Message {
  if (schedulesStopping) return no("Ichor is restarting. Try again in a moment.")
  const now = Date.now()
  if (id.startsWith("habit:")) {
    const habitId = id.slice("habit:".length)
    const h = get("habit", habitId) ?? no("There is no such routine.")
    const p = get("project", h.project) ?? no("There is no such workspace.")
    if (p.archived) return no("This workspace is archived. Bring it back first.")
    const prevOpen = (h.last !== undefined && get("message", habitMessageId(h.id, h.last))?.note === "open")
      || all("message").some(m => m.habit === h.id && m.note === "open")
    if (prevOpen) return no("The last run of this routine is still open on the God's board.")
    const msg = wish(p, { id: newId(), text: h.text, by: h.by, habit: h.id, manualHabit: true, routineModel: h.model })
    save("habit", { ...h, last: now, skipped: undefined })
    return msg
  }

  if (!isScheduleId(id)) return no("There is no such schedule.")
  ensureDefaults(now)

  const launch = original(now, true)
  if (id === "threads") {
    const { routine, done } = beginThreads(now, launch)
    done.catch(e => console.error("Thread cleanup failed", e))
    return routine
  }

  launch.routineModel = get("schedule", id)?.model
  const kind = CARE_KIND[id]
  const launchOne = (p: Project): Routine => {
    if (p.archived) return no("This workspace is archived. Bring it back first.")
    if (all("routine").some(r => r.project === p.id && r.state === "running")) return no("A routine of this workspace runs already.")
    const nothingWhy = care.nothing(p, kind)
    if (nothingWhy) return recordNothingToDo(id, p, kind, now, nothingWhy, launch)
    const { routine, done } = beginCare(id, p, launch, now)
    done.catch(e => console.error("A scheduled care run failed", e))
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
  for (const { due } of recoveries()) {
    wait = Math.min(wait, Math.max(5_000, due - now))
  }
  for (const id of SCHEDULE_IDS) {
    const s = get("schedule", id)
    if (s?.on && s.next !== undefined && s.next > now) {
      wait = Math.min(wait, Math.max(5_000, s.next - now))
    }
  }
  return wait
}

/** Background loop started alongside the other loops in main.ts. */
export async function schedules(): Promise<void> {
  ensureDefaults()
  while (!schedulesStopping) {
    // Running records guard overlapping ticks while unrelated jobs are still awaiting their agents.
    void look().catch(e => console.error("Schedules:", e))
    await Bun.sleep(nextSleepMs())
  }
}
