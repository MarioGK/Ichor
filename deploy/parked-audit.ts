/** Snapshot durable worker history. No worker calls, launch reconciliation, fetch or checkout. */
import { createHash } from "node:crypto"
import type { Kept, KeptTask } from "../src/engine/kept.ts"
import { hide } from "../src/secret.ts"

const digest = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex")
const safe = (s: string) => /^[\w./:-]+$/.test(s) && hide(s) === s ? s : "redacted-" + digest(s)
const sha = (s?: string) => s && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s) ? s : undefined
const unique = <T>(values: T[]) => [...new Set(values)]
const key = (r: { thread: string; server: string; started: number }) => digest([r.server, r.thread, r.started])
type Git = {
  tip(ref: string): string | undefined
  contains(base: string, head: string): boolean | undefined
}

// Use only objects already present in a trusted workspace clone. Reject even a valid clone of another project.
function repository(path: string, url: string): Git | undefined {
  const git = (...args: string[]) => Bun.spawnSync(["git", "--no-replace-objects", "-C", path, ...args], {
    env: { PATH: process.env.PATH, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_ALLOW_PROTOCOL: "" },
  })
  const origin = git("config", "--get", "remote.origin.url")
  if (!url || origin.exitCode || origin.stdout.toString().trim() !== url) return
  return {
    tip(ref) {
      const r = git("for-each-ref", "--format=%(objectname) %(refname)", ref)
      if (r.exitCode !== 0) throw Error("Unavailable refs")
      const match = r.stdout.toString().split("\n").find(line => line.endsWith(" " + ref))
      return sha(match?.split(" ")[0])
    },
    contains(base, head) {
      if (!sha(base) || !sha(head)) return
      const r = git("merge-base", "--is-ancestor", base, head)
      return r.exitCode === 0 ? true : r.exitCode === 1 ? false : undefined
    },
  }
}

function observe(q: Kept, t: KeptTask, tasks: KeptTask[], git?: Git) {
  const history = [
    ...(q.lostTasks ?? []).flatMap(a => a.n === t.n && a.run ? [a.run] : []),
    ...(q.agents ?? []).filter(a => a.n === t.n && ["builder", "tester", "repair", "scout"].includes(a.role)),
    ...(t.run ? [t.run] : []),
  ]
  const attempts = new Map<string, { server: string; thread: string; started: number; ended?: number; branch?: string }>()
  let ambiguous = false
  for (const r of history) {
    const item = { server: safe(r.server), thread: safe(r.thread), started: r.started, ended: r.ended, branch: r.branch && safe(r.branch) }
    if ([...attempts.values()].some(a => a.thread === item.thread &&
        (a.server !== item.server || (a.branch && item.branch && a.branch !== item.branch)))) ambiguous = true
    attempts.set(key(item), item)
  }
  const runs = [...attempts.values()].sort((a, b) => a.started - b.started || key(a).localeCompare(key(b)))
  const park = t.parked
  const openRuns = runs.filter(r => !r.ended).length
  const original = park && runs.find(a => a.thread === safe(park.thread))
  if (park && original && ((park.from && safe(park.from) !== original.server) ||
      (park.branch && original.branch && safe(park.branch) !== original.branch))) ambiguous = true
  const origin = park?.branch ?? original?.branch
  const pending = t.workerStart
  const pickup = pending?.base.startsWith("origin/") && pending.base.endsWith("-parked")
    ? pending.base.slice(7) : !park && t.run?.branch ? t.run.branch + "-parked" : undefined
  const ref = (branch?: string) => branch ? git?.tip("refs/remotes/origin/" + branch) : undefined
  const snapshot = sha(park?.snapshot)
  const parkedTip = park && git?.tip("refs/ichor/parked/" +
    (snapshot ? "writer-" + snapshot : park.thread.replace(/[^A-Za-z0-9_-]/g, "-")))
  const copy = t.sleepCopy
  const saved = unique([snapshot, parkedTip].filter((x): x is string => !!x))
  const sleepReceipt = copy && copy.thread === park?.thread && copy.branch === origin && copy.server === original?.server
    ? sha(copy.commit) : undefined
  if (saved.length > 1 || (sleepReceipt && saved.some(s => s !== sleepReceipt)) || (park?.snapshot && !snapshot)) ambiguous = true
  const dependencies = t.after.filter(n => {
    const matches = tasks.filter(a => a.n === n)
    return matches.length !== 1 || matches[0]?.state !== "done"
  })
  const proofs = [...(t.proofs ?? []), ...(q.proofs ?? []).filter(p => p.n === t.n)]
    .map(p => ({ id: safe(p.id), state: p.state, identity: digest([p.what, p.now, p.before, p.shot]) }))
  const events = unique((q.events ?? []).filter(e => e.n === t.n &&
    ["begun", "again", "lost", "done", "check", "step"].includes(e.what)).map(e => e.at + "/" + e.what + "/" + (e.step ?? "")))
  const pickupTip = ref(pickup)
  return {
    quest: safe(q.id), number: q.n, task: safe(t.id), n: t.n, state: t.state, questState: q.state,
    dependencies, behind: q.behind ?? [], launch: pending && { branch: safe(pending.branch), server: safe(pending.server),
      phase: pending.phase ?? "unknown", identity: digest([pending.key, pending.token]) },
    questLaunch: !!q.workerStart, tries: t.tries, recoveryAttempts: t.providerRecovery?.attempts,
    runs, openRuns, threadCount: unique(runs.map(r => r.thread)).length, attemptCount: runs.length,
    current: t.run && key({ ...t.run, server: safe(t.run.server), thread: safe(t.run.thread) }), events,
    parkedThread: park && safe(park.thread), originalBranch: origin && safe(origin), originalTip: ref(origin),
    pickupBranch: pickup && (pending || pickupTip) ? safe(pickup) : undefined, pickupTip, saved, sleepReceipt,
    base: sha(t.base), commit: sha(t.commit), proved: sha(t.proved), proofs,
    result: t.result || t.summary ? digest([t.result, t.summary]) : undefined,
    evidence: ambiguous ? "ambiguous" : !runs.length || (park && !original) ? "missing history"
      : park && !saved.length ? git ? "missing saved commit" : "unavailable saved commit" : "recorded",
  }
}

type Row = ReturnType<typeof observe>
type Snapshot = { project: string; selection: number[]; rows: Row[]; gaps: string[] }

export function snapshot(project: string, selection: number[], quests: Kept[], tasks: KeptTask[], git?: Git): Snapshot {
  const rows: Row[] = [], gaps: string[] = []
  for (const n of selection) {
    const matches = quests.filter(q => q.project === project && q.n === n)
    const q = matches[0]
    if (!q || matches.length !== 1) {
      gaps.push(`Q${n} ${q ? "ambiguous" : "missing"} quest`)
      continue
    }
    const parts = tasks.filter(t => t.quest === q.id).sort((a, b) => a.n - b.n)
    if (!parts.length) gaps.push(`Q${n} missing tasks`)
    for (const t of parts) {
      if (parts.some(a => a !== t && (a.n === t.n || a.id === t.id))) {
        gaps.push(`Q${n}:${t.n} ambiguous task`)
        continue
      }
      rows.push(observe(q, t, parts, git))
    }
  }
  return { project: safe(project), selection, rows, gaps }
}

export function compare(before: Snapshot, after: Snapshot, git?: Git) {
  if (before.project !== after.project || digest(before.selection) !== digest(after.selection) ||
      !before.rows.length || before.gaps.length) throw Error("Invalid baseline")
  return before.rows.map(old => {
    const row = after.rows.find(r => r.quest === old.quest && r.task === old.task && r.n === old.n && r.number === old.number)
    const pair = Number(old.number) + ":" + Number(old.n)
    if (!row) return { pair, flags: ["lost evidence", ...(old.state === "done" ? ["changed completed work"] : [])] }
    const flags: string[] = []
    if (old.state === "done" && old.parkedThread) flags.push("completed task protected")
    const added = row.runs.filter(r => !old.runs.some(a => key(a) === key(r)))
    const progress = row.events.filter(e => !old.events.includes(e))
    if (row.openRuns > 1 || progress.filter(e => e.endsWith("/begun/")).length > 1 ||
        added.length > 1 || row.tries > old.tries + 1 || (old.state === "done" && added.length))
      flags.push("possible duplicate execution")
    if ((old.commit && !row.commit) || (old.proved && !row.proved) ||
        old.proofs.some(p => !row.proofs.some(a => a.id === p.id && a.identity === p.identity && (p.state !== "ok" || a.state === "ok"))) ||
        old.runs.some(r => !row.runs.some(a => key(a) === key(r) && a.branch === r.branch)) ||
        old.events.some(e => !row.events.includes(e)) || (old.result && !row.result)) flags.push("lost evidence")
    if (old.state === "done" && (row.state !== "done" || old.commit !== row.commit || old.result !== row.result ||
        old.proved !== row.proved || old.current !== row.current || old.tries !== row.tries ||
        digest(old.proofs) !== digest(row.proofs))) flags.push("changed completed work")
    if (row.dependencies.length || row.behind.length) flags.push("dependency hold")
    if (row.launch || row.questLaunch) flags.push("launch hold")
    if (row.parkedThread && !old.parkedThread) flags.push("new parked work")
    if (row.evidence !== "recorded") flags.push(row.evidence)
    if (old.parkedThread) {
      const run = added[0]
      const tip = row.pickupTip
      const sources = unique([...old.saved, ...(old.originalTip ? [old.originalTip] : [])])
      if (old.evidence !== "recorded" || !old.saved.length || !old.originalBranch) flags.push("unverified source")
      if (!row.parkedThread && !tip) flags.push("lost pickup evidence")
      if (row.parkedThread && old.saved.some(s => !row.saved.includes(s))) flags.push("lost saved evidence")
      if (run && row.runs.some(a => !a.ended && key(a) !== key(run))) flags.push("prior attempt unresolved")
      if (run && old.questLaunch) flags.push("verify quest launch release")
      if (run && (old.dependencies.length || old.behind.length)) flags.push("verify dependency release")
      if (run && old.launch && (old.launch.branch !== run.branch || old.launch.server !== run.server ||
          old.pickupBranch !== row.pickupBranch))
        flags.push("launch mismatch")
      if (old.pickupTip && old.pickupTip !== tip) flags.push("pickup changed")
      if (run && tip && row.commit) {
        const ancestry = [...sources.map(s => git?.contains(s, tip)), git?.contains(tip, row.commit)]
        if (ancestry.includes(false)) flags.push("divergent work")
        if (ancestry.includes(undefined)) flags.push("unavailable ancestry")
      }
      if (!flags.length && run && run.branch && row.current === key(run) && !row.parkedThread &&
          row.pickupBranch === run.branch + "-parked" && tip && row.commit && row.commit !== old.commit &&
          (row.commit !== tip || progress.some(e => e.endsWith("/done/"))) &&
          (row.state === "done" || row.state === "running") && run.thread !== old.parkedThread &&
          run.started > Math.max(...old.runs.map(a => a.started))) flags.push("verified resumption")
      if (!flags.length) flags.push("pickup unproven")
    }
    return { pair, flags, originalBranch: old.originalBranch && safe(old.originalBranch), saved: old.saved.map(sha),
      newAttempts: added.length, progress, from: safe(old.state), to: row.state }
  })
}

async function main(args: string[]) {
  const option = (name: string) => {
    const index = args.indexOf(name)
    if (index < 0) return
    const value = args.splice(index, 2)[1]
    if (!value?.trim() || value.startsWith("--")) throw Error("Missing option")
    return value
  }
  let project, repo, baseline
  try {
    project = option("--project")
    repo = option("--repo")
    baseline = option("--before")
    if (!project || !args.length || args.some(n => !/^[1-9]\d*$/.test(n) || !Number.isSafeInteger(+n))) throw Error()
  } catch {
    console.error("bun deploy/parked-audit.ts --project ID [--repo PATH] [--before FILE] Q ...")
    return 2
  }
  try {
    const { readWorkerStore, all, get } = await import("../src/store.ts")
    await readWorkerStore()
    const p = get("project", project)
    if (!p) throw Error()
    const git = repo ? repository(repo, p.url) : undefined
    if (repo && !git) throw Error()
    const selection = unique(args.map(Number)).sort((a, b) => a - b)
    const report = snapshot(project, selection, all("quest"), all("task"), git)
    const comparison = baseline ? compare(await Bun.file(baseline).json(), report, git) : undefined
    console.log(JSON.stringify({ ...report, comparison }, null, 2))
    return report.gaps.length || comparison?.some(c => c.flags.some(f => f !== "verified resumption")) ? 1 : 0
  } catch {
    console.error("Unavailable workspace, store, repository or matching baseline. Recovery unproven.")
    return 1
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
