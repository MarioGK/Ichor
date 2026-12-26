/** Page renderers for the third candidate look: Living Realm. */
import {
  angelArt,
  beingArt,
  bloom,
  citadelArt,
  cityArt,
  esc,
  icon,
  questArt,
  type AnyUiIconName,
} from "../art.ts"
import type {
  LookCity,
  LookData,
  LookJob,
  LookLeader,
  LookMessage,
  LookModel,
  LookProof,
  LookQuest,
  LookSetting,
  LookTask,
  PageId,
  Tone,
} from "../types.ts"

const BASE = "/looks/third"

const NAV_ITEMS: readonly { id: PageId; label: string; short: string; icon: AnyUiIconName; dock: boolean }[] = [
  { id: "start", label: "Realm Map", short: "Map", icon: "map", dock: true },
  { id: "chat", label: "God Chat", short: "Chat", icon: "chat", dock: true },
  { id: "quest", label: "Quest #42", short: "Quest", icon: "quests", dock: false },
  { id: "board", label: "Quest Board", short: "Board", icon: "list", dock: true },
  { id: "teach", label: "Teach Models", short: "Teach", icon: "model", dock: true },
  { id: "settings", label: "Settings", short: "Setup", icon: "gear", dock: true },
  { id: "system", label: "Design System", short: "System", icon: "effects", dock: false },
]

function toneLabel(tone: Tone): string {
  switch (tone) {
    case "you":
      return "Waits on you"
    case "run":
      return "Running"
    case "wait":
      return "Queued"
    case "done":
      return "Live"
    case "bad":
      return "Stopped"
  }
}

function toneIcon(tone: Tone): AnyUiIconName {
  switch (tone) {
    case "you":
      return "you"
    case "run":
      return "now"
    case "wait":
      return "clock"
    case "done":
      return "check"
    case "bad":
      return "alert"
  }
}

function counts(d: LookData) {
  let you = 0
  let run = 0
  let bad = 0
  let wait = 0
  let done = 0
  for (const q of d.quests) {
    if (q.tone === "you") you++
    else if (q.tone === "run") run++
    else if (q.tone === "bad") bad++
    else if (q.tone === "wait") wait++
    else done++
  }
  const asks = d.messages.filter(m => m.ask).length
  return { you, run, bad, wait, done, asks, total: d.quests.length }
}

function findQuest(d: LookData, n: number): LookQuest | undefined {
  return d.quests.find(q => q.n === n)
}

function findModel(d: LookData, id: string): LookModel | undefined {
  return d.models.find(m => m.id === id)
}

function progressSteps(part: number, parts: number, tone: Tone): string {
  const total = Math.max(1, parts)
  const segs: string[] = []
  for (let i = 0; i < total; i++) {
    const filled = i < part
    segs.push(`<span class="lr-seg${filled ? " is-lit" : ""}" data-tone="${tone}"></span>`)
  }
  return `<span class="lr-meter" aria-label="${part} of ${total} parts done">${segs.join("")}</span>`
}

function navBadge(d: LookData, id: PageId): string {
  const c = counts(d)
  if (id === "chat" && c.asks > 0) {
    return `<span class="lr-badge" data-tone="you">${c.asks}</span>`
  }
  if (id === "board" && c.you > 0) {
    return `<span class="lr-badge" data-tone="you">${c.you}</span>`
  }
  if (id === "quest") {
    return `<span class="lr-badge" data-tone="you">!</span>`
  }
  return ""
}

function shell(
  d: LookData,
  page: PageId,
  sceneHtml: string,
  sheetHtml: string,
  opts: { sheetLabel?: string; mapPage?: boolean } = {},
): string {
  const c = counts(d)
  const desktopNav = NAV_ITEMS.map(item => {
    const active = item.id === page
    return `<a class="lr-rail-link${active ? " is-active" : ""}" href="${BASE}/${item.id}"${active ? ' aria-current="page"' : ""}>` +
      `<span class="lr-rail-ic">${icon(item.icon, 18)}</span>` +
      `<span class="lr-rail-label">${esc(item.label)}</span>` +
      `${navBadge(d, item.id)}` +
      `</a>`
  }).join("")

  const dockNav = NAV_ITEMS.filter(item => item.dock).map(item => {
    const active = item.id === page || (page === "quest" && item.id === "board")
    return `<a class="lr-dock-link${active ? " is-active" : ""}" href="${BASE}/${item.id}"${active ? ' aria-current="page"' : ""}>` +
      `<span class="lr-dock-ic">${icon(item.icon, 20)}${navBadge(d, item.id)}</span>` +
      `<span class="lr-dock-label">${esc(item.short)}</span>` +
      `</a>`
  }).join("")

  const sheetStopTitle = opts.sheetLabel ?? "Adjust realm sheet"

  return (
    `<div class="lr-app" data-page="${page}" data-stop="mid"${opts.mapPage ? ' data-map-page="true"' : ""}>` +
      `<aside class="lr-world" aria-label="Living realm">` +
        `<header class="lr-realm-bar">` +
          `<a class="lr-brand" href="${BASE}/start">` +
            `<span class="lr-brand-mark">${bloom(28)}</span>` +
            `<span class="lr-brand-text">` +
              `<span class="lr-brand-name">${esc(d.god.name)}</span>` +
              `<span class="lr-brand-sub">Lv ${d.god.level}</span>` +
            `</span>` +
          `</a>` +
          `<div class="lr-realm-actions">` +
            `<a class="lr-pulse-chip" data-tone="you" href="${BASE}/chat#ask" aria-label="${c.you} quests wait on you">` +
              `<span class="lr-ic">${icon("you", 15)}</span>` +
              `<span class="lr-num">${c.you}</span>` +
              `<span class="lr-pulse-word">you</span>` +
            `</a>` +
            `<a class="lr-sys-btn${page === "system" ? " is-active" : ""}" href="${BASE}/system"${page === "system" ? ' aria-current="page"' : ""} aria-label="Design system">` +
              `<span class="lr-ic">${icon("effects", 17)}</span>` +
              `<span class="lr-sys-word">System</span>` +
            `</a>` +
          `</div>` +
        `</header>` +
        `<div class="lr-stage">${sceneHtml}</div>` +
        `<nav class="lr-rail-nav" aria-label="Realm pages">${desktopNav}</nav>` +
      `</aside>` +
      `<main class="lr-sheet" id="lr-sheet">` +
        `<div class="lr-sheet-ridge">` +
          `<button type="button" class="lr-sheet-handle" data-sheet-toggle aria-label="${esc(sheetStopTitle)}" aria-expanded="false">` +
            `<span class="lr-grip" aria-hidden="true"></span>` +
            `<span class="lr-handle-text" data-sheet-label>${esc(sheetStopTitle)}</span>` +
          `</button>` +
        `</div>` +
        `<div class="lr-sheet-body">${sheetHtml}</div>` +
      `</main>` +
      `<nav class="lr-dock" aria-label="Primary navigation">${dockNav}</nav>` +
    `</div>`
  )
}

function sceneHeader(
  artHtml: string,
  eyebrow: string,
  title: string,
  plain: string,
  statsHtml = "",
  extraClass = "",
): string {
  return (
    `<section class="lr-scene${extraClass ? " " + extraClass : ""}">` +
      `<div class="lr-scene-art" aria-hidden="true">${artHtml}</div>` +
      `<div class="lr-scene-plate">` +
        `<p class="lr-eyebrow">${esc(eyebrow)}</p>` +
        `<h1 class="lr-scene-title">${esc(title)}</h1>` +
        `<p class="lr-scene-plain">${esc(plain)}</p>` +
        `${statsHtml ? `<div class="lr-scene-stats">${statsHtml}</div>` : ""}` +
      `</div>` +
    `</section>`
  )
}

function statPill(tone: Tone, text: string, iconName?: AnyUiIconName): string {
  return `<span class="lr-stat-pill" data-tone="${tone}">${iconName ? `<span class="lr-ic">${icon(iconName, 14)}</span>` : ""}<span>${esc(text)}</span></span>`
}

function questPiece(q: LookQuest, opts: { actionLabel?: string; actionHref?: string; compact?: boolean } = {}): string {
  const href = opts.actionHref ?? `${BASE}/quest`
  const actLabel =
    opts.actionLabel ??
    (q.tone === "you"
      ? q.n === 42
        ? "Answer"
        : "Ship live"
      : q.tone === "bad"
        ? "Inspect"
        : "Open")

  return (
    `<article class="lr-piece lr-qcard${opts.compact ? " is-compact" : ""}" data-tone="${q.tone}" data-quest="${q.n}">` +
      `<div class="lr-qcard-top">` +
        `<div class="lr-qcard-sigil" aria-hidden="true">${questArt(q, opts.compact ? 38 : 48)}</div>` +
        `<div class="lr-qcard-head">` +
          `<div class="lr-qcard-meta">` +
            `<span class="lr-qnum">#${q.n}</span>` +
            `<span class="lr-state-tag" data-tone="${q.tone}">${icon(toneIcon(q.tone), 13)}<span>${esc(q.state)}</span></span>` +
            `<span class="lr-city-tag">${esc(q.city)}</span>` +
          `</div>` +
          `<h3 class="lr-qcard-title"><a class="lr-qcard-link" href="${BASE}/quest">${esc(q.title)}</a></h3>` +
        `</div>` +
      `</div>` +
      `<p class="lr-qcard-plain">${esc(q.plain)}</p>` +
      `<div class="lr-qcard-foot">` +
        `<div class="lr-qcard-info">` +
          `${progressSteps(q.part, q.parts, q.tone)}` +
          `<span class="lr-meta-text"><span class="lr-num">${q.part}/${q.parts}</span> · ${esc(q.leader)} · ${esc(q.left)}</span>` +
        `</div>` +
        `<a class="lr-btn${q.tone === "you" ? " lr-btn-gold" : q.tone === "bad" ? " lr-btn-crimson" : " lr-btn-steel"}" href="${href}">` +
          `<span>${esc(actLabel)}</span>` +
        `</a>` +
      `</div>` +
    `</article>`
  )
}

function atlasHtml(d: LookData): string {
  const defaultCity: LookCity = d.cities.find(c => c.tone === "you") ?? d.cities[0]!

  const roads = d.cities.map(c => {
    const active = c.id === defaultCity.id
    return (
      `<line class="lr-road${active ? " is-active" : ""}" data-tone="${c.tone}" data-road-city="${esc(c.id)}" ` +
      `x1="50" y1="50" x2="${c.x}" y2="${c.y}" />`
    )
  }).join("")

  const nodes = d.cities.map(c => {
    const active = c.id === defaultCity.id
    return (
      `<button type="button" class="lr-city${active ? " is-active" : ""}" ` +
        `style="left:${c.x}%;top:${c.y}%" ` +
        `data-tone="${c.tone}" data-city-btn="${esc(c.id)}" ` +
        `data-city-name="${esc(c.name)}" data-city-note="${esc(c.note)}" ` +
        `data-city-state="${esc(toneLabel(c.tone))}" data-city-count="${c.quests.length}" ` +
        `aria-pressed="${active ? "true" : "false"}">` +
        `<span class="lr-city-art" aria-hidden="true">${cityArt(c.stage, 30)}</span>` +
        `<span class="lr-city-plate">` +
          `<span class="lr-city-name">${esc(c.name)}</span>` +
          `<span class="lr-city-count lr-num">${c.quests.length}</span>` +
        `</span>` +
      `</button>`
    )
  }).join("")

  return (
    `<section class="lr-atlas-wrap" aria-label="Realm Atlas">` +
      `<div class="lr-atlas">` +
        `<svg class="lr-roads" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">${roads}</svg>` +
        `<div class="lr-citadel" style="left:50%;top:50%">` +
          `<span class="lr-citadel-art" aria-hidden="true">${citadelArt(d.citadel, 74)}</span>` +
          `<span class="lr-citadel-plate">${esc(d.god.name)}</span>` +
        `</div>` +
        `${nodes}` +
      `</div>` +
      `<div class="lr-city-bar" data-city-readout data-tone="${defaultCity.tone}">` +
        `<div class="lr-city-bar-copy">` +
          `<span class="lr-city-bar-title" data-readout-name>${esc(defaultCity.name)} · ${defaultCity.quests.length} quests</span>` +
          `<span class="lr-city-bar-note" data-readout-note>${esc(defaultCity.note)}</span>` +
        `</div>` +
      `</div>` +
    `</section>`
  )
}

/** 1. START: Calm realm map + what waits for you + wish bar + what runs now. */
export function startPage(d: LookData): string {
  const c = counts(d)
  const youQuests = d.quests.filter(q => q.tone === "you")
  const runQuests = d.quests.filter(q => q.tone === "run")
  const badQuests = d.quests.filter(q => q.tone === "bad")

  const scene =
    atlasHtml(d) +
    `<div class="lr-world-summary">` +
      `<p class="lr-world-line">${esc(d.god.line)}</p>` +
      `<div class="lr-scene-stats">` +
        `${statPill("you", `${c.you} wait on you`, "you")}` +
        `${statPill("run", `${c.run} running`, "now")}` +
        `${statPill("bad", `${c.bad} stopped`, "alert")}` +
        `${statPill("done", `${c.done} live`, "check")}` +
      `</div>` +
    `</div>`

  const sheet =
    `<section class="lr-block" aria-labelledby="lr-you-head">` +
      `<div class="lr-block-head">` +
        `<h1 class="lr-h2" id="lr-you-head" data-tone="you">${icon("you", 18)}<span>Waiting on you</span></h1>` +
        `<span class="lr-count-pill" data-tone="you">${c.you} calls</span>` +
      `</div>` +
      `<div class="lr-stack">` +
        `${youQuests
          .map(q =>
            questPiece(q, {
              actionLabel: q.n === 42 ? "Choose now" : "Ship live",
              actionHref: q.n === 42 ? `${BASE}/chat#ask` : `${BASE}/quest`,
            }),
          )
          .join("")}` +
      `</div>` +
    `</section>` +
    `<section class="lr-block lr-wish-block" aria-labelledby="lr-wish-head">` +
      `<div class="lr-block-head">` +
        `<h2 class="lr-h2" id="lr-wish-head">${icon("send", 17)}<span>Send a wish to ${esc(d.god.name)}</span></h2>` +
      `</div>` +
      `<form class="lr-wish-form" data-wish-form data-draft-key="lr-third-wish">` +
        `<label class="lr-sr" for="lr-wish-input">Write a wish for ${esc(d.god.name)}</label>` +
        `<input id="lr-wish-input" class="lr-input" type="text" name="wish" placeholder="What should ${esc(d.god.name)} build or fix next?" autocomplete="off" />` +
        `<button type="submit" class="lr-btn lr-btn-crimson">${icon("send", 16)}<span>Send</span></button>` +
      `</form>` +
      `<div class="lr-wish-feed" data-wish-feed aria-live="polite"></div>` +
    `</section>` +
    `<section class="lr-block" aria-labelledby="lr-run-head">` +
      `<div class="lr-block-head">` +
        `<h2 class="lr-h2" id="lr-run-head">${icon("now", 17)}<span>At the forge now</span></h2>` +
        `<a class="lr-inline-action" href="${BASE}/board">All ${c.total} quests</a>` +
      `</div>` +
      `<div class="lr-grid-2">${runQuests.map(q => questPiece(q, { compact: true })).join("")}</div>` +
    `</section>` +
    (badQuests.length
      ? `<section class="lr-block" aria-labelledby="lr-bad-head">` +
          `<div class="lr-block-head">` +
            `<h2 class="lr-h2" id="lr-bad-head" data-tone="bad">${icon("alert", 17)}<span>Stopped on check</span></h2>` +
          `</div>` +
          `<div class="lr-stack">${badQuests.map(q => questPiece(q, { actionLabel: "Inspect #33", compact: true })).join("")}</div>` +
        `</section>`
      : "") +
    `<section class="lr-block lr-quick-row" aria-label="Quick moves">` +
      `<a class="lr-piece lr-jump-card" href="${BASE}/teach">` +
        `<span class="lr-jump-ic">${icon("model", 22)}</span>` +
        `<span class="lr-jump-copy"><strong>Teach model playbook</strong><span>Keep DeepSeek on daily runs, save paid models for big craft.</span></span>` +
      `</a>` +
      `<a class="lr-piece lr-jump-card" href="${BASE}/system">` +
        `<span class="lr-jump-ic">${icon("effects", 22)}</span>` +
        `<span class="lr-jump-copy"><strong>Living Realm system</strong><span>Inspect tokens, pieces, dialog, tabs, and states.</span></span>` +
      `</a>` +
    `</section>`

  return shell(d, "start", scene, sheet, { sheetLabel: "Realm sheet · tap to expand", mapPage: true })
}

/** 2. CHAT: Conversation with the God, active question with choice buttons, linked quests, composer. */
export function chatPage(d: LookData): string {
  const c = counts(d)
  const askMsg = d.messages.find(m => m.ask)

  const scene = sceneHeader(
    `<div class="lr-god-trio">${beingArt(d.god.being, 60, d.god.level)}<span class="lr-god-bloom">${bloom(24)}</span></div>`,
    `God of ${d.god.name} · Lv ${d.god.level}`,
    d.god.name,
    "One question waits on you for #42. Four builders are moving cleanly.",
    statPill("you", `${c.asks} question`, "you") +
      statPill("run", `${c.run} running`, "now") +
      statPill("bad", `${c.bad} stopped`, "alert"),
  )

  const askCard = askMsg?.ask
    ? `<section class="lr-piece lr-ask-card" id="ask" data-tone="you" aria-labelledby="lr-ask-q">` +
        `<div class="lr-ask-top">` +
          `<span class="lr-state-tag" data-tone="you">${icon("you", 14)}<span>Needs your say · #${askMsg.quest ?? 42}</span></span>` +
          `<span class="lr-meta-text">${esc(askMsg.at)}</span>` +
        `</div>` +
        `<h2 class="lr-ask-q" id="lr-ask-q">${esc(askMsg.ask.question)}</h2>` +
        `<p class="lr-ask-sub">${esc(askMsg.text)}</p>` +
        `<div class="lr-choices" data-choice-list>` +
          `${askMsg.ask.choices
            .map(
              (choice, idx) =>
                `<button type="button" class="lr-btn ${idx === 0 ? "lr-btn-gold" : "lr-btn-steel"} lr-choice-btn" data-choice-btn data-choice="${esc(choice)}">` +
                  `<span>${esc(choice)}</span>` +
                `</button>`,
            )
            .join("")}` +
        `</div>` +
        `<p class="lr-choice-status" data-choice-status aria-live="polite"></p>` +
      `</section>`
    : ""

  const renderMessage = (m: LookMessage): string => {
    const linked = m.quest ? findQuest(d, m.quest) : undefined
    const leader = m.from === "leader" ? d.leaders.find(l => l.name === m.name) : undefined
    const avatar =
      m.from === "god"
        ? `<span class="lr-msg-art" aria-hidden="true">${bloom(24)}</span>`
        : m.from === "leader" && leader
          ? `<span class="lr-msg-art" aria-hidden="true">${beingArt(leader.being, 28, leader.level)}</span>`
          : `<span class="lr-msg-you-dot" aria-hidden="true">Y</span>`

    const questStrip = linked
      ? `<a class="lr-linked-q" data-tone="${linked.tone}" href="${BASE}/quest">` +
          `<span class="lr-linked-ic">${icon(toneIcon(linked.tone), 14)}</span>` +
          `<span class="lr-linked-num">#${linked.n}</span>` +
          `<span class="lr-linked-title">${esc(linked.title)}</span>` +
          `<span class="lr-linked-state">${esc(linked.state)}</span>` +
        `</a>`
      : ""

    return (
      `<article class="lr-msg" data-from="${m.from}">` +
        `<header class="lr-msg-head">` +
          `${avatar}` +
          `<strong class="lr-msg-name">${esc(m.name)}</strong>` +
          `<span class="lr-msg-role">${m.from === "god" ? "God" : m.from === "leader" ? "Leader" : "Owner"}</span>` +
          `<time class="lr-msg-at lr-num">${esc(m.at)}</time>` +
        `</header>` +
        `<p class="lr-msg-text">${esc(m.text)}</p>` +
        `${questStrip}` +
      `</article>`
    )
  }

  const sheet =
    askCard +
    `<section class="lr-block" aria-labelledby="lr-compose-head">` +
      `<h2 class="lr-sr" id="lr-compose-head">Write to ${esc(d.god.name)}</h2>` +
      `<form class="lr-composer" data-chat-form data-draft-key="lr-third-chat">` +
        `<label class="lr-sr" for="lr-chat-input">Message ${esc(d.god.name)}</label>` +
        `<input id="lr-chat-input" class="lr-input" type="text" name="message" placeholder="Tell ${esc(d.god.name)} what you want next..." autocomplete="off" />` +
        `<button type="submit" class="lr-btn lr-btn-crimson">${icon("send", 16)}<span>Send</span></button>` +
      `</form>` +
    `</section>` +
    `<section class="lr-block" aria-labelledby="lr-stream-head">` +
      `<div class="lr-block-head">` +
        `<h2 class="lr-h2" id="lr-stream-head">${icon("chat", 17)}<span>Conversation</span></h2>` +
        `<span class="lr-meta-text lr-num" data-msg-count>${d.messages.length} messages</span>` +
      `</div>` +
      `<div class="lr-stream" data-chat-stream aria-live="polite">${d.messages.map(renderMessage).join("")}</div>` +
    `</section>`

  return shell(d, "chat", scene, sheet, { sheetLabel: "Chat sheet · tap to expand" })
}

/** 3. QUEST: Strict order: what it is, what you have to do, now, left, numbers; then tasks, proof, the Angel. */
export function questPage(d: LookData): string {
  const q = findQuest(d, d.quest.n) ?? d.quests[0]!
  const activeTask = d.quest.tasks.find(t => t.tone === "you" || t.tone === "run") ?? d.quest.tasks[0]!
  const okProof = d.quest.proof.filter(p => p.ok).length

  const scene = sceneHeader(
    questArt(q, 68),
    `Quest #${q.n} · ${q.city} · Led by ${q.leader}`,
    q.title,
    d.quest.goal,
    statPill("you", q.state, "you") +
      statPill("run", `${q.part}/${q.parts} parts`, "now") +
      statPill("done", `${okProof}/${d.quest.proof.length} proofs`, "check"),
  )

  const renderTask = (t: LookTask): string =>
    `<article class="lr-piece lr-task-row" data-tone="${t.tone}">` +
      `<div class="lr-task-art" aria-hidden="true">${beingArt(t.being, 44, 10)}</div>` +
      `<div class="lr-task-body">` +
        `<div class="lr-task-top">` +
          `<span class="lr-qnum">Part ${t.n}</span>` +
          `<span class="lr-state-tag" data-tone="${t.tone}">${icon(toneIcon(t.tone), 13)}<span>${esc(toneLabel(t.tone))}</span></span>` +
          `<span class="lr-meta-text lr-num">${esc(t.since)}</span>` +
        `</div>` +
        `<h3 class="lr-task-title">${esc(t.title)}</h3>` +
        `<p class="lr-task-note">${esc(t.note)}</p>` +
        `<p class="lr-task-who">${esc(t.who)} · <span>${esc(t.model)}</span></p>` +
      `</div>` +
    `</article>`

  const renderProof = (p: LookProof): string =>
    `<article class="lr-piece lr-proof-row" data-ok="${p.ok ? "true" : "false"}">` +
      `<header class="lr-proof-head">` +
        `<span class="lr-proof-badge" data-ok="${p.ok ? "true" : "false"}">${icon(p.ok ? "check" : "alert", 15)}<span>${p.ok ? "Proven" : "Waiting on choice"}</span></span>` +
        `<h3 class="lr-proof-what">${esc(p.what)}</h3>` +
      `</header>` +
      `${p.command ? `<pre class="lr-code"><code>$ ${esc(p.command)}</code></pre>` : ""}` +
      `<pre class="lr-code lr-code-out"><code>${esc(p.result)}</code></pre>` +
    `</article>`

  const sheet =
    `<div class="lr-back-row">` +
      `<a class="lr-btn lr-btn-steel lr-btn-sm" href="${BASE}/board">${icon("back", 16)}<span>Board</span></a>` +
      `<span class="lr-meta-text">${esc(q.city)} · ${esc(q.leader)}</span>` +
    `</div>` +
    // 1. What it is
    `<section class="lr-block" aria-labelledby="lr-q-what">` +
      `<h2 class="lr-h2" id="lr-q-what">${icon("info", 17)}<span>What it is</span></h2>` +
      `<p class="lr-lead">${esc(d.quest.goal)}</p>` +
    `</section>` +
    // 2. What you have to do (gold, above all else)
    `<section class="lr-piece lr-you-plaque" data-tone="you" aria-labelledby="lr-q-you">` +
      `<div class="lr-block-head">` +
        `<h2 class="lr-h2" id="lr-q-you" data-tone="you">${icon("you", 18)}<span>What you have to do</span></h2>` +
        `<span class="lr-count-pill" data-tone="you">1 call</span>` +
      `</div>` +
      `<p class="lr-you-copy">Pick how offline search should treat accented letters so Maren can finish Part 4 and send #42 to the Angel.</p>` +
      `<div class="lr-you-actions">` +
        `<button type="button" class="lr-btn lr-btn-gold" data-quest-approve="Ignore accents so cafe finds café">${icon("check", 16)}<span>Ignore accents (recommended)</span></button>` +
        `<a class="lr-btn lr-btn-steel" href="${BASE}/chat#ask">${icon("chat", 16)}<span>All 3 choices in Chat</span></a>` +
      `</div>` +
      `<p class="lr-choice-status" data-quest-status aria-live="polite"></p>` +
    `</section>` +
    // 3. Now
    `<section class="lr-block" aria-labelledby="lr-q-now">` +
      `<div class="lr-block-head">` +
        `<h2 class="lr-h2" id="lr-q-now">${icon("now", 17)}<span>Now</span></h2>` +
        `<span class="lr-meta-text lr-num">${esc(activeTask.since)}</span>` +
      `</div>` +
      `<div class="lr-piece lr-now-card" data-tone="${activeTask.tone}">` +
        `<div class="lr-task-art" aria-hidden="true">${beingArt(activeTask.being, 48, 14)}</div>` +
        `<div class="lr-now-copy">` +
          `<strong>${esc(activeTask.who)} · ${esc(activeTask.model)}</strong>` +
          `<p>${esc(activeTask.title)}</p>` +
          `<span class="lr-meta-text">${esc(activeTask.note)}</span>` +
        `</div>` +
      `</div>` +
    `</section>` +
    // 4. Left
    `<section class="lr-block" aria-labelledby="lr-q-left">` +
      `<div class="lr-block-head">` +
        `<h2 class="lr-h2" id="lr-q-left">${icon("next", 17)}<span>Left</span></h2>` +
        `<span class="lr-meta-text">${d.quest.next.length} steps</span>` +
      `</div>` +
      `<ol class="lr-next-list">${d.quest.next.map((step, i) => `<li class="lr-next-item"><span class="lr-step-num lr-num">${i + 1}</span><span>${esc(step)}</span></li>`).join("")}</ol>` +
      `<a class="lr-live-link" href="${BASE}/start">` +
        `<span class="lr-ic">${icon("out", 16)}</span>` +
        `<span class="lr-live-url">${esc(d.quest.live)}</span>` +
      `</a>` +
    `</section>` +
    // 5. Numbers
    `<section class="lr-block" aria-labelledby="lr-q-nums">` +
      `<h2 class="lr-h2" id="lr-q-nums">${icon("gauge", 17)}<span>Numbers</span></h2>` +
      `<dl class="lr-nums-grid">` +
        `${d.quest.numbers
          .map(
            n =>
              `<div class="lr-num-cell">` +
                `<dt>${esc(n.name)}</dt>` +
                `<dd class="lr-num">${esc(n.value)}</dd>` +
              `</div>`,
          )
          .join("")}` +
      `</dl>` +
    `</section>` +
    // 6. Tasks
    `<section class="lr-block" aria-labelledby="lr-q-tasks">` +
      `<div class="lr-block-head">` +
        `<h2 class="lr-h2" id="lr-q-tasks">${icon("list", 17)}<span>Tasks</span></h2>` +
        `<span class="lr-meta-text lr-num">${d.quest.tasks.length} parts</span>` +
      `</div>` +
      `<div class="lr-stack">${d.quest.tasks.map(renderTask).join("")}</div>` +
    `</section>` +
    // 7. Proof
    `<section class="lr-block" aria-labelledby="lr-q-proof">` +
      `<div class="lr-block-head">` +
        `<h2 class="lr-h2" id="lr-q-proof">${icon("tests", 17)}<span>Proof</span></h2>` +
        `<span class="lr-meta-text lr-num">${okProof} of ${d.quest.proof.length} passed</span>` +
      `</div>` +
      `<div class="lr-stack">${d.quest.proof.map(renderProof).join("")}</div>` +
    `</section>` +
    // 8. The Angel
    `<section class="lr-piece lr-angel-card" aria-labelledby="lr-q-angel">` +
      `<div class="lr-angel-art" aria-hidden="true">${angelArt("waiting", 92)}</div>` +
      `<div class="lr-angel-body">` +
        `<p class="lr-eyebrow">Gate of Verification · Round 1 of 3</p>` +
        `<h2 class="lr-h2" id="lr-q-angel">The Angel waits</h2>` +
        `<p class="lr-qcard-plain">Three proofs already pass. Once you pick the accent rule and the fourth check turns green, the Angel tests offline search on phone and desktop before shipping.</p>` +
        `<div class="lr-angel-states">` +
          `<span class="lr-state-tag" data-tone="wait">${icon("clock", 13)}<span>Waiting</span></span>` +
          `<span class="lr-meta-text">Model: Claude Opus · First round</span>` +
        `</div>` +
      `</div>` +
    `</section>`

  return shell(d, "quest", scene, sheet, { sheetLabel: "Quest #42 · tap to expand" })
}

/** 4. BOARD: All quests grouped by what they need, working filter, and compact Leaders. */
export function boardPage(d: LookData): string {
  const c = counts(d)
  const scene = sceneHeader(
    citadelArt(d.citadel, 76),
    `${d.god.name} · ${c.total} Quests`,
    "Quest Board",
    "Urgent calls stand first. Quiet rows hold the rest of the realm.",
    statPill("you", `${c.you} you`, "you") +
      statPill("bad", `${c.bad} stopped`, "alert") +
      statPill("run", `${c.run} run`, "now") +
      statPill("done", `${c.done} live`, "check"),
  )

  const filters: readonly { key: string; label: string; count: number; tone?: Tone }[] = [
    { key: "all", label: "All", count: c.total },
    { key: "you", label: "You", count: c.you, tone: "you" },
    { key: "bad", label: "Stopped", count: c.bad, tone: "bad" },
    { key: "run", label: "Running", count: c.run, tone: "run" },
    { key: "wait", label: "Queued", count: c.wait, tone: "wait" },
    { key: "done", label: "Live", count: c.done, tone: "done" },
  ]

  const groups: readonly { tone: Tone; title: string; note: string }[] = [
    { tone: "you", title: "Waiting on you", note: "One tap moves these forward." },
    { tone: "bad", title: "Stopped on check", note: "Held back before broken code could ship." },
    { tone: "run", title: "Running now", note: "Builders and the Angel are working." },
    { tone: "wait", title: "Queued next", note: "Lined up behind active quests." },
    { tone: "done", title: "Live in the realm", note: "Proven and shipped." },
  ]

  const renderLeader = (l: LookLeader): string =>
    `<article class="lr-piece lr-leader-card">` +
      `<div class="lr-leader-art" aria-hidden="true">${beingArt(l.being, 52, l.level)}</div>` +
      `<div class="lr-leader-body">` +
        `<div class="lr-leader-top">` +
          `<strong class="lr-leader-name">${esc(l.name)}</strong>` +
          `<span class="lr-leader-lvl lr-num">Lv ${l.level}</span>` +
          `<span class="lr-city-tag">${esc(l.field)}</span>` +
        `</div>` +
        `<p class="lr-leader-doing">${esc(l.doing)}</p>` +
      `</div>` +
    `</article>`

  const sheet =
    `<section class="lr-block" aria-label="Filter quests">` +
      `<div class="lr-filter-grid" role="group" aria-label="Filter quests by status">` +
        `${filters
          .map(
            f =>
              `<button type="button" class="lr-filter-btn${f.key === "all" ? " is-active" : ""}" data-board-filter="${f.key}"${f.tone ? ` data-tone="${f.tone}"` : ""} aria-pressed="${f.key === "all" ? "true" : "false"}">` +
                `<span>${esc(f.label)}</span>` +
                `<span class="lr-num lr-filter-n">${f.count}</span>` +
              `</button>`,
          )
          .join("")}` +
      `</div>` +
      `<p class="lr-filter-status" data-board-status aria-live="polite">Showing all ${c.total} quests</p>` +
    `</section>` +
    `<div class="lr-board-groups" data-board-groups>` +
      `${groups
        .map(g => {
          const list = d.quests.filter(q => q.tone === g.tone)
          if (!list.length) return ""
          return (
            `<section class="lr-block lr-board-group" data-group-tone="${g.tone}">` +
              `<div class="lr-block-head">` +
                `<h2 class="lr-h2" data-tone="${g.tone}">${icon(toneIcon(g.tone), 17)}<span>${esc(g.title)}</span></h2>` +
                `<span class="lr-meta-text lr-num">${list.length}</span>` +
              `</div>` +
              `<div class="lr-grid-2">${list.map(q => questPiece(q, { compact: g.tone !== "you" })).join("")}</div>` +
            `</section>`
          )
        })
        .join("")}` +
    `</div>` +
    `<section class="lr-block" aria-labelledby="lr-leaders-head">` +
      `<div class="lr-block-head">` +
        `<h2 class="lr-h2" id="lr-leaders-head">${icon("heroes", 18)}<span>Leaders at the helm</span></h2>` +
        `<span class="lr-meta-text lr-num">${d.leaders.length} active</span>` +
      `</div>` +
      `<div class="lr-grid-2">${d.leaders.map(renderLeader).join("")}</div>` +
    `</section>`

  return shell(d, "board", scene, sheet, { sheetLabel: "Board sheet · tap to expand" })
}

/** 5. SETTINGS: Groups, search, reactive switch, choice, text and number controls. */
export function settingsPage(d: LookData): string {
  const scene = sceneHeader(
    `<div class="lr-settings-art">${citadelArt(d.citadel, 76)}</div>`,
    `${d.god.name} · Configuration`,
    "Realm Settings",
    "Shape how Lantern ships, guards paid quota, runs servers, and alerts you.",
    statPill("run", `${d.settings.length} controls`, "gear"),
  )

  const groupNames: string[] = []
  for (const s of d.settings) {
    if (!groupNames.includes(s.group)) groupNames.push(s.group)
  }

  const renderControl = (s: LookSetting, idx: number): string => {
    const id = `lr-set-${idx}`
    if (s.kind === "switch") {
      const on = s.value === "on"
      return (
        `<button type="button" class="lr-switch" id="${id}" role="switch" aria-checked="${on ? "true" : "false"}" data-setting-switch data-setting-key="${esc(s.name)}">` +
          `<span class="lr-switch-track" aria-hidden="true"><span class="lr-switch-thumb"></span></span>` +
          `<span class="lr-switch-label" data-switch-text>${on ? "On" : "Off"}</span>` +
        `</button>`
      )
    }
    if (s.kind === "choice") {
      const choices = s.choices ?? [s.value]
      return (
        `<div class="lr-seg-group" role="group" aria-labelledby="lr-set-lbl-${idx}" data-setting-choice data-setting-key="${esc(s.name)}">` +
          `${choices
            .map(ch => {
              const active = ch === s.value
              return (
                `<button type="button" class="lr-seg-btn${active ? " is-active" : ""}" data-seg-opt="${esc(ch)}" aria-pressed="${active ? "true" : "false"}">` +
                  `${esc(ch)}` +
                `</button>`
              )
            })
            .join("")}` +
        `</div>`
      )
    }
    if (s.kind === "number") {
      return (
        `<div class="lr-stepper" data-setting-number data-setting-key="${esc(s.name)}">` +
          `<button type="button" class="lr-btn lr-btn-steel lr-step-btn" data-step="-1" aria-label="Decrease ${esc(s.name)}">−</button>` +
          `<input id="${id}" class="lr-input lr-num lr-step-input" type="number" inputmode="numeric" value="${esc(s.value)}" aria-label="${esc(s.name)}" />` +
          `<button type="button" class="lr-btn lr-btn-steel lr-step-btn" data-step="1" aria-label="Increase ${esc(s.name)}">+</button>` +
        `</div>`
      )
    }
    return `<input id="${id}" class="lr-input" type="text" value="${esc(s.value)}" data-setting-text data-setting-key="${esc(s.name)}" aria-label="${esc(s.name)}" />`
  }

  let idxCounter = 0
  const groupsHtml = groupNames
    .map(group => {
      const items = d.settings.filter(s => s.group === group)
      const rows = items
        .map(s => {
          const i = idxCounter++
          const searchHay = `${s.group} ${s.name} ${s.what} ${s.value}`.toLowerCase()
          const nameEl =
            s.kind === "choice"
              ? `<span class="lr-set-name" id="lr-set-lbl-${i}">${esc(s.name)}</span>`
              : `<label class="lr-set-name" for="lr-set-${i}">${esc(s.name)}</label>`
          return (
            `<div class="lr-piece lr-set-row" data-setting-row data-search="${esc(searchHay)}">` +
              `<div class="lr-set-head">` +
                `<div class="lr-set-copy">` +
                  `${nameEl}` +
                  `<p class="lr-set-what">${esc(s.what)}</p>` +
                `</div>` +
                `<span class="lr-saved-tag" data-saved-badge aria-live="polite"></span>` +
              `</div>` +
              `<div class="lr-set-ctrl">${renderControl(s, i)}</div>` +
            `</div>`
          )
        })
        .join("")

      return (
        `<section class="lr-block lr-set-group" data-setting-group>` +
          `<div class="lr-block-head">` +
            `<h2 class="lr-h2">${esc(group)}</h2>` +
            `<span class="lr-meta-text lr-num">${items.length}</span>` +
          `</div>` +
          `<div class="lr-stack">${rows}</div>` +
        `</section>`
      )
    })
    .join("")

  const sheet =
    `<section class="lr-block" aria-label="Search settings">` +
      `<div class="lr-search-row">` +
        `<label class="lr-sr" for="lr-set-search">Search settings</label>` +
        `<span class="lr-search-ic" aria-hidden="true">${icon("search", 18)}</span>` +
        `<input id="lr-set-search" class="lr-input lr-search-input" type="search" placeholder="Filter settings (quota, live, servers...)" data-settings-search autocomplete="off" />` +
        `<button type="button" class="lr-btn lr-btn-steel lr-btn-icon" data-settings-clear aria-label="Clear search" hidden>${icon("close", 16)}</button>` +
      `</div>` +
      `<div class="lr-settings-shortcuts">` +
        `<a class="lr-btn lr-btn-steel lr-btn-sm" href="${BASE}/teach">${icon("model", 16)}<span>Teach model rules</span></a>` +
        `<a class="lr-btn lr-btn-steel lr-btn-sm" href="${BASE}/system">${icon("effects", 16)}<span>Design system</span></a>` +
      `</div>` +
    `</section>` +
    `<div data-settings-list>${groupsHtml}</div>` +
    `<div class="lr-piece lr-empty-card" data-settings-empty hidden>` +
      `<span class="lr-empty-ic">${icon("empty", 24)}</span>` +
      `<p>No setting matches your search.</p>` +
    `</div>`

  return shell(d, "settings", scene, sheet, { sheetLabel: "Settings · tap to expand" })
}

/** 6. TEACH: Teach the God which model to use when, cheap often vs expensive when needed, quota left, 1-field + 1-tap examples. */
export function teachPage(d: LookData): string {
  const everyday = d.models.filter(m => m.use === "often")
  const specialists = d.models.filter(m => m.use !== "often")

  const scene = sceneHeader(
    `<div class="lr-god-trio">${beingArt(d.god.being, 60, d.god.level)}<span class="lr-god-bloom">${bloom(24)}</span></div>`,
    `Model Playbook · ${d.god.name}`,
    "Teach Lantern",
    "Run DeepSeek for everyday work. Save Neon, Astra, Opus, and Sonnet for the jobs that truly need them.",
    statPill("done", `${everyday.length} everyday`, "bolt") +
      statPill("run", `${specialists.length} specialists`, "model") +
      statPill("wait", `${d.jobs.length} jobs`, "list"),
  )

  const costText = (cost: LookModel["cost"]): string =>
    cost === "low" ? "Low cost" : cost === "middle" ? "Mid cost" : "High paid"

  const renderModelCard = (m: LookModel): string => {
    const lowLeft = m.left < 50
    const tone: Tone = m.use === "often" ? "done" : lowLeft ? "bad" : "wait"
    return (
      `<article class="lr-piece lr-model-card" data-use="${m.use === "often" ? "often" : "needed"}" data-cost="${m.cost}">` +
        `<div class="lr-model-top">` +
          `<div>` +
            `<h3 class="lr-model-name">${esc(m.name)}</h3>` +
            `<span class="lr-meta-text">${esc(m.maker)} · ${esc(costText(m.cost))}</span>` +
          `</div>` +
          `<span class="lr-use-tag" data-use="${m.use === "often" ? "often" : "needed"}">${m.use === "often" ? "Use often" : "Only when needed"}</span>` +
        `</div>` +
        `<p class="lr-model-good">${esc(m.good)}</p>` +
        `<div class="lr-quota-wrap">` +
          `<div class="lr-quota-head">` +
            `<span class="lr-meta-text">Quota left</span>` +
            `<strong class="lr-num lr-quota-val" data-tone="${tone}">${m.left}%</strong>` +
          `</div>` +
          `<div class="lr-quota-bar" role="progressbar" aria-valuenow="${m.left}" aria-valuemin="0" aria-valuemax="100" aria-label="${esc(m.name)} quota left">` +
            `<span class="lr-quota-fill" data-tone="${tone}" style="width:${m.left}%"></span>` +
          `</div>` +
        `</div>` +
      `</article>`
    )
  }

  const renderJobCard = (j: LookJob): string => {
    const primary = findModel(d, j.model)
    const backup = findModel(d, j.instead)
    const modelOptions = (selectedId: string) =>
      d.models
        .map(
          m =>
            `<option value="${esc(m.id)}"${m.id === selectedId ? " selected" : ""}>` +
              `${esc(m.name)} (${costText(m.cost)}, ${m.left}% left)` +
            `</option>`,
        )
        .join("")

    return (
      `<article class="lr-piece lr-job-card" data-job-card="${esc(j.id)}" data-use="${primary?.use === "often" ? "often" : "needed"}">` +
        `<header class="lr-job-head">` +
          `<div class="lr-job-title-wrap">` +
            `<span class="lr-job-ic">${icon(j.icon as AnyUiIconName, 20)}</span>` +
            `<div>` +
              `<h3 class="lr-job-name">${esc(j.name)}</h3>` +
              `<span class="lr-meta-text" data-job-summary>${esc(primary?.name ?? j.model)} first · ${esc(backup?.name ?? j.instead)} takes over</span>` +
            `</div>` +
          `</div>` +
          `<span class="lr-use-tag" data-use="${primary?.use === "often" ? "often" : "needed"}" data-job-cadence>` +
            `${primary?.use === "often" ? "Use often" : "When needed"}` +
          `</span>` +
        `</header>` +
        `<p class="lr-job-why">${esc(j.why)}</p>` +
        `<div class="lr-job-picks">` +
          `<label class="lr-pick-field">` +
            `<span class="lr-pick-label">Primary model</span>` +
            `<select class="lr-select" data-job-primary="${esc(j.id)}">${modelOptions(j.model)}</select>` +
          `</label>` +
          `<label class="lr-pick-field">` +
            `<span class="lr-pick-label">Takes over when low</span>` +
            `<select class="lr-select" data-job-backup="${esc(j.id)}">${modelOptions(j.instead)}</select>` +
          `</label>` +
        `</div>` +
        `<div class="lr-examples-box">` +
          `<div class="lr-examples-head">` +
            `<span class="lr-pick-label">Your examples</span>` +
            `<span class="lr-meta-text lr-num" data-ex-count>${j.examples.length} examples</span>` +
          `</div>` +
          `<ul class="lr-ex-list" data-ex-list="${esc(j.id)}">` +
            `${j.examples.map(ex => `<li class="lr-ex-item">${esc(ex)}</li>`).join("")}` +
          `</ul>` +
          `<form class="lr-add-ex" data-example-form="${esc(j.id)}" data-draft-key="lr-third-ex-${esc(j.id)}">` +
            `<label class="lr-sr" for="lr-ex-${esc(j.id)}">Add an example for ${esc(j.name)}</label>` +
            `<input id="lr-ex-${esc(j.id)}" class="lr-input" type="text" name="example" placeholder="Add an example for ${esc(j.name.toLowerCase())}..." autocomplete="off" />` +
            `<button type="submit" class="lr-btn lr-btn-crimson">${icon("plus", 16)}<span>Add</span></button>` +
          `</form>` +
          `<p class="lr-saved-line" data-ex-status aria-live="polite"></p>` +
        `</div>` +
      `</article>`
    )
  }

  const sheet =
    `<section class="lr-block" aria-labelledby="lr-rule-head">` +
      `<div class="lr-block-head">` +
        `<h2 class="lr-h2" id="lr-rule-head">${icon("bolt", 17)}<span>Everyday first, paid only when needed</span></h2>` +
      `</div>` +
      `<div class="lr-tier-grid">` +
        `<div class="lr-tier-col">` +
          `<p class="lr-tier-label">Use often · Low cost</p>` +
          `<div class="lr-stack">${everyday.map(renderModelCard).join("")}</div>` +
        `</div>` +
        `<div class="lr-tier-col">` +
          `<p class="lr-tier-label">Only when needed · Specialists</p>` +
          `<div class="lr-grid-2">${specialists.map(renderModelCard).join("")}</div>` +
        `</div>` +
      `</div>` +
    `</section>` +
    `<section class="lr-block" aria-labelledby="lr-jobs-head">` +
      `<div class="lr-block-head">` +
        `<h2 class="lr-h2" id="lr-jobs-head">${icon("model", 18)}<span>Craft playbooks &amp; examples</span></h2>` +
        `<span class="lr-meta-text">1 field + 1 tap to teach</span>` +
      `</div>` +
      `<div class="lr-stack">${d.jobs.map(renderJobCard).join("")}</div>` +
    `</section>`

  return shell(d, "teach", scene, sheet, { sheetLabel: "Model playbook · tap to expand" })
}

/** 7. SYSTEM: Complete Living Realm design system showcase + Extras. */
export function systemPage(
  d: LookData,
  meta: {
    name: string
    better: string
    answers: readonly string[]
    extras: readonly string[]
    contrast: readonly { what: string; ink: string; ground: string }[]
  },
): string {
  const qYou = d.quests[0]!
  const qRun = d.quests[2]!
  const leader = d.leaders[0]!

  const scene = sceneHeader(
    `<div class="lr-sys-trio">${bloom(42)}${citadelArt(d.citadel, 82)}${angelArt("waiting", 52)}</div>`,
    "Design System · Third Look",
    meta.name,
    meta.better,
    statPill("you", "Gold = You only", "you") +
      statPill("run", "Hard bevels · 0 blur", "effects") +
      statPill("done", "44 px targets", "check"),
    "is-wide-art",
  )

  const voicePairs: readonly [string, string][] = [
    ["Merge conflict detected in worker branch", "Two edits touched the same file. Pick which one stays."],
    ["Evaluation pipeline queued for review", "The Angel waits at the gate. One tap sends it in."],
    ["Configure LLM routing heuristics", "Teach Lantern which model to use, with real examples."],
    ["19 items require attention (1/18 offscreen)", "Two quests wait on you. Everything else is moving."],
    ["Error 500: SVG serialization exception", "Quote card check stopped on Safari. Tap to retry."],
  ]

  const swatches: readonly { name: string; hex: string; role: string; ink: string }[] = [
    { name: "Void", hex: "#050608", role: "Deep shadow plinths and world edge", ink: "#f2f5fa" },
    { name: "World", hex: "#090b10", role: "Engraved realm stage behind every page", ink: "#f2f5fa" },
    { name: "Forged Sheet", hex: "#0e1118", role: "Rising work surface in reach of the thumb", ink: "#f2f5fa" },
    { name: "Game Piece", hex: "#151a24", role: "Tactile cards with hard upper-left light", ink: "#f2f5fa" },
    { name: "Owner Gold", hex: "#f5bd38", role: "Strictly what waits for the owner — nothing else", ink: "#08090c" },
    { name: "Arterial Blood", hex: "#c8182e", role: "Active work, live beacons, primary send actions", ink: "#ffffff" },
    { name: "Ember Text", hex: "#ff746c", role: "High-contrast arterial readout on dark surfaces", ink: "#08090c" },
    { name: "Verified Proof", hex: "#5ce0a0", role: "Used only on passing proof ticks and everyday quota", ink: "#08090c" },
  ]

  const sheet =
    // Answers to weak points
    `<section class="lr-block" aria-labelledby="lr-sys-answers">` +
      `<h2 class="lr-h2" id="lr-sys-answers">${icon("check", 17)}<span>What gets better</span></h2>` +
      `<ul class="lr-answer-list">${meta.answers.map(a => `<li>${esc(a)}</li>`).join("")}</ul>` +
    `</section>` +
    // Type
    `<section class="lr-block" aria-labelledby="lr-sys-type">` +
      `<h2 class="lr-h2" id="lr-sys-type">Type</h2>` +
      `<div class="lr-piece lr-type-spec">` +
        `<div class="lr-type-row"><span class="lr-meta-text">Display · System Serif</span><p class="lr-sample-display">Offline highlight search</p></div>` +
        `<div class="lr-type-row"><span class="lr-meta-text">Interface · System Sans (15–16 px)</span><p class="lr-sample-body">Short, warm sentences sit beside forged art so you read the state in one glance.</p></div>` +
        `<div class="lr-type-row"><span class="lr-meta-text">Data · Tabular Mono</span><p class="lr-sample-mono lr-num">#42 · p50 14.2 ms · 94% left · 360 px</p></div>` +
      `</div>` +
    `</section>` +
    // Spacing
    `<section class="lr-block" aria-labelledby="lr-sys-space">` +
      `<h2 class="lr-h2" id="lr-sys-space">Spacing &amp; Touch</h2>` +
      `<div class="lr-piece lr-space-spec">` +
        `${[4, 8, 12, 16, 24, 32]
          .map(
            px =>
              `<div class="lr-space-row"><span class="lr-num lr-space-lbl">${px} px</span><span class="lr-space-bar" style="width:${px * 4}px"></span></div>`,
          )
          .join("")}` +
        `<p class="lr-meta-text">Every tap target is at least 44 × 44 px. Every text field is 16 px or larger.</p>` +
      `</div>` +
    `</section>` +
    // Colours & Contrast
    `<section class="lr-block" aria-labelledby="lr-sys-color">` +
      `<h2 class="lr-h2" id="lr-sys-color">Colours &amp; Contrast</h2>` +
      `<div class="lr-swatch-grid">` +
        `${swatches
          .map(
            s =>
              `<div class="lr-swatch">` +
                `<div class="lr-swatch-chip" style="background:${s.hex};color:${s.ink}"><span class="lr-num">${esc(s.hex)}</span></div>` +
                `<div class="lr-swatch-copy"><strong>${esc(s.name)}</strong><span>${esc(s.role)}</span></div>` +
              `</div>`,
          )
          .join("")}` +
      `</div>` +
      `<div class="lr-piece lr-contrast-list">` +
        `<p class="lr-tier-label">Measured pairs (all >= 4.5:1)</p>` +
        `${meta.contrast
          .map(
            c =>
              `<div class="lr-contrast-row">` +
                `<span class="lr-contrast-sample" style="color:${c.ink};background:${c.ground}">Aa</span>` +
                `<span class="lr-contrast-what">${esc(c.what)}</span>` +
                `<span class="lr-num lr-meta-text">${esc(c.ink)} / ${esc(c.ground)}</span>` +
              `</div>`,
          )
          .join("")}` +
      `</div>` +
    `</section>` +
    // Surfaces
    `<section class="lr-block" aria-labelledby="lr-sys-surf">` +
      `<h2 class="lr-h2" id="lr-sys-surf">Surfaces</h2>` +
      `<div class="lr-surface-demo">` +
        `<div class="lr-surf-box lr-surf-world"><strong>World Ground</strong><span>Engraved 1 px coordinate lines, #090b10</span></div>` +
        `<div class="lr-surf-box lr-surf-sheet"><strong>Forged Sheet</strong><span>Hard steel top lip, #0e1118</span></div>` +
        `<div class="lr-surf-box lr-piece"><strong>Game Piece</strong><span>Upper-left highlight + 4 px hard plinth shadow, zero blur</span></div>` +
        `<div class="lr-surf-box lr-piece" data-tone="you"><strong>Gold Command Plaque</strong><span>Warm obsidian #1c1608 + gold edge, strictly for you</span></div>` +
      `</div>` +
    `</section>` +
    // Buttons in all states
    `<section class="lr-block" aria-labelledby="lr-sys-btn">` +
      `<h2 class="lr-h2" id="lr-sys-btn">Buttons</h2>` +
      `<div class="lr-piece lr-btn-gallery">` +
        `<button type="button" class="lr-btn lr-btn-gold">${icon("you", 16)}<span>Owner action</span></button>` +
        `<button type="button" class="lr-btn lr-btn-crimson">${icon("send", 16)}<span>Primary move</span></button>` +
        `<button type="button" class="lr-btn lr-btn-steel">${icon("quests", 16)}<span>Secondary</span></button>` +
        `<button type="button" class="lr-btn lr-btn-ghost">${icon("info", 16)}<span>Quiet</span></button>` +
        `<button type="button" class="lr-btn lr-btn-steel lr-btn-icon" aria-label="Search">${icon("search", 18)}</button>` +
        `<button type="button" class="lr-btn lr-btn-disabled" disabled>${icon("clock", 16)}<span>Disabled</span></button>` +
      `</div>` +
    `</section>` +
    // Fields
    `<section class="lr-block" aria-labelledby="lr-sys-fields">` +
      `<h2 class="lr-h2" id="lr-sys-fields">Fields</h2>` +
      `<div class="lr-piece lr-field-gallery">` +
        `<label class="lr-pick-field"><span class="lr-pick-label">Text field (16 px)</span><input class="lr-input" type="text" value="Ignore accents in offline search" /></label>` +
        `<label class="lr-pick-field"><span class="lr-pick-label">Model picker (16 px)</span><select class="lr-select"><option>DeepSeek (Low cost)</option><option>Gemini Neon (High paid)</option><option>Astra (Mid cost)</option></select></label>` +
        `<div class="lr-field-inline">` +
          `<button type="button" class="lr-switch" role="switch" aria-checked="true" data-setting-switch data-setting-key="demo-switch"><span class="lr-switch-track" aria-hidden="true"><span class="lr-switch-thumb"></span></span><span class="lr-switch-label" data-switch-text>On</span></button>` +
          `<span class="lr-meta-text">44 px tall forged switch</span>` +
        `</div>` +
      `</div>` +
    `</section>` +
    // Cards
    `<section class="lr-block" aria-labelledby="lr-sys-cards">` +
      `<h2 class="lr-h2" id="lr-sys-cards">Cards</h2>` +
      `<div class="lr-grid-2">` +
        `${questPiece(qYou, { compact: true })}` +
        `${questPiece(qRun, { compact: true })}` +
      `</div>` +
      `<article class="lr-piece lr-leader-card">` +
        `<div class="lr-leader-art" aria-hidden="true">${beingArt(leader.being, 52, leader.level)}</div>` +
        `<div class="lr-leader-body">` +
          `<div class="lr-leader-top"><strong class="lr-leader-name">${esc(leader.name)}</strong><span class="lr-leader-lvl lr-num">Lv ${leader.level}</span><span class="lr-city-tag">${esc(leader.field)}</span></div>` +
          `<p class="lr-leader-doing">${esc(leader.doing)}</p>` +
        `</div>` +
      `</article>` +
    `</section>` +
    // Dialog + Tabs
    `<section class="lr-block" aria-labelledby="lr-sys-interact">` +
      `<h2 class="lr-h2" id="lr-sys-interact">Dialog &amp; Tabs</h2>` +
      `<div class="lr-piece lr-interact-box">` +
        `<div class="lr-dialog-launch">` +
          `<button type="button" class="lr-btn lr-btn-gold" data-dialog-open="lr-demo-dialog">${icon("launch", 16)}<span>Open forged dialog</span></button>` +
          `<span class="lr-meta-text">Traps focus, closes on Escape, returns focus.</span>` +
        `</div>` +
        `<div class="lr-tabs" data-tabs>` +
          `<div class="lr-tablist" role="tablist" aria-label="Quest inspection views">` +
            `<button type="button" class="lr-tab is-active" role="tab" id="lr-t1" aria-selected="true" aria-controls="lr-p1" data-tab="p1">Overview</button>` +
            `<button type="button" class="lr-tab" role="tab" id="lr-t2" aria-selected="false" aria-controls="lr-p2" tabindex="-1" data-tab="p2">Proof</button>` +
            `<button type="button" class="lr-tab" role="tab" id="lr-t3" aria-selected="false" aria-controls="lr-p3" tabindex="-1" data-tab="p3">History</button>` +
          `</div>` +
          `<div class="lr-tabpanel" role="tabpanel" id="lr-p1" aria-labelledby="lr-t1" data-tabpanel="p1">` +
            `<p>Overview panel: one glance tells you what is running, who leads it, and when it lands.</p>` +
          `</div>` +
          `<div class="lr-tabpanel" role="tabpanel" id="lr-p2" aria-labelledby="lr-t2" data-tabpanel="p2" hidden>` +
            `<p>Proof panel: real commands and outputs, never summaries from memory.</p>` +
          `</div>` +
          `<div class="lr-tabpanel" role="tabpanel" id="lr-p3" aria-labelledby="lr-t3" data-tabpanel="p3" hidden>` +
            `<p>History panel: shipped quests settle into calm records with their exact duration.</p>` +
          `</div>` +
        `</div>` +
      `</div>` +
    `</section>` +
    // Movement
    `<section class="lr-block" aria-labelledby="lr-sys-move">` +
      `<h2 class="lr-h2" id="lr-sys-move">Movement</h2>` +
      `<div class="lr-piece lr-move-box">` +
        `<p class="lr-qcard-plain">Pieces have weight: they land decisively using only <code>transform</code> and <code>opacity</code>. Under <code>prefers-reduced-motion</code>, motion stops cleanly and nothing disappears.</p>` +
        `<div class="lr-move-row">` +
          `<button type="button" class="lr-btn lr-btn-crimson" data-motion-demo>${icon("bolt", 16)}<span>Drop a piece</span></button>` +
          `<div class="lr-piece lr-motion-target" data-motion-target>` +
            `<strong>#41 Ready to ship</strong><span>Landed · 220 ms weighted settle</span>` +
          `</div>` +
        `</div>` +
      `</div>` +
    `</section>` +
    // How it speaks
    `<section class="lr-block" aria-labelledby="lr-sys-voice">` +
      `<h2 class="lr-h2" id="lr-sys-voice">How it speaks</h2>` +
      `<div class="lr-stack">` +
        `${voicePairs
          .map(
            ([bad, good]) =>
              `<div class="lr-piece lr-voice-pair">` +
                `<p class="lr-voice-not"><span class="lr-voice-k">Not so</span><span>${esc(bad)}</span></p>` +
                `<p class="lr-voice-so"><span class="lr-voice-k">But so</span><span>${esc(good)}</span></p>` +
              `</div>`,
          )
          .join("")}` +
      `</div>` +
    `</section>` +
    // States: empty, loading, error, waits for you
    `<section class="lr-block" aria-labelledby="lr-sys-states">` +
      `<h2 class="lr-h2" id="lr-sys-states">States</h2>` +
      `<div class="lr-grid-2">` +
        `<div class="lr-piece lr-state-box">` +
          `<span class="lr-state-tag" data-tone="wait">${icon("empty", 14)}<span>Empty</span></span>` +
          `<strong>Quiet realm</strong>` +
          `<p>No quests match this view yet. Send a wish to light the first forge.</p>` +
        `</div>` +
        `<div class="lr-piece lr-state-box">` +
          `<span class="lr-state-tag" data-tone="run">${icon("clock", 14)}<span>Loading</span></span>` +
          `<strong>Gathering your shelves</strong>` +
          `<div class="lr-skel" aria-hidden="true"><span class="lr-skel-bar"></span><span class="lr-skel-bar is-short"></span></div>` +
        `</div>` +
        `<div class="lr-piece lr-state-box" data-tone="bad">` +
          `<span class="lr-state-tag" data-tone="bad">${icon("alert", 14)}<span>Error</span></span>` +
          `<strong>Offline right now</strong>` +
          `<p>Your draft stays safe on this device. Tap retry once signal returns.</p>` +
        `</div>` +
        `<div class="lr-piece lr-state-box" data-tone="you">` +
          `<span class="lr-state-tag" data-tone="you">${icon("you", 14)}<span>Waits for you</span></span>` +
          `<strong>#41 passed the Angel</strong>` +
          `<p>Your reading anchor is proven and waits for your go to ship.</p>` +
        `</div>` +
      `</div>` +
    `</section>` +
    // Extras
    `<section class="lr-block" aria-labelledby="lr-sys-extra">` +
      `<h2 class="lr-h2" id="lr-sys-extra">${icon("effects", 17)}<span>Extra</span></h2>` +
      `<div class="lr-piece lr-extra-card">` +
        `<p class="lr-eyebrow">Shown here only · kept off the seven pages</p>` +
        `${meta.extras.map(e => `<p class="lr-qcard-plain">${esc(e)}</p>`).join("")}` +
        `<div class="lr-extra-preview" aria-hidden="true">` +
          `<span class="lr-extra-node">Citadel</span>` +
          `<span class="lr-extra-vein"></span>` +
          `<span class="lr-extra-node is-lit">Look · 2 running</span>` +
        `</div>` +
      `</div>` +
    `</section>` +
    // Accessible Modal Dialog
    `<div class="lr-modal-back" id="lr-demo-dialog" role="dialog" aria-modal="true" aria-labelledby="lr-dlg-title" hidden>` +
      `<div class="lr-piece lr-modal" data-tone="you">` +
        `<header class="lr-modal-head">` +
          `<h2 class="lr-h2" id="lr-dlg-title" data-tone="you">${icon("launch", 18)}<span>Ship Quest #41 live?</span></h2>` +
          `<button type="button" class="lr-btn lr-btn-steel lr-btn-icon" data-dialog-close aria-label="Close dialog">${icon("close", 16)}</button>` +
        `</header>` +
        `<p class="lr-qcard-plain">Maren proved the paragraph anchor at 16 px, 22 px, and landscape. The Angel passed it on round 1.</p>` +
        `<div class="lr-modal-actions">` +
          `<button type="button" class="lr-btn lr-btn-gold" data-dialog-confirm>${icon("check", 16)}<span>Ship live now</span></button>` +
          `<button type="button" class="lr-btn lr-btn-steel" data-dialog-close><span>Not yet</span></button>` +
        `</div>` +
      `</div>` +
    `</div>`

  return shell(d, "system", scene, sheet, { sheetLabel: "System sheet · tap to expand" })
}
