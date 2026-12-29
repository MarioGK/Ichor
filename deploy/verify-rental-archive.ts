/** Offline verifier. Inspect the redacted evidence first. Seal only after a separate review of this exact inventory. */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { hash, inventoryDigest, readProof, review, requireProof, sha256, snapshot, stamp, validateApproval, type Approval } from "../src/rental-archive-proof.ts"

const text = (path: string) => readFileSync(path, "utf8")
const oid = (x?: string) => !!x && /^(?!0+$)(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(x)
const unique = (rows: string[]) => rows.length === new Set(rows).size
const one = (rows: string[][]) => { requireProof(rows.length === 1); return rows[0]! }
const positive = (s: string) => { requireProof(/^[1-9]\d*$/.test(s) && Number.isSafeInteger(+s)); return +s }
const worker = /^mcp:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const task = /^q[1-9]\d*-[1-9]\d*-[a-z0-9]+$/

function bundle(bytes: Buffer, names: Map<string, string>, targets: Set<string>, launches: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "ichor-archive-proof-"))
  try {
    const file = join(dir, "archive.bundle")
    writeFileSync(file, bytes, { mode: 0o600 })
    function git(...args: string[]) {
      const r = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never",
        "-c", "protocol.file.allow=always", ...args], { cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe",
        env: { PATH: process.env.PATH!, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0" } })
      requireProof(r.success, "The isolated Git restore failed.")
      return r.stdout.toString().trimEnd()
    }
    git("init", "-q", "--bare", "--object-format=" + ([...targets][0]!.length === 64 ? "sha256" : "sha1"), "check")
    git("-C", "check", "bundle", "verify", "--quiet", file)
    git("-C", "check", "fetch", "-q", "--no-tags", "--no-write-fetch-head", "--", file, "refs/*:refs/*")
    git("-C", "check", "fsck", "--full", "--strict", "--no-dangling")
    const refs = new Map<string, string>()
    for (const line of git("-C", "check", "for-each-ref", "--format=%(objectname) %(refname)").split("\n")) {
      const [tip, name] = line.split(" ")
      requireProof(oid(tip) && name && !refs.has(name))
      refs.set(name, tip!)
    }
    const saved = new Set(refs.values())
    for (const branch of launches) for (const prefix of ["refs/heads/", "refs/remotes/origin/"]) {
      requireProof(!refs.has(prefix + branch) && !refs.has(prefix + branch + "-parked"))
    }
    requireProof([...names].every(([name, tip]) => refs.get(name) === tip) && [...targets].every(id => saved.has(id)),
      "The restored bundle does not cover the source refs.")
    return sha256(bytes)
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

/** Read only the named summaries and the ciphertext. No history rows, messages or keys enter the controller. */
export function inventory(targetFile: string, reportPrefix: string, laptopLog: string, originOnly = false) {
  const target = readProof(snapshot, JSON.parse(text(targetFile)))
  const reports = dirname(reportPrefix), prefix = basename(reportPrefix), archive = dirname(laptopLog)
  const files = readdirSync(reports)
  const rows = (report: string, tag: string) => {
    const result: string[][] = []
    const start = prefix + report + "-"
    const matches = files.filter(name => name.startsWith(start) && /^\d+\.txt$/.test(name.slice(start.length)))
    requireProof(matches.length === 1, "Choose one complete, unambiguous set of reports.")
    for (const line of text(join(reports, matches[0]!)).split(/\r?\n/)) {
      if (line.trimStart().split(/\s/, 1)[0] !== "@" + tag) continue
      requireProof(line.startsWith("@" + tag + " ") && !/[\x00-\x1f]/.test(line))
      result.push(line.trimEnd().split(/ +/).slice(1))
    }
    requireProof(result.length)
    return result
  }
  const exports = ["export-meta", "export-meta2", "proof-check", "names"]
    .map(f => one(rows(f, "export")))
  requireProof(exports.every(row => row.length === 7 && stamp(row) === stamp(exports[0])))
  const [size, plain, threads, runs, queued, messages, items] = exports[0]!
  const history = { bytes: positive(size!), plain: readProof(hash, plain), threads: positive(threads!), runs: positive(runs!),
    queued: positive(queued!), messages: positive(messages!), items: positive(items!) }
  const laptop = text(laptopLog)
  requireProof(laptop.match(/^exit=.*$/gm)?.join() === "exit=0" &&
    [...laptop.matchAll(/^([a-f0-9]{64})\s/gm)].map(m => m[1]).join() === history.plain, "The decrypted digest was not confirmed.")
  const ciphertext = readFileSync(join(archive, "thread-history.json.gz.age"))
  requireProof(ciphertext.length && (/^age-encryption.org\/v1\n|^-----BEGIN AGE ENCRYPTED FILE-----/.test(ciphertext.subarray(0, 64).toString())))
  const encrypted = sha256(ciphertext)
  const names = new Map<string, string>(), targets = new Set<string>()
  for (const row of rows("proof-check", "allref")) {
    requireProof(row.length === 1 && oid(row[0]) && !targets.has(row[0]!))
    targets.add(row[0]!)
  }
  for (const row of rows("names", "named")) {
    const name = row[1]?.replaceAll("|", "/")
    requireProof(row.length === 2 && name?.startsWith("refs/") && !names.has(name) && targets.has(row[0]!))
    names.set(name!, row[0]!)
  }
  const first = rows("80-checkouts", "tree"), second = rows("second-check", "tree")
  const root = [...names.keys()].filter(n => n.startsWith("refs/heads/") && !n.startsWith("refs/heads/ichor/"))
  requireProof(root.length === 1 && first.length === second.length && unique(first.map(x => x[0]!)) &&
    unique(second.map(x => x[0]!)) && first.length === history.threads + 1)
  const checkouts = first.map(([name, tip, ...flags]) => {
    requireProof(name && tip && flags.join(" ") === "edits=0 skipped=0 env=0" &&
      second.some(([b, t, ...extra]) => b === name && t === tip && extra.join(" ") === "edits=0 flags=0 conflicts=0 other=0"))
    const ref = /^q\d+-/.test(name) ? "refs/heads/ichor/" + name : root[0]!
    requireProof(names.get(ref) === tip)
    return { branch: ref.slice("refs/heads/".length), tip, saved: originOnly ? "origin" as const : "bundle" as const }
  })
  const tips = rows("work-metadata", "tip").map(row => { requireProof(row.length === 1 && targets.has(row[0]!)); return row[0]! })
  requireProof(unique(tips) && checkouts.every(x => tips.includes(x.tip)))
  const statuses = rows("disk", "status")
  requireProof(unique(statuses.map(x => x[0]!)) && statuses.every(x => x.length === 2 &&
    ["completed", "failed", "queued", "cancelled", "rolled_back", "interrupted"].includes(x[0]!)) &&
    statuses.reduce((n, x) => n + positive(x[1]!), 0) === history.runs &&
    positive(one(statuses.filter(row => row[0] === "queued"))[1]!) === history.queued)
  const queue = rows("disk", "pending").map(([thread, name, ordinal, date, ...state]) => {
    requireProof(thread && worker.test(thread) && name && task.test(name) && ordinal === "2" && date &&
      new Date(date).toISOString() === date && Date.parse(date) >= target.made && Date.parse(date) < target.asleep &&
      state.join(" ") === "queued false false")
    return { thread: sha256(thread), branch: "ichor/" + name, ordinal: 2, run: stamp([history.plain, thread, ordinal, date]) }
  })
  requireProof(unique(checkouts.map(x => x.branch)) && queue.length === history.queued && unique(queue.map(x => x.thread)) && unique(queue.map(x => x.branch)) &&
    queue.every(q => checkouts.some(c => c.branch === q.branch)) && target.members.every(m =>
      queue.some(q => q.thread === m.thread && q.branch === m.branch)), "The queued turns do not match the original checkouts.")
  const retained = rows("turns", "thread")
  requireProof(retained.length === target.members.length && unique(retained.map(x => x[0]!)))
  for (const [name, ...fields] of retained) {
    const thread = fields.pop()
    requireProof(thread?.startsWith("thread=") && fields.join(" ") === "ran=failed,queued queued=0 background=0 active=false settled=false tree=true" &&
      target.members.some(m => m.branch === "ichor/" + name && m.thread === sha256(thread.slice(7))))
  }
  for (const { launch } of target.members) if (launch) requireProof(!names.has("refs/heads/" + launch.branch) &&
    !names.has("refs/heads/" + launch.branch + "-parked"))
  const saved = originOnly ? null : bundle(readFileSync(join(archive, "complete.bundle")), names, targets,
    target.members.flatMap(m => m.launch ? [m.launch.branch] : []))
  const evidence = { history, encrypted, bundle: saved, checkouts, queue, originTargets: originOnly ? [...targets].sort() : [] }
  const source = stamp([[...names].sort(), [...targets].sort(), tips.sort(), statuses.sort(), sha256(laptop)])
  const digest = inventoryDigest({ ...evidence, source })
  const summary = { snapshot: stamp(target), inventory: digest, encrypted, plain: history.plain, bundle: saved,
    namedRefs: names.size, refTargets: targets.size, checkouts: checkouts.length,
    queued: queue.length, threads: history.threads, runs: history.runs, members: target.members.length,
    launches: target.members.flatMap(m => m.launch ? [m.launch.record] : []) }
  return { target, evidence, source, digest, summary }
}

export function seal(input: ReturnType<typeof inventory>, independent: unknown): Approval {
  const check = readProof(review, independent)
  requireProof(check.checked <= Date.now() && Date.now() - check.checked < 30 * 60_000, "The independent review has expired.")
  return validateApproval({ format: 1, target: input.target, ...input.evidence, source: input.source, inventory: input.digest, review: check })
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2)
    const originOnly = args[0] === "--origin-only"
    if (originOnly) args.shift()
    const [action, target, reports, laptopLog, checked] = args
    requireProof(target && reports && laptopLog && (action === "inspect" && args.length === 4 || action === "seal" && args.length === 5))
    const data = inventory(target, reports, laptopLog, originOnly)
    console.log(JSON.stringify(checked ? seal(data, JSON.parse(text(checked))) : data.summary))
  } catch {
    console.error("Archive verification failed. Check the original reports, archive, controller snapshot and independent review.")
    process.exitCode = 1
  }
}
