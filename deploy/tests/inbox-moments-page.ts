/** Real Inbox, live documents only. --capture=before or --capture=after records this
 * checkout without assertions. --require-browser also measures the original checkout
 * in isolation so a fresh proof never depends on files from a previous proof job. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { resolve } from "node:path"
import type { Quest } from "../../src/types.ts"
import { questMoments } from "../../src/web/effects/happened.ts"
import { captionFor, captionMs } from "../../src/web/effects/captions.ts"
import { MOMENT_INFO } from "../../src/web/effects/types.ts"
import { fakeLive, god, leader, quest } from "../fake-live.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"

const replayOnly = process.argv.includes("--replay-only")
const required = replayOnly || process.argv.includes("--require-browser")
if (!findChromium()) {
  console.log("Inbox moments unproven. Chromium unavailable.")
  process.exit(required ? 1 : 0)
}
const root = resolve(import.meta.dir, "../..")
if (process.env.ICHOR_PROOF && !existsSync(root + "/node_modules")) {
  const setup = Bun.spawnSync([process.execPath, "install", "--no-save", "--ignore-scripts"], { cwd: root, stdout: "inherit", stderr: "inherit" })
  if (!setup.success) throw Error("Could not prepare browser proof dependencies")
}

const capture = process.argv.find(a => a.startsWith("--capture="))?.slice(10)
if (capture && !["before", "after"].includes(capture)) throw Error("Use --capture=before or --capture=after")
const shots = resolve(process.env.SHOTS || homedir() + "/ichor/shots", "inbox-moments")
const widths = [360, 390, 1440]
const failures: string[] = []
type Box = { x: number; y: number; width: number; height: number }
type Sample = {
  id: string; paintedAt: number; still: boolean; art?: Box; caption?: Box; words: string
  visibleMs: number; pairedMs: number; changes: number; errors: string[]
}
type Report = { events: Sample[]; announcements: string[]; dispatches: { id: string; at: number }[] }
const baseline = new Map<string, { art: Box; path: string }>()

// Sample the backing bitmap, scaled back to CSS pixels. The old dashed stalled
// perimeter surrounds the veil. Track its path without changing a single draw.
const probe = String.raw`
  localStorage.setItem("effects", JSON.stringify({strength:"strong", offered:true, sound:false}))
  window.received = 0
  window.WebSocket = class extends WebSocket {
    set onmessage(fn) {
      super.onmessage = e => {
        fn.call(this,e)
        if (JSON.parse(e.data).kind === "quest") received++
      }
    }
  }
  const borders = new WeakMap(), paths = new WeakMap()
  const proto = CanvasRenderingContext2D.prototype
  const round = proto.roundRect, stroke = proto.stroke, begin = proto.beginPath
  proto.beginPath = function(...args) { paths.delete(this); return begin.apply(this,args) }
  proto.roundRect = function(x,y,w,h,...rest) {
    const m = this.getTransform()
    paths.set(this,[x*m.a+m.e,y*m.d+m.f,(x+w)*m.a+m.e,(y+h)*m.d+m.f])
    return round.call(this,x,y,w,h,...rest)
  }
  proto.stroke = function(...args) {
    if (paths.has(this) && this.getLineDash().length && this.canvas.parentElement?.dataset.name === "stuck")
      borders.set(this.canvas,paths.get(this))
    return stroke.apply(this,args)
  }
  const seen = new WeakMap(), announced = new WeakMap(), drawn = new WeakSet()
  const clear = proto.clearRect
  proto.clearRect = function(...args) {
    if (!drawn.has(this.canvas) && this.canvas.parentElement?.matches(".effect-scene"))
      drawn.add(this.canvas)
    return clear.apply(this,args)
  }
  let playedCount = 0
  window.resetProbe = () => {
    playedCount = window.__ichorEffects?.status().played.length ?? 0
    window.report = {events:[],announcements:[],dispatches:[]}
    window.originTime = performance.now()
  }
  resetProbe()
  const area = b => b ? b.width*b.height : 0
  const overlaps = (a,b) => a.x < b.x+b.width-1 && b.x < a.x+a.width-1 && a.y < b.y+b.height-1 && b.y < a.y+a.height-1
  window.readyFrame = id => [...document.querySelectorAll(".effect-scene canvas")].some(c => {
    const s = seen.get(c)
    return s?.id === id && s.art && performance.now()-originTime-s.paintedAt >= 360
  })
  function sampleDispatches(now) {
    // Fewer than 30 launches per page, so the stage log cannot wrap.
    const played = window.__ichorEffects?.status().played ?? []
    for (const d of played.slice(playedCount))
      report.dispatches.push({id:d.name+"/"+d.questId,at:Math.round((d.at ?? now)-originTime)})
    playedCount = played.length
  }
  // Use the stage timestamp even if a screenshot delays sampling. Only
  // the archived stage lacks timestamps, and its cadence is not scored.
  let lastFrame = 0
  setInterval(() => {
    const now = performance.now()
    if (now-lastFrame >= 50 && document.querySelector("[data-inbox-moment]")) sample(now)
    else sampleDispatches(now)
  }, 20)
  function sample(now) {
    sampleDispatches(now)
    const vv = visualViewport
    const foreground = document.hasFocus() && !document.hidden
    const bottom = Math.min(vv.offsetTop+vv.height,document.querySelector(".tabbar")?.getBoundingClientRect().top || Infinity)
    const outside = b => b.x < vv.offsetLeft-1 || b.y < vv.offsetTop-1 || b.x+b.width > vv.offsetLeft+vv.width+1 || b.y+b.height > bottom+1
    const captions = []
    for (const el of document.querySelectorAll('.effect-scene [role=status],.effect-live-status')) {
      const text = el.textContent.trim()
      if (text && text !== announced.get(el) && !el.closest('[aria-hidden=true]')) report.announcements.push(text)
      announced.set(el,text)
    }
    for (const c of document.querySelectorAll('.effect-scene canvas')) {
      const box = c.parentElement, style = getComputedStyle(box), r = c.getBoundingClientRect()
      if (!drawn.has(c) || !c.width || !c.height || !r.width || !r.height || +style.opacity === 0) continue
      let s = seen.get(c)
      if (!foreground) {
        if (s) s.lastVisible = s.lastPaired = 0
        continue
      }
      if (!s) {
        s = {id:box.dataset.name+"/"+box.dataset.questId,still:!!box.dataset.still,
          words:"",visibleMs:0,pairedMs:0,changes:0,errors:[]}
        seen.set(c,s)
      }
      const fail = why => { if (!s.errors.includes(why)) s.errors.push(why) }
      if (getComputedStyle(c).pointerEvents !== "none") fail("canvas intercepts taps")
      if (style.backgroundColor !== "rgba(0, 0, 0, 0)" || style.backdropFilter !== "none" ||
          +getComputedStyle(document.querySelector(".ib-page")).opacity < 1) fail("Inbox dimmed")
      const w = c.width, h = c.height, dx = r.width/w, dy = r.height/h
      const data = c.getContext("2d").getImageData(0,0,w,h).data, edge = borders.get(c)
      let left=w, right=-1, top=h, low=-1, dark=0, ink=0, hash=0
      const field = document.activeElement?.matches("input,textarea") && document.activeElement.getBoundingClientRect()
      for (let i=0;i<data.length;i+=4) {
        const alpha = data[i+3]
        if (alpha < 12) continue
        if (Math.max(data[i],data[i+1],data[i+2]) < 60) { dark++; continue }
        if (alpha < 100 || Math.max(data[i],data[i+1],data[i+2]) < 145) continue
        const j=i/4, x=j%w, y=Math.floor(j/w)
        if (edge && (Math.abs(x-edge[0])<4 || Math.abs(x-edge[2])<4 || Math.abs(y-edge[1])<4 || Math.abs(y-edge[3])<4)) continue
        left=Math.min(left,x); right=Math.max(right,x); top=Math.min(top,y); low=Math.max(low,y)
        ink++; hash=(hash*31+j+alpha)|0
        if (field && r.x+(x+.5)*dx > field.left && r.x+(x+.5)*dx < field.right &&
            r.y+(y+.5)*dy > field.top && r.y+(y+.5)*dy < field.bottom) fail("editor painted")
      }
      if (dark*dx*dy > vv.width*vv.height*.24) fail("large dark veil")
      const art = ink >= 8 && {x:r.x+left*dx,y:r.y+top*dy,width:(right-left+1)*dx,height:(low-top+1)*dy}
      if (art) {
        if (s.paintedAt === undefined) {
          s.paintedAt = Math.round(now-originTime)
          report.events.push(s)
        }
        if (outside(art)) fail("art outside viewport")
        if (area(art)>area(s.art)) s.art=art
        if (s.hash !== undefined && s.hash !== hash) s.changes++
        s.hash=hash
      }
      const p = box.querySelector(".effect-words,[role=status],p")
      const b = p?.getBoundingClientRect(), css = p && getComputedStyle(p)
      const visible = b && b.width>4 && b.height>4 && css.visibility==="visible" && +css.opacity*+style.opacity>=.6 && !p.hasAttribute("data-sr-only")
      if (visible) {
        if (outside(b)) fail("caption outside viewport")
        if (parseFloat(css.fontSize)<13 || css.pointerEvents!=="none") fail("small or interactive caption")
        if (field && overlaps(field,b)) fail("editor covered")
        if (captions.some(other=>overlaps(other,b))) fail("overlapping captions")
        captions.push(b)
        s.caption={x:b.x,y:b.y,width:b.width,height:b.height}
        s.words=p.innerText.trim()
        if (s.lastVisible) s.visibleMs+=now-s.lastVisible
        if (art) {
          const gap=Math.max(art.x-b.right,b.left-art.x-art.width,art.y-b.bottom,b.top-art.y-art.height)
          if (gap<=64 && s.lastPaired) s.pairedMs+=now-s.lastPaired
          s.lastPaired=gap<=64 ? now : 0
        } else s.lastPaired=0
      } else s.lastPaired=0
      s.lastVisible=visible ? now : 0
    }
  }
  function frame() {
    lastFrame = performance.now()
    sample(lastFrame)
    requestAnimationFrame(frame)
  }
  requestAnimationFrame(frame)
`

type Kind = "wound" | "back" | "stuck"
const titles = ["Beacon", "Harbour", "Juniper", "Kestrel", "Linden", "Marble", "Orchid", "Pine", "Quartz", "River", "Spruce", "Tide", "Umber", "Violet", "Willow", "Zephyr"]
const title = (n: number) => titles[n-1]! + (n === 10 ? " " + "long unbroken ".repeat(9) + "x".repeat(100) : "")
const states = { wound: /wound|fault|problem|finding|issue/i, back: /back|returned|rework/i, stuck: /stuck|blocked/i }
const explains = { wound: /angel|found|fix|needs|must/i, back: /angel|fix|repair|changes|work again/i, stuck: /timeout|worker|stopped|cannot|needs|help|retry|continue|waiting/i }
const idle = '!document.querySelector(".effect-scene") && !__ichorEffects.status().playing && !__ichorEffects.status().queued'
const finding = { findings: [{ n: 1, weight: "must" as const, rounds: [1], open: true, text: "Restore the missing heading" }] }

async function run(page: Page, width: number, makeLive: typeof fakeLive, label: string, old: boolean, onlyReplay = replayOnly) {
  const mobile = width < 500
  const live = await makeLive({
    project: [god("Lantern")], leader: [leader("Ash", "Lantern")],
    quest: [
      ...titles.map((_,i) => quest(i+1,"Lantern",[2,4,8].includes(i+1) ? "judging" : "working", { title:title(i+1), hero:"Ash", round:2 })),
      ...Array.from({length:8}, (_,i) => quest(51+i,"Lantern","working", {
        title:"Weekly report " + (i+1), questions:[{
          id:"report"+i,n:1,thread:"thread"+i,server:"test",who:"leader",kind:"asked",state:"open",at:Date.now()-60000+i,
          parts:[{text:"Which format?",choices:["Markdown","Text"]},{text:"What should we call the report?",choices:[]}],
        }],
      })),
    ],
  })
  const check = (ok: unknown, message: string) => {
    if (!old && !capture && !ok) failures.push(width + " " + message)
  }
  const motion = (reduce: boolean) => page.cdp("Emulation.setEmulatedMedia", {
    features: [{ name:"prefers-reduced-motion", value:reduce ? "reduce" : "no-preference" }],
  })
  const prefs = (strength: string, anyway=false) => page.eval(`dispatchEvent(new StorageEvent("storage",{
    key:"effects",newValue:JSON.stringify({strength:"${strength}",offered:true,anyway:${anyway}})}))`)
  async function batch(name: string, entries: [Kind,number][], replay=false, interact?: () => Promise<void>) {
    const expected = entries.map(([kind,n]) => kind+"/q"+n)
    const captions = new Map<string,string>()
    const count = await page.eval<number>("resetProbe(); received")
    if (replay) await page.eval('Object.defineProperty(document,"hasFocus",{configurable:true,value:()=>false}); dispatchEvent(new Event("blur"))')
    const ids = new Set(entries.map(([,n])=>n))
    // Two distinct updates to one quest must both play. A single return
    // with findings has one combined caption in the visible-card case below.
    for (const [i,[kind,n]] of entries.entries()) {
      if (i && entries[i-1]![1] === n) await page.waitFor("received >= " + (count+i))
      const patch = kind === "wound" ? finding : kind === "back" ? {state:"working" as const} : {state:"stuck" as const,why:"Worker timeout"}
      const prior = live.get("quest","q"+n) as Quest
      const next = { ...prior, ...patch }
      for (const d of questMoments(prior,next,[next],"Ash")) {
        const state = ("stateLabel" in d && d.stateLabel) || MOMENT_INFO[d.name].label
        captions.set(d.name+"/"+d.questId,state+" "+captionFor(d))
      }
      live.change("quest","q"+n,patch)
    }
    const durations = expected.map(id=>captionMs(captions.get(id)!))
    const budget = durations.reduce((sum,ms)=>sum+ms,0) + 5000
    await page.waitFor("received >= " + (count+entries.length))
    const visibleSources = await page.eval<string[]>(`[...document.querySelectorAll(".ib-item[data-quest]")].filter(el=>{
      const r=el.getBoundingClientRect()
      return r.height && r.bottom>0 && r.top<visualViewport.height
    }).map(el=>el.dataset.quest)`)
    for (const n of ids) assert.ok(!visibleSources.includes("q"+n),name+" source card is visible")
    if (replay) {
      await Bun.sleep(240)
      check(await page.eval("!report.events.length && !document.querySelector('.effect-scene')"), name+" played while blurred")
      await page.eval('originTime=performance.now(); delete document.hasFocus; dispatchEvent(new Event("focus"))')
    }
    const file = `${shots}/${label}-${width}-${name}.png`
    const paths = new Map<string,string>()
    // The archive can omit a foreground entirely. Save the bare Inbox in
    // that case, without claiming it as a matched frame for a missing ID.
    if ((old && !replay) || name==="none") {
      await Bun.sleep(280)
      await page.shot(file)
    }
    let pausedMs = 0
    if (name!=="none") for (const [i,id] of expected.entries()) {
      const ready = `readyFrame("${id}")`
      const [moment,questId] = id.split("/")
      // A slow capture of the previous archived frame may span this scene.
      // Treat a sampled but already unmounted scene as missing, never matched.
      const absent = old && replay
        ? `(report.events.some(e=>e.id==="${id}") && !document.querySelector('.effect-scene[data-name="${moment}"][data-quest-id="${questId}"] canvas'))`
        : old ? idle : "false"
      // The intermediate Inbox implementation put even offscreen events in
      // the visible-card row. Report that render instead of timing out.
      const row = `[data-effect-caption][data-moment="${moment}"][data-quest="${questId}"] canvas`
      const rendered = await page.waitFor(`(${ready} && "ready") || (${absent}) || (document.querySelector('${row}') && "caption row")`,
        {timeout:budget,interval:old && replay ? 15 : 60,label:name+" painted "+id})
      assert.notEqual(rendered,"caption row",`${width} ${name} offscreen ${id} used the visible-card row instead of its own scene`)
      if (rendered !== "ready") continue
      const frame = i ? file.replace(".png","-"+(i+1)+".png") : file
      // The original wound lasts only 950 ms. Bracket the screenshot itself
      // with identity checks, before decoding or writing the PNG to disk.
      const { data } = await page.cdp("Page.captureScreenshot", { format:"png", optimizeForSpeed:true })
      if (await page.eval(ready)) {
        mkdirSync(shots,{recursive:true})
        writeFileSync(frame,Buffer.from(data,"base64"))
        paths.set(id,frame)
      }
      if (interact) await interact()
      if (!old && replay && i===0) {
        // Interrupt only after both following scenes belong to the FIFO.
        await page.waitFor("report.dispatches.length>=3 && report.events[0].visibleMs>=1600")
        const before = await page.eval<number>(`Object.defineProperty(document,"hasFocus",{configurable:true,value:()=>false})
          dispatchEvent(new Event("blur")); performance.now()`)
        await Bun.sleep(durations[0]!)
        check(await page.eval('report.events.length===1 && report.announcements.length===1'),"advanced while blurred")
        pausedMs = await page.eval<number>(`delete document.hasFocus; dispatchEvent(new Event("focus")); performance.now()-${before}`)
        await page.waitFor(ready,{timeout:1000,label:"resume "+id})
      }
    }
    await page.waitFor(idle,{timeout:budget,label:name+" idle"})
    await Bun.sleep(130)
    const {events,announcements,dispatches} = await page.eval<Report>(`({
      events:report.events.map(({hash,lastVisible,lastPaired,...sample})=>sample),
      announcements:report.announcements,dispatches:report.dispatches
    })`)
    const missing = expected.filter(id=>!events.some(e=>e.id===id && e.art))
    console.log(JSON.stringify({width,name,file,events,announcements,dispatches,pausedMs,missing,
      captures:expected.map((id,i)=>({id,path:paths.get(id),captionMs:durations[i]}))}))
    if (name==="none") {
      check(!events.length && announcements.length===1 && /stuck/i.test(announcements[0]!), "None must only announce once")
      return
    }
    check(events.map(e=>e.id).join()===expected.join(), name+" lost, duplicated or reordered "+expected)
    check(dispatches.map(d=>d.id).join()===expected.join(),name+" dispatch order")
    check(announcements.length===entries.length, name+" expected one announcement per event")
    for (const [i,[kind,n]] of entries.entries()) {
      const e = events.find(s=>s.id===expected[i])
      const key = width+"-"+kind
      const path = paths.get(expected[i]!)
      if (old && replay && e?.art && path) baseline.set(key,{art:e.art,path})
      if (!e) continue
      const tag = name+" "+e.id
      check(path,tag+" no matched frame")
      const duration = durations[i]!
      const announcement = announcements[i] ?? ""
      check(announcement.includes(titles[n-1]!) && states[kind].test(announcement),tag+" wrong announcement")
      const previous = events[i-1]
      if (previous) {
        const elapsed = e.paintedAt-previous.paintedAt-(i===1 ? pausedMs : 0)
        check(Math.abs(elapsed-durations[i-1]!)<300,tag+" previous reading interval "+elapsed)
      }
      check(!e.errors.length,tag+" "+e.errors)
      if (replay) {
        const delta = (dispatches[i]?.at ?? NaN)-(dispatches[i-1]?.at ?? 0)
        check(i===0 ? delta<350 : delta>=600 && delta<=850,tag+" replay dispatch "+delta)
      }
      check(e.still===(name==="reduced") && (e.still ? e.changes===0 : e.changes>0),tag+" motion")
      const ref = baseline.get(key)
      if (!old && ref && e.art) {
        const ratio = e.art.width*e.art.height/(ref.art.width*ref.art.height)
        console.log(JSON.stringify({tag,width,ratio,before:ref,after:{path,art:e.art,caption:e.caption}}))
        if (replay || name===kind) check(ratio>=1.25,tag+" less than 25% larger than original replay")
      }
      if (interact) continue
      check(Math.abs(e.visibleMs-duration)<300,tag+" visible "+e.visibleMs+" expected "+duration)
      check(e.art && e.caption && e.visibleMs>=2000 && e.pairedMs>=450,tag+" short or unpaired")
      check(e.words.replace(/\s+/g,"")===captions.get(e.id)?.replace(/\s+/g,""),tag+" shared state or caption differs: "+e.words)
      check(states[kind].test(e.words) && explains[kind].test(e.words) && e.words.includes(titles[n-1]!) &&
        new RegExp("(?:#|Quest\\s*)"+n+"\\b","i").test(e.words),tag+" incomplete caption "+e.words)
      if (!e.art) continue
      check(e.art.width>=120 && e.art.height>=60,tag+" tiny foreground")
      if (required && replay) check(ref,tag+" no original replay measurement")
    }
  }
  try {
    await page.setViewport({width,height:844,scale:1,mobile,touch:mobile})
    await motion(false)
    await page.cdp("Page.addScriptToEvaluateOnNewDocument",{source:probe})
    await page.goto(live.url+"/#inbox")
    await page.waitFor('document.hasFocus() && document.querySelectorAll(".ib-item .gask-part-input").length>=6')
    await page.eval("document.fonts.ready.then(()=>true)")
    if (!onlyReplay) {
      await batch("wound",[["wound",1]])
      await batch("back",[["back",2]])
      await batch("stuck",[["stuck",3]])
      await batch("same",[["back",4],["wound",4]])
      await batch("separate",[["wound",5],["wound",6]])
    }
    await batch("replay",[["wound",7],["back",8],["stuck",9]],true)
    if (onlyReplay || (old && !capture)) return
    await prefs("calm")
    await batch("calm-long",[["wound",10]])
    await prefs("wild")
    await batch("wild",[["wound",11]])
    await prefs("strong")
    await motion(true)
    await batch("reduced",[["wound",12]])
    await prefs("strong",true)
    await batch("override",[["wound",13]])
    await motion(false)
    await prefs("strong")
    await page.eval(`
      window.editor=document.querySelector(".ib-item .gask-part-input")
      window.list=document.querySelector(".ib-page")
      window.choice=editor.closest(".ib-item").querySelector(".gask-choice")
      editor.focus()
    `)
    await page.keys("keep this draft")
    await page.eval("editor.setSelectionRange(5,9); list.scrollTop=24")
    await Bun.sleep(250)
    const stable = "document.activeElement===editor && editor.value==='keep this draft' && editor.selectionStart===5 && editor.selectionEnd===9"
    const scroll = await page.eval<number>("list.scrollTop")
    await batch("typing",[["wound",14]],false,async()=>{
      const preserved = await page.eval(stable+" && list.scrollTop==="+scroll)
      console.log(width,{focusSelectionAndScroll:preserved,scroll})
      check(preserved,"focus, selection or scroll moved")
      await page.eval('Object.defineProperty(visualViewport,"height",{configurable:true,value:540}); visualViewport.dispatchEvent(new Event("resize"))')
      await Bun.sleep(240)
      check(await page.eval(stable),"selection lost on resize")
      await page.shot(`${shots}/${label}-${width}-keyboard.png`)
      console.log(`${shots}/${label}-${width}-keyboard.png`)
      await page.keys("my")
      check(await page.eval("editor.value==='keep my draft'"),"typing lost")
      await page.eval('delete visualViewport.height; visualViewport.dispatchEvent(new Event("resize"))')
    })
    await batch("tap",[["wound",15]],false,async()=>{
      const [x,y] = await page.eval<[number,number]>(`(() => {
        const b=choice.getBoundingClientRect()
        return [b.x+b.width/2,b.y+b.height/2]
      })()`)
      if (mobile) await page.tap([x,y])
      else for (const type of ["mousePressed","mouseReleased"]) await page.cdp("Input.dispatchMouseEvent",{type,x,y,button:"left",clickCount:1})
      if (old || capture) await Bun.sleep(100)
      else await page.waitFor("choice.getAttribute('aria-pressed')==='true' && readyFrame('wound/q15')", {label:width+" Inbox choice during wound"})
      check(await page.eval("choice.getAttribute('aria-pressed')==='true' && editor.value==='keep my draft'"),"tap or draft lost")
      const before = await page.eval<number>("list.scrollTop")
      if (mobile) await page.drag([[180,650],[180,480]],{steps:10})
      else await page.cdp("Input.dispatchMouseEvent",{type:"mouseWheel",x:700,y:560,deltaY:180,deltaX:0})
      if (old || capture) await Bun.sleep(240)
      else await page.waitFor("list.scrollTop > "+before+" && readyFrame('wound/q15')", {label:width+" Inbox scroll during wound"})
      const after = await page.eval<number>("list.scrollTop")
      check(after>before,"scroll blocked")
      console.log(width,await page.eval("({draft:editor.value,pressed:choice.getAttribute('aria-pressed')})"),{before,after})
    })
    await prefs("none")
    await batch("none",[["stuck",16]])
    if (old) return

    // Keep Inbox mounted through revocation so route teardown cannot mask
    // a missing live access check. Both occurrences have been dispatched.
    live.quietly("user","me",{role:"member"})
    live.quietly("project","Lantern",{projectOwner:true})
    for (let n=51;n<=58;n++) live.quietly("quest","q"+n,{may:["say","push"]})
    live.say("project",god("Harbour",{projectOwner:true}))
    for (const n of [20,21,22,23]) live.say("quest",quest(n,"Harbour","working"))
    await page.reload()
    const inbox = 'document.hasFocus() && document.querySelectorAll(".ib-item .gask-part-input").length>=6'
    await page.waitFor(inbox)
    for (const reason of ["navigation","access"]) {
      const n = reason==="navigation" ? 20 : 22
      await page.eval("resetProbe()")
      live.change("quest","q"+n,finding)
      live.change("quest","q"+(n+1),finding)
      await page.waitFor(`readyFrame("wound/q${n}") && report.dispatches.length===2`)
      if (reason==="navigation") {
        await page.eval('location.hash="menu"')
        await page.waitFor('!document.querySelector(".ib-page")')
      } else live.change("project","Harbour",{projectOwner:false})
      await page.waitFor(idle,{timeout:1500,label:reason+" did not clear active Inbox scene"})
      if (reason==="navigation") await page.eval('location.hash="inbox"')
      await page.waitFor(inbox)
      await page.eval('dispatchEvent(new Event("focus"))')
      await Bun.sleep(captionMs(MOMENT_INFO.wound.label+" "+captionFor({name:"wound",questN:n,questTitle:"Quest "+n}))+500)
      const result = await page.eval<Report>("report")
      console.log(JSON.stringify({width,reason,dispatches:result.dispatches,announcements:result.announcements}))
      check(result.events.length===1 && result.announcements.length===1 && await page.eval(idle),reason+" stale Inbox scene")
    }
  } finally { live.close() }
}

async function eachWidth(check: (page: Page, width: number) => Promise<void>, serial = false) {
  // Keep the real reading clocks. Each width has its own Chromium profile,
  // live connection and screenshot names, so their waits can overlap.
  const measure = (width: number) => withPage(async page => {
    await page.cdp("Emulation.setFocusEmulationEnabled", { enabled: true })
    await check(page, width)
  })
  // Avoid competing full-page PNG captures during the archive's 950 ms wound.
  if (serial) {
    for (const width of widths) await measure(width)
    return
  }
  const results = await Promise.allSettled(widths.map(measure))
  for (const result of results) if (result.status === "rejected") throw result.reason
}

async function suite(makeLive: typeof fakeLive, label: string, old: boolean) {
  // fakeLive caches the finished bundle. Prepare it once before the three pages race to build it.
  await (await makeLive({})).close()
  return eachWidth((page, width) => run(page, width, makeLive, label, old), old && !capture)
}

if (required && !capture) {
  const original = "7f37e2c5dc08df270ff6b8ff9b1b449429d3fa5ffc779fa51f8e5727ec7f65e2"
  const dir = mkdtempSync(resolve(tmpdir(),"inbox-original-"))
  try {
    const archive = execFileSync("git",["archive",original,"src","tsconfig.json","package.json","deploy/fake-live.ts"],{cwd:root,maxBuffer:100*1024*1024})
    execFileSync("tar",["-xf","-","-C",dir],{input:archive})
    // Keep the original app and live fixture, but use the same browser-safe ports for both runs.
    symlinkSync(root+"/deploy/side.ts",dir+"/deploy/side.ts","file")
    symlinkSync(root+"/node_modules",dir+"/node_modules","dir")
    const originalPage: typeof import("../fake-live.ts") = await import(dir+"/deploy/fake-live.ts")
    await suite(originalPage.fakeLive,"before",true)
    // If a capture outlived a short archived scene, recapture that
    // width alone. Require a complete triplet from the same fresh replay.
    for (const width of widths) {
      const keys = ["wound","back","stuck"].map(kind => width+"-"+kind)
      for (let attempt=2; attempt<=3 && keys.some(key => !baseline.has(key)); attempt++) {
        console.log("Recapturing original Inbox replay", {width,attempt})
        for (const key of keys) baseline.delete(key)
        await withPage(async page => {
          await page.cdp("Emulation.setFocusEmulationEnabled", { enabled:true })
          await run(page,width,originalPage.fakeLive,"before",true,true)
        })
      }
    }
  } finally { rmSync(dir,{recursive:true,force:true}) }
}
if (!process.argv.includes("--capture-before")) await suite(fakeLive,capture ?? "after",capture==="before")
assert.deepEqual(failures,[],failures.join("\n"))

// Visible card followed by offscreen updates in the same reading queue.
if (!capture && !replayOnly) {
  const shots = process.env.INBOX_SHOTS
  if (shots) mkdirSync(shots, { recursive: true })
  const before = process.argv.includes("--capture-before")
  await eachWidth(async (page, width) => {
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source:
      'localStorage.setItem("effects", JSON.stringify({strength:"strong", offered:true, sound:false}))' })
    const mobile = width < 500
    const live = await fakeLive({
        project: [god("Lantern")], leader: [leader("Ash", "Lantern")],
        quest: [
          ...["Beacon", "Juniper", "Kestrel"].map((title, i) =>
            quest(i + 1, "Lantern", "working", { title, hero: "Ash" })),
          ...Array.from({ length: 8 }, (_, i) => quest(51 + i, "Lantern", i === 0 ? "judging" : "working", {
            title: "Weekly report " + (i + 1), questions: [{
              id: "report" + i, n: 1, thread: "thread" + i, server: "test", who: "leader", kind: "asked", state: "open", at: Date.now()-60000+i,
              parts: [{ text: "Which format?", choices: ["Markdown", "Text"] }, { text: "What should we call the report?", choices: [] }],
            }],
          })),
        ],
    })
    try {
        await page.setViewport({ width, height: 844, mobile, touch: mobile, scale: 1 })
        await page.goto(live.url + "/#inbox")
        await page.waitFor('document.hasFocus() && document.querySelectorAll(".ib-item .gask-part-input").length>=6')
        await page.eval(`window.editor=document.querySelector(".ib-item .gask-part-input"); editor.focus()`)
        await page.keys("keep this draft")
        await page.eval('editor.setSelectionRange(5,9)')
        const layout = '[".ib-page",".mn-phonebar",".ib-item"].map(s=>{const r=document.querySelector(s)?.getBoundingClientRect();return r&&[r.x,r.y,r.width,r.height]})'
        const initial = await page.eval(layout)
        await page.eval('Object.defineProperty(document,"hasFocus",{configurable:true,value:()=>false}); dispatchEvent(new Event("blur"))')
        // Replay both the card being answered and a quest absent from the Inbox.
        assert(await page.eval(`editor.closest(".ib-item").dataset.quest === "q51" && editor.getBoundingClientRect().top < innerHeight`))
        live.change("quest", "q51", finding)
        live.change("quest", "q1", finding)
        await Bun.sleep(350)
        assert(await page.eval('!document.querySelector(".effect-scene, [data-effect-caption]")'))
        await page.eval('delete document.hasFocus; dispatchEvent(new Event("focus"))')
        await Bun.sleep(410)
        if (shots) await page.shot(shots + "/" + width + "-replay.png")
        if (before) {
          console.log(width,"before",await page.eval('[!!document.querySelector(".effect-scene"),document.querySelector("[data-effect-caption]")?.innerText]'))
          return
        }
        assert(await page.eval('!document.querySelector(".effect-scene")'), "a visible Inbox card must not launch a separate animation")
        const verify = async (name: "wound" | "back" | "stuck", title: string, id: number) => {
          await page.waitFor(`document.querySelector('[data-effect-caption][data-moment="${name}"][data-quest="q${id}"] canvas')`, { timeout: 18000 })
          await Bun.sleep(350)
          const details = await page.eval<{ text: string; label: string; size: number[]; count: number; blocked: boolean; dim: boolean; draft: boolean; fits: boolean; moving: boolean }>(`(() => {
            const c=document.querySelector("[data-effect-caption]"), a=c.querySelector("canvas"), r=c.getBoundingClientRect()
            const b=a.getBoundingClientRect()
            const overlap=[...document.querySelectorAll(".ib-page :is(button, input, textarea, select, summary, :focus), .mn-phonebar")].find(el=>{
              const f=el.getBoundingClientRect()
              return f.width && f.height && r.top<f.bottom && r.bottom>f.top && r.left<f.right && r.right>f.left
            })
            return { text:c.innerText,label:c.querySelector("strong")?.innerText,size:[b.width,b.height],count:document.querySelectorAll("[data-effect-caption]").length,
              blocked:getComputedStyle(a).pointerEvents!=="none" || !!overlap,
              bounds:r.toJSON(), overlap:overlap && [overlap.tagName,overlap.className,overlap.getBoundingClientRect().toJSON()],
              dim:!!document.querySelector(".effect-scene") || getComputedStyle(document.querySelector(".ib-page")).opacity!=="1",
              draft:document.activeElement===editor && editor.value==="keep this draft" && editor.selectionStart===5 && editor.selectionEnd===9,
              fits:r.left>=0 && r.top>=0 && r.right<=innerWidth && r.bottom<=visualViewport.height && c.scrollWidth<=c.clientWidth,
              moving:a.getAnimations().length>0 }
          })()`)
          console.log(width, name, JSON.stringify(details))
          assert.equal(details.count, 1)
          assert.equal(details.label, name === "back" ? "Working" : MOMENT_INFO[name].label)
          assert.equal(await page.eval('document.querySelectorAll("[data-effect-caption] strong").length'), 1)
          assert.ok(details.size[0]! >= 120 && details.size[1]! >= 60)
          assert.ok(details.draft && details.fits && !details.dim && !details.blocked,
            width + " " + name + " q" + id + " " + JSON.stringify(details))
          assert.ok(details.text.includes(title) && details.text.includes("#"+id))
          assert.deepEqual(await page.eval(layout), initial)
          if (shots) await page.shot(shots + "/" + width + "-" + name + "-" + id + ".png")
          return details
        }
        const first = await verify("wound","Weekly report 1",51)
        assert.ok(first.moving && /problem|finding/i.test(first.text))
        await verify("wound","Beacon",1)
        live.change("quest","q51",{ state:"working", findings: [...finding.findings, { ...finding.findings[0]!, n: 2 }] })
        live.change("quest","q2",{ state:"stuck",why:"Worker timeout" })
        const second = await verify("back","Weekly report 1",51)
        assert.match(second.text,/problem.*back/s)
        const third = await verify("stuck","Juniper",2)
        assert.match(third.text,/stuck/i)
        await page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] })
        live.change("quest","q3",finding)
        const still = await verify("wound","Kestrel",3)
        assert.ok(!still.moving)
        await page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] })
        await page.keys("my")
        assert(await page.eval('editor.value==="keep my draft"'))
        const point = await page.eval<[number,number]>(`(() => {
          window.choice=editor.closest(".ib-item").querySelector(".gask-choice")
          const r=choice.getBoundingClientRect()
          return [(r.left+r.right)/2,(r.top+r.bottom)/2]
        })()`)
        if (mobile) await page.tap(point)
        else for (const type of ["mousePressed","mouseReleased"]) await page.cdp("Input.dispatchMouseEvent", { type, x: point[0], y: point[1], button: "left", clickCount: 1 })
        await page.waitFor('choice.getAttribute("aria-pressed")==="true"')
        // The choice button took focus. Resume editing and select "my" before leaving.
        await page.eval('editor.focus(); editor.setSelectionRange(5, 7)')
        assert(await page.eval('document.activeElement === editor && editor.selectionStart === 5 && editor.selectionEnd === 7'))
        // Second return on the active answer card: multiple hidden transitions keep
        // one current result and leave draft, focus, selection and open decision intact.
        await page.eval('Object.defineProperty(document,"hasFocus",{configurable:true,value:()=>false}); dispatchEvent(new Event("blur"))')
        const openIdsBefore = ((live.get("quest", "q51") as Quest).questions ?? []).map(q => q.id)
        live.change("quest", "q51", { state: "judging" })
        live.change("quest", "q51", { state: "working" })
        await Bun.sleep(250)
        assert(await page.eval('!document.querySelector(".effect-scene, [data-effect-caption]")'))
        await page.eval('delete document.hasFocus; dispatchEvent(new Event("focus"))')
        await Bun.sleep(410)
        const activeReturnState = await page.eval<{
          draft: string; focused: boolean; start: number | null; end: number | null; captions: number; scene: boolean
        }>(`({
          draft: editor.value,
          focused: document.activeElement === editor,
          start: editor.selectionStart,
          end: editor.selectionEnd,
          captions: document.querySelectorAll("[data-effect-caption]").length,
          scene: !!document.querySelector(".effect-scene"),
        })`)
        console.log(width, "active-answer-return", JSON.stringify({ ...activeReturnState, openIdsBefore }))
        assert.ok(activeReturnState.focused && activeReturnState.draft === "keep my draft" && !activeReturnState.scene)
        assert.deepEqual([activeReturnState.start, activeReturnState.end], [5, 7])
        assert(await page.eval('editor.closest(".ib-item").querySelector(".gask-choice").getAttribute("aria-pressed") === "true"'))
        assert.deepEqual(((live.get("quest", "q51") as Quest).questions ?? []).map(q => q.id), openIdsBefore)
        if (shots) await page.shot(shots + "/" + width + "-active-answer-return.png")
        await page.eval('dispatchEvent(new StorageEvent("storage",{key:"effects",newValue:JSON.stringify({strength:"none",offered:true})}))')
        assert(await page.eval('!document.querySelector("[data-effect-caption]")'))
    } finally { await live.close() }
  })
}
