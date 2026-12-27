/** bun deploy/tests/atlas-journey-page.ts --record
 * Only the live feed drives work. Measure the painted map independently of the route planner.
 */
import assert from "node:assert/strict"
import { mkdirSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { riverField } from "../../src/web/atlas/river-field.ts"
import { skyline } from "../../src/web/atlas/sky.ts"
import { words } from "../../src/address.ts"
import { fakeLive, god, leader, part, quest } from "../fake-live.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"
import { findWebKit, WebKitBrowser } from "../phone.ts"

const record = process.argv.includes("--record")
const chromeBin = findChromium() ?? Bun.which("google-chrome") ?? Bun.which("chromium")
if (!chromeBin) {
  console.log("Chromium not found, Atlas journey browser coverage unavailable")
  process.exit(record ? 1 : 0)
}
const out = resolve(process.env.SHOTS || resolve(homedir(), "ichor", "shots"), "atlas-journey")
if (record) mkdirSync(out, { recursive: true })
const project = "Lantern"
const widths = record ? [360, 390, 1440] : [390]
const height = (width: number) => width === 360 ? 800 : width === 390 ? 844 : 900
const run = (thread: string) => ({ thread, server: "north", started: Date.now(), model: "a/b", link: "" })
const city = (hero: string) => hero === "Ada"
  ? { key: "scheduling", name: "Scheduling", founder: hero, at: 1 }
  : { key: "general", name: "General", founder: hero, at: 2 }
const seed = () => ({
  project: [god(project, { push: "alone" })],
  leader: ["Ada", "Nils"].map((hero, i) => leader(hero, project, { field: city(hero).name, avatar: i + 1 })),
})
type Live = Awaited<ReturnType<typeof fakeLive>>
const artifacts: string[] = []
const cases: string[] = []
const mark = (name: string) => { cases.push(name); console.log("PASS", name) }
function save(name: string, bytes: Buffer) {
  const file = resolve(out, name)
  assert.ok(bytes.length > 1024, "Empty " + file)
  writeFileSync(file, bytes)
  assert.equal(statSync(file).size, bytes.length)
  artifacts.push(file)
  console.log(file)
}

// Capture real compositor frames continuously, including the intervals between live updates.
// Encode in Chromium so proof workers need neither ffmpeg nor a video package.
async function film(page: Page, name: string, scenario: () => Promise<void>) {
  if (!record) return scenario()
  await page.eval(`(() => {
    const canvas = document.createElement("canvas")
    canvas.width = innerWidth
    canvas.height = innerHeight
    const recorder = new MediaRecorder(canvas.captureStream(15), {mimeType:"video/webm;codecs=vp8",videoBitsPerSecond:4000000})
    const parts = []
    recorder.ondataavailable = e => parts.push(e.data)
    // Screenshot transport can outlast a short walk. Measure one continuous
    // transition in browser frames so three stationary updates cannot pass.
    window.walks = []
    document.addEventListener("transitionrun", e => {
      const party = e.target
      if (e.propertyName !== "offset-distance" || !party.matches('.atlas-journey[data-leg="outbound"]')) return
      const positions = new Set()
      walks.push(positions)
      const sample = () => {
        if (!party.isConnected || !party.hasAttribute("data-walking")) return
        const box = party.getBoundingClientRect()
        const area = party.closest(".atlas-stage").getBoundingClientRect()
        if (box.left >= area.left && box.right <= area.right && box.top >= area.top && box.bottom <= area.bottom)
          positions.add(Math.round(box.x)+","+Math.round(box.y))
        requestAnimationFrame(sample)
      }
      sample()
    })
    window.frame = async src => {
      const img = new Image()
      img.src = "data:image/jpeg;base64," + src
      await img.decode()
      canvas.getContext("2d").drawImage(img,0,0)
    }
    window.finish = () => new Promise((resolve,reject) => {
      const timeout = setTimeout(()=>reject(Error("WebM playback timed out")),15000)
      recorder.onstop = async () => {
        try {
          const blob = new Blob(parts,{type:"video/webm"})
          const v = document.createElement("video")
          v.muted = true
          v.src = URL.createObjectURL(blob)
          await v.play()
          if (v.videoWidth !== canvas.width || v.videoHeight !== canvas.height) throw Error("Video dimensions")
          v.ontimeupdate = () => {
            if (v.currentTime < .4) return
            v.ontimeupdate = null
            v.pause()
            URL.revokeObjectURL(v.src)
            const reader = new FileReader()
            reader.onload = () => {
              window.movie = reader.result.split(",")[1]
              clearTimeout(timeout)
              resolve(movie.length)
            }
            reader.onerror = () => reject(Error("Cannot read WebM"))
            reader.readAsDataURL(blob)
          }
        } catch (e) { reject(e) }
      }
      recorder.stop()
    })
    recorder.start()
  })()`)
  let done = false, frames = 0
  const capture = async () => {
    while (!done) {
      const { data } = await page.cdp("Page.captureScreenshot", { format: "jpeg", quality: 89 })
      await page.eval(`frame("${data}")`)
      if (frames++ % 2 === 0) await audit(page)
      await Bun.sleep(55)
    }
  }
  await Promise.all([capture(), scenario().finally(() => { done = true })])
  const walks = await page.eval<number[]>("walks.map(positions=>positions.size)")
  assert.ok(walks.some(count=>count>=3), name+" no visible walk between updates "+JSON.stringify(walks))
  assert.ok(frames >= 20, name + " too few captured frames")
  const length = await page.eval<number>("finish()")
  const chunks: Buffer[] = []
  for (let i=0;i<length;i+=1048576) {
    const data = await page.eval<string>(`movie.slice(${i},${i+1048576})`)
    chunks.push(Buffer.from(data,"base64"))
  }
  await page.eval("delete window.movie")
  save(name + ".webm", Buffer.concat(chunks))
  console.log(name, frames, "frames, VP8 playback verified")
}

const observer = `
  localStorage.setItem("effects",JSON.stringify({strength:"strong",offered:true,sound:false}))
  window.scenes = []
  window.headings = []
  const seen = new WeakSet()
  new MutationObserver(records => {
    for (const r of records) for (const el of r.addedNodes) {
      if (!(el instanceof HTMLElement) || seen.has(el)) continue
      seen.add(el)
      if (el.matches("#effect,.effect-scene")) scenes.push({
        name:el.dataset.name, id:el.dataset.questId, still:!!el.dataset.still,
        away:document.hidden || !document.hasFocus(), time:performance.now()
      })
      if (el.matches("[data-effect-caption]")) {
        const title = el.querySelector("[data-effect-state]")
        if (!title) continue
        const box = title.getBoundingClientRect()
        const css = getComputedStyle(title)
        headings.push({id:el.dataset.quest, state:title.innerText, text:el.innerText,
          readable:box.width>0 && box.height>=12 && box.x>=0 && box.right<=innerWidth+1 &&
            box.y>=0 && box.bottom<=innerHeight+1 && css.visibility==="visible" && parseFloat(css.fontSize)>=12})
      }
    }
  }).observe(document,{childList:true,subtree:true})
`
const stage = '(document.querySelector("dialog.atlas-full[open] .atlas-stage") || document.querySelector(".atlas-stage"))'
const button = (n: number) => `${stage}.querySelector('.atlas-journey[data-quest="q${n}"]')`
const arrivals = 'scenes.filter(s=>["delivered","live"].includes(s.name)).length'
const settle = (page: Page) => page.eval("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))")
async function resize(page: Page, width: number, h = height(width)) {
  await page.setViewport({ width, height: h, mobile: width < 600, touch: width < 600, scale: 1 })
  if (await page.eval("location.href==='about:blank'")) return
  await page.waitFor(`innerWidth===${width} && innerHeight===${h}`)
  await settle(page)
}
async function visit(page: Page, live: Live) {
  await page.goto(live.url + "/#w/" + project)
  await page.waitFor(`${stage} && document.hasFocus() && !document.hidden && ${stage}.querySelector('.atlas-journey,.atlas-overflow-toggle') !== null`)
  await settle(page)
}

// Runs inside the browser. Never consult the button path, slot or planner's sampled points.
// The final trade surface is the Cathedral entrance (worldRoadNetwork appends it last).
function inspectMap() {
  const root = document.querySelector("dialog.atlas-full[open] .atlas-stage") ?? document.querySelector(".atlas-stage")!
  const all = (selector: string) => Array.from(root.querySelectorAll<HTMLElement>(selector))
  const paths = (selector: string) => Array.from(root.querySelectorAll<SVGPathElement>(".atlas-svg " + selector))
  const area = root.getBoundingClientRect()
  // All these fixtures have fewer than five deliveries, so the territory is twice as tall.
  const world = all(".atlas-world")[0]!
  const width = parseFloat(world.style.width), height = parseFloat(world.style.height)
  const homeland = {width:parseFloat(all(".atlas-heartland")[0]!.style.width),height:height/2}
  const land = {width,height,homeland,offset:(width-homeland.width)/2}
  const sky = !!root.querySelector(".atlas-citadel[data-pin]")
  const visible = (e: Element) => {
    for (let node: Element | null = e; node && node !== root; node = node.parentElement) {
      const css = getComputedStyle(node)
      if (css.display==="none" || css.visibility!=="visible" || Number(css.opacity)===0) return false
    }
    return true
  }
  const inside = (r: DOMRect) => r.left >= area.left-1 && r.top >= area.top-1 && r.right <= area.right+1 && r.bottom <= area.bottom+1
  const overlap = (a: DOMRect, b: DOMRect) => Math.min(a.right,b.right)-Math.max(a.x,b.x) > .5 &&
    Math.min(a.bottom,b.bottom)-Math.max(a.y,b.y) > .5
  const controls = all(".atlas-ctrl,.atlas-size,.atlas-overflow-toggle").map(e => e.getBoundingClientRect())
  if (document.documentElement.scrollWidth > innerWidth+1 || controls.length < 4 ||
      controls.some(b => b.width < 43.5 || b.height < 43.5 || !inside(b))) throw Error("Map controls or page overflow")
  const surfaces = paths(".atlas-road-surface").filter(p => visible(p) && getComputedStyle(p).stroke !== "none" &&
    Number(getComputedStyle(p).strokeOpacity) > 0)
  const radial = paths(".atlas-road[data-road]")
  const cathedral = paths(".atlas-trade").at(-1)!
  const start = (p: SVGPathElement) => p.getPointAtLength(0)
  const near = (p: DOMPoint, q: DOMPoint) => Math.hypot(p.x-q.x,p.y-q.y)<1
  const junction = start(cathedral)
  const decks = paths(".atlas-bridge-deck").filter(p=>visible(p) && getComputedStyle(p).stroke!=="none" && Number(getComputedStyle(p).strokeOpacity)>0)
  const buildings = all(".atlas-city-frame,.atlas-citadel-frame,.atlas-cathedral-frame").filter(visible)
  const labels = all(".atlas-city-body,.atlas-citadel-body,.atlas-cathedral-body").filter(visible)
  const occupied: DOMRect[] = []
  const result = []
  for (const el of all(".atlas-journey")) {
    const id = el.dataset.quest!, leg = el.dataset.leg!
    const city = all(".atlas-city").find(c => c.dataset.members?.split(" ").includes(id))?.dataset.place
    const road = radial.find(p => p.dataset.road === city)
    const box = el.getBoundingClientRect()
    const tag = el.querySelector<HTMLElement>(".atlas-party-tag")!
    const label = tag.getBoundingClientRect()
    if (!visible(el) || !visible(tag) || box.height < 43.5 || box.width < 43.5 || label.height < 9 ||
        !tag.innerText.includes("#"+id.slice(1)+" ") || !tag.innerText.includes("%") ||
        !el.ariaLabel?.includes(tag.innerText.split(" ").at(-1)!)) throw Error("Unreadable party "+id+" "+tag.innerText)
    if (!overlap(box,area)) continue
    if (occupied.some(r=>overlap(r,box)||overlap(r,label)) || controls.some(r=>overlap(r,label)||overlap(r,box)))
      throw Error("Overlapping party or label "+id)
    occupied.push(box,label)
    if (inside(box) && !inside(label)) throw Error("Clipped label "+id)
    const lanes = surfaces.filter(p => {
      const d = p.getAttribute("d")
      if (leg !== "home" && road && d === road.getAttribute("d")) return true
      if (leg === "outbound") return false
      if (d === cathedral.getAttribute("d")) return true
      return leg !== "home" && road && !p.closest(".atlas-roads") && near(start(p),start(road))
    })
    // A grid can branch partway along a radial road. Admit only the trunk up to that junction.
    const trunk: DOMPoint[] = []
    if (leg !== "outbound") for (const path of radial) {
      if (!surfaces.some(p => p.getAttribute("d") === path.getAttribute("d"))) continue
      const prefix = []
      const length = path.getTotalLength()
      for (let i=0; i<=length; i++) {
        const pt = path.getPointAtLength(i)
        if (near(pt,junction)) { trunk.push(...prefix); break }
        prefix.push(pt)
      }
    }
    const feet = Array.from(el.querySelectorAll<HTMLElement>(".atlas-traveler")).map(sprite => {
      const r = sprite.getBoundingClientRect()
      if (!visible(sprite) || r.height < 10 || r.width < 10) throw Error("Missing member "+id)
      const x = r.x+r.width/2, y = r.bottom
      const foot = new DOMPoint(x,y).matrixTransform(cathedral.getScreenCTM()!.inverse())
      const contains = (node: Element) => {
        const b = node.getBoundingClientRect()
        return x>b.left && x<b.right && y>b.top && y<b.bottom
      }
      const gate = buildings.some(b => {
        const place = b.closest<HTMLElement>("[data-place]")?.dataset.place
        if (!(place === "citadel" || (place === city && leg !== "home") || (place === "cathedral" && leg !== "outbound"))) return false
        const a = b.getBoundingClientRect()
        return Math.abs(x-a.x-a.width/2) <= Math.max(6,a.width*.16) && Math.abs(y-a.bottom) <= Math.max(6,a.height*.12)
      })
      const hit = (p: SVGPathElement) => p.isPointInStroke(foot)
      const deck = decks.some(hit)
      const lane = lanes.some(hit) || trunk.some(pt=>Math.hypot(pt.x-foot.x,pt.y-foot.y)<=2.8)
      if (!gate && (!lane || buildings.some(contains) || labels.some(contains)))
        throw Error(JSON.stringify({id,leg,city,x,y,lane,deck,gate,foot}))
      return { x,y,deck,gate, u:foot.x,v:foot.y,role:sprite.dataset.role }
    })
    if (!feet.length) throw Error("No feet for "+id)
    result.push({ id,leg,feet,tag:tag.innerText,inside:inside(box),x:box.x+box.width/2,y:box.y+box.height/2 })
  }
  return {result,land,sky}
}

type Sample = ReturnType<typeof inspectMap>
type Party = Sample["result"][number]
let bridgeHits = 0
async function audit(page: Page) {
  const {result:rows,land,sky} = await page.eval<Sample>(`(${inspectMap.toString()})()`)
  const wet = riverField(land,sky)
  const floor = sky ? skyline(land.homeland.width,land.homeland.height).ground : 0
  for (const row of rows) for (const f of row.feet) {
    assert.ok(f.v>=floor,row.id+" in the sky")
    if (!f.gate && wet(f.u+land.offset,f.v)) {
      assert.ok(f.deck,row.id+" over open water "+JSON.stringify(f))
      bridgeHits++
    }
  }
  return rows
}

async function journeys(page: Page, width: number) {
  const live = await fakeLive(seed())
  try {
    for (const repair of [false,true]) {
      const n = repair ? 2 : 1, id = "q"+n
      const name = (repair ? "repair" : "success")+"-"+width
      const events = [{ what:"posted", at:Date.now() }]
      const change = (state: string, what: string, extra = {}) => {
        events.push({what,at:Date.now()})
        live.change("quest",id,{state,events,...extra})
      }
      live.say("quest",quest(n,project,"posted",{title:repair?"Repair the beacon":"Light the beacon",city:city("Ada"),events}))
      await visit(page,live)
      const party = button(n)
      const expect = async (state: string, leg: string, pct?: number) => {
        await page.waitFor(`${party}?.dataset.state==="${state}" && ${party}.dataset.leg==="${leg}"`+
          (pct === undefined ? "" : ` && ${party}.querySelector(".atlas-party-tag").innerText==="#${n} ${pct}%"`),
          {label:name+" "+state+" "+leg+" "+pct})
        assert.equal(await page.eval(`${party}.hasAttribute("data-confirmed")`),state==="delivered","Confirmation in "+state)
        if (state !== "delivered") assert.equal(await page.eval(arrivals),0,"Premature arrival in "+state)
        const row = (await audit(page)).find(r=>r.id===id)
        assert.ok(row?.inside,name+" missing visible party "+state)
        return row
      }
      const checkReturn = async (state: "pushing" | "stuck" | "going" | "delivered", retry = false) => {
        // A failed push shows completed work while holding the same checkpoint as the retry.
        const {pct,checkpoint} = {
          pushing: {pct:92,checkpoint:.6}, stuck: {pct:78,checkpoint:.6},
          going: {pct:96,checkpoint:.8}, delivered: {pct:100,checkpoint:1},
        }[state]
        const summary = state==="stuck" ? "0 delivered, 1 stuck" :
          state==="delivered" ? "1 delivered," : "0 delivered, nothing stuck"
        const item = `${stage}.querySelector('.atlas-overflow-item[data-party="${id}"]')`
        // ResizeObserver may replace the button after the new count first appears.
        const representation = await page.waitFor<"map" | "list">(`(async () => {
          const current = () => {
            const map = ${stage}
            if (!map?.querySelector(".atlas-citadel")?.ariaLabel.includes("${summary}")) return
            const button = ${party}
            const toggle = map.querySelector(".atlas-overflow-toggle")
            if (!button && toggle?.getAttribute("aria-expanded")==="false") {
              toggle.click()
              return
            }
            // Going live can reuse the same overflow row as pushing.
            if ((button ?? ${item})?.dataset.state !== "${state}") return
            const mode = button ? "map" : "list"
            return [mode,map.clientWidth,map.clientHeight].join("/")
          }
          const first = current()
          if (!first) return false
          await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))
          return first === current() && first.split("/")[0]
        })()`, {label:name+" stable Citadel "+state})
        const checkJourney = async (target: string) => {
          assert.deepEqual(await page.eval(`(() => {
            const el = ${target}
            return [el.dataset.state,el.dataset.leg,el.hasAttribute("data-held"),
              Number(el.dataset.checkpoint),el.hasAttribute("data-confirmed")]
          })()`),[state,"home",state==="stuck",checkpoint,state==="delivered"],name+" "+representation)
        }
        if (state!=="delivered") assert.equal(await page.eval(arrivals),0,"Premature arrival in "+state)
        if (representation==="map") {
          const row = await expect(state,"home",pct)
          assert.equal(row.feet[0]?.role,"angel")
          await checkJourney(party)
          if (state==="pushing") {
            mark("angel-92-"+(retry ? "retry" : repair ? "repair" : "success")+"-"+width)
            if (record && retry) await Bun.sleep(1200)
          }
          return
        }
        await page.waitFor(`${item}?.querySelector(".atlas-overflow-num").innerText==="#${n}" &&
          ${item}.querySelector(".atlas-overflow-pct").innerText==="${pct}%" &&
          ${item}.getBoundingClientRect().width>=44 && ${item}.getBoundingClientRect().height>=44`,
          {label:name+" "+state+" party in overflow"})
        assert.equal(await page.eval(`${item}.getAttribute("href")`),"#w/"+project+"/quest/"+id)
        await checkJourney(item)
        console.log(name,await page.eval(`${item}.ariaLabel`))
        if (record && state!=="delivered") await Bun.sleep(1200)
        await page.press("Escape")
      }
      const caption = async (state: string, count=1) => {
        if (!record) return
        await page.waitFor(`headings.filter(h=>h.id==="${id}" && h.state==="${state}" && h.readable && h.text.includes("#${n}")).length>=${count}`,
          {timeout:40_000,label:name+" readable "+state})
        await Bun.sleep(1200)
      }
      await film(page,name,async () => {
        if (await page.eval(`!!${party}`)) {
          await expect("posted","outbound",2)
          assert.ok(await page.eval(`${party}.ariaLabel.includes("Unassigned")`))
        } else {
          // With no assigned road the Citadel entry is reachable in the party list.
          await page.eval('document.querySelector(".atlas-overflow-toggle").click()')
          await page.waitFor(`document.querySelector('.atlas-overflow-item[data-party="${id}"]')?.ariaLabel.includes("Citadel. Unassigned · 0 workers. 2%")`)
          if (record) await Bun.sleep(1200)
          await page.press("Escape")
        }
        if (record) await Bun.sleep(900)
        live.say("task",part(n,1,"running",{run:run("builder-"+n)}))
        live.say("task",part(n,2,"running",{run:run("helper-"+n)}))
        change("working","begun",{hero:"Ada"})
        const start = await expect("working","outbound",35)
        assert.ok(start.feet.length>=3,name+" Leader and two builders")
        await caption("Working")
        const stops = [start]
        const checkStop = async (pct: number) => {
          await page.waitFor(`${party}.getAnimations().length===0`,{label:name+" settled at "+pct})
          const row = await expect("working","outbound",pct)
          assert.ok(stops.every(p=>Math.hypot(p.x-row.x,p.y-row.y)>=1),name+" repeated road stop at "+pct)
          stops.push(row)
        }
        live.change("task","t"+n+"-1",{state:"done"})
        await expect("working","outbound",57)
        if (record) {
          await Bun.sleep(1300)
          await checkStop(57)
        }
        live.change("task","t"+n+"-2",{state:"done"})
        await expect("working","outbound",78)
        if (record) {
          await Bun.sleep(1500)
          await checkStop(78)
        }
        const review = async (round: number) => {
          change("judging","judge",{round,judge:run("review-"+n+"-"+round)})
          await expect("judging","review",80)
          await page.waitFor('document.querySelector(".atlas-cathedral")?.dataset.active==="1"')
          await caption("Angel review",round)
        }
        await review(1)
        if (repair) {
          const finding = {n:1,weight:"must",rounds:[1],open:true,text:"Beacon is dark"}
          change("working","back",{round:2,judge:undefined,findings:[finding]})
          live.say("task",part(n,3,"running",{role:"repair",run:run("repair")}))
          await expect("working","repair")
          await page.waitFor('document.querySelector(".atlas-cathedral")?.dataset.failed==="1"')
          await caption("Working",2)
          live.change("task","t2-3",{state:"done"})
          await review(2)
          live.change("quest",id,{findings:[{...finding,open:false}]})
        }
        change("pushing","passed",{judge:undefined})
        await checkReturn("pushing")
        await caption("Finishing")
        if (repair) {
          live.change("quest",id,{state:"stuck",why:"Push failed",events:[...events,{what:"stuck",cause:"send",at:Date.now()}]})
          await checkReturn("stuck")
          assert.equal(await page.eval('document.querySelector(".atlas-cathedral").dataset.failed'),"0")
          await caption("Stuck")
          assert.equal(await page.eval(arrivals),0,"Failed push celebrated")
          change("pushing","pushing")
          await checkReturn("pushing",true)
        }
        change("going","step",{pushed:Date.now()})
        await checkReturn("going")
        await caption("Going live")
        assert.equal(await page.eval(arrivals),0)
        change("delivered","delivered",{ended:Date.now()})
        await checkReturn("delivered")
        await page.waitFor(arrivals+"===1")
        live.change("quest",id,{state:"delivered"})
        await caption("Delivered")
        await Bun.sleep(record?1800:150)
        assert.equal(await page.eval(arrivals),1,"Duplicate celebration")
        if (record) assert.equal(await page.eval('headings.filter(h=>h.state==="Delivered").length'),1)
        console.log(name,await page.eval("headings"))
      })
      mark(name)
      // A fresh visit to the same workspace must not celebrate its previous delivery again.
      await page.reload()
      // loadEventFired precedes the live snapshot. Allow its 15s connection window
      // before measuring the settled return on the new map.
      await page.waitFor(`${stage}?.querySelector(".atlas-citadel") != null`,
        {timeout:20_000,label:name+" live map after reload"})
      await checkReturn("delivered")
      await Bun.sleep(500)
      assert.equal(await page.eval(arrivals),0)
      live.drop("quest",id)
      for (let i=1;i<=(repair?3:2);i++) live.drop("task","t"+n+"-"+i)
    }
  } finally { live.close() }
}

async function recovery(page: Page,width: number) {
  const live = await fakeLive({...seed(),quest:[quest(3,project,"working",{hero:"Ada"})],
    task:[part(3,1,"done"),part(3,2,"waiting")]})
  const el = button(3)
  try {
    await visit(page,live)
    const checkpoint = () => page.eval<number>(`Number(${el}.dataset.checkpoint)`)
    const before = await checkpoint()
    assert.ok(before > 0 && before < 1)
    live.change("quest","q3",{state:"paused",before:"working"})
    await page.waitFor(`${el}?.dataset.state==="paused" && ${el}.hasAttribute("data-held")`)
    // A pause can reflow the landmarks. Hold progress across that reflow,
    // then check both coordinates on the newly painted road.
    await settle(page)
    assert.equal(await checkpoint(),before,"Pause changed the work checkpoint")
    const paused = (await audit(page)).find(r=>r.id==="q3")
    assert.ok(paused?.inside)
    await Bun.sleep(300)
    const held = (await audit(page)).find(r=>r.id==="q3")
    assert.ok(held?.inside && Math.hypot(held.x-paused.x,held.y-paused.y)<1,"Paused party moved")
    live.change("quest","q3",{state:"working"})
    live.change("task","t3-1",{state:"running",tries:2,run:run("retry")})
    await page.waitFor(`${el}?.querySelector(".atlas-party-tag").innerText==="#3 24%"`)
    assert.equal(await checkpoint(),before,"Retry lost the held checkpoint")
    live.cut()
    live.quietly("task","t3-1",{state:"done"})
    await page.waitFor(`${el}?.querySelector(".atlas-party-tag").innerText==="#3 45%"`,{label:"reconnected snapshot"})
    mark("hold-retry-reconnect-"+width)
    if (!record) return
    for (const reduced of [false,true]) {
      await page.cdp("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:reduced?"reduce":"no-preference"}]})
      live.quietly("quest","q3",{state:"working",events:[]})
      await page.reload()
      await page.waitFor(`${stage} && ${el}?.dataset.state==="working" && document.hasFocus()`)
      await page.eval(reduced
        ? 'Object.defineProperty(document,"hasFocus",{configurable:true,value:()=>false});dispatchEvent(new Event("blur"))'
        : 'Object.defineProperty(document,"hidden",{configurable:true,value:true});document.dispatchEvent(new Event("visibilitychange"))')
      const review = {what:"judge",at:Date.now()}
      live.change("quest","q3",{state:"judging",events:[review]})
      await page.waitFor(`${el}?.dataset.leg==="review"`,{timeout:1500,label:"review while away"})
      live.change("quest","q3",{state:"working",events:[review,{what:"back",at:Date.now()}]})
      await page.waitFor(`${el}?.dataset.leg==="repair" && ${el}.dataset.state==="working"`,{timeout:2500,label:"truthful state while away"})
      await Bun.sleep(750)
      assert.deepEqual(await page.eval("[scenes.length,headings.length]"),[0,0])
      await page.eval('delete document.hidden;delete document.hasFocus;document.dispatchEvent(new Event("visibilitychange"));dispatchEvent(new Event("focus"))')
      await page.waitFor("scenes.length===1",{interval:20})
      live.change("quest","q3",{state:"judging",events:[{what:"judge",at:Date.now()}]})
      await page.waitFor(`${el}?.dataset.leg==="review"`,{timeout:1000})
      await page.waitFor("scenes.length>=3 && headings.length>=3",{timeout:25_000})
      assert.deepEqual(await page.eval("scenes.map(s=>s.name)"),["judge","back","judge"])
      assert.ok(await page.eval("scenes.slice(1).every((s,i)=>s.time-scenes[i].time>=620)"),"Replay skipped the queue")
      assert.ok(await page.eval(`scenes.every(s=>s.id==="q3" && !s.away && s.still===${reduced})`))
      assert.deepEqual(await page.eval("headings.filter(h=>h.readable).map(h=>h.state)"),["Angel review","Working","Angel review"])
      mark((reduced?"blur-reduced-":"hidden-replay-")+width)
    }
    await page.cdp("Emulation.setEmulatedMedia",{features:[]})
  } finally { live.close() }
}

// Quest numbers and percentages from the sky/water regression image. Keep General
// explicitly assigned so automatic specialty matching cannot split this fixture.
const crowd = [
  [53,"working",8,2,10,69], [6,"judging",1,0,1,80], [4,"judging",1,0,1,80],
  [10,"judging",1,0,1,80], [78,"planning",0,0,0,6], [17,"working",9,0,10,71],
  [11,"working",19,0,20,75], [33,"working",5,0,6,67], [7,"working",1,0,1,78],
  [48,"planning",0,0,0,6], [16,"planning",0,0,0,6], [74,"asking",0,0,0,12],
  [12,"planning",0,0,0,6], [46,"planning",0,0,0,6], [80,"asking",0,0,0,12],
] as const
function crowdedDocs() {
  const quests = crowd.map(([n,state]) => {
    const hero = [53,17,33,78,48,74].includes(n) ? "Ada" : "Nils"
    return quest(n,project,state,{hero,city:city(hero),
      judge:state==="judging"?run("angel-"+n):undefined,
      leader:state==="planning"?run("plan-"+n):undefined})
  })
  const tasks = crowd.flatMap(([n,,done,running,total]) => Array.from({length:total},(_,i) =>
    i<done ? part(n,i+1,"done") : i<done+running ? part(n,i+1,"running",{run:run(n+"-"+i)}) : part(n,i+1,"waiting")))
  const places = {scheduling:{slot:0,founder:"Ada"},general:{slot:11,founder:"Nils"}}
  return {...seed(),project:[god(project,{places})],quest:quests,task:tasks}
}
const cameras = ["normal","expanded","motion","resize","zoom","pan","reset"]
async function crowded(page:Page,width:number) {
  const docs = crowdedDocs()
  const live = await fakeLive(docs)
  const mobile = width<600
  const pointAtLand = () => page.eval<{x:number;y:number}>(`(() => {
    const r=${stage}.getBoundingClientRect()
    // Tower art extends above the button box. Keep the full touch radius clear.
    const controls=[...${stage}.querySelectorAll("button,a,.atlas-controls,.atlas-party-detail,.atlas-city-frame,.atlas-citadel-frame,.atlas-cathedral-frame")].map(e=>e.getBoundingClientRect())
    for(let y=r.y+32;y<r.bottom-100;y+=20) for(let x=r.x+70;x<r.right-80;x+=20)
      if(!controls.some(b=>x>b.left-24&&x<b.right+24&&y>b.top-24&&y<b.bottom+24)) return {x,y}
    throw Error("No clear panning surface")
  })()`)
  const press = (point:{x:number;y:number}) => mobile ? page.tap(point) : page.mouseDrag([point])
  const click = async (selector:string) => {
    const point = await page.eval<{x:number;y:number}>(`(() => {
      const r=${stage}.querySelector('${selector}').getBoundingClientRect()
      return {x:r.x+r.width/2,y:r.y+r.height/2}
    })()`)
    await press(point)
  }
  const capture = async (op:string) => {
    const rows = await audit(page)
    assert.ok(rows.some(r=>r.inside),op+" no party at "+width)
    const name = "crowded-"+width+"-"+op
    if (record) {
      const shot = await page.cdp("Page.captureScreenshot",{format:"png"})
      save(name+".png",Buffer.from(shot.data,"base64"))
    }
    mark(name)
    return rows
  }
  const route = async (id:string) => {
    const path = words("w/"+project+"/quest/"+id,docs.project,docs.quest)
    assert.ok(path)
    await page.waitFor("location.pathname==="+JSON.stringify(path))
    await page.eval("history.back()")
    await page.waitFor(`${stage} && ${stage}.querySelector(".atlas-overflow-toggle")!==null`)
    await settle(page)
  }
  try {
    await visit(page,live)
    assert.equal(await page.eval(`${stage}.querySelectorAll(".atlas-city").length`),2)
    const normal = await capture("normal")
    const opener = button(Number(normal.find(row=>row.inside)!.id.slice(1)))
    await page.press("Tab")
    await page.eval(`${opener}.focus()`)
    await page.waitFor('!!document.querySelector(".atlas-party-open")')
    await page.press("Tab")
    await page.waitFor('document.activeElement.matches(".atlas-party-open")')
    await press(await pointAtLand())
    await page.waitFor('!document.querySelector(".atlas-party-detail")')
    await settle(page)
    assert.ok(await page.eval(`document.activeElement===${opener}`),"Empty land returns focus to the inspected party")
    await page.press("Enter")
    await page.waitFor('!!document.querySelector(".atlas-party-open")')
    await click(".atlas-overflow-toggle")
    await page.waitFor('!!document.querySelector(".atlas-overflow-item")')
    assert.ok(await page.eval('document.activeElement.matches(".atlas-overflow-toggle")'),"Tapping another control keeps focus there")
    const overflow = await page.eval<{id:string;tag:string;h:number}[]>(`[...${stage}.querySelectorAll(".atlas-overflow-item")].map(a=>({
      id:a.dataset.party,tag:a.querySelector(".atlas-overflow-num").innerText+" "+a.querySelector(".atlas-overflow-pct").innerText,
      h:a.getBoundingClientRect().height}))`)
    assert.ok(overflow.length && overflow.every(o=>o.h>=43.5))
    assert.deepEqual([...normal,...overflow].map(r=>[r.id,r.tag]).sort(),
      crowd.map(([n,,,,,pct])=>["q"+n,"#"+n+" "+pct+"%"]).sort(),"Every quest reachable exactly once at actual progress")
    await page.press("Escape")
    await page.waitFor('document.activeElement.matches(".atlas-overflow-toggle")')
    await page.press("Enter")
    await page.waitFor('!!document.querySelector(".atlas-overflow-item")')
    await click(".atlas-overflow-item")
    await route(overflow[0]!.id)
    const first = (await audit(page)).find(r=>r.inside)!
    const selector = '.atlas-journey[data-quest="'+first.id+'"]'
    if (mobile) await click(selector)
    else {
      await page.press("Tab")
      await page.eval(`${stage}.querySelector('${selector}').focus()`)
    }
    await page.waitFor('!!document.querySelector(".atlas-party-open")')
    await page.press("Escape")
    await page.waitFor(`document.activeElement===${stage}.querySelector('${selector}') && !document.querySelector(".atlas-party-detail")`)
    await page.press("Enter")
    await page.waitFor('!!document.querySelector(".atlas-party-open")')
    await page.press("Tab")
    await page.waitFor('document.activeElement.matches(".atlas-party-open") && document.activeElement.getBoundingClientRect().height>=44')
    await page.press("Enter")
    await route(first.id)
    mark("selection-"+width)
    if (!record) return

    await click(".atlas-size")
    await page.waitFor('!!document.querySelector("dialog.atlas-full[open] .atlas-journey")')
    await settle(page)
    const expanded = await capture("expanded")
    assert.ok(expanded.length>=2,"Simultaneous parties on expanded map")
    const mover = expanded.find(r=>r.tag.endsWith(" 6%")) ?? expanded.find(r=>r.leg==="outbound") ?? expanded[0]!
    const n = Number(mover.id.slice(1))
    const [,state,,,total] = crowd.find(row=>row[0]===n)!
    if (state==="judging") live.change("quest",mover.id,{state:"pushing",judge:undefined})
    else if (state==="planning" || state==="asking") {
      live.say("task",part(n,1,state==="asking"?"done":"waiting"))
      live.change("quest",mover.id,{state:"working"})
    } else if (n===7) live.change("quest",mover.id,{state:"judging",judge:run("review")})
    else live.change("task","t"+n+"-"+total,{state:"done"})
    await page.waitFor(`${button(n)}?.querySelector(".atlas-party-tag")?.innerText!==${JSON.stringify(mover.tag)} && !!${button(n)}`,{interval:15})
    await page.waitFor(`[...${stage}.querySelectorAll(".atlas-journey .atlas-traveler i")].some(i=>i.getAnimations().some(a=>a.playState==="running"))`,
      {interval:25,label:"visible walking frames"})
    await capture("motion")
    for (let i=0;i<6;i++) { await Bun.sleep(85); await audit(page) }
    const after = await audit(page)
    for (const other of expanded.filter(r=>r.id!==mover.id)) {
      assert.equal(after.find(r=>r.id===other.id)?.tag,other.tag,"A sibling lost its progress or selection")
    }
    await resize(page,width,height(width)-94)
    await capture("resize")
    await resize(page,width)
    const camera = () => page.eval<string>(`getComputedStyle(${stage}.querySelector(".atlas-world")).transform`)
    const original = await camera()
    await click('[aria-label="Zoom in"]')
    await Bun.sleep(400)
    const zoomed = await camera()
    assert.notEqual(zoomed,original)
    const tracked = (await capture("zoom")).find(row=>row.inside)!
    const start = await pointAtLand()
    // Pan a visible party toward the middle, even when zoom left it at the right edge.
    const center = await page.eval<number>(`${stage}.getBoundingClientRect().left + ${stage}.clientWidth/2`)
    const dx = tracked.x < center ? 38 : -38
    const points = [start,{x:start.x+dx,y:start.y}]
    if (mobile) await page.drag(points)
    else await page.mouseDrag(points)
    await Bun.sleep(350)
    assert.notEqual(await camera(),zoomed,"Pan had no effect")
    const panned = (await capture("pan")).find(row=>row.id===tracked.id)
    assert.ok(panned?.inside && (panned.x-tracked.x)*Math.sign(dx)>8,
      tracked.id+" must move with the pan and stay fully visible at "+width)
    await click('[aria-label="Whole world"]')
    await Bun.sleep(450)
    await capture("reset")
    assert.notEqual(await camera(),zoomed,"Whole world did not restore the camera")
    if (width===1440) {
      // Free the approach occupied by #11 so the returning Angel can reach the bridge.
      live.change("quest","q11",{state:"stopped"})
      live.change("quest","q10",{state:"pushing",judge:undefined})
      await page.waitFor(`${button(10)}?.dataset.state==="pushing"`)
      live.change("quest","q10",{state:"going",pushed:Date.now()})
      await page.waitFor(`${button(10)}?.dataset.state==="going"`)
      live.change("quest","q10",{state:"delivered",ended:Date.now()})
      await page.waitFor(`${button(10)}?.hasAttribute("data-confirmed") && !${button(10)}.getAnimations().length`)
      await settle(page)
      const before = bridgeHits
      const angel = (await capture("bridge")).find(row=>row.id==="q10")
      assert.ok(angel?.inside && angel.feet.some(f=>f.role==="angel" && f.deck && !f.gate) && bridgeHits>before,
        "The returning Angel must stand on a bridge over water")
    }
  } finally { live.close() }
}

for (const width of widths) await withPage({chromeBin},async page=>{
  await page.cdp("Page.addScriptToEvaluateOnNewDocument",{source:observer})
  await resize(page,width)
  await journeys(page,width)
  await recovery(page,width)
  await crowded(page,width)
})

const webkit = record ? findWebKit() : {bin:undefined,why:"routine run"}
let coverage = "WebKit skipped: "+(record ? webkit.why : "routine Chromium run")
if (record && webkit.bin) {
  const browser = await WebKitBrowser.launch(webkit.bin)
  const live = await fakeLive(crowdedDocs())
  try {
    for (const width of widths) {
      const handle = await browser.newPage()
      try {
        await handle.setViewport(width,height(width),"dark",false,width<600)
        await handle.navigate(live.url+"/#w/"+project)
        // Navigation restores WebKit fixed layout even for a desktop viewport.
        if (width>=600) await handle.setViewport(width,height(width),"dark",false,false)
        await handle.waitFor(`innerWidth===${width} && document.querySelector(".atlas-stage")?.clientHeight>0 &&
          !!document.querySelector(".atlas-journey[data-leg]")`,"WebKit party "+width)
        const {result:rows} = await handle.eval<Sample>(`(${inspectMap.toString()})()`)
        assert.ok(rows.some(r=>r.inside))
        mark("webkit-crowd-"+width)
      } finally { await handle.close() }
    }
    coverage = "WebKit crowded geometry at 360, 390 and 1440. Chromium recordings and interactions."
  } finally { live.close(); await browser.close() }
}
console.log(coverage)
if (record) {
  for (const width of [360,390,1440]) {
    for (const test of ["success","repair","selection","hold-retry-reconnect","hidden-replay","blur-reduced"])
      assert.ok(cases.includes(test+"-"+width),"Missing "+test+" at "+width)
    for (const op of cameras) assert.ok(artifacts.includes(resolve(out,`crowded-${width}-${op}.png`)))
    for (const story of ["success","repair"]) assert.ok(artifacts.includes(resolve(out,`${story}-${width}.webm`)))
  }
  for (const step of ["success","repair","retry"])
    assert.ok(widths.some(width=>cases.includes("angel-92-"+step+"-"+width)),"Missing visible 92% Angel on "+step)
  assert.ok(bridgeHits>0,"No actual sprite foot observed on a bridge deck")
  const report = resolve(out,"coverage.json")
  writeFileSync(report,JSON.stringify({chromium:widths,webkit:coverage,bridgeHits,cases,artifacts},null,2)+"\n")
  console.log(report)
}
