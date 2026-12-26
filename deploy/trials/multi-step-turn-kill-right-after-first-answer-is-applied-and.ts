/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Project } from "../../src/types.ts"
import { need, root } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { defaultModels, makeBareRepo, scenario, deployDir } from "../trial-kit.ts"

await scenario("multi-step turn: kill right after first answer is applied and during send for tell + read", async c => {
  const releaseSkill = "---\nname: release\ndescription: How we release.\n---\nTag rel-YYYY.MM.DD and sign with GPG.\n"
  const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n", "skills/release/SKILL.md": releaseSkill })
  const { Database } = await import("bun:sqlite")

  for (const mode of ["after-apply", "during-send"] as const) {
    const isoIchor = `${root}/iso-kill-tell-${mode}`
    mkdirSync(isoIchor, { recursive: true })
    const pId = `proj-kill-tell-${mode}`
    const pName = `MsKillTell_${mode}`
    const harborId = `proj-kill-harbor-${mode}`
    const harborName = `MsKillHarbor_${mode}`
    const noteId = mode === "after-apply" ? "aa1100112233445566778801" : "aa1100112233445566778802"
    const pRepo = makeBareRepo()
    const harborRepo = makeBareRepo()

    const readDocs = () => {
      const ro = new Database(`${isoIchor}/ichor.db`, { readonly: true })
      const rows = ro.query<{ kind: string; id: string; json: string }, []>("SELECT kind, id, json FROM docs").all()
      ro.close()
      return rows.map(r => ({ kind: r.kind, id: r.id, doc: JSON.parse(r.json) }))
    }
    const spawnChild = (script: string) => Bun.spawn([process.execPath, script], { env: { ...process.env, ICHOR_HOME: isoIchor }, stdout: "pipe", stderr: "pipe" })
    const runChild = async (script: string) => {
      const proc = spawnChild(script)
      const [exitCode, stdoutText, stderrText] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
      return { exitCode, stdoutText, stderrText }
    }

    const turns: { thread: string; message: string }[] = []
    let killTarget: ReturnType<typeof spawnChild> | undefined
    let killedDuringSend = false

    c.agent(byRole({
      god: async t => {
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        if (!t.title.includes(pName)) {
          return json({ reply: "Noted.", asks: false, notes: [{ id: tag, became: "answer" }] })
        }
        turns.push({ thread: t.thread, message: t.message })
        if (turns.length === 1) {
          return json({
            reply: "Telling Harbor and checking release skill.",
            asks: false,
            notes: [{ id: tag, became: "answer" }],
            tell: [{ god: harborName, text: `Invoices add tax_amount (${mode}).` }],
            read: ["skills/release/SKILL.md"],
          })
        }
        if (mode === "during-send" && killTarget && !killedDuringSend) {
          killedDuringSend = true
          killTarget.kill("SIGKILL")
          await killTarget.exited
        }
        return json({
          reply: "Told Harbor; release tags use rel-YYYY.MM.DD and GPG.",
          asks: false,
          notes: [{ id: tag, became: "answer" }],
        })
      },
    }))

    const child1Path = `${root}/kill-tell-${mode}-1.ts`
    writeFileSync(child1Path, `import * as store from ${JSON.stringify(join(deployDir, "../src/store.ts"))}
import * as god from ${JSON.stringify(join(deployDir, "../src/god.ts"))}
import * as home from ${JSON.stringify(join(deployDir, "../src/home.ts"))}
import { defaults } from ${JSON.stringify(join(deployDir, "../src/elastic.ts"))}
const freshLoad = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
store.save("server", { id: "alpha", ssh: null, on: true })
store.show("server", { id: "alpha", ssh: null, on: true, load: freshLoad() })
store.save("settings", { id: "main", rent: { ...defaults }, home: ${JSON.stringify(homeBare)} })
home.onAddressChange()
await home.refresh()
const owner = store.save("user", { id: "owner-ms-kill-tell", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
const p = store.save("project", {
  id: ${JSON.stringify(pId)}, name: ${JSON.stringify(pName)}, url: ${JSON.stringify(pRepo)}, branch: "main",
  rule: "any", servers: [], push: "alone", models: ${JSON.stringify(defaultModels)},
})
store.save("project", {
  id: ${JSON.stringify(harborId)}, name: ${JSON.stringify(harborName)}, url: ${JSON.stringify(harborRepo)}, branch: "main",
  rule: "any", servers: [], push: "alone", models: ${JSON.stringify(defaultModels)},
})
god.wish(p, { id: ${JSON.stringify(noteId)}, text: ${JSON.stringify(`Tell ${harborName} about tax_amount, and what does our release skill say about tags?`)}, by: owner.id })
await god.godStep(store.get("project", p.id)!)
${mode === "after-apply" ? `store.listen(ch => {
  if (ch.kind === "project" && "doc" in ch && ch.doc.id === ${JSON.stringify(pId)} && ch.doc.god?.turn?.pending) {
    process.exit(99)
  }
})` : ""}
await god.godStep(store.get("project", p.id)!)
`)
    if (mode === "after-apply") {
      const r1 = await runChild(child1Path)
      need(r1.exitCode === 99, `Expected child1 (${mode}) to exit right after persisting pending follow-up (99), got ${r1.exitCode}: ${r1.stderrText || r1.stdoutText}`)
      need(turns.length === 1, `Expected only Turn 1 before restart (${mode}), got ${turns.length}`)
    } else {
      killTarget = spawnChild(child1Path)
      const code1 = await killTarget.exited
      need(killedDuringSend && code1 !== 0, `Expected child1 (${mode}) to be SIGKILLed during t3.send, killed=${killedDuringSend} code=${code1}`)
      // Give FAKE_T3 a moment to finish writing Turn 2's completed reply to disk, just as an independent T3 server does.
      await Bun.sleep(150)
    }

    // Inspect isolated SQLite right after crash: run.turn and pending follow-up must already be stored, and Harbor has exactly 1 message.
    const midDocs = readDocs()
    const midProj = midDocs.find(d => d.kind === "project" && d.id === pId)?.doc as Project | undefined
    need(!!midProj?.reading?.length && !!midProj.god?.turn?.pending && (midProj.god.turn.done.tell?.length ?? 0) === 1,
      `Expected persisted run.turn + pending right after crash (${mode}), got: ${JSON.stringify(midProj?.god)}`)
    const midHarborMsgs = midDocs.filter(d => d.kind === "message" && d.doc.project === harborId && d.doc.by === pId)
    need(midHarborMsgs.length === 1, `Expected 1 Harbor message right after crash (${mode}), got ${midHarborMsgs.length}`)

    // Fresh restarted Ichor process finishes the turn cleanly without re-applying Turn 1 or sending Turn 2 twice.
    const child2Path = `${root}/kill-tell-${mode}-2.ts`
    writeFileSync(child2Path, `import * as store from ${JSON.stringify(join(deployDir, "../src/store.ts"))}
import * as god from ${JSON.stringify(join(deployDir, "../src/god.ts"))}
import * as home from ${JSON.stringify(join(deployDir, "../src/home.ts"))}
const freshLoad = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
for (const s of store.all("server")) store.show("server", { ...s, load: freshLoad() })
await home.refresh()
for (const end = Date.now() + 20_000; Date.now() < end;) {
  const cur = store.get("project", ${JSON.stringify(pId)})!
  await god.godStep(cur)
  const after = store.get("project", ${JSON.stringify(pId)})!
  if (!after.reading?.length && store.get("message", ${JSON.stringify(noteId)})?.note === "done") process.exit(0)
  await Bun.sleep(40)
}
throw new Error("Restarted child2 did not finish tell + read (${mode}): " + JSON.stringify(store.get("project", ${JSON.stringify(pId)})))
`)
    const r2 = await runChild(child2Path)
    need(r2.exitCode === 0, `Restarted child2 (${mode}) failed: ${r2.stderrText || r2.stdoutText}`)

    const endDocs = readDocs()
    need(turns.length === 2, `Expected exactly 2 turns on Lantern (${mode}), got ${turns.length}`)
    need(turns[1]!.thread === turns[0]!.thread && turns[1]!.message.includes(`Told ${harborName}:`) && turns[1]!.message.includes("Tag rel-YYYY.MM.DD"),
      `Turn 2 prompt missing already-done tell or skill contents (${mode}):\n${turns[1]!.message}`)
    const endHarborMsgs = endDocs.filter(d => d.kind === "message" && d.doc.project === harborId && d.doc.by === pId)
    need(endHarborMsgs.length === 1, `Harbor must receive the tell message ONCE (${mode}), got ${endHarborMsgs.length}`)
    const godMsgs = endDocs.filter(d => d.kind === "message" && d.doc.project === pId && d.doc.from === "god").map(d => d.doc)
    const replyMsg = godMsgs.find((m: any) => m.id.startsWith(`reply-${noteId}-`))
    need(!!replyMsg && replyMsg.text.includes("rel-YYYY.MM.DD") && !godMsgs.some((m: any) => m.text.includes("checking release skill")),
      `Expected final reply with tag answer and no in-between reply (${mode}): ${JSON.stringify(godMsgs.map((m: any) => m.text))}`)
  }
})

await scenario("multi-step turn: kill right after first answer is applied and during send for quest + question", async c => {
  const releaseSkill = "---\nname: release\ndescription: How we release.\n---\nTag rel-YYYY.MM.DD and sign with GPG.\n"
  const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n", "skills/release/SKILL.md": releaseSkill })
  const { Database } = await import("bun:sqlite")

  for (const mode of ["after-apply", "during-send"] as const) {
    const isoIchor = `${root}/iso-kill-quest-${mode}`
    mkdirSync(isoIchor, { recursive: true })
    const pId = `proj-kill-quest-${mode}`
    const pName = `MsKillQuest_${mode}`
    const noteId = mode === "after-apply" ? "bb2200112233445566778801" : "bb2200112233445566778802"
    const pRepo = makeBareRepo()

    const readDocs = () => {
      const ro = new Database(`${isoIchor}/ichor.db`, { readonly: true })
      const rows = ro.query<{ kind: string; id: string; json: string }, []>("SELECT kind, id, json FROM docs").all()
      ro.close()
      return rows.map(r => ({ kind: r.kind, id: r.id, doc: JSON.parse(r.json) }))
    }
    const spawnChild = (script: string) => Bun.spawn([process.execPath, script], { env: { ...process.env, ICHOR_HOME: isoIchor }, stdout: "pipe", stderr: "pipe" })
    const runChild = async (script: string) => {
      const proc = spawnChild(script)
      const [exitCode, stdoutText, stderrText] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
      return { exitCode, stdoutText, stderrText }
    }

    const turns: { thread: string; message: string }[] = []
    let killTarget: ReturnType<typeof spawnChild> | undefined
    let killedDuringSend = false

    c.agent(byRole({
      god: async t => {
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        if (!t.title.includes(pName)) {
          return json({ reply: "Noted.", asks: false, notes: [{ id: tag, became: "answer" }] })
        }
        turns.push({ thread: t.thread, message: t.message })
        if (turns.length === 1) {
          return json({
            reply: "Posted quest and opening release skill.",
            asks: false,
            notes: [{ id: tag, became: "quest" }],
            quests: [{ title: `Add /healthz (${mode})`, goal: "GET /healthz returns 200 OK.", notes: [tag] }],
            read: ["skills/release/SKILL.md"],
          })
        }
        if (mode === "during-send" && killTarget && !killedDuringSend) {
          killedDuringSend = true
          killTarget.kill("SIGKILL")
          await killTarget.exited
        }
        return json({
          reply: "Posted the quest for /healthz. Release tags use rel-YYYY.MM.DD and GPG.",
          asks: false,
          notes: [{ id: tag, became: "answer" }],
        })
      },
      leader: json({ summary: "Pause.", hard: 1, tasks: [{ n: 1, title: "t", brief: "b", role: "builder", done_means: "d", files: ["a.ts"], after: [] }], tests: ["t"], ask: true }),
    }))

    const child1Path = `${root}/kill-quest-${mode}-1.ts`
    writeFileSync(child1Path, `import * as store from ${JSON.stringify(join(deployDir, "../src/store.ts"))}
import * as god from ${JSON.stringify(join(deployDir, "../src/god.ts"))}
import * as home from ${JSON.stringify(join(deployDir, "../src/home.ts"))}
import { defaults } from ${JSON.stringify(join(deployDir, "../src/elastic.ts"))}
const freshLoad = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
store.save("server", { id: "alpha", ssh: null, on: true })
store.show("server", { id: "alpha", ssh: null, on: true, load: freshLoad() })
store.save("settings", { id: "main", rent: { ...defaults }, home: ${JSON.stringify(homeBare)} })
home.onAddressChange()
await home.refresh()
const owner = store.save("user", { id: "owner-ms-kill-quest", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
const p = store.save("project", {
  id: ${JSON.stringify(pId)}, name: ${JSON.stringify(pName)}, url: ${JSON.stringify(pRepo)}, branch: "main",
  rule: "any", servers: [], push: "alone", models: ${JSON.stringify(defaultModels)},
})
god.wish(p, { id: ${JSON.stringify(noteId)}, text: "Add a /healthz endpoint, and what does our release skill say about tags?", by: owner.id })
await god.godStep(store.get("project", p.id)!)
${mode === "after-apply" ? `store.listen(ch => {
  if (ch.kind === "project" && "doc" in ch && ch.doc.id === ${JSON.stringify(pId)} && ch.doc.god?.turn?.pending) {
    process.exit(99)
  }
})` : ""}
await god.godStep(store.get("project", p.id)!)
`)
    if (mode === "after-apply") {
      const r1 = await runChild(child1Path)
      need(r1.exitCode === 99, `Expected child1 (${mode}) to exit right after persisting pending follow-up (99), got ${r1.exitCode}: ${r1.stderrText || r1.stdoutText}`)
      need(turns.length === 1, `Expected only Turn 1 before restart (${mode}), got ${turns.length}`)
    } else {
      killTarget = spawnChild(child1Path)
      const code1 = await killTarget.exited
      need(killedDuringSend && code1 !== 0, `Expected child1 (${mode}) to be SIGKILLed during t3.send, killed=${killedDuringSend} code=${code1}`)
      await Bun.sleep(150)
    }

    // Inspect isolated SQLite right after crash: note is already closed as quest, AND run.turn + pending + reading are persisted!
    const midDocs = readDocs()
    const midNote = midDocs.find(d => d.kind === "message" && d.id === noteId)?.doc
    need(midNote?.note === "done" && midNote.became?.kind === "quest", `Note must already be closed as quest (${mode}): ${JSON.stringify(midNote)}`)
    const midProj = midDocs.find(d => d.kind === "project" && d.id === pId)?.doc as Project | undefined
    need(!!midProj?.reading?.length && !!midProj.god?.turn?.pending && (midProj.god.turn.done.quests?.length ?? 0) === 1,
      `Expected persisted run.turn + pending + reading for quest + question (${mode}), got: ${JSON.stringify(midProj)}`)

    // Fresh restarted Ichor process must NOT filter out the closed note or drop reading; it sends/finishes the follow-up and answers the question!
    const child2Path = `${root}/kill-quest-${mode}-2.ts`
    writeFileSync(child2Path, `import * as store from ${JSON.stringify(join(deployDir, "../src/store.ts"))}
import * as god from ${JSON.stringify(join(deployDir, "../src/god.ts"))}
import * as home from ${JSON.stringify(join(deployDir, "../src/home.ts"))}
const freshLoad = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
for (const s of store.all("server")) store.show("server", { ...s, load: freshLoad() })
await home.refresh()
for (const end = Date.now() + 20_000; Date.now() < end;) {
  const cur = store.get("project", ${JSON.stringify(pId)})!
  await god.godStep(cur)
  const after = store.get("project", ${JSON.stringify(pId)})!
  if (!after.reading?.length && !!after.god?.ended) process.exit(0)
  await Bun.sleep(40)
}
throw new Error("Restarted child2 did not finish quest + question (${mode}): " + JSON.stringify(store.get("project", ${JSON.stringify(pId)})))
`)
    const r2 = await runChild(child2Path)
    need(r2.exitCode === 0, `Restarted child2 (${mode}) failed: ${r2.stderrText || r2.stdoutText}`)

    const endDocs = readDocs()
    need(turns.length === 2, `Expected exactly 2 turns on Lantern (${mode}), got ${turns.length}`)
    need(turns[1]!.thread === turns[0]!.thread && turns[1]!.message.includes("Already done (do not repeat these):") && turns[1]!.message.includes("Tag rel-YYYY.MM.DD"),
      `Turn 2 prompt missing already-done quest or skill contents (${mode}):\n${turns[1]!.message}`)
    const endQuests = endDocs.filter(d => d.kind === "quest" && d.doc.project === pId)
    need(endQuests.length === 1, `Quest must be posted ONCE (${mode}), got ${endQuests.length}`)
    const endNote = endDocs.find(d => d.kind === "message" && d.id === noteId)?.doc
    need(endNote?.note === "done" && endNote.became?.kind === "quest", `Note must keep became=quest (${mode}): ${JSON.stringify(endNote)}`)
    const godMsgs = endDocs.filter(d => d.kind === "message" && d.doc.project === pId && d.doc.from === "god").map(d => d.doc)
    const replyMsg = godMsgs.find((m: any) => m.id.startsWith(`reply-${noteId}-`))
    need(!!replyMsg && replyMsg.text.includes("rel-YYYY.MM.DD") && !godMsgs.some((m: any) => m.text.includes("opening release skill")),
      `Question beside quest must be answered in chat after restart (${mode}): ${JSON.stringify(godMsgs.map((m: any) => m.text))}`)
  }
})
