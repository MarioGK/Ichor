/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, homeMod, setHomeUrl, makeBareRepo, scenario } from "../trial-kit.ts"

await scenario("to-do: doubles across turns and multi-step follow-up, quest numbers stay distinct, 21st refused and reported", async c => {
  const owner = c.store.save("user", { id: "u-todo-4", name: "Alex", email: "alex4@test.invalid", role: "owner", at: 1 })
  const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Stay concise.\n", "skills/release/SKILL.md": "---\nname: release\ndescription: Release notes.\n---\nCheck changelog.\n" })
  setHomeUrl(homeBare)
  await homeMod.refresh()
  const p = c.project({ push: "alone" })

  let step = 0, scheduleId = ""
  const godPrompts: string[] = []
  c.agent(byRole({
    god: t => {
      step++
      godPrompts.push(t.message)
      const tags = [...t.message.matchAll(/^\[([0-9a-f]{6})\]/gm)].map(m => m[1]!)
      if (step === 1) {
        return json({
          reply: "Noted schedule.",
          asks: false,
          notes: tags.map(id => ({ id, became: "answer" })),
          todo: [{ text: "Send the weekly schedule to Alice" }],
        })
      }
      if (step === 2) {
        // A change of wording names the existing entry.
        return json({
          reply: "Noted again.",
          asks: false,
          notes: tags.map(id => ({ id, became: "answer" })),
          todo: [{ id: scheduleId, text: "Send weekly schedule to Alice" }],
        })
      }
      if (step === 3) {
        // Multi-step turn step 1: repeats cross-turn item + adds a new item + requests a folder read.
        return json({
          reply: "Reading release skill.",
          asks: false,
          notes: tags.map(id => ({ id, became: "answer" })),
          read: ["skills/release/SKILL.md"],
          todo: [
            { text: "Send weekly schedule to Alice!" },
            { text: "Verify staging alert hooks" },
          ],
        })
      }
      if (step === 4) {
        // Multi-step turn step 2 (follow-up): repeats BOTH items with case and punctuation changes -> still no doubles!
        return json({
          reply: "Checked release skill and kept notes.",
          asks: false,
          notes: tags.map(id => ({ id, became: "answer" })),
          todo: [
            { text: "Send weekly schedule to Alice" },
            { text: "Verify staging alert hooks!" },
          ],
        })
      }
      if (step === 5) {
        // Two sentences differing only in the quest number -> stay two!
        return json({
          reply: "Noted both quest checks.",
          asks: false,
          notes: tags.map(id => ({ id, became: "answer" })),
          todo: [
            { text: "Check logs after quest 11" },
            { text: "Check logs after quest 12" },
          ],
        })
      }
      if (step === 6) {
        // 4 open so far -> add 17 more distinct items: 16 fit (reaching 20), 21st is refused!
        const batch = Array.from({ length: 16 }, (_, i) => ({ text: `Distinct rollout item #${i + 5}` }))
        batch.push({ text: "Twenty-first overflow item" })
        return json({
          reply: "Added the rest.",
          asks: false,
          notes: tags.map(id => ({ id, became: "answer" })),
          todo: batch,
        })
      }
      return json({
        reply: "Acknowledged.",
        ...(step === 8 ? { todo: [{ id: scheduleId, do: "drop" }, { text: "Twenty-first overflow item" }] } : {}),
        asks: false,
        notes: tags.map(id => ({ id, became: "answer" })),
      })
    },
  }))

  const sendAndWait = async (text: string) => {
    const m = god.wish(c.store.get("project", p.id)!, { text, by: owner.id })
    await c.waitUntil(`turn for ${text}`, () => c.store.get("message", m.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
  }

  await sendAndWait("Turn 1")
  need(c.store.all("todo").filter(t => t.project === p.id && t.state === "open").length === 1, "Turn 1 should create 1 open to-do.")

  scheduleId = c.store.all("todo").find(t => t.project === p.id && t.state === "open")!.id
  await sendAndWait("Turn 2")
  need(c.store.all("todo").filter(t => t.project === p.id && t.state === "open").length === 1, "Turn 2 paraphrase must stay 1 open to-do.")

  need(c.store.get("todo", scheduleId)?.text === "Send weekly schedule to Alice", "Turn 2 must edit the named entry.")
  await sendAndWait("Turn 3 multi-step")
  need(step === 4, `Multi-step turn must execute 2 steps (total step=4), got ${step}`)
  const afterMulti = c.store.all("todo").filter(t => t.project === p.id && t.state === "open")
  need(afterMulti.length === 2, `Multi-step repeat must leave exactly 2 open to-dos, got ${afterMulti.length}: ${afterMulti.map(t => t.text).join(" | ")}`)

  await sendAndWait("Turn 4 quest numbers")
  const afterNums = c.store.all("todo").filter(t => t.project === p.id && t.state === "open")
  need(afterNums.length === 4 && afterNums.some(t => t.text.includes("quest 11")) && afterNums.some(t => t.text.includes("quest 12")),
    `Sentences differing only in quest number must stay two: ${afterNums.map(t => t.text).join(" | ")}`)

  await sendAndWait("Turn 5 fill past 20")
  const afterFull = c.store.all("todo").filter(t => t.project === p.id && t.state === "open")
  need(afterFull.length === 20, `Open to-dos must cap at 20, got ${afterFull.length}`)
  need(!afterFull.some(t => t.text === "Twenty-first overflow item"), "21st to-do must not be added.")
  need(c.store.all("message").some(m => m.project === p.id && m.id.startsWith("todo-limit-") && m.text.includes("Twenty-first overflow item")),
    "Chat must name the unnoted 21st to-do.")

  await sendAndWait("Turn 6 hears missed 21st")
  need(godPrompts[6]!.includes("Not noted (20 open limit reached): Twenty-first overflow item"),
    `God's next turn must name the unnoted 21st to-do:\n${godPrompts[6]}`)

  await sendAndWait("Cancel Send weekly schedule to Alice and retry the overflow item.")
  need(godPrompts[7]!.includes("Not noted (20 open limit reached): Twenty-first overflow item"),
    "Keep the unsaved request until there is room.")
  need(c.store.get("todo", scheduleId)?.state === "dropped" &&
    c.store.all("todo").some(t => t.project === p.id && t.state === "open" && t.text === "Twenty-first overflow item"),
    "Save the overflow item when a slot opens.")
  await sendAndWait("What's left?")
  need(!godPrompts[8]!.includes("Not noted (20 open limit reached)") && !c.store.get("project", p.id)?.todoMissed?.length,
    "Clear saved items and keep routine questions out of overflow.")
})
