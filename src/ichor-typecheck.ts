import { createHmac, randomBytes } from "node:crypto"
import { closeSync, openSync, readFileSync, writeSync } from "node:fs"
import { join } from "node:path"
import { sameGitObjectFormat } from "./git-object-format.ts"
import type { Wait } from "./models.ts"
import { independentTypecheck } from "./proving.ts"
import { takeAgain } from "./shop.ts"
import { home } from "./store.ts"
import { needsIchorTypecheck } from "./ichor-repo.ts"
export { needsIchorTypecheck }
import type { Project, Proof, ProofRun, Server } from "./types.ts"

export const ICHOR_TSC_ID = "ichor-tsc"
const command = "bun x tsc --noEmit"
export { sameGitObjectFormat }

// Resolve extends, files, include and exclude with the installed compiler. A successful
// invocation with a narrowed root program cannot establish full coverage.
const coverage = String.raw`
import ts from "typescript"
import { existsSync, realpathSync } from "node:fs"
import { resolve, relative } from "node:path"
const root = process.cwd()
function invalid(message) {
  console.log("invalid " + message.replace(/[\r\n]+/g, " ").slice(0, 1000))
  process.exit(0)
}
function diagnostic(d) {
  invalid("tsconfig.json error TS" + d.code + ": " + ts.flattenDiagnosticMessageText(d.messageText, " "))
}
const config = ts.getParsedCommandLineOfConfigFile(resolve("tsconfig.json"), { noEmit: true }, {
  ...ts.sys, onUnRecoverableConfigFileDiagnostic: diagnostic
})
if (!config) process.exit(1)
if (config.errors.length) diagnostic(config.errors[0])
if (config.options.noCheck) invalid("Remove noCheck from tsconfig.json to enable TypeScript checking.")
const files = new Set(config.fileNames.map(f => relative(root, f)))
const tracked = Bun.spawnSync(["git", "ls-files", "-z", "--", "src", "deploy"])
if (tracked.exitCode !== 0) process.exit(1)
const paths = tracked.stdout.toString().split("\0").filter(f => /\.[cm]?tsx?$/i.test(f))
if (!paths.length) invalid("Restore tracked TypeScript files under src and deploy.")
// Same-name .tsx siblings may only enter the program through imports.
const missing = paths.filter(f => !files.has(f))
if (missing.length) {
  const program = ts.createProgram(config.fileNames, config.options)
  const excluded = missing.find(f => !program.getSourceFile(resolve(f)))
  if (excluded) invalid("Include " + excluded + " in the tsconfig.json program.")
}
const info = ts.getTsBuildInfoEmitOutputFilePath(config.options)
if (info && !resolve(info).startsWith(root + "/")) invalid("Keep tsBuildInfoFile inside the checkout.")
if (info && existsSync(info)) {
  const trackedInfo = Bun.spawnSync(["git", "ls-files", "--error-unmatch", "--", relative(root, info)])
  if (trackedInfo.exitCode !== 0) process.exit(1)
  invalid("Remove tracked incremental state " + relative(root, info) + " from Git.")
}
if (realpathSync("node_modules/.bin/tsc") !== realpathSync("node_modules/typescript/bin/tsc")) process.exit(1)
console.log(info ? resolve(info) : "no-incremental")
`

// Persist the HMAC signing key in Ichor's private local directory (0600, never in
// the document store or Git) so deploys and restarts keep valid receipts and running
// Angels intact while still rejecting any forged or tampered document-store entry.
// Removing the key file forces fresh TypeScript verification.
function loadSigningKey(): Buffer {
  const file = join(home, "tsc-signing.key")
  try {
    const existing = readFileSync(file)
    if (existing.length === 32) return existing
  } catch {}
  const key = randomBytes(32)
  try {
    const fd = openSync(file, "wx", 0o600)
    try { writeSync(fd, key) } finally { closeSync(fd) }
    return key
  } catch {
    try {
      const existing = readFileSync(file)
      if (existing.length === 32) return existing
    } catch {}
    return key
  }
}

const signing = loadSigningKey()
function receipt(r: ProofRun) {
  return createHmac("sha256", signing).update(JSON.stringify([
    ICHOR_TSC_ID, command, r.requested, r.commit, r.tree, r.code, r.at, r.ms, r.server, r.out, r.last,
  ])).digest("hex")
}

function fresh(r: ProofRun, commit: string | undefined, tree: string | undefined): boolean {
  return sameGitObjectFormat(commit, tree, r.requested, r.commit, r.tree)
    && r.commit === commit && r.requested === commit && r.tree === tree
    && r.reused === false && r.cache === "fresh" && r.cacheFrom === undefined && r.late === undefined
    && r.error === undefined && r.files === undefined && r.from === undefined && r.comparisonMain === undefined
    && !!r.out && !!r.server && Number.isSafeInteger(r.at) && r.at > 0 && Number.isSafeInteger(r.ms) && r.ms >= 0
}

export function validIchorTypecheck(proofs: readonly Proof[] | undefined, commit: string | undefined, tree: string | undefined): boolean {
  if (!sameGitObjectFormat(commit, tree) || !Array.isArray(proofs)) return false
  const entries = proofs.filter(p => p?.id === ICHOR_TSC_ID)
  const proof: Proof | undefined = entries[0], r = proof?.now
  return entries.length === 1 && proof?.state === "ok" && proof.what?.run === command
    && Object.keys(proof.what).length === 1 && !proof.before && !proof.why
    && !!r && fresh(r, commit, tree) && r.code === 0 && r.key === receipt(r)
}

type CompilerWait = Wait & { missingCandidate?: boolean }

export async function runIchorTypecheck(p: Project, on: Server, commit: string, tree: string): Promise<Proof | CompilerWait> {
  const wait: CompilerWait = { wait: "Waiting for complete TypeScript evidence from a worker.", cause: "room" }
  if (!needsIchorTypecheck(p) || !sameGitObjectFormat(commit, tree)) return wait
  const first = await compile(p, on, commit, tree)
  if (first || !on.rented) return first ?? wait
  // Retry only the missing compiler proof. Replaying the entire batch on the
  // same rental can keep valid test results from ever reaching the Party.
  const retry = takeAgain(p)
  if (!retry) return wait
  try { return await compile(p, retry.server, commit, tree, true) ?? wait }
  finally { retry.leave() }
}

const SAFE_REASON = /^(?:prep-(?:timeout|killed):(?:json|install|coverage)|bad-exit:\d+|id-format|prefix|format|ms-limit|base64|size|invalid-shape|nonempty-zero|lost)$/

async function compile(p: Project, on: Server, commit: string, tree: string, beside = false): Promise<Proof | CompilerWait | undefined> {
  const started = Date.now()
  // Never put the worker response, environment or repository address in logs.
  const missing = (reason: string) => {
    console.warn("Incomplete TypeScript proof", on.id, commit.slice(0, 12), beside ? "retry" : "primary", reason, Date.now() - started, "ms")
    return undefined
  }
  try {
    const result = await independentTypecheck(p, on, commit, tree, command, coverage, beside)
    // Only a completed fetch on an owned worker can retire a saved candidate.
    if ("wait" in result && result.missingCandidate && !on.rented) return result
    if ("wait" in result) {
      const safe = result.reason && SAFE_REASON.test(result.reason) ? result.reason : undefined
      return missing(safe
        ?? (result.executionTimeout ? "execution timeout"
          : result.cause === "git" || result.cause === "owner" ? "repository unavailable"
          : result.wait.includes("checkout") || result.wait.includes("commit and tree") ? "checkout mismatch"
          : result.wait.includes("fresh TypeScript") ? "incomplete response" : "worker unavailable"))
    }
    if (!("run" in result)) return missing("checkout failed")
    if (!fresh(result.run, commit, tree) || result.run.server !== on.id) return missing("invalid receipt")
    const now = result.run
    const diagnostic = result.failure
    if (now.code === 0 ? !!diagnostic : !diagnostic || (now.code !== 1 && now.code !== 2)) return missing("invalid compiler exit")
    if (now.code === 0) now.key = receipt(now)
    return { id: ICHOR_TSC_ID, what: { run: command }, now, state: diagnostic ? "bad" : "ok", ...(diagnostic && { why: diagnostic }) }
  } catch {
    return missing("worker exception")
  }
}
