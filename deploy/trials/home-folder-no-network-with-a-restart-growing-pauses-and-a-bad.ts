/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { mkdtempSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { need, root } from "../trial-root.ts"
import { gitCmd, makeBareRepo, scenario, deployDir } from "../trial-kit.ts"

await scenario("home folder: no network with a restart, growing pauses, and a bad save does not block others", async () => {
  const bare = makeBareRepo({ "god/INSTRUCTIONS.md": "Original online instruction.\n" })
  const bareOff = `${bare}.offline`
  const iso = mkdtempSync(`${root}/offline-iso-`)
  writeFileSync(`${iso}/.gitconfig`, "[user]\n\tname = Offline\n\temail = ichor@localhost\n")

  const runStep = async (code: string) => {
    const p = Bun.spawn([process.execPath, "-e", code], {
      cwd: join(deployDir, ".."), stdout: "pipe", stderr: "pipe",
      env: { PATH: process.env.PATH!, HOME: iso, ICHOR_HOME: `${iso}/ichor`, T3CODE_HOME: `${iso}/t3` },
    })
    const exit = await p.exited
    const out = await new Response(p.stdout).text(), err = await new Response(p.stderr).text()
    need(exit === 0, `Offline child failed (exit ${exit}):\nOUT: ${out}\nERR: ${err}`)
    return out.trim()
  }

  const preamble = `
      import * as store from ${JSON.stringify(join(deployDir, "../src/store.ts"))}
      import * as home from ${JSON.stringify(join(deployDir, "../src/home.ts"))}
      import { defaults } from ${JSON.stringify(join(deployDir, "../src/elastic.ts"))}
      store.save("server", { id: "alpha", ssh: null, on: true })
      store.show("server", { id: "alpha", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 4, load1: 0.1, freeGb: 16, totalGb: 32, diskGb: 100 } })
      store.save("settings", { id: "main", rent: { ...defaults }, home: ${JSON.stringify(bare)} })
      home.onAddressChange()
    `

  // Process 1: sync while online so the clone exists.
  await runStep(`${preamble}
      const st = await home.refresh()
      if (st.state !== "ok") throw new Error("Expected ok: " + JSON.stringify(st))
    `)

  // Take remote offline by moving the bare repo aside.
  renameSync(bare, bareOff)

  // Process 2: offline read returns last known state + offline reason; queues 1 permanently bad save + 2 good saves; checks growing pauses.
  await runStep(`${preamble}
      home.homeTiming.backoffBaseMs = 200
      home.homeTiming.backoffMaxMs = 2000
      const st0 = await home.refresh()
      if (st0.state !== "offline" || !st0.offline) throw new Error("Expected offline status: " + JSON.stringify(st0))
      const r0 = await home.read("god/INSTRUCTIONS.md")
      if (!r0 || r0.text !== "Original online instruction.\\n" || !r0.offline) throw new Error("Offline read failed: " + JSON.stringify(r0))

      const bad = await home.save([{ op: "replace", path: "god/INSTRUCTIONS.md", old: "MISSING_PASSAGE_NEVER_EXISTS", text: "nope" }], "Bad save", "the owner", "off-bad-1")
      const g1 = await home.save([{ op: "append", path: "god/INSTRUCTIONS.md", text: "Offline line 1.\\n" }], "Offline save 1", "the owner", "off-good-1")
      const g2 = await home.save([{ op: "append", path: "god/INSTRUCTIONS.md", text: "Offline line 2.\\n" }], "Offline save 2", "the owner", "off-good-2")
      if (!bad.ok || bad.pushed || !g1.ok || g1.pushed || !g2.ok || g2.pushed) throw new Error("Expected all 3 queued while offline")

      const overlaid = await home.read("god/INSTRUCTIONS.md")
      if (!overlaid?.text.includes("Offline line 1.") || !overlaid.text.includes("Offline line 2.")) throw new Error("Overlay missing queued saves: " + JSON.stringify(overlaid))
      if (home.status().pending !== 3) throw new Error("Expected 3 pending, got " + home.status().pending)
    `)

  // Verify growing backoff on repeated offline retries in Process 3 (after a restart!).
  await runStep(`${preamble}
      import { Database } from "bun:sqlite"
      home.homeTiming.backoffBaseMs = 150
      home.homeTiming.backoffMaxMs = 2000
      const db = new Database(${JSON.stringify(`${iso}/ichor/home.db`)})
      db.run("UPDATE pending SET next_at = 0 WHERE id = 'off-bad-1'")
      const before = db.query("SELECT tries, next_at FROM pending WHERE id = 'off-bad-1'").get()
      await home.refresh()
      const after1 = db.query("SELECT tries, next_at FROM pending WHERE id = 'off-bad-1'").get()
      const wait1 = after1.next_at - Date.now()
      db.run("UPDATE pending SET next_at = 0 WHERE id = 'off-bad-1'")
      await home.refresh()
      const after2 = db.query("SELECT tries, next_at FROM pending WHERE id = 'off-bad-1'").get()
      const wait2 = after2.next_at - Date.now()
      db.close()
      if (!(after2.tries > after1.tries && wait2 > wait1)) throw new Error("Expected growing backoff: " + JSON.stringify({ before, after1, after2, wait1, wait2 }))
    `)

  // Restore network and restart in Process 4: bad save fails without blocking good saves 1 & 2, which push in FIFO order!
  renameSync(bareOff, bare)
  await runStep(`${preamble}
      import { Database } from "bun:sqlite"
      const db = new Database(${JSON.stringify(`${iso}/ichor/home.db`)})
      db.run("UPDATE pending SET next_at = 0")
      db.close()
      const st = await home.refresh()
      if (st.state !== "ok" || st.pending !== 0) throw new Error("Expected flushed ok state: " + JSON.stringify(st))
      if (!st.failed.some(f => f.id === "off-bad-1" && f.error.includes("Could not find"))) throw new Error("Expected bad save reported in failed: " + JSON.stringify(st.failed))
    `)

  const finalContent = gitCmd(["--git-dir", bare, "show", "main:god/INSTRUCTIONS.md"])
  need(finalContent === "Original online instruction.\nOffline line 1.\nOffline line 2.\n", `Expected FIFO offline saves applied:\n${finalContent}`)
  const logIds = gitCmd(["--git-dir", bare, "log", "--format=%(trailers:key=Ichor-Save,valueonly=true)", "main"]).trim().split("\n").filter(Boolean)
  need(logIds[0] === "off-good-2" && logIds[1] === "off-good-1", `Expected FIFO commit order [off-good-2, off-good-1], got ${JSON.stringify(logIds)}`)
})
