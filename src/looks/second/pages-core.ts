/** Core chronicle pages: start (map), chat, quest, and board. */
import { angelArt, beingArt, citadelArt, cityArt, esc, icon, questArt } from "../art.ts"
import type { LookData, LookQuest, Tone } from "../types.ts"
import { chapter, countByTone, findQuest, href, questLine, shell, toneGlyph } from "./chrome.ts"

function mapSvg(d: LookData): string {
  const roads = d.cities
    .map(c => `<line class="ch-road" data-tone="${c.tone}" x1="50" y1="50" x2="${c.x}" y2="${c.y}" />`)
    .join("")
  return (
    `<svg class="ch-atlas-lines" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">` +
      `<circle class="ch-ring" cx="50" cy="50" r="18" />` +
      `<circle class="ch-ring" cx="50" cy="50" r="34" />` +
      `<circle class="ch-ring" cx="50" cy="50" r="46" />` +
      roads +
    `</svg>`
  )
}

export function startPage(d: LookData): string {
  const counts = countByTone(d.quests)
  const youQuests = d.quests.filter(q => q.tone === "you")
  const activeQuests = d.quests.filter(q => q.tone === "run" || q.tone === "bad")
  const firstCity = d.cities.find(c => c.tone === "you") ?? d.cities[0]

  const hero = chapter({
    className: "ch-hero",
    margin:
      `<span class="ch-eyebrow">Night Chronicle</span>` +
      `<span class="ch-margin-stat ch-desk-only" data-tone="you">${counts.you} waiting on you</span>` +
      `<span class="ch-margin-stat ch-desk-only" data-tone="run">${counts.run} running now</span>` +
      `<span class="ch-margin-stat ch-desk-only">${counts.done} live</span>`,
    body:
      `<h1 class="ch-lead">${counts.you === 1 ? "One decision waits" : `${counts.you} decisions wait`} for your word while ${counts.run} quests are being written.</h1>` +
      `<p class="ch-sub">${esc(d.god.line)}</p>`,
  })

  const youRows = youQuests.map(q => {
    const isAsk = q.n === 42
    const primary = isAsk
      ? `<a class="ch-btn ch-btn-gold" href="${href("chat")}#ask">${icon("chat", 16)}<span>Answer</span></a>`
      : `<button type="button" class="ch-btn ch-btn-gold" data-ship-quest="${q.n}">${icon("launch", 16)}<span>Ship live</span></button>`
    return (
      `<article class="ch-call" data-quest="${q.n}">` +
        `<div class="ch-call-top">` +
          `<span class="ch-sigil">${questArt(q, 32)}</span>` +
          `<div class="ch-call-copy">` +
            `<h2 class="ch-call-title"><a class="ch-title-link" href="${href("quest")}">${esc(q.title)}</a></h2>` +
            `<p class="ch-call-meta"><span class="ch-num">#${q.n}</span> · ${esc(q.city)} · ${esc(q.state)}</p>` +
          `</div>` +
        `</div>` +
        `<div class="ch-call-foot">` +
          `<p class="ch-plain">${esc(q.plain)}</p>` +
          `<div class="ch-actions">${primary}</div>` +
        `</div>` +
      `</article>`
    )
  }).join("")

  const needsYou = chapter({
    tone: "you",
    margin:
      `<span class="ch-eyebrow" data-tone="you">${icon("you", 14)}<span>Needs you</span></span>` +
      `<span class="ch-margin-note">Gold marks only what waits for your hand.</span>`,
    body: youRows,
  })

  const cityButtons = d.cities.map(c => {
    const selected = firstCity && c.id === firstCity.id ? "true" : "false"
    return (
      `<button type="button" class="ch-city" data-city-id="${esc(c.id)}" data-tone="${c.tone}" data-city-name="${esc(c.name)}" data-city-note="${esc(c.note)}" data-city-count="${c.quests.length}" aria-pressed="${selected}" style="left:${c.x}%;top:${c.y}%">` +
        `<span class="ch-city-art" aria-hidden="true">${cityArt(c.stage, 28)}</span>` +
        `<span class="ch-city-name">${esc(c.name)}</span>` +
        `<span class="ch-city-count">${c.quests.length}</span>` +
      `</button>`
    )
  }).join("")

  const atlas = chapter({
    margin:
      `<span class="ch-eyebrow">${icon("map", 14)}<span>The Atlas</span></span>` +
      `<span class="ch-margin-stat">${d.cities.length} fields of work</span>` +
      `<span class="ch-margin-note">One road from the Citadel to each field. Tap a city to read its ledger.</span>`,
    body:
      `<div class="ch-atlas" role="region" aria-label="Lantern fields map">` +
        mapSvg(d) +
        `<div class="ch-citadel" style="left:50%;top:50%">` +
          `<span class="ch-citadel-art" aria-hidden="true">${citadelArt(d.citadel, 64)}</span>` +
          `<span class="ch-citadel-name">${esc(d.god.name)}</span>` +
        `</div>` +
        cityButtons +
      `</div>` +
      `<div class="ch-atlas-note" data-atlas-readout aria-live="polite">` +
        `<div class="ch-atlas-note-text">` +
          `<strong class="ch-atlas-city" data-atlas-name>${esc(firstCity?.name ?? "")}</strong>` +
          `<span class="ch-atlas-desc" data-atlas-desc>${esc(firstCity?.note ?? "")}</span>` +
        `</div>` +
        `<a class="ch-btn ch-btn-quiet" href="${href("board")}">${icon("quests", 16)}<span>Board</span></a>` +
      `</div>`,
  })

  const wish = chapter({
    margin:
      `<span class="ch-eyebrow">${icon("send", 14)}<span>New wish</span></span>` +
      `<span class="ch-margin-note">Tell Lantern what should change next.</span>`,
    body:
      `<form class="ch-inline-form" data-wish-form>` +
        `<label class="ch-sr" for="ch-wish-input">Write a wish for Lantern</label>` +
        `<input id="ch-wish-input" class="ch-field" type="text" name="wish" autocomplete="off" placeholder="Write a wish for Lantern..." data-persist="second:wish">` +
        `<button type="submit" class="ch-btn ch-btn-ink">${icon("send", 16)}<span>Send</span></button>` +
      `</form>` +
      `<div class="ch-wish-log" data-wish-log aria-live="polite"></div>`,
  })

  const running = chapter({
    margin:
      `<span class="ch-eyebrow" data-tone="run">${icon("now", 14)}<span>Writing now</span></span>` +
      `<span class="ch-margin-stat">${counts.run} moving · ${counts.bad} stopped</span>` +
      `<span class="ch-margin-note">Tap any line to open its details where it stands.</span>`,
    body:
      `<div class="ch-ledger">` +
        activeQuests
          .map(q => questLine(q, q.tone === "bad" ? { actionKind: "retry", actionLabel: "Try again" } : {}))
          .join("") +
      `</div>` +
      `<div class="ch-foot-links">` +
        `<a class="ch-btn ch-btn-quiet" href="${href("board")}">${icon("list", 16)}<span>All ${d.quests.length} quests</span></a>` +
        `<a class="ch-btn ch-btn-quiet" href="${href("teach")}">${icon("tune", 16)}<span>Teach models</span></a>` +
      `</div>`,
  })

  return shell("start", d, hero + needsYou + atlas + wish + running)
}

function renderMessage(d: LookData, m: LookData["messages"][number]): string {
  const linked = m.quest !== undefined ? findQuest(d, m.quest) : undefined
  const linkHtml = linked
    ? `<div class="ch-msg-link"><a class="ch-inline-quest" data-tone="${linked.tone}" href="${href("quest")}">` +
        `<span class="ch-num">#${linked.n}</span>` +
        `<span class="ch-inline-quest-title">${esc(linked.title)}</span>` +
        `<span class="ch-inline-quest-state">${esc(linked.state)}</span>` +
      `</a></div>`
    : ""

  const askHtml = m.ask
    ? `<div class="ch-ask" id="ask">` +
        `<p class="ch-ask-kicker">${icon("you", 15)}<span>Waiting for your choice</span></p>` +
        `<p class="ch-ask-q">${esc(m.ask.question)}</p>` +
        `<div class="ch-ask-choices" role="group" aria-label="${esc(m.ask.question)}">` +
          m.ask.choices
            .map(
              (choice, idx) =>
                `<button type="button" class="ch-btn ch-btn-choice" data-ask-choice="${esc(choice)}" data-choice-index="${idx}">` +
                  `<span class="ch-num">${idx + 1}.</span><span>${esc(choice)}</span>` +
                `</button>`,
            )
            .join("") +
        `</div>` +
        `<p class="ch-ask-status" data-ask-status aria-live="polite"></p>` +
      `</div>`
    : ""

  const whoBadge = m.from === "god"
    ? `<span class="ch-msg-art" aria-hidden="true">${beingArt(d.god.being, 24, d.god.level)}</span>`
    : ""

  return (
    `<article class="ch-msg" data-from="${m.from}">` +
      `<header class="ch-msg-meta">` +
        whoBadge +
        `<span class="ch-msg-who">${esc(m.name)}</span>` +
        `<time class="ch-num ch-msg-at">${esc(m.at)}</time>` +
      `</header>` +
      `<div class="ch-msg-body">` +
        `<p class="ch-msg-text">${esc(m.text)}</p>` +
        linkHtml +
        askHtml +
      `</div>` +
    `</article>`
  )
}

export function chatPage(d: LookData): string {
  const counts = countByTone(d.quests)
  const askIdx = d.messages.findIndex(m => Boolean(m.ask))
  const splitAt = askIdx > 1 ? askIdx - 1 : 0
  const earlier = d.messages.slice(0, splitAt)
  const recent = d.messages.slice(splitAt)

  const hero = chapter({
    className: "ch-hero",
    margin:
      `<span class="ch-eyebrow">${icon("chat", 14)}<span>Conversation</span></span>` +
      `<span class="ch-margin-stat">${esc(d.god.name)} · Lv ${d.god.level}</span>`,
    body:
      `<h1 class="ch-lead">${esc(d.god.name)} asks one question before the Angel checks #42.</h1>` +
      `<div class="ch-status-line" aria-label="Quest summary">` +
        `<span data-tone="you">${icon("you", 14)}<span>${counts.you} waiting on you</span></span>` +
        `<span class="ch-sep" aria-hidden="true">·</span>` +
        `<span data-tone="run">${icon("now", 14)}<span>${counts.run} running</span></span>` +
        `<span class="ch-sep" aria-hidden="true">·</span>` +
        `<span data-tone="bad">${icon("alert", 14)}<span>${counts.bad} stopped</span></span>` +
      `</div>`,
  })

  const earlierHtml = earlier.length
    ? `<details class="ch-earlier">` +
        `<summary class="ch-earlier-sum">` +
          `<span>Earlier today · ${earlier.length} messages from ${esc(d.god.name)}, Maren, and you</span>` +
          `<span class="ch-entry-caret" aria-hidden="true">${icon("down", 16)}</span>` +
        `</summary>` +
        `<div class="ch-stream">${earlier.map(m => renderMessage(d, m)).join("")}</div>` +
      `</details>`
    : ""

  const stream = chapter({
    margin:
      `<span class="ch-eyebrow">Transcript</span>` +
      `<span class="ch-margin-note">Quest references stay quiet beside the words so talk stays clear.</span>`,
    body:
      earlierHtml +
      `<div class="ch-stream" data-chat-stream>${recent.map(m => renderMessage(d, m)).join("")}</div>` +
      `<form class="ch-composer" data-chat-form>` +
        `<label class="ch-sr" for="ch-chat-input">Reply to ${esc(d.god.name)}</label>` +
        `<textarea id="ch-chat-input" class="ch-field ch-textarea" name="message" rows="2" placeholder="Reply to ${esc(d.god.name)}..." data-persist="second:chat"></textarea>` +
        `<div class="ch-composer-bar">` +
          `<span class="ch-micro">Draft stays saved here while you read.</span>` +
          `<button type="submit" class="ch-btn ch-btn-ink">${icon("send", 16)}<span>Send</span></button>` +
        `</div>` +
      `</form>`,
  })

  return shell("chat", d, hero + stream)
}

export function questPage(d: LookData): string {
  const q = findQuest(d, d.quest.n) ?? d.quests[0]!
  const activeTask = d.quest.tasks.find(t => t.tone === "you" || t.tone === "run") ?? d.quest.tasks[0]
  const askMsg = d.messages.find(m => m.quest === q.n && m.ask)
  const passedCount = d.quest.proof.filter(p => p.ok).length

  // 1. What it is
  const whatItIs = chapter({
    className: "ch-hero",
    margin:
      `<span class="ch-eyebrow">Quest #${q.n} · ${esc(q.city)}</span>` +
      `<span class="ch-margin-art">${questArt(q, 52)}</span>` +
      `<span class="ch-margin-stat">Leader ${esc(q.leader)}</span>`,
    body:
      `<h1 class="ch-lead">${esc(q.title)}</h1>` +
      `<p class="ch-sub">${esc(d.quest.goal)}</p>`,
  })

  // 2. What you have to do (Gold)
  const choices = askMsg?.ask?.choices ?? [
    "Ignore accents so cafe finds café",
    "Match exact letters only",
  ]
  const yourPart = chapter({
    tone: "you",
    margin:
      `<span class="ch-eyebrow" data-tone="you">${icon("you", 14)}<span>What you do</span></span>` +
      `<span class="ch-margin-note">One tap unblocks part 4 and hands #${q.n} to the Angel.</span>`,
    body:
      `<p class="ch-ask-q">${esc(askMsg?.ask?.question ?? "Pick how offline search should match accented words.")}</p>` +
      `<div class="ch-ask-choices" role="group" aria-label="Accent choice">` +
        choices
          .map(
            (c, i) =>
              `<button type="button" class="ch-btn ${i === 0 ? "ch-btn-gold" : "ch-btn-choice"}" data-ask-choice="${esc(c)}">` +
                `<span>${esc(c)}</span>` +
              `</button>`,
          )
          .join("") +
      `</div>` +
      `<p class="ch-ask-status" data-ask-status aria-live="polite"></p>`,
  })

  // 3. Now
  const nowSec = chapter({
    margin:
      `<span class="ch-eyebrow" data-tone="run">${icon("now", 14)}<span>Now</span></span>` +
      `<span class="ch-margin-stat">${esc(activeTask?.since ?? "Active")}</span>`,
    body: activeTask
      ? `<div class="ch-now-row">` +
          `<span class="ch-being">${beingArt(activeTask.being, 36)}</span>` +
          `<div class="ch-now-copy">` +
            `<p class="ch-now-title">${esc(activeTask.who)} works on part ${activeTask.n}: ${esc(activeTask.title)}</p>` +
            `<p class="ch-plain">${esc(activeTask.note)}</p>` +
            `<p class="ch-micro">Model ${esc(activeTask.model)} · Started ${esc(activeTask.since)}</p>` +
          `</div>` +
        `</div>`
      : `<p class="ch-plain">Nothing is running right now.</p>`,
  })

  // 4. Left
  const leftSec = chapter({
    margin:
      `<span class="ch-eyebrow">${icon("next", 14)}<span>Left</span></span>` +
      `<span class="ch-margin-stat">${d.quest.next.length} steps to live</span>`,
    body:
      `<ol class="ch-steps">` +
        d.quest.next
          .map(
            (step, idx) =>
              `<li class="ch-step"><span class="ch-num ch-step-n">0${idx + 1}</span><span>${esc(step)}</span></li>`,
          )
          .join("") +
      `</ol>` +
      `<p class="ch-live-url"><span class="ch-micro">When live:</span> <a class="ch-url-link" href="${esc(d.quest.live)}">${icon("out", 14)}<span>${esc(d.quest.live)}</span></a></p>`,
  })

  // 5. Numbers
  const numbersSec = chapter({
    margin:
      `<span class="ch-eyebrow">${icon("info", 14)}<span>Numbers</span></span>` +
      `<span class="ch-margin-note">Every count in one ledger.</span>`,
    body:
      `<dl class="ch-numbers">` +
        d.quest.numbers
          .map(
            n =>
              `<div class="ch-num-cell">` +
                `<dt>${esc(n.name)}</dt>` +
                `<dd class="ch-num">${esc(n.value)}</dd>` +
              `</div>`,
          )
          .join("") +
      `</dl>`,
  })

  // 6. Tasks
  const tasksSec = chapter({
    margin:
      `<span class="ch-eyebrow">${icon("quests", 14)}<span>Tasks</span></span>` +
      `<span class="ch-margin-stat">${d.quest.tasks.filter(t => t.tone === "done").length} of ${d.quest.tasks.length} done</span>`,
    body:
      `<div class="ch-ledger">` +
        d.quest.tasks
          .map(
            t =>
              `<details class="ch-entry" data-tone="${t.tone}">` +
                `<summary class="ch-entry-head">` +
                  `<span class="ch-being">${beingArt(t.being, 28)}</span>` +
                  `<span class="ch-entry-main">` +
                    `<span class="ch-entry-title"><span class="ch-num">${t.n}.</span> ${esc(t.title)}</span>` +
                    `<span class="ch-entry-meta">` +
                      `<span class="ch-state" data-tone="${t.tone}">${icon(toneGlyph(t.tone), 14)}<span>${esc(t.who)}</span></span>` +
                      `<span class="ch-sep" aria-hidden="true">/</span>` +
                      `<span>${esc(t.model)}</span>` +
                      `<span class="ch-sep" aria-hidden="true">/</span>` +
                      `<span class="ch-num">${esc(t.since)}</span>` +
                    `</span>` +
                  `</span>` +
                  `<span class="ch-entry-caret" aria-hidden="true">${icon("down", 16)}</span>` +
                `</summary>` +
                `<div class="ch-entry-body"><p class="ch-plain">${esc(t.note)}</p></div>` +
              `</details>`,
          )
          .join("") +
      `</div>`,
  })

  // 7. Proof
  const proofSec = chapter({
    margin:
      `<span class="ch-eyebrow">${icon("shield", 14)}<span>Proof</span></span>` +
      `<span class="ch-margin-stat">${passedCount} of ${d.quest.proof.length} passed</span>` +
      `<span class="ch-margin-note">Command and real output, never a summary.</span>`,
    body:
      `<div class="ch-ledger">` +
        d.quest.proof
          .map(
            p =>
              `<details class="ch-entry" data-tone="${p.ok ? "done" : "bad"}"${p.ok ? "" : " open"}>` +
                `<summary class="ch-entry-head">` +
                  `<span class="ch-proof-mark" data-tone="${p.ok ? "done" : "bad"}">${icon(p.ok ? "check" : "alert", 18)}</span>` +
                  `<span class="ch-entry-main">` +
                    `<span class="ch-entry-title">${esc(p.what)}</span>` +
                    `<span class="ch-entry-meta"><span>${p.ok ? "Passed" : "Needs your choice before re-run"}</span></span>` +
                  `</span>` +
                  `<span class="ch-entry-caret" aria-hidden="true">${icon("down", 16)}</span>` +
                `</summary>` +
                `<div class="ch-entry-body">` +
                  (p.command ? `<pre class="ch-code"><code>$ ${esc(p.command)}</code></pre>` : "") +
                  `<pre class="ch-code ch-code-out"><code>${esc(p.result)}</code></pre>` +
                `</div>` +
              `</details>`,
          )
          .join("") +
      `</div>`,
  })

  // 8. The Angel
  const angelSec = chapter({
    margin:
      `<span class="ch-eyebrow">${icon("judge", 14)}<span>The Angel</span></span>` +
      `<span class="ch-margin-stat">Round 1 of 3</span>`,
    body:
      `<div class="ch-angel">` +
        `<span class="ch-angel-art" aria-hidden="true">${angelArt("waiting", 88)}</span>` +
        `<div class="ch-angel-copy">` +
          `<h2 class="ch-sec-head">The Angel waits for the last proof</h2>` +
          `<p class="ch-plain">Once your accent choice lands and the fourth proof passes, the Angel will verify offline search at 360 px, 390 px, and 1440 px before #${q.n} can go live.</p>` +
        `</div>` +
      `</div>`,
  })

  return shell("quest", d, whatItIs + yourPart + nowSec + leftSec + numbersSec + tasksSec + proofSec + angelSec)
}

export function boardPage(d: LookData): string {
  const counts = countByTone(d.quests)

  const filters: readonly { id: "all" | Tone; label: string; n: number }[] = [
    { id: "all", label: "All", n: d.quests.length },
    { id: "you", label: "You", n: counts.you },
    { id: "run", label: "Running", n: counts.run },
    { id: "bad", label: "Stopped", n: counts.bad },
    { id: "wait", label: "Queued", n: counts.wait },
    { id: "done", label: "Live", n: counts.done },
  ]

  const hero = chapter({
    className: "ch-hero",
    margin:
      `<span class="ch-eyebrow">${icon("list", 14)}<span>Quest board</span></span>` +
      `<span class="ch-margin-stat">${d.quests.length} total quests</span>`,
    body:
      `<h1 class="ch-lead">${counts.you} wait for you, ${counts.run} are moving, and ${counts.bad} stopped on a check.</h1>` +
      `<div class="ch-filter-bar" role="tablist" aria-label="Filter quests by state">` +
        filters
          .map(
            (f, i) =>
              `<button type="button" role="tab" class="ch-tab" data-board-filter="${f.id}" data-tone="${f.id === "all" ? "" : f.id}" aria-selected="${i === 0 ? "true" : "false"}">` +
                `<span>${esc(f.label)}</span>` +
                `<span class="ch-num ch-tab-n">${f.n}</span>` +
              `</button>`,
          )
          .join("") +
      `</div>`,
  })

  const groups: readonly { tone: Tone; heading: string; note: string }[] = [
    { tone: "you", heading: "Waits for you", note: "Needs your approval or answer." },
    { tone: "bad", heading: "Stopped", note: "Halted by a failing check before anything broke." },
    { tone: "run", heading: "Running now", note: "Actively being built or checked by the Angel." },
    { tone: "wait", heading: "Queued & paused", note: "Lined up behind current work." },
    { tone: "done", heading: "Live", note: "Delivered and running on your shelf." },
  ]

  const boardGroups = groups
    .map(g => {
      const items: LookQuest[] = d.quests.filter(q => q.tone === g.tone)
      if (!items.length) return ""
      return (
        `<div class="ch-board-group" data-group-tone="${g.tone}">` +
          chapter({
            tone: g.tone === "you" ? "you" : undefined,
            margin:
              `<span class="ch-eyebrow" data-tone="${g.tone}">${icon(toneGlyph(g.tone), 14)}<span>${esc(g.heading)}</span></span>` +
              `<span class="ch-margin-stat">${items.length} ${items.length === 1 ? "quest" : "quests"}</span>` +
              `<span class="ch-margin-note">${esc(g.note)}</span>`,
            body:
              `<div class="ch-ledger">` +
                items
                  .map(q =>
                    questLine(
                      q,
                      q.tone === "you"
                        ? q.n === 42
                          ? { actionKind: "gold", actionLabel: "Answer", actionHref: `${href("chat")}#ask` }
                          : { actionKind: "ship", actionLabel: "Ship live" }
                        : q.tone === "bad"
                          ? { actionKind: "retry", actionLabel: "Try again" }
                          : {},
                    ),
                  )
                  .join("") +
              `</div>`,
          }) +
        `</div>`
      )
    })
    .join("")

  const leadersSec = chapter({
    margin:
      `<span class="ch-eyebrow">${icon("heroes", 14)}<span>Leaders</span></span>` +
      `<span class="ch-margin-stat">${d.leaders.length} on duty</span>` +
      `<span class="ch-margin-note">Work first, portraits compact.</span>`,
    body:
      `<div class="ch-leaders">` +
        d.leaders
          .map(
            l =>
              `<article class="ch-leader">` +
                `<span class="ch-being">${beingArt(l.being, 40, l.level)}</span>` +
                `<div class="ch-leader-copy">` +
                  `<div class="ch-leader-head">` +
                    `<h2 class="ch-leader-name">${esc(l.name)}</h2>` +
                    `<span class="ch-num ch-micro">Lv ${l.level} · ${esc(l.field)}</span>` +
                  `</div>` +
                  `<p class="ch-plain">${esc(l.doing)}</p>` +
                `</div>` +
              `</article>`,
          )
          .join("") +
      `</div>`,
  })

  return shell("board", d, hero + `<div data-board-list>${boardGroups}</div>` + leadersSec)
}
