/** What a quest that only looked found: the short answer first, then the report, and a quest for each thing it suggests. */
import { memo } from "react"
import type { Report } from "../types.ts"
import { Button } from "./game/kit.tsx"
import { Icon } from "./icons.tsx"
import { Markdown } from "./markdown.tsx"
import { ReportFold, type ReportFolds } from "./report-body.tsx"
import { shortModel } from "./promises.tsx"

const long = (text: string) => text.length > 600 || text.split("\n").length > 10

export const ReportView = memo(function ReportView({ quest, folds, report, canAct, tell, linkOf, cite }: {
  quest: string
  folds?: ReportFolds
  report: Report
  /** Only the owner, in a workspace that runs, may make quests of the suggestions. */
  canAct: boolean
  tell: (what: string, text?: string) => boolean
  /** Where the quest with this number is shown. */
  linkOf?: (n: number) => string | undefined
  cite?: { "data-cite"?: string }
}) {
  return <section className="report" aria-label="The answer" data-target="report" {...cite}>
    <p className="report-short">{report.short}</p>
    {report.ref && !report.text
      ? <ReportFold key={JSON.stringify([quest, "answer", report.ref])} folds={folds}
          read={{ quest, source: "answer", ref: report.ref }}>Read the full report</ReportFold>
      : report.text && (long(report.text)
      ? <details className="report-fold"><summary><Icon name="down" size={16} />Read the full report</summary><Markdown output text={report.text} /></details>
      : <Markdown output text={report.text} />)}
    {report.parts?.map((p, i) => {
      const label = <><span>{p.title}</span>{p.model && <code title={p.model}>{shortModel(p.model)}</code>}</>
      if (p.ref && !p.text) return <ReportFold key={JSON.stringify([quest, i, p.ref])} folds={folds}
        read={{ quest, source: "part", index: i, ref: p.ref }}>{label}</ReportFold>
      return <details key={i} className="report-fold">
        <summary><Icon name="down" size={16} />{label}</summary>
        <Markdown output text={p.text} />
      </details>
    })}
    {!!report.suggests.length && <ul className="report-suggests" aria-label="Suggested next">
      {report.suggests.map((s, i) => {
        const href = s.quest === undefined ? undefined : linkOf?.(s.quest)
        return <li key={i}>
          <b>{s.title}</b>
          <span>{s.goal}</span>
          {s.quest !== undefined
            ? canAct && (href ? <a href={href}>Made into quest {s.quest}</a> : <em>Made into quest {s.quest}</em>)
            : canAct && <Button kind="quiet" size="sm" value={i} onClick={() => tell("make", String(i))}>Make a quest of it</Button>}
        </li>
      })}
    </ul>}
  </section>
})
