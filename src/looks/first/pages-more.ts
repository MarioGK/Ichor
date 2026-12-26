/** War Table secondary pages: Settings control deck, Teach Models doctrine console, and Design System spec. */
import { beingArt, bloom, esc, icon, questArt, type AnyUiIconName } from "../art.ts"
import type { LookData, LookModel, LookSetting } from "../types.ts"
import { BASE, shell } from "./shell.ts"

/* ============================================================================
   5. SETTINGS — Unified Single-Nav Control Deck (groups, search, reactive controls)
   ============================================================================ */

export function settingsPage(d: LookData): string {
  const groups = Array.from(new Set(d.settings.map(s => s.group)))

  const groupTabs =
    `<button type="button" class="wt-filter-btn is-active" data-set-group-btn="all" aria-pressed="true">ALL</button>` +
    groups
      .map(
        g =>
          `<button type="button" class="wt-filter-btn" data-set-group-btn="${esc(g)}" aria-pressed="false">${esc(g.toUpperCase())}</button>`,
      )
      .join("")

  const renderControl = (s: LookSetting, idx: number): string => {
    const id = `wt-set-${idx}`
    if (s.kind === "switch") {
      const on = s.value === "on"
      return (
        `<button type="button" class="wt-switch${on ? " is-on" : ""}" id="${id}" role="switch" aria-checked="${on ? "true" : "false"}" data-setting-switch="${esc(s.name)}">` +
        `<span class="wt-switch-track"><span class="wt-switch-knob"></span></span>` +
        `<span class="wt-switch-val" data-switch-label>${on ? "ON" : "OFF"}</span>` +
        `</button>`
      )
    }
    if (s.kind === "choice") {
      const opts = s.choices ?? [s.value]
      return (
        `<div class="wt-seg-group" role="group" aria-label="${esc(s.name)}" data-setting-choice="${esc(s.name)}">` +
        opts
          .map(
            ch =>
              `<button type="button" class="wt-seg-btn${ch === s.value ? " is-active" : ""}" aria-pressed="${ch === s.value ? "true" : "false"}" data-seg-val="${esc(ch)}">${esc(ch)}</button>`,
          )
          .join("") +
        `</div>`
      )
    }
    if (s.kind === "number") {
      return (
        `<div class="wt-num-input">` +
        `<button type="button" class="wt-step-btn" data-step-dir="-1" data-step-for="${id}" aria-label="Decrease ${esc(s.name)}">−</button>` +
        `<input id="${id}" class="wt-input wt-input-num" type="number" value="${esc(s.value)}" inputmode="numeric" data-setting-input="${esc(s.name)}" data-persist="set-${idx}">` +
        `<button type="button" class="wt-step-btn" data-step-dir="1" data-step-for="${id}" aria-label="Increase ${esc(s.name)}">+</button>` +
        `</div>`
      )
    }
    return (
      `<input id="${id}" class="wt-input" type="text" value="${esc(s.value)}" data-setting-input="${esc(s.name)}" data-persist="set-${idx}">`
    )
  }

  let runningIdx = 0
  const groupsHtml = groups
    .map(g => {
      const rows = d.settings
        .filter(s => s.group === g)
        .map(s => {
          const idx = runningIdx++
          const hay = `${s.group} ${s.name} ${s.what} ${s.value}`.toLowerCase()
          const labelHtml =
            s.kind === "choice"
              ? `<span class="wt-set-name">${esc(s.name)}</span>`
              : `<label class="wt-set-name" for="wt-set-${idx}">${esc(s.name)}</label>`
          return (
            `<div class="wt-set-row" data-set-row data-set-group="${esc(g)}" data-set-hay="${esc(hay)}">` +
            `<div class="wt-set-copy">` +
            labelHtml +
            `<p class="wt-set-what">${esc(s.what)}</p>` +
            `</div>` +
            `<div class="wt-set-ctrl">${renderControl(s, idx)}</div>` +
            `</div>`
          )
        })
        .join("")

      return (
        `<section class="wt-plate wt-set-group" data-set-section="${esc(g)}">` +
        `<div class="wt-plate-head">` +
        `<h2 class="wt-h2">${icon("gear", 16)}<span>${esc(g.toUpperCase())}</span></h2>` +
        `<span class="wt-plate-stat">${d.settings.filter(s => s.group === g).length} RULES</span>` +
        `</div>` +
        `<div class="wt-set-list">${rows}</div>` +
        `</section>`
      )
    })
    .join("")

  const content =
    `<div class="wt-set-stack">` +
    `<section class="wt-plate wt-set-toolbar" aria-label="Search settings">` +
    `<div class="wt-search-wrap">` +
    `<span class="wt-search-ico">${icon("search", 18)}</span>` +
    `<label class="wt-sr" for="wt-set-search">Search settings</label>` +
    `<input id="wt-set-search" class="wt-input wt-search-input" type="search" placeholder="Search settings, rules, servers..." data-set-search data-persist="set-search">` +
    `<span class="wt-save-pill" data-set-status aria-live="polite">READY</span>` +
    `</div>` +
    `<div class="wt-filter-row" role="group" aria-label="Setting groups">${groupTabs}</div>` +
    `</section>` +

    `<div class="wt-set-grid">${groupsHtml}</div>` +

    `<div class="wt-plate wt-empty-plate" data-set-empty hidden>` +
    `${icon("empty", 22)}<p>No settings match that search. Clear the filter to show all 12 controls.</p>` +
    `</div>` +
    `</div>`

  return shell("settings", d, content)
}

/* ============================================================================
   6. TEACH — Model Doctrine & Example Console (Low-cost often vs Paid when needed)
   ============================================================================ */

export function teachPage(d: LookData): string {
  const oftenModels = d.models.filter(m => m.use === "often")
  const neededModels = d.models.filter(m => m.use === "when needed")

  const modelCard = (m: LookModel): string => {
    const low = m.use === "often"
    const tight = m.left < 50
    return (
      `<article class="wt-model-card ${low ? "is-often" : "is-needed"}">` +
      `<div class="wt-model-top">` +
      `<div>` +
      `<strong class="wt-model-name">${esc(m.name)}</strong>` +
      `<span class="wt-model-maker">${esc(m.maker)}</span>` +
      `</div>` +
      `<span class="wt-cost-badge is-cost-${m.cost}">${m.cost.toUpperCase()} · ${low ? "USE OFTEN" : "WHEN NEEDED"}</span>` +
      `</div>` +
      `<div class="wt-quota-row">` +
      `<span class="wt-quota-num${tight ? " is-tight" : ""}">${m.left}%</span>` +
      `<span class="wt-quota-lbl">QUOTA LEFT</span>` +
      `</div>` +
      `<div class="wt-seg-meter" aria-hidden="true">` +
      `<span class="wt-seg-fill ${low ? "is-often" : tight ? "is-tight" : "is-needed"}" style="width:${m.left}%"></span>` +
      `</div>` +
      `<p class="wt-model-good">${esc(m.good)}</p>` +
      `</article>`
    )
  }

  const optionsHtml = (selectedId: string): string =>
    d.models
      .map(
        m =>
          `<option value="${esc(m.id)}"${m.id === selectedId ? " selected" : ""}>${esc(m.name)} (${esc(m.cost)} · ${m.left}%)</option>`,
      )
      .join("")

  const jobsHtml = d.jobs
    .map(job => {
      const primary = d.models.find(m => m.id === job.model)
      const isOften = primary?.use === "often"
      const exItems = job.examples
        .map(
          (ex, i) =>
            `<li class="wt-ex-item">` +
            `<span class="wt-ex-idx">${String(i + 1).padStart(2, "0")}</span>` +
            `<span class="wt-ex-txt">${esc(ex)}</span>` +
            `</li>`,
        )
        .join("")

      return (
        `<article class="wt-plate wt-job-card ${isOften ? "is-often" : "is-needed"}" data-job-card="${esc(job.id)}">` +
        `<div class="wt-plate-head">` +
        `<h2 class="wt-h2">${icon(job.icon as AnyUiIconName, 18)}<span>${esc(job.name.toUpperCase())}</span></h2>` +
        `<span class="wt-cost-badge ${isOften ? "is-cost-low" : "is-cost-high"}" data-job-cadence>${isOften ? "OFTEN · LOW COST" : "ONLY WHEN NEEDED"}</span>` +
        `</div>` +

        `<div class="wt-job-body">` +
        `<div class="wt-job-assign">` +
        `<div class="wt-assign-field">` +
        `<label class="wt-field-lbl" for="wt-m1-${esc(job.id)}">USE FIRST</label>` +
        `<select id="wt-m1-${esc(job.id)}" class="wt-select" data-job-primary="${esc(job.id)}">${optionsHtml(job.model)}</select>` +
        `</div>` +
        `<div class="wt-assign-field">` +
        `<label class="wt-field-lbl" for="wt-m2-${esc(job.id)}">TAKES OVER IF TIGHT</label>` +
        `<select id="wt-m2-${esc(job.id)}" class="wt-select" data-job-backup="${esc(job.id)}">${optionsHtml(job.instead)}</select>` +
        `</div>` +
        `</div>` +

        `<p class="wt-job-why">${esc(job.why)}</p>` +

        `<div class="wt-ex-head">` +
        `<span class="wt-field-lbl">YOUR EXAMPLES FOR ${esc(d.god.name.toUpperCase())}</span>` +
        `<span class="wt-ex-count" data-ex-count="${esc(job.id)}">${job.examples.length}</span>` +
        `</div>` +
        `<ul class="wt-ex-list" data-ex-list="${esc(job.id)}">${exItems}</ul>` +

        `<form class="wt-ex-form" data-ex-form="${esc(job.id)}">` +
        `<label class="wt-sr" for="wt-ex-in-${esc(job.id)}">Add example for ${esc(job.name)}</label>` +
        `<input id="wt-ex-in-${esc(job.id)}" class="wt-input" type="text" placeholder="Add a real ${esc(job.name.toLowerCase())} example..." autocomplete="off" data-persist="ex-${esc(job.id)}">` +
        `<button type="submit" class="wt-btn wt-btn-steel">${icon("plus", 16)}<span>ADD</span></button>` +
        `</form>` +
        `</div>` +
        `</article>`
      )
    })
    .join("")

  const content =
    `<div class="wt-teach-stack">` +
    `<section class="wt-plate wt-doctrine-hero" aria-labelledby="wt-doc-h">` +
    `<div class="wt-plate-head">` +
    `<h1 class="wt-h2" id="wt-doc-h">${icon("model", 18)}<span>BUDGET &amp; MODEL DOCTRINE</span></h1>` +
    `<span class="wt-save-pill" data-teach-status aria-live="polite">${d.jobs.length} ACTIVE RULES</span>` +
    `</div>` +
    `<p class="wt-doc-lead">Run low-cost DeepSeek as the everyday workhorse. Reserve paid specialists (Neon, Astra, Opus, Sonnet) for jobs that match your examples.</p>` +

    `<div class="wt-tier-grid">` +
    `<div class="wt-tier-bay is-often">` +
    `<div class="wt-tier-head"><strong>USE OFTEN · LOW COST</strong><span>DEFAULT FLEET</span></div>` +
    `<div class="wt-model-grid is-single">${oftenModels.map(modelCard).join("")}</div>` +
    `</div>` +
    `<div class="wt-tier-bay is-needed">` +
    `<div class="wt-tier-head"><strong>USE ONLY WHEN NEEDED · PAID SPECIALISTS</strong><span>PROTECT QUOTA</span></div>` +
    `<div class="wt-model-grid">${neededModels.map(modelCard).join("")}</div>` +
    `</div>` +
    `</div>` +
    `</section>` +

    `<section class="wt-jobs-grid" aria-label="Job routing rules">${jobsHtml}</section>` +
    `</div>`

  return shell("teach", d, content)
}

/* ============================================================================
   7. SYSTEM — Complete War Table Design System Specimen + Extras
   ============================================================================ */

export type SystemMeta = {
  name: string
  better: string
  answers: readonly string[]
  extras: readonly string[]
  contrast: readonly { what: string; ink: string; ground: string }[]
}

export function systemPage(d: LookData, meta: SystemMeta): string {
  const sampleQuest = d.quests[0]!
  const sampleLeader = d.leaders[0]!

  const swatches = [
    { name: "Void Ground", hex: "#050608", role: "Table bed behind all plates" },
    { name: "Plate 1", hex: "#0d0f14", role: "Locked primary container" },
    { name: "Plate 2", hex: "#141820", role: "Interactive surface & input well" },
    { name: "Plate 3", hex: "#1c222d", role: "Active / selected plate" },
    { name: "Ink 1", hex: "#f2f5fa", role: "Primary forged silver-white text (17.5:1)" },
    { name: "Ink 2", hex: "#b4bece", role: "Plain descriptions (10.2:1)" },
    { name: "Ink 3", hex: "#94a0b5", role: "Telemetry labels & metadata (6.0–7.3:1)" },
    { name: "Gold — YOU ONLY", hex: "#f2b632", role: "Strictly what waits for the owner (10.5:1)" },
    { name: "Arterial — RUN", hex: "#ff5c6c", role: "Active engines & live builds (6.4:1)" },
    { name: "Vermilion — STOP", hex: "#ff7a59", role: "Stopped / failed checks (7.3:1)" },
    { name: "Proof / Low Cost", hex: "#6ee7b7", role: "Passed proof check & low-cost workhorse (11.6:1)" },
  ]

  const voicePairs: readonly [string, string][] = [
    [
      "There are currently 2 items awaiting your input and 4 background tasks executing.",
      "2 need you. 4 running.",
    ],
    [
      "Your deployment has passed automated verification and is ready to be released.",
      "#41 passed the Angel. Ship when ready.",
    ],
    [
      "Unable to complete the Safari quote card check due to an unexpected parsing exception.",
      "#33 stopped: apostrophe broke Safari card. Retry.",
    ],
    [
      "Configure fallback routing rules for cost optimization across available language models.",
      "Use DeepSeek often. Save Opus for hard code.",
    ],
    [
      "Please select your preferred accent-folding behavior so the indexing task can proceed.",
      "#42 waits: should cafe match café?",
    ],
  ]

  const spacingSteps = [4, 8, 12, 16, 24, 32]

  const content =
    `<div class="wt-sys-stack">` +
    // Intro & Weak-Point Answers
    `<section class="wt-plate wt-sys-hero">` +
    `<div class="wt-sys-brand">` +
    `<span class="wt-brand-bloom" aria-hidden="true">${bloom(36)}</span>` +
    `<div>` +
    `<span class="wt-qid">LOOK 01 // DESIGN SYSTEM</span>` +
    `<h1 class="wt-h1">${esc(meta.name)}</h1>` +
    `<p class="wt-q-goal">${esc(meta.better)}</p>` +
    `</div>` +
    `</div>` +
    `<div class="wt-answers-box">` +
    `<h2 class="wt-field-lbl">WEAK POINTS FIXED FROM DAILY AUDIT</h2>` +
    `<ul class="wt-answer-list">${meta.answers.map(a => `<li>${esc(a)}</li>`).join("")}</ul>` +
    `</div>` +
    `</section>` +

    // 1. TYPE & 2. SPACING
    `<div class="wt-sys-two">` +
    `<section class="wt-plate">` +
    `<div class="wt-plate-head"><h2 class="wt-h2"><span>TYPOGRAPHY</span></h2><span class="wt-plate-stat">SYSTEM FONTS ONLY</span></div>` +
    `<div class="wt-type-list">` +
    `<div class="wt-type-row"><span class="wt-field-lbl">COMMAND DISPLAY (CONDENSED 800)</span><p class="wt-type-display">WAR TABLE // 2 NEED YOU</p></div>` +
    `<div class="wt-type-row"><span class="wt-field-lbl">LARGE TABULAR TELEMETRY (MONO 700)</span><p class="wt-type-num">94% · 14.2 ms · 03/05</p></div>` +
    `<div class="wt-type-row"><span class="wt-field-lbl">PLAIN BODY (15PX / 1.45)</span><p class="wt-type-body">Find any highlighted quote or margin note in under a second without an internet connection.</p></div>` +
    `</div>` +
    `</section>` +

    `<section class="wt-plate">` +
    `<div class="wt-plate-head"><h2 class="wt-h2"><span>SPACING GRID</span></h2><span class="wt-plate-stat">4 PX BASE UNIT</span></div>` +
    `<div class="wt-space-list">` +
    spacingSteps
      .map(
        px =>
          `<div class="wt-space-row">` +
          `<span class="wt-qid">${px}px</span>` +
          `<span class="wt-space-bar" style="width:${px * 4}px"></span>` +
          `<span class="wt-space-use">${px === 4 ? "Seam gap" : px === 8 ? "Compact cell" : px === 12 ? "Plate pad" : px === 16 ? "Section grid" : px === 24 ? "Bay split" : "Major break"}</span>` +
          `</div>`,
      )
      .join("") +
    `</div>` +
    `</section>` +
    `</div>` +

    // 3. COLOURS & CONTRAST
    `<section class="wt-plate">` +
    `<div class="wt-plate-head"><h2 class="wt-h2"><span>COLOURS &amp; MEASURED CONTRAST</span></h2><span class="wt-plate-stat">ALWAYS DARK · GOLD = YOU ONLY</span></div>` +
    `<div class="wt-swatch-grid">` +
    swatches
      .map(
        s =>
          `<div class="wt-swatch">` +
          `<span class="wt-swatch-chip" style="background:${s.hex}"></span>` +
          `<div class="wt-swatch-meta">` +
          `<div class="wt-swatch-top"><strong>${esc(s.name)}</strong><span class="wt-qid">${s.hex}</span></div>` +
          `<span class="wt-swatch-role">${esc(s.role)}</span>` +
          `</div>` +
          `</div>`,
      )
      .join("") +
    `</div>` +
    `<div class="wt-contrast-list">` +
    meta.contrast
      .map(
        c =>
          `<div class="wt-contrast-row" style="color:${c.ink};background:${c.ground}">` +
          `<span>${esc(c.what)}</span>` +
          `<span class="wt-qid">${c.ink} on ${c.ground}</span>` +
          `</div>`,
      )
      .join("") +
    `</div>` +
    `</section>` +

    // 4. SURFACES
    `<section class="wt-plate">` +
    `<div class="wt-plate-head"><h2 class="wt-h2"><span>SURFACES</span></h2><span class="wt-plate-stat">HARD LOCKED PLATES · ZERO GLASS</span></div>` +
    `<div class="wt-surface-grid">` +
    `<div class="wt-surf-sample is-void"><strong>VOID BED</strong><span>#050608</span></div>` +
    `<div class="wt-surf-sample is-p1"><strong>PLATE 1</strong><span>#0d0f14 · 1px seam</span></div>` +
    `<div class="wt-surf-sample is-p2"><strong>PLATE 2</strong><span>#141820 · interactive</span></div>` +
    `<div class="wt-surf-sample is-p3"><strong>PLATE 3</strong><span>#1c222d · active lock</span></div>` +
    `<div class="wt-surf-sample is-chamfer"><strong>CHAMFERED CTA</strong><span>45° cut corner</span></div>` +
    `<div class="wt-surf-sample is-you-surf"><strong>GOLD BULKHEAD</strong><span>#1b1507 · owner wait</span></div>` +
    `</div>` +
    `</section>` +

    // 5. BUTTONS & 6. FIELDS
    `<div class="wt-sys-two">` +
    `<section class="wt-plate">` +
    `<div class="wt-plate-head"><h2 class="wt-h2"><span>BUTTONS (ALL STATES)</span></h2><span class="wt-plate-stat">MIN 44 × 44 PX</span></div>` +
    `<div class="wt-btn-demo">` +
    `<button type="button" class="wt-btn wt-btn-gold">${icon("launch", 16)}<span>GOLD · YOU</span></button>` +
    `<button type="button" class="wt-btn wt-btn-steel">${icon("plus", 16)}<span>STEEL PRIMARY</span></button>` +
    `<button type="button" class="wt-btn wt-btn-art">${icon("retry", 16)}<span>ARTERIAL</span></button>` +
    `<button type="button" class="wt-btn wt-btn-ghost"><span>SECONDARY</span></button>` +
    `<button type="button" class="wt-btn wt-btn-ghost wt-btn-icon" aria-label="Search">${icon("search", 18)}</button>` +
    `<button type="button" class="wt-btn wt-btn-steel is-pressed" aria-pressed="true"><span>PRESSED</span></button>` +
    `<button type="button" class="wt-btn wt-btn-ghost" disabled><span>DISABLED</span></button>` +
    `</div>` +
    `</section>` +

    `<section class="wt-plate">` +
    `<div class="wt-plate-head"><h2 class="wt-h2"><span>FIELDS &amp; CONTROLS</span></h2><span class="wt-plate-stat">16 PX+ NO ZOOM</span></div>` +
    `<div class="wt-fields-demo">` +
    `<label class="wt-field-lbl" for="wt-sys-txt">TEXT INPUT</label>` +
    `<input id="wt-sys-txt" class="wt-input" type="text" value="Ignore accents so cafe finds café" data-persist="sys-txt">` +
    `<div class="wt-fields-row">` +
    `<div class="wt-assign-field">` +
    `<label class="wt-field-lbl" for="wt-sys-sel">SELECT</label>` +
    `<select id="wt-sys-sel" class="wt-select"><option>DeepSeek (low · 94%)</option><option>Gemini Neon (high · 68%)</option></select>` +
    `</div>` +
    `<div class="wt-assign-field">` +
    `<span class="wt-field-lbl">SWITCH</span>` +
    `<button type="button" class="wt-switch is-on" role="switch" aria-checked="true" data-setting-switch="sys-demo">` +
    `<span class="wt-switch-track"><span class="wt-switch-knob"></span></span>` +
    `<span class="wt-switch-val" data-switch-label>ON</span>` +
    `</button>` +
    `</div>` +
    `</div>` +
    `</div>` +
    `</section>` +
    `</div>` +

    // 7. CARDS / PLATES
    `<section class="wt-plate">` +
    `<div class="wt-plate-head"><h2 class="wt-h2"><span>CARDS &amp; PLATES</span></h2><span class="wt-plate-stat">INTERLOCKING</span></div>` +
    `<div class="wt-sys-two">` +
    `<article class="wt-order-card is-you">` +
    `<div class="wt-order-top">` +
    `<span class="wt-order-sigil">${questArt(sampleQuest, 32)}</span>` +
    `<div class="wt-order-head">` +
    `<div class="wt-order-kicker"><span class="wt-qid">#${sampleQuest.n}</span><span class="wt-tag is-you">${esc(sampleQuest.state)}</span></div>` +
    `<h3 class="wt-order-title"><a href="${BASE}/quest">${esc(sampleQuest.title)}</a></h3>` +
    `</div>` +
    `</div>` +
    `<p class="wt-order-plain">${esc(sampleQuest.plain)}</p>` +
    `</article>` +

    `<article class="wt-leader-row wt-sys-leader">` +
    `<span class="wt-leader-art">${beingArt(sampleLeader.being, 40, sampleLeader.level)}</span>` +
    `<div class="wt-leader-body">` +
    `<div class="wt-leader-top"><strong class="wt-leader-name">${esc(sampleLeader.name)}</strong><span class="wt-lvl">L${sampleLeader.level}</span><span class="wt-city-tag">${esc(sampleLeader.field)}</span></div>` +
    `<p class="wt-leader-doing">${esc(sampleLeader.doing)}</p>` +
    `</div>` +
    `</article>` +
    `</div>` +
    `</section>` +

    // 8. DIALOG, 9. TABS, 10. MOVEMENT
    `<div class="wt-sys-two">` +
    `<section class="wt-plate">` +
    `<div class="wt-plate-head"><h2 class="wt-h2"><span>TABS</span></h2><span class="wt-plate-stat">ARIA TABLIST</span></div>` +
    `<div class="wt-tabs" data-tabs>` +
    `<div class="wt-tablist" role="tablist" aria-label="War Table sample tabs">` +
    `<button type="button" class="wt-tab-btn is-active" role="tab" id="wt-t1" aria-selected="true" aria-controls="wt-p1" tabindex="0">ORDERS</button>` +
    `<button type="button" class="wt-tab-btn" role="tab" id="wt-t2" aria-selected="false" aria-controls="wt-p2" tabindex="-1">TELEMETRY</button>` +
    `<button type="button" class="wt-tab-btn" role="tab" id="wt-t3" aria-selected="false" aria-controls="wt-p3" tabindex="-1">PROOF</button>` +
    `</div>` +
    `<div class="wt-tabpanel" role="tabpanel" id="wt-p1" aria-labelledby="wt-t1">2 quests wait on your call: #42 accent matching and #41 ship approval.</div>` +
    `<div class="wt-tabpanel" role="tabpanel" id="wt-p2" aria-labelledby="wt-t2" hidden>4 agents active on gamma · DeepSeek 94% left · Opus 42% left.</div>` +
    `<div class="wt-tabpanel" role="tabpanel" id="wt-p3" aria-labelledby="wt-t3" hidden>3 of 4 checks passed (14.2 ms p50 across 12,000 highlights).</div>` +
    `</div>` +
    `</section>` +

    `<section class="wt-plate">` +
    `<div class="wt-plate-head"><h2 class="wt-h2"><span>DIALOG &amp; MOVEMENT</span></h2><span class="wt-plate-stat">90 MS MECHANICAL</span></div>` +
    `<div class="wt-motion-box">` +
    `<p class="wt-sub">Only <code>transform</code> and <code>opacity</code> move (90 ms linear snap). Under <code>prefers-reduced-motion</code>, every motion stops with zero loss.</p>` +
    `<div class="wt-row-actions">` +
    `<button type="button" class="wt-btn wt-btn-gold" data-dialog-open="wt-demo-dialog">${icon("keys", 16)}<span>OPEN DIALOG</span></button>` +
    `<button type="button" class="wt-btn wt-btn-steel" data-snap-trigger>${icon("bolt", 16)}<span>TEST SNAP</span></button>` +
    `</div>` +
    `<div class="wt-snap-bar" data-snap-target><span>LOCKED PLATE READY</span><span class="wt-qid">90ms</span></div>` +
    `</div>` +
    `</section>` +
    `</div>` +

    // 11. HOW IT SPEAKS (5 pairs)
    `<section class="wt-plate">` +
    `<div class="wt-plate-head"><h2 class="wt-h2"><span>HOW WAR TABLE SPEAKS</span></h2><span class="wt-plate-stat">SHORT ORDERS</span></div>` +
    `<div class="wt-voice-list">` +
    voicePairs
      .map(
        ([bad, good]) =>
          `<div class="wt-voice-row">` +
          `<div class="wt-voice-col is-not"><span class="wt-field-lbl">NOT SO</span><p>${esc(bad)}</p></div>` +
          `<div class="wt-voice-col is-so"><span class="wt-field-lbl">BUT SO</span><p>${esc(good)}</p></div>` +
          `</div>`,
      )
      .join("") +
    `</div>` +
    `</section>` +

    // 12. STATES: Empty, Loading, Error, Waits for you
    `<section class="wt-plate">` +
    `<div class="wt-plate-head"><h2 class="wt-h2"><span>SYSTEM STATES</span></h2><span class="wt-plate-stat">EMPTY · LOAD · ERROR · YOU</span></div>` +
    `<div class="wt-states-grid">` +
    `<div class="wt-state-box is-empty">` +
    `<span class="wt-field-lbl">EMPTY</span>` +
    `<div class="wt-state-line">${icon("empty", 20)}<strong>Sector clear.</strong></div>` +
    `<p class="wt-sub">No open quests in Accounts. Issue a wish to start.</p>` +
    `</div>` +

    `<div class="wt-state-box is-load">` +
    `<span class="wt-field-lbl">LOADING</span>` +
    `<div class="wt-state-line">${icon("refresh", 18)}<strong>Scanning 400 books…</strong></div>` +
    `<div class="wt-load-pulse" aria-hidden="true"><span></span></div>` +
    `<p class="wt-sub">Indexing highlights locally · target under 100 ms.</p>` +
    `</div>` +

    `<div class="wt-state-box is-bad">` +
    `<span class="wt-field-lbl">ERROR</span>` +
    `<div class="wt-state-line">${icon("alert", 18)}<strong>Safari quote check failed.</strong></div>` +
    `<p class="wt-sub">Unescaped apostrophe broke SVG title on #33.</p>` +
    `</div>` +

    `<div class="wt-state-box is-you">` +
    `<span class="wt-field-lbl">WAITS FOR YOU</span>` +
    `<div class="wt-state-line">${icon("you", 18)}<strong>#41 passed the Angel.</strong></div>` +
    `<p class="wt-sub">Ready to ship live on your go.</p>` +
    `</div>` +
    `</div>` +
    `</section>` +

    // 13. EXTRA (ideas that bend standing rules — ONLY shown here, NOT on the 6 working pages)
    `<section class="wt-plate wt-extra-plate" aria-labelledby="wt-extra-h">` +
    `<div class="wt-plate-head">` +
    `<h2 class="wt-h2" id="wt-extra-h">${icon("info", 16)}<span>EXTRA (OPT-IN IDEAS)</span></h2>` +
    `<span class="wt-plate-stat">NOT ON WORKING PAGES</span>` +
    `</div>` +
    `<p class="wt-sub wt-extra-intro">These two ideas bend a standing rule, so they stay off the six working pages and appear only here for your call.</p>` +
    `<div class="wt-sys-two">` +
    `<div class="wt-extra-item">` +
    `<span class="wt-field-lbl">EXTRA 01 // BENDS "NO SINGLE QUESTS ON MAP"</span>` +
    `<p class="wt-order-plain">${esc(meta.extras[0] ?? "")}</p>` +
    `<div class="wt-extra-mock" aria-hidden="true">` +
    `<span class="wt-extra-ring">SEARCH SECTOR</span>` +
    `<span class="wt-tag is-you">#42</span><span class="wt-tag is-run">#39</span><span class="wt-tag is-done">#31</span>` +
    `</div>` +
    `</div>` +

    `<div class="wt-extra-item">` +
    `<span class="wt-field-lbl">EXTRA 02 // EXTENDS GOLD INTO NAV CHROME</span>` +
    `<p class="wt-order-plain">${esc(meta.extras[1] ?? "")}</p>` +
    `<div class="wt-extra-mock wt-extra-nav" aria-hidden="true">` +
    `<span class="wt-extra-tab">MAP</span>` +
    `<span class="wt-extra-tab is-gold-cap">CHAT</span>` +
    `<span class="wt-extra-tab is-gold-cap">BOARD</span>` +
    `<span class="wt-extra-tab">TEACH</span>` +
    `</div>` +
    `</div>` +
    `</div>` +
    `</section>` +
    `</div>` +

    // Accessible modal dialog (focus goes in, Escape/backdrop closes, focus returns)
    `<div class="wt-dialog-back" id="wt-demo-dialog" role="dialog" aria-modal="true" aria-labelledby="wt-dlg-title" hidden>` +
    `<div class="wt-dialog-box">` +
    `<div class="wt-plate-head is-you">` +
    `<h2 class="wt-h2" id="wt-dlg-title">${icon("you", 16)}<span>CONFIRM SHIP ORDER</span></h2>` +
    `<button type="button" class="wt-btn wt-btn-ghost wt-btn-icon" data-dialog-close aria-label="Close dialog">${icon("close", 18)}</button>` +
    `</div>` +
    `<div class="wt-dialog-body">` +
    `<p>Quest <strong>#41</strong> passed the Angel on the first round. Putting it live updates Lantern immediately.</p>` +
    `<div class="wt-dialog-foot">` +
    `<button type="button" class="wt-btn wt-btn-ghost" data-dialog-close>CANCEL</button>` +
    `<button type="button" class="wt-btn wt-btn-gold" data-dialog-confirm>${icon("launch", 16)}<span>SHIP #41 LIVE</span></button>` +
    `</div>` +
    `</div>` +
    `</div>` +
    `</div>`

  return shell("system", d, content)
}
