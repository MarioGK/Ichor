/**
 * Proof evidence validation, cache provenance checks, and dual-log formatting for `src/proving.ts`.
 * Rejects inconclusive old-side runs (timeouts, null exits, checkout/infrastructure errors),
 * validates comparison provenance before cache reuse, clones cached runs without mutation,
 * and exposes separately labelled sanitized old and new logs in `proofText` and `formatProofs`.
 */
import { hide } from "./secret.ts"
import type { Proof, ProofCache, ProofFile, ProofRun, Prove } from "./types.ts"

export type MediaReader = (id: string) => Promise<{ bytes: Uint8Array } | undefined>

function clampMinutes(minutes?: number): number {
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) return 5
  return Math.min(30, minutes)
}

const INFRA_EXIT_REASONS: Readonly<Record<number, string>> = {
  124: "timed out (exit 124)",
  126: "could not execute (exit 126)",
  127: "failed because a command was not found (exit 127)",
  128: "failed with a git/checkout error (exit 128)",
  137: "was killed (exit 137)",
  143: "was terminated (exit 143)",
}

/** A summary that counts nothing, or a test whose name only speaks of errors. */
const NO_FAILURE = /^\s*(?:PASS|ok|✓|✔)\b|^\s*[✓✔]|\b0 (?:failed|failures|errors)\b|^\s*(?:FAIL|Failed)\s*:?\s*0\b/

const TRIAL_TIMEOUT = /^(?:FAIL\s+.*?:\s*|error:\s*)?Timed out waiting for:/i

// Use the same expression for the complete worker log and the retained excerpt.
export const MISSING_JOURNEY_TOOL = "Required (chromium|Xvfb|nats-server|mailpit) not found|BRYTA_(CHROMIUM|XVFB|NATS_SERVER|MAILPIT): configured executable cannot run"
const missingJourneyTool = new RegExp(MISSING_JOURNEY_TOOL, "i")
const INFRA_LINE = /\b(?:could not be checked out|is not in the new commit|no base commit was given|invalid test file path|command not found|mise ERROR|No space left on device|Cannot allocate memory|No scenario matched|fatal:\s*(?:pathspec|bad revision|reference is not a tree|invalid reference|not a git repository)|error:\s*pathspec|git\s+(?:checkout|worktree)\s+failed)\b|^\s*(?:bash|sh|zsh):\s+.*:\s+(?:No such file or directory|not found|Permission denied)\b/i

const STARTUP_IMPORT_LINE = /\b(?:Cannot find module|Cannot find package|ERR_MODULE_NOT_FOUND|ERR_PACKAGE_PATH_NOT_EXPORTED|ModuleNotFoundError|ImportError|ModuleNotFound|Module not found|Failed to resolve import|Could not resolve(?: module| import)?|Script not found|Export named\s+['"`][^'"`]+['"`]\s+not found in module|No matching export in\s+['"`][^'"`]+['"`]\s+for import|does not provide an export named|Cannot use import statement outside a module|error TS(?:2307|2305|2724):)\b|(?:^|\b)SyntaxError:\s*(?!.*JSON)(?:Export named|Import\b|Cannot use import|The requested module|Unexpected (?:token|identifier|keyword|end of input)|Expected\b)/i

/**
 * Classifies trial timeouts, infrastructure, checkout, missing-import, missing-export, missing-script, or module
 * startup failures from captured output before reducing it to `run.last`. Returns the sanitized
 * matching failure line, or undefined when the output looks like a normal test run.
 */
export function classifyBeforeOutputFailure(output: string): string | undefined {
  if (!output) return undefined
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.replace(/\x1b\[[0-9;]*m/g, "").trim()
    if (TRIAL_TIMEOUT.test(line)) return hide(line).slice(0, 200)
    if (!line || NO_FAILURE.test(line)) continue
    if (INFRA_LINE.test(line) || missingJourneyTool.test(line) || STARTUP_IMPORT_LINE.test(line)) {
      return hide(line).slice(0, 200)
    }
  }
  return undefined
}

/** Explains why a `before` run is inconclusive (timeout, null exit, checkout/missing-file, startup/import or infrastructure failure), or undefined if it completed normally. */
export function inconclusiveBeforeReason(run: ProofRun, mins: number, expected = 0): string | undefined {
  if (run.error) {
    return `The check on the code from before failed to run: ${hide(run.error)}`
  }
  if (run.late) {
    return `The check on the code from before timed out after ${mins} ${mins === 1 ? "minute" : "minutes"}, so it proves nothing.`
  }
  if (run.code === null || !Number.isInteger(run.code)) {
    return "The check on the code from before ended without an exit code, so it proves nothing."
  }
  if (run.code !== expected) {
    const exitWhy = INFRA_EXIT_REASONS[run.code]
    if (exitWhy) {
      return `The check on the code from before ${exitWhy}, so it proves nothing.`
    }
    const outputWhy = run.last ? classifyBeforeOutputFailure(run.last) : undefined
    if (outputWhy) {
      return `The check on the code from before was inconclusive (${outputWhy}), so it proves nothing.`
    }
  }
  return undefined
}

/** True when a ProofRun is inconclusive (error, timeout, null exit, startup/import or infrastructure failure) and must never be reused as proof. */
export function isInconclusiveRun(run: ProofRun, expected = 0): boolean {
  if (run.error || run.late || run.code === null || !Number.isInteger(run.code)) return true
  if (run.code !== expected) {
    if (Object.hasOwn(INFRA_EXIT_REASONS, run.code)) return true
    if (run.last && classifyBeforeOutputFailure(run.last)) return true
  }
  return false
}

/** Pure verdict for a proof run (and optional run on the code from before). */
export function verdict(what: Prove, now: ProofRun, before?: ProofRun): { state: "ok" | "bad"; why?: string } {
  const expected = what.exit ?? 0
  const mins = clampMinutes(what.minutes)
  if (now.error) {
    return { state: "bad", why: hide(now.error) }
  }
  if (now.late || now.code === null) {
    return { state: "bad", why: `Stopped after ${mins} ${mins === 1 ? "minute" : "minutes"} (time limit).` }
  }
  if (now.code !== expected) {
    return { state: "bad", why: `Exited with ${now.code}, expected ${expected}.` }
  }
  if (what.before) {
    if (!before) return { state: "bad", why: "It did not run on the code from before." }
    const badBefore = inconclusiveBeforeReason(before, mins, expected)
    if (badBefore) return { state: "bad", why: badBefore }
    if (before.code === expected) {
      return { state: "bad", why: "It also passes on the code from before, so it proves nothing." }
    }
  } else if (before) {
    const badBefore = inconclusiveBeforeReason(before, mins, expected)
    if (badBefore) return { state: "bad", why: badBefore }
    if (before.code === expected) {
      return { state: "bad", why: "It also passes on the code from before, so it proves nothing." }
    }
  }
  return { state: "ok" }
}

/** True when `actual` copied file manifest exactly matches `expected` paths and blob IDs. */
export function matchesProofManifest(
  actual: readonly ProofFile[] | undefined,
  expected: readonly ProofFile[],
): boolean {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false
  for (let i = 0; i < expected.length; i++) {
    const a = actual[i]!, e = expected[i]!
    if (a.path !== e.path || !a.blob || !e.blob || a.blob !== e.blob) return false
  }
  return true
}

/**
 * True when a `before` ProofRun carries enough comparison provenance (actual & requested checkout,
 * tree, copied file manifest with blob IDs, and candidate commit when files were copied) to establish
 * the corrected comparison. Legacy runs without these fields return false and are invalidated.
 */
export function hasBeforeProvenance(
  run: ProofRun,
  expected?: { tree?: string; files?: readonly ProofFile[] },
): boolean {
  if (!run.commit || !run.tree || !run.requested) return false
  if (!Array.isArray(run.files)) return false
  for (const f of run.files) {
    if (!f?.path || !f.blob) return false
  }
  if (run.files.length > 0 && !run.from) return false
  if (expected?.tree && run.tree !== expected.tree) return false
  if (expected?.files && !matchesProofManifest(run.files, expected.files)) return false
  return true
}

/** True when a cached ProofRun may be reused for `spec` without risking inconclusive or legacy comparison results. */
export function canReuseCachedRun(
  run: ProofRun,
  spec: { role: "now" | "before"; tree: string; files: readonly ProofFile[]; expectedExit?: number },
): boolean {
  if (isInconclusiveRun(run, spec.expectedExit ?? 0)) return false
  if (!run.commit || run.tree !== spec.tree) return false
  if (spec.role === "before") {
    return hasBeforeProvenance(run, { tree: spec.tree, files: spec.files })
  }
  return true
}

/** Clones a cached ProofRun with updated reuse metadata without mutating the shared cached object. */
export function cloneProofRun(
  run: ProofRun,
  over: { requested?: string; reused: boolean; cache: ProofCache; cacheFrom?: string },
): ProofRun {
  const copy: ProofRun = {
    ...run,
    ...(run.files ? { files: run.files.map(f => ({ ...f })) } : {}),
    ...(over.requested !== undefined ? { requested: over.requested } : {}),
    reused: over.reused,
    cache: over.cache,
  }
  if (over.cacheFrom) copy.cacheFrom = over.cacheFrom
  else delete copy.cacheFrom
  return copy
}

// --- Failure line extraction and dual-log formatting ---

const FAILED = /^\s*(?:FAIL|FAILED|Failed|Error|error|ERROR|fatal|panic|Traceback|AssertionError|TypeError|ReferenceError|SyntaxError|Uncaught|not ok|✗|✖|✘|×|\(fail\))\b|^\s*[✗✖✘×]|\berror (?:TS\d+|CS\d+|\[E\d+\])|: error:|^E\s{2,}\S|\b(?:ERROR|FATAL)\b|\bTimed out\b|\bdid not (?:arrive|start)\b/

/** The lines of an output that say what failed, each once and in order, in at most `most` characters. */
export function failedLines(output: string, most: number): string {
  const seen = new Set<string>(), out: string[] = []
  let left = most
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.replace(/\x1b\[[0-9;]*m/g, "").trim().slice(0, 300)
    if (!line || seen.has(line) || !FAILED.test(line) || NO_FAILURE.test(line)) continue
    if (line.length + 1 > left || out.length >= 20) break
    seen.add(line); out.push(line); left -= line.length + 1
  }
  return out.join("\n")
}

const shortRef = (ref: string | undefined): string => {
  if (!ref) return ""
  const clean = hide(ref)
  return /^[0-9a-f]{12,}$/i.test(clean) ? clean.slice(0, 8) : clean.slice(0, 32)
}

export function formatRunStatus(run: Pick<ProofRun, "code" | "late" | "error">): string {
  if (run.error) return "error"
  if (run.late) return "timed out"
  if (run.code === null) return "no exit code"
  return `exit ${run.code}`
}

export function formatCacheSource(run: Pick<ProofRun, "reused" | "cache" | "cacheFrom">): string | undefined {
  if (run.reused) {
    const src = run.cache && run.cache !== "fresh" ? run.cache : "store"
    return run.cacheFrom ? `cached:${src}(${hide(run.cacheFrom)})` : `cached:${src}`
  }
  if (run.cache === "fresh") return "fresh"
  if (run.cache) return `cached:${run.cache}`
  return undefined
}

function formatRunMeta(run: ProofRun, isBefore = false): string {
  const parts: string[] = []
  if (run.commit) {
    const actual = shortRef(run.commit)
    const req = run.requested && run.requested !== run.commit && !run.commit.startsWith(run.requested)
      ? ` (req ${shortRef(run.requested)})`
      : ""
    parts.push(`${isBefore ? "base" : "commit"} ${actual}${req}`)
  } else if (run.requested) {
    parts.push(`${isBefore ? "base" : "commit"} req ${shortRef(run.requested)}`)
  }
  const cache = formatCacheSource(run)
  if (cache) parts.push(cache)
  return parts.length ? ` [${parts.join(", ")}]` : ""
}

function formatManifest(proof: Proof, maxLen = 220): string | undefined {
  if (proof.before?.files) {
    if (!proof.before.files.length) return "(none)"
    const items = proof.before.files.map(f =>
      f.blob ? `${hide(f.path)}@${f.blob.slice(0, 8)}` : hide(f.path),
    )
    return clipList(items, maxLen)
  }
  if (proof.what.before && proof.what.files?.length) {
    return clipList(proof.what.files.map(f => hide(f)), maxLen)
  }
  return undefined
}

function clipList(items: readonly string[], maxLen: number): string {
  const joined = items.join(", ")
  if (joined.length <= maxLen) return joined
  const kept: string[] = []
  let len = 0
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    const more = items.length - i
    const suffix = `, +${more} more`
    if (kept.length > 0 && len + 2 + item.length + suffix.length > maxLen) {
      return `${kept.join(", ")}, +${more} more`
    }
    kept.push(item)
    len += (kept.length > 1 ? 2 : 0) + item.length
  }
  return kept.join(", ").slice(0, maxLen)
}

/** Reads the stored output body for a ProofRun (stripping the 2-line storage header), falling back to `last`/`error`, sanitized via `hide()`. */
export async function readRunBody(run: ProofRun | undefined, readMedia?: MediaReader): Promise<string> {
  if (!run) return ""
  let body = ""
  if (run.out && readMedia) {
    const got = await readMedia(run.out).catch(() => undefined)
    if (got) {
      const full = new TextDecoder("utf-8", { fatal: false }).decode(got.bytes)
      const sep = full.indexOf("\n\n")
      body = sep >= 0 ? full.slice(sep + 2) : ""
    }
  }
  if (!body && run.last) body = run.last
  if (!body && run.error) body = run.error
  return hide(body).trimEnd()
}

/** Fits a sanitized log body into `avail` characters, prioritizing failure lines before the tail. */
export function excerptBody(body: string, avail: number): string {
  if (avail <= 0 || !body) return ""
  if (body.length <= avail) return body
  const failed = failedLines(body, Math.floor(avail * 0.45))
  const prefix = failed ? `What failed:\n${failed}\n...\n` : "...\n"
  const tailBudget = Math.max(0, avail - prefix.length)
  if (!tailBudget) return body.slice(-avail)
  let tail = body.slice(-tailBudget)
  if (body[body.length - tailBudget - 1] !== "\n") {
    const nl = tail.indexOf("\n")
    if (nl >= 0 && nl < tail.length - 1) tail = tail.slice(nl + 1)
  }
  return `${prefix}${tail}`.slice(0, avail)
}

function formatDualLogs(beforeBody: string, nowBody: string, avail: number): string {
  const oldText = beforeBody || "(no output)"
  const newText = nowBody || "(no output)"
  const oldLabel = "Old log:\n"
  const newLabel = "\nNew log:\n"
  const overhead = oldLabel.length + newLabel.length
  if (avail <= overhead + 2) {
    return `${oldLabel}${oldText.slice(0, Math.max(0, avail - oldLabel.length))}`.slice(0, avail)
  }
  const rem = avail - overhead
  let oldShare = Math.floor(rem / 2)
  let newShare = rem - oldShare
  if (oldText.length < oldShare) {
    newShare += oldShare - oldText.length
    oldShare = oldText.length
  } else if (newText.length < newShare) {
    oldShare += newShare - newText.length
    newShare = newText.length
  }
  const oldEx = excerptBody(oldText, oldShare)
  const newEx = excerptBody(newText, newShare)
  return `${oldLabel}${oldEx}${newLabel}${newEx}`.slice(0, avail)
}

/** Formats command, exit codes, comparison provenance and separately labelled sanitized old/new logs for sending back to an agent. */
export async function formatProofText(proof: Proof, most = 3_000, readMedia?: MediaReader): Promise<string> {
  const limit = Math.max(0, Math.floor(most))
  if (!limit) return ""
  const lines: string[] = []
  if (proof.what.run) lines.push(`$ ${hide(proof.what.run).replace(/\r?\n/g, " ")}`)
  else if (proof.what.page) lines.push(`Page: ${hide(proof.what.page)}`)
  else if (proof.what.picture) lines.push(`Picture: ${hide(proof.what.picture)}`)

  if (proof.now) {
    lines.push(`Now: ${formatRunStatus(proof.now)} in ${(proof.now.ms / 1000).toFixed(1)}s${formatRunMeta(proof.now, false)}`)
  }
  if (proof.before) {
    lines.push(`Before: ${formatRunStatus(proof.before)} in ${(proof.before.ms / 1000).toFixed(1)}s${formatRunMeta(proof.before, true)}`)
  }
  const manifest = formatManifest(proof, 240)
  if (manifest !== undefined && (proof.before || proof.what.before)) {
    lines.push(`Before files: ${manifest}`)
  }
  if (proof.why) lines.push(`Why: ${hide(proof.why)}`)

  const head = lines.join("\n")
  if (head.length >= limit) return head.slice(0, limit)

  const avail = limit - head.length - 1
  if (avail <= 0) return head

  if (proof.now && proof.before) {
    const [beforeBody, nowBody] = await Promise.all([readRunBody(proof.before, readMedia), readRunBody(proof.now, readMedia)])
    if (!beforeBody && !nowBody) return head
    return `${head}\n${formatDualLogs(beforeBody, nowBody, avail)}`.slice(0, limit)
  }

  if (proof.before) {
    const beforeBody = await readRunBody(proof.before, readMedia)
    if (!beforeBody) return head
    const prefix = "Old log:\n"
    if (avail <= prefix.length) return head
    return `${head}\n${prefix}${excerptBody(beforeBody, avail - prefix.length)}`.slice(0, limit)
  }

  if (proof.now) {
    const nowBody = await readRunBody(proof.now, readMedia)
    if (!nowBody) return head
    return `${head}\n${excerptBody(nowBody, avail)}`.slice(0, limit)
  }

  return head
}

function compactDiagnosisLine(pr: Proof, maxLen: number): string {
  const parts: string[] = []
  if (pr.before) {
    const actual = shortRef(pr.before.commit)
    const req = pr.before.requested && pr.before.requested !== pr.before.commit && !pr.before.commit.startsWith(pr.before.requested)
      ? ` (req ${shortRef(pr.before.requested)})`
      : ""
    if (actual || req) parts.push(`base: ${actual || req.trim()}${actual ? req : ""}`)
  }
  const manifest = formatManifest(pr, Math.min(100, Math.max(24, Math.floor(maxLen * 0.45))))
  if (manifest !== undefined && (pr.before || pr.what.before)) {
    parts.push(`files: ${manifest}`)
  }
  const nowCache = pr.now ? formatCacheSource(pr.now) : undefined
  const beforeCache = pr.before ? formatCacheSource(pr.before) : undefined
  if (nowCache && beforeCache) parts.push(`cache: now=${nowCache}, before=${beforeCache}`)
  else if (beforeCache) parts.push(`cache: before=${beforeCache}`)
  else if (nowCache) parts.push(`cache: ${nowCache}`)
  if (!parts.length) return ""
  const line = parts.join(" | ")
  return line.length <= maxLen ? line : `${line.slice(0, Math.max(0, maxLen - 1))}…`
}

/** Formats proofs made by Ichor for the Judge or helper check (at most `maxEach` chars per proof), exposing both old and new logs with provenance. */
export async function formatProofsList(proofs?: readonly Proof[], maxEach = 600, readMedia?: MediaReader, summaryOnly = false): Promise<string> {
  if (!proofs?.length) return ""
  const blocks = await Promise.all(proofs.map(async pr => {
    const limit = Math.max(40, Math.floor(maxEach))
    if (pr.what.run) {
      const nowPart = pr.now
        ? `now: ${formatRunStatus(pr.now)} (${(pr.now.ms / 1000).toFixed(1)}s)`
        : `state: ${pr.state}`
      const beforePart = pr.before
        ? `, before: ${formatRunStatus(pr.before)} (${(pr.before.ms / 1000).toFixed(1)}s)`
        : ""
      const cmd = hide(pr.what.run).replace(/\r?\n/g, " ")
      const firstLine = `[${pr.id}] $ ${cmd} — ${nowPart}${beforePart}${pr.why ? ` (${hide(pr.why)})` : ""}`
      if (summaryOnly) {
        const head = `[${pr.id}] $ `
        const status = ` — ${nowPart}${beforePart}`
        const room = Math.max(0, limit - head.length - status.length)
        const short = cmd.length <= room ? cmd : `${cmd.slice(0, Math.max(0, room - 1))}…`
        return `${head}${short}${status}${pr.why ? ` (${hide(pr.why)})` : ""}`.slice(0, limit)
      }
      if (firstLine.length >= limit) return firstLine.slice(0, limit)

      let head = firstLine
      const metaMax = Math.min(180, Math.floor((limit - firstLine.length) * 0.4))
      if (metaMax >= 24 && (pr.before || pr.now)) {
        const meta = compactDiagnosisLine(pr, metaMax)
        if (meta && head.length + 1 + meta.length < limit) {
          head = `${head}\n${meta}`
        }
      }

      const avail = limit - head.length - 1
      if (avail <= 4) return head

      if (pr.now && pr.before) {
        const [beforeBody, nowBody] = await Promise.all([readRunBody(pr.before, readMedia), readRunBody(pr.now, readMedia)])
        if (!beforeBody && !nowBody) return head
        return `${head}\n${formatDualLogs(beforeBody, nowBody, avail)}`.slice(0, limit)
      }
      if (pr.before) {
        const beforeBody = await readRunBody(pr.before, readMedia)
        if (!beforeBody) return head
        const prefix = "Old log:\n"
        if (avail <= prefix.length) return head
        return `${head}\n${prefix}${excerptBody(beforeBody, avail - prefix.length)}`.slice(0, limit)
      }
      if (pr.now) {
        const nowBody = await readRunBody(pr.now, readMedia)
        if (!nowBody) return head
        return `${head}\n${excerptBody(nowBody, avail)}`.slice(0, limit)
      }
      return head
    }
    if (pr.what.picture) {
      return `[${pr.id}] picture: ${hide(pr.what.picture)} (${pr.shot ? "saved" : "none"}${pr.what.why ? `; ${hide(pr.what.why)}` : ""})`.slice(0, limit)
    }
    const st = typeof pr.status === "number" ? `HTTP ${pr.status}` : pr.state
    return `[${pr.id}] page: ${hide(pr.what.page ?? "")} (${st}${pr.what.why ? `; ${hide(pr.what.why)}` : ""})`.slice(0, limit)
  }))
  return blocks.join("\n")
}
