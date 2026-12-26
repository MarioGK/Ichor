/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { catalogMod, god, suggestMod, defaultModels, finishFakeThread, scenario } from "../trial-kit.ts"

await scenario("model: God changed between messages, changed back, and during a turn", async c => {
  await catalogMod.refreshModels()
  const p = c.project({
    name: "GodModel",
    models: { ...defaultModels, god: "claudeAgent/claude-opus-5-6:medium" },
    memory: [{ id: "mem-keep", text: "Always keep memory intact.", at: Date.now() }],
  })
  const existingQuest = c.post(p, { title: "Keep this quest", goal: "Quest stays across God model changes" })
  c.act(existingQuest, "pause")

  const seen: { thread: string; model: string; message: string; turn: number }[] = []
  let slowTurn = false
  c.agent(byRole({
    god: t => {
      seen.push({ thread: t.thread, model: t.model, message: t.message, turn: t.turn })
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      if (slowTurn) {
        slowTurn = false
        return { text: "", status: "running" }
      }
      return json({ reply: `Answered by ${t.model}`, asks: false, notes: [{ id: tag, became: "answer" }], quests: [], steer: [], remember: [], tell: [] })
    },
  }))

  // Turn 1: initial model.
  const n1 = god.wish(p, { text: "First question" })
  await c.waitUntil("turn 1 finishes", () => c.store.get("message", n1.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
  const after1 = c.store.get("project", p.id)!
  const firstThread = after1.god!.thread
  const firstServer = after1.god!.server
  need(seen[0]?.model === "claudeAgent/claude-opus-5-6:medium", `Expected initial model, got ${seen[0]?.model}`)

  // Change away and change back before next message -> only last line kept, nothing new started!
  const changeGod = (nextModel: string) => {
    const cur = c.store.get("project", p.id)!
    const prev = cur.models.god
    const saved = c.store.save("project", { ...cur, models: { ...cur.models, god: nextModel } })
    god.godModelChanged(saved, prev, nextModel)
  }
  changeGod("antigravity/gemini-4-neon:low")
  changeGod("claudeAgent/claude-opus-5-6:medium")
  const modelLines1 = c.store.all("message").filter(m => m.project === p.id && m.id.startsWith("model-"))
  need(modelLines1.length === 1 && modelLines1[0]!.text === "From your next message on I think with Claude Opus 5.6, medium.",
    `Expected 1 collapsed model line, got ${JSON.stringify(modelLines1)}`)

  const n1b = god.wish(c.store.get("project", p.id)!, { text: "Same model after change back" })
  await c.waitUntil("turn 2 finishes", () => c.store.get("message", n1b.id)?.note === "done" && seen.length === 2)
  need(seen[1]!.thread === firstThread && seen[1]!.turn === 2 && seen[1]!.message.startsWith("New notes."),
    `Change back before next message must reuse thread via godOn: ${JSON.stringify(seen[1])}`)
  need(c.store.get("project", p.id)!.god?.server === firstServer, "God must stay on its server.")

  // Change twice before next message -> only last line remains, next turn uses new model & level on same server.
  changeGod("opencode/zai-coding-plan/glm-5.4:low")
  changeGod("antigravity/gemini-4-neon:high")
  const modelLines2 = c.store.all("message").filter(m => m.project === p.id && m.id.startsWith("model-"))
  need(modelLines2.length === 2 && modelLines2.some(m => m.text === "From your next message on I think with Gemini Neon, high.") && !modelLines2.some(m => m.text.includes("GLM-5.4")),
    `Expected collapsed Gemini Neon line after n1b, got ${JSON.stringify(modelLines2)}`)

  const n2 = god.wish(c.store.get("project", p.id)!, { text: "Second question with Neon" })
  await c.waitUntil("turn 3 finishes", () => c.store.get("message", n2.id)?.note === "done" && seen.length === 3)
  need(seen[2]!.model === "antigravity/gemini-4-neon:high", `Expected Gemini Neon high, got ${seen[2]!.model}`)
  need(c.store.get("project", p.id)!.god?.server === firstServer, "God must stay on its old server when allowed and able.")
  need(c.store.get("project", p.id)!.god?.thread === firstThread, "God should reuse thread when configure succeeds.")
  need(c.store.get("project", p.id)!.memory?.some(m => m.id === "mem-keep"), "God memory must stay.")
  need(!!c.store.get("quest", existingQuest.id), "Workspace quests must stay.")

  // Change during a running turn -> old turn finishes with old model and its answer counts; next message uses new model.
  slowTurn = true
  const n3 = god.wish(c.store.get("project", p.id)!, { text: "Slow turn question" })
  await c.waitUntil("slow turn started", () => seen.length === 4 && (c.store.get("project", p.id)?.reading?.includes(n3.id) ?? false))
  const midProj = c.store.get("project", p.id)!
  need(midProj.god?.model === "antigravity/gemini-4-neon:high" && !midProj.god.ended, "Slow turn should still be running with Neon.")

  changeGod("codex/gpt-6.3-astra:xhigh")
  const midLine = c.store.all("message").filter(m => m.project === p.id && m.id.startsWith("model-")).find(m => m.text.includes("GPT-6.3 Astra"))
  need(midLine?.text === "From your next message on I think with GPT-6.3 Astra, very high.", `Unexpected mid-turn notice: ${midLine?.text}`)

  const tag3 = n3.id.slice(-6)
  finishFakeThread(midProj.god!.thread, json({ reply: "Mid-turn answer still counts.", asks: false, notes: [{ id: tag3, became: "answer" }], quests: [], steer: [], remember: [], tell: [] }))
  await c.waitUntil("slow turn answer applied", () => c.store.get("message", n3.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
  need(c.store.all("message").some(m => m.project === p.id && m.from === "god" && m.text === "Mid-turn answer still counts."),
    "Answer of the turn under way must be used.")

  const n4 = god.wish(c.store.get("project", p.id)!, { text: "After mid-turn change" })
  await c.waitUntil("turn 5 finishes", () => c.store.get("message", n4.id)?.note === "done" && seen.length === 5)
  need(seen[4]!.model === "codex/gpt-6.3-astra:xhigh", `Expected codex/gpt-6.3-astra:xhigh after mid-turn change, got ${seen[4]!.model}`)
  need(c.store.get("project", p.id)!.god?.server === firstServer, "God stays on same server across mid-turn model change.")

  // Nightly care suggestion changing the God's model posts the chat line once too.
  const sugMsg = suggestMod.postSuggestion(c.store.get("project", p.id)!, "r-god-sug", 1, {
    key: "model:god:claudeAgent/claude-opus-5-6:high",
    kind: "model",
    tier: "god",
    model: "claudeAgent/claude-opus-5-6:high",
    was: "codex/gpt-6.3-astra:xhigh",
    why: "Opus works well for planning.",
    state: "open",
  })
  suggestMod.answer(sugMsg.id, "do")
  suggestMod.answer(sugMsg.id, "do") // idempotent second click
  const sugLines = c.store.all("message").filter(m => m.project === p.id && m.id.startsWith("model-") && m.text.includes("Claude Opus 5.6, high"))
  need(sugLines.length === 1 && sugLines[0]!.text === "From your next message on I think with Claude Opus 5.6, high.",
    `Suggestion must post God model notice once, got ${JSON.stringify(sugLines)}`)
})
