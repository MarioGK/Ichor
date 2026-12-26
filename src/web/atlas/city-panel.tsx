import { useState } from "react"
import { Button, formatSince, useClock } from "../game/kit.tsx"
import { clock } from "../ui.tsx"
import css from "./city-panel.css" with { type: "text" }
import { angelCopy } from "./model.ts"
import type { CitadelOverview } from "./sheet.tsx"

type PanelProps = {
  leaderNames: string[]
  overview: CitadelOverview
  hasCounts: boolean
  onSelectQuest: (questId: string) => void
}

function Workers({ overview, onSelectQuest }: Pick<PanelProps, "overview" | "onSelectQuest">) {
  const [expanded, setExpanded] = useState(false)
  const now = useClock(overview.clockNow)
  const workers = overview.now
  return <section className="atlas-dev-sec">
    <h3 className="gk-section-head">Now</h3>
    <ul className="atlas-next-list" role="list">
      {(expanded ? workers : workers.slice(0, 3)).map(worker => {
        const id = overview.nowQuestByKey[worker.key]
        const work = <>
          <span className="atlas-next-main">
            <span className="atlas-next-title">{angelCopy(worker.who)}</span>
            <span className="atlas-next-sub">{angelCopy(worker.does)}</span>
          </span>
          <span className="atlas-today-time gk-num">{formatSince(worker.since, now)}</span>
        </>
        return <li key={worker.key}>
          {id ? <button type="button" className="atlas-next-row" data-place={id}
            onClick={() => onSelectQuest(id)}>{work}</button> : work}
        </li>
      })}
    </ul>
    {workers.length > 3 && (
      <Button kind="quiet" size="lg" className="atlas-dev-more" aria-expanded={expanded}
        onClick={() => setExpanded(value => !value)}>
        {expanded ? "Show fewer" : `+${workers.length - 3} more`}
      </Button>
    )}
  </section>
}

export function CityPanel({ leaderNames, overview, hasCounts, onSelectQuest }: PanelProps) {
  const { now, nextLive, liveToday } = overview
  return <div className="atlas-city-panel">
    <style>{css}</style>
    {leaderNames.length > 0 && (
      <section className="atlas-dev-sec">
        <h3 className="gk-section-head">Leaders</h3>
        <ul className="atlas-next-list" role="list">
          {leaderNames.map((name, i) => <li key={i}>{name}</li>)}
        </ul>
      </section>
    )}
    {now.length > 0 && <Workers overview={overview} onSelectQuest={onSelectQuest} />}
    {nextLive.length > 0 && (
      <section className="atlas-dev-sec">
        <h3 className="gk-section-head">Next to go live</h3>
        <ul className="atlas-next-list" role="list">
          {nextLive.slice(0, 4).map(item => (
            <li key={item.id}>
              <button type="button" className="atlas-next-row" data-place={item.id}
                data-angel={item.state === "judging" || undefined} onClick={() => onSelectQuest(item.id)}>
                <span className="atlas-next-main">
                  <span className="atlas-next-title">{item.title}</span>
                  <span className="atlas-next-sub">{angelCopy(item.stateText)}</span>
                </span>
                {item.eta && <span className="atlas-next-eta gk-num">{item.eta}</span>}
              </button>
            </li>
          ))}
        </ul>
      </section>
    )}
    {liveToday.length > 0 && (
      <section className="atlas-dev-sec">
        <h3 className="gk-section-head">Live today</h3>
        <ul className="atlas-today-list" role="list">
          {liveToday.slice(0, 5).map(item => (
            <li key={item.id}>
              <button type="button" className="atlas-today-row" data-place={item.id}
                onClick={() => onSelectQuest(item.id)}>
                <span className="atlas-today-title">{item.title}</span>
                <span className="atlas-today-time gk-num">{clock(item.at)}</span>
              </button>
            </li>
          ))}
        </ul>
      </section>
    )}
    {!hasCounts && !now.length && !nextLive.length && !liveToday.length && (
      <p>Nothing happens here now.</p>
    )}
  </div>
}
