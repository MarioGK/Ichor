/** Comparison page for /looks: shows all three candidate design looks side by side. */
import { bloom, esc, icon } from "./art.ts"
import { ratio } from "./measure.ts"
import { PAGE_IDS, PAGE_NAMES, type Look, type LookId } from "./types.ts"
import { WEAK } from "./weak.ts"

const ORDINAL: Record<LookId, string> = {
  first: "First",
  second: "Second",
  third: "Third",
}

function lowestContrast(look: Look): number | null {
  if (!look.contrast.length) return null
  let lowest = Infinity
  for (const pair of look.contrast) {
    try {
      const r = ratio(pair.ink, pair.ground)
      if (r < lowest) lowest = r
    } catch {}
  }
  return Number.isFinite(lowest) ? lowest : null
}

function renderCard(look: Look, weightBytes: number): string {
  const word = ORDINAL[look.id]
  const minRatio = lowestContrast(look)
  const contrastLabel = minRatio !== null ? `${minRatio.toFixed(1)}:1` : "n/a"
  const kb = (weightBytes / 1024).toFixed(1)
  const frameTitle = `${word} look, ${look.name}: ${PAGE_NAMES.start}`
  const extrasHtml = look.extras.length
    ? `<div class="cmp-extras"><span class="cmp-extras-label">Extras:</span> ${look.extras.map(e => `<span class="cmp-extra">${esc(e)}</span>`).join("")}</div>`
    : ""

  return (
    `<article class="cmp-card" data-look="${look.id}" data-word="${word}" data-name="${esc(look.name)}">\n` +
    `  <div class="cmp-card-head">\n` +
    `    <div class="cmp-card-top">\n` +
    `      <div class="cmp-card-id">\n` +
    `        <h2 class="cmp-word">${word}</h2>\n` +
    `        <span class="cmp-name">${esc(look.name)}</span>\n` +
    `      </div>\n` +
    `      <a class="cmp-try" href="/looks/${look.id}/start"><span>Try it</span><span class="cmp-try-ic" aria-hidden="true">${icon("out", 14)}</span></a>\n` +
    `    </div>\n` +
    `    <p class="cmp-better">${esc(look.better)}</p>\n` +
    `    <div class="cmp-stats">\n` +
    `      <span class="cmp-stat"><strong class="cmp-num">${contrastLabel}</strong> lowest contrast</span>\n` +
    `      <span class="cmp-sep" aria-hidden="true">·</span>\n` +
    `      <span class="cmp-stat"><strong class="cmp-num">${kb} KB</strong> gz</span>\n` +
    `      <span class="cmp-note">Page, style and script of the look alone, without the program of Ichor.</span>\n` +
    `    </div>\n` +
    (extrasHtml ? `    ${extrasHtml}\n` : "") +
    `  </div>\n` +
    `  <div class="cmp-stage">\n` +
    `    <div class="cmp-viewport">\n` +
    `      <iframe class="cmp-frame" src="/looks/${look.id}/start" loading="lazy" title="${esc(frameTitle)}" width="390" height="844"></iframe>\n` +
    `    </div>\n` +
    `  </div>\n` +
    `</article>`
  )
}

function renderAnswers(looks: readonly Look[]): string {
  return looks
    .map(look => {
      const word = ORDINAL[look.id]
      const items = look.answers.map(a => `<li>${esc(a)}</li>`).join("")
      return (
        `<article class="cmp-answer-card">` +
        `<h3 class="cmp-answer-head"><span class="cmp-answer-ord">${word}</span><span class="cmp-answer-name">${esc(look.name)}</span></h3>` +
        `<ul class="cmp-answer-list">${items}</ul>` +
        `</article>`
      )
    })
    .join("\n")
}

function renderWeak(): string {
  return WEAK.map(
    item =>
      `<li class="cmp-weak-item">` +
      `<div class="cmp-weak-top"><span class="cmp-weak-page">${esc(item.page)}</span><span class="cmp-weak-kind">${esc(item.kind)}</span></div>` +
      `<p class="cmp-weak-what">${esc(item.what)}</p>` +
      `</li>`,
  ).join("\n")
}

export function comparePage(x: { looks: readonly Look[]; weight: Record<LookId, number> }): string {
  const pageButtons = PAGE_IDS.map(
    page =>
      `<button type="button" class="cmp-page-btn" data-page="${page}" data-label="${esc(PAGE_NAMES[page])}" aria-pressed="${page === "start" ? "true" : "false"}">${esc(PAGE_NAMES[page])}</button>`,
  ).join("")

  const jumpButtons = x.looks
    .map(
      (look, idx) =>
        `<button type="button" class="cmp-jump-btn" data-jump="${look.id}" aria-pressed="${idx === 0 ? "true" : "false"}">${ORDINAL[look.id]}</button>`,
    )
    .join("")

  const cards = x.looks.map(look => renderCard(look, x.weight[look.id] ?? 0)).join("\n")

  return (
    `<div class="cmp-root" data-mode="phone" data-page="start">\n` +
    `<header class="cmp-head">\n` +
    `  <div class="cmp-bar">\n` +
    `    <div class="cmp-intro">\n` +
    `      <span class="cmp-mark" aria-hidden="true">${bloom(24)}</span>\n` +
    `      <h1 class="cmp-title">Looks</h1>\n` +
    `      <p class="cmp-lead">Three complete looks for Ichor on the same data, side by side so you can compare and pick.</p>\n` +
    `    </div>\n` +
    `    <div class="cmp-mode" role="group" aria-label="Frame size">\n` +
    `      <button type="button" class="cmp-mode-btn" data-mode="phone" aria-pressed="true">Phone</button>\n` +
    `      <button type="button" class="cmp-mode-btn" data-mode="desktop" aria-pressed="false">Desktop</button>\n` +
    `    </div>\n` +
    `  </div>\n` +
    `  <div class="cmp-controls">\n` +
    `    <nav class="cmp-pages" aria-label="Page to compare">${pageButtons}</nav>\n` +
    `    <div class="cmp-jump" role="group" aria-label="Jump to a look">${jumpButtons}</div>\n` +
    `  </div>\n` +
    `</header>\n` +
    `<main class="cmp-main">\n` +
    `  <section class="cmp-stage-wrap" aria-label="Three looks side by side">\n` +
    `    <div class="cmp-rail" id="cmp-rail">\n` +
    `${cards}\n` +
    `    </div>\n` +
    `  </section>\n` +
    `  <section class="cmp-section" aria-labelledby="cmp-answers-h">\n` +
    `    <h2 class="cmp-section-title" id="cmp-answers-h">How each look answers the weak points</h2>\n` +
    `    <div class="cmp-answers-grid">\n` +
    `${renderAnswers(x.looks)}\n` +
    `    </div>\n` +
    `  </section>\n` +
    `  <section class="cmp-section" aria-labelledby="cmp-weak-h">\n` +
    `    <h2 class="cmp-section-title" id="cmp-weak-h">What is weak on today&apos;s pages</h2>\n` +
    `    <ol class="cmp-weak-list">\n` +
    `${renderWeak()}\n` +
    `    </ol>\n` +
    `  </section>\n` +
    `</main>\n` +
    `<footer class="cmp-ask">\n` +
    `  <span class="cmp-ask-ic" aria-hidden="true">${icon("you", 20)}</span>\n` +
    `  <p class="cmp-ask-text">Tell your God which one you want. You can also mix, such as: the first, with the cards of the third.</p>\n` +
    `</footer>\n` +
    `</div>`
  )
}
