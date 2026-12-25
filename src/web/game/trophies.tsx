/**
 * Trophy Hall (Round 2): a gallery hall of sculpted Relics — NOT a list of cards.
 * Relics come from src/web/game/sigil/relics.ts (base, core by kind of work, crown by first try).
 * The newest relic stands large and lit red in the middle; older relics rest on monthly shelves,
 * several per row even on a phone; tapping any relic lifts it into a Sheet with what it brought,
 * proof, and "Try it". Filters stay on one quiet line; head stays <= 120px on phone.
 */
import { memo, useMemo, useState } from "react"
import type { Leader, Project, Quest, Room } from "../../types.ts"
import { feel } from "../effects/feel.ts"
import { useLive } from "../live.ts"
import { useTheme } from "../plate.ts"
import { go, safeLink } from "../ui.tsx"
import { questGlance } from "./glance.ts"
import { BeingArt, pickBeingForLeader } from "./heroes.tsx"
import { Button, Glyph, Plate, Sheet, Tag, Tip } from "./kit.tsx"
import {
  relic as relicSvg,
  RELIC_CORES_META,
  type RelicCore,
  type RelicCrown,
  type RelicMetal,
  type RelicSize,
  type RelicSpec,
} from "./sigil/relics.ts"
import { emptyScene, mapGround } from "./sigil/world.ts"

const INITIAL_SHELF_SHOWN = 24

export type Relic = {
  quest: Quest
  spec: RelicSpec
  workKind: string
  treasureName: string
  /** One plain sentence describing what this quest brought to the owner. */
  brought: string
  /** Campaign name derived from room, leader field, or Solo. */
  campaign: string
  monthKey: string
  monthLabel: string
  whenAt: number
  whenLabel: string
  whenExact: string
  leader?: Leader
  minutes: number | null
  firstTry: boolean
  tryUrl?: string
  tryNote?: string
  evidence: string[]
  shortCommit?: string
  shotsCount: number
}

function hashStr(s: string): number {
  let h = 2166136261 >>> 0
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  return h
}

const CORE_RULES: readonly [RegExp, RelicCore][] = [
  [/\b(repair|fix|bug|wound|broken|recover|crash|audit|contrast|heal|overflow)/i, "repair"],
  [/\b(fast|speed|perf|cache|index|quick|smooth|frame|latency)/i, "speed"],
  [/\b(sound|chime|voice|audio|mute|ring|tone)/i, "sound"],
  [/\b(auth|safe|guard|security|privacy|lock|backup|protect|permission)/i, "safety"],
  [/\b(picture|icon|logo|art|shot|image|sigil|print|visual|palette)/i, "pictures"],
  [/\b(room|share|invite|member|team|guest|tavern|collab)/i, "people"],
  [/\b(data|sync|offline|filter|search|bookmark|export|save|archive|store|queue)/i, "data"],
  [/\b(word|copy|text|markdown|typography|font|reading|doc|digest|help|shortcut|note)/i, "words"],
  [/\b(page|view|layout|bar|sidebar|mobile|phone|tab|section|sheet|card|board|thumb|scroll)/i, "pages"],
]

const CORE_META_BY_ID = new Map(RELIC_CORES_META.map(c => [c.id, c]))

/**
 * Deterministically composes a final Trophy Hall Relic treasure from real quest facts:
 * - core: 1 of 10 large sculptural treasures matching the kind of work.
 * - size: small / medium / large base from quest hardness or real duration.
 * - crown: ONLY for special quests ("streak" for 3+ first-try streak, "great-size" for large, "first-try" when Angel passed at round 1, else "none").
 * - metal: "glass" for streak / standout relics, "steel" for heavy forged quests, "silver" for clean builds.
 */
export function relicSpecForQuest(
  q: Quest,
  leader: Leader | undefined,
  firstTry: boolean,
  opts?: { streak?: boolean; minutes?: number | null },
): RelicSpec {
  const hay = `${q.title} ${q.built ?? ""} ${q.goal} ${leader?.field ?? ""}`
  let core: RelicCore = "engine"
  for (const [re, kind] of CORE_RULES) {
    if (re.test(hay)) {
      core = kind
      break
    }
  }

  const mins = opts?.minutes ?? (typeof q.ended === "number" && q.ended > q.at ? (q.ended - q.at) / 60_000 : null)
  const hard = q.plan?.hard ?? 0
  let size: RelicSize = "medium"
  if (hard >= 4 || (mins !== null && mins >= 100)) size = "large"
  else if ((hard > 0 && hard <= 2) || (mins !== null && mins < 48)) size = "small"

  let crown: RelicCrown = "none"
  if (opts?.streak) crown = "streak"
  else if (size === "large") crown = "great-size"
  else if (firstTry) crown = "first-try"

  let metal: RelicMetal = "silver"
  if (opts?.streak || (firstTry && size === "large")) metal = "glass"
  else if (!firstTry || size === "large") metal = "steel"

  return { core, size, crown, metal }
}

/** Extracts one crisp sentence without truncating mid-word. */
export function oneSentence(raw?: string): string {
  const clean = (raw ?? "").replace(/\s+/g, " ").trim()
  if (!clean) return "Delivered and verified live."
  const m = clean.match(/^(.+?[.!?])(?:\s|$)/)
  const first = m ? m[1]! : clean
  if (first.length <= 165) return first
  const cut = first.slice(0, 162)
  const sp = cut.lastIndexOf(" ")
  return `${(sp > 90 ? cut.slice(0, sp) : cut).trimEnd()}…`
}

function formatRelicWhen(at: number, now: number): { short: string; exact: string; monthKey: string; monthLabel: string } {
  const d = new Date(at)
  const ref = new Date(now)
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  const exact = `${d.toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" })}, ${time}`
  const monthKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`
  const monthLabel = d.toLocaleDateString([], { month: "long", year: "numeric" })

  const diffMin = Math.max(0, Math.round((now - at) / 60_000))
  let short: string
  if (diffMin < 10) short = "Just now"
  else if (d.toDateString() === ref.toDateString()) short = `Today · ${time}`
  else if (new Date(now - 86_400_000).toDateString() === d.toDateString()) short = `Yesterday`
  else {
    short = d.toLocaleDateString([], {
      day: "numeric",
      month: "short",
      year: d.getFullYear() === ref.getFullYear() ? undefined : "numeric",
    })
  }
  return { short, exact, monthKey, monthLabel }
}

function fmtMinutesShort(m: number | null): string {
  if (m === null || !Number.isFinite(m)) return ""
  if (m < 1) return "under 1 min"
  const r = Math.round(m)
  if (r < 60) return `${r} min`
  const h = Math.floor(r / 60)
  const rem = r % 60
  return rem ? `${h} h ${rem} min` : `${h} h`
}

export function buildRelics(opts: {
  quests: readonly Quest[]
  leaders: readonly Leader[]
  rooms?: readonly Room[]
  projectId?: string
  roomId?: string
  now?: number
  campaignOf?: (q: Quest, leader?: Leader, room?: Room) => string
}): Relic[] {
  const now = opts.now ?? Date.now()
  const leaderById = new Map(opts.leaders.map(l => [l.id, l]))
  const roomById = new Map((opts.rooms ?? []).map(r => [r.id, r]))

  const delivered = opts.quests
    .filter(q => {
      if (q.state !== "delivered") return false
      if (opts.roomId) return q.room === opts.roomId
      if (opts.projectId) return q.project === opts.projectId
      return true
    })
    .sort((a, b) => (b.ended ?? b.at) - (a.ended ?? a.at) || b.n - a.n)

  // Walk oldest -> newest to compute real consecutive first-try streaks honestly.
  const streakIds = new Set<string>()
  let runStreak = 0
  for (let i = delivered.length - 1; i >= 0; i--) {
    const q = delivered[i]!
    const ft = (q.round || 1) <= 1 && !(q.events ?? []).some(e => e.what === "back")
    if (ft) {
      runStreak++
      if (runStreak >= 3) streakIds.add(q.id)
    } else {
      runStreak = 0
    }
  }

  return delivered.map(q => {
    const leader = q.hero ? leaderById.get(q.hero) : undefined
    const room = q.room ? roomById.get(q.room) : undefined
    const whenAt = q.ended ?? q.at
    const when = formatRelicWhen(whenAt, now)
    const campaign = opts.campaignOf
      ? opts.campaignOf(q, leader, room)
      : room?.name || leader?.field?.trim() || "Solo"

    const lookUrl = safeLink(q.look?.trim())
    const minutes = typeof q.ended === "number" && q.ended > q.at ? (q.ended - q.at) / 60_000 : null
    const firstTry = (q.round || 1) <= 1 && !(q.events ?? []).some(e => e.what === "back")
    const glance = questGlance(q, { tasks: [], leaders: opts.leaders, now })
    const spec = relicSpecForQuest(q, leader, firstTry, { streak: streakIds.has(q.id), minutes })
    const meta = CORE_META_BY_ID.get(spec.core)

    return {
      quest: q,
      spec,
      workKind: meta?.title ?? spec.core,
      treasureName: meta?.treasure ?? spec.core,
      brought: oneSentence(q.built || glance.gets),
      campaign,
      monthKey: when.monthKey,
      monthLabel: when.monthLabel,
      whenAt,
      whenLabel: when.short,
      whenExact: when.exact,
      leader,
      minutes,
      firstTry,
      tryUrl: lookUrl,
      tryNote: lookUrl ? undefined : q.look?.trim() || undefined,
      evidence: q.evidence ?? [],
      shortCommit: q.commit ? q.commit.slice(0, 7) : undefined,
      shotsCount: q.shots?.length ?? 0,
    }
  })
}

function useRelicTone(): "dark" | "light" {
  const mediaTheme = useTheme()
  if (typeof document !== "undefined") {
    const attr = document.documentElement.getAttribute("data-theme")
    if (attr === "light" || attr === "dark") return attr
  }
  return mediaTheme
}

const relicUrlCache = new Map<string, string>()
function svgUrl(svg: string): string {
  let u = relicUrlCache.get(svg)
  if (!u) {
    u = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
    if (relicUrlCache.size > 400) relicUrlCache.clear()
    relicUrlCache.set(svg, u)
  }
  return u
}

function RelicArt({ spec, tone, size, className }: { spec: RelicSpec; tone: "dark" | "light"; size: number; className?: string }) {
  const url = useMemo(
    () => svgUrl(relicSvg(spec, { tone, size })),
    [spec.core, spec.size, spec.crown, spec.metal, tone, size],
  )
  return (
    <span
      className={`gt-relic-art${className ? ` ${className}` : ""}`}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <img src={url} alt="" width={size} height={size} draggable={false} />
    </span>
  )
}

export type TrophyHallViewProps = {
  project: Project
  quests: readonly Quest[]
  leaders: readonly Leader[]
  rooms?: readonly Room[]
  room?: Room
  guest?: boolean
  now?: number
  onBack?: () => void
  questHref?: (q: Quest) => string
  leaderHref?: (l: Leader) => string
  campaignOf?: (q: Quest, leader?: Leader, room?: Room) => string
}

export const TrophyHallView = memo(function TrophyHallView({
  project,
  quests,
  leaders,
  rooms,
  room,
  guest,
  now = Date.now(),
  onBack,
  questHref,
  leaderHref,
  campaignOf,
}: TrophyHallViewProps) {
  const tone = useRelicTone()
  const [campaign, setCampaign] = useState("all")
  const [month, setMonth] = useState("all")
  const [shown, setShown] = useState(INITIAL_SHELF_SHOWN)
  const [liftedRelic, setLiftedRelic] = useState<Relic | null>(null)

  const allRelics = useMemo(
    () =>
      buildRelics({
        quests,
        leaders,
        rooms,
        projectId: room ? undefined : project.id,
        roomId: room?.id,
        now,
        campaignOf,
      }),
    [quests, leaders, rooms, project.id, room?.id, now, campaignOf],
  )

  const campaigns = useMemo(() => {
    const counts = new Map<string, number>()
    for (const r of allRelics) counts.set(r.campaign, (counts.get(r.campaign) ?? 0) + 1)
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  }, [allRelics])

  const months = useMemo(() => {
    const map = new Map<string, { label: string; count: number }>()
    for (const r of allRelics) {
      const cur = map.get(r.monthKey)
      if (cur) cur.count++
      else map.set(r.monthKey, { label: r.monthLabel, count: 1 })
    }
    return [...map.entries()].sort((a, b) => b[0].localeCompare(a[0]))
  }, [allRelics])

  const activeCampaign = campaign === "all" || campaigns.some(([c]) => c === campaign) ? campaign : "all"
  const activeMonth = month === "all" || months.some(([m]) => m === month) ? month : "all"

  const filtered = useMemo(
    () =>
      allRelics.filter(
        r => (activeCampaign === "all" || r.campaign === activeCampaign)
          && (activeMonth === "all" || r.monthKey === activeMonth),
      ),
    [allRelics, activeCampaign, activeMonth],
  )

  const latest = filtered[0]
  const rest = useMemo(() => filtered.slice(1), [filtered])
  const visibleRest = useMemo(() => rest.slice(0, shown), [rest, shown])
  const remaining = Math.max(0, rest.length - visibleRest.length)

  const groupedByMonth = useMemo(() => {
    const groups: { monthKey: string; monthLabel: string; items: Relic[] }[] = []
    for (const r of visibleRest) {
      const last = groups[groups.length - 1]
      if (last && last.monthKey === r.monthKey) last.items.push(r)
      else groups.push({ monthKey: r.monthKey, monthLabel: r.monthLabel, items: [r] })
    }
    return groups
  }, [visibleRest])

  const firstTryTotal = useMemo(() => allRelics.filter(r => r.firstTry).length, [allRelics])
  const groundRingsUrl = useMemo(() => svgUrl(mapGround("rings", { tone })), [tone])
  const emptyUrl = useMemo(() => svgUrl(emptyScene("all-done", { tone, size: 160 })), [tone])

  const qHref = (q: Quest) =>
    questHref ? questHref(q) : room ? `#r/${room.id}/quest/${q.id}` : `#w/${q.project}/quest/${q.id}`
  const lHref = (l: Leader) => (leaderHref ? leaderHref(l) : `#w/${l.project}/leaders/${l.id}`)

  const liftRelic = (r: Relic) => {
    feel("open")
    setLiftedRelic(r)
  }

  const renderTryAction = (r: Relic, main: boolean) => {
    if (r.tryUrl) {
      return (
        <a
          className="gk-btn"
          data-kind={main ? "main" : "quiet"}
          data-size={main ? "md" : "sm"}
          href={r.tryUrl}
          target="_blank"
          rel="noreferrer"
          onClick={() => feel("open")}
        >
          <span>Try it</span>
          <Glyph name="next" size={14} />
        </a>
      )
    }
    if (r.tryNote) {
      return (
        <Button kind={main ? "main" : "quiet"} size={main ? "md" : "sm"} tip={r.tryNote} onClick={() => liftRelic(r)}>
          Try it
        </Button>
      )
    }
    if (!guest) {
      return (
        <a
          className="gk-btn"
          data-kind={main ? "main" : "quiet"}
          data-size={main ? "md" : "sm"}
          href={qHref(r.quest)}
          onClick={() => feel("open")}
        >
          <span>Try it</span>
          <Glyph name="next" size={14} />
        </a>
      )
    }
    return null
  }

  return (
    <div className="gt-wrap">
      {/* Compact Ground Header (<= 112px on phone) + One Quiet Filter Line */}
      <header className="gt-topbar">
        <div className="gt-topbar-row">
          <div className="gt-topbar-left">
            {onBack && (
              <Button kind="quiet" size="sm" icon={<Glyph name="back" size={14} />} onClick={onBack}>
                Back
              </Button>
            )}
            <h1 className="gt-title">Trophy Hall</h1>
          </div>
          {allRelics.length > 0 && (
            <p className="gt-topbar-nums gk-num">
              <span className="gt-live-num">{allRelics.length} live</span>
              {!guest && (
                <span className="gt-pass-num">The Angel passed {firstTryTotal} of {allRelics.length} at the first try</span>
              )}
            </p>
          )}
        </div>

        {/* Filters in ONE quiet horizontal line */}
        {allRelics.length > 0 && (campaigns.length > 1 || months.length > 1) && (
          <div className="gt-filter-line">
            {campaigns.length > 1 && (
              <div className="gt-camp-pills" role="tablist" aria-label="Filter relics by campaign">
                <button
                  type="button"
                  role="tab"
                  className="gt-pill"
                  aria-selected={activeCampaign === "all"}
                  onClick={() => {
                    feel("switch")
                    setCampaign("all")
                    setShown(INITIAL_SHELF_SHOWN)
                  }}
                >
                  All ({allRelics.length})
                </button>
                {campaigns.map(([name, count]) => (
                  <button
                    key={name}
                    type="button"
                    role="tab"
                    className="gt-pill"
                    aria-selected={activeCampaign === name}
                    onClick={() => {
                      feel("switch")
                      setCampaign(name)
                      setShown(INITIAL_SHELF_SHOWN)
                    }}
                  >
                    {name} ({count})
                  </button>
                ))}
              </div>
            )}

            {months.length > 1 && (
              <label className="gt-month-wrap">
                <span className="sr-only">Filter by month</span>
                <select
                  className="gt-month-select"
                  aria-label="Filter relics by month"
                  value={activeMonth}
                  onChange={e => {
                    feel("switch")
                    setMonth(e.target.value)
                    setShown(INITIAL_SHELF_SHOWN)
                  }}
                >
                  <option value="all">All months</option>
                  {months.map(([key, info]) => (
                    <option key={key} value={key}>
                      {info.label} ({info.count})
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
        )}
      </header>

      {/* Empty Hall */}
      {!filtered.length ? (
        <div className="gt-empty">
          <img className="gt-empty-art" src={emptyUrl} alt="" width={160} height={96} draggable={false} />
          <h2>{allRelics.length ? "No relics in this filter" : "No relics yet"}</h2>
          <p>
            {allRelics.length
              ? "Pick another campaign or month above."
              : "Delivered quests appear here as relics, with the newest lit in the middle."}
          </p>
          {allRelics.length > 0 && (
            <Button kind="quiet" size="sm" onClick={() => { setCampaign("all"); setMonth("all") }}>
              Show all relics
            </Button>
          )}
        </div>
      ) : (
        <>
          {/* CENTERPIECE ALTAR — the newest relic stands large and lit red in the middle */}
          {latest && (
            <section className="gt-altar-stage" aria-label="Latest relic">
              <div className="gt-altar-flank" aria-hidden="true" />
              <Plate as="article" tone="run" cut="lg" flush className="gt-altar" data-featured="true" data-quest={latest.quest.id}>
                <div className="gt-altar-grid">
                  <div className="gt-altar-plinth">
                    <div className="gt-altar-rings" aria-hidden="true">
                      <img src={groundRingsUrl} alt="" width={190} height={190} draggable={false} />
                    </div>
                    <RelicArt spec={latest.spec} tone={tone} size={140} className="gt-altar-relic" />
                    <span className="gt-altar-kind">{latest.treasureName}</span>
                  </div>

                  <div className="gt-altar-info">
                    <div className="gt-altar-meta">
                      <Tag tone="run" size="sm" pulse shape="dot">Latest · Live</Tag>
                      <span className="gt-campaign-txt">{latest.campaign}</span>
                      <span className="gt-qnum gk-num">#{latest.quest.n}</span>
                      <Tip text={latest.whenExact} title="Delivered">
                        <span className="gt-when gk-num">{latest.whenLabel}</span>
                      </Tip>
                    </div>

                    <h2 className="gt-altar-title">
                      {!guest ? (
                        <a className="gt-title-link" href={qHref(latest.quest)}>{latest.quest.title}</a>
                      ) : (
                        latest.quest.title
                      )}
                    </h2>

                    <p className="gt-altar-brought">{latest.brought}</p>

                    <div className="gt-altar-foot">
                      <div className="gt-leader-row">
                        {!guest && latest.leader && (
                          <a className="gt-leader-link" href={lHref(latest.leader)}>
                            <BeingArt
                              being={pickBeingForLeader(latest.leader)}
                              level={latest.leader.level}
                              state="won"
                              theme={tone}
                              size={26}
                            />
                            <span>Led by <strong>{latest.leader.name}</strong></span>
                          </a>
                        )}
                        {!guest && latest.firstTry && (
                          <Tag tone="calm" shape="check" className="gt-proof-tag">The Angel passed it at the first try</Tag>
                        )}
                        {!guest && latest.minutes !== null && (
                          <span className="gt-meta-dim gk-num">{fmtMinutesShort(latest.minutes)}</span>
                        )}
                      </div>

                      <div className="gt-altar-actions">
                        {!guest && (
                          <Button kind="quiet" size="sm" onClick={() => liftRelic(latest)}>
                            Proof{latest.evidence.length ? ` (${latest.evidence.length})` : ""}
                          </Button>
                        )}
                        {renderTryAction(latest, true)}
                      </div>
                    </div>
                  </div>
                </div>
              </Plate>
              <div className="gt-altar-flank" aria-hidden="true" />
            </section>
          )}

          {/* MONTHLY RELIC SHELVES — small sculpted relics, several per row even on phone, tap lifts into Sheet */}
          {groupedByMonth.map(group => (
            <section key={group.monthKey} className="gt-shelf-section" aria-label={group.monthLabel}>
              <header className="gt-shelf-head">
                <h2>{group.monthLabel}</h2>
                <span className="gt-shelf-count gk-num">{group.items.length}</span>
              </header>

              <div className="gt-shelf-grid">
                {group.items.map(r => (
                  <button
                    key={r.quest.id}
                    type="button"
                    className="gt-shelf-item"
                    data-quest={r.quest.id}
                    aria-label={`Inspect relic #${r.quest.n}: ${r.quest.title}`}
                    onClick={() => liftRelic(r)}
                  >
                    <span className="gt-shelf-pedestal">
                      <RelicArt spec={r.spec} tone={tone} size={64} className="gt-shelf-relic" />
                      {!guest && r.firstTry && (
                        <span className="gt-first-dot" title="The Angel passed it at the first try" aria-hidden="true" />
                      )}
                    </span>
                    <span className="gt-shelf-ledge" aria-hidden="true" />
                    <span className="gt-shelf-title">{r.quest.title}</span>
                    <span className="gt-shelf-sub gk-num">
                      #{r.quest.n} · {r.whenLabel}
                    </span>
                  </button>
                ))}
              </div>
            </section>
          ))}

          {remaining > 0 && (
            <div className="gt-more">
              <Button kind="quiet" size="sm" onClick={() => setShown(s => s + INITIAL_SHELF_SHOWN)}>
                Show {Math.min(INITIAL_SHELF_SHOWN, remaining)} older relics ({remaining} left)
              </Button>
            </div>
          )}
        </>
      )}

      {/* Lifted Relic Sheet: large Relic + what it brought + leader Being + Proof + Try it */}
      <Sheet
        open={!!liftedRelic}
        onClose={() => setLiftedRelic(null)}
        title={liftedRelic ? liftedRelic.quest.title : ""}
        subtitle={liftedRelic ? `#${liftedRelic.quest.n} · ${liftedRelic.campaign} · ${liftedRelic.whenExact}` : undefined}
        tone="calm"
        footer={
          liftedRelic && (
            <>
              {liftedRelic.tryUrl && (
                <a className="gk-btn" data-kind="main" href={liftedRelic.tryUrl} target="_blank" rel="noreferrer">
                  Try it
                </a>
              )}
              {!guest && (
                <a className="gk-btn" data-kind="quiet" href={qHref(liftedRelic.quest)}>
                  Open quest #{liftedRelic.quest.n}
                </a>
              )}
            </>
          )
        }
      >
        {liftedRelic && (
          <div className="gt-sheet-body">
            <div className="gt-sheet-hero">
              <div className="gt-sheet-plinth">
                <RelicArt spec={liftedRelic.spec} tone={tone} size={104} />
              </div>
              <div className="gt-sheet-copy">
                <p className="gt-sheet-label">{liftedRelic.treasureName} · {liftedRelic.workKind}</p>
                <p className="gt-sheet-text">{liftedRelic.brought}</p>
                {!guest && liftedRelic.leader && (
                  <a className="gt-leader-link" href={lHref(liftedRelic.leader)}>
                    <BeingArt
                      being={pickBeingForLeader(liftedRelic.leader)}
                      level={liftedRelic.leader.level}
                      state="won"
                      theme={tone}
                      size={24}
                    />
                    <span>Led by <strong>{liftedRelic.leader.name}</strong></span>
                  </a>
                )}
              </div>
            </div>

            {liftedRelic.tryNote && (
              <div className="gt-sheet-block">
                <p className="gt-sheet-label">How to try it</p>
                <p className="gt-sheet-text">{liftedRelic.tryNote}</p>
              </div>
            )}

            {!guest && (
              <div className="gt-sheet-block">
                <p className="gt-sheet-label">Proof</p>
                <div className="gt-proof-pills">
                  <Tag tone="calm" shape={liftedRelic.firstTry ? "check" : "dot"} className={liftedRelic.firstTry ? "gt-proof-tag" : undefined}>
                    {liftedRelic.firstTry ? "The Angel passed it at the first try" : `Passed by the Angel in round ${liftedRelic.quest.round}`}
                  </Tag>
                  {liftedRelic.minutes !== null && (
                    <Tag tone="calm" shape="none">{fmtMinutesShort(liftedRelic.minutes)}</Tag>
                  )}
                  {liftedRelic.shortCommit && (
                    <Tag tone="calm" shape="none">Commit {liftedRelic.shortCommit}</Tag>
                  )}
                  {liftedRelic.shotsCount > 0 && (
                    <Tag tone="calm" shape="none">{liftedRelic.shotsCount} shots</Tag>
                  )}
                </div>

                {liftedRelic.evidence.length > 0 ? (
                  <ul className="gt-evidence-list">
                    {liftedRelic.evidence.map((line, i) => (
                      <li key={i}>
                        <Glyph name="check" size={14} />
                        <span>{line}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="gt-sheet-dim">Passed by the Angel and delivered.</p>
                )}
              </div>
            )}
          </div>
        )}
      </Sheet>
    </div>
  )
})

/** Live-connected Trophy Hall page drop-in. */
export function TrophyHall({ project, room, onBack }: { project: Project; room?: Room; onBack?: () => void }) {
  const live = useLive()
  return (
    <TrophyHallView
      project={project}
      room={room}
      quests={live.quest}
      leaders={live.leader}
      rooms={live.room}
      guest={live.me?.role === "guest"}
      onBack={onBack ?? (() => go(room ? `r/${room.id}` : `w/${project.id}`))}
    />
  )
}
