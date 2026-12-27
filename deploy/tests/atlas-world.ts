/**
 * Server-rendered checks for the Blood Atlas world map (citadel, cities, roads, controls, calm CSS):
 * - 0, 1, 8 and 20 cities with 3 and 150 quests: one button per city with its full name,
 *   quest titles only on traveling parties and no quest id as data-place anywhere, one road per city (calm -> run -> you)
 * - at most one moving glow (.atlas-city-glow) in each running city/citadel and none in calm or gold ones
 * - gold only on places that need the owner and the Cathedral's waiting cues
 * - all three controls named ('Zoom out', 'Whole world', 'Zoom in') outside .atlas-world, Whole world disabled when isWhole
 * - aria-labels on map section, Cities list, citadel, each city, and polite live region
 * - empty-world notes for 0 cities + 0 quests (active & archived) and 0 cities + quests
 * - citadel renders in all three states (whole, night, cracked) and all three stages (young, rising, grown)
 * - no font under 12 px, data-quest only on party buttons and captions, world-map.css has reduced-motion (:root:not([data-motion="anyway"])),
 *   hidden-page pause, touch-action: none on stage only, no filter/blur, and no light styles
 */
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Project } from "../../src/types.ts"
import { Citadel, citadelCaption, citadelStage } from "../../src/web/atlas/citadel.tsx"
import { placeWords, worldLayout, worldModel, type Box, type CitadelPlace, type WorldLayout } from "../../src/web/atlas/cities.ts"
import { atlasModel } from "../../src/web/atlas/model.ts"
import { territory } from "../../src/web/atlas/territory.ts"
import { WorldView } from "../../src/web/atlas/world-map.tsx"
import { counts } from "../../src/web/counts.ts"
import { madeUpMapWorld } from "../made-up-worlds.ts"
import { NOW } from "../made-up.ts"

const noop = () => {}

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;")
}

function unescapeHtml(s: string): string {
  return s
    .replaceAll("&#x27;", "'")
    .replaceAll("&#39;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&amp;", "&")
}

const hasText = (html: string, text: string) => html.includes(text) || html.includes(escapeHtml(text))

function readAttr(tag: string, name: string): string | undefined {
  const m = tag.match(new RegExp(`\\b${name}="([^"]*)"`))
  return m ? unescapeHtml(m[1]!) : undefined
}

function assertNoTinyFonts(html: string, label: string) {
  for (const m of html.matchAll(/font-size="([0-9.]+)"/g)) {
    const n = Number(m[1])
    need(n >= 12, `${label}: SVG font-size="${m[1]}" is below 12 px`)
  }
  for (const m of html.matchAll(/font-size:\s*([0-9.]+)px/g)) {
    const n = Number(m[1])
    need(n >= 12, `${label}: CSS/inline font-size ${m[1]}px is below 12 px`)
  }
}

function assertCard(html: string, item: WorldLayout["citadel"] | WorldLayout["cities"][number], label: string) {
  const kind = "captionLines" in item ? "citadel" : "city"
  const tags = (cls: string) => html.match(new RegExp(`<span class="atlas-${cls}"[^>]*>`, "g")) ?? []
  function pixels(tag: string | undefined, expected: Record<string, number>) {
    need(tag, `${label}: missing element for ${JSON.stringify(expected)}`)
    const styles = readAttr(tag, "style")?.split(";") ?? []
    for (const [key, value] of Object.entries(expected)) {
      need(styles.includes(`${key}:${value}px`), `${label}: expected ${key} ${value}px in ${tag}`)
    }
  }
  const rect = (box: Box, inset: number) => ({
    left: box.x - inset, top: box.y - inset, width: box.w, height: box.h,
  })
  const button = html.match(/<button\b[^>]*>/)?.[0]
  need(button, `${label}: missing button`)
  need(item.border === (readAttr(button, "data-tone") === "you" ? 2 : 1), `${label}: wrong tone border`)
  pixels(button, { ...rect(item.box, 0), "border-width": item.border })
  pixels(tags(`${kind}-frame`)[0], rect(item.art, item.border))
  pixels(tags(`${kind}-body`)[0], {
    ...rect(item.body, item.border), "font-size": item.font, "line-height": item.lineH, gap: item.rowGap,
  })
  const nameAt = html.indexOf(`class="atlas-${kind}-name"`)
  const captionAt = html.indexOf('class="atlas-citadel-caption"')
  const numbersAt = html.indexOf('class="atlas-numbers"')
  const end = numbersAt < 0 ? html.length : numbersAt
  const lines = (section: string) => [...section.matchAll(/<span class="atlas-(?:city|citadel)-line">([^<]*)<\/span>/g)]
    .map(m => unescapeHtml(m[1]!))
  need(nameAt >= 0 && nameAt < end, `${label}: missing name before numbers`)
  const heading = lines(html.slice(nameAt, captionAt < 0 ? end : captionAt))
  need(heading.length && JSON.stringify(heading) === JSON.stringify(item.nameLines), `${label}: heading lines differ from layout`)
  const aria = readAttr(button, "aria-label") ?? ""
  need(aria.replace(/ /g, "").startsWith(heading.join("").replace(/ /g, "") + "."), `${label}: visible name differs from "${aria}"`)
  if ("captionLines" in item) {
    need(nameAt < captionAt && captionAt < end, `${label}: caption must follow name and precede numbers`)
    need(JSON.stringify(lines(html.slice(captionAt, end))) === JSON.stringify(item.captionLines), `${label}: wrong caption lines`)
  }

  const rows = html.split(/(?=<span class="atlas-num-row")/).slice(1)
  need(rows.length === item.numbers.length, `${label}: wrong number of rows`)
  if (rows.length) pixels(tags("numbers")[0], { gap: item.rowGap })
  for (const [i, row] of item.numbers.entries()) {
    pixels(tags("num-row")[i], { gap: item.partGap })
    const parts = [...rows[i]!.matchAll(/(<span class="atlas-num"[^>]*>)(<img [^>]*>)<span>([^<]*)<\/span>/g)]
    need(parts.length === row.length, `${label}: wrong part count in row ${i}`)
    for (const [j, part] of row.entries()) {
      const [, tag, icon, text] = parts[j]!
      pixels(tag, { gap: item.iconGap })
      need(readAttr(tag!, "data-kind") === part.kind && unescapeHtml(text!) === part.text,
        `${label}: wrong number part ${i}/${j}`)
      need(readAttr(icon!, "width") === String(item.iconSize) && readAttr(icon!, "height") === String(item.iconSize),
        `${label}: wrong icon size at ${i}/${j}`)
    }
  }
}

function renderWorld(
  worldCount: { cities: number; quests: number },
  view: { width: number; height: number },
  opts?: { isWhole?: boolean; archived?: boolean; emptyQuests?: boolean; announcement?: string; selectedId?: string | null },
) {
  const raw = madeUpMapWorld(worldCount)
  const project: Project = opts?.archived ? { ...raw.project, archived: NOW - 10_000 } : raw.project
  const leaders = raw.leaders
  const quests = opts?.emptyQuests ? [] : raw.quests
  const tasks = opts?.emptyQuests ? [] : raw.tasks
  const model = atlasModel({ project, quests, tasks, messages: [], sending: [], leaders, now: NOW })
  const scope = counts({ projects: [project], quests, tasks, leaders, guest: false, now: NOW }).forProject(project.id)
  const world = worldModel({ project, quests, leaders, scope, model, now: NOW })
  const layout = worldLayout(world, view)
  const html = renderToStaticMarkup(createElement(WorldView, {
    project,
    world,
    layout,
    selectedId: opts?.selectedId ?? null,
    announcement: opts?.announcement,
    onSelectCity: noop,
    onSelectCitadel: noop,
    isWhole: opts?.isWhole ?? false,
    onZoomIn: noop,
    onZoomOut: noop,
    onWhole: noop,
  }))
  return { project, quests, world, layout, html }
}

function findWholeButton(html: string): string {
  const buttons = [...html.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)].map(m => m[0]!)
  const hit = buttons.find(b => b.includes('aria-label="Whole world"'))
  need(hit, "Missing Whole world button")
  return hit
}

// =========================================================================
// 1. Worlds of 0, 1, 8 and 20 cities with 3 and 150 quests (phone + desktop)
// =========================================================================

const CITY_COUNTS = [0, 1, 8, 20] as const
const QUEST_COUNTS = [3, 150] as const
const VIEWPORTS = [
  { name: "phone", width: 390, height: 600 },
  { name: "desktop", width: 1280, height: 760 },
] as const

for (const cities of CITY_COUNTS) {
  for (const questsCount of QUEST_COUNTS) {
    for (const vp of VIEWPORTS) {
      const label = `world(${cities}c/${questsCount}q @ ${vp.name})`
      const { project, quests, world, layout, html } = renderWorld(
        { cities, quests: questsCount },
        { width: vp.width, height: vp.height },
        { isWhole: true, announcement: "Interface needs you." },
      )

      need(world.cities.length === cities, `${label}: expected ${cities} cities in model, got ${world.cities.length}`)

      // Basic structure and ARIA landmarks
      need(html.includes(`<section class="atlas-map" aria-label="${escapeHtml(project.name)} map"`), `${label}: missing map section aria-label`)
      need(html.includes('<div class="atlas-stage">'), `${label}: missing .atlas-stage`)
      need(html.includes('<div class="atlas-world"'), `${label}: missing .atlas-world`)
      need(html.includes('<svg class="atlas-svg" aria-hidden="true"'), `${label}: missing aria-hidden .atlas-svg`)
      need(html.includes('<ul class="atlas-cities" aria-label="Cities">'), `${label}: missing Cities list`)
      need(html.includes('aria-live="polite"') && html.includes("Interface needs you."), `${label}: missing polite live region announcement`)
      need(!/\bJudg(?:e|ing)\b/.test(html), `${label}: must say Angel, never Judge`)
      assertNoTinyFonts(html, label)

      // Strip the <style> block before inspecting rendered HTML elements
      const bodyHtml = html.replace(/<style>[\s\S]*?<\/style>/g, "")

      // Controls outside .atlas-world, all three named, Whole world disabled when isWhole
      const controlsIdx = bodyHtml.indexOf('class="atlas-controls"')
      const citiesEndIdx = bodyHtml.indexOf("</ul>")
      need(controlsIdx > citiesEndIdx && citiesEndIdx > 0, `${label}: .atlas-controls must sit outside .atlas-world`)
      const controlsHtml = bodyHtml.slice(controlsIdx)
      need(controlsHtml.includes('role="group"') && controlsHtml.includes('aria-label="Move the map"'), `${label}: controls missing group role/label`)
      need(controlsHtml.includes('aria-label="Zoom out"'), `${label}: missing Zoom out control`)
      need(controlsHtml.includes('aria-label="Zoom in"'), `${label}: missing Zoom in control`)
      need(controlsHtml.includes('aria-label="Whole world"') && controlsHtml.includes('title="Whole world"'), `${label}: missing Whole world label or tooltip`)
      const wholeBtn = findWholeButton(controlsHtml)
      need(wholeBtn.slice(0, wholeBtn.indexOf(">")).includes("disabled"), `${label}: Whole world must be disabled while isWhole`)

      // Citadel button + aria-label + glow discipline
      const citadelMatch = bodyHtml.match(/<button\b[^>]*class="atlas-citadel"[^>]*>[\s\S]*?<\/button>/)
      need(citadelMatch, `${label}: missing citadel button`)
      const citadelHtml = citadelMatch[0]!
      assertCard(citadelHtml, layout.citadel, label)
      const citadelTag = citadelHtml.slice(0, citadelHtml.indexOf(">") + 1)
      need(readAttr(citadelTag, "data-place") === "citadel", `${label}: citadel missing data-place="citadel"`)
      need(readAttr(citadelTag, "data-tone") === world.citadel.tone, `${label}: citadel data-tone mismatch`)
      need(readAttr(citadelTag, "data-holds") === world.citadel.holds.join(" "), `${label}: citadel data-holds mismatch`)
      need(readAttr(citadelTag, "data-citadel-stage") !== undefined, `${label}: citadel missing data-citadel-stage`)
      need(readAttr(citadelTag, "data-citadel-state") !== undefined, `${label}: citadel missing data-citadel-state`)
      const citadelAria = readAttr(citadelTag, "aria-label") ?? ""
      need(citadelAria.startsWith(`${project.name} Citadel.`), `${label}: bad citadel aria-label "${citadelAria}"`)
      need(citadelAria.includes(`${world.citadel.delivered} delivered`), `${label}: citadel aria-label missing delivered count`)
      if (world.citadel.stuck > 0) {
        need(citadelAria.includes(`${world.citadel.stuck} stuck`), `${label}: citadel aria-label missing stuck count`)
      }
      const citWords = placeWords(world.citadel).trim()
      if (citWords) need(citadelAria.includes(citWords), `${label}: citadel aria-label missing placeWords "${citWords}"`)
      const citGlows = [...citadelHtml.matchAll(/atlas-city-glow/g)].length
      need(citGlows <= 1, `${label}: citadel has ${citGlows} glows, max is 1`)
      if (world.citadel.tone !== "run") {
        need(citGlows === 0, `${label}: ${world.citadel.tone} citadel must have 0 glows, got ${citGlows}`)
      }
      if (world.citadel.tone !== "you") {
        need(!citadelHtml.includes('data-kind="needs"'), `${label}: non-gold citadel has needs badge`)
      }

      // One button for each city with full name, exact aria-label, holds, and glow rule
      const cityButtons = [...bodyHtml.matchAll(/<button\b[^>]*class="atlas-city"[^>]*>[\s\S]*?<\/button>/g)].map(m => m[0]!)
      need(cityButtons.length === world.cities.length, `${label}: expected ${world.cities.length} city buttons, got ${cityButtons.length}`)

      const buttonByPlace = new Map<string, string>()
      for (const btn of cityButtons) {
        const openTag = btn.slice(0, btn.indexOf(">") + 1)
        const placeId = readAttr(openTag, "data-place")
        need(placeId, `${label}: city button missing data-place`)
        buttonByPlace.set(placeId, btn)
      }

      for (const city of world.cities) {
        const btn = buttonByPlace.get(city.id)
        need(btn, `${label}: missing button for city ${city.id} (${city.name})`)
        assertCard(btn, layout.cities.find(item => item.id === city.id)!, `${label} ${city.name}`)
        const openTag = btn.slice(0, btn.indexOf(">") + 1)
        need(readAttr(openTag, "data-tone") === city.tone, `${label}: city ${city.id} tone mismatch`)
        need(readAttr(openTag, "data-stage") === String(city.stage), `${label}: city ${city.id} stage mismatch`)
        need(readAttr(openTag, "data-holds") === city.holds.join(" "), `${label}: city ${city.id} holds mismatch`)

        const words = placeWords(city).trim()
        const expectedAria = [`${city.name}.`, words, `Level ${city.stage}.`].filter(Boolean).join(" ")
        need(readAttr(openTag, "aria-label") === expectedAria, `${label}: city ${city.id} aria-label mismatch: got "${readAttr(openTag, "aria-label")}", want "${expectedAria}"`)

        // Full city name visible across its .atlas-city-line spans
        const lineTexts = [...btn.matchAll(/<span class="atlas-city-line">([\s\S]*?)<\/span>/g)].map(m => unescapeHtml(m[1]!).trim())
        const joinedSpace = lineTexts.join(" ").replace(/\s+/g, " ").trim()
        const joinedTight = lineTexts.join("").replace(/\s+/g, "").trim()
        const expectedName = city.name.replace(/\s+/g, " ").trim()
        const expectedTight = expectedName.replace(/\s+/g, "")
        need(
          !joinedSpace.includes("…") && (joinedSpace === expectedName || joinedTight === expectedTight),
          `${label}: city ${city.id} visible name "${joinedSpace}" !== "${expectedName}"`,
        )

        // Building art and glow discipline
        need(btn.includes('class="atlas-city-art"') && btn.includes('alt=""'), `${label}: city ${city.id} missing building img with empty alt`)
        const glows = [...btn.matchAll(/class="atlas-city-glow"/g)].length
        if (city.tone === "run") {
          need(glows === 1, `${label}: running city ${city.id} must have 1 glow, got ${glows}`)
        } else {
          need(glows === 0, `${label}: ${city.tone} city ${city.id} must have 0 glows, got ${glows}`)
        }

        // Gold only on places that need the owner
        if (city.tone === "you") {
          need(city.needs > 0, `${label}: gold city ${city.id} has needs=${city.needs}`)
        } else {
          need(!btn.includes('data-kind="needs"'), `${label}: ${city.tone} city ${city.id} must not render needs badge`)
        }
      }

      // Roads: exactly one per city, ordered calm -> run -> you, with worn surface layers
      const roadTags = [...bodyHtml.matchAll(/<path\b[^>]*class="atlas-road"[^>]*>/g)].map(m => m[0]!)
      need(roadTags.length === world.cities.length, `${label}: expected ${world.cities.length} roads, got ${roadTags.length}`)
      need(roadTags.length === layout.roads.length, `${label}: rendered roads count differs from layout.roads`)
      const roadIds = new Set(roadTags.map(tag => readAttr(tag, "data-road")))
      for (const city of world.cities) {
        need(roadIds.has(city.id), `${label}: missing road identity data-road="${city.id}"`)
      }
      if (world.cities.length > 0) {
        need(bodyHtml.includes('class="atlas-road-shoulder"'), `${label}: missing worn road shoulder layer`)
        need(bodyHtml.includes('class="atlas-road-surface"'), `${label}: missing joined road surface layer`)
        need(bodyHtml.includes('class="atlas-road-cobble"'), `${label}: missing cobble texture layer`)
      }
      const roadRank: Record<string, number> = { calm: 0, run: 1, you: 2 }
      let lastRank = -1
      for (const rTag of roadTags) {
        const tone = readAttr(rTag, "data-tone") ?? ""
        const rank = roadRank[tone] ?? -1
        need(rank >= 0, `${label}: unknown road tone "${tone}"`)
        need(rank >= lastRank, `${label}: roads out of order (calm -> run -> you)`)
        lastRank = rank
      }

      // A lone party may display its title. Static places never carry individual quest labels.
      const visibleText = unescapeHtml(bodyHtml.replace(/<span class="atlas-journey-title">[^<]*<\/span>/g, "").replace(/<[^>]+>/g, ""))
      for (const [tag] of bodyHtml.matchAll(/<[^>]+\bdata-quest="[^"]*"[^>]*>/g)) {
        const id = readAttr(tag, "data-quest")
        const button = tag.startsWith("<button ") && readAttr(tag, "class") === "atlas-journey" && readAttr(tag, "data-party") === id
        const caption = readAttr(tag, "class") === "atlas-journey-label" && readAttr(tag, "data-motion-caption") === "party"
        need((button || caption) && quests.some(q => q.id === id), `${label}: invalid quest marker on ${tag}`)
      }
      for (const [tag] of bodyHtml.matchAll(/<button\b[^>]*class="atlas-journey"[^>]*>/g)) {
        const quest = quests.find(q => q.id === readAttr(tag, "data-party"))
        need(quest && readAttr(tag, "data-quest") === quest.id, `${label}: party button must identify its quest`)
        need(quest && readAttr(tag, "aria-label")?.startsWith(`#${quest.n} ${quest.title}.`), `${label}: wrong accessible quest name on a party`)
      }
      const allPlaceIds = new Set([...bodyHtml.matchAll(/data-place="([^"]+)"/g)].map(m => m[1]!))
      const expectedPlaces = new Set(["citadel", "cathedral", ...world.cities.map(c => c.id)])
      need(allPlaceIds.has("cathedral"), `${label}: missing Cathedral`)
      need(allPlaceIds.has("cathedral"), `${label}: missing Cathedral review landmark`)
      for (const id of allPlaceIds) {
      need(expectedPlaces.has(id), `${label}: unexpected data-place="${id}"`)
    }
      const allowedText = new Set([
        project.name,
        ...world.cities.map(c => c.name),
        "Whole world",
        "Zoom in",
        "Zoom out",
        "Cities",
        "Move the map",
      ])
      for (const q of quests) {
        need(!allPlaceIds.has(q.id), `${label}: quest id ${q.id} appeared as data-place`)
        if (q.title.length >= 4 && !allowedText.has(q.title) && !world.cities.some(c => c.name.includes(q.title))) {
          need(!visibleText.includes(q.title), `${label}: quest title "${q.title}" outside a party caption`)
        }
      }

      // Empty note when 0 cities
      if (cities === 0) {
        need(bodyHtml.includes('class="atlas-empty-note"'), `${label}: missing empty note for 0 cities`)
        need(bodyHtml.includes("No active cities right now. New work opens one."), `${label}: wrong 0-cities-with-quests note`)
      } else {
        need(!bodyHtml.includes('class="atlas-empty-note"'), `${label}: unexpected empty note when cities exist`)
      }
    }
  }
}

// =========================================================================
// 2. Empty world notes (0 cities, 0 quests: active vs archived) & Whole world enabled when !isWhole
// =========================================================================

{
  const activeEmpty = renderWorld({ cities: 0, quests: 3 }, { width: 390, height: 600 }, { isWhole: false, emptyQuests: true })
  const activeBody = activeEmpty.html.replace(/<style>[\s\S]*?<\/style>/g, "")
  need(
    hasText(activeBody, `No quests yet. Write below what you want ${activeEmpty.project.name} to do.`),
    "Active empty world missing write-below note",
  )
  const wholeBtn = findWholeButton(activeBody)
  need(!wholeBtn.slice(0, wholeBtn.indexOf(">")).includes("disabled"), "Whole world must be enabled when isWhole is false")

  const archivedEmpty = renderWorld({ cities: 0, quests: 3 }, { width: 390, height: 600 }, { archived: true, emptyQuests: true })
  const archivedBody = archivedEmpty.html.replace(/<style>[\s\S]*?<\/style>/g, "")
  need(hasText(archivedBody, "No quests yet."), "Archived empty world missing 'No quests yet.'")
  need(!archivedBody.includes("Write below"), "Archived empty world must not invite writing below")
}

// =========================================================================
// 3. Citadel in all three states (whole, night, cracked) and all three stages (young, rising, grown)
// =========================================================================

{
  const citadelLayout = {
    box: { x: 120, y: 120, w: 150, h: 166 },
    art: { x: 23, y: 8, w: 104, h: 72 },
    body: { x: 5, y: 84, w: 140, h: 76 },
    lineH: 16, rowGap: 3, partGap: 6, iconGap: 2, iconSize: 11,
    font: 13,
  }

  const cases: {
    label: string
    place: CitadelPlace
    expectedStage: "young" | "rising" | "grown"
    expectedArtState: "whole" | "night" | "cracked"
    expectedCap: string
    expectedGlows: number
  }[] = [
    {
      label: "whole/young/calm",
      place: { name: "Ichor Citadel", quests: [], wishes: [], tone: "calm", running: 0, waiting: 0, needs: 0, delivered: 2, stuck: 0, holds: [] },
      expectedStage: "young",
      expectedArtState: "whole",
      expectedCap: "2 delivered",
      expectedGlows: 0,
    },
    {
      label: "night/rising/run",
      place: { name: "Ichor Citadel", quests: ["q1", "q2"], wishes: [], tone: "run", running: 2, waiting: 1, needs: 0, delivered: 6, stuck: 0, holds: ["q1", "q2"] },
      expectedStage: "rising",
      expectedArtState: "night",
      expectedCap: "6 delivered",
      expectedGlows: 1,
    },
    {
      label: "cracked/grown/you",
      place: { name: "Ichor Citadel", quests: ["q9"], wishes: [], tone: "you", running: 0, waiting: 0, needs: 1, delivered: 12, stuck: 1, holds: ["q9"] },
      expectedStage: "grown",
      expectedArtState: "cracked",
      expectedCap: "1 stuck",
      expectedGlows: 0,
    },
  ]

  for (const c of cases) {
    need(citadelStage(c.place.delivered) === c.expectedStage, `citadelStage failed for ${c.label}`)
    const cap = citadelCaption(c.place.delivered, c.place.stuck)
    need(cap.text === c.expectedCap && cap.damaged === (c.place.stuck > 0), `citadelCaption failed for ${c.label}`)

    const html = renderToStaticMarkup(createElement(Citadel, {
      place: c.place,
      layout: {
        ...citadelLayout,
        border: c.place.tone === "you" ? 2 : 1,
        nameLines: [c.place.name],
        captionLines: [cap.text],
        numbers: c.place.tone === "you"
          ? [[{ kind: "needs", text: "1 needs you" }]]
          : c.place.tone === "run"
            ? [[{ kind: "running", text: "2 running" }], [{ kind: "waiting", text: "1 waiting" }]]
            : [],
      },
      selected: false,
      onSelect: noop,
    }))
    need(html.includes('class="atlas-citadel"'), `${c.label}: missing .atlas-citadel`)
    need(html.includes('data-place="citadel"'), `${c.label}: missing data-place="citadel"`)
    need(html.includes(`data-stage="${c.expectedStage}"`), `${c.label}: wrong data-stage`)
    need(html.includes(`data-citadel-state="${c.expectedArtState}"`), `${c.label}: wrong data-citadel-state`)
    need(html.includes('class="atlas-citadel-art"'), `${c.label}: missing citadel art`)
    need(html.includes('class="atlas-citadel-name"><span class="atlas-citadel-line">Ichor Citadel</span>'), `${c.label}: missing name`)
    need(html.includes(`class="atlas-citadel-caption"${cap.damaged ? ' data-damaged="true"' : ""}><span class="atlas-citadel-line">${c.expectedCap}</span>`),
      `${c.label}: missing caption "${c.expectedCap}" or wrong damage treatment`)
    const glows = [...html.matchAll(/atlas-city-glow/g)].length
    need(glows === c.expectedGlows, `${c.label}: expected ${c.expectedGlows} glow(s), got ${glows}`)
    need(!html.includes("data-quest"), `${c.label}: must not output data-quest`)
    assertNoTinyFonts(html, `citadel ${c.label}`)
  }
}

// Check every tone in each mode, including a busy citadel on a short phone.
for (const tone of ["you", "run", "calm"] as const) {
  const { project, world } = renderWorld({ cities: 7, quests: 150 }, { width: 360, height: 414 })
  const counts = {
    tone, needs: tone === "you" ? 2 : 0, running: tone === "calm" ? 0 : 10,
    waiting: 4, eta: tone === "calm" ? undefined : "~45 min",
  }
  Object.assign(world.citadel, counts, { stuck: tone === "you" ? 1 : 0 })
  Object.assign(world.cities[0]!, counts)
  for (const size of ["tight", "normal"] as const) {
    const layout = worldLayout(world, size === "tight" ? { width: 360, height: 414 } : { width: 1440, height: 900 })
    need(layout.size === size, `Expected ${size} layout for ${tone}`)
    const html = renderToStaticMarkup(createElement(WorldView, {
      project, world, layout, selectedId: null, onSelectCity: noop, onSelectCitadel: noop,
    }))
    const buttons = [...html.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)].map(m => m[0])
    for (const item of [layout.citadel, ...layout.cities]) {
      const id = "id" in item ? item.id : "citadel"
      const button = buttons.find(b => readAttr(b, "data-place") === id)
      need(button, `Missing ${id}`)
      assertCard(button, item, `${size} ${tone} ${id}`)
    }
  }
}

// Both cards have narrow text columns beside the art. Use the supplied
// side column even here, with deliberately distinct gaps and split headings.
{
  const { project, world, layout } = renderWorld({ cities: 1, quests: 3 }, { width: 360, height: 414 })
  const city = layout.cities[0]!
  const side = {
    art: { x: 4, y: 4, w: 42, h: 54 }, body: { x: 49, y: 5, w: 48, h: 52 },
    font: 12.5, lineH: 15, rowGap: 3, partGap: 5, iconGap: 1, iconSize: 10,
    numbers: [[{ kind: "waiting" as const, text: "1" }]],
  }
  Object.assign(world.citadel, { stuck: 1, waiting: 1 })
  Object.assign(world.cities[0]!, { name: "Old Port", waiting: 1 })
  layout.citadel = {
    ...layout.citadel, ...side, box: { x: 110, y: 90, w: 118, h: 92 },
    body: { ...side.body, w: 65, h: 81 }, nameLines: [project.name, "Citadel"], captionLines: ["1", "stuck"],
  }
  layout.cities[0] = { ...city, ...side, box: { x: 110, y: 10, w: 100, h: 62 }, nameLines: ["Old", "Port"] }
  const html = renderToStaticMarkup(createElement(WorldView, {
    project, world, layout, selectedId: null, onSelectCity: noop, onSelectCitadel: noop,
  }))
  for (const kind of ["citadel", "city"] as const) {
    const button = html.match(new RegExp(`<button[^>]*class="atlas-${kind}"[^>]*>.*?</button>`, "s"))?.[0]
    need(button, `Missing low-row ${kind}`)
    assertCard(button, kind === "citadel" ? layout.citadel : layout.cities[0]!, kind)
  }
}

// =========================================================================
// 4. Road surface, bridge deck crossing fixture and party path alignment
// =========================================================================

{
  const { project, world, layout } = renderWorld({ cities: 8, quests: 40 }, { width: 1280, height: 760 })
  const baseLand = territory(layout, world.citadel.delivered)
  const crossingLand = {
    ...baseLand,
    offset: Math.max(baseLand.offset, 120),
    width: Math.max(baseLand.width, layout.width + 240),
    height: Math.max(baseLand.height, layout.height + 300),
  }
  const heartBridge = "M 40 120 C 90 118 140 122 190 120"
  const outerBridge = "M 20 260 C 60 250 100 270 140 260"
  const tradeLink = "M 180 120 C 260 108 340 108 420 120"
  const cathedralLink = "M 420 120 C 460 114 500 102 540 96"
  // The pre-quest map computed Cathedral placement inside WorldView.
  const { worldRoadNetwork } = await import("../../src/web/atlas/world-map.tsx")
  const crossingNetwork = {
    ...worldRoadNetwork?.(layout, crossingLand),
    layout,
    links: [tradeLink, cathedralLink],
    outer: ["M 10 260 C 60 248 110 272 160 260"],
    bridges: [heartBridge],
    outerBridges: [outerBridge],
  }
  const html = renderToStaticMarkup(createElement(WorldView, {
    project,
    world,
    layout,
    land: crossingLand,
    network: crossingNetwork,
    selectedId: null,
    onSelectCity: noop,
    onSelectCitadel: noop,
  }))
  const bodyHtml = html.replace(/<style>[\s\S]*?<\/style>/g, "")

  need(bodyHtml.includes("<pattern "), "Crossing fixture missing reusable cobble <pattern>")
  need(bodyHtml.includes('class="atlas-roads" data-layered="true"'), "Crossing fixture missing layered .atlas-roads hook")
  need(bodyHtml.includes('class="atlas-road-shoulder"'), "Crossing fixture missing worn road shoulders")
  need(bodyHtml.includes('class="atlas-road-bed"'), "Crossing fixture missing recessed road beds")
  need(bodyHtml.includes('class="atlas-road-surface"'), "Crossing fixture missing joined road surfaces")
  need(bodyHtml.includes('class="atlas-road-cobble"'), "Crossing fixture missing cobble texture paths")
  need(bodyHtml.includes('class="atlas-outer-roads"'), "Crossing fixture missing outer territory roads")

  // Cathedral connector and trade links supplied through network.links share every surface layer.
  for (const [idx, d] of crossingNetwork.links.entries()) {
    need(bodyHtml.includes(`class="atlas-road-shoulder atlas-trade-shoulder" data-link-index="${idx}" d="${d}"`),
      `Crossing fixture missing shared shoulder layer for network.links[${idx}]`)
    need(bodyHtml.includes(`class="atlas-road-bed atlas-trade-bed" data-link-index="${idx}" d="${d}"`),
      `Crossing fixture missing shared bed layer for network.links[${idx}]`)
    need(bodyHtml.includes(`class="atlas-road-surface atlas-trade-surface" data-link-index="${idx}" d="${d}"`),
      `Crossing fixture missing shared surface layer for network.links[${idx}]`)
    need(bodyHtml.includes(`class="atlas-road-cobble atlas-trade-cobble" data-link-index="${idx}" d="${d}"`),
      `Crossing fixture missing shared cobble layer for network.links[${idx}]`)
    need(bodyHtml.includes(`class="atlas-trade" data-link-index="${idx}" d="${d}"`),
      `Crossing fixture missing .atlas-trade line for network.links[${idx}]`)
  }

  // Gate alignment hooks for radial city destinations and link endpoints.
  const gateGroup = bodyHtml.match(/<g\b[^>]*class="atlas-gate-approaches"[^>]*>/)?.[0]
  need(gateGroup && readAttr(gateGroup, "aria-hidden") === "true", "Crossing fixture missing aria-hidden .atlas-gate-approaches group")
  for (const city of world.cities) {
    need(bodyHtml.includes(`data-gate-hook="${city.id}"`), `Crossing fixture missing gate hook for city "${city.id}"`)
  }
  for (let i = 0; i < crossingNetwork.links.length; i++) {
    need(bodyHtml.includes(`data-link-gate="${i}-0"`) && bodyHtml.includes(`data-link-gate="${i}-1"`),
      `Crossing fixture missing endpoint gate hooks for network.links[${i}]`)
  }

  for (const cls of [
    "atlas-bridges",
    "atlas-bridge-shadow",
    "atlas-bridge-supports",
    "atlas-bridge-rail",
    "atlas-bridge-edge",
    "atlas-bridge-deck",
    "atlas-bridge-planks",
    "atlas-bridge-wear",
  ]) {
    need(bodyHtml.includes(`class="${cls}"`), `Crossing fixture missing .${cls}`)
  }
  need(bodyHtml.includes(`d="${heartBridge}"`), "Crossing fixture missing heartland bridge centerline")
  need(bodyHtml.includes(`d="${outerBridge}"`), "Crossing fixture missing outer bridge centerline")
  need(bodyHtml.includes('data-bridge-deck="0"'), "Crossing fixture missing bridge deck alignment hook")
  need(bodyHtml.includes('marker-start="url(#') && bodyHtml.includes('marker-end="url(#'), "Crossing fixture missing bridge bank abutment markers")

  const bridgeGroups = [...bodyHtml.matchAll(/<g\b[^>]*class="atlas-bridges"[^>]*>/g)].map(m => m[0]!)
  need(bridgeGroups.length === 2, `Expected 2 bridge groups (heartland + outer), got ${bridgeGroups.length}`)
  const bridgePrefixes = new Set(bridgeGroups.map(g => readAttr(g, "data-bridge-prefix")))
  need(bridgePrefixes.has("heartland") && bridgePrefixes.has("outer"),
    "Bridge groups must label data-bridge-prefix heartland and outer")
  for (const g of bridgeGroups) {
    need(readAttr(g, "aria-hidden") === "true", "Bridge layers must be aria-hidden")
  }
  const outerRoadsTag = bodyHtml.match(/<g\b[^>]*class="atlas-outer-roads"[^>]*>/)?.[0]
  need(outerRoadsTag && readAttr(outerRoadsTag, "aria-hidden") === "true", "Outer road layers must be aria-hidden")

  // Retained city, citadel and cathedral destinations
  const retainedPlaces = new Set([...bodyHtml.matchAll(/data-place="([^"]+)"/g)].map(m => m[1]!))
  need(retainedPlaces.has("citadel") && retainedPlaces.has("cathedral"), "Crossing fixture must retain citadel and cathedral destinations")
  for (const city of world.cities) {
    need(retainedPlaces.has(city.id), `Crossing fixture dropped city destination "${city.id}"`)
  }

  const roadTags = [...bodyHtml.matchAll(/<path\b[^>]*class="atlas-road"[^>]*>/g)].map(m => m[0]!)
  need(roadTags.length === world.cities.length, "Crossing fixture altered road count")
  const roadByCity = new Map(layout.roads.map(r => [r.id, r]))
  const roadRank: Record<string, number> = { calm: 0, run: 1, you: 2 }
  let lastRank = -1
  for (const rTag of roadTags) {
    const id = readAttr(rTag, "data-road") ?? ""
    const tone = readAttr(rTag, "data-tone") ?? ""
    const expected = roadByCity.get(id)
    need(expected, `Unexpected road identity "${id}"`)
    need(readAttr(rTag, "d") === expected.d, `Road path d changed for "${id}"`)
    need(tone === expected.tone, `Road tone changed for "${id}"`)
    const rank = roadRank[tone] ?? -1
    need(rank >= lastRank, "Crossing fixture broke calm -> run -> you tone order")
    lastRank = rank
  }

  for (const tag of bodyHtml.matchAll(/<button\b[^>]*class="atlas-journey"[^>]*>/g)) {
    const style = readAttr(tag[0], "style") ?? ""
    const m = style.match(/offset-path:\s*path\("([^"]+)"\)/)
    if (m) {
      need(layout.roads.some(r => r.d === m[1]), "Journey offset-path does not match any rendered radial road d")
    }
  }

  // Outer approach lanes curve outside city label boxes without rigid H/V stubs.
  // Load the new helper only after checking rendered roads on the pre-quest map.
  const { outpostRoads } = await import("../../src/web/atlas/outposts.tsx")
  const outerPaths = outpostRoads(layout, crossingLand.width, crossingLand.height, crossingLand.offset)
  for (const d of outerPaths) {
    need(!/[HV]-?\d/.test(d), `Outer lane should not end with a straight H/V segment into a city: ${d}`)
  }
}

// =========================================================================
// 5. CSS and source hygiene (world-map.css, world-map.tsx, citadel.tsx, road-surface.tsx)
// =========================================================================

{
  const repo = resolve(import.meta.dir, "../..")
  const atlasDir = join(repo, "src/web/atlas")
  const css = readFileSync(join(atlasDir, "world-map.css"), "utf8")

  need(/@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)/.test(css), "world-map.css must include @media (prefers-reduced-motion: reduce)")
  need(css.includes(':root:not([data-motion="anyway"])'), 'world-map.css reduced-motion must respect :root:not([data-motion="anyway"])')
  need(css.includes("animation: none !important"), "world-map.css reduced-motion must stop animations")
  need(css.includes(".atlas[data-hidden]"), "world-map.css must pause animations when page is hidden")
  need(!/\bfilter\s*:/.test(css) && !/\bbackdrop-filter\s*:/.test(css) && !/\bblur\s*\(/.test(css), "world-map.css must not use filter or blur")
  need(!/prefers-color-scheme:\s*light|data-theme=["']?light|color-scheme:\s*light/.test(css), "world-map.css must have no light styles")
  assertNoTinyFonts(css, "world-map.css")

  // Heading lines and numbers inherit the measured pixel values from the body.
  const textRules = css.slice(css.indexOf(".atlas-city-body"), css.indexOf(".atlas-empty-note"))
  need(textRules.includes("padding: 0;") && textRules.includes("flex: none;"), "Card text must keep its measured size")
  need(!/\b(?:font|font-size|line-height|gap|row-gap|column-gap|overflow|text-overflow)\s*:/.test(textRules),
    "Card CSS must not override measured typography or gaps, or clip text")

  // touch-action: none appears only on .atlas-stage
  const touchMatches = [...css.matchAll(/touch-action\s*:\s*none/g)]
  need(touchMatches.length === 1, `Expected touch-action: none once (on .atlas-stage), got ${touchMatches.length}`)
  need(/\.atlas-stage\s*\{[^}]*touch-action\s*:\s*none/.test(css), "touch-action: none must be on .atlas-stage")

  // The Cathedral also uses gold for waiting reviews, including during concurrent reviews.
  const strippedCss = css.replace(/\/\*[\s\S]*?\*\//g, "")
  for (const m of strippedCss.matchAll(/([^{}@]+)\{([^{}]+)\}/g)) {
    const selList = m[1]!.trim()
    const decls = m[2]!
    if (!/--ask|--gold|#f2b632/i.test(decls)) continue
    for (const sel of selList.split(",")) {
      const s = sel.trim()
      need(
        s.includes('[data-tone="you"]') || s.includes('[data-kind="needs"]') ||
          s === '.atlas-cathedral[data-tone="wait"]' || s === '.atlas-cathedral-cue[data-kind="waiting"]',
        `world-map.css uses gold outside owner or Cathedral waiting cues: "${s}"`,
      )
    }
  }

  need(/\.atlas-roads[\s\S]*?\.atlas-gate-approaches[\s\S]*?\.atlas-gate-apron[\s\S]*?pointer-events:\s*none/.test(css),
    "world-map.css must keep road, gate apron and bridge layers noninteractive")
  need(/\.atlas-road-shoulder[\s\S]*?stroke-linejoin:\s*round/.test(css),
    "world-map.css must keep round joins on road surface layers for blended junctions")

  for (const file of ["world-map.tsx", "world-map.css", "citadel.tsx", "road-surface.tsx"]) {
    const src = readFileSync(join(atlasDir, file), "utf8")
    need(!src.includes("data-quest"), `src/web/atlas/${file} must never use data-quest`)
  }
}

console.log("All atlas-world checks passed.")
