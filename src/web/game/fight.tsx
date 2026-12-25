/**
 * The Judge's fight and the passing/live moment:
 * - The Judge as an engraved being of blades and scales (compact on phone with words first, larger on desktop).
 * - Each finding rendered as a wound (open, being repaired, or healed) with plain words and round markers.
 * - Rounds as a short interactive history with inline proof (commands with real output + pictures).
 * - Passing/live moment that lights up with "Try it" and the live address or place to look.
 */
import { memo, useEffect, useId, useMemo, useRef, useState } from "react"
import type { Finding, Project, Quest, Room, Run, Shot, Task } from "../../types.ts"
import { feel } from "../effects/feel.ts"
import { triggerMoment } from "../effects/stage.ts"
import { Markdown } from "../markdown.tsx"
import { isShortCheck, safeLink, span } from "../ui.tsx"
import { formatModel } from "../way.tsx"
import { Button, Glyph, Plate, Tag, Tip, useClock } from "./kit.tsx"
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

const SHOT_URL = (id: string) => `/media/${encodeURIComponent(id)}`
const shotBy = (s: Shot) => (s.by === "judge" ? "Judge" : s.n !== undefined ? `Task ${s.n}` : "Builder")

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

  // Fallback for quests without structured q.findings: turn q.found entries into wounds.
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

/** Whether the Judge fight / victory section belongs on this quest page right now. */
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

function RunElapsed({ run, now }: { run: Run; now?: number }) {
  const live = useClock(run.ended !== undefined ? run.ended : now)
  const end = run.ended ?? live
  return <span className="gk-num">{span(Math.max(0, end - run.started))}</span>
}

/** Engraved Judge SVG: a being of twin forged blades and balanced scales, with wound notches on the ring. */
function JudgeEmblem({
  passed,
  live,
  judging,
  shortCheck,
  round,
  wounds,
  compact,
}: {
  passed: boolean
  live: boolean
  judging: boolean
  shortCheck: boolean
  round: number
  wounds: Wound[]
  compact?: boolean
}) {
  const split = passed ? 13 : 0
  const mustWounds = wounds.filter(w => w.weight === "must")
  const notches = mustWounds.slice(0, 8)
  const healedCount = mustWounds.filter(w => w.state === "healed").length
  const openCount = mustWounds.length - healedCount

  const caption = live
    ? "JUDGE PASSED · LIVE"
    : passed
      ? "JUDGE PASSED"
      : shortCheck
        ? "SHORT CHECK"
        : mustWounds.length > 0
          ? `R${Math.max(1, round)} · ${healedCount}/${mustWounds.length} HEALED`
          : `ROUND ${Math.max(1, round)}`

  const label = live
    ? "Judge passed and quest is live"
    : passed
      ? "Judge passed"
      : `Judge round ${Math.max(1, round)}: ${openCount} open, ${healedCount} healed`

  return (
    <div
      className="jf-emblem"
      data-passed={passed || undefined}
      data-live={live || undefined}
      data-judging={judging || undefined}
      data-compact={compact || undefined}
    >
      <svg viewBox="0 0 260 248" role="img" aria-label={label}>
        {/* Outer etched compass rings */}
        <circle cx="130" cy="116" r="102" fill="none" stroke="var(--seam-2)" strokeWidth="1" />
        <circle
          cx="130"
          cy="116"
          r="88"
          fill="none"
          stroke={passed ? "var(--blood-bright)" : judging ? "var(--blood)" : "var(--silver)"}
          strokeWidth={passed ? 2.6 : 1.7}
          strokeDasharray={passed ? undefined : "112 14 112 14 112 14"}
          className={judging ? "jf-ring-live" : undefined}
        />

        {/* Left blade & scale pan */}
        <g className="jf-wing" style={{ transform: `translateX(${-split}px)` }}>
          <path
            d="M124 28L80 62L66 116L86 172L124 202V162L100 138L94 116L102 90L124 72Z"
            fill="var(--plate)"
            stroke="var(--silver-bright)"
            strokeWidth="2"
          />
          <line x1="46" y1="94" x2="112" y2="94" stroke="var(--silver)" strokeWidth="2" />
          <polygon points="46,94 34,122 58,122" fill="none" stroke="var(--silver)" strokeWidth="1.8" />
        </g>

        {/* Right blade & scale pan */}
        <g className="jf-wing" style={{ transform: `translateX(${split}px)` }}>
          <path
            d="M136 28L180 62L194 116L174 172L136 202V162L160 138L166 116L158 90L136 72Z"
            fill="var(--plate)"
            stroke="var(--silver-bright)"
            strokeWidth="2"
          />
          <line x1="148" y1="94" x2="214" y2="94" stroke="var(--silver)" strokeWidth="2" />
          <polygon points="214,94 202,122 226,122" fill="none" stroke="var(--silver)" strokeWidth="1.8" />
        </g>

        {/* Center core: parted blades reveal glowing blood drop with check when passed */}
        {passed ? (
          <g className="jf-victory-core">
            <path
              d="M130 62C141 84 150 102 150 121C150 140 141 156 130 168C119 156 110 140 110 121C110 102 119 84 130 62Z"
              fill="var(--blood)"
            />
            <path d="M121 119L127.5 125.5L140.5 111.5" fill="none" stroke="#ffffff" strokeWidth="3" strokeLinecap="square" />
          </g>
        ) : (
          <g>
            <line x1="130" y1="22" x2="130" y2="210" stroke="var(--silver-bright)" strokeWidth="2" />
            <polygon
              points="130,100 144,116 130,132 116,116"
              fill={judging ? "var(--blood)" : "var(--plate-2)"}
              stroke={judging ? "var(--blood-bright)" : "var(--silver-bright)"}
              strokeWidth="1.6"
              className={judging ? "jf-core-pulse" : undefined}
            />
          </g>
        )}

        {/* Wound notches distributed cleanly around the outer perimeter */}
        {notches.map((w, idx) => {
          const angle = (-Math.PI * 0.75) + (notches.length === 1 ? Math.PI * 0.25 : (idx / (notches.length - 1)) * Math.PI * 1.5)
          const cx = 130 + Math.cos(angle) * 88
          const cy = 116 + Math.sin(angle) * 88
          const healed = passed || w.state === "healed"
          const repairing = !healed && w.state === "repairing"
          return (
            <g key={w.key} transform={`translate(${cx.toFixed(1)},${cy.toFixed(1)})`}>
              <polygon
                points="0,-9 9,0 0,9 -9,0"
                fill={healed ? "var(--plate)" : repairing ? "var(--blood-soft)" : "var(--blood)"}
                stroke={healed ? "var(--done-ink)" : repairing ? "var(--blood-bright)" : "var(--blood-bright)"}
                strokeWidth="2"
              />
              {healed ? (
                <path d="M-3.4 0L-0.9 2.6L4.2 -2.6" fill="none" stroke="var(--done-ink)" strokeWidth="1.8" />
              ) : repairing ? (
                <circle r="2.8" fill="var(--blood-bright)" />
              ) : (
                <path d="M-3.2 -3.2L3.2 3.2M3.2 -3.2L-3.2 3.2" stroke="#ffffff" strokeWidth="1.8" />
              )}
            </g>
          )
        })}

        <text
          x="130"
          y="238"
          textAnchor="middle"
          fill={passed ? "var(--blood-bright)" : "var(--dim)"}
          fontSize="11"
          fontFamily="var(--mono, ui-monospace, monospace)"
          fontWeight="650"
          letterSpacing="0.06em"
        >
          {caption}
        </text>
      </svg>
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
      <div className="jf-sub-head">
        <span>{label}</span>
        <span className="gk-num">{shots.length}</span>
      </div>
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

/** Splits an evidence line into optional command + output for clean terminal-style proof in place. */
function ProofEntry({ text }: { text: string }) {
  const lines = text.split("\n")
  const first = lines[0]?.trim() ?? ""
  const looksLikeCmd = /^[$>]\s+\S/.test(first) || /^(bun|npm|npx|git|curl|pytest|cargo|go|tsc)\s+\S/.test(first)
  if (looksLikeCmd) {
    const cmd = first.replace(/^[$>]\s*/, "")
    const rest = lines.slice(1).join("\n").trim()
    return (
      <div className="jf-proof-cmd">
        <code className="jf-cmd-line">
          <span className="jf-cmd-prompt" aria-hidden="true">$</span> {cmd}
        </code>
        {rest && <pre className="jf-cmd-out">{rest}</pre>}
      </div>
    )
  }
  return (
    <div className="jf-proof-text">
      <Markdown text={text} />
    </div>
  )
}

export type JudgeFightProps = {
  q: Quest
  tasks: Task[]
  project?: Project
  room?: Room
  laterQuest?: Quest
  laterHref?: string
  guest?: boolean
  canAct: boolean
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
  laterQuest,
  laterHref,
  guest,
  canAct,
  flashed,
  now,
  tell,
  onSelectTask,
  onTry,
}: JudgeFightProps) {
  const rounds = useMemo(() => extractJudgeRounds(q), [q])
  const wounds = useMemo(() => buildWounds(q, tasks), [q, tasks])
  const tryTarget = useMemo(() => liveTryTarget(q, project), [q.look, project?.live])

  const mustWounds = useMemo(() => wounds.filter(w => w.weight === "must"), [wounds])
  const laterWounds = useMemo(() => wounds.filter(w => w.weight === "later" && w.state !== "healed"), [wounds])
  const openMust = useMemo(() => mustWounds.filter(w => w.state !== "healed"), [mustWounds])
  const healedMust = useMemo(() => mustWounds.filter(w => w.state === "healed"), [mustWounds])
  const repairingMust = useMemo(() => mustWounds.filter(w => w.state === "repairing"), [mustWounds])

  const shortCheck = isShortCheck(q)
  const judging = q.state === "judging"
  const passed = q.state === "push?" || q.state === "pushing" || q.state === "going" || q.state === "delivered"
  const live = q.state === "delivered"
  const hasPassedRound = rounds.some(r => r.verdict === "passed")

  const [selectedRoundKey, setSelectedRoundKey] = useState<string | null>(null)
  const [proofOpen, setProofOpen] = useState<boolean>(() => q.state === "push?" || flashed === "evidence" || flashed === "result")
  const [healedOpen, setHealedOpen] = useState<boolean>(false)
  const roundRefs = useRef(new Map<string, HTMLButtonElement>())
  const roundPanelId = useId()

  // Sync proof open when deep-linking directly to evidence/result
  useEffect(() => {
    if (flashed === "evidence" || flashed === "result" || flashed === "rounds") {
      setProofOpen(true)
    }
  }, [flashed])

  // Clear selected round if rounds change and key disappears
  useEffect(() => {
    if (selectedRoundKey && !rounds.some(r => r.key === selectedRoundKey)) {
      setSelectedRoundKey(null)
    }
  }, [rounds, selectedRoundKey])

  // Real-event effects: fire ONLY when live transitions happen after initial mount (never on mount!)
  const prevRef = useRef<{
    id: string
    openCount: number
    healedCount: number
    passed: boolean
    live: boolean
    judging: boolean
  } | null>(null)

  useEffect(() => {
    const cur = {
      id: q.id,
      openCount: openMust.length,
      healedCount: healedMust.length,
      passed,
      live,
      judging,
    }
    const prev = prevRef.current
    prevRef.current = cur
    if (!prev || prev.id !== cur.id) return

    if (cur.live && !prev.live) {
      triggerMoment({ name: "live", questId: q.id, questN: q.n, questTitle: q.title })
    } else if (cur.passed && !prev.passed) {
      triggerMoment({ name: "passed", questId: q.id, questN: q.n, questTitle: q.title })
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
  }, [q.id, q.n, q.title, openMust.length, healedMust.length, passed, live, judging])

  if (!shouldShowJudgeFight(q)) return null

  const activeRound = selectedRoundKey ? rounds.find(r => r.key === selectedRoundKey) : undefined
  const evidenceList = q.evidence?.filter(Boolean) ?? []
  const judgeShots = q.shots ?? []
  const hasProof = evidenceList.length > 0 || judgeShots.length > 0

  const tone: Tone =
    live ? "done"
    : q.state === "push?" ? "you"
    : passed ? "run"
    : q.state === "stuck" ? "bad"
    : judging || repairingMust.length > 0 ? "run"
    : openMust.length > 0 ? "bad"
    : "calm"

  const headline = live
    ? project?.live ? "Judge passed — live now" : "Judge passed — delivered"
    : q.state === "push?"
      ? "Judge passed — ready to go live"
      : q.state === "going"
        ? "Judge passed — going live"
        : q.state === "pushing"
          ? "Judge passed — adding to the project"
          : shortCheck
            ? "Short check after other work landed"
            : judging
              ? `Judge, round ${Math.max(1, q.round)}: checking the whole quest`
              : repairingMust.length > 0
                ? (repairingMust.length === openMust.length
                    ? `Judge, round ${Math.max(1, q.round)}: repairing ${repairingMust.length} open ${repairingMust.length === 1 ? "wound" : "wounds"}`
                    : `Judge, round ${Math.max(1, q.round)}: repairing ${repairingMust.length} of ${openMust.length} open wounds`)
                : openMust.length > 0
                  ? `Judge, round ${Math.max(1, q.round)}: ${openMust.length} open ${openMust.length === 1 ? "wound" : "wounds"}`
                  : `Judge, round ${Math.max(1, q.round)}`

  const subline = live
    ? (tryTarget.host ? `Running on ${tryTarget.host} after ${rounds.length || Math.max(1, q.round)} Judge ${(rounds.length || q.round) === 1 ? "round" : "rounds"}.` : "Passed the Judge and added to the project.")
    : passed
      ? (q.state === "push?" ? "Check the proof below and put it live." : "All Judge checks passed cleanly.")
      : shortCheck
        ? "A quick helper check verifies the clean merge with main."
        : mustWounds.length > 0
          ? `${healedMust.length} healed, ${repairingMust.length} being repaired, ${Math.max(0, openMust.length - repairingMust.length)} open.`
          : judging
            ? "The Judge tries to break the finished work and collects real proof."
            : "Previous Judge verdicts are recorded below."

  const moveRound = (idx: number, delta: number) => {
    const next = rounds[(idx + delta + rounds.length) % rounds.length]!
    setSelectedRoundKey(next.key)
    feel("switch", { silent: true })
    roundRefs.current.get(next.key)?.focus()
  }

  // Visible wounds: always show open & repairing wounds first; fold healed wounds when >= 3 and open wounds exist
  const foldHealed = healedMust.length >= 3 && openMust.length > 0
  const visibleMustWounds = foldHealed && !healedOpen ? openMust : [...openMust, ...healedMust]

  return (
    <Plate
      as="section"
      tone={tone}
      cut="lg"
      className={`jf-arena${passed ? " jf-victory" : ""}${live ? " jf-live-lit" : ""}`}
      aria-label="The Judge's fight"
      data-target="rounds"
      data-passed={passed || undefined}
      data-live={live || undefined}
      data-flash={flashed === "rounds" || flashed === "evidence" || flashed === "result" || undefined}
    >
      {/* Top Hero: words FIRST in DOM (so phone sees words before compact visual); side-by-side on desktop */}
      <div className="jf-hero">
        <div className="jf-copy">
          <div className="jf-kicker-row">
            <Tag
              tone={tone}
              size="md"
              pulse={judging || repairingMust.length > 0}
              shape={passed ? "check" : openMust.length > 0 ? "repair" : "dot"}
            >
              {passed ? "Judge passed" : shortCheck ? "Short check" : `Judge · Round ${Math.max(1, q.round)}`}
            </Tag>
            {!guest && q.judge && !q.judge.ended && (
              <span className="jf-live-meta">
                <span className="gk-live-pulse" aria-hidden="true" />
                <span><RunElapsed run={q.judge} now={now} /></span>
                {q.judge.server && <span>· {q.judge.server}</span>}
                {q.judge.model && <code className="gk-mono">{formatModel(q.judge.model)}</code>}
              </span>
            )}
          </div>

          <h2 className="jf-headline">{headline}</h2>
          <p className="jf-subline">{subline}</p>

          {openMust.length > 0 && !passed && (
            <p className="jf-law">A round with open wounds never passes until every wound heals.</p>
          )}

          {/* Passing / Live moment: What was built (only if longer than HUD summary), Where to look, and Try it */}
          {(passed && (q.built || q.look || tryTarget.url)) && (
            <div className="jf-moment" data-target="built" data-flash={flashed === "result" || undefined}>
              {q.built && q.built.trim().length > 140 && (
                <div className="jf-moment-row">
                  <span className="jf-moment-k">What was built</span>
                  <div className="jf-moment-v"><Markdown text={q.built} /></div>
                </div>
              )}
              {q.look && (
                <div className="jf-moment-row">
                  <span className="jf-moment-k">Where to look</span>
                  <div className="jf-moment-v"><Markdown text={q.look} /></div>
                </div>
              )}

              {(live || q.state === "going") && (tryTarget.url || tryTarget.place) && (
                <div className="jf-try-bar">
                  {tryTarget.url ? (
                    <a
                      className="gk-btn jf-try-link"
                      data-kind="main"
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
                  ) : (
                    <Button
                      kind="main"
                      icon={<Glyph name="bolt" size={14} />}
                      onClick={() => onTry?.(tryTarget)}
                    >
                      Try it
                    </Button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Blades & Scales Judge Emblem: compact beside/below copy on phone, prominent left/right figure on desktop */}
        <JudgeEmblem
          passed={passed}
          live={live}
          judging={judging}
          shortCheck={shortCheck}
          round={q.round}
          wounds={wounds}
        />
      </div>

      {/* Wounds (Findings) */}
      {mustWounds.length > 0 && (
        <div className="jf-wounds-section" aria-label="Judge wounds">
          <div className="jf-sub-head">
            <span>{openMust.length > 0 ? "Wounds found by the Judge" : "All wounds healed"}</span>
            <span className="gk-num">
              {healedMust.length}/{mustWounds.length} healed
            </span>
          </div>

          <ol className="jf-wounds">
            {visibleMustWounds.map(w => {
              const wTone: Tone = w.state === "healed" ? "done" : w.state === "repairing" ? "run" : "bad"
              const wLabel = w.state === "healed" ? "Healed" : w.state === "repairing" ? "Being repaired" : "Open"
              return (
                <li key={w.key} className="jf-wound" data-wound={w.state}>
                  <div className="jf-wound-head">
                    <span className="jf-wound-num gk-mono">#{w.n}</span>
                    <Tag
                      tone={wTone}
                      pulse={w.state === "repairing"}
                      shape={w.state === "healed" ? "check" : w.state === "repairing" ? "bolt" : "repair"}
                    >
                      {wLabel}
                    </Tag>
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
                  <div className="jf-wound-text">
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
                <span className="gk-tab-count" data-tone="done">{healedMust.length}</span>
              </span>
              <Glyph name="down" size={14} className="gk-done-chev" />
            </button>
          )}
        </div>
      )}

      {/* Rounds as a short interactive history */}
      {rounds.length > 0 && (
        <div className="jf-rounds-section" aria-label="Judge rounds">
          <div className="jf-sub-head">
            <span>Rounds</span>
            <span className="gk-num">{rounds.length} {rounds.length === 1 ? "round" : "rounds"}</span>
          </div>

          <div className="jf-rounds-row" role="group" aria-label="Judge round history">
            {rounds.map((r, idx) => {
              const isSelected = activeRound?.key === r.key
              const label = r.verdict === "passed" ? "Passed" : r.verdict === "back" ? "Sent back" : "In trial"
              const tip = r.why ? r.why.slice(0, 180) : `Judge round ${r.n}: ${label}`
              return (
                <Tip key={r.key} text={tip} title={`Round ${r.n} — ${label}`}>
                  <button
                    ref={el => {
                      if (el) roundRefs.current.set(r.key, el)
                      else roundRefs.current.delete(r.key)
                    }}
                    type="button"
                    className="jf-round-pill"
                    data-verdict={r.verdict}
                    aria-expanded={isSelected}
                    aria-controls={isSelected ? roundPanelId : undefined}
                    onClick={e => {
                      const next = isSelected ? null : r.key
                      feel(next ? "open" : "close", { el: e.currentTarget })
                      setSelectedRoundKey(next)
                    }}
                    onKeyDown={e => {
                      if (e.key === "ArrowRight") {
                        e.preventDefault()
                        moveRound(idx, 1)
                      } else if (e.key === "ArrowLeft") {
                        e.preventDefault()
                        moveRound(idx, -1)
                      } else if (e.key === "Escape" && isSelected) {
                        e.preventDefault()
                        e.stopPropagation()
                        setSelectedRoundKey(null)
                      }
                    }}
                  >
                    <Glyph
                      name={r.verdict === "passed" ? "check" : r.verdict === "back" ? "repair" : "now"}
                      size={12}
                    />
                    <span className="gk-num">R{r.n}</span>
                    <span>{label}</span>
                  </button>
                </Tip>
              )
            })}
          </div>

          {activeRound && (
            <div
              id={roundPanelId}
              className="jf-round-detail"
              data-verdict={activeRound.verdict}
              role="region"
              aria-label={`Judge round ${activeRound.n} details`}
            >
              <header className="jf-round-detail-head">
                <div className="jf-round-detail-title">
                  <b>
                    Round {activeRound.n} —{" "}
                    {activeRound.verdict === "passed"
                      ? "Passed"
                      : activeRound.verdict === "back"
                        ? "Sent back"
                        : "In trial"}
                  </b>
                  {!guest && (
                    <span className="jf-round-detail-meta">
                      {activeRound.server && <span>on {activeRound.server}</span>}
                      {activeRound.model && <code className="gk-mono">{formatModel(activeRound.model)}</code>}
                      {activeRound.run && <RunElapsed run={activeRound.run} now={now} />}
                      {activeRound.run && safeLink(activeRound.run.link) && (
                        <a
                          className="jf-thread-link"
                          href={safeLink(activeRound.run.link)}
                          target="_blank"
                          rel="noreferrer"
                        >
                          Thread
                        </a>
                      )}
                    </span>
                  )}
                </div>
                <Button
                  kind="quiet"
                  size="sm"
                  icon={<Glyph name="close" size={14} />}
                  aria-label="Close round details"
                  onClick={() => setSelectedRoundKey(null)}
                >
                  Close
                </Button>
              </header>
              {activeRound.why && (
                <div className="jf-round-why">
                  <Markdown text={activeRound.why} />
                </div>
              )}
              {activeRound.verdict === "passed" && activeRound.evidence?.length ? (
                <div className="jf-proof-list">
                  {activeRound.evidence.map((ev, i) => (
                    <ProofEntry key={i} text={ev} />
                  ))}
                </div>
              ) : activeRound.verdict === "passed" ? (
                <p className="jf-dim">Passed the Judge cleanly.</p>
              ) : null}
            </div>
          )}
        </div>
      )}

      {/* Proof in place: real command output + proof pictures */}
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
              <Glyph name="check" size={14} />
              <span>Proof{hasPassedRound ? " from the Judge" : ""}</span>
              <span className="gk-tab-count" data-tone={passed ? "done" : "calm"}>
                {evidenceList.length + judgeShots.length}
              </span>
            </span>
            <Glyph name="down" size={14} className="gk-done-chev" />
          </button>

          {proofOpen && (
            <div className="jf-proof-body">
              {evidenceList.length > 0 && (
                <div className="jf-proof-list">
                  {evidenceList.map((ev, i) => (
                    <ProofEntry key={i} text={ev} />
                  ))}
                </div>
              )}
              {judgeShots.length > 0 && <ProofShots shots={judgeShots} />}
            </div>
          )}
        </div>
      )}

      {/* Small things left ("later" findings) with "Make a quest of it" */}
      {!guest && laterWounds.length > 0 && (
        <div
          className="jf-later"
          data-target="later"
          data-flash={flashed === "later" || undefined}
        >
          <div className="jf-sub-head">
            <span>Small things left</span>
            <span className="gk-num">{laterWounds.length}</span>
          </div>
          <ul className="jf-later-list">
            {laterWounds.map(w => (
              <li key={w.key}>
                <Markdown text={w.text} />
              </li>
            ))}
          </ul>
          {canAct && (q.state === "going" || q.state === "delivered") && q.laterQuest === undefined && (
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
