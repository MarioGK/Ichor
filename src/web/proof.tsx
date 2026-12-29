/** Proof of work UI: rows from provenRows(), lazy real output from /media/ID, task proof line, card count line, and plan proofs. */
import { Button } from "./game/kit.tsx"
import { memo, useCallback, useEffect, useState } from "react"
import {
  proofEmptyRowNote,
  proofNoPictureNote,
  proofNoRunNote,
  proofPictureCaption,
  proofRowSummary,
  proofRunFacts,
  proofSaidLine,
  taskProofSummary,
} from "../proof-passages.ts"
import { noSmallProof, provenCount, provenRows, type Row } from "../proven.ts"
import { snippet } from "../reply.ts"
import type { ProofRun, Quest, Task } from "../types.ts"
import { wishProofRows } from "../wish-proof.ts"
import { questCiteAttr } from "./cite.tsx"
import { Shots } from "./promises.tsx"
import { Icon } from "./ui.tsx"
import proofCss from "./proof.css" with { type: "text" }
import { injectStyleOnce } from "./style-once.ts"

injectStyleOnce("proof", proofCss)

const MAX_INITIAL_ROWS = 6
const mediaUrl = (id: string) => `/media/${encodeURIComponent(id)}`

/** Original-wish promise rows when wish text is available or explicitly cut. */
export function wishPromiseRows(q: Quest): Row[] | undefined {
  const rows = wishProofRows(q)
  if (rows.length === 1 && rows[0]!.key === "wish-unavailable" && !q.wordsCut) return undefined
  return rows.length ? rows : undefined
}

/** Collects picture media IDs already shown inside ProofList or ProofOverview rows so they are not duplicated elsewhere. */
export function proofShotIds(q: Quest, tasks: Task[]): Set<string> {
  const ids = new Set<string>()
  for (const row of provenRows(q, tasks)) {
    for (const p of row.proofs) {
      if (p.shot) ids.add(p.shot)
    }
  }
  for (const row of wishProofRows(q)) {
    for (const p of row.proofs) {
      if (p.shot) ids.add(p.shot)
    }
  }
  return ids
}

/** Distinct forged icon per proof state (never colour alone); green only for `proven`. */
export function ProofMark({ state, size = 18 }: { state: Row["state"]; size?: number }) {
  const name =
    state === "proven" ? "check"
      : state === "picture" ? "picture"
      : state === "not" ? "alert"
      : state === "runs" ? "now"
      : "clock"
  return <span className="proof-mark" data-proof={state} aria-hidden="true">
    <Icon name={name} size={size} />
  </span>
}

function ProofThumb({ id, alt }: { id: string; alt: string }) {
  const [gone, setGone] = useState(false)
  if (gone) return <span className="proof-thumb proof-thumb-gone">Picture is gone</span>
  return <span className="proof-thumb">
    <img src={mediaUrl(id)} alt={alt} loading="lazy" onError={() => setGone(true)} />
  </span>
}

type FetchState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ok"; text: string }
  | { kind: "gone" }
  | { kind: "offline" }
  | { kind: "error" }

/** Fetches real command output from /media/ID only when opened, showing plain text only (never HTML or Markdown). */
export function ProofOutput({
  run,
  open,
  outputs,
}: {
  run: ProofRun
  open: boolean
  outputs?: Readonly<Record<string, string>>
}) {
  const [state, setState] = useState<FetchState>({ kind: "idle" })
  const [tries, setTries] = useState(0)
  const retry = useCallback(() => setTries(n => n + 1), [])
  const outId = run.out
  const preloaded = outId && outputs && Object.hasOwn(outputs, outId) ? outputs[outId] : undefined

  useEffect(() => {
    if (!open || !outId || preloaded !== undefined) return
    const ac = new AbortController()
    setState({ kind: "loading" })
    fetch(mediaUrl(outId), { signal: ac.signal })
      .then(async res => {
        if (ac.signal.aborted) return
        if (res.status === 404) {
          setState({ kind: "gone" })
          return
        }
        if (!res.ok) {
          setState({ kind: "error" })
          return
        }
        const text = await res.text()
        if (!ac.signal.aborted) setState({ kind: "ok", text })
      })
      .catch(() => {
        if (ac.signal.aborted) return
        setState({ kind: "offline" })
      })
    return () => ac.abort()
  }, [open, outId, preloaded, tries])

  if (!open) return null

  if (preloaded !== undefined) {
    return preloaded
      ? <pre className="proof-out">{preloaded}</pre>
      : <p className="proof-note">The command produced no output.</p>
  }

  if (!outId) {
    return run.last
      ? <pre className="proof-out">{run.last}</pre>
      : <p className="proof-note">No output was saved for this run.</p>
  }

  if (state.kind === "idle" || state.kind === "loading") {
    return <p className="proof-out-state" role="status">Loading the real output…</p>
  }
  if (state.kind === "gone") {
    return <p className="proof-out-state" role="status">
      <span>The output file is gone.</span>
      <Button feelKind={false} type="button" className="quiet proof-retry" onClick={retry}>Try again</Button>
    </p>
  }
  if (state.kind === "offline") {
    return <p className="proof-out-state" role="status">
      <span>No connection, so the output could not be loaded.</span>
      <Button feelKind={false} type="button" className="quiet proof-retry" onClick={retry}>Try again</Button>
    </p>
  }
  if (state.kind === "error") {
    return <p className="proof-out-state" role="status">
      <span>The output could not be loaded right now.</span>
      <Button feelKind={false} type="button" className="quiet proof-retry" onClick={retry}>Try again</Button>
    </p>
  }
  return state.text
    ? <pre className="proof-out">{state.text}</pre>
    : <p className="proof-note">The command produced no output.</p>
}

function ProofRunBlock({
  label,
  run,
  expectedExit,
  isBefore,
  open,
  outputs,
}: {
  label: string
  run: ProofRun
  expectedExit?: number
  isBefore?: boolean
  open: boolean
  outputs?: Readonly<Record<string, string>>
}) {
  const facts = proofRunFacts(label, run, expectedExit, isBefore)
  return <div className="proof-run">
    <span className="qp-kicker">{facts.label}</span>
    <dl className="proof-facts">
      <div><dt>Exit code</dt><dd>{facts.exit}</dd></div>
      <div><dt>Time</dt><dd>{facts.time}</dd></div>
      <div><dt>Server</dt><dd>{facts.server}</dd></div>
      <div><dt>Commit</dt><dd><code>{facts.commit}</code></dd></div>
    </dl>
    <ProofOutput run={run} open={open} outputs={outputs} />
  </div>
}

export function ProofRowItem({
  row,
  defaultOpen,
  forceOpenSeq,
  outputs,
  cite,
  showRepo,
  onMark,
}: {
  row: Row
  defaultOpen?: boolean
  forceOpenSeq?: number
  outputs?: Readonly<Record<string, string>>
  cite?: { "data-cite"?: string }
  showRepo?: boolean
  onMark?: (file: File) => true | string | Promise<true | string>
}) {
  const [open, setOpen] = useState(!!defaultOpen)
  useEffect(() => {
    if (forceOpenSeq) setOpen(true)
  }, [forceOpenSeq])
  const summary = proofRowSummary(row)
  const saidLine = proofSaidLine(row.said)
  const pics = row.state === "picture" ? row.proofs.filter(p => !!p.shot) : []

  return <li className="proof-item" {...cite}>
    <details
      className="proof-row"
      data-proof={row.state}
      data-proof-key={row.key}
      open={open || undefined}
      onToggle={e => {
        const next = e.currentTarget.open
        if (next !== open) setOpen(next)
      }}
    >
      <summary className="proof-summary">
        <span className="proof-lead"><ProofMark state={row.state} /></span>
        <span className="proof-summary-main">
          <span className="proof-what">{row.what}</span>
          <span className="proof-sub">
            <span className="proof-badge" data-proof={row.state}>{summary.badge}</span>
            {summary.cmd && <code className="proof-cmd">{summary.cmd}</code>}
            {summary.res && <span className="proof-res">{summary.res}</span>}
            {summary.more && <span className="proof-more-runs">{summary.more}</span>}
            {summary.why && <span className="proof-why-inline">{summary.why}</span>}
          </span>

          {pics.length > 0 && <span className="proof-thumbs">
            {pics.map((p, i) => <ProofThumb key={`${p.shot}-${i}`} id={p.shot!} alt={proofPictureCaption(p, row)} />)}
          </span>}

          {row.state === "not" && saidLine && (
            <span className="proof-said">{saidLine}</span>
          )}
        </span>
        <span className="proof-chevron" aria-hidden="true"><Icon name="down" size={14} /></span>
      </summary>

      <div className="proof-detail">
        {row.proofs.length === 0 && (
          <p className="proof-note">{proofEmptyRowNote(row)}</p>
        )}

        {row.proofs.map((p, idx) => <div key={`${p.id}-${idx}`} className="proof-entry">
          {p.what.run && <>
            <div className="proof-cmd-block">
              <span className="qp-kicker">Command{showRepo && p.repo ? ` · ${p.repo}` : ""}</span>
              <code className="proof-exact-cmd">{p.what.run}</code>
            </div>
            {p.why && <p className="proof-detail-why">{p.why}</p>}
            {p.now && <ProofRunBlock
              label={p.before ? "Now" : "Run"}
              run={p.now}
              expectedExit={p.what.exit}
              open={open}
              outputs={outputs}
            />}
            {p.before && <ProofRunBlock
              label="On the old code"
              run={p.before}
              expectedExit={p.what.exit}
              isBefore
              open={open}
              outputs={outputs}
            />}
            {!p.now && !p.before && (
              <p className="proof-note">{proofNoRunNote(p)}</p>
            )}
          </>}

          {!p.what.run && p.what.picture && <div className="proof-pic-detail">
            <span className="qp-kicker">Picture</span>
            <p className="proof-pic-cap">{p.what.picture}</p>
            {p.what.why && <p className="proof-note">{p.what.why}</p>}
            {p.shot
              ? <Shots shots={[{ id: p.shot, what: proofPictureCaption(p, row), by: "judge" }]} heading={false} onMark={onMark} />
              : <p className="proof-detail-why">{proofNoPictureNote(p)}</p>}
          </div>}

          {!p.what.run && !p.what.picture && p.what.page && <div className="proof-page-detail">
            <div className="proof-cmd-block">
              <span className="qp-kicker">Page</span>
              <code className="proof-exact-cmd">{p.what.page}</code>
            </div>
            {typeof p.status === "number" && <dl className="proof-facts">
              <div><dt>Status</dt><dd>HTTP {p.status}</dd></div>
            </dl>}
            {p.what.why && <p className="proof-note">{p.what.why}</p>}
            {p.why && <p className="proof-detail-why">{p.why}</p>}
            {p.shot && <Shots shots={[{ id: p.shot, what: p.what.page, by: "judge" }]} heading={false} onMark={onMark} />}
          </div>}
        </div>)}

        {row.state !== "not" && saidLine && (
          <p className="proof-said">{saidLine}</p>
        )}
      </div>
    </details>
  </li>
}

export type ProofListProps = {
  q: Quest
  tasks: Task[]
  citeDisabled?: boolean
  citeRevealSeq?: number
  now?: number
  initialOpenKeys?: ReadonlySet<string>
  outputs?: Readonly<Record<string, string>>
  onMark?: (file: File) => true | string | Promise<true | string>
  /** Omit original-wish promise rows when ProofOverview already displays them above. */
  tasksOnly?: boolean
}

/** Quest-page proof section: heading with count, wish promise rows when present, and rows from provenRows() (non-proven first when > 6). */
export const ProofList = memo(function ProofList({
  q,
  tasks,
  citeDisabled,
  citeRevealSeq,
  now: _now,
  initialOpenKeys,
  outputs,
  onMark,
  tasksOnly,
}: ProofListProps) {
  const [showAll, setShowAll] = useState(false)
  useEffect(() => {
    if (citeRevealSeq) setShowAll(true)
  }, [citeRevealSeq])
  const wishRows = tasksOnly ? undefined : wishPromiseRows(q)
  const rows = provenRows(q, tasks)
  const summaryRows = wishRows ?? rows
  const { proven, all } = provenCount(summaryRows)
  const allProven = all > 0 && proven === all
  const pending = q.state === "working" && proven === 0 && summaryRows.length > 0 &&
    summaryRows.every(row => row.state === "waits" || row.state === "runs")
  const taskCounts = provenCount(rows)
  const taskAllProven = taskCounts.all > 0 && taskCounts.proven === taskCounts.all
  const rowCite = questCiteAttr(q, {
    part: "proof",
    where: `Quest ${q.n}: ${snippet(q.title, 60)}, proof`,
    disabled: citeDisabled,
  })

  const many = rows.length > MAX_INITIAL_ROWS
  const ordered = many
    ? [...rows.filter(r => r.state !== "proven"), ...rows.filter(r => r.state === "proven")]
    : rows
  const shown = !many || showAll ? ordered : ordered.slice(0, MAX_INITIAL_ROWS)
  const hiddenCount = ordered.length - shown.length

  const taskList = rows.length > 0 && (
    <>
      <ol className="proof-list">
        {shown.map(row => (
          <ProofRowItem
            key={row.key}
            row={row}
            defaultOpen={initialOpenKeys?.has(row.key)}
            forceOpenSeq={citeRevealSeq}
            outputs={outputs}
            cite={rowCite}
            showRepo={!q.may}
            onMark={onMark}
          />
        ))}
      </ol>
      {many && (
        <Button feelKind={false}
          type="button"
          className="quiet proof-more-btn"
          aria-expanded={showAll}
          onClick={() => setShowAll(v => !v)}
        >
          {showAll ? "Show fewer" : `Show ${hiddenCount} more`}
        </Button>
      )}
    </>
  )

  return <section className="qp-section proof-section" aria-label="Proof" data-target="proof">
    <div className="proof-head">
      <h2>Proof</h2>
      {pending ? <span className="proof-count" data-proof="waits">Checks pending</span> :
        <span className="proof-count" data-proof={allProven ? "proven" : "not"}>
          {proven} of {all} proven
        </span>}
    </div>

    {wishRows ? (
      <>
        <ol className="proof-list" aria-label="Original wish promises">
          {wishRows.map(row => (
            <ProofRowItem
              key={row.key}
              row={row}
              defaultOpen={initialOpenKeys?.has(row.key)}
              showRepo={!q.may}
              forceOpenSeq={citeRevealSeq}
              outputs={outputs}
              cite={rowCite}
              onMark={onMark}
            />
          ))}
        </ol>
        {rows.length > 0 && (
          <details className="proof-task-checks" open={!!citeRevealSeq || undefined}>
            <summary className="proof-task-checks-head fold-sum">
              <Icon name="down" size={14} />
              <span>Task checks</span>
              <span className="proof-count" data-proof={taskAllProven ? "proven" : "not"}>
                {taskCounts.proven} of {taskCounts.all} proven
              </span>
            </summary>
            <div className="proof-task-checks-body">{taskList}</div>
          </details>
        )}
      </>
    ) : rows.length === 0 ? (
      <p className="proof-empty">
        <span className="proof-badge" data-proof="not">Not proven</span>{" "}
        <span>{q.small ? noSmallProof : "No proof checks were planned."}</span>
      </p>
    ) : taskList}
  </section>
})

/** One-line proof status shown under each non-scout task on the quest page. Uses provenRows() directly. */
export const TaskProofLine = memo(function TaskProofLine({
  q,
  task,
  citeDisabled,
}: {
  q: Quest
  task: Task
  citeDisabled?: boolean
}) {
  const row = provenRows({ ...q, asked: undefined }, [task])[0]
  if (!row) return null
  const summary = taskProofSummary(row)
  const cite = questCiteAttr(q, { task, disabled: citeDisabled })

  return <p className="task-proof" data-proof={row.state} {...cite}>
    <ProofMark state={row.state} size={14} />
    <span className="proof-badge" data-proof={row.state}>{summary.badge}</span>
    {summary.cmd && <code className="proof-cmd">{summary.cmd}</code>}
    {summary.res && <span className="proof-res">{summary.res}</span>}
    {summary.why && <span className="proof-why-inline">{summary.why}</span>}
  </p>
})

/** One-line proof count link on quest cards for push?, going and delivered. Uses provenRows() directly. */
export const CardProofLine = memo(function CardProofLine({ q, tasks, href }: { q: Quest; tasks: Task[]; href: string }) {
  const rows = provenRows(q, tasks)
  const { proven, all } = provenCount(rows)
  const visualState: Row["state"] = all > 0 && proven === all
    ? "proven"
    : all > 0 && rows.every(r => r.state === "picture")
      ? "picture"
      : rows.some(r => r.state === "runs")
        ? "runs"
        : "not"

  const text = all > 0 && proven === all
    ? `${proven} of ${all} proven`
    : visualState === "picture"
      ? `0 of ${all} proven · See the picture`
      : proven === 0
        ? `0 of ${all} proven · Not proven`
        : `${proven} of ${all} proven`

  return <a className="card-proof" href={href} data-proof={visualState}>
    <ProofMark state={visualState} size={15} />
    <span>{text}</span>
  </a>
})

/** Shown inside the Plan while asking so the owner sees how each task will be proven before pressing Go. */
export const PlanProofs = memo(function PlanProofs({
  q,
  tasks,
  citeDisabled,
}: {
  q?: Quest
  tasks: Task[]
  citeDisabled?: boolean
}) {
  const planned = [...tasks].filter(t => t.role !== "scout").sort((a, b) => a.n - b.n)
  if (!planned.length) return null
  const cite = q
    ? questCiteAttr(q, { part: "plan", where: `Quest ${q.n}: ${snippet(q.title, 60)}, plan`, disabled: citeDisabled })
    : undefined

  return <div className="qp-sub proof-plan">
    <h3>How each task will be proven</h3>
    <ul className="proof-plan-list" {...cite}>
      {planned.map(t => (
        <li key={t.id} className="proof-plan-row">
          <span className="proof-plan-task">{t.n}. {t.plain || t.title}</span>
          {t.prove?.length ? (
            <ul className="proof-plan-items">
              {t.prove.map((w, i) => (
                <li key={i}>
                  {w.run ? <>
                    <code className="proof-cmd">{w.run}</code>
                    {w.before && <span className="proof-plan-note"> — fails on the old code first</span>}
                    {w.exit !== undefined && w.exit !== 0 && <span className="proof-plan-note"> (exit {w.exit})</span>}
                  </> : w.picture ? <>
                    <span className="proof-plan-kind">Picture:</span> {w.picture}
                    {w.why && <span className="proof-plan-note"> — {w.why}</span>}
                  </> : w.page ? <>
                    <span className="proof-plan-kind">Page:</span> <code className="proof-cmd">{w.page}</code>
                    {w.why && <span className="proof-plan-note"> — {w.why}</span>}
                  </> : <span className="proof-plan-note">No proof method named.</span>}
                </li>
              ))}
            </ul>
          ) : (
            <p className="proof-plan-missing">Not proven — no proof named in the plan.</p>
          )}
        </li>
      ))}
    </ul>
  </div>
})
