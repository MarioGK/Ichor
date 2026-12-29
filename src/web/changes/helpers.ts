/**
 * Pure formatting, patch inspection, search, tree building, and small DOM helpers
 * for the changes view.
 */
import type { RectBox } from "../cite.tsx"
import type {
  ChangeFile,
  ChangeFilePatch,
  ChangeFileState,
  SearchHit,
  TreeRow,
} from "./types.ts"

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0 B"
  if (n < 1024) return `${Math.round(n)} B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

export function stateInfo(state: ChangeFileState): { letter: string; word: string } {
  switch (state) {
    case "added": return { letter: "A", word: "Added" }
    case "deleted": return { letter: "D", word: "Deleted" }
    case "renamed": return { letter: "R", word: "Renamed" }
    case "mode": return { letter: "P", word: "Mode" }
    default: return { letter: "M", word: "Changed" }
  }
}

export function foldedReason(file: ChangeFile): string | null {
  const parts: string[] = []
  if (file.large) {
    const total = file.added + file.removed
    parts.push(total > 0 ? `large file (${total.toLocaleString()} changed lines)` : "large file")
  }
  if (file.generated) parts.push("generated file")
  if (file.state === "deleted") parts.push("deleted file")
  if (!parts.length) return null
  const text = parts.join(", ")
  return text.charAt(0).toUpperCase() + text.slice(1)
}

export function defaultFolded(file: ChangeFile, targetPath?: string): boolean {
  if (targetPath && (file.path === targetPath || file.old === targetPath)) return false
  return !!(file.large || file.generated || file.state === "deleted")
}

export function patchHasHunks(patch: string): boolean {
  return /(?:^|\n)@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(patch)
}

export function patchContainsLine(patch: string, line: number, side: "additions" | "deletions"): boolean {
  const lines = patch.split("\n")
  let oldN = 0
  let newN = 0
  let inHunk = false
  for (const raw of lines) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw)
    if (m) {
      oldN = Number(m[1])
      newN = Number(m[3])
      inHunk = true
      continue
    }
    if (!inHunk || !raw) continue
    const ch = raw[0]
    if (ch === " ") {
      if ((side === "additions" && newN === line) || (side === "deletions" && oldN === line)) return true
      oldN++
      newN++
    } else if (ch === "+") {
      if (side === "additions" && newN === line) return true
      newN++
    } else if (ch === "-") {
      if (side === "deletions" && oldN === line) return true
      oldN++
    }
  }
  return false
}

/** Extracts patch lines for a line range on one side: single line returns its words, multi-line returns raw +/-/space patch lines without line numbers. */
export function extractPatchLines(
  patch: string,
  start: number,
  end: number,
  side: "additions" | "deletions",
): { text: string; rawLines: string[] } {
  const lo = Math.min(start, end)
  const hi = Math.max(start, end)
  const rawLines: string[] = []
  let oldN = 0
  let newN = 0
  let inHunk = false

  for (const raw of patch.split("\n")) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw)
    if (m) {
      oldN = Number(m[1])
      newN = Number(m[3])
      inHunk = true
      continue
    }
    if (!inHunk || !raw) continue
    const ch = raw[0]
    if (ch === " ") {
      if ((side === "additions" && newN >= lo && newN <= hi) || (side === "deletions" && oldN >= lo && oldN <= hi)) {
        rawLines.push(raw)
      }
      oldN++
      newN++
    } else if (ch === "+") {
      if (side === "additions" && newN >= lo && newN <= hi) rawLines.push(raw)
      newN++
    } else if (ch === "-") {
      if (side === "deletions" && oldN >= lo && oldN <= hi) rawLines.push(raw)
      oldN++
    }
  }

  if (!rawLines.length) return { text: "", rawLines }
  const text = lo === hi ? rawLines[0]!.slice(1).trim() : rawLines.join("\n")
  return { text, rawLines }
}

function toRectBox(r: DOMRect): RectBox {
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
}

function findPartShadowRoot(partEl: HTMLElement): ShadowRoot | null {
  if (partEl.shadowRoot) return partEl.shadowRoot
  const nodes = partEl.querySelectorAll("*")
  for (let i = 0; i < nodes.length; i++) {
    const sr = nodes[i]!.shadowRoot
    if (sr) return sr
  }
  return null
}

export function measureDiffLinesRect(
  partEl: HTMLElement | null | undefined,
  start: number,
  end: number,
  side: "additions" | "deletions",
): { rect: RectBox; endRect: RectBox; clientRects: RectBox[] } | undefined {
  if (!partEl) return undefined
  const sr = findPartShadowRoot(partEl)
  const lo = Math.min(start, end)
  const hi = Math.max(start, end)
  const boxes: RectBox[] = []
  if (sr) {
    const colSel = side === "deletions" ? "[data-deletions]" : "[data-additions]"
    const col = sr.querySelector(colSel) ?? sr
    const rows = col.querySelectorAll<HTMLElement>("[data-line]")
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!
      const n = Number(row.getAttribute("data-line"))
      if (!Number.isInteger(n) || n < lo || n > hi) continue
      const lt = row.getAttribute("data-line-type")
      if (side === "deletions" && lt === "change-addition") continue
      if (side === "additions" && lt === "change-deletion") continue
      const r = toRectBox(row.getBoundingClientRect())
      if (r.width > 0 && r.height > 0) boxes.push(r)
    }
  }
  if (!boxes.length) {
    const fallback = toRectBox(partEl.getBoundingClientRect())
    if (fallback.width <= 0 && fallback.height <= 0) return undefined
    return { rect: fallback, endRect: fallback, clientRects: [fallback] }
  }
  let left = Infinity
  let top = Infinity
  let right = -Infinity
  let bottom = -Infinity
  for (const b of boxes) {
    if (b.left < left) left = b.left
    if (b.top < top) top = b.top
    if (b.right > right) right = b.right
    if (b.bottom > bottom) bottom = b.bottom
  }
  const rect: RectBox = { left, top, right, bottom, width: right - left, height: bottom - top }
  return { rect, endRect: boxes[boxes.length - 1]!, clientRects: boxes }
}

export function searchLoadedPatches(
  files: readonly ChangeFile[],
  partsByPath: ReadonlyMap<string, readonly ChangeFilePatch[]>,
  rawQuery: string,
): SearchHit[] {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return []
  const hits: SearchHit[] = []
  const MAX_HITS = 5_000

  for (const file of files) {
    if (file.kind !== "text") continue
    const parts = partsByPath.get(file.path)
    if (!parts?.length) continue

    for (let partIndex = 0; partIndex < parts.length; partIndex++) {
      const patch = parts[partIndex]!.patch
      const lines = patch.split("\n")
      let oldN = 0
      let newN = 0
      let inHunk = false

      for (const raw of lines) {
        const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw)
        if (m) {
          oldN = Number(m[1])
          newN = Number(m[3])
          inHunk = true
          continue
        }
        if (!inHunk || !raw) continue
        const ch = raw[0]
        if (ch !== " " && ch !== "+" && ch !== "-") continue

        const content = raw.slice(1).toLowerCase()
        const lineNum = ch === "-" ? oldN : newN
        const side: "additions" | "deletions" = ch === "-" ? "deletions" : "additions"

        let idx = content.indexOf(q)
        while (idx >= 0) {
          hits.push({ path: file.path, partIndex, line: lineNum, side, col: idx })
          if (hits.length >= MAX_HITS) return hits
          idx = content.indexOf(q, idx + q.length)
        }

        if (ch === " ") {
          oldN++
          newN++
        } else if (ch === "+") {
          newN++
        } else {
          oldN++
        }
      }
    }
  }
  return hits
}

function treeSortKey(p: string): string {
  const segs = p.split("/")
  const dirs = segs.slice(0, -1).map(s => `\x00${s.toLowerCase()}`).join("/")
  const name = `\x01${(segs[segs.length - 1] ?? "").toLowerCase()}`
  return dirs ? `${dirs}/${name}` : name
}

export function sortFilesLikeTree(files: readonly ChangeFile[]): ChangeFile[] {
  return [...files].sort((a, b) => {
    const ka = treeSortKey(a.path)
    const kb = treeSortKey(b.path)
    return ka < kb ? -1 : ka > kb ? 1 : 0
  })
}

/** Sorts files by folders first (like blood's tree_key) and returns flat indented folder + file rows. */
export function buildFileTree(files: readonly ChangeFile[]): TreeRow[] {
  const sorted = sortFilesLikeTree(files)
  const rows: TreeRow[] = []
  const openFolders: string[] = []

  for (const file of sorted) {
    const segs = file.path.split("/")
    const depth = Math.max(0, segs.length - 1)
    let same = 0
    while (same < depth && same < openFolders.length && openFolders[same] === segs[same]) same++
    openFolders.length = same
    for (let i = same; i < depth; i++) {
      const seg = segs[i]!
      openFolders.push(seg)
      rows.push({
        kind: "folder",
        key: `dir:${openFolders.join("/")}`,
        name: seg,
        depth: i,
      })
    }
    rows.push({
      kind: "file",
      key: `file:${file.path}`,
      name: segs[segs.length - 1] ?? file.path,
      depth,
      file,
    })
  }
  return rows
}

function cleanOpenTitle(raw: string): string {
  return raw.replace(/\s*\(not committed yet\)\s*$/i, "").trim()
}

export function formatViewOptionLabel(id: string, title: string): string {
  if (id === "quest") {
    const trimmed = title.trim()
    if (!trimmed || /^whole quest$/i.test(trimmed)) return "The whole quest"
    return trimmed.replace(/^whole quest(?=\s*\()/i, "The whole quest")
  }
  if (id.startsWith("open-")) {
    const base = cleanOpenTitle(title)
    return base ? `Not saved yet — ${base}` : "Not saved yet"
  }
  return title
}

export function formatCommitDate(at: number, now: number): string {
  if (!at || !Number.isFinite(at)) return ""
  const d = new Date(at)
  const ref = new Date(now)
  if (d.toDateString() === ref.toDateString()) {
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  }
  return d.toLocaleDateString([], {
    day: "numeric",
    month: "short",
    year: d.getFullYear() === ref.getFullYear() ? undefined : "numeric",
  })
}

export function findScrollContainer(el: HTMLElement | null): HTMLElement | null {
  let cur: HTMLElement | null = el?.parentElement ?? null
  while (cur && cur !== document.documentElement && cur !== document.body) {
    const oy = getComputedStyle(cur).overflowY
    if (oy === "auto" || oy === "scroll" || oy === "overlay") return cur
    cur = cur.parentElement
  }
  return null
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {}
  try {
    if (typeof document === "undefined") return false
    const ta = document.createElement("textarea")
    ta.value = text
    ta.setAttribute("readonly", "")
    ta.style.position = "fixed"
    ta.style.opacity = "0"
    ta.style.pointerEvents = "none"
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand("copy")
    ta.remove()
    return ok
  } catch {
    return false
  }
}
