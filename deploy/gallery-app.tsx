/** Standalone gallery app showcasing every part of src/web/game/kit.tsx in every tone, size, and state. */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { createRoot } from "react-dom/client"
import { feel, feelStats, resetFeelStats } from "../src/web/effects/feel.ts"
import { prefs, savePrefs, subscribePrefs } from "../src/web/effects/prefs.ts"
import { audioState, noteUserGesture, playPreviewSound, renderOfflineMoveSound, renderOfflineSound, resetAudioCounters } from "../src/web/effects/sound.ts"
import { engineStatus, sampleMoment, triggerMoment } from "../src/web/effects/stage.ts"
import { MOMENTS, MOVE_FEELS, type MomentName, type MoveFeel, type Strength } from "../src/web/effects/types.ts"
import {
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
  type QuestGlance,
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
    }
  }
}

const SECTION_TABS = [
  { id: "hud", label: "HUD & Glance", tone: "you" as const, count: 2 },
  { id: "primitives", label: "Primitives", tone: "run" as const },
  { id: "cards", label: "Cards", tone: "calm" as const, count: 6 },
  { id: "feel", label: "Feel & Moments", tone: "run" as const },
  { id: "edge", label: "Edge & States", tone: "wait" as const },
  { id: "stress", label: "60 Cards", tone: "calm" as const, count: 60 },
] as const

const STRENGTHS: readonly Strength[] = ["none", "calm", "strong", "wild"]

function initialParam(name: string, fallback: string): string {
  try {
    return new URLSearchParams(window.location.search).get(name) || fallback
  } catch {
    return fallback
  }
}

function GalleryApp() {
  const [tab, setTab] = useState<string>(() => initialParam("tab", "hud"))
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
  const stressQuests = useMemo(() => makeStressQuests(60), [])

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
    }
  }, [])

  useKeys([
    { key: "1", label: "Jump to HUD & Glance", group: "Gallery", run: () => setTab("hud") },
    { key: "2", label: "Jump to Primitives", group: "Gallery", run: () => setTab("primitives") },
    { key: "3", label: "Jump to Cards", group: "Gallery", run: () => setTab("cards") },
    { key: "4", label: "Jump to Feel & Moments", group: "Gallery", run: () => setTab("feel") },
    { key: "5", label: "Jump to Edge & States", group: "Gallery", run: () => setTab("edge") },
    { key: "6", label: "Jump to 60-Card Stress", group: "Gallery", run: () => setTab("stress") },
    { key: "t", label: "Toggle Dark / Light theme", group: "Gallery", run: () => setTheme(t => (t === "dark" ? "light" : "dark")) },
    { key: "s", label: "Open inspect Sheet", group: "Gallery", run: () => setSheetOpen(true) },
  ])

  const featured = sampleQuests[0]!

  return (
    <div className="gal-shell">
      <header className="gal-bar">
        <div className="gal-brand">
          <SigilFrame sigil={1} kind="workspace" tone="run" size={34} active />
          <div>
            <div className="gal-brand-title">Ichor Game Kit</div>
            <div className="gal-brand-sub">Forged HUD, plates, cards &amp; feel</div>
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

      {/* SECTION 1: HUD & 5-SECOND GLANCE ORDER */}
      {tab === "hud" && (
        <main className="gal-sec">
          <div className="gal-sec-head">
            <h2>Five-second Quest HUD</h2>
            <small>Order: What it is · You (gold) · Now · Left · Done (folded) · Developer stats</small>
          </div>
          <Hud
            title={featured.title}
            gets={featured.gets}
            state={featured.state}
            tone="run"
            eta={featured.eta}
            progress={featured.progress}
            parts={{ done: 3, active: 1, repair: 1, total: 7 }}
            why={featured.why}
            crumb={<span className="gk-qnum">#{featured.n}</span>}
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
          <Now
            items={featured.now}
            now={BASE_NOW}
            onSelect={d => pushToast(`${d.who}: ${d.does}`, { tone: "run" })}
          />
          <Left
            items={featured.left}
            eta={featured.eta}
            onItem={l => pushToast(`Step: ${l.text}`, { tone: l.state === "repair" ? "you" : "calm" })}
          />
          <Done
            items={featured.done}
            onItem={l => pushToast(l.proof ?? l.text, { tone: "done" })}
          />
          <Stats
            items={featured.stats}
            onSelect={s => pushToast(`${s.name}: ${s.value} — ${s.tip}`, { tone: s.tone ?? "calm" })}
          />

          <div className="gal-sec-head">
            <h2>God Cards</h2>
            <small>Workspace overview with gold You queue &amp; tabular counters</small>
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

      {/* SECTION 2: PRIMITIVES IN EVERY TONE & STATE */}
      {tab === "primitives" && (
        <main className="gal-sec">
          <div className="gal-sec-head">
            <h2>Plates (All 6 Tones, Cut Corners)</h2>
            <small>run · you · wait · done · bad · calm</small>
          </div>
          <div className="gal-grid-3">
            {ALL_TONES.map(tone => (
              <Plate key={tone} tone={tone} cut="md" interactive onClick={() => pushToast(`Plate tone: ${tone}`, { tone })}>
                <div className="gal-row" style={{ justifyContent: "space-between", marginBottom: 6 }}>
                  <strong style={{ textTransform: "capitalize" }}>{tone}</strong>
                  <Tag tone={tone} pulse={tone === "run"} shape={tone === "done" ? "check" : tone === "bad" ? "repair" : "dot"}>
                    {tone}
                  </Tag>
                </div>
                <p style={{ fontSize: 13, color: "var(--dim)" }}>
                  Cut-corner forged plate with engraved silver-steel ticks and semantic border.
                </p>
              </Plate>
            ))}
          </div>

          <div className="gal-sec-head">
            <h2>Buttons &amp; Two-Tap Danger</h2>
            <small>Danger fires only on second tap; all touch targets &gt;= 44px</small>
          </div>
          <Plate tone="calm" cut="md">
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
          </Plate>

          <div className="gal-sec-head">
            <h2>Meters, Rings, Sigil Frames &amp; Tooltips</h2>
            <small>Progress from real parts, heraldic sigils, and viewport-clamped Tips</small>
          </div>
          <div className="gal-grid-2">
            <Plate tone="calm" cut="md">
              <div style={{ display: "grid", gap: 12 }}>
                <Meter value={0.62} parts={{ done: 3, active: 1, repair: 1, total: 7 }} tone="run" showPercent label="Segmented real parts" />
                <Meter value={1} parts={{ done: 5, total: 5 }} tone="done" showPercent label="All live" />
                <Meter value={0.35} tone="you" showPercent label="Waiting on your choice" />
                <div className="gal-row">
                  <Ring value={0.62} parts={{ done: 5, total: 8 }} tone="run" sublabel="parts" />
                  <Ring value={1} tone="done" sublabel="live" />
                  <Ring value={0.33} tone="you" sublabel="you" />
                  <Ring value={0.2} tone="bad" sublabel="wound" />
                </div>
              </div>
            </Plate>

            <Plate tone="calm" cut="md">
              <div style={{ display: "grid", gap: 12 }}>
                <div className="gal-row">
                  <SigilFrame sigil={1} kind="leader" tone="run" size={44} level={5} active label="Sable" />
                  <SigilFrame sigil={7} kind="judge" tone="you" size={44} level={4} active label="Bramble" />
                  <SigilFrame sigil={14} kind="workspace" tone="done" size={44} label="Lantern" />
                  <SigilFrame sigil={20} kind="room" tone="wait" size={44} label="Room" />
                  <SigilFrame sigil={3} kind="person" tone="calm" size={44} label="Owner" />
                  <SigilFrame vacant kind="leader" tone="calm" size={44} label="Vacant" />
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
                </div>
                <div className="gal-row">
                  <span style={{ fontSize: 13, color: "var(--dim)" }}>CountUp:</span>
                  <strong style={{ fontSize: 18 }} data-testid="countup-val">
                    <CountUp value={counterVal} sound />
                  </strong>
                  <Button kind="quiet" size="sm" data-testid="countup-inc" onClick={() => setCounterVal(v => v + 7)}>
                    +7
                  </Button>
                </div>
              </div>
            </Plate>
          </div>

          <div className="gal-sec-head">
            <h2>Keyboard List (ArrowUp / ArrowDown / j / k / Enter)</h2>
            <small>Roving focus, tabular IDs, one key to inspect</small>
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

      {/* SECTION 3: QUEST CARDS IN ALL 3 SIZES */}
      {tab === "cards" && (
        <main className="gal-sec">
          <div className="gal-sec-head">
            <h2>QuestCard — Line Size (All 6 Tones)</h2>
            <small>Ultra-dense scannable rows</small>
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
            <small>Balanced tactical HUD cards</small>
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
            <h2>QuestCard — Large Size</h2>
            <small>Full five-second glance dossier</small>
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

      {/* SECTION 4: FEEL & MOMENTS PLAYGROUND */}
      {tab === "feel" && (
        <main className="gal-sec">
          <div className="gal-sec-head">
            <h2>Effects Strength &amp; Sound Controls</h2>
            <small>All small answers &amp; moments obey None · Calm · Strong · Wild + reduced motion</small>
          </div>
          <Plate tone="calm" cut="md">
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
          </Plate>

          <div className="gal-sec-head">
            <h2>Small Move Answers</h2>
            <small>Short dark forged sound + phone vibration + micro-impulse</small>
          </div>
          <Plate tone="calm" cut="md">
            <div className="gal-row">
              {MOVE_FEELS.map((k: MoveFeel) => (
                <Button key={k} kind="quiet" size="sm" feelKind={false} onClick={e => feel(k, { el: e.currentTarget })}>
                  {k}
                </Button>
              ))}
            </div>
          </Plate>

          <div className="gal-sec-head">
            <h2>Game Moments (including Wound, Healed, Vein, Live, Level, Streak)</h2>
            <small>Tap any moment to play on the forged stage below</small>
          </div>
          <div ref={sampleCardRef} className="gal-moment-stage">
            <QuestCard quest={sampleQuests[0]!} size="card" />
          </div>
          <Plate tone="calm" cut="md">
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
          </Plate>
        </main>
      )}

      {/* SECTION 5: EDGE CASES (Long words, Empty, Skeleton) */}
      {tab === "edge" && (
        <main className="gal-sec">
          <div className="gal-sec-head">
            <h2>Long Unbreakable Words</h2>
            <small>Must wrap cleanly at 360px with zero sideways scroll</small>
          </div>
          <QuestCard quest={longWordQuest} size="large" now={BASE_NOW} />
          <QuestCard quest={longWordQuest} size="card" />
          <QuestCard quest={longWordQuest} size="line" />

          <div className="gal-sec-head">
            <h2>Empty &amp; Skeleton States</h2>
            <small>Clear guidance when nothing is running; crisp zero-blur skeletons</small>
          </div>
          <div className="gal-grid-2">
            <Empty
              title="No quests waiting on you"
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

      {/* SECTION 6: 60 CARDS PERFORMANCE STRESS VIEW */}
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

      {/* SHARED SHEET, TOAST STACK, TIP ANNOUNCER, AND ? KEYS HELP */}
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
        <Left items={sheetQuest.left} eta={sheetQuest.eta} />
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
