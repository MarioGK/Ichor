/** Pure proof summaries and rows for the page, chat and God. No Bun, node or store imports. */
import { verdict } from "./proof-evidence.ts"
import { proveKey } from "./proof-scope.ts"
import { hide } from "./secret.ts"
import type { Proof, Quest, Task } from "./types.ts"

export type Row = {
  key: string
  what: string
  state: "proven" | "picture" | "not" | "runs" | "waits"
  proofs: Proof[]
  said?: string
  why?: string
}

export const noSmallProof = "No proof check is available yet."

const LINE_MAX = 200
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim()

export function clip(text: string, max: number): string {
  const s = oneLine(text)
  if (s.length <= max) return s
  if (max <= 1) return max === 1 ? "…" : ""
  return `${s.slice(0, max - 1).trimEnd()}…`
}

export function failedProof(p: Proof) {
  return p.state === "bad" || (p.state === "ok" && (
    (p.now && verdict(p.what, p.now, p.before).state === "bad") ||
    (p.status !== undefined && (p.status < 200 || p.status >= 300))
  ))
}

/** True when Ichor itself verified this proof via a command run or an opened page. */
export function isVerified(p: Proof): boolean {
  return p.state === "ok" && !failedProof(p) && (
    (!!p.what.run && !!p.now) || (!!p.what.page && typeof p.status === "number")
  )
}

/** A saved picture satisfies its own request, but cannot replace a command or page check. */
export function hasEvidence(p: Proof): boolean {
  return isVerified(p) || (!!p.what.picture && !!p.shot && !p.now && p.status === undefined &&
    (p.state === "ok" || p.state === "none"))
}

function completeState(proofs: Proof[]) {
  if (proofs.length && proofs.every(hasEvidence)) return proofs.some(isVerified) ? "proven" : "picture"
}

function taskRow(t: Task, small: boolean): Row {
  const key = `task-${t.n}`
  const what = oneLine(t.plain ?? "") || oneLine(t.title)
  const proofs = t.proofs ?? []
  const prove = t.prove ?? []

  if (!proofs.length && !prove.length && !small) {
    return { key, what, state: "not", proofs: [], why: "Its plan named no proof." }
  }

  if (!proofs.length) {
    const planned: Proof[] = prove.map((w, i) => ({ id: `P${i + 1}`, n: t.n, what: w, state: "waits" }))
    if (t.state === "waiting" || t.state === "running") {
      return { key, what, state: "waits", proofs: planned }
    }
    if (t.state === "stuck") {
      return { key, what, state: "not", proofs: planned, why: oneLine(t.why ?? "") || "The task did not finish." }
    }
    const why = small && !planned.length ? "The builder gave no proof command." : "Proof checks have not run."
    return { key, what, state: "not", proofs: planned, why }
  }

  const bad = proofs.find(failedProof)
  if (bad) {
    return { key, what, state: "not", proofs, why: bad.why || "A proof check failed." }
  }
  if (proofs.some(p => p.state === "runs")) {
    return { key, what, state: "runs", proofs }
  }
  if (proofs.some(p => p.state === "waits")) {
    return { key, what, state: "waits", proofs }
  }

  if (prove.length) {
    // A run on the candidate alone has the same command key as a comparison.
    if (prove.some(w => !proofs.some(p => proveKey(p.what) === proveKey(w) && (!w.before || p.what.before)))) {
      return { key, what, state: "not", proofs, why: "A planned check has no result." }
    }
  }
  const state = completeState(proofs)
  if (state) return { key, what, state, proofs }
  const missing = proofs.find(p => !hasEvidence(p))
  const why = missing?.why
    || (missing?.what.picture ? "No picture was saved by Ichor."
      : missing?.what.page ? "The page was not opened by Ichor."
        : "Ichor could not see this proof.")
  return { key, what, state: "not", proofs, why }
}

/** Builds proof rows from `q.asked` when present, otherwise from every non-scout task. */
export function provenRows(q: Quest, tasks: Task[]): Row[] {
  if (q.asked && q.asked.length > 0) {
    const byId = new Map((q.proofs ?? []).map(p => [p.id, p]))
    return q.asked.map((a, i): Row => {
      const key = `asked-${a.of}-${i}`
      const what = oneLine(a.what)
      const said = oneLine(a.saw) || undefined
      const ids = a.proofs ?? []
      const matched = ids.map(id => byId.get(id)).filter((p): p is Proof => !!p)

      // Only current links count. One passing check cannot stand in for the rest.
      const state = a.there && matched.length === ids.length && completeState(matched)
      if (state) return { key, what, state, proofs: matched, said }

      let why: string
      if (!a.there) {
        why = "Not there according to the Angel."
      } else if (!ids.length) {
        why = q.small ? "The Angel linked no proof to this wish." : "No proof was named for this."
      } else {
        const bad = matched.find(failedProof)
        if (bad) why = bad.why || "The proof check failed."
        else if (matched.some(p => p.state === "runs")) why = "The proof check is still running."
        else if (matched.some(p => p.state === "waits")) why = "The proof check has not run yet."
        else if (matched.length !== ids.length) why = "The named proof was not found."
        else if (matched.some(p => p.what.picture && !p.shot)) why = "No picture was saved by Ichor."
        else if (matched.some(p => p.what.page && typeof p.status !== "number")) why = "The page was not opened by Ichor."
        else why = matched.find(p => p.state === "none" && p.why)?.why || "Some checks have no verified result."
      }
      return { key, what, state: "not", proofs: matched, ...(said ? { said } : {}), why }
    })
  }

  return [...tasks]
    .filter(t => t.role !== "scout")
    .sort((a, b) => a.n - b.n)
    .map(t => taskRow(t, !!q.small))
}

/** The Proof tab and the Cathedral count wishes, including those with multiple checks. */
export function proofProgress(rows: readonly Row[]) {
  const counts = { proven: 0, failed: 0, pending: 0, unproven: 0, pictures: 0 }
  let failedCheck: string | undefined
  for (const row of rows) {
    if (row.state === "proven") counts.proven++
    else if (row.state === "picture") counts.pictures++
    else if (row.proofs.some(failedProof)) {
      counts.failed++
      failedCheck ??= row.what
    }
    else if (row.state === "waits" || row.state === "runs" ||
      row.proofs.some(proof => proof.state === "waits" || proof.state === "runs")) counts.pending++
    else counts.unproven++
  }
  return { ...counts, failedCheck }
}

/** Counts rows proven by Ichor out of all rows. */
export function provenCount(rows: readonly Row[]): { proven: number; all: number } {
  let proven = 0
  for (const r of rows) if (r.state === "proven") proven++
  return { proven, all: rows.length }
}

function pickHeadlineProof(rows: readonly Row[]): Proof | undefined {
  const verified = rows.filter(r => r.state === "proven").flatMap(r => r.proofs).filter(isVerified)
  return verified.find(p => p.now && p.what.run && p.what.before && p.before)
    ?? verified.find(p => p.now && p.what.run)
    ?? verified[0]
}

function formatDuration(ms: number): string {
  if (ms >= 1000) return `${Math.round(ms / 1000)} s`
  return `${(Math.max(0, ms) / 1000).toFixed(1)} s`
}

/** One-line proof summary (at most 200 characters) for chat and the God. Guests see only counts. */
export function proofLine(q: Quest, tasks: Task[], guest = false): string {
  const rows = provenRows(q, tasks)
  const { proven, all } = provenCount(rows)

  if (guest) {
    return clip(`${proven} of ${all} proven.`, LINE_MAX)
  }

  if (proven > 0) {
    const head = pickHeadlineProof(rows)
    const count = `${proven} of ${all} proven.`
    if (head?.now && head.what.run) {
      const dur = formatDuration(head.now.ms)
      const before = head.what.before && head.before ? " and failed on the old code" : ""
      const prefix = "Proof: `"
      const suffix = `\` passed in ${dur}${before}. ${count}`
      const maxCmd = Math.max(1, LINE_MAX - prefix.length - suffix.length)
      const cmd = clip(hide(oneLine(head.what.run)), maxCmd)
      return clip(`${prefix}${cmd}${suffix}`, LINE_MAX)
    }
    if (head?.what.page && typeof head.status === "number") {
      const prefix = "Proof: "
      const suffix = ` answered ${head.status}. ${count}`
      const maxPage = Math.max(1, LINE_MAX - prefix.length - suffix.length)
      const page = clip(oneLine(head.what.page), maxPage)
      return clip(`${prefix}${page}${suffix}`, LINE_MAX)
    }
    return clip(`Proof: ${count}`, LINE_MAX)
  }

  const pictures = rows.filter(r => r.state === "picture").length
  if (pictures > 0) {
    const noun = pictures === 1 ? "picture" : "pictures"
    return clip(`Not proven: ${pictures} ${noun} saved, no command or page verified. 0 of ${all} proven.`, LINE_MAX)
  }
  const notRow = rows.find(r => r.state === "not")
  if (notRow?.why) return clip(`Not proven: ${notRow.why}`, LINE_MAX)
  if (rows.some(r => r.state === "runs")) return clip("Not proven: proof checks are still running.", LINE_MAX)
  if (rows.some(r => r.state === "waits")) return clip("Not proven: proof checks have not run yet.", LINE_MAX)
  return clip(q.small ? `Not proven: ${noSmallProof}` : "Not proven: no proof checks were planned.", LINE_MAX)
}
