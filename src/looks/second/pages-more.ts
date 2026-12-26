/** Secondary chronicle pages: settings, teach (model teaching), and system (design system). */
import { esc, icon, questArt, type AnyUiIconName } from "../art.ts"
import type { LookData, LookModel, LookSetting } from "../types.ts"
import { chapter, shell } from "./chrome.ts"

function settingControl(s: LookSetting, idx: number): string {
  const id = `ch-set-${idx}`
  const key = `second:set:${idx}`
  if (s.kind === "switch") {
    const on = s.value === "on"
    return (
      `<button type="button" id="${id}" role="switch" aria-checked="${on ? "true" : "false"}" class="ch-switch" data-setting-switch="${idx}" data-persist-switch="${key}">` +
        `<span class="ch-switch-track" aria-hidden="true"><span class="ch-switch-knob"></span></span>` +
        `<span class="ch-switch-label" data-switch-label>${on ? "On" : "Off"}</span>` +
      `</button>`
    )
  }
  if (s.kind === "choice") {
    const opts = s.choices ?? [s.value]
    return (
      `<div class="ch-choices" role="radiogroup" aria-labelledby="ch-set-lbl-${idx}" data-setting-choice="${idx}" data-persist-choice="${key}">` +
        opts
          .map(
            opt =>
              `<button type="button" role="radio" aria-checked="${opt === s.value ? "true" : "false"}" class="ch-choice-btn" data-choice-val="${esc(opt)}">${esc(opt)}</button>`,
          )
          .join("") +
      `</div>`
    )
  }
  if (s.kind === "number") {
    return (
      `<input id="${id}" class="ch-field ch-field-num" type="number" inputmode="decimal" value="${esc(s.value)}" aria-label="${esc(s.name)}" data-persist="${key}" data-setting-input="${idx}">`
    )
  }
  return (
    `<input id="${id}" class="ch-field" type="text" value="${esc(s.value)}" aria-label="${esc(s.name)}" data-persist="${key}" data-setting-input="${idx}">`
  )
}

export function settingsPage(d: LookData): string {
  const hero = chapter({
    className: "ch-hero",
    margin:
      `<span class="ch-eyebrow">${icon("gear", 14)}<span>Settings</span></span>` +
      `<span class="ch-margin-stat">${d.settings.length} controls</span>` +
      `<span class="ch-margin-note">One column, no stacked sidebars. Changes save as you tap.</span>`,
    body:
      `<h1 class="ch-lead">How ${esc(d.god.name)} ships, spends, and keeps watch.</h1>` +
      `<div class="ch-search-row">` +
        `<span class="ch-search-icon" aria-hidden="true">${icon("search", 18)}</span>` +
        `<label class="ch-sr" for="ch-set-search">Search settings</label>` +
        `<input id="ch-set-search" class="ch-field ch-search-field" type="search" placeholder="Filter settings by name or topic..." data-settings-search data-persist="second:set-search">` +
      `</div>` +
      `<p class="ch-saved-note" data-settings-saved aria-live="polite"></p>`,
  })

  const groupNames: string[] = []
  for (const s of d.settings) {
    if (!groupNames.includes(s.group)) groupNames.push(s.group)
  }

  let runningIdx = 0
  const groupHtml = groupNames
    .map(group => {
      const rows = d.settings
        .filter(s => s.group === group)
        .map(s => {
          const idx = runningIdx++
          const hay = `${s.group} ${s.name} ${s.what} ${s.value}`.toLowerCase()
          const labelEl = s.kind === "choice"
            ? `<span class="ch-set-name" id="ch-set-lbl-${idx}">${esc(s.name)}</span>`
            : `<label class="ch-set-name" for="ch-set-${idx}">${esc(s.name)}</label>`
          return (
            `<div class="ch-set-row" data-setting-row data-search-hay="${esc(hay)}">` +
              `<div class="ch-set-copy">` +
                labelEl +
                `<p class="ch-plain">${esc(s.what)}</p>` +
              `</div>` +
              `<div class="ch-set-ctrl">${settingControl(s, idx)}</div>` +
            `</div>`
          )
        })
        .join("")

      return (
        `<div class="ch-set-group" data-setting-group>` +
          chapter({
            margin: `<span class="ch-eyebrow">${esc(group)}</span>`,
            body: `<div class="ch-ledger">${rows}</div>`,
          }) +
        `</div>`
      )
    })
    .join("")

  const emptyState =
    `<div class="ch-empty-search" data-settings-empty hidden>` +
      chapter({
        margin: `<span class="ch-eyebrow">No match</span>`,
        body:
          `<p class="ch-plain">No setting matches your search.</p>` +
          `<button type="button" class="ch-btn ch-btn-quiet" data-clear-search>${icon("close", 16)}<span>Clear filter</span></button>`,
      }) +
    `</div>`

  return shell("settings", d, hero + groupHtml + emptyState)
}

function modelById(models: readonly LookModel[], id: string): LookModel | undefined {
  return models.find(m => m.id === id)
}

function costWord(cost: LookModel["cost"]): string {
  return cost === "low" ? "Low cost" : cost === "middle" ? "Mid cost" : "High cost"
}

export function teachPage(d: LookData): string {
  const often = d.models.filter(m => m.use === "often")
  const whenNeeded = d.models.filter(m => m.use === "when needed")

  const hero = chapter({
    className: "ch-hero",
    margin:
      `<span class="ch-eyebrow">${icon("tune", 14)}<span>Teach ${esc(d.god.name)}</span></span>` +
      `<span class="ch-margin-stat">${d.jobs.length} work rules</span>` +
      `<span class="ch-margin-note">Examples teach the God faster than long instructions.</span>`,
    body:
      `<h1 class="ch-lead">Run DeepSeek by default, and save paid high models for the work that truly needs them.</h1>` +
      `<p class="ch-sub">Pick a model and backup for each kind of work, then add plain examples in one line.</p>`,
  })

  const renderModelRow = (m: LookModel) => {
    const lowQuota = m.left < 50
    return (
      `<article class="ch-model-row" data-model-id="${esc(m.id)}" data-use="${esc(m.use)}">` +
        `<div class="ch-model-top">` +
          `<div class="ch-model-id">` +
            `<strong class="ch-model-name">${esc(m.name)}</strong>` +
            `<span class="ch-micro">${esc(m.maker)} · ${esc(costWord(m.cost))}</span>` +
          `</div>` +
          `<div class="ch-model-right">` +
            `<button type="button" class="ch-rhythm-btn" data-toggle-use="${esc(m.id)}" aria-pressed="${m.use === "often" ? "true" : "false"}">` +
              `${m.use === "often" ? "Use often" : "Only when needed"}` +
            `</button>` +
            `<span class="ch-num ch-quota-pct" data-tone="${lowQuota ? "run" : ""}">${m.left}% left</span>` +
          `</div>` +
        `</div>` +
        `<p class="ch-plain">${esc(m.good)}</p>` +
        `<div class="ch-quota-rail" aria-hidden="true">` +
          `<span class="ch-quota-fill" data-cost="${m.cost}" style="transform:scaleX(${(m.left / 100).toFixed(2)})"></span>` +
        `</div>` +
      `</article>`
    )
  }

  const rhythmSec = chapter({
    margin:
      `<span class="ch-eyebrow">${icon("gauge", 14)}<span>Spend rhythm</span></span>` +
      `<span class="ch-margin-stat">${often.length} everyday · ${whenNeeded.length} reserved</span>` +
      `<span class="ch-margin-note">Cheap workhorses stay open; high models stay guarded.</span>`,
    body:
      `<div class="ch-tier">` +
        `<h2 class="ch-tier-head">Use often · Low cost</h2>` +
        `<div class="ch-ledger">${often.map(renderModelRow).join("")}</div>` +
      `</div>` +
      `<div class="ch-tier">` +
        `<h2 class="ch-tier-head">Save for when needed · Middle & high cost</h2>` +
        `<div class="ch-ledger">${whenNeeded.map(renderModelRow).join("")}</div>` +
      `</div>`,
  })

  const modelOptions = (selectedId: string) =>
    d.models
      .map(
        m =>
          `<option value="${esc(m.id)}"${m.id === selectedId ? " selected" : ""}>${esc(m.name)} (${m.left}% left)</option>`,
      )
      .join("")

  const jobsHtml = d.jobs
    .map(j => {
      const primary = modelById(d.models, j.model)
      const backup = modelById(d.models, j.instead)
      const jobIcon = icon(j.icon as AnyUiIconName, 20)
      return chapter({
        className: "ch-job-band",
        margin:
          `<span class="ch-eyebrow">${jobIcon}<span>${esc(j.name)}</span></span>` +
          `<span class="ch-margin-stat">${esc(primary?.name ?? j.model)}</span>` +
          `<span class="ch-margin-note">Backup: ${esc(backup?.name ?? j.instead)}</span>`,
        body:
          `<div class="ch-job" data-job-id="${esc(j.id)}">` +
            `<div class="ch-job-pickers">` +
              `<div class="ch-picker">` +
                `<label class="ch-micro" for="ch-job-model-${esc(j.id)}">Use for ${esc(j.name)}</label>` +
                `<select id="ch-job-model-${esc(j.id)}" class="ch-field ch-select" data-persist="second:job:${esc(j.id)}:model">${modelOptions(j.model)}</select>` +
              `</div>` +
              `<div class="ch-picker">` +
                `<label class="ch-micro" for="ch-job-instead-${esc(j.id)}">If low or busy, take over</label>` +
                `<select id="ch-job-instead-${esc(j.id)}" class="ch-field ch-select" data-persist="second:job:${esc(j.id)}:instead">${modelOptions(j.instead)}</select>` +
              `</div>` +
            `</div>` +
            `<p class="ch-job-why">${esc(j.why)}</p>` +
            `<div class="ch-examples-head">` +
              `<span class="ch-micro">Examples you gave <span class="ch-num" data-example-count="${esc(j.id)}">(${j.examples.length})</span></span>` +
            `</div>` +
            `<ul class="ch-examples" data-examples-list="${esc(j.id)}">` +
              j.examples
                .map(
                  ex =>
                    `<li class="ch-example">` +
                      `<span class="ch-example-dash" aria-hidden="true">—</span>` +
                      `<span class="ch-example-text">${esc(ex)}</span>` +
                      `<button type="button" class="ch-icon-btn" data-remove-example aria-label="Remove example">${icon("close", 16)}</button>` +
                    `</li>`,
                )
                .join("") +
            `</ul>` +
            `<form class="ch-inline-form ch-add-example" data-example-form="${esc(j.id)}">` +
              `<label class="ch-sr" for="ch-ex-${esc(j.id)}">Add an example for ${esc(j.name)}</label>` +
              `<input id="ch-ex-${esc(j.id)}" class="ch-field" type="text" placeholder="Add an example for ${esc(j.name.toLowerCase())}..." data-persist="second:ex-draft:${esc(j.id)}">` +
              `<button type="submit" class="ch-btn ch-btn-ink">${icon("plus", 16)}<span>Add</span></button>` +
            `</form>` +
          `</div>`,
      })
    })
    .join("")

  return shell("teach", d, hero + rhythmSec + jobsHtml)
}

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
  const sampleQuest = d.quests[0]!

  const hero = chapter({
    className: "ch-hero",
    margin:
      `<span class="ch-eyebrow">${icon("note", 14)}<span>Design system</span></span>` +
      `<span class="ch-margin-stat">${esc(meta.name)}</span>` +
      `<span class="ch-margin-note">Look two of three. Built from system fonts, true black, and engraved hairlines.</span>`,
    body:
      `<h1 class="ch-lead">${esc(meta.name)} lets words and black space carry every page.</h1>` +
      `<p class="ch-sub">${esc(meta.better)}</p>` +
      `<ul class="ch-answers">` +
        meta.answers.map(a => `<li><span class="ch-example-dash" aria-hidden="true">—</span><span>${esc(a)}</span></li>`).join("") +
      `</ul>`,
  })

  const typeSec = chapter({
    margin:
      `<span class="ch-eyebrow">Typography</span>` +
      `<span class="ch-margin-note">Serif authority for the one sentence that counts; crisp sans for controls; tabular mono for proof.</span>`,
    body:
      `<div class="ch-spec-stack">` +
        `<div class="ch-spec-row"><span class="ch-micro">Display lead · Serif · clamp(1.65rem, 4.6vw, 2.55rem)</span><p class="ch-lead ch-lead-sample">Two decisions wait while four quests move.</p></div>` +
        `<div class="ch-spec-row"><span class="ch-micro">Chapter head · Serif · 1.35rem</span><p class="ch-sec-head">The Angel waits for the last proof</p></div>` +
        `<div class="ch-spec-row"><span class="ch-micro">Body prose · Sans · 1rem / 1.62</span><p class="ch-plain">Search every highlighted quote and margin note across all saved books in under 100 ms while offline.</p></div>` +
        `<div class="ch-spec-row"><span class="ch-micro">Marginalia · Uppercase · 0.75rem · +0.12em</span><p class="ch-eyebrow">Quest #42 · Search · Round 1 of 3</p></div>` +
        `<div class="ch-spec-row"><span class="ch-micro">Tabular figures · Monospace · 0.875rem</span><p class="ch-num">09:12 · #42 · 14.2 ms p50 · 31.1 ms p99 · 94% left</p></div>` +
      `</div>`,
  })

  const spaceSec = chapter({
    margin:
      `<span class="ch-eyebrow">Spacing</span>` +
      `<span class="ch-margin-note">Rhythm replaces borders. Generous black margins let one thing stand at a time.</span>`,
    body:
      `<div class="ch-space-scale">` +
        [
          ["4 px", 4, "Inline icon gap"],
          ["8 px", 8, "Metadata step"],
          ["16 px", 16, "Entry breath"],
          ["24 px", 24, "Column gutter"],
          ["40 px", 40, "Chapter break"],
          ["64 px", 64, "Opening quiet"],
        ]
          .map(
            ([label, px, role]) =>
              `<div class="ch-space-row">` +
                `<span class="ch-num ch-space-label">${label}</span>` +
                `<span class="ch-space-bar" style="width:${px}px" aria-hidden="true"></span>` +
                `<span class="ch-micro">${role}</span>` +
              `</div>`,
          )
          .join("") +
      `</div>`,
  })

  const colorSec = chapter({
    margin:
      `<span class="ch-eyebrow">Colours</span>` +
      `<span class="ch-margin-note">Always dark. Gold belongs only to what waits for you. Arterial red marks life.</span>`,
    body:
      `<div class="ch-swatches">` +
        meta.contrast
          .map(
            c =>
              `<div class="ch-swatch">` +
                `<span class="ch-chip" style="background:${esc(c.ground)};color:${esc(c.ink)}">Aa</span>` +
                `<div class="ch-swatch-copy">` +
                  `<strong>${esc(c.what)}</strong>` +
                  `<span class="ch-num ch-micro">${esc(c.ink)} on ${esc(c.ground)}</span>` +
                `</div>` +
              `</div>`,
          )
          .join("") +
      `</div>`,
  })

  const surfaceSec = chapter({
    margin:
      `<span class="ch-eyebrow">Surfaces</span>` +
      `<span class="ch-margin-note">No grey rounded boxes. Four engraved planes carry the whole app.</span>`,
    body:
      `<div class="ch-surfaces">` +
        `<div class="ch-surf ch-surf-obsidian"><strong>Open obsidian (#050506)</strong><p class="ch-plain">Primary reading plane. Content stands on pure black.</p></div>` +
        `<div class="ch-surf ch-surf-hairline"><strong>Engraved ledger row</strong><p class="ch-plain">1 px horizontal hairlines separate quests without enclosing them.</p></div>` +
        `<div class="ch-surf ch-surf-well"><strong>Recessed ink well (#0c0c0f / #121318)</strong><p class="ch-plain">Used only for proof output, inputs, the map ground, and dialogs.</p></div>` +
        `<div class="ch-surf ch-surf-gold"><strong>Gold call edge</strong><p class="ch-plain">A 3 px gold edge marks decisions waiting for the owner.</p></div>` +
      `</div>`,
  })

  const buttonSec = chapter({
    margin:
      `<span class="ch-eyebrow">Buttons</span>` +
      `<span class="ch-margin-note">Every tap target is at least 44 by 44 px.</span>`,
    body:
      `<div class="ch-btn-grid">` +
        `<button type="button" class="ch-btn ch-btn-gold">${icon("launch", 16)}<span>Ship live</span></button>` +
        `<button type="button" class="ch-btn ch-btn-ink">${icon("send", 16)}<span>Send wish</span></button>` +
        `<button type="button" class="ch-btn ch-btn-quiet">${icon("next", 16)}<span>Read quest</span></button>` +
        `<button type="button" class="ch-btn ch-btn-danger">${icon("stop", 16)}<span>Stop quest</span></button>` +
        `<button type="button" class="ch-btn ch-btn-quiet" disabled>${icon("clock", 16)}<span>Disabled</span></button>` +
        `<button type="button" class="ch-icon-btn" aria-label="Sample icon button">${icon("tune", 18)}</button>` +
      `</div>`,
  })

  const fieldSec = chapter({
    margin:
      `<span class="ch-eyebrow">Fields</span>` +
      `<span class="ch-margin-note">Always 16 px or larger so iPhones never zoom.</span>`,
    body:
      `<div class="ch-spec-stack">` +
        `<div class="ch-picker"><label class="ch-micro" for="ch-sys-text">Engraved text field</label><input id="ch-sys-text" class="ch-field" type="text" value="Ignore accents when searching highlights" data-persist="second:sys-text"></div>` +
        `<div class="ch-picker"><label class="ch-micro" for="ch-sys-err">Field with fault note</label><input id="ch-sys-err" class="ch-field ch-field-bad" type="text" value="https://" aria-invalid="true"><span class="ch-err-note">${icon("alert", 14)}<span>Add a host address before Lantern can check the live page.</span></span></div>` +
      `</div>`,
  })

  const cardSec = chapter({
    margin:
      `<span class="ch-eyebrow">Entries</span>` +
      `<span class="ch-margin-note">Cards without boxes: sigil, serif title, tabular metadata, and in-place opening.</span>`,
    body:
      `<details class="ch-entry" data-tone="${sampleQuest.tone}" open>` +
        `<summary class="ch-entry-head">` +
          `<span class="ch-sigil">${questArt(sampleQuest, 28)}</span>` +
          `<span class="ch-entry-main">` +
            `<span class="ch-entry-title">${esc(sampleQuest.title)}</span>` +
            `<span class="ch-entry-meta"><span class="ch-num">#${sampleQuest.n}</span> · <span>${esc(sampleQuest.city)}</span> · <span>${esc(sampleQuest.state)}</span></span>` +
          `</span>` +
          `<span class="ch-entry-caret" aria-hidden="true">${icon("down", 16)}</span>` +
        `</summary>` +
        `<div class="ch-entry-body"><p class="ch-plain">${esc(sampleQuest.plain)}</p></div>` +
      `</details>`,
  })

  const dialogSec = chapter({
    margin:
      `<span class="ch-eyebrow">Dialog</span>` +
      `<span class="ch-margin-note">Focus enters on open, Escape closes, and focus returns here.</span>`,
    body:
      `<div class="ch-actions">` +
        `<button type="button" class="ch-btn ch-btn-gold" data-open-dialog="ch-sample-dialog">${icon("launch", 16)}<span>Open ship dialog</span></button>` +
      `</div>` +
      `<div class="ch-dialog-backdrop" id="ch-sample-dialog" role="dialog" aria-modal="true" aria-labelledby="ch-dlg-title" hidden>` +
        `<div class="ch-dialog-panel">` +
          `<div class="ch-dialog-head">` +
            `<h2 id="ch-dlg-title" class="ch-sec-head">Put quest #41 live?</h2>` +
            `<button type="button" class="ch-icon-btn" data-close-dialog aria-label="Close dialog">${icon("close", 18)}</button>` +
          `</div>` +
          `<p class="ch-plain">The Angel passed #41 on the first round. Your reading spot now holds steady when text size changes or the phone turns.</p>` +
          `<div class="ch-actions">` +
            `<button type="button" class="ch-btn ch-btn-gold" data-confirm-dialog>${icon("launch", 16)}<span>Put it live</span></button>` +
            `<button type="button" class="ch-btn ch-btn-quiet" data-close-dialog><span>Not yet</span></button>` +
          `</div>` +
        `</div>` +
      `</div>` +
      `<p class="ch-micro" data-dialog-result aria-live="polite"></p>`,
  })

  const tabsSec = chapter({
    margin:
      `<span class="ch-eyebrow">Tabs</span>` +
      `<span class="ch-margin-note">One thin ink rule marks the active view. Arrow keys move across.</span>`,
    body:
      `<div class="ch-tabs" data-tabs>` +
        `<div class="ch-filter-bar" role="tablist" aria-label="Sample chronicle views">` +
          `<button type="button" role="tab" class="ch-tab" id="ch-t-1" aria-controls="ch-p-1" aria-selected="true" data-tab-btn="0"><span>Summary</span></button>` +
          `<button type="button" role="tab" class="ch-tab" id="ch-t-2" aria-controls="ch-p-2" aria-selected="false" data-tab-btn="1"><span>Proof</span></button>` +
          `<button type="button" role="tab" class="ch-tab" id="ch-t-3" aria-controls="ch-p-3" aria-selected="false" data-tab-btn="2"><span>History</span></button>` +
        `</div>` +
        `<div class="ch-tab-panel" id="ch-p-1" role="tabpanel" aria-labelledby="ch-t-1" data-tab-panel="0"><p class="ch-plain">One sentence leads. Quiet facts follow beneath without boxes or stacked banners.</p></div>` +
        `<div class="ch-tab-panel" id="ch-p-2" role="tabpanel" aria-labelledby="ch-t-2" data-tab-panel="1" hidden><p class="ch-plain">Every proof holds the exact command, exit code, and measured output on a quiet ink well.</p></div>` +
        `<div class="ch-tab-panel" id="ch-p-3" role="tabpanel" aria-labelledby="ch-t-3" data-tab-panel="2" hidden><p class="ch-plain">Finished chapters fold into one calm line with a number, never crowding what runs now.</p></div>` +
      `</div>`,
  })

  const motionSec = chapter({
    margin:
      `<span class="ch-eyebrow">Movement</span>` +
      `<span class="ch-margin-note">Slow ink that appears, never bouncing. Only opacity and transform move.</span>`,
    body:
      `<p class="ch-plain ch-ink-enter" data-ink-demo>Ink settles in 280 ms along a calm curve. Under reduced motion, nothing moves and nothing disappears.</p>` +
      `<div class="ch-actions">` +
        `<button type="button" class="ch-btn ch-btn-quiet" data-replay-ink>${icon("refresh", 16)}<span>Replay slow ink</span></button>` +
      `</div>`,
  })

  const voicePairs: readonly [string, string][] = [
    [
      "Merge conflict on origin/ichor/q42; rebase aborted.",
      "Two edits touched the same paragraph. Pick which version to keep.",
    ],
    [
      "Verification pipeline queued for round 2 gate pass.",
      "The Angel is checking your changes on phone and desktop.",
    ],
    [
      "Model routing policy updated successfully (HTTP 200).",
      "Lantern will use Neon for benchmarks from now on.",
    ],
    [
      "0/4 proofs verified — pipeline failing.",
      "Three checks passed; one waits on your accent choice.",
    ],
    [
      "Error: ECONNREFUSED on store socket.",
      "Lantern cannot reach your shelf right now. Your draft is saved here.",
    ],
  ]

  const voiceSec = chapter({
    margin:
      `<span class="ch-eyebrow">Voice</span>` +
      `<span class="ch-margin-note">A calm storyteller in plain words. Always Angel, never technical jargon above the details.</span>`,
    body:
      `<div class="ch-voice-list">` +
        voicePairs
          .map(
            ([bad, good]) =>
              `<div class="ch-voice-pair">` +
                `<p class="ch-voice-no"><span class="ch-micro">Not so:</span> <span>${esc(bad)}</span></p>` +
                `<p class="ch-voice-yes"><span class="ch-micro">But so:</span> <span>${esc(good)}</span></p>` +
              `</div>`,
          )
          .join("") +
      `</div>`,
  })

  const statesSec = chapter({
    margin:
      `<span class="ch-eyebrow">States</span>` +
      `<span class="ch-margin-note">Empty, loading, error, and waits for you.</span>`,
    body:
      `<div class="ch-states">` +
        `<div class="ch-state-row">` +
          `<span class="ch-micro">Empty</span>` +
          `<p class="ch-plain">${icon("empty", 16)} <span>No quests are open. Write a wish to start the next chapter.</span></p>` +
        `</div>` +
        `<div class="ch-state-row">` +
          `<span class="ch-micro">Loading</span>` +
          `<p class="ch-plain">Reading four hundred saved books...</p>` +
          `<span class="ch-loading-ink ch-pulse" aria-hidden="true"></span>` +
        `</div>` +
        `<div class="ch-state-row" data-tone="bad">` +
          `<span class="ch-micro" data-tone="bad">${icon("alert", 14)} Error</span>` +
          `<p class="ch-plain">Safari could not draw the quote card for a title with an apostrophe.</p>` +
          `<button type="button" class="ch-btn ch-btn-danger">${icon("retry", 16)}<span>Try again</span></button>` +
        `</div>` +
        `<div class="ch-state-row" data-tone="you">` +
          `<span class="ch-micro" data-tone="you">${icon("you", 14)} Waits for you</span>` +
          `<p class="ch-plain">Quest #41 passed the Angel and waits for your word to go live.</p>` +
          `<button type="button" class="ch-btn ch-btn-gold">${icon("launch", 16)}<span>Ship live</span></button>` +
        `</div>` +
      `</div>`,
  })

  const extrasSec = chapter({
    margin:
      `<span class="ch-eyebrow">Extra</span>` +
      `<span class="ch-margin-note">Ideas that bend an earlier rule, shown only here and kept off the live pages.</span>`,
    body:
      `<div class="ch-extras">` +
        `<article class="ch-extra-item">` +
          `<h2 class="ch-sec-head">1. Warm parchment quote tint</h2>` +
          `<p class="ch-plain">${esc(meta.extras[0] ?? "")}</p>` +
          `<blockquote class="ch-extra-quote">“A book is a quiet house you can carry in your coat pocket.”</blockquote>` +
        `</article>` +
        `<article class="ch-extra-item">` +
          `<h2 class="ch-sec-head">2. Engraved Roman chapter marks</h2>` +
          `<p class="ch-plain">${esc(meta.extras[1] ?? "")}</p>` +
          `<div class="ch-extra-roman" aria-hidden="true">I · II · III</div>` +
        `</article>` +
      `</div>`,
  })

  return shell(
    "system",
    d,
    hero +
      typeSec +
      spaceSec +
      colorSec +
      surfaceSec +
      buttonSec +
      fieldSec +
      cardSec +
      dialogSec +
      tabsSec +
      motionSec +
      voiceSec +
      statesSec +
      extrasSec,
  )
}
