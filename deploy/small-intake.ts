#!/usr/bin/env bun
/**
 * Asks the real God model which wishes it sends to the fast lane, with the real prompt of a source folder.
 * Run by hand (it uses the Claude login of this machine, never part of `bun run check`):
 *   bun deploy/small-intake.ts [--src FOLDER] [--model claudeAgent/claude-opus-5-6:medium] [--runs 1] [--only 0,10]
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { callClaude, DEFAULT_MODEL } from "./notes.ts"

/** `small` is what a person who knows the code would choose. The first is the recorded wish of quest 190. */
export const WISHES: { text: string; small: boolean; runs?: number }[] = [
  { text: "Move the agents to the bottom of the nabmenu right beside on of the settings on its left", small: true, runs: 3 },
  { text: "The cards on the quests page stand too close together, give them a bit more space", small: true },
  { text: "Rename the button Dispatch to Send on the chat page, also on the phone", small: true },
  { text: "Os números da página de cota estão muito apagados, deixa mais claros", small: true },
  { text: "On the phone the title of a long quest is cut off, let it wrap to two lines", small: true },
  { text: "Let members open the agents page too and show it in their menu", small: false },
  { text: "Put a button on each quest card that deletes the quest with all its files", small: false },
  { text: "Redesign the settings, all tabs should look like the new home page", small: false },
  { text: "Change the label of the plan to Pro and charge 12 instead of 9 dollars", small: false },
  { text: "Sometimes messages arrive twice, find out why and fix it", small: false },
  { text: "Keep people signed in for 90 days instead of 30", small: false },
  { text: "Add a calendar page where I can drag quests to another day", small: false },
]

if (import.meta.main) {
  const { values: o } = parseArgs({ options: { src: { type: "string", default: resolve(import.meta.dir, "..") }, model: { type: "string", default: DEFAULT_MODEL }, runs: { type: "string", default: "1" }, only: { type: "string" } } })
  const home = mkdtempSync(join(tmpdir(), "ichor-small-intake-"))
  const realHome = process.env.HOME!
  delete process.env.TS_KEY
  delete process.env.TS_KEY_FILE
  Object.assign(process.env, { ICHOR_HOME: home, ICHOR_DEV: "1" })
  let wrong = 0
  try {
    const src = resolve(o.src)
    const god = await import(join(src, "src/god.ts")), store = await import(join(src, "src/store.ts"))
    const owner = store.save("user", { id: "owner", name: "Owner", email: "", role: "owner", at: 1 })
    const only = o.only?.split(",").map(Number)
    const jobs = WISHES.flatMap((w, i) => only && !only.includes(i) ? [] : Array.from({ length: Math.max(Number(o.runs), w.runs ?? 1) }, (_, run) => ({ w, i, run })))
    const said: string[] = []
    const next = async (): Promise<void> => {
      const job = jobs.shift()
      if (!job) return
      const { w, i, run } = job, id = `intake-${i}-${run}`
      const p = store.save("project", { id, name: "Ichor", url: "https://example.invalid/app.git", branch: "main", rule: "any", servers: [], push: "alone",
        models: { god: o.model, leader: o.model, party: o.model, judge: o.model, helper: o.model } })
      const note = store.save("message", { id: `m-${i}${run}-${100_000 + i}`, project: id, from: "you", by: owner.id, text: w.text, at: Date.now(), note: "open", missed: 0 })
      const { message } = god.buildTurn(p, [note], "", { on: false, skills: [] }, undefined)
      const r = await callClaude(message, o.model, home, realHome, undefined, { timeoutMs: 60_000 })
      const json = JSON.parse(/```json\s*([\s\S]*?)```/.exec(r.text)?.[1] ?? "{}") as { quests?: { small?: boolean }[]; asks?: boolean }
      const quests = json.quests ?? [], small = quests.length === 1 && quests[0]!.small === true
      if (small !== w.small) wrong++
      said.push(`${small === w.small ? "ok   " : "WRONG"} small=${quests.map(q => q.small ?? "unsaid").join(",") || (json.asks ? "asked" : "no quest")} want=${w.small} ${(r.durationMs / 1000).toFixed(1)}s  ${String(i).padStart(2)}.${run} ${w.text}`)
      return next()
    }
    await Promise.all(Array.from({ length: 5 }, next))
    console.log(said.sort((a, b) => a.slice(a.indexOf("s  ")).localeCompare(b.slice(b.indexOf("s  ")))).join("\n"))
    console.log(`${said.length - wrong} of ${said.length} as wanted (${o.model}, ${src})`)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
  process.exit(0)
}
