/** Read a passage selected in a shadow-rooted Changes view. */
import { formatChangeWhere } from "../../cite.ts"
import type { DraftCiteChange } from "../outbox.ts"
import { type CiteSource, citeChatOf, citeAllowedInChat, activeChatScope, type RectBox, type ActiveSelection, toRectBox } from "../cite.tsx"

type DiffCiteMeta = {
  quest: string
  project: string
  questN?: number
  view: string
  path: string
}

let lastDiffAnchor: { host: HTMLElement; side: "deletions" | "additions" } | undefined

function findOpenShadowRoot(host: HTMLElement): ShadowRoot | null {
  if (host.shadowRoot) return host.shadowRoot
  const nodes = host.querySelectorAll("*")
  for (let i = 0; i < nodes.length; i++) {
    const sr = nodes[i]!.shadowRoot
    if (sr) return sr
  }
  return null
}

function readDiffCiteMeta(host: HTMLElement): DiffCiteMeta | undefined {
  const raw = host.getAttribute("data-cite-diff")
  if (!raw) return undefined
  try {
    const o = JSON.parse(raw) as Record<string, unknown>
    if (
      typeof o.quest === "string" && o.quest &&
      typeof o.project === "string" && o.project &&
      typeof o.view === "string" && o.view &&
      typeof o.path === "string" && o.path
    ) {
      return {
        quest: o.quest,
        project: o.project,
        ...(typeof o.questN === "number" && Number.isInteger(o.questN) ? { questN: o.questN } : {}),
        view: o.view,
        path: o.path,
      }
    }
  } catch {}
  return undefined
}

function clampedRowRange(row: HTMLElement, liveRange: Range): Range | undefined {
  try {
    const r = document.createRange()
    r.selectNodeContents(row)
    const cmpStart = r.comparePoint(liveRange.startContainer, liveRange.startOffset)
    const cmpEnd = r.comparePoint(liveRange.endContainer, liveRange.endOffset)
    if (cmpStart > 0 || cmpEnd < 0) return undefined
    if (cmpStart === 0) r.setStart(liveRange.startContainer, liveRange.startOffset)
    if (cmpEnd === 0) r.setEnd(liveRange.endContainer, liveRange.endOffset)
    return r.collapsed ? undefined : r
  } catch {
    return undefined
  }
}

function unionRectBoxes(boxes: readonly RectBox[]): RectBox | undefined {
  if (!boxes.length) return undefined
  let left = Infinity
  let top = Infinity
  let right = -Infinity
  let bottom = -Infinity
  for (const b of boxes) {
    if (b.width <= 0 && b.height <= 0) continue
    if (b.left < left) left = b.left
    if (b.top < top) top = b.top
    if (b.right > right) right = b.right
    if (b.bottom > bottom) bottom = b.bottom
  }
  if (!Number.isFinite(left)) return undefined
  return { left, top, right, bottom, width: right - left, height: bottom - top }
}

export function clearShadowSelections() {
  if (typeof document === "undefined") return
  const hosts = document.querySelectorAll<HTMLElement>("[data-cite-diff]")
  for (let i = 0; i < hosts.length; i++) {
    const sr = findOpenShadowRoot(hosts[i]!)
    if (!sr) continue
    const srGetSel = (sr as unknown as { getSelection?: () => Selection | null }).getSelection
    if (typeof srGetSel === "function") {
      try { srGetSel.call(sr)?.removeAllRanges() } catch {}
    }
  }
}

/**
 * Reads a text selection inside a shadow-rooted diff (`[data-cite-diff]`) via
 * `Selection.getComposedRanges({ shadowRoots })` with `shadowRoot.getSelection()` fallback.
 * Single-line selections keep the selected words; multi-line selections return whole patch lines
 * with `+`/`-`/` ` prefixes and without line numbers. In split mode, only the starting side counts.
 */
export function readShadowDiffSelection(mode: "mouse" | "touch"): ActiveSelection | undefined {
  const hostEls = document.querySelectorAll<HTMLElement>("[data-cite-diff]")
  if (!hostEls.length) return undefined

  const hosts: { host: HTMLElement; shadowRoot: ShadowRoot; meta: DiffCiteMeta }[] = []
  for (let i = 0; i < hostEls.length; i++) {
    const host = hostEls[i]!
    const meta = readDiffCiteMeta(host)
    if (!meta) continue
    const shadowRoot = findOpenShadowRoot(host)
    if (!shadowRoot) continue
    hosts.push({ host, shadowRoot, meta })
  }
  if (!hosts.length) return undefined

  const shadowRoots = hosts.map(h => h.shadowRoot)
  let startContainer: Node | null = null
  let startOffset = 0
  let endContainer: Node | null = null
  let endOffset = 0
  let anchorNode: Node | null = null

  const sel = window.getSelection?.() as (Selection & {
    getComposedRanges?: (opts: { shadowRoots: ShadowRoot[] }) => StaticRange[]
  }) | null

  // 1. Standard getComposedRanges({ shadowRoots }) (Chromium & Safari; also supports Safari's rest-arg signature).
  if (sel && typeof sel.getComposedRanges === "function") {
    let ranges: StaticRange[] = []
    try {
      ranges = sel.getComposedRanges({ shadowRoots })
    } catch {
      try {
        ranges = (sel.getComposedRanges as unknown as (...srs: ShadowRoot[]) => StaticRange[])(...shadowRoots)
      } catch {}
    }
    const r = ranges?.[0]
    if (r && !r.collapsed) {
      startContainer = r.startContainer
      startOffset = r.startOffset
      endContainer = r.endContainer
      endOffset = r.endOffset
      anchorNode = sel.anchorNode
    }
  }

  // 2. Fallback: shadowRoot.getSelection() when getComposedRanges is missing or returned nothing.
  if (!startContainer) {
    for (const h of hosts) {
      const srGetSel = (h.shadowRoot as unknown as { getSelection?: () => Selection | null }).getSelection
      if (typeof srGetSel !== "function") continue
      try {
        const srSel = srGetSel.call(h.shadowRoot)
        if (srSel && srSel.rangeCount > 0 && !srSel.isCollapsed) {
          const r = srSel.getRangeAt(0)
          if (!r.collapsed) {
            startContainer = r.startContainer
            startOffset = r.startOffset
            endContainer = r.endContainer
            endOffset = r.endOffset
            anchorNode = srSel.anchorNode
            break
          }
        }
      } catch {}
    }
  }

  if (!startContainer || !endContainer) return undefined
  const startRoot = startContainer.getRootNode()
  const endRoot = endContainer.getRootNode()
  if (startRoot !== endRoot) return undefined
  const matched = hosts.find(h => h.shadowRoot === startRoot)
  if (!matched) return undefined

  let liveRange: Range
  try {
    liveRange = document.createRange()
    liveRange.setStart(startContainer, startOffset)
    liveRange.setEnd(endContainer, endOffset)
  } catch {
    return undefined
  }
  if (liveRange.collapsed) return undefined

  const { host, shadowRoot, meta } = matched
  const pre = shadowRoot.querySelector("pre")
  const isSplit = pre?.getAttribute("data-diff-type") === "split"

  const allLineEls = shadowRoot.querySelectorAll<HTMLElement>("[data-line]")
  let activeRows: { row: HTMLElement; range: Range }[] = []
  for (let i = 0; i < allLineEls.length; i++) {
    const row = allLineEls[i]!
    if (!liveRange.intersectsNode(row)) continue
    const rr = clampedRowRange(row, liveRange)
    if (!rr) continue
    if (rr.toString().length === 0) continue
    activeRows.push({ row, range: rr })
  }
  if (!activeRows.length) return undefined

  let chosenSplitCol: "deletions" | "additions" = "additions"
  if (isSplit) {
    const anchorEl = anchorNode
      ? (anchorNode.nodeType === Node.ELEMENT_NODE ? (anchorNode as Element) : anchorNode.parentElement)
      : null
    const anchorCol = anchorEl?.closest("[data-deletions], [data-additions]")
    if (lastDiffAnchor && lastDiffAnchor.host === host) {
      chosenSplitCol = lastDiffAnchor.side
    } else if (anchorCol) {
      chosenSplitCol = anchorCol.hasAttribute("data-deletions") ? "deletions" : "additions"
    } else {
      chosenSplitCol = activeRows[0]!.row.closest("[data-deletions]") ? "deletions" : "additions"
    }
    const colSelector = chosenSplitCol === "deletions" ? "[data-deletions]" : "[data-additions]"
    activeRows = activeRows.filter(({ row }) => !!row.closest(colSelector))
    if (!activeRows.length) return undefined
  }

  let text: string
  let line: number
  let to: number | undefined
  let side: "old" | "new"

  if (activeRows.length === 1) {
    const { row, range: rr } = activeRows[0]!
    text = rr.toString().replace(/\r\n?/g, "\n").trim()
    if (!text) return undefined
    const n = Number(row.getAttribute("data-line"))
    if (!Number.isInteger(n) || n < 1) return undefined
    line = n
    side = isSplit
      ? (chosenSplitCol === "deletions" ? "old" : "new")
      : (row.getAttribute("data-line-type") === "change-deletion" ? "old" : "new")
  } else {
    const prefixOf = (el: HTMLElement) => {
      const lt = el.getAttribute("data-line-type")
      if (lt === "change-addition") return "+"
      if (lt === "change-deletion") return "-"
      return " "
    }
    const patchLines = activeRows.map(({ row }) => {
      const raw = (row.textContent ?? "").replace(/\r?\n$/, "")
      return `${prefixOf(row)}${raw}`
    })
    text = patchLines.join("\n").replace(/\n+$/, "")
    if (!text.trim()) return undefined

    const allDel = activeRows.every(({ row }) => row.getAttribute("data-line-type") === "change-deletion")
    side = isSplit
      ? (chosenSplitCol === "deletions" ? "old" : "new")
      : (allDel ? "old" : "new")
    const numRows = side === "old"
      ? activeRows
      : activeRows.filter(({ row }) => row.getAttribute("data-line-type") !== "change-deletion")
    const nums = (numRows.length ? numRows : activeRows)
      .map(({ row }) => Number(row.getAttribute("data-line")))
      .filter(n => Number.isInteger(n) && n >= 1)
    if (!nums.length) return undefined
    line = Math.min(...nums)
    const last = Math.max(...nums)
    if (last > line) to = last
  }

  const change: DraftCiteChange = {
    view: meta.view,
    path: meta.path,
    line,
    ...(to !== undefined ? { to } : {}),
    side,
  }
  const where = formatChangeWhere(change, meta.questN !== undefined ? { n: meta.questN } : undefined)
  const source: CiteSource = {
    quest: meta.quest,
    project: meta.project,
    from: "quest",
    change,
    where,
  }
  const chat = citeChatOf(source)
  if (!chat) return undefined
  if (activeChatScope) {
    if (activeChatScope.archived && activeChatScope.chat === chat) return undefined
    if (!citeAllowedInChat(activeChatScope.chat, source)) return undefined
  } else if (!citeAllowedInChat(chat, source)) {
    return undefined
  }

  const clientRects: RectBox[] = []
  for (const { range: rr } of activeRows) {
    const rects = [...rr.getClientRects()].map(toRectBox).filter(r => r.width > 0 && r.height > 0)
    if (rects.length) clientRects.push(...rects)
    else {
      const br = toRectBox(rr.getBoundingClientRect())
      if (br.width > 0 && br.height > 0) clientRects.push(br)
    }
  }
  const rect = unionRectBoxes(clientRects)
  if (!rect) return undefined
  const endRect = clientRects.at(-1) ?? rect

  return {
    source,
    chat: activeChatScope ? activeChatScope.chat : chat,
    text,
    rect,
    endRect,
    clientRects,
    sourceEl: host,
    mode,
    at: Date.now(),
  }
}

export function diffPointerDown(e: PointerEvent) {
  const path = typeof e.composedPath === "function" ? e.composedPath() : []
  let hitDiffGutter = false
  let diffHost: HTMLElement | undefined
  let diffSide: "deletions" | "additions" | undefined
  for (let i = 0; i < path.length; i++) {
    const node = path[i]
    if (!(node instanceof Element)) continue
    if (!hitDiffGutter && node.hasAttribute("data-column-number")) hitDiffGutter = true
    if (!diffSide && (node.hasAttribute("data-deletions") || node.hasAttribute("data-additions"))) {
      diffSide = node.hasAttribute("data-deletions") ? "deletions" : "additions"
    }
    if (!diffHost && node instanceof HTMLElement && node.hasAttribute("data-cite-diff")) {
      diffHost = node
      break
    }
  }
  lastDiffAnchor = diffHost && diffSide ? { host: diffHost, side: diffSide } : undefined
  return hitDiffGutter
}
