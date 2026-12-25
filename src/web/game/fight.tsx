/**
 * The Judge's fight and the Victory moment (src/web/game/fight.tsx):
 * - Real Boss Judge being from src/web/game/sigil/world.ts (waiting, fighting, beaten).
 * - Quest's own compositional sigil (src/web/game/sigil/quest.ts) held in the Judge's scales,
 *   with wounds rendered directly as crimson slashes / red stitches / healed sutures on it.
 * - As wounds heal, the stitch closes and the scale beam shifts smoothly.
 * - Rounds rendered as a short row of Judge faces (judgeSign) with inline verdict & proof (no T3 Code links).
 * - Victory hero when live: lit arterial red (never green; green ONLY on a proof check that passed),
 *   quest sigil lit up large, one sentence of what is new, big "Try it", inline proof, small beaten Judge.
 */
import { memo, useEffect, useId, useMemo, useRef, useState, type RefObject } from "react"
import type { Finding, Project, Quest, Room, Run, Shot, Task } from "../../types.ts"
import { feel } from "../effects/feel.ts"
import { triggerMoment } from "../effects/stage.ts"
import { provenCount, provenRows } from "../../proven.ts"
import { snippet } from "../../reply.ts"
import { questCiteAttr } from "../cite.tsx"
import { Markdown } from "../markdown.tsx"
import { proofShotIds } from "../proof.tsx"
import { isShortCheck, safeLink, span } from "../ui.tsx"
import { formatModel } from "../way.tsx"
import { svgUrl, useSubject } from "./art.tsx"
import { Button, Glyph, pickQuestSigil, Plate, Tag, Tip, useClock, useThemeMode } from "./kit.tsx"
import type { SigilTone } from "./sigil/icons.ts"
import {
  questSigil,
  type ActId,
  type GroundId,
  type QuestState as SigilQuestState,
  type SubjectId,
} from "./sigil/quest.ts"
import { judge, type JudgeState } from "./sigil/world.ts"
import type { Tone } from "./types.ts"

export type JudgeRound = {
  key: string
  n: number
  verdict: "passed" | "back" | "running"
  why?: string
  server?: string
  model?: string
  evidence?: string[]
  run?: Run
}

export type WoundState = "open" | "repairing" | "healed"

export type Wound = {
  key: string
  n: number
  text: string
  weight: "must" | "later"
  state: WoundState
  rounds: number[]
  wishes?: number[]
  repairTask?: Task
}

export type TryTarget = {
  url?: string
  host?: string
  place?: string
}

export type FightCiteOpen = {
  seq: number
  round?: number
  openProof?: boolean
  openHealed?: boolean
}

const SHOT_URL = (id: string) => `/media/${encodeURIComponent(id)}`
const shotBy = (s: Shot) => (s.by === "judge" ? "Angel" : s.n !== undefined ? `Part #${s.n}` : "Builder")

export const svgDataUrl = svgUrl

/** Deterministic compositional sigil recipe for any Quest using the 48x12x6 chooseFor + pickQuestSigil resolver. */
export function questSigilRecipe(
  q: Pick<Quest, "id" | "n" | "title" | "goal" | "state" | "plan">,
): { subject: SubjectId; act: ActId; ground: GroundId; state: SigilQuestState } {
  const state: SigilQuestState =
    q.state === "delivered" ? "live"
    : q.state === "judging" ? "judge"
    : q.state === "posted" || q.state === "planning" || q.state === "asking" ? "planned"
    : "building"

  return pickQuestSigil({ id: q.id, n: q.n, title: q.title, sigil: q.plan?.sigil, sigilState: state })
}

/** Renders a Quest's own forged compositional SVG sigil. */
export const QuestSigilArt = memo(function QuestSigilArt({
  q,
  size = 44,
  forceState,
  className,
}: {
  q: Pick<Quest, "id" | "n" | "title" | "goal" | "state" | "plan">
  size?: number
  forceState?: SigilQuestState
  className?: string
}) {
  const theme = useThemeMode()
  const prefix = useId().replace(/[^a-z0-9]/gi, "")
  const subject = questSigilRecipe(q).subject
  const ready = useSubject(subject)
  const svg = useMemo(() => {
    if (!ready) return ""
    const r = questSigilRecipe(q)
    return questSigil(r.subject, r.act, r.ground, forceState ?? r.state, {
      theme: theme === "light" ? "light" : "dark",
      size,
      idPrefix: `qs${prefix}`,
    })
  }, [ready, q.id, q.n, q.title, q.state, forceState, theme, size, prefix])

  return (
    <span
      className={`jf-qsigil${className ? ` ${className}` : ""}`}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {svg && <img src={svgUrl(svg)} width={size} height={size} alt="" draggable={false} />}
    </span>
  )
})

/** Derive a safe site URL & display host from q.look or project.live (stripping health-check suffixes). */
export function liveTryTarget(q: Quest, project?: Project): TryTarget {
  const place = q.look?.trim() || undefined
  const urlInLook = place?.match(/https?:\/\/[^\s)>"'`]+/i)?.[0]
  const rawUrl = urlInLook ?? project?.live?.trim()
  const safe = safeLink(rawUrl)
  if (!safe) return { place }
  try {
    const u = new URL(safe)
    if (!urlInLook && /^\/(?:health|healthz|status|ready|version|api\/health)\/?$/i.test(u.pathname)) {
      u.pathname = "/"
      u.search = ""
      u.hash = ""
    }
    const cleanUrl = u.toString().replace(/\/$/, "")
    const host = u.host + (u.pathname !== "/" ? u.pathname.replace(/\/$/, "") : "")
    return { url: cleanUrl, host, place }
  } catch {
    return { url: safe, host: safe.replace(/^https?:\/\//i, ""), place }
  }
}

/** Extract Judge rounds from q.events with clean fallback for older quests that only stored q.found/q.evidence. */
export function extractJudgeRounds(q: Quest): JudgeRound[] {
  const fromEvents: JudgeRound[] = []
  const events = q.events ?? []

  for (let i = 0; i < events.length; i++) {
    const e = events[i]!
    if (e.what === "judge") {
      fromEvents.push({ key: `e-${i}`, n: e.n ?? 1, verdict: "running", server: e.server, model: e.model })
    } else if (e.what === "lost" && e.who === "judge") {
      const idx = fromEvents.findLastIndex(r => r.verdict === "running")
      if (idx >= 0) fromEvents.splice(idx, 1)
    } else if (e.what === "back" || e.what === "passed") {
      const n = e.n ?? 1
      const open = [...fromEvents].reverse().find(r => r.n === n && r.verdict === "running")
      if (open) {
        open.verdict = e.what
        if (e.why) open.why = e.why
        if (e.server) open.server = e.server
        if (e.model) open.model = e.model
      } else {
        fromEvents.push({ key: `e-${i}`, n, verdict: e.what, why: e.why, server: e.server, model: e.model })
      }
    }
  }

  const inJudgeTrial = q.state === "judging" && !isShortCheck(q)

  if (fromEvents.length) {
    const lastPassed = [...fromEvents].reverse().find(r => r.verdict === "passed")
    if (lastPassed && q.evidence?.length) lastPassed.evidence = q.evidence
    if (inJudgeTrial) {
      const running = [...fromEvents].reverse().find(r => r.verdict === "running")
      if (running && q.judge && !q.judge.ended) running.run = q.judge
    }
    return inJudgeTrial ? fromEvents : fromEvents.filter(r => r.verdict !== "running")
  }

  const legacy: JudgeRound[] = []
  for (let i = 0; i < (q.found?.length ?? 0); i++) {
    const raw = q.found![i]!
    const m = /^Round\s+(\d+)\s*:\s*(.*)$/is.exec(raw)
    legacy.push({ key: `f-${i}`, n: m ? Number(m[1]) : i + 1, verdict: "back", why: (m ? m[2] : raw)!.trim() })
  }
  if (inJudgeTrial) {
    legacy.push({
      key: `j-${q.round}`,
      n: q.round || legacy.length + 1,
      verdict: "running",
      server: q.judge?.server,
      model: q.judge?.model,
      run: q.judge,
    })
  } else if (q.evidence?.length || q.state === "push?" || q.state === "pushing" || q.state === "going" || q.state === "delivered") {
    const n = Math.max(q.round || 1, legacy.length + 1)
    legacy.push({
      key: `p-${n}`,
      n,
      verdict: "passed",
      server: (isShortCheck(q) ? q.short?.by?.server : undefined) ?? q.judge?.server,
      model: (isShortCheck(q) ? q.short?.by?.model : undefined) ?? q.judge?.model,
      evidence: q.evidence,
    })
  }
  return legacy
}

/** Match quest findings (or legacy q.found) with active repair tasks to classify open / repairing / healed wounds. */
export function buildWounds(q: Quest, tasks: Task[]): Wound[] {
  const activeRepairs = tasks.filter(t => t.role === "repair" && t.state === "running")
  const pendingRepairs = tasks.filter(t => t.role === "repair" && t.state !== "done")
  const passed = q.state === "push?" || q.state === "pushing" || q.state === "going" || q.state === "delivered"

  if (q.findings?.length) {
    return q.findings.map((f: Finding) => {
      const healed = !f.open || (passed && f.weight === "must")
      const matchedRepair = !healed && f.weight === "must"
        ? (activeRepairs.find(t =>
            t.brief.includes(`#${f.n}`) ||
            t.title.toLowerCase().includes(f.text.slice(0, 24).toLowerCase()),
          ) ?? (activeRepairs.length > 0 && q.state === "working" ? activeRepairs[0] : undefined))
        : undefined
      const state: WoundState = healed ? "healed" : matchedRepair ? "repairing" : "open"
      return {
        key: `f-${f.n}`,
        n: f.n,
        text: f.text,
        weight: f.weight,
        state,
        rounds: f.rounds,
        wishes: f.wishes,
        repairTask: matchedRepair,
      }
    })
  }

  if (q.found?.length) {
    const lastIdx = q.found.length - 1
    return q.found.map((raw, idx) => {
      const m = /^Round\s+(\d+)\s*:\s*(.*)$/is.exec(raw)
      const roundN = m ? Number(m[1]) : idx + 1
      const text = (m ? m[2] : raw)!.trim()
      const isLatest = idx === lastIdx
      const healed = passed || (!isLatest && q.round > roundN) || (q.state === "judging" && pendingRepairs.length === 0)
      const matchedRepair = !healed && activeRepairs.length > 0 ? activeRepairs[0] : undefined
      const state: WoundState = healed ? "healed" : matchedRepair ? "repairing" : "open"
      return {
        key: `legacy-f-${idx + 1}`,
        n: idx + 1,
        text,
        weight: "must" as const,
        state,
        rounds: [roundN],
        repairTask: matchedRepair,
      }
    })
  }

  return []
}

/** Whether the Judge fight section belongs on this quest page right now. */
export function shouldShowJudgeFight(q: Quest): boolean {
  if (q.state === "judging" || q.state === "push?" || q.state === "pushing" || q.state === "going" || q.state === "delivered") {
    return true
  }
  if ((q.findings?.length ?? 0) > 0 || (q.found?.length ?? 0) > 0 || (q.evidence?.length ?? 0) > 0) {
    return true
  }
  if (q.judge || q.short || q.round > 1) return true
  if (q.events?.some(e => e.what === "judge" || e.what === "back" || e.what === "passed")) return true
  return false
}

/** Forged red-with-stitch SVG glyph used for repairs (never gold). */
export function StitchMark({ size = 14, className }: { size?: number; className?: string }) {
  return (
    <svg
      className={`jf-stitch-icon${className ? ` ${className}` : ""}`}
      width={size}
      height={size}
      viewBox="0 0 18 18"
      aria-hidden="true"
    >
      <path d="M3 15L15 3" stroke="var(--blood-bright)" strokeWidth="2.1" strokeLinecap="square" />
      <path d="M5 7L11 13 M7.8 4.2L13.8 10.2 M4.2 10.2L7.8 13.8" stroke="var(--silver-bright)" strokeWidth="1.5" strokeLinecap="square" />
    </svg>
  )
}

function RunElapsed({ run, now }: { run: Run; now?: number }) {
  const live = useClock(run.ended !== undefined ? run.ended : now)
  return <span className="gk-num">{span(Math.max(0, (run.ended ?? live) - run.started))}</span>
}

/**
 * The Judge Boss Stage:
 * - Real 128px Judge being from sigil/world.ts (waiting, fighting, beaten).
 * - Beside/below his scale arm, the Quest's own sigil rests in his scale pan with each wound drawn
 *   directly on it (open crimson slash, red stitch while repairing, fading silver suture when healed).
 * - As wounds heal, the scale arm tilts smoothly toward level/balance.
 */
function JudgeBossStage({
  q,
  taskCount,
  bossState,
  wounds,
  size = 128,
}: {
  q: Quest
  taskCount: number
  bossState: JudgeState
  wounds: Wound[]
  size?: number
}) {
  const theme = useThemeMode()
  const sigilTone: SigilTone = theme === "light" ? "light" : "dark"
  const mustWounds = wounds.filter(w => w.weight === "must")
  const openCount = mustWounds.filter(w => w.state !== "healed").length
  const healedCount = mustWounds.length - openCount
  // Scales tilt cleanly with open wound pressure and settle level when wounds heal
  const tiltDeg = bossState === "beaten" ? 0 : openCount === 0 ? 0 : Math.min(10, 3 + openCount * 2.5)

  const bossSvg = useMemo(
    () =>
      judge(bossState, {
        size,
        tone: sigilTone,
        label:
          bossState === "beaten"
            ? "The Angel bows and lets the quest pass"
            : bossState === "fighting"
              ? `Angel, round ${Math.max(1, q.round)}`
              : "Angel waiting",
      }),
    [bossState, size, sigilTone, q.round],
  )

  return (
    <div className="jf-stage" data-boss={bossState}>
      <div className="jf-boss-figure" aria-hidden="true">
        <img src={svgDataUrl(bossSvg)} width={size} height={size} alt="" draggable={false} />
      </div>

      {/* Scales holding the quest's own sigil with wound slashes/stitches overlaid */}
      <div className="jf-scale-rig" aria-label={`Quest sigil in the Angel's scales: ${healedCount} of ${mustWounds.length} wounds healed`}>
        <div
          className="jf-scale-beam"
          style={{ transform: `rotate(${tiltDeg}deg)` }}
        >
          <span className="jf-scale-bar" aria-hidden="true" />
          <div className="jf-scale-pan" data-wounded={openCount > 0 || undefined}>
            <div className="jf-wounded-sigil">
              <QuestSigilArt q={q} size={58} />
              {mustWounds.length > 0 && (
                <svg className="jf-wound-overlay" viewBox="0 0 64 64" aria-hidden="true">
                  {mustWounds.slice(0, 5).map((w, i) => {
                    const y = 16 + i * 10
                    const x1 = i % 2 === 0 ? 11 : 18
                    const x2 = i % 2 === 0 ? 50 : 54
                    if (w.state === "healed") {
                      return (
                        <g key={w.key} className="jf-mark-healed">
                          <line x1={x1} y1={y} x2={x2} y2={y + 4} stroke="var(--silver-mid)" strokeWidth="1.2" strokeDasharray="3 3" />
                        </g>
                      )
                    }
                    if (w.state === "repairing") {
                      const mx = (x1 + x2) / 2
                      const my = y + 2
                      return (
                        <g key={w.key} className="jf-mark-repair">
                          <line x1={x1} y1={y} x2={x2} y2={y + 4} stroke="var(--blood-bright)" strokeWidth="2.4" />
                          <path
                            d={`M${mx - 9} ${my - 4}L${mx - 7} ${my + 4} M${mx} ${my - 4}L${mx + 2} ${my + 4} M${mx + 9} ${my - 4}L${mx + 11} ${my + 4}`}
                            stroke="var(--silver-bright)"
                            strokeWidth="1.7"
                          />
                        </g>
                      )
                    }
                    return (
                      <g key={w.key} className="jf-mark-open">
                        <path
                          d={`M${x1} ${y + 3}L${(x1 + x2) / 2} ${y - 2}L${x2} ${y + 5}`}
                          fill="none"
                          stroke="var(--blood-bright)"
                          strokeWidth="2.8"
                          strokeLinecap="square"
                        />
                      </g>
                    )
                  })}
                </svg>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

/** Green means Ichor itself ran the proofs and all passed; the Angel's own words never are. */
function ichorProved(q: Quest, tasks: Task[]): boolean {
  const { proven, all } = provenCount(provenRows(q, tasks))
  return all > 0 && proven === all
}

/** The quest's pictures without those a proof row on the same page already shows. */
export function otherShots(q: Quest, tasks: Task[]): Shot[] {
  const shown = proofShotIds(q, tasks)
  return (q.shots ?? []).filter(s => !shown.has(s.id))
}

/** Short row of Judge round faces (judgeSign from sigil/world.ts) with inline verdict & proof. */
function JudgeRoundFaces({
  q,
  room,
  citeDisabled,
  citeOpen,
  rounds,
  proven,
  guest,
  now,
}: {
  q: Quest
  room?: Room
  citeDisabled?: boolean
  citeOpen?: FightCiteOpen
  rounds: JudgeRound[]
  proven: boolean
  guest?: boolean
  now?: number
}) {
  const theme = useThemeMode()
  const sigilTone: SigilTone = theme === "light" ? "light" : "dark"
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const refs = useRef(new Map<string, HTMLButtonElement>())
  const panelId = useId()
  const qBase = `Quest ${q.n}: ${snippet(q.title, 60)}`

  useEffect(() => {
    if (selectedKey && !rounds.some(r => r.key === selectedKey)) setSelectedKey(null)
  }, [rounds, selectedKey])

  useEffect(() => {
    if (!citeOpen || !rounds.length) return
    if (citeOpen.round !== undefined) {
      const match = [...rounds].reverse().find(r => r.n === citeOpen.round)
      if (match) setSelectedKey(match.key)
    }
  }, [citeOpen?.seq, citeOpen?.round, rounds])

  if (!rounds.length) return null
  // Other work that goes live first makes the Angel try the same round again. Then every try has its own number.
  const repeats = new Set(rounds.map(r => r.n)).size < rounds.length
  const active = selectedKey ? rounds.find(r => r.key === selectedKey) : undefined

  const move = (idx: number, delta: number) => {
    const next = rounds[(idx + delta + rounds.length) % rounds.length]!
    setSelectedKey(next.key)
    feel("switch", { silent: true })
    refs.current.get(next.key)?.focus()
  }

  return (
    <div className="jf-rounds-section" aria-label="Angel rounds">
      <div className="jf-rounds-row" role="group" aria-label="Angel round history">
        {rounds.map((r, idx) => {
          const isSelected = active?.key === r.key
          const faceState: JudgeState = r.verdict === "passed" ? "beaten" : r.verdict === "running" ? "fighting" : "waiting"
          const verdictWord = r.verdict === "passed" ? "Passed" : r.verdict === "back" ? "Sent back" : "In trial"
          const faceSvg = judge(faceState, { size: 24, tone: sigilTone })
          const tip = r.why ? r.why.slice(0, 180) : `Round ${r.n}: ${verdictWord}`

          return (
            <Tip key={r.key} text={tip} title={`Round ${r.n} — ${verdictWord}`}>
              <button
                ref={el => {
                  if (el) refs.current.set(r.key, el)
                  else refs.current.delete(r.key)
                }}
                type="button"
                className="jf-round-face"
                data-verdict={r.verdict}
                aria-expanded={isSelected}
                aria-controls={isSelected ? panelId : undefined}
                aria-label={`Round ${r.n}: ${verdictWord}`}
                onClick={e => {
                  const next = isSelected ? null : r.key
                  feel(next ? "open" : "close", { el: e.currentTarget })
                  setSelectedKey(next)
                }}
                onKeyDown={e => {
                  if (e.key === "ArrowRight") {
                    e.preventDefault()
                    move(idx, 1)
                  } else if (e.key === "ArrowLeft") {
                    e.preventDefault()
                    move(idx, -1)
                  } else if (e.key === "Escape" && isSelected) {
                    e.preventDefault()
                    e.stopPropagation()
                    setSelectedKey(null)
                  }
                }}
              >
                <span className="jf-face-svg" aria-hidden="true">
                  <img src={svgDataUrl(faceSvg)} width={24} height={24} alt="" draggable={false} />
                </span>
                <span className="gk-num">{repeats ? idx + 1 : `R${r.n}`}</span>
              </button>
            </Tip>
          )
        })}
      </div>

      {active && (
        <div
          id={panelId}
          className="jf-round-detail"
          data-verdict={active.verdict}
          role="region"
          aria-label={`Angel round ${active.n} details`}
        >
          <header className="jf-round-detail-head">
            <div className="jf-round-detail-title">
              <b>
                Round {active.n} —{" "}
                {active.verdict === "passed" ? "Passed" : active.verdict === "back" ? "Sent back" : "In trial"}
              </b>
              {!guest && (
                <span className="jf-round-detail-meta">
                  {active.server && <span>on {active.server}</span>}
                  {active.model && <span className="gk-mono">{formatModel(active.model)}</span>}
                  {active.run && <RunElapsed run={active.run} now={now} />}
                </span>
              )}
            </div>
            <Button
              kind="quiet"
              size="sm"
              icon={<Glyph name="close" size={14} />}
              aria-label="Close round details"
              onClick={() => setSelectedKey(null)}
            >
              Close
            </Button>
          </header>
          {active.why && (
            <div
              className="jf-round-why"
              {...questCiteAttr(q, { room, part: `round-${active.n}`, where: `${qBase}, Angel round ${active.n}`, disabled: citeDisabled })}
            >
              <Markdown text={active.why} />
            </div>
          )}
          {active.verdict === "passed" && active.evidence?.length ? (
            <div
              className="jf-proof-list"
              {...questCiteAttr(q, { room, part: `evidence-${active.n}`, where: `${qBase}, evidence of the Angel, round ${active.n}`, disabled: citeDisabled })}
            >
              {active.evidence.map((ev, i) => (
                <ProofEntry key={i} text={ev} passed={proven} />
              ))}
            </div>
          ) : active.verdict === "passed" ? (
            <p className="jf-dim">Passed cleanly.</p>
          ) : null}
        </div>
      )}
    </div>
  )
}

/** Proof pictures rendered as crisp forged tiles opening an in-place lightbox modal. */
export function ProofShots({ shots, label = "Proof pictures" }: { shots?: Shot[]; label?: string }) {
  const [active, setActive] = useState<Shot>()
  const [gone, setGone] = useState<Record<string, true>>({})
  const dialogRef = useRef<HTMLDialogElement>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)

  const close = () => {
    const d = dialogRef.current
    if (d?.open) d.close()
    setActive(undefined)
    feel("close")
    triggerRef.current?.focus()
  }

  useEffect(() => {
    if (!active) return
    const d = dialogRef.current
    if (d && !d.open) d.showModal()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        close()
      }
    }
    addEventListener("keydown", onKey, true)
    return () => removeEventListener("keydown", onKey, true)
  }, [active])

  if (!shots?.length) return null
  const markGone = (id: string) => setGone(g => (g[id] ? g : { ...g, [id]: true }))

  return (
    <div className="jf-shots-wrap" data-target="shots">
      {label && (
        <div className="jf-sub-head">
          <span>{label}</span>
          <span className="gk-num">{shots.length}</span>
        </div>
      )}
      <div className="jf-shots">
        {shots.map((s, i) => {
          const who = shotBy(s)
          if (gone[s.id]) {
            return (
              <figure key={`${s.id}-${i}`} className="jf-shot jf-shot-gone">
                <div className="jf-shot-missing">Picture is gone</div>
                <figcaption className="jf-shot-cap">
                  {s.what && <span className="jf-shot-what">{s.what}</span>}
                  <small className="jf-shot-who">{who}</small>
                </figcaption>
              </figure>
            )
          }
          return (
            <figure key={`${s.id}-${i}`} className="jf-shot">
              <button
                type="button"
                className="jf-shot-btn"
                onClick={e => {
                  triggerRef.current = e.currentTarget
                  feel("open", { el: e.currentTarget })
                  setActive(s)
                }}
              >
                <img
                  src={SHOT_URL(s.id)}
                  alt={s.what || `${who} picture`}
                  loading="lazy"
                  onError={() => markGone(s.id)}
                />
                <span className="jf-shot-cap">
                  {s.what && <span className="jf-shot-what">{s.what}</span>}
                  <small className="jf-shot-who">{who}</small>
                </span>
              </button>
            </figure>
          )
        })}
      </div>

      <dialog
        ref={dialogRef}
        className="jf-lightbox"
        aria-label={active?.what || "Proof picture"}
        onCancel={e => {
          e.preventDefault()
          close()
        }}
        onClick={e => {
          if (e.target === e.currentTarget) close()
        }}
      >
        {active && (
          <div className="jf-lightbox-inner">
            <header className="jf-lightbox-head">
              <span className="jf-lightbox-who">{shotBy(active)}</span>
              <Button kind="quiet" size="sm" icon={<Glyph name="close" size={14} />} onClick={close}>
                Close
              </Button>
            </header>
            <img
              src={SHOT_URL(active.id)}
              alt={active.what || `${shotBy(active)} picture`}
              onError={() => {
                markGone(active.id)
                close()
              }}
            />
            {active.what && <p className="jf-lightbox-cap">{active.what}</p>}
          </div>
        )}
      </dialog>
    </div>
  )
}

/** Splits an evidence line into command + output; green check mark appears ONLY on passed proofs. */
export function ProofEntry({ text, passed }: { text: string; passed?: boolean }) {
  const lines = text.split("\n")
  const first = lines[0]?.trim() ?? ""
  const looksLikeCmd = /^[$>]\s+\S/.test(first) || /^(bun|npm|npx|git|curl|pytest|cargo|go|tsc)\s+\S/.test(first)
  if (looksLikeCmd) {
    const cmd = first.replace(/^[$>]\s*/, "")
    const rest = lines.slice(1).join("\n").trim()
    return (
      <div className="jf-proof-cmd" data-passed={passed || undefined}>
        <code className="jf-cmd-line">
          {passed && <Glyph name="check" size={12} className="jf-proof-ok" />}
          <span className="jf-cmd-prompt" aria-hidden="true">$</span> {cmd}
        </code>
        {rest && <pre className="jf-cmd-out">{rest}</pre>}
      </div>
    )
  }
  return (
    <div className="jf-proof-text" data-passed={passed || undefined}>
      {passed && <Glyph name="check" size={13} className="jf-proof-ok" />}
      <div className="jf-proof-md">
        <Markdown text={text} />
      </div>
    </div>
  )
}

// ==========================================================================
// VICTORY HERO — Best second of the day (Live quest: lit arterial RED!)
// ==========================================================================

export type VictoryHeroProps = {
  q: Quest
  tasks: Task[]
  project?: Project
  room?: Room
  laterQuest?: Quest
  laterHref?: string
  summary: string
  guest?: boolean
  canAct: boolean
  citeDisabled?: boolean
  citeOpen?: FightCiteOpen
  flashed?: string
  now?: number
  headingRef?: RefObject<HTMLHeadingElement | null>
  tell: (what: string, text?: string) => boolean
  onTry?: (target: TryTarget) => void
}

export const VictoryHero = memo(function VictoryHero({
  q,
  tasks,
  project,
  room,
  laterQuest,
  laterHref,
  summary,
  guest,
  canAct,
  citeDisabled,
  citeOpen,
  flashed,
  now,
  headingRef,
  tell,
  onTry,
}: VictoryHeroProps) {
  const theme = useThemeMode()
  const sigilTone: SigilTone = theme === "light" ? "light" : "dark"
  const tryTarget = useMemo(() => liveTryTarget(q, project), [q.look, project?.live])
  const rounds = useMemo(() => extractJudgeRounds(q), [q])
  const wounds = useMemo(() => buildWounds(q, tasks), [q, tasks])
  const laterWounds = useMemo(() => wounds.filter(w => w.weight === "later" && w.state !== "healed"), [wounds])
  const qBase = `Quest ${q.n}: ${snippet(q.title, 60)}`

  const bowedSvg = useMemo(
    () => judge("beaten", { size: 54, tone: sigilTone, label: "The Angel bows and lets it pass" }),
    [sigilTone],
  )

  const evidenceList = q.evidence?.filter(Boolean) ?? []
  const shotList = otherShots(q, tasks)
  const proven = ichorProved(q, tasks)

  return (
    <Plate
      as="section"
      tone="run"
      cut="lg"
      className="jf-victory-hero"
      aria-label="Quest live"
      data-live="true"
      data-target="built"
      data-flash={flashed === "result" || flashed === "built" || undefined}
    >
      <div className="jf-v-top">
        <div className="jf-v-beacon" data-way="" data-goal="">
          <QuestSigilArt q={q} size={88} forceState="live" className="face" />
        </div>

        <div className="jf-v-copy">
          <h1
            ref={headingRef}
            tabIndex={-1}
            className="jf-v-title"
            {...questCiteAttr(q, { room, roomAllowed: true, disabled: citeDisabled })}
          >
            {q.title}
          </h1>
          <p
            className="jf-v-new"
            {...questCiteAttr(q, {
              room,
              part: "built",
              where: `${qBase}, what was built`,
              roomAllowed: Boolean(q.built?.trim()),
              disabled: citeDisabled,
            })}
          >
            {summary}
          </p>
          {q.look && (
            <p
              className="jf-v-look"
              {...questCiteAttr(q, { room, part: "built", where: `${qBase}, where to look`, disabled: citeDisabled })}
            >
              {q.look}
            </p>
          )}
        </div>

        <div className="jf-v-beaten" title="The Angel bows and lets the quest pass">
          <img src={svgDataUrl(bowedSvg)} width={56} height={56} alt="" aria-hidden="true" draggable={false} />
          <span className="jf-v-beaten-cap">The Angel passed it</span>
        </div>
      </div>

      {/* Big primary crimson "Try it" moment */}
      {(tryTarget.url || tryTarget.place) && (
        <div className="jf-v-try">
          {tryTarget.url ? (
            <a
              className="gk-btn jf-try-link"
              data-kind="main"
              data-size="lg"
              href={tryTarget.url}
              target="_blank"
              rel="noreferrer"
              onClick={e => {
                feel("send", { el: e.currentTarget })
                onTry?.(tryTarget)
              }}
            >
              <Glyph name="bolt" size={16} />
              <span>Try it</span>
              {tryTarget.host && <span className="jf-try-host gk-mono">{tryTarget.host}</span>}
            </a>
          ) : (
            <Button kind="main" size="lg" icon={<Glyph name="bolt" size={16} />} onClick={() => onTry?.(tryTarget)}>
              Try it
            </Button>
          )}
        </div>
      )}

      {/* Proof right in place: pictures + what the Angel saw (green ONLY when Ichor ran the proofs!) */}
      {(shotList.length > 0 || evidenceList.length > 0) && (
        <div className="jf-v-proof" data-target="evidence">
          {shotList.length > 0 && <ProofShots shots={shotList} label="" />}
          {evidenceList.length > 0 && (
            <div
              className="jf-proof-list"
              {...questCiteAttr(q, { room, part: "evidence", where: `${qBase}, evidence of the Angel`, disabled: citeDisabled })}
            >
              {evidenceList.map((ev, i) => (
                <ProofEntry key={i} text={ev} passed={proven} />
              ))}
            </div>
          )}
        </div>
      )}

      {/* Short row of Judge round faces */}
      {rounds.length > 0 && (
        <div className="jf-v-rounds" data-target="rounds">
          <JudgeRoundFaces q={q} room={room} citeDisabled={citeDisabled} citeOpen={citeOpen} rounds={rounds} proven={ichorProved(q, tasks)} guest={guest} now={now} />
        </div>
      )}

      {/* Small things left ("later" findings) */}
      {!guest && laterWounds.length > 0 && (
        <div className="jf-later" data-target="later" data-flash={flashed === "later" || undefined}>
          <div className="jf-sub-head">
            <span>Small things left</span>
            <span className="gk-num">{laterWounds.length}</span>
          </div>
          <ul
            className="jf-later-list"
            {...questCiteAttr(q, { room, part: "later", where: `${qBase}, small things left`, disabled: citeDisabled })}
          >
            {laterWounds.map(w => (
              <li key={w.key} data-finding={w.n}><Markdown text={w.text} /></li>
            ))}
          </ul>
          {canAct && q.laterQuest === undefined && (
            <div className="jf-later-act">
              <Button kind="quiet" size="sm" onClick={() => tell("later")}>
                Make a quest of it
              </Button>
            </div>
          )}
          {q.laterQuest !== undefined && (
            <p className="jf-dim">
              {laterQuest && laterHref ? (
                <>Made into <a href={laterHref}>Quest {q.laterQuest}</a>.</>
              ) : (
                <>Made into Quest {q.laterQuest}.</>
              )}
            </p>
          )}
        </div>
      )}
    </Plate>
  )
})

// ==========================================================================
// JUDGE FIGHT — Active Judge battle & pre-live verdict (non-delivered states)
// ==========================================================================

export type JudgeFightProps = {
  q: Quest
  tasks: Task[]
  project?: Project
  room?: Room
  laterQuest?: Quest
  laterHref?: string
  guest?: boolean
  canAct: boolean
  citeDisabled?: boolean
  citeOpen?: FightCiteOpen
  flashed?: string
  now?: number
  tell: (what: string, text?: string) => boolean
  onSelectTask?: (taskId: string) => void
  onTry?: (target: TryTarget) => void
}

export const JudgeFight = memo(function JudgeFight({
  q,
  tasks,
  project,
  room,
  laterQuest,
  laterHref,
  guest,
  canAct,
  citeDisabled,
  citeOpen,
  flashed,
  now,
  tell,
  onSelectTask,
  onTry,
}: JudgeFightProps) {
  const rounds = useMemo(() => extractJudgeRounds(q), [q])
  const wounds = useMemo(() => buildWounds(q, tasks), [q, tasks])
  const tryTarget = useMemo(() => liveTryTarget(q, project), [q.look, project?.live])
  const qBase = `Quest ${q.n}: ${snippet(q.title, 60)}`

  const mustWounds = useMemo(() => wounds.filter(w => w.weight === "must"), [wounds])
  const laterWounds = useMemo(() => wounds.filter(w => w.weight === "later" && w.state !== "healed"), [wounds])
  const openMust = useMemo(() => mustWounds.filter(w => w.state !== "healed"), [mustWounds])
  const healedMust = useMemo(() => mustWounds.filter(w => w.state === "healed"), [mustWounds])
  const repairingMust = useMemo(() => mustWounds.filter(w => w.state === "repairing"), [mustWounds])

  const shortCheck = isShortCheck(q)
  const judging = q.state === "judging"
  const passed = q.state === "push?" || q.state === "pushing" || q.state === "going" || q.state === "delivered"
  const backCount = rounds.filter(r => r.verdict === "back").length

  const [proofOpen, setProofOpen] = useState<boolean>(() => q.state === "push?" || flashed === "evidence" || flashed === "result")
  const [healedOpen, setHealedOpen] = useState<boolean>(false)

  useEffect(() => {
    if (flashed === "evidence" || flashed === "result" || flashed === "rounds") {
      setProofOpen(true)
    }
  }, [flashed])

  useEffect(() => {
    if (!citeOpen) return
    if (citeOpen.openProof) setProofOpen(true)
    if (citeOpen.openHealed) setHealedOpen(true)
  }, [citeOpen?.seq, citeOpen?.openProof, citeOpen?.openHealed])

  // Real-event moments & sounds: round begins, round ends (back or passed), wound opens/heals, goes live
  const prevRef = useRef<{
    id: string
    openCount: number
    healedCount: number
    backCount: number
    passed: boolean
    live: boolean
    judging: boolean
  } | null>(null)

  useEffect(() => {
    const cur = {
      id: q.id,
      openCount: openMust.length,
      healedCount: healedMust.length,
      backCount,
      passed,
      live: q.state === "delivered",
      judging,
    }
    const prev = prevRef.current
    prevRef.current = cur
    if (!prev || prev.id !== cur.id) return

    if (cur.live && !prev.live) {
      triggerMoment({ name: "live", questId: q.id, questN: q.n, questTitle: q.title })
    } else if (cur.passed && !prev.passed) {
      triggerMoment({ name: "passed", questId: q.id, questN: q.n, questTitle: q.title })
    } else if (cur.backCount > prev.backCount) {
      triggerMoment({ name: "back", questId: q.id, questN: q.n, questTitle: q.title })
    } else if (cur.judging && !prev.judging) {
      triggerMoment({ name: "judge", questId: q.id, questN: q.n, questTitle: q.title })
    } else if (cur.healedCount > prev.healedCount) {
      triggerMoment({
        name: "healed",
        questId: q.id,
        questN: q.n,
        questTitle: q.title,
        count: cur.healedCount - prev.healedCount,
      })
    } else if (cur.openCount > prev.openCount) {
      triggerMoment({
        name: "wound",
        questId: q.id,
        questN: q.n,
        questTitle: q.title,
        count: cur.openCount - prev.openCount,
      })
    }
  }, [q.id, q.n, q.title, q.state, openMust.length, healedMust.length, backCount, passed, judging])

  if (!shouldShowJudgeFight(q)) return null

  const bossState: JudgeState = passed ? "beaten" : judging || openMust.length > 0 ? "fighting" : "waiting"
  const evidenceList = q.evidence?.filter(Boolean) ?? []
  const judgeShots = otherShots(q, tasks)
  const proven = passed && ichorProved(q, tasks)
  const hasProof = evidenceList.length > 0 || judgeShots.length > 0

  const tone: Tone =
    q.state === "push?" ? "you"
    : passed ? "run"
    : q.state === "stuck" ? "bad"
    : judging || openMust.length > 0 ? "run"
    : "calm"

  const headline = passed
    ? q.state === "push?" ? "The Angel passed it — ready to go live" : "The Angel passed it — going live"
    : shortCheck
      ? "Short check after other work went live"
      : judging
        ? `Angel, round ${Math.max(1, q.round)}: at the scales`
        : repairingMust.length > 0
          ? `Angel, round ${Math.max(1, q.round)}: stitching ${repairingMust.length} ${repairingMust.length === 1 ? "wound" : "wounds"}`
          : openMust.length > 0
            ? `Angel, round ${Math.max(1, q.round)}: ${openMust.length} open ${openMust.length === 1 ? "wound" : "wounds"}`
            : `Angel, round ${Math.max(1, q.round)}`

  const subline = passed
    ? (q.state === "push?" ? "Inspect the proof below, then put it live." : "The Angel bows and lets the quest pass.")
    : shortCheck
      ? "Verifying that recent live changes fit cleanly."
      : mustWounds.length > 0
        ? `${healedMust.length} healed · ${repairingMust.length} stitching · ${Math.max(0, openMust.length - repairingMust.length)} open`
        : judging
          ? "Trying the whole quest at the scales and gathering real proof."
          : "Past rounds recorded below."

  const foldHealed = healedMust.length >= 2 && openMust.length > 0
  const visibleMustWounds = foldHealed && !healedOpen ? openMust : [...openMust, ...healedMust]

  return (
    <Plate
      as="section"
      tone={tone}
      cut="lg"
      className={`jf-arena${passed ? " jf-victory" : ""}`}
      aria-label="The Angel's trial"
      data-target="rounds"
      data-passed={passed || undefined}
      data-boss={bossState}
      data-flash={flashed === "rounds" || flashed === "evidence" || flashed === "result" || undefined}
    >
      {/* Boss Judge + Scales holding Quest Sigil beside the words (compact <= 1/3 viewport on phone) */}
      <div className="jf-battle-head">
        <JudgeBossStage
          q={q}
          taskCount={tasks.length}
          bossState={bossState}
          wounds={wounds}
          size={128}
        />

        <div className="jf-copy">
          <div className="jf-kicker-row">
            <span className="jf-kicker-word">The Angel</span>
            {!guest && q.judge && !q.judge.ended && (
              <span className="jf-live-meta">
                <span className="gk-live-pulse" aria-hidden="true" />
                <RunElapsed run={q.judge} now={now} />
                {q.judge.server && <span>on {q.judge.server}</span>}
              </span>
            )}
          </div>

          <h2 className="jf-headline">{headline}</h2>
          <p className="jf-subline">{subline}</p>

          {rounds.length > 0 && <JudgeRoundFaces q={q} room={room} citeDisabled={citeDisabled} citeOpen={citeOpen} rounds={rounds} proven={ichorProved(q, tasks)} guest={guest} now={now} />}

          {passed && q.look && (
            <div className="jf-moment" data-target="built">
              <p
                className="jf-moment-v"
                {...questCiteAttr(q, { room, part: "built", where: `${qBase}, where to look`, disabled: citeDisabled })}
              >
                {q.look}
              </p>
              {q.state === "going" && tryTarget.url && (
                <a
                  className="gk-btn jf-try-link"
                  data-kind="main"
                  data-size="sm"
                  href={tryTarget.url}
                  target="_blank"
                  rel="noreferrer"
                  onClick={e => {
                    feel("send", { el: e.currentTarget })
                    onTry?.(tryTarget)
                  }}
                >
                  <Glyph name="bolt" size={14} />
                  <span>Try it</span>
                  {tryTarget.host && <span className="jf-try-host gk-mono">{tryTarget.host}</span>}
                </a>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Wounds list (repairs in red with stitch mark — NEVER gold!) */}
      {mustWounds.length > 0 && (
        <div className="jf-wounds-section" aria-label="Angel wounds">
          <ol className="jf-wounds">
            {visibleMustWounds.map(w => {
              const rNum = w.rounds.at(-1)
              const woundPart = q.findings?.length ? `finding-${w.n}` : rNum !== undefined ? `round-${rNum}` : "rounds"
              const woundWhere = rNum !== undefined
                ? `${qBase}, finding of the Angel in round ${rNum}`
                : `${qBase}, finding of the Angel`
              return (
              <li key={w.key} className="jf-wound" data-wound={w.state} data-finding={w.n} data-rounds={w.rounds.join(",")}>
                <div className="jf-wound-head">
                  <span className="jf-wound-num gk-mono">#{w.n}</span>
                  {w.state === "repairing" ? (
                    <span className="jf-wound-badge" data-wound="repairing">
                      <StitchMark size={13} />
                      <span>Being repaired</span>
                    </span>
                  ) : w.state === "healed" ? (
                    <span className="jf-wound-badge" data-wound="healed">
                      <Glyph name="check" size={12} />
                      <span>Healed</span>
                    </span>
                  ) : (
                    <span className="jf-wound-badge" data-wound="open">
                      <Glyph name="repair" size={12} />
                      <span>Open</span>
                    </span>
                  )}
                  {w.rounds.length > 0 && (
                    <span className="jf-wound-rounds gk-num">
                      {w.rounds.length === 1 ? `R${w.rounds[0]}` : `R${w.rounds[0]}–R${w.rounds[w.rounds.length - 1]}`}
                    </span>
                  )}
                  {w.repairTask && onSelectTask && (
                    <button
                      type="button"
                      className="jf-wound-jump"
                      onClick={e => {
                        feel("open", { el: e.currentTarget })
                        onSelectTask(w.repairTask!.id)
                      }}
                    >
                      Part #{w.repairTask.n}
                    </button>
                  )}
                </div>
                <div
                  className="jf-wound-text"
                  {...questCiteAttr(q, { room, part: woundPart, where: woundWhere, disabled: citeDisabled })}
                >
                  <Markdown text={w.text} />
                </div>
              </li>
              )
            })}
          </ol>

          {foldHealed && (
            <button
              type="button"
              className="gk-done-toggle"
              aria-expanded={healedOpen}
              onClick={e => {
                const next = !healedOpen
                feel(next ? "open" : "close", { el: e.currentTarget })
                setHealedOpen(next)
              }}
            >
              <span className="gk-done-left">
                <Glyph name="check" size={14} />
                <span>Healed wounds</span>
                <span className="gk-tab-count" data-tone="calm">{healedMust.length}</span>
              </span>
              <Glyph name="down" size={14} className="gk-done-chev" />
            </button>
          )}
        </div>
      )}

      {/* Proof in place: commands with real output + proof pictures */}
      {hasProof && (
        <div className="jf-proof-section" data-target="evidence">
          <button
            type="button"
            className="gk-done-toggle"
            aria-expanded={proofOpen}
            onClick={e => {
              const next = !proofOpen
              feel(next ? "open" : "close", { el: e.currentTarget })
              setProofOpen(next)
            }}
          >
            <span className="gk-done-left">
              <Glyph name="check" size={14} className={proven ? "jf-proof-ok" : undefined} />
              <span>What the Angel tried</span>
              <span className="gk-tab-count" data-tone={proven ? "done" : "calm"}>
                {evidenceList.length + judgeShots.length}
              </span>
            </span>
            <Glyph name="down" size={14} className="gk-done-chev" />
          </button>

          {proofOpen && (
            <div className="jf-proof-body">
              {evidenceList.length > 0 && (
                <div
                  className="jf-proof-list"
                  {...questCiteAttr(q, { room, part: "evidence", where: `${qBase}, evidence of the Angel`, disabled: citeDisabled })}
                >
                  {evidenceList.map((ev, i) => (
                    <ProofEntry key={i} text={ev} passed={proven} />
                  ))}
                </div>
              )}
              {judgeShots.length > 0 && <ProofShots shots={judgeShots} />}
            </div>
          )}
        </div>
      )}

      {/* Small things left ("later" findings) */}
      {!guest && laterWounds.length > 0 && (
        <div className="jf-later" data-target="later" data-flash={flashed === "later" || undefined}>
          <div className="jf-sub-head">
            <span>Small things left</span>
            <span className="gk-num">{laterWounds.length}</span>
          </div>
          <ul
            className="jf-later-list"
            {...questCiteAttr(q, { room, part: "later", where: `${qBase}, small things left`, disabled: citeDisabled })}
          >
            {laterWounds.map(w => (
              <li key={w.key} data-finding={w.n}><Markdown text={w.text} /></li>
            ))}
          </ul>
          {canAct && q.state === "going" && q.laterQuest === undefined && (
            <div className="jf-later-act">
              <Button kind="quiet" size="sm" onClick={() => tell("later")}>
                Make a quest of it
              </Button>
            </div>
          )}
          {q.laterQuest !== undefined && (
            <p className="jf-dim">
              {laterQuest && laterHref ? (
                <>Made into <a href={laterHref}>Quest {q.laterQuest}</a>.</>
              ) : (
                <>Made into Quest {q.laterQuest}.</>
              )}
            </p>
          )}
        </div>
      )}
    </Plate>
  )
})
