/** bun deploy/tests/adaptive-page.ts --require-browser --engines chromium,webkit */
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Message, Quest } from "../../src/types.ts"
import type { PlanDraft } from "../../src/plan-draft.ts"
import { byKey, project } from "../made-up.ts"
import { startIchor, type IchorApp } from "../page.ts"
import { ChromiumBrowser, WebKitBrowser, findChromium, findWebKit, type PageHandle } from "../phone.ts"
import { withPhoneLifecycle } from "../phone-lifecycle.ts"
import { layouts, pageWish, script, surfaces } from "./adaptive-fixtures.ts"

const arg = process.argv.indexOf("--engines")
const engines = arg < 0 ? ["chromium", "webkit"] : (process.argv[arg + 1] ?? "").split(",")
assert.ok(engines.every(e => e === "chromium" || e === "webkit"))
const required = process.argv.includes("--require-browser")
const dir = process.env.ICHOR_ADAPTIVE_SHOTS ?? join(process.env.HOME!, "ichor/shots/adaptive")
const owner = { id: "owner", role: "owner", name: "Owner", email: "owner@example.com", at: 1 }
const chat = "#w/lantern/chat"
const json = JSON.stringify
const node = (css: string) => `document.querySelector(${json(css)})`
const button = (root: string, text: string) =>
  `[...(${root}).querySelectorAll('button')].find(b=>b.textContent.includes(${json(text)}) && b.getClientRects().length)`

async function eventually(label: string, observed: () => unknown) {
  for (let end = Date.now() + 12000; Date.now() < end; ) {
    if (observed()) return
    await Bun.sleep(40)
  }
  throw Error("Missing persisted " + label)
}

async function tap(page: PageHandle, el: string) {
  await page.waitFor(`(()=>{const e=${el};return e && !e.disabled && e.getClientRects().length})()`, el, 12000)
  // Chat may restore its scroll anchor during reflow. Retry positioning only, never the tap.
  const point = () => page.eval<[number, number, boolean, boolean]>(`(()=>{
    const e=${el}, r=e.getBoundingClientRect()
    const x=Math.round(r.x+r.width/2), y=Math.round(r.y+r.height/2)
    return [x,y,innerWidth<600,!e.disabled && e.contains(document.elementFromPoint(x,y))]
  })()`)
  for (let attempt = 0; attempt < 3; attempt++) {
    await page.eval(`(${el}).scrollIntoView({block:'center',behavior:'instant'})`)
    await Bun.sleep(75)
    const start = await point()
    if (start[2]) {
      // A delay alone doesn't guarantee a painted scroll on either touch engine.
      // Poll a flag because WPE evaluates without awaiting promises.
      await page.eval(`window.tapReady=false; requestAnimationFrame(() =>
        requestAnimationFrame(() => { window.tapReady=true }))`)
    }
    await Bun.sleep(75)
    if (start[2]) await page.waitFor("window.tapReady", "paint after mobile scroll")
    const [x, y, mobile, clear] = await point()
    if (!clear || !start[3] || x !== start[0] || y !== start[1]) continue
    if (mobile) await page.touchTap!(x, y)
    else await page.eval(`(()=>{const e=${el};e.focus({preventScroll:true});e.click()})()`)
    return
  }
  throw Error("Covered or moving tap target: " + el)
}

async function fill(page: PageHandle, field: string, text: string) {
  await tap(page, field)
  await page.waitFor(`document.activeElement === ${field}`, "input focus")
  await page.eval(`(()=>{
    const e=${field}
    if(innerWidth<600 && parseFloat(getComputedStyle(e).fontSize)<16) throw Error('Input would zoom')
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(e,${json(text)})
    e.dispatchEvent(new Event('input',{bubbles:true}))
    e.setSelectionRange(1,4)
  })()`)
  await page.waitFor(`(${field}).value===${json(text)}`, "entered words")
}

async function exercise(app: IchorApp, page: PageHandle, width: number) {
  const height = width === 360 ? 740 : 844
  await page.setViewport(width, height, "dark", false, width < 600)
  await page.setCookie("ichor", "adaptive", app.url)
  let serial = 0
  const open = async (hash: string) => {
    const query = "?adaptive=" + ++serial
    await page.navigate(app.url + "/" + query + hash)
    await page.waitFor(`window.__phoneURL===${json(app.url + "/" + query + hash)} && document.readyState!=='loading'`, hash)
  }
  const messages = () => app.ts.docs<Message>("message")
  const questions = () => app.ts.get<Quest>("quest", "example")?.questions ?? []
  const plans = () => app.ts.privateRows<PlanDraft>("planning")
  const planOpen = node(".gchat [data-plan-open=lantern]")
  const sendChat = async (text: string) => {
    await fill(page, node(".gchat .write textarea"), text)
    await tap(page, node(".gchat .write .send"))
    await eventually("chat note", () => messages().some(m => m.text === text && m.by === owner.id && !m.re))
  }
  await open("#w/lantern/quest/example")
  const approval = node('.gask[data-kind="approval"]')
  await page.waitFor(`!!(${approval})`, "protected permission request")
  assert.ok(await page.eval(`(()=>{
    const card=${approval}
    return !![...card.querySelectorAll("button")].find(b=>b.textContent.includes("Try again")) &&
      !card.querySelector('textarea,[aria-pressed],.gask-choice,[data-question-options]')
  })()`))
  await open(chat)
  await sendChat("Good morning from the reading room")
  assert.equal(messages().find(m => m.text === "Good morning from the reading room")?.conversationAnswer, undefined)

  for (let i = 0; i < surfaces.length * layouts.length; i++) {
    const surface = surfaces[Math.floor(i / 3)]!
    const request = pageWish(i), f = script(request)
    const plan = surface === "plan", quest = surface === "quest"
    const marker = "example " + i + "?"
    const route = quest ? "#w/lantern/quest/example" : surface === "inbox" ? "#inbox" : chat
    const root = plan ? node(".brainstorm") :
      `[...document.querySelectorAll('.gask[data-state=open]')].find(e=>e.textContent.includes(${json(marker)}))`
    const choice = (label: string) => `(${root}).querySelector(${json('[data-option-btn="' + label + '"]')})`
    const first = choice(f.labels[0]!), last = choice(f.labels.at(-1)!)
    const ready = async (writing = false) => {
      await page.waitFor(`(${root}) && (${last}) && (${writing} || !(${last}).disabled)`, surface + " " + request, 18000)
      await Bun.sleep(180)
    }
    const restore = async () => {
      await open(route)
      if (plan) {
        await tap(page, planOpen)
        await tap(page, node(".brainstorm details summary"))
        await tap(page, button(node(".brainstorm"), request))
      }
      await ready(f.layout === "comparison")
    }
    await open(chat)
    const initialMessages = messages().length
    if (plan) {
      await tap(page, planOpen)
      await fill(page, node(".brainstorm textarea"), request)
      await tap(page, node(".brain-send"))
    } else {
      await sendChat(request)
      await eventually("scripted question " + i, () => quest
        ? questions().some(q => q.parts[0]?.text.includes(marker))
        : messages().some(m => m.asks && m.text.includes(marker)))
      if (surface !== "chat") await open(route)
      else if (width < 600) {
        // Send refocuses the composer. Restore the phone tab bar before measuring
        // choices so blur cannot move the target between touch and click in WebKit.
        await page.eval(`document.querySelector(".gchat .write textarea")?.blur()`)
        await page.waitFor(`!document.querySelector(".app[data-chat-focus]")`, "chat composer dismissed")
      }
    }
    await ready()
    const target = messages().find(m => m.asks && m.text.includes(marker))
    const question = questions().find(q => q.parts[0]?.text.includes(marker))
    const planFor = () => plans().find(p => p.turns[0]?.text === request)
    const answers = () => messages().filter(m => m.from === "you" && m.re?.message === target?.id)
    if (!plan && !quest) assert.ok(target)
    if (plan) {
      const options = planFor()?.turns[0]?.reply?.choices
      assert.ok(options)
      // Let the pre-adaptive app exercise real chat choices before loading this planner check.
      const { questionLayout } = await import("../../src/question-options.ts")
      assert.equal(questionLayout(options), f.layout)
    }
    await page.eval(`(()=>{
      const root=${root}, labels=${json(f.labels)}, layout=${json(f.layout)}
      if(window.adaptiveBad || document.querySelector('#forged') ||
        window.__phoneErrors.some(e=>e.includes('adaptive-tracker')) ||
        performance.getEntriesByType('resource').some(r=>r.name.includes('adaptive-tracker')) ||
        root.querySelector('iframe,script,img[src*="adaptive-tracker"],[onerror]')) throw Error('Active content')
      const heading=root.querySelector('.gask-text,.brain-question')
      if(!heading?.getClientRects().length || !heading.innerText.includes(${json(f.subject)}) ||
        !heading.innerText.includes('style') || heading.innerText.includes('Fake choice')) throw Error('Hidden or unsafe question')
      if(![...heading.querySelectorAll('strong,b')].some(e=>e.textContent===${json(f.subject)}) ||
         ![...heading.querySelectorAll('em,i')].some(e=>e.textContent==='style')) throw Error('Missing Markdown or HTML')
      if(!/recommended|suggested/i.test(root.innerText)) throw Error('Recommendation missing')
      const buttons=[...root.querySelectorAll('button')].filter(e=>e.getClientRects().length)
      const choices=labels.map(label=>buttons.find(b=>b.dataset.optionBtn===label))
      if(choices.includes(undefined)||new Set(choices).size!==labels.length) throw Error('Incomplete choices')
      if(document.documentElement.scrollWidth>innerWidth+1 || innerWidth!==${width}) throw Error('Viewport overflow')
      for(const b of choices){
        const r=b.getBoundingClientRect()
        if(r.left < -1 || r.right>innerWidth+1 || r.height<43.9 || b.scrollWidth>b.clientWidth+1)
          throw Error('Clipped choice: '+b.outerHTML.slice(0,200))
      }
      const style=[root,...root.querySelectorAll('*')].map(e=>getComputedStyle(e).backgroundColor)
      const swatch=style.includes('rgb(34, 68, 102)')
      const samples=choices.map(b=>[...b.querySelectorAll('.gqopt-sample strong')].find(e=>
        e.getClientRects().length && b.innerText.includes(e.textContent) && !labels.includes(e.textContent.trim()) && !/suggested|recommended/i.test(e.textContent))?.textContent)
      if(${f.samples} && (swatch || samples.some(s=>!s) || new Set(samples).size!==9 ||
        !samples.includes('Next decision') || !samples.includes('Keep on top') ||
        choices.some(b=>b.querySelector('a,input,button,img,iframe,script,[onclick]'))))
        throw Error('Missing or unsafe formatted Inbox previews: '+JSON.stringify(samples))
      const gallery=swatch || (samples.every(Boolean) && new Set(samples).size===labels.length)
      const comparison=root.querySelector('[data-layout="comparison"]')!==null
      if(comparison) choices.forEach((b,i)=>{
        const cells=[...b.closest('.gqopt-item').querySelectorAll('.gqopt-compare-items')]
        if(cells.length!==2 || cells.some(c=>!c.getClientRects().length) ||
          cells[0].innerText.trim()!=='Shows '+(i+2)+' lines' || cells[1].innerText.trim()!=='Needs '+(i+2)+' pages')
          throw Error('Wrong trade-offs for '+labels[i])
      })
      if(gallery!==(layout==='gallery') || comparison!==(layout==='comparison')) throw Error('Wrong layout: '+layout)
      ;(${first}).scrollIntoView({behavior:'instant',block:'center'})
    })()`)
    await Bun.sleep(120)
    const shot = join(dir, [page.engine, width, surface, f.layout].join("-") + ".png")
    writeFileSync(shot, await (page.screenshot ?? page.picture)!())
    let expected = f.labels.at(-1)!
    if (f.multi) {
      // Only Plan first sends selections in displayed order. Other surfaces preserve tap order across reload.
      const pick = `${page.engine} ${width} ${surface} last pick ${expected}`
      if (width < 600) {
        await page.eval(`document.addEventListener("click", event => {
          window.lastPickHit = event.isTrusted && (${last}).contains(event.target)
        }, {capture:true,once:true})`)
      }
      await tap(page, last)
      if (width < 600) {
        await page.waitFor("window.lastPickHit !== undefined", pick + " click after one touch")
        assert.equal(await page.eval("window.lastPickHit"), true, pick + " trusted click on target")
      }
      await page.waitFor(`(${last}).getAttribute('aria-pressed')==='true'`, pick)
      await restore()
      assert.equal(await page.eval(`(${last}).getAttribute('aria-pressed')`), "true", "reload lost pick")
      await tap(page, first)
      await page.waitFor(`(${first}).getAttribute('aria-pressed')==='true'`, "first pick")
      expected = plan ? f.labels[0] + ", " + expected : expected + ", " + f.labels[0]
      if (plan) assert.equal(planFor()?.turns.length, 1)
      else if (quest) assert.equal(questions().find(q => q.id === question?.id)?.state, "open")
      else assert.equal(answers().length, 0)
      await tap(page, plan
        ? button(root, "Send 2 selected")
        : `(${root}).querySelector('[data-question-actions] [aria-label="Send selected answers"], [aria-label="Send selected answers"]')`)
    } else if (f.layout === "comparison") {
      expected = "Try a quieter reading room " + i
      const field = `(${root}).querySelector('textarea')`
      await fill(page, field, expected)
      if (width < 600) {
        await page.setFakeVisualViewport!(420)
        await Bun.sleep(200)
        assert.ok(await page.eval(`document.activeElement===(${field}) && (${field}).selectionStart===1 && (${field}).selectionEnd===4`))
        await page.setFakeVisualViewport!(null)
      }
      await restore()
      await page.waitFor(`(${field})?.value===${json(expected)}`, "restored written reply")
      await tap(page, plan ? node(".brain-send") : `(${root}).querySelector('form button[type=submit]')`)
    } else {
      if (i === 0) {
        // Interrupt exactly the outgoing reply. Keep the real socket reconnect,
        // hello reconciliation, outbox replay and server acknowledgement.
        await page.eval(`(()=>{
          if (innerWidth < 600) {
            // Resolve the live button at dispatch, even if chat replaced the
            // node between installing the socket probe and positioning the tap.
            document.addEventListener("click", event => {
              const button=event.target.closest("[data-option-btn]")
              window.choiceTapped=event.isTrusted &&
                button?.closest(".gask")?.dataset.question===${json("god:" + target!.id)} &&
                button.dataset.optionBtn===${json(f.labels.at(-1))}
            }, {capture:true,once:true})
          }
          const send=WebSocket.prototype.send
          let dropped
          WebSocket.prototype.send=function(raw) {
            const frame=typeof raw==='string' && raw.startsWith('{') ? JSON.parse(raw) : {}
            if(frame.order==='say' && frame.re?.message===${json(target!.id)}) {
              if(!dropped) {
                dropped=this
                window.interrupted=frame.id
                this.close()
                return
              }
              WebSocket.prototype.send=send
              window.replayed=this!==dropped && frame.id===window.interrupted
            }
            return send.call(this,raw)
          }
        })()`)
      }
      await tap(page, last)
      if (i === 0) {
        if (width < 600) {
          await page.waitFor("window.choiceTapped !== undefined", "chat click after one touch")
          assert.equal(await page.eval("window.choiceTapped"), true, "trusted tap on the last chat choice")
        }
        await page.waitFor("window.interrupted", "first chat tap interrupted the outgoing reply")
        await page.waitFor("window.replayed", "same reply replayed on a new socket")
      }
    }
    if (plan) {
      await eventually("private continuation", () => planFor()?.turns[1]?.reply?.text === "Private continuation")
      const d = planFor()!
      assert.equal(d.by, owner.id)
      assert.equal(d.turns.length, 2)
      assert.equal(d.turns[1]?.text, expected)
      assert.ok(!d.quests && !d.starting)
      assert.equal(messages().length, initialMessages)
    } else if (quest) {
      assert.ok(question)
      await eventually("quest delivery", () => questions().find(q => q.id === question.id)?.sent)
      const accepted = questions().find(q => q.id === question.id)!
      assert.equal(accepted.answer, expected)
      assert.equal(accepted.by, "owner")
      assert.equal(accepted.answerActions?.length, 1)
      await eventually("authenticated owner receipt", () => app.ts.privateRows("owner_receipts").some(r =>
        r.id === accepted.answerActions![0] && r.actor === owner.id && r.question === question.id && r.project === project.id))
      const receipts = readFileSync(join(app.homeDir, "receipts"), "utf8").trim().split("\n")
        .map(line => JSON.parse(line)).filter(r => r.id === question.id)
      assert.deepEqual(receipts, [{ id: question.id, thread: question.thread, text: expected }])
    } else {
      await eventually("accepted message", () => answers().length)
      const a = answers()[0]!
      assert.equal(a.text, expected)
      assert.equal(a.by, owner.id)
      assert.equal(a.project, project.id)
      assert.deepEqual(a.conversationAnswer, { name: owner.name, role: "global-owner" })
      await page.waitFor(`!(localStorage.getItem('ichor.outbox')||'').includes(${json(a.id)})`, "acknowledged outbox reply")
      if (i === 0) {
        assert.equal(await page.eval("window.interrupted"), a.id)
        await open(chat)
        await page.waitFor(`!!document.querySelector('[data-conversation-answer="global-owner"]')`, "replayed attribution")
      }
      assert.equal(answers().length, 1)
    }
    if (f.multi) {
      await page.waitFor(plan
        ? `Object.keys(localStorage).every(k=>!k.startsWith('${json(["plan", owner.id]).slice(0, -1)},"picks ') ||
            !localStorage.getItem(k).includes(${json(f.labels[0])}))`
        : `Object.keys(sessionStorage).every(k=>
        !/^ichor:(selection|qpicks):/.test(k) || !sessionStorage.getItem(k).includes(${json(f.labels[0])}))`,
        "cleared picks after confirmed completion")
    }
    assert.equal(questions().find(q => q.id === "permission")?.state, "open")
    assert.equal(app.ts.docs("quest").length, 1, "Unexpected Start")
    console.log(page.engine, width, surface, f.layout, f.labels.length, request, "accepted once by", owner.id, json(expected), shot)
  }
}

await withPhoneLifecycle(async life => {
  for (const engine of engines) {
    const bin = engine === "webkit" ? findWebKit().bin : findChromium()
    if (!bin) {
      if (required) throw Error("Required engine unavailable: " + engine)
      console.log("Skipping unavailable engine", engine)
      continue
    }
    mkdirSync(dir, { recursive: true })
    const browser = engine === "webkit" ? await WebKitBrowser.launch(bin, life) : await ChromiumBrowser.launch(bin, life.temp(), life)
    try {
      for (const width of [360, 390, 1440]) {
        let hits = 0
        const tracker = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { hits++; return new Response("unexpected") } })
        try {
          const app = await startIchor({
            entry: "deploy/adaptive-agent.ts", env: { ADAPTIVE_TRACKER: "http://localhost:" + tracker.port + "/adaptive-tracker" },
            docs: [{ kind: "user", doc: owner }, { kind: "project", doc: project },
              { kind: "quest", doc: { ...byKey.question_choices!, id: "example", questions: [{
                ...byKey.question_choices!.questions![0]!, id: "permission", kind: "approval", thread: "permission",
                parts: [{ text: "A permission is pending.", choices: ["Try again"] }],
              }] } }],
            sessions: [{ token: "adaptive", user: owner.id, email: owner.email }],
          })
          try {
            const page = await browser.newPage()
            try { await exercise(app, page, width) } finally { await page.close() }
            assert.equal(hits, 0, "Question content sent a resource request")
            console.log(engine, width, "zero tracking requests")
          } finally { await app.close() }
        } finally { tracker.stop(true) }
      }
    } finally { await browser.close() }
  }
})
