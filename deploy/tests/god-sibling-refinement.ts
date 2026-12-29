/** A short edit may belong to a named wish in the same proposal. Never infer work from a status or a stale note. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startsWork } from "../../src/god/refinement.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-sibling-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { save, all, get } = await import("../../src/store.ts")
  const { apply } = await import("../../src/god.ts")
  const { followsWork } = await import("../../src/god/apply-refinement.ts")
  const en = "The cards on the quests page stand too close together, give them a bit more space"
  const pt = "Os números da página de cota estão muito apagados, deixa mais claros"
  const work = [
    en, pt, "The button needs more padding", "The banner is cramped. Please add more padding.", "The button should be easier to read",
    "A legenda está pequena demais. Por favor, aumente a fonte.", "Os avisos precisam de mais contraste",
    "O botão no menu está pequeno, deixa maior", "Move the agents beside settings", "Rename the button Dispatch to Send on the chat page, also on the phone",
  ]
  const other = [
    "The deploy should have shipped by now", "The report must have finished", "The status should show green by now",
    "The deploy looks good, give it a minute", "The page is live. Give it a try", "The cards shouldn’t change, make them larger",
    "Can the build finish tomorrow", "Will the status update soon", "Thanks", "The cards on the quests page are too close together", "The banner is live",
    "The cards should be ready by Friday", "Check the status of the banner", "Can you check the progress?",
    "What is the status, give me the latest update", "The cards are close, should we add space?",
    "The cards are fine, do not change them", "The banner is ready, don't make it blue",
    "The button should not be changed", "Update quest 4 with a banner", "The banner in Q12 is tiny, make it bigger",
    "Os números estão claros", "Os cartões estão prontos, deixa como está", "A lista ficou boa, não muda nada",
    "A página está pronta, deixe tudo como está.", "As cores estão boas, nao deixa mais claras",
    "O botão está pequeno, pode aumentar?", "O teste terminou, me dá uma atualização",
  ]
  let n = 0
  const failures: string[] = []
  type Options = { different?: boolean; apart?: boolean; reverse?: boolean; equal?: boolean; unlinked?: boolean; proposed?: string }
  const pair = (first: string, second: string, expected: boolean, options: Options = {}) => {
    const id = "pair-" + ++n
    const p = save("project", { id, name: id, url: "https://example.invalid/pair.git", branch: "main", rule: "any", servers: [], push: "alone",
      models: { god: "a/b:medium", leader: "a/b:high", party: "a/b:medium", judge: "a/b:high", helper: "a/b:low" } })
    const at = 1_700_000_300_000 + n * 10
    const a = save("message", { id: id + "-000001", project: id, from: "you", text: first, at, note: "open", missed: 0 })
    const b = save("message", { id: id + "-000002", project: id, from: "you", by: options.different ? "other" : undefined, text: second,
      at: at + (options.reverse ? -1 : options.equal ? 0 : 1), note: "open", missed: 0 })
    const ids = [b.id, a.id].map(s => s.slice(-6))
    const send = () => apply(p, [a, b], {
      reply: "On it.", asks: false, notes: ids.map(id => ({ id, became: "quest" })),
      quests: [{ title: options.proposed ?? id, goal: "Do it", small: true, notes: options.unlinked ? undefined : options.apart ? ids.slice(0, 1) : ids }],
    }, { server: "s1", thread: "thr-g1", link: "", model: "a/b:medium", started: at })
    send()
    const quests = () => all("quest").filter(q => q.project === id)
    const q = quests()[0]
    if (!!q !== expected) {
      failures.push(`${first} / ${second} ${JSON.stringify(options)} expected ${expected ? "one quest" : "no quest"}, got ${quests().length}`)
    } else if (q) {
      assert.equal(q.small, true)
      assert.equal(q.wished, a.at)
      assert.deepEqual(new Set(q.notes), new Set([a.id, b.id]))
      assert.equal(get("message", b.id)?.became?.quest, q.id)
      send()
      assert.equal(quests().length, 1, "A replay must not create a second quest")
    }
    return { a, b }
  }
  const { a, b } = pair(en, "Make it blue", true)
  pair(pt, "Make it blue", true)
  pair(pt, "Deixa azul", true)
  pair("O botão no menu está pequeno, deixa maior", "Deixa azul", true)
  pair(en, "Make it blue?", false)
  pair("The button needs more padding", "Make it blue", true)
  pair(en, "Deixe mais claro.", true)
  pair("Add a banner to the start page", "Make it blue", true)
  for (const text of other) {
    pair(text, "Make it blue", false)
    pair(text, "Deixa azul", false)
  }
  for (const options of [{ apart: true }, { different: true }, { reverse: true }, { equal: true }, { unlinked: true }, { proposed: "Update Q49" }]) {
    pair("Add a banner", "Make it blue", false, options)
  }
  for (const text of work) if (!startsWork(text)) failures.push("Missed wish " + text)
  for (const text of other) if (startsWork(text)) failures.push("False wish " + text)
  save("message", { ...a, text: "Thanks" })
  save("message", b)
  if (followsWork(b, [a, b])) failures.push("Stale source text was trusted")
  save("message", { ...a, project: "different" })
  if (followsWork(b, [a, b])) failures.push("A foreign source was trusted")
  assert.deepEqual(failures, [])
  console.log(`${n} paired proposals and ${work.length + other.length} source checks passed. English and Portuguese edits joined their wish once.`)
  console.log("Status, question, negation, author, time, separate proposal, stale text and workspace checks passed.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
