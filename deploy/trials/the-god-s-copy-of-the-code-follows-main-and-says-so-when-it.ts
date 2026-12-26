/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, writeFileSync } from "node:fs"
import { need, root } from "../trial-root.ts"
import { gitCmd, god, scenario } from "../trial-kit.ts"
import { json, byRole, type RecordedTurn } from "../trial-t3.ts"

await scenario("the God's copy of the code follows main, and says so when it cannot", async c => {
  const p = c.project()
  const turns: RecordedTurn[] = []
  c.agent(byRole({
    god: t => {
      turns.push(t)
      return json({ reply: "ok", notes: [...t.message.matchAll(/\[([0-9a-f]{6})\]/g)].map(m => ({ id: m[1], became: "answer" })) })
    },
  }))
  const ask = async (text: string) => {
    const m = god.wish(c.store.get("project", p.id)!, { text })
    await c.waitUntil(`turn for ${text}`, () => c.store.get("message", m.id)?.note === "done" && c.store.get("project", p.id)?.god?.ended)
    return turns.at(-1)!
  }
  const advance = (file: string) => {
    const dir = `${root}/repos/adv-${file}`
    gitCmd(["clone", "-q", p.url, dir])
    writeFileSync(`${dir}/${file}`, `${file}\n`)
    gitCmd(["add", "-A"], dir)
    gitCmd(["commit", "-q", "-m", file], dir)
    gitCmd(["push", "-q", "origin", "main"], dir)
  }
  const first = await ask("one")
  advance("new.txt")
  const second = await ask("two")
  need(second.thread === first.thread && existsSync(`${second.worktree}/new.txt`), "The old thread's copy must have the new commit.")
  need(!second.message.includes("may be old"), "No warning when it worked.")
  writeFileSync(`${second.worktree}/mine.txt`, "local\n")
  gitCmd(["add", "-A"], second.worktree)
  gitCmd(["commit", "-q", "-m", "local"], second.worktree)
  advance("later.txt")
  const third = await ask("three")
  need(third.message.includes("may be old") && existsSync(`${third.worktree}/mine.txt`) && !existsSync(`${third.worktree}/later.txt`), "Nothing is thrown away, and the God is told.")
})
