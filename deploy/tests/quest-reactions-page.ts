/** Copy only this file to the previous checkout for --capture=before.
 * The child imports src/main.ts and accepts production writes over private IPC.
 * Nothing in the browser supplies documents or starts a scene. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import type { Quest, Task } from "../../src/types.ts"
import { readEffects } from "../../src/device-preferences.ts"
import { fakeTs } from "../fake-ts.ts"
import { liveProof } from "../../src/live-proof.ts"
import { freePort } from "../side.ts"
import { started as healthy } from "../pace.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"

const project = "harbor", owner = "owner@example.invalid"
const verified = (ended: number) => ({ ended, commit: "a".repeat(40), liveProof: liveProof("a".repeat(40), ended, "https://example.invalid/version") })
type Write = { id: string; create?: "posted" | "planning" | "rapid"; quest?: Partial<Quest>; task?: Task; members?: string[]; feast?: number }
type Receipt = { id: string; error?: string }
async function writer() {
  assert(process.send && process.env.TS_URL?.startsWith("http://127.0.0.1:") && process.env.ICHOR_EMPTY)
  const store = await import("../../src/store.ts")
  const { get, save, savePeople, automationPaused } = store
  assert(automationPaused)
  await import("../../src/main.ts")
  const { post } = await import("../../src/engine/orders.ts")
  const { move } = await import("../../src/engine/record.ts")
  const { newQuestId } = await import("../../src/quest-id.ts")
  process.on("message", async (x: Write) => {
    let id = x.id
    try {
      if (x.create) {
        const goal = "Guide the ships home"
        id = newQuestId()
        if (x.create === "rapid") {
          const q = post(get("project", project)!, { title: "Check the tide", goal, hero: "Sable" }, "boss")
          assert.equal(q.state, "planning")
          id = q.id
        } else if (x.create === "posted") {
          post(get("project", project)!, { title: "Raise the sail", goal }, { id, release: "pier" })
        } else {
          // Creation provenance is transient. A remote database upsert would
          // correctly be treated as history. Only the old checkout lacks this API.
          const create = Reflect.get(store, "createQuest") as ((q: Quest) => Quest) | undefined
          const at = Date.now()
          const q: Quest = { id, project, n: 42, title: "Light the pier", goal, state: "planning",
            round: 1, at, hero: "Sable", events: [{ at, what: "posted" }, { at, what: "taken", who: "Sable" }] }
          if (create) create(q)
          else save("quest", q)
        }
      } else if (x.feast !== undefined) {
        const q = get("quest", id)!
        assert(q.state === "delivered" && q.ended === x.feast)
        const { orders } = await import("../../src/orders/feast.ts")
        orders.feast({ at: x.feast }, { id: "boss", owner: true, session: "boss" })
      } else if (x.members) savePeople(project, x.members, [])
      else if (x.task && !x.quest) save("task", x.task)
      else {
        const q = get("quest", id)!
        assert(q)
        if (x.task) {
          const old = get("task", x.task.id)
          assert(q.state === "judging" && old?.quest === id && old.state === "done")
        }
        if (x.quest) assert(move(q, { ...x.quest, planHold: undefined }))
        else save("quest", q)
        // Restart the completed task in the same turn as the Angel return.
        if (x.task) save("task", x.task)
      }
      process.send!({ id })
    } catch (error) { process.send!({ id, error: String(error) }) }
  })
  process.send!({ id: "ready" })
}

const mode = process.argv.find(a => a.startsWith("--capture="))?.slice(10) ?? "check"
assert(["before", "after", "check"].includes(mode))
const dir = join(process.env.SHOTS || join(homedir(), "ichor/shots"), "quest-reactions", mode)
const started = Date.now(), failures: string[] = [], records: object[] = []
function append(step: string, row: object) {
  records.push({ step, elapsedMs: Date.now() - started, ...row })
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ mode, failures, records }, null, 2))
}
async function bounded<T>(p: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Error("Exceeded " + ms + " ms")), ms)
    })])
  } finally { clearTimeout(timer) }
}

const observe = String.raw`
  window.visitURL=location.href
  window.feed=[]; window.hellos=0; window.starts=[]; window.notices=[]
  window.activity=()=>({focused:document.hasFocus(),hidden:document.hidden,
    modal:!!document.querySelector('dialog[open],[aria-modal="true"]'),
    reduced:matchMedia("(prefers-reduced-motion: reduce)").matches})
  window.WebSocket=class extends WebSocket {
    send(data){
      super.send(data)
      if(this!==window.socket || typeof data!=="string" || !data.startsWith("{") || !data.includes('"feast"'))return
      const m=JSON.parse(data)
      if(m.order==="feast")feed.push({receipt:m.at,at:performance.now()})
    }
    constructor(...args){
      super(...args)
      if(new URL(this.url).pathname!=="/live")return
      window.socket=this
      this.addEventListener("message",e=>{
        const m=JSON.parse(e.data)
        if("hello" in m) {
          hellos++; window.viewer=m.me?.id
          feed.push({hello:hellos,at:performance.now(),feast:m.me?.feast,
            delivered:(m.docs.quest||[]).filter(q=>q.state==="delivered").map(q=>q.id)})
        }
        if(["quest","task","project"].includes(m.kind))
          feed.push({kind:m.kind,id:m.doc?.id||m.id||m.gone,created:!!m.created,state:m.doc?.state||m.set?.state,ended:m.doc?.ended??m.set?.ended,gone:!!m.gone,at:performance.now(),...activity()})
      })
    }
  }
  window.stats=()=>window.__ichorEffects.status()
  window.box=e=>{
    if(!e||e.closest("[hidden],[inert]"))return null
    let {left:x,top:y,right:r,bottom:b}=e.getBoundingClientRect()
    for(let p=e.parentElement;p;p=p.parentElement){
      if(getComputedStyle(p).overflow==="visible")continue
      const a=p.getBoundingClientRect()
      x=Math.max(x,a.left);y=Math.max(y,a.top);r=Math.min(r,a.right);b=Math.min(b,a.bottom)
    }
    x=Math.max(0,Math.floor(x));y=Math.max(0,Math.floor(y))
    r=Math.min(innerWidth,Math.ceil(r));b=Math.min(innerHeight,Math.ceil(b))
    return r>x&&b>y?{x,y,w:r-x,h:b-y}:null
  }
  window.findVisible=s=>[...document.querySelectorAll(s)].find(e=>box(e))
  window.card=id=>{
    const s='[data-quest="'+id+'"]:is(.gb-row,.gb-win-item,.gchat-qrow,.gchat-qcard,.gq-page)'
    return findVisible(s+'[data-reaction]')||findVisible(s)
  }
  window.notice=id=>findVisible('[data-effect-caption][data-quest="'+id+'"]')
  window.overlays=()=>[...document.querySelectorAll(".quest-reaction-overlay")]
  window.scenes=()=>[...document.querySelectorAll(".effect-scene")]
  window.boardRow=id=>findVisible('.gb-panel .gb-row[data-quest="'+id+'"]')
  // The review scan crosses masked controls. Measure the remaining paint on
  // the board row itself, even when another pane also shows this quest.
  window.reviewInk=id=>{
    const row=boardRow(id)
    const scene=scenes().find(e=>e.dataset.questId===id&&e.dataset.impact==="3")
    const canvas=scene?.querySelector("canvas.impact-overlay")
    return row?.dataset.state==="judging"?inkOn(row,canvas):0
  }
  window.inkOn=(target,canvas)=>{
    const b=box(target)
    if(!b||!box(canvas))return 0
    const r=canvas.getBoundingClientRect(),sx=canvas.width/r.width,sy=canvas.height/r.height
    const x=Math.max(b.x,r.left),y=Math.max(b.y,r.top)
    const w=Math.floor((Math.min(b.x+b.w,r.right)-x)*sx),h=Math.floor((Math.min(b.y+b.h,r.bottom)-y)*sy)
    if(w<1||h<1)return 0
    const pixels=canvas.getContext("2d").getImageData((x-r.left)*sx,(y-r.top)*sy,w,h).data
    let ink=0
    for(let i=3;i<pixels.length;i+=4)if(pixels[i]>60)ink++
    return ink
  }
  window.snapshot=(id,boardReview)=>{
    const c=boardReview?boardRow(id):card(id),n=notice(id),state=n?.querySelector("[data-effect-state]")
    const all=findVisible('.gb-ftab[data-group="all"] .gb-ftab-n')
    return {reviewInk:boardReview?reviewInk(id):undefined,
      at:performance.now(),surface:c?.className,group:c?.dataset.group,state:c?.dataset.state,
      ready:__ichorEffects.stageReady,focused:document.hasFocus(),hidden:document.hidden,
      countMoving:!!all?.getAnimations({subtree:true}).length,label:state?.textContent,readable:box(state),
      reaction:c?.dataset.reaction,noticeReaction:n?.dataset.reaction,still:(c||n)?.dataset.reactionStill,
      counters:[...document.querySelectorAll("[data-reaction-counter-lit]")].map(e=>e.closest("[data-group]")?.dataset.group),
      overlays:overlays().map(e=>({kind:e.dataset.reactionKind,notice:e.dataset.reactionNotice,box:box(e)})),
      count:Number(all?.textContent),targets:{card:box(c),notice:box(n),count:box(all),
        sigil:box(c?.querySelector(".gb-row-art,.face,.gb-art-svg")),
        progress:box(c?.querySelector(".gb-row-bar,.gchat-thin-bar,.gq-journey"))},
      scenes:scenes().map(e=>({quest:e.dataset.questId,name:e.dataset.name,impact:e.dataset.impact,
        reaction:e.dataset.reaction,progress:e.dataset.progress,still:e.dataset.still,canvas:box(e.querySelector("canvas"))})),
      animations:document.getAnimations().filter(a=>a.playState==="running").map(a=>({
        name:a.animationName||a.id,part:a.effect?.target?.getAttribute("class")
      })).slice(0,30),audio:stats().audio.played}
  }
  new MutationObserver(rows=>{
    for(const row of rows)for(const e of row.addedNodes){
      if(e.matches?.(".quest-reaction-overlay"))starts.push({at:performance.now(),kind:e.dataset.reactionKind})
      if(e.matches?.(".effect-scene"))starts.push({at:performance.now(),quest:e.dataset.questId,name:e.dataset.name,impact:e.dataset.impact})
      if(e.matches?.("[data-effect-caption]"))notices.push({at:performance.now(),quest:e.dataset.quest,state:e.querySelector("[data-effect-state]")?.textContent})
    }
  }).observe(document,{subtree:true,childList:true})
  window.setting=(strength,sound=false,anyway=false)=>{
    const newValue=JSON.stringify({strength,sound,anyway,offered:true,volume:55})
    localStorage.setItem("effects",newValue)
    dispatchEvent(new StorageEvent("storage",{key:"effects",newValue}))
  }
  window.hide=value=>{
    Object.defineProperty(document,"hidden",{configurable:true,value})
    document.dispatchEvent(new Event("visibilitychange"))
  }
  window.diff=async (images,targets)=>{
    const pixels=await Promise.all(images.map(async data=>{
      const i=new Image();i.src="data:image/png;base64,"+data;await i.decode()
      const c=document.createElement("canvas");c.width=innerWidth;c.height=innerHeight
      const ctx=c.getContext("2d");ctx.drawImage(i,0,0,c.width,c.height)
      return ctx.getImageData(0,0,c.width,c.height).data
    }))
    const result={}
    for(const [name,b] of Object.entries(targets)){
      if(!b)continue
      let change=0
      for(let y=b.y;y<b.y+b.h;y++)for(let x=b.x;x<b.x+b.w;x++){
        const i=4*(y*innerWidth+x)
        if([0,1,2].some(k=>Math.abs(pixels[0][i+k]-pixels[1][i+k])>24))change++
      }
      result[name]=change
    }
    return result
  }
`
type Frame = {
  group?: string; countMoving: boolean; reaction?: string; noticeReaction?: string; counters: string[]; still?: string
  at: number; label?: string; readable: object | null; count: number; audio: number
  targets: Record<string, object | null>
  scenes: { quest: string; name: string; impact?: string; reaction?: string; still?: string }[]
}

async function exercise(page: Page, log: { step: string }, width: number, url: string, write: (x: Write) => Promise<string>) {
  const check = (ok: unknown, why: string) => {
    if (!ok) failures.push(log.step + " — " + why)
  }
  const record = (row: object) => append(log.step, row)
  const viewport = { width, height: width < 700 ? 844 : 940, mobile: width < 700, touch: width < 700, scale: 1 }
  await page.setViewport(viewport)
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: observe })
  const login = (value: string) => page.cdp("Network.setCookie", { url, name: "ichor", value, httpOnly: true })
  await login("boss")
  const wait = (expression: string, timeout = 6500) => page.waitFor(expression, { timeout, interval: 35, label: log.step + " " + expression })
  const quiet = () => wait("!overlays().length && !scenes().length && !stats().playing && !stats().queued && !stats().audio.active")
  let visit = 0
  let destination = ""
  async function foreground() {
    await page.cdp("Page.bringToFront")
    await wait(`${destination} && document.hasFocus() && !document.hidden`, 15000)
  }
  async function open(path: string, selector: string, user = "boss") {
    const requested = url + path + "?visit=" + ++visit
    // replaceState drops the visit query. Check the original document and the committed pane.
    const view = path.endsWith("/board") ? "board" : path.endsWith("/chat") ? "chat" : "quest"
    destination = `window.visitURL===${JSON.stringify(requested)} && location.pathname===${JSON.stringify(path)} &&
      window.viewer==="${user}" && window.socket?.readyState===1 && window.__ichorEffects &&
      document.querySelector('.app[data-view="${view}"]:not([data-pending])') && findVisible(${JSON.stringify(selector)}) &&
      !document.getAnimations().some(a=>a.id==="ichor-view-content" && a.playState==="running")`
    await page.goto(requested)
    await foreground()
    await Bun.sleep(410)
    check(await page.eval("!starts.length && !notices.length && !stats().played.length"), "history played on load")
  }
  const board = () => open("/harbor/board", ".gb-ftab")
  const frame = (id: string, boardReview = false) => page.eval<Frame>(`snapshot("${id}",${boardReview})`)
  const shot = async (phase: string) => {
    const { data } = await page.cdp("Page.captureScreenshot", { format: "png", captureBeyondViewport: false })
    writeFileSync(join(dir, log.step + "-" + phase + ".png"), Buffer.from(data, "base64"))
    return data as string
  }
  async function send(x: Write, hidden = false) {
    if (hidden) await wait(`${destination} && document.hidden`)
    else await foreground()
    const { offset, ready } = await page.eval<{ offset: number; ready: boolean }>(`(() => {
      if (!(${destination}) || document.hidden!==${hidden} || !document.hasFocus()) throw Error("Lost destination before write")
      window.beforeWrite={path:location.pathname,quest:findVisible(".gq-page")?.dataset.quest,
        state:findVisible(".gq-page")?.dataset.state,...activity(),
        ready:__ichorEffects.stageReady,at:performance.now()}
      return {offset:feed.length,ready:beforeWrite.ready}
    })()`)
    if (log.step === "390-delivery" && x.quest?.state === "delivered")
      check(!ready, "expected a cold stage before delivery")
    const id = await write(x)
    const key = x.task?.id ?? id
    await wait(`feed.slice(${offset}).some(m=>m.id==="${key}")`)
    return id
  }
  // Impact owns a separate canvas instead of the compact card's data-reaction.
  // Sample its frame clock at contact, even on a busy browser.
  const impacts: Record<string, { index: string; moment: string; contact: number }> = {
    "detail-progress": { index: "0", moment: "vein", contact: .52 },
    "board-review": { index: "3", moment: "judge", contact: .41 },
    "chat-return": { index: "4", moment: "back", contact: .14 },
    delivery: { index: "5", moment: "live", contact: .49 },
  }
  const contact = (id: string, scene = impacts.delivery!) => wait(`scenes().some(e=>e.dataset.questId==="${id}" &&
    e.dataset.name==="${scene.moment}" && e.dataset.impact==="${scene.index}" &&
    Number(e.dataset.progress)>=${scene.contact} && box(e.querySelector("canvas.impact-overlay")) &&
    ("${scene.index}"!=="3" || reviewInk("${id}")>40) &&
    ("${scene.index}"!=="4" || (!document.hidden && document.hasFocus() &&
      inkOn(findVisible('.gchat-qrow[data-quest="${id}"][data-state="working"]'),e.querySelector("canvas.impact-overlay"))>40)))`)
    .catch(() => check(false, "no visible Impact " + scene.index + " contact for " + id))
  async function capture(name: string, x: Write, label: string, offscreen = false) {
    log.step = width + "-" + name
    const scene = impacts[name]
    // Isolate frame measurements from the first stage download. Posted and
    // the explicitly cold 390 delivery still exercise live events during load.
    if (["working", "decision", "direct-planning", "detail-progress", "board-review"].includes(name))
      await wait("__ichorEffects.stageReady", 15000)
    if (name === "detail-progress") {
      const meter = `.gq-page[data-quest="${x.id}"] .gq-journey [role="progressbar"]`
      await page.eval(`document.querySelector('${meter}')?.scrollIntoView({block:"nearest"})`)
      await wait(`!!findVisible('${meter}')`)
    }
    const boardReview = name === "board-review"
    const working = mode !== "before" && name === "working"
    if (working) await wait(`!!findVisible('.gq-page[data-quest="${x.id}"][data-state="planning"]') && !activity().modal`)
    const pre = await frame(x.id, boardReview)
    const before = await shot("before")
    const id = await send(x)
    const baseline = mode === "before" && name !== "delivery"
    if (baseline) await wait(`!!notice("${id}") && (overlays().length || scenes().length)`, 700).catch(() => {})
    else if (scene) await contact(id, scene)
    else if (!working) await wait(`!!notice("${id}") && overlays().some(e=>box(e))`)
      .catch(() => check(false, "no visible named reaction for " + id))
    const early = x.create ? await frame(id) : undefined
    // A counter PNG round trip or a fixed delay can outlast a compact
    // reaction. Capture its actual paint and lit counters in the same frame.
    if (baseline) await Bun.sleep(x.create ? 285 : 225)
    const hit = baseline || scene ? await frame(id, boardReview) : await page.waitFor<Frame>(`(() => {
      const target=${offscreen}?notice("${id}"):card("${id}")
      const kind=target?.dataset.reaction
      if (!kind || (${name === "waiting"} && (!target.matches(".gq-page") || kind!=="waiting"))) return
      if (${working} && (!target.matches(".gq-page") || kind!=="status" ||
          target.dataset.state!=="working" || target.dataset.reactionStill ||
          !document.hasFocus() || document.hidden || activity().modal || activity().reduced ||
          !box(notice("${id}")?.querySelector("[data-effect-state]")))) return
      const canvas=overlays().find(e=>e.dataset.reactionKind===kind && !!e.dataset.reactionNotice===${offscreen} &&
        (!e.dataset.questId || e.dataset.questId==="${id}"))
      const ink=inkOn(target,canvas)
      if (ink<=20) return
      if (${!!x.create}) {
        const sigil=inkOn(target.querySelector(".gb-row-art,.face,.gb-art-svg"),canvas)
        const progress=inkOn(target.querySelector(".gb-row-bar"),canvas)
        return sigil>12 && progress>2 && {...snapshot("${id}",false),arrivalInk:{sigil,progress}}
      }
      return {...snapshot("${id}",false),${working ? "workingInk" : name === "waiting" ? "waitingInk" : "reactionInk"}:ink}
    })()`, { timeout: 6500, interval: 35, label: log.step + " painted reaction on " + (offscreen ? "notice" : "card") })
      .catch(error => { check(false, String(error)); return frame(id) })
    const during = await shot("during")
    if (name === "chat-return") {
      check(await page.eval(`feed.some((m,i)=>m.kind==="quest" && m.id==="${id}" && m.state==="working" &&
        feed[i+1]?.kind==="task" && feed[i+1].id==="part1" && feed[i+1].state==="running")`),
        "expected the task restart immediately after the Angel return")
      check(await page.eval('document.activeElement===editor && editor.value==="Keep this draft" && editor.selectionStart===5 && editor.selectionEnd===9'), "lost chat draft, focus or selection")
      await page.cdp("Input.insertText", { text: "my" })
    }
    await quiet()
    const after = await shot("settled")
    const changes = (a: string, b: string) => page.eval<Record<string, number>>(
      `diff(${JSON.stringify([a,b])},${JSON.stringify(hit.targets)})`)
    const changed = await changes(before, during), transient = await changes(during, after)
    const counterPixels = x.create ? transient.count : undefined
    const end = await frame(id, boardReview)
    const trace = await page.eval(`({beforeWrite,feed,starts,notices,played:stats().played})`)
    if (working) {
      check(await page.eval(`beforeWrite.state==="planning" && !beforeWrite.modal && !beforeWrite.reduced &&
        feed.some(m=>m.kind==="quest" && m.id==="${id}" && m.state==="working" &&
          m.focused && !m.hidden && !m.modal && !m.reduced)`), "expected active Planning to Working socket transition")
      console.log(log.step, JSON.stringify(trace))
    }

    check(hit.readable && (!label || hit.label === label), "missing readable " + label + " state, saw " + hit.label)
    const target = offscreen ? "notice" : "card"
    check(hit.targets[target] && (changed[target] ?? 0) > 20 && (transient[target] ?? 0) > 20, "no visible reaction on " + target)
    check(!hit.audio, "sound before opt-in")
    check(hit.scenes.every(s => s.quest === id), "unrelated scene")
    if (offscreen) {
      check(hit.noticeReaction && !hit.targets.card && await page.eval(`notice("${id}")?.textContent.includes("Harbor work 1")`), "offscreen notice identity")
    } else {
      const expected: Record<string, string> = { planning: "planning", assignment: "assignment", working: "status",
        waiting: "waiting", blocking: "blocking", decision: "decision" }
      const kind = expected[name]
      if (kind) check(hit.reaction === kind || (kind === "blocking" && hit.reaction === "blocked"), "expected " + kind + ", got " + hit.reaction)
      check(await page.eval('starts.filter(s=>s.kind || s.impact!==undefined).length===1'), "missing or duplicate contextual artwork")
    }
    if (name === "chat-return") {
      check(await page.eval(`starts.length===1 && starts[0].quest==="${id}" && starts[0].name==="back" && starts[0].impact==="4"`),
        "expected exactly one Angel return on the restarted quest")
    }
    if (scene) check(hit.scenes.some(s=>s.quest===id && s.name===scene.moment && s.impact===scene.index),
      "expected Impact " + scene.index + " on " + id)
    if (x.create) {
      check(await page.eval(`feed.filter(m=>m.id==="${id}")[0]?.state==="${x.create}"`), "wrong first socket state")
      check(hit.reaction === "arrival", "arrival absent")
      check(hit.group && hit.counters.includes("all") && hit.counters.includes(hit.group), "missing All or " + hit.group + " counter")
      check(await page.eval(`feed.filter(m=>m.id==="${id}"&&m.created).length===1 && starts.filter(s=>s.kind==="arrival").length===1`), "arrival provenance or multiplicity")
      check(end.count === pre.count + 1, "All count did not increment once")
      check(early?.countMoving || (counterPixels ?? 0) > 2, "no visible count response")
      check(hit.counters.every(group=>group==="all" || group===hit.group), "unrelated counter lit")
      for (const key of ["sigil", "progress"]) {
        check(hit.targets[key] && (transient[key] ?? 0) > 2, "no local " + key + " response")
      }
    }
    record({ pre, early, hit, end, changed, transient, counterPixels, trace })
    return id
  }

  log.step = width + "-history"
  await board()
  const raw = await page.eval<string | null>('localStorage.getItem("effects")')
  const prefs = readEffects(raw)
  assert(raw === null && prefs.strength === "strong" && !prefs.sound, "fresh Strong profile required")
  const touch = await page.eval<number>("navigator.maxTouchPoints")
  assert.equal(touch > 0, viewport.touch)
  record({ strength: prefs.strength, sound: prefs.sound, touch })
  const posted = await capture("posted", { id: "", create: "posted" }, "Queued")
  await board()
  await capture("planning", { id: posted, quest: { state: "planning" } }, "Planning")
  await board()
  await capture("assignment", { id: posted, quest: { hero: "Sable" } }, "Planning")
  await send({ id: posted, quest: { state: "stopped" } })
  await board()
  const id = await capture("direct-planning", { id: "", create: "planning" }, "Planning")
  const change = (quest: Partial<Quest>) => ({ id, quest })
  const detail = () => open("/harbor/42", `.gq-page[data-quest="${id}"]`)
  const chat = () => open("/harbor/chat", ".gchat .write textarea")
  await detail()
  await capture("working", change({ state: "working" }), "Working")
  const task = (n: number, state: Task["state"]): Write => ({ id, task: {
    id: "part" + n, quest: id, n, title: "Mend plank " + n, brief: "Seal the wood", after: [], state, tries: 1,
  } })
  await send(task(1, "running"))
  await send(task(2, "waiting"))
  await detail()
  await capture("detail-progress", task(1, "done"), "Done")
  await board()
  await capture("board-review", change({ state: "judging" }), "Angel review")
  await chat()
  await wait(`card("${id}")?.dataset.state==="judging"`)
  await page.eval('window.editor=findVisible(".gchat .write textarea"); editor.focus(); editor.select()')
  await page.cdp("Input.insertText", { text: "Keep this draft" })
  await page.eval("editor.setSelectionRange(5,9)")
  await capture("chat-return", {
    ...task(1, "running"),
    quest: { state: "working", findings: [{ n: 1, weight: "must", rounds: [1], open: true, text: "Keep the offline draft" }] },
  }, "Sable is fixing #42")
  check(await page.eval('document.activeElement===editor && editor.value==="Keep my draft" && editor.selectionStart===7 && editor.selectionEnd===7'), "typing after return")
  await detail()
  await capture("waiting", change({ behind: [2] }), "Waiting")
  await detail()
  await capture("blocking", change({ state: "stuck", behind: [], why: "Missing a plank" }), "Stuck")
  await chat()
  await capture("decision", change({ state: "asking" }), "Approve plan for #42")
  await detail()
  await capture("offscreen", { id: "q1", quest: { state: "planning" } }, "Planning", true)

  log.step = width + "-repeat-and-replay"
  await detail()
  await write({ id }) // Unchanged projections may also be suppressed on the server.
  await Bun.sleep(350)
  check(await page.eval("!starts.length && !notices.length"), "duplicate document played")
  await page.eval("hide(true)")
  await send(change({ state: "working" }), true)
  await send(change({ state: "judging" }), true)
  await send(change({ state: "working" }), true)
  check(await page.eval("!starts.length && !notices.length"), "animation while hidden")
  await page.eval("hide(false)")
  await wait(`!!notice("${id}")`)
  await send(change({ state: "judging" }))
  await wait("notices.length>=2", 13000)
  check(await page.eval('notices[0].state==="Working" && notices[1].state==="Angel review" && notices[1].at-notices[0].at>=3950'), "latest replay or caption clock")
  record(await page.eval<object>("({starts,notices,feed})"))

  log.step = width + "-interrupt"
  await board()
  await send(change({ state: "working" }))
  await wait("starts.length>0", 3000).catch(() => check(false, "nothing to interrupt"))
  const scrolled = await page.eval<number>('document.querySelector(".gb-panel").scrollTop=2000; document.querySelector(".gb-panel").scrollTop')
  check(scrolled > 0, "crowded board did not scroll")
  await page.setViewport({ ...viewport, width: width - 12 })
  check(await page.eval(`innerWidth===${width - 12}`), "viewport did not resize")
  await page.eval("hide(true)")
  await Bun.sleep(150)
  check(await page.eval('!overlays().length && !scenes().length && !document.querySelector("[data-reaction],[data-reaction-counter-lit]") && !stats().audio.active'), "scroll/resize/hide left artwork")
  await page.setViewport(viewport)
  await page.eval("hide(false)")
  await quiet()

  log.step = width + "-rapid-post"
  await board()
  await wait("__ichorEffects.stageReady", 15000)
  await shot("before")
  const fast = await send({ id: "", create: "rapid" })
  const arrival = await page.waitFor<Frame>(`(() => {
    const row=boardRow("${fast}")
    const canvas=overlays().find(e=>e.dataset.questId==="${fast}" && e.dataset.reactionKind==="arrival" && !e.dataset.reactionNotice)
    if (row?.dataset.reaction!=="arrival" || document.hidden || !document.hasFocus()) return
    const ink=inkOn(row,canvas)
    return ink>20 && {...snapshot("${fast}",false),arrivalInk:ink}
  })()`, { timeout: 3000, interval: 35, label: log.step + " painted arrival" })
    .catch(error => { check(false, String(error)); return frame(fast) })
  await shot("during")
  await quiet()
  check(await page.eval(`feed.filter(m=>m.id==="${fast}").map(m=>m.state).slice(0,2).join()==="posted,planning" &&
    starts.filter(s=>s.kind==="arrival").length===1 && feed.filter(m=>m.created).length===1`), "immediate claim lost or duplicated arrival")
  record({ arrival, ...await page.eval<object>("({beforeWrite,starts,notices,feed})") })
  log.step = width + "-delivery"
  await send({ id: fast, quest: { state: "going" } })
  await open("/harbor/43", `.gq-page[data-quest="${fast}"][data-state="going"]`)
  if (width !== 390) await wait("__ichorEffects.stageReady", 15000) // Also exercise delivery on a cold stage at 390.
  const earlier = Date.now()
  await capture("delivery", { id: fast, quest: { state: "delivered", ...verified(earlier), built: "Tide checked", look: "https://example.invalid/tide" } }, "Delivered")

  // This paused server ignores automatic receipts. Persist the one the page
  // sent for this finish, so the next scenario can check its own reconnect.
  await wait(`feed.some(m=>m.receipt===${earlier})`)
  await write({ id: fast, feast: earlier })

  log.step = width + "-report"
  await detail()
  await send({ id: "q1", quest: { state: "delivered", ended: Date.now(), report: { short: "Review", text: "Only research", suggests: [] } } })
  await Bun.sleep(700)
  check(await page.eval('!starts.some(s=>s.name==="live" || ["2","5","8"].includes(s.impact)) && !/\\blive\\b/i.test(notice("q1")?.innerText||"")'), "report presented as Live")
  record(await page.eval<object>("({starts,notices,feed})"))

  log.step = width + "-access"
  await login("mem")
  await open("/quarry/board", ".gb-root", "mem")
  await write({ id: project, members: ["mem"] })
  await wait(`feed.some(m=>m.id==="${id}")`)
  await Bun.sleep(450)
  check(await page.eval("!starts.length && !notices.length && !feed.some(m=>m.created)"), "grant celebrated history")
  await open("/harbor/board", ".gb-ftab", "mem")
  await send(change({ state: "judging" }))
  await write({ id: project, members: [] })
  await wait(`feed.some(m=>m.gone && m.id==="${id}")`)
  await write(change({ state: "working" }))
  await Bun.sleep(450)
  check(await page.eval(`!card("${id}") && !notice("${id}") && !overlays().length && !scenes().length && !feed.some(m=>m.id==="${id}"&&m.state==="working")`), "revoked data remained visible")
  record(await page.eval<object>("({starts,notices,feed})"))
  await login("boss")

  log.step = width + "-reconnect"
  await detail()
  if (width === 390) await wait("__ichorEffects.stageReady", 15000)
  await shot("before")
  await page.cdp("Network.enable")
  await page.cdp("Network.setBlockedURLs", { urls: ["*/live?*"] })
  await foreground()
  await page.eval("socket.close()")
  await wait("socket.readyState===3")
  const ended = Date.now()
  await write(change({ state: "delivered", ...verified(ended), built: "Safe harbour", look: "https://example.invalid/harbor" }))
  await page.cdp("Network.setBlockedURLs", { urls: [] })
  await wait("hellos===2", 15000)
  await contact(id)
  const hit = await frame(id)
  await shot("during")
  await quiet()
  await shot("settled")
  const deliveries = () => page.eval<number>(`starts.filter(s=>s.quest==="${id}" && s.impact==="5").length`)
  const first = await deliveries()
  check(await page.eval(`feed.some(m=>m.hello===2 && m.delivered.includes("${id}"))`), "delivery missing from reconnect snapshot")
  check(first === 1 && hit.readable && hit.label === "Delivered" && await page.eval("!feed.some(m=>m.created)"),
    "expected one named delivery on reconnect, saw " + first)
  await page.eval("socket.close()")
  await wait("hellos===3", 15000)
  await Bun.sleep(600)
  check(await deliveries() === first && await page.eval("starts.length===1 && notices.length===1 && !stats().audio.played"),
    "missing or repeated artwork, caption or unexpected sound across reconnects")
  record({ hit, first, ...await page.eval<object>("({starts,notices,feed,hellos,played:stats().played})") })

  // The paused server ignores feast orders. After testing both reconnects with
  // the stale watermark, persist only the receipt the page actually sent.
  const acknowledged = await page.eval<boolean>(`feed.some(m=>m.receipt===${ended})`)
  check(acknowledged, "missing reconnect delivery receipt")
  if (acknowledged) await write({ id, feast: ended })

  let previous = "stopped"
  for (const [strength, reduce, anyway, sound] of [
    ["none", false, false, false], ["calm", false, false, false], ["wild", false, false, false],
    ["strong", true, false, false], ["strong", true, true, true],
  ] as const) {
    log.step = width + "-" + strength + (anyway ? "-override" : "")
    await page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: reduce ? "reduce" : "no-preference" }] })
    await open("/harbor/41", `.gq-page[data-quest="${posted}"][data-state="${previous}"]`)
    check(await page.eval(`feed[0]?.feast===${ended}`), "delivery receipt missing from fresh hello")
    if (sound) await page.eval(`window.AudioContext=class extends AudioContext {
      constructor(...args){super(...args);window.deviceAudio=this}
    }`)
    await page.eval(`setting("${strength}",${sound},${anyway})`)
    await wait(`document.documentElement.dataset.effects==="${strength}" &&
      activity().reduced===${reduce} && (document.documentElement.dataset.motion==="anyway")===${anyway}`)
    // Measure enabled preferences independently of the stage download, as for Working.
    if (strength !== "none") await wait("__ichorEffects.stageReady", 15000)
    if (sound) {
      await foreground()
      await page.press("ArrowLeft")
      await wait("stats().audio.created")
      await page.eval("void deviceAudio.resume()")
      await wait('stats().audio.state==="running"')
      await page.eval("__ichorEffects.resetStats()")
    }
    const state = strength === "none" || strength === "wild" || anyway ? "judging" : "working"
    await send({ id: posted, quest: { state } })
    previous = state
    if (strength === "none") await Bun.sleep(400)
    // Capture the readable state and its artwork in one poll before the still frame expires.
    const hit = strength === "none" ? await frame(posted) : await page.waitFor<Frame>(`(() => {
      const target=card("${posted}")
      if (target?.dataset.state!=="${state}" || !document.hasFocus() || document.hidden) return
      const canvas=overlays().find(e=>e.dataset.questId==="${posted}" && !e.dataset.reactionNotice)
        ?? scenes().find(e=>e.dataset.questId==="${posted}")?.querySelector("canvas")
      if (!box(notice("${posted}")?.querySelector("[data-effect-state]"))) return
      const ink=inkOn(target,canvas)
      return ink>20 && {...snapshot("${posted}",false),reactionInk:ink}
    })()`, { timeout: 3000, interval: 35, label: log.step + " painted preference effect" })
      .catch(error => { check(false, String(error)); return frame(posted) })
    if (strength === "none") check(await page.eval("!starts.length && !notices.length"), "None rendered effects")
    else {
      check(hit.readable && (hit.reaction || hit.scenes.length), "missing enabled effect")
      check((hit.still === "true" || hit.scenes.some(s => s.still === "true") || await page.eval<boolean>("stats().played.some(p=>p.still)")) === (reduce && !anyway), "reduced motion or override")
    }
    await quiet()
    check(await page.eval(`(stats().audio.played>0)===${sound}`), "opt-in audio")
    record({ hit, strength, reduce, anyway, sound, ...await page.eval<object>("({beforeWrite,feed,starts,notices})") })
  }
}

async function run(width: number, chromeBin: string) {
  const log = { step: width + "-setup" }
  const port = freePort(), url = "http://127.0.0.1:" + port
  const home = mkdtempSync(join(tmpdir(), "ichor-reactions-"))
  const ts = fakeTs()
  let app: ReturnType<typeof Bun.spawn> | undefined
  try {
    writeFileSync(join(home, "automation-paused"), "")
    const at = Date.now() - 3600000
    for (const [id, email] of [["boss", owner], ["mem", "mem@example.invalid"]] as const) {
      ts.seed("user", { id, name: id, email, role: id === "boss" ? "owner" : "guest", at, feast: at })
      ts.seedSession({ token: id, user: id, email, via: "ts" })
    }
    for (const name of ["Harbor", "Quarry"]) ts.seed("project", {
      id: name.toLowerCase(), name, url: "https://example.invalid/" + name + ".git", branch: "main",
      live: "https://example.invalid/version", rule: "any", servers: [], push: "ask", members: name === "Quarry" ? ["mem"] : [],
      models: { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" },
    })
    ts.seed("leader", { id: "Sable", project, name: "Sable", field: "pages", avatar: 3, xp: 0, level: 3, delivered: 2, memory: [], skills: [], at })
    for (let n = 1; n <= 40; n++) {
      ts.seed("quest", { id: "q" + n, project, n, title: "Harbor work " + n, goal: "Repair the dock", state: n <= 20 ? "paused" : "stopped", round: 1, at: at - n, ...(n > 20 && { ended: at - n }) })
      ts.seed("message", { id: "m" + n, project, from: "god", text: "Dock report " + n, at: at + n })
    }
    let reply = Promise.withResolvers<Receipt>()
    const server = app = Bun.spawn([process.execPath, import.meta.path, "--server"], {
      cwd: join(import.meta.dir, "../.."), stdout: "ignore", stderr: "inherit",
      env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...ts.env, ICHOR_HOME: home, T3CODE_HOME: join(home, "t3"),
        ICHOR_HOST: "127.0.0.1", ICHOR_ORIGIN: url, ICHOR_PORT: String(port), ICHOR_OWNER: owner, ICHOR_EMPTY: "1" },
      ipc(value) { reply.resolve(value as Receipt) },
    })
    await healthy(url + "/health", server.exited, { maxMs: 45000 })
    assert.equal((await bounded(reply.promise, 8000)).id, "ready")
    const write = async (x: Write) => {
      reply = Promise.withResolvers<Receipt>()
      server.send(x)
      const r = await bounded(reply.promise, 6000)
      assert(!r.error, r.error)
      return r.id
    }
    await withPage({ chromeBin }, async page => {
      try { await bounded(exercise(page, log, width, url, write), 175000) }
      catch (error) {
        const diagnostic = await bounded(page.eval<object>("({path:location.pathname,focused:document.hasFocus(),hidden:document.hidden,beforeWrite:window.beforeWrite,hellos,feed,starts,notices})"), 1200).catch(() => ({}))
        append(log.step, { aborted: true, diagnostic })
        throw Error(log.step + " — " + String(error))
      }
    })
  } finally {
    if (app) {
      app.kill()
      await Promise.race([app.exited, Bun.sleep(1500)])
      if (app.exitCode === null) { app.kill(9); await app.exited }
    }
    await ts.close()
    rmSync(home, { recursive: true, force: true })
  }
}

if (process.argv.includes("--server")) await writer()
else {
  const chrome = findChromium() ?? Bun.which("google-chrome") ?? Bun.which("chromium")
  if (chrome) {
    mkdirSync(dir, { recursive: true })
    // Independent stores, sockets and browser profiles. Keep all widths' evidence
    // even when a sibling fails, within the joined command's four-minute limit.
    const results = await Promise.allSettled([360, 390, 1440].map(width => run(width, chrome)))
    const errors = results.flatMap(r => r.status === "rejected" ? [String(r.reason)] : [])
    append("finished", { errors })
    console.log(join(dir, "manifest.json"), failures)
    assert.deepEqual(errors, [])
    if (mode !== "before") assert.deepEqual(failures, [])
  } else if (process.argv.includes("--require-browser") || mode !== "check") throw Error("Chromium required")
  else console.log("Skipped quest reactions browser check, Chromium unavailable")
}
