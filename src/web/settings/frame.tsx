/** Full-width settings frame: container-queried sidebar/phone views, search, deep-linking, sections and folds. */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { POWER, prefs, reducedMotion, subscribePrefs } from "../effects/prefs.ts"
import { Button, Plate, Tabs, You, type Move, type TabItem, type Tone } from "../game/kit.tsx"
import { Icon, mark, Tile, WorkspaceLogo } from "../ui.tsx"
import { find, type SettingHit } from "./find.ts"
import { tabFor, tabs, type Place, type TabDef } from "./list.ts"

export type SettingsSpace = {
  readonly id: string
  readonly name: string
  /** Optional explicit logo id; when omitted, `Tile` resolves it cleanly (or renders the workspace sigil). */
  readonly logoId?: string
}

export type SettingsAddress = {
  place: Place
  spaceId?: string
  tab?: string
  setting?: string
}

/** Returns the first visible tab id for a place ("you" for Ichor, "general" for God/Room). */
export function defaultTabFor(place: Place, guest = false): string {
  const hit = (tabs as readonly TabDef[]).find(t => t.place === place && (!guest || t.who === "both"))
  return hit?.id ?? (place === "ichor" ? "you" : "general")
}

/** Builds the canonical URL hash for any settings location. */
export function settingsHash(addr: SettingsAddress): string {
  const seg = (s: string) => encodeURIComponent(s)
  if (addr.place === "ichor") {
    if (!addr.tab) return "#settings"
    return addr.setting ? `#settings/${seg(addr.tab)}/${seg(addr.setting)}` : `#settings/${seg(addr.tab)}`
  }
  const prefix = addr.place === "god" ? "w" : "r"
  const id = seg(addr.spaceId ?? "")
  if (!addr.tab) return `#${prefix}/${id}/setup`
  return addr.setting ? `#${prefix}/${id}/setup/${seg(addr.tab)}/${seg(addr.setting)}` : `#${prefix}/${id}/setup/${seg(addr.tab)}`
}

/** Parses `#settings[/TAB[/SETTING]]`, `#w/ID/setup[/TAB[/SETTING]]` and `#r/ID/setup[/TAB[/SETTING]]`. */
export function parseSettingsHash(hash: string): SettingsAddress | null {
  const raw = (hash.startsWith("#") ? hash.slice(1) : hash).replace(/\/+$/, "")
  if (!raw) return null
  const dec = (s: string) => {
    try { return decodeURIComponent(s) } catch { return s }
  }
  const segs = raw.split("/").map(dec)
  if (segs[0] === "settings") {
    return {
      place: "ichor",
      tab: segs[1] || undefined,
      setting: segs[2] || undefined,
    }
  }
  if ((segs[0] === "w" || segs[0] === "r") && segs[1] && segs[2] === "setup") {
    return {
      place: segs[0] === "w" ? "god" : "room",
      spaceId: segs[1],
      tab: segs[3] || undefined,
      setting: segs[4] || undefined,
    }
  }
  return null
}

function SpacePic({ kind, space, size }: { kind: "workspace" | "room"; space: SettingsSpace; size: number }) {
  if (kind === "workspace" && space.logoId) {
    return <WorkspaceLogo projectId={space.id} logoId={space.logoId} size={size} surface="ground" />
  }
  return <Tile kind={kind} id={space.id} size={size} surface="ground" />
}

export type SettingsSectionProps = {
  title?: string
  subtitle?: string
  wide?: boolean
  children: ReactNode
  className?: string
}

/** One section of settings rendered as a kit Plate inside the two-column grid. */
export function SettingsSection({ title, subtitle, wide, children, className }: SettingsSectionProps) {
  return (
    <Plate
      as="section"
      tone="calm"
      cut="md"
      className={`st-section${className ? ` ${className}` : ""}`}
      data-wide={wide || undefined}
    >
      {(title || subtitle) && (
        <header className="st-section-head">
          {title && <h2 className="st-section-title">{title}</h2>}
          {subtitle && <p className="st-section-sub">{subtitle}</p>}
        </header>
      )}
      <div className="st-section-body">{children}</div>
    </Plate>
  )
}

export type SettingsFoldProps = {
  title: string
  defaultOpen?: boolean
  children: ReactNode
  className?: string
}

/** Closed-by-default engraved fold (used for "For developers" and "Archived"). */
export function SettingsFold({ title, defaultOpen = false, children, className }: SettingsFoldProps) {
  return (
    <details className={`st-fold${className ? ` ${className}` : ""}`} open={defaultOpen || undefined}>
      <summary className="st-fold-sum">
        <span className="st-fold-title">{title}</span>
        <span className="st-fold-chev" aria-hidden="true">
          <Icon name="down" size={16} />
        </span>
      </summary>
      <div className="st-fold-body">{children}</div>
    </details>
  )
}

export type SettingsFrameYou = {
  title?: string
  text?: string
  moves?: readonly Move[]
  onMove?: (move: Move) => void
  busyId?: string
  disabled?: boolean
}

export type SettingsFrameProps = {
  place: Place
  /** Active tab id, or undefined/empty when showing the list address (#settings or #w/ID/setup). */
  tab?: string
  /** Optional setting id from the address to reveal, scroll to, focus and highlight. */
  setting?: string
  /** Active workspace or room id when `place` is "god" or "room". */
  spaceId?: string
  /** Active Gods (workspaces) shown in the sidebar and search chooser. */
  workspaces: readonly SettingsSpace[]
  /** Optional active rooms shown in the sidebar and search chooser. */
  rooms?: readonly SettingsSpace[]
  /** When true, hides owner-only tabs and Gods. */
  guest?: boolean
  /** Optional owner action block shown in gold right below the heading; omitted when nothing to do. */
  you?: SettingsFrameYou
  /** Developer settings (`deep: true`) placed inside the closed "For developers" fold at the bottom. */
  deep?: ReactNode
  /** Content shown inside the closed "Archived" fold in the sidebar. */
  archived?: ReactNode
  /** Optional counts for tabs, keyed by `${place}:${tabId}` or `tabId`. */
  tabCounts?: Partial<Record<string, number>>
  /** Optional tones for tabs, keyed by `${place}:${tabId}` or `tabId`. */
  tabTones?: Partial<Record<string, Tone>>
  /** Navigation handler (defaults to assigning `window.location.hash` so browser Back works). */
  onNavigate?: (hash: string) => void
  /** Optional top-level back target on phone from the all-settings list (e.g. "#menu"). */
  backTo?: string
  backLabel?: string
  children: ReactNode
  className?: string
}

function useNoMotion(): boolean {
  const effectPrefs = useSyncExternalStore(subscribePrefs, prefs, prefs)
  return reducedMotion() || POWER[effectPrefs.strength] === 0
}

/**
 * Full-width settings layout frame.
 * Knows nothing of live data: takes place, tab, workspaces, content, and navigates via URL hashes.
 */
export function SettingsFrame({
  place,
  tab,
  setting,
  spaceId,
  workspaces,
  rooms = [],
  guest = false,
  you,
  deep,
  archived,
  tabCounts,
  tabTones,
  onNavigate,
  backTo,
  backLabel = "Menu",
  children,
  className,
}: SettingsFrameProps) {
  const frameRef = useRef<HTMLDivElement | null>(null)
  const mainRef = useRef<HTMLDivElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)
  const [query, setQuery] = useState("")
  const [activeIdx, setActiveIdx] = useState(0)
  const noMotion = useNoMotion()

  const nav = (hash: string) => {
    if (onNavigate) {
      onNavigate(hash)
      return
    }
    if (typeof window !== "undefined") {
      window.location.hash = hash
    }
  }

  const isNarrow = () => {
    const w = frameRef.current?.clientWidth
    if (typeof w === "number" && w > 0) return w < 720
    return typeof window !== "undefined" ? window.innerWidth < 720 : false
  }

  const activeGod = place === "god" ? workspaces.find(w => w.id === spaceId) : undefined
  const activeRoom = place === "room" ? rooms.find(r => r.id === spaceId) : undefined

  const effectiveTab = tab || defaultTabFor(place, guest)
  const tabDef = tabFor(place, effectiveTab)

  const ichorTabs = useMemo(
    () => (tabs as readonly TabDef[]).filter(t => t.place === "ichor" && (!guest || t.who === "both")),
    [guest],
  )
  const godTabs = useMemo(
    () => (guest ? [] : (tabs as readonly TabDef[]).filter(t => t.place === "god")),
    [guest],
  )
  const roomTabs = useMemo(
    () => (tabs as readonly TabDef[]).filter(t => t.place === "room" && (!guest || t.who === "both")),
    [guest],
  )

  const toTabItems = (list: readonly TabDef[]): TabItem[] =>
    list.map(t => {
      const key = `${t.place}:${t.id}`
      return {
        id: t.id,
        label: t.name,
        icon: <Icon name={t.icon} size={16} />,
        count: tabCounts?.[key] ?? tabCounts?.[t.id],
        tone: tabTones?.[key] ?? tabTones?.[t.id],
      }
    })

  const ichorTabItems = useMemo(() => toTabItems(ichorTabs), [ichorTabs, tabCounts, tabTones])
  const godTabItems = useMemo(() => toTabItems(godTabs), [godTabs, tabCounts, tabTones])
  const roomTabItems = useMemo(() => toTabItems(roomTabs), [roomTabs, tabCounts, tabTones])

  const trimmedQuery = query.trim()
  const hits = useMemo(() => {
    if (!trimmedQuery) return []
    return find(trimmedQuery, {
      guest,
      god: activeGod ? { id: activeGod.id, name: activeGod.name } : workspaces.length > 0,
      room: activeRoom ? { id: activeRoom.id, name: activeRoom.name } : rooms.length > 0,
    })
  }, [trimmedQuery, guest, activeGod, workspaces.length, activeRoom, rooms.length])

  useEffect(() => {
    setActiveIdx(0)
  }, [trimmedQuery])

  const openHit = (hit: SettingHit, chosenSpaceId?: string) => {
    if (hit.place === "ichor") {
      setQuery("")
      nav(settingsHash({ place: "ichor", tab: hit.tab, setting: hit.id }))
      return
    }
    if (hit.place === "god") {
      const targetId = chosenSpaceId ?? activeGod?.id ?? workspaces[0]?.id
      if (!targetId) return
      setQuery("")
      nav(settingsHash({ place: "god", spaceId: targetId, tab: hit.tab, setting: hit.id }))
      return
    }
    const targetRoomId = chosenSpaceId ?? activeRoom?.id ?? rooms[0]?.id
    if (!targetRoomId) return
    setQuery("")
    nav(settingsHash({ place: "room", spaceId: targetRoomId, tab: hit.tab, setting: hit.id }))
  }

  // Reveal, open enclosing folds, scroll to, focus and briefly mark a deep-linked setting.
  useEffect(() => {
    if (!setting) return
    let cancelled = false
    let markTimer: ReturnType<typeof setTimeout> | undefined
    let raf = 0

    const reveal = (triesLeft: number) => {
      if (cancelled) return
      const container = mainRef.current
      if (!container) return
      const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(setting)
        : setting.replace(/["\\]/g, "\\$&")
      const row = container.querySelector<HTMLElement>(`[data-setting="${escaped}"]`)
      if (!row) {
        if (triesLeft > 0) raf = requestAnimationFrame(() => reveal(triesLeft - 1))
        return
      }

      // Open any enclosing closed folds (e.g. "For developers").
      for (let cur: HTMLElement | null = row.parentElement; cur && container.contains(cur); cur = cur.parentElement) {
        if (cur.tagName === "DETAILS" && !(cur as HTMLDetailsElement).open) {
          ;(cur as HTMLDetailsElement).open = true
        }
      }

      const instant = reducedMotion() || POWER[prefs().strength] === 0
      try {
        row.scrollIntoView({ block: "center", behavior: instant ? "instant" : "smooth" })
      } catch {
        row.scrollIntoView({ block: "center" })
      }

      const focusTarget = row.querySelector<HTMLElement>(
        'input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]):not(.gk-tip-btn), [tabindex]:not([tabindex="-1"])',
      )
      if (focusTarget) {
        focusTarget.focus({ preventScroll: true })
      } else {
        if (!row.hasAttribute("tabindex")) row.setAttribute("tabindex", "-1")
        row.focus({ preventScroll: true })
      }

      row.setAttribute("data-marked", "true")
      markTimer = setTimeout(() => {
        row.removeAttribute("data-marked")
      }, 1800)
    }

    reveal(2)
    return () => {
      cancelled = true
      cancelAnimationFrame(raf)
      if (markTimer !== undefined) clearTimeout(markTimer)
    }
  }, [place, spaceId, effectiveTab, setting])

  const whoseLabel = place === "god"
    ? (activeGod?.name ?? "God")
    : place === "room"
      ? (activeRoom?.name ?? "Room")
      : "Ichor"

  // Phone back target from an open tab goes to that place's list (#settings, #w/ID/setup, #r/ID/setup).
  const tabBackHash = settingsHash({ place, spaceId })
  const tabBackText = place === "ichor" ? "Settings" : whoseLabel

  // On phone when viewing a specific God/Room's tab list (#w/ID/setup with no tab), show Back to all settings.
  const phoneSpaceList = !tab && (place === "god" || place === "room")

  const hasYou = Boolean(you && (you.text || (you.moves && you.moves.length > 0)))

  return (
    <div
      ref={frameRef}
      className={`st-frame${className ? ` ${className}` : ""}`}
      data-view={tab ? "tab" : "list"}
      data-place={place}
      data-space-list={phoneSpaceList || undefined}
      data-no-motion={noMotion || undefined}
    >
      <div className="st-layout">
      {/* SIDEBAR (desktop side rail; phone tab list when data-view="list") */}
      <aside className="st-rail" aria-label="Settings navigation">
        {phoneSpaceList && (
          <div className="st-phone-bar st-phone-only">
            <Button
              kind="quiet"
              icon={<Icon name="back" size={16} />}
              onClick={() => nav(settingsHash({ place: "ichor" }))}
            >
              All settings
            </Button>
          </div>
        )}
        {!phoneSpaceList && backTo && (
          <div className="st-phone-bar st-phone-only">
            <Button
              kind="quiet"
              icon={<Icon name="back" size={16} />}
              onClick={() => nav(backTo)}
            >
              {backLabel}
            </Button>
          </div>
        )}

        <div className="st-search-box">
          <input
            ref={searchRef}
            type="search"
            className="st-search-input"
            aria-label="Search settings"
            placeholder="Search settings..."
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => {
              if (e.key === "Escape") {
                if (query.length > 0) {
                  e.preventDefault()
                  e.stopPropagation()
                  setQuery("")
                }
                return
              }
              if (!hits.length) return
              if (e.key === "ArrowDown") {
                e.preventDefault()
                setActiveIdx(i => (i + 1) % hits.length)
              } else if (e.key === "ArrowUp") {
                e.preventDefault()
                setActiveIdx(i => (i - 1 + hits.length) % hits.length)
              } else if (e.key === "Enter") {
                e.preventDefault()
                const hit = hits[Math.min(activeIdx, hits.length - 1)]
                if (hit) openHit(hit)
              }
            }}
          />
          {query.length > 0 && (
            <Button
              kind="quiet"
              className="st-search-clear"
              aria-label="Clear search"
              onClick={() => {
                setQuery("")
                searchRef.current?.focus()
              }}
            >
              <Icon name="close" size={16} />
            </Button>
          )}
        </div>

        <div className="st-rail-scroll">
          {trimmedQuery ? (
            <div className="st-hits" role="region" aria-label="Search results">
              {hits.length === 0 ? (
                <p className="st-search-empty" role="status">
                  Nothing found for &ldquo;{trimmedQuery}&rdquo;.
                </p>
              ) : (
                <ul className="st-hit-list" role="listbox" aria-label="Matching settings">
                  {hits.map((hit, i) => {
                    const active = i === activeIdx
                    const needsGodPicker = hit.place === "god" && !activeGod && workspaces.length > 0
                    const needsRoomPicker = hit.place === "room" && !activeRoom && rooms.length > 0

                    if (needsGodPicker || needsRoomPicker) {
                      const list = needsGodPicker ? workspaces : rooms
                      const picKind = needsGodPicker ? "workspace" : "room"
                      return (
                        <li
                          key={hit.id}
                          className="st-hit-item"
                          data-active={active || undefined}
                          data-hit-id={hit.id}
                        >
                          <div className="st-hit-static" onMouseEnter={() => setActiveIdx(i)}>
                            <div className="st-hit-top">
                              <span className="st-hit-name">{hit.setting.name}</span>
                              <span className="st-hit-meta">
                                {hit.whose} · {hit.tabName}
                              </span>
                            </div>
                            <p className="st-hit-help">{hit.setting.help}</p>
                            <div className="st-hit-pickers" aria-label={`Choose for ${hit.setting.name}`}>
                              {list.map(sp => (
                                <Button
                                  key={sp.id}
                                  kind="quiet"
                                  size="sm"
                                  className="st-hit-pick"
                                  aria-label={`${hit.setting.name} in ${sp.name}`}
                                  onClick={() => openHit(hit, sp.id)}
                                >
                                  <SpacePic kind={picKind} space={sp} size={20} />
                                  <span className="st-hit-pick-name">{sp.name}</span>
                                </Button>
                              ))}
                            </div>
                          </div>
                        </li>
                      )
                    }

                    return (
                      <li
                        key={hit.id}
                        className="st-hit-item"
                        role="option"
                        aria-selected={active}
                        data-active={active || undefined}
                        data-hit-id={hit.id}
                      >
                        <button
                          type="button"
                          className="st-hit-btn"
                          onMouseEnter={() => setActiveIdx(i)}
                          onClick={() => openHit(hit)}
                        >
                          <span className="st-hit-top">
                            <span className="st-hit-name">{hit.setting.name}</span>
                            <span className="st-hit-meta">
                              {hit.whose} · {hit.tabName}
                            </span>
                          </span>
                          <span className="st-hit-help">{hit.setting.help}</span>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
          ) : (
            <>
              {/* Phone focused view for a single God/Room tab list */}
              {phoneSpaceList && activeGod && (
                <div className="st-phone-space-list st-phone-only">
                  <div className="st-space-banner">
                    <SpacePic kind="workspace" space={activeGod} size={32} />
                    <span className="st-space-banner-name">{activeGod.name}</span>
                  </div>
                  <Tabs
                    orientation="vertical"
                    allowReselect
                    label={`${activeGod.name} settings`}
                    items={godTabItems}
                    value=""
                    onChange={id => nav(settingsHash({ place: "god", spaceId: activeGod.id, tab: id }))}
                  />
                </div>
              )}

              {phoneSpaceList && activeRoom && (
                <div className="st-phone-space-list st-phone-only">
                  <div className="st-space-banner">
                    <SpacePic kind="room" space={activeRoom} size={32} />
                    <span className="st-space-banner-name">{activeRoom.name}</span>
                  </div>
                  <Tabs
                    orientation="vertical"
                    allowReselect
                    label={`${activeRoom.name} settings`}
                    items={roomTabItems}
                    value=""
                    onChange={id => nav(settingsHash({ place: "room", spaceId: activeRoom.id, tab: id }))}
                  />
                </div>
              )}

              {/* Full navigation list (always on desktop; on phone when at #settings) */}
              <div className={`st-nav-groups${phoneSpaceList ? " st-desktop-only" : ""}`}>
                <section className="st-nav-group" aria-label="Ichor">
                  <div className="st-group-head">
                    <img className="st-group-mark" src={mark} alt="" width={18} height={18} aria-hidden="true" />
                    <h2 className="st-group-title">Ichor</h2>
                  </div>
                  <Tabs
                    orientation="vertical"
                    allowReselect
                    label="Ichor settings"
                    items={ichorTabItems}
                    value={place === "ichor" ? effectiveTab : ""}
                    onChange={id => nav(settingsHash({ place: "ichor", tab: id }))}
                  />
                </section>

                {!guest && workspaces.length > 0 && (
                  <section className="st-nav-group st-nav-gods" aria-label="Gods">
                    <div className="st-group-head">
                      <h2 className="st-group-title">Gods</h2>
                      <span className="st-group-count gk-num">{workspaces.length}</span>
                    </div>
                    <ul className="st-god-list">
                      {workspaces.map(w => {
                        const open = place === "god" && spaceId === w.id
                        return (
                          <li key={w.id} className="st-god-entry" data-open={open || undefined}>
                            <button
                              type="button"
                              className="st-god-row"
                              aria-expanded={open}
                              aria-current={open ? "true" : undefined}
                              onClick={() => {
                                const targetTab = isNarrow() ? undefined : defaultTabFor("god", guest)
                                nav(settingsHash({ place: "god", spaceId: w.id, tab: targetTab }))
                              }}
                            >
                              <SpacePic kind="workspace" space={w} size={28} />
                              <span className="st-god-name">{w.name}</span>
                              <span className="st-god-chev" aria-hidden="true">
                                <Icon name="down" size={14} />
                              </span>
                            </button>
                            {open && (
                              <div className="st-god-tabs">
                                <Tabs
                                  orientation="vertical"
                                  allowReselect
                                  label={`${w.name} settings`}
                                  items={godTabItems}
                                  value={effectiveTab}
                                  onChange={id => nav(settingsHash({ place: "god", spaceId: w.id, tab: id }))}
                                />
                              </div>
                            )}
                          </li>
                        )
                      })}
                    </ul>
                  </section>
                )}

                {rooms.length > 0 && (
                  <section className="st-nav-group st-nav-rooms" aria-label="Rooms">
                    <div className="st-group-head">
                      <h2 className="st-group-title">Rooms</h2>
                      <span className="st-group-count gk-num">{rooms.length}</span>
                    </div>
                    <ul className="st-god-list">
                      {rooms.map(r => {
                        const open = place === "room" && spaceId === r.id
                        return (
                          <li key={r.id} className="st-god-entry" data-open={open || undefined}>
                            <button
                              type="button"
                              className="st-god-row"
                              aria-expanded={open}
                              aria-current={open ? "true" : undefined}
                              onClick={() => {
                                const targetTab = isNarrow() ? undefined : defaultTabFor("room", guest)
                                nav(settingsHash({ place: "room", spaceId: r.id, tab: targetTab }))
                              }}
                            >
                              <SpacePic kind="room" space={r} size={28} />
                              <span className="st-god-name">{r.name}</span>
                              <span className="st-god-chev" aria-hidden="true">
                                <Icon name="down" size={14} />
                              </span>
                            </button>
                            {open && (
                              <div className="st-god-tabs">
                                <Tabs
                                  orientation="vertical"
                                  allowReselect
                                  label={`${r.name} settings`}
                                  items={roomTabItems}
                                  value={effectiveTab}
                                  onChange={id => nav(settingsHash({ place: "room", spaceId: r.id, tab: id }))}
                                />
                              </div>
                            )}
                          </li>
                        )
                      })}
                    </ul>
                  </section>
                )}

                {archived && (
                  <div className="st-archived-wrap">
                    <SettingsFold title="Archived" className="st-archived-fold">
                      {archived}
                    </SettingsFold>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </aside>

      {/* MAIN CONTENT (always visible on desktop; visible on phone when data-view="tab") */}
      <div ref={mainRef} className="st-main" role="tabpanel" aria-label={tabDef ? `${whoseLabel} — ${tabDef.name}` : whoseLabel}>
        <div className="st-main-inner">
          <div className="st-phone-bar st-phone-only">
            <Button
              kind="quiet"
              icon={<Icon name="back" size={16} />}
              onClick={() => nav(tabBackHash)}
            >
              {tabBackText}
            </Button>
          </div>

          <header className="st-head">
            <div className="st-head-who">
              {place === "god" && activeGod ? (
                <SpacePic kind="workspace" space={activeGod} size={36} />
              ) : place === "room" && activeRoom ? (
                <SpacePic kind="room" space={activeRoom} size={36} />
              ) : (
                <img className="st-head-mark" src={mark} alt="" width={28} height={28} aria-hidden="true" />
              )}
              <div className="st-head-titles">
                <div className="st-head-place">{whoseLabel}</div>
                <h1 className="st-head-title">{tabDef?.name ?? whoseLabel}</h1>
              </div>
            </div>
            {tabDef?.what && <p className="st-head-what">{tabDef.what}</p>}
          </header>

          {hasYou && you && (
            <You
              title={you.title}
              text={you.text}
              moves={you.moves}
              onMove={you.onMove}
              busyId={you.busyId}
              disabled={you.disabled}
            />
          )}

          <div className="st-sections">{children}</div>

          {deep && (
            <SettingsFold title="For developers" className="st-deep-fold">
              <div className="st-sections">{deep}</div>
            </SettingsFold>
          )}
        </div>
      </div>
      </div>
    </div>
  )
}
