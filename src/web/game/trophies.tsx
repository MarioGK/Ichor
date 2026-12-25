/**
 * Trophy Hall: every delivered quest as a relic — one sentence of what it brought,
 * who led it, when, its real proof, and "Try it"; grouped by month and campaign,
 * with the latest relic standing in the middle. Also serves as "what is new" for the owner.
 */
import { memo, useMemo, useState } from "react"
import type { Leader, Project, Quest, Room } from "../../types.ts"
import { feel } from "../effects/feel.ts"
import { useLive } from "../live.ts"
import { go, safeLink } from "../ui.tsx"
import { questGlance } from "./glance.ts"
import {
  Button,
  CountUp,
  Empty,
  Glyph,
  Plate,
  Sheet,
  SigilFrame,
  Stats,
  Tabs,
  Tag,
  Tip,
  type Stat,
} from "./kit.tsx"

const INITIAL_GRID_SHOWN = 18

export type Relic = {
  quest: Quest
  /** One plain sentence describing what this quest brought to the owner. */
  brought: string
  /** Campaign name derived from room, leader field, or Solo. */
  campaign: string
  /** Month key YYYY-MM for stable grouping. */
  monthKey: string
  /** Human month label, e.g. "June 2026". */
  monthLabel: string
  /** Timestamp when it went live (ended ?? at). */
  whenAt: number
  /** Short readable date/time. */
  whenLabel: string
  /** Full exact timestamp for tooltips. */
  whenExact: string
  /** Leader who delivered it, if known. */
  leader?: Leader
  /** Deterministic sigil index (1..46) through SigilFrame so art swaps in one place. */
  sigil: number
  /** Real duration in minutes if ended > at. */
  minutes: number | null
  /** True when delivered with round <= 1 and no judge send-back. */
  firstTry: boolean
  /** Direct safe URL to try it, if q.look is a link. */
  tryUrl?: string
  /** Plain instructions on where to see/try the change. */
  tryNote?: string
  /** Real proof items from judge evidence. */
  evidence: string[]
  /** Short commit hash if recorded. */
  shortCommit?: string
  /** Screenshot count if recorded. */
  shotsCount: number
}

function hashSigil(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0
  return (Math.abs(h) % 46) + 1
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
  else if (new Date(now - 86_400_000).toDateString() === d.toDateString()) short = `Yesterday · ${time}`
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
  if (m < 1) return "<1 min"
  const r = Math.round(m)
  if (r < 60) return `${r} min`
  const h = Math.floor(r / 60)
  const rem = r % 60
  return rem ? `${h}h ${rem}m` : `${h}h`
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
    return {
      quest: q,
      brought: oneSentence(q.built || glance.gets),
      campaign,
      monthKey: when.monthKey,
      monthLabel: when.monthLabel,
      whenAt,
      whenLabel: when.short,
      whenExact: when.exact,
      leader,
      sigil: leader?.avatar ?? hashSigil(q.id),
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
  const [campaign, setCampaign] = useState("all")
  const [month, setMonth] = useState("all")
  const [shown, setShown] = useState(INITIAL_GRID_SHOWN)
  const [inspectRelic, setInspectRelic] = useState<Relic | null>(null)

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

  const thisMonthKey = useMemo(() => {
    const d = new Date(now)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`
  }, [now])

  const thisMonthCount = useMemo(
    () => allRelics.filter(r => r.monthKey === thisMonthKey).length,
    [allRelics, thisMonthKey],
  )

  const firstTryTotal = useMemo(() => allRelics.filter(r => r.firstTry).length, [allRelics])

  const stats: Stat[] = [
    {
      key: "delivered",
      name: "Relics",
      value: String(allRelics.length),
      tip: "Total delivered quests live in this workspace.",
      tone: allRelics.length > 0 ? "done" : "calm",
    },
    {
      key: "month",
      name: "This month",
      value: String(thisMonthCount),
      tip: "Quests delivered in the current calendar month.",
      tone: thisMonthCount > 0 ? "run" : "calm",
    },
    {
      key: "first",
      name: "1st try",
      value: allRelics.length > 0 ? `${firstTryTotal}/${allRelics.length}` : "—",
      tip: "Delivered quests that passed the Judge on the very first round.",
      tone: "calm",
    },
    {
      key: "campaigns",
      name: "Campaigns",
      value: String(campaigns.length),
      tip: "Active areas of work represented in the hall.",
      tone: "calm",
    },
  ]

  const qHref = (q: Quest) =>
    questHref ? questHref(q) : room ? `#r/${room.id}/quest/${q.id}` : `#w/${q.project}/quest/${q.id}`
  const lHref = (l: Leader) => (leaderHref ? leaderHref(l) : `#w/${l.project}/leaders/${l.id}`)

  const openRelicSheet = (r: Relic) => {
    feel("open")
    setInspectRelic(r)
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
        <Button
          kind={main ? "main" : "quiet"}
          size={main ? "md" : "sm"}
          tip={r.tryNote}
          onClick={() => openRelicSheet(r)}
        >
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
      {/* Compact Hall Header */}
      <Plate as="header" tone={allRelics.length ? "run" : "calm"} cut="lg" className="gt-head">
        <div className="gt-head-top">
          <div className="gt-head-left">
            {onBack && (
              <Button kind="quiet" size="sm" icon={<Glyph name="back" size={14} />} onClick={onBack}>
                Back
              </Button>
            )}
            <div className="gt-head-titles">
              <h1 className="gt-title">Trophy Hall</h1>
              <p className="gt-sub">
                What is new in {room ? room.name : project.name} — delivered quests as relics, newest in the middle.
              </p>
            </div>
          </div>
        </div>

        <Stats items={stats} dense label="Trophy hall summary" />

        {allRelics.length > 0 && (campaigns.length > 1 || months.length > 1) && (
          <div className="gt-filters">
            {campaigns.length > 1 && (
              <Tabs
                label="Filter relics by campaign"
                value={activeCampaign}
                onChange={c => {
                  setCampaign(c)
                  setShown(INITIAL_GRID_SHOWN)
                }}
                items={[
                  { id: "all", label: "All", count: allRelics.length },
                  ...campaigns.map(([name, count]) => ({ id: name, label: name, count })),
                ]}
              />
            )}
            {months.length > 1 && (
              <label className="gt-month-select-wrap">
                <span className="sr-only">Filter by month</span>
                <select
                  className="gt-month-select"
                  aria-label="Filter relics by month"
                  value={activeMonth}
                  onChange={e => {
                    feel("switch")
                    setMonth(e.target.value)
                    setShown(INITIAL_GRID_SHOWN)
                  }}
                >
                  <option value="all">All months ({allRelics.length})</option>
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
      </Plate>

      {/* Empty Hall */}
      {!filtered.length ? (
        <Empty
          title={allRelics.length ? "No relics in this filter" : "No relics yet"}
          text={
            allRelics.length
              ? "Try another campaign or month above."
              : "Delivered quests appear here as relics, with the newest standing in the middle."
          }
          action={
            allRelics.length ? (
              <Button
                kind="quiet"
                onClick={() => {
                  setCampaign("all")
                  setMonth("all")
                }}
              >
                Show all relics
              </Button>
            ) : undefined
          }
        />
      ) : (
        <>
          {/* THE LATEST RELIC — stands in the middle */}
          {latest && (
            <section className="gt-centerpiece-stage" aria-label="Latest relic">
              <div className="gt-stage-flank" aria-hidden="true" />
              <Plate as="article" tone="run" cut="lg" pad="lg" className="gt-centerpiece" data-featured="true" data-quest={latest.quest.id}>
                <div className="gt-center-badges">
                  <Tag tone="run" size="sm" pulse shape="check">Latest</Tag>
                  <Tag tone="calm" shape="none">{latest.campaign}</Tag>
                  <span className="gt-qnum gk-num">#{latest.quest.n}</span>
                  <Tip text={latest.whenExact} title="Delivered">
                    <span className="gt-when gk-num">{latest.whenLabel}</span>
                  </Tip>
                </div>

                <div className="gt-center-hero">
                  <div className="gt-plinth">
                    <SigilFrame
                      sigil={latest.sigil}
                      kind={latest.leader ? "leader" : "workspace"}
                      tone="run"
                      size={58}
                      active
                    />
                  </div>
                  <div className="gt-center-copy">
                    <h2 className="gt-center-title">
                      {!guest ? (
                        <a className="gt-title-link" href={qHref(latest.quest)}>{latest.quest.title}</a>
                      ) : (
                        latest.quest.title
                      )}
                    </h2>
                    <p className="gt-brought">{latest.brought}</p>
                    {latest.tryNote && <p className="gt-try-hint">{latest.tryNote}</p>}
                  </div>
                </div>

                <div className="gt-center-foot">
                  <div className="gt-leader-meta">
                    {!guest && latest.leader && (
                      <a className="gt-leader-chip" href={lHref(latest.leader)}>
                        <SigilFrame sigil={latest.leader.avatar} kind="leader" size={24} />
                        <span>Led by <strong>{latest.leader.name}</strong></span>
                      </a>
                    )}
                    {!guest && latest.firstTry && (
                      <Tag tone="done" shape="check">Passed 1st try</Tag>
                    )}
                    {!guest && latest.minutes !== null && (
                      <span className="gt-meta-dim gk-num">{fmtMinutesShort(latest.minutes)}</span>
                    )}
                  </div>

                  <div className="gt-actions">
                    {!guest && (
                      <Button
                        kind="quiet"
                        size="md"
                        tip="Inspect judge proof, checks, and commit."
                        onClick={() => openRelicSheet(latest)}
                      >
                        Proof{latest.evidence.length ? ` (${latest.evidence.length})` : ""}
                      </Button>
                    )}
                    {renderTryAction(latest, true)}
                  </div>
                </div>
              </Plate>
              <div className="gt-stage-flank" aria-hidden="true" />
            </section>
          )}

          {/* REMAINING RELICS — grouped by Month */}
          {groupedByMonth.map(group => (
            <section key={group.monthKey} className="gt-month-section" aria-label={group.monthLabel}>
              <header className="gt-month-head">
                <h2>{group.monthLabel}</h2>
                <span className="gk-tab-count gk-num" data-tone="calm">{group.items.length}</span>
              </header>

              <div className="gt-grid">
                {group.items.map(r => (
                  <Plate
                    key={r.quest.id}
                    as="article"
                    tone="calm"
                    cut="md"
                    className="gt-card"
                    data-quest={r.quest.id}
                  >
                    <div className="gt-card-top">
                      <div className="gt-plinth gt-plinth-sm">
                        <SigilFrame
                          sigil={r.sigil}
                          kind={r.leader ? "leader" : "workspace"}
                          tone="calm"
                          size={40}
                        />
                      </div>
                      <div className="gt-card-titles">
                        <div className="gt-card-kicker">
                          <span className="gt-campaign">{r.campaign}</span>
                          <span className="gt-qnum gk-num">#{r.quest.n}</span>
                        </div>
                        <h3 className="gt-card-title">
                          {!guest ? (
                            <a className="gt-title-link" href={qHref(r.quest)}>{r.quest.title}</a>
                          ) : (
                            r.quest.title
                          )}
                        </h3>
                      </div>
                    </div>

                    <p className="gt-card-brought">{r.brought}</p>

                    <div className="gt-card-meta">
                      {!guest && r.leader ? (
                        <a className="gt-leader-chip" href={lHref(r.leader)}>
                          <SigilFrame sigil={r.leader.avatar} kind="leader" size={20} />
                          <span>{r.leader.name}</span>
                        </a>
                      ) : (
                        <span />
                      )}
                      <Tip text={r.whenExact} title="Delivered">
                        <span className="gt-when gk-num">{r.whenLabel}</span>
                      </Tip>
                    </div>

                    <div className="gt-card-foot">
                      {!guest && (
                        <Button
                          kind="quiet"
                          size="sm"
                          onClick={() => openRelicSheet(r)}
                        >
                          Proof{r.evidence.length ? ` (${r.evidence.length})` : ""}
                        </Button>
                      )}
                      {renderTryAction(r, false)}
                    </div>
                  </Plate>
                ))}
              </div>
            </section>
          ))}

          {remaining > 0 && (
            <div className="gt-more">
              <Button
                kind="quiet"
                onClick={() => setShown(s => s + INITIAL_GRID_SHOWN)}
              >
                Show {Math.min(INITIAL_GRID_SHOWN, remaining)} more relics ({remaining} left)
              </Button>
            </div>
          )}
        </>
      )}

      {/* Proof & Try-it Sheet */}
      <Sheet
        open={!!inspectRelic}
        onClose={() => setInspectRelic(null)}
        title={inspectRelic ? `#${inspectRelic.quest.n} · ${inspectRelic.quest.title}` : ""}
        subtitle={inspectRelic ? `${inspectRelic.campaign} · Delivered ${inspectRelic.whenExact}` : undefined}
        tone="done"
        footer={
          inspectRelic && (
            <>
              {inspectRelic.tryUrl && (
                <a
                  className="gk-btn"
                  data-kind="main"
                  href={inspectRelic.tryUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  Open live
                </a>
              )}
              {!guest && (
                <a className="gk-btn" data-kind="quiet" href={qHref(inspectRelic.quest)}>
                  Open quest #{inspectRelic.quest.n}
                </a>
              )}
            </>
          )
        }
      >
        {inspectRelic && (
          <div className="gt-sheet-body">
            <Plate cut="sm" pad="sm" tone="done">
              <p className="gt-sheet-label">What it brought</p>
              <p className="gt-sheet-text">{inspectRelic.brought}</p>
            </Plate>

            {inspectRelic.tryNote && (
              <Plate cut="sm" pad="sm" tone="run">
                <p className="gt-sheet-label">How to try it</p>
                <p className="gt-sheet-text">{inspectRelic.tryNote}</p>
              </Plate>
            )}

            {!guest && (
              <div className="gt-proof-section">
                <p className="gt-sheet-label">Proof</p>
                <div className="gt-proof-pills">
                  <Tag tone={inspectRelic.firstTry ? "done" : "calm"} shape={inspectRelic.firstTry ? "check" : "dot"}>
                    {inspectRelic.firstTry ? "Passed 1st try" : `Passed in round ${inspectRelic.quest.round}`}
                  </Tag>
                  {inspectRelic.minutes !== null && (
                    <Tag tone="calm" shape="none">{fmtMinutesShort(inspectRelic.minutes)}</Tag>
                  )}
                  {inspectRelic.shortCommit && (
                    <Tag tone="calm" shape="none">Commit {inspectRelic.shortCommit}</Tag>
                  )}
                  {inspectRelic.shotsCount > 0 && (
                    <Tag tone="calm" shape="none">{inspectRelic.shotsCount} shots</Tag>
                  )}
                </div>

                {inspectRelic.evidence.length > 0 ? (
                  <ul className="gt-evidence-list">
                    {inspectRelic.evidence.map((line, i) => (
                      <li key={i}>
                        <Glyph name="check" size={14} />
                        <span>{line}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="gt-sheet-dim">Verified and delivered by the Judge.</p>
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
