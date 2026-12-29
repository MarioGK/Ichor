/** The desktop comparison column expands in place on narrow screens. */
import { useId, useState } from "react"
import { Icon } from "../icons.tsx"
import {
  OVERVIEW_STATES, UNKNOWN_KEY, formatUsageValue, summarizeServers,
  type DistributionItem, type OverviewFilters, type OverviewServer, type OverviewSummary,
} from "./agents-overview-model.ts"
import { modelLabel } from "./agents-overview-work.ts"
import { Button, formatMs, Meter, Tag, useClock } from "./kit.tsx"

type Facet = "server" | "model" | "role"
type ToggleFacet = (facet: Facet, key: string) => void
const outcomes = ["completed", "failed", "lost", "stopped"] as const

function Workload({ facet, items, selected, onToggle }: {
  facet: Facet
  items: DistributionItem[]
  selected?: string
  onToggle: ToggleFacet
}) {
  const maximum = Math.max(1, ...items.map(item => item.total))
  const title = "Workload by " + facet
  return (
    <section className="ao-breakdown" aria-label={title}>
      <h3>{title}</h3>
      {!items.length && <p>No activity in this selection.</p>}
      <ul className="ao-dist-list">
        {items.map(item => {
          const active = selected === item.key
          const name = facet === "model" ? modelLabel(item.key) : item.label
          const counts = OVERVIEW_STATES.filter(s => item[s]).map(s => `${item[s]} ${s}`).join(", ")
          return (
            <li key={item.key}>
              <button type="button" className="ao-dist-btn" aria-pressed={active}
                onClick={() => onToggle(facet, active ? "" : item.key)}
                title={`${item.label} · ${counts}`}>
                <span className="ao-dist-name">
                  {name} {item.provider && <small>{item.provider}</small>}
                </span>
                <strong>{item.total}</strong>
                <span className="ao-dist-track" aria-hidden="true">
                  {OVERVIEW_STATES.map(s => item[s] > 0 && (
                    <span key={s} data-kind={s} style={{ width: `${item[s] / maximum * 100}%` }} />
                  ))}
                </span>
                <span className="gk-sr">{counts}</span>
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

function Outcomes({ summary }: { summary: OverviewSummary }) {
  const { buckets, coverage } = summary
  const biggest = Math.max(1, ...buckets.flatMap(b => outcomes.map(k => b[k])))
  return (
    <section className="ao-outcomes" aria-label="Outcomes over time">
      <h3>Outcomes over time <small>UTC</small></h3>
      <div className="ao-chart" aria-hidden="true">
        {buckets.map((b, i) => (
          <div key={b.index} className="ao-bucket" title={`${b.label} UTC · ${outcomes.map(k => b[k] + " " + k).join(", ")}`}>
            <div className="ao-bucket-bars">
              {outcomes.map(k => b[k] > 0 && (
                <span key={k} data-kind={k} style={{ height: `${b[k] / biggest * 100}%` }} />
              ))}
            </div>
            <span className="ao-bucket-label">{i % 2 === 0 ? b.label : ""}</span>
          </div>
        ))}
      </div>
      <div className="ao-legend">
        {outcomes.map(k => <span key={k}><i data-kind={k} />{k === "completed" ? "Done" : k[0]!.toUpperCase() + k.slice(1)}</span>)}
      </div>
      <details className="ao-data">
        <summary>View data <Icon name="down" size={14} /></summary>
        <table>
          <caption>Outcomes by end time in UTC</caption>
          <thead><tr><th scope="col">From</th><th scope="col">Done</th><th scope="col">Failed</th><th scope="col">Lost</th><th scope="col">Stopped</th></tr></thead>
          <tbody>
            {buckets.map(b => (
              <tr key={b.index}>
                <th scope="row">{b.label}</th>
                {outcomes.map(k => <td key={k}>{b[k]}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </details>
      {coverage.unbucketedOutcomes > 0 && <p>Missing end time for {coverage.unbucketedOutcomes} of the outcomes. These count only in totals.</p>}
    </section>
  )
}

function Heartbeats({ servers, selected, at }: { servers: OverviewServer[]; selected: string; at: number }) {
  // Age only readings while this section is open. Do not rebuild the full dashboard each second.
  const now = useClock()
  const readings = summarizeServers(servers, selected, Math.max(now, at))
  if (selected === UNKNOWN_KEY) return <p>No server assigned.</p>
  if (!readings.length) return <p>No server heartbeats available.</p>
  const gib = (n: number | null) => n === null ? "Unavailable" : n.toFixed(1) + " GiB"
  return (
    <>
      <p>Whole server readings. Stale after 60s.</p>
      <ul className="ao-servers">
        {readings.map(s => (
          <li key={s.id} data-status={s.status}>
            <div>
              <strong>{s.id}</strong>
              <Tag tone={s.status === "fresh" ? "done" : s.status === "offline" ? "bad" : "wait"} shape="none">
                {s.status === "offline" ? "Offline" : s.status === "unavailable" ? "Unavailable"
                  : `${s.status === "stale" ? "Stale" : "Fresh"} · ${formatMs(s.ageMs!)} ago`}
              </Tag>
            </div>
            <p>Load {s.load === null ? "unavailable" : s.load.toFixed(2)} · Free {gib(s.freeGiB)} · Total {gib(s.totalGiB)}</p>
            {s.usedRatio !== null && <Meter size="sm" ariaLabel={`Memory used on ${s.id}, ${gib(s.usedGiB)}`}
              value={s.usedRatio} tone={s.usedRatio > 0.9 ? "bad" : "calm"} />}
          </li>
        ))}
      </ul>
    </>
  )
}

function Measurements({ summary, servers, selected }: { summary: OverviewSummary; servers: OverviewServer[]; selected: string }) {
  const [live, setLive] = useState(false)
  const { coverage: c } = summary
  return (
    <>
      <details className="ao-data" onToggle={event => setLive(event.currentTarget.open)}>
        <summary>Server heartbeats <Icon name="down" size={14} /></summary>
        {live && <Heartbeats servers={servers} selected={selected} at={c.snapshotAt} />}
      </details>
      <details className="ao-data">
        <summary>Verified usage <Icon name="down" size={14} /></summary>
        {summary.usage.length ? (
          <>
            <p>Recorded for {c.rowsWithUsage} of {summary.totalRows} entries.</p>
            <ul>
              {summary.usage.map(u => (
                <li key={u.key} className="ao-pair"><span>{u.label} ({u.rows} {u.rows === 1 ? "run" : "runs"})</span><strong>{formatUsageValue(u.total, u.unit)}</strong></li>
              ))}
            </ul>
          </>
        ) : <p>No verified usage records in this selection.</p>}
      </details>
      <details className="ao-data">
        <summary>Coverage <Icon name="down" size={14} /></summary>
        <p>{c.totalKnownRows} records in the snapshot.{c.partial && " A limit excluded some records. Totals cover only the available data."}</p>
        <p>Missing in this selection · {c.rowsMissingStart} start times, {c.rowsMissingModel} models, {c.rowsMissingServer} servers.</p>
        <p>Servers at the last update · {c.staleServers} stale, {c.offlineServers} offline, {c.unavailableServers} unavailable.</p>
      </details>
    </>
  )
}

export function Analytics({ summary, filters, servers, wide, open, onOpen, onToggle }: {
  summary: OverviewSummary
  filters: OverviewFilters
  servers: OverviewServer[]
  wide: boolean
  open: boolean
  onOpen: () => void
  onToggle: ToggleFacet
}) {
  const panelId = useId()
  const rate = summary.successRate === null ? "—" : Math.round(summary.successRate * 100) + "%"
  const average = summary.elapsed.avgMs === null ? "—" : formatMs(summary.elapsed.avgMs)
  return (
    <section className="ao-analytics" aria-label="Analytics">
      {wide ? <h2>Run summary <small>Last {summary.window.label}</small></h2> : (
        <Button className="ao-expand" aria-expanded={open} aria-controls={open ? panelId : undefined} onClick={onOpen}>
          <strong>{summary.window.label} stats</strong>
          <span>{rate} pass</span><span>{average} avg</span>
          <Icon name={open ? "up" : "down"} size={14} />
        </Button>
      )}
      {(wide || open) && (
        <div id={panelId} className="ao-insights">
          <dl className="ao-kpi-line" aria-label="Run summary">
            <div><dt>Runs</dt><dd>{summary.runCount}</dd></div>
            <div><dt>Pass rate</dt><dd>{rate}</dd></div>
            <div><dt>Avg elapsed</dt><dd>{average}</dd></div>
            <div><dt>Longest</dt><dd>{summary.elapsed.maxMs === null ? "—" : formatMs(summary.elapsed.maxMs)}</dd></div>
          </dl>
          <p>Run times exclude waits. {summary.outcomeDenominator
            ? `${summary.counts.completed} of ${summary.outcomeDenominator} completed or failed runs passed.`
            : "Pass rate unavailable without completed or failed runs."}</p>
          <Outcomes summary={summary} />
          <section className="ao-failures" aria-label="Failure reasons">
            <h3>Failure reasons <small>{summary.counts.failed} failed</small></h3>
            {summary.failures.length === 0 ? <p>No failed runs in this selection.</p> : (
              <ul>{summary.failures.map(f => <li key={f.reason} className="ao-pair"><span>{f.reason}</span><strong>{f.count}</strong></li>)}</ul>
            )}
          </section>
          <Workload facet="server" items={summary.byServer} selected={filters.server} onToggle={onToggle} />
          <Workload facet="model" items={summary.byModel} selected={filters.model} onToggle={onToggle} />
          <Workload facet="role" items={summary.byRole} selected={filters.role} onToggle={onToggle} />
          <Measurements summary={summary} servers={servers} selected={filters.server} />
        </div>
      )}
    </section>
  )
}
