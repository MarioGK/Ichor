/** Search over everything of a workspace: trigger in the menu, Ctrl/Cmd+K, live results and navigation. */
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import type { Hit, HitKind } from "../search.ts"
import type { Project, Room } from "../types.ts"
import { addIsOpen, openAdd, parseRepoInput } from "./add.tsx"
import { onFound, order, useLive } from "./live.ts"
import { questPath } from "./quest.tsx"
import { go, Icon, short, Tile } from "./ui.tsx"

// --- Shared open/close state and jump signal ---

let isOpen = false
let restoreEl: HTMLElement | null = null
const openListeners = new Set<() => void>()
const subscribeOpen = (f: () => void) => (openListeners.add(f), () => void openListeners.delete(f))
const tellOpen = () => { for (const f of openListeners) f() }

let jumpSeq = 0
const jumpListeners = new Set<() => void>()
const subscribeJump = (f: () => void) => (jumpListeners.add(f), () => void jumpListeners.delete(f))
export const useJumpSeq = () => useSyncExternalStore(subscribeJump, () => jumpSeq)

function emitJump() {
  jumpSeq++
  for (const f of jumpListeners) f()
}

export function openSearch() {
  if (!isOpen) {
    restoreEl = document.activeElement instanceof HTMLElement ? document.activeElement : null
    isOpen = true
    tellOpen()
  }
}

export function closeSearch(restoreFocus = true) {
  if (!isOpen) return
  const target = restoreEl
  restoreEl = null
  isOpen = false
  tellOpen()
  if (restoreFocus && target && target.isConnected) {
    requestAnimationFrame(() => { if (target.isConnected) target.focus() })
  }
}

const isApple = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)

// --- Icons for search and each hit kind ---

const KIND_LABELS: Record<HitKind, string> = {
  quest: "Quests",
  task: "Tasks",
  result: "Results",
  message: "Messages",
  tavern: "Tavern",
  memory: "Memory",
}

const KIND_PATHS: Record<HitKind, string> = {
  quest: "M5 21V3 M5 4h14l-4 4.5 4 4.5H5",
  task: "M4 7h4v4H4z M12 9h8 M4 15h4v4H4z M12 17h8",
  result: "M12 2.5L21.5 12 12 21.5 2.5 12z M8.5 12.2l2.4 2.4 4.8-4.8",
  message: "M3 4h18v13h-9l-6 4v-4H3z",
  tavern: "M5 5h14v11H5z M8 9h8 M8 12.5h5 M9 16v4 M15 16v4",
  memory: "M12 3l8 9-8 9-8-9z M12 8.5v7 M8.5 12h7",
}

function SearchGlyph({ size = 16 }: { size?: number }) {
  return <svg className="icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
    <path d="M10.5 4a6.5 6.5 0 100 13 6.5 6.5 0 000-13z M15.5 15.5L20.5 20.5" />
  </svg>
}

function KindIcon({ kind, size = 15 }: { kind: HitKind; size?: number }) {
  return <svg className="icon search-kind-icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
    <path d={KIND_PATHS[kind]} />
  </svg>
}

/** One-line search button placed at the top of the menu rail. */
export function SearchTrigger() {
  return <div className="search-rail">
    <button type="button" className="search-trigger" onClick={openSearch} aria-label="Search">
      <SearchGlyph size={15} />
      <span>Search</span>
      <kbd className="search-kbd">{isApple ? "⌘K" : "Ctrl K"}</kbd>
    </button>
  </div>
}

/** Plain text snippet with highlighted `<mark>` ranges; never interprets HTML. */
function Snippet({ text, marks }: { text: string; marks: [number, number][] }) {
  if (!text) return null
  if (!marks.length) return <p className="search-snip">{text}</p>
  const parts: ReactNode[] = []
  let pos = 0
  for (let i = 0; i < marks.length; i++) {
    const [rawS, rawE] = marks[i]!
    const s = Math.max(pos, Math.min(text.length, rawS))
    const e = Math.max(s, Math.min(text.length, rawE))
    if (s > pos) parts.push(text.slice(pos, s))
    if (e > s) parts.push(<mark key={i}>{text.slice(s, e)}</mark>)
    pos = e
  }
  if (pos < text.length) parts.push(text.slice(pos))
  return <p className="search-snip">{parts}</p>
}

/** Global Ctrl+K / Cmd+K listener and modal search panel. */
export function SearchPanel({ project, room }: { project?: Project; room?: Room }) {
  const open = useSyncExternalStore(subscribeOpen, () => isOpen)
  const live = useLive()
  const guest = live.me?.role === "guest"
  const [query, setQuery] = useState("")
  const [searchAll, setSearchAll] = useState(false)
  const [hits, setHits] = useState<Hit[]>([])
  const [searching, setSearching] = useState(false)
  const [active, setActive] = useState(0)
  const [vvHeight, setVvHeight] = useState<number | undefined>()

  const inputRef = useRef<HTMLInputElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const askRef = useRef(0)
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const listboxId = useId()
  const baseOptId = useId()

  // Global Ctrl+K / Cmd+K works anywhere, including while typing in the composer, unless Add workspace is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") {
        if (addIsOpen()) return
        e.preventDefault()
        if (isOpen) {
          inputRef.current?.focus()
          inputRef.current?.select()
        } else {
          openSearch()
        }
      } else if (e.key === "Escape" && isOpen) {
        e.preventDefault()
        e.stopPropagation()
        closeSearch(true)
      }
    }
    addEventListener("keydown", onKey, true)
    return () => removeEventListener("keydown", onKey, true)
  }, [])

  // Focus input when opened and reset scope to current space.
  useEffect(() => {
    if (!open) return
    setSearchAll(false)
    const raf = requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
    return () => cancelAnimationFrame(raf)
  }, [open])

  // Track mobile virtual keyboard height via visualViewport while open.
  useEffect(() => {
    if (!open) { setVvHeight(undefined); return }
    const vv = window.visualViewport
    if (!vv) return
    const sync = () => setVvHeight(Math.round(vv.height))
    sync()
    vv.addEventListener("resize", sync)
    return () => vv.removeEventListener("resize", sync)
  }, [open])

  // Subscribe to search answers, dropping late ones whose `ask` no longer matches.
  useEffect(() => onFound(res => {
    if (res.ask !== askRef.current) return
    setHits(res.hits)
    setSearching(false)
    setActive(0)
  }), [])

  const canWiden = !guest && !!(room || project) && (live.project.filter(p => !p.archived).length + live.room.filter(r => !r.archived).length) > 1
  const scopeRoom = !guest && !searchAll ? room?.id : undefined
  const scopeProject = !guest && !searchAll && !room ? project?.id : undefined

  // Send debounced search (~120 ms) whenever query, scope, or connection changes while open.
  useEffect(() => {
    clearTimeout(timerRef.current)
    if (!open) return
    const trimmed = query.trim()
    if (!trimmed) {
      askRef.current++
      setHits([])
      setSearching(false)
      setActive(0)
      return
    }
    if (live.state !== "open") {
      setSearching(false)
      return
    }
    setSearching(true)
    timerRef.current = setTimeout(() => {
      const ask = ++askRef.current
      const payload: { ask: number; text: string; project?: string; room?: string } = { ask, text: trimmed }
      if (scopeRoom) payload.room = scopeRoom
      else if (scopeProject) payload.project = scopeProject
      if (!order("search", payload)) setSearching(false)
    }, 120)
    return () => clearTimeout(timerRef.current)
  }, [open, query, live.state, scopeRoom, scopeProject])

  // Group hits by kind in order of first appearance so the highest-ranked hit is always first.
  const { groups, flat } = useMemo(() => {
    const byKind = new Map<HitKind, Hit[]>()
    for (const h of hits) {
      let arr = byKind.get(h.kind)
      if (!arr) byKind.set(h.kind, arr = [])
      arr.push(h)
    }
    const grouped: { kind: HitKind; items: { hit: Hit; index: number }[] }[] = []
    const ordered: Hit[] = []
    for (const [kind, list] of byKind) {
      const items = list.map(hit => {
        const index = ordered.length
        ordered.push(hit)
        return { hit, index }
      })
      grouped.push({ kind, items })
    }
    return { groups: grouped, flat: ordered }
  }, [hits])

  // Owner action row: "Add a workspace" when empty or matching add/workspace/repository, or "Add OWNER/NAME" for an address.
  const addRow = useMemo(() => {
    if (guest) return
    const t = query.trim()
    if (!t) return { title: "Add a workspace", subtitle: "Connect a repository and start its God", prefill: undefined as string | undefined }
    const repo = parseRepoInput(t)
    if (repo) return { title: `Add ${repo.label}`, subtitle: "Look at this repository and add it as a workspace", prefill: t }
    const words = t.toLowerCase().split(/\s+/).filter(Boolean)
    const primary = ["add", "workspace", "repository"]
    const matchesWord = (w: string) => primary.some(k => k.startsWith(w) || (w.length >= 3 && k.includes(w)))
    if (words.length > 0 && words.length <= 4 && words.every(w => (w === "a" ? words.length > 1 : matchesWord(w))) && words.some(matchesWord)) {
      return { title: "Add a workspace", subtitle: "Connect a repository and start its God", prefill: undefined as string | undefined }
    }
    return
  }, [guest, query])

  const totalOptions = flat.length + (addRow ? 1 : 0)
  const addIndex = addRow ? flat.length : -1

  // Keep active index in bounds and scrolled into view.
  const safeActive = totalOptions ? Math.min(active, totalOptions - 1) : -1
  const activeOptionId = safeActive >= 0 ? `${baseOptId}-${safeActive}` : undefined

  useEffect(() => {
    if (!open || !activeOptionId) return
    document.getElementById(activeOptionId)?.scrollIntoView({ block: "nearest" })
  }, [open, activeOptionId])

  const projectNames = useMemo(() => new Map(live.project.map(p => [p.id, p.name])), [live.project])
  const roomNames = useMemo(() => new Map(live.room.map(r => [r.id, r.name])), [live.room])

  const choose = (hit: Hit) => {
    let dest = ""
    if (hit.kind === "message") {
      dest = hit.room ? `r/${hit.room}/chat/${hit.id}` : `w/${hit.project}/chat/${hit.id}`
    } else if (hit.kind === "quest" || hit.kind === "task" || hit.kind === "result") {
      const qid = hit.quest ?? hit.id
      if (guest) {
        dest = `r/${hit.room}/board/${qid}`
      } else {
        const q = live.quest.find(x => x.id === qid)
        const r = hit.room ? live.room.find(x => x.id === hit.room) : undefined
        const base = q ? questPath(q, r) : hit.room ? `r/${hit.room}/quest/${qid}` : `w/${hit.project}/quest/${qid}`
        if (hit.kind === "task") {
          dest = `${base}/task/${encodeURIComponent(hit.id)}`
        } else if (hit.kind === "result") {
          dest = hit.id.startsWith("task:")
            ? `${base}/task/${encodeURIComponent(hit.id.slice(5))}`
            : `${base}/result`
        } else if (q?.plan?.summary && query.trim() && q.plan.summary.toLowerCase().includes(query.trim().toLowerCase()) && ![q.title, q.goal, ...(q.words ?? [])].some(s => s.toLowerCase().includes(query.trim().toLowerCase()))) {
          dest = `${base}/plan`
        } else {
          dest = base
        }
      }
    } else if (hit.kind === "tavern") {
      dest = `w/${hit.project}/tavern/${hit.id}`
    } else if (hit.kind === "memory") {
      const leaderId = hit.leader ?? live.leader.find(l => l.project === hit.project && (l.memory.some(m => m.id === hit.id) || l.skills.some(s => s.id === hit.id)))?.id
      dest = leaderId ? `w/${hit.project}/leaders/${leaderId}` : `w/${hit.project}/setup`
    }
    closeSearch(false)
    if (dest) {
      go(dest)
      emitJump()
    }
  }

  if (!open) return null

  const trimmed = query.trim()
  const disconnected = live.state !== "open"
  const currentScopeName = room ? room.name : project?.name ?? ""
  const placeholder = guest
    ? (live.room.length === 1 ? `Search ${live.room[0]!.name}` : "Search your rooms")
    : searchAll ? "Search all workspaces" : room ? `Search ${room.name}` : project ? `Search ${project.name}` : "Search workspaces"

  const placeLabel = (h: Hit) => h.room ? (roomNames.get(h.room) ?? "Room") : (projectNames.get(h.project) ?? "")

  const chooseAdd = () => {
    const prefill = addRow?.prefill
    closeSearch(false)
    openAdd(prefill)
  }

  const onInputKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      if (!totalOptions) return
      e.preventDefault()
      setActive(i => (i + 1) % totalOptions)
    } else if (e.key === "ArrowUp") {
      if (!totalOptions) return
      e.preventDefault()
      setActive(i => (i - 1 + totalOptions) % totalOptions)
    } else if (e.key === "Enter") {
      if (safeActive >= 0 && safeActive < flat.length && flat[safeActive]) {
        e.preventDefault()
        choose(flat[safeActive]!)
      } else if (addRow && safeActive === addIndex) {
        e.preventDefault()
        chooseAdd()
      }
    } else if (e.key === "Escape") {
      e.preventDefault()
      e.stopPropagation()
      closeSearch(true)
    }
  }

  return <div className="search-back" onMouseDown={e => { if (e.target === e.currentTarget) closeSearch(true) }}>
    <div
      ref={panelRef}
      className="search-panel"
      role="dialog"
      aria-modal="true"
      aria-label="Search"
      style={vvHeight ? { ["--search-vh" as string]: `${vvHeight}px` } : undefined}
    >
      <div className="search-head">
        <SearchGlyph size={17} />
        <input
          ref={inputRef}
          autoFocus
          className="search-input"
          type="text"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={totalOptions > 0}
          aria-controls={listboxId}
          aria-activedescendant={activeOptionId}
          aria-label="Search"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          maxLength={200}
          placeholder={placeholder}
          value={query}
          onChange={e => setQuery(e.target.value)}
          onKeyDown={onInputKey}
        />
        {query && <button type="button" className="icon-button search-clear" aria-label="Clear search" onClick={() => { setQuery(""); inputRef.current?.focus() }}><Icon name="close" size={15} /></button>}
        <button type="button" className="quiet search-close" onClick={() => closeSearch(true)}>Close</button>
      </div>

      {canWiden && <div className="search-scope" role="group" aria-label="Search scope">
        <button type="button" aria-pressed={!searchAll} onClick={() => { setSearchAll(false); inputRef.current?.focus() }}><span>{currentScopeName}</span></button>
        <button type="button" aria-pressed={searchAll} onClick={() => { setSearchAll(true); inputRef.current?.focus() }}>All workspaces</button>
      </div>}

      <div className="search-body">
        {disconnected && <p className="search-status search-offline" role="status">No connection. Search works again when Ichor reconnects.</p>}
        {!disconnected && !trimmed && <p className="search-status">{guest ? "Type to search messages and quests in your rooms." : "Type to search messages, quests, tasks, results, tavern and memory. Try q12 for a quest number."}</p>}
        {!disconnected && trimmed && searching && !totalOptions && <p className="search-status" role="status">Searching…</p>}
        {!disconnected && trimmed && !searching && !totalOptions && <p className="search-status" role="status">Nothing found for “{trimmed}”.</p>}

        {totalOptions > 0 && <>
          {searching && !disconnected && <p className="search-updating" role="status">Searching…</p>}
          <div id={listboxId} className="search-results" role="listbox" aria-label="Search results">
            {groups.map(g => {
              const labelId = `${baseOptId}-g-${g.kind}`
              return <div key={g.kind} className="search-group" role="group" aria-labelledby={labelId}>
                <div id={labelId} className="search-group-head" role="presentation">
                  <KindIcon kind={g.kind} size={14} />
                  <span>{KIND_LABELS[g.kind]}</span>
                  <small>{g.items.length}</small>
                </div>
                {g.items.map(({ hit, index }) => {
                  const selected = index === safeActive
                  const titleText = hit.kind === "quest" && hit.n !== undefined ? `Quest ${hit.n}: ${hit.title}` : hit.title
                  const place = placeLabel(hit)
                  return <div
                    key={`${hit.kind}:${hit.project}:${hit.id}:${index}`}
                    id={`${baseOptId}-${index}`}
                    className="search-hit"
                    role="option"
                    aria-selected={selected}
                    data-active={selected || undefined}
                    onMouseMove={() => { if (active !== index) setActive(index) }}
                    onClick={() => choose(hit)}
                  >
                    <KindIcon kind={hit.kind} size={15} />
                    <div className="search-hit-main">
                      <div className="search-hit-top">
                        <b className="search-hit-title">{titleText}</b>
                        <span className="search-hit-meta">
                          {(hit.kind === "task" || hit.kind === "result") && hit.n !== undefined && <span>Q{hit.n}</span>}
                          {place && <span className="search-hit-place">{!hit.room && hit.project && <Tile kind="workspace" id={hit.project} size={16} surface={selected ? "raise" : "ground"} />}<span>{place}</span></span>}
                          {hit.at > 0 && <time>{short(hit.at)}</time>}
                        </span>
                      </div>
                      <Snippet text={hit.text} marks={hit.marks} />
                    </div>
                  </div>
                })}
              </div>
            })}
            {addRow && <div className={flat.length > 0 ? "search-group search-add-row" : "search-group"}>
              <div
                id={`${baseOptId}-${addIndex}`}
                className="search-hit"
                role="option"
                aria-selected={safeActive === addIndex}
                data-active={safeActive === addIndex || undefined}
                onMouseMove={() => { if (active !== addIndex) setActive(addIndex) }}
                onClick={chooseAdd}
              >
                <Icon name="plus" size={15} />
                <div className="search-hit-main">
                  <div className="search-hit-top">
                    <b className="search-hit-title">{addRow.title}</b>
                  </div>
                  <p className="search-snip">{addRow.subtitle}</p>
                </div>
              </div>
            </div>}
          </div>
        </>}
      </div>
    </div>
  </div>
}
