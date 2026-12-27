/** Real Inbox, live documents only. --capture=before or --capture=after records this
 * checkout without assertions. --require-browser also measures the original checkout
 * in isolation so a fresh proof never depends on files from a previous proof job. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { resolve } from "node:path"
import { fakeLive, god, leader, quest } from "../fake-live.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"

const required = process.argv.includes("--require-browser")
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
  id: string; at: number; still: boolean; art?: Box; caption?: Box; words: string
  visibleMs: number; pairedMs: number; changes: number; errors: string[]
}
type Report = { events: Sample[]; announcements: string[] }
const baseline = new Map<string, Box>()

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
  const seen = new WeakMap(), announced = new WeakMap(), drawn = new WeakMap()
  const clear = proto.clearRect
  proto.clearRect = function(...args) {
    if (!drawn.has(this.canvas) && this.canvas.parentElement?.matches(".effect-scene"))
      drawn.set(this.canvas,performance.now())
    return clear.apply(this,args)
  }
  window.resetProbe = () => {
    window.report = {events:[],announcements:[]}
    window.originTime = performance.now()
  }
  resetProbe()
  const area = b => b ? b.width*b.height : 0
  const overlaps = (a,b) => a.x < b.x+b.width-1 && b.x < a.x+a.width-1 && a.y < b.y+b.height-1 && b.y < a.y+a.height-1
  function sample() {
    const now = performance.now(), vv = visualViewport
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
      if (!s) {
        s = {id:box.dataset.name+"/"+box.dataset.questId,at:Math.round(drawn.get(c)-originTime),still:!!box.dataset.still,
          words:"",visibleMs:0,pairedMs:0,changes:0,errors:[]}
        seen.set(c,s)
        report.events.push(s)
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
        if (s.lastVisible) s.visibleMs+=Math.round(now-s.lastVisible)
        if (art) {
          const gap=Math.max(art.x-b.right,b.left-art.x-art.width,art.y-b.bottom,b.top-art.y-art.height)
          if (gap<=64 && s.lastPaired) s.pairedMs+=Math.round(now-s.lastPaired)
          s.lastPaired=gap<=64 ? now : 0
        } else s.lastPaired=0
      } else s.lastPaired=0
      s.lastVisible=visible ? now : 0
    }
    requestAnimationFrame(sample)
  }
  requestAnimationFrame(sample)
`

type Kind = "wound" | "back" | "stuck"
const titles = ["Beacon", "Harbour", "Juniper", "Kestrel", "Linden", "Marble", "Orchid", "Pine", "Quartz", "River", "Spruce", "Tide", "Umber", "Violet", "Willow", "Zephyr"]
const title = (n: number) => titles[n-1]! + (n === 10 ? " " + "long unbroken ".repeat(9) + "x".repeat(100) : "")
const states = { wound: /wound|fault|problem|finding|issue/i, back: /back|returned|rework/i, stuck: /stuck|blocked/i }
const explains = { wound: /angel|found|fix|needs|must/i, back: /angel|fix|repair|changes|work again/i, stuck: /timeout|worker|stopped|cannot|needs|help|retry|continue|waiting/i }
const idle = '!document.querySelector(".effect-scene") && !__ichorEffects.status().playing && !__ichorEffects.status().queued'
const finding = { findings: [{ n: 1, weight: "must", open: true, text: "Restore the missing heading" }] }

async function run(page: Page, width: number, makeLive: typeof fakeLive, label: string, old: boolean) {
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
    const count = await page.eval<number>("resetProbe(); received")
    if (replay) await page.eval('Object.defineProperty(document,"hasFocus",{configurable:true,value:()=>false}); dispatchEvent(new Event("blur"))')
    const ids = new Set(entries.map(([,n])=>n))
    for (const n of ids) {
      const patch = {}
      for (const [kind,id] of entries) if (id === n) Object.assign(patch,
        kind === "wound" ? finding : kind === "back" ? {state:"working"} : {state:"stuck",why:"Worker timeout"})
      live.change("quest","q"+n,patch)
    }
    await page.waitFor("received >= " + (count+ids.size))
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
    await Bun.sleep(360)
    await page.shot(file)
    if (interact) {
      const active = await page.eval("!!document.querySelector('.effect-scene')")
      check(active, name+" interaction had no active scene")
      if (active) await interact()
    }
    if (replay) {
      for (let i=1;i<entries.length;i++) {
        await page.waitFor(`performance.now()-originTime >= ${360+i*700}`)
        const frame = file.replace(".png","-"+(i+1)+".png")
        await page.shot(frame)
        console.log(frame)
      }
    }
    await page.waitFor(idle,{timeout:22000,label:name+" idle"})
    await Bun.sleep(130)
    const {events,announcements} = await page.eval<Report>(`({
      events:report.events.map(({hash,lastVisible,lastPaired,...sample})=>sample),
      announcements:report.announcements
    })`)
    const missing = expected.filter(id=>!events.some(e=>e.id===id && e.art))
    console.log(JSON.stringify({width,name,file,events,announcements,missing}))
    if (name==="none") {
      check(!events.length && announcements.length===1 && /stuck/i.test(announcements[0]!), "None must only announce once")
      return
    }
    check(events.map(e=>e.id).join()===expected.join(), name+" lost, duplicated or reordered "+expected)
    check(announcements.length===entries.length, name+" expected one announcement per event")
    for (const [i,[kind,n]] of entries.entries()) {
      const e = events.find(s=>s.id===expected[i])
      const key = width+"-"+kind
      if (old && replay && e?.art) baseline.set(key,e.art)
      if (!e) continue
      const tag = name+" "+e.id
      check(!e.errors.length,tag+" "+e.errors)
      if (replay) {
        const delta = e.at-(events[i-1]?.at ?? 0)
        check(i===0 ? e.at<350 : delta>=600 && delta<=850,tag+" replay start "+delta)
      }
      check(e.still===(name==="reduced") && (e.still ? e.changes===0 : e.changes>0),tag+" motion")
      if (interact) continue
      check(e.art && e.caption && e.visibleMs>=2000 && e.pairedMs>=450,tag+" short or unpaired")
      check(states[kind].test(e.words) && explains[kind].test(e.words) && e.words.includes(titles[n-1]!) &&
        new RegExp("(?:#|Quest\\s*)"+n+"\\b","i").test(e.words),tag+" incomplete caption "+e.words)
      if (!e.art) continue
      const ref = baseline.get(key)
      const area = e.art.width*e.art.height
      check(e.art.width>=120 && e.art.height>=60,tag+" tiny foreground")
      if (required && replay) check(ref,tag+" no original replay measurement")
      if (ref && (replay || name===kind)) {
        const ratio = area/(ref.width*ref.height)
        console.log(tag,width,"painted bounds area ratio",ratio)
        check(ratio>=1.25,tag+" less than 25% larger than original replay")
      }
    }
  }
  try {
    await page.setViewport({width,height:844,scale:1,mobile,touch:mobile})
    await motion(false)
    await page.cdp("Page.addScriptToEvaluateOnNewDocument",{source:probe})
    await page.goto(live.url+"/#inbox")
    await page.waitFor('document.hasFocus() && document.querySelectorAll(".ib-item .gask-part-input").length>=6')
    await page.eval("document.fonts.ready.then(()=>true)")
    await batch("wound",[["wound",1]])
    await batch("back",[["back",2]])
    await batch("stuck",[["stuck",3]])
    await batch("same",[["back",4],["wound",4]])
    await batch("separate",[["wound",5],["wound",6]])
    await batch("replay",[["wound",7],["back",8],["stuck",9]],true)
    if (old && !capture) return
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
      await Bun.sleep(100)
      check(await page.eval("choice.getAttribute('aria-pressed')==='true' && editor.value==='keep my draft'"),"tap or draft lost")
      const before = await page.eval<number>("list.scrollTop")
      if (mobile) await page.drag([[180,650],[180,480]],{steps:10})
      else await page.cdp("Input.dispatchMouseEvent",{type:"mouseWheel",x:700,y:560,deltaY:180,deltaX:0})
      await Bun.sleep(240)
      const after = await page.eval<number>("list.scrollTop")
      check(after>before,"scroll blocked")
      console.log(width,await page.eval("({draft:editor.value,pressed:choice.getAttribute('aria-pressed')})"),{before,after})
    })
    await prefs("none")
    await batch("none",[["stuck",16]])
  } finally { live.close() }
}

async function suite(makeLive: typeof fakeLive, label: string, old: boolean) {
  for (const width of widths) await withPage(page=>run(page,width,makeLive,label,old))
}

if (required && !capture) {
  const original = "7f37e2c5dc08df270ff6b8ff9b1b449429d3fa5ffc779fa51f8e5727ec7f65e2"
  const dir = mkdtempSync(resolve(tmpdir(),"inbox-original-"))
  try {
    const archive = execFileSync("git",["archive",original,"src","tsconfig.json","package.json","deploy/fake-live.ts","deploy/side.ts"],{cwd:root,maxBuffer:100*1024*1024})
    execFileSync("tar",["-xf","-","-C",dir],{input:archive})
    symlinkSync(root+"/node_modules",dir+"/node_modules","dir")
    const originalPage: typeof import("../fake-live.ts") = await import(dir+"/deploy/fake-live.ts")
    await suite(originalPage.fakeLive,"before",true)
  } finally { rmSync(dir,{recursive:true,force:true}) }
}
await suite(fakeLive,capture ?? "after",capture==="before")
assert.deepEqual(failures,[])
