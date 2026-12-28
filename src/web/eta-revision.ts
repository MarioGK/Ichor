/** Page-local comparisons. The first-estimate acknowledgement has its own lifetime. */
import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react"
import { compareEta, etaSnapshot, type EtaRevision, type EtaSnapshot } from "../status/eta-revision.ts"
import type { QuestEta } from "../status.ts"
import { etaSeenRef } from "./eta-seen.ts"
import { useLiveStore, type LiveStore } from "./live.ts"

type Display = { snapshot: EtaSnapshot; order: number; revision?: EtaRevision }
const MAX_DISPLAYS = 256
const displays = new Map<string, Display>()
const listeners = new Set<() => void>()
let sequence = 0

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function publish() {
  for (const listener of listeners) listener()
}

function owner(s: LiveStore) {
  return s.state === "open" && s.me?.role === "owner" && s.me.id !== "ichor-try" ? s.me.id : undefined
}

const questIndexes = new WeakMap<LiveStore["quest"], Map<string, LiveStore["quest"][number]>>()

function workspace(s: LiveStore, id: string) {
  let index = questIndexes.get(s.quest)
  if (!index) {
    index = new Map(s.quest.map(q => [q.id, q]))
    questIndexes.set(s.quest, index)
  }
  const q = index.get(id)
  if (!q || q.small || ["delivered", "stopped", "stuck", "paused"].includes(q.state)) return
  const project = s.projectById.get(q.project) ?? s.project.find(p => p.id === q.project)
  return project && !project.archived ? project.id : undefined
}

// Also expire unmounted quests. The authoritative store can move while an editor freezes the page.
useLiveStore.subscribe((next, prev) => {
  if (owner(next) !== owner(prev)) displays.clear()
  else if (next.quest !== prev.quest || next.project !== prev.project || next.projectById !== prev.projectById) {
    for (const id of displays.keys()) {
      if (!workspace(next, id) || workspace(next, id) !== workspace(prev, id)) displays.delete(id)
    }
  } else return
  publish()
})

function compatible(a: EtaSnapshot, b: EtaSnapshot) {
  const x = a.presentation, y = b.presentation
  return x.start === y.start && x.target === y.target &&
    ((x.middleMin !== undefined && y.middleMin !== undefined) ||
     (x.upperMin !== undefined && y.upperMin !== undefined))
}

function sameDisplay(a: EtaSnapshot, b: EtaSnapshot) {
  return a.at === b.at && compatible(a, b) &&
    a.presentation.middleMin === b.presentation.middleMin && a.presentation.upperMin === b.presentation.upperMin
}

function visible(snapshot: EtaSnapshot, order: number) {
  const id = snapshot.presentation.quest
  const old = displays.get(id)
  if (old && (order <= old.order || snapshot.at < old.snapshot.at)) return
  if (old && sameDisplay(old.snapshot, snapshot)) {
    old.order = order
    return
  }
  const revision = old && compatible(old.snapshot, snapshot)
    ? compareEta(old.snapshot, snapshot) ?? old.revision
    : undefined
  displays.delete(id)
  displays.set(id, { snapshot, order, revision })
  if (displays.size > MAX_DISPLAYS) displays.delete(displays.keys().next().value!)
  publish()
}

export function useEtaRevision(est?: QuestEta): {
  ref: (node: HTMLElement | null) => void
  revision?: EtaRevision
  tracking: boolean
} {
  const id = est?.presentation?.quest
  const text = est?.text
  const snapshot = est && etaSnapshot(est)
  const account = useLiveStore(s => snapshot ? owner(s) : undefined)
  const project = useLiveStore(s => snapshot && id && workspace(s, id))
  const previous = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    const last = id ?? previous.current
    if (!snapshot && last && displays.delete(last)) publish()
    previous.current = id
  }, [id, !!snapshot])

  const ref = useMemo(() => {
    // Legacy numeric estimates can still acknowledge their first text without a clock.
    if (snapshot && (!account || !project)) return () => {}
    let order = 0
    const seen = etaSeenRef(id, "full", text, snapshot && id && account && project ? () => {
      if (!order) return
      const state = useLiveStore.getState()
      if (owner(state) === account && workspace(state, id) === project) visible(snapshot, order)
      order = 0
    } : undefined)
    return (node: HTMLElement | null) => {
      if (node) order = ++sequence
      return seen(node)
    }
  }, [account, project, id, text, snapshot?.at, snapshot?.middleMs, snapshot?.highMs,
    snapshot?.presentation.start, snapshot?.presentation.target, snapshot?.presentation.middleMin,
    snapshot?.presentation.upperMin, snapshot?.reasonAt, snapshot?.reasonBound, snapshot?.longer])

  const read = () => {
    const display = id && account && project && displays.get(id)
    return display && snapshot && sameDisplay(display.snapshot, snapshot) ? display.revision : undefined
  }
  const revision = useSyncExternalStore(subscribe, read, () => undefined)
  return { ref, revision, tracking: Boolean(account && project) }
}
