/** Copy this file alone to the baseline for --capture=before. The page and
 * /live are served by main.ts. Only TerraScale and the owner are disposable. */
import { mkdirSync, mkdtempSync, rmSync, appendFileSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fakeTs } from "../fake-ts.ts"
import { liveProof } from "../../src/live-proof.ts"
import { project, leaders } from "../made-up.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"
import { freePort } from "../side.ts"
import type { Quest, Task } from "../../src/types.ts"

const capture = process.argv.find(x => x.startsWith("--capture="))?.slice(10) ?? "check"
if (!["before","after","check"].includes(capture)) throw Error("Expected --capture=before or --capture=after")
const chromeBin = process.env.ICHOR_CHROME || Bun.which("google-chrome") || findChromium() || Bun.which("chromium")
if (!chromeBin) {
  if (process.argv.includes("--require-browser")) throw Error("Chrome or Chromium required")
  console.log("Skipping Impact socket check, no browser")
  process.exit(0)
}
const dir = resolve(process.env.SHOTS || join(homedir(),"ichor/shots"), "impact-socket", capture)
mkdirSync(dir, {recursive:true})
const manifest: object[] = [], failures: string[] = []
function record(entry: object) {
  manifest.push(entry)
  writeFileSync(join(dir,"manifest.json"), JSON.stringify({capture, failures, manifest}, null, 2))
}
async function bounded<T>(ms: number, label: string, work: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work, new Promise<never>((_,reject) => {
      timer = setTimeout(() => reject(Error("Deadline exceeded: "+label)), ms)
    })])
  } finally { clearTimeout(timer) }
}

// Observe the native socket before the page installs its handler. Never replay
// frames into the client or write preferences, even when collecting a baseline.
const observe = String.raw`
window.visitURL=location.href
window.wire=[]; window.starts=[]; window.notices=[]; window.hellos=0; window.closedCount=0
window.WebSocket=class extends WebSocket {
  constructor(...args){
    super(...args)
    if(new URL(this.url).pathname!=="/live")return
    window.connection=this
    this.addEventListener("close",()=>{closedCount++;wire.push({closed:true})})
    this.addEventListener("message",e=>{
      const m=JSON.parse(e.data)
      if(m.hello){
        hellos++
        wire.push({hello:hellos,more:m.more,quests:m.docs.quest?.map(q=>[q.id,q.state,q.ended])})
      }else if(["task","quest"].includes(m.kind)){
        wire.push({kind:m.kind,id:m.doc?.id??m.id,state:m.doc?.state??m.set?.state})
      }
    })
  }
}
window.hide=value=>{
  Object.defineProperty(document,"hidden",{configurable:true,value})
  document.dispatchEvent(new Event("visibilitychange"))
}
window.idle=()=>{
  const s=window.__ichorEffects.status()
  return !document.querySelector(".effect-scene,.impact-overlay")&&!s.playing&&!s.queued&&!s.audio.active
}
window.visible=e=>{
  if(!e||!e.checkVisibility({opacityProperty:true,visibilityProperty:true}))return false
  const b=e.getBoundingClientRect()
  return b.width&&b.height&&b.left<innerWidth&&b.right>0&&b.top<innerHeight&&b.bottom>0
}
window.caption=()=>[...document.querySelectorAll("[data-effect-caption],.god-cap")].filter(visible).map(e=>e.innerText).join(" ")
new MutationObserver(records=>{
  for(const r of records)for(const n of r.addedNodes){
    if(n.matches?.(".effect-scene")) starts.push({name:n.dataset.name,id:n.dataset.questId,impact:n.dataset.impact??null,at:performance.now()})
    if(n.matches?.("[data-effect-caption],.god-cap")) notices.push(n.textContent)
  }
}).observe(document,{subtree:true,childList:true})
window.inspectFrame=()=>{
  const card=[...document.querySelectorAll(target)].find(visible)
  const b=card?.getBoundingClientRect(), c=document.querySelector(".impact-overlay")
  const host=document.querySelector("[data-impact]"), r=c?.getBoundingClientRect()
  let ink=0
  if(b&&visible(c)&&c.width&&c.height){
    const x=Math.max(0,b.left,r.left),y=Math.max(0,b.top,r.top)
    const w=Math.min(innerWidth,b.right,r.right)-x,h=Math.min(innerHeight,b.bottom,r.bottom)-y
    const sx=c.width/r.width, sy=c.height/r.height
    if(w*sx>=1&&h*sy>=1){
      const pixels=c.getContext("2d").getImageData((x-r.left)*sx,(y-r.top)*sy,w*sx,h*sy).data
      for(let i=3;i<pixels.length;i+=4)if(pixels[i]>60)ink++
    }
  }
  return {path:location.pathname,view:document.querySelector(".app")?.dataset.view,
    focused:document.hasFocus(),hidden:document.hidden,ready:__ichorEffects.stageReady,ink,box:b?.toJSON(),clip:r?.toJSON(),state:card?.dataset.state,copy:card?.innerText,caption:caption(),
    id:host?.dataset.questId,impact:host?.dataset.impact,progress:Number(host?.dataset.progress||0),
    pointer:c&&getComputedStyle(c).pointerEvents,overflow:document.documentElement.scrollWidth-innerWidth,
    draft:!window.editor||(editor===document.activeElement&&editor.value==="keep my draft"&&editor.selectionStart===5&&editor.selectionEnd===7)}
}
`

// The private stdin pipe changes the server's in-memory store through its
// ordinary writer. There is no test route, alternate feed or browser command.
const server = `
  import { createInterface } from "node:readline"
  await import("./src/main.ts")
  const {get,save}=await import("./src/store.ts")
  for await (const line of createInterface({input:process.stdin})) {
    for (const {kind,id,patch} of JSON.parse(line)) save(kind,{...get(kind,id),...patch,id})
  }
`
async function exercise(page: Page, width: number) {
  const port = freePort(), origin = "http://127.0.0.1:"+port
  const email = "owner@example.invalid", token = crypto.randomUUID(), now = Date.now()
  const log = join(dir,"socket-"+width+".log")
  writeFileSync(log,"")
  const home = mkdtempSync(join(tmpdir(),"ichor-impact-"))
  const ts = fakeTs()
  const start = () => Bun.spawn([process.execPath,"-e",server], {
    cwd:resolve(import.meta.dir,"../.."), stdin:"pipe", stdout:"ignore", stderr:"inherit",
    env:{PATH:process.env.PATH!,HOME:process.env.HOME!,ICHOR_HOME:home,T3CODE_HOME:join(home,"t3"),
      ICHOR_PORT:String(port),ICHOR_HOST:"127.0.0.1",ICHOR_ORIGIN:origin,ICHOR_OWNER:email,ICHOR_EMPTY:"1",...ts.env},
  })
  let app: ReturnType<typeof start> | undefined, disposed = false
  async function boot() {
    if (disposed) throw Error("Server disposed")
    app = start()
    const until = Date.now()+20_000
    while (app.exitCode===null && Date.now()<until) {
      if (await fetch(origin+"/health",{signal:AbortSignal.timeout(1000)}).then(r=>r.ok,()=>false)) return
      await Bun.sleep(80)
    }
    throw Error("Production server unavailable")
  }
  async function stop() {
    if (app?.exitCode===null) { app.kill(9); await app.exited }
  }
  function batch(...changes: {kind:"quest"|"task"; id:string; patch:Partial<Quest>|Partial<Task>}[]) {
    app!.stdin.write(JSON.stringify(changes)+"\n")
    return app!.stdin.flush()
  }
  const send = (kind:"quest"|"task", id:string, patch:Partial<Quest>|Partial<Task>) => batch({kind,id,patch})
  const change = (patch:Partial<Quest>,id="q42") => send("quest",id,patch)
  const deliver = () => {
    const ended = Date.now(), commit = "a".repeat(40)
    return { state: "delivered" as const, ended, commit, liveProof: liveProof(commit, ended, project.live!), built: "Drafts survive reload." }
  }
  const quest = (n:number,title:string,state:Quest["state"]="working"):Quest => ({
    id:"q"+n,n,title,project:project.id,goal:title,round:2,state,at:now-2000-(42-n)*1000,
  })
  let key = "", serial = 0
  let caseTimer: ReturnType<typeof setTimeout> | undefined
  let expire!: (error: Error) => void
  const caseLimit = new Promise<never>((_, reject) => { expire = reject })
  function check(ok:unknown, assertion:string) {
    const passed=!!ok
    if (!passed) failures.push(key+" "+assertion)
    record({key,assertion,passed})
  }
  async function evidence(phase:string, shot=true) {
    const file=key+"-"+phase+".png"
    const data=await page.eval<{frame:{id?:string;impact?:string;state?:string;ink:number;pointer?:string;overflow:number;copy?:string;caption:string;draft:boolean}}>(`({wire,starts,notices,frame:inspectFrame(),status:__ichorEffects.status(),pref:localStorage.getItem("effects")})`)
    if (shot) await page.shot(join(dir,file))
    appendFileSync(log,JSON.stringify({key,phase,data})+"\n")
    record({key,phase,file:shot?file:undefined,data})
    return data.frame
  }
  async function open(label:string,route:string,selector:string) {
    key=width+"-"+label
    clearTimeout(caseTimer)
    caseTimer=setTimeout(()=>expire(Error("Deadline exceeded: "+key)),label==="reconnect"?48000:27000)
    const path="/lantern/"+route, requested=origin+path+"?socket="+(++serial)
    const view=route==="chat"||route==="board"?route:"quest"
    const committed=`window.visitURL===${JSON.stringify(requested)} && location.pathname==="${path}" &&
      window.hellos && window.connection?.readyState===1 && window.__ichorEffects &&
      document.hasFocus() && !document.hidden && document.querySelector('.app[data-view="${view}"]:not([data-pending])') &&
      !document.getAnimations().some(a=>a.id==="ichor-view-content" && a.playState==="running")`
    await page.goto(requested)
    await page.cdp("Page.bringToFront")
    await page.waitFor(`${committed} && document.querySelector('${selector}')?.getBoundingClientRect().width`,{label:key})
    await page.eval(`window.target='${selector}';document.querySelector(target).scrollIntoView({block:"nearest"})`)
    // Allow the normal stage preload for these contact and caption measurements.
    // Keep the paired repair and reconnect on the immediate event path.
    if (["detail-task","board-review","report"].includes(label))
      await page.waitFor("__ichorEffects.stageReady",{timeout:15000,label:key+" stage"})
    else await Bun.sleep(400)
    check(await page.eval('!starts.length && !matchMedia("(prefers-reduced-motion: reduce)").matches'),"quiet history and default motion")
    if (serial===1) check(await page.eval('localStorage.getItem("effects")===null'),"untouched Strong")
    if (route==="chat") {
      await page.waitFor('document.querySelector(".gchat .write textarea")!==null')
      await page.eval('window.editor=document.querySelector(".gchat .write textarea");editor.focus()')
      await page.cdp("Input.insertText",{text:"keep my draft"})
      await page.eval("editor.setSelectionRange(5,7)")
    }
    await evidence("base")
    await page.waitFor(`${committed} && [...document.querySelectorAll(target)].some(visible)`,{label:key+" foreground target"})
  }
  async function finish() {
    await page.waitFor("idle()",{timeout:12000,label:key+" cleanup"})
    await evidence("settled",false)
    check(await page.eval("idle()&&!__ichorEffects.status().audio.played"),"clean and silent")
  }
  async function scene(name:string,state:string,words:string,id="q42") {
    await page.waitFor("starts.length || notices.length || caption()",{timeout:4500,label:key}).catch(()=>{})
    // A generic scene on the old server must still produce a paired frame.
    const contact = id==="q43" ? .72 : name==="back" ? .15 : .36
    await page.waitFor(`(()=>{
      const generic=starts.find(s=>s.impact===null&&s.id==="${id}")
      if(generic && performance.now()-generic.at>450)return true
      const f=inspectFrame()
      return f.progress>=${contact} && f.ink>40
    })()`,{interval:45,timeout:3500}).catch(()=>{})
    const f=await evidence("contact")
    check(f.id===id && f.impact!=null && f.state===state && f.ink>40 && f.pointer==="none" && f.overflow<=0,
      "paint inside matching "+state+" card")
    const stateText=words==="Live" ? /\bLive\b/i : new RegExp(words,"i")
    check(stateText.test((f.copy??"")+" "+f.caption),"readable "+words)
    if (name==="back") {
      check(f.impact==="4" && f.id===id,"Impact 4 at repair contact")
      check(f.draft,"draft focus and selection")
      await page.cdp("Input.insertText",{text:"our"})
      check(await page.eval('editor===document.activeElement && editor.value==="keep our draft"'),"typing during repair")
    }
    await finish()
    if (name==="back") check(await page.eval('editor===document.activeElement && editor.value==="keep our draft"'),"typed draft survives cleanup")
    check(await page.eval(`starts.filter(s=>s.id==="${id}" && /${name}/.test(s.name) && s.impact!==null).length===1 &&
      !starts.some(s=>s.id!=="${id}" && s.impact!==null)`),"one contextual "+name)
  }
  async function run() {
    ts.seedSession({token,user:"owner",email,until:now+600_000})
    ts.seed("user",{id:"owner",name:"Owner",role:"owner",email,at:now,feast:now-30000})
    ts.seed("project",{...project})
    ts.seed("leader",{...leaders[0]!,quest:"q42"})
    ts.seed("quest",{...quest(42,"Keep reply drafts"),hero:leaders[0]!.id})
    ts.seed("quest",{...quest(41,"Show upload progress")})
    ts.seed("quest",{...quest(38,"Earlier work","delivered"),ended:now-60000,at:now-120000})
    ts.seed("message",{id:"note",project:project.id,from:"god",text:"I’ll keep the draft until you send it.",at:now-3000})
    for (const [i,state] of (["done","running","waiting"] as const).entries()) {
      const part:Task={id:"part"+i,n:i+1,quest:"q42",title:i===1?"Restore after reload":"Part "+(i+1),
        brief:"Verify the reply",state,tries:1,after:[],role:"builder"}
      ts.seed("task",{...part})
    }
    await boot()
    await page.setViewport({width,height:width<500?844:900,mobile:width<500,touch:width<500,scale:1})
    await page.cdp("Page.bringToFront")
    await page.cdp("Network.setCookie",{url:origin,name:"ichor",value:token})
    await page.cdp("Page.addScriptToEvaluateOnNewDocument",{source:observe})
    const detail=".gq-page[data-quest=q42]", board=".gb-row[data-quest=q42]"
    await open("detail-task","42",detail)
    await send("task","part1",{state:"done"})
    await page.waitFor('wire.some(m=>m.id==="part1"&&m.state==="done")')
    await scene("vein","working","Done|2 of 3|2/3")
    await open("offscreen","42",detail)
    check(await page.eval('![...document.querySelectorAll("[data-quest=q41]")].some(visible)'),"other quest out of view")
    await change({state:"judging"},"q41")
    await page.waitFor('caption().includes("Show upload progress")',{timeout:5500}).catch(()=>{})
    const notice=await evidence("notice")
    check(/#41/.test(notice.caption)&&notice.caption.includes("Show upload progress")&&/Angel/i.test(notice.caption),"named offscreen notice")
    await finish()
    check(await page.eval("!starts.length"),"no unrelated burst")
    await open("board-review","board",board)
    await change({state:"judging"})
    await page.waitFor('wire.some(m=>m.id==="q42"&&m.state==="judging")')
    await scene("judge","judging","Angel")
    await open("chat-return","chat",".gchat-qrow[data-quest=q42]")
    check(await page.eval('document.querySelector(target).dataset.state==="judging"'),"Angel review before repair")
    await batch(
      {kind:"quest",id:"q42",patch:{state:"working",findings:[{n:1,weight:"must",rounds:[1],open:true,text:"Keep the offline draft"}]}},
      {kind:"task",id:"part1",patch:{state:"running"}},
    )
    await page.waitFor('wire.some(m=>m.id==="part1"&&m.state==="running")')
    check(await page.eval(`wire.some((m,i)=>m.kind==="quest"&&m.id==="q42"&&m.state==="working"&&
      wire[i+1]?.kind==="task"&&wire[i+1].id==="part1"&&wire[i+1].state==="running")`),"repair immediately followed by task restart")
    await scene("back","working","Working|Being built|Repair|Fix")

    check(await page.eval('starts.filter(s=>s.impact!==null).length===1'),"no second impact for companion task")

    await open("superseded","42",detail)
    await change({state:"judging"})
    await page.waitFor('inspectFrame().impact==="3"&&inspectFrame().ink>40',{timeout:4500}).catch(()=>{})
    const reviewing=await evidence("review")
    check(reviewing.impact==="3"&&reviewing.ink>40,"visible review before contradiction")
    await change({state:"working"})
    await page.waitFor('document.querySelector(target)?.dataset.state==="working"')
    await page.waitFor(`!document.querySelector('[data-impact="3"]')`,{timeout:750}).catch(()=>{})
    check(await page.eval(`!document.querySelector('[data-impact="3"]')`),"obsolete review removed")
    await finish()

    await open("rapid","42",detail)
    await page.eval("hide(true)")
    await change({state:"judging"})
    await change({state:"working"})
    await page.waitFor('wire.some(m=>m.state==="working")&&wire.some(m=>m.state==="judging")')
    await Bun.sleep(150)
    check(await page.eval("idle()&&!starts.length"),"hidden changes stay quiet")
    await page.eval("hide(false)")
    await page.waitFor('starts.length||/Working/i.test(caption())',{timeout:4000}).catch(()=>{})
    await evidence("resume")
    check(await page.eval('!starts.some(s=>s.name==="judge") && (starts.some(s=>s.name==="back")||/Working/i.test(caption()))'),"only latest result on resume")
    await page.eval("hide(true)")
    await page.waitFor("idle()",{timeout:1500})
    await page.eval("hide(false)")
    await Bun.sleep(950)
    check(await page.eval("idle()&&starts.length<=1"),"cancelled scene stays gone")

    await change({state:"going"})
    await page.waitFor('document.querySelector(target)?.dataset.state==="going"')
    check(await page.eval('!starts.some(s=>s.name==="live"||s.name==="delivered")'),"going is not delivery")
    await open("reconnect","42",detail)
    // Disconnect only the reader. Seeding storage behind a stopped server
    // bypasses the feed sequence used to resume from the browser's mark.
    await page.cdp("Network.enable")
    await page.cdp("Network.setBlockedURLs",{urls:["*/live?*"]})
    await page.eval("connection.close()")
    await page.waitFor("closedCount>0")
    await evidence("disconnected",false)
    const missed = deliver()
    await change(missed)
    const until = Date.now()+6000
    while (ts.get<Quest>("quest","q42")?.ended!==missed.ended) {
      if (Date.now()>=until) throw Error("Missing persisted delivery while disconnected")
      await Bun.sleep(25)
    }
    check(await page.eval('hellos===1&&!wire.some(m=>m.id==="q42"&&m.state==="delivered")'),"delivery missed while disconnected")
    await page.cdp("Network.setBlockedURLs",{urls:[]})
    await page.waitFor("hellos>=2",{timeout:20000})
    check(await page.eval(`wire.some(m=>m.hello===2&&m.quests?.some(([id,state,ended])=>id==="q42"&&state==="delivered"&&ended===${missed.ended}))`),"fresh hello contains unseen delivery")
    await scene("live|delivered","delivered","Live")
    await page.eval("connection.close()")
    await page.waitFor("hellos>=3",{timeout:10000})
    await Bun.sleep(1400)
    await evidence("duplicate")
    check(await page.eval('idle()&&starts.filter(s=>/live|delivered/.test(s.name)).length===1'),"no duplicate on next hello")

    await open("report","41",".gq-page[data-quest=q41]")
    await change({...deliver(),report:{short:"Review",text:"Research only",suggests:[]}},"q41")
    await page.waitFor('wire.some(m=>m.id==="q41"&&m.state==="delivered")')
    // Reports wait out the delivery target lookup before the caption is queued.
    const report = await page.waitFor<boolean>(`/report/i.test(document.querySelector('[data-effect-caption][data-quest=q41]')?.textContent || "")`,
      {timeout:5500,label:key+" report caption"}).catch(()=>false)
    await evidence("report")
    check(report,"report caption on q41")
    await finish()
    check(await page.eval('!starts.some(s=>s.name==="live"||s.impact!=null)'),"report never Live")

    await change({...quest(43,"Release draft storage","going")}, "q43")
    await page.waitFor('wire.some(m=>m.id==="q43")')
    await open("departure","board",".gb-row[data-quest=q43]")
    await page.eval('window.target=".gb-win-item[data-quest=q43]"')
    await change(deliver(),"q43")
    await scene("delivered","delivered","Live","q43")

    // A real filter removes the source without hiding the incoming Live tile.
    await change(quest(44,"Keep the draft offline","going"),"q44")
    await page.waitFor('wire.some(m=>m.id==="q44")')
    await open("no-departure","board",".gb-row[data-quest=q44]")
    await page.eval('document.querySelector(".gb-ftab[data-group=done]").click()')
    await page.waitFor('!document.querySelector(target)')
    await page.eval('window.target=".gb-win-item[data-quest=q44]"')
    await evidence("filtered")
    await change(deliver(),"q44")
    await scene("delivered","delivered","Live","q44")
  }
  try {
    await bounded(Math.min(97000,deadline-Date.now()),"width "+width,Promise.race([run(),caseLimit]))
  } finally {
    clearTimeout(caseTimer)
    disposed=true
    try { await stop() } finally {
      try { await ts.close() } finally { rmSync(home,{recursive:true,force:true}) }
    }
  }
}

const deadline=Date.now()+315000
for (const width of [360,390,1440]) {
  if (Date.now()>=deadline) throw Error("Overall socket deadline")
  try {
    await withPage({chromeBin},page=>exercise(page,width))
  } catch (error) {
    failures.push(width+" "+String(error))
    record({width,error:String(error)})
    console.error(error)
  }
}
console.log(JSON.stringify({capture,dir,failures}))
if (failures.length) throw Error(failures.join("\n"))
