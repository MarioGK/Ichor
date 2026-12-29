/** The settings: at the side whose they are and their tabs, beside it one tab. On the phone first the list, then the tab. */
import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import type { Project } from "../../types.ts"
import { Button } from "../game/kit.tsx"
import { ArtIcon } from "../game/world.tsx"
import { useLiveSlice, type State } from "../live.ts"
import { usePush } from "../notify.tsx"
import { go, Icon, Tile } from "../ui.tsx"
import { findPlaces } from "./find.ts"
import { redirectLegacySettingsTab } from "./legacy-redirect.ts"
import { Space } from "./row.tsx"
import { useKept } from "./save.ts"
import { addressOf, roleOf, seesTab, type Place, type Seen, type Tab } from "./tab.ts"
import { primarySettings, tabs } from "./tabs.ts"
import { injectStyleOnce } from "../style-once.ts"
import settingsCss from "./settings.css" with { type: "text" }

injectStyleOnce("settings", settingsCss)

// The list and a tab fit beside each other from here on. The menu of the page takes 250 px of it.
const wideQuery = typeof matchMedia === "function" ? matchMedia("(min-width: 1000px)") : undefined
const useWide = () => useSyncExternalStore(f => { wideQuery?.addEventListener("change", f); return () => wideQuery?.removeEventListener("change", f) }, () => !!wideQuery?.matches, () => true)
const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name)

type Whose = { place: Place; p?: Project }
const spaceOf = (w: Whose) => w.p?.id
const Picture = ({ w, size }: { w: Whose; size: number }) => w.p ? <Tile kind="workspace" id={w.p.id} size={size} /> : <span className="st-all"><ArtIcon name="gear" size={Math.round(size * .62)} /></span>
const nameOf = (w: Whose) => w.p?.name ?? "You and all Gods"
const saysWhose = (w: Whose) => w.p ? "Only this God" : "Account, model rules and servers"

function TabLink({ t, w, seen, open }: { t: Tab; w: Whose; seen: Seen; open: boolean }) {
  const s = { ...seen, ...w }
  const summary = t.now?.(s) || t.what
  const mark = t.mark?.(s)
  return <li><a className="st-tab" href={`#${addressOf(w.place, spaceOf(w), t.id)}`} aria-current={open ? "page" : undefined}>
    <ArtIcon name={t.icon} size={18} />
    <span className="st-tab-body"><b>{t.name}</b><small>{summary}</small></span>
    {mark && <span className="st-tab-mark" data-tone={mark.tone} aria-label={mark.label ?? mark.text}>{mark.text}</span>}
  </a></li>
}

/** One owner of settings with its tabs, or only its name when another one is open. */
function Group({ w, seen, tab, open, wide }: { w: Whose; seen: Seen; tab?: string; open: boolean; wide: boolean }) {
  const s = { ...seen, ...w }, own = tabs.filter(t => t.place === w.place && seesTab(t, s))
  const primary = own.filter(t => primarySettings[w.place].has(t.id))
  const more = own.filter(t => !primarySettings[w.place].has(t.id))
  const advanced = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    if (open && more.some(t => t.id === tab) && advanced.current) advanced.current.open = true
  }, [open, tab])
  const links = (items: Tab[]) => <ul>{items.map(t => <TabLink key={t.id} t={t} w={w} seen={seen} open={t.id === tab} />)}</ul>
  if (!own.length) return null
  return <section className="st-group" data-open={open || undefined}>
    <a className="st-whose" href={`#${addressOf(w.place, spaceOf(w), open || !wide ? undefined : own[0]!.id)}`} aria-expanded={open}>
      <Picture w={w} size={32} /><span><b>{nameOf(w)}</b><small>{saysWhose(w)}</small></span>{!open && <Icon name="down" size={16} />}
    </a>
    {open && <>
      {links(primary)}
      {more.length > 0 && <details className="st-more" ref={advanced}>
        <summary>More settings <Icon name="down" size={16} /></summary>
        {links(more)}
      </details>}
    </>}
  </section>
}

function Hits({ query, seen, all, here, done }: { query: string; seen: Seen; all: Whose[]; here: Whose; done: () => void }) {
  // A setting that every God has shows for the open one, else once with all the Gods where it is really visible.
  const projects = here.place === "god"
    ? (here.p ? [here.p] : [])
    : all.flatMap(w => w.place === "god" && w.p ? [w.p] : [])
  const rows = findPlaces(tabs, query, seen, projects)
    .map(({ hit: h, places }) => ({ h, w: places.map((x): Whose => x.p ? { place: x.place, p: x.p } : { place: x.place }) }))
    .filter(x => x.w.length).slice(0, 30)
  if (!rows.length) return <p className="dim st-none" role="status">Nothing is called “{query.trim()}”. Try another word.</p>
  return <ul className="st-hits" aria-label="Found settings">{rows.map(({ h, w }) => {
    const to = (x: Whose) => `#${addressOf(x.place, spaceOf(x), h.tab.id, h.item?.id)}`
    const body = <><b>{h.item?.name ?? h.tab.name}</b><small>{h.item?.what ?? h.tab.what}</small></>
    return <li key={`${h.tab.place} ${h.tab.id} ${h.item?.id}`}>
      {w.length === 1 ? <a className="st-hit" href={to(w[0]!)} onClick={done}><em><Picture w={w[0]!} size={16} />{nameOf(w[0]!)} › {h.tab.name}</em>{body}</a>
        : <div className="st-hit"><em>Each God › {h.tab.name}</em>{body}<div className="orders">{w.map(x => <a key={spaceOf(x)} className="button" href={to(x)} onClick={done}><Picture w={x} size={18} />{nameOf(x)}</a>)}</div></div>}
    </li>
  })}</ul>
}

/** Brings the setting of the address into view and marks it for a moment. */
function useTarget(box: { current: HTMLElement | null }, key: string, target?: string) {
  useEffect(() => {
    if (!target) return
    let stop = false, off: ReturnType<typeof setTimeout> | undefined
    const end = Date.now() + 3_000
    const look = () => {
      const row = box.current?.querySelector<HTMLElement>(`[data-setting="${CSS.escape(target)}"]`)
      if (stop || (!row && Date.now() > end)) return
      if (!row) return void setTimeout(look, 50)
      for (let e = row.parentElement; e; e = e.parentElement) if (e instanceof HTMLDetailsElement) e.open = true
      row.scrollIntoView({ block: "center" })
      row.querySelector<HTMLElement>("input, select, textarea, .st-row > button, .gk-btn")?.focus({ preventScroll: true })
      row.dataset.marked = ""
      off = setTimeout(() => { delete row.dataset.marked }, 2_200)
    }
    look()
    return () => { stop = true; clearTimeout(off) }
  }, [key, target])
}

export function Settings({ place, p, tab, target }: Whose & { tab?: string; target?: string }) {
  const live = useLiveSlice(s => ({
    me: s.me,
    state: s.state,
    project: s.project,
    settings: s.settings,
    server: s.server,
    store: s.store,
    home: s.home,
    skillsWaiting: s.skillsWaiting,
    schedule: s.schedule,
    routine: s.routine,
    habit: s.habit,
    speech: s.speech,
  })), wide = useWide(), role = roleOf(live)
  useKept(); usePush()
  const [query, setQuery] = useState(""), list = useRef<HTMLElement>(null), box = useRef<HTMLDivElement>(null)
  const seen: Seen = { live: live as State, role, p }, here: Whose = { place, p }
  const own = tabs.filter(t => t.place === place && seesTab(t, seen))
  // A tab that is not there and one that is closed to this person say the same. The owner's "add" opens its sheet from the app.
  const gone = !!tab && !own.some(t => t.id === tab) && !(place === "ichor" && tab === "add" && role === "owner")
  const chosen = own.find(t => t.id === tab) ?? (wide && !gone ? own[0] : undefined)
  const all: Whose[] = [{ place: "ichor" },
    ...live.project.filter(x => !x.archived || x.id === p?.id).sort(byName).map(x => ({ place: "god" as const, p: x }))]
  const space = spaceOf(here), key = `${place}/${space}/${chosen?.id}`
  const redirectTo = redirectLegacySettingsTab(place, tab, space, role)
  useTarget(box, key, chosen?.id === tab ? target : undefined)
  useEffect(() => { if (!target) box.current?.scrollTo?.(0, 0) }, [key])
  useEffect(() => { if (redirectTo) go(redirectTo, true) }, [redirectTo])
  if (redirectTo) return null

  const listed = !wide && !chosen
  const back = !wide && chosen ? addressOf(place, space) : place === "ichor" ? "menu" : `w/${space}`
  const backSays = !wide && chosen ? "Back to settings list" : place === "ichor" ? "Back to the menu" : `Back to ${nameOf(here)}`
  const goBack = () => {
    // A tap on Safari may leave the field focused. Save its edit before leaving.
    const active = document.activeElement
    if (active instanceof HTMLElement && box.current?.contains(active)) active.blur()
    go(back, true)
  }
  const first = () => list.current?.querySelector<HTMLAnchorElement>(".st-hits a")
  const notHere = gone && <div className="st-none" role="status"><h2>That setting is not here</h2><p className="dim">Choose another one from the list.</p></div>
  const side = (wide || listed) && <nav className="st-side" ref={list} aria-label="Settings">
    <div className="st-search"><ArtIcon name="search" size={16} /><input type="search" value={query} placeholder="Find a setting" aria-label="Find a setting" enterKeyHint="search" autoComplete="off"
      onChange={e => setQuery(e.target.value)}
      onKeyDown={e => {
        if (e.key === "Escape" && query) { e.preventDefault(); e.stopPropagation(); setQuery("") }
        else if (e.key === "Enter" || e.key === "ArrowDown") { const a = first(); if (a) { e.preventDefault(); if (e.key === "Enter") a.click(); else a.focus() } }
      }} />{query && <button type="button" className="icon-button" aria-label="Clear" onClick={() => setQuery("")}><Icon name="close" size={14} /></button>}</div>
    <div className="st-side-scroll">
      {!wide && notHere}
      {query.trim() ? <Hits query={query} seen={seen} all={all} here={here} done={() => setQuery("")} />
        : <div className="st-groups">{(listed ? [here, ...all.filter(w => spaceOf(w) !== space)] : all).map(w => <Group key={spaceOf(w) ?? ""} w={w} seen={seen} tab={chosen?.id} open={spaceOf(w) === space} wide={wide} />)}</div>}
    </div>
  </nav>
  const View = chosen?.View
  return <div className="st-page">
    <header className="bar-top">
      <Button className="st-back" aria-label={backSays} title={backSays} icon={<Icon name="back" size={16} />} onClick={goBack}>Back</Button>
      <Picture w={here} size={32} />
      <div className="who"><h1>{chosen && !listed ? chosen.name : place === "ichor" ? "Settings" : nameOf(here)}</h1><small>{chosen && !listed ? place === "ichor" ? chosen.scope ?? "For all Gods" : `${nameOf(here)} · ${saysWhose(here)}` : saysWhose(here)}</small></div>
    </header>
    <div className="st-body">
      {side}
      {wide && notHere && <div className="page st-main">{notHere}</div>}
      {chosen && View && <div className="page st-main" ref={box} key={key} data-tab={chosen.id}>
        <Space.Provider value={`${place}/${space ?? ""}`}>
          <p className="st-lead">{chosen.what}</p>
          <div className="st-grid"><View p={p} /></div>
        </Space.Provider>
      </div>}
    </div>
  </div>
}
