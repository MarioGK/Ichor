/**
 * The God's own folder in Git: instructions, quest plans, and skills.
 * Pending saves live in a private SQLite file (0600) until pushed; contents are never stored in store.ts.
 * All Git work runs on an own server via src/git.ts (never in the container, never on rented machines, never force-pushed).
 */
import { Database } from "bun:sqlite"
import { chmodSync } from "node:fs"
import { CUT_PATH, CUT_SKILL, type TakenBackCut } from "./cut.ts"
import { homeGit } from "./git.ts"
import { hide, looksSecret } from "./secret.ts"
import { all, get, home as ichorHome, listen, newId, save as saveDoc } from "./store.ts"
import type { Project, Quest, Task } from "./types.ts"

const MAX_FILE_BYTES = 100 * 1024
const MAX_SKILL_FILES = 200
const MAX_SKILL_TOTAL_BYTES = 2 * 1024 * 1024
const MAX_PLAN_BYTES = 40 * 1024
const MAX_TOTAL_CACHE_BYTES = 8 * 1024 * 1024
const MAX_LIST_FILES = 1_000
const MAX_OPS = 20
const MAX_HISTORY = 50
const MAX_SAVE_RETRIES = 6
const MAX_TAKEBACK_RETRIES = 4
const MAX_WHY = 300
const MAX_SKILL_NAME = 64
const MAX_SKILL_DESC = 1_024
const FIRST_ID = "seed-first-instructions"
const CUT_ID = "seed-cut-a-wish"
const CUT_WHY = "Create the skill cut-a-wish"

/** First instruction created once when god/INSTRUCTIONS.md has never existed in the repository. Task 4 may tune it. */
export const FIRST_INSTRUCTIONS = `# How to answer

Be visual. Prefer a quest card, a picture, a small table, or a chart to a long text, and use the workspace's logo where it fits.

Use only these forms in your replies (each stands alone on its own line, except the table and the chart):

- \`[quest 12]\` — shows the card for quest 12.
- \`[pictures 12]\` — shows the pictures from quest 12.
- \`[logo]\` — shows the workspace's logo.
- A Markdown table with \`|\` columns.
- A fenced \`chart\` block whose first line is \`bar Title\` or \`line Title\`, followed by \`label: number\` lines:

\`\`\`chart
bar Delivered quests
Mon: 3
Tue: 5
\`\`\`
`

/** Timings for background sync and offline retries; replaceable in trials. */
export const homeTiming = {
  syncMs: 20_000,
  backoffBaseMs: 5_000,
  backoffMaxMs: 120_000,
  turnWaitMs: 3_000,
}

// --- Types ---

export type ChangeOp =
  | { op: "append"; path: string; text: string; base?: string }
  | { op: "replace"; path: string; old: string; text: string; base?: string }
  | { op: "write"; path: string; text: string; base?: string }
  | { op: "remove"; path: string; base?: string }

/** Pending queue entry: extends ChangeOp with internal metadata when a save builds on top of a pending save. */
type QueuedOp = ChangeOp & { baseText?: string; supersedes?: string[] }

export type SaveResult =
  | { ok: true; id: string; pushed: boolean; commit?: string; queued?: boolean; offline?: string }
  | { ok: false; error: string; secret?: boolean; conflict?: boolean; latest?: ReadResult }

export type FileKind = "instructions" | "plan" | "skill" | "skill-file"

export type HomeFile = {
  path: string
  size: number
  kind: FileKind
  pending?: boolean
  at?: number
  who?: string
  why?: string
  name?: string
  description?: string
}

export type ReadResult = {
  path: string
  text: string
  version?: string
  prevText?: string
  removed?: boolean
  offline?: string
}

export type CommitEntry = {
  commit: string
  saveId?: string
  why: string
  who: string
  at: number
}

export type SkillSummary = {
  name: string
  path: string
  description: string
}

export type LibraryFile = {
  path: string
  data: Uint8Array
  exec: boolean
}

export type LibrarySkill = {
  files: LibraryFile[]
  who: string
  why: string
  at: number
  bad?: string
}

export type LibrarySnapshot = {
  commit: string
  offline?: string
  skills: Map<string, LibrarySkill>
}

export type SkillInputFile = {
  path: string
  data: Uint8Array
  exec?: boolean
}

export type FailedSave = {
  id: string
  why: string
  error: string
  at: number
}

export type HomeStatus = {
  state: "off" | "ok" | "offline"
  url?: string
  branch?: string
  head?: string
  rev?: number
  offline?: string
  pending: number
  failed: FailedSave[]
  syncedAt?: number
}

// --- Path and SKILL.md validation ---

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
const PLAN_PATH = /^plans\/([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)\/([0-9]+)-([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)\.md$/
const WS_INST_PATH = /^god\/([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)\/INSTRUCTIONS\.md$/
const SKILL_MD_PATH = /^skills\/([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)\/SKILL\.md$/
const SKILL_SEG = /^[A-Za-z0-9._-]+$/
const HEX_SHA = /^[0-9a-f]{7,64}$/i

export function validWritePath(path: string): boolean {
  if (typeof path !== "string" || !path || path.length > 200) return false
  if (path.includes("..") || path.includes("\\") || path.includes("\0") || /[\x00-\x1f\x7f]/.test(path)) return false
  if (path === "god/INSTRUCTIONS.md") return true
  return WS_INST_PATH.test(path) || PLAN_PATH.test(path) || SKILL_MD_PATH.test(path)
}

export function validReadPath(path: string): boolean {
  if (validWritePath(path)) return true
  if (typeof path !== "string" || !path || path.length > 240) return false
  if (path.includes("..") || path.includes("\\") || path.includes("\0") || path.includes("//") || /[\x00-\x1f\x7f]/.test(path)) return false
  const parts = path.split("/")
  if (parts.length < 3 || parts[0] !== "skills" || !SLUG.test(parts[1]!)) return false
  for (let i = 2; i < parts.length; i++) {
    const seg = parts[i]!
    if (!seg || seg === "." || seg === ".." || seg === ".git" || !SKILL_SEG.test(seg)) return false
  }
  return true
}

function fileKind(path: string): FileKind {
  if (path.startsWith("god/")) return "instructions"
  if (path.startsWith("plans/")) return "plan"
  if (SKILL_MD_PATH.test(path)) return "skill"
  return "skill-file"
}

type FrontEntry = { key: string; value: string; raw: string }
type ParsedSkill = { ok: true; name: string; description: string; entries: FrontEntry[]; front: string; body: string } | { ok: false; error: string }

function unquoteYaml(raw: string): string {
  const s = raw.trim()
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\(["\\ntr])/g, (_, c) => c === "n" ? "\n" : c === "t" ? "\t" : c === "r" ? "\r" : c)
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replaceAll("''", "'")
  }
  return s
}

/** Parses and validates a SKILL.md document (YAML front matter with matching name <= 64 and description <= 1,024, then Markdown). */
export function parseSkill(path: string, text: string): ParsedSkill {
  const m = SKILL_MD_PATH.exec(path)
  if (!m) return { ok: false, error: "Not a SKILL.md path." }
  const folder = m[1]!
  const norm = text.replace(/\r\n/g, "\n")
  if (!norm.startsWith("---\n")) return { ok: false, error: "SKILL.md must begin with YAML front matter (---)." }
  const rest = norm.slice(4)
  const endIdx = rest.search(/^---[ \t]*(?:\n|$)/m)
  if (endIdx < 0) return { ok: false, error: "SKILL.md front matter is missing its closing ---." }
  const front = rest.slice(0, endIdx).replace(/\n$/, "")
  const afterClose = rest.slice(endIdx).replace(/^---[ \t]*\n?/, "")
  // Reject a second front matter block at the start of the body (e.g. from a naive merge).
  if (/^\s*---\n(?:[A-Za-z0-9_-]+:\s*.+\n)+---(?:\n|$)/.test(afterClose)) {
    return { ok: false, error: "SKILL.md must have only one YAML front matter block." }
  }

  const lines = front ? front.split("\n") : []
  const entries: FrontEntry[] = []
  const seen = new Set<string>()
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (!line.trim() || /^\s*#/.test(line)) continue
    const km = /^([A-Za-z0-9_-]+):(.*)$/.exec(line)
    if (!km) return { ok: false, error: `Invalid YAML front matter line in SKILL.md: "${line.slice(0, 60)}".` }
    const key = km[1]!, valRaw = km[2]!.trim()
    if (seen.has(key)) return { ok: false, error: `Duplicate "${key}" field in SKILL.md front matter.` }
    seen.add(key)
    if (valRaw === "|" || valRaw === "|-" || valRaw === ">" || valRaw === ">-") {
      const blockLines: string[] = [line]
      const valLines: string[] = []
      while (i + 1 < lines.length && (/^[ \t]+/.test(lines[i + 1]!) || lines[i + 1]!.trim() === "")) {
        i++
        blockLines.push(lines[i]!)
        valLines.push(lines[i]!.replace(/^[ \t]{1,4}/, ""))
      }
      const joined = valRaw.startsWith(">") ? valLines.join(" ").replace(/\s+/g, " ").trim() : valLines.join("\n").trim()
      entries.push({ key, value: joined, raw: blockLines.join("\n") })
    } else if (valRaw === "") {
      // Nested map or list block (such as metadata:); keep raw indented lines verbatim.
      const blockLines: string[] = [line]
      const valLines: string[] = []
      while (i + 1 < lines.length && (/^[ \t]+/.test(lines[i + 1]!) || lines[i + 1]!.trim() === "")) {
        i++
        blockLines.push(lines[i]!)
        valLines.push(lines[i]!)
      }
      entries.push({ key, value: valLines.join("\n").trim(), raw: blockLines.join("\n") })
    } else {
      entries.push({ key, value: unquoteYaml(valRaw), raw: line })
    }
  }

  const name = entries.find(e => e.key === "name")?.value.trim() ?? ""
  const description = entries.find(e => e.key === "description")?.value.trim() ?? ""
  if (!name) return { ok: false, error: "SKILL.md front matter must include a name." }
  if (name.length > MAX_SKILL_NAME) return { ok: false, error: `SKILL.md name must be at most ${MAX_SKILL_NAME} characters.` }
  if (name !== folder) return { ok: false, error: `SKILL.md name "${name}" must match its folder "${folder}".` }
  if (!description) return { ok: false, error: "SKILL.md front matter must include a description." }
  if (description.length > MAX_SKILL_DESC) return { ok: false, error: `SKILL.md description must be at most ${MAX_SKILL_DESC} characters.` }

  return { ok: true, name, description, entries, front, body: afterClose }
}

function mergeSkillFrontMatter(path: string, ours: ParsedSkill & { ok: true }, base: ParsedSkill | undefined, theirs: ParsedSkill & { ok: true }): string {
  const baseMap = new Map((base?.ok ? base.entries : []).map(e => [e.key, e]))
  const theirsMap = new Map(theirs.entries.map(e => [e.key, e]))
  const oursMap = new Map(ours.entries.map(e => [e.key, e]))
  const order: string[] = ["name", "description"]
  for (const k of [...theirsMap.keys(), ...oursMap.keys()]) if (!order.includes(k)) order.push(k)

  const out: string[] = []
  for (const key of order) {
    const o = oursMap.get(key)
    const t = theirsMap.get(key)
    const b = baseMap.get(key)
    if (key === "name") {
      out.push(`name: ${ours.name}`)
      continue
    }
    if (o && t) {
      if (b && o.raw === b.raw) out.push(t.raw)
      else out.push(o.raw)
    } else if (o) {
      out.push(o.raw)
    } else if (t) {
      // Keep theirs unless ours explicitly deleted an unchanged base field (never delete description).
      if (key === "description" || !b || t.raw !== b.raw) out.push(t.raw)
    }
  }
  return `---\n${out.join("\n")}\n---\n`
}

// --- Workspace slug and plan path ---

export function slugify(text: string, max = 48, fallback = "workspace"): string {
  const s = text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "")
  return s || fallback
}

/** Stable folder slug for a workspace, stored once on Project.folder so renaming does not move files. */
export function workspaceFolder(project: Project): string {
  const cur = get("project", project.id) ?? project
  if (cur.folder && SLUG.test(cur.folder)) return cur.folder
  const base = slugify(cur.name, 48, "workspace")
  const used = new Set(all("project").filter(p => p.id !== cur.id && p.folder).map(p => p.folder!))
  let folder = base
  for (let n = 2; used.has(folder); n++) {
    const suffix = `-${n}`
    folder = `${base.slice(0, Math.max(1, 64 - suffix.length)).replace(/-+$/g, "")}${suffix}`
  }
  if (get("project", cur.id)) saveDoc("project", { ...cur, folder })
  return folder
}

export function planPath(project: Project, q: Pick<Quest, "n" | "title">): string {
  const ws = workspaceFolder(project)
  const name = slugify(q.title, 48, "quest")
  return `plans/${ws}/${q.n}-${name}.md`
}

// --- Pending SQLite queue (mode 0600, never in store.ts) ---

type PendingRow = {
  seq: number
  id: string
  url: string
  ops: string
  why: string
  who: string
  at: number
  tries: number
  next_at: number
  error: string | null
  dead: number
}

const dbPath = `${ichorHome}/home.db`
const db = new Database(dbPath, { create: true })
chmodSync(dbPath, 0o600)
db.run("PRAGMA journal_mode = WAL")
db.run(`CREATE TABLE IF NOT EXISTS pending (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL,
  url TEXT NOT NULL,
  ops TEXT NOT NULL,
  why TEXT NOT NULL,
  who TEXT NOT NULL,
  at INTEGER NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  dead INTEGER NOT NULL DEFAULT 0,
  UNIQUE(url, id)
)`)

const qInsert = db.query("INSERT OR IGNORE INTO pending (id, url, ops, why, who, at, tries, next_at, dead) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0)")
const qById = db.query<PendingRow, [string, string]>("SELECT * FROM pending WHERE url = ? AND id = ?")
const qDelete = db.query("DELETE FROM pending WHERE url = ? AND id = ?")
const qUpdateOps = db.query("UPDATE pending SET ops = ? WHERE url = ? AND id = ?")
const qLiveForUrl = db.query<PendingRow, [string]>("SELECT * FROM pending WHERE url = ? AND dead = 0 ORDER BY seq ASC")
const qReadyForUrl = db.query<PendingRow, [string, number]>("SELECT * FROM pending WHERE url = ? AND dead = 0 AND next_at <= ? ORDER BY seq ASC LIMIT 1")
const qFailedForUrl = db.query<PendingRow, [string]>("SELECT * FROM pending WHERE url = ? AND dead = 1 ORDER BY seq DESC LIMIT 20")
const qBump = db.query("UPDATE pending SET tries = ?, next_at = ?, error = ? WHERE url = ? AND id = ?")
const qMarkDead = db.query("UPDATE pending SET dead = 1, error = ? WHERE url = ? AND id = ?")

const address = (): string => get("settings", "main")?.home?.trim() ?? ""
const backoffMs = (tries: number) => Math.min(homeTiming.backoffMaxMs, homeTiming.backoffBaseMs * 2 ** Math.max(0, Math.min(tries - 1, 10)))

// --- In-memory cache of the synced remote repository ---

type CachedFile = { path: string; text: string; data: Uint8Array; exec: boolean; size: number; sha: string; at?: number; who?: string; why?: string }
type Cache = {
  url: string
  branch: string
  head: string
  empty: boolean
  hadInstructions: boolean
  hadCut: boolean
  takenBackCut: TakenBackCut[]
  syncedAt: number
  offline?: string
  files: Map<string, CachedFile>
  takeBacks: CommitEntry[]
  skillBad: Map<string, string>
  skillMeta: Map<string, { at: number; who: string; why: string }>
}

let cache: Cache | undefined
let lastUrl = ""
let lastOffline: string | undefined
let nextSyncAt = 0
let syncWanted = false
let syncFails = 0
let stepChain: Promise<unknown> = Promise.resolve()
let stepping = false
let flushingUrl: string | undefined
let flushingId: string | undefined
let homeRev = 0
const homeListeners = new Set<() => void>()

/** Subscribe to folder state changes (syncs, saves, offline state, take-backs). */
export const listenHome = (f: () => void) => (homeListeners.add(f), () => void homeListeners.delete(f))
function notifyHome() {
  homeRev++
  for (const f of homeListeners) try { f() } catch {}
}

/** Resets in-memory cache when Settings.home changes and asks for a sync on the next tick. */
export function onAddressChange() {
  const url = address()
  if (url !== lastUrl) {
    lastUrl = url
    cache = undefined
    lastOffline = undefined
    nextSyncAt = 0
    syncFails = 0
    syncWanted = !!url
    notifyHome()
  }
}

listen(c => {
  if (c.kind === "settings") onAddressChange()
})

function resetIfUrlChanged(): string {
  const url = address()
  if (url !== lastUrl) {
    lastUrl = url
    cache = undefined
    lastOffline = undefined
    nextSyncAt = 0
    syncFails = 0
    syncWanted = !!url
    notifyHome()
  }
  return url
}

// --- Sanitization and validation ---

function sanitizeWho(who: string): string {
  const s = who.replace(/[\x00-\x1f\x7f<>]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80)
  return s || "Ichor"
}

function sanitizeWhy(why: string): string {
  const s = why.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, " ").trim().slice(0, MAX_WHY)
  return s || "Update God's folder"
}

const SECRET_REFUSAL = "Refused: this looks like a key or secret, and the God's folder never stores secrets."

function hasSecretInSave(ops: ChangeOp[], why: string, who: string): boolean {
  if (looksSecret(why) || looksSecret(who)) return true
  for (const op of ops) {
    if (looksSecret(op.path)) return true
    if ((op.op === "append" || op.op === "write") && looksSecret(op.text)) return true
    if (op.op === "replace" && (looksSecret(op.old) || looksSecret(op.text))) return true
  }
  return false
}

function validateOps(ops: ChangeOp[]): string | undefined {
  if (!Array.isArray(ops) || !ops.length) return "No changes were given."
  if (ops.length > MAX_OPS) return `At most ${MAX_OPS} changes per save.`
  for (const op of ops) {
    if (!op || typeof op !== "object") return "Invalid change entry."
    if (!validWritePath(op.path)) return `Path "${String(op.path).slice(0, 80)}" is not allowed in the God's folder.`
    if (op.base !== undefined && op.base !== "" && !HEX_SHA.test(op.base)) return "Invalid base version."
    if (op.op === "write") {
      if (typeof op.text !== "string") return "Missing file text."
      if (Buffer.byteLength(op.text, "utf8") > MAX_FILE_BYTES) return `${op.path} exceeds the 100 KB limit.`
      if (SKILL_MD_PATH.test(op.path)) {
        const parsed = parseSkill(op.path, op.text)
        if (!parsed.ok) return parsed.error
      }
    } else if (op.op === "append") {
      if (typeof op.text !== "string" || !op.text.length) return "Nothing to append."
      if (Buffer.byteLength(op.text, "utf8") > MAX_FILE_BYTES) return `${op.path} exceeds the 100 KB limit.`
    } else if (op.op === "replace") {
      if (typeof op.old !== "string" || !op.old.length || typeof op.text !== "string") return "Replace needs an exact passage and its replacement."
      if (Buffer.byteLength(op.text, "utf8") > MAX_FILE_BYTES) return `${op.path} exceeds the 100 KB limit.`
    } else if (op.op !== "remove") {
      return "Unknown change operation."
    }
  }
}

// --- Overlay: cached remote files + queued pending saves ---

type OverlayEntry = { text: string; pending: boolean; version?: string; at?: number; who?: string; why?: string }

function applyOpMemory(files: Map<string, OverlayEntry>, op: ChangeOp, meta: { at: number; who: string; why: string }) {
  const cur = files.get(op.path)?.text
  if (op.op === "write") {
    files.set(op.path, { text: op.text, pending: true, ...meta })
  } else if (op.op === "append") {
    const start = cur ?? ""
    const sep = start.length > 0 && !start.endsWith("\n") && !op.text.startsWith("\n") ? "\n" : ""
    files.set(op.path, { text: start + sep + op.text, pending: true, ...meta })
  } else if (op.op === "replace") {
    if (cur !== undefined) {
      const idx = cur.indexOf(op.old)
      if (idx >= 0) files.set(op.path, { text: cur.slice(0, idx) + op.text + cur.slice(idx + op.old.length), pending: true, ...meta })
    }
  } else if (op.op === "remove") {
    files.delete(op.path)
  }
}

function overlaidFiles(url: string): Map<string, OverlayEntry> {
  const out = new Map<string, OverlayEntry>()
  if (cache && cache.url === url) {
    for (const [p, f] of cache.files) {
      out.set(p, {
        text: f.text,
        pending: false,
        version: cache.head || undefined,
        ...(f.at !== undefined && { at: f.at }),
        ...(f.who && { who: f.who }),
        ...(f.why && { why: f.why }),
      })
    }
  }
  for (const row of qLiveForUrl.all(url)) {
    try {
      const ops = JSON.parse(row.ops) as ChangeOp[]
      const meta = { at: row.at, who: row.who, why: row.why }
      for (const op of ops) applyOpMemory(out, op, meta)
    } catch {}
  }
  return out
}

// --- Git operations on own servers ---

const SYNC_SCRIPT = `if [ "$EMPTY" = "1" ]; then
  echo "@had_inst 0"
  echo "@had_cut 0"
  exit 0
fi
if [ -n "$KNOWN_HEAD" ] && [ "$REMOTE_HEAD" = "$KNOWN_HEAD" ]; then
  echo "@same_head"
  exit 0
fi
if [ -n "$(git log -n 1 --format='%H' "origin/$BRANCH" -- god/INSTRUCTIONS.md 2>/dev/null || true)" ]; then
  echo "@had_inst 1"
else
  echo "@had_inst 0"
fi
if [ -n "$(git log -n 1 --format='%H' "origin/$BRANCH" -- ${CUT_PATH} 2>/dev/null || true)" ]; then
  echo "@had_cut 1"
  while IFS=$'\\t' read -r tb_sha tb_subj; do
    [ -n "$tb_sha" ] || continue
    case "$tb_subj" in
      "Take back "*)
        rest="\${tb_subj#Take back }"
        orig="\${rest%%:*}"
        why="\${rest#*: }"
        case "$orig" in
          ""|*[!0-9a-fA-F]*) continue ;;
        esac
        [ "\${#orig}" -ge 7 ] || continue
        if full_orig=$(git rev-parse -q --verify "$orig^{commit}" 2>/dev/null); then
          why_clean=$(printf '%s' "$why" | tr '\\t\\r\\n' '   ')
          after_b64=""
          if git cat-file -e "$full_orig:${CUT_PATH}" 2>/dev/null; then
            after_b64=$(git cat-file blob "$full_orig:${CUT_PATH}" | head -c 20480 | base64 | tr -d '\\r\\n')
          fi
          before_b64=""
          if git cat-file -e "$full_orig^:${CUT_PATH}" 2>/dev/null; then
            before_b64=$(git cat-file blob "$full_orig^:${CUT_PATH}" | head -c 20480 | base64 | tr -d '\\r\\n')
          fi
          printf '@cut_tb\\t%s\\t%s\\t%s\\t%s\\n' "$full_orig" "$why_clean" "$before_b64" "$after_b64"
        fi
        ;;
    esac
  done < <(git log -n 20 --format='%H%x09%s' "origin/$BRANCH" -- ${CUT_PATH} 2>/dev/null || true)
else
  echo "@had_cut 0"
fi
total=0
max_total=${MAX_TOTAL_CACHE_BYTES}
max_file=${MAX_FILE_BYTES}
count=0
while IFS= read -r -d '' line; do
  meta="\${line%%$'\\t'*}"
  path="\${line#*$'\\t'}"
  set -- $meta
  mode="$1"; type="$2"; sha="$3"; size="$4"
  case "$path" in
    *$'\\n'*|*$'\\r'*|*$'\\t'*)
      case "$path" in
        skills/*/*)
          rest="\${path#skills/}"
          sname="\${rest%%/*}"
          printf '@skill_bad\\t%s\\tbad_path\\tinvalid\\n' "$sname"
          ;;
      esac
      continue
      ;;
  esac
  case "$path" in
    skills/*/*)
      rest="\${path#skills/}"
      sname="\${rest%%/*}"
      rel="\${rest#*/}"
      if [ "$mode" = "120000" ]; then
        printf '@skill_bad\\t%s\\tlinked\\t%s\\n' "$sname" "$rel"
        continue
      fi
      if [ "$type" != "blob" ] || { [ "$mode" != "100644" ] && [ "$mode" != "100755" ]; }; then
        printf '@skill_bad\\t%s\\tunsupported\\t%s\\n' "$sname" "$rel"
        continue
      fi
      count=$((count + 1))
      if [ "$count" -gt ${MAX_LIST_FILES} ]; then
        printf '@skill_bad\\t%s\\ttoo_many\\t%s\\n' "$sname" "$rel"
        continue
      fi
      if [ "$size" -gt "$max_file" ]; then
        printf '@skill_bad\\t%s\\ttoo_big\\t%s\\n' "$sname" "$rel"
        continue
      fi
      if [ $((total + size)) -gt "$max_total" ]; then
        printf '@skill_bad\\t%s\\tcache_full\\t%s\\n' "$sname" "$rel"
        continue
      fi
      if ! b64=$(set -o pipefail; git cat-file blob "$sha" 2>/dev/null | base64 | tr -d '\\r\\n'); then
        printf '@skill_bad\\t%s\\tunreadable\\t%s\\n' "$sname" "$rel"
        continue
      fi
      total=$((total + size))
      printf '@blob\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$mode" "$sha" "$size" "$path" "$b64"
      ;;
    god/INSTRUCTIONS.md|god/*/INSTRUCTIONS.md|plans/*/*.md)
      [ "$type" = "blob" ] || continue
      [ "$mode" = "100644" ] || [ "$mode" = "100755" ] || continue
      count=$((count + 1))
      [ "$count" -le ${MAX_LIST_FILES} ] || continue
      if [ "$size" -gt "$max_file" ] || [ $((total + size)) -gt "$max_total" ]; then
        continue
      fi
      total=$((total + size))
      b64=$(git cat-file blob "$sha" | base64 | tr -d '\\r\\n')
      printf '@blob\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$mode" "$sha" "$size" "$path" "$b64"
      ;;
    *) continue ;;
  esac
done < <(git ls-tree -r -l -z "origin/$BRANCH")
git -c core.quotepath=false log -n 500 --format='@meta%x09%H%x09%at%x09%an%x09%s' --name-only "origin/$BRANCH" 2>/dev/null | awk '/^@meta\t/{print; next} NF{print "@mpath\t" $0}' || true
`

function skillBadReason(kind: string, rel: string): string {
  const safeRel = hide(rel).slice(0, 120)
  if (kind === "linked") return `Contains a link (${safeRel}), which is not allowed.`
  if (kind === "too_big") return `Contains a file over 100 KB (${safeRel}).`
  if (kind === "cache_full") return `Skipped ${safeRel} because the folder cache limit was reached.`
  if (kind === "too_many") return `Skipped ${safeRel} because the folder file limit was reached.`
  if (kind === "unreadable") return `Could not read ${safeRel}.`
  if (kind === "unsupported") return `Contains an unsupported entry (${safeRel}), which is not allowed.`
  return `Contains an invalid file path (${safeRel}).`
}

async function syncNow(url: string): Promise<Cache | undefined> {
  const knownHead = cache && cache.url === url && !cache.empty && cache.head ? cache.head : ""
  const r = await homeGit(url, SYNC_SCRIPT, { KNOWN_HEAD: knownHead }, { fetch: true, ms: 120_000 })
  if (!r.ready) {
    lastOffline = r.offline ?? (r.err || "Could not reach the folder.")
    if (cache && cache.url === url) cache = { ...cache, offline: lastOffline }
    syncFails++
    nextSyncAt = Date.now() + backoffMs(syncFails)
    syncWanted = false
    notifyHome()
    return cache
  }
  if (/^@same_head$/m.test(r.out) && cache && cache.url === url && !cache.empty && cache.head === r.head) {
    const changed = cache.offline !== r.offline || cache.branch !== r.branch
    cache = { ...cache, branch: r.branch, syncedAt: Date.now(), offline: r.offline }
    lastOffline = r.offline
    syncWanted = false
    if (r.offline) {
      syncFails++
      nextSyncAt = Date.now() + backoffMs(syncFails)
    } else {
      syncFails = 0
      nextSyncAt = Date.now() + homeTiming.syncMs
    }
    if (changed) notifyHome()
    return cache
  }
  const hadInstructions = /^@had_inst 1$/m.test(r.out)
  const hadCut = /^@had_cut 1$/m.test(r.out)
  const takenBackCutList: TakenBackCut[] = []
  const files = new Map<string, CachedFile>()
  const skillBad = new Map<string, string>()
  const metaMap = new Map<string, { at: number; who: string; why: string }>()
  const takeBacks: CommitEntry[] = []
  const skillMeta = new Map<string, { at: number; who: string; why: string }>()
  let curMeta: { at: number; who: string; why: string } | undefined
  let totalBytes = 0
  const markSkillBad = (name: string, reason: string) => {
    if (SLUG.test(name) && !skillBad.has(name)) skillBad.set(name, reason)
  }
  for (const line of r.out.split("\n")) {
    if (line.startsWith("@skill_bad\t")) {
      const [, sname = "", kind = "", rel = ""] = line.split("\t")
      markSkillBad(sname, skillBadReason(kind, rel))
    } else if (line.startsWith("@blob\t")) {
      const [, mode = "100644", sha = "", sizeStr = "0", path = "", b64 = ""] = line.split("\t")
      if (!validReadPath(path)) {
        if (path.startsWith("skills/")) {
          const rest = path.slice("skills/".length)
          const slash = rest.indexOf("/")
          if (slash > 0) markSkillBad(rest.slice(0, slash), skillBadReason("bad_path", rest.slice(slash + 1)))
        }
        continue
      }
      const buf = Buffer.from(b64, "base64")
      if (buf.length > MAX_FILE_BYTES || totalBytes + buf.length > MAX_TOTAL_CACHE_BYTES) {
        if (path.startsWith("skills/")) {
          const rest = path.slice("skills/".length)
          const slash = rest.indexOf("/")
          if (slash > 0) {
            markSkillBad(rest.slice(0, slash), skillBadReason(buf.length > MAX_FILE_BYTES ? "too_big" : "cache_full", rest.slice(slash + 1)))
          }
        }
        continue
      }
      totalBytes += buf.length
      files.set(path, {
        path,
        text: buf.toString("utf8"),
        data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
        exec: mode === "100755",
        size: Number(sizeStr) || buf.length,
        sha,
      })
    } else if (line.startsWith("@cut_tb\t")) {
      const [, commit = "", why = "", beforeB64 = "", afterB64 = ""] = line.split("\t")
      if (HEX_SHA.test(commit)) {
        takenBackCutList.push({
          commit,
          why,
          before: beforeB64 ? Buffer.from(beforeB64, "base64").toString("utf8") : "",
          after: afterB64 ? Buffer.from(afterB64, "base64").toString("utf8") : "",
        })
      }
    } else if (line.startsWith("@meta\t")) {
      const [, commit = "", atSec = "0", who = "", why = ""] = line.split("\t")
      const at = Number(atSec) * 1000
      curMeta = { at, who, why }
      if (HEX_SHA.test(commit) && /^take back\b/i.test(why.trim())) {
        takeBacks.push({ commit, why, who, at })
      }
    } else if (line.startsWith("@mpath\t") && curMeta) {
      const path = line.slice("@mpath\t".length)
      if (!metaMap.has(path)) metaMap.set(path, curMeta)
      if (path.startsWith("skills/")) {
        const rest = path.slice("skills/".length)
        const slash = rest.indexOf("/")
        if (slash > 0) {
          const sname = rest.slice(0, slash)
          if (!skillMeta.has(sname)) skillMeta.set(sname, curMeta)
        }
      }
    }
  }
  for (const [path, f] of files) {
    const m = metaMap.get(path)
    if (m) {
      f.at = m.at
      f.who = m.who
      f.why = m.why
    }
  }
  cache = {
    url,
    branch: r.branch,
    head: r.head,
    empty: r.empty,
    hadInstructions,
    hadCut,
    takenBackCut: takenBackCutList,
    syncedAt: Date.now(),
    offline: r.offline,
    files,
    takeBacks,
    skillBad,
    skillMeta,
  }
  lastOffline = r.offline
  syncWanted = false
  if (r.offline) {
    syncFails++
    nextSyncAt = Date.now() + backoffMs(syncFails)
  } else {
    syncFails = 0
    nextSyncAt = Date.now() + homeTiming.syncMs
    // Create the first instruction once if it has never existed in history.
    if (!hadInstructions && !files.has("god/INSTRUCTIONS.md") && !qById.get(url, FIRST_ID)) {
      const hasPendingInst = qLiveForUrl.all(url).some(row => {
        try { return (JSON.parse(row.ops) as ChangeOp[]).some(o => o.path === "god/INSTRUCTIONS.md") } catch { return false }
      })
      if (!hasPendingInst) {
        queueSave(
          [{ op: "write", path: "god/INSTRUCTIONS.md", text: FIRST_INSTRUCTIONS, base: r.head || "" }],
          "Create first instructions: be visual",
          "Ichor",
          FIRST_ID,
        )
      }
    }
  }
  notifyHome()
  return cache
}

const INSPECT_SCRIPT = `if [ -n "$OFFLINE" ]; then exit 0; fi
if [ "$EMPTY" = "0" ]; then
  found=$(git log --format='%H%x09%(trailers:key=Ichor-Save,valueonly=true,separator=%x09)' "origin/$BRANCH" 2>/dev/null | awk -F'\\t' -v id="$SAVE_ID" '{for(i=2;i<=NF;i++) if($i==id){print $1; exit}}')
  if [ -n "$found" ]; then
    printf '@already %s\\n' "$found"
    exit 0
  fi
fi
while IFS='|' read -r path base_sha; do
  [ -n "$path" ] || continue
  if [ "$EMPTY" = "0" ]; then
    entry=$(git ls-tree "origin/$BRANCH" -- "$path" 2>/dev/null | head -n 1 || true)
    if [ -n "$entry" ]; then
      meta="\${entry%%$'\\t'*}"
      set -- $meta
      mode="$1"; type="$2"; sha="$3"
      if [ "$mode" = "120000" ]; then
        printf '@symlink\\t%s\\n' "$path"
        continue
      fi
      if [ "$type" = "blob" ] && { [ "$mode" = "100644" ] || [ "$mode" = "100755" ]; }; then
        b64=$(git cat-file blob "$sha" | base64 | tr -d '\\r\\n')
        printf '@theirs\\t%s\\t%s\\n' "$path" "$b64"
      else
        printf '@theirs_none\\t%s\\n' "$path"
      fi
    else
      printf '@theirs_none\\t%s\\n' "$path"
    fi
  else
    printf '@theirs_none\\t%s\\n' "$path"
  fi
  if [ -n "$base_sha" ]; then
    bentry=$(git ls-tree "$base_sha" -- "$path" 2>/dev/null | head -n 1 || true)
    if [ -n "$bentry" ]; then
      bmeta="\${bentry%%$'\\t'*}"
      set -- $bmeta
      bmode="$1"; btype="$2"; bsha="$3"
      if [ "$btype" = "blob" ] && { [ "$bmode" = "100644" ] || [ "$bmode" = "100755" ]; }; then
        bb64=$(git cat-file blob "$bsha" | base64 | tr -d '\\r\\n')
        printf '@base\\t%s\\t%s\\n' "$path" "$bb64"
      else
        printf '@base_none\\t%s\\n' "$path"
      fi
    else
      printf '@base_none\\t%s\\n' "$path"
    fi
  fi
done
`

const MERGE_SCRIPT = `tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
IFS= read -r ours_b64
IFS= read -r base_b64
IFS= read -r theirs_b64
printf '%s' "$ours_b64" | base64 -d > "$tmp/ours"
printf '%s' "$base_b64" | base64 -d > "$tmp/base"
printf '%s' "$theirs_b64" | base64 -d > "$tmp/theirs"
merged=$(git merge-file -p --union "$tmp/ours" "$tmp/base" "$tmp/theirs" | base64 | tr -d '\\r\\n')
printf '@merged %s\\n' "$merged"
`

/** Runs `git merge-file -p --union` on the own server so concurrent edits keep both texts. */
async function unionMerge(url: string, ours: string, base: string, theirs: string): Promise<string> {
  const nl = (s: string) => s.length > 0 && !s.endsWith("\n") ? `${s}\n` : s
  const payload = [
    Buffer.from(nl(ours), "utf8").toString("base64"),
    Buffer.from(nl(base), "utf8").toString("base64"),
    Buffer.from(nl(theirs), "utf8").toString("base64"),
  ].join("\n") + "\n"
  const r = await homeGit(url, MERGE_SCRIPT, {}, { fetch: false, input: payload, ms: 60_000 })
  if (!r.ready || !r.ok) throw new Error(`Could not merge concurrent edits: ${r.err || r.offline || "unknown error"}`)
  const m = /^@merged (.*)$/m.exec(r.out)
  if (!m) throw new Error("Merge produced no output.")
  return Buffer.from(m[1]!.trim(), "base64").toString("utf8")
}

const COMMIT_PUSH_SCRIPT = `if [ -n "$OFFLINE" ]; then exit 0; fi
if [ "$EMPTY" = "0" ]; then
  found=$(git log --format='%H%x09%(trailers:key=Ichor-Save,valueonly=true,separator=%x09)' "origin/$BRANCH" 2>/dev/null | awk -F'\\t' -v id="$SAVE_ID" '{for(i=2;i<=NF;i++) if($i==id){print $1; exit}}')
  if [ -n "$found" ]; then
    printf '@already %s\\n' "$found"
    exit 0
  fi
fi
cur_head="\${REMOTE_HEAD:-EMPTY}"
if [ "$cur_head" != "$EXPECT_HEAD" ]; then
  echo "@retry"
  exit 0
fi
if [ "$EMPTY" = "1" ]; then
  git checkout -q --orphan "$BRANCH"
  git rm -rfq --ignore-unmatch . 2>/dev/null || true
else
  git checkout -q -B "$BRANCH" "origin/$BRANCH"
fi
check_no_symlink() {
  local p="$1" acc=""
  local oldifs="$IFS"; IFS="/"
  for seg in $p; do
    acc="\${acc:+$acc/}$seg"
    if [ -L "$acc" ]; then
      printf '@symlink %s\\n' "$p"
      exit 0
    fi
  done
  IFS="$oldifs"
}
while IFS='|' read -r act path b64; do
  [ -n "$act" ] || continue
  check_no_symlink "$path"
  if [ "$act" = "W" ]; then
    mkdir -p "$(dirname "$path")"
    printf '%s' "$b64" | base64 -d > "$path"
    git add -- "$path"
  elif [ "$act" = "D" ]; then
    git rm -qf --ignore-unmatch -- "$path" >/dev/null 2>&1 || true
    rm -f -- "$path"
  fi
done
if git diff --cached --quiet; then
  printf '@noop %s\\n' "$REMOTE_HEAD"
  exit 0
fi
msg=$(printf '%s\\n\\nIchor-Save: %s\\n' "$WHY" "$SAVE_ID")
git commit -q -m "$msg"
new_sha=$(git rev-parse HEAD)
if push_out=$(git push -q origin "HEAD:refs/heads/$BRANCH" 2>&1); then
  printf '@pushed %s\\n' "$new_sha"
else
  perr=$(printf '%s' "$push_out" | tr '\\r\\n' '  ' | head -c 400)
  if git fetch -q origin 2>/dev/null; then
    after_head=$(git rev-parse -q --verify "refs/remotes/origin/$BRANCH" 2>/dev/null || echo "EMPTY")
    if [ "$after_head" != "$EXPECT_HEAD" ]; then
      echo "@retry"
      exit 0
    fi
  fi
  printf '@pusherr %s\\n' "\${perr:-Push failed.}"
fi
`

class PermanentError extends Error {}

function notifySavedMessage(saveId: string, update: { pushed?: boolean; error?: string }, onlyPath?: string) {
  for (const m of all("message")) {
    if (!m.saved?.some(s => s.id === saveId && (!onlyPath || s.path === onlyPath))) continue
    let changed = false
    const saved = m.saved.map(s => {
      if (s.id !== saveId || (onlyPath && s.path !== onlyPath)) return s
      const nextPushed = update.pushed ? true : undefined
      const nextError = update.error || undefined
      if (s.pushed === nextPushed && s.error === nextError) return s
      changed = true
      return { path: s.path, id: s.id, ...(nextPushed && { pushed: true }), ...(nextError && { error: nextError }) }
    })
    if (changed) saveDoc("message", { ...m, saved })
  }
}

function notifyRowSavedMessages(rowId: string, ops: QueuedOp[], update: { pushed?: boolean; error?: string }) {
  notifySavedMessage(rowId, update)
  for (const op of ops) {
    for (const sid of op.supersedes ?? []) notifySavedMessage(sid, update, op.path)
  }
}

async function flushOne(
  url: string,
  row: PendingRow,
  strict = false,
): Promise<{ pushed: boolean; commit?: string; offline?: string; permanent?: string; conflict?: { error: string; latest: ReadResult } }> {
  let ops: QueuedOp[]
  try { ops = JSON.parse(row.ops) as QueuedOp[] } catch {
    qMarkDead.run("Corrupted pending save.", url, row.id)
    notifySavedMessage(row.id, { error: "Corrupted pending save." })
    notifyHome()
    return { pushed: false, permanent: "Corrupted pending save." }
  }
  if (hasSecretInSave(ops, row.why, row.who)) {
    qDelete.run(url, row.id)
    notifyRowSavedMessages(row.id, ops, { error: SECRET_REFUSAL })
    notifyHome()
    return { pushed: false, permanent: SECRET_REFUSAL }
  }
  const opErr = validateOps(ops)
  if (opErr) {
    qMarkDead.run(opErr, url, row.id)
    notifyRowSavedMessages(row.id, ops, { error: opErr })
    notifyHome()
    return { pushed: false, permanent: opErr }
  }

  flushingUrl = url
  flushingId = row.id
  try {
    for (let attempt = 0; attempt < MAX_SAVE_RETRIES; attempt++) {
      // 1. Fetch newest state, check Ichor-Save trailer, and read affected files + bases.
      const uniqueBases = new Map<string, string>()
      for (const op of ops) {
        if (!uniqueBases.has(op.path)) uniqueBases.set(op.path, op.base ?? "")
      }
      const inspectInput = [...uniqueBases.entries()].map(([p, b]) => `${p}|${b}`).join("\n") + "\n"
      const ins = await homeGit(url, INSPECT_SCRIPT, { SAVE_ID: row.id }, { fetch: true, input: inspectInput, ms: 120_000 })
      if (!ins.ready || ins.offline) {
        const reason = ins.offline ?? (ins.err || "Could not reach the folder.")
        const tries = row.tries + 1
        qBump.run(tries, Date.now() + backoffMs(tries), reason, url, row.id)
        lastOffline = reason
        if (cache && cache.url === url) cache = { ...cache, offline: reason }
        notifyHome()
        return { pushed: false, offline: reason }
      }
      const already = /^@already ([0-9a-f]{40,64})$/m.exec(ins.out)?.[1]
      if (already) {
        qDelete.run(url, row.id)
        notifyRowSavedMessages(row.id, ops, { pushed: true })
        await syncNow(url)
        return { pushed: true, commit: already }
      }

      const theirsMap = new Map<string, string | null>()
      const baseMap = new Map<string, string | null>()
      const symlinks = new Set<string>()
      for (const line of ins.out.split("\n")) {
        if (line.startsWith("@symlink\t")) symlinks.add(line.slice("@symlink\t".length))
        else if (line.startsWith("@theirs\t")) {
          const [, p = "", b64 = ""] = line.split("\t")
          theirsMap.set(p, Buffer.from(b64, "base64").toString("utf8"))
        } else if (line.startsWith("@theirs_none\t")) {
          theirsMap.set(line.slice("@theirs_none\t".length), null)
        } else if (line.startsWith("@base\t")) {
          const [, p = "", b64 = ""] = line.split("\t")
          baseMap.set(p, Buffer.from(b64, "base64").toString("utf8"))
        } else if (line.startsWith("@base_none\t")) {
          baseMap.set(line.slice("@base_none\t".length), null)
        }
      }

      // In interactive strict mode (UI editor), report a conflict instead of silently merging when someone else changed the file.
      if (strict) {
        for (const op of ops) {
          const hasCommitBase = op.base !== undefined
          if (!hasCommitBase && op.baseText === undefined) continue
          const cur = theirsMap.get(op.path) ?? null
          const commitBaseText = hasCommitBase ? (op.base === "" ? null : (baseMap.get(op.path) ?? null)) : undefined
          const matchesPending = op.baseText !== undefined && cur === op.baseText
          const changed = hasCommitBase
            ? (op.base !== ins.head && cur !== commitBaseText && !matchesPending)
            : !matchesPending
          if (changed) {
            qDelete.run(url, row.id)
            await syncNow(url)
            return {
              pushed: false,
              conflict: {
                error: "Somebody else changed this file while you were editing it.",
                latest: { path: op.path, text: cur ?? "", version: ins.head || undefined },
              },
            }
          }
        }
      }

      // 2. Apply operations and 3-way merge where needed.
      const working = new Map<string, string | null>(theirsMap)
      const touched = new Set<string>()
      try {
        for (const op of ops) {
          if (symlinks.has(op.path)) throw new PermanentError(`Refused: ${op.path} is a symlink.`)
          const cur = working.get(op.path) ?? null
          const hasCommitBase = op.base !== undefined
          const hasAnyBase = hasCommitBase || op.baseText !== undefined
          const commitBaseText = hasCommitBase ? (op.base === "" ? null : (baseMap.get(op.path) ?? null)) : undefined
          const mergeBase = hasCommitBase ? commitBaseText : op.baseText
          const matchesPending = op.baseText !== undefined && cur === op.baseText
          const unchanged = (hasCommitBase && ((op.base !== "" && op.base === ins.head) || cur === commitBaseText)) || matchesPending
          touched.add(op.path)

          if (op.op === "append") {
            const start = cur ?? mergeBase ?? ""
            const sep = start.length > 0 && !start.endsWith("\n") && !op.text.startsWith("\n") ? "\n" : ""
            working.set(op.path, start + sep + op.text)
          } else if (op.op === "replace") {
            if (cur !== null && cur.includes(op.old)) {
              const idx = cur.indexOf(op.old)
              working.set(op.path, cur.slice(0, idx) + op.text + cur.slice(idx + op.old.length))
            } else if (cur === null && mergeBase && mergeBase.includes(op.old)) {
              // Change against a removal keeps the changed text.
              const idx = mergeBase.indexOf(op.old)
              working.set(op.path, mergeBase.slice(0, idx) + op.text + mergeBase.slice(idx + op.old.length))
            } else {
              throw new PermanentError(`Could not find the passage to replace in ${op.path}.`)
            }
          } else if (op.op === "remove") {
            // A change against a removal keeps the changed text.
            if (hasAnyBase && cur !== null && !unchanged) {
              working.set(op.path, cur)
            } else {
              working.set(op.path, null)
            }
          } else if (op.op === "write") {
            if (cur === null) {
              // Brand new file or change against a removal: keep our text.
              working.set(op.path, op.text)
            } else if (!hasAnyBase || unchanged) {
              working.set(op.path, op.text)
            } else if (SKILL_MD_PATH.test(op.path)) {
              const oursParsed = parseSkill(op.path, op.text)
              if (!oursParsed.ok) throw new PermanentError(oursParsed.error)
              const theirsParsed = parseSkill(op.path, cur)
              const baseParsed = mergeBase ? parseSkill(op.path, mergeBase) : undefined
              if (theirsParsed.ok) {
                const mergedFront = mergeSkillFrontMatter(op.path, oursParsed, baseParsed, theirsParsed)
                const mergedBody = await unionMerge(url, oursParsed.body, baseParsed?.ok ? baseParsed.body : "", theirsParsed.body)
                working.set(op.path, mergedFront + mergedBody)
              } else {
                working.set(op.path, op.text)
              }
            } else {
              const merged = await unionMerge(url, op.text, mergeBase ?? "", cur)
              working.set(op.path, merged)
            }
          }
        }

        // Validate all resulting files before committing.
        for (const path of touched) {
          const val = working.get(path)
          if (val === null || val === undefined) continue
          if (Buffer.byteLength(val, "utf8") > MAX_FILE_BYTES) throw new PermanentError(`${path} exceeds the 100 KB limit after merging.`)
          if (looksSecret(val)) throw new PermanentError(SECRET_REFUSAL)
          if (SKILL_MD_PATH.test(path)) {
            const parsed = parseSkill(path, val)
            if (!parsed.ok) throw new PermanentError(parsed.error)
          }
        }
      } catch (e) {
        if (e instanceof PermanentError) {
          if (e.message === SECRET_REFUSAL) qDelete.run(url, row.id)
          else qMarkDead.run(e.message, url, row.id)
          notifyRowSavedMessages(row.id, ops, { error: e.message })
          notifyHome()
          return { pushed: false, permanent: e.message }
        }
        const reason = e instanceof Error ? e.message : String(e)
        const tries = row.tries + 1
        qBump.run(tries, Date.now() + backoffMs(tries), reason, url, row.id)
        notifyHome()
        return { pushed: false, offline: reason }
      }

      // 3. Commit and push atomically without force.
      const manifest: string[] = []
      for (const path of touched) {
        const val = working.get(path)
        if (val === null || val === undefined) manifest.push(`D|${path}|`)
        else manifest.push(`W|${path}|${Buffer.from(val, "utf8").toString("base64")}`)
      }
      const expectHead = ins.empty ? "EMPTY" : ins.head
      const res = await homeGit(
        url,
        COMMIT_PUSH_SCRIPT,
        {
          SAVE_ID: row.id,
          EXPECT_HEAD: expectHead,
          WHY: sanitizeWhy(row.why),
          GIT_AUTHOR_NAME: sanitizeWho(row.who),
          GIT_AUTHOR_EMAIL: "ichor@localhost",
          GIT_COMMITTER_NAME: "Ichor",
          GIT_COMMITTER_EMAIL: "ichor@localhost",
        },
        { fetch: true, input: manifest.join("\n") + "\n", ms: 120_000 },
      )

      if (!res.ready || res.offline) {
        const reason = res.offline ?? (res.err || "Could not reach the folder.")
        const tries = row.tries + 1
        qBump.run(tries, Date.now() + backoffMs(tries), reason, url, row.id)
        lastOffline = reason
        if (cache && cache.url === url) cache = { ...cache, offline: reason }
        notifyHome()
        return { pushed: false, offline: reason }
      }
      const sym = /^@symlink (.+)$/m.exec(res.out)?.[1]
      if (sym) {
        const err = `Refused: ${sym} is a symlink.`
        qMarkDead.run(err, url, row.id)
        notifyRowSavedMessages(row.id, ops, { error: err })
        notifyHome()
        return { pushed: false, permanent: err }
      }
      const pushed = /^@(?:pushed|already|noop) ([0-9a-f]{40,64})?$/m.exec(res.out)
      if (pushed) {
        qDelete.run(url, row.id)
        notifyRowSavedMessages(row.id, ops, { pushed: true })
        await syncNow(url)
        return { pushed: true, commit: pushed[1] || cache?.head || "" }
      }
      if (/^@retry$/m.test(res.out)) continue
      const perr = /^@pusherr (.*)$/m.exec(res.out)?.[1]?.trim() || res.err || "Push failed."
      const tries = row.tries + 1
      qBump.run(tries, Date.now() + backoffMs(tries), perr, url, row.id)
      lastOffline = perr
      if (cache && cache.url === url) cache = { ...cache, offline: perr }
      return { pushed: false, offline: perr }
    }

    const reason = "Could not push after several tries because the remote kept changing."
    const tries = row.tries + 1
    qBump.run(tries, Date.now() + backoffMs(tries), reason, url, row.id)
    return { pushed: false, offline: reason }
  } finally {
    flushingUrl = undefined
    flushingId = undefined
  }
}

/** Runs one serialized step so ticks, direct saves, and takeBacks never race on pending rows. */
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = stepChain.catch(() => {}).then(fn)
  stepChain = next.catch(() => {})
  return next
}

async function drainReady(url: string, force = false) {
  for (;;) {
    const row = force ? qLiveForUrl.all(url)[0] : qReadyForUrl.get(url, Date.now())
    if (!row) return
    const res = await flushOne(url, row)
    // On permanent failure, continue immediately so one bad save never blocks later saves.
    if (res.permanent) continue
    // On offline/transient failure, stop draining and wait for backoff.
    if (!res.pushed) return
  }
}

// --- Public API ---

/** Validates a save synchronously without writing to home.db. Catches bad paths, secrets, and invalid SKILL.md early. */
export function checkSave(
  ops: ChangeOp[],
  why: string,
  who: string,
): { ok: true } | { ok: false; error: string; secret?: boolean } {
  const url = resetIfUrlChanged()
  if (!url) return { ok: false, error: "The God's folder is turned off." }
  if (hasSecretInSave(ops, why, who)) return { ok: false, secret: true, error: SECRET_REFUSAL }
  const opErr = validateOps(ops)
  if (opErr) return { ok: false, error: opErr }
  if (cache && cache.url === url && !cache.offline) {
    const curFiles = overlaidFiles(url)
    for (const op of ops) {
      if (op.op === "append" && SKILL_MD_PATH.test(op.path) && !curFiles.has(op.path)) {
        const parsed = parseSkill(op.path, op.text)
        if (!parsed.ok) return { ok: false, error: parsed.error }
      } else if (op.op === "replace") {
        const existing = curFiles.get(op.path)?.text
        if (existing === undefined || !existing.includes(op.old)) {
          return { ok: false, error: `Could not find the passage to replace in ${op.path}.` }
        }
      }
    }
  }
  return { ok: true }
}

const runQueueTx = db.transaction((id: string, url: string, ops: ChangeOp[], why: string, who: string): { ok: true; id: string; inserted: boolean } | { ok: false; error: string } => {
  const existing = qById.get(url, id)
  if (existing) {
    if (existing.dead) return { ok: false, error: existing.error ?? "This save previously failed." }
    return { ok: true, id, inserted: false }
  }

  const overlay = overlaidFiles(url)
  const liveRows = qLiveForUrl.all(url)
  const seenHead = cache && cache.url === url ? (cache.empty ? "" : cache.head) : undefined
  const parsedRows = liveRows.map(row => {
    let rowOps: QueuedOp[] = []
    try { rowOps = JSON.parse(row.ops) as QueuedOp[] } catch {}
    return { row, ops: rowOps, dirty: false }
  })

  const prepared: QueuedOp[] = ops.map(op => {
    if ((op.op === "write" || op.op === "remove") && op.base === undefined) {
      const ov = overlay.get(op.path)
      if (ov?.pending) {
        const matching = parsedRows.filter(r => r.ops.some(ro => ro.path === op.path))
        const anyFlushing = matching.some(r => flushingUrl === url && flushingId === r.row.id)
        if (matching.length && !anyFlushing) {
          // A save made on top of pending saves replaces them and inherits their original base commit.
          let inheritedBase: string | undefined
          let inheritedBaseText: string | undefined
          const supersedes: string[] = []
          for (const r of matching) {
            for (const po of r.ops) {
              if (po.path !== op.path) continue
              if (inheritedBase === undefined && inheritedBaseText === undefined) {
                if (po.base !== undefined) inheritedBase = po.base
                else if (po.baseText !== undefined) inheritedBaseText = po.baseText
              }
              if (po.supersedes) supersedes.push(...po.supersedes)
            }
            supersedes.push(r.row.id)
            r.ops = r.ops.filter(ro => ro.path !== op.path)
            r.dirty = true
          }
          if (inheritedBase === undefined && inheritedBaseText === undefined && seenHead !== undefined) {
            inheritedBase = seenHead
          }
          const uniqSupersedes = [...new Set(supersedes)]
          return {
            ...op,
            ...(inheritedBase !== undefined ? { base: inheritedBase } : {}),
            baseText: ov.text,
            ...(uniqSupersedes.length ? { supersedes: uniqSupersedes } : {}),
          }
        }
        return { ...op, baseText: ov.text }
      }
      if (seenHead !== undefined) return { ...op, base: seenHead }
    }
    return op
  })

  for (const r of parsedRows) {
    if (!r.dirty) continue
    if (r.ops.length === 0) qDelete.run(url, r.row.id)
    else qUpdateOps.run(JSON.stringify(r.ops), url, r.row.id)
  }

  qInsert.run(id, url, JSON.stringify(prepared), sanitizeWhy(why), sanitizeWho(who), Date.now())
  return { ok: true, id, inserted: true }
})

/** Queues a save synchronously in home.db without waiting for Git. Never stores secrets. */
export function queueSave(
  ops: ChangeOp[],
  why: string,
  who: string,
  id = newId(),
): { ok: true; id: string } | { ok: false; error: string; secret?: boolean } {
  if (!id || typeof id !== "string" || id.length > 120 || /[\x00-\x1f\x7f\s]/.test(id)) return { ok: false, error: "Invalid save id." }
  const checked = checkSave(ops, why, who)
  if (!checked.ok) return checked
  const url = resetIfUrlChanged()

  const res = runQueueTx(id, url, ops, why, who)
  if (!res.ok) return res
  if (res.inserted) notifyHome()
  return { ok: true, id: res.id }
}

/**
 * Validates, queues safely in home.db, and immediately attempts to commit and push.
 * When offline, stays queued in home.db and is immediately readable via the cache overlay.
 * Refuses anything matching looksSecret without storing or logging it.
 */
export async function save(
  ops: ChangeOp[],
  why: string,
  who: string,
  id = newId(),
  opts?: { strict?: boolean },
): Promise<SaveResult> {
  const queued = queueSave(ops, why, who, id)
  if (!queued.ok) return queued
  const url = address()
  if (!url) return { ok: false, error: "The God's folder is turned off." }

  return serialized(async (): Promise<SaveResult> => {
    // Ensure older ready saves flush before this one so FIFO order is kept.
    for (;;) {
      const row = qReadyForUrl.get(url, Date.now())
      if (!row) break
      const isMine = row.id === queued.id
      const res = await flushOne(url, row, isMine && !!opts?.strict)
      if (isMine) {
        if (res.conflict) return { ok: false, conflict: true, error: res.conflict.error, latest: res.conflict.latest }
        if (res.permanent) return { ok: false, error: res.permanent, ...(res.permanent === SECRET_REFUSAL && { secret: true }) }
        if (res.pushed) return { ok: true, id: queued.id, pushed: true, commit: res.commit }
        return { ok: true, id: queued.id, pushed: false, queued: true, offline: res.offline }
      }
      if (res.permanent) continue
      if (!res.pushed) return { ok: true, id: queued.id, pushed: false, queued: true, offline: res.offline }
    }
    const still = qById.get(url, queued.id)
    if (!still) return { ok: true, id: queued.id, pushed: true, commit: cache?.head }
    if (still.dead) return { ok: false, error: still.error ?? "This save could not be applied." }
    return { ok: true, id: queued.id, pushed: false, queued: true, offline: still.error ?? lastOffline }
  })
}

async function ensureLoaded(url: string) {
  if (!cache || cache.url !== url) {
    await serialized(async () => {
      if (!cache || cache.url !== url) await syncNow(url)
    })
  }
}

/** Lists all readable files in the folder (including extra files under skills/<name>/), with pending saves overlaid. */
export async function list(): Promise<HomeFile[]> {
  const url = resetIfUrlChanged()
  if (!url) return []
  await ensureLoaded(url)
  const files = overlaidFiles(url)
  return [...files.entries()]
    .map(([path, f]): HomeFile => {
      const kind = fileKind(path)
      const skill = kind === "skill" ? parseSkill(path, f.text) : undefined
      return {
        path,
        size: Buffer.byteLength(f.text, "utf8"),
        kind,
        ...(f.pending && { pending: true }),
        ...(f.at !== undefined && { at: f.at }),
        ...(f.who && { who: f.who }),
        ...(f.why && { why: f.why }),
        ...(skill?.ok && { name: skill.name, description: skill.description }),
      }
    })
    .sort((a, b) => a.path.localeCompare(b.path))
    .slice(0, MAX_LIST_FILES)
}

const READ_VERSION_SCRIPT = `if [ "$EMPTY" = "1" ]; then exit 0; fi
if ! git rev-parse -q --verify "$VER^{commit}" >/dev/null 2>&1; then exit 0; fi
entry=$(git ls-tree "$VER" -- "$FPATH" 2>/dev/null | head -n 1 || true)
if [ -n "$entry" ]; then
  meta="\${entry%%$'\\t'*}"
  set -- $meta
  mode="$1"; type="$2"; sha="$3"
  [ "$type" = "blob" ] || exit 0
  [ "$mode" = "100644" ] || [ "$mode" = "100755" ] || exit 0
  size=$(git cat-file -s "$sha" 2>/dev/null || echo 999999999)
  [ "$size" -le ${MAX_FILE_BYTES} ] || { echo "@toobig"; exit 0; }
  b64=$(git cat-file blob "$sha" | base64 | tr -d '\\r\\n')
  printf '@file %s\\n' "$b64"
else
  [ "$WITH_PREV" = "1" ] || exit 0
  echo "@removed"
fi
if [ "$WITH_PREV" = "1" ]; then
  pentry=$(git ls-tree "$VER^" -- "$FPATH" 2>/dev/null | head -n 1 || true)
  if [ -n "$pentry" ]; then
    pmeta="\${pentry%%$'\\t'*}"
    set -- $pmeta
    pmode="$1"; ptype="$2"; psha="$3"
    if [ "$ptype" = "blob" ] && { [ "$pmode" = "100644" ] || [ "$pmode" = "100755" ]; }; then
      psize=$(git cat-file -s "$psha" 2>/dev/null || echo 999999999)
      if [ "$psize" -le ${MAX_FILE_BYTES} ]; then
        pb64=$(git cat-file blob "$psha" | base64 | tr -d '\\r\\n')
        printf '@prev %s\\n' "$pb64"
      fi
    fi
  else
    printf '@prev \\n'
  fi
fi
`

/** Synchronous read of one file from the cache with pending saves overlaid (undefined when off or not loaded). */
export function readCached(path: string): string | undefined {
  const url = resetIfUrlChanged()
  if (!url || !validReadPath(path)) return undefined
  if (!cache || cache.url !== url) return undefined
  return overlaidFiles(url).get(path)?.text
}

/** Synchronous list of taken-back commits on skills/cut-a-wish/SKILL.md from the loaded cache. */
export function takenBackCut(): TakenBackCut[] {
  const url = resetIfUrlChanged()
  if (!url || !cache || cache.url !== url) return []
  return cache.takenBackCut
}

/** Reads a file from the folder. Without `version`, returns the cached state with pending saves overlaid (works offline). */
export async function read(path: string, version?: string, opts?: { withPrev?: boolean }): Promise<ReadResult | undefined> {
  const url = resetIfUrlChanged()
  if (!url || !validReadPath(path)) return undefined
  if (version !== undefined) {
    if (!HEX_SHA.test(version)) return undefined
    const r = await homeGit(url, READ_VERSION_SCRIPT, { VER: version, FPATH: path, WITH_PREV: opts?.withPrev ? "1" : "0" }, { fetch: false, ms: 60_000 })
    if (!r.ready) return undefined
    if (/^@toobig$/m.test(r.out)) return undefined
    const removed = /^@removed$/m.test(r.out)
    const m = /^@file (.*)$/m.exec(r.out)
    if (!m && !removed) return undefined
    const text = m ? Buffer.from(m[1]!.trim(), "base64").toString("utf8") : ""
    const pm = /^@prev (.*)$/m.exec(r.out)
    const prevText = pm ? Buffer.from(pm[1]!.trim(), "base64").toString("utf8") : undefined
    return {
      path,
      text,
      version,
      ...(prevText !== undefined && { prevText }),
      ...(removed && { removed: true }),
      ...(r.offline && { offline: r.offline }),
    }
  }
  await ensureLoaded(url)
  const f = overlaidFiles(url).get(path)
  if (!f) return undefined
  const off = cache?.url === url ? cache.offline : lastOffline
  return { path, text: f.text, version: f.pending ? "pending" : f.version, ...(off && { offline: off }) }
}

const HISTORY_SCRIPT = `if [ "$EMPTY" = "1" ]; then exit 0; fi
if [ -n "$FPATH" ]; then
  git log -n ${MAX_HISTORY} --format='%H%x09%at%x09%an%x09%s%x09%(trailers:key=Ichor-Save,valueonly=true,separator=%x20)' "origin/$BRANCH" -- "$FPATH" 2>/dev/null | sed 's/^/@log\\t/'
else
  git log -n ${MAX_HISTORY} --format='%H%x09%at%x09%an%x09%s%x09%(trailers:key=Ichor-Save,valueonly=true,separator=%x20)' "origin/$BRANCH" 2>/dev/null | sed 's/^/@log\\t/'
fi
`

/** Returns recent commit history for one path or for the whole folder (works offline from the last fetched state). */
export async function history(path?: string): Promise<CommitEntry[]> {
  const url = resetIfUrlChanged()
  if (!url) return []
  if (path !== undefined && !validReadPath(path)) return []
  const r = await homeGit(url, HISTORY_SCRIPT, { FPATH: path ?? "" }, { fetch: true, ms: 60_000 })
  if (!r.ready || r.empty) return []
  if (cache && cache.url === url) cache = { ...cache, offline: r.offline }
  const out: CommitEntry[] = []
  for (const line of r.out.split("\n")) {
    if (!line.startsWith("@log\t")) continue
    const [, commit = "", atSec = "0", who = "", why = "", saveId = ""] = line.split("\t")
    if (!HEX_SHA.test(commit)) continue
    out.push({ commit, ...(saveId.trim() && { saveId: saveId.trim() }), why, who, at: Number(atSec) * 1000 })
  }
  return out
}

const TAKEBACK_SCRIPT = `if [ -n "$OFFLINE" ]; then exit 0; fi
if [ "$EMPTY" = "1" ]; then
  echo "@empty_repo"
  exit 0
fi
full=$(git rev-parse -q --verify "$VER^{commit}" 2>/dev/null || true)
if [ -z "$full" ] || ! git merge-base --is-ancestor "$full" "origin/$BRANCH" 2>/dev/null; then
  echo "@notfound"
  exit 0
fi
git checkout -q -B "$BRANCH" "origin/$BRANCH"
if ! git revert --no-commit "$full" >/dev/null 2>&1; then
  git revert --abort 2>/dev/null || true
  git reset -q --hard "origin/$BRANCH" 2>/dev/null || true
  git clean -fdq 2>/dev/null || true
  echo "@conflict"
  exit 0
fi
if git diff --cached --quiet; then
  git reset -q --hard "origin/$BRANCH" 2>/dev/null || true
  echo "@noop"
  exit 0
fi
subj=$(git log -1 --format='%s' "$full" 2>/dev/null | head -c 120)
short_sha=$(git rev-parse --short "$full")
msg=$(printf 'Take back %s: %s\\n\\nIchor-Save: %s\\n' "$short_sha" "$subj" "$SAVE_ID")
git commit -q -m "$msg"
new_sha=$(git rev-parse HEAD)
if push_out=$(git push -q origin "HEAD:refs/heads/$BRANCH" 2>&1); then
  printf '@pushed %s\\n' "$new_sha"
else
  perr=$(printf '%s' "$push_out" | tr '\\r\\n' '  ' | head -c 400)
  if git fetch -q origin 2>/dev/null; then
    after_head=$(git rev-parse -q --verify "refs/remotes/origin/$BRANCH" 2>/dev/null || true)
    if [ "$after_head" != "$REMOTE_HEAD" ]; then
      echo "@retry"
      exit 0
    fi
  fi
  printf '@pusherr %s\\n' "\${perr:-Push failed.}"
fi
`

/**
 * Makes a new commit that undoes exactly one earlier save.
 * When later changes are in the way, changes nothing and returns a plain-English explanation.
 */
export async function takeBack(version: string, who = "the owner"): Promise<{ ok: true; commit: string } | { ok: false; error: string }> {
  const url = resetIfUrlChanged()
  if (!url) return { ok: false, error: "The God's folder is turned off." }
  if (typeof version !== "string" || !HEX_SHA.test(version)) return { ok: false, error: "Give a valid version to take back." }

  return serialized(async () => {
    await drainReady(url)
    if (qLiveForUrl.all(url).length > 0) {
      return { ok: false, error: "Cannot take back a change while there are unsent saves or the folder is offline." }
    }
    const saveId = `takeback-${newId()}`
    for (let attempt = 0; attempt < MAX_TAKEBACK_RETRIES; attempt++) {
      const r = await homeGit(
        url,
        TAKEBACK_SCRIPT,
        {
          VER: version,
          SAVE_ID: saveId,
          GIT_AUTHOR_NAME: sanitizeWho(who),
          GIT_AUTHOR_EMAIL: "ichor@localhost",
          GIT_COMMITTER_NAME: "Ichor",
          GIT_COMMITTER_EMAIL: "ichor@localhost",
        },
        { fetch: true, ms: 120_000 },
      )
      if (!r.ready || r.offline) {
        return { ok: false, error: `Cannot take back while offline: ${r.offline ?? (r.err || "GitHub did not answer.")}` }
      }
      if (/^@empty_repo$/m.test(r.out)) return { ok: false, error: "Nothing to take back yet." }
      if (/^@notfound$/m.test(r.out)) return { ok: false, error: "That version was not found in the folder's history." }
      if (/^@conflict$/m.test(r.out)) {
        return { ok: false, error: "Later changes are in the way, so this save could not be taken back. Nothing was changed." }
      }
      if (/^@noop$/m.test(r.out)) return { ok: false, error: "Nothing changed: this save was already undone." }
      const pushed = /^@pushed ([0-9a-f]{40,64})$/m.exec(r.out)?.[1]
      if (pushed) {
        await syncNow(url)
        return { ok: true, commit: pushed }
      }
      if (/^@retry$/m.test(r.out)) continue
      const perr = /^@pusherr (.*)$/m.exec(resOut(r))?.[1]?.trim() || r.err || "Could not send the take-back right now."
      return { ok: false, error: perr }
    }
    return { ok: false, error: "Could not take back right now because the folder kept changing. Try again." }
  })
}
const resOut = (r: { out: string }) => r.out

/** Returns the general and workspace-specific instruction texts (from cache + pending overlay). */
export async function instructionsFor(project: Project): Promise<{ general?: string; workspace?: string; offline?: string }> {
  const url = resetIfUrlChanged()
  if (!url) return {}
  await ensureLoaded(url)
  const files = overlaidFiles(url)
  const ws = workspaceFolder(project)
  const general = files.get("god/INSTRUCTIONS.md")?.text
  const workspace = files.get(`god/${ws}/INSTRUCTIONS.md`)?.text
  const off = cache?.url === url ? cache.offline : lastOffline
  return { ...(general !== undefined && { general }), ...(workspace !== undefined && { workspace }), ...(off && { offline: off }) }
}

export type PeekInstructions = {
  state: "off" | "pending" | "offline" | "unloaded" | "ready"
  folder?: string
  general?: string
  workspace?: string
  version?: string
}

/** Synchronous peek at cached instruction files for care/tighten without starting network Git work. */
export function peekInstructions(project: Project): PeekInstructions {
  const url = resetIfUrlChanged()
  if (!url) return { state: "off" }
  if (qLiveForUrl.all(url).length > 0) return { state: "pending" }
  const off = cache?.url === url ? cache.offline : lastOffline
  if (off) return { state: "offline" }
  if (!cache || cache.url !== url) return { state: "unloaded" }
  const ws = workspaceFolder(project)
  const general = cache.files.get("god/INSTRUCTIONS.md")?.text
  const workspace = cache.files.get(`god/${ws}/INSTRUCTIONS.md`)?.text
  return {
    state: "ready",
    folder: ws,
    ...(general !== undefined && { general }),
    ...(workspace !== undefined && { workspace }),
    version: cache.empty ? "" : cache.head,
  }
}

export type FolderSnapshot = {
  on: boolean
  folder?: string
  general?: string
  workspace?: string
  skills: SkillSummary[]
  offline?: string
}

const FOLDER_PREFIX = /^(?:god(?:\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)?|plans(?:\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)?|skills(?:\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)?)$/

async function waitInitialLoad(url: string, waitMs: number) {
  if (cache && cache.url === url) return
  const loading = ensureLoaded(url).catch(() => {})
  if (waitMs > 0) await Promise.race([loading, Bun.sleep(waitMs)])
}

/**
 * Non-blocking snapshot of the folder for a God turn: uses cached + pending files immediately,
 * and waits at most `waitMs` right after a start so an offline/slow folder never holds up a turn.
 */
export async function snapshotFor(project: Project, waitMs = homeTiming.turnWaitMs): Promise<FolderSnapshot> {
  const url = resetIfUrlChanged()
  if (!url) return { on: false, skills: [] }
  await waitInitialLoad(url, waitMs)
  const files = overlaidFiles(url)
  const ws = workspaceFolder(project)
  const general = files.get("god/INSTRUCTIONS.md")?.text
  const workspace = files.get(`god/${ws}/INSTRUCTIONS.md`)?.text
  const skillList: SkillSummary[] = []
  for (const [path, f] of files) {
    if (!SKILL_MD_PATH.test(path)) continue
    const parsed = parseSkill(path, f.text)
    if (parsed.ok) skillList.push({ name: parsed.name, path, description: parsed.description })
  }
  skillList.sort((a, b) => a.name.localeCompare(b.name))
  const off = cache?.url === url ? cache.offline : lastOffline
  return {
    on: true,
    folder: ws,
    ...(general !== undefined && { general }),
    ...(workspace !== undefined && { workspace }),
    skills: skillList,
    ...(off && { offline: off }),
  }
}

function waterFill(lengths: number[], budget: number): number[] {
  const alloc = new Array<number>(lengths.length).fill(0)
  let rem = Math.max(0, budget)
  const order = lengths.map((_, i) => i).sort((a, b) => lengths[a]! - lengths[b]!)
  for (let idx = 0; idx < order.length; idx++) {
    const i = order[idx]!
    const share = Math.floor(rem / (order.length - idx))
    const take = Math.min(lengths[i]!, share)
    alloc[i] = take
    rem -= take
  }
  return alloc
}

function cutText(text: string, max: number, notice = "\n…(truncated)"): string {
  if (text.length <= max) return text
  const budget = Math.max(0, max - notice.length)
  if (budget <= 0) return notice.trimStart().slice(0, max)
  const cut = text.slice(0, budget)
  const nl = cut.lastIndexOf("\n")
  return (nl > budget * 0.5 ? cut.slice(0, nl) : cut) + notice
}

/**
 * Reads one or more paths or folders (such as plans/<workspace>) for a God read follow-up turn,
 * strictly capped at `maxChars` (default 20,000) and never holding up a turn if the folder is away.
 */
/** Reads files for the God. With `only`, the folder of one workspace, nothing of another one is there: no file, no name in a list. */
export async function readForGod(targets: string[], maxChars = 20_000, waitMs = homeTiming.turnWaitMs, only?: string): Promise<string> {
  const url = resetIfUrlChanged()
  if (!url) return "The God's folder is turned off."
  await waitInitialLoad(url, waitMs)
  const every = overlaidFiles(url)
  const own = (path: string) => { const [top, ws, ...rest] = path.split("/"); return top !== "god" && top !== "plans" || !rest.length || ws === only }
  const files = only ? new Map([...every].filter(([path]) => own(path))) : every
  const allPaths = [...files.keys()].sort((a, b) => a.localeCompare(b))
  type Entry = { header: string; parts: string[] }
  const entries: Entry[] = []
  const seenTargets = new Set<string>()
  for (const raw of targets.slice(0, 12)) {
    const target = raw.trim().replace(/^\/+/, "").replace(/\/+$/, "")
    if (seenTargets.has(target)) continue
    seenTargets.add(target)
    if (target === "" || target === ".") {
      entries.push({ header: `=== folder (${allPaths.length} files) ===`, parts: [allPaths.length ? allPaths.map(p => `- ${p}`).join("\n") : "(empty)"] })
      continue
    }
    if (validReadPath(target)) {
      const f = files.get(target)
      entries.push({ header: `=== ${target} ===`, parts: [f ? f.text.trimEnd() : "(not found)"] })
      continue
    }
    if (FOLDER_PREFIX.test(target)) {
      const prefix = `${target}/`
      const matched = allPaths.filter(p => p.startsWith(prefix))
      if (!matched.length) {
        entries.push({ header: `=== ${target}/ ===`, parts: ["(no files)"] })
        continue
      }
      const listing = matched.map(p => `- ${p}`).join("\n")
      const ordered = target.startsWith("plans") ? [...matched].reverse() : matched
      const parts = [listing]
      for (const p of ordered) {
        const f = files.get(p)
        if (f) parts.push(`--- ${p} ---\n${f.text.trimEnd()}`)
      }
      entries.push({ header: `=== ${target}/ (${matched.length} file${matched.length === 1 ? "" : "s"}) ===`, parts })
      continue
    }
    entries.push({ header: `=== ${hide(target).slice(0, 120)} ===`, parts: ["(path not allowed)"] })
  }
  if (!entries.length) return "(nothing requested)"

  const rawRendered = entries.map(e => `${e.header}\n${e.parts.join("\n\n")}`)
  const fullJoined = rawRendered.join("\n\n")
  if (fullJoined.length <= maxChars) return fullJoined

  // Water-fill budget across requested targets so one huge file or folder never starves another target.
  const entryBudget = maxChars - 2 * (entries.length - 1)
  const entryAlloc = waterFill(rawRendered.map(s => s.length), entryBudget)
  const rendered = entries.map((e, i) => {
    const limit = entryAlloc[i]!
    if (rawRendered[i]!.length <= limit) return rawRendered[i]!
    const head = `${e.header}\n`
    const bodyLimit = Math.max(0, limit - head.length)
    if (e.parts.length === 1) return head + cutText(e.parts[0]!, bodyLimit)
    // Folder entry: keep listing first, then water-fill remaining space across the files in the folder.
    const listing = cutText(e.parts[0]!, bodyLimit)
    const rest = e.parts.slice(1)
    const restBudget = bodyLimit - listing.length - 2 * rest.length
    if (restBudget <= 0) return `${head}${listing}`
    const partAlloc = waterFill(rest.map(p => p.length), restBudget)
    const cutParts = rest.map((p, j) => cutText(p, partAlloc[j]!))
    return `${head}${listing}\n\n${cutParts.join("\n\n")}`
  })
  const out = rendered.join("\n\n")
  return out.length <= maxChars ? out : cutText(out, maxChars, "\n…(truncated at 20,000 characters)")
}

/** Lists all valid skills in the folder with their name, path, and description. */
export async function skills(): Promise<SkillSummary[]> {
  const url = resetIfUrlChanged()
  if (!url) return []
  await ensureLoaded(url)
  const out: SkillSummary[] = []
  for (const [path, f] of overlaidFiles(url)) {
    if (!SKILL_MD_PATH.test(path)) continue
    const parsed = parseSkill(path, f.text)
    if (parsed.ok) out.push({ name: parsed.name, path, description: parsed.description })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

/** Synchronous peek at cached "Take back" commits in the God's folder without starting Git I/O. */
export function peekTakeBacks(): CommitEntry[] {
  const url = resetIfUrlChanged()
  if (!url || !cache || cache.url !== url) return []
  return cache.takeBacks.slice()
}

/** Synchronous peek at cached + pending skills in the God's folder without starting Git I/O. */
export function peekSkills(): SkillSummary[] {
  const url = resetIfUrlChanged()
  if (!url) return []
  const out: SkillSummary[] = []
  for (const [path, f] of overlaidFiles(url)) {
    if (!SKILL_MD_PATH.test(path)) continue
    const parsed = parseSkill(path, f.text)
    if (parsed.ok) out.push({ name: parsed.name, path, description: parsed.description })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * Snapshot of all skills pushed to the remote repository at one commit, without pending saves.
 * Any skill with a skipped, linked, invalid, or unreadable file is marked `bad` with a plain reason and has no files.
 */
export function library(): LibrarySnapshot {
  const url = resetIfUrlChanged()
  if (!url) return { commit: "", skills: new Map() }
  if (!cache || cache.url !== url) {
    return { commit: "", ...(lastOffline && { offline: lastOffline }), skills: new Map() }
  }
  const byName = new Map<string, LibraryFile[]>()
  const metaByName = new Map<string, { at: number; who: string; why: string }>()
  const names = new Set<string>()

  for (const name of cache.skillBad.keys()) names.add(name)
  for (const [path, f] of cache.files) {
    if (!path.startsWith("skills/")) continue
    const rest = path.slice("skills/".length)
    const slash = rest.indexOf("/")
    if (slash <= 0) continue
    const name = rest.slice(0, slash)
    const rel = rest.slice(slash + 1)
    if (!SLUG.test(name) || !rel) continue
    names.add(name)
    let list = byName.get(name)
    if (!list) {
      list = []
      byName.set(name, list)
    }
    list.push({ path: rel, data: f.data, exec: f.exec })
    if (f.at !== undefined) {
      const cur = metaByName.get(name)
      if (!cur || f.at > cur.at) metaByName.set(name, { at: f.at, who: f.who ?? "", why: f.why ?? "" })
    }
  }

  const out = new Map<string, LibrarySkill>()
  for (const name of [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const meta = metaByName.get(name) ?? cache.skillMeta.get(name) ?? { at: 0, who: "", why: "" }
    const badReason = cache.skillBad.get(name)
    if (badReason) {
      out.set(name, { files: [], who: meta.who, why: meta.why, at: meta.at, bad: badReason })
      continue
    }
    const files = (byName.get(name) ?? []).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    const skillMd = files.find(f => f.path === "SKILL.md")
    if (!skillMd) {
      out.set(name, { files: [], who: meta.who, why: meta.why, at: meta.at, bad: "Missing SKILL.md." })
      continue
    }
    const parsed = parseSkill(`skills/${name}/SKILL.md`, Buffer.from(skillMd.data).toString("utf8"))
    if (!parsed.ok) {
      out.set(name, { files: [], who: meta.who, why: meta.why, at: meta.at, bad: parsed.error })
      continue
    }
    const hasSecret = files.some(f => looksSecret(f.path) || looksSecret(Buffer.from(f.data).toString("utf8")))
    if (hasSecret) {
      out.set(name, { files: [], who: meta.who, why: meta.why, at: meta.at, bad: SECRET_REFUSAL })
      continue
    }
    out.set(name, { files, who: meta.who, why: meta.why, at: meta.at })
  }
  return {
    commit: cache.head,
    ...(cache.offline && { offline: cache.offline }),
    skills: out,
  }
}

const COMMIT_SKILL_SCRIPT = `if [ -n "$OFFLINE" ]; then exit 0; fi
if [ "$EMPTY" = "0" ]; then
  found=$(git log --format='%H%x09%(trailers:key=Ichor-Save,valueonly=true,separator=%x09)' "origin/$BRANCH" 2>/dev/null | awk -F'\\t' -v id="$SAVE_ID" '{for(i=2;i<=NF;i++) if($i==id){print $1; exit}}')
  if [ -n "$found" ]; then
    printf '@already %s\\n' "$found"
    exit 0
  fi
  if [ -n "$(git ls-tree "origin/$BRANCH" -- "skills/$SKILL_NAME" 2>/dev/null || true)" ]; then
    echo "@exists"
    exit 0
  fi
fi
cur_head="\${REMOTE_HEAD:-EMPTY}"
if [ "$cur_head" != "$EXPECT_HEAD" ]; then
  echo "@retry"
  exit 0
fi
if [ "$EMPTY" = "1" ]; then
  git checkout -q --orphan "$BRANCH"
  git rm -rfq --ignore-unmatch . 2>/dev/null || true
else
  git checkout -q -B "$BRANCH" "origin/$BRANCH"
fi
check_no_symlink() {
  local p="$1" acc=""
  local oldifs="$IFS"; IFS="/"
  for seg in $p; do
    acc="\${acc:+$acc/}$seg"
    if [ -L "$acc" ]; then
      printf '@symlink %s\\n' "$p"
      exit 0
    fi
  done
  IFS="$oldifs"
}
while IFS='|' read -r mode path b64; do
  [ -n "$mode" ] || continue
  check_no_symlink "$path"
  mkdir -p "$(dirname "$path")"
  printf '%s' "$b64" | base64 -d > "$path"
  if [ "$mode" = "755" ]; then
    chmod 0755 "$path"
    git add -- "$path"
    git update-index --chmod=+x -- "$path"
  else
    chmod 0644 "$path"
    git add -- "$path"
    git update-index --chmod=-x -- "$path"
  fi
done
if git diff --cached --quiet; then
  printf '@noop %s\\n' "$REMOTE_HEAD"
  exit 0
fi
msg=$(printf '%s\\n\\nIchor-Save: %s\\n' "$WHY" "$SAVE_ID")
git commit -q -m "$msg"
new_sha=$(git rev-parse HEAD)
if push_out=$(git push -q origin "HEAD:refs/heads/$BRANCH" 2>&1); then
  printf '@pushed %s\\n' "$new_sha"
else
  perr=$(printf '%s' "$push_out" | tr '\\r\\n' '  ' | head -c 400)
  if git fetch -q origin 2>/dev/null; then
    after_head=$(git rev-parse -q --verify "refs/remotes/origin/$BRANCH" 2>/dev/null || echo "EMPTY")
    if [ "$after_head" != "$EXPECT_HEAD" ]; then
      echo "@retry"
      exit 0
    fi
  fi
  printf '@pusherr %s\\n' "\${perr:-Push failed.}"
fi
`

/**
 * Commits and pushes an entire new skill folder under skills/<name>/ in one commit for "Take into the library".
 * Allows >20 files (up to 200 files, 100 KB each, 2 MB total) and executable bits, checking looksSecret on every file.
 * Does NOT widen validWritePath for God saves.
 */
export async function saveSkill(
  name: string,
  files: readonly SkillInputFile[],
  why: string,
  who = "the owner",
): Promise<{ ok: true; commit: string } | { ok: false; error: string; secret?: boolean }> {
  const url = resetIfUrlChanged()
  if (!url) return { ok: false, error: "The God's folder is turned off." }
  if (typeof name !== "string" || !SLUG.test(name)) {
    return { ok: false, error: "This skill name is not allowed (use lowercase letters, numbers, and hyphens)." }
  }
  if (!Array.isArray(files) || !files.length) return { ok: false, error: "No skill files were given." }
  if (files.length > MAX_SKILL_FILES) return { ok: false, error: `This skill has too many files (limit is ${MAX_SKILL_FILES}).` }
  if (looksSecret(why) || looksSecret(who) || looksSecret(name)) return { ok: false, secret: true, error: SECRET_REFUSAL }

  const seen = new Set<string>()
  let totalBytes = 0
  let skillMdText: string | undefined
  const prepared: { fullPath: string; data: Uint8Array; exec: boolean }[] = []

  for (const f of files) {
    if (!f || typeof f.path !== "string" || !(f.data instanceof Uint8Array)) return { ok: false, error: "Invalid skill file entry." }
    const fullPath = `skills/${name}/${f.path}`
    if (!validReadPath(fullPath)) return { ok: false, error: `Path "${hide(f.path).slice(0, 80)}" is not allowed in a skill.` }
    if (seen.has(fullPath)) return { ok: false, error: `Duplicate file path "${f.path}".` }
    seen.add(fullPath)
    if (f.data.byteLength > MAX_FILE_BYTES) return { ok: false, error: `${f.path} exceeds the 100 KB file limit.` }
    totalBytes += f.data.byteLength
    if (totalBytes > MAX_SKILL_TOTAL_BYTES) return { ok: false, error: "This skill exceeds the 2 MB total size limit." }
    if (looksSecret(f.path) || looksSecret(Buffer.from(f.data).toString("utf8"))) {
      return { ok: false, secret: true, error: SECRET_REFUSAL }
    }
    if (f.path === "SKILL.md") skillMdText = Buffer.from(f.data).toString("utf8")
    prepared.push({ fullPath, data: f.data, exec: !!f.exec })
  }

  if (skillMdText === undefined) return { ok: false, error: "Skill is missing SKILL.md." }
  const parsed = parseSkill(`skills/${name}/SKILL.md`, skillMdText)
  if (!parsed.ok) return { ok: false, error: parsed.error }

  prepared.sort((a, b) => (a.fullPath < b.fullPath ? -1 : a.fullPath > b.fullPath ? 1 : 0))
  const manifest = prepared.map(f => `${f.exec ? "755" : "644"}|${f.fullPath}|${Buffer.from(f.data).toString("base64")}`).join("\n") + "\n"
  const saveId = `take-skill-${newId()}`

  return serialized(async () => {
    for (let attempt = 0; attempt < MAX_SAVE_RETRIES; attempt++) {
      const headProbe = await homeGit(url, `exit 0\n`, {}, { fetch: true, ms: 60_000 })
      if (!headProbe.ready || headProbe.offline) {
        return { ok: false, error: `Cannot save while offline: ${headProbe.offline ?? (headProbe.err || "Could not reach the folder.")}` }
      }
      const expectHead = headProbe.empty ? "EMPTY" : headProbe.head
      const res = await homeGit(
        url,
        COMMIT_SKILL_SCRIPT,
        {
          SAVE_ID: saveId,
          SKILL_NAME: name,
          EXPECT_HEAD: expectHead,
          WHY: sanitizeWhy(why),
          GIT_AUTHOR_NAME: sanitizeWho(who),
          GIT_AUTHOR_EMAIL: "ichor@localhost",
          GIT_COMMITTER_NAME: "Ichor",
          GIT_COMMITTER_EMAIL: "ichor@localhost",
        },
        { fetch: false, input: manifest, ms: 120_000 },
      )
      if (!res.ready || res.offline) {
        return { ok: false, error: `Cannot save while offline: ${res.offline ?? (res.err || "Could not reach the folder.")}` }
      }
      if (/^@exists$/m.test(res.out)) return { ok: false, error: "A skill with this name is already in the library." }
      const sym = /^@symlink (.+)$/m.exec(res.out)?.[1]
      if (sym) return { ok: false, error: `Refused: ${sym} is a symlink.` }
      const pushed = /^@(?:pushed|already|noop) ([0-9a-f]{40,64})?$/m.exec(res.out)
      if (pushed) {
        await syncNow(url)
        return { ok: true, commit: pushed[1] || cache?.head || "" }
      }
      if (/^@retry$/m.test(res.out)) continue
      const perr = /^@pusherr (.*)$/m.exec(res.out)?.[1]?.trim() || res.err || "Could not push the skill."
      return { ok: false, error: perr }
    }
    return { ok: false, error: "Could not push right now because the folder kept changing. Try again." }
  })
}

/** Returns the current push/error status of a queued save id (used when a multi-step God turn posts its final reply later). */
export function saveState(saveId: string): { pushed?: boolean; error?: string } {
  const url = address()
  if (!url) return {}
  const row = qById.get(url, saveId)
  if (!row) return { pushed: true }
  if (row.dead) return { error: row.error || "Could not save." }
  return {}
}

/** Synchronous status of the God's folder: off, ok, or offline with reason and pending count. */
export function status(): HomeStatus {
  const url = resetIfUrlChanged()
  if (!url) return { state: "off", pending: 0, failed: [] }
  const pending = qLiveForUrl.all(url).length
  const failed = qFailedForUrl.all(url).map(r => ({ id: r.id, why: r.why, error: r.error ?? "Failed", at: r.at }))
  const offline = cache?.url === url ? cache.offline : lastOffline
  return {
    state: offline ? "offline" : "ok",
    url,
    branch: cache?.url === url ? cache.branch : undefined,
    ...(cache?.url === url && cache.head && { head: cache.head }),
    rev: homeRev,
    ...(offline && { offline }),
    pending,
    failed,
    ...(cache?.url === url && { syncedAt: cache.syncedAt }),
  }
}

/** Triggers an immediate sync and flushes any waiting pending saves immediately. */
export async function refresh(): Promise<HomeStatus> {
  const url = resetIfUrlChanged()
  if (!url) return status()
  await serialized(async () => {
    await syncNow(url)
    await drainReady(url, true)
  })
  return status()
}

// --- Quest delivery plan records ---

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text
  const note = "\n\n…(truncated at 40 KB)\n"
  const budget = Math.max(0, maxBytes - Buffer.byteLength(note, "utf8"))
  const buf = Buffer.from(text, "utf8")
  let end = budget
  // Avoid cutting in the middle of a multi-byte UTF-8 sequence.
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--
  return buf.subarray(0, end).toString("utf8").trimEnd() + note
}

/**
 * Formats and queues plans/<workspace>/<n>-<name>.md for a delivered quest with fixed id `plan-<quest id>`.
 * Synchronous and non-blocking: never holds up finish(). Returns the relative path if queued, or undefined if off.
 */
export function recordPlan(project: Project, q: Quest, tasks: Task[]): string | undefined {
  const url = resetIfUrlChanged()
  if (!url) return undefined
  const path = planPath(project, q)
  if (!validWritePath(path)) return undefined

  const date = new Date(q.ended ?? q.at).toISOString().slice(0, 10)
  const sections: string[] = [
    `# Quest ${q.n}: ${q.title.trim()}`,
    "",
    `- Date: ${date}`,
    `- Rounds: ${q.round}`,
    `- Commit: ${q.commit ?? "(none)"}`,
    "",
    "## Goal",
    "",
    q.goal.trim() || "(none)",
    "",
    "## Plan",
    "",
    q.plan?.summary?.trim() || "(no plan summary)",
  ]

  sections.push("", "## Tasks", "")
  if (tasks.length) {
    for (const t of tasks) {
      sections.push(`### ${t.n}. ${t.title.trim()} (${t.role ?? "builder"}, ${t.state})`, "")
      sections.push(`**Brief:** ${t.brief.trim() || "(none)"}`, "")
      const outcome = [t.summary?.trim(), t.checked?.trim(), t.why?.trim()].filter(Boolean).join(" ") || t.state
      sections.push(`**Outcome:** ${outcome}`)
      if (t.commit) sections.push(`**Commit:** ${t.commit}`)
      sections.push("")
    }
  } else {
    sections.push("(no tasks)", "")
  }

  sections.push("## Tests", "")
  if (q.plan?.tests?.length) {
    for (const test of q.plan.tests) sections.push(`- ${test}`)
  } else {
    sections.push("(none)")
  }

  sections.push("", "## What was built", "", q.built?.trim() || "(not stated)")
  if (q.look?.trim()) sections.push("", `**Where to look:** ${q.look.trim()}`)

  sections.push("", "## Angel proof", "")
  if (q.evidence?.length) {
    for (const ev of q.evidence) sections.push(`- ${ev}`)
  } else {
    sections.push("(none)")
  }

  const raw = sections.join("\n").trimEnd() + "\n"
  const hidden = hide(raw)
  const hadSecret = hidden !== raw
  let body = hadSecret
    ? `${hidden.trimEnd()}\n\n> Note: text that looked like a secret was hidden when recording this plan.\n`
    : hidden
  body = truncateUtf8(body, MAX_PLAN_BYTES)
  // Re-run hide after truncation in case a cut changed boundary context.
  body = hide(body)

  const safeTitle = hide(q.title).replace(/[\r\n]+/g, " ").trim().slice(0, 80)
  const why = `Record plan for quest ${q.n}: ${safeTitle || "delivered quest"}`
  const res = queueSave([{ op: "write", path, text: body }], why, "Ichor", `plan-${q.id}`)
  if (!res.ok) {
    console.error(`Could not queue plan for quest ${q.n}: ${res.error}`)
    return undefined
  }
  return path
}

// --- Background tick (hooked into quests.ts tick()) ---

function needsCutSeed(url: string): boolean {
  if (!cache || cache.url !== url || cache.offline || cache.hadCut || cache.files.has(CUT_PATH)) return false
  if (qById.get(url, CUT_ID)) return false
  return !qLiveForUrl.all(url).some(row => {
    try { return (JSON.parse(row.ops) as ChangeOp[]).some(o => o.path === CUT_PATH) } catch { return false }
  })
}

function queueCutSeedIfNeeded(url: string) {
  if (!needsCutSeed(url)) return
  queueSave(
    [{ op: "write", path: CUT_PATH, text: CUT_SKILL, base: cache!.head || "" }],
    CUT_WHY,
    "Ichor",
    CUT_ID,
  )
}

/**
 * One non-blocking step of the God's folder engine with its own pauses.
 * Returns immediately when the folder is off or idle.
 */
export function homeTick() {
  const url = resetIfUrlChanged()
  if (!url || stepping) return
  const now = Date.now()
  const needsSync = !cache || cache.url !== url || syncWanted || now >= nextSyncAt
  const hasReady = !!qReadyForUrl.get(url, now)
  if (!needsSync && !hasReady && !needsCutSeed(url)) return

  stepping = true
  void serialized(async () => {
    const curUrl = resetIfUrlChanged()
    if (!curUrl) return
    if (!cache || cache.url !== curUrl || syncWanted) {
      await syncNow(curUrl)
    }
    queueCutSeedIfNeeded(curUrl)
    if (qReadyForUrl.get(curUrl, Date.now())) {
      await drainReady(curUrl)
    } else if (Date.now() >= nextSyncAt) {
      await syncNow(curUrl)
      queueCutSeedIfNeeded(curUrl)
      if (qReadyForUrl.get(curUrl, Date.now())) {
        await drainReady(curUrl)
      }
    }
  }).catch(e => {
    console.error("homeTick:", e instanceof Error ? e.message : e)
  }).finally(() => {
    stepping = false
  })
}
