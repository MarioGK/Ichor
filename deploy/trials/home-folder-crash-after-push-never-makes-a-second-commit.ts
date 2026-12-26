/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { need, root } from "../trial-root.ts"
import { gitCmd, makeBareRepo, scenario, deployDir } from "../trial-kit.ts"

await scenario("home folder: crash after push never makes a second commit", async () => {
  const bare = makeBareRepo({ "god/INSTRUCTIONS.md": "Before crash.\n" })
  const iso = mkdtempSync(`${root}/crash-iso-`)
  writeFileSync(`${iso}/.gitconfig`, "[user]\n\tname = Crash\n\temail = ichor@localhost\n")
  const pidFile = `${iso}/child.pid`
  const hookFired = `${iso}/hook-fired`
  const hookPath = `${bare}/hooks/post-receive`
  writeFileSync(hookPath, `#!/usr/bin/env bash
touch ${JSON.stringify(hookFired)}
if [ -f ${JSON.stringify(pidFile)} ]; then
  pid=$(cat ${JSON.stringify(pidFile)})
  kill -9 "$pid" 2>/dev/null || true
fi
`)
  chmodSync(hookPath, 0o755)

  const preamble = `
      import * as store from ${JSON.stringify(join(deployDir, "../src/store.ts"))}
      import * as home from ${JSON.stringify(join(deployDir, "../src/home.ts"))}
      import { defaults } from ${JSON.stringify(join(deployDir, "../src/elastic.ts"))}
      store.save("server", { id: "alpha", ssh: null, on: true })
      store.show("server", { id: "alpha", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 4, load1: 0.1, freeGb: 16, totalGb: 32, diskGb: 100 } })
      store.save("settings", { id: "main", rent: { ...defaults }, home: ${JSON.stringify(bare)} })
      home.onAddressChange()
    `

  // Process 1: writes its own PID, then calls home.save(); bare repo post-receive hook SIGKILLs it after push!
  const crashChild = Bun.spawn([process.execPath, "-e", `
      import { writeFileSync } from "node:fs"
      writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
      ${preamble}
      await home.save([{ op: "append", path: "god/INSTRUCTIONS.md", text: "Pushed before crash.\\n" }], "Save before crash", "the owner", "crash-save-1")
    `], {
    cwd: join(deployDir, ".."), stdout: "pipe", stderr: "pipe",
    env: { PATH: process.env.PATH!, HOME: iso, ICHOR_HOME: `${iso}/ichor`, T3CODE_HOME: `${iso}/t3` },
  })
  const exit1 = await crashChild.exited
  need(existsSync(hookFired), "post-receive hook did not fire.")
  need(exit1 !== 0, `Expected child to die from SIGKILL, exited with ${exit1}.`)

  const countBeforeRecovery = Number(gitCmd(["--git-dir", bare, "rev-list", "--count", "main"]).trim())
  need(countBeforeRecovery === 2, `Expected 2 commits (initial + crash-save-1), got ${countBeforeRecovery}.`)
  const { Database } = await import("bun:sqlite")
  const checkDb = new Database(`${iso}/ichor/home.db`, { readonly: true })
  const stuckRow = checkDb.query<{ id: string }, []>("SELECT id FROM pending WHERE id = 'crash-save-1'").get()
  checkDb.close()
  need(stuckRow?.id === "crash-save-1", "Pending row must still exist in home.db right after crash.")

  // Remove the killer hook and restart in Process 2: must detect Ichor-Save trailer and make ZERO second commit!
  rmSync(hookPath, { force: true })
  const recoverChild = Bun.spawn([process.execPath, "-e", `
      ${preamble}
      const st = await home.refresh()
      if (st.state !== "ok" || st.pending !== 0) { console.error("Recovery failed:", st); process.exit(1) }
    `], {
    cwd: join(deployDir, ".."), stdout: "pipe", stderr: "pipe",
    env: { PATH: process.env.PATH!, HOME: iso, ICHOR_HOME: `${iso}/ichor`, T3CODE_HOME: `${iso}/t3` },
  })
  const exit2 = await recoverChild.exited
  need(exit2 === 0, `Recovery child failed: ${await new Response(recoverChild.stderr).text()}`)
  const countAfterRecovery = Number(gitCmd(["--git-dir", bare, "rev-list", "--count", "main"]).trim())
  need(countAfterRecovery === countBeforeRecovery, `Crash recovery made a duplicate commit: before=${countBeforeRecovery} after=${countAfterRecovery}`)
})
