import { useMemo, type ReactNode } from "react"
import { MIN_TASKS, type ModelReport } from "../../model-history.ts"
import { compareEveryday, type SavingComparison } from "../../model-savings.ts"
import { Section } from "../settings/row.tsx"
import { injectStyleOnce } from "../style-once.ts"
import modelReportCss from "./model-report.css" with { type: "text" }

injectStyleOnce("model-report", modelReportCss)

type Row = ModelReport["rows"][number]
type Name = (model: string) => string

function duration(ms: number) {
  const n = Math.abs(ms)
  if (n > 0 && n < 1) return "under 1 ms"
  if (n < 1000) return `${Math.round(n)} ms`
  const seconds = Math.round(n / 1000)
  if (seconds < 60) return `${seconds} s`
  const minutes = Math.floor(seconds / 60)
  return [minutes >= 60 && `${Math.floor(minutes / 60)} h`, minutes % 60 && `${minutes % 60} min`,
    seconds % 60 && `${seconds % 60} s`].filter(Boolean).join(" ")
}

function result(c: SavingComparison) {
  const net = duration(c.netSavingMs)
  switch (c.verdict) {
    case "insufficient": return "Insufficient evidence to compare these models."
    case "saved": return `Saved ${net} per task overall.`
    case "outweighed": return `Repairs outweighed the time saved. Each task took ${net} longer overall.`
    case "even": return "Tied overall after repairs and handoffs."
    case "slower": return c.firstSavingMs < 0 ? "Slower on the first attempt." : "Tied on the first attempt."
  }
}

function Comparison({ c, name }: { c: SavingComparison; name: Name }) {
  const difference = (ms: number) => ms === 0 ? "tied" : `${duration(ms)} ${ms > 0 ? "faster" : "slower"}`
  return <article>
    <h3>{name(c.cheap)} ({c.cheapCount}) vs {name(c.other)} ({c.otherCount})</h3>
    <strong>{result(c)}</strong>
    {c.verdict !== "insufficient" && <p>
      First attempt {difference(c.firstSavingMs)}. Repairs and handoffs {c.repairMs === 0
        ? "took equal time" : `took ${duration(c.repairMs)} ${c.repairMs > 0 ? "more" : "less"}`}.
      {c.verdict === "slower" && ` Overall ${difference(c.netSavingMs)}.`}
    </p>}
  </article>
}

function rate(count: number, total: number, relevant = total) {
  const share = relevant >= MIN_TASKS && total ? ` (${Math.round(count * 1000 / total) / 10}%)` : ""
  return `${count} of ${total}${share}`
}

function ModelWork({ row, total, name }: { row: Row; total: number; name: Name }) {
  return <article>
    <h3>{name(row.model)}</h3>
    <dl>
      <div><dt>Finished</dt><dd>{rate(row.finished, total, row.finished)}</dd></div>
      <div><dt>Repair tasks finished</dt><dd>{row.repairTasks}</dd></div>
      <div><dt>Started</dt><dd>{row.started}</dd></div>
      <div><dt>Passed first try</dt><dd>{rate(row.firstTry, row.started)}</dd></div>
      <div><dt>Needed retries</dt><dd>{rate(row.repaired, row.started)}</dd></div>
      <div><dt>Measured time</dt><dd>{row.timedAttempts ? duration(row.measuredMs) : "Unavailable"}</dd></div>
      <div><dt>Attempts timed</dt><dd>{row.timedAttempts} of {row.attempts}</dd></div>
    </dl>
  </article>
}

export function ModelHistory({ workspace, report, name, children, comparisons }: {
  workspace: string
  report: ModelReport
  name: Name
  children?: ReactNode
  comparisons?: readonly SavingComparison[]
}) {
  const pairs = useMemo(() => comparisons ?? compareEveryday(report.samples), [comparisons, report.samples])
  const first = pairs.find(c => c.verdict !== "insufficient") ?? pairs[0]
  const rest = pairs.filter(c => c !== first)
  const scope = <p>Small quests with one builder. Counts show tasks started by each model. Times describe the first model compared with the second.
    We compare average time per task including repairs and handoffs.</p>
  return <>
    <Section title="Everyday time savings" wide>
      <div className="model-report">
        <p>Workspace <b>{workspace}</b> · {report.questCount} recent delivered {report.questCount === 1 ? "quest" : "quests"} (up to 50) · {report.taskCount} completed builder and repair {report.taskCount === 1 ? "task" : "tasks"}</p>
        {first && scope}
        {first ? <Comparison c={first} name={name} /> : <strong>Insufficient evidence to compare models.</strong>}
        {!!rest.length && <p>{rest.length} more {rest.length === 1 ? "comparison" : "comparisons"} below the settings.</p>}
      </div>
    </Section>
    {children}
    <Section title="Work by model" wide>
      <div className="model-report">
        {!!rest.length && <>{scope}<div className="mr-grid">{rest.map(c =>
          <Comparison key={JSON.stringify([c.cheap, c.other])} c={c} name={name} />)}</div></>}
        <p>Each task counts once for the model that finished it. First tries and retries are grouped by the starting model. Infrastructure interruptions do not count as failures.
          Rates appear from {MIN_TASKS} starts or finishes per model.</p>
        <p>Unknown finishing model <b>{report.unknownFinished} of {report.taskCount}</b>. Tokens and cost were not recorded.</p>
        {!report.taskCount && <p>No completed builder or repair tasks yet.</p>}
        <div className="mr-grid">{report.rows.map(row =>
          <ModelWork key={row.model} row={row} name={name} total={report.taskCount} />)}</div>
      </div>
    </Section>
  </>
}
