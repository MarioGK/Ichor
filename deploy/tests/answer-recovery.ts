/** Exercise the real Inbox and socket, controlling the order of refusals and competing edits. */
import assert from "node:assert/strict"
import type { Message, Quest, Question } from "../../src/types.ts"
import { project } from "../made-up.ts"
import { findChromium, startIchor, withPage } from "../page-kit.ts"

if (!findChromium()) {
  console.log("Answer recovery skipped (no Chromium found).")
  process.exit(0)
}

const at = Date.now() - 60000
const question: Question = {
  id: "format", at, n: 1, state: "open", who: "leader", server: "test", thread: "request",
  kind: "asked", about: "other", parts: [
    { text: "Which sections?", choices: ["Dates", "Names"], multi: true },
    { text: "What title?", choices: [] },
  ],
}
const quest: Quest = {
  id: "exports", project: project.id, n: 35, state: "working", at, round: 1,
  title: "Export the calendar", goal: "Publish an agenda", questions: [question],
}
const help: Quest = {
  ...quest, id: "repair", n: 36, questions: [], state: "stuck",
  help: { state: "asked", question: "Retry?", n: 4, total: 1, reasons: [] },
}
const note: Message = { id: "which", project: project.id, from: "god", asks: true, at, text: "Which month?" }
const app = await startIchor({ docs: [
  { kind: "project", id: project.id, doc: project },
  { kind: "quest", id: quest.id, doc: quest }, { kind: "quest", id: help.id, doc: help },
  { kind: "message", id: note.id, doc: note },
] })
try {
  await withPage({ viewport: "phone" }, async page => {
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: `
      window.orders = []
      window.frame = data => socket.dispatchEvent(new MessageEvent("message", {data:JSON.stringify(data)}))
      window.WebSocket = class extends WebSocket {
        constructor(...args) {
          super(...args)
          if (this.url.includes("/live?")) window.socket = this
        }
        send(raw) {
          if (raw.startsWith("{")) {
            const x = JSON.parse(raw)
            if (["answer","say","quest"].includes(x.order)) {
              orders.push(x)
              if (!window.allow) return
            }
          }
          super.send(raw)
        }
      }
      window.card = id => document.querySelector('.ib-item [data-question="' + id + '"]')
      window.report = () => card("format")
      window.sendAll = () => report().querySelector('[aria-label="Send all answers"]')
    ` })
    await app.signIn(page, "inbox")
    await page.waitFor('!!report()?.querySelector("input")')
    await page.eval(`window.field = report().querySelector("input")
      report().querySelector("button[aria-pressed]").click()
      field.focus()`)
    await page.keys("Week")
    await page.eval('field.setSelectionRange(1,3); window.dispatchEvent(new Event("offline"))')
    await page.waitFor('report()?.innerText.includes("Offline")')
    assert.ok(await page.eval('document.activeElement === field && !field.disabled && !field.readOnly && field.selectionStart === 1 && field.selectionEnd === 3'))
    await page.eval('field.setSelectionRange(4,4)')
    await page.keys(" one")
    await page.eval('report().querySelectorAll("button[aria-pressed]")[1].click(); sendAll().click()')
    assert.ok(await page.eval('orders.length === 0 && sendAll().disabled && field.value === "Week one"'))
    await page.eval('window.dispatchEvent(new Event("online"))')
    await page.waitFor('!!report() && !sendAll().disabled')
    await page.eval('sendAll().click(); sendAll().click()')
    assert.equal(await page.eval('orders.length'), 1)
    await page.eval('frame({wrong:"Please try later"})')
    await page.waitFor('!sendAll().disabled && report().innerText.includes("Please try later")')
    assert.equal(await page.eval('orders[0].text'), "1. Dates, Names\n2. Week one")
    // Retry while the refusal is still visible. Flush the cleared error with
    // an unrelated receipt, then tap again after React has painted the update.
    await page.eval(`sendAll().click()
      frame({got:"unrelated-message"})
      new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`)
    assert.equal(await page.eval('orders.length'), 2)
    await page.eval('sendAll().click()')
    assert.equal(await page.eval('orders.length'), 2, "Clearing the old refusal must not unlock a pending retry")
    assert.ok(await page.eval('sendAll().disabled && orders[1].text === orders[0].text'))
    console.log("A retry stayed locked after the previous refusal cleared.")
    const remote = { ...question, state: "answered", by: "owner", answer: "Another reply" }
    await page.eval(`frame({kind:"quest",doc:${JSON.stringify({ ...quest, questions: [remote] })}})`)
    await page.waitFor('report()?.innerText.includes("Copy")')
    assert.ok(await page.eval(`field.isConnected && field.value === "Week one" && sendAll().disabled &&
      report().querySelectorAll('[aria-pressed="true"]').length === 2 &&
      sessionStorage["ichor:qparts:format"].includes("Week one") && orders.length === 2`))
    console.log("Multipart edits survived offline, reconnect, duplicate tap, refusal and a competing answer.")

    await page.eval('report().querySelector(".gask-status button").click()')
    await page.waitFor('!report()')
    await page.eval(`window.panel = document.querySelector(".ib-item .help-answer")
      panel.querySelector("details:has(form) summary").click()`)
    await page.keys("Keep the notes")
    await page.eval(`frame({kind:"quest",doc:${JSON.stringify({ ...help, help: { ...help.help, n: 5 } })}})`)
    await page.waitFor('panel.innerText.includes("Copy")')
    assert.ok(await page.eval(`panel.isConnected && panel.querySelector("textarea").value === "Keep the notes" &&
      panel.querySelector("details:has(form)").open && panel.querySelector('[type="submit"]').disabled`))
    await page.eval('panel.querySelector("[role=status] button").click()')
    await page.waitFor('!!card("god:which")')
    await page.eval('card("god:which").querySelector("textarea").focus()')
    await page.keys("sk_test_" + "1234567890abcdef123456")
    await page.eval('card("god:which").querySelector("[type=submit]").click()')
    await page.waitFor('card("god:which").querySelector("textarea").value === ""')
    assert.ok(await page.eval('!sessionStorage["ichor:qdraft:god:which"] && orders.length === 2'))
    await page.eval('card("god:which").querySelector("textarea").focus()')
    await page.keys("April")
    await page.eval(`frame({kind:"message",doc:${JSON.stringify({ ...note, text: "Which year?" })}})`)
    await page.waitFor('card("god:which")?.innerText.includes("Copy")')
    assert.ok(await page.eval(`card("god:which").querySelector("[type=submit]").disabled &&
      card("god:which").querySelector("textarea").value === "April" && orders.length === 2`))
    console.log("Changed help generation and God message blocked. No secret stored or sent.")

    // The competing frames above were local. Reload the real, still open request.
    await page.reload()
    await page.waitFor('!!report() && !sendAll().disabled')
    // A revised question can keep its id. Only choices still on the card may be sent.
    const revise = (choices: string[]) => {
      const revised = { ...question, parts: [{ ...question.parts[0], choices }, question.parts[1]] }
      return page.eval(`frame({kind:"quest",doc:${JSON.stringify({ ...quest, questions: [revised] })}})`)
    }
    await revise(["Names", "Times"])
    await page.waitFor('report()?.innerText.includes("Times")')
    assert.ok(await page.eval(`!sendAll().disabled && report().querySelector('[aria-pressed="true"]').innerText === "Names" &&
      report().querySelector("input").value === "Week one"`))
    await revise(["Days", "Times"])
    await page.waitFor('report()?.innerText.includes("Days")')
    assert.ok(await page.eval('sendAll().disabled && report().querySelector("input").value === "Week one"'))
    await page.eval('sendAll().click()')
    assert.equal(await page.eval("orders.length"), 0)
    await revise(["Dates", "Names"])
    await page.waitFor('report()?.innerText.includes("Dates")')
    assert.ok(await page.eval('sendAll().disabled && !sessionStorage["ichor:qpicks:format"]'))
    await page.eval('report().querySelectorAll("button[aria-pressed]").forEach(choice => choice.click())')
    await page.waitFor('!sendAll().disabled')
    console.log("Changed choices removed stale picks and kept the typed answer.")
    await page.eval('window.allow = true; sendAll().click()')
    await page.waitFor('!report() && !sessionStorage["ichor:qparts:format"] && !sessionStorage["ichor:qpicks:format"]')
    assert.equal(await page.eval('orders[0].text'), "1. Dates, Names\n2. Week one")
    console.log("Recovered picks and text cleared after confirmed submission.")
    await page.eval('window.allow = false; card("god:which").querySelector("textarea").focus()')
    await page.waitFor('card("god:which").querySelector("textarea").value === "April"')
    await page.eval('card("god:which").querySelector("[type=submit]").click()')
    await page.waitFor('orders.some(x => x.order === "say")')
    await page.eval('window.reply = orders.find(x => x.order === "say"); frame({got:reply.id})')
    await page.waitFor('card("god:which").querySelector("[type=submit]").disabled')
    assert.equal(await page.eval('sessionStorage["ichor:qdraft:god:which"]'), "April")
    await page.eval(`frame({kind:"message",doc:{id:reply.id,from:"you",by:"another-reader",project:reply.project,
      text:reply.text,re:reply.re,at:Date.now()}})
      new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`)
    assert.ok(await page.eval('card("god:which")?.querySelector("[type=submit]").disabled'))
    assert.equal(await page.eval('sessionStorage["ichor:qdraft:god:which"]'), "April")
    // Deliver the captured order through the signed-in socket. The server
    // stamps the author's identity, which must match before clearing a draft.
    await page.eval('window.allow = true; socket.send(JSON.stringify(reply))')
    await page.waitFor('!card("god:which") && !sessionStorage["ichor:qdraft:god:which"]')
    console.log("Queued God reply cleared only when the matching message arrived.")
  })
} finally {
  await app.close()
}
