import type { RefObject } from "react"
import { noticeOf } from "../../../notice.ts"
import { failedProof, hasEvidence, isVerified, proofProgress, provenRows } from "../../../proven.ts"
import { snippet } from "../../../reply.ts"
import type { Project, Quest, Task } from "../../../types.ts"
import { questCiteAttr } from "../../cite.tsx"
import { ProofRowItem, wishPromiseRows } from "../../proof.tsx"
import { buildWounds } from "../fight.tsx"
import { confirmedDelivery } from "../delivery.ts"
import { Button, Plate } from "../kit.tsx"
import { QuestFindings } from "../quest-summary.tsx"
import { extraProofStatus, summarizeMissingProofs } from "./proof-text.ts"
import { plainOutcome } from "./summary.ts"
import css from "./proof-overview.css" with { type: "text" }

export function ProofOverview({ quest, project, tasks, headingRef, onQuest, citeDisabled, citeRevealSeq, openProofKeys, proofOutputs, onMark }: {
  quest: Quest
  project?: Project
  tasks: Task[]
  headingRef: RefObject<HTMLHeadingElement | null>
  onQuest: () => void
  citeDisabled?: boolean
  citeRevealSeq?: number
  openProofKeys?: ReadonlySet<string>
  proofOutputs?: Readonly<Record<string, string>>
  onMark?: (file: File) => true | string | Promise<true | string>
}) {
  const wishRows = wishPromiseRows(quest)
  const rows = wishRows ?? provenRows(quest, tasks)
  const counts = proofProgress(rows)
  const findings = buildWounds(quest, tasks).filter(wound => wound.state !== "healed")
  const approval = quest.state === "push?"
  const review = quest.state === "judging"
  const delivered = quest.state === "delivered"
  const extra = extraProofStatus(rows, quest.proofs, delivered || quest.state === "stopped")
  const totalFailed = counts.failed + extra.failed.length
  const verified = rows.length > 0 && counts.proven === rows.length && totalFailed === 0
  const allChecks = [...new Map([...(quest.proofs ?? []), ...rows.flatMap(r => r.proofs)].map(p => [p.id, p])).values()]
  const missingLinked = rows.flatMap(r => r.proofs).filter(p => !failedProof(p) && !hasEvidence(p))
  const uniqueMissingLinked = [...new Map(missingLinked.map(p => [p.id, p])).values()]
  const verifiedCmds = allChecks.filter(isVerified).length
  const cmdDenom = allChecks.length - allChecks.filter(p => !isVerified(p) && hasEvidence(p)).length
  const verdict = totalFailed ? "A proof check failed"
    : verified ? "All checks proven"
    : review ? "The Angel is reviewing"
    : !delivered && counts.pending ? "Checks pending"
    : counts.pictures && !counts.unproven && !counts.pending ? "Picture evidence available"
    : "Proof incomplete"
  const showPartialDetail = !verified && verifiedCmds > 0 && uniqueMissingLinked.length > 0
  const meterTotal = rows.length + extra.failed.length
  const change = (quest.notice || quest.customers || quest.built)
    ? plainOutcome(noticeOf(quest).customers, 240)
    : ""
  const rowCite = questCiteAttr(quest, {
    part: "proof",
    where: `Quest ${quest.n}: ${snippet(quest.title, 60)}, proof`,
    disabled: citeDisabled,
  })

  return <>
    <style>{css}</style>
    <section className="qp-proof-overview" aria-label="Proof overview">
      <h1 ref={headingRef} tabIndex={-1} className="gq-proof-heading">Proof · {quest.title}</h1>
      <Plate as="section" tone={totalFailed ? "bad" : "calm"} cut="sm" className="qp-proof-result">
        <h2>{verdict}</h2>
        {change && <p>{change}</p>}
        {meterTotal > 0 && (
          <div className="qp-proof-meter" aria-hidden="true">
            {counts.proven > 0 && <span data-result="proven" style={{ flex: counts.proven }} />}
            {totalFailed > 0 && <span data-result="failed" style={{ flex: totalFailed }} />}
            {meterTotal > counts.proven + totalFailed && <span style={{ flex: meterTotal - counts.proven - totalFailed }} />}
          </div>
        )}
        <ul className="qp-proof-counts" aria-label="Check results">
          <li data-result={counts.proven > 0 ? "proven" : undefined}>
            {rows.length > 0 ? `${counts.proven} of ${rows.length} proven` : "No checks recorded"}
          </li>
          {totalFailed > 0 && <li data-result="failed">{totalFailed} failed</li>}
          {counts.pending > 0 && <li>{delivered ? `${counts.pending} unrun` : `${counts.pending} pending`}</li>}
          {counts.unproven > 0 && <li>{counts.unproven} unproven</li>}
          {counts.pictures > 0 && <li>{counts.pictures} with pictures</li>}
          {showPartialDetail && <li>{`${verifiedCmds} of ${cmdDenom} checks passed`}</li>}
          {showPartialDetail && <li>{summarizeMissingProofs(uniqueMissingLinked, delivered || quest.state === "stopped")}</li>}
          {extra.summary && <li>{extra.summary}</li>}
        </ul>
        {counts.failedCheck && <p>Failed check · {snippet(counts.failedCheck, 160)}</p>}
        {!!findings.length && <QuestFindings quest={quest} wounds={findings} />}
        {approval ? (
          <div className="qp-proof-next">
            <p>The Angel passed it. {project?.live ? "Review the release on the Quest tab." : "Review the changes before updating the repository."}</p>
            <Button kind="you" size="sm" onClick={onQuest}>Review decision</Button>
          </div>
        ) : delivered ? <p>{confirmedDelivery(quest, project?.live) ? "This quest is live." : "This quest has been delivered."}</p> : null}
      </Plate>
      {wishRows && (
        <section className="qp-wish-proof" aria-label="Original wish promises">
          <ol className="proof-list">
            {wishRows.map(row => (
              <ProofRowItem
                key={row.key}
                row={row}
                defaultOpen={openProofKeys?.has(row.key)}
                forceOpenSeq={citeRevealSeq}
                outputs={proofOutputs}
                cite={rowCite}
                onMark={onMark}
              />
            ))}
          </ol>
        </section>
      )}
    </section>
  </>
}
