/** Core War Table pages: start (3-bay map table), chat, quest dossier, and operations board. */
import { angelArt, beingArt, citadelArt, cityArt, esc, icon, questArt } from "../art.ts"
import type { LookCity, LookData, LookQuest } from "../types.ts"
import { BASE, countByTone, shell, toneIcon, toneLabel } from "./shell.ts"

function findQuest(d: LookData, n: number): LookQuest | undefined {
  return d.quests.find(q => q.n === n)
}

function progressBar(part: number, parts: number, tone: string): string {
  const pct = parts > 0 ? Math.max(0, Math.min(100, Math.round((part / parts) * 100))) : 0
  return (
    `<span class="wt-bar" aria-hidden="true">` +
    `<span class="wt-bar-fill is-${esc(tone)}" style="width:${pct}%"></span>` +
    `</span>`
  )
}

/* ============================================================================
   1. START — War Table (Desktop 3-bay side by side; Mobile Needs You -> Map -> Running)
   ============================================================================ */

export function startPage(d: LookData): string {
  const youQuests = d.quests.filter(q => q.tone === "you")
  const runQuests = d.quests.filter(q => q.tone === "run")
  const badQuests = d.quests.filter(q => q.tone === "bad")
  const activeAsk = d.messages.find(m => m.ask)
  const firstCity: LookCity | undefined = d.cities[0]

  const roadsSvg = d.cities
    .map(c => {
      const cls = `wt-road is-${c.tone}`
      return `<line class="${cls}" x1="50" y1="50" x2="${c.x}" y2="${c.y}"/>`
    })
    .join("")

  const cityNodes = d.cities
    .map((c, idx) => {
      const selected = idx === 0
      return (
        `<button type="button" class="wt-city is-${c.tone}${selected ? " is-selected" : ""}" ` +
        `style="left:${c.x}%;top:${c.y}%" ` +
        `data-city-btn="${esc(c.id)}" ` +
        `data-city-name="${esc(c.name)}" ` +
        `data-city-tone="${esc(c.tone)}" ` +
        `data-city-count="${c.quests.length}" ` +
        `data-city-note="${esc(c.note)}" ` +
        `data-city-quests="${esc(c.quests.map(n => `#${n}`).join(", "))}" ` +
        `aria-pressed="${selected ? "true" : "false"}">` +
        `<span class="wt-city-art">${cityArt(c.stage, 26)}</span>` +
        `<span class="wt-city-meta">` +
        `<span class="wt-city-name">${esc(c.name)}</span>` +
        `<span class="wt-city-cnt">${c.quests.length}</span>` +
        `</span>` +
        `</button>`
      )
    })
    .join("")

  const youCards = youQuests
    .map(q => {
      const isAsk = activeAsk?.quest === q.n && activeAsk.ask
      const primaryAction = isAsk
        ? `<a class="wt-btn wt-btn-gold wt-order-cta" href="${BASE}/quest">${icon("you", 16)}<span>DECIDE</span></a>`
        : `<button type="button" class="wt-btn wt-btn-gold wt-order-cta" data-ship-btn="#${q.n}">${icon("launch", 16)}<span>SHIP</span></button>`

      const desktopChoices =
        isAsk && activeAsk.ask
          ? `<div class="wt-inline-choices wt-desktop-only" data-choice-group="start-${q.n}">` +
            activeAsk.ask.choices
              .map(
                (ch, i) =>
                  `<button type="button" class="wt-choice-btn${i === 0 ? " is-gold" : ""}" data-choice-btn data-choice-label="${esc(ch)}">${esc(ch)}</button>`,
              )
              .join("") +
            `</div>` +
            `<p class="wt-choice-ack" data-choice-ack hidden></p>`
          : ""

      return (
        `<article class="wt-order-card is-you">` +
        `<div class="wt-order-row">` +
        `<span class="wt-order-sigil">${questArt(q, 28)}</span>` +
        `<div class="wt-order-head">` +
        `<div class="wt-order-kicker">` +
        `<span class="wt-qid">#${q.n}</span>` +
        `<span class="wt-tag is-you">${esc(q.state)}</span>` +
        `<span class="wt-city-tag">${esc(q.city)}</span>` +
        `</div>` +
        `<h3 class="wt-order-title">${esc(q.title)}</h3>` +
        `</div>` +
        primaryAction +
        `</div>` +
        `<p class="wt-order-plain wt-desktop-only">${esc(q.plain)}</p>` +
        desktopChoices +
        `</article>`
      )
    })
    .join("")

  const runRows = [...badQuests, ...runQuests]
    .map(q => {
      return (
        `<a class="wt-run-row is-${q.tone}" href="${BASE}/quest">` +
        `<span class="wt-run-sigil">${questArt(q, 28)}</span>` +
        `<span class="wt-run-body">` +
        `<span class="wt-run-top">` +
        `<span class="wt-qid">#${q.n}</span>` +
        `<span class="wt-tag is-${q.tone}">${esc(q.state)}</span>` +
        `<span class="wt-run-eta">${esc(q.left)}</span>` +
        `</span>` +
        `<span class="wt-run-title">${esc(q.title)}</span>` +
        `<span class="wt-run-foot">` +
        `<span>${esc(q.leader)} · ${esc(q.city)}</span>` +
        `<span class="wt-run-parts">${q.part}/${q.parts}</span>` +
        `</span>` +
        progressBar(q.part, q.parts, q.tone) +
        `</span>` +
        `</a>`
      )
    })
    .join("")

  const content =
    `<div class="wt-start-grid">` +
    // Area A (DOM first so mobile shows Needs You immediately at top without scrolling; desktop places right column)
    `<section class="wt-plate wt-area-you is-you" aria-labelledby="wt-you-h">` +
    `<div class="wt-plate-head is-you">` +
    `<h2 class="wt-h2" id="wt-you-h">${icon("you", 16)}<span>NEEDS YOU</span></h2>` +
    `<span class="wt-plate-stat is-you">${youQuests.length} WAITING</span>` +
    `</div>` +
    `<div class="wt-order-list">${youCards}</div>` +
    `<div class="wt-plate-foot wt-desktop-only">` +
    `<a class="wt-foot-link" href="${BASE}/chat">${icon("chat", 16)}<span>Open full channel</span></a>` +
    `<a class="wt-foot-link" href="${BASE}/teach">${icon("model", 16)}<span>Teach models</span></a>` +
    `</div>` +
    `</section>` +

    // Area B: Calm Tactical Map + Wish Bar
    `<section class="wt-plate wt-area-map" aria-labelledby="wt-map-h">` +
    `<div class="wt-plate-head">` +
    `<h2 class="wt-h2" id="wt-map-h">${icon("map", 16)}<span>SECTOR MAP</span></h2>` +
    `<span class="wt-plate-stat">${d.cities.length} CITIES · STAGE ${d.citadel.stage}</span>` +
    `</div>` +
    `<div class="wt-map-wrap">` +
    `<div class="wt-map-stage" role="region" aria-label="Lantern sector map">` +
    `<svg class="wt-map-roads" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">${roadsSvg}</svg>` +
    `<div class="wt-citadel" style="left:50%;top:50%">` +
    `<span class="wt-citadel-art">${citadelArt(d.citadel, 62)}</span>` +
    `<span class="wt-citadel-lbl">${esc(d.god.name.toUpperCase())}</span>` +
    `</div>` +
    cityNodes +
    `</div>` +
    `</div>` +
    (firstCity
      ? `<div class="wt-sector-readout" data-city-readout>` +
        `<div class="wt-sector-top">` +
        `<span class="wt-tag is-${firstCity.tone}" data-readout-tone>${esc(toneLabel(firstCity.tone))}</span>` +
        `<strong class="wt-sector-name" data-readout-name>${esc(firstCity.name)}</strong>` +
        `<span class="wt-sector-qs" data-readout-quests>${esc(firstCity.quests.map(n => `#${n}`).join(", "))}</span>` +
        `<a class="wt-sector-open" href="${BASE}/board">BOARD</a>` +
        `</div>` +
        `<p class="wt-sector-note" data-readout-note>${esc(firstCity.note)}</p>` +
        `</div>`
      : "") +
    `<form class="wt-wish-form" data-wish-form>` +
    `<label class="wt-sr" for="wt-wish-input">Issue a new wish to ${esc(d.god.name)}</label>` +
    `<input id="wt-wish-input" class="wt-input" type="text" name="wish" placeholder="Give ${esc(d.god.name)} a wish..." autocomplete="off" data-persist="wish-start">` +
    `<button type="submit" class="wt-btn wt-btn-steel">${icon("send", 16)}<span>WISH</span></button>` +
    `</form>` +
    `<div class="wt-wish-log" data-wish-log aria-live="polite"></div>` +
    `</section>` +

    // Area C: Running Now + Stopped
    `<section class="wt-plate wt-area-run" aria-labelledby="wt-run-h">` +
    `<div class="wt-plate-head">` +
    `<h2 class="wt-h2" id="wt-run-h">${icon("now", 16)}<span>RUNNING NOW</span></h2>` +
    `<span class="wt-plate-stat is-run">${runQuests.length} ACTIVE · ${badQuests.length} STOP</span>` +
    `</div>` +
    `<div class="wt-run-list">${runRows}</div>` +
    `<div class="wt-plate-foot">` +
    `<a class="wt-foot-link" href="${BASE}/board">${icon("quests", 16)}<span>All ${d.quests.length} quests</span></a>` +
    `<a class="wt-foot-link" href="${BASE}/quest">${icon("tests", 16)}<span>Inspect #${d.quest.n}</span></a>` +
    `</div>` +
    `</section>` +
    `</div>`

  return shell("start", d, content)
}

/* ============================================================================
   2. CHAT — Command Channel with Lantern
   ============================================================================ */

export function chatPage(d: LookData): string {
  const counts = countByTone(d.quests)
  const linkedIds = Array.from(new Set(d.messages.map(m => m.quest).filter((n): n is number => n !== undefined)))

  const msgHtml = d.messages
    .map((m, i) => {
      const q = m.quest !== undefined ? findQuest(d, m.quest) : undefined
      const questRef = q
        ? `<a class="wt-msg-qref is-${q.tone}" href="${BASE}/quest">` +
          `<span class="wt-qid">#${q.n}</span>` +
          `<span class="wt-msg-qtitle">${esc(q.title)}</span>` +
          `<span class="wt-tag is-${q.tone}">${esc(q.state)}</span>` +
          `</a>`
        : ""

      const askHtml = m.ask
        ? `<div class="wt-ask-box" id="ask-${m.quest ?? i}" data-choice-group="chat-${i}">` +
          `<div class="wt-ask-head">${icon("you", 16)}<span>YOUR CALL REQUIRED</span></div>` +
          `<p class="wt-ask-q">${esc(m.ask.question)}</p>` +
          `<div class="wt-ask-choices">` +
          m.ask.choices
            .map(
              (ch, ci) =>
                `<button type="button" class="wt-choice-btn${ci === 0 ? " is-gold" : ""}" data-choice-btn data-choice-reply="1" data-choice-label="${esc(ch)}">${esc(ch)}</button>`,
            )
            .join("") +
          `</div>` +
          `<p class="wt-choice-ack" data-choice-ack hidden></p>` +
          `</div>`
        : ""

      return (
        `<article class="wt-msg is-from-${m.from}">` +
        `<div class="wt-msg-head">` +
        `<span class="wt-msg-who">${esc(m.name)}</span>` +
        `<span class="wt-msg-role">${m.from === "god" ? "GOD" : m.from === "leader" ? "LEADER" : "OWNER"}</span>` +
        `<time class="wt-msg-at">${esc(m.at)}</time>` +
        `</div>` +
        `<p class="wt-msg-text">${esc(m.text)}</p>` +
        questRef +
        askHtml +
        `</article>`
      )
    })
    .join("")

  const linkedDeck = linkedIds
    .map(n => findQuest(d, n))
    .filter((q): q is LookQuest => Boolean(q))
    .map(
      q =>
        `<a class="wt-linked-row is-${q.tone}" href="${BASE}/quest">` +
        `<span class="wt-linked-sigil">${questArt(q, 28)}</span>` +
        `<span class="wt-linked-body">` +
        `<span class="wt-linked-top"><span class="wt-qid">#${q.n}</span><span class="wt-tag is-${q.tone}">${esc(q.state)}</span></span>` +
        `<span class="wt-linked-title">${esc(q.title)}</span>` +
        `<span class="wt-linked-sub">${esc(q.city)} · ${esc(q.left)}</span>` +
        `</span>` +
        `</a>`,
    )
    .join("")

  const content =
    `<div class="wt-chat-layout">` +
    `<section class="wt-plate wt-chat-main" aria-label="Conversation with ${esc(d.god.name)}">` +
    `<div class="wt-chat-head">` +
    `<div class="wt-chat-god">` +
    `<span class="wt-chat-being">${beingArt(d.god.being, 40, d.god.level)}</span>` +
    `<div class="wt-chat-id">` +
    `<h1 class="wt-h1">${esc(d.god.name)} <span class="wt-lvl">L${d.god.level}</span></h1>` +
    `<p class="wt-sub">${esc(d.god.line)}</p>` +
    `</div>` +
    `</div>` +
    `<div class="wt-chat-counts" aria-label="Channel status">` +
    `<span class="wt-tag is-you">${counts.you} YOU</span>` +
    `<span class="wt-tag is-run">${counts.run} RUN</span>` +
    `<span class="wt-tag is-bad">${counts.bad} STOP</span>` +
    `</div>` +
    `</div>` +

    `<div class="wt-msg-stream" data-chat-stream aria-live="polite">${msgHtml}</div>` +

    `<form class="wt-composer" data-chat-form>` +
    `<label class="wt-sr" for="wt-chat-input">Write to ${esc(d.god.name)}</label>` +
    `<input id="wt-chat-input" class="wt-input" type="text" name="message" placeholder="Order ${esc(d.god.name)} or answer #42..." autocomplete="off" data-persist="chat-draft">` +
    `<button type="submit" class="wt-btn wt-btn-gold">${icon("send", 16)}<span>SEND</span></button>` +
    `</form>` +
    `</section>` +

    `<aside class="wt-plate wt-chat-aside" aria-labelledby="wt-linked-h">` +
    `<div class="wt-plate-head">` +
    `<h2 class="wt-h2" id="wt-linked-h">${icon("quests", 16)}<span>LINKED QUESTS</span></h2>` +
    `<span class="wt-plate-stat">${linkedIds.length} IN THREAD</span>` +
    `</div>` +
    `<div class="wt-linked-list">${linkedDeck}</div>` +
    `</aside>` +
    `</div>`

  return shell("chat", d, content)
}

/* ============================================================================
   3. QUEST — Strict order: What it is -> You -> Now -> Left -> Numbers -> Tasks -> Proof -> Angel
   ============================================================================ */

export function questPage(d: LookData): string {
  const q = findQuest(d, d.quest.n) ?? d.quests[0]!
  const askMsg = d.messages.find(m => m.quest === q.n && m.ask)
  const nowTask = d.quest.tasks.find(t => t.tone === "you" || t.tone === "run") ?? d.quest.tasks[0]
  const doneCount = d.quest.tasks.filter(t => t.tone === "done").length
  const passedProofs = d.quest.proof.filter(p => p.ok).length
  const pendingProofs = d.quest.proof.length - passedProofs

  const choicesHtml = askMsg?.ask
    ? `<div class="wt-ask-choices" data-choice-group="quest-${q.n}">` +
      askMsg.ask.choices
        .map(
          (ch, idx) =>
            `<button type="button" class="wt-choice-btn${idx === 0 ? " is-gold" : ""}" data-choice-btn data-choice-label="${esc(ch)}">${esc(ch)}</button>`,
        )
        .join("") +
      `</div><p class="wt-choice-ack" data-choice-ack hidden></p>`
    : `<div class="wt-row-actions"><button type="button" class="wt-btn wt-btn-gold" data-ship-btn="#${q.n}">CONFIRM ORDER</button></div>`

  const numbersHtml = d.quest.numbers
    .map(
      n =>
        `<div class="wt-num-cell">` +
        `<span class="wt-num-k">${esc(n.name)}</span>` +
        `<span class="wt-num-v">${esc(n.value)}</span>` +
        `</div>`,
    )
    .join("")

  const nextHtml = d.quest.next
    .map(
      (step, idx) =>
        `<li class="wt-left-item">` +
        `<span class="wt-left-idx">${String(idx + 1).padStart(2, "0")}</span>` +
        `<span class="wt-left-txt">${esc(step)}</span>` +
        `</li>`,
    )
    .join("")

  const tasksHtml = d.quest.tasks
    .map(
      t =>
        `<article class="wt-task-row is-${t.tone}">` +
        `<span class="wt-task-num">${String(t.n).padStart(2, "0")}</span>` +
        `<span class="wt-task-being">${beingArt(t.being, 32)}</span>` +
        `<div class="wt-task-body">` +
        `<div class="wt-task-top">` +
        `<strong class="wt-task-title">${esc(t.title)}</strong>` +
        `<span class="wt-tag is-${t.tone}">${esc(toneLabel(t.tone))}</span>` +
        `</div>` +
        `<div class="wt-task-meta">` +
        `<span>${esc(t.who)}</span>` +
        `<span class="wt-model-chip">${esc(t.model)}</span>` +
        `<span class="wt-task-since">${esc(t.since)}</span>` +
        `</div>` +
        `<p class="wt-task-note">${esc(t.note)}</p>` +
        `</div>` +
        `</article>`,
    )
    .join("")

  const proofHtml = d.quest.proof
    .map(
      p =>
        `<article class="wt-proof-row ${p.ok ? "is-ok" : "is-wait"}">` +
        `<div class="wt-proof-head">` +
        `<span class="wt-proof-mark ${p.ok ? "is-ok" : "is-wait"}">${icon(p.ok ? "check" : "you", 16)}</span>` +
        `<strong class="wt-proof-what">${esc(p.what)}</strong>` +
        `<span class="wt-proof-state ${p.ok ? "is-ok" : "is-wait"}">${p.ok ? "PROVEN" : "WAITING"}</span>` +
        `</div>` +
        (p.command ? `<pre class="wt-code">$ ${esc(p.command)}</pre>` : "") +
        `<pre class="wt-code wt-code-out">${esc(p.result)}</pre>` +
        `</article>`,
    )
    .join("")

  const content =
    `<div class="wt-quest-stack">` +
    // 1. WHAT IT IS
    `<section class="wt-plate wt-q-hero" aria-labelledby="wt-q-title">` +
    `<div class="wt-q-hero-top">` +
    `<span class="wt-q-sigil">${questArt(q, 52)}</span>` +
    `<div class="wt-q-hero-meta">` +
    `<div class="wt-order-kicker">` +
    `<span class="wt-qid">QUEST #${q.n}</span>` +
    `<span class="wt-tag is-${q.tone}">${esc(q.state)}</span>` +
    `<span class="wt-city-tag">${esc(q.city)}</span>` +
    `<span class="wt-city-tag">LEAD: ${esc(q.leader)}</span>` +
    `</div>` +
    `<h1 class="wt-h1" id="wt-q-title">${esc(q.title)}</h1>` +
    `</div>` +
    `</div>` +
    `<p class="wt-q-goal">${esc(d.quest.goal)}</p>` +
    `</section>` +

    // 2. WHAT YOU HAVE TO DO (Gold)
    `<section class="wt-plate is-you wt-q-you" aria-labelledby="wt-q-you-h">` +
    `<div class="wt-plate-head is-you">` +
    `<h2 class="wt-h2" id="wt-q-you-h">${icon("you", 16)}<span>WHAT YOU HAVE TO DO</span></h2>` +
    `<span class="wt-plate-stat is-you">1 CALL BLOCKS ANGEL</span>` +
    `</div>` +
    `<div class="wt-q-you-body">` +
    `<p class="wt-ask-q">${esc(askMsg?.ask?.question ?? "Confirm next step to resume the build.")}</p>` +
    choicesHtml +
    `</div>` +
    `</section>` +

    // 3. NOW & 4. LEFT side by side on desktop
    `<div class="wt-q-mid">` +
    `<section class="wt-plate" aria-labelledby="wt-q-now-h">` +
    `<div class="wt-plate-head">` +
    `<h2 class="wt-h2" id="wt-q-now-h">${icon("now", 16)}<span>NOW</span></h2>` +
    `<span class="wt-plate-stat">${doneCount}/${d.quest.tasks.length} PARTS DONE</span>` +
    `</div>` +
    (nowTask
      ? `<div class="wt-now-box">` +
        `<div class="wt-now-row">` +
        `<span class="wt-task-being">${beingArt(nowTask.being, 36)}</span>` +
        `<div class="wt-now-info">` +
        `<div class="wt-now-head"><strong>${esc(nowTask.who)}</strong><span class="wt-model-chip">${esc(nowTask.model)}</span><span class="wt-task-since">${esc(nowTask.since)}</span></div>` +
        `<p class="wt-now-title">${esc(nowTask.title)}</p>` +
        `<p class="wt-task-note">${esc(nowTask.note)}</p>` +
        `</div>` +
        `</div>` +
        progressBar(doneCount, d.quest.tasks.length, q.tone) +
        `</div>`
      : "") +
    `</section>` +

    `<section class="wt-plate" aria-labelledby="wt-q-left-h">` +
    `<div class="wt-plate-head">` +
    `<h2 class="wt-h2" id="wt-q-left-h">${icon("next", 16)}<span>LEFT</span></h2>` +
    `<span class="wt-plate-stat">${d.quest.next.length} STEPS</span>` +
    `</div>` +
    `<ol class="wt-left-list">${nextHtml}</ol>` +
    `<div class="wt-live-strip">` +
    `<span class="wt-live-k">TARGET LIVE</span>` +
    `<span class="wt-live-url">${esc(d.quest.live)}</span>` +
    `</div>` +
    `</section>` +
    `</div>` +

    // 5. NUMBERS
    `<section class="wt-plate" aria-labelledby="wt-q-num-h">` +
    `<div class="wt-plate-head">` +
    `<h2 class="wt-h2" id="wt-q-num-h">${icon("gauge", 16)}<span>NUMBERS</span></h2>` +
    `<span class="wt-plate-stat">TELEMETRY</span>` +
    `</div>` +
    `<div class="wt-num-grid">${numbersHtml}</div>` +
    `</section>` +

    // 6. TASKS
    `<section class="wt-plate" aria-labelledby="wt-q-tasks-h">` +
    `<div class="wt-plate-head">` +
    `<h2 class="wt-h2" id="wt-q-tasks-h">${icon("list", 16)}<span>TASKS</span></h2>` +
    `<span class="wt-plate-stat">${d.quest.tasks.length} ASSIGNED</span>` +
    `</div>` +
    `<div class="wt-task-list">${tasksHtml}</div>` +
    `</section>` +

    // 7. PROOF
    `<section class="wt-plate" aria-labelledby="wt-q-proof-h">` +
    `<div class="wt-plate-head">` +
    `<h2 class="wt-h2" id="wt-q-proof-h">${icon("tests", 16)}<span>PROOF</span></h2>` +
    `<span class="wt-plate-stat">${passedProofs}/${d.quest.proof.length} PROVEN · ${pendingProofs} WAITING</span>` +
    `</div>` +
    `<div class="wt-proof-list">${proofHtml}</div>` +
    `</section>` +

    // 8. THE ANGEL
    `<section class="wt-plate wt-angel-plate" aria-labelledby="wt-q-angel-h">` +
    `<div class="wt-plate-head">` +
    `<h2 class="wt-h2" id="wt-q-angel-h">${icon("shield", 16)}<span>THE ANGEL</span></h2>` +
    `<span class="wt-plate-stat">STANDING BY</span>` +
    `</div>` +
    `<div class="wt-angel-body">` +
    `<span class="wt-angel-art">${angelArt("waiting", 92)}</span>` +
    `<div class="wt-angel-copy">` +
    `<h3 class="wt-h3">Angel checks offline search once accents land</h3>` +
    `<p class="wt-sub">Verifies offline mode, empty queries, accented words, and long quotes at 360 px, 390 px, and 1440 px before shipping to live.</p>` +
    `<div class="wt-angel-meta">` +
    `<span class="wt-model-chip">MODEL: CLAUDE OPUS</span>` +
    `<span class="wt-model-chip">ROUND 1 OF 3</span>` +
    `</div>` +
    `</div>` +
    `</div>` +
    `</section>` +
    `</div>`

  return shell("quest", d, content)
}

/* ============================================================================
   4. BOARD — All Quests by Need, Working Filter, and Work-First Leaders
   ============================================================================ */

export function boardPage(d: LookData): string {
  const counts = countByTone(d.quests)
  const cities = Array.from(new Set(d.quests.map(q => q.city)))

  const filterButtons: { key: string; label: string; count: number; tone?: string }[] = [
    { key: "all", label: "ALL", count: d.quests.length },
    { key: "you", label: "YOU", count: counts.you, tone: "you" },
    { key: "bad", label: "STOPPED", count: counts.bad, tone: "bad" },
    { key: "run", label: "RUN", count: counts.run, tone: "run" },
    { key: "wait", label: "WAIT", count: counts.wait },
    { key: "done", label: "LIVE", count: counts.done },
  ]

  const filtersHtml = filterButtons
    .map(
      (f, idx) =>
        `<button type="button" class="wt-filter-btn${f.tone ? ` is-${f.tone}` : ""}${idx === 0 ? " is-active" : ""}" ` +
        `data-board-tone="${f.key}" aria-pressed="${idx === 0 ? "true" : "false"}">` +
        `<span>${f.label}</span><span class="wt-filter-n">${f.count}</span>` +
        `</button>`,
    )
    .join("")

  const citySelect =
    `<label class="wt-sr" for="wt-board-city">Filter by city</label>` +
    `<select id="wt-board-city" class="wt-select wt-board-city" data-board-city>` +
    `<option value="all">All cities (${cities.length})</option>` +
    cities.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join("") +
    `</select>`

  const groups: { tone: LookQuest["tone"]; heading: string }[] = [
    { tone: "you", heading: "NEEDS YOU" },
    { tone: "bad", heading: "STOPPED" },
    { tone: "run", heading: "RUNNING NOW" },
    { tone: "wait", heading: "QUEUED & PAUSED" },
    { tone: "done", heading: "LIVE" },
  ]

  const groupsHtml = groups
    .map(g => {
      const items = d.quests.filter(q => q.tone === g.tone)
      if (!items.length) return ""
      const rows = items
        .map(
          q =>
            `<article class="wt-board-row is-${q.tone}" data-quest-row data-tone="${q.tone}" data-city="${esc(q.city)}">` +
            `<span class="wt-board-sigil">${questArt(q, 32)}</span>` +
            `<div class="wt-board-main">` +
            `<div class="wt-order-kicker">` +
            `<span class="wt-qid">#${q.n}</span>` +
            `<span class="wt-tag is-${q.tone}">${esc(q.state)}</span>` +
            `<span class="wt-city-tag">${esc(q.city)}</span>` +
            `<span class="wt-run-eta">${esc(q.left)}</span>` +
            `</div>` +
            `<h3 class="wt-board-title"><a href="${BASE}/quest">${esc(q.title)}</a></h3>` +
            `<p class="wt-board-plain">${esc(q.plain)}</p>` +
            `<div class="wt-board-meta">` +
            `<span>LEAD: ${esc(q.leader)}</span>` +
            `<span class="wt-run-parts">${q.part}/${q.parts} PARTS</span>` +
            progressBar(q.part, q.parts, q.tone) +
            `</div>` +
            `</div>` +
            `<div class="wt-board-act">` +
            (q.tone === "you"
              ? `<a class="wt-btn wt-btn-gold" href="${BASE}/quest">${q.n === 41 ? "SHIP" : "DECIDE"}</a>`
              : q.tone === "bad"
                ? `<button type="button" class="wt-btn wt-btn-art" data-retry-btn="#${q.n}">${icon("retry", 15)}<span>RETRY</span></button>`
                : `<a class="wt-btn wt-btn-ghost" href="${BASE}/quest">OPEN</a>`) +
            `</div>` +
            `</article>`,
        )
        .join("")

      return (
        `<section class="wt-plate wt-board-group is-${g.tone}" data-board-group="${g.tone}" aria-labelledby="wt-bg-${g.tone}">` +
        `<div class="wt-plate-head${g.tone === "you" ? " is-you" : ""}">` +
        `<h2 class="wt-h2" id="wt-bg-${g.tone}">${icon(toneIcon(g.tone), 16)}<span>${g.heading}</span></h2>` +
        `<span class="wt-plate-stat${g.tone === "you" ? " is-you" : ""}" data-group-count>${items.length}</span>` +
        `</div>` +
        `<div class="wt-board-list">${rows}</div>` +
        `</section>`
      )
    })
    .join("")

  const leadersHtml = d.leaders
    .map(
      l =>
        `<article class="wt-leader-row">` +
        `<span class="wt-leader-art">${beingArt(l.being, 40, l.level)}</span>` +
        `<div class="wt-leader-body">` +
        `<div class="wt-leader-top">` +
        `<strong class="wt-leader-name">${esc(l.name)}</strong>` +
        `<span class="wt-lvl">L${l.level}</span>` +
        `<span class="wt-city-tag">${esc(l.field)}</span>` +
        `</div>` +
        `<p class="wt-leader-doing">${esc(l.doing)}</p>` +
        `</div>` +
        `</article>`,
    )
    .join("")

  const content =
    `<div class="wt-board-layout">` +
    `<div class="wt-board-col">` +
    `<section class="wt-plate wt-filter-bar" aria-label="Filter quests">` +
    `<div class="wt-filter-row" role="group" aria-label="Status filter">${filtersHtml}</div>` +
    `<div class="wt-filter-tools">` +
    citySelect +
    `<span class="wt-filter-summary" data-board-summary aria-live="polite">Showing ${d.quests.length} of ${d.quests.length} quests</span>` +
    `</div>` +
    `</section>` +
    `<div class="wt-board-groups">${groupsHtml}</div>` +
    `<div class="wt-plate wt-empty-plate" data-board-empty hidden>` +
    `${icon("empty", 22)}<p>No quests match this filter. Switch back to ALL to view the full board.</p>` +
    `</div>` +
    `</div>` +

    `<aside class="wt-plate wt-leaders-col" aria-labelledby="wt-leaders-h">` +
    `<div class="wt-plate-head">` +
    `<h2 class="wt-h2" id="wt-leaders-h">${icon("heroes", 16)}<span>LEADERS</span></h2>` +
    `<span class="wt-plate-stat">${d.leaders.length} ON DUTY</span>` +
    `</div>` +
    `<div class="wt-leader-list">${leadersHtml}</div>` +
    `</aside>` +
    `</div>`

  return shell("board", d, content)
}
