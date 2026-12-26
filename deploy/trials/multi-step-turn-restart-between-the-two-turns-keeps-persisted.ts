/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { need, root } from "../trial-root.ts"
import { gitCmd, defaultModels, makeBareRepo, scenario, deployDir } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("multi-step turn: restart between the two turns keeps persisted work and finishes cleanly", async c => {
  const releaseSkill = "---\nname: release\ndescription: How we release.\n---\nTag rel-YYYY.MM.DD.\n"
  const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n", "skills/release/SKILL.md": releaseSkill })
  const repoUrl = makeBareRepo()
  const isoIchor = `${root}/iso-ms-restart`
  mkdirSync(isoIchor, { recursive: true })
  const pId = "proj-ms-restart"
  const noteId = "aabbcc001122334455667788"
  let turnCount = 0

  c.agent(byRole({
    god: t => {
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      if (!t.title.includes("MsRestartMidTurn")) {
        return json({ reply: "Noted.", asks: false, notes: [{ id: tag, became: "answer" }] })
      }
      turnCount++
      if (turnCount === 1) {
        return json({
          reply: "Opening release skill and saving instructions.",
          asks: false,
          notes: [{ id: tag, became: "answer" }],
          save: [
            { file: "god/INSTRUCTIONS.md", add: "Survive restarts.\n", why: "Add restart rule" },
            { file: "docs/bad.md", text: "nope\n", why: "Bad path" },
          ],
          read: ["skills/release/SKILL.md"],
        })
      }
      // Turn 2 repeats the good save (must be deduplicated even after restart!), omits the bad path, and answers the read.
      return json({
        reply: "Saved restart rule; release tag is rel-YYYY.MM.DD.",
        asks: false,
        notes: [{ id: tag, became: "answer" }],
        save: [
          { file: "god/INSTRUCTIONS.md", add: "Survive restarts.\n", why: "Add restart rule" },
        ],
      })
    },
  }))

  const runIso = async (scriptPath: string) => {
    const proc = Bun.spawn([process.execPath, scriptPath], {
      env: { ...process.env, ICHOR_HOME: isoIchor },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [exitCode, stdoutText, stderrText] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    return { exitCode, stdoutText, stderrText }
  }

  // Process 1: starts Turn 1, reads Turn 1 (applies good save, records refusal, persists run.turn, sends Turn 2), then exits!
  const child1Script = `${root}/restart-god-turn-1.ts`
  writeFileSync(child1Script, `import * as store from ${JSON.stringify(join(deployDir, "../src/store.ts"))}
import * as god from ${JSON.stringify(join(deployDir, "../src/god.ts"))}
import * as home from ${JSON.stringify(join(deployDir, "../src/home.ts"))}
import { defaults } from ${JSON.stringify(join(deployDir, "../src/elastic.ts"))}

const freshLoad = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
store.save("server", { id: "alpha", ssh: null, on: true })
store.show("server", { id: "alpha", ssh: null, on: true, load: freshLoad() })
store.save("settings", { id: "main", rent: { ...defaults }, home: ${JSON.stringify(homeBare)} })
home.onAddressChange()
await home.refresh()
const owner = store.save("user", { id: "owner-ms-restart", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
const p = store.save("project", {
  id: ${JSON.stringify(pId)}, name: "MsRestartMidTurn", url: ${JSON.stringify(repoUrl)}, branch: "main",
  rule: "any", servers: [], push: "alone", models: ${JSON.stringify(defaultModels)},
})
const note = god.wish(p, { id: ${JSON.stringify(noteId)}, text: "Add restart rule, save docs/bad.md, and check release tags.", by: owner.id })
await god.godStep(store.get("project", p.id)!)
await god.godStep(store.get("project", p.id)!)
const midP = store.get("project", p.id)!
if (!midP.reading?.length || midP.god?.turn?.reads !== 1 || (midP.god.turn.done.saved?.length ?? 0) !== 1 || midP.god.turn.refused.length !== 1) {
  throw new Error("Expected Turn 1 persisted run.turn before restart, got: " + JSON.stringify(midP.god))
}
if (store.get("message", note.id)?.note !== "open") {
  throw new Error("Note must stay open between Turn 1 and Turn 2.")
}
`)
  const r1 = await runIso(child1Script)
  need(r1.exitCode === 0, `Restarted God child1 failed: ${r1.stderrText || r1.stdoutText}`)
  need(turnCount === 2, `Expected 2 turns sent before restart, got ${turnCount}`)

  // Process 2: fresh Ichor restart reading only SQLite + home.db to finish Turn 2!
  const child2Script = `${root}/restart-god-turn-2.ts`
  writeFileSync(child2Script, `import * as store from ${JSON.stringify(join(deployDir, "../src/store.ts"))}
import * as god from ${JSON.stringify(join(deployDir, "../src/god.ts"))}
import * as home from ${JSON.stringify(join(deployDir, "../src/home.ts"))}

const freshLoad = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
for (const s of store.all("server")) store.show("server", { ...s, load: freshLoad() })
const p0 = store.get("project", ${JSON.stringify(pId)})
if (!p0?.reading?.length || !p0.god?.turn || p0.god.turn.reads !== 1) {
  throw new Error("Persisted God turn missing after restart: " + JSON.stringify(p0?.god))
}
for (const end = Date.now() + 20_000; Date.now() < end;) {
  await home.refresh()
  const cur = store.get("project", ${JSON.stringify(pId)})!
  await god.godStep(cur)
  await home.refresh()
  const after = store.get("project", ${JSON.stringify(pId)})!
  if (!after.reading?.length && store.get("message", ${JSON.stringify(noteId)})?.note === "done" && home.status().pending === 0) {
    process.exit(0)
  }
  await Bun.sleep(40)
}
throw new Error("Restarted engine did not finish God turn: " + JSON.stringify(store.get("project", ${JSON.stringify(pId)})))
`)
  const r2 = await runIso(child2Script)
  need(r2.exitCode === 0, `Restarted God child2 failed: ${r2.stderrText || r2.stdoutText}`)

  // Inspect isolated SQLite directly (and bare repo) after child2 exited.
  const { Database } = await import("bun:sqlite")
  const ro = new Database(`${isoIchor}/ichor.db`, { readonly: true })
  const rows = ro.query<{ kind: string; id: string; json: string }, []>("SELECT kind, id, json FROM docs").all()
  ro.close()
  const msgsAfter = rows.filter(r => r.kind === "message").map(r => JSON.parse(r.json) as import("../../src/types.ts").Message)
  const finalNote = msgsAfter.find(m => m.id === noteId)
  need(finalNote?.note === "done" && finalNote.became?.kind === "answer", `Note not closed after restart: ${JSON.stringify(finalNote)}`)
  const godMsgs = msgsAfter.filter(m => m.project === pId && m.from === "god")
  const replyMsg = godMsgs.find(m => m.id.startsWith(`reply-${noteId}-`))
  need(!!replyMsg && replyMsg.text === "Saved restart rule; release tag is rel-YYYY.MM.DD." && replyMsg.saved?.length === 1 && replyMsg.saved[0]!.path === "god/INSTRUCTIONS.md",
    `Expected final reply with saved file after restart: ${JSON.stringify(godMsgs.map(m => ({ id: m.id, text: m.text, saved: m.saved })))}`)
  need(godMsgs.some(m => m.text === 'Not saved (docs/bad.md): Path "docs/bad.md" is not allowed in the God\'s folder.'),
    `Expected carried Not saved line for docs/bad.md after restart: ${JSON.stringify(godMsgs.map(m => m.text))}`)
  need(!godMsgs.some(m => m.text.includes("Opening release skill")), "In-between reply must not exist in chat.")

  // Bare repo has the good save ONCE (not duplicated!) and no bad file.
  need(gitCmd(["--git-dir", homeBare, "show", "main:god/INSTRUCTIONS.md"]) === "Be visual.\nSurvive restarts.\n",
    `Expected god/INSTRUCTIONS.md updated once after restart, got:\n${gitCmd(["--git-dir", homeBare, "show", "main:god/INSTRUCTIONS.md"])}`)
  let hasBad = false
  try { gitCmd(["--git-dir", homeBare, "show", "main:docs/bad.md"]); hasBad = true } catch {}
  need(!hasBad, "docs/bad.md must not exist in bare repo.")
})
