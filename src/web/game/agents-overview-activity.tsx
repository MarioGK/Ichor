import { memo, useId, useRef, useState } from "react"
import { Icon } from "../icons.tsx"
import { agentsHref, proofHref, questHref } from "../places.ts"
import { isActiveState, stateLabel, type OverviewRowView, type OverviewState } from "./agents-overview-model.ts"
import { activityModel, activityOf, type WorkIndex } from "./agents-overview-work.ts"
import { Button, Empty, formatMs, SigilFrame, Tag, useElapsedClock, type Tone } from "./kit.tsx"

const PAGE_SIZE = 24
const tones: Record<OverviewState, Tone> = {
  running: "run", waiting: "wait", failed: "bad", lost: "bad", stopped: "calm", completed: "done",
}

function Elapsed({ started, minimum }: { started: number; minimum: number }) {
  const now = useElapsedClock(started)
  return <>{formatMs(Math.max(minimum, now - started))}</>
}

const stamp = (t: number | null) => t === null ? "Unavailable" : new Date(t).toLocaleString()

const ActivityRow = memo(function ActivityRow({ row, index }: { row: OverviewRowView; index: WorkIndex }) {
  const [open, setOpen] = useState(false)
  const detailId = useId()
  const { quest, task, leader, title, subtitle, reference, reason, attention } = activityOf(row, index)
  const scope = { at: "w" as const, id: row.project }
  const who = leader?.name || row.roleLabel
  const agent = (
    <>
      <SigilFrame kind={row.role === "judge" || row.role === "short" ? "angel" : "builder"}
        being={leader?.avatar ?? row.roleLabel} wearer={leader?.id ?? task?.id} level={leader?.level}
        judgeState={row.state === "running" ? "fighting" : "waiting"}
        beingState={row.state === "running" ? "working" : "resting"} glow={false} size={38} />
      <span className="ao-who">
        <strong>{who}</strong>
        {leader && <small>Leader</small>}
        {row.task !== null && <small>Task {row.task}</small>}
      </span>
    </>
  )
  const work = (
    <>
      <strong>{title}</strong>
      <span>{subtitle}</span>
      {reason && <span className="ao-run-reason">{reason}</span>}
      {attention && <span className="ao-needs"><Icon name="you" size={14} />Needs you</span>}
    </>
  )
  const model = activityModel(row)
  const elapsed = row.elapsedMs === null ? <span aria-label="Elapsed unavailable">—</span>
    : row.started !== null && isActiveState(row.state) && row.ended === null
      ? <Elapsed started={row.started} minimum={row.elapsedMs} />
      : formatMs(row.elapsedMs)
  return (
    <li className="ao-run-item" data-state={row.state}>
      {quest ? (
        <a className="ao-agent" href={agentsHref(scope, quest.id)} title={`Agents for ${reference}`}>
          {agent}<Icon name="next" size={14} /><span className="gk-sr">Agents for {reference}</span>
        </a>
      ) : <div className="ao-agent">{agent}</div>}

      <div className="ao-state">
        <Tag tone={tones[row.state]} shape="none">{stateLabel(row.state)}</Tag>
        <span className="ao-time" title="Elapsed"><span className="gk-sr">Elapsed </span>{elapsed}</span>
      </div>

      {quest ? (
        <a className="ao-assignment" href={questHref(scope, quest.id)} title={`Quest ${reference} · ${quest.title}`}>
          <span className="gk-sr">Quest </span>{work}
        </a>
      ) : <div className="ao-assignment">{work}</div>}

      <Button className="ao-model" aria-expanded={open} aria-controls={open ? detailId : undefined}
        aria-label={`Run details for ${who}, ${reference}. ${model}`} title={row.model ?? "Run details"}
        size="sm" onClick={() => setOpen(!open)}>
        <span className="ao-model-name">{model}</span>
        {row.server && <span className="ao-server-name">{row.server}</span>}
        <Icon name={open ? "up" : "down"} size={14} />
      </Button>
      {quest && (
        <a className="ao-proof" href={proofHref(scope, quest.id)} aria-label={`Proof for ${reference}`}>
          <Icon name="shield" size={14} />Proof
        </a>
      )}
      {open && (
        <dl className="ao-details" id={detailId}>
          <div><dt>Model ID</dt><dd><code>{row.model || "Unavailable"}</code></dd></div>
          <div><dt>Provider</dt><dd>{row.providerLabel ?? "Unavailable"}</dd></div>
          <div><dt>Server</dt><dd>{row.server || "Unavailable"}</dd></div>
          <div><dt>{row.state === "waiting" ? "Waiting since" : "Started"}</dt><dd>{stamp(row.started)}</dd></div>
          {!isActiveState(row.state) && <div><dt>Ended</dt><dd>{stamp(row.ended)}</dd></div>}
          {row.state === "failed" && !reason && <div><dt>Failure reason</dt><dd>Unavailable</dd></div>}
        </dl>
      )}
    </li>
  )
})

/** Only the current page mounts portraits, clocks and disclosures, even on a full snapshot. */
export const Activity = memo(function Activity({ rows, index, empty, showWeek }: {
  rows: OverviewRowView[]
  index: WorkIndex
  empty: boolean
  showWeek?: () => void
}) {
  const [page, setPage] = useState(0)
  const start = useRef<HTMLElement>(null)
  const pages = Math.ceil(rows.length / PAGE_SIZE)
  const current = Math.max(0, Math.min(page, pages - 1))
  const offset = current * PAGE_SIZE
  const goToPage = (next: number) => {
    setPage(next)
    start.current?.focus({ preventScroll: true })
    start.current?.scrollIntoView({ block: "start" })
  }
  return (
    <section className="ao-activity" aria-label="Agent activity" tabIndex={-1} ref={start}>
      {empty ? (
        <Empty title="No agent activity yet" text="Runs and waits will appear here when work starts." tone="calm" />
      ) : rows.length === 0 ? (
        showWeek ? (
          <Empty title="No runs in the last 24 hours" text="See runs from the past seven days." tone="calm"
            action={<Button size="sm" onClick={showWeek}>Show 7 days</Button>} />
        ) : <Empty title="No matching runs" text="Try another search or time window." tone="calm" />
      ) : (
        <>
          <p className="gk-sr" role="status">Activity {offset + 1} to {Math.min(rows.length, offset + PAGE_SIZE)} of {rows.length}</p>
          <ul className="ao-run-list">
            {rows.slice(offset, offset + PAGE_SIZE).map(row => <ActivityRow key={row.id} row={row} index={index} />)}
          </ul>
          {pages > 1 && (
            <nav className="ao-paging" aria-label="Activity pages">
              <Button size="sm" disabled={!current} onClick={() => goToPage(current - 1)}>Previous</Button>
              <select aria-label="Activity page" value={current} onChange={e => goToPage(Number(e.target.value))}>
                {Array.from({ length: pages }, (_, i) => (
                  <option value={i} key={i}>{i * PAGE_SIZE + 1}–{Math.min((i + 1) * PAGE_SIZE, rows.length)} of {rows.length}</option>
                ))}
              </select>
              <Button size="sm" disabled={current + 1 === pages} onClick={() => goToPage(current + 1)}>Next</Button>
            </nav>
          )}
        </>
      )}
    </section>
  )
})
