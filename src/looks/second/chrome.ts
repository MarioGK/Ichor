/** Shared layout chrome and typographic primitives for Night Chronicle (second look). */
import { bloom, esc, icon, questArt, type AnyUiIconName } from "../art.ts"
import type { LookData, LookQuest, PageId, Tone } from "../types.ts"

const DOCK_PAGES: readonly { id: PageId; label: string; glyph: AnyUiIconName }[] = [
  { id: "start", label: "Map", glyph: "map" },
  { id: "chat", label: "Chat", glyph: "chat" },
  { id: "quest", label: "Quest", glyph: "quests" },
  { id: "board", label: "Board", glyph: "list" },
  { id: "teach", label: "Teach", glyph: "tune" },
]

const DESK_PAGES: readonly { id: PageId; label: string; glyph: AnyUiIconName }[] = [
  { id: "start", label: "Map", glyph: "map" },
  { id: "chat", label: "Chat", glyph: "chat" },
  { id: "quest", label: "Quest", glyph: "quests" },
  { id: "board", label: "Board", glyph: "list" },
  { id: "teach", label: "Teach", glyph: "tune" },
  { id: "settings", label: "Settings", glyph: "gear" },
  { id: "system", label: "System", glyph: "note" },
]

export function href(page: PageId): string {
  return `/looks/second/${page}`
}

export function toneGlyph(tone: Tone): AnyUiIconName {
  switch (tone) {
    case "you":
      return "you"
    case "run":
      return "now"
    case "bad":
      return "alert"
    case "done":
      return "check"
    case "wait":
      return "clock"
  }
}

export function toneWord(tone: Tone): string {
  switch (tone) {
    case "you":
      return "Waits for you"
    case "run":
      return "Running"
    case "bad":
      return "Stopped"
    case "done":
      return "Live"
    case "wait":
      return "Queued"
  }
}

export function findQuest(d: LookData, n: number): LookQuest | undefined {
  return d.quests.find(q => q.n === n)
}

export function countByTone(quests: readonly LookQuest[]): Record<Tone, number> {
  const counts: Record<Tone, number> = { you: 0, run: 0, wait: 0, done: 0, bad: 0 }
  for (const q of quests) counts[q.tone]++
  return counts
}

/** Chronicle section with dedicated desktop left margin for time, numbers, and sigils. */
export function chapter(opts: {
  id?: string
  margin: string
  body: string
  tone?: Tone
  className?: string
}): string {
  const idAttr = opts.id ? ` id="${esc(opts.id)}"` : ""
  const toneAttr = opts.tone ? ` data-tone="${opts.tone}"` : ""
  const cls = opts.className ? `ch-band ${opts.className}` : "ch-band"
  return (
    `<section class="${cls}"${idAttr}${toneAttr}>` +
      `<aside class="ch-margin">${opts.margin}</aside>` +
      `<div class="ch-prose">${opts.body}</div>` +
    `</section>`
  )
}

/** Expandable quiet quest line that opens where it stands. */
export function questLine(q: LookQuest, opts: { actionLabel?: string; actionHref?: string; actionKind?: "gold" | "ship" | "retry" } = {}): string {
  const pct = q.parts > 0 ? Math.round((q.part / q.parts) * 100) : 0
  const action = opts.actionKind === "ship"
    ? `<button type="button" class="ch-btn ch-btn-gold" data-ship-quest="${q.n}">${icon("launch", 16)}<span>${esc(opts.actionLabel ?? "Ship live")}</span></button>`
    : opts.actionKind === "retry"
      ? `<button type="button" class="ch-btn ch-btn-danger" data-retry-quest="${q.n}">${icon("retry", 16)}<span>${esc(opts.actionLabel ?? "Try again")}</span></button>`
      : opts.actionHref
        ? `<a class="ch-btn ${opts.actionKind === "gold" ? "ch-btn-gold" : "ch-btn-quiet"}" href="${esc(opts.actionHref)}">${icon(opts.actionKind === "gold" ? "you" : "next", 16)}<span>${esc(opts.actionLabel ?? "Open")}</span></a>`
        : ""

  return (
    `<details class="ch-entry" data-tone="${q.tone}" data-city="${esc(q.city.toLowerCase())}" data-quest="${q.n}">` +
      `<summary class="ch-entry-head">` +
        `<span class="ch-sigil">${questArt(q, 28)}</span>` +
        `<span class="ch-entry-main">` +
          `<span class="ch-entry-title">${esc(q.title)}</span>` +
          `<span class="ch-entry-meta">` +
            `<span class="ch-num">#${q.n}</span>` +
            `<span class="ch-state" data-tone="${q.tone}">${icon(toneGlyph(q.tone), 14)}<span>${esc(q.state)}</span></span>` +
            `<span class="ch-sep" aria-hidden="true">/</span>` +
            `<span>${esc(q.city)}</span>` +
            `<span class="ch-sep" aria-hidden="true">/</span>` +
            `<span class="ch-num">${esc(q.left)}</span>` +
          `</span>` +
        `</span>` +
        `<span class="ch-entry-caret" aria-hidden="true">${icon("down", 16)}</span>` +
      `</summary>` +
      `<div class="ch-entry-body">` +
        `<p class="ch-plain">${esc(q.plain)}</p>` +
        `<div class="ch-entry-foot">` +
          `<div class="ch-progress-wrap">` +
            `<span class="ch-micro">Leader ${esc(q.leader)} · Part ${q.part} of ${q.parts}</span>` +
            `<span class="ch-vein" role="presentation"><span class="ch-vein-fill" data-tone="${q.tone}" style="transform:scaleX(${(pct / 100).toFixed(2)})"></span></span>` +
          `</div>` +
          `<div class="ch-actions">` +
            action +
            `<a class="ch-btn ch-btn-quiet" href="${href("quest")}">${icon("next", 16)}<span>Read quest</span></a>` +
          `</div>` +
        `</div>` +
      `</div>` +
    `</details>`
  )
}

/** Full Night Chronicle page wrapper with top bar, main reading canvas, and phone thumb dock. */
export function shell(page: PageId, d: LookData, content: string): string {
  const deskLinks = DESK_PAGES.map(item => {
    const cur = item.id === page ? ` aria-current="page"` : ""
    return `<a class="ch-nav-link" href="${href(item.id)}"${cur}>${icon(item.glyph, 16)}<span>${esc(item.label)}</span></a>`
  }).join("")

  const dockLinks = DOCK_PAGES.map(item => {
    const cur = item.id === page ? ` aria-current="page"` : ""
    return `<a class="ch-dock-link" href="${href(item.id)}"${cur}>${icon(item.glyph, 20)}<span>${esc(item.label)}</span></a>`
  }).join("")

  const settingsCur = page === "settings" ? ` aria-current="page"` : ""
  const systemCur = page === "system" ? ` aria-current="page"` : ""

  return (
    `<a class="ch-skip" href="#chronicle-main">Skip to chronicle</a>` +
    `<header class="ch-top">` +
      `<div class="ch-top-inner">` +
        `<a class="ch-brand" href="${href("start")}">` +
          `<span class="ch-bloom" aria-hidden="true">${bloom(24)}</span>` +
          `<span class="ch-brand-name">${esc(d.god.name)}</span>` +
          `<span class="ch-brand-lv">Lv ${d.god.level}</span>` +
        `</a>` +
        `<nav class="ch-desk-nav" aria-label="Pages">${deskLinks}</nav>` +
        `<div class="ch-top-utils">` +
          `<a class="ch-util-link" href="${href("settings")}"${settingsCur} aria-label="Settings">${icon("gear", 20)}</a>` +
          `<a class="ch-util-link" href="${href("system")}"${systemCur} aria-label="Design system">${icon("note", 20)}</a>` +
        `</div>` +
      `</div>` +
    `</header>` +
    `<main id="chronicle-main" class="ch-main" data-page="${page}">` +
      content +
    `</main>` +
    `<nav class="ch-dock" aria-label="Primary pages">${dockLinks}</nav>`
  )
}
