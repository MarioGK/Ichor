/** Pure proof-row text formatting and citation passage matching. Shared by src/web/proof.tsx and the server. */
import { provenRows, type Row } from "./proven.ts"
import type { Proof, ProofRun, Quest, Task } from "./types.ts"

export function formatProofDuration(ms: number): string {
  if (ms >= 1000) return `${Math.round(ms / 1000)} s`
  return `${(Math.max(0, ms) / 1000).toFixed(1)} s`
}

export function proofExitText(run: ProofRun): string {
  return run.late || run.code === null ? "Timed out" : String(run.code)
}

export function proofExitLine(run: ProofRun, expectedExit?: number, isBefore?: boolean): string {
  const showExpected = !isBefore && expectedExit !== undefined && expectedExit !== 0
  return `${proofExitText(run)}${showExpected ? ` (expected ${expectedExit})` : ""}`
}

export function proofRunSummary(p: Proof): string | undefined {
  if (p.now && p.what.run) {
    const dur = formatProofDuration(p.now.ms)
    if (p.state === "ok") {
      const before = p.before ? ", and failed on the old code, as it must" : ""
      return `passed in ${dur}${before}`
    }
    if (p.now.late || p.now.code === null) return `timed out after ${dur}`
    return `exited with ${p.now.code} in ${dur}`
  }
  if (p.what.page && typeof p.status === "number") {
    return `answered ${p.status}`
  }
  return undefined
}

export function pickSummaryProof(row: Row): Proof | undefined {
  if (row.state === "proven") {
    return row.proofs.find(p => p.state === "ok" && p.now && p.what.run)
      ?? row.proofs.find(p => p.state === "ok" && typeof p.status === "number")
      ?? row.proofs[0]
  }
  if (row.state === "picture") {
    return row.proofs.find(p => !!p.shot) ?? row.proofs[0]
  }
  if (row.state === "not") {
    return row.proofs.find(p => p.state === "bad") ?? row.proofs.find(p => !!p.now) ?? row.proofs[0]
  }
  if (row.state === "runs") {
    return row.proofs.find(p => p.state === "runs") ?? row.proofs[0]
  }
  return row.proofs[0]
}

export type ProofRunFacts = {
  label: string
  exit: string
  time: string
  server: string
  commit: string
}

export function proofRunFacts(label: string, run: ProofRun, expectedExit?: number, isBefore?: boolean): ProofRunFacts {
  return {
    label,
    exit: proofExitLine(run, expectedExit, isBefore),
    time: formatProofDuration(run.ms),
    server: run.server,
    commit: run.commit.slice(0, 8),
  }
}

export type ProofRowSummary = {
  badge: string
  cmd?: string
  res?: string
  more?: string
  why?: string
}

export function proofRowSummary(row: Row): ProofRowSummary {
  const lead = pickSummaryProof(row)
  const summaryText = lead ? proofRunSummary(lead) : undefined
  if (row.state === "proven") {
    return {
      badge: "Proven",
      cmd: lead?.what.run || lead?.what.page,
      res: summaryText,
      more: row.proofs.length > 1 ? `+${row.proofs.length - 1} more` : undefined,
    }
  }
  if (row.state === "picture") {
    return {
      badge: "See the picture",
      res: lead?.what.picture,
    }
  }
  if (row.state === "not") {
    return {
      badge: "Not proven",
      cmd: lead?.what.run,
      res: summaryText,
      why: row.why,
    }
  }
  if (row.state === "runs") {
    return {
      badge: "Running",
      cmd: lead?.what.run,
      res: "Ichor is running this proof now.",
    }
  }
  return {
    badge: "Waiting",
    cmd: lead?.what.run,
    res: "Waiting for Ichor to run this proof.",
  }
}

export type TaskProofSummary = {
  badge: string
  cmd?: string
  res?: string
  why?: string
}

export function taskProofSummary(row: Row): TaskProofSummary {
  const lead = pickSummaryProof(row)
  const summaryText = lead ? proofRunSummary(lead) : undefined
  if (row.state === "proven") {
    return {
      badge: "Proven",
      cmd: lead?.what.run || lead?.what.page,
      res: summaryText,
    }
  }
  if (row.state === "picture") {
    return {
      badge: "See the picture",
      res: lead?.what.picture,
    }
  }
  if (row.state === "runs") {
    return {
      badge: "Being proven",
      cmd: lead?.what.run,
    }
  }
  if (row.state === "waits") {
    return {
      badge: "Waiting for proof",
      cmd: lead?.what.run || (!lead?.what.picture ? lead?.what.page : undefined),
      res: !lead?.what.run && lead?.what.picture ? `Picture: ${lead.what.picture}` : undefined,
    }
  }
  return {
    badge: "Not proven",
    cmd: lead?.what.run,
    res: summaryText,
    why: row.why,
  }
}

export function proofSaidLine(said?: string): string | undefined {
  return said ? `The Angel says: ${said}` : undefined
}

export function proofEmptyRowNote(row: Row): string {
  return row.why || "No proof runs were recorded."
}

export function proofNoRunNote(p: Proof): string {
  return p.state === "runs"
    ? "Ichor is running this command now."
    : p.state === "waits"
      ? "This command has not run yet."
      : p.why || "No run was recorded."
}

export function proofNoPictureNote(p: Proof): string {
  return p.why || "No picture was saved by Ichor."
}

export function proofPictureCaption(p: Proof, row: Row): string {
  return p.what.picture || row.what
}

const CUT_SEP = /(?:\s*\n\[\.\.\.\]\n\s*|[^\S\n]+\[\.\.\.\][^\S\n]+)/

type ParsedPassage = { whole: string; cut?: [string, string] }

function normText(s: string): string {
  return s.replace(/\s+/g, " ").trim().toLowerCase()
}

function parsePassage(passage: string): ParsedPassage | undefined {
  const trimmed = passage.replace(/\r\n?/g, "\n").trim()
  const whole = normText(trimmed)
  if (!whole) return undefined
  const parts = trimmed.split(CUT_SEP)
  if (parts.length === 2) {
    const head = normText(parts[0]!)
    const tail = normText(parts[1]!)
    if (head && tail) return { whole, cut: [head, tail] }
  }
  return { whole }
}

function matchesSegments(parsed: ParsedPassage, segments: readonly string[]): boolean {
  const hay = segments.map(normText).filter(Boolean)
  if (!hay.length) return false
  for (const part of hay) {
    if (part.includes(parsed.whole)) return true
  }
  if (!parsed.cut) return false
  const [head, tail] = parsed.cut
  for (let i = 0; i < hay.length; i++) {
    const part = hay[i]!
    const idx = part.indexOf(head)
    if (idx < 0) continue
    if (part.indexOf(tail, idx + head.length) >= 0) return true
    for (let j = i + 1; j < hay.length; j++) {
      if (hay[j]!.includes(tail)) return true
    }
  }
  return false
}

function taskProofLineText(row: Row): string {
  const s = taskProofSummary(row)
  return [s.badge, s.cmd, s.res, s.why].filter((x): x is string => !!x && !!x.trim()).join("\n")
}

type SegmentSink = {
  push(text: string | undefined): void
  flush(): void
  outIds: string[]
  resolved?: ReadonlyMap<string, string | undefined>
}

function pushProofRun(
  sink: SegmentSink,
  label: string,
  run: ProofRun,
  expectedExit: number | undefined,
  isBefore: boolean,
) {
  const f = proofRunFacts(label, run, expectedExit, isBefore)
  sink.push(f.label)
  sink.push("Exit code")
  sink.push(f.exit)
  sink.push("Time")
  sink.push(f.time)
  sink.push("Server")
  sink.push(f.server)
  sink.push("Commit")
  sink.push(f.commit)
  if (run.out) {
    sink.outIds.push(run.out)
    const text = sink.resolved?.get(run.out)
    if (text && normText(text)) sink.push(text)
    else sink.flush()
  } else if (run.last && normText(run.last)) {
    sink.push(run.last)
  } else {
    sink.flush()
  }
}

function pushProofEntry(sink: SegmentSink, row: Row, p: Proof) {
  if (p.what.run) {
    sink.push("Command")
    sink.push(p.what.run)
    sink.push(p.why)
    if (p.now) pushProofRun(sink, p.before ? "Now" : "Run", p.now, p.what.exit, false)
    if (p.before) pushProofRun(sink, "On the old code", p.before, p.what.exit, true)
    if (!p.now && !p.before) sink.push(proofNoRunNote(p))
  } else if (p.what.picture) {
    sink.push("Picture")
    sink.push(p.what.picture)
    sink.push(p.what.why)
    if (p.shot) {
      sink.push(proofPictureCaption(p, row))
      sink.push("Angel")
    } else {
      sink.push(proofNoPictureNote(p))
    }
  } else if (p.what.page) {
    sink.push("Page")
    sink.push(p.what.page)
    if (typeof p.status === "number") {
      sink.push("Status")
      sink.push(`HTTP ${p.status}`)
    }
    sink.push(p.what.why)
    sink.push(p.why)
    if (p.shot) {
      sink.push(p.what.page)
      sink.push("Angel")
    }
  }
}

function buildRowSegments(
  row: Row,
  resolved?: ReadonlyMap<string, string | undefined>,
): { segments: string[]; outIds: string[] } {
  const segments: string[] = []
  const outIds: string[] = []
  let current: string[] = []

  const sink: SegmentSink = {
    push(text) {
      if (text && text.trim()) current.push(text)
    },
    flush() {
      if (current.length) {
        segments.push(current.join("\n"))
        current = []
      }
    },
    outIds,
    resolved,
  }

  const summary = proofRowSummary(row)
  sink.push(row.what)
  sink.push(summary.badge)
  sink.push(summary.cmd)
  sink.push(summary.res)
  sink.push(summary.more)
  sink.push(summary.why)
  if (row.state === "not") sink.push(proofSaidLine(row.said))

  if (row.proofs.length === 0) {
    sink.push(proofEmptyRowNote(row))
  } else {
    for (const p of row.proofs) pushProofEntry(sink, row, p)
  }

  if (row.state !== "not") sink.push(proofSaidLine(row.said))
  sink.flush()
  return { segments, outIds }
}

/** True when `passage` matches the rendered proof wording or readable output of a single visible quest or task proof row. */
export async function matchesProof(
  passage: string,
  q: Quest,
  tasks: Task[],
  task: Task | undefined,
  output: (id: string) => Promise<string | undefined>,
): Promise<boolean> {
  const parsed = parsePassage(passage)
  if (!parsed) return false

  const rows = task ? provenRows({ ...q, asked: undefined }, [task]) : provenRows(q, tasks)
  if (!rows.length) return false

  const pending: { row: Row; outIds: string[] }[] = []
  for (const row of rows) {
    if (task) {
      const line = taskProofLineText(row)
      if (line && matchesSegments(parsed, [line])) return true
    }
    const sync = buildRowSegments(row)
    if (matchesSegments(parsed, sync.segments)) return true
    if (sync.outIds.length) pending.push({ row, outIds: sync.outIds })
  }

  if (!pending.length) return false

  const cache = new Map<string, string | undefined>()
  const load = async (id: string): Promise<string | undefined> => {
    if (cache.has(id)) return cache.get(id)
    let text: string | undefined
    try {
      text = await output(id)
    } catch {
      text = undefined
    }
    const value = typeof text === "string" && text.length > 0 ? text : undefined
    cache.set(id, value)
    return value
  }

  for (const { row, outIds } of pending) {
    for (const id of outIds) await load(id)
    const full = buildRowSegments(row, cache)
    if (matchesSegments(parsed, full.segments)) return true
  }

  return false
}
