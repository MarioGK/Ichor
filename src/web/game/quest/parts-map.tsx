/** Parts map: parallel stages, blood-vein curves, folded done parts, inline proof details. */
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react"
import { isMultiRepo, taskRepo } from "../../../repos.ts"
import { hide } from "../../../secret.ts"
import { taskSay } from "../../../status.ts"
import type { Project, Quest, Role, Task } from "../../../types.ts"
import { questCiteAttr } from "../../cite.tsx"
import { ChangeCount } from "../../diff-lazy.tsx"
import { feel } from "../../effects/feel.ts"
import { Icon } from "../../icons.tsx"
import { Markdown } from "../../markdown.tsx"
import { agentHref, changesHref, type PlaceFn, type PlaceScope } from "../../places.ts"
import { taskModel } from "../../promises.tsx"
import { injectStyleOnce } from "../../style-once.ts"
import { ScoutNote } from "../../report-body.tsx"
import type { TaskChangeCount } from "../../tasks.tsx"
import { TaskRule } from "../../teach/why.tsx"
import { formatModel, RoleIcon } from "../../way.tsx"
import { ProofShots, StitchMark } from "../fight.tsx"
import { Button, Done, Glyph, Plate, Tag } from "../kit.tsx"
import { repoBrowseUrl, repoCommitUrl } from "../repo-ui.ts"
import { TaskEvidence, taskEvidence } from "../task-evidence.tsx"
import type { Tone } from "../types.ts"
import { RunElapsed } from "./shared.tsx"
import css from "./parts-map.css" with { type: "text" }

injectStyleOnce("parts-map", css)

type TaskVis = "done" | "running" | "checking" | "waiting" | "stuck" | "stopped"

function taskVis(t: Task, q: Quest): TaskVis {
  if (q.state === "delivered" || t.state === "done") return "done"
  if (q.state === "stopped") return "stopped"
  if (t.check && !t.check.ended) return "checking"
  if (t.state === "running") return "running"
  if (t.state === "stuck") return "stuck"
  return "waiting"
}

function computeStages(tasks: Task[]): Task[][] {
  const deep = new Map<number, number>()
  const byN = new Map(tasks.map(t => [t.n, t]))
  const depth = (t: Task, seen: number[] = []): number => {
    const old = deep.get(t.n)
    if (old !== undefined) return old
    const d = Math.max(0, ...t.after.filter(n => !seen.includes(n)).map(n => {
      const prev = byN.get(n)
      return prev ? depth(prev, [...seen, t.n]) + 1 : 0
    }))
    deep.set(t.n, d)
    return d
  }
  const cols: Task[][] = []
  for (const t of tasks) (cols[depth(t)] ??= []).push(t)
  return cols.filter(Boolean).map(c => c.sort((a, b) => a.n - b.n))
}

type MapLine = { key: string; d: string; flow: "done" | "running" | "stuck" | undefined; lit?: boolean }

export const PartsMap = memo(function PartsMap({
  q,
  project,
  tasks,
  citeDisabled,
  guest,
  now,
  scope,
  place,
  taskCounts,
  selectedId,
  onSelect,
  showDoneMap,
  onToggleDoneMap,
  flashedTaskId,
  onMark,
}: {
  onMark?: (file: File) => true | string | Promise<true | string>
  q: Quest
  project?: Project
  tasks: Task[]
  citeDisabled?: boolean
  guest?: boolean
  now?: number
  scope?: PlaceScope
  place?: PlaceFn
  taskCounts?: Readonly<Record<number, TaskChangeCount>>
  selectedId: string | null
  onSelect: (id: string | null) => void
  showDoneMap: boolean
  onToggleDoneMap: () => void
  flashedTaskId?: string
}) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const graphRef = useRef<HTMLDivElement>(null)
  const nodeRefs = useRef(new Map<number, HTMLButtonElement>())
  const detailId = useId()
  const [width, setWidth] = useState(0)
  const [box, setBox] = useState<{ w: number; h: number; lines: MapLine[] }>({ w: 0, h: 0, lines: [] })
  const prevSig = useRef("")

  const allStages = useMemo(() => computeStages(tasks), [tasks])
  const delivered = q.state === "delivered"

  const doneTasks = useMemo(() => tasks.filter(t => delivered || t.state === "done"), [tasks, delivered])
  const activeTasks = useMemo(() => tasks.filter(t => !(delivered || t.state === "done")), [tasks, delivered])

  const canFoldStages = !delivered && activeTasks.length > 0 && doneTasks.length >= 3
  const visibleStages = useMemo(() => {
    if (!canFoldStages || showDoneMap) return allStages
    const nonDoneIndices = new Set<number>()
    allStages.forEach((col, i) => {
      if (col.some(t => t.state !== "done")) nonDoneIndices.add(i)
    })
    const kept = allStages.filter((_, i) => nonDoneIndices.has(i))
    return kept.length ? kept : allStages.slice(-2)
  }, [allStages, canFoldStages, showDoneMap])

  const visibleTasks = useMemo(() => visibleStages.flat(), [visibleStages])
  const foldedCount = tasks.length - visibleTasks.length
  const maxParallel = useMemo(() => Math.max(1, ...visibleStages.map(s => s.length)), [visibleStages])

  const vertical = visibleTasks.length > 0 && width > 0 && (
    width < visibleStages.length * 144 + 40 ||
    (width < 460 && visibleStages.length > 2) ||
    maxParallel > 4
  )

  const selectedTask = selectedId ? tasks.find(t => t.id === selectedId) : undefined

  const measureLines = useCallback(() => {
    const g = graphRef.current
    if (!g || !visibleTasks.length) return
    const gr = g.getBoundingClientRect()
    if (!gr.width || !gr.height) return

    const rectOf = (el: Element | null) => {
      if (!el) return undefined
      const r = el.getBoundingClientRect()
      return {
        x1: r.left - gr.left,
        x2: r.right - gr.left,
        y1: r.top - gr.top,
        y2: r.bottom - gr.top,
        cx: r.left - gr.left + r.width / 2,
        cy: r.top - gr.top + r.height / 2,
      }
    }

    const spots = new Map<number, ReturnType<typeof rectOf>>()
    for (const t of visibleTasks) spots.set(t.n, rectOf(nodeRefs.current.get(t.n) ?? null))
    const byN = new Map(visibleTasks.map(t => [t.n, t]))

    const curve = (a: NonNullable<ReturnType<typeof rectOf>>, b: NonNullable<ReturnType<typeof rectOf>>) => {
      if (vertical) {
        const x1 = a.cx, y1 = a.y2, x2 = b.cx, y2 = b.y1
        const dy = Math.max(10, Math.abs(y2 - y1) * 0.5)
        return `M${x1.toFixed(1)} ${y1.toFixed(1)}C${x1.toFixed(1)} ${(y1 + dy).toFixed(1)} ${x2.toFixed(1)} ${(y2 - dy).toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`
      }
      const x1 = a.x2, y1 = a.cy, x2 = b.x1, y2 = b.cy
      const dx = Math.max(12, Math.abs(x2 - x1) * 0.5)
      return `M${x1.toFixed(1)} ${y1.toFixed(1)}C${(x1 + dx).toFixed(1)} ${y1.toFixed(1)} ${(x2 - dx).toFixed(1)} ${y2.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`
    }

    const lines: MapLine[] = []
    for (const t of visibleTasks) {
      const b = spots.get(t.n)
      if (!b) continue
      for (const p of t.after) {
        const a = spots.get(p)
        if (!a) continue
        const from = byN.get(p)
        const flow: MapLine["flow"] =
          delivered || (t.state === "done" && (!from || from.state === "done")) ? "done"
          : t.state === "running" ? "running"
          : t.state === "stuck" ? "stuck"
          : undefined
        lines.push({
          key: `${p}-${t.n}`,
          d: curve(a, b),
          flow,
          lit: selectedTask?.n === t.n || selectedTask?.n === p,
        })
      }
    }

    const w = Math.ceil(gr.width)
    const h = Math.ceil(gr.height)
    const sig = `${w}x${h}:${lines.map(l => `${l.key}:${l.d}:${l.flow ?? ""}:${l.lit ? 1 : 0}`).join("|")}`
    if (prevSig.current === sig) return
    prevSig.current = sig
    setBox({ w, h, lines })
  }, [visibleTasks, vertical, delivered, selectedTask?.n])

  useLayoutEffect(measureLines, [measureLines])

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const sync = () => {
      if (el.clientWidth > 0) setWidth(el.clientWidth)
      measureLines()
    }
    sync()
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    if (graphRef.current) ro.observe(graphRef.current)
    return () => ro.disconnect()
  }, [measureLines])

  const moveFocus = (fromN: number, delta: number) => {
    const idx = visibleTasks.findIndex(t => t.n === fromN)
    if (idx < 0) return
    const next = visibleTasks[(idx + delta + visibleTasks.length) % visibleTasks.length]!
    onSelect(next.id)
    feel("switch", { silent: true })
    nodeRefs.current.get(next.n)?.focus()
  }

  if (!tasks.length) return null

  const taskShots = selectedTask ? (q.shots ?? []).filter(s => s.by === "builder" && s.n === selectedTask.n && !s.pair) : []

  return (
    <Plate as="section" tone="calm" cut="md" className="gq-parts" aria-label="Parts map" data-target="way">
      <div className="gq-sec-head">
        <div className="gq-sec-title">
          <h2>Parts map</h2>
          <span className="gq-sec-sub gk-num">
            {doneTasks.length} of {tasks.length} done
          </span>
        </div>
        {canFoldStages && showDoneMap && (
          <Button kind="quiet" size="sm" aria-expanded={showDoneMap} onClick={onToggleDoneMap}>
            Fold done stages
          </Button>
        )}
      </div>

      {foldedCount > 0 && (
        <button
          type="button"
          className="gq-folded-strip"
          onClick={e => {
            feel("open", { el: e.currentTarget })
            onToggleDoneMap()
          }}
        >
          <span className="gk-done-left">
            <Glyph name="check" size={14} />
            <span>{foldedCount} earlier done {foldedCount === 1 ? "part" : "parts"} folded</span>
          </span>
          <span className="gq-folded-cta">Expand</span>
        </button>
      )}

      <div ref={wrapRef} className="gq-map-wrap" data-dir={vertical ? "vertical" : "horizontal"}>
        <div ref={graphRef} className="gq-map-graph" role="group" aria-label="Part dependencies">
          {box.w > 0 && box.h > 0 && box.lines.length > 0 && (
            <svg
              className="gq-map-lines"
              width={box.w}
              height={box.h}
              viewBox={`0 0 ${box.w} ${box.h}`}
              aria-hidden="true"
            >
              {box.lines.map(l => (
                <path key={l.key} d={l.d} className="gq-map-line" data-flow={l.flow} data-lit={l.lit || undefined} />
              ))}
            </svg>
          )}

          <div className="gq-map-stages">
            {visibleStages.map((stage, si) => (
              <div
                key={si}
                className="gq-map-stage"
                data-parallel={stage.length > 1 || undefined}
                aria-label={stage.length > 1 ? `Parallel stage (${stage.length} side by side)` : "Stage"}
              >
                {stage.length > 1 && <span className="gq-stage-label">Side by side</span>}
                {stage.map(t => {
                  const st = taskVis(t, q)
                  const ts = taskSay(t, q, tasks)
                  const role: Role = t.role ?? "builder"
                  const isSelected = selectedTask?.id === t.id
                  const isRelated =
                    !!selectedTask &&
                    selectedTask.n !== t.n &&
                    (selectedTask.after.includes(t.n) || t.after.includes(selectedTask.n))
                  const isFlashed = flashedTaskId === t.id

                  return (
                    <button
                      key={t.id}
                      ref={el => {
                        if (el) nodeRefs.current.set(t.n, el)
                        else nodeRefs.current.delete(t.n)
                      }}
                      type="button"
                      className="gq-node"
                      data-n={t.n}
                      data-task-id={t.id}
                      data-target={`task:${t.id}`}
                      data-task={st}
                      data-role={role}
                      data-selected={isSelected || undefined}
                      data-related={isRelated || undefined}
                      data-flash={isFlashed || undefined}
                      aria-expanded={isSelected}
                      aria-controls={isSelected ? detailId : undefined}
                      onClick={e => {
                        const next = isSelected ? null : t.id
                        feel(next ? "open" : "close", { el: e.currentTarget })
                        onSelect(next)
                      }}
                      onKeyDown={e => {
                        if (e.key === "ArrowRight" || e.key === "ArrowDown") {
                          e.preventDefault()
                          moveFocus(t.n, 1)
                        } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
                          e.preventDefault()
                          moveFocus(t.n, -1)
                        } else if (e.key === "Escape" && isSelected) {
                          e.preventDefault()
                          e.stopPropagation()
                          onSelect(null)
                        }
                      }}
                    >
                      <span className="gq-node-head">
                        <span className="gq-node-num gk-mono">#{t.n}</span>
                        <span className="gq-node-role">
                          {role === "repair" ? <StitchMark size={12} /> : <RoleIcon role={role} size={12} />}
                          <span>{ts.who}</span>
                        </span>
                        <span className="gq-node-state" data-task={st}>{ts.word}</span>
                      </span>
                      <span className="gq-node-title">{ts.title}</span>
                      {!guest && !q.may && t.recoveryHold && (
                        <span className="gq-node-hold">
                          <Tag tone={t.recoveryHold.technical ? "wait" : "you"} size="sm" shape="bolt">
                            Hold {t.recoveryHold.attempts}/{t.recoveryHold.maxAttempts}
                          </Tag>
                        </span>
                      )}
                      {!guest && !q.may && project && (isMultiRepo(project) || t.repo) && (
                        <span className="gq-node-repo gk-mono">
                          <Icon name="repo" size={11} />
                          <span>{taskRepo(project, t).name}</span>
                        </span>
                      )}
                      {(ts.waits || ts.again) && (
                        <span className="gq-node-note">{ts.again ?? ts.waits}</span>
                      )}
                      {t.after.length > 0 && (
                        <span className="gq-node-after gk-mono">
                          After {t.after.map(n => `#${n}`).join(", ")}
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Inline Proof & Details panel (in-Ichor links only) */}
      {selectedTask && (() => {
        const ts = taskSay(selectedTask, q, tasks)
        const st = taskVis(selectedTask, q)
        const role: Role = selectedTask.role ?? "builder"
        const model = taskModel(selectedTask)
        const tone: Tone = st === "done" ? "calm" : st === "stuck" ? "bad" : st === "running" || st === "checking" ? "run" : "calm"
        const tCount = taskCounts?.[selectedTask.n]

        return (
          <div
            id={detailId}
            className="gq-part-detail"
            data-task={st}
            data-task-detail={selectedTask.id}
            role="region"
            aria-label={`Part ${selectedTask.n} details`}
            {...questCiteAttr(q, { task: selectedTask, disabled: citeDisabled })}
          >
            <header className="gq-part-detail-head">
              <div className="gq-part-detail-titles">
                <div className="gq-part-detail-kicker">
                  <span className="gk-mono">Part #{selectedTask.n}</span>
                  <span>·</span>
                  {role === "repair" ? <StitchMark size={13} /> : <RoleIcon role={role} size={13} />}
                  <span>{ts.who}</span>
                  <Tag tone={tone} shape={st === "done" ? "check" : st === "stuck" ? "repair" : "dot"}>
                    {ts.word}
                  </Tag>
                </div>
                <h3 className="gq-part-detail-title">{selectedTask.title}</h3>
              </div>
              <Button
                kind="quiet"
                size="sm"
                icon={<Glyph name="close" size={14} />}
                aria-label="Close part details"
                onClick={() => onSelect(null)}
              >
                Close
              </Button>
            </header>

            {!guest && scope && (
              <div className="gq-part-links">
                {selectedTask.run?.thread && (
                  <a className="agent-open" href={agentHref(scope, q.id, selectedTask.run.thread)}>Open</a>
                )}
                {selectedTask.check?.thread && (
                  <a className="agent-open" href={agentHref(scope, q.id, selectedTask.check.thread)}>Open the check</a>
                )}
                {(selectedTask.commit || selectedTask.run?.branch || tCount) && (
                  <a className="agent-open" href={changesHref(scope, q.id, `task-${selectedTask.n}`)}>
                    Changes{tCount && tCount.files > 0 ? <> <ChangeCount added={tCount.added} removed={tCount.removed} /></> : null}
                  </a>
                )}
              </div>
            )}

            {!guest && <TaskRule t={selectedTask} project={project} />}
            {!guest && !q.may && selectedTask.recoveryHold && (() => {
              const hold = selectedTask.recoveryHold
              const kindLabel = hold.technical ? "Failed repair" : hold.kind === "siblingMerge" ? "Saved sibling work"
                : hold.kind === "parked" ? "Parked repair"
                  : hold.kind === "provider" ? "Model provider issue"
                    : "Repeated launch checks"
              return (
                <div className="gq-part-block gq-hold-block" data-technical={hold.technical || undefined}>
                  <span className="gq-kicker">
                    <Tag tone={hold.technical ? "wait" : "you"} size="sm" shape="bolt">{hold.technical ? "Technical hold" : "Recovery hold"}</Tag>
                  </span>
                  <p className="gq-part-result">{hide(hold.reason)}</p>
                  <dl className="gq-facts">
                    <div><dt>Hold type</dt><dd>{kindLabel}</dd></div>
                    <div><dt>Attempts</dt><dd className="gk-num">{hold.attempts}/{hold.maxAttempts}</dd></div>
                    {hold.zeroStart !== undefined && (
                      <div><dt>Recorded start</dt><dd>{hold.zeroStart ? "None (zero tries, no pending launch)" : "Recorded"}</dd></div>
                    )}
                    {hold.hasReceipt !== undefined && (
                      <div><dt>Receipt</dt><dd>{hold.hasReceipt ? "Protected receipt preserved" : "Missing receipt"}</dd></div>
                    )}
                    {hold.branch && (
                      <div><dt>Protected branch</dt><dd><code className="gk-mono">{hide(hold.branch)}</code></dd></div>
                    )}
                  </dl>
                </div>
              )
            })()}
            {ts.result && <p className="gq-part-result">{ts.result}</p>}
            {ts.waits && <p className="gq-part-warn">{ts.waits}</p>}
            {ts.again && <p className="gq-part-warn">{ts.again}</p>}

            <TaskEvidence entries={taskEvidence(selectedTask)} place={place} detail />

            {(selectedTask.summary || selectedTask.summaryRef) && (
              <div className="gq-part-block">
                <span className="gq-kicker">Note for the next one</span>
                <ScoutNote task={selectedTask} place={place} />
              </div>
            )}

            {taskShots.length > 0 && <ProofShots shots={taskShots} label={`Part #${selectedTask.n} pictures`} onMark={onMark} />}

            {!guest && (
              <>
                {selectedTask.brief && (
                  <div className="gq-part-block">
                    <span className="gq-kicker">Brief</span>
                    <Markdown text={selectedTask.brief} place={place} />
                  </div>
                )}

                {selectedTask.done_means && (
                  <div className="gq-part-block">
                    <span className="gq-kicker">Done means</span>
                    <Markdown text={selectedTask.done_means} place={place} />
                  </div>
                )}

                <dl className="gq-facts">
                  {!q.may && project && (isMultiRepo(project) || selectedTask.repo) && (() => {
                    const tr = taskRepo(project, selectedTask)
                    const browse = repoBrowseUrl(tr.url)
                    return (
                      <div>
                        <dt>Repository</dt>
                        <dd className="gq-fact-repo">
                          {browse ? (
                            <a className="qp-commit-link" href={browse} target="_blank" rel="noreferrer">
                              <code className="gk-mono">{tr.name}</code>
                            </a>
                          ) : (
                            <code className="gk-mono">{tr.name}</code>
                          )}
                          <span className="gq-dim">({tr.branch})</span>
                        </dd>
                      </div>
                    )
                  })()}
                  {selectedTask.tries > 0 && <div><dt>Tries</dt><dd className="gk-num">{selectedTask.tries}</dd></div>}
                  {model && <div><dt>Model</dt><dd><code className="gk-mono" title={model}>{formatModel(model)}</code></dd></div>}
                  {selectedTask.run?.server && <div><dt>Server</dt><dd>{selectedTask.run.server}</dd></div>}
                  {selectedTask.run && <div><dt>Time</dt><dd><RunElapsed run={selectedTask.run} now={now} /></dd></div>}
                  {selectedTask.run?.branch && <div><dt>Branch</dt><dd><code className="gk-mono">{selectedTask.run.branch}</code></dd></div>}
                  {selectedTask.commit && (() => {
                    const tr = !q.may && project ? taskRepo(project, selectedTask) : undefined
                    const ext = tr ? repoCommitUrl(tr.url, selectedTask.commit) : undefined
                    return (
                      <div>
                        <dt>Commit</dt>
                        <dd className="gq-fact-repo">
                          {scope ? (
                            <a className="qp-commit-link" href={changesHref(scope, q.id, `commit-${selectedTask.commit}`)}>
                              <code className="gk-mono">{selectedTask.commit.slice(0, 10)}</code>
                            </a>
                          ) : (
                            <code className="gk-mono">{selectedTask.commit.slice(0, 10)}</code>
                          )}
                          {ext && (
                            <a className="gq-repo-ext" href={ext} target="_blank" rel="noreferrer" aria-label="Open commit on Git host">
                              <Icon name="out" size={12} />
                            </a>
                          )}
                        </dd>
                      </div>
                    )
                  })()}
                  {selectedTask.after.length > 0 && <div><dt>After</dt><dd className="gk-mono">{selectedTask.after.map(n => `#${n}`).join(", ")}</dd></div>}
                  {!!selectedTask.held?.length && <div><dt>Held for file</dt><dd>{selectedTask.held.map(h => `#${h.n} (${h.file})`).join(", ")}</dd></div>}
                  {selectedTask.check && (
                    <>
                      <div><dt>Check server</dt><dd>{selectedTask.check.server}</dd></div>
                      <div><dt>Check time</dt><dd><RunElapsed run={selectedTask.check} now={now} /></dd></div>
                      {selectedTask.check.model && <div><dt>Check model</dt><dd><code className="gk-mono">{formatModel(selectedTask.check.model)}</code></dd></div>}
                    </>
                  )}
                </dl>

                {!!selectedTask.files?.length && (
                  <div className="gq-part-block">
                    <span className="gq-kicker">Files</span>
                    <ul className="gq-file-list">
                      {selectedTask.files.map((f, i) => <li key={i}><code className="gk-mono">{f}</code></li>)}
                    </ul>
                  </div>
                )}

                {selectedTask.why && (
                  <div className="gq-part-block gq-raw-why">
                    <span className="gq-kicker">Raw reason</span>
                    <Markdown text={selectedTask.why} place={place} />
                  </div>
                )}

                {!!selectedTask.tried?.length && (
                  <div className="gq-part-block">
                    <span className="gq-kicker">Earlier tries</span>
                    <ol className="gq-tried-list">
                      {selectedTask.tried.map((item, i) => <li key={i}><Markdown text={item} place={place} /></li>)}
                    </ol>
                  </div>
                )}
              </>
            )}
          </div>
        )
      })()}

      {doneTasks.length > 0 && (
        <Done
          label="Done parts"
          items={doneTasks.map(t => {
            const ts = taskSay(t, q, tasks)
            const ms = !guest && t.run ? (t.run.ended ?? now ?? Date.now()) - t.run.started : undefined
            return {
              key: t.id,
              text: `#${t.n} ${ts.title}`,
              state: "done" as const,
              ms,
            }
          })}
          onItem={line => {
            if (!showDoneMap && canFoldStages) onToggleDoneMap()
            onSelect(line.key)
          }}
        />
      )}
    </Plate>
  )
})
