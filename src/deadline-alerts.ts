import { deadlineForecast } from "./status/deadline-forecast.ts"
import { deletedQuests } from "./deleted-quests.ts"
import { ETA_STEP_MS } from "./eta.ts"
import { formatDeadline } from "./quest-deadline.ts"
import { agentsFit } from "./servers.ts"
import { usual, type Usual } from "./status.ts"
import { all, get, listen, save, saveDeadlineAlert } from "./store.ts"
import type { Quest } from "./types.ts"
import { validZone } from "./when.ts"

type Alert = NonNullable<Quest["deadlineAlert"]>

function warningId(q: Quest, episode: number) {
  const key = JSON.stringify([q.project, q.id, q.deadlineRev, episode])
  return "deadline-alert-" + new Bun.CryptoHasher("sha256").update(key).digest("hex")
}

function warn(q: Quest, alert: Alert) {
  if (!q.deadline || !alert.late || alert.forecastAt === undefined || alert.warnedAt === undefined) return
  const project = get("project", q.project)
  if (!project || project.archived || !validZone(q.deadline.zone)) return
  const id = warningId(q, alert.episode)
  if (get("message", id)) return
  const forecast = formatDeadline({ at: alert.forecastAt, zone: q.deadline.zone })
  const cause = alert.dependencyN ? ` Delayed by Quest #${alert.dependencyN}.` : ""
  save("message", {
    id, project: q.project, at: alert.warnedAt, from: "god", ownerOnly: true,
    notice: { kind: "warning", quest: q.id },
    text: `Quest #${q.n} is forecast to finish at ${forecast}, past its deadline of ${formatDeadline(q.deadline)}.${cause}`,
  })
}

function observe(q: Quest, now: number, forecastAt?: number, dependencyN?: number) {
  const rev = q.deadlineRev
  if (!q.deadline || !rev || get("quest", q.id) !== q || deletedQuests().has(q.id)) return
  const old = q.deadlineAlert?.rev === rev ? q.deadlineAlert : undefined
  let episode = old?.episode ?? 0
  let late = old?.late ?? false
  let warnedAt = old?.warnedAt

  // Either document can reach storage first. A message is also a receipt, even
  // when the server restarted before the quest recorded its new episode.
  for (;;) {
    const receipt = get("message", warningId(q, episode + 1))
    if (!receipt || receipt.project !== q.project || receipt.notice?.quest !== q.id ||
      receipt.notice.kind !== "warning" || !receipt.ownerOnly || receipt.from !== "god") break
    episode++
    late = true
    warnedAt = receipt.at
  }
  if (old?.late && old.episode === episode) {
    warnedAt ??= get("message", warningId(q, episode))?.at ?? now
    warn(q, { ...old, warnedAt })
  }
  if (forecastAt !== undefined) {
    if (forecastAt > q.deadline.at) {
      if (!late) {
        episode++
        warnedAt = now
      }
      late = true
    } else {
      late = false
      warnedAt = undefined
    }
  } else if (!old && !late) return

  const next: Alert = { rev, episode, late, forecastAt, dependencyN: late ? dependencyN : undefined, warnedAt }
  if (old && old.episode === episode && old.late === late && old.forecastAt === forecastAt &&
    old.dependencyN === next.dependencyN && old.warnedAt === warnedAt) return
  const saved = saveDeadlineAlert(q, next)
  if (saved && get("quest", q.id) === saved) warn(saved, next)
}

/** The server observes the same workspace history and available capacity as the owner API. */
export function reconcileDeadlineAlerts(now: number): void {
  const quests = all("quest")
  const targets = quests.filter(q => q.deadline && q.deadlineRev && q.state !== "delivered" && q.state !== "stopped")
  if (!targets.length) return
  const tasks = all("task"), histories = new Map<string, Usual>()
  for (const q of targets) {
    const p = get("project", q.project)
    if (!p || p.archived || q.state === "paused" || q.state === "stuck") {
      observe(q, now)
      continue
    }
    let history = histories.get(p.id)
    if (!history) {
      history = usual(quests.filter(o => o.project === p.id), tasks, p.id, { live: !!p.live, freeSlots: agentsFit(p) })
      histories.set(p.id, history)
    }
    const own = tasks.filter(t => t.quest === q.id).sort((a, b) => a.n - b.n)
    const result = deadlineForecast(q, own, history, { live: !!p.live, now })
    if (result && Number.isFinite(result.forecastAt)) observe(q, now, result.forecastAt, result.dependencyN)
    else observe(q, now)
  }
}

/** Start only after store hydration and load restoration. Coalesce bursts of worker updates. */
export function watchDeadlineAlerts(stopping: () => boolean) {
  let queued = false, running = false
  function run() {
    if (stopping()) return
    running = true
    try { reconcileDeadlineAlerts(Date.now()) }
    finally { running = false }
  }
  listen(c => {
    if (running || queued || !["quest", "task", "server", "project", "settings"].includes(c.kind)) return
    queued = true
    setTimeout(() => { queued = false; run() }, 50)
  })
  function step() {
    run()
    if (!stopping()) setTimeout(step, ETA_STEP_MS - Date.now() % ETA_STEP_MS)
  }
  step()
}
