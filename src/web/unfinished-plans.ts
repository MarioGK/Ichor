/** One private directory request for all mounted plan shortcuts. Never add the result to shared documents. */
import { useSyncExternalStore } from "react"
import type { PlanSummary } from "../plan-draft.ts"
import type { Project, User } from "../types.ts"
import { useLiveStore, type State } from "./live.ts"
import { planRequest } from "./planning.ts"

export const planStatus: Record<PlanSummary["status"], string> = {
  question: "Waiting for you", busy: "Thinking", retry: "Retry needed", review: "Ready to review", draft: "Draft", starting: "Starting",
}

type View = {
  contextKey: string
  plans: PlanSummary[]
  loading: boolean
  error?: string
  refresh: () => void
}
type Scope = { key: string; projects: Set<string>; owner: boolean }
const empty: View = { contextKey: "", plans: [], loading: false, refresh: refreshUnfinishedPlans }
let view = empty
let generation = 0
let hidden = false
const listeners = new Set<() => void>()
let stop: (() => void) | undefined

export function canPlanIn(me: User | undefined, p: Project) {
  return !!me?.id && !("trying" in me && me.trying) && !p.archived &&
    (me.role === "owner" || (me.role === "member" && !!p.members?.includes(me.id)))
}

export function planScope({ me, project, state, hellos, readOnlySession }: Pick<State,
  "me" | "project" | "state" | "hellos" | "readOnlySession">): Scope | undefined {
  if (state !== "open" || readOnlySession || !me) return
  const owner = me.role === "owner"
  const active = project.filter(p => canPlanIn(me, p))
  if (!active.length) return
  const rights = active.map(p => [p.id, p.peopleRev ?? 0, !!(p.projectOwner || p.owners?.includes(me.id))] as const)
  rights.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  return { key: JSON.stringify([me.id, me.role, hellos, rights]), projects: new Set(active.map(p => p.id)), owner }
}

function visible(rows: PlanSummary[], scope: Scope): PlanSummary[] {
  const plans: PlanSummary[] = []
  const seen = new Set<string>()
  for (const d of rows) {
    if (!d || typeof d.id !== "string" || !/^[a-f0-9]{24}$/.test(d.id) || seen.has(d.id) ||
        !Number.isFinite(d.updated) || !Array.isArray(d.projects) || !d.projects.length || d.projects.length > 12 ||
        (!scope.owner && d.projects.length !== 1) || new Set(d.projects).size !== d.projects.length ||
        !d.projects.every(id => scope.projects.has(id))) continue
    const question = typeof d.question === "string" ? d.question.trim() : ""
    // An older server may ignore the opt-in field during a rolling update.
    const status = d.status ?? (question ? "question" : undefined)
    const title = (typeof d.title === "string" && d.title.trim()) || question
    if (!title || !status || !Object.hasOwn(planStatus, status) ||
        (status === "question" && !question)) continue
    const { questionCount } = d
    plans.push({
      id: d.id, projects: d.projects, updated: d.updated, title, status,
      ...(status === "question" && { question }),
      ...(status === "question" && questionCount !== undefined && Number.isSafeInteger(questionCount) && questionCount > 1 && { questionCount }),
    })
    seen.add(d.id)
  }
  return plans
}

function publish(next: View) {
  view = next
  for (const notify of listeners) notify()
}

let followUp: ReturnType<typeof setTimeout> | undefined

function load(force = false, background = false) {
  const scope = !hidden && listeners.size ? planScope(useLiveStore.getState()) : undefined
  if (!force && view.contextKey === (scope?.key ?? "")) return
  clearTimeout(followUp)
  const request = ++generation
  if (!scope) return publish(empty)
  const clean = { ...empty, contextKey: scope.key }
  if (!background || view.contextKey !== scope.key) publish({ ...clean, loading: true })
  // Coalesce same-turn mounts and invalidations, including React's development remount.
  queueMicrotask(async () => {
    if (request !== generation) return
    try {
      const rows = await planRequest({ action: "resume", include: "unfinished" })
      if (request === generation && planScope(useLiveStore.getState())?.key === scope.key) {
        const plans = visible(rows, scope)
        // A turn can finish after the editor closes. Share one read across all shortcuts,
        // keeping the open list and focus in place while the same account waits.
        if (!document.hidden && plans.some(p => p.status === "busy" || p.status === "starting")) {
          followUp = setTimeout(() => {
            if (!document.hidden) load(true, true)
          }, 5000)
        }
        publish({ ...clean, plans })
      }
    } catch {
      if (request === generation && planScope(useLiveStore.getState())?.key === scope.key) {
        publish({ ...clean, error: "Couldn’t load your plans." })
      }
    }
  })
}

export function refreshUnfinishedPlans() {
  if (listeners.size) load(true)
}

function hidePage() {
  hidden = true
  load()
}
function showPage(e: PageTransitionEvent) {
  if (!e.persisted) return
  hidden = false
  load()
}
function tabChanged() {
  if (!document.hidden) refreshUnfinishedPlans()
}

function subscribe(notify: () => void) {
  listeners.add(notify)
  if (listeners.size === 1) {
    stop = useLiveStore.subscribe((s, prev) => {
      if (s.me !== prev.me || s.state !== prev.state || s.hellos !== prev.hellos
          || s.readOnlySession !== prev.readOnlySession || s.project !== prev.project) load()
    })
    window.addEventListener("pagehide", hidePage)
    window.addEventListener("pageshow", showPage)
    document.addEventListener("visibilitychange", tabChanged)
    load()
  }
  return () => {
    listeners.delete(notify)
    if (listeners.size) return
    stop?.()
    stop = undefined
    window.removeEventListener("pagehide", hidePage)
    window.removeEventListener("pageshow", showPage)
    document.removeEventListener("visibilitychange", tabChanged)
    hidden = false
    load(true)
  }
}

const inactive = () => () => {}
const none = () => empty
const current = () => view
export function useUnfinishedPlans(enabled = true) {
  return useSyncExternalStore(enabled ? subscribe : inactive, enabled ? current : none, none)
}
