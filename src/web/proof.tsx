/** Proof of work UI: rows from provenRows(), lazy real output from /media/ID, task proof line, card count line, and plan proofs. */
import { memo, useCallback, useEffect, useState } from "react"
import { provenCount, provenRows, type Row } from "../proven.ts"
import { snippet } from "../reply.ts"
import type { Proof, ProofRun, Quest, Room, Task } from "../types.ts"
import { questCiteAttr } from "./cite.tsx"
import { Shots } from "./promises.tsx"
import { Icon } from "./ui.tsx"

const MAX_INITIAL_ROWS = 6
const mediaUrl = (id: string) => `/media/${encodeURIComponent(id)}`

function formatDur(ms: number): string {
  if (ms >= 1000) return `${Math.round(ms / 1000)} s`
  return `${(Math.max(0, ms) / 1000).toFixed(1)} s`
}

function exitText(run: ProofRun): string {
  return run.late || run.code === null ? "Timed out" : String(run.code)
}

function runSummary(p: Proof): string | undefined {
  if (p.now && p.what.run) {
    const dur = formatDur(p.now.ms)
    if (p.state === "ok") {
      const before = p.before ? ", and failed on the old code, as it must" : ""
      return `passed in ${dur}${before}`
    }
    if (p.now.late || p.now.code === null) return `timed out after ${dur}`
    return `exited with ${p.now.code} in ${dur}`
  }
  if (p.what.page && typeof p.status === "number") {
    return `answered ${p.status}`
  }
  return undefined
}

/** Collects picture media IDs already shown inside ProofList rows so they are not duplicated elsewhere. */
export function proofShotIds(q: Quest, tasks: Task[]): Set<string> {
  const ids = new Set<string>()
  for (const row of provenRows(q, tasks)) {
    for (const p of row.proofs) {
      if (p.shot) ids.add(p.shot)
    }
  }
  return ids
}

/** Distinct geometric mark per proof state (never colour alone); green only for `proven`. */
export function ProofMark({ state, size = 18 }: { state: Row["state"]; size?: number }) {
  return <span className="proof-mark" data-proof={state} aria-hidden="true">
    <svg width={size} height={size} viewBox="0 0 18 18">
      {state === "proven" && <>
        <path className="pm-shape" d="M9 1.5L16.5 9 9 16.5 1.5 9z" />
        <path className="pm-glyph" d="M5.6 9.2l2.2 2.2 4.6-4.8" />
      </>}
      {state === "picture" && <>
        <rect className="pm-shape" x="2.2" y="3.2" width="13.6" height="11.6" rx="1.6" />
        <path className="pm-glyph" d="M4.2 12.6l3-3.2 2.2 2.1 2-2.4 2.4 3.5" />
        <circle className="pm-dot" cx="12.2" cy="6.6" r="1.1" />
      </>}
      {state === "not" && <>
        <path className="pm-shape" d="M9 1.5L15.2 4.8v8.4L9 16.5 2.8 13.2V4.8z" />
        <path className="pm-glyph" d="M6.6 6.6l4.8 4.8 M11.4 6.6l-4.8 4.8" />
      </>}
      {state === "runs" && <>
        <path className="pm-shape" d="M9 1.5L16.5 9 9 16.5 1.5 9z" />
        <path className="pm-core" d="M9 5.5L12.5 9 9 12.5 5.5 9z" />
      </>}
      {state === "waits" && <>
        <circle className="pm-shape" cx="9" cy="9" r="6.8" />
        <path className="pm-glyph" d="M9 5.3v3.9l2.6 1.6" />
      </>}
    </svg>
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
      <button type="button" className="quiet proof-retry" onClick={retry}>Try again</button>
    </p>
  }
  if (state.kind === "offline") {
    return <p className="proof-out-state" role="status">
      <span>No connection, so the output could not be loaded.</span>
      <button type="button" className="quiet proof-retry" onClick={retry}>Try again</button>
    </p>
  }
  if (state.kind === "error") {
    return <p className="proof-out-state" role="status">
      <span>The output could not be loaded right now.</span>
      <button type="button" className="quiet proof-retry" onClick={retry}>Try again</button>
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
  const showExpected = !isBefore && expectedExit !== undefined && expectedExit !== 0
  return <div className="proof-run">
    <span className="qp-kicker">{label}</span>
    <dl className="proof-facts">
      <div><dt>Exit code</dt><dd>{exitText(run)}{showExpected ? ` (expected ${expectedExit})` : ""}</dd></div>
      <div><dt>Time</dt><dd>{formatDur(run.ms)}</dd></div>
      <div><dt>Server</dt><dd>{run.server}</dd></div>
      <div><dt>Commit</dt><dd><code>{run.commit.slice(0, 8)}</code></dd></div>
    </dl>
    <ProofOutput run={run} open={open} outputs={outputs} />
  </div>
}

function pickSummaryProof(row: Row): Proof | undefined {
  if (row.state === "proven") {
    return row.proofs.find(p => p.state === "ok" && p.now && p.what.run)
      ?? row.proofs.find(p => p.state === "ok" && typeof p.status === "number")
      ?? row.proofs[0]
  }
  if (row.state === "picture") {
    return row.proofs.find(p => !!p.shot) ?? row.proofs[0]
  }
  if (row.state === "not") {
    return row.proofs.find(p => p.state === "bad") ?? row.proofs.find(p => !!p.now) ?? row.proofs[0]
  }
  if (row.state === "runs") {
    return row.proofs.find(p => p.state === "runs") ?? row.proofs[0]
  }
  return row.proofs[0]
}

function ProofRowItem({
  row,
  defaultOpen,
  forceOpenSeq,
  outputs,
  cite,
}: {
  row: Row
  defaultOpen?: boolean
  forceOpenSeq?: number
  outputs?: Readonly<Record<string, string>>
  cite?: { "data-cite"?: string }
}) {
  const [open, setOpen] = useState(!!defaultOpen)
  useEffect(() => {
    if (forceOpenSeq) setOpen(true)
  }, [forceOpenSeq])
  const lead = pickSummaryProof(row)
  const summaryText = lead ? runSummary(lead) : undefined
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
            {row.state === "proven" && <>
              <span className="proof-badge" data-proof="proven">Proven</span>
              {lead?.what.run && <code className="proof-cmd">{lead.what.run}</code>}
              {lead?.what.page && !lead.what.run && <code className="proof-cmd">{lead.what.page}</code>}
              {summaryText && <span className="proof-res">{summaryText}</span>}
              {row.proofs.length > 1 && <span className="proof-more-runs">+{row.proofs.length - 1} more</span>}
            </>}

            {row.state === "picture" && <>
              <span className="proof-badge" data-proof="picture">See the picture</span>
              {lead?.what.picture && <span className="proof-res">{lead.what.picture}</span>}
            </>}

            {row.state === "not" && <>
              <span className="proof-badge" data-proof="not">Not proven</span>
              {lead?.what.run && <code className="proof-cmd">{lead.what.run}</code>}
              {summaryText && <span className="proof-res">{summaryText}</span>}
              {row.why && <span className="proof-why-inline">{row.why}</span>}
            </>}

            {row.state === "runs" && <>
              <span className="proof-badge" data-proof="runs">Running</span>
              {lead?.what.run && <code className="proof-cmd">{lead.what.run}</code>}
              <span className="proof-res">Ichor is running this proof now.</span>
            </>}

            {row.state === "waits" && <>
              <span className="proof-badge" data-proof="waits">Waiting</span>
              {lead?.what.run && <code className="proof-cmd">{lead.what.run}</code>}
              <span className="proof-res">Waiting for Ichor to run this proof.</span>
            </>}
          </span>

          {pics.length > 0 && <span className="proof-thumbs">
            {pics.map((p, i) => <ProofThumb key={`${p.shot}-${i}`} id={p.shot!} alt={p.what.picture || row.what} />)}
          </span>}

          {row.state === "not" && row.said && (
            <span className="proof-said">The Angel says: {row.said}</span>
          )}
        </span>
        <span className="proof-chevron" aria-hidden="true"><Icon name="down" size={14} /></span>
      </summary>

      <div className="proof-detail">
        {row.proofs.length === 0 && (
          <p className="proof-note">{row.why || "No proof runs were recorded."}</p>
        )}

        {row.proofs.map((p, idx) => <div key={`${p.id}-${idx}`} className="proof-entry">
          {p.what.run && <>
            <div className="proof-cmd-block">
              <span className="qp-kicker">Command</span>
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
              <p className="proof-note">
                {p.state === "runs" ? "Ichor is running this command now."
                  : p.state === "waits" ? "This command has not run yet."
                    : p.why || "No run was recorded."}
              </p>
            )}
          </>}

          {!p.what.run && p.what.picture && <div className="proof-pic-detail">
            <span className="qp-kicker">Picture</span>
            <p className="proof-pic-cap">{p.what.picture}</p>
            {p.what.why && <p className="proof-note">{p.what.why}</p>}
            {p.shot
              ? <Shots shots={[{ id: p.shot, what: p.what.picture || row.what, by: "judge" }]} heading={false} />
              : <p className="proof-detail-why">{p.why || "No picture was saved by Ichor."}</p>}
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
            {p.shot && <Shots shots={[{ id: p.shot, what: p.what.page, by: "judge" }]} heading={false} />}
          </div>}
        </div>)}

        {row.state !== "not" && row.said && (
          <p className="proof-said">The Angel says: {row.said}</p>
        )}
      </div>
    </details>
  </li>
}

export type ProofListProps = {
  q: Quest
  tasks: Task[]
  room?: Pick<Room, "id">
  citeDisabled?: boolean
  citeRevealSeq?: number
  now?: number
  initialOpenKeys?: ReadonlySet<string>
  outputs?: Readonly<Record<string, string>>
}

/** Quest-page proof section: heading with count, rows from provenRows(), non-proven first when > 6. */
export const ProofList = memo(function ProofList({
  q,
  tasks,
  room,
  citeDisabled,
  citeRevealSeq,
  now: _now,
  initialOpenKeys,
  outputs,
}: ProofListProps) {
  const [showAll, setShowAll] = useState(false)
  useEffect(() => {
    if (citeRevealSeq) setShowAll(true)
  }, [citeRevealSeq])
  const rows = provenRows(q, tasks)
  const { proven, all } = provenCount(rows)
  const allProven = all > 0 && proven === all
  const rowCite = questCiteAttr(q, {
    room,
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

  return <section className="qp-section proof-section" aria-label="Proof" data-target="proof">
    <div className="proof-head">
      <h2>Proof</h2>
      <span className="proof-count" data-proof={allProven ? "proven" : "not"}>
        {proven} of {all} proven
      </span>
    </div>

    {rows.length === 0 ? (
      <p className="proof-empty">
        <span className="proof-badge" data-proof="not">Not proven</span>{" "}
        <span>No proof checks were planned.</span>
      </p>
    ) : (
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
            />
          ))}
        </ol>
        {many && (
          <button
            type="button"
            className="quiet proof-more-btn"
            aria-expanded={showAll}
            onClick={() => setShowAll(v => !v)}
          >
            {showAll ? "Show fewer" : `Show ${hiddenCount} more`}
          </button>
        )}
      </>
    )}
  </section>
})

/** One-line proof status shown under each non-scout task on the quest page. Uses provenRows() directly. */
export const TaskProofLine = memo(function TaskProofLine({
  q,
  task,
  room,
  citeDisabled,
}: {
  q: Quest
  task: Task
  room?: Pick<Room, "id">
  citeDisabled?: boolean
}) {
  const row = provenRows({ ...q, asked: undefined }, [task])[0]
  if (!row) return null
  const lead = pickSummaryProof(row)
  const summaryText = lead ? runSummary(lead) : undefined
  const cite = questCiteAttr(q, { room, task, disabled: citeDisabled })

  return <p className="task-proof" data-proof={row.state} {...cite}>
    <ProofMark state={row.state} size={14} />
    {row.state === "proven" && <>
      <span className="proof-badge" data-proof="proven">Proven</span>
      {lead?.what.run && <code className="proof-cmd">{lead.what.run}</code>}
      {lead?.what.page && !lead.what.run && <code className="proof-cmd">{lead.what.page}</code>}
      {summaryText && <span className="proof-res">{summaryText}</span>}
    </>}
    {row.state === "picture" && <>
      <span className="proof-badge" data-proof="picture">See the picture</span>
      {lead?.what.picture && <span className="proof-res">{lead.what.picture}</span>}
    </>}
    {row.state === "runs" && <>
      <span className="proof-badge" data-proof="runs">Being proven</span>
      {lead?.what.run && <code className="proof-cmd">{lead.what.run}</code>}
    </>}
    {row.state === "waits" && <>
      <span className="proof-badge" data-proof="waits">Waiting for proof</span>
      {lead?.what.run && <code className="proof-cmd">{lead.what.run}</code>}
      {!lead?.what.run && lead?.what.picture && <span className="proof-res">Picture: {lead.what.picture}</span>}
      {!lead?.what.run && !lead?.what.picture && lead?.what.page && <code className="proof-cmd">{lead.what.page}</code>}
    </>}
    {row.state === "not" && <>
      <span className="proof-badge" data-proof="not">Not proven</span>
      {lead?.what.run && <code className="proof-cmd">{lead.what.run}</code>}
      {summaryText && <span className="proof-res">{summaryText}</span>}
      {row.why && <span className="proof-why-inline">{row.why}</span>}
    </>}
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
  room,
  citeDisabled,
}: {
  q?: Quest
  tasks: Task[]
  room?: Pick<Room, "id">
  citeDisabled?: boolean
}) {
  const planned = [...tasks].filter(t => t.role !== "scout").sort((a, b) => a.n - b.n)
  if (!planned.length) return null
  const cite = q
    ? questCiteAttr(q, { room, part: "plan", where: `Quest ${q.n}: ${snippet(q.title, 60)}, plan`, disabled: citeDisabled })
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
