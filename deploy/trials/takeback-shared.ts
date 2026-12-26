/** Two that went live together made the very same change: taking one out must not take it from the other. Real Git. */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { root } from "../trial-root.ts"
import type { Trial } from "../trial.ts"

export default async ({ scenario, need: must, gitCmd }: Trial) => {
  const need: Trial["need"] = must

  await scenario("the train: finished quests that wait are joined — take it back: a change that two of a train both made stays for the other", async c => {
    const { lookUndo } = await import("../../src/undo.ts")
    // The engine runs Git in a login shell. Reproduce Git 2.39's missing option even on newer hosts.
    writeFileSync(join(root, ".bash_profile"), `
git() {
  if [[ $1 == merge-tree ]]; then
    for arg in "$@"; do
      case "$arg" in --merge-base|--merge-base=*) return 129 ;; esac
    done
  fi
  command git "$@"
}
`, { flag: "wx" })
    const p = c.project({ push: "alone" }, { "setting.txt": "disabled\n", "run.sh": "#!/bin/sh\n" })
    const dir = mkdtempSync(join(tmpdir(), "train-"))
    const git = (...args: string[]) => gitCmd(args, dir).trim()
    try {
      gitCmd(["clone", "-q", p.url, dir])
      const branch = (name: string, from: string, files: Record<string, string>, executable?: string) => {
        git("checkout", "-q", "-b", name, from)
        for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text)
        if (executable) chmodSync(join(dir, executable), 0o755)
        git("add", "-A")
        git("commit", "-q", "-m", name)
        return git("rev-parse", "HEAD")
      }
      /** Joins the second into the first, puts both on main and says what that version is. */
      const together = (lead: string, rider: string) => {
        git("checkout", "-q", "-b", `${lead}-joined`, lead)
        git("merge", "-q", "--no-ff", "--no-edit", rider)
        const joined = git("rev-parse", "HEAD")
        git("push", "-q", "-f", "origin", `${joined}:refs/heads/main`)
        return joined
      }

      const base = git("rev-parse", "HEAD")
      const rose = branch("rose", base, { "setting.txt": "enabled\n", "rose.txt": "rose\n" })
      const tulip = branch("tulip", base, { "setting.txt": "enabled\n", "tulip.txt": "tulip\n" })
      let commit = together("rose", "tulip")
      const look = async (tip: string, other?: string) => {
        const r = await lookUndo(p, { n: 1, title: "x", base, tip, commit }, [], other ? [{ base, tip: other, joined: other === commit }] : [])
        need("found" in r, `The look found nothing: ${JSON.stringify(r)}`)
        return r.found.can
      }
      need(await look(rose, tulip) === "clash", "The lead must not come out: the rider needs the same change.")
      need(await look(tulip, rose) === "clash", "The rider must not come out: the lead needs the same change.")
      need(await look(tulip, commit) === "clash", "Also when the lead's own version is not known.")

      const quest = (n: number, tip: string, mate: number) => {
        const q = {
          id: `q-same-${n}`, n, project: p.id, title: `Same ${n}`, goal: "The setting is enabled.", state: "delivered" as const,
          round: 1, at: Date.now(), ended: Date.now(), pushed: Date.now(), closed: true, cleaned: true,
          // Without a record, tick schedules a legacy cleanup sweep even for a cleaned quest.
          cleanup: { tries: 1, at: Date.now(), left: [] },
          base, commit, passed: tip, train: { with: [mate], own: tip },
        }
        c.store.save("quest", q)
        return q
      }
      const first = quest(901, rose, 902)
      quest(902, tulip, 901)
      c.act(first, "back")
      const asks = await c.waitFor(first.id, x => x.undo?.state === "asks")
      const found = asks.undo!.found
      need(found?.can === "clash" && found.with?.map(x => x.n).join() === "902", `No yes, and the other is named: ${JSON.stringify(asks.undo)}`)

      // Files of their own still come out alone, also when the lead's own version is not known.
      git("push", "-q", "-f", "origin", `${base}:refs/heads/main`)
      const lily = branch("lily", base, { "lily.txt": "lily\n" })
      const iris = branch("iris", base, { "iris.txt": "iris\n" })
      commit = together("lily", "iris")
      need(await look(lily, iris) === "yes", "The lead with its own file comes out.")
      need(await look(iris, commit) === "yes", "The rider with its own file comes out beside an unknown lead.")

      // Start from the same landing each time. Main must end up exactly as the other quest left it.
      for (const [n, take, keep] of [[903, lily, iris], [905, iris, lily]] as const) {
        git("push", "-q", "-f", "origin", `${commit}:refs/heads/main`)
        const target = quest(n, take, n + 1)
        quest(n + 1, keep, n)
        c.act(target, "back")
        const asked = await c.waitFor(target.id, x => x.undo?.state === "asks")
        need(asked.undo?.found?.can === "yes", `Separate files must come out alone: ${JSON.stringify(asked.undo)}`)
        c.act(asked, "back", "yes")
        const taken = await c.waitFor(target.id, x => x.state === "stopped" && x.undo?.state === "taken")
        need(taken.undo?.back === c.mainCommit(p), `Quest ${n}'s take-back must be on main.`)
        const tree = git("--git-dir", p.url, "rev-parse", "main^{tree}")
        need(tree === git("rev-parse", `${keep}^{tree}`), `Taking out ${take} must leave exactly ${keep} on main.`)
      }

      // This time Lily had already merged Iris in its own version, before the train landed.
      const lilyOwn = commit
      commit = together("iris", "lily-joined")
      need(await look(iris) === "yes", "The reverse patch alone removes iris.txt.")
      need(await look(iris, lilyOwn) === "clash", "Lily's own merge must keep iris.txt.")

      const oak = branch("oak", base, { "oak.txt": "oak\n" }, "run.sh")
      const pine = branch("pine", base, { "pine.txt": "pine\n" }, "run.sh")
      commit = together("oak", "pine")
      need(await look(oak) === "yes", "The reverse patch alone applies cleanly.")
      need(await look(oak, pine) === "clash", "The rider also made run.sh executable.")
      need(await look(pine, oak) === "clash", "The lead also made run.sh executable.")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}
