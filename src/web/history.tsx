/**
 * History page for a workspace: what changed against earlier quests, where each quest's time went,
 * expandable run and retry details, and the most frequent reasons for a second try.
 * Kept pure (no browser-only imports) so it also renders with react-dom/server in checks.
 */
import { Fragment, useId, useMemo, useRef, useState, type ReactNode } from "react"
import { causeWords, history, partialNote, PARTS, partWords, past, type History, type Part, type Past, type Reason, type Who } from "../history.ts"
import type { Project, Quest, QuestState, Task } from "../types.ts"

const PAGE_SIZE = 10

const questStateWords: Record<QuestState, string> = {
  posted: "Open notice",
  planning: "Planning",
  asking: "Waits for your Go",
  working: "At work",
  judging: "Trial by the Judge",
  pushing: "Adding to the project",
  "push?": "Ready to add",
  going: "Going live",
  delivered: "Delivered",
  stopped: "Stopped",
  stuck: "Stuck",
  paused: "Paused",
}

const isFinished = (state: QuestState) => state === "delivered" || state === "stopped"

/** Short readable form of provider/model:effort, e.g. "opus (high)". */
export function formatModelName(model?: string): string {
  if (!model) return ""
  const slash = model.indexOf("/")
  const clean = slash >= 0 ? model.slice(slash + 1) : model
  const colon = clean.lastIndexOf(":")
  return colon > 0 ? `${clean.slice(0, colon)} (${clean.slice(colon + 1)})` : clean
}

export function fmtDuration(m: number): string {
  if (m < 0.05) return "0 min"
  if (m < 1) return `${Math.round(m * 60)} s`
  const roundedMin = Math.round(m)
  if (roundedMin < 60) {
    const r = m >= 10 ? roundedMin : Math.round(m * 10) / 10
    return `${r} min`
  }
  if (roundedMin < 1440) {
    const h = Math.floor(roundedMin / 60)
    const rem = roundedMin % 60
    return rem ? `${h} h ${rem} min` : `${h} h`
  }
  const d = Math.floor(roundedMin / 1440)
  const h = Math.floor((roundedMin % 1440) / 60)
  const rem = roundedMin % 60
  const out = [`${d} ${d === 1 ? "day" : "days"}`]
  if (h) out.push(`${h} h`)
  if (rem && d < 7) out.push(`${rem} min`)
  return out.join(" ")
}

export function fmtExactMin(m: number): string {
  const r = Math.round(m * 10) / 10
  return Number.isInteger(r) ? `${r} min` : `${r.toFixed(1)} min`
}

function fmtWhen(at: number, now: number): string {
  const d = new Date(at)
  const ref = new Date(now)
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  if (d.toDateString() === ref.toDateString()) return time
  const date = d.toLocaleDateString([], { day: "numeric", month: "short", year: d.getFullYear() === ref.getFullYear() ? undefined : "numeric" })
  return `${date}, ${time}`
}

function fmtShortDate(at: number, now: number): string {
  const d = new Date(at)
  const ref = new Date(now)
  if (d.toDateString() === ref.toDateString()) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  return d.toLocaleDateString([], { day: "numeric", month: "short", year: d.getFullYear() === ref.getFullYear() ? undefined : "numeric" })
}

function whoLabel(who: Who, n?: number): string {
  if (who === "leader") return "Leader"
  if (who === "judge") return "Judge"
  if (who === "check") return n !== undefined ? `Check of task ${n}` : "Helper check"
  return n !== undefined ? `Task ${n}` : "Task"
}

export type PartEntry = { part: Part; minutes: number; raw: number; pct: number }
export type PartBreakdown = { total: number; scale: 1 | 10; entries: PartEntry[] }

/**
 * Allocates displayed minutes across active parts using largest-remainder rounding so the parts
 * in the bar's text always add up to the quest's total minutes, and small real parts stay visible.
 */
export function allocateParts(p: Past): PartBreakdown {
  const nonNoise = PARTS.filter(k => p.parts[k] >= 0.01)
  const active = nonNoise.length ? nonNoise : PARTS.filter(k => p.parts[k] > 0)
  const rawTotal = active.reduce((s, k) => s + p.parts[k], 0)

  if (!active.length || rawTotal < 0.05) {
    return {
      total: 0,
      scale: 1,
      entries: [{ part: active[0] ?? "unknown", minutes: 0, raw: 0, pct: 100 }],
    }
  }

  const allNearInt = rawTotal >= 10 && active.every(k => p.parts[k] >= 0.95 && Math.abs(p.parts[k] - Math.round(p.parts[k])) < 0.05)
  const scale: 1 | 10 = allNearInt ? 1 : 10
  const totalTicks = Math.max(1, Math.round(rawTotal * scale))

  const exact = active.map(part => {
    const val = (p.parts[part] / rawTotal) * totalTicks
    return { part, val, ticks: Math.floor(val), frac: val - Math.floor(val), raw: p.parts[part] }
  })

  let left = totalTicks - exact.reduce((s, x) => s + x.ticks, 0)
  const byFrac = [...exact].sort((a, b) => b.frac - a.frac)
  for (const x of byFrac) {
    if (left <= 0) break
    x.ticks++
    left--
  }

  // Keep very small real parts from displaying as 0 min when totalTicks allows giving them 1 tick.
  if (totalTicks >= exact.length) {
    for (const x of exact) {
      if (x.ticks > 0) continue
      const donor = exact.reduce((best, cur) => cur.ticks > best.ticks ? cur : best, exact[0]!)
      if (donor.ticks > 1) {
        donor.ticks--
        x.ticks = 1
      }
    }
  }

  const entries: PartEntry[] = exact.map(x => ({
    part: x.part,
    minutes: x.ticks / scale,
    raw: x.raw,
    pct: (x.raw / rawTotal) * 100,
  }))

  return { total: totalTicks / scale, scale, entries }
}

/** Plain-text minute breakdown for screen readers and checks: the parts add up to the whole. */
export function barSummaryText(bd: PartBreakdown): string {
  const list = bd.entries.map(e => `${partWords[e.part]} ${fmtExactMin(e.minutes)}`).join(", ")
  return `Total ${fmtExactMin(bd.total)}: ${list}.`
}

/** Shared SVG patterns so every part is readable in dark, light, greyscale and forced-colors. */
function PatternDefs({ prefix }: { prefix: string }) {
  return <svg className="hist-defs" aria-hidden="true" focusable="false">
    <defs>
      <pattern id={`${prefix}-planning`} width="8" height="8" patternUnits="userSpaceOnUse">
        <path d="M-2,10 L10,-2 M-2,2 L2,-2 M6,10 L10,6" stroke="var(--hist-planning)" strokeWidth="2.2" />
      </pattern>
      <pattern id={`${prefix}-preparing`} width="8" height="8" patternUnits="userSpaceOnUse">
        <path d="M4,1 L7,4 L4,7 L1,4 Z" fill="none" stroke="var(--hist-preparing)" strokeWidth="1.4" />
      </pattern>
      <pattern id={`${prefix}-building`} width="6" height="6" patternUnits="userSpaceOnUse">
        <rect width="6" height="6" fill="var(--hist-building)" />
      </pattern>
      <pattern id={`${prefix}-repairing`} width="8" height="8" patternUnits="userSpaceOnUse">
        <path d="M-2,-2 L10,10 M-2,6 L2,10 M6,-2 L10,2" stroke="var(--hist-repairing)" strokeWidth="3.2" />
      </pattern>
      <pattern id={`${prefix}-judging`} width="6" height="6" patternUnits="userSpaceOnUse">
        <path d="M0,3 H6 M3,0 V6" stroke="var(--hist-judging)" strokeWidth="1.4" />
      </pattern>
      <pattern id={`${prefix}-room`} width="6" height="6" patternUnits="userSpaceOnUse">
        <path d="M3,0 V6" stroke="var(--hist-room)" strokeWidth="2.4" />
      </pattern>
      <pattern id={`${prefix}-quest`} width="6" height="6" patternUnits="userSpaceOnUse">
        <path d="M0,3 H6" stroke="var(--hist-quest)" strokeWidth="2.4" />
      </pattern>
      <pattern id={`${prefix}-owner`} width="8" height="8" patternUnits="userSpaceOnUse">
        <circle cx="2" cy="2" r="1.7" fill="var(--hist-owner)" />
        <circle cx="6" cy="6" r="1.7" fill="var(--hist-owner)" />
      </pattern>
      <pattern id={`${prefix}-live`} width="8" height="10" patternUnits="userSpaceOnUse">
        <path d="M1.5,1 L5.5,5 L1.5,9" fill="none" stroke="var(--hist-live)" strokeWidth="1.9" strokeLinecap="square" />
      </pattern>
      <pattern id={`${prefix}-other`} width="8" height="8" patternUnits="userSpaceOnUse">
        <path d="M4,2 V6 M2,4 H6" stroke="var(--hist-other)" strokeWidth="1.4" />
      </pattern>
    </defs>
  </svg>
}

function Swatch({ part, prefix }: { part: Part; prefix: string }) {
  return <span className="hist-swatch" data-part={part} aria-hidden="true">
    {part !== "unknown" && <svg width="100%" height="100%">
      <rect width="100%" height="100%" fill={`url(#${prefix}-${part})`} />
    </svg>}
  </span>
}

export function TimeBar({ past: p, prefix }: { past: Past; prefix: string }) {
  const bd = useMemo(() => allocateParts(p), [p])
  const srText = useMemo(() => barSummaryText(bd), [bd])

  // Show the two largest parts right below the bar; always include "Not known" if present.
  const topParts = useMemo(() => {
    const sorted = [...bd.entries].sort((a, b) => b.raw - a.raw || PARTS.indexOf(a.part) - PARTS.indexOf(b.part))
    const picked = sorted.slice(0, 2)
    const unk = bd.entries.find(e => e.part === "unknown")
    if (unk && !picked.some(e => e.part === "unknown")) picked.push(unk)
    return picked
  }, [bd])

  return <div className="hist-bar-wrap">
    <div className="hist-bar" aria-hidden="true">
      {bd.entries.map(e => (
        <span
          key={e.part}
          className="hist-seg"
          data-part={e.part}
          style={{ flex: `${Math.max(e.pct, 0.5)} 1 0%` }}
        >
          {e.part !== "unknown" ? (
            <svg width="100%" height="100%">
              <rect width="100%" height="100%" fill={`url(#${prefix}-${e.part})`} />
            </svg>
          ) : (
            e.pct >= 22 && <span className="hist-unknown-text">not known</span>
          )}
        </span>
      ))}
    </div>
    <p className="hist-bar-top">
      {topParts.map(e => (
        <span key={e.part}>
          <Swatch part={e.part} prefix={prefix} />
          {partWords[e.part]} {fmtDuration(e.minutes)}
        </span>
      ))}
    </p>
    <span className="sr-only hist-bar-sr">{srText}</span>
  </div>
}

function summarizeRuns(p: Past, running: boolean): { models: string; servers: string } {
  const models: string[] = []
  const servers: string[] = []
  for (const r of p.runs) {
    const m = formatModelName(r.model)
    if (m && !models.includes(m)) models.push(m)
    if (r.server && !servers.includes(r.server)) servers.push(r.server)
  }
  const fmtList = (list: string[]) => list.length <= 2 ? list.join(", ") : `${list.slice(0, 2).join(", ")} +${list.length - 2}`
  if (!models.length && !servers.length) {
    return { models: running ? "None yet" : "Not recorded", servers: "" }
  }
  return {
    models: models.length ? fmtList(models) : "Model not recorded",
    servers: servers.length ? fmtList(servers) : "",
  }
}

export type HistoryTableProps = {
  projectId: string
  rows: Past[]
  questHref?: (q: { id: string; project: string; n: number }) => string
  now?: number
  prefix?: string
  initialShown?: number
  initialExpanded?: string[]
}

/** Real table of quests (running first, then finished newest first), ten at a time with expandable details. */
export function HistoryTable({ projectId, rows, questHref, now = Date.now(), prefix, initialShown = PAGE_SIZE, initialExpanded = [] }: HistoryTableProps) {
  const autoId = useId().replace(/[^a-zA-Z0-9_-]/g, "")
  const patPrefix = prefix ?? `hp-${autoId}`
  const [shown, setShown] = useState(initialShown)
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {}
    for (const id of initialExpanded) init[id] = true
    return init
  })

  const hrefOf = (r: Past) => questHref ? questHref({ id: r.id, project: projectId, n: r.n }) : `#w/${projectId}/quest/${r.id}`
  const visible = rows.slice(0, shown)
  const remaining = Math.max(0, rows.length - visible.length)
  const toggle = (id: string) => setExpanded(prev => ({ ...prev, [id]: !prev[id] }))

  const captionText = rows.length === 1
    ? "1 quest, newest first. Select a row to open its full time breakdown, second tries and runs."
    : `${rows.length} quests, newest first. Running quests come first. Select any row to open its full breakdown.`

  return <>
    {!prefix && <PatternDefs prefix={patPrefix} />}
    <div className="hist-table-wrap">
      <table className="hist-table" role="table">
        <caption>{captionText}</caption>
        <thead role="rowgroup">
          <tr role="row">
            <th scope="col" role="columnheader" className="hist-col-quest">Quest</th>
            <th scope="col" role="columnheader" className="hist-col-long">How long</th>
            <th scope="col" role="columnheader" className="hist-col-bar">Where the time went</th>
            <th scope="col" role="columnheader" className="hist-col-again">Second tries and rounds</th>
            <th scope="col" role="columnheader" className="hist-col-runs">Models and servers</th>
          </tr>
        </thead>
        <tbody role="rowgroup">
          {visible.map(row => {
            const open = !!expanded[row.id]
            const running = !isFinished(row.state)
            const detailId = `hist-detail-${row.id}`
            const bd = allocateParts(row)
            const { models, servers } = summarizeRuns(row, running)
            const againText = row.again.length === 0 ? "No second tries" : row.again.length === 1 ? "1 second try" : `${row.again.length} second tries`
            const roundsText = row.rounds === 0 ? "No judge round" : row.rounds === 1 ? "1 judge round" : `${row.rounds} judge rounds`
            const mergesText = row.merges > 0 ? (row.merges === 1 ? "1 merge" : `${row.merges} merges`) : ""

            return <Fragment key={row.id}>
              <tr
                className="hist-row"
                role="row"
                data-open={open || undefined}
                data-running={running || undefined}
                data-state={row.state}
                onClick={e => {
                  if ((e.target as Element | null)?.closest?.("a, button")) return
                  toggle(row.id)
                }}
              >
                <th scope="row" role="rowheader">
                  <div className="hist-quest-cell">
                    <button
                      type="button"
                      className="hist-toggle"
                      aria-expanded={open}
                      aria-controls={detailId}
                      aria-label={`${open ? "Hide" : "Show"} details for quest ${row.n}`}
                      onClick={() => toggle(row.id)}
                    >
                      <svg className="icon" width={16} height={16} viewBox="0 0 24 24" aria-hidden="true">
                        <path d="M6 9l6 6 6-6" />
                      </svg>
                    </button>
                    <div className="hist-quest-info">
                      <a className="hist-quest-link" href={hrefOf(row)}>Quest {row.n}: {row.title}</a>
                      <div className="hist-quest-meta">
                        {running && <span className="hist-badge" data-kind="running">Still running · {questStateWords[row.state]}</span>}
                        {row.state === "stopped" && <span className="hist-badge" data-kind="stopped">Stopped</span>}
                        <span>{fmtShortDate(row.ended ?? row.at, now)}</span>
                      </div>
                    </div>
                  </div>
                </th>

                <td role="cell">
                  <span className="hist-label" aria-hidden="true">How long</span>
                  <div className="hist-duration-line">
                    <span className="hist-duration">{fmtDuration(row.minutes)}</span>
                    {running && <span className="hist-sub">so far</span>}
                  </div>
                </td>

                <td role="cell">
                  <span className="hist-label" aria-hidden="true">Where the time went</span>
                  <TimeBar past={row} prefix={patPrefix} />
                  {row.partial && <p className="hist-partial-note">{partialNote}</p>}
                </td>

                <td role="cell">
                  <span className="hist-label" aria-hidden="true">Second tries and rounds</span>
                  <div className="hist-cell-lines">
                    <span>{againText}</span>
                    <span className="hist-cell-dim">{roundsText}{mergesText ? ` · ${mergesText}` : ""}</span>
                  </div>
                </td>

                <td role="cell">
                  <span className="hist-label" aria-hidden="true">Models and servers</span>
                  <div className="hist-cell-lines">
                    <span>{models}</span>
                    {servers && <span className="hist-cell-dim">{servers}</span>}
                  </div>
                </td>
              </tr>

              {open && <tr id={detailId} className="hist-detail-row" role="row">
                <td colSpan={5} role="cell">
                  <div className="hist-detail">
                    <div className="hist-detail-block">
                      <h3>Where the time went ({fmtExactMin(bd.total)})</h3>
                      <ul className="hist-parts-list">
                        {bd.entries.map(e => (
                          <li key={e.part}>
                            <span className="hist-part-name">
                              <Swatch part={e.part} prefix={patPrefix} />
                              <span>{partWords[e.part]}</span>
                            </span>
                            <span className="hist-part-val">
                              {fmtExactMin(e.minutes)}{e.minutes >= 60 ? ` (${fmtDuration(e.minutes)})` : ""} · {Math.round(e.pct)}%
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>

                    <div className="hist-detail-block">
                      <h3>Second tries and lost runs ({row.again.length})</h3>
                      {!row.again.length ? <p className="hist-cell-dim">No second tries.</p> : (
                        <ul className="hist-detail-list">
                          {row.again.map((a, idx) => (
                            <li key={`${a.at}-${idx}`}>
                              <div className="hist-detail-head">
                                <b>{whoLabel(a.who, a.n)}</b>
                                <span className="hist-cause-tag">{causeWords[a.cause]}</span>
                                <span>{fmtWhen(a.at, now)}</span>
                                {a.model && <span>{formatModelName(a.model)}</span>}
                                {a.server && <span>{a.server}</span>}
                              </div>
                              <p className="hist-detail-why">{a.why || "No note recorded."}</p>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>

                    <div className="hist-detail-block">
                      <h3>Runs ({row.runs.length})</h3>
                      {!row.runs.length ? <p className="hist-cell-dim">No runs recorded.</p> : (
                        <ul className="hist-detail-list">
                          {row.runs.map((r, idx) => (
                            <li key={`${r.started}-${r.who}-${r.n ?? ""}-${idx}`}>
                              <div className="hist-detail-head">
                                <b>{whoLabel(r.who, r.n)}</b>
                                <span>{r.ended !== undefined ? fmtDuration(Math.max(0, r.ended - r.started) / 60_000) : "Still running"}</span>
                              </div>
                              <div className="hist-detail-head">
                                <span>{r.model ? formatModelName(r.model) : "Model not recorded"}</span>
                                <span>·</span>
                                <span>{r.server}</span>
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </div>
                </td>
              </tr>}
            </Fragment>
          })}
        </tbody>
      </table>
    </div>
    {remaining > 0 && (
      <div className="hist-more-wrap">
        <button type="button" className="hist-more-btn" onClick={() => setShown(s => s + PAGE_SIZE)}>
          Show older ({Math.min(PAGE_SIZE, remaining)} of {remaining} left)
        </button>
      </div>
    )}
  </>
}

function ReasonCard({ reason, projectId, questIdByN, questHref }: {
  reason: Reason
  projectId: string
  questIdByN: Map<number, string>
  questHref?: (q: { id: string; project: string; n: number }) => string
}) {
  const [showAll, setShowAll] = useState(false)
  const limit = 8
  const list = showAll ? reason.quests : reason.quests.slice(0, limit)
  const more = reason.quests.length - list.length

  const linkOf = (n: number) => {
    const id = questIdByN.get(n)
    if (!id) return `#w/${projectId}/board`
    return questHref ? questHref({ id, project: projectId, n }) : `#w/${projectId}/quest/${id}`
  }

  return <li className="hist-reason">
    <div className="hist-reason-head">
      <h3>{causeWords[reason.cause]}</h3>
      <span className="hist-reason-count">{reason.count} {reason.count === 1 ? "time" : "times"}</span>
    </div>
    {reason.example && <p className="hist-reason-example">{reason.example}</p>}
    <div className="hist-reason-quests">
      <span>In:</span>
      {list.map(n => <a key={n} className="hist-qlink" href={linkOf(n)}>Quest {n}</a>)}
      {more > 0 && <button type="button" className="quiet" onClick={() => setShowAll(true)}>Show {more} more</button>}
    </div>
  </li>
}

export type HistoryViewProps = {
  projectId: string
  data: History
  running?: Past[]
  questHref?: (q: { id: string; project: string; n: number }) => string
  now?: number
  initialExpanded?: string[]
}

/** Pure body of the History page: comparison, legend + table, and most frequent reasons. */
export function HistoryView({ projectId, data, running = [], questHref, now = Date.now(), initialExpanded }: HistoryViewProps) {
  const autoId = useId().replace(/[^a-zA-Z0-9_-]/g, "")
  const patPrefix = `hv-${autoId}`
  const rows = useMemo(() => [...running, ...data.quests], [running, data.quests])

  const questIdByN = useMemo(() => {
    const m = new Map<number, string>()
    for (const r of rows) m.set(r.n, r.id)
    return m
  }, [rows])

  const legendParts = useMemo(() => {
    const used = new Set<Part>()
    for (const r of rows) {
      const bd = allocateParts(r)
      for (const e of bd.entries) used.add(e.part)
    }
    const list = PARTS.filter(p => used.has(p))
    return list.length ? list : (["unknown"] as Part[])
  }, [rows])

  return <div className="hist-column">
    <PatternDefs prefix={patPrefix} />

    <section className="hist-section" aria-labelledby="hist-changes-head">
      <h2 id="hist-changes-head">What changed</h2>
      <div className="hist-changes-card">
        <ul className="hist-changes-list">
          {data.changes.map((line, i) => <li key={i}>{line}</li>)}
        </ul>
      </div>
    </section>

    <section className="hist-section" aria-labelledby="hist-quests-head">
      <h2 id="hist-quests-head">Last quests</h2>
      {!rows.length ? (
        <div className="hist-empty">
          <h3>No quests yet</h3>
          <p>Tell the God what you want. Each quest and where its time went will appear here.</p>
        </div>
      ) : (
        <>
          <div className="hist-legend-wrap">
            <p className="hist-scale-note">Each bar shows the full time of its quest (100%). Compare total length in the How long column.</p>
            <ul className="hist-legend" aria-label="Time bar legend">
              {legendParts.map(part => (
                <li key={part}>
                  <Swatch part={part} prefix={patPrefix} />
                  <span>{partWords[part]}</span>
                </li>
              ))}
            </ul>
          </div>
          <HistoryTable
            projectId={projectId}
            rows={rows}
            questHref={questHref}
            now={now}
            prefix={patPrefix}
            initialExpanded={initialExpanded}
          />
        </>
      )}
    </section>

    {rows.length > 0 && (
      <section className="hist-section" aria-labelledby="hist-reasons-head">
        <h2 id="hist-reasons-head">Most frequent reasons for a second try</h2>
        {!data.reasons.length ? (
          <p className="dim">No second tries recorded in finished quests yet.</p>
        ) : (
          <ul className="hist-reasons">
            {data.reasons.map(r => (
              <ReasonCard
                key={r.cause}
                reason={r}
                projectId={projectId}
                questIdByN={questIdByN}
                questHref={questHref}
              />
            ))}
          </ul>
        )}
      </section>
    )}
  </div>
}

export type HistoryPageProps = {
  project: Project
  quests: Quest[]
  tasks: Task[]
  now?: number
  onBack?: () => void
  questHref?: (q: { id: string; project: string; n: number }) => string
  picture?: ReactNode
}

/** Full routed page `w/<project>/history` for the owner. Computes history() live with useMemo. */
export function HistoryPage({ project, quests, tasks, now, onBack, questHref, picture }: HistoryPageProps) {
  const stableNow = useRef(Date.now()).current
  const clockNow = now ?? stableNow

  const { data, running } = useMemo(() => {
    const data = history(quests, tasks, project.id, clockNow)
    const active = quests
      .filter(q => q.project === project.id && !isFinished(q.state))
      .sort((a, b) => b.at - a.at || b.n - a.n)
    const byQuest = new Map<string, Task[]>()
    for (const t of tasks) {
      const list = byQuest.get(t.quest)
      if (list) list.push(t)
      else byQuest.set(t.quest, [t])
    }
    const running = active.map(q => past(q, byQuest.get(q.id) ?? [], clockNow))
    return { data, running }
  }, [quests, tasks, project.id, clockNow])

  return <>
    <header className="bar-top">
      <button
        type="button"
        className="icon-button back always hist-back"
        aria-label="Back to the God"
        title="Back to the God"
        onClick={onBack}
      >
        <svg className="icon" width={18} height={18} viewBox="0 0 24 24" aria-hidden="true">
          <path d="M15 4l-8 8 8 8" />
        </svg>
      </button>
      {picture}
      <div className="who">
        <h1>History</h1>
        <small>{project.name}</small>
      </div>
    </header>
    <div className="page hist-page">
      <HistoryView
        projectId={project.id}
        data={data}
        running={running}
        questHref={questHref}
        now={clockNow}
      />
    </div>
  </>
}
