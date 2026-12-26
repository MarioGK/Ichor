/** Shared War Table shell: command rail, locked status strip, mobile bottom deck, and helpers. */
import { bloom, esc, icon, type AnyUiIconName } from "../art.ts"
import type { LookData, LookQuest, PageId, Tone } from "../types.ts"

export const BASE = "/looks/first"

export type NavItem = {
  id: PageId
  label: string
  short: string
  icon: AnyUiIconName
  badge?: (d: LookData) => { text: string; tone?: Tone } | undefined
}

const RAIL_NAV: readonly NavItem[] = [
  { id: "start", label: "War Map", short: "Map", icon: "map", badge: d => ({ text: `${d.cities.length} cities` }) },
  {
    id: "chat",
    label: "Command Chat",
    short: "Chat",
    icon: "chat",
    badge: d => {
      const asks = d.messages.filter(m => m.ask).length
      return asks ? { text: `${asks} ask`, tone: "you" } : undefined
    },
  },
  {
    id: "quest",
    label: "Active Quest",
    short: "Quest",
    icon: "now",
    badge: d => ({ text: `#${d.quest.n}`, tone: "you" }),
  },
  { id: "board", label: "Quest Board", short: "Board", icon: "quests", badge: d => ({ text: `${d.quests.length}` }) },
  { id: "teach", label: "Teach Models", short: "Teach", icon: "model", badge: d => ({ text: `${d.jobs.length} rules` }) },
  { id: "settings", label: "Settings", short: "Setup", icon: "gear", badge: d => ({ text: `${d.settings.length}` }) },
  { id: "system", label: "Design System", short: "Sys", icon: "tune", badge: () => ({ text: "spec" }) },
]

const MOBILE_NAV: readonly PageId[] = ["start", "chat", "board", "teach", "settings"]

export function countByTone(quests: readonly LookQuest[]): Record<Tone, number> {
  const out: Record<Tone, number> = { you: 0, run: 0, wait: 0, done: 0, bad: 0 }
  for (const q of quests) out[q.tone] += 1
  return out
}

export function toneLabel(tone: Tone): string {
  switch (tone) {
    case "you": return "YOU"
    case "run": return "RUN"
    case "bad": return "STOPPED"
    case "wait": return "WAIT"
    case "done": return "LIVE"
  }
}

export function toneIcon(tone: Tone): AnyUiIconName {
  switch (tone) {
    case "you": return "you"
    case "run": return "now"
    case "bad": return "alert"
    case "wait": return "clock"
    case "done": return "check"
  }
}

export function pageTitle(page: PageId, d: LookData): string {
  switch (page) {
    case "start": return "WAR TABLE // MAP"
    case "chat": return `CHANNEL // ${d.god.name.toUpperCase()}`
    case "quest": return `DOSSIER // QUEST #${d.quest.n}`
    case "board": return "OPERATIONS // BOARD"
    case "settings": return "CONTROL DECK // SETTINGS"
    case "teach": return "DOCTRINE // TEACH MODELS"
    case "system": return "SPEC // WAR TABLE SYSTEM"
  }
}

export function shell(page: PageId, d: LookData, content: string): string {
  const counts = countByTone(d.quests)
  const deepseek = d.models.find(m => m.id === "deepseek")

  const railLinks = RAIL_NAV.map(item => {
    const active = item.id === page
    const b = item.badge?.(d)
    const badgeHtml = b
      ? `<span class="wt-rail-badge${b.tone ? ` is-${b.tone}` : ""}">${esc(b.text)}</span>`
      : ""
    return (
      `<a class="wt-rail-link${active ? " is-active" : ""}" href="${BASE}/${item.id}"${active ? ' aria-current="page"' : ""}>` +
      `<span class="wt-rail-ico">${icon(item.icon, 18)}</span>` +
      `<span class="wt-rail-txt">${esc(item.label)}</span>` +
      badgeHtml +
      `</a>`
    )
  }).join("")

  const mobileLinks = MOBILE_NAV.map(id => {
    const item = RAIL_NAV.find(n => n.id === id)!
    const active = id === page
    return (
      `<a class="wt-tab-link${active ? " is-active" : ""}" href="${BASE}/${id}"${active ? ' aria-current="page"' : ""}>` +
      `<span class="wt-tab-ico">${icon(item.icon, 18)}</span>` +
      `<span class="wt-tab-lbl">${esc(item.short)}</span>` +
      `</a>`
    )
  }).join("")

  return (
    `<div class="wt-shell">` +
    `<aside class="wt-rail" aria-label="Primary navigation">` +
    `<div class="wt-rail-head">` +
    `<a class="wt-brand" href="${BASE}/start">` +
    `<span class="wt-brand-bloom" aria-hidden="true">${bloom(28)}</span>` +
    `<span class="wt-brand-meta">` +
    `<span class="wt-brand-sys">ICHOR // WAR TABLE</span>` +
    `<span class="wt-brand-god">${esc(d.god.name)} <span class="wt-lvl">L${d.god.level}</span></span>` +
    `</span>` +
    `</a>` +
    `<p class="wt-rail-line">${esc(d.god.line)}</p>` +
    `</div>` +
    `<div class="wt-rail-kpis" aria-label="Live counts">` +
    `<a class="wt-kpi-chip is-you" href="${BASE}/quest"><span class="wt-kpi-n">${counts.you}</span><span class="wt-kpi-k">YOU</span></a>` +
    `<a class="wt-kpi-chip is-run" href="${BASE}/board"><span class="wt-kpi-n">${counts.run}</span><span class="wt-kpi-k">RUN</span></a>` +
    `<a class="wt-kpi-chip is-bad" href="${BASE}/board"><span class="wt-kpi-n">${counts.bad}</span><span class="wt-kpi-k">STOP</span></a>` +
    `</div>` +
    `<nav class="wt-rail-nav" aria-label="Pages">${railLinks}</nav>` +
    `<div class="wt-rail-foot">` +
    `<a class="wt-rail-compare" href="/looks">${icon("back", 16)}<span>Compare looks</span></a>` +
    `</div>` +
    `</aside>` +

    `<div class="wt-frame">` +
    `<header class="wt-status-strip">` +
    `<div class="wt-strip-left">` +
    `<a class="wt-strip-brand" href="${BASE}/start" aria-label="${esc(d.god.name)} map">` +
    `<span class="wt-strip-bloom" aria-hidden="true">${bloom(20)}</span>` +
    `<span class="wt-strip-god">${esc(d.god.name)}</span>` +
    `<span class="wt-strip-lvl">L${d.god.level}</span>` +
    `</a>` +
    `<span class="wt-strip-title">${esc(pageTitle(page, d))}</span>` +
    `</div>` +
    `<div class="wt-strip-right">` +
    `<a class="wt-strip-cell is-you" href="${BASE}/quest" title="Needs your decision">` +
    `<span class="wt-strip-num">${counts.you}</span><span class="wt-strip-lbl">YOU</span>` +
    `</a>` +
    `<a class="wt-strip-cell is-run" href="${BASE}/board" title="Running quests">` +
    `<span class="wt-strip-num">${counts.run}</span><span class="wt-strip-lbl">RUN</span>` +
    `</a>` +
    `<a class="wt-strip-cell is-bad wt-hide-sm" href="${BASE}/board" title="Stopped quests">` +
    `<span class="wt-strip-num">${counts.bad}</span><span class="wt-strip-lbl">STOP</span>` +
    `</a>` +
    (deepseek
      ? `<a class="wt-strip-cell wt-hide-sm" href="${BASE}/teach" title="DeepSeek quota left">` +
        `<span class="wt-strip-num">${deepseek.left}%</span><span class="wt-strip-lbl">DS</span>` +
        `</a>`
      : "") +
    `<a class="wt-strip-cell wt-strip-sys${page === "system" ? " is-active" : ""}" href="${BASE}/system" aria-label="Design system">` +
    `<span>SYS</span>` +
    `</a>` +
    `</div>` +
    `</header>` +

    `<main class="wt-main" id="wt-main">${content}</main>` +
    `</div>` +

    `<nav class="wt-tabbar" aria-label="Phone navigation">${mobileLinks}</nav>` +
    `</div>`
  )
}
