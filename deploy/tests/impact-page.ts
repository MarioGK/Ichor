/** Browser proof for the real live feed. Copy just this file to the old
 * checkout for --capture=before. No imports from the new renderer. */
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { fakeLive, god, leader, part, quest } from "../fake-live.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"
import { taskMoments } from "../../src/web/effects/happened.ts"
import type { Quest, Task } from "../../src/types.ts"

const startedAt = Date.now()
const capture = process.argv.find(x => x.startsWith("--capture="))?.slice(10)
if (capture && !["before", "after"].includes(capture)) throw Error("Expected --capture=before or --capture=after")
const before = capture === "before"
const dir = resolve(process.env.SHOTS || homedir() + "/ichor/shots", "impact", capture || "check")
const failures: string[] = []
const manifest: object[] = []
function check(value: unknown, reason: string) {
  if (!before && !value) failures.push(reason)
}
const task = (n: number, state: string) => part(42, n, state) as unknown as Task
const unknown = taskMoments(task(7, "running"), task(7, "done"), undefined, [])[0]!
check(unknown.taskN === 7 && !JSON.stringify(unknown).includes('"total"') && !JSON.stringify(unknown).includes('Pct"'), "invented missing task facts")
const [completed] = taskMoments(task(2, "running"), task(2, "done"), quest(42,"Lantern","working") as unknown as Quest,
  [task(1, "done"), task(2, "done"), task(3, "waiting")])
const facts = (completed as { impact?: { done?:number; total?:number; fromPct?:number; toPct?:number } } | undefined)?.impact
// The old checkout has no impact clock to wait for. Fail on the missing
// event facts there, while still allowing an explicit baseline recording.
if (!before) assert.ok(facts?.done===2 && facts.total===3 && facts.fromPct===42 && facts.toPct===56,
  "Expected task 2 of 3 to advance the visible segment from 42% to 56%")
const chromeBin = findChromium() ?? Bun.which("google-chrome") ?? Bun.which("chromium")
assert.ok(chromeBin, "Impact verification requires Chrome or Chromium")
mkdirSync(dir, { recursive: true })

const durations = [1750,2050,2400,1900,2300,2150,1580,2410,1900]
const contacts = [.54,.65,.74,.43,.147,.52,.65,.63,.6]
const source = String.raw`
  localStorage.setItem("effects",JSON.stringify({strength:"strong",sound:false,offered:true}))
  window.starts=[]; window.notices=[]; window.received=0; window.peak=0
  window.WebSocket=class extends WebSocket {
    set onmessage(fn){super.onmessage=e=>{
      fn.call(this,e)
      if(["quest","task"].includes(JSON.parse(e.data).kind)) received++
    }}
  }
  window.statusNow=()=>window.__ichorEffects.status()
  window.pictures=()=>document.querySelectorAll(".effect-scene,.impact-overlay:not(.effect-scene *),.quest-reaction-overlay")
  window.idle=()=>!pictures().length&&!statusNow().playing&&!statusNow().queued&&!statusNow().audio.active
  window.setting=(strength,sound=false,anyway=false,volume=55)=>{
    const newValue=JSON.stringify({strength,sound,anyway,volume,offered:true})
    localStorage.setItem("effects",newValue)
    dispatchEvent(new StorageEvent("storage",{key:"effects",newValue}))
  }
  window.hide=value=>{
    Object.defineProperty(document,"hidden",{configurable:true,value})
    document.dispatchEvent(new Event("visibilitychange"))
  }
  window.rect=e=>e?.getBoundingClientRect().toJSON()
  window.targets=()=>[...document.querySelectorAll('[data-quest="q42"]:is(.gb-row,.gb-win-item,.gq-page,.gchat-qrow,.gchat-qcard)')]
    .filter(e=>e.getBoundingClientRect().width).map(e=>({
      card:e.className,state:e.dataset.state,box:rect(e),
      parts:[...e.querySelectorAll(".face,.gb-art-svg,.gb-being-badge,.gb-row-percent,.gk-meter-seg,[data-main-button],[data-move=push],.gq-journey,.gq-summary,.jf-victory-hero,.jf-try-link,.gchat-thin-bar,.gchat-qrow-end")]
        .map(n=>({part:n.getAttribute("class"),box:rect(n),value:n.getAttribute("aria-valuenow")||n.dataset.s}))
    }))
  window.progress=()=>Number(document.querySelector("[data-impact]")?.dataset.progress||0)
  // Hold only the painter that advances the real scene, after it has
  // composited and masked a requested frame. Slow screenshot encoding must
  // not consume the next phase. Interruptions run on untouched browser time.
  window.captureAt=threshold=>{
    const raf=window.requestAnimationFrame.bind(window)
    let painter
    window.requestAnimationFrame=callback=>raf(function step(now){
      const previous=progress()
      if(callback===painter && previous>=threshold) return raf(step)
      callback(now)
      if(!painter && progress()>previous) painter=callback
    })
    window.advanceTo=next=>{
      threshold=next
      if(next>1) window.requestAnimationFrame=raf
    }
  }
  // Locate the real painter's labels, then sample the final bitmap after all
  // clipping and erasure. A fillText call alone cannot prove visible artwork.
  const paintText=CanvasRenderingContext2D.prototype.fillText
  CanvasRenderingContext2D.prototype.fillText=function(text,...args){
    if(this.canvas.matches(".impact-overlay")){
      this.canvas.label={text,font:this.font,m:this.getTransform(),at:progress(),width:args[2]||this.measureText(text).width}
    }
    return paintText.call(this,text,...args)
  }
  window.artwork=(c,data)=>{
    const label=c.label
    if(!label||label.at!==progress())return
    const {text,m,width}=label
    const count=(left,right,top,bottom)=>{
      let n=0
      for(let y=Math.max(0,Math.floor(m.f+top*m.d));y<Math.min(c.height,m.f+bottom*m.d);y++){
        for(let x=Math.max(0,Math.floor(m.e+left*m.a));x<Math.min(c.width,m.e+right*m.a);x++){
          const i=4*(y*c.width+x)
          if(data[i+3]>65&&Math.max(data[i],data[i+1],data[i+2])>145)n++
        }
      }
      return n
    }
    const edge=text==="LIVE"?54:width/2+10
    const side=sign=>text==="LIVE"
      ?count(sign<0?-88:54,sign<0?-54:88,-32,6)
      :count(sign<0?-edge-18:edge,sign<0?-edge:edge+18,-9,9)
    const bounds=rect(c)
    let crest
    if(text==="LIVE"){
      // Rasterize the expected glyphs at the same subpixel origin. Check each
      // quarter separately so a surviving border or a missing letter fails.
      const ref=document.createElement("canvas")
      ref.width=Math.ceil(50*m.a); ref.height=Math.ceil(24*m.d)
      const ctx=ref.getContext("2d")
      const x0=Math.floor(m.e-24*m.a),y0=Math.floor(m.f-11*m.d)
      ctx.setTransform(m.a,0,0,m.d,m.e-x0,m.f-y0)
      ctx.font=label.font; ctx.textAlign="center"; ctx.textBaseline="middle"
      paintText.call(ctx,"LIVE",0,-1,width)
      const glyphs=ctx.getImageData(0,0,ref.width,ref.height).data
      const coverage=Array.from({length:4},()=>({expected:0,visible:0}))
      for(let i=3;i<glyphs.length;i+=4){
        if(glyphs[i]<185)continue
        const j=i>>2,x=x0+j%ref.width,y=y0+Math.floor(j/ref.width)
        const part=coverage[Math.max(0,Math.min(3,Math.floor(2+(x+.5-m.e)/(m.a*width/4))))]
        part.expected++
        const k=4*(y*c.width+x)
        if(data[k+3]>65&&data[k+1]>145)part.visible++
      }
      const wing=(l,r)=>[count(l,r,-30,-12),count(l,r,-12,4)]
      crest={coverage,left:wing(-88,-54),right:wing(54,88)}
    }
    return {text,crest,letters:count(-width/2,width/2,-6,6),left:side(-1),right:side(1),
      x:bounds.left+m.e*bounds.width/c.width,y:bounds.top+m.f*bounds.height/c.height}
  }
  window.historyLayout=(compare=false)=>{
    const tile=document.querySelector(".gb-win-item[data-quest=q42]")
    const col=tile?.closest(".gb-col-side"), toggle=col?.querySelector(".gb-done-toggle")
    if(!toggle)return
    // Layout offsets ignore the independent just-live CSS scale animation.
    const offset=(e,key)=>e ? e[key]+offset(e.offsetParent,key) : 0
    const read=root=>[...root.querySelectorAll(".gb-win-item,.gb-done-toggle")].map(e=>{
      const relative=["offsetLeft","offsetTop"].map(key=>offset(e,key)-offset(root,key))
      return {id:e.dataset.quest||"older",box:rect(e),relative:[...relative,e.offsetWidth,e.offsetHeight]}
    })
    const items=read(col),button=rect(toggle),pane=rect(tile.closest(".gb-panel"))
    const visible=toggle.textContent.includes("Older done") && toggle.querySelector(".done-count")?.textContent==="1"
      && button.height>=44 && button.bottom<=Math.min(innerHeight,pane.bottom)+1
      && button.top>=Math.max(pane.top,...items.slice(0,-1).map(i=>i.box.bottom))-1
      && toggle.contains(document.elementFromPoint(button.left+button.width/2,button.top+button.height/2))
    // Compare against the same final grid without any temporary inline styles.
    let restored
    if(compare){
      const clean=col.cloneNode(true)
      for(const e of [clean,...clean.querySelectorAll(".gb-section,.gb-wins-row,.gb-win-item,.gb-done-toggle")])e.removeAttribute("style")
      clean.style.cssText="position:absolute;visibility:hidden;pointer-events:none;width:"+rect(col).width+"px"
      col.after(clean)
      try {
        restored=read(clean).every((item,i)=>item.relative.every((v,j)=>Math.abs(v-items[i].relative[j])<=1))
      } finally { clean.remove() }
    }
    return {items,visible,restored}
  }
  window.frame=(c=document.querySelector(".impact-overlay,#effect canvas"))=>{
    const r=rect(c)
    const blocked=[...document.querySelectorAll(".write,textarea,.mn-phonebar,.tabbar,.gchat-msg,nav")].map(rect)
    let ink=0,unsafe=0,art,traceOverCopy=0
    const copy=rect(document.querySelector(".gchat-qcard .gl-rows"))
    if(c?.width && c.height){
      const data=c.getContext("2d").getImageData(0,0,c.width,c.height).data
      art=artwork(c,data)
      for(let i=3;i<data.length;i+=4){
        if(data[i]<12)continue
        ink++
        const j=i>>2,x=r.x+(j%c.width+.5)*r.width/c.width,y=r.y+(Math.floor(j/c.width)+.5)*r.height/c.height
        if(copy&&x>copy.left&&x<copy.left+25&&y>copy.top&&y<copy.bottom-8)traceOverCopy++
        if(x<0||x>innerWidth||y<0||y>innerHeight||blocked.some(b=>x>b.left&&x<b.right&&y>b.top&&y<b.bottom))unsafe++
      }
    }
    return {history:historyLayout(),targets:targets(),clip:r,ink,unsafe,art,traceOverCopy,progress:progress(),pointer:c&&getComputedStyle(c).pointerEvents,
      settings:JSON.parse(localStorage.effects),sound:statusNow().audio,notices:[...notices],
      draft:!window.editor||(editor===document.activeElement&&editor.value==="keep my draft"&&editor.selectionStart===5&&editor.selectionEnd===7)}
  }
  new MutationObserver(records=>{
    for(const record of records)for(const n of record.addedNodes){
      if(n.matches?.(".effect-scene"))starts.push({index:n.dataset.impact,quest:n.dataset.questId,name:n.dataset.name,at:performance.now()})
      if(n.matches?.("[data-effect-caption]"))notices.push(n.textContent)
    }
    peak=Math.max(peak,document.querySelectorAll(".impact-overlay").length)
  }).observe(document,{childList:true,subtree:true})
`
const title = "Keep reply drafts"
const project = "Lantern"
const settings = { live:"https://example.invalid/version" }
const finding = { n:1, weight:"must", rounds:[1], open:true, text:"Keep the offline draft" }
const release = before ? (ended: number) => ({ ended }) : (await import("../effect-release-fixture.ts")).verifiedRelease
const livePatch = () => ({ state:"delivered", ...release(Date.now(), settings.live), built:"Drafts survive reload.", look:"https://example.invalid/drafts" })
type Feed = Awaited<ReturnType<typeof fakeLive>>
type HistoryLayout = {items:{id:string;box:{left:number;right:number;bottom:number;top:number}}[];visible:boolean;restored?:boolean}
type Frame = {
  history?:HistoryLayout
  art?: {text:string;letters:number;left:number;right:number;x:number;y:number
    crest?:{coverage:{visible:number;expected:number}[];left:number[];right:number[]}}
  traceOverCopy:number
  ink:number; unsafe:number; draft:boolean; pointer:string; progress:number; sound:{played:number} }
type Start = { quest:string; name:string; index?:string; at:number }
const motion = (p:Page, reduce:boolean) => p.cdp("Emulation.setEmulatedMedia", {
  features:[{ name:"prefers-reduced-motion",value:reduce?"reduce":"no-preference" }],
})
const viewport = (page:Page,width:number) => page.setViewport({width,height:width<500?844:900,scale:1,mobile:width<500,touch:width<500})
let serial=0
async function open(page:Page, width:number, index:number, state?:string, repo=false, many=false, wins=2) {
  const chat=index>=6, detail=index>=3&&!chat
  const route=chat?"chat":detail?"quest/q42":"board"
  const initial=state ?? (index%3===2?"going":[1,4,7].includes(index)?"judging":"working")
  const now=Date.now()
  const yesterday=new Date(now)
  yesterday.setDate(yesterday.getDate()-1)
  yesterday.setHours(12,0,0,0)
  const earlier=Math.max(now-60000,new Date(now).setHours(0,0,0,0))
  const live=await fakeLive({
    // Keep the earlier tile for layout without queuing a missed delivery ahead of q42.
    user:[{id:"me",name:"Olive",email:"o@example.invalid",role:"owner",at:1,feast:index===2 ? Math.floor((earlier+now)/2) : now-30000}],
    project:[god(project,repo?{}:settings)],leader:[leader("Sable",project,{quest:"q42"})],
    quest:[quest(42,project,initial,{hero:"Sable",round:2,title,customers:"Keep drafts after reload.",at:Date.now()-2000}),
      ...(index===2 ? [quest(37,project,"delivered",{title:"Earlier work",at:+yesterday-3600000,...release(+yesterday,settings.live)})] : []),
      ...(index===2 && wins===2 ? [quest(38,project,"delivered",{title:"Earlier delivery",...release(earlier,settings.live)})] : []),
      ...Array.from({length:many?28:1},(_,i)=>quest(i+1,project,"working",{round:2, title:"Other work "+i,at:Date.now()-50000-i}))],
    message:chat ? [{id:"preceding",project,from:"god",text:"I’ll keep the draft on this device until you send it.",at:Date.now()-3000}] : [],
    task:[part(42,1,"done"),part(42,2,"running"),part(42,3,"waiting"),part(1,1,"running")],
  })
  try {
    await viewport(page,width)
    await motion(page,false)
    await page.goto(live.url+"/?impact="+(++serial)+"#w/Lantern/"+route)
    const card=(chat?".gchat-qrow":detail?".gq-page":".gb-row")+"[data-quest=q42]"
    await page.waitFor(`document.querySelector('${card}')?.getBoundingClientRect().width && !!window.__ichorEffects`,{label:card})
    await page.eval(`document.querySelector('${card}').scrollIntoView({block:"nearest"})`)
    if(chat){
      await page.waitFor('!!document.querySelector(".gchat .write textarea")')
      await page.eval('window.editor=document.querySelector(".gchat .write textarea"); editor.focus()')
      await page.cdp("Input.insertText",{text:"keep my draft"})
      await page.eval("editor.setSelectionRange(5,7)")
    }
    await Bun.sleep(370)
    return live
  } catch(e) { live.close(); throw e }
}
function change(live:Feed,index:number) {
  if(index===0||index===6) live.change("task","t42-2",{state:"done"})
  else live.change("quest","q42",index===3?{state:"judging"}:index===4?{state:"working",findings:[finding]}:
    index===1||index===7?{state:"push?"}:livePatch())
}

async function captureScene(page:Page,width:number,index:number,wins=2) {
  const live=await open(page,width,index,undefined,false,false,wins)
  const variant=index===2 ? "history-"+wins : undefined
  const key=width+"-"+index+(variant?"-"+variant:"")
  const expectedTiles=wins===2?"q42,q38,older":"q42,older"
  const arranged=(layout?:HistoryLayout)=>layout?.visible && layout.items.map(item=>item.id).join()===expectedTiles
  try {
    const initial=await page.eval<unknown[]>("targets()")
    if(width===1440 && index===6) check(initial.length>=2,"desktop split panes missing")
    if(width===390 || index===0) await page.eval('setting("wild")')
    const checkpoints = [["charge",index===4 ? .06 : index===7 ? .32 : index===1 ? .26 : .16],["contact",contacts[index]!],["finish",.8]] as const
    if(!before) await page.eval(`captureAt(${checkpoints[0][1]})`)
    const start=Date.now()
    change(live,index)
    await page.waitFor("received>0")
    const phases:object[]=[]
    let ink=0
    for(const [i,[phase,t]] of checkpoints.entries()){
      if(before) await Bun.sleep(Math.max(0,start+t*durations[index]!-Date.now()))
      // A received update can still be waiting for React and the lazy stage.
      // Sample in the same browser turn as the threshold, before cleanup can remove the canvas.
      const frame=before ? await page.eval<Frame>("frame()") :
        await page.waitFor<Frame>(`progress()>=${t} && frame()`,{interval:20,timeout:10000,label:key+" "+phase})
      ink+=frame.ink
      const file=key+"-"+phase+".png"
      await page.shot(resolve(dir,file))
      if(!before) await page.eval(`advanceTo(${checkpoints[i+1]?.[1] ?? 2})`)
      phases.push({phase,file,...frame})
      check(frame.draft&&frame.pointer==="none"&&!frame.unsafe&&frame.progress>=t,
        key+" "+phase+" unsafe or missing frame "+JSON.stringify({draft:frame.draft,pointer:frame.pointer,unsafe:frame.unsafe,progress:frame.progress}))
      check(!frame.sound.played,key+" sound while muted")
      if(phase==="contact" && [0,2,6,7].includes(index)){
        const art=frame.art
        const expected=["2/3 tasks done","","LIVE","","","","2/3 DONE","Release decision"][index]
        check(art?.text===expected && art && art.letters>10,key+" missing visible lettering "+JSON.stringify(art))
        if(index!==6) check(art && art.left>5 && art.right>5,key+" missing wing pixels "+JSON.stringify(art))
        if(index===2){
          const tile=frame.history?.items[0]?.box, crest=art?.crest
          check(arranged(frame.history),key+" missing Older done below Live today")
          check(art && tile && art.y>tile.bottom && art.x>tile.left && art.x<tile.right,key+" crest outside landing")
          check(crest && crest.coverage.every(p=>p.expected>0 && p.visible>=.95*p.expected),
            key+" incomplete LIVE "+JSON.stringify(crest))
          check(crest && [...crest.left,...crest.right].every(n=>n>10),key+" incomplete wings "+JSON.stringify(crest))
        }
        if(index===7) check(!frame.traceOverCopy,key+" gold trace in answer column")
      }
    }
    await page.waitFor("idle()",{timeout:13000})
    const starts=await page.eval<Start[]>("starts")
    if(index===2) check(await page.eval('!document.querySelector(".gb-win-item[data-quest=q42]")?.style.marginBottom'),key+" landing gap retained")
    const cleanup=await page.eval("({idle:idle(),peak,notices,status:statusNow(),targets:targets()})")
    const settled=index===2 ? await page.eval<HistoryLayout>("historyLayout(true)") : undefined
    if(index===2){
      check(arranged(settled) && settled?.restored,key+" delivery grid or Older done did not settle")
      await page.shot(resolve(dir,key+"-idle.png"))
    }
    manifest.push({width,index,variant,quest:"q42",initial,starts,phases,cleanup,settled})
    check(ink>8 && starts.length===1 && starts[0]?.index===String(index)&&starts[0].quest==="q42",key+" incorrect dispatch "+JSON.stringify(starts))
    check(await page.eval('peak===1 && frame().draft && notices.some(s=>s.includes("Keep reply drafts"))'),key+" missing identity, focus or notice")
    console.log(key,JSON.stringify(starts),ink,"painted pixels")
  } finally { live.close() }
}

async function interruptions(page: Page) {
  const run = async (name:string, index:number, test:(feed:Feed)=>Promise<void>, repo=false, many=false) => {
    const live=await open(page,390,index,undefined,repo,many)
    try {
      await test(live)
      await page.waitFor("idle()",{timeout:12000,label:name+" cleanup"})
      const result=await page.eval<{starts:Start[];peak:number}>("({starts,peak,notices,cleanup:idle(),status:statusNow()})")
      manifest.push({name,...result})
      check(result.peak<=1,name+" overlapping impacts")
      console.log(name,JSON.stringify(result))
    } finally { live.close() }
  }
  const noMint=async (reason:string) => {
    await page.waitFor("received && notices.length")
    await page.waitFor("idle()")
    check(await page.eval('starts.every(s=>s.index==null && s.name!=="live")'),reason+" became Live")
  }
  await run("report",5,async live=>{
    live.change("quest","q42",{...livePatch(),report:{short:"Review",text:"Research only",suggests:[]}})
    await noMint("report")
    check(await page.eval('notices.some(n=>/report/i.test(n))'),"missing report caption")
  })
  await run("repository",8,async live=>{
    change(live,8)
    await noMint("repository")
  },true)
  await run("automatic push",1,async live=>{
    live.change("project",project,{push:"alone"})
    live.change("quest","q42",{state:"pushing"})
    await noMint("automatic push")
    check(await page.eval('!starts.some(s=>s.name==="asks")'),"automatic push asked for release")
  })
  await run("lost and offscreen",0,async live=>{
    await page.eval('document.querySelector(".gb-row[data-quest=q42]").scrollIntoView({block:"center"})')
    change(live,0)
    await page.waitFor("progress()>.12")
    await viewport(page,360)
    await page.waitFor("progress()>.23")
    const scrolled=await page.eval(`(()=>{
      const pane=document.querySelector(".gb-panel"),row=pane.querySelector(".gb-row[data-quest=q42]")
      pane.scrollTop=0
      if(row.getBoundingClientRect().top<pane.getBoundingClientRect().bottom) pane.scrollTop=pane.scrollHeight
      return {top:pane.scrollTop,row:rect(row),pane:rect(pane)}
    })()`)
    await page.waitFor("idle()",{timeout:1000,label:"scroll cancelled immediately"})
    await page.shot(resolve(dir,"scrolled.png"))
    manifest.push({scrolled})
    live.change("task","t42-3",{state:"done"})
    await page.waitFor("received===2 && notices.length>=2",{timeout:12000})
    check(await page.eval("starts.length===1 && notices.every(t=>t.includes('Keep reply drafts'))"),"offscreen scene or lost notice")
  },false,true)
  await run("missing replay target",8,async live=>{
    await page.eval('hide(true)')
    change(live,8)
    await page.waitFor("received===1")
    await page.eval('document.querySelector(".gchat").hidden=true; hide(false)')
    await page.waitFor("notices.some(n=>n.includes('Keep reply drafts'))")
    check(await page.eval("idle() && !starts.length"),"offscreen replay drew a delivery")
  })
  await run("quiet and hidden",6,async live=>{
    change(live,6)
    await page.waitFor("progress()>.15")
    await page.eval('setting("none")')
    await page.waitFor("idle()")
    await page.eval('setting("calm")')
    live.change("task","t42-3",{state:"done"})
    await page.waitFor("progress()>.1")
    await page.eval("hide(true)")
    await page.waitFor("idle()")
    await page.eval("hide(false)")
    await Bun.sleep(850)
    check(await page.eval("starts.length===2 && idle() && frame().draft"),"interrupted scene restarted or draft lost")
  })
  await run("silent replay",6,async live=>{
    await page.eval("hide(true)")
    change(live,6)
    live.change("task","t1-1",{state:"done"})
    await page.waitFor("received===2")
    await Bun.sleep(150)
    check(await page.eval("idle()&&!starts.length"),"played while hidden")
    await page.eval("hide(false)")
    await page.waitFor("statusNow().played.length>=2")
    check(await page.eval(`statusNow().played.map(s=>s.questId).join()==="q42,q1" &&
      !statusNow().audio.played && starts.length===2 && starts[1].at-starts[0].at>=680`),"replay identity, timing or audio")
  })
  for (const anyway of [false,true]) await run("reduced "+anyway,3,async live=>{
    await motion(page,true)
    await page.eval(`setting("strong",false,${anyway})`)
    change(live,3)
    // Reduced motion uses a static accent on the quest. The device override
    // restores the animated Angel scene and its own canvas.
    const painted=await page.waitFor<Frame>(anyway
      ? 'starts[0]?.index==="3" && starts[0].quest==="q42" && progress()>.35 && document.querySelector("#effect canvas")?.width && frame()'
      : `document.querySelector(".gq-page[data-quest=q42][data-state=judging][data-reaction=review][data-reaction-still=true]") &&
         frame(document.querySelector("canvas.quest-reaction-overlay[data-reaction-kind=review]:not([data-reaction-notice])"))`,
      {label:anyway?"animated Angel review on q42":"still Angel review on q42"})
    check(painted.ink>0 && painted.pointer==="none","painted review with motion override "+anyway)
    if (!anyway) {
      await page.waitFor("idle()", {label:"still review cleanup"})
      check(await page.eval('!peak && !starts.length && statusNow().played.some(s=>s.questId==="q42" && s.name==="judge" && s.still)'),
        "reduced review must stay still")
    }
  })
  for (const strength of ["none","strong"]) await run("sound "+strength,6,async live=>{
    // Exercise playback with a ready device. A cold audio process can take
    // longer than the 140 ms stale-cue deadline under load. effect-history.ts
    // separately checks suspended, failed and late resumes.
    await page.eval(`
      window.AudioContext = class extends AudioContext {
        constructor(...args) { super(...args); window.deviceAudio=this }
      }
      setting("${strength}",true)
    `)
    await page.press("ArrowLeft")
    await page.waitFor("statusNow().audio.created",{label:"gesture unlocked audio "+strength})
    await page.eval("void deviceAudio.resume()")
    await page.waitFor('statusNow().audio.state==="running"',{label:"audio ready "+strength})
    await page.eval("editor.setSelectionRange(5,7); __ichorEffects.resetStats()")
    change(live,6)
    await page.waitFor("statusNow().audio.played>0",{label:"opt-in sound "+strength})
    await page.waitFor('idle() && statusNow().audio.state==="suspended"',{label:"audio cleanup "+strength})
    check(await page.eval(`statusNow().audio.played===1 && starts.length===${strength==="none"?0:1}`),"sound gate "+strength)
    await page.eval(`setting("${strength}",true,false,0)`)
    live.change("task","t42-3",{state:"done"})
    await page.waitFor("received===2 && statusNow().played.length===2")
    await page.waitFor("idle()")
    check(await page.eval("statusNow().audio.played===1"),"zero volume "+strength)
  })
  await run("overlap",6,async live=>{
    change(live,6)
    await page.waitFor("progress()>.1")
    live.change("task","t1-1",{state:"done"})
    live.change("task","t42-3",{state:"done"})
    await page.waitFor("received===3 && idle() && starts.length>=2",{timeout:15000})
    check(await page.eval('starts.map(s=>s.quest).join()==="q42,q1,q42" && frame().draft'),"overlap lost identity or draft")
  })
}

try {
  // Overlap real-time animation waits in two isolated profiles. Keep each
  // width serial and finish both profiles before writing the evidence.
  const runs=await Promise.allSettled([[360,1440],[390]].map(widths=>withPage({chromeBin},async page=>{
    await page.cdp("Emulation.setFocusEmulationEnabled",{enabled:true})
    await page.cdp("Page.addScriptToEvaluateOnNewDocument",{source})
    for(const width of widths) {
      for(let i=0;i<9;i++) await captureScene(page,width,i)
      await captureScene(page,width,2,1)
    }
    if(!before && widths.includes(390)) await interruptions(page)
  })))
  for(const run of runs) if(run.status==="rejected") throw run.reason
} finally {
  await Bun.write(resolve(dir,"manifest.json"),JSON.stringify({capture:capture||"check",manifest,failures},null,2))
  console.log(dir, Date.now()-startedAt, "ms")
}
assert.deepEqual(failures,[])
console.log("Impact frames recorded for all nine events at 360, 390 and 1440")
