import { useLayoutEffect, useRef, useState, type RefObject } from "react"
import { Icon, questPath } from "../ui.tsx"
import { where } from "../where.ts"
import { placeWords, type City } from "./cities.ts"
import { cityPath, type CityCard } from "./city-model.ts"
import { angelCopy } from "./model.ts"
import { SheetQuestSigil, sigilStateForQuest } from "./sheet.tsx"
import css from "./city-view.css" with { type: "text" }

type CityProps = {
  projectId: string
  city: City | undefined
  cards: readonly CityCard[]
  marked?: string
  hidden: boolean
}

type ContentProps = CityProps & {
  deliveredOpen: boolean
  onToggleDelivered: () => void
  scrollRef?: RefObject<HTMLDivElement | null>
  onVisitQuest?: () => void
}

const labels = { you: "Needs you", run: "Running", wait: "Waiting", done: "Delivered" }

function QuestList({ cards, marked, onVisitQuest }: Pick<ContentProps, "cards" | "marked" | "onVisitQuest">) {
  const first = cards[0]
  if (!first) return null
  return <ul className="atlas-city-list" role="list" aria-label={labels[first.group]}>
    {cards.map(({ quest, group, status, eta }) => {
      const title = angelCopy(quest.title)
      return <li key={quest.id}>
        <a className="atlas-city-card" data-place={quest.id} data-group={group}
          aria-label={`${title}. ${status} ${eta}`}
          aria-current={marked === quest.id ? "location" : undefined}
          href={`#${questPath(quest)}`}
          onClick={e => {
            if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) onVisitQuest?.()
          }}>
          <SheetQuestSigil id={quest.id} title={quest.title} state={sigilStateForQuest(quest)} size={56} />
          <span className="atlas-city-copy">
            <strong className="atlas-city-title">{title}</strong>
            <span className="atlas-city-status">{status}</span>
            <span className="atlas-city-when gk-num">{eta}</span>
          </span>
        </a>
      </li>
    })}
  </ul>
}

export function CityContent({
  projectId, city, cards, marked, hidden, deliveredOpen, onToggleDelivered, scrollRef, onVisitQuest,
}: ContentProps) {
  const groups: Record<CityCard["group"], CityCard[]> = { you: [], run: [], wait: [], done: [] }
  for (const card of cards) groups[card.group].push(card)

  return <section className="atlas-city-view" data-hidden={hidden || undefined}>
    <header className="atlas-city-head">
      <a className="atlas-city-back" href={`#w/${encodeURIComponent(projectId)}`}><Icon name="back" />World</a>
      <h1>{city ? city.name : "City not found"}</h1>
      {city && <p>{placeWords(city)}</p>}
    </header>
    <div ref={scrollRef} className="atlas-city-scroll">
      {city && cards.length === 0 && <p>No quests here yet.</p>}
      {city && (["you", "run", "wait"] as const).map(group => groups[group].length > 0 && (
        <section key={group} data-group={group}>
          <h2>{labels[group]}</h2>
          <QuestList cards={groups[group]} marked={marked} onVisitQuest={onVisitQuest} />
        </section>
      ))}
      {city && city.delivered > 0 && <>
        <button type="button" className="atlas-city-delivered" aria-expanded={deliveredOpen}
          onClick={onToggleDelivered}>
          <Icon name="down" size={16} />{city.delivered} delivered
        </button>
        {deliveredOpen && <QuestList cards={groups.done} marked={marked} onVisitQuest={onVisitQuest} />}
      </>}
    </div>
  </section>
}

// Only a trip through a quest may resume a visit. Leaving for the world ends it.
type Visit = { path: string; questPrefix: string; top: number; open: boolean }
let returning: Visit | undefined

function forgetOnExit() {
  if (returning && where() === returning.path) return
  if (returning && where().startsWith(returning.questPrefix)) return
  returning = undefined
  window.removeEventListener("hashchange", forgetOnExit)
}

function CityVisit(props: CityProps & { path: string }) {
  const { path, cards, marked } = props
  const questPrefix = `w/${props.projectId}/quest/`
  const scroll = useRef<HTMLDivElement>(null)
  const [resume] = useState(() => returning?.path === path ? returning : undefined)
  const [open, setOpen] = useState(() => resume?.open
    ?? cards.some(card => card.quest.id === marked && card.group === "done"))
  const disclosure = useRef(open)

  function save() {
    returning = { path, questPrefix, top: scroll.current?.scrollTop ?? 0, open: disclosure.current }
    window.addEventListener("hashchange", forgetOnExit)
  }

  // The path keys this component. Live changes to cards must never repeat a jump.
  useLayoutEffect(() => {
    returning = undefined
    window.removeEventListener("hashchange", forgetOnExit)
    const list = scroll.current!
    if (resume) list.scrollTop = resume.top
    else if (marked) {
      const target = list.querySelector<HTMLElement>('[aria-current="location"]')
      if (target) {
        list.scrollTop = target.offsetTop - Math.max(0, (list.clientHeight - target.offsetHeight) / 2)
        target.focus({ preventScroll: true })
      }
    }
    return () => {
      if (where().startsWith(questPrefix)) save()
    }
  }, [path])

  return <CityContent {...props} scrollRef={scroll} onVisitQuest={save}
    deliveredOpen={open} onToggleDelivered={() => {
      disclosure.current = !open
      setOpen(!open)
    }} />
}

export function CityView(props: CityProps) {
  const path = cityPath(props.projectId, props.city?.key ?? "", props.marked)
  return <>
    <style>{css}</style>
    <CityVisit key={path} {...props} path={path} />
  </>
}
