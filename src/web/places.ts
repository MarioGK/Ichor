export type PlaceScope = { at: "w"; id: string }

export type ParsedPlace =
  | { kind: "agents"; scope: PlaceScope; questId: string }
  | { kind: "agent"; scope: PlaceScope; questId: string; thread: string }
  | { kind: "changes"; scope: PlaceScope; questId: string; view: string; path?: string; line?: number }
  | { kind: "proof"; scope: PlaceScope; questId: string }
  | { kind: "god"; projectId: string; started: number }

export type ResolvedPlace = {
  href?: string
  text: string
}

export type PlaceContext = {
  scope?: PlaceScope
  questId?: string
  view?: string
  files?: readonly string[] | ReadonlySet<string>
  threads?: readonly string[] | ReadonlySet<string> | ReadonlyMap<string, string>
}

export type PlaceFn = (target: string, label?: string) => ResolvedPlace | undefined

const enc = (s: string) => encodeURIComponent(s)

function dec(s: string): string | undefined {
  try {
    return decodeURIComponent(s)
  } catch {
    return undefined
  }
}

function baseOf(scope: PlaceScope): string {
  return `#${scope.at}/${enc(scope.id)}`
}

export function questHref(scope: PlaceScope, questId: string): string {
  return `${baseOf(scope)}/quest/${enc(questId)}`
}

export function agentsHref(scope: PlaceScope, questId: string): string {
  return `${questHref(scope, questId)}/agents`
}

export function agentHref(scope: PlaceScope, questId: string, thread: string): string {
  return `${questHref(scope, questId)}/agent/${enc(thread)}`
}

export function proofHref(scope: PlaceScope, questId: string): string {
  return `${questHref(scope, questId)}/proof`
}

export function changesHref(
  scope: PlaceScope,
  questId: string,
  view = "quest",
  path?: string,
  line?: number,
): string {
  const head = `${questHref(scope, questId)}/changes/${enc(view || "quest")}`
  if (!path) return head
  const withPath = `${head}/${enc(path)}`
  if (typeof line === "number" && Number.isInteger(line) && line > 0) {
    return `${withPath}?line=${line}`
  }
  return withPath
}

export function godTurnHref(projectId: string, started: number): string {
  return `#w/${enc(projectId)}/god/${enc(String(started))}`
}

export function chatHref(projectId: string): string {
  return `#w/${enc(projectId)}/chat`
}

export function parsePlace(hash: string): ParsedPlace | undefined {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash
  if (!raw) return undefined
  const qIdx = raw.indexOf("?")
  const pathPart = qIdx >= 0 ? raw.slice(0, qIdx) : raw
  const queryPart = qIdx >= 0 ? raw.slice(qIdx + 1) : ""

  let line: number | undefined
  if (queryPart) {
    const sp = new URLSearchParams(queryPart)
    const rawLine = sp.get("line")
    if (rawLine && /^\d+$/.test(rawLine)) {
      const n = Number(rawLine)
      if (Number.isSafeInteger(n) && n > 0) line = n
    }
  }

  const segs = pathPart.split("/")
  if (segs.length < 4) return undefined
  const at = segs[0]
  if (at !== "w") return undefined
  const id = dec(segs[1]!)
  if (!id) return undefined
  const section = segs[2]

  if (at === "w" && section === "god" && segs.length === 4) {
    const rawStarted = dec(segs[3]!)
    if (!rawStarted || !/^\d+$/.test(rawStarted)) return undefined
    const started = Number(rawStarted)
    if (!Number.isSafeInteger(started)) return undefined
    return { kind: "god", projectId: id, started }
  }

  if (section !== "quest" || segs.length < 5) return undefined
  const questId = dec(segs[3]!)
  if (!questId) return undefined
  const sub = segs[4]
  const scope: PlaceScope = { at, id }

  if (sub === "agents" && segs.length === 5) {
    return { kind: "agents", scope, questId }
  }

  if (sub === "proof" && segs.length === 5) {
    return { kind: "proof", scope, questId }
  }

  if (sub === "agent" && segs.length === 6) {
    const thread = dec(segs[5]!)
    if (!thread) return undefined
    return { kind: "agent", scope, questId, thread }
  }

  if (sub === "changes") {
    if (segs.length === 5) {
      return { kind: "changes", scope, questId, view: "quest" }
    }
    const view = dec(segs[5]!)
    if (!view) return undefined
    if (segs.length === 6) {
      return { kind: "changes", scope, questId, view }
    }
    const rest: string[] = []
    for (let i = 6; i < segs.length; i++) {
      const d = dec(segs[i]!)
      if (d === undefined) return undefined
      rest.push(d)
    }
    const path = rest.join("/").replace(/^\/+/, "")
    return {
      kind: "changes",
      scope,
      questId,
      view,
      ...(path ? { path } : {}),
      ...(path && line !== undefined ? { line } : {}),
    }
  }

  return undefined
}

const T3_SCHEME_RE = /^(?:t3|t3code):/i
const T3_HOST_RE = /(?:^|\.)t3\.codes$/i
const HTTP_RE = /^https?:\/\//i
const FILE_SCHEME_RE = /^file:\/\//i
const ABS_LOCAL_RE = /^\/(?:home|Users|tmp|var|srv|opt|root|workspace|workspaces|mnt|private|abs)\//
const LOCAL_PATH_HINT_RE = /file:\/\/|(?:^|[\s([`'"<])\/(?:home|Users|tmp|var|srv|opt|root|workspace|workspaces|mnt|private|abs)\/|\/worktrees\//i

export function hasLocalFileRef(text?: string): boolean {
  return !!text && LOCAL_PATH_HINT_RE.test(text)
}

export function isT3Link(target: string): boolean {
  const s = target.trim()
  if (!s) return false
  if (T3_SCHEME_RE.test(s)) return true
  if (HTTP_RE.test(s)) {
    try {
      const u = new URL(s)
      return T3_HOST_RE.test(u.hostname)
    } catch {
      return false
    }
  }
  return false
}

function extractT3ThreadCandidates(target: string): string[] {
  const s = target.trim()
  const out: string[] = []
  const add = (v?: string | null) => {
    if (!v) return
    const clean = v.trim()
    if (clean && /^[\w.:-]{1,120}$/.test(clean) && !out.includes(clean)) out.push(clean)
  }

  if (HTTP_RE.test(s)) {
    try {
      const u = new URL(s)
      for (const k of ["thread", "threadId", "t"]) add(u.searchParams.get(k))
      const parts = u.pathname.split("/").filter(Boolean).map(p => dec(p) ?? p)
      for (let i = 0; i < parts.length - 1; i++) {
        const seg = parts[i]!.toLowerCase()
        if (seg === "t" || seg === "thread" || seg === "threads") add(parts[i + 1])
      }
      if (parts.length) add(parts[parts.length - 1])
    } catch {}
    return out
  }

  const body = s.replace(T3_SCHEME_RE, "").replace(/^\/\//, "")
  const [pathOnly, query] = body.split(/[?#]/, 2)
  if (query) {
    const sp = new URLSearchParams(query)
    for (const k of ["thread", "threadId", "t"]) add(sp.get(k))
  }
  const parts = (pathOnly ?? "").split("/").filter(Boolean).map(p => dec(p) ?? p)
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i]!.toLowerCase()
    if (seg === "t" || seg === "thread" || seg === "threads") add(parts[i + 1])
  }
  if (parts.length) add(parts[parts.length - 1])
  return out
}

export function isLocalFileRef(target: string): boolean {
  const s = target.trim()
  if (!s) return false
  if (FILE_SCHEME_RE.test(s)) return true
  if (ABS_LOCAL_RE.test(s)) return true
  if (s.startsWith("/") && s.includes("/worktrees/")) return true
  return false
}

function parseLocalFileRef(target: string): { path: string; line?: number } | undefined {
  let s = target.trim()
  if (FILE_SCHEME_RE.test(s)) {
    s = s.replace(/^file:\/\/(?:localhost)?/i, "")
    if (/^\/[A-Za-z]:\//.test(s)) s = s.slice(1)
  } else if (!s.startsWith("/")) {
    return undefined
  }

  let line: number | undefined

  const hashMatch = /#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i.exec(s)
  if (hashMatch) {
    const n = Number(hashMatch[1])
    if (Number.isSafeInteger(n) && n > 0) line = n
    s = s.slice(0, hashMatch.index)
  } else {
    const hashIdx = s.indexOf("#")
    if (hashIdx >= 0) s = s.slice(0, hashIdx)
  }

  const qIdx = s.indexOf("?")
  if (qIdx >= 0) s = s.slice(0, qIdx)

  if (line === undefined) {
    const colMatch = /:(\d+)(?::\d+|-\d+)?$/.exec(s)
    if (colMatch) {
      const n = Number(colMatch[1])
      if (Number.isSafeInteger(n) && n > 0) line = n
      s = s.slice(0, colMatch.index)
    }
  }

  const decoded = dec(s) ?? s
  const normalized = decoded.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/\/+$/, "")
  if (!normalized || normalized === "/") return undefined
  return { path: normalized, ...(line !== undefined ? { line } : {}) }
}

export function shortenLocalPath(rawPath: string): string {
  const norm = rawPath.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/\/+$/, "")
  if (!norm) return ""

  const wtMatch = /\/worktrees\/([^/]+)\/(.+)$/.exec(norm)
  if (wtMatch) {
    const first = wtMatch[1]!
    const after = wtMatch[2]!
    if (/^[0-9a-f]{8,}$/i.test(first)) {
      const slash = after.indexOf("/")
      if (slash > 0 && slash < after.length - 1) return after.slice(slash + 1)
    }
    return after
  }

  const projMatch = /\/projects\/[^/]+\/(.+)$/.exec(norm)
  if (projMatch) return projMatch[1]!

  const homeMatch = /^\/(?:home|Users)\/[^/]+\/(.+)$/.exec(norm)
  if (homeMatch) {
    const rest = homeMatch[1]!
    const parts = rest.split("/").filter(Boolean)
    if (parts.length >= 3 && !parts[0]!.startsWith("src")) {
      return parts.slice(1).join("/")
    }
    return rest
  }

  if (norm.startsWith("/")) {
    const parts = norm.split("/").filter(Boolean)
    if (parts.length <= 2) return parts.join("/")
    return parts.slice(-2).join("/")
  }

  return norm
}

function normalizeKnownFiles(files?: PlaceContext["files"]): string[] {
  if (!files) return []
  const list: string[] = []
  for (const f of files) {
    const clean = f.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/^\/+/, "").replace(/\/+$/, "")
    if (clean) list.push(clean)
  }
  list.sort((a, b) => b.length - a.length)
  return list
}

function matchKnownFile(rawPath: string, known: readonly string[]): string | undefined {
  const clean = rawPath.replace(/^\/+/, "")
  for (const f of known) {
    if (clean === f || rawPath.endsWith(`/${f}`)) return f
  }
  return undefined
}

function lookupThread(
  candidates: readonly string[],
  threads?: PlaceContext["threads"],
): { thread: string; label?: string } | undefined {
  if (!threads || !candidates.length) return undefined
  if ("get" in threads && typeof threads.get === "function") {
    for (const c of candidates) {
      if (threads.has(c)) return { thread: c, label: threads.get(c) }
    }
    return undefined
  }
  const set = "has" in threads ? threads : new Set(threads)
  for (const c of candidates) {
    if (set.has(c)) return { thread: c }
  }
  return undefined
}

function isRawAddressLabel(label: string | undefined): boolean {
  if (!label) return true
  const s = label.trim()
  if (!s) return true
  return isT3Link(s) || isLocalFileRef(s)
}

export function resolvePlace(
  target: string,
  ctx: PlaceContext = {},
  label?: string,
  preSortedFiles?: readonly string[],
): ResolvedPlace | undefined {
  const raw = target.trim()
  if (!raw) return label ? { text: label } : undefined

  if (isT3Link(raw)) {
    const candidates = extractT3ThreadCandidates(raw)
    const found = lookupThread(candidates, ctx.threads)
    const cleanLabel = !isRawAddressLabel(label) ? label!.trim() : undefined
    if (found && ctx.scope && ctx.questId) {
      return {
        href: agentHref(ctx.scope, ctx.questId, found.thread),
        text: cleanLabel ?? found.label ?? `Agent ${found.thread}`,
      }
    }
    const fallback = cleanLabel ?? (candidates[0] ? `agent ${candidates[0]}` : "agent")
    return { text: fallback }
  }

  if (isLocalFileRef(raw)) {
    const parsed = parseLocalFileRef(raw)
    const cleanLabel = !isRawAddressLabel(label) ? label!.trim() : undefined
    if (!parsed) return { text: cleanLabel ?? raw }
    const known = preSortedFiles ?? normalizeKnownFiles(ctx.files)
    const matched = matchKnownFile(parsed.path, known)
    if (matched && ctx.scope && ctx.questId) {
      const display = cleanLabel ?? (parsed.line ? `${matched}:${parsed.line}` : matched)
      return {
        href: changesHref(ctx.scope, ctx.questId, ctx.view ?? "quest", matched, parsed.line),
        text: display,
      }
    }
    const shortPath = shortenLocalPath(parsed.path)
    const shortDisplay = parsed.line ? `${shortPath}:${parsed.line}` : shortPath
    return { text: cleanLabel ?? (shortDisplay || parsed.path) }
  }

  if (HTTP_RE.test(raw)) {
    return { href: raw, text: label?.trim() || raw.replace(/^https?:\/\//i, "") }
  }

  return label ? { text: label } : undefined
}

export function makePlacer(ctx: PlaceContext): PlaceFn {
  const sortedFiles = normalizeKnownFiles(ctx.files)
  return (target: string, label?: string) => resolvePlace(target, ctx, label, sortedFiles)
}
