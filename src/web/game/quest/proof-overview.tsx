import type { RefObject } from "react"
import { noticeOf } from "../../../notice.ts"
import { proofProgress, provenRows } from "../../../proven.ts"
import { snippet } from "../../../reply.ts"
import type { Project, Quest, Task } from "../../../types.ts"
import { buildWounds } from "../fight.tsx"
import { Button, Plate } from "../kit.tsx"
import { QuestFindings } from "../quest-summary.tsx"
import css from "./proof-overview.css" with { type: "text" }

export function ProofOverview({ quest, project, tasks, headingRef, onQuest }: {
  quest: Quest
  project?: Project
  tasks: Task[]
  headingRef: RefObject<HTMLHeadingElement | null>
  onQuest: () => void
}) {
  const rows = provenRows(quest, tasks)
  const counts = proofProgress(rows)
  const findings = buildWounds(quest, tasks).filter(wound => wound.state !== "healed")
  const approval = quest.state === "push?"
  const verified = rows.length > 0 && counts.proven === rows.length
  const review = quest.state === "judging"
  const delivered = quest.state === "delivered"
  const verdict = counts.failed ? "A proof check failed"
    : verified ? "All checks proven"
    : review ? "The Angel is reviewing"
    : counts.pending ? "Checks pending"
    : counts.pictures ? "Picture evidence available"
    : "Proof incomplete"
  const change = (quest.notice || quest.customers || quest.built) && snippet(noticeOf(quest).customers, 240)

  return <>
    <style>{css}</style>
    <section className="qp-proof-overview" aria-label="Proof overview">
      <h1 ref={headingRef} tabIndex={-1} className="gq-proof-heading">Proof · {quest.title}</h1>
      <Plate as="section" tone={counts.failed ? "bad" : "calm"} cut="sm" className="qp-proof-result">
        <h2>{verdict}</h2>
        {change && <p>{change}</p>}
        {rows.length > 0 && (
          <div className="qp-proof-meter" aria-hidden="true">
            {counts.proven > 0 && <span data-result="proven" style={{ flex: counts.proven }} />}
            {counts.failed > 0 && <span data-result="failed" style={{ flex: counts.failed }} />}
            {rows.length > counts.proven + counts.failed && <span style={{ flex: rows.length - counts.proven - counts.failed }} />}
          </div>
        )}
        <ul className="qp-proof-counts" aria-label="Check results">
          <li data-result={counts.proven > 0 ? "proven" : undefined}>
            {rows.length > 0 ? `${counts.proven} of ${rows.length} proven` : "No checks recorded"}
          </li>
          {counts.failed > 0 && <li data-result="failed">{counts.failed} failed</li>}
          {counts.pending > 0 && <li>{counts.pending} pending</li>}
          {counts.unproven > 0 && <li>{counts.unproven} unproven</li>}
          {counts.pictures > 0 && <li>{counts.pictures} with pictures</li>}
        </ul>
        {counts.failedCheck && <p>Failed check · {snippet(counts.failedCheck, 160)}</p>}
        {!!findings.length && <QuestFindings quest={quest} wounds={findings} />}
        {approval ? (
          <div className="qp-proof-next">
            <p>The Angel passed it. {project?.live ? "Review the release on the Quest tab." : "Review the changes before updating the repository."}</p>
            <Button kind="you" size="sm" onClick={onQuest}>Review decision</Button>
          </div>
        ) : delivered ? <p>{project?.live ? "This quest is live." : "This quest has been delivered."}</p> : null}
      </Plate>
    </section>
  </>
}
