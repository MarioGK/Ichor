/** Copy this file alone to the baseline. --capture=before keeps missing motion
 * in the manifest. --capture=after also scores it. Normal runs never pause time. */
import assert from "node:assert/strict"
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fakeLive, god, leader, part, quest } from "../fake-live.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"

const capture = process.argv.find(a => a.startsWith("--capture="))?.slice(10)
if (capture !== undefined && capture !== "before" && capture !== "after") throw Error("Expected before or after")
const chromeBin = findChromium()
if (!chromeBin) throw Error("Navigation motion unproven. Chromium is required.")
const dir = join(process.env.SHOTS || join(homedir(), "ichor/shots"), "navigation-motion", capture ?? "check")
mkdirSync(dir, { recursive: true })
const manifest = join(dir, "frames.jsonl")
writeFileSync(manifest, "")
function record(row: object) {
  const line = JSON.stringify(row)
  appendFileSync(manifest, line + "\n")
  console.log(line)
}

async function bounded<T>(label: string, ms: number, work: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Error(label + " exceeded " + ms + "ms")), ms)
    })])
  } finally { clearTimeout(timer) }
}

const now = Date.now()
const docs = {
  project: [god("lantern"), god("harbor")],
  leader: [leader("Ash", "lantern"), leader("Elm", "harbor")],
  message: Array.from({ length: 48 }, (_, i) => ({
    id: "update" + i, project: "lantern", from: "god", at: now - (50 - i) * 60000,
    text: "Pier inspection " + i + " recorded the water level at the east gate.",
  })).concat({ id: "port", project: "harbor", from: "god", at: now, text: "The ferry timetable is ready." }),
  quest: [
    quest(1, "lantern", "working", { title: "Repair the pier lights", hero: "Ash" }),
    quest(2, "lantern", "asking", { title: "Move the ferry stop", hero: "Ash", plan: { summary: "Mark the new stop on the map.", tests: [], risks: [], assumed: [] } }),
    quest(3, "harbor", "working", { title: "Print the sailing times", hero: "Elm", questions: [{
      id: "paper", n: 1, thread: "press", server: "dock", who: "leader", about: "other", kind: "asked", state: "open", at: now,
      parts: [{ text: "Which paper size?", choices: ["A4", "Letter"] }],
    }] }),
  ],
  task: [part(1, 1, "running", { title: "Replace the bulbs" })],
}

// Retain references even to cancelled animations. Sample the compositor's actual
// styles and layout on creation and on painted frames, independently of CDP speed.
const probe = String.raw`
// Exercise lazy route readiness even if the worker has plenty of idle time.
if (navigator.connection) Object.defineProperty(navigator.connection,"saveData",{value:true})
const nativeFetch = window.fetch
window.fetch = async function(input, opts) {
  const path = new URL(input.url || input, location.href).pathname
  if (!path.startsWith("/changes/q1/")) return nativeFetch.call(this,input,opts)
  const file = {path:"pier.txt",state:"changed",kind:"text",added:1,removed:1}
  return Response.json(path.endsWith("/views") ? {views:[{id:"quest",title:"Pier lights"}],commits:[]}
    : path.endsWith("/file") ? {path:file.path,patch:"@@ -1 +1 @@\n-dark\n-lit\n",whole:true}
    : {view:"quest",title:"Pier lights",mark:"pier",files:[file],total:1,added:1,removed:1})
}
window.q = s => document.querySelector(s)
window.visible = s => !!q(s)?.getClientRects().length
// CDP can acknowledge emulation before the app's change listener cancels motion.
const motionQuery = matchMedia("(prefers-reduced-motion: reduce)")
window.deliveredReduce = motionQuery.matches
motionQuery.addEventListener("change", e => { window.deliveredReduce = e.matches })
window.prefs = (strength,anyway=false,sound=false) => {
  const newValue = JSON.stringify({strength,anyway,sound,offered:true})
  localStorage.setItem("effects",newValue)
  dispatchEvent(new StorageEvent("storage",{key:"effects",newValue}))
}
const box = e => {
  const r = e.getBoundingClientRect()
  return [r.x,r.y,r.width,r.height]
}
const effectStatus = () => window.__ichorEffects?.status()
const describe = e => e && [e.tagName,e.className,e.dataset.nav,e.dataset.tab,e.dataset.group,e.dataset.god].filter(Boolean).join(".")
window.begin = (hold=false,stable="",body="",settings=false) => {
  window.bodySelector=body
  window.runs=[]
  window.interruption=null
  window.hold=hold
  window.audioStart=effectStatus()?.audio.played || 0
  window.eventsStart=effectStatus()?.played.length || 0
  // Desktop Settings and workspace setup replace the rail with their own list.
  // Track the destination sidebar from its first frame and the app throughout.
  window.shellSelector=innerWidth<760?".mn-phonebar":settings?".st-side":".mn-rail"
  window.fixed=[...document.querySelectorAll(".app,"+shellSelector+(stable?","+stable:""))]
    .filter(e=>e.getClientRects().length).map(e=>[e,box(e)])
  window.shake=false
  window.overflow=false
}
begin()
const check = () => {
  overflow ||= document.documentElement.scrollWidth > innerWidth+1
  const shell=q(shellSelector)
  if (!shell?.getClientRects().length) window.shake=true
  else if (!fixed.some(([e])=>e===shell)) fixed.push([shell,box(shell)])
  shake ||= fixed.some(([e,b])=>!e.isConnected || box(e).some((v,i)=>Math.abs(v-b[i])>1))
}
const animate=Element.prototype.animate
Element.prototype.animate=function(...args) {
  const a=animate.apply(this,args)
  if (!/^ichor-view-(content|selection)$/.test(a.id)) return a
  const e=this, frames=[]
  // A moving header can share the right pane and animation ID while the
  // messages below it stay still. Measure the real body inside each target.
  const body=bodySelector && (e.matches(bodySelector)?e:e.querySelector(bodySelector))
  const run={a,e,frames,body,target:describe(e),duration:a.effect.getTiming().duration,
    placeholder:!!e.closest(".gk-later") || !!e.querySelector(".gk-later")}
  runs.push(run)
  if(a.id==="ichor-view-content" && window.onIncoming) {
    window.onIncoming(run)
    window.onIncoming=null
  }
  if(hold) { a.pause(); a.currentTime=0 }
  const sample=()=>{
    const s=getComputedStyle(e), [x,y,w,h]=box(e)
    frames.push({x,bodyX:body?box(body)[0]:null,dx:parseFloat(s.translate)||0,size:s.backgroundSize,image:s.backgroundImage,edge:s.backgroundPosition,
      visible:w>0 && h>0 && x<innerWidth && x+w>0 && y<innerHeight && y+h>0 && s.visibility==="visible" && +s.opacity>0})
    check()
    if(frames.length<120 && (a.playState==="running" || a.pending)) requestAnimationFrame(sample)
  }
  run.sample=sample
  sample()
  return a
}
window.report=(panel,chosen)=>{
  check()
  const content=runs.filter(r=>r.a.id.endsWith("content")), indicators=runs.filter(r=>r.a.id.endsWith("selection"))
  const c=content.at(-1), i=indicators.at(-1), el=c?.body || q(panel), pick=chosen?q(chosen):null
  const first=c?.frames.find(f=>f.visible && f.dx), stripe=i?.frames.find(f=>f.visible && f.image!=="none")
  const end=c && box(c.e)[0]
  const body=c?.body
  const bodyDx=first && body && body.isConnected && body.getClientRects().length ? first.bodyX-box(body)[0] : 0
  const audio=effectStatus()?.audio.played || 0
  const current=pick || i?.e || [...document.querySelectorAll('[aria-current=page]')].find(e=>e.getClientRects().length)
  return {url:location.pathname+location.hash,target:c?.target || describe(el),selection:describe(current) || null,
    selectionLabel:current?.textContent.trim().slice(0,64) || null,
    content:content.length,indicators:indicators.length,duration:c?.duration || 0,
    expectedBody:bodySelector || null,body:describe(body) || null,bodyDx,
    displacement:first?first.x-end:0,translate:first?.dx || 0,edge:stripe?.edge,
    sizes:[...new Set(i?.frames.filter(f=>f.visible && f.image!=="none").map(f=>f.size))],
    frames:c?.frames.map(f=>[f.x,f.dx]) || [],
    interruption:window.interruption,
    cancelled:content.filter(r=>r.a.playState==="idle").length,
    associated:!!c && !c.placeholder && !!el && (c.e===el || el.contains(c.e) || c.e.contains(el))
      && !c.e.matches(".app,.mn-rail,.mn-phonebar,body,html"),
    selected:chosen?!!pick && i?.e===pick:!i || i.e.matches('[aria-current=page],[aria-selected=true],[aria-pressed=true]'),
    settled:runs.every(r=>["finished","idle"].includes(r.a.playState)) &&
      !document.getAnimations().some(a=>a.id.startsWith("ichor-view-")) &&
      (!c || !c.e.isConnected || !(parseFloat(getComputedStyle(c.e).translate)||0)),
    audio:audio-audioStart,events:(effectStatus()?.played.length || 0)-eventsStart,shake,overflow,
    shell:shellSelector,focus:describe(document.activeElement)}
}
`

type Evidence = {
  content: number; indicators: number; duration: number; displacement: number; translate: number
  cancelled: number; edge?: string; sizes: string[]; associated: boolean; selected: boolean; settled: boolean; audio: number; events: number
  shake: boolean; overflow: boolean; bodyDx: number
}
type Options = {
  body?: string; selected?: string; stable?: string; ready?: string; audio?: boolean; focus?: string
  interrupt?: "disable" | "reverse"; quiet?: boolean
}
const js = JSON.stringify
async function exercise(page: Page, width: number, live: Awaited<ReturnType<typeof fakeLive>>) {
  const phone = width < 760
  const wait = (expression: string) => page.waitFor(expression, { timeout: 4500, interval: 35 })
  const evaluate = (expression: string) => page.eval(expression)
  const frames = () => evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))")
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: probe })
  const media = (reduce: boolean) => page.cdp("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: reduce ? "reduce" : "no-preference" }],
  })
  await media(false)
  async function click(selector: string) {
    await wait(`visible(${js(selector)})`)
    await evaluate(`q(${js(selector)}).scrollIntoView({block:"center",inline:"center",behavior:"instant"})`)
    const [x,y] = await page.waitFor<[number,number]>(`(()=>{
      const e=q(${js(selector)}), r=e.getBoundingClientRect()
      const x=r.x+r.width/2, y=r.y+r.height/2
      return e.contains(document.elementFromPoint(x,y)) && [x,y]
    })()`, { timeout: 3000, label: "Tap target "+selector })
    if (phone) return page.tap([x,y])
    for (const type of ["mousePressed","mouseReleased"]) {
      await page.cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 })
    }
  }
  const key = (selector: string, name: string) => async () => {
    await evaluate(`q(${js(selector)}).focus()`)
    await page.press(name)
  }
  const shot = (name: string) => page.shot(join(dir, width + "-" + name + ".png"))
  async function step(action: string, trigger: string | (() => Promise<unknown>), panel: string,
    direction: -1 | 0 | 1, opts: Options = {}) {
    return bounded(width + " " + action, 12000, (async () => {
      const picture = capture && !opts.interrupt && !opts.quiet
      const settings = width>=1000 && panel.startsWith(".st-")
      await evaluate(`begin(${!!picture},${js(opts.stable || "")},${js(opts.body || "")},${settings})`)
      if (picture) await shot(action+"-start")
      if (typeof trigger === "string") await click(trigger)
      else await trigger()
      await wait(`visible(${js(panel)}) && !q(".app[data-pending]") && (${opts.ready || "true"})` +
        (opts.selected ? ` && visible(${js(opts.selected)})` : ""))
      await frames()
      if (picture) {
        await shot(action+"-moving")
        await evaluate('hold=false; runs.forEach(r=>{if(r.a.playState==="paused"){r.a.play();r.sample()}})')
      }
      await wait('runs.every(r=>["finished","idle"].includes(r.a.playState))')
      await frames()
      if (picture) await shot(action+"-settled")
      const row = await page.eval<Evidence>(`report(${js(panel)},${js(opts.selected || "")})`)
      record({width,action,direction,...row})
      const label = width+" "+action
      assert.ok(row.settled && !row.shake && !row.overflow, label+" unstable or stale")
      assert.equal(row.events,0,label+" replayed a quest event")
      assert.equal(row.audio,opts.audio ? 1 : 0,label+" audio")
      if (opts.focus) assert.ok(await evaluate(`document.activeElement.matches(${js(opts.focus)})`),label+" focus")
      if (capture === "before") return row
      if (!direction) {
        assert.equal(row.content+row.indicators,0,label+" unexpected playback")
        return row
      }
      assert.equal(row.content,opts.interrupt==="reverse"?2:1,label+" missing or duplicate incoming motion")
      assert.ok(row.indicators<=row.content && row.associated,label+" wrong target")
      if (opts.interrupt==="disable") {
        assert.ok(await evaluate('runs.every(r=>r.a.playState==="idle")'),label+" did not cancel")
        return row
      }
      if (opts.interrupt==="reverse") assert.equal(row.cancelled,1,label+" stale first transition")
      assert.ok(row.translate*direction>=1 && row.displacement*direction>=1,label+" missing visible directional movement")
      if (opts.body) assert.ok(row.bodyDx*direction>=1,label+" missing movement of "+opts.body)
      assert.ok(row.duration>0 && row.duration<=500,label+" duration")
      assert.ok(row.selected,label+" wrong indicator")
      if (opts.selected || row.indicators) {
        assert.ok(row.sizes.length>=2,label+" missing visible edge sweep")
        assert.equal(row.edge,direction>0?"0% 100%":"100% 100%",label+" sweep direction")
      }
      return row
    })())
  }

  await page.goto(live.url+"/#w/lantern/"+(phone?"chat":"board"))
  await wait('visible(".chatpane textarea") && q("[data-msg=update47]") && !!window.__ichorEffects')
  await frames()
  await evaluate('window.editor=q(".chatpane textarea"); editor.focus()')
  await page.cdp("Input.insertText", { text: "Keep the pier lights on" })
  await evaluate('editor.setSelectionRange(5,8);editor.blur()')
  await wait('visible(".gb-panel") || visible(".mn-ptab")')
  await frames()
  const board = ".gb-panel"
  const messages = ".chatpane .gchat-stream"
  const boardBody = phone ? ".gb-deck" : ".gb-deck, .chatpane .gchat-stream"
  const split = phone ? "" : ".chatpane,.chatpane .chat"
  const boardNav = '.mn-phonebar [data-nav="w/lantern/board"]'
  const chatNav = '.mn-phonebar [data-nav="w/lantern/chat"]'
  if (phone) {
    await step("open-board",boardNav,board,1,{selected:boardNav+"[aria-current=page]"})
    await step("return-chat",chatNav,messages,-1,{body:messages,selected:chatNav+"[aria-current=page]"})
    await step("reopen-board",boardNav,board,1,{selected:boardNav+"[aria-current=page]"})
  } else {
    await wait('visible(".gb-search") && q(".chatpane .chat").scrollHeight>q(".chatpane .chat").clientHeight')
    await evaluate('window.stream=q(".chatpane .chat"); stream.scrollTop=100')
    // Scrolling the pending card into view removes the offscreen shortcut.
    // Measure board motion only after the chat observer has seen that scroll.
    await wait(`!visible(".gchat-needs-bar") && (() => {
      const card = q(".chatpane [data-quest=q2]")?.getBoundingClientRect()
      const pane = stream.getBoundingClientRect()
      return card && card.top < pane.bottom && card.bottom > pane.top
    })()`)
    await frames()
    await evaluate('window.savedScroll=stream.scrollTop')
  }
  const filter = (id: string) => ".gb-ftab[data-group="+id+"]"
  const pressed = (id: string) => filter(id)+"[aria-pressed=true]"
  const deck = ".gb-deck"
  const strong = await step("default-strong",filter("run"),deck,1,{selected:pressed("run"),stable:split})
  await step("empty-filter",filter("done"),".gb-root .gk-empty",1,{selected:pressed("done"),stable:split})
  await step("all",filter("all"),deck,-1,{selected:pressed("all"),stable:split})
  await step("repeat-all",filter("all"),deck,0,{stable:split,quiet:true})
  await step("keyboard-running",()=>page.press("3"),deck,1,{selected:pressed("run"),stable:split,quiet:true})
  await step("keyboard-all",()=>page.press("1"),deck,-1,{selected:pressed("all"),stable:split,quiet:true})
  await step("typing",async ()=>{
    await evaluate('q(".gb-search").focus()')
    await page.cdp("Input.insertText",{text:"pier"})
    await wait('q(".gb-search").value==="pier" && !q(".gb-row[data-quest=q2]")')
    await evaluate('q(".gb-search").select()')
    await page.press("Backspace")
    await wait('q(".gb-search").value===""')
    await evaluate('q(".gb-search").blur()')
  },deck,0,{quiet:true})
  await step("live-refresh",async ()=>{
    const title = "Repair the pier lights at gate "+width
    live.change("quest","q1",{title})
    await wait(`q('.gb-row[data-quest=q1]').textContent.includes(${js(title)})`)
  },deck,0,{stable:split,quiet:true})
  const draft = await page.eval<{same:boolean;value:string;start:number;end:number;scroll:boolean}>(`({
    same:editor===q(".chatpane textarea"),value:editor.value,start:editor.selectionStart,end:editor.selectionEnd,
    scroll:innerWidth<760 || (savedScroll>0 && Math.abs(stream.scrollTop-savedScroll)<2)
  })`)
  record({width,action:"retained-chat",...draft})
  assert.deepEqual(draft,{same:true,value:"Keep the pier lights on",start:5,end:8,scroll:true})

  // Exercise the real cross-tab storage listener, including a change between
  // commit and the next paint. Keep the old checkout's interactions identical.
  for (const [mode,reduce,override,moves] of [
    ["none",false,false,false],["calm",false,false,true],["wild",false,false,true],
    ["strong",true,false,false],["strong",true,true,true],
  ] as const) {
    await media(reduce)
    await wait(`window.deliveredReduce === ${reduce}`)
    await evaluate(`prefs("${mode}",${override})`)
    const name = override ? "override" : reduce ? "reduced" : mode
    const row = await step(name,filter("run"),deck,moves?1:0,{selected:pressed("run")})
    if (capture!=="before" && moves) {
      if (mode==="calm") assert.ok(row.translate<strong.translate)
      if (mode==="wild") assert.ok(row.translate>strong.translate)
      if (override) assert.equal(row.translate,strong.translate)
    }
    await step(name+"-back",filter("all"),deck,moves?-1:0,{selected:pressed("all"),quiet:true})
  }
  await media(false)
  await wait("window.deliveredReduce === false")
  await evaluate('prefs("strong")')
  // An aria change alone does not prove the animation has started. Interrupt
  // the first content animation as soon as the browser resolves its ready task.
  // The baseline has no such animation, so capture its committed DOM instead.
  function interruptAtStart(start: string, committed: string, follow: string) {
    return () => evaluate(`new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error("No interruptible transition")),3000)
      function proceed(run) {
        clearTimeout(timer)
        if (!(${committed})) return reject(Error("Destination not committed"))
        if (run) {
          const state=run.a.playState, dx=parseFloat(getComputedStyle(run.e).translate)
          window.interruption={state,dx,target:run.target}
          if(state!=="running" || !dx) return reject(Error("No visible motion at interruption: "+JSON.stringify(window.interruption)))
        }
        ${follow}
        resolve(true)
      }
      if (${capture==="before"}) {
        const observer=new MutationObserver(()=>{
          if (${committed}) { observer.disconnect(); proceed() }
        })
        observer.observe(document.body,{attributes:true,childList:true,subtree:true})
      } else window.onIncoming=run=>run.a.ready.then(()=>proceed(run)).catch(reject)
      ${start}
    })`)
  }
  for (const interrupt of ["reverse","disable"] as const) {
    await step("rapid-"+interrupt,interruptAtStart(
      `q("${filter("run")}").click()`, `q("${pressed("run")}")`,
      interrupt==="reverse"?'q(".gb-ftab[data-group=all]").click()':'prefs("none")',
    ),deck,interrupt==="reverse"?-1:1,{interrupt,selected:pressed(interrupt==="reverse"?"all":"run")})
  }
  await evaluate('prefs("strong",false,true)')
  await step("one-sound",filter("all"),deck,-1,{selected:pressed("all"),audio:true,
    ready:"window.__ichorEffects.status().audio.played>audioStart"})
  await evaluate('prefs("strong")')
  const sections = ".gb-topbar-tabs [role=tab]"
  const active = '[aria-selected=true]'
  await step("to-do",sections+":nth-child(2)",".todo-root",1,{selected:sections+":nth-child(2)"+active,stable:split})
  await step("board-home",key(sections+active,"Home"),deck,-1,{selected:sections+":first-child"+active,stable:split})

  if (phone) {
    await menu("gods-from-board")
    await step("gods-back",()=>evaluate("history.back()"),board,-1,{body:".gb-deck"})
  }
  const card = ".gb-row[data-quest=q1]"
  if (await evaluate(`!!q("${card} button[aria-expanded=false].gb-row-main")`)) await click(card+" .gb-row-main")
  const detail = ".gq-page[data-quest=q1]"
  const open = card+' .gb-open-link[aria-label="Open the quest #1"]'
  await step("enter-quest",open,detail,1)
  const address = await page.eval<string>("location.href")
  assert.equal(new URL(address).pathname,"/lantern/1")
  const backPanel = phone ? board : ".gb-panel, .chatpane .gchat-stream"
  await step("browser-back",()=>evaluate("history.back()"),backPanel,-1,{body:boardBody,ready:'visible(".gb-deck")'})
  await step("browser-forward",()=>evaluate("history.forward()"),detail,1)
  assert.equal(await evaluate("location.href"),address)
  await step("rapid-history",interruptAtStart(
    "history.back()", 'visible(".gb-deck") && !q(".app[data-pending]")', "history.forward()",
  ),detail,1,{interrupt:"reverse"})
  assert.equal(await evaluate("location.href"),address)
  await step("sibling-quest",()=>evaluate('location.hash="w/lantern/quest/q2"'),".gq-page[data-quest=q2]",1)
  await step("sibling-back",()=>evaluate("history.back()"),detail,-1)
  assert.equal(await evaluate("location.href"),address)
  const tab = (id: string) => ".qp-tabs [data-tab="+id+"]"
  await step("agents",key(tab("quest"),"ArrowRight"),".qp-agents-tab",1,{selected:tab("agents")+active})
  await step("proof",tab("proof"),".qp-proof-tab",1,{selected:tab("proof")+active})
  await step("repeat-proof",tab("proof"),".qp-proof-tab",0,{quiet:true})
  await step("changes",key(tab("proof"),"ArrowLeft"),".qp-changes-tab",-1,{selected:tab("changes")+active})
  await wait('visible(".chg-body") && visible(".chg-seg")')
  await frames()
  const unified = ".chg-seg button:first-child", side = ".chg-seg button:last-child"
  if (phone) {
    assert.ok(await evaluate(`q("${side}").disabled && q("${unified}").matches("[aria-pressed=true]")`))
    record({width,action:"diff-layout",unified:true,splitDisabled:true})
  } else {
    await step("unified",unified,".chg-body",-1,{selected:unified+"[aria-pressed=true]"})
    await step("split",side,".chg-body",1,{selected:side+"[aria-pressed=true]"})
  }
  await step("quest-home",key(tab("changes"),"Home"),".gq-hud",-1,{selected:tab("quest")+active})
  await step("leave-quest",".gq-head-bar button",backPanel,-1,{body:boardBody,ready:'visible(".gb-deck")'})
  const inbox = (phone?".mn-phonebar":".mn-rail")+" [data-nav=inbox]"
  await step("inbox",inbox,".ib-body",-1,{selected:inbox+"[aria-current=page]",ready:'visible(".ib-filters")'})
  await step("inbox-back",()=>evaluate("history.back()"),backPanel,-1,
    {body:boardBody,ready:'visible(".gb-deck")'})
  await step("inbox-forward",()=>evaluate("history.forward()"),".ib-body",1,
    {body:".ib-list",selected:inbox+"[aria-current=page]",ready:'visible(".ib-filters")'})
  const ib = ".ib-filters [role=tab]"
  await step("decisions",key(ib+active,"End"),'.ib-list[aria-label="Decisions"]',1,
    {selected:ib+":last-child"+active,focus:ib+active})
  await step("questions",key(ib+active,"ArrowLeft"),'.ib-list[aria-label="Questions"]',-1,
    {selected:ib+":nth-child(2)"+active,focus:ib+active})
  await step("repeat-questions",ib+active,".ib-list",0,{quiet:true})
  await step("null-selection",()=>evaluate(`(()=>{
    const picker=q(".ib-project")
    picker.value="harbor"
    picker.dispatchEvent(new Event("change",{bubbles:true}))
  })()`),".ib-item[data-entry=paper]",0,{ready:'!q(".ib-filters")',quiet:true})
  await step("inbox-entry",()=>evaluate('location.hash="inbox/paper"'),".ib-body",1,
    {ready:'visible(".ib-item[data-focused]")'})
  await evaluate("document.activeElement.blur()")

  async function menu(action: string) {
    if (!phone) return
    await step(action,".mn-phonebar [data-nav=menu]",".mn-list",-1,
      {body:".mn-list",selected:".mn-phonebar [data-nav=menu][aria-current=page]"})
  }
  await menu("gods-from-inbox")
  await step("settings",".mn-rail [data-nav=settings]",phone?".st-side":".st-main",phone?1:-1)
  await step("notifications",'.st-tab[href$="/notifications"]',".st-main[data-tab=notifications]",1)
  if (phone) await step("settings-list",".st-back",".st-side",-1)
  // A link inside closed details can have layout rects without being tappable.
  const more = ".st-group[data-open] details.st-more"
  const look = more + '[open] .st-tab[href$="/look"]'
  if (!(await evaluate(`q("${more}").open`))) await click(more+" > summary")
  await wait(`q("${more}").open && visible(${js(look)})`)
  await evaluate(`q(${js(look)}).scrollIntoView({block:"center",behavior:"instant"})`)
  await frames()
  await step("look-and-sound",look,".st-main[data-tab=look]",1)
  const effects = '.st-main a[href$="/effects"]'
  await step("effects",width !== 360 ? effects : async () => {
    // Hold the lazy chunk beyond the ordinary target lookup window. Only
    // the real page may animate, and only when it finally replaces Opening.
    await page.cdp("Fetch.enable",{patterns:[{resourceType:"Script"}]})
    try {
      await click(effects)
      await wait('!!q(".gk-later[role=status]")')
      await Bun.sleep(1400)
      assert.ok(await evaluate('!!q(".gk-later[role=status]") && !runs.length'),"motion during lazy load")
    } finally { await page.cdp("Fetch.disable") }
  },".fx-page",1,{body:".fx-page"})
  await step("effects-back",()=>evaluate("history.back()"),".st-main[data-tab=look]",-1)
  if (phone) await step("look-list",".st-back",".st-side",-1)
  const workspace = '.st-whose[href*="lantern"]'
  await step("workspace-setup",workspace,phone?".st-side":".st-main[data-tab=general]",1,
    {ready:'location.pathname.startsWith("/lantern/settings")'})
  await step("workspace-models",'.st-tab[href$="/models"]',".st-main[data-tab=models]",1)
  if (phone) await menu("gods-from-setup")
  else await step("setup-back",".st-back",messages,-1,{body:messages,ready:'visible(".mn-world-btn")'})
  await step("directory",".mn-world-btn",".wd-page",phone?1:-1,{body:".wd-gods"})
  await step("choose-god",".wd-god-row[data-god=harbor]",messages,1,{body:messages,ready:'visible("[data-msg=port]")'})
  await menu("gods-from-chat")
  const godButton = ".mn-row[data-god=lantern]"
  await step("switch-god",phone?godButton:async ()=>{
    const digit = await page.eval<string>(`q("${godButton}").getAttribute("aria-keyshortcuts").split("+")[1]`)
    for (const type of ["rawKeyDown","keyUp"]) await page.cdp("Input.dispatchKeyEvent", {
      type, key:digit, code:"Digit"+digit, windowsVirtualKeyCode:digit.charCodeAt(0), modifiers:1,
    })
  },messages,1,{body:messages,ready:'visible("[data-msg=update47]")',selected:phone?chatNav+"[aria-current=page]":godButton+"[aria-current=page]"})
  await step("chat-inbox",inbox,".ib-body",1,{body:".ib-list",selected:inbox+"[aria-current=page]"})
  await step("inbox-back-chat",()=>evaluate("history.back()"),messages,-1,{body:messages})
  await page.goto(address)
  await wait(`visible("${detail} .gq-hud")`)
  await page.reload()
  await wait(`visible("${detail} .gq-hud") && !q(".app[data-pending]")`)
  await frames()
  assert.equal(await evaluate("location.href"),address)
  const reload = await page.eval<Evidence>(`report("${detail}","")`)
  record({width,action:"deep-link-reload",direction:0,...reload})
  assert.equal(reload.content+reload.indicators,0,"initial route replayed")
}

const fixture = fakeLive(docs)
const live = await bounded("production fixture",30000,fixture).catch(error => {
  void fixture.then(server => server.close(), () => {})
  throw error
})
try {
  const stop = Date.now()+190000
  for (const width of [360,390,1440]) {
    assert.ok(Date.now()<stop,"Navigation suite deadline exceeded")
    const phone = width<760
    await withPage({chromeBin,viewport:{width,height:phone?844:960,mobile:phone,touch:phone,scale:1}}, async page => {
      await bounded(width+"px",Math.min(75000,Math.max(1,stop-Date.now())),exercise(page,width,live))
    })
  }
} finally { live.close() }
console.log("Navigation evidence",manifest)
