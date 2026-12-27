import { useLayoutEffect, useRef, useState, type RefObject } from "react"
import { etaSeenRef } from "../eta-seen.ts"
import { Icon, questPath } from "../ui.tsx"
import { where } from "../where.ts"
import { placeWords, type City } from "./cities.ts"
import { cityPath, type CityCard } from "./city-model.ts"
import { CityDisclosure, toggleWaits, waitingSource } from "./city-disclosure.tsx"
import { dependencyReturn, focusDependency, rememberDependency, type CityPosition } from "./city-return.ts"
import { CityWaitLines } from "./city-wait-lines.tsx"
import waitCss from "./city-disclosure.css" with { type: "text" }
import { angelCopy } from "./model.ts"
import { SheetQuestSigil, sigilStateForQuest } from "./sheet.tsx"
import css from "./city-view.css" with { type: "text" }

type CityProps = {
  projectId: string
  city: City | undefined
  cards: readonly CityCard[]
  marked?: string
  hidden: boolean
  owner?: boolean
}

type ContentProps = CityProps & {
  deliveredOpen: boolean
  onToggleDelivered: () => void
  scrollRef?: RefObject<HTMLDivElement | null>
  onDependency?: (source: string) => void
  onVisitQuest?: (id: string) => void
  openId?: string
  onToggleWaits?: (id: string) => void
}

const labels = { you: "Needs you", run: "Running", wait: "Waiting", done: "Delivered" }

type ListProps = Pick<ContentProps, "cards" | "marked" | "onDependency" | "onVisitQuest" | "openId" | "onToggleWaits" | "scrollRef"> & { observe?: boolean }

function QuestList({ cards, marked, onDependency, onVisitQuest, openId, onToggleWaits, scrollRef, observe = true }: ListProps) {
  const first = cards[0]
  if (!first) return null
  return <ul className="atlas-city-list" role="list" aria-label={labels[first.group]}>
    {cards.map(({ quest, group, status, eta, etaSeen, waits }) => {
      const title = angelCopy(quest.title)
      const shownEtaSeen = observe && etaSeen && etaSeen.text === eta ? etaSeen : undefined
      return <li key={quest.id}>
        <a className="atlas-city-card" data-place={quest.id} data-group={group}
          aria-label={`${title}. ${status} ${eta}${quest.n === undefined ? "" : `. Quest ${quest.n}`}`}
          aria-current={marked === quest.id ? "location" : undefined}
          href={`#${questPath(quest)}`}
          onClick={e => {
            if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) onVisitQuest?.(quest.id)
          }}>
          <SheetQuestSigil id={quest.id} title={quest.title} state={sigilStateForQuest(quest)} size={40} />
          <span className="atlas-city-copy">
            <span className="atlas-city-line">
              {quest.n !== undefined && <span className="atlas-city-num gk-num">Q{quest.n}</span>}
              <strong className="atlas-city-title">{title}</strong>
            </span>
            <span className="atlas-city-info">
              <span className="atlas-city-status">{status}</span>
              <span className="atlas-city-when gk-num" ref={shownEtaSeen
                ? etaSeenRef(shownEtaSeen.quest, shownEtaSeen.form, shownEtaSeen.text)
                : undefined}>{eta}</span>
            </span>
          </span>
        </a>
        {!!waits?.length && <CityDisclosure source={quest.id} title={title} waits={waits}
          expanded={openId === quest.id} onToggle={() => onToggleWaits?.(quest.id)}
          onLocal={id => {
            // The router does not remount an address that is already marked.
            if (marked !== id) onDependency?.(quest.id)
            else if (scrollRef?.current) revealMarked(scrollRef.current)
          }} />}
      </li>
    })}
  </ul>
}

export function waitLinesFor(cards: readonly CityCard[], id?: string) {
  const source = waitingSource(cards, id)
  const localIds = source?.waits?.filter(wait => wait.local).map(wait => wait.id)
  return source && localIds?.length ? { sourceId: source.quest.id, targetIds: localIds } : undefined
}

export function CityContent({
  projectId, city, cards, marked, hidden, owner = true, deliveredOpen, onToggleDelivered, scrollRef, onDependency, onVisitQuest,
  openId, onToggleWaits,
}: ContentProps) {
  const bodyRef = useRef<HTMLDivElement>(null)
  const lines = city && waitLinesFor(cards, openId)
  const listProps = { marked, onDependency, onVisitQuest, openId, onToggleWaits, scrollRef, observe: !hidden && owner }
  const groups: Record<CityCard["group"], CityCard[]> = { you: [], run: [], wait: [], done: [] }
  for (const card of cards) groups[card.group].push(card)

  return <section className="atlas-city-view" data-hidden={hidden || undefined} data-leaders={city?.leaders.join(" ")}>
    <header className="atlas-city-head">
      <a className="atlas-city-back" href={`#w/${encodeURIComponent(projectId)}`}><Icon name="back" />World</a>
      <h1>{city ? city.name : "City not found"}</h1>
      {city && <p>{placeWords(city)}</p>}
    </header>
    <div ref={scrollRef} className="atlas-city-scroll">
      <div className="atlas-city-body" ref={bodyRef}>
        {city && cards.length === 0 && <p>No quests here yet.</p>}
        {city && (["you", "run", "wait"] as const).map(group => groups[group].length > 0 && (
          <section key={group} data-group={group}>
            <h2>{labels[group]}</h2>
            <QuestList cards={groups[group]} {...listProps} />
          </section>
        ))}
        {city && city.delivered > 0 && <>
          <button type="button" className="atlas-city-delivered" aria-expanded={deliveredOpen}
            data-members={groups.done.map(card => card.quest.id).join(" ")}
            onClick={onToggleDelivered}>
            <Icon name="down" size={16} />{city.delivered} delivered
          </button>
          {deliveredOpen && <QuestList cards={groups.done} {...listProps} />}
        </>}
        {lines && <CityWaitLines bodyRef={bodyRef} sourceId={lines.sourceId} targetIds={lines.targetIds} />}
      </div>
    </div>
  </section>
}

function revealMarked(list: HTMLElement) {
  const target = list.querySelector<HTMLElement>('[aria-current="location"]')
  if (!target) return
  const offset = target.getBoundingClientRect().top - list.getBoundingClientRect().top
  list.scrollTop += offset - Math.max(0, (list.clientHeight - target.offsetHeight) / 2)
  target.focus({ preventScroll: true })
}

// Ordinary quest trips keep their existing in-memory visit.
type Visit = CityPosition & { questPrefix: string }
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
  const [dependency] = useState(() => dependencyReturn(props.projectId, path))
  const [resume] = useState(() => dependency ?? (returning?.path === path ? returning : undefined))
  const [open, setOpen] = useState(() => {
    // The source itself may have been delivered during the trip.
    if (dependency && cards.some(card => card.quest.id === dependency.source && card.group === "done")) return true
    return resume?.open ?? cards.some(card => card.quest.id === marked && card.group === "done")
  })
  const [selected, setSelected] = useState(resume?.openId)
  const openId = waitingSource(cards, selected)?.quest.id
  const disclosure = useRef({ open, openId })
  const visited = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    disclosure.current = { open, openId }
    if (selected && !openId) setSelected(undefined)
  }, [open, openId, selected])

  function offsetOf(id: string) {
    const list = scroll.current
    const card = list?.querySelector<HTMLElement>(`[data-place="${CSS.escape(id)}"]`)
    if (list && card) return card.getBoundingClientRect().top - list.getBoundingClientRect().top
  }

  function position(id?: string): CityPosition {
    const offset = id && offsetOf(id)
    return { path, top: scroll.current?.scrollTop ?? 0, ...disclosure.current,
      anchor: id && typeof offset === "number" ? { id, offset } : undefined }
  }

  function save(id = visited.current) {
    visited.current = id
    returning = { ...position(id), questPrefix }
    window.addEventListener("hashchange", forgetOnExit)
  }

  // The path keys this component. Live changes to cards must never repeat a jump.
  useLayoutEffect(() => {
    returning = undefined
    window.removeEventListener("hashchange", forgetOnExit)
    const list = scroll.current!
    if (resume) {
      list.scrollTop = resume.top
      // A live update may have shortened the wait list above the quest.
      if (resume.anchor) {
        const offset = offsetOf(resume.anchor.id)
        if (offset !== undefined) list.scrollTop += offset - resume.anchor.offset
      }
      if (dependency) focusDependency(list, dependency.source)
    } else if (marked) revealMarked(list)
    return () => {
      if (where().startsWith(questPrefix)) save()
    }
  }, [path])

  return <>
    {/* Keep the styles among City's children so they still apply when its
        layout cleanup takes a scroll snapshot on the way to a quest. */}
    <style>{css + waitCss}</style>
    <CityContent {...props} scrollRef={scroll} onVisitQuest={save}
      onDependency={source => rememberDependency({ ...position(source), projectId: props.projectId, source })}
      openId={openId} onToggleWaits={id => setSelected(toggleWaits(openId, id))}
      deliveredOpen={open} onToggleDelivered={() => setOpen(!open)} />
  </>
}

export function CityView(props: CityProps) {
  const path = cityPath(props.projectId, props.city?.key ?? "", props.marked)
  return <CityVisit key={path} {...props} path={path} />
}
