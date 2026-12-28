/** Real Effects route and production bundle, isolated owner and WebSocket feed.
 * IMPACT_FULL=1 SHOTS=... records the full matrix for independent inspection. */
import assert from "node:assert/strict"
import { mkdirSync, statSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { fakeLive, god, quest } from "../fake-live.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"
import { MOMENTS } from "../../src/web/effects/types.ts"

const full = process.env.IMPACT_FULL === "1"
const chromeBin = findChromium() ?? Bun.which("google-chrome") ?? Bun.which("chromium")
assert.ok(chromeBin, "Impact preview evidence requires Chrome or Chromium")
if (full) assert.ok(process.env.SHOTS, "Set SHOTS to a writable evidence directory")
const dir = resolve(process.env.SHOTS || ".", "impact-preview")
if (full) mkdirSync(dir, { recursive: true })

const names = ["board-task", "board-release", "board-live", "quest-angel", "quest-return", "quest-live", "chat-task", "chat-release", "chat-live"]
const targets = [".gb-row-bar", ".gb-row", ".gb-win-item", ".gq-head-status", ".gq-head-status", ".jf-victory-hero", ".gchat-qrow-end", ".gchat-qcard", ".gchat-live-mark"]
const contact = [945, 1330, 1775, 820, 340, 1120, 1030, 1520, 1140]
const frames: object[] = []
const sample = (i: number) => `[data-impact-sample="${i}"]`
const button = (text: string) => `[...document.querySelectorAll('.fx-page button')].find(b=>b.textContent.trim()===${JSON.stringify(text)})`
const play = button("Play all"), stop = button("Stop")
const idle = `!document.querySelector('.effect-scene,.impact-overlay,.tap-answer,[data-preview-phase="playing"],.fx-row[data-on]') &&
  !__ichorEffects.status().playing && !__ichorEffects.status().queued && !__ichorEffects.status().audio.active && !(${stop})`

// Give React its normal task queue. Only advance animation time on request, so
// PNG encoding can't skip either a brief contact or a whole Play all entry.
const clock = String.raw`(() => {
  let time=performance.now(), id=0
  const jobs=new Map(), raf=new Map()
  const cancel=window.cancelAnimationFrame.bind(window), clear=window.clearTimeout.bind(window)
  performance.now=()=>time
  window.requestAnimationFrame=fn=>{ raf.set(--id,fn); return id }
  window.cancelAnimationFrame=n=>{ if(!raf.delete(n)) cancel(n) }
  window.setTimeout=(fn,ms=0,...args)=>{ jobs.set(--id,{due:time+ms,run:()=>fn(...args)}); return id }
  window.clearTimeout=n=>{ if(!jobs.delete(n)) clear(n) }
  window.pendingPreview=()=>({frames:raf.size,timers:[...jobs.values()].map(j=>j.due-time)})
  window.tick=(ms=40)=>{
    time+=ms
    const batch=[...raf]
    for(const [n,j] of [...jobs]) if(j.due<=time && jobs.delete(n)) j.run()
    for(const [n,fn] of batch) if(raf.delete(n)) fn(time)
  }
  window.advance=ms=>{ while(ms>0){ tick(Math.min(50,ms)); ms-=50 } }
})()`

const probes = String.raw`
  window.q=s=>document.querySelector(s)
  window.preview=()=>q('[data-preview-index]')
  window.phase=()=>preview()?.dataset.previewPhase
  window.badges=()=>[...document.querySelectorAll('[data-nav="inbox"]')].filter(b=>!b.closest('.fx-page') && b.getBoundingClientRect().width)
  window.alerts=[]
  if(window.Notification) window.Notification=new Proxy(Notification,{construct(){ alerts.push("notification"); throw Error("preview notification") }})
  if(window.ServiceWorkerRegistration) ServiceWorkerRegistration.prototype.showNotification=async()=>{ alerts.push("push") }
  window.snapshot=()=>({
    // The foreground heartbeat in effects/back.ts runs every 30 seconds
    // independently of playback, including during slow screenshot encoding.
    met:__ichorEffects.met(), counts:[...document.querySelectorAll('.fx-count,.fx-lists section > p.dim')].map(e=>e.innerText),
    local:{...localStorage,"effects-here":undefined}, session:{...sessionStorage}, alerts,
    badges:badges().map(e=>e.outerHTML),
    notices:[...document.querySelectorAll('.effect-live-status,.effect-captions,.inbox-moment')].map(e=>e.innerText)
  })
  window.ink=(canvas,root)=>{
    if(!canvas?.width || !canvas.height || !canvas.checkVisibility({opacityProperty:true,visibilityProperty:true})) return 0
    const r=canvas.getBoundingClientRect(), box=root.getBoundingClientRect()
    const data=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data
    const global=badges().map(b=>b.getBoundingClientRect())
    let pixels=0
    for(let i=3;i<data.length;i+=4) {
      if(data[i]<55 || Math.max(data[i-1],data[i-2],data[i-3])<125) continue
      const n=i>>2,x=r.left+(n%canvas.width)*r.width/canvas.width,y=r.top+Math.floor(n/canvas.width)*r.height/canvas.height
      if(global.some(b=>x>=b.left&&x<b.right&&y>=b.top&&y<b.bottom)) throw Error("paint over real Inbox")
      if(x>=box.left&&x<box.right&&y>=box.top&&y<box.bottom&&x>=0&&x<innerWidth&&y>=0&&y<innerHeight) pixels++
    }
    return pixels
  }
`

async function press(page: Page, expr: string) {
  const point = await page.eval<{x:number;y:number;touch:boolean}>(`(() => {
    const e=(${expr})
    if(!e) throw Error('Missing control')
    e.scrollIntoView({block:'center',behavior:'instant'})
    const r=e.getBoundingClientRect(), x=r.left+r.width/2,y=r.top+r.height/2
    if(r.height<43.5||r.left<0||r.right>innerWidth+1||!e.contains(document.elementFromPoint(x,y)))
      throw Error('Covered or small: '+e.innerText+' '+JSON.stringify(r))
    return {x,y,touch:navigator.maxTouchPoints>0}
  })()`)
  if (point.touch) await page.tap(point)
  else for (const type of ["mousePressed","mouseReleased"])
    await page.cdp("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, button: "left", clickCount: 1 })
}

async function matrix(page: Page, width: number) {
  const labels = await page.eval<string[]>(`Array.from({length:9},(_,i)=>{
    const row=q('[data-impact-sample="'+i+'"]')
    return row?.querySelector('.fx-words b')?.innerText || row?.innerText.split('\\n')[0]
  })`)
  assert.ok(labels.every(Boolean), JSON.stringify(labels))
  assert.equal(new Set(labels).size, 9)
  const shot = async (key: string, evidence: object = {}) => {
    if (!full) return
    const file = resolve(dir, `${width}-${key}.png`)
    await page.shot(file)
    assert.ok(statSync(file).size > 1000, file)
    frames.push({ width, key, file, ...evidence })
  }
  // Poll in virtual frames, giving queued commits a turn between evaluations.
  async function until(condition: string) {
    for (let i=0; i<160; i++) {
      if (await page.eval(`(() => { if(${condition}) return true; tick(); return false })()`)) return
    }
    throw Error(`No ${condition} at ${width}: `+await page.eval(`JSON.stringify([phase(),preview()?.dataset,q('#effect')?.dataset,pendingPreview()])`))
  }
  const advance = (ms: number) => page.eval(`advance(${ms})`)
  const results: string[] = []
  async function scene(i: number, family: "single"|"all") {
    const key = family+"-"+i+"-"+names[i]
    const at = `preview()?.dataset.previewIndex==='${i}'`
    const read = () => page.eval<string>(`(() => {
      const root=preview(), target=root.querySelector('${targets[i]}'), r=target.getBoundingClientRect()
      const end=q('.tabbar')?.getBoundingClientRect()
      if(!r.width||!r.height||r.left<0||r.right>innerWidth+1||r.top<0||r.bottom>(end?.height?end.top:innerHeight)+1||
        document.documentElement.scrollWidth>innerWidth||q('.page').scrollWidth>q('.page').clientWidth+1)
        throw Error('Clipped ${key}: '+JSON.stringify(r))
      return target.innerText
    })()`)
    let before = ""
    if (family==="single") {
      // React can commit Before and Playing in the same paint. Interrupting
      // with a motion sample exposes the unanimated card for comparison.
      await until(`${at} && phase()==='playing'`)
      await press(page, "q('.fx-look').closest('button')")
      await until(`${at} && phase()==='before' && !q('.impact-overlay')`)
      await page.eval(`q('${sample(i)}').scrollIntoView({block:'center',behavior:'instant'})`)
      before = await read()
      await shot(key+"-baseline", { before })
      await press(page, `q('${sample(i)}')`)
    }
    await until(`${at} && phase()==='playing' && q('.impact-overlay')`)
    if (family==="all") assert.equal(await read(), results[i], key+" target")
    await advance(1)
    await advance(contact[i]!)
    const active = await page.eval<{pixels:number;label:string;overlays:number}>(`({
      pixels:ink(q('.impact-overlay'),preview()),label:q('.fx-stage').innerText,
      overlays:document.querySelectorAll('.impact-overlay').length
    })`)
    assert.equal(active.overlays, 1)
    assert.ok(active.pixels >= 40 && active.label.includes(labels[i]!), key+" "+JSON.stringify(active))
    await shot(key+"-active", active)
    if (i===7) {
      // The route to Inbox arrives well after the decision opens.
      await advance(600)
      await page.eval("ink(q('.impact-overlay'),preview())")
    }
    if (family==="all") return
    await until(`${at} && phase()==='result' && !q('.impact-overlay')`)
    const after = await read()
    assert.ok(before && after && before!==after, key+" unchanged target "+after)
    results.push(after)
    await shot(key+"-settled", { after })
  }

  await page.eval(clock)
  for (let i=0;i<9;i++) {
    await press(page, `q('${sample(i)}')`)
    await scene(i,"single")
  }
  await until(idle)
  await page.eval(`window.orderSeen=[]
    window.observeOrder=new MutationObserver(records=>{
      for(const r of records) for(const e of r.addedNodes) {
        if(e.matches?.('.impact-overlay')) orderSeen.push(Number(preview().dataset.previewIndex))
        if(e.matches?.('.effect-scene')) orderSeen.push(e.dataset.name)
      }
    })
    observeOrder.observe(document.documentElement,{childList:true})`)
  await page.eval(`(${play}).scrollIntoView({block:'center',behavior:'instant'})`)
  await shot("all-baseline")
  await press(page,play)
  for (let i=0;i<9;i++) await scene(i,"all")
  for (const m of MOMENTS) {
    await until(`q('#effect')?.dataset.name==='${m.name}'`)
    await advance(500)
    const pixels = await page.eval<number>(`ink(q('#effect canvas'),q('.sample-plate'))`)
    assert.ok(pixels>10, m.name+" empty in Play all")
    await shot("all-moment-"+m.name,{pixels})
  }
  await until(idle)
  const order = await page.eval("observeOrder.disconnect(); orderSeen")
  assert.deepEqual(order,[0,1,2,3,4,5,6,7,8,...MOMENTS.map(m=>m.name)])
  await shot("all-settled",{order})
  assert.equal(await page.eval("__ichorEffects.status().audio.played"),0)

  // Stop in both halves of the sequence, then run past the next deadline.
  for (const family of ["impact","moment"]) {
    await press(page,play)
    await until(`phase()==='playing' && q('.impact-overlay')`)
    if (family==="moment") {
      for (let i=0;i<9;i++) {
        await until(`preview()?.dataset.previewIndex==='${i}' && phase()==='playing'`)
        await advance(1500)
      }
      await until("q('#effect canvas')")
    }
    await press(page,stop)
    await until(idle)
    await advance(300)
    assert.deepEqual(await page.eval("pendingPreview()"), {frames:0,timers:[]}, "Stop left scheduled work")
    await advance(7000)
    assert.ok(await page.eval(idle), "Stop resumed "+family)
    assert.deepEqual(await page.eval("pendingPreview()"), {frames:0,timers:[]})
  }
}

type Feed = Awaited<ReturnType<typeof fakeLive>>
async function lifecycle(page: Page, live: Feed) {
  // Fresh document restores the browser's own animation and audio clocks.
  await page.reload()
  await ready(page)
  const unchanged = () => page.eval(`(() => {
    const s=snapshot()
    delete s.local.effects
    return s
  })()`)
  const baseline = await unchanged()
  const orders = structuredClone(live.orders)
  const run = async (i: number) => {
    await press(page,`q('${sample(i)}')`)
    await page.waitFor(`preview()?.dataset.previewIndex==='${i}' && phase()==='playing' &&
      document.querySelectorAll('.impact-overlay').length===1`, {label:names[i]})
  }
  for (const strength of ["Calm","Wild","Strong"]) {
    await press(page,button(strength))
    assert.ok(await page.eval(`(${button(strength)}).getAttribute('aria-pressed')==='true'`))
    await run(0)
    await page.waitFor("ink(q('.impact-overlay'),preview())>40",{label:strength})
  }
  await run(7)
  await run(3)
  await run(8)
  await page.waitFor(idle)
  assert.equal(await page.eval("preview().dataset.previewIndex"),"8")
  await press(page,button("None"))
  await press(page,`q('${sample(4)}')`)
  await page.waitFor(`/none|off/i.test(q('.fx-note').innerText) && preview()?.dataset.previewIndex==='4'`)
  assert.ok(await page.eval(`!q('.impact-overlay') && JSON.parse(localStorage.effects).strength==='none'`))
  await press(page,button("Strong"))
  await page.cdp("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"reduce"}]})
  await page.waitFor("!!q('.fx-notice')")
  await press(page,`q('${sample(1)}')`)
  await page.waitFor(`/less motion|still|reduced/i.test(q('.fx-note').innerText) && preview()?.dataset.previewIndex==='1'`)
  assert.ok(await page.eval("!q('.impact-overlay') && !document.documentElement.dataset.motion"))
  assert.deepEqual(await unchanged(),baseline,"strength changes or rapid samples changed unrelated state")
  // The real override button has its own counted tap. Keep it outside the
  // preview comparison and take a fresh reading for the audible sample.
  await press(page,button("Show effects anyway"))
  await page.waitFor("document.documentElement.dataset.motion==='anyway' && !!q('#effect')")
  await run(6)
  await page.waitFor("ink(q('.impact-overlay'),preview())>40")
  assert.equal(await page.eval("__ichorEffects.status().audio.played"),0)
  await press(page,"q('.fx-sound')")
  await page.waitFor("q('.fx-sound input').checked && __ichorEffects.status().audio.played>0 && !__ichorEffects.status().audio.active")
  const soundBaseline = await page.eval("__ichorEffects.met()")
  const played = await page.eval<number>("__ichorEffects.status().audio.played")
  await press(page,play)
  await page.waitFor(`__ichorEffects.status().audio.played>${played} && __ichorEffects.status().audio.active`,{interval:15})
  await press(page,stop)
  await page.waitFor(idle+" && __ichorEffects.status().audio.state!=='running'")
  await press(page,"q('.fx-sound')")
  assert.deepEqual(await page.eval("__ichorEffects.met()"),soundBaseline,"audio preview counted as met")
  assert.deepEqual(live.orders,orders,"preview sent an order")
  await run(7)
  await page.eval(`Object.defineProperty(document,'hidden',{configurable:true,value:true})
    document.dispatchEvent(new Event('visibilitychange'))`)
  await page.waitFor(idle)
  await page.eval("delete document.hidden; document.dispatchEvent(new Event('visibilitychange'))")
  await run(2)
  await press(page,`q('[aria-label="Back to the settings"]')`)
  await page.waitFor(`!!q('.st-main') && !q('.fx-page') && ${idle}`)
  // Settings Back can push a new route. Return via the same public URL.
  await page.goto(live.url+"/?priority=1#settings/effects")
  await ready(page)
  await press(page,play)
  await page.waitFor("!!q('.impact-overlay')")
  live.change("quest","q42",{state:"judging"})
  await page.waitFor(`!q('.impact-overlay') && !(${stop}) && /real|priority/i.test(q('.fx-note').innerText)
    && /Angel/i.test(q('.effect-captions').innerText+q('.effect-live-status').innerText)`,{label:"live Angel update preempts Play all"})
}

async function ready(page: Page) {
  await page.waitFor("!!q('.fx-lists') && !!window.__ichorEffects && document.hasFocus()",{timeout:15000})
  assert.equal(await page.eval("document.querySelectorAll('[data-impact-sample]').length"),9,"Expected nine contextual scenes")
  await page.waitFor("document.fonts.status==='loaded'")
}

async function check(width: number) {
  const mobile = width<1000
  const live = await fakeLive({
    project:[god("Lantern")],
    quest:[quest(42,"Lantern","working",{events:[{at:Date.now(),what:"posted"}]})],
  })
  try {
    await withPage({chromeBin:chromeBin!,viewport:{width,height:mobile?width===360?640:844:900,mobile,touch:mobile,scale:1}},async page=>{
      await page.cdp("Page.addScriptToEvaluateOnNewDocument",{source:probes})
      await page.goto(live.url+"/#settings/effects")
      await ready(page)
      assert.ok(await page.eval(`innerWidth===${width} && (navigator.maxTouchPoints>0)===${mobile}`))
      assert.ok(await page.eval(`q('.fx-lists').innerText.includes('1 things happened in your quests')`))
      const state = async () => ({
        browser:await page.eval("snapshot()"),
        workspace:structuredClone({quest:live.get("quest","q42"),user:live.get("user","me"),orders:live.orders}),
      })
      const before = await state()
      await matrix(page,width)
      assert.deepEqual(await state(),before,`${width}: samples changed live data, counters, notifications, receipts, orders or storage`)
      await lifecycle(page,live)
      console.log(width,"px: 9 individual scenes, Play all, cancellation, preferences, sound, isolation and live priority")
    })
  } finally { live.close() }
}

for (const width of full?[360,390,1440]:[390]) await check(width)
if (full) {
  assert.equal(frames.length,3*(9*3+9+MOMENTS.length+2))
  const manifest = resolve(dir,"manifest.json")
  writeFileSync(manifest,JSON.stringify(frames,null,2)+"\n")
  console.log(frames.length,"frames",manifest)
}
