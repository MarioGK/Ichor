import { all, generation } from "./store.ts"
import { sending } from "./thread-sending.ts"
import { liveSnapshot, type StoreThreads } from "./threads.ts"

function routineEvidence() {
  return JSON.stringify(all("routine").flatMap(r => {
    const personal = r.threads?.filter(item => item.own).map(item => item.thread)
    if (!r.run && !r.pendingThread && !personal?.length && r.kind === "threads") return []
    const run = r.run && [r.run.thread, r.run.server, r.run.branch, r.run.repo, !!r.run.ended]
    return [[r.id, r.kind, r.state, r.project, run, r.pendingThread?.thread, personal]]
  }))
}

export function questSnapshot(questId: string) {
  let cached: StoreThreads | undefined
  let projects = -1, quests = -1, tasks = -1, routines = -1
  let evidence = "", sends = ""
  return () => {
    const currentSends = JSON.stringify([...sending.keys()])
    const currentEvidence = routines === generation("routine") ? evidence : routineEvidence()
    if (!cached || projects !== generation("project") || quests !== generation("quest") ||
        tasks !== generation("task") || sends !== currentSends || evidence !== currentEvidence) {
      cached = liveSnapshot(undefined, { questId })
      projects = generation("project")
      quests = generation("quest")
      tasks = generation("task")
      evidence = currentEvidence
      sends = currentSends
    }
    routines = generation("routine")
    return cached
  }
}
