/** Middle area of the Blood Atlas: placeholder list of open quests until the map canvas is drawn here. */
import { memo, useMemo } from "react"
import { say, type Status } from "../../status.ts"
import type { Project, Quest, Task } from "../../types.ts"
import { useAllTasks, useLive } from "../live.ts"
import { NowNext } from "../now.tsx"
import { questPath } from "../quest.tsx"
import { mark, over, State } from "../ui.tsx"

type OpenPlace = {
  quest: Quest
  status: Status
}

const GROUP_RANK: Record<Status["group"], number> = { you: 0, run: 1, wait: 2, done: 3 }

export function openPlaces(project: Project, quests: Quest[], tasks: Task[], now?: number): { open: OpenPlace[]; delivered: number } {
  const mine = quests.filter(q => q.project === project.id)
  const tasksByQuest = new Map<string, Task[]>()
  for (const t of tasks) {
    let arr = tasksByQuest.get(t.quest)
    if (!arr) tasksByQuest.set(t.quest, arr = [])
    arr.push(t)
  }
  const titles = new Map<number, string>()
  for (const q of mine) {
    if (q.n !== undefined) titles.set(q.n, q.title)
  }
  const titleOf = (n: number) => titles.get(n)

  const open: OpenPlace[] = []
  let delivered = 0
  for (const q of mine) {
    if (q.state === "delivered") delivered++
    if (over(q)) continue
    const status = say(q, tasksByQuest.get(q.id) ?? [], {
      guest: false,
      ask: project.push === "ask",
      live: !!project.live,
      archived: !!project.archived,
      title: titleOf,
      now,
    })
    open.push({ quest: q, status })
  }
  open.sort((a, b) =>
    GROUP_RANK[a.status.group] - GROUP_RANK[b.status.group]
    || (b.quest.n ?? 0) - (a.quest.n ?? 0),
  )
  return { open, delivered }
}

export const AtlasMapView = memo(function AtlasMapView({
  project,
  open,
  delivered,
}: {
  project: Project
  open: OpenPlace[]
  delivered: number
}) {
  if (!open.length) {
    return <section className="atlas-map" aria-label={`${project.name} map`}>
      <div className="atlas-empty">
        <img src={mark} alt="" width={56} height={56} />
        <h2>{delivered ? "All quests are finished" : "No quests yet"}</h2>
        <p>
          {delivered
            ? `${delivered} ${delivered === 1 ? "quest" : "quests"} delivered. Tell ${project.name} what you want below.`
            : `Tell ${project.name} what you want below. Each wish becomes a place on the map.`}
        </p>
        {delivered > 0 && <a className="button quiet" href={`#w/${project.id}/board`}>Open List</a>}
      </div>
    </section>
  }

  return <section className="atlas-map" aria-label={`${project.name} open quests`}>
    <ul className="atlas-places">
      {open.map(({ quest, status }) => <li
        key={quest.id}
        className="atlas-place"
        data-place={quest.id}
        data-state={quest.state}
        data-needs={status.needs || undefined}
      >
        <div className="atlas-place-head">
          <a className="atlas-place-link" href={`#${questPath(quest)}`}>
            <span className="atlas-place-num">#{quest.n}</span>
            <span className="atlas-place-title">{quest.title}</span>
          </a>
          <State q={quest} />
        </div>
        <NowNext status={status} />
      </li>)}
    </ul>
  </section>
})

export function AtlasMap({ project }: { project: Project }) {
  const live = useLive()
  const tasks = useAllTasks()
  const { open, delivered } = useMemo(
    () => openPlaces(project, live.quest, tasks),
    [project, live.quest, tasks],
  )
  return <AtlasMapView project={project} open={open} delivered={delivered} />
}
