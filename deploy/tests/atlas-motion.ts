/** Exercise ambient map motion in the real atlas and navigate by touch while it plays. */
import { assignCity } from "../../src/city-life.ts"
import { madeUpMapWorld } from "../made-up-worlds.ts"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Atlas motion: skipped (no Chromium available).")
  process.exit(0)
}

function need(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

const { project, leaders, quests, tasks } = madeUpMapWorld({ cities: 7, quests: 42 })
// Keep the full workload but leave road space for working parties. Save each
// waiting quest's city first so dropping its Leader cannot found a new outpost.
for (const quest of quests) {
  if (quest.state !== "asking" && quest.state !== "stuck") continue
  quest.city = assignCity(project, quest, quests, leaders)
  delete quest.hero
}
const atlas = await startIchor({
  docs: [
    { kind: "project", id: project.id, doc: project },
    ...leaders.map(doc => ({ kind: "leader", id: doc.id, doc })),
    ...quests.map(doc => ({ kind: "quest", id: doc.id, doc })),
    ...tasks.map(doc => ({ kind: "task", id: doc.id, doc })),
  ],
})
const weather = 'document.querySelector(".atlas-weather")'
const playing = `${weather}.getAnimations({ subtree: true }).some(animation => animation.playState === "running")`
const partyMoves = 'document.querySelector(".atlas-journeys").getAnimations({subtree:true}).some(animation => animation.playState === "running")'
const runningPulse = 'document.querySelector(".atlas-head [data-tone=run] .gk-tag-dot").getAnimations().some(animation => animation.playState === "running")'
const progress = 'document.querySelector(".atlas-focus-track i")'
const progressMoves = `parseFloat(getComputedStyle(${progress}).transitionDuration) > 0`
const particles = 'document.querySelector(".atlas-particles")'
const embersPlaying = `(${particles}?.getAnimations({ subtree: true }).some(animation => animation.playState === "running") ?? false)`
const look = (page: Page, reduce: boolean) => page.cdp("Emulation.setEmulatedMedia", {
  features: [
    { name: "prefers-color-scheme", value: "dark" },
    { name: "prefers-reduced-motion", value: reduce ? "reduce" : "no-preference" },
  ],
})
const setStrength = (page: Page, strength: "none" | "strong") => page.eval(`(() => {
  const oldValue = localStorage.getItem("effects")
  const newValue = JSON.stringify({ ...JSON.parse(oldValue ?? "{}"), strength: ${JSON.stringify(strength)} })
  localStorage.setItem("effects", newValue)
  window.dispatchEvent(new StorageEvent("storage", { key: "effects", oldValue, newValue, storageArea: localStorage }))
})()`)
const setHidden = (page: Page, hidden: boolean) => page.eval(`(() => {
  ${hidden ? 'Object.defineProperty(document, "hidden", { configurable: true, value: true })' : "delete document.hidden"}
  document.dispatchEvent(new Event("visibilitychange"))
})()`)
const pin = `(() => {
  const button = document.querySelector("button.atlas-city[data-place]")
  const { x, y, width, height } = button.getBoundingClientRect()
  return { x: x + width / 2, y: y + height / 2, width, height, label: button.dataset.place }
})()`
const sceneryAligned = `(() => {
  const scene = ${weather}.getBoundingClientRect()
  const painting = document.querySelector(".atlas-realm").getBoundingClientRect()
  return ["left", "top", "width", "height"].every(edge => Math.abs(scene[edge] - painting[edge]) < 1)
})()`

try {
  await withPage({ chromeBin, viewport: "phone" }, async page => {
    await look(page, false)
    await page.goto(atlas.url + "/open/" + encodeURIComponent(atlas.key))
    await page.eval(`location.hash = "#w/${project.id}"`)
    await page.waitFor('document.querySelectorAll("button.atlas-city[data-place]").length === 7', { label: "7 city pins" })
    await page.eval("document.fonts.ready.then(() => true)")

    need(await page.eval(`(() => {
      const counts = document.querySelector(".atlas-head small")
      return counts?.textContent.includes("live today") && counts.scrollWidth <= counts.clientWidth && counts.scrollHeight <= counts.clientHeight
    })()`), "The phone clips the map's progress counts.")
    need(await page.eval(`${weather}?.getAttribute("aria-hidden") === "true"`), "Map scenery is missing or exposed to assistive technology.")
    await page.waitFor(sceneryAligned, { label: "the animated layer matches the painted map crop" })
    need(await page.eval(`(async () => {
      const texture = new Image()
      const mist = ${weather}.querySelector(".atlas-mist")
      const source = getComputedStyle(mist).backgroundImage
      if (!source.includes("/weather-v1.webp")) return false
      texture.src = "/weather-v1.webp"
      await texture.decode()
      return texture.naturalWidth === 256 && texture.naturalHeight === 256
    })()`), "The map weather sprite did not decode.")
    const motion = `[...(${weather}).querySelectorAll(".atlas-mist, .atlas-spire")].map(target => {
      const style = getComputedStyle(target)
      return [style.transform, style.opacity]
    })`
    await page.waitFor(playing, { label: "map scenery moving" })
    await page.waitFor(progressMoves, { label: "quest progress transitions enabled" })
    await page.waitFor(embersPlaying, { label: "embers rise above active landmarks" })
    need(await page.eval(`(() => {
      const layer = ${particles}
      const anchors = [...layer.querySelectorAll(".atlas-particle-anchor")]
      return anchors.length > 0 && anchors.length <= 8
        && layer.getAttribute("aria-hidden") === "true"
        && getComputedStyle(layer).pointerEvents === "none"
        && !layer.querySelector(".atlas-delivery-sparks")
    })()`), "There must be at most eight ember anchors and no delivery burst on initial load.")
    const before = await page.eval(`JSON.stringify(${motion})`)
    const spot = await page.eval<{ x: number; y: number; width: number; height: number; label: string }>(pin)
    await page.waitFor(`JSON.stringify(${motion}) !== ${JSON.stringify(before)}`, { label: "mist or lights visibly changed" })
    need(await page.eval(`JSON.stringify(${pin}) === ${JSON.stringify(JSON.stringify(spot))}`), "The city label moved with the scenery.")
    need(spot.width >= 44 && spot.height >= 44, "The city tap target is below 44 × 44 px.")
    need(await page.eval(`document.elementFromPoint(${spot.x}, ${spot.y})?.closest("button.atlas-city")?.dataset.place === ${JSON.stringify(spot.label)}`),
      "Scenery intercepts the city tap.")

    // The compact seven-city map can legitimately put every party in overflow.
    await page.eval(`document.querySelector('[aria-label="Expand map"]').click()`)
    const parties = `[...document.querySelectorAll(".atlas-journey")].map(party => {
      const map = document.querySelector(".atlas-stage").getBoundingClientRect()
      const { x, y, width, height } = party.getBoundingClientRect()
      if (width <= 0 || height <= 0 || x < map.left || x + width > map.right || y < map.top || y + height > map.bottom) return null
      return getComputedStyle(party).offsetDistance
    })`
    await page.waitFor(`${parties}.some(distance => distance !== null)`, { label: "a party on a visible road" })
    need(await page.eval(`(async () => {
      const image = new Image()
      image.src = "/party-v1.png"
      await image.decode()
      const sprite = document.querySelector(".atlas-journey .atlas-traveler i")
      return image.naturalWidth === 384 && image.naturalHeight === 384 && getComputedStyle(sprite).backgroundImage.includes("/party-v1.png")
    })()`), "The walking party sprite did not decode.")
    await page.waitFor(`${parties}.some((distance, i) => distance !== null &&
      document.querySelectorAll(".atlas-journey")[i].querySelector(".atlas-traveler i")
        .getAnimations().some(animation => animation.playState === "running"))`, { label: "visible party at work" })
    const distances = await page.eval<(string | null)[]>(parties)
    await Bun.sleep(450)
    need(await page.eval(`JSON.stringify(${parties}) === '${JSON.stringify(distances)}'`), "Parties changed position without new work.")

    await setHidden(page, true)
    await page.waitFor(`document.querySelector("main.atlas[data-hidden]") && !(${playing}) && !${embersPlaying} && !(${progressMoves}) && !(${partyMoves})`, { label: "motion paused on tab hide" })
    await setHidden(page, false)
    await page.waitFor(`(${playing}) && (${partyMoves})`, { label: "motion resumed on tab show" })

    await look(page, true)
    await page.waitFor(`matchMedia("(prefers-reduced-motion: reduce)").matches && !(${playing}) && !${embersPlaying} && !(${progressMoves}) && !(${partyMoves})`, { label: "no motion with reduced motion" })
    await look(page, false)
    await page.waitFor(`(${playing}) && (${partyMoves})`, { label: "motion resumed after reduced motion" })

    await setStrength(page, "none")
    await page.waitFor(`!(${playing}) && !${particles} && !(${progressMoves}) && !(${partyMoves})`, { label: "no motion with Effects set to None" })
    need(!await page.eval(runningPulse), "The running count still pulses with Effects set to None.")
    await setStrength(page, "strong")
    await page.waitFor(`(${playing}) && (${partyMoves})`, { label: "motion resumed with Effects set to Strong" })
    need(await page.eval(runningPulse), "The running count did not resume pulsing with Effects set to Strong.")

    await page.eval(`document.querySelector('[aria-label="Exit full map"]').click()`)
    await page.waitFor(`JSON.stringify(${pin}) === ${JSON.stringify(JSON.stringify(spot))}`, { label: "city back at original position" })
    await page.tap(spot)
    await page.waitFor(`document.querySelector(".atlas-city-view h1")?.textContent === ${JSON.stringify(leaders[0]!.field)} && !${weather}`,
      { label: "touch opened the city and removed the animated map" })
  })
  console.log("Atlas motion at 390 px passed. Scenery, workers and map embers move, city pins stay tappable, and motion stops when hidden, reduced, switched off or inside a city.")
} finally {
  await atlas.close()
}
