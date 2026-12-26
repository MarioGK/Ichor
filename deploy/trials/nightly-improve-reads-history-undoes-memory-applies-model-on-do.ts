/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { leaders, historyMod, careMod, suggestMod, defaultModels, scenario } from "../trial-kit.ts"

await scenario("nightly improve reads history, undoes memory, applies model on Do it, and drops refused suggestions", async c => {
  const altParty = "claudeAgent/claude-sonnet-5-5:medium"
  const p = c.project({ push: "alone", allowed: { party: [altParty] } })
  let carePrompt1 = ""
  let carePrompt2 = ""
  let careCall = 0
  let leaderId = ""

  c.agent(byRole({
    leader: [
      json({
        summary: "Write one.txt and extra.txt.",
        hard: 1,
        tasks: [
          { n: 1, title: "Write one", brief: "Create one.txt", role: "builder", done_means: "one.txt says ok", proof: [{ run: "grep -q ok one.txt", why: "trial" }], files: ["one.txt"], after: [] },
          { n: 2, title: "Write extra", brief: "Create extra.txt", role: "builder", done_means: "extra.txt says ok", files: ["extra.txt"], after: [1] },
        ],
        tests: ["one.txt says ok"],
        ask: false,
      }),
      json({
        summary: "Write two.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write two", brief: "Create two.txt", role: "builder", done_means: "two.txt says ok", files: ["two.txt"], after: [] }],
        tests: ["two.txt says ok"],
        ask: false,
      }),
    ],
    builder: t => {
      const file = t.title.includes("two") ? "two.txt" : t.title.includes("extra") ? "extra.txt" : "one.txt"
      const val = t.turn === 1 && file === "one.txt" ? "bad" : "ok"
      t.write(file, `${val}\n`)
      t.ship(`Write ${file} (${val})`)
      return json({ done: true, summary: `Wrote ${file} (${val})`, checks: [{ what: `cat ${file}`, passed: true, saw: val }] })
    },
    judge: json({ passed: true, evidence: ["File says ok"], problems: [] }),
    care: t => {
      careCall++
      if (careCall === 1) {
        carePrompt1 = t.message
        return json({
          changes: [
            { kind: "memory", leader: leaders.tag(leaderId), text: "Verify file contents match done_means before shipping", why: "Q1 failed check once", source: ["Q1-F1"] },
            { kind: "model", tier: "party", model: altParty, why: "Q1 needed a second try on party", source: ["Q1"] },
            { kind: "servers", rule: "only", servers: ["alpha"], why: "Prefer alpha after Q1", source: ["Q1"] },
          ],
        })
      }
      carePrompt2 = t.message
      // Propose the refused servers rule again: Ichor must drop it.
      return json({
        changes: [
          { kind: "servers", rule: "only", servers: ["alpha"], why: "Retrying refused server rule", source: ["Q2"] },
        ],
      })
    },
  }))

  // Run quest 1 (with 1 failed check so history records a Real fault retry).
  const q1 = c.post(p, { title: "First quest", goal: "one.txt says ok" })
  const done1 = await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned)
  leaderId = done1.hero!
  need(!!leaderId, "Quest 1 must have a Leader.")
  const beforeMemCount = c.store.get("leader", leaderId)!.memory.length

  // Run improve #1 and verify prompt, memory+Undo, model suggestion, and servers refusal.
  const run1 = careMod.begin(c.store.get("project", p.id)!, "improve")
  const r1 = await run1.done
  need(r1 && r1.state === "done", `Expected improve #1 to succeed, got ${r1?.state}: ${r1?.why}`)
  need(carePrompt1.includes(`Q${done1.n}`) && carePrompt1.includes(historyMod.causeWords.fault) && carePrompt1.includes(altParty), `Improve prompt #1 missing numbers or models:\n${carePrompt1}`)
  need(carePrompt1.length < 30_000, `Improve prompt #1 too long: ${carePrompt1.length}`)

  // Nothing new right after improve #1 -> improve does not start an agent.
  need(careMod.nothing(c.store.get("project", p.id)!, "improve") !== undefined, "Improve must not start when nothing new happened since last run.")

  // Leader memory changed and taken back with Undo.
  const heroAfter1 = c.store.get("leader", leaderId)!
  need(heroAfter1.memory.length === beforeMemCount + 1 && heroAfter1.memory.some(m => m.text.includes("Verify file contents")), "Improve must add Leader memory.")
  careMod.undo(r1.id)
  const heroUndone = c.store.get("leader", leaderId)!
  need(heroUndone.memory.length === beforeMemCount, "Undo must take back Leader memory.")

  // Model & servers suggestions change nothing until 'Do it'.
  const modelCard = c.store.get("message", `suggest-${r1.id}-1`)
  const serverCard = c.store.get("message", `suggest-${r1.id}-2`)
  need(!!modelCard && modelCard.asks === false && modelCard.suggest?.kind === "model" && modelCard.suggest.state === "open", "Model suggestion card missing.")
  need(!!serverCard && serverCard.asks === false && serverCard.suggest?.kind === "servers" && serverCard.suggest.state === "open", "Servers suggestion card missing.")
  need(c.store.get("project", p.id)!.models.party === defaultModels.party, "Model suggestion must not change tier before 'Do it'.")
  need(c.store.get("project", p.id)!.rule === "any", "Servers suggestion must not change rule before 'Do it'.")

  // 'Do it' applies the model change; 'No' declines the servers suggestion.
  const modelDone = suggestMod.answer(modelCard.id, "do")
  need(modelDone.suggest?.state === "done" && c.store.get("project", p.id)!.models.party === altParty, "Model must update after 'Do it'.")
  const serverNo = suggestMod.answer(serverCard.id, "no")
  need(serverNo.suggest?.state === "no" && c.store.get("project", p.id)!.rule === "any", "Servers must stay unchanged after 'No'.")

  // Run quest 2 so improve #2 has new data.
  const q2 = c.post(c.store.get("project", p.id)!, { title: "Second quest", goal: "two.txt says ok" })
  await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned)

  // Run improve #2: prompt lists refused & undone items, and the refused server rule does not come back.
  const beforeSuggestCount = c.store.all("message").filter(m => m.project === p.id && m.suggest).length
  const run2 = careMod.begin(c.store.get("project", p.id)!, "improve")
  const r2 = await run2.done
  need(r2 && r2.state === "done", `Expected improve #2 to succeed, got ${r2?.state}: ${r2?.why}`)
  need(carePrompt2.includes("[refused]") && carePrompt2.includes("[taken back]"), `Improve prompt #2 must list refused and taken-back items:\n${carePrompt2}`)
  const afterSuggestCount = c.store.all("message").filter(m => m.project === p.id && m.suggest).length
  need(afterSuggestCount === beforeSuggestCount, "Refused suggestion must not come back in the next improve run.")
  need(c.store.get("project", p.id)!.rule === "any", "Servers rule must still be unchanged.")
})
