/** Unified patch header construction, scrubbing, and byte/line-bounded part pagination. */

import { hasPrivateKey, maybeYield, scrubLine } from "./scrub.ts"
import { MAX_PART_BYTES, MAX_PART_LINES, type FileEntry } from "./types.ts"

// --- Unified patch building, scrubbing & part pagination ---

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/

export function buildGitFileHeader(entry: FileEntry): string[] {
  const oldP = entry.file.old ?? entry.file.path
  const newP = entry.file.path
  const out: string[] = [`diff --git a/${oldP} b/${newP}`]
  if (entry.file.state === "added") {
    out.push(`new file mode ${entry.newMode || "100644"}`)
  } else if (entry.file.state === "deleted") {
    out.push(`deleted file mode ${entry.oldMode || "100644"}`)
  } else {
    if (entry.oldMode && entry.newMode && entry.oldMode !== entry.newMode) {
      out.push(`old mode ${entry.oldMode}`)
      out.push(`new mode ${entry.newMode}`)
    }
    if (entry.file.state === "renamed" && entry.file.old) {
      out.push(`rename from ${entry.file.old}`)
      out.push(`rename to ${entry.file.path}`)
    }
  }
  if (entry.file.kind === "binary" || entry.file.kind === "image") {
    out.push(`Binary files ${entry.file.state === "added" ? "/dev/null" : `a/${oldP}`} and ${entry.file.state === "deleted" ? "/dev/null" : `b/${newP}`} differ`)
    return out
  }
  if (entry.file.state !== "mode") {
    out.push(`--- ${entry.file.state === "added" ? "/dev/null" : `a/${oldP}`}`)
    out.push(`+++ ${entry.file.state === "deleted" ? "/dev/null" : `b/${newP}`}`)
  }
  return out
}

function scrubHeaderLines(lines: string[], entry: FileEntry): string[] {
  const oldP = entry.file.old ?? entry.file.path
  const newP = entry.file.path
  const out: string[] = []
  for (const line of lines) {
    if (line.startsWith("diff --git ")) out.push(`diff --git a/${oldP} b/${newP}`)
    else if (line.startsWith("--- ")) out.push(line === "--- /dev/null" ? "--- /dev/null" : `--- a/${oldP}`)
    else if (line.startsWith("+++ ")) out.push(line === "+++ /dev/null" ? "+++ /dev/null" : `+++ b/${newP}`)
    else if (line.startsWith("rename from ")) out.push(`rename from ${oldP}`)
    else if (line.startsWith("rename to ")) out.push(`rename to ${newP}`)
    else if (line.startsWith("copy from ")) out.push(`copy from ${oldP}`)
    else if (line.startsWith("copy to ")) out.push(`copy to ${newP}`)
    else if (line.startsWith("Binary files ")) {
      out.push(`Binary files ${entry.file.state === "added" ? "/dev/null" : `a/${oldP}`} and ${entry.file.state === "deleted" ? "/dev/null" : `b/${newP}`} differ`)
    } else if (/^(?:old mode|new mode|deleted file mode|new file mode|similarity index|dissimilarity index|index )/.test(line)) {
      out.push(line)
    } else {
      out.push(scrubLine(line))
    }
  }
  return out
}

/** Filters a multi-file diff (possible when a rename shares a path with a newly created file) to the exact entry. */
function selectFileDiffLines(rawDiff: string, entry: FileEntry): { lines: string[]; offset: number } {
  const allLines = rawDiff.endsWith("\n") ? rawDiff.slice(0, -1).split("\n") : (rawDiff ? rawDiff.split("\n") : [])
  if (!entry.rawOld) return { lines: allLines, offset: 0 }
  // Split on `diff --git ` sections and pick the one matching rawOld -> rawPath.
  const starts: number[] = []
  for (let i = 0; i < allLines.length; i++) if (allLines[i]!.startsWith("diff --git ")) starts.push(i)
  if (starts.length <= 1) return { lines: allLines, offset: 0 }
  const want = `diff --git a/${entry.rawOld} b/${entry.rawPath}`
  for (let s = 0; s < starts.length; s++) {
    const from = starts[s]!, to = s + 1 < starts.length ? starts[s + 1]! : allLines.length
    if (allLines[from] === want) return { lines: allLines.slice(from, to), offset: from }
  }
  return { lines: allLines.slice(starts[0]!, starts[1]!), offset: starts[0]! }
}

export type ParsedPart = {
  patch: string
  next?: string
  privateKeyFound: boolean
}

type HunkBuf = {
  oldStart: number
  newStart: number
  oldCount: number
  newCount: number
  heading: string
  lines: string[]
}

/**
 * Scrubs raw unified diff output from `git diff` into a standalone valid patch within MAX_PART_LINES and MAX_PART_BYTES.
 * `skip` is the 0-based raw line index where `raw` begins. `startOld`/`startNew` are the line numbers when resuming mid-hunk.
 */
export async function formatGitPatchPart(
  raw: string,
  entry: FileEntry,
  skip: number,
  startOld: number,
  startNew: number,
  serverTruncated: boolean,
): Promise<ParsedPart> {
  if (hasPrivateKey(raw)) return { patch: "", privateKeyFound: true }

  // If server cut by bytes mid-line, drop the partial trailing line (unless there is only 1 giant line).
  let text = raw
  let droppedPartial = false
  if (serverTruncated) {
    const lastNl = text.lastIndexOf("\n")
    if (lastNl >= 0) {
      text = text.slice(0, lastNl + 1)
      droppedPartial = true
    } else {
      // Single giant line exceeding SERVER_PATCH_BYTES: keep truncated prefix as 1 line, next advances past it.
      droppedPartial = true
    }
  }

  const selected = skip === 0
    ? selectFileDiffLines(text, entry)
    : { lines: text.endsWith("\n") ? text.slice(0, -1).split("\n") : (text ? text.split("\n") : []), offset: 0 }
  const lines = selected.lines
  const baseOffset = skip + selected.offset

  // Extract or reconstruct file header.
  let headerLines: string[]
  let idx = 0
  if (skip === 0) {
    const rawHeader: string[] = []
    while (idx < lines.length && !lines[idx]!.startsWith("@@ ")) {
      rawHeader.push(lines[idx]!)
      idx++
    }
    headerLines = rawHeader.length ? scrubHeaderLines(rawHeader, entry) : buildGitFileHeader(entry)
    // Pure mode change / empty file / 100% rename / binary diff with no hunks
    if (idx >= lines.length) {
      const patch = headerLines.join("\n") + (headerLines.length ? "\n" : "")
      return { patch, privateKeyFound: false }
    }
  } else {
    headerLines = buildGitFileHeader(entry)
  }

  let partLines = headerLines.length
  let partBytes = headerLines.reduce((acc, l) => acc + Buffer.byteLength(l) + 1, 0)

  const hunks: HunkBuf[] = []
  let cur: HunkBuf | undefined
  let pendingHunk: { oldStart: number; newStart: number; heading: string; rawLine: number } | undefined
  let oldLine = startOld
  let newLine = startNew
  let rawPos = baseOffset + idx
  let bodyEmitted = 0
  let stoppedEarly = false

  // Reserve a small cushion so a trailing "\ No newline at end of file" fits with its owning line.
  const NO_NL_RESERVE = 32

  for (; idx < lines.length; idx++) {
    if ((idx & 255) === 0) await maybeYield()
    const line = lines[idx]!

    // Stop if another file's diff starts (only possible in unusual edge cases on skip > 0).
    if (line.startsWith("diff --git ")) break

    const hm = HUNK_RE.exec(line)
    if (hm) {
      oldLine = Number(hm[1])
      newLine = Number(hm[3])
      pendingHunk = { oldStart: oldLine, newStart: newLine, heading: hm[5] ? scrubLine(hm[5]) : "", rawLine: baseOffset + idx }
      cur = undefined
      rawPos = baseOffset + idx
      continue
    }

    const sign = line[0]
    if (sign !== " " && sign !== "+" && sign !== "-" && sign !== "\\") {
      rawPos = baseOffset + idx + 1
      continue
    }

    const scrubbed = sign === "\\" ? line : sign + scrubLine(line.slice(1))
    const lineBytes = Buffer.byteLength(scrubbed) + 1

    // Estimate bytes/lines if we need to open a hunk header now.
    let extraLines = 1
    let extraBytes = lineBytes
    if (!cur) {
      const heading = pendingHunk?.heading ?? ""
      // Worst-case header width: @@ -9999999,9999999 +9999999,9999999 @@<heading>\n
      extraLines += 1
      extraBytes += 44 + Buffer.byteLength(heading)
    }

    const reserve = sign === "\\" ? 0 : NO_NL_RESERVE
    if (bodyEmitted > 0 && (partLines + extraLines > MAX_PART_LINES || partBytes + extraBytes + reserve > MAX_PART_BYTES)) {
      if (pendingHunk) rawPos = pendingHunk.rawLine
      stoppedEarly = true
      break
    }

    if (!cur) {
      cur = {
        oldStart: pendingHunk ? pendingHunk.oldStart : oldLine,
        newStart: pendingHunk ? pendingHunk.newStart : newLine,
        oldCount: 0,
        newCount: 0,
        heading: pendingHunk ? pendingHunk.heading : "",
        lines: [],
      }
      pendingHunk = undefined
      hunks.push(cur)
      partLines += 1
      partBytes += 44 + Buffer.byteLength(cur.heading)
    }

    cur.lines.push(scrubbed)
    partLines += 1
    partBytes += lineBytes
    bodyEmitted++

    if (sign === " ") {
      cur.oldCount++
      cur.newCount++
      oldLine++
      newLine++
    } else if (sign === "-") {
      cur.oldCount++
      oldLine++
    } else if (sign === "+") {
      cur.newCount++
      newLine++
    }
    rawPos = baseOffset + idx + 1
  }

  const out: string[] = [...headerLines]
  for (const h of hunks) {
    out.push(`@@ -${h.oldStart},${h.oldCount} +${h.newStart},${h.newCount} @@${h.heading}`)
    for (const l of h.lines) out.push(l)
  }

  const patch = out.join("\n") + (out.length ? "\n" : "")
  const hasMore = stoppedEarly || serverTruncated || droppedPartial
  const next = hasMore && bodyEmitted > 0 ? `${rawPos}-${oldLine}-${newLine}` : undefined
  return { patch, next, privateKeyFound: false }
}

/** Formats an untracked regular text file chunk into a standalone valid unified patch within limits. */
export async function formatUntrackedPatchPart(
  raw: string,
  entry: FileEntry,
  skip: number,
  hasTrailingNl: boolean,
  serverTruncated: boolean,
): Promise<ParsedPart> {
  if (hasPrivateKey(raw)) return { patch: "", privateKeyFound: true }

  let text = raw
  let droppedPartial = false
  if (serverTruncated) {
    const lastNl = text.lastIndexOf("\n")
    if (lastNl >= 0) {
      text = text.slice(0, lastNl + 1)
      droppedPartial = true
    } else {
      droppedPartial = true
    }
  }

  const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : (text ? text.split("\n") : [])
  const headerLines = buildGitFileHeader(entry)
  if (!lines.length && skip === 0) {
    // Empty newly added file: header only, no hunk.
    return { patch: `${headerLines.join("\n")}\n`, privateKeyFound: false }
  }

  let partLines = headerLines.length + 1 // +1 for @@ header
  let partBytes = headerLines.reduce((acc, l) => acc + Buffer.byteLength(l) + 1, 0) + 44
  const startNew = skip + 1
  const outBody: string[] = []
  let stoppedEarly = false

  for (let i = 0; i < lines.length; i++) {
    if ((i & 255) === 0) await maybeYield()
    const scrubbed = "+" + scrubLine(lines[i]!)
    const lineBytes = Buffer.byteLength(scrubbed) + 1
    if (outBody.length > 0 && (partLines + 1 > MAX_PART_LINES || partBytes + lineBytes + 32 > MAX_PART_BYTES)) {
      stoppedEarly = true
      break
    }
    outBody.push(scrubbed)
    partLines += 1
    partBytes += lineBytes
  }

  const reachedEnd = !stoppedEarly && !serverTruncated && !droppedPartial
  const out = [...headerLines, `@@ -0,0 +${startNew},${outBody.length} @@`, ...outBody]
  if (reachedEnd && outBody.length > 0 && !hasTrailingNl) {
    out.push("\\ No newline at end of file")
  }
  const nextSkip = skip + outBody.length
  const next = !reachedEnd && outBody.length > 0 ? `${nextSkip}-0-${nextSkip + 1}` : undefined
  return { patch: `${out.join("\n")}\n`, next, privateKeyFound: false }
}
