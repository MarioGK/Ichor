/** Every effect that was made: played by a tap, with where it is met and how often one really met it today. */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import type { Quest } from "../../types.ts"
import { feel, MOMENTS, MOVE_FEELS, noteUserGesture, type MomentName, type MoveFeel } from "../effects.tsx"
import { buildPlayAllSequence, IMPACT_FACTS, MOMENT_FACTS, MOTION_FACTS, MOVE_FACTS, type MotionFact } from "../effects/catalogue.ts"
import { sampleImpact } from "../effects/impact-sample.ts"
import { firstDay, met, subscribeMet, type Met, type Missed } from "../effects/met.ts"
import { prefs, reducedMotion, subscribePrefs } from "../effects/prefs.ts"
import { sampleMoment, stopSample, subscribeSampleInterrupt } from "../effects/stage.ts"
import { useQuests } from "../live.ts"
import { go, Icon } from "../ui.tsx"
import { BeingArt, SvgArt } from "./art.tsx"
import { device, Loudness, MotionNotice, SoundSwitch, StrengthChoice, usePrefs } from "./effects-controls.tsx"
import { ImpactPreview, type ImpactPreviewPhase } from "./impact-preview.tsx"
import { Button, CountUp } from "./kit.tsx"
import { levelMark, tierOfLevel } from "./sigil/levels.ts"
import { relic } from "./sigil/relics.ts"
import { angel } from "./sigil/world.ts"
import { LEVEL_TIERS } from "./sigil/levels.ts"
import { RELIC_SHOWCASE } from "./sigil/relics.ts"
import { injectStyleOnce } from "../style-once.ts"
import chatCss from "./chat.css" with { type: "text" }
import effectsPageCss from "./effects-page.css" with { type: "text" }

// Thinking uses the actual chat dots even when Effects opens before the first chat.
injectStyleOnce("chat", chatCss)
injectStyleOnce("effects-page", effectsPageCss)

const WHY: Record<Missed, string> = {
  hidden: "Ichor was not in front",
  away: "you were on another page",
  newer: "something newer took its place",
  left: "you changed the page",
  off: "effects are off",
}

/** How often each thing really happened today, from what the quests wrote down. */
export function happenedToday(quests: readonly Pick<Quest, "events">[], now = Date.now()): Record<string, number> {
  const from = new Date(now).setHours(0, 0, 0, 0), n: Record<string, number> = {}
  for (const q of quests) for (const e of q.events ?? []) if (e.at >= from && e.at <= now) n[e.what] = (n[e.what] ?? 0) + 1
  return n
}

/** Why most of what was missed was missed. What happened while Ichor was closed is known only from the quests. */
function reason(row: Met["moments"][MomentName], happened: number | undefined, where: string): string {
  if (!where) return "No page plays it yet"
  const seen = row?.seen ?? 0
  const missed = (Object.keys(WHY) as Missed[]).map(k => [k, row?.[k] ?? 0] as const).filter(x => x[1] > 0).sort((a, b) => b[1] - a[1])
  const noted = missed.reduce((a, x) => a + x[1], 0)
  if (happened !== undefined && happened - seen > noted * 2) return firstDay ? "Ichor was closed, or did not count yet" : "Missed: Ichor was closed"
  return missed[0] ? `Missed: ${WHY[missed[0][0]]}` : ""
}

const Play = () => <Icon name="play" size={18} className="fx-play" />

/** The real piece of the page, small. It moves only while it is being played. */
function Look({ look, on, turn }: { look: string; on: boolean; turn: number }) {
  const pieces: Record<string, ReactNode> = {
    pulse: <span className="gk-live-pulse" />,
    dots: <span className="gchat-working-dots"><i /><i /><i /></span>,
    part: <span className="gk-meter-segs"><i className="gk-meter-seg" data-s="done" /><i className="gk-meter-seg" data-s="active" /><i className="gk-meter-seg" /></span>,
    spin: <span className="gk-btn-spin" />,
    upload: <span className="chip-bar" data-indeterminate="true"><i /></span>,
    sweep: <span className="fx-sweep"><i className="gt-loader-bar" /></span>,
    flash: <span className="fx-tile">{on && <i className="gb-row-flash" />}</span>,
    ignite: <span className="fx-tile fx-ignite" data-on={on || undefined} />,
    jump: <span className="fx-tile fx-jump" data-on={on || undefined} />,
    sheet: <span className="fx-tile fx-sheet" data-on={on || undefined} />,
    count: <CountUp value={turn % 2 ? 128 : 60} />,
  }
  return <span className="fx-look" data-on={on || undefined} aria-hidden="true" key={look === "count" ? look : turn}>{pieces[look]}</span>
}

function Row({ picture, name, tells, where, why, right, on, onPlay }: { picture: ReactNode; name: string; tells: string; where?: string; why?: string; right?: ReactNode; on?: boolean; onPlay: (el: HTMLElement) => void }) {
  return <li><button type="button" className="fx-row" data-on={on || undefined} onClick={e => onPlay(e.currentTarget)}>
    {picture}
    <span className="fx-words"><b>{name}</b><span>{tells}</span>{where && <small>{where}</small>}{why && <small className="fx-why">{why}</small>}</span>
    {right && <span className="fx-count">{right}</span>}
  </button></li>
}

function Grown() {
  const row = (title: string, where: string, list: [string, ReactNode][]) => <div className="fx-grow"><h3>{title}</h3><small>{where}</small>
    <ul>{list.map(([name, art]) => <li key={name}>{art}<small>{name}</small></li>)}</ul>
  </div>
  return <>
    {row("Angel", "On the page of a quest", (["waiting", "fighting", "beaten"] as const).map(s => [s === "beaten" ? "Let it through" : s === "fighting" ? "Looks at the work" : "Waits", <SvgArt svg={angel(s)} size={64} />]))}
    {row("Leader", "Board and quests", (["resting", "working", "fighting", "won"] as const).map(s => [s[0]!.toUpperCase() + s.slice(1), <BeingArt being={3} level={12} state={s} theme="dark" size={64} />]))}
    {row("Level", "Leaders", LEVEL_TIERS.map(t => [`Level ${t.min} to ${t.max}`, <SvgArt svg={levelMark(tierOfLevel(t.min).min)} size={56} />]))}
    {row("Trophies", "One for each quest that went live", Object.entries(RELIC_SHOWCASE).map(([name, spec]) => [name[0]!.toUpperCase() + name.slice(1), <SvgArt svg={relic(spec)} size={56} />]))}
  </>
}

export function EffectsPage() {
  const quests = useQuests(), p = usePrefs(), today = useSyncExternalStore(subscribeMet, met)
  const plate = useRef<HTMLDivElement>(null), previewRef = useRef<HTMLDivElement | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const automatic = useRef<number | undefined>(undefined)
  const genRef = useRef(0), onRef = useRef(""), allRef = useRef(false)
  const disposeImpactRef = useRef<(() => void) | undefined>(undefined)
  const pendingImpactRef = useRef<{ index: number; gen: number; then?: () => void } | null>(null)
  const pendingMomentRef = useRef<{ name: MomentName; gen: number; then?: () => void } | null>(null)
  const [on, setOn] = useState(""), [turn, setTurn] = useState(0), [note, setNote] = useState(""), [all, setAll] = useState(false), [grown, setGrown] = useState(false)
  const [selectedImpact, setSelectedImpact] = useState<number | null>(null)
  const [impactPhase, setImpactPhase] = useState<ImpactPreviewPhase>("before")
  const [impactRun, setImpactRun] = useState<{ index: number; gen: number } | null>(null)
  const [momentRun, setMomentRun] = useState<{ name: MomentName; gen: number } | null>(null)
  const happened = useMemo(() => happenedToday(quests), [quests])
  const sequence = useMemo(() => buildPlayAllSequence(), [])
  const seen = MOMENTS.filter(m => today.moments[m.name]?.seen).length
  const plays = Object.values(today.moments).reduce((a, r) => a + r.seen, 0)
  // Two moments can tell the same event, so events are counted by themselves.
  const events = [...new Set(MOMENTS.map(m => MOMENT_FACTS[m.name].event).filter(e => e !== undefined))].reduce((a, e) => a + (happened[e] ?? 0), 0)

  const clearTimers = useCallback(() => {
    clearTimeout(timer.current)
    timer.current = undefined
    if (automatic.current !== undefined) cancelAnimationFrame(automatic.current)
    automatic.current = undefined
  }, [])

  const cleanup = useCallback((nextNote?: string) => {
    genRef.current += 1
    clearTimers()
    pendingImpactRef.current = null
    pendingMomentRef.current = null
    const dispose = disposeImpactRef.current
    disposeImpactRef.current = undefined
    dispose?.()
    stopSample(plate.current)
    onRef.current = ""
    allRef.current = false
    setAll(false)
    setOn("")
    setImpactPhase(prev => prev === "playing" ? "before" : prev)
    if (nextNote !== undefined) setNote(nextNote)
  }, [clearTimers])

  const statusFor = useCallback((name: string, tells: string) => {
    const cur = prefs()
    if (cur.strength === "none") return "Strength is None: only sound plays when it is on."
    if (reducedMotion()) return `${name}: a still picture, because your ${device} asks for less motion.`
    if (!cur.sound) return `${name}: ${tells} (Sound is off.)`
    return `${name}: ${tells}`
  }, [])

  const during = useCallback((key: string, ms: number, myGen: number, then?: () => void) => {
    clearTimers()
    onRef.current = key
    setOn(key)
    timer.current = setTimeout(() => {
      if (genRef.current !== myGen) return
      onRef.current = ""
      setOn("")
      then?.()
    }, ms)
  }, [clearTimers])

  const label = (n: MomentName) => MOMENTS.find(m => m.name === n)!.label

  useEffect(() => {
    const unsubInterrupt = subscribeSampleInterrupt(() => {
      cleanup("Stopped: a real quest update took priority.")
    })
    const unsubPrefs = subscribePrefs(() => {
      if (!onRef.current && !allRef.current && !disposeImpactRef.current) return
      const cur = prefs()
      const msg = cur.strength === "none"
        ? "Stopped: strength is None. Only sound plays when it is on."
        : reducedMotion()
          ? `Stopped: your ${device} asks for less motion.`
          : "Stopped: effect settings changed."
      cleanup(msg)
    })
    const onVisibility = () => {
      if (document.hidden && (onRef.current || allRef.current || disposeImpactRef.current)) {
        cleanup("Stopped: Ichor was hidden.")
      }
    }
    const onBlur = () => {
      if (onRef.current || allRef.current || disposeImpactRef.current) {
        cleanup("Stopped: window lost focus.")
      }
    }
    document.addEventListener("visibilitychange", onVisibility)
    window.addEventListener("blur", onBlur)
    return () => {
      unsubInterrupt()
      unsubPrefs()
      document.removeEventListener("visibilitychange", onVisibility)
      window.removeEventListener("blur", onBlur)
      cleanup()
    }
  }, [cleanup])

  useLayoutEffect(() => {
    const pending = pendingImpactRef.current
    if (!pending || !impactRun || pending.gen !== impactRun.gen || pending.gen !== genRef.current) return
    const root = previewRef.current
    if (!root || root.dataset.previewIndex !== String(pending.index)) return
    pendingImpactRef.current = null
    const myGen = pending.gen
    let finished = false
    const finish = () => {
      if (finished || genRef.current !== myGen) return
      finished = true
      disposeImpactRef.current = undefined
      onRef.current = ""
      setImpactPhase("result")
      setOn("")
      pending.then?.()
    }
    const dispose = sampleImpact(pending.index, root, finish)
    if (finished || genRef.current !== myGen) {
      dispose?.()
      return
    }
    if (typeof dispose === "function") {
      disposeImpactRef.current = dispose
      setImpactPhase("playing")
    } else {
      onRef.current = ""
      allRef.current = false
      setAll(false)
      setOn("")
      setImpactPhase("before")
      setNote(document.hidden
        ? "Cannot play while Ichor is hidden."
        : "Stopped: a real quest update has priority.")
    }
  }, [impactRun, selectedImpact])

  useLayoutEffect(() => {
    const pending = pendingMomentRef.current
    if (!pending || !momentRun || pending.gen !== momentRun.gen || pending.gen !== genRef.current) return
    if (selectedImpact !== null || !plate.current) return
    pendingMomentRef.current = null
    const myGen = pending.gen
    const ms = sampleMoment(pending.name, plate.current)
    if (genRef.current !== myGen) return
    if (ms <= 0) {
      onRef.current = ""
      allRef.current = false
      setAll(false)
      setOn("")
      setNote(document.hidden
        ? "Cannot play while Ichor is hidden."
        : "Stopped: a real quest update has priority.")
      return
    }
    during(pending.name, ms, myGen, pending.then)
  }, [momentRun, selectedImpact, during])

  function playImpact(index: number, then?: () => void) {
    const keepAll = allRef.current && !!then
    cleanup()
    if (keepAll) {
      allRef.current = true
      setAll(true)
    }
    const myGen = genRef.current
    const fact = IMPACT_FACTS[index] ?? IMPACT_FACTS[0]!
    setSelectedImpact(fact.index)
    setImpactPhase("before")
    onRef.current = `impact:${fact.index}`
    setOn(`impact:${fact.index}`)
    setNote(statusFor(`${fact.index} · ${fact.label}`, fact.tells))
    pendingImpactRef.current = { index: fact.index, gen: myGen, then }
    setImpactRun({ index: fact.index, gen: myGen })
  }

  function moment(name: MomentName, then?: () => void) {
    const keepAll = allRef.current && !!then
    cleanup()
    if (keepAll) {
      allRef.current = true
      setAll(true)
    }
    const myGen = genRef.current
    setSelectedImpact(null)
    onRef.current = name
    setOn(name)
    setNote(statusFor(label(name), MOMENT_FACTS[name].tells))
    pendingMomentRef.current = { name, gen: myGen, then }
    setMomentRun({ name, gen: myGen })
  }

  function stop() {
    cleanup()
  }

  function playAll(i = 0) {
    if (i === 0) noteUserGesture()
    const step = sequence[i]
    if (!step || document.hidden) return stop()
    allRef.current = true
    setAll(true)
    if (step.kind === "impact") playImpact(step.index, () => playAll(i + 1))
    else moment(step.name, () => playAll(i + 1))
  }

  function move(kind: MoveFeel, el: HTMLElement) {
    cleanup()
    const myGen = genRef.current
    feel(kind, { el, sample: true })
    const f = MOVE_FACTS[kind], still = p.strength === "none" || reducedMotion()
    setNote(still && !p.sound ? `${f.label}: nothing moves, so only its sound is left. Turn sound on to hear it.` : `${f.label}: ${f.tells}`)
    during(kind, 260, myGen)
  }

  function motion(f: MotionFact) {
    cleanup()
    const myGen = genRef.current
    setTurn(n => n + 1)
    setNote(reducedMotion() ? `${f.label} stands still, because your ${device} asks for less motion.` : `${f.label}: ${f.tells}`)
    during(f.look, f.once ? 2400 : 4000, myGen)
  }

  return <>
    <header className="bar-top"><button className="icon-button back always" aria-label="Back to the settings" title="Back to the settings" onClick={() => go("settings/look")}><Icon name="back" /></button><h1>Effects</h1></header>
    <div className="page"><div className="fx-page">
      <div className="fx-side">
        <MotionNotice onShow={() => { automatic.current = requestAnimationFrame(() => moment("delivered")) }} />
        <div className="fx-stage">
          {selectedImpact !== null ? (
            <ImpactPreview index={selectedImpact} phase={impactPhase} rootRef={previewRef} />
          ) : (
            <div ref={plate} className="sample-plate" aria-hidden="true">
              <div className="sample-plate-head">
                <span className="face"><svg viewBox="0 0 64 64" width="32" height="32" xmlns="http://www.w3.org/2000/svg"><rect width="64" height="64" rx="14" fill="#14161b" /><path d="M32 10L48 32L32 54L16 32Z" fill="#d41328" /><path d="M32 17L42 32L32 47L22 32Z" fill="#ff5565" opacity="0.55" /><path d="M32 10L48 32L32 54L16 32Z" fill="none" stroke="#dde2eb" strokeWidth="2.5" /></svg></span>
                <div className="sample-plate-title"><b>A made-up quest</b><small>Effects play here</small></div>
              </div>
              <div className="sample-plate-way" data-way="">
                <span className="way-start" /><span className="way-line filled" /><span className="way-node done" data-n="1">1</span><span className="way-line filled" /><span className="way-node active" data-n="2">2</span><span className="way-line" /><span className="way-node" data-n="3">3</span><span className="way-line" /><span className="way-goal" data-goal="" />
              </div>
            </div>
          )}
          <p className="fx-note" role="status">{note || "Tap anything below to play it."}</p>
        </div>
        <div className="fx-set">
          <div className="fx-go">
            <Button kind="main" size="lg" onClick={() => all ? stop() : playAll()} feelKind={false}>{all ? "Stop" : "Play all"}</Button>
            <SoundSwitch label="Sound" />
          </div>
          <StrengthChoice /><Loudness />
        </div>
      </div>
      <div className="fx-lists">
        <section><h2>Contextual scenes</h2>
          <p className="dim">Nine quest effects shown on matching miniature cards.</p>
          <ul>{IMPACT_FACTS.map(f => (
            <li key={f.index}>
              <button
                type="button"
                className="fx-row"
                data-impact-sample={f.index}
                aria-pressed={selectedImpact === f.index}
                data-on={on === `impact:${f.index}` || undefined}
                onClick={() => { noteUserGesture(); allRef.current = false; setAll(false); playImpact(f.index) }}
              >
                <span className="fx-idx" aria-hidden="true">{f.index}</span>
                <span className="fx-words"><b>{f.label}</b><span>{f.tells}</span><small>{f.where}</small></span>
                <Play />
              </button>
            </li>
          ))}</ul>
        </section>
        <section><h2>Moments</h2>
          <p className="dim">Today you met {seen} of {MOMENTS.length}, {plays} {plays === 1 ? "time" : "times"} in all. {events} things happened in your quests.</p>
          <ul>{MOMENTS.map(m => {
            const f = MOMENT_FACTS[m.name], n = f.event ? happened[f.event] ?? 0 : undefined, row = today.moments[m.name], s = row?.seen ?? 0
            return <Row key={m.name} picture={<Play />} name={m.label} tells={f.tells} where={f.where} why={reason(row, n, f.where)} on={on === m.name}
              onPlay={() => { noteUserGesture(); allRef.current = false; setAll(false); moment(m.name) }}
              right={!n && !s ? <small>not today</small> : n !== undefined && f.where ? <><b>{s}</b> of {Math.max(n, s)}<small>seen today</small></> : <><b>{s}</b><small>seen today</small></>} />
          })}</ul>
        </section>
        <section><h2>Answers to a tap</h2>
          <ul>{MOVE_FEELS.map(k => <Row key={k} picture={<Play />} name={MOVE_FACTS[k].label} tells={MOVE_FACTS[k].tells} on={on === k} onPlay={el => move(k, k === "count" ? el.querySelector<HTMLElement>(".fx-count b") ?? el : el)} right={<><b>{today.moves[k] ?? 0}</b><small>today</small></>} />)}</ul>
        </section>
        <section><h2>What moves on the pages</h2>
          <ul>{MOTION_FACTS.map(f => <Row key={f.look} picture={<Look look={f.look} on={on === f.look} turn={on === f.look || f.look === "count" ? turn : 0} />} name={f.label} tells={f.tells} where={f.where} on={on === f.look} onPlay={() => motion(f)} />)}</ul>
        </section>
        <details onToggle={e => setGrown(e.currentTarget.open)}><summary><Icon name="down" size={16} />Pictures that change</summary>{grown && <Grown />}</details>
      </div>
    </div></div>
  </>
}
