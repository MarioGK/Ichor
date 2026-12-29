/** All identifiers, refs, reports and bytes here are generated for loopback tests. */
import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Kept, KeptTask } from "../src/engine/kept.ts"

export function rentalFixture(home: string, disk: { id: string; instance: string; made: number; asleep: number }, project: string) {
  const { id, instance, made } = disk
  const repo = join(home, "ichor/git", project), remote = join(home, "origin.git")
  const git = (...args: string[]) => execFileSync("git", args, { cwd: home, stdio: "pipe", env: {
    HOME: home, PATH: process.env.PATH!, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  } }).toString().trim()
  mkdirSync(repo, { recursive: true })
  git("init", "-q", "--object-format=sha256", "--bare", "-b", "main", remote)
  git("init", "-q", "--object-format=sha256", "-b", "main", repo)
  const local = (...args: string[]) => git("-C", repo, ...args)
  const commit = (title: string) => {
    local("-c", "user.name=Test", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", title)
    return local("rev-parse", "HEAD")
  }
  writeFileSync(join(repo, "tracked"), "preserved content")
  local("add", "tracked")
  const base = commit("Base"), delivered = commit("Delivered")
  local("remote", "add", "origin", remote)
  local("push", "-q", "origin", "main")
  local("checkout", "-q", "--detach", base)
  const divergent = commit("Unmerged worker commit")
  local("checkout", "-q", "main")
  const quests: Kept[] = [], tasks: KeptTask[] = []
  const pending: string[] = [], retained: string[] = [], names: string[] = [], trees: string[] = []
  const separate = "ichor/q7-1-later"
  const tree = (label: string, branch: string, tip: string) => {
    trees.push("@tree " + label + " " + tip)
    names.push("@named " + tip + " refs|heads|" + branch.replaceAll("/", "|"))
  }
  tree("root", "main", delivered)
  for (let i = 1; i <= 79; ++i) {
    const n = i + 6, part = i, label = "q" + n + "-" + part + "-older", branch = "ichor/" + label
    const thread = "mcp:000000aa-1111-2222-3333-" + String(i).padStart(12, "0")
    const tip = i === 1 ? divergent : i === 2 ? base : delivered
    local("update-ref", "refs/heads/" + branch, tip)
    tree(label, branch, tip)
    if (i > 9) continue
    const run = { thread, branch, server: id, link: "", model: "test", started: made + 1, ended: made + 3000 }
    const q: Kept = { id: "q" + n, n, project, title: "Test", goal: "Private fixture", at: made, state: "delivered",
      ended: made + 9000, closed: true, cleaned: true, round: 1, commit: delivered,
      agents: [{ ...run, n: part, role: "builder", state: "failed" }] }
    const t: KeptTask = { id: q.id + "-task", quest: q.id, n: part, title: "Build", brief: "Fixture", role: "builder",
      after: [], state: "done", tries: 0, commit: delivered, run: i > 3 ? undefined : run }
    if (i <= 3) {
      t.retainedRental = { instance, made }
      t.parked = { branch, thread, said: "not-for-logs", ...(i !== 1 && { from: id, verifyTerminal: true }) }
      if (i === 1) t.workerStart = { server: id, title: "private-title", branch: separate, model: "test", had: 1,
        key: "private-attempt", token: "private-token", base: "origin/ichor/q" + n }
      retained.push("@thread " + label + " ran=failed,queued queued=0 background=0 active=false settled=false tree=true thread=" + thread)
    }
    pending.push("@pending " + thread + " " + label + " 2 " + new Date(made + 2400).toISOString() + " queued false false")
    quests.push(q)
    tasks.push(t)
  }
  local("bundle", "create", join(home, "complete.bundle"), "--all")
  const report = (name: string, rows: string[]) => writeFileSync(join(home, "fixture-" + name + ".txt"), rows.join("\n") + "\n")
  const plain = new Bun.CryptoHasher("sha256").update("synthetic export").digest("hex")
  const summary = "@export 16 " + plain + " 79 105 9 363 2018"
  const targets = [base, delivered, divergent]
  for (const name of ["export-meta-0711", "export-meta2-0711"]) report(name, [summary])
  report("proof-check-0714", [summary, ...targets.map(x => "@allref " + x)])
  report("work-metadata-0711", targets.map(x => "@tip " + x))
  report("names-0715", [summary, ...names])
  report("80-checkouts-0710", trees.map(x => x + " edits=0 skipped=0 env=0"))
  report("second-check-0713", trees.map(x => x + " edits=0 flags=0 conflicts=0 other=0"))
  report("turns-0709", retained)
  report("disk-0710", ["@status failed 15", "@status completed 81", "@status queued 9", ...pending])
  writeFileSync(join(home, "thread-history.json.gz.age"), "age-encryption.org/v1\nsynthetic ciphertext")
  writeFileSync(join(home, "verified-laptop.log"), plain + "  -\nexit=0\n")
  return { local, git, remote, separate, quests, tasks, delivered, divergent }
}
