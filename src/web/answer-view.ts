import { createContext, useContext } from "react"
import { createStore, useStore, type StoreApi } from "zustand"
import { activeAnswer, endAnswer, subscribeAnswer } from "./answer-session.ts"
import type { LiveStore } from "./live.ts"

/** Background hosts (notifications, uploads, etc.) always read the incoming documents. */
export const BackgroundLive = createContext(false)

export function answerView(source: StoreApi<LiveStore>) {
  const page = createStore<LiveStore>((_, get, api) => {
    api.getInitialState = get
    return source.getState()
  })

  // Keep the actual objects and ordering the editor opened on, even across a full hello.
  // Start has no visible effect. Ending publishes the latest snapshot in one operation.
  subscribeAnswer(() => {
    if (!activeAnswer()) page.setState(source.getState(), true)
    else if (page.getState().snap === source.getState().snap) {
      // The live store updates snap.task in place for task-only frames.
      page.setState({ snap: { ...page.getState().snap } })
    }
  })
  source.subscribe((next, previous) => {
    const answer = activeAnswer()
    if (!answer) return page.setState(next, true)
    const shown = page.getState()
    if (next.state === "locked" || next.state === "nogod" || !next.seen ||
        next.me?.id !== shown.me?.id || next.me?.role !== shown.me?.role ||
        (next.project !== previous.project && shown.project.some(p => !next.projectById.has(p.id) || p.projectOwner !== next.projectById.get(p.id)?.projectOwner))) {
      endAnswer(answer.key)
      return
    }

    let { project, projectById } = shown
    if (next.project !== previous.project && project.some(p => p.archived !== next.projectById.get(p.id)?.archived)) {
      project = project.map(p => {
        const archived = next.projectById.get(p.id)?.archived
        return archived === p.archived ? p : { ...p, archived }
      })
      projectById = new Map(project.map(p => [p.id, p]))
    }
    // Each hello reconstructs me. Keep the page and chat stream subscribed to the
    // same person while read positions and delivery watermarks advance in the background.
    const me = next.me?.name === shown.me?.name && next.me?.email === shown.me?.email &&
      next.me?.at === shown.me?.at ? shown.me : next.me
    const { state, outage, wrong, note, store, update } = next
    if (project === shown.project && state === shown.state && outage === shown.outage &&
        me === shown.me && wrong === shown.wrong && note === shown.note &&
        store === shown.store && update === shown.update) return
    const patch = { project, state, outage, me, wrong, note, store, update }
    page.setState({ ...patch, projectById, snap: { ...shown.snap, ...patch, task: shown.task } })
  })

  function useView(): LiveStore
  function useView<T>(selector: (s: LiveStore) => T): T
  function useView<T>(selector?: (s: LiveStore) => T) {
    return useStore<StoreApi<LiveStore>, T | LiveStore>(useContext(BackgroundLive) ? source : page, selector ?? ((s: LiveStore) => s))
  }
  // Imperative reads, writes and subscriptions always target the authoritative store.
  return Object.assign(useView, source)
}
