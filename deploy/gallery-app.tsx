/** Standalone gallery app showcasing every part of src/web/game/kit.tsx, forged SVG art, Bridge layout, and real glances (11, 18, 31). */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { createRoot } from "react-dom/client"
import { feel, feelStats, resetFeelStats } from "../src/web/effects/feel.ts"
import { prefs, savePrefs, subscribePrefs } from "../src/web/effects/prefs.ts"
import { audioState, noteUserGesture, playPreviewSound, renderOfflineMoveSound, renderOfflineSound, resetAudioCounters } from "../src/web/effects/sound.ts"
import { engineStatus, sampleMoment, triggerMoment } from "../src/web/effects/stage.ts"
import { MOMENTS, MOVE_FEELS, type MomentName, type MoveFeel, type Strength } from "../src/web/effects/types.ts"
import {
  Bridge,
  Button,
  CountUp,
  Done,
  Empty,
  Glyph,
  GodCard,
  Hud,
  KeysHelp,
  Left,
  List,
  Meter,
  Now,
  Plate,
  pushToast,
  QuestCard,
  Ring,
  Sheet,
  SigilFrame,
  Skeleton,
  Stats,
  Tabs,
  Tag,
  Tip,
  TipAnnouncer,
  ToastStack,
  useKeys,
  You,
  type BeingState,
  type QuestGlance,
  type SigilQuestState,
} from "../src/web/game/kit.tsx"
import { ALL_TONES, BASE_NOW, longWordQuest, makeStressQuests, sampleGods, sampleQuests } from "./gallery-data.ts"

declare global {
  interface Window {
    __kitGallery?: {
      prefs: typeof prefs
      savePrefs: typeof savePrefs
      feel: typeof feel
      triggerMoment: typeof triggerMoment
      sampleMoment: typeof sampleMoment
      audioState: typeof audioState
      engineStatus: typeof engineStatus
      feelStats: typeof feelStats
      resetStats: () => void
      renderOfflineSound: typeof renderOfflineSound
      renderOfflineMoveSound: typeof renderOfflineMoveSound
      setTab: (id: string) => void
      setTheme: (t: "dark" | "light") => void
      setRealN: (n: number) => void
      realLoaded: () => boolean
    }
  }
}

const SECTION_TABS = [
  { id: "hud", label: "HUD & Bridge", tone: "you" as const, count: 2 },
  { id: "real", label: "Real 11·18·31", tone: "run" as const, count: 3 },
  { id: "primitives", label: "Art & Parts", tone: "calm" as const },
  { id: "cards", label: "Cards", tone: "calm" as const, count: 6 },
  { id: "feel", label: "Feel & Moments", tone: "run" as const },
  { id: "edge", label: "Edge & States", tone: "wait" as const },
  { id: "stress", label: "60 Cards", tone: "calm" as const, count: 60 },
] as const

const STRENGTHS: readonly Strength[] = ["none", "calm", "strong", "wild"]
const QUEST_STATES: readonly SigilQuestState[] = ["planned", "building", "judge", "live"]
const BEING_STATES: readonly BeingState[] = ["resting", "working", "fighting", "won"]

function initialParam(name: string, fallback: string): string {
  try {
    return new URLSearchParams(window.location.search).get(name) || fallback
  } catch {
    return fallback
  }
}

function GalleryApp() {
  const [tab, setTab] = useState<string>(() => initialParam("tab", "hud"))
  const [realN, setRealN] = useState<number>(() => Number(initialParam("q", "11")) || 11)
  const [realData, setRealData] = useState<{ glances: QuestGlance[]; now: number; source: string } | null>(null)
  const [theme, setTheme] = useState<"dark" | "light">(() => {
    const q = initialParam("theme", "")
    if (q === "light" || q === "dark") return q
    return matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark"
  })
  const effectPrefs = useSyncExternalStore(subscribePrefs, prefs, prefs)
  const [sheetOpen, setSheetOpen] = useState(false)
  const [sheetQuest, setSheetQuest] = useState<QuestGlance>(sampleQuests[0]!)
  const [selectedKey, setSelectedKey] = useState<string>(sampleQuests[0]!.id)
  const [dangerCount, setDangerCount] = useState(0)
  const [counterVal, setCounterVal] = useState(14)
  const [sheetNote, setSheetNote] = useState("")
  const sampleCardRef = useRef<HTMLDivElement | null>(null)
  const realLoadedRef = useRef(false)
  const stressQuests = useMemo(() => makeStressQuests(60), [])

  useEffect(() => {
    fetch("/real-glances.json")
      .then(r => (r.ok ? r.json() : null))
      .then((d: { glances: QuestGlance[]; now: number; source: string } | null) => {
        if (d?.glances?.length) {
          realLoadedRef.current = true
          setRealData(d)
        }
      })
      .catch(() => {})
  }, [])

  const openQuestSheet = useCallback((q: QuestGlance) => {
    setSheetQuest(q)
    setSheetOpen(true)
  }, [])

  const onStressMove = useCallback((m: { say: string }, qq: QuestGlance) => {
    pushToast(`${qq.title}: ${m.say}`, { tone: "you" })
  }, [])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
  }, [theme])

  useEffect(() => {
    window.__kitGallery = {
      prefs,
      savePrefs,
      feel,
      triggerMoment,
      sampleMoment,
      audioState,
      engineStatus,
      feelStats,
      resetStats: () => {
        resetAudioCounters()
        resetFeelStats()
      },
      renderOfflineSound,
      renderOfflineMoveSound,
      setTab,
      setTheme,
      setRealN,
      realLoaded: () => realLoadedRef.current,
    }
  }, [])

  useKeys([
    { key: "1", label: "Jump to HUD & Bridge", group: "Gallery", run: () => setTab("hud") },
    { key: "2", label: "Jump to Real Quests 11·18·31", group: "Gallery", run: () => setTab("real") },
    { key: "3", label: "Jump to Art & Parts", group: "Gallery", run: () => setTab("primitives") },
    { key: "4", label: "Jump to Cards", group: "Gallery", run: () => setTab("cards") },
    { key: "5", label: "Jump to Feel & Moments", group: "Gallery", run: () => setTab("feel") },
    { key: "6", label: "Jump to Edge & States", group: "Gallery", run: () => setTab("edge") },
    { key: "7", label: "Jump to 60-Card Stress", group: "Gallery", run: () => setTab("stress") },
    { key: "t", label: "Toggle Dark / Light theme", group: "Gallery", run: () => setTheme(t => (t === "dark" ? "light" : "dark")) },
    { key: "s", label: "Open inspect Sheet", group: "Gallery", run: () => setSheetOpen(true) },
  ])

  const featured = sampleQuests[0]!
  const activeReal = realData?.glances.find(g => g.n === realN) ?? realData?.glances[0]

  return (
    <div className="gal-shell">
      <header className="gal-bar">
        <div className="gal-brand">
          <SigilFrame kind="citadel" citadelStage={4} citadelHealth="whole" tone="run" size={28} active />
          <div>
            <div className="gal-brand-title">Ichor Game Kit</div>
          </div>
        </div>
        <div className="gal-controls">
          <Button
            kind="quiet"
            size="sm"
            shortcut="t"
            onClick={() => setTheme(t => (t === "dark" ? "light" : "dark"))}
          >
            {theme === "dark" ? "Light" : "Dark"}
          </Button>
          <Button
            kind={effectPrefs.sound ? "main" : "quiet"}
            size="sm"
            aria-pressed={effectPrefs.sound}
            onClick={() => {
              noteUserGesture()
              const next = !effectPrefs.sound
              savePrefs({ sound: next })
              if (next) playPreviewSound("taken")
            }}
          >
            {effectPrefs.sound ? "Sound on" : "Sound off"}
          </Button>
          <Button
            kind="quiet"
            size="sm"
            shortcut="?"
            onClick={() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "?" }))}
          >
            Keys
          </Button>
        </div>
      </header>

      <Tabs
        items={SECTION_TABS}
        value={tab}
        onChange={setTab}
        label="Gallery sections"
      />

      {/* SECTION 1: COMPACT PHONE HUD + 3-COLUMN DESKTOP BRIDGE */}
      {tab === "hud" && (
        <main className="gal-sec">
          <Bridge
            lead={
              <>
                <Hud
                  title={featured.title}
                  n={featured.n}
                  gets={featured.gets}
                  state={featured.state}
                  tone="run"
                  eta={featured.eta}
                  progress={featured.progress}
                  parts={{ done: 3, active: 1, repair: 1, total: 7 }}
                  working
                  back={{ label: "Atlas", onClick: () => pushToast("Returned to Atlas", { tone: "calm" }) }}
                  extra={
                    <Button kind="quiet" size="sm" shortcut="s" onClick={() => openQuestSheet(featured)}>
                      Inspect
                    </Button>
                  }
                />
                <You
                  text={featured.you?.text}
                  moves={featured.you?.moves}
                  onMove={m => pushToast(`Sent: ${m.say}`, { tone: m.asksFirst ? "bad" : "you" })}
                />
              </>
            }
            work={
              <>
                <Now
                  items={featured.now}
                  now={BASE_NOW}
                  onSelect={d => pushToast(`${d.who}: ${d.does}`, { tone: "run" })}
                />
                <Left
                  items={featured.left}
                  eta={featured.eta}
                  why={featured.why}
                  onItem={l => pushToast(`Step: ${l.text}`, { tone: l.state === "repair" ? "bad" : "calm" })}
                />
              </>
            }
            rail={
              <>
                <Stats
                  items={featured.stats}
                  onSelect={s => pushToast(`${s.name}: ${s.value} — ${s.tip}`, { tone: s.tone ?? "calm" })}
                />
                <Done
                  items={featured.done}
                  onItem={l => pushToast(l.proof ?? l.text, { tone: "done" })}
                />
              </>
            }
          />

          <div className="gal-sec-head" style={{ marginTop: 8 }}>
            <h2>God Cards</h2>
            <small>Citadel whole / cracked · gold You queue · engraved counts</small>
          </div>
          <div className="gal-grid-2">
            {sampleGods.map((g, i) => (
              <GodCard
                key={g.id}
                god={g}
                sigil={i === 0 ? 1 : 9}
                onOpen={god => pushToast(`Opened ${god.name}`, { tone: god.tone })}
                onOpenQuest={openQuestSheet}
                onMove={(m, q) => pushToast(`${q.title}: ${m.say}`, { tone: "you" })}
                onStat={s => pushToast(`${s.name}: ${s.tip}`)}
              />
            ))}
          </div>
        </main>
      )}

      {/* SECTION 2: REAL GLANCES OF QUESTS 11, 18, AND 31 FROM glance.ts */}
      {tab === "real" && (
        <main className="gal-sec" data-testid="real-glances">
          <div className="gal-sec-head">
            <h2>Real Quests from glance.ts (11 · 18 · 31)</h2>
            <small>{realData ? `Source: ${realData.source}` : "Loading real glances…"}</small>
          </div>

          {realData && (
            <>
              <div className="gal-row" role="group" aria-label="Pick real quest">
                {realData.glances.map(g => (
                  <Button
                    key={g.id}
                    kind={activeReal?.n === g.n ? "main" : "quiet"}
                    size="sm"
                    onClick={() => setRealN(g.n)}
                  >
                    #{g.n} · {g.state}
                  </Button>
                ))}
              </div>

              {activeReal && (
                <QuestCard
                  quest={activeReal}
                  size="large"
                  now={realData.now}
                  onMove={(m, qq) => pushToast(`#${qq.n}: ${m.say}`, { tone: "you" })}
                  onStat={s => pushToast(`${s.name}: ${s.tip}`)}
                  onItem={l => pushToast(l.proof ?? l.text)}
                  onDoing={d => pushToast(`${d.who}: ${d.does}`, { tone: "run" })}
                />
              )}

              <div className="gal-sec-head" style={{ marginTop: 8 }}>
                <h2>All Three in a List (Line Size)</h2>
                <small>Forged quest sigil in front · 2-line title · #n behind · single-number ETA</small>
              </div>
              <div style={{ display: "grid", gap: 6 }}>
                {realData.glances.map(g => (
                  <QuestCard
                    key={g.id}
                    quest={g}
                    size="line"
                    selected={activeReal?.n === g.n}
                    onOpen={q => setRealN(q.n)}
                    onMove={(m, qq) => pushToast(`#${qq.n}: ${m.say}`, { tone: "you" })}
                  />
                ))}
              </div>
            </>
          )}
        </main>
      )}

      {/* SECTION 3: FORGED SVG ART & PRIMITIVES */}
      {tab === "primitives" && (
        <main className="gal-sec">
          <div className="gal-sec-head">
            <h2>Forged Art: Quest Sigils, Beings, Citadel, Judge, Relics &amp; Glyphs</h2>
            <small>Pure SVG functions rendered through SigilFrame &amp; Glyph — zero corner red bobbles</small>
          </div>
          <div className="gal-grid-2">
            <Plate tone="calm" cut="md">
              <div style={{ display: "grid", gap: 10 }}>
                <strong style={{ fontSize: 13 }}>Quest Sigil States (planned · building · judge · live)</strong>
                <div className="gal-row">
                  {QUEST_STATES.map(st => (
                    <div key={st} style={{ display: "grid", justifyItems: "center", gap: 4 }}>
                      <SigilFrame kind="quest" size={52} tone={st === "live" ? "done" : st === "planned" ? "calm" : "run"} quest={{ subject: "map", act: "forge", ground: "shield", sigilState: st }} />
                      <span style={{ fontSize: 11, color: "var(--dim)" }}>{st}</span>
                    </div>
                  ))}
                  {QUEST_STATES.map(st => (
                    <SigilFrame key={`s-${st}`} kind="quest" size={28} tone={st === "live" ? "done" : "run"} quest={{ subject: "voice", act: "surge", ground: "hex", sigilState: st }} />
                  ))}
                </div>

                <strong style={{ fontSize: 13 }}>Leader Beings (resting · working · fighting · won)</strong>
                <div className="gal-row">
                  {BEING_STATES.map((st, idx) => (
                    <div key={st} style={{ display: "grid", justifyItems: "center", gap: 4 }}>
                      <SigilFrame kind="leader" being={["sable", "kestrel", "vesper", "corvus"][idx]} level={[1, 5, 10, 20][idx]} beingState={st} size={52} />
                      <span style={{ fontSize: 11, color: "var(--dim)" }}>{st}</span>
                    </div>
                  ))}
                </div>
              </div>
            </Plate>

            <Plate tone="calm" cut="md">
              <div style={{ display: "grid", gap: 10 }}>
                <strong style={{ fontSize: 13 }}>World Assets: Citadel · Judge · Relics</strong>
                <div className="gal-row">
                  <SigilFrame kind="citadel" citadelStage={1} citadelHealth="whole" size={48} label="Outpost" />
                  <SigilFrame kind="citadel" citadelStage={4} citadelHealth="cracked" tone="bad" size={48} label="Cracked Bastion" />
                  <SigilFrame kind="citadel" citadelStage={8} citadelHealth="whole" tone="done" size={48} label="Sovereign Citadel" />
                  <SigilFrame kind="judge-emblem" judgeState="fighting" size={48} label="Judge fighting" />
                  <SigilFrame kind="relic" relic="sovereign" size={48} label="Sovereign relic" />
                </div>

                <strong style={{ fontSize: 13 }}>Forged Glyphs (icons.ts)</strong>
                <div className="gal-row">
                  {(["back", "plus", "close", "down", "send", "quests", "map", "heroes", "trophy", "search", "voice", "server", "settings"] as const).map(n => (
                    <span key={n} title={n} style={{ display: "inline-grid", placeItems: "center", width: 32, height: 32, border: "1px solid var(--seam)", borderRadius: 2 }}>
                      <Glyph name={n} size={18} />
                    </span>
                  ))}
                </div>
              </div>
            </Plate>
          </div>

          <div className="gal-sec-head">
            <h2>Plates (All 6 Tones, Cut Corners — Live is Lit Red)</h2>
            <small>run · you · wait · done (lit red) · bad · calm</small>
          </div>
          <div className="gal-grid-3">
            {ALL_TONES.map(tone => (
              <Plate key={tone} tone={tone} cut="md" interactive onClick={() => pushToast(`Plate tone: ${tone}`, { tone })}>
                <div className="gal-row" style={{ justifyContent: "space-between", marginBottom: 6 }}>
                  <strong style={{ textTransform: "capitalize" }}>{tone === "done" ? "Done / Live" : tone}</strong>
                  <Tag tone={tone} pulse={tone === "run"} shape={tone === "done" ? "none" : tone === "bad" ? "repair" : "dot"}>
                    {tone === "done" ? "Live" : tone}
                  </Tag>
                </div>
                <p style={{ fontSize: 13, color: "var(--dim)" }}>
                  Cut-corner forged plate with engraved corner ticks and semantic border.
                </p>
              </Plate>
            ))}
          </div>

          <div className="gal-sec-head">
            <h2>Buttons (Forged Weight &amp; Two-Tap Danger)</h2>
            <small>Pressed buttons physically give way; danger fires only on second tap</small>
          </div>
          <div className="gal-row">
            <Button kind="main" shortcut="g" tip="Primary arterial crimson move." onClick={() => pushToast("Main pressed", { tone: "run" })}>
              Start build
            </Button>
            <Button kind="you" tip="Gold is reserved strictly for actions waiting on you." onClick={() => pushToast("You acted", { tone: "you" })}>
              Approve plan
            </Button>
            <Button kind="quiet" tip="Secondary engraved control." onClick={() => pushToast("Quiet pressed")}>
              View details
            </Button>
            <Button
              kind="danger"
              confirmLabel="Tap again to stop"
              tip="Asks first via a second tap before firing."
              data-testid="danger-btn"
              onClick={() => {
                setDangerCount(c => c + 1)
                pushToast("Stopped quest after second tap", { tone: "bad" })
              }}
            >
              Stop quest
            </Button>
            <Button kind="main" loading>Deploying</Button>
            <Button kind="quiet" disabled>Disabled</Button>
            <span className="gk-num" data-testid="danger-count" style={{ fontSize: 12.5, color: "var(--dim)" }}>
              Confirmed: {dangerCount}
            </span>
          </div>

          <div className="gal-sec-head">
            <h2>Meters, Standalone Rings, Tooltips &amp; CountUp</h2>
            <small>Standalone Ring is never doubled beside a bar in Hud</small>
          </div>
          <div className="gal-grid-2">
            <div style={{ display: "grid", gap: 12 }}>
              <Meter value={0.62} parts={{ done: 3, active: 1, repair: 1, total: 7 }} tone="run" showPercent label="Segmented real parts" />
              <Meter value={1} parts={{ done: 5, total: 5 }} tone="done" showPercent label="All live (lit red)" />
              <Meter value={0.35} tone="you" showPercent label="Waiting on your choice" />
            </div>
            <div style={{ display: "grid", gap: 12 }}>
              <div className="gal-row">
                <Ring value={0.62} parts={{ done: 5, total: 8 }} tone="run" sublabel="parts" />
                <Ring value={1} tone="done" sublabel="live" />
                <Ring value={0.33} tone="you" sublabel="you" />
                <Ring value={0.2} tone="bad" sublabel="wound" />
              </div>
              <div className="gal-row">
                <Tip title="Developer metric" text="Hover, focus with Tab, or tap on a phone to read this tooltip. It clamps inside the viewport so it is never cut off.">
                  <Button kind="quiet" size="sm" data-testid="tip-trigger">Inspect tooltip</Button>
                </Tip>
                <Tip text="Standalone 44px info button tooltip for narrow rows." />
                <Button kind="quiet" size="sm" data-testid="sheet-trigger" onClick={() => setSheetOpen(true)}>
                  Open Sheet
                </Button>
                <Button kind="quiet" size="sm" onClick={() => pushToast("Vein filled — 3 of 5 parts live.", { tone: "run", action: { label: "Inspect", onClick: () => setSheetOpen(true) } })}>
                  Show Toast
                </Button>
                <span style={{ fontSize: 13, color: "var(--dim)" }}>CountUp:</span>
                <strong style={{ fontSize: 18 }} data-testid="countup-val">
                  <CountUp value={counterVal} sound />
                </strong>
                <Button kind="quiet" size="sm" data-testid="countup-inc" onClick={() => setCounterVal(v => v + 7)}>
                  +7
                </Button>
              </div>
            </div>
          </div>

          <div className="gal-sec-head">
            <h2>Keyboard List (ArrowUp / ArrowDown / j / k / Enter)</h2>
            <small>Quest sigil in front, 2-line title, #n behind</small>
          </div>
          <List
            items={sampleQuests}
            keyOf={q => q.id}
            selectedKey={selectedKey}
            label="Sample quests list"
            onSelect={q => {
              setSelectedKey(q.id)
              openQuestSheet(q)
            }}
            renderItem={(q, { selected }) => (
              <QuestCard quest={q} size="line" selected={selected} onMove={(m, qq) => pushToast(`${qq.title}: ${m.say}`, { tone: "you" })} />
            )}
          />
        </main>
      )}

      {/* SECTION 4: QUEST CARDS IN ALL 3 SIZES */}
      {tab === "cards" && (
        <main className="gal-sec">
          <div className="gal-sec-head">
            <h2>QuestCard — Line Size (All 6 Tones)</h2>
            <small>Quest sigil in front · 2-line title · #n behind · single-number ETA</small>
          </div>
          <div style={{ display: "grid", gap: 6 }}>
            {sampleQuests.map(q => (
              <QuestCard
                key={q.id}
                quest={q}
                size="line"
                onOpen={openQuestSheet}
                onMove={(m, qq) => pushToast(`${qq.title}: ${m.say}`, { tone: "you" })}
              />
            ))}
          </div>

          <div className="gal-sec-head">
            <h2>QuestCard — Card Size (All 6 Tones)</h2>
            <small>Pickable forged tactical cards</small>
          </div>
          <div className="gal-grid-2">
            {sampleQuests.map(q => (
              <QuestCard
                key={q.id}
                quest={q}
                size="card"
                onOpen={openQuestSheet}
                onMove={(m, qq) => pushToast(`${qq.title}: ${m.say}`, { tone: "you" })}
                onStat={s => pushToast(`${s.name}: ${s.tip}`)}
              />
            ))}
          </div>

          <div className="gal-sec-head">
            <h2>QuestCard — Large Size (Bridge Layout)</h2>
            <small>3-column Bridge at 1440px, 5-second glance stack on phone</small>
          </div>
          <QuestCard
            quest={sampleQuests[0]!}
            size="large"
            now={BASE_NOW}
            onMove={(m, qq) => pushToast(`${qq.title}: ${m.say}`, { tone: "you" })}
            onStat={s => pushToast(`${s.name}: ${s.tip}`)}
            onItem={l => pushToast(l.text)}
            onDoing={d => pushToast(`${d.who}: ${d.does}`)}
          />
        </main>
      )}

      {/* SECTION 5: FEEL & MOMENTS PLAYGROUND */}
      {tab === "feel" && (
        <main className="gal-sec">
          <div className="gal-sec-head">
            <h2>Effects Strength &amp; Sound Controls</h2>
            <small>None · Calm · Strong · Wild + reduced motion + 10-at-once coalescing</small>
          </div>
          <div className="gal-row" style={{ justifyContent: "space-between" }}>
            <div className="gal-row" role="group" aria-label="Effect strength">
              {STRENGTHS.map(st => (
                <Button
                  key={st}
                  kind={effectPrefs.strength === st ? "main" : "quiet"}
                  size="sm"
                  aria-pressed={effectPrefs.strength === st}
                  onClick={() => savePrefs({ strength: st })}
                >
                  {st[0]!.toUpperCase() + st.slice(1)}
                </Button>
              ))}
            </div>
            <Button
              kind="quiet"
              size="sm"
              data-testid="coalesce-burst"
              onClick={() => {
                for (let i = 0; i < 10; i++) feel("tick")
                pushToast("Fired 10 ticks at once — coalesced to 1 sound", { tone: "run" })
              }}
            >
              Fire 10 ticks at once
            </Button>
          </div>

          <div className="gal-sec-head">
            <h2>Small Move Answers</h2>
            <small>Short dark forged sound + phone vibration + physical give-way</small>
          </div>
          <div className="gal-row">
            {MOVE_FEELS.map((k: MoveFeel) => (
              <Button key={k} kind="quiet" size="sm" feelKind={false} onClick={e => feel(k, { el: e.currentTarget })}>
                {k}
              </Button>
            ))}
          </div>

          <div className="gal-sec-head">
            <h2>Game Moments (Wound, Healed, Vein, Live, Level, Streak)</h2>
            <small>Tap any moment to fire on the forged stage below</small>
          </div>
          <div ref={sampleCardRef} className="gal-moment-stage">
            <QuestCard quest={sampleQuests[0]!} size="card" />
          </div>
          <div className="gal-row">
            {MOMENTS.map(m => (
              <Button
                key={m.name}
                kind={["wound", "healed", "vein", "live", "level", "streak"].includes(m.name) ? "main" : "quiet"}
                size="sm"
                feelKind={false}
                onClick={() => {
                  noteUserGesture()
                  sampleMoment(m.name as MomentName, sampleCardRef.current)
                }}
              >
                {m.label}
              </Button>
            ))}
          </div>
        </main>
      )}

      {/* SECTION 6: EDGE CASES */}
      {tab === "edge" && (
        <main className="gal-sec">
          <div className="gal-sec-head">
            <h2>Long Unbreakable Words</h2>
            <small>Wraps cleanly at 360px with zero sideways scroll</small>
          </div>
          <QuestCard quest={longWordQuest} size="large" now={BASE_NOW} />
          <QuestCard quest={longWordQuest} size="card" />
          <QuestCard quest={longWordQuest} size="line" />

          <div className="gal-sec-head">
            <h2>Empty (with World Scene Art) &amp; Skeleton States</h2>
            <small>Flat on the ground, zero boxes</small>
          </div>
          <div className="gal-grid-2">
            <Empty
              title="No quests waiting on you"
              scene="quests"
              text="Everything assigned to Lantern is running on its own. Tell Lantern what you want next whenever you are ready."
              action={<Button kind="main" onClick={() => pushToast("Ready for a new wish", { tone: "run" })}>New quest</Button>}
            />
            <div style={{ display: "grid", gap: 10 }}>
              <Skeleton kind="card" lines={3} />
              <Skeleton kind="stat" lines={4} />
            </div>
          </div>
        </main>
      )}

      {/* SECTION 7: 60 CARDS STRESS */}
      {tab === "stress" && (
        <main className="gal-sec">
          <div className="gal-sec-head">
            <h2>60 Quest Cards</h2>
            <small>Measured at 4x CPU throttle for &gt;= 55 fps scrolling &amp; rendering</small>
          </div>
          <div className="gal-stress-grid" data-testid="stress-60">
            {stressQuests.map(q => (
              <QuestCard
                key={q.id}
                quest={q}
                size="card"
                onOpen={openQuestSheet}
                onMove={onStressMove}
              />
            ))}
          </div>
        </main>
      )}

      <Sheet
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        title={`#${sheetQuest.n} ${sheetQuest.title}`}
        subtitle={sheetQuest.gets}
        tone={sheetQuest.you ? "you" : sheetQuest.tone}
        footer={
          <>
            <Button kind="quiet" onClick={() => setSheetOpen(false)}>Close</Button>
            <Button
              kind="main"
              onClick={() => {
                pushToast(sheetNote ? `Note sent: ${sheetNote}` : `Opened #${sheetQuest.n}`, { tone: "run" })
                setSheetNote("")
                setSheetOpen(false)
              }}
            >
              Send note
            </Button>
          </>
        }
      >
        <You
          text={sheetQuest.you?.text}
          moves={sheetQuest.you?.moves}
          onMove={m => pushToast(`${sheetQuest.title}: ${m.say}`, { tone: "you" })}
        />
        <Now items={sheetQuest.now} now={BASE_NOW} />
        <Left items={sheetQuest.left} eta={sheetQuest.eta} why={sheetQuest.why} />
        <label style={{ display: "grid", gap: 5, fontSize: 13, color: "var(--dim)" }}>
          <span>Quick note (16px input prevents iPhone zoom)</span>
          <input
            className="gal-input"
            type="text"
            value={sheetNote}
            placeholder="Tell the leader anything..."
            onChange={e => setSheetNote(e.target.value)}
          />
        </label>
      </Sheet>

      <ToastStack />
      <TipAnnouncer />
      <KeysHelp />
    </div>
  )
}

createRoot(document.getElementById("app")!).render(<GalleryApp />)
