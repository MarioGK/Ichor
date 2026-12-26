/**
 * Changes of a quest, task, commit, or running builder worktree, read safely and in parts from Git.
 * Delivers real unified patches and whole texts (for expanding folded context) with secrets hidden and limits enforced
 * before any text reaches a browser. Never touches branches, indexes, or working trees.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { tooMany, type Me } from "./auth.ts"
import { git, gitRead } from "./git.ts"
import { sniff } from "./media.ts"
import { hide } from "./secret.ts"
import { run } from "./servers.ts"
import { all, get } from "./store.ts"
import type { Project, Quest, Server, Task } from "./types.ts"

// --- Exported answer types (imported by the page as types only) ---

export type ChangeViewOption = {
  id: string
  title: string
  note?: string
}

export type ChangeCommit = {
  sha: string
  title: string
  at: number
  task?: number
}

export type ChangesViews = {
  views: ChangeViewOption[]
  commits: ChangeCommit[]
}

export type ChangeFileState = "added" | "deleted" | "renamed" | "changed" | "mode"
export type ChangeFileKind = "text" | "image" | "binary" | "hidden" | "submodule"

export type ChangeFile = {
  path: string
  old?: string
  state: ChangeFileState
  added: number
  removed: number
  kind: ChangeFileKind
  generated?: boolean
  large?: boolean
  test?: boolean
  size?: number
}

export type ChangesSummary = {
  view: string
  title: string
  mark: string
  open?: boolean
  note?: string
  files: ChangeFile[]
  total: number
  added: number
  removed: number
  more?: boolean
}

export type ChangeFilePatch = {
  path: string
  patch: string
  whole: boolean
  next?: string
}

export type ChangeFileText = {
  old: string | null
  new: string | null
}

// --- Local extensions for Task 1 fields (`Quest.base` and `Task.base`) ---

type QuestDoc = Quest & { base?: string }
type TaskDoc = Task & { base?: string }

// --- Constants & limits ---

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
const MAX_FILES = 1_000
const MAX_COMMITS = 200
const MAX_PART_LINES = 20_000
const MAX_PART_BYTES = 1_024 * 1_024 // 1 MB per patch part
const SERVER_PATCH_LINES = 20_050
const SERVER_PATCH_BYTES = 2 * 1_024 * 1_024 // 2 MB raw cap on server before scrubbing
const MAX_LINE_CHARS = 2_000
const CUT_MARK = " … (cut)"
const MAX_WHOLE_BYTES = 1_024 * 1_024 // 1 MB per side
const MAX_IMAGE_BYTES = 5 * 1_024 * 1_024 // 5 MB
const LARGE_LINES = 400
const CACHE_MAX_BYTES = 8 * 1_024 * 1_024 // 8 MB total
const CACHE_TTL_MS = 60_000 // 1 minute
const OPEN_TIMEOUT_MS = 20_000
const MAX_OPEN_READS = 3
const RATE_LIMIT = 300

const SHA_RE = /^[0-9a-f]{40,64}$/
const QUEST_ID_RE = /^[\w.-]{1,80}$/
const VIEW_TASK_RE = /^task-([1-9]\d{0,5})$/
const VIEW_OPEN_RE = /^open-([1-9]\d{0,5})$/
const VIEW_COMMIT_RE = /^commit-([0-9a-f]{7,64})$/
const PART_RE = /^(\d{1,9})-(\d{1,9})-(\d{1,9})$/
const ZERO_SHA_RE = /^0{40,64}$/

const ALLOWED_IMAGES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"])
const PRIVATE_KEY_RE = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: [A-Z ]{0,20})?-*/
const GENERATED_TOP_RE = /@generated\b|do not edit/i

const NO_STORE = { "cache-control": "no-store" }

// --- Cooperative yielding so large diffs never starve other work ---

let lastYield = 0
async function maybeYield() {
  const now = performance.now()
  if (now - lastYield >= 8) {
    await new Promise<void>(r => setTimeout(r, 0))
    lastYield = performance.now()
  }
}

// --- Secret hiding, path rules, generated & test detection ---

const baseName = (p: string) => {
  const i = p.lastIndexOf("/")
  return i >= 0 ? p.slice(i + 1) : p
}

/** Files whose name marks them as holding keys or credentials: never sent as patch, text, or image. */
export function isSecretPath(path: string): boolean {
  const name = baseName(path).toLowerCase()
  if (name === ".env") return true
  if (name.startsWith(".env.")) {
    const rest = name.slice(5)
    if (rest === "example" || rest === "sample" || rest === "template") return false
    if (/\.(example|sample|template)$/.test(rest)) return false
    return true
  }
  if (/\.(pem|key|p12|pfx)$/.test(name)) return true
  if (name === "id_rsa" || name === "id_ed25519") return true
  if (name === ".netrc" || name === "credentials.json") return true
  return false
}

const LOCK_FILES = new Set([
  "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb",
  "cargo.lock", "gemfile.lock", "poetry.lock", "composer.lock", "podfile.lock",
  "pipfile.lock", "flake.lock", "mix.lock", "pubspec.lock", "go.sum", "uv.lock",
  "npm-shrinkwrap.json", "packages.lock.json",
])

export function isGeneratedPath(path: string): boolean {
  const parts = path.toLowerCase().split("/")
  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i] === "dist" || parts[i] === "vendor") return true
  }
  const name = parts[parts.length - 1] ?? ""
  if (LOCK_FILES.has(name) || name.endsWith(".lock")) return true
  if (/\.min\.[^.]+$/.test(name)) return true
  return false
}

const TEST_DIRS = new Set(["test", "tests", "__tests__", "spec", "specs", "__mocks__", "__snapshots__", "testdata"])
const TEST_PARTS = [".test.", ".spec.", "_test.", "_tests.", "_spec.", ".snap"]

export function isTestPath(path: string): boolean {
  const parts = path.toLowerCase().split("/")
  for (let i = 0; i < parts.length - 1; i++) {
    if (TEST_DIRS.has(parts[i]!)) return true
  }
  const name = parts[parts.length - 1] ?? ""
  return TEST_PARTS.some(t => name.includes(t)) || name.startsWith("test_")
}

/** Hides secrets on a single line BEFORE cutting it to MAX_LINE_CHARS, so patch and whole text always match. */
export function scrubLine(line: string): string {
  let s = hide(line)
  if (s.length > MAX_LINE_CHARS) {
    let end = MAX_LINE_CHARS - CUT_MARK.length
    if (end > 0 && s.charCodeAt(end - 1) >= 0xd800 && s.charCodeAt(end - 1) <= 0xdbff) end--
    s = s.slice(0, end) + CUT_MARK
  }
  return s
}

async function scrubText(raw: string): Promise<string> {
  const lines = raw.split("\n")
  const out = new Array<string>(lines.length)
  for (let i = 0; i < lines.length; i++) {
    if ((i & 255) === 0) await maybeYield()
    out[i] = scrubLine(lines[i]!)
  }
  return out.join("\n")
}

const scrubPath = (raw: string) => hide(raw).replace(/[\x00-\x1f\x7f]/g, " ")

function hasPrivateKey(text: string): boolean {
  return PRIVATE_KEY_RE.test(text)
}

function bytesHavePrivateKey(bytes: Uint8Array): boolean {
  // Fast ASCII scan so polyglot images carrying a PEM private key block are refused too.
  const latin = Buffer.from(bytes).toString("latin1")
  return PRIVATE_KEY_RE.test(latin)
}

// --- Bounded LRU + TTL cache (at most 8 MB total and 60 seconds) ---

type CacheEntry = { value: unknown; bytes: number; until: number }

class ByteCache {
  private map = new Map<string, CacheEntry>()
  private used = 0

  get<T>(key: string): T | undefined {
    const e = this.map.get(key)
    if (!e) return undefined
    if (e.until < Date.now()) {
      this.map.delete(key)
      this.used -= e.bytes
      return undefined
    }
    this.map.delete(key)
    this.map.set(key, e)
    return e.value as T
  }

  set(key: string, value: unknown, bytes: number) {
    if (bytes <= 0 || bytes > CACHE_MAX_BYTES / 2) return
    const now = Date.now()
    for (const [k, v] of this.map) {
      if (v.until < now) {
        this.map.delete(k)
        this.used -= v.bytes
      }
    }
    const old = this.map.get(key)
    if (old) {
      this.map.delete(key)
      this.used -= old.bytes
    }
    while (this.used + bytes > CACHE_MAX_BYTES && this.map.size > 0) {
      const oldest = this.map.keys().next().value as string
      const ev = this.map.get(oldest)!
      this.map.delete(oldest)
      this.used -= ev.bytes
    }
    this.map.set(key, { value, bytes, until: now + CACHE_TTL_MS })
    this.used += bytes
  }

  clear() {
    this.map.clear()
    this.used = 0
  }

  stats() {
    return { entries: this.map.size, bytes: this.used }
  }
}

const cache = new ByteCache()
export const clearChangesCache = () => cache.clear()
export const changesCacheStats = () => cache.stats()

// --- Signed `mark` binding (questId, view) to exact commits/worktree snapshot ---

const markSecret = randomBytes(32)

type GitMark = { k: "g"; b: string; m?: string; h: string }
type OpenMark = { k: "o"; s: string; br: string; h: string; st: string }
type EmptyMark = { k: "e" }
type MarkData = GitMark | OpenMark | EmptyMark

function signMark(questId: string, view: string, data: MarkData): string {
  const payload = Buffer.from(JSON.stringify(data)).toString("base64url")
  const mac = createHmac("sha256", markSecret)
    .update(`${questId}\0${view}\0${payload}`)
    .digest()
    .subarray(0, 16)
    .toString("base64url")
  return `${payload}.${mac}`
}

function isValidRev(s: unknown): s is string {
  return typeof s === "string" && (SHA_RE.test(s) || s === EMPTY_TREE)
}

function verifyMark(questId: string, view: string, mark: string): MarkData | undefined {
  const parts = mark.split(".")
  if (parts.length !== 2 || !parts[0] || !parts[1]) return undefined
  const [payload, mac] = parts
  const expected = createHmac("sha256", markSecret)
    .update(`${questId}\0${view}\0${payload}`)
    .digest()
    .subarray(0, 16)
  let given: Buffer
  try { given = Buffer.from(mac!, "base64url") } catch { return undefined }
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined
  try {
    const data = JSON.parse(Buffer.from(payload!, "base64url").toString("utf8")) as MarkData
    if (!data || typeof data !== "object") return undefined
    if (data.k === "e") return data
    if (data.k === "g") {
      if (!isValidRev(data.b) || !SHA_RE.test(data.h)) return undefined
      if (data.m !== undefined && !SHA_RE.test(data.m)) return undefined
      return data
    }
    if (data.k === "o") {
      if (typeof data.s !== "string" || !data.s || typeof data.br !== "string" || !data.br) return undefined
      if (!isValidRev(data.h) || typeof data.st !== "string" || !data.st) return undefined
      return data
    }
  } catch {}
  return undefined
}

// --- Per-project read slot for open-<n> worktree reads ---

type OpenSlot = { active: number; waiters: (() => void)[] }
const openSlots = new Map<string, OpenSlot>()

async function withOpenSlot<T>(key: string, fn: () => Promise<T>): Promise<T> {
  let slot = openSlots.get(key)
  if (!slot) {
    slot = { active: 0, waiters: [] }
    openSlots.set(key, slot)
  }
  if (slot.active >= MAX_OPEN_READS) {
    await new Promise<void>(resolve => slot!.waiters.push(resolve))
  }
  slot.active++
  try {
    return await fn()
  } finally {
    slot.active--
    const next = slot.waiters.shift()
    if (next) next()
    else if (slot.active === 0) openSlots.delete(key)
  }
}

// --- Internal summary entry (holds raw paths & sizes for validation and subsequent /file, /text, /image calls) ---

type FileEntry = {
  file: ChangeFile
  rawPath: string
  rawOld?: string
  oldMode: string
  newMode: string
  oldSha: string
  newSha: string
  oldSize: number
  newSize: number
  untracked?: boolean
  symlink?: boolean
}

type FullSummary = {
  summary: ChangesSummary
  entries: FileEntry[]
  byShown: Map<string, FileEntry>
}

// --- Helper scripts ---

/** Bash snippet to materialize `merge-tree --write-tree` in a disposable object dir when MERGE_OTHER is set. */
const MERGE_TREE_PREAMBLE = `EFF_BASE="$BASE"
TMP_OBJ=""
cleanup_tmp() { [ -n "$TMP_OBJ" ] && rm -rf "$TMP_OBJ" || true; }
trap cleanup_tmp EXIT
if [ -n "\${MERGE_OTHER:-}" ]; then
  TMP_OBJ=$(mktemp -d)
  OBJ_DIR="$(cd "$(git rev-parse --git-path objects)" && pwd)"
  if merged=$(GIT_OBJECT_DIRECTORY="$TMP_OBJ" GIT_ALTERNATE_OBJECT_DIRECTORIES="$OBJ_DIR" git merge-tree --write-tree --no-messages "$BASE" "$MERGE_OTHER" 2>/dev/null); then
    if [ -n "$merged" ]; then
      export GIT_OBJECT_DIRECTORY="$TMP_OBJ"
      export GIT_ALTERNATE_OBJECT_DIRECTORIES="$OBJ_DIR"
      EFF_BASE="$merged"
    fi
  fi
fi
`

/** Bash function to detect a `main` commit merged into BASE..HEAD so main's work is excluded from task/quest diffs. */
const DETECT_MAIN_MERGE_FN = `detect_merge_other() {
  local base="$1" head="$2" mode="$3"
  local main_ref="refs/remotes/origin/$MAIN"
  git rev-parse -q --verify "\${main_ref}^{commit}" >/dev/null 2>&1 || return 0
  if ! git merge-base --is-ancestor "$head" "$main_ref" 2>/dev/null; then
    local mb
    mb=$(git merge-base "$main_ref" "$head" 2>/dev/null || true)
    if [ -n "$mb" ] && ! git merge-base --is-ancestor "$mb" "$base" 2>/dev/null; then
      printf '%s' "$mb"
    fi
    return 0
  fi
  local mc p1 p2 subj is_main oc tc in_p1 in_p2
  local rev_args=(--merges --topo-order)
  [ "$mode" = "task" ] && rev_args+=(--first-parent)
  while IFS= read -r mc; do
    [ -n "$mc" ] || continue
    p2=$(git rev-parse -q --verify "\${mc}^2" 2>/dev/null || true)
    [ -n "$p2" ] || continue
    if git merge-base --is-ancestor "$p2" "$base" 2>/dev/null; then continue; fi
    if [ "$mode" = "quest" ] && [ -n "\${TASK_COMMITS:-}" ] && printf '%s\\n' "$TASK_COMMITS" | grep -Fxq -- "$p2"; then
      continue
    fi
    if ! git merge-base --is-ancestor "$base" "$p2" 2>/dev/null; then
      printf '%s' "$p2"
      return 0
    fi
    subj=$(git log -1 --format='%s' "$mc" 2>/dev/null || true)
    is_main=0
    case "$subj" in
      *"Merge "*"'$MAIN'"*|*"Merge "*"'origin/$MAIN'"*) is_main=1 ;;
    esac
    if [ "$is_main" = "0" ] && [ -n "\${OTHER_DELIVERED:-}" ]; then
      while IFS= read -r oc; do
        [ -n "$oc" ] || continue
        if git merge-base --is-ancestor "$p2" "$oc" 2>/dev/null; then
          is_main=1
          break
        fi
      done <<< "$OTHER_DELIVERED"
    fi
    if [ "$is_main" = "1" ]; then
      printf '%s' "$p2"
      return 0
    fi
  done < <(git rev-list "\${rev_args[@]}" "$base..$head" 2>/dev/null || true)

  if [ "$mode" = "quest" ]; then
    p1=$(git rev-parse -q --verify "\${head}^1" 2>/dev/null || true)
    p2=$(git rev-parse -q --verify "\${head}^2" 2>/dev/null || true)
    if [ -n "$p1" ] && [ -n "$p2" ] && [ "$p1" != "$base" ] && git merge-base --is-ancestor "$base" "$p1" 2>/dev/null; then
      if [ -n "\${TASK_COMMITS:-}" ]; then
        in_p1=0; in_p2=0
        while IFS= read -r tc; do
          [ -n "$tc" ] || continue
          git merge-base --is-ancestor "$tc" "$p1" 2>/dev/null && in_p1=1
          git merge-base --is-ancestor "$tc" "$p2" 2>/dev/null && in_p2=1
        done <<< "$TASK_COMMITS"
        if [ "$in_p2" = "1" ] && [ "$in_p1" = "0" ]; then
          printf '%s' "$p1"
          return 0
        fi
      fi
    fi
  fi
}
`

/** Bash preamble that locates the builder's worktree strictly below T3 Code's worktree folder, read-only. */
const WORKTREE_LOCATE = `set -e
export GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 GIT_LITERAL_PATHSPECS=1 GIT_CONFIG_COUNT=4 GIT_CONFIG_KEY_0=gc.auto GIT_CONFIG_VALUE_0=0 GIT_CONFIG_KEY_1=maintenance.auto GIT_CONFIG_VALUE_1=false GIT_CONFIG_KEY_2=core.fsmonitor GIT_CONFIG_VALUE_2=false GIT_CONFIG_KEY_3=core.quotePath GIT_CONFIG_VALUE_3=false
case "\${ID:-}" in ''|*[!A-Za-z0-9_.-]*|.|..) echo "Invalid project id" >&2; exit 2 ;; esac
d="$HOME/ichor/projects/$ID"
[ -d "$d/.git" ] || { echo @nowt; exit 0; }
real_d=$(realpath -e "$d" 2>/dev/null || true)
t3_wt="\${T3CODE_HOME:-$HOME/.t3}/worktrees"
real_root=$(realpath -e "$t3_wt" 2>/dev/null || true)
[ -n "$real_root" ] || { echo @nowt; exit 0; }
real_root="\${real_root%/}/"
wt=""
cur_w=""; cur_b=""
while IFS= read -r line; do
  if [ -z "$line" ]; then
    if [ "$cur_b" = "refs/heads/$BRANCH" ] && [ -n "$cur_w" ]; then wt="$cur_w"; break; fi
    cur_w=""; cur_b=""
  else
    case "$line" in
      "worktree "*) cur_w="\${line#worktree }" ;;
      "branch "*) cur_b="\${line#branch }" ;;
      "detached") cur_b="" ;;
    esac
  fi
done < <(git -C "$d" worktree list --porcelain 2>/dev/null || true)
if [ -z "$wt" ] && [ "$cur_b" = "refs/heads/$BRANCH" ] && [ -n "$cur_w" ]; then wt="$cur_w"; fi
[ -n "$wt" ] && [ -d "$wt" ] || { echo @nowt; exit 0; }
real_w=$(realpath -e "$wt" 2>/dev/null || true)
[ -n "$real_w" ] && [ "$real_w" != "$real_d" ] || { echo @nowt; exit 0; }
case "\${real_w%/}/" in
  "$real_root"?*) ;;
  *) echo @nowt; exit 0 ;;
esac

safe_wt_file() {
  local p="$1"
  case "$p" in ''|/*|*/..|../*|*/../*|..) echo escape; return 1 ;; esac
  local full="$real_w/$p"
  if [ -L "$full" ]; then
    local pdir
    pdir=$(realpath -e "$(dirname -- "$full")" 2>/dev/null || true)
    case "\${pdir%/}/" in
      "\${real_w%/}/"*) echo symlink; return 0 ;;
      *) echo escape; return 1 ;;
    esac
  fi
  if [ ! -f "$full" ]; then echo other; return 1; fi
  local rf
  rf=$(realpath -e "$full" 2>/dev/null || true)
  case "$rf" in
    "\${real_w%/}/"*) echo file; return 0 ;;
    *) echo escape; return 1 ;;
  esac
}
`

// --- Quest & project helpers ---

const questBranch = (q: Quest) => `ichor/q${q.n}`
const tasksOf = (q: Quest) => (all("task") as TaskDoc[]).filter(t => t.quest === q.id).sort((a, b) => a.n - b.n)

function earlierDeliveredCommits(q: QuestDoc): string[] {
  const myTime = q.ended ?? q.pushed ?? q.at
  return (all("quest") as QuestDoc[])
    .filter(o => o.project === q.project && o.id !== q.id && o.state === "delivered" && o.commit && SHA_RE.test(o.commit))
    .filter(o => {
      const ot = o.ended ?? o.pushed ?? o.at
      return ot < myTime || (ot === myTime && o.n < q.n)
    })
    .sort((a, b) => ((b.ended ?? b.pushed ?? b.at) - (a.ended ?? a.pushed ?? a.at)) || (b.n - a.n))
    .map(o => o.commit!)
    .slice(0, 20)
}

function otherDeliveredCommits(q: QuestDoc): string[] {
  return (all("quest") as QuestDoc[])
    .filter(o => o.project === q.project && o.id !== q.id && o.state === "delivered" && o.commit && SHA_RE.test(o.commit))
    .map(o => o.commit!)
    .slice(0, 50)
}

function isRunningBuilder(q: QuestDoc, t: TaskDoc): boolean {
  if (q.state === "delivered" || q.state === "stopped") return false
  return t.state === "running" && !!t.run && !t.run.ended && !!t.run.branch
}

function openServerFor(t: TaskDoc): Server | undefined {
  if (!t.run) return undefined
  const s = get("server", t.run.server)
  if (!s || !s.on) return undefined
  if (s.rented && s.rented.state !== "awake") return undefined
  return s
}

// --- Resolution of views & commits ---

type ResolvedSides = {
  base?: string
  mergeOther?: string
  head?: string
  note?: string
}

type ResolvedCatalog = {
  quest: ResolvedSides
  tasks: Map<number, ResolvedSides>
  commits: ChangeCommit[]
}

const OLD_QUEST_NOTE = "This quest is older than this view and may also show what came to the main branch in between."
const OLD_QUEST_NONE = "This quest is older than this view and has no earlier delivery to compare against."

const RESOLVE_ALL_SCRIPT = DETECT_MAIN_MERGE_FN + `
resolve_ref() {
  git rev-parse -q --verify "\${1}^{commit}" 2>/dev/null || true
}
# 1. Quest range
Q_OUT_BASE=""; Q_OUT_HEAD=""; Q_OUT_MERGE=""; Q_OUT_NOTE=""
if [ -n "\${Q_BASE:-}" ] && [ -n "\${Q_COMMIT:-}" ]; then
  qb=$(resolve_ref "$Q_BASE"); qh=$(resolve_ref "$Q_COMMIT")
  if [ -n "$qb" ] && [ -n "$qh" ]; then
    Q_OUT_BASE="$qb"; Q_OUT_HEAD="$qh"
    Q_OUT_MERGE=$(detect_merge_other "$qb" "$qh" "quest")
  fi
elif [ -n "\${Q_BASE:-}" ]; then
  qb=$(resolve_ref "$Q_BASE"); qh=$(resolve_ref "refs/remotes/origin/$Q_BRANCH")
  if [ -n "$qb" ] && [ -n "$qh" ]; then
    Q_OUT_BASE="$qb"; Q_OUT_HEAD="$qh"
    Q_OUT_MERGE=$(detect_merge_other "$qb" "$qh" "quest")
  fi
elif [ "\${Q_DELIVERED:-0}" = "1" ]; then
  qh=""
  [ -n "\${Q_COMMIT:-}" ] && qh=$(resolve_ref "$Q_COMMIT")
  if [ -n "$qh" ]; then
    found_base=""
    if [ -n "\${EARLIER:-}" ]; then
      while IFS= read -r ec; do
        [ -n "$ec" ] || continue
        er=$(resolve_ref "$ec")
        [ -n "$er" ] || continue
        mb=$(git merge-base "$er" "$qh" 2>/dev/null || true)
        if [ -n "$mb" ] && [ "$mb" != "$qh" ]; then
          found_base="$mb"
          break
        fi
      done <<< "$EARLIER"
    fi
    if [ -n "$found_base" ]; then
      Q_OUT_BASE="$found_base"; Q_OUT_HEAD="$qh"; Q_OUT_NOTE="old"
    else
      Q_OUT_HEAD="$qh"; Q_OUT_NOTE="none"
    fi
  else
    Q_OUT_NOTE="nocommit"
  fi
else
  qh=""
  [ -n "\${Q_COMMIT:-}" ] && qh=$(resolve_ref "$Q_COMMIT")
  [ -n "$qh" ] || qh=$(resolve_ref "refs/remotes/origin/$Q_BRANCH")
  if [ -n "$qh" ]; then
    mb=$(git merge-base "refs/remotes/origin/$MAIN" "$qh" 2>/dev/null || true)
    if [ -n "$mb" ]; then
      Q_OUT_BASE="$mb"; Q_OUT_HEAD="$qh"
    fi
  fi
fi
printf '@q\\t%s\\t%s\\t%s\\t%s\\n' "$Q_OUT_BASE" "$Q_OUT_MERGE" "$Q_OUT_HEAD" "$Q_OUT_NOTE"

# 2. Tasks (each line of TASKS_SPEC: n<US>base<US>commit<US>branch)
if [ -n "\${TASKS_SPEC:-}" ]; then
  while IFS=$'\\x1f' read -r tn tb tc tbr; do
    [ -n "$tn" ] || continue
    out_b=""; out_h=""; out_m=""
    [ -n "$tc" ] && out_h=$(resolve_ref "$tc")
    [ -n "$out_h" ] || { [ -n "$tbr" ] && out_h=$(resolve_ref "refs/remotes/origin/$tbr"); }
    if [ -n "$out_h" ]; then
      [ -n "$tb" ] && out_b=$(resolve_ref "$tb")
      if [ -z "$out_b" ] && [ -n "$Q_OUT_BASE" ]; then
        out_b=$(git merge-base "$Q_OUT_BASE" "$out_h" 2>/dev/null || true)
      fi
      if [ -z "$out_b" ]; then
        if ! git merge-base --is-ancestor "$out_h" "refs/remotes/origin/$MAIN" 2>/dev/null; then
          out_b=$(git merge-base "refs/remotes/origin/$MAIN" "$out_h" 2>/dev/null || true)
        else
          out_b=$(resolve_ref "\${out_h}^1")
        fi
      fi
      if [ -n "$out_b" ]; then
        out_m=$(detect_merge_other "$out_b" "$out_h" "task")
      fi
    fi
    printf '@t\\t%s\\t%s\\t%s\\t%s\\n' "$tn" "$out_b" "$out_m" "$out_h"
    if [ -n "$out_b" ] && [ -n "$out_h" ]; then
      args=("$out_h" "^$out_b")
      [ -n "$out_m" ] && args+=("^$out_m")
      git log --format="@c\${tn}%x09%H%x09%ct%x09%s" -n 200 "\${args[@]}" 2>/dev/null || true
    fi
  done <<< "$TASKS_SPEC"
fi

# 3. Quest commits
if [ -n "$Q_OUT_BASE" ] && [ -n "$Q_OUT_HEAD" ]; then
  args=("$Q_OUT_HEAD" "^$Q_OUT_BASE")
  [ -n "$Q_OUT_MERGE" ] && args+=("^$Q_OUT_MERGE")
  git log --format="@cq%x09%H%x09%ct%x09%s" -n 200 "\${args[@]}" 2>/dev/null || true
elif [ -n "$Q_OUT_HEAD" ]; then
  git log --format="@cq%x09%H%x09%ct%x09%s" -n 1 "$Q_OUT_HEAD" 2>/dev/null || true
fi
`

async function resolveCatalog(p: Project, q: QuestDoc, tasks: TaskDoc[]): Promise<ResolvedCatalog> {
  // It may have reached main together with others: then only its own last commit says what it changed.
  if (q.tip) q = { ...q, commit: q.tip }
  const cacheKey = `cat:${q.id}:${q.state}:${q.base ?? ""}:${q.commit ?? ""}:${tasks.map(t => `${t.n}:${t.base ?? ""}:${t.commit ?? ""}:${t.run?.branch ?? ""}`).join(",")}`
  const hit = cache.get<ResolvedCatalog>(cacheKey)
  if (hit) return hit

  const need: string[] = []
  if (q.base && SHA_RE.test(q.base)) need.push(q.base)
  if (q.commit && SHA_RE.test(q.commit)) need.push(q.commit)
  const earlier = !q.base && q.state === "delivered" ? earlierDeliveredCommits(q) : []
  if (earlier.length) need.push(earlier[0]!)
  for (const t of tasks) {
    if (t.base && SHA_RE.test(t.base)) need.push(t.base)
    if (t.commit && SHA_RE.test(t.commit)) need.push(t.commit)
  }

  const tasksSpec = tasks
    .map(t => `${t.n}\x1f${t.base && SHA_RE.test(t.base) ? t.base : ""}\x1f${t.commit && SHA_RE.test(t.commit) ? t.commit : ""}\x1f${t.run?.branch ?? ""}`)
    .join("\n")
  const taskCommits = tasks.map(t => t.commit).filter((c): c is string => !!c && SHA_RE.test(c)).join("\n")
  const otherDel = otherDeliveredCommits(q).join("\n")

  let r = await gitRead(
    p,
    RESOLVE_ALL_SCRIPT,
    {
      Q_BASE: q.base && SHA_RE.test(q.base) ? q.base : "",
      Q_COMMIT: q.commit && SHA_RE.test(q.commit) ? q.commit : "",
      Q_BRANCH: questBranch(q),
      Q_DELIVERED: q.state === "delivered" ? "1" : "0",
      EARLIER: earlier.join("\n"),
      TASKS_SPEC: tasksSpec,
      TASK_COMMITS: taskCommits,
      OTHER_DELIVERED: otherDel,
    },
    { need },
  )

  // If a working quest or task points at a branch not yet in the clone, fetch once via git() and re-read.
  const wantsBranchRefresh = r.ok && r.ready && q.state !== "delivered" && q.state !== "stopped" && (
    (!q.commit && !/@q\t[^\t]*\t[^\t]*\t[0-9a-f]{40,64}\t/.test(r.out))
    || tasks.some(t => !t.commit && !!t.run?.branch && !new RegExp(`^@t\\t${t.n}\\t[^\\t]*\\t[^\\t]*\\t[0-9a-f]{40,64}$`, "m").test(r.out))
  )
  if (wantsBranchRefresh) {
    const fetched = await git(p, "")
    if (fetched.ready) {
      r = await gitRead(
        p,
        RESOLVE_ALL_SCRIPT,
        {
          Q_BASE: q.base && SHA_RE.test(q.base) ? q.base : "",
          Q_COMMIT: q.commit && SHA_RE.test(q.commit) ? q.commit : "",
          Q_BRANCH: questBranch(q),
          Q_DELIVERED: "0",
          EARLIER: "",
          TASKS_SPEC: tasksSpec,
          TASK_COMMITS: taskCommits,
          OTHER_DELIVERED: otherDel,
        },
        { need },
      )
    }
  }

  const questSides: ResolvedSides = {}
  const taskMap = new Map<number, ResolvedSides>()
  const commitTask = new Map<string, number>()
  const commitMap = new Map<string, ChangeCommit>()
  const order: string[] = []

  if (r.ok && r.ready) {
    for (const line of r.out.split("\n")) {
      if (line.startsWith("@q\t")) {
        const [, b = "", m = "", h = "", noteCode = ""] = line.split("\t")
        if (SHA_RE.test(b)) questSides.base = b
        if (SHA_RE.test(m)) questSides.mergeOther = m
        if (SHA_RE.test(h)) questSides.head = h
        if (noteCode === "old") questSides.note = OLD_QUEST_NOTE
        else if (noteCode === "none") questSides.note = OLD_QUEST_NONE
        else if (noteCode === "nocommit") questSides.note = "This quest has no recorded commit, so its changes cannot be shown."
      } else if (line.startsWith("@t\t")) {
        const [, tn = "", b = "", m = "", h = ""] = line.split("\t")
        const n = Number(tn)
        if (Number.isInteger(n) && n > 0) {
          taskMap.set(n, {
            ...(SHA_RE.test(b) ? { base: b } : {}),
            ...(SHA_RE.test(m) ? { mergeOther: m } : {}),
            ...(SHA_RE.test(h) ? { head: h } : {}),
          })
        }
      } else if (line.startsWith("@cq\t") || line.startsWith("@c")) {
        const tab1 = line.indexOf("\t")
        if (tab1 < 0) continue
        const tag = line.slice(0, tab1)
        const rest = line.slice(tab1 + 1)
        const tab2 = rest.indexOf("\t")
        if (tab2 < 0) continue
        const sha = rest.slice(0, tab2)
        if (!SHA_RE.test(sha)) continue
        const rest2 = rest.slice(tab2 + 1)
        const tab3 = rest2.indexOf("\t")
        if (tab3 < 0) continue
        const at = Number(rest2.slice(0, tab3)) * 1000
        const title = hide(rest2.slice(tab3 + 1)).replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 200)
        if (tag !== "@cq") {
          const n = Number(tag.slice(2))
          if (Number.isInteger(n) && n > 0 && !commitTask.has(sha)) commitTask.set(sha, n)
        }
        if (!commitMap.has(sha)) {
          order.push(sha)
          commitMap.set(sha, { sha, title, at: Number.isFinite(at) ? at : 0 })
        }
      }
    }
  } else if (!r.ready) {
    questSides.note = r.err || "Could not read the repository."
  }

  const commits: ChangeCommit[] = order
    .map(sha => {
      const c = commitMap.get(sha)!
      const task = commitTask.get(sha)
      return task !== undefined ? { ...c, task } : c
    })
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_COMMITS)

  const result: ResolvedCatalog = { quest: questSides, tasks: taskMap, commits }
  // Cache briefly only when committed/delivered or we got a ready answer.
  if (r.ready && (q.state === "delivered" || q.state === "stopped" || (q.base && q.commit))) {
    cache.set(cacheKey, result, Buffer.byteLength(JSON.stringify({ quest: questSides, commits })))
  }
  return result
}

// --- Parsing Git --raw -z and --numstat -z ---

type RawRec = {
  oldMode: string
  newMode: string
  oldSha: string
  newSha: string
  status: string
  rawPath: string
  rawOld?: string
}

function parseRawZ(buf: string): RawRec[] {
  const out: RawRec[] = []
  let i = 0
  while (i < buf.length) {
    if (buf[i] === "\n") { i++; continue }
    if (buf[i] !== ":") break
    const nul = buf.indexOf("\0", i)
    if (nul < 0) break
    const meta = buf.slice(i + 1, nul)
    const parts = meta.split(" ")
    if (parts.length < 5) break
    const [oldMode = "", newMode = "", oldSha = "", newSha = "", status = ""] = parts
    i = nul + 1
    const isRename = status.startsWith("R") || status.startsWith("C")
    const nul1 = buf.indexOf("\0", i)
    if (nul1 < 0) break
    const firstPath = buf.slice(i, nul1)
    i = nul1 + 1
    if (isRename) {
      const nul2 = buf.indexOf("\0", i)
      if (nul2 < 0) break
      const secondPath = buf.slice(i, nul2)
      i = nul2 + 1
      out.push({ oldMode, newMode, oldSha, newSha, status, rawOld: firstPath, rawPath: secondPath })
    } else {
      out.push({ oldMode, newMode, oldSha, newSha, status, rawPath: firstPath })
    }
  }
  return out
}

type NumStat = { added: number; removed: number; binary: boolean }

function parseNumStatZ(buf: string): Map<string, NumStat> {
  const out = new Map<string, NumStat>()
  let i = 0
  while (i < buf.length) {
    const tab1 = buf.indexOf("\t", i)
    if (tab1 < 0) break
    const aStr = buf.slice(i, tab1)
    const tab2 = buf.indexOf("\t", tab1 + 1)
    if (tab2 < 0) break
    const rStr = buf.slice(tab1 + 1, tab2)
    i = tab2 + 1
    let key: string
    if (buf[i] === "\0") {
      // Rename/copy format: added\tremoved\t\0old\0new\0
      i++
      const nul1 = buf.indexOf("\0", i)
      if (nul1 < 0) break
      const oldP = buf.slice(i, nul1)
      i = nul1 + 1
      const nul2 = buf.indexOf("\0", i)
      if (nul2 < 0) break
      const newP = buf.slice(i, nul2)
      i = nul2 + 1
      key = `${oldP}\0${newP}`
    } else {
      const nul = buf.indexOf("\0", i)
      if (nul < 0) break
      const p = buf.slice(i, nul)
      i = nul + 1
      key = `\0${p}`
    }
    const binary = aStr === "-" || rStr === "-"
    out.set(key, {
      added: binary ? 0 : (Number(aStr) || 0),
      removed: binary ? 0 : (Number(rStr) || 0),
      binary,
    })
  }
  return out
}

function parseCheckAttrZ(buf: string): Map<string, string> {
  const out = new Map<string, string>()
  const parts = buf.split("\0")
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const p = parts[i]!, val = parts[i + 2]!
    if (p) out.set(p, val)
  }
  return out
}

function splitSections(raw: string, sep: string): Map<string, string> {
  const out = new Map<string, string>()
  const marker = `\0${sep}:`
  let pos = raw.indexOf(marker)
  while (pos >= 0) {
    const nameStart = pos + marker.length
    const nameEnd = raw.indexOf("\0", nameStart)
    if (nameEnd < 0) break
    const name = raw.slice(nameStart, nameEnd)
    const next = raw.indexOf(marker, nameEnd + 1)
    const body = next >= 0 ? raw.slice(nameEnd + 1, next) : raw.slice(nameEnd + 1)
    out.set(name, body)
    pos = next
  }
  return out
}

function stateOf(r: RawRec): ChangeFileState {
  if (r.status === "A" || r.status.startsWith("C")) return "added"
  if (r.status === "D") return "deleted"
  if (r.status.startsWith("R")) return "renamed"
  if (r.oldSha === r.newSha && r.oldMode !== r.newMode) return "mode"
  return "changed"
}

function sniffImageHead(b64: string | undefined): string | undefined {
  if (!b64) return undefined
  try {
    const bytes = new Uint8Array(Buffer.from(b64, "base64"))
    if (!bytes.byteLength) return undefined
    const mime = sniff(bytes)
    return mime && ALLOWED_IMAGES.has(mime) ? mime : undefined
  } catch {
    return undefined
  }
}

// --- Summary loading: committed Git views ---

const GIT_SUMMARY_SCRIPT = MERGE_TREE_PREAMBLE + `
W=$(mktemp -d)
cleanup_all() { rm -rf "$W"; cleanup_tmp; }
trap cleanup_all EXIT

git diff --no-ext-diff --no-textconv --no-color -M --raw --no-abbrev -z "$EFF_BASE" "$HEAD" > "$W/raw"
git diff --no-ext-diff --no-textconv --no-color -M --numstat -z "$EFF_BASE" "$HEAD" > "$W/numstat"

# Extract first MAX_FILES records and collect unique blob SHAs & paths without sending huge diffs over SSH.
total=0
exec 3<"$W/raw" 5>"$W/raw_sub" 6>"$W/shas" 7>"$W/old_paths" 8>"$W/new_paths" 9>"$W/del_paths"
while IFS= read -r -d '' meta <&3; do
  [ -n "$meta" ] || continue
  status="\${meta##* }"
  rest="\${meta% *}"
  new_sha="\${rest##* }"; rest="\${rest% *}"
  old_sha="\${rest##* }"; rest="\${rest% *}"
  new_mode="\${rest##* }"; rest="\${rest% *}"
  old_mode="\${rest#:}"
  case "$status" in
    R*|C*)
      IFS= read -r -d '' p1 <&3 || break
      IFS= read -r -d '' p2 <&3 || break
      is_rc=1
      ;;
    *)
      IFS= read -r -d '' p1 <&3 || break
      p2="$p1"
      is_rc=0
      ;;
  esac
  total=$((total + 1))
  if [ "$total" -le "$MAX_FILES" ]; then
    if [ "$is_rc" = "1" ]; then
      printf '%s\\0%s\\0%s\\0' "$meta" "$p1" "$p2" >&5
    else
      printf '%s\\0%s\\0' "$meta" "$p1" >&5
    fi
    if [ "$old_mode" != "160000" ] && [ "$new_mode" != "160000" ]; then
      case "$old_sha" in 0000000000000000000000000000000000000000*) ;; *) printf '%s\\n' "$old_sha" >&6 ;; esac
      case "$new_sha" in 0000000000000000000000000000000000000000*) ;; *) printf '%s\\n' "$new_sha" >&6 ;; esac
      [ "$status" != "A" ] && printf '%s\\0' "$p1" >&7
      if [ "$status" != "D" ]; then printf '%s\\0' "$p2" >&8
      else printf '%s\\0' "$p1" >&9; fi
    fi
  fi
done
exec 3<&- 5>&- 6>&- 7>&- 8>&- 9>&-

# Count total added/removed across all files and keep first MAX_FILES numstat records.
tot_add=0; tot_rem=0; n_num=0
exec 4<"$W/numstat" 5>"$W/num_sub" 6>"$W/bin_paths"
while IFS= read -r -d '' rec <&4; do
  [ -n "$rec" ] || continue
  a="\${rec%%$'\t'*}"
  r_rest="\${rec#*$'\t'}"
  r="\${r_rest%%$'\t'*}"
  p="\${r_rest#*$'\t'}"
  if [ -z "$p" ]; then
    IFS= read -r -d '' op <&4 || break
    IFS= read -r -d '' np <&4 || break
    is_rc=1
  else
    op=""; np="$p"
    is_rc=0
  fi
  n_num=$((n_num + 1))
  if [ "$a" != "-" ] && [ "$r" != "-" ]; then
    tot_add=$((tot_add + a))
    tot_rem=$((tot_rem + r))
  else
    if [ "$n_num" -le "$MAX_FILES" ]; then
      printf '%s\\n' "$np" >&6
      [ -n "$op" ] && printf '%s\\n' "$op" >&6
    fi
  fi
  if [ "$n_num" -le "$MAX_FILES" ]; then
    if [ "$is_rc" = "1" ]; then
      printf '%s\\t%s\\t\\0%s\\0%s\\0' "$a" "$r" "$op" "$np" >&5
    else
      printf '%s\\t%s\\t%s\\0' "$a" "$r" "$np" >&5
    fi
  fi
done
exec 4<&- 5>&- 6>&-

printf '\\0%s:META\\0%s\\t%s\\t%s' "$SEP" "$total" "$tot_add" "$tot_rem"
printf '\\0%s:RAW\\0' "$SEP"; cat "$W/raw_sub"
printf '\\0%s:NUMSTAT\\0' "$SEP"; cat "$W/num_sub"

# Blob sizes
printf '\\0%s:SIZES\\0' "$SEP"
if [ -s "$W/shas" ]; then
  sort -u "$W/shas" > "$W/shas_u"
  git cat-file --batch-check='%(objectname) %(objectsize)' < "$W/shas_u" > "$W/sizes" 2>/dev/null || true
  cat "$W/sizes"
fi

# linguist-generated from HEAD's .gitattributes
printf '\\0%s:ATTRS\\0' "$SEP"
if [ -s "$W/new_paths" ]; then
  (
    export GIT_INDEX_FILE="$W/attrs-index"
    git read-tree "$HEAD" &&
      git check-attr --cached --stdin -z linguist-generated < "$W/new_paths"
  ) 2>/dev/null || true
fi

# Private key block detection across entire old and new files
printf '\\0%s:PRIV_OLD\\0' "$SEP"
if [ -s "$W/old_paths" ] && [ "$EFF_BASE" != "$EMPTY_TREE" ]; then
  xargs -0 -r git grep -a -l -z -E -e '-----BEGIN [A-Z ]{0,40}PRIVATE KEY' "$EFF_BASE" -- < "$W/old_paths" 2>/dev/null || true
fi
printf '\\0%s:PRIV_NEW\\0' "$SEP"
if [ -s "$W/new_paths" ]; then
  xargs -0 -r git grep -a -l -z -E -e '-----BEGIN [A-Z ]{0,40}PRIVATE KEY' "$HEAD" -- < "$W/new_paths" 2>/dev/null || true
fi

# @generated or DO NOT EDIT at the top (first 15 lines / 1024 bytes): pre-filter with git grep, then check top.
printf '\\0%s:GEN_TOP\\0' "$SEP"
check_gen_top() {
  local rev="$1" pfile="$2"
  [ -s "$pfile" ] || return 0
  local hit path
  while IFS= read -r -d '' hit; do
    path="\${hit#*:}"
    if git cat-file blob "$rev:$path" 2>/dev/null | head -n 15 | head -c 1024 | grep -qiE '@generated\\b|do not edit'; then
      printf '%s\\0' "$path"
    fi
  done < <(xargs -0 -r git grep -I -i -l -z -E -e '@generated|DO NOT EDIT' "$rev" -- < "$pfile" 2>/dev/null || true)
}
check_gen_top "$HEAD" "$W/new_paths"
[ "$EFF_BASE" != "$EMPTY_TREE" ] && check_gen_top "$EFF_BASE" "$W/del_paths"

# First 16 bytes (base64) of binary blobs (and rare non-binary GIF/RIFF headers) <= 5 MB for sniff().
printf '\\0%s:HEADS\\0' "$SEP"
: > "$W/head_shas"
if [ -s "$W/bin_paths" ]; then
  # Map binary paths to their blob SHAs from raw_sub
  exec 5<"$W/raw_sub"
  while IFS= read -r -d '' meta <&5; do
    [ -n "$meta" ] || continue
    status="\${meta##* }"
    rest="\${meta% *}"
    new_sha="\${rest##* }"; rest="\${rest% *}"
    old_sha="\${rest##* }"; rest="\${rest% *}"
    new_mode="\${rest##* }"; rest="\${rest% *}"
    old_mode="\${rest#:}"
    case "$status" in
      R*|C*) IFS= read -r -d '' p1 <&5 || break; IFS= read -r -d '' p2 <&5 || break ;;
      *) IFS= read -r -d '' p1 <&5 || break; p2="$p1" ;;
    esac
    [ "$old_mode" = "160000" ] || [ "$new_mode" = "160000" ] && continue
    if grep -Fxq -- "$p2" "$W/bin_paths" || grep -Fxq -- "$p1" "$W/bin_paths"; then
      case "$old_sha" in 0000000000000000000000000000000000000000*) ;; *) printf '%s\\n' "$old_sha" >> "$W/head_shas" ;; esac
      case "$new_sha" in 0000000000000000000000000000000000000000*) ;; *) printf '%s\\n' "$new_sha" >> "$W/head_shas" ;; esac
    fi
  done
  exec 5<&-
fi
# Also catch any crafted GIF/WebP without NUL bytes
if [ -s "$W/new_paths" ]; then
  while IFS= read -r -d '' hit; do
    path="\${hit#*:}"
    sha=$(git rev-parse -q --verify "$HEAD:$path" 2>/dev/null || true)
    [ -n "$sha" ] && printf '%s\\n' "$sha" >> "$W/head_shas"
  done < <(xargs -0 -r git grep -l -z -E -e '^(GIF8[79]a|RIFF)' "$HEAD" -- < "$W/new_paths" 2>/dev/null || true)
fi
if [ -s "$W/head_shas" ] && [ -s "$W/sizes" ]; then
  sort -u "$W/head_shas" | while IFS= read -r sha; do
    [ -n "$sha" ] || continue
    sz=$(awk -v s="$sha" '$1==s{print $2; exit}' "$W/sizes")
    if [ -n "$sz" ] && [ "$sz" -gt 0 ] && [ "$sz" -le "$MAX_IMG" ]; then
      b64=$(git cat-file blob "$sha" 2>/dev/null | head -c 16 | base64 | tr -d '\\r\\n')
      [ -n "$b64" ] && printf '%s %s\\n' "$sha" "$b64"
    fi
  done
fi
`

async function loadGitSummary(
  p: Project,
  questId: string,
  view: string,
  title: string,
  mark: string,
  spec: GitMark,
  note?: string,
): Promise<FullSummary | { err: string }> {
  const cacheKey = `sum:${questId}:${view}:${mark}`
  const hit = cache.get<FullSummary>(cacheKey)
  if (hit) return hit

  const sep = randomBytes(8).toString("hex")
  const need = [spec.b, spec.m, spec.h].filter((s): s is string => !!s && s !== EMPTY_TREE)
  const r = await gitRead(
    p,
    GIT_SUMMARY_SCRIPT,
    {
      BASE: spec.b,
      MERGE_OTHER: spec.m ?? "",
      HEAD: spec.h,
      SEP: sep,
      MAX_FILES: String(MAX_FILES),
      MAX_IMG: String(MAX_IMAGE_BYTES),
      EMPTY_TREE,
    },
    { need },
  )
  if (!r.ok || !r.ready) return { err: r.err || "Could not read changes from Git." }

  const secs = splitSections(r.out, sep)
  const [totalStr = "0", totAddStr = "0", totRemStr = "0"] = (secs.get("META") ?? "").split("\t")
  const total = Number(totalStr) || 0
  let totalAdded = Number(totAddStr) || 0
  let totalRemoved = Number(totRemStr) || 0

  const rawRecs = parseRawZ(secs.get("RAW") ?? "")
  const numStats = parseNumStatZ(secs.get("NUMSTAT") ?? "")

  const sizes = new Map<string, number>()
  for (const line of (secs.get("SIZES") ?? "").split("\n")) {
    const sp = line.indexOf(" ")
    if (sp > 0) sizes.set(line.slice(0, sp), Number(line.slice(sp + 1)) || 0)
  }

  const attrs = parseCheckAttrZ(secs.get("ATTRS") ?? "")
  const privOld = new Set<string>()
  for (const item of (secs.get("PRIV_OLD") ?? "").split("\0")) {
    const c = item.indexOf(":")
    if (c > 0) privOld.add(item.slice(c + 1))
  }
  const privNew = new Set<string>()
  for (const item of (secs.get("PRIV_NEW") ?? "").split("\0")) {
    const c = item.indexOf(":")
    if (c > 0) privNew.add(item.slice(c + 1))
  }
  const genTop = new Set((secs.get("GEN_TOP") ?? "").split("\0").filter(Boolean))

  const heads = new Map<string, string>()
  for (const line of (secs.get("HEADS") ?? "").split("\n")) {
    const sp = line.indexOf(" ")
    if (sp > 0) heads.set(line.slice(0, sp), line.slice(sp + 1))
  }

  const entries: FileEntry[] = []
  const files: ChangeFile[] = []
  const byShown = new Map<string, FileEntry>()

  for (let i = 0; i < rawRecs.length; i++) {
    if ((i & 127) === 0) await maybeYield()
    const rec = rawRecs[i]!
    const st = stateOf(rec)
    const ns = numStats.get(`${rec.rawOld ?? ""}\0${rec.rawPath}`) ?? { added: 0, removed: 0, binary: false }
    const oldSize = ZERO_SHA_RE.test(rec.oldSha) ? 0 : (sizes.get(rec.oldSha) ?? 0)
    const newSize = ZERO_SHA_RE.test(rec.newSha) ? 0 : (sizes.get(rec.newSha) ?? 0)

    const isSub = rec.oldMode === "160000" || rec.newMode === "160000"
    const hiddenByName = isSecretPath(rec.rawPath) || (rec.rawOld ? isSecretPath(rec.rawOld) : false)
    const hiddenByKey = privNew.has(rec.rawPath) || privOld.has(rec.rawOld ?? rec.rawPath)

    let kind: ChangeFileKind
    if (isSub) {
      kind = "submodule"
    } else if (hiddenByName || hiddenByKey) {
      kind = "hidden"
      // Remove hidden file line counts from totals so even line counts of secret files are not leaked.
      totalAdded = Math.max(0, totalAdded - ns.added)
      totalRemoved = Math.max(0, totalRemoved - ns.removed)
    } else {
      const newImg = !ZERO_SHA_RE.test(rec.newSha) && newSize <= MAX_IMAGE_BYTES ? sniffImageHead(heads.get(rec.newSha)) : undefined
      const oldImg = !ZERO_SHA_RE.test(rec.oldSha) && oldSize <= MAX_IMAGE_BYTES ? sniffImageHead(heads.get(rec.oldSha)) : undefined
      if (st === "deleted" ? !!oldImg : (!!newImg || (ns.binary && !!oldImg && st !== "added"))) {
        kind = "image"
      } else if (ns.binary) {
        kind = "binary"
      } else {
        kind = "text"
      }
    }

    const shownPath = scrubPath(rec.rawPath)
    const shownOld = rec.rawOld ? scrubPath(rec.rawOld) : undefined
    const added = kind === "text" ? ns.added : 0
    const removed = kind === "text" ? ns.removed : 0

    const attr = attrs.get(rec.rawPath)
    const generated =
      attr === "false" || attr === "unset"
        ? false
        : attr === "true" || attr === "set" || isGeneratedPath(rec.rawPath) || genTop.has(rec.rawPath)
    const large = kind === "text" && added + removed > LARGE_LINES
    const test = isTestPath(rec.rawPath)
    const size = kind === "hidden" || kind === "submodule" ? undefined : (st === "deleted" ? oldSize : newSize)

    const cf: ChangeFile = {
      path: shownPath,
      ...(shownOld ? { old: shownOld } : {}),
      state: st,
      added,
      removed,
      kind,
      ...(generated ? { generated: true } : {}),
      ...(large ? { large: true } : {}),
      ...(test ? { test: true } : {}),
      ...(size !== undefined ? { size } : {}),
    }

    const entry: FileEntry = {
      file: cf,
      rawPath: rec.rawPath,
      rawOld: rec.rawOld,
      oldMode: rec.oldMode,
      newMode: rec.newMode,
      oldSha: rec.oldSha,
      newSha: rec.newSha,
      oldSize,
      newSize,
    }
    entries.push(entry)
    files.push(cf)
    if (!byShown.has(shownPath)) byShown.set(shownPath, entry)
  }

  const summary: ChangesSummary = {
    view,
    title,
    mark,
    ...(note ? { note } : {}),
    files,
    total,
    added: totalAdded,
    removed: totalRemoved,
    ...(total > files.length ? { more: true } : {}),
  }

  const full: FullSummary = { summary, entries, byShown }
  cache.set(cacheKey, full, Buffer.byteLength(JSON.stringify(summary)) + entries.length * 160)
  return full
}

// --- Summary loading: uncommitted worktree view (`open-<n>`) ---

const OPEN_SUMMARY_SCRIPT = WORKTREE_LOCATE + `
W=$(mktemp -d)
trap 'rm -rf "$W"' EXIT

WT_HEAD=$(git -C "$real_w" rev-parse -q --verify HEAD 2>/dev/null || echo "$EMPTY_TREE")
git -C "$real_w" diff --no-ext-diff --no-textconv --no-color -M --raw --no-abbrev -z "$WT_HEAD" > "$W/raw"
git -C "$real_w" diff --no-ext-diff --no-textconv --no-color -M --numstat -z "$WT_HEAD" > "$W/numstat"
git -C "$real_w" ls-files --others --exclude-standard -z > "$W/untracked"

total=0
: > "$W/raw_sub"
: > "$W/old_shas"
: > "$W/old_paths"
: > "$W/new_paths"
: > "$W/del_paths"
: > "$W/untracked_sub"

exec 3<"$W/raw"
while IFS= read -r -d '' meta <&3; do
  [ -n "$meta" ] || continue
  status="\${meta##* }"
  rest="\${meta% *}"
  new_sha="\${rest##* }"; rest="\${rest% *}"
  old_sha="\${rest##* }"; rest="\${rest% *}"
  new_mode="\${rest##* }"; rest="\${rest% *}"
  old_mode="\${rest#:}"
  case "$status" in
    R*|C*) IFS= read -r -d '' p1 <&3 || break; IFS= read -r -d '' p2 <&3 || break; is_rc=1 ;;
    *) IFS= read -r -d '' p1 <&3 || break; p2="$p1"; is_rc=0 ;;
  esac
  total=$((total + 1))
  if [ "$total" -le "$MAX_FILES" ]; then
    if [ "$is_rc" = "1" ]; then printf '%s\\0%s\\0%s\\0' "$meta" "$p1" "$p2" >> "$W/raw_sub"
    else printf '%s\\0%s\\0' "$meta" "$p1" >> "$W/raw_sub"; fi
    if [ "$old_mode" != "160000" ] && [ "$new_mode" != "160000" ]; then
      case "$old_sha" in 0000000000000000000000000000000000000000*) ;; *) printf '%s\\n' "$old_sha" >> "$W/old_shas" ;; esac
      if [ "$status" != "A" ]; then printf '%s\\0' "$p1" >> "$W/old_paths"; fi
      if [ "$status" != "D" ]; then printf '%s\\0' "$p2" >> "$W/new_paths"
      else printf '%s\\0' "$p1" >> "$W/del_paths"; fi
    fi
  fi
done
exec 3<&-

tot_add=0; tot_rem=0; n_num=0
: > "$W/num_sub"
: > "$W/bin_paths"
exec 4<"$W/numstat"
while IFS= read -r -d '' rec <&4; do
  [ -n "$rec" ] || continue
  a="\${rec%%$'\t'*}"; r_rest="\${rec#*$'\t'}"; r="\${r_rest%%$'\t'*}"; p="\${r_rest#*$'\t'}"
  if [ -z "$p" ]; then
    IFS= read -r -d '' op <&4 || break; IFS= read -r -d '' np <&4 || break; is_rc=1
  else
    op=""; np="$p"; is_rc=0
  fi
  n_num=$((n_num + 1))
  if [ "$a" != "-" ] && [ "$r" != "-" ]; then
    tot_add=$((tot_add + a)); tot_rem=$((tot_rem + r))
  elif [ "$n_num" -le "$MAX_FILES" ]; then
    printf '%s\\n' "$np" >> "$W/bin_paths"
    [ -n "$op" ] && printf '%s\\n' "$op" >> "$W/bin_paths"
  fi
  if [ "$n_num" -le "$MAX_FILES" ]; then
    if [ "$is_rc" = "1" ]; then printf '%s\\t%s\\t\\0%s\\0%s\\0' "$a" "$r" "$op" "$np" >> "$W/num_sub"
    else printf '%s\\t%s\\t%s\\0' "$a" "$r" "$np" >> "$W/num_sub"; fi
  fi
done
exec 4<&-

# Untracked files (never follow symlinks out of worktree)
: > "$W/wt_meta"
exec 6<"$W/untracked"
while IFS= read -r -d '' up <&6; do
  [ -n "$up" ] || continue
  kind=$(safe_wt_file "$up") || continue
  total=$((total + 1))
  if [ "$total" -le "$MAX_FILES" ]; then
    printf '%s\\0' "$up" >> "$W/untracked_sub"
    printf '%s\\0' "$up" >> "$W/new_paths"
    if [ "$kind" = "symlink" ]; then
      tot_add=$((tot_add + 1))
      printf 'U\\t%s\\t0\\t1\\t0\\t0\\t1\\t0\\t\\0' "$up" >> "$W/wt_meta"
    else
      full="$real_w/$up"
      sz=$(stat -c '%s' -- "$full" 2>/dev/null || echo 0)
      raw_n=$(head -c 8192 -- "$full" 2>/dev/null | wc -c)
      no0_n=$(head -c 8192 -- "$full" 2>/dev/null | tr -d '\\0' | wc -c)
      is_bin=0
      [ "$raw_n" != "$no0_n" ] && is_bin=1
      has_priv=0
      grep -a -q -E -e '-----BEGIN [A-Z ]{0,40}PRIVATE KEY' -- "$full" 2>/dev/null && has_priv=1
      gen_t=0
      lines=0
      b64=""
      if [ "$is_bin" = "0" ]; then
        head -n 15 -- "$full" 2>/dev/null | head -c 1024 | grep -qiE '@generated\\b|do not edit' && gen_t=1
        if [ "$sz" -gt 0 ]; then
          lines=$(wc -l < "$full" 2>/dev/null || echo 0)
          lastc=$(tail -c 1 -- "$full" 2>/dev/null | od -An -tx1 | tr -d ' \\n')
          [ "$lastc" != "0a" ] && lines=$((lines + 1))
        fi
        tot_add=$((tot_add + lines))
      fi
      if [ "$sz" -gt 0 ] && [ "$sz" -le "$MAX_IMG" ]; then
        if [ "$is_bin" = "1" ] || head -c 16 -- "$full" 2>/dev/null | grep -qE '^(GIF8[79]a|RIFF)'; then
          b64=$(head -c 16 -- "$full" 2>/dev/null | base64 | tr -d '\\r\\n')
        fi
      fi
      printf 'U\\t%s\\t%s\\t%s\\t%s\\t%s\\t0\\t%s\\t%s\\0' "$up" "$sz" "$lines" "$is_bin" "$has_priv" "$gen_t" "$b64" >> "$W/wt_meta"
    fi
  fi
done
exec 6<&-

# Inspect tracked working-tree files safely (size, priv, gen_top, image head)
exec 7<"$W/raw_sub"
while IFS= read -r -d '' meta <&7; do
  [ -n "$meta" ] || continue
  status="\${meta##* }"
  rest="\${meta% *}"
  new_sha="\${rest##* }"; rest="\${rest% *}"
  old_sha="\${rest##* }"; rest="\${rest% *}"
  new_mode="\${rest##* }"; rest="\${rest% *}"
  old_mode="\${rest#:}"
  case "$status" in
    R*|C*) IFS= read -r -d '' p1 <&7 || break; IFS= read -r -d '' p2 <&7 || break ;;
    *) IFS= read -r -d '' p1 <&7 || break; p2="$p1" ;;
  esac
  [ "$old_mode" = "160000" ] || [ "$new_mode" = "160000" ] && continue
  [ "$status" = "D" ] && continue
  kind=$(safe_wt_file "$p2") || continue
  if [ "$kind" = "symlink" ]; then
    printf 'T\\t%s\\t0\\t0\\t0\\t1\\t\\0' "$p2" >> "$W/wt_meta"
  else
    full="$real_w/$p2"
    sz=$(stat -c '%s' -- "$full" 2>/dev/null || echo 0)
    has_priv=0
    grep -a -q -E -e '-----BEGIN [A-Z ]{0,40}PRIVATE KEY' -- "$full" 2>/dev/null && has_priv=1
    gen_t=0
    head -n 15 -- "$full" 2>/dev/null | head -c 1024 | grep -qiE '@generated\\b|do not edit' && gen_t=1
    b64=""
    if [ "$sz" -gt 0 ] && [ "$sz" -le "$MAX_IMG" ]; then
      if grep -Fxq -- "$p2" "$W/bin_paths" || head -c 16 -- "$full" 2>/dev/null | grep -qE '^(GIF8[79]a|RIFF)'; then
        b64=$(head -c 16 -- "$full" 2>/dev/null | base64 | tr -d '\\r\\n')
      fi
    fi
    printf 'T\\t%s\\t%s\\t%s\\t%s\\t0\\t%s\\0' "$p2" "$sz" "$has_priv" "$gen_t" "$b64" >> "$W/wt_meta"
  fi
done
exec 7<&-

printf '\\0%s:META\\0%s\\t%s\\t%s\\t%s' "$SEP" "$WT_HEAD" "$total" "$tot_add" "$tot_rem"
printf '\\0%s:RAW\\0' "$SEP"; cat "$W/raw_sub"
printf '\\0%s:NUMSTAT\\0' "$SEP"; cat "$W/num_sub"
printf '\\0%s:WT\\0' "$SEP"; cat "$W/wt_meta"

printf '\\0%s:SIZES\\0' "$SEP"
if [ -s "$W/old_shas" ]; then
  sort -u "$W/old_shas" > "$W/old_shas_u"
  git -C "$real_w" cat-file --batch-check='%(objectname) %(objectsize)' < "$W/old_shas_u" > "$W/sizes" 2>/dev/null || true
  cat "$W/sizes"
fi

printf '\\0%s:ATTRS\\0' "$SEP"
if [ -s "$W/new_paths" ]; then
  git -C "$real_w" check-attr --stdin -z linguist-generated < "$W/new_paths" 2>/dev/null || true
fi

printf '\\0%s:PRIV_OLD\\0' "$SEP"
if [ -s "$W/old_paths" ] && [ "$WT_HEAD" != "$EMPTY_TREE" ]; then
  xargs -0 -r git -C "$real_w" grep -a -l -z -E -e '-----BEGIN [A-Z ]{0,40}PRIVATE KEY' "$WT_HEAD" -- < "$W/old_paths" 2>/dev/null || true
fi

printf '\\0%s:OLD_HEADS\\0' "$SEP"
if [ -s "$W/bin_paths" ] && [ -s "$W/sizes" ]; then
  exec 8<"$W/raw_sub"
  while IFS= read -r -d '' meta <&8; do
    [ -n "$meta" ] || continue
    status="\${meta##* }"
    rest="\${meta% *}"
    new_sha="\${rest##* }"; rest="\${rest% *}"
    old_sha="\${rest##* }"; rest="\${rest% *}"
    new_mode="\${rest##* }"; rest="\${rest% *}"
    old_mode="\${rest#:}"
    case "$status" in
      R*|C*) IFS= read -r -d '' p1 <&8 || break; IFS= read -r -d '' p2 <&8 || break ;;
      *) IFS= read -r -d '' p1 <&8 || break; p2="$p1" ;;
    esac
    [ "$old_mode" = "160000" ] || [ "$new_mode" = "160000" ] && continue
    case "$old_sha" in 0000000000000000000000000000000000000000*) continue ;; esac
    if grep -Fxq -- "$p1" "$W/bin_paths" || grep -Fxq -- "$p2" "$W/bin_paths"; then
      sz=$(awk -v s="$old_sha" '$1==s{print $2; exit}' "$W/sizes")
      if [ -n "$sz" ] && [ "$sz" -gt 0 ] && [ "$sz" -le "$MAX_IMG" ]; then
        b64=$(git -C "$real_w" cat-file blob "$old_sha" 2>/dev/null | head -c 16 | base64 | tr -d '\\r\\n')
        [ -n "$b64" ] && printf '%s %s\\n' "$old_sha" "$b64"
      fi
    fi
  done
  exec 8<&-
fi
`

async function loadOpenSummary(
  p: Project,
  questId: string,
  view: string,
  title: string,
  t: TaskDoc,
  server: Server,
  expectedMark?: string,
): Promise<FullSummary | { err: string }> {
  const sep = randomBytes(8).toString("hex")
  const r = await withOpenSlot(p.id, () =>
    run(
      server,
      OPEN_SUMMARY_SCRIPT,
      {
        ID: p.id,
        BRANCH: t.run!.branch!,
        SEP: sep,
        MAX_FILES: String(MAX_FILES),
        MAX_IMG: String(MAX_IMAGE_BYTES),
        EMPTY_TREE,
      },
      "",
      OPEN_TIMEOUT_MS,
    ),
  )
  if (!r.ok) return { err: r.err || "Could not read uncommitted changes." }
  if (/^@nowt$/m.test(r.out)) {
    const emptyMark = expectedMark ?? signMark(questId, view, { k: "e" })
    const summary: ChangesSummary = {
      view,
      title,
      mark: emptyMark,
      open: true,
      note: "The builder's working folder is not ready yet.",
      files: [],
      total: 0,
      added: 0,
      removed: 0,
    }
    return { summary, entries: [], byShown: new Map() }
  }

  const secs = splitSections(r.out, sep)
  const [wtHead = EMPTY_TREE, totalStr = "0", totAddStr = "0", totRemStr = "0"] = (secs.get("META") ?? "").split("\t")
  const total = Number(totalStr) || 0
  let totalAdded = Number(totAddStr) || 0
  let totalRemoved = Number(totRemStr) || 0

  const rawRecs = parseRawZ(secs.get("RAW") ?? "")
  const numStats = parseNumStatZ(secs.get("NUMSTAT") ?? "")
  const attrs = parseCheckAttrZ(secs.get("ATTRS") ?? "")

  const oldSizes = new Map<string, number>()
  for (const line of (secs.get("SIZES") ?? "").split("\n")) {
    const sp = line.indexOf(" ")
    if (sp > 0) oldSizes.set(line.slice(0, sp), Number(line.slice(sp + 1)) || 0)
  }
  const oldHeads = new Map<string, string>()
  for (const line of (secs.get("OLD_HEADS") ?? "").split("\n")) {
    const sp = line.indexOf(" ")
    if (sp > 0) oldHeads.set(line.slice(0, sp), line.slice(sp + 1))
  }
  const privOld = new Set<string>()
  for (const item of (secs.get("PRIV_OLD") ?? "").split("\0")) {
    const c = item.indexOf(":")
    if (c > 0) privOld.add(item.slice(c + 1))
  }

  type WtTracked = { size: number; priv: boolean; genTop: boolean; symlink: boolean; b64: string }
  type WtUntracked = { path: string; size: number; lines: number; binary: boolean; priv: boolean; symlink: boolean; genTop: boolean; b64: string }
  const wtTracked = new Map<string, WtTracked>()
  const wtUntracked: WtUntracked[] = []

  for (const rec of (secs.get("WT") ?? "").split("\0")) {
    if (!rec) continue
    const f = rec.split("\t")
    if (f[0] === "T") {
      wtTracked.set(f[1]!, {
        size: Number(f[2]) || 0,
        priv: f[3] === "1",
        genTop: f[4] === "1",
        symlink: f[5] === "1",
        b64: f[6] ?? "",
      })
    } else if (f[0] === "U") {
      wtUntracked.push({
        path: f[1]!,
        size: Number(f[2]) || 0,
        lines: Number(f[3]) || 0,
        binary: f[4] === "1",
        priv: f[5] === "1",
        symlink: f[6] === "1",
        genTop: f[7] === "1",
        b64: f[8] ?? "",
      })
    }
  }

  const entries: FileEntry[] = []
  const files: ChangeFile[] = []
  const byShown = new Map<string, FileEntry>()
  const stampHash = createHash("sha256").update(wtHead)

  for (let i = 0; i < rawRecs.length; i++) {
    if ((i & 127) === 0) await maybeYield()
    const rec = rawRecs[i]!
    const st = stateOf(rec)
    const ns = numStats.get(`${rec.rawOld ?? ""}\0${rec.rawPath}`) ?? { added: 0, removed: 0, binary: false }
    const wtInfo = wtTracked.get(rec.rawPath)
    const oldSize = ZERO_SHA_RE.test(rec.oldSha) ? 0 : (oldSizes.get(rec.oldSha) ?? 0)
    const newSize = st === "deleted" ? 0 : (wtInfo?.size ?? 0)

    const isSub = rec.oldMode === "160000" || rec.newMode === "160000"
    const hiddenByName = isSecretPath(rec.rawPath) || (rec.rawOld ? isSecretPath(rec.rawOld) : false)
    const hiddenByKey = !!wtInfo?.priv || privOld.has(rec.rawOld ?? rec.rawPath)

    let kind: ChangeFileKind
    if (isSub) {
      kind = "submodule"
    } else if (hiddenByName || hiddenByKey) {
      kind = "hidden"
      totalAdded = Math.max(0, totalAdded - ns.added)
      totalRemoved = Math.max(0, totalRemoved - ns.removed)
    } else {
      const newImg = st !== "deleted" && !wtInfo?.symlink && newSize <= MAX_IMAGE_BYTES ? sniffImageHead(wtInfo?.b64) : undefined
      const oldImg = !ZERO_SHA_RE.test(rec.oldSha) && oldSize <= MAX_IMAGE_BYTES ? sniffImageHead(oldHeads.get(rec.oldSha)) : undefined
      if (st === "deleted" ? !!oldImg : (!!newImg || (ns.binary && !!oldImg && st !== "added"))) kind = "image"
      else if (ns.binary) kind = "binary"
      else kind = "text"
    }

    const shownPath = scrubPath(rec.rawPath)
    const shownOld = rec.rawOld ? scrubPath(rec.rawOld) : undefined
    const added = kind === "text" ? ns.added : 0
    const removed = kind === "text" ? ns.removed : 0
    const attr = attrs.get(rec.rawPath)
    const generated =
      attr === "false" || attr === "unset"
        ? false
        : attr === "true" || attr === "set" || isGeneratedPath(rec.rawPath) || !!wtInfo?.genTop
    const large = kind === "text" && added + removed > LARGE_LINES
    const test = isTestPath(rec.rawPath)
    const size = kind === "hidden" || kind === "submodule" ? undefined : (st === "deleted" ? oldSize : newSize)

    const cf: ChangeFile = {
      path: shownPath,
      ...(shownOld ? { old: shownOld } : {}),
      state: st,
      added,
      removed,
      kind,
      ...(generated ? { generated: true } : {}),
      ...(large ? { large: true } : {}),
      ...(test ? { test: true } : {}),
      ...(size !== undefined ? { size } : {}),
    }
    const entry: FileEntry = {
      file: cf,
      rawPath: rec.rawPath,
      rawOld: rec.rawOld,
      oldMode: rec.oldMode,
      newMode: rec.newMode,
      oldSha: rec.oldSha,
      newSha: rec.newSha,
      oldSize,
      newSize,
      symlink: wtInfo?.symlink,
    }
    entries.push(entry)
    files.push(cf)
    if (!byShown.has(shownPath)) byShown.set(shownPath, entry)
    stampHash.update(`\0T:${rec.rawPath}:${st}:${newSize}:${added}:${removed}`)
  }

  for (let i = 0; i < wtUntracked.length; i++) {
    if ((i & 127) === 0) await maybeYield()
    const u = wtUntracked[i]!
    const hidden = isSecretPath(u.path) || u.priv
    let kind: ChangeFileKind
    if (hidden) {
      kind = "hidden"
      totalAdded = Math.max(0, totalAdded - u.lines)
    } else if (!u.symlink && u.size <= MAX_IMAGE_BYTES && sniffImageHead(u.b64)) {
      kind = "image"
    } else if (u.binary) {
      kind = "binary"
    } else {
      kind = "text"
    }
    const shownPath = scrubPath(u.path)
    const added = kind === "text" ? u.lines : 0
    const attr = attrs.get(u.path)
    const generated =
      attr === "false" || attr === "unset"
        ? false
        : attr === "true" || attr === "set" || isGeneratedPath(u.path) || u.genTop
    const large = kind === "text" && added > LARGE_LINES
    const test = isTestPath(u.path)
    const size = kind === "hidden" ? undefined : u.size

    const cf: ChangeFile = {
      path: shownPath,
      state: "added",
      added,
      removed: 0,
      kind,
      ...(generated ? { generated: true } : {}),
      ...(large ? { large: true } : {}),
      ...(test ? { test: true } : {}),
      ...(size !== undefined ? { size } : {}),
    }
    const entry: FileEntry = {
      file: cf,
      rawPath: u.path,
      oldMode: "000000",
      newMode: u.symlink ? "120000" : "100644",
      oldSha: "0".repeat(40),
      newSha: "0".repeat(40),
      oldSize: 0,
      newSize: u.size,
      untracked: true,
      symlink: u.symlink,
    }
    entries.push(entry)
    files.push(cf)
    if (!byShown.has(shownPath)) byShown.set(shownPath, entry)
    stampHash.update(`\0U:${u.path}:${u.size}:${added}`)
  }

  const mark = expectedMark ?? signMark(questId, view, {
    k: "o",
    s: server.id,
    br: t.run!.branch!,
    h: isValidRev(wtHead) ? wtHead : EMPTY_TREE,
    st: stampHash.digest("base64url").slice(0, 12),
  })

  const summary: ChangesSummary = {
    view,
    title,
    mark,
    open: true,
    files,
    total,
    added: totalAdded,
    removed: totalRemoved,
    ...(total > files.length ? { more: true } : {}),
  }
  const full: FullSummary = { summary, entries, byShown }
  // Remember briefly for immediate /file, /text, /image calls using this mark.
  cache.set(`sum:${questId}:${view}:${mark}`, full, Buffer.byteLength(JSON.stringify(summary)) + entries.length * 160)
  return full
}

// --- Unified patch building, scrubbing & part pagination ---

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/

function buildGitFileHeader(entry: FileEntry): string[] {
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

type ParsedPart = {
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
async function formatGitPatchPart(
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
async function formatUntrackedPatchPart(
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

// --- Server scripts for /file, /text, /image ---

const GIT_FILE_PATCH_SCRIPT = MERGE_TREE_PREAMBLE + `
args=(diff --no-ext-diff --no-textconv --no-color -M "$EFF_BASE" "$HEAD" --)
if [ -n "\${OLD_PATH:-}" ] && [ "$OLD_PATH" != "$FILE_PATH" ]; then
  args+=("$OLD_PATH" "$FILE_PATH")
else
  args+=("$FILE_PATH")
fi
if [ "\${SKIP:-0}" -gt 0 ]; then
  git "\${args[@]}" | tail -n "+$((SKIP + 1))" | head -n "$LIMIT_LINES" | head -c "$LIMIT_BYTES"
else
  git "\${args[@]}" | head -n "$LIMIT_LINES" | head -c "$LIMIT_BYTES"
fi
`

const GIT_FILE_TEXT_SCRIPT = MERGE_TREE_PREAMBLE + `
read_side() {
  local rev="$1" p="$2" tag="$3"
  [ -n "$p" ] || return 0
  [ "$rev" = "$EMPTY_TREE" ] && return 0
  local sz
  sz=$(git cat-file -s "$rev:$p" 2>/dev/null || echo "")
  [ -n "$sz" ] || return 0
  if [ "$sz" -gt "$MAX_WHOLE" ]; then
    printf '\\0%s:%s_BIG\\0' "$SEP" "$tag"
    return 0
  fi
  printf '\\0%s:%s\\0' "$SEP" "$tag"
  git cat-file blob "$rev:$p" 2>/dev/null | head -c "$MAX_WHOLE"
}
read_side "$EFF_BASE" "\${OLD_PATH:-}" "OLD"
read_side "$HEAD" "\${NEW_PATH:-}" "NEW"
`

const GIT_FILE_IMAGE_SCRIPT = MERGE_TREE_PREAMBLE + `
rev="$HEAD"
[ "$SIDE" = "old" ] && rev="$EFF_BASE"
[ "$rev" = "$EMPTY_TREE" ] && exit 0
sz=$(git cat-file -s "$rev:$FILE_PATH" 2>/dev/null || echo "")
[ -n "$sz" ] || exit 0
if [ "$sz" -gt "$MAX_IMG" ]; then
  echo @toobig
  exit 0
fi
echo @img
git cat-file blob "$rev:$FILE_PATH" 2>/dev/null | head -c "$((MAX_IMG + 1))" | base64 | tr -d '\\r\\n'
`

const OPEN_TRACKED_PATCH_SCRIPT = WORKTREE_LOCATE + `
args=(-C "$real_w" diff --no-ext-diff --no-textconv --no-color -M "$WT_HEAD" --)
if [ -n "\${OLD_PATH:-}" ] && [ "$OLD_PATH" != "$FILE_PATH" ]; then
  args+=("$OLD_PATH" "$FILE_PATH")
else
  args+=("$FILE_PATH")
fi
if [ "\${SKIP:-0}" -gt 0 ]; then
  git "\${args[@]}" | tail -n "+$((SKIP + 1))" | head -n "$LIMIT_LINES" | head -c "$LIMIT_BYTES"
else
  git "\${args[@]}" | head -n "$LIMIT_LINES" | head -c "$LIMIT_BYTES"
fi
`

const OPEN_UNTRACKED_PATCH_SCRIPT = WORKTREE_LOCATE + `
kind=$(safe_wt_file "$FILE_PATH") || { echo @nope; exit 0; }
full="$real_w/$FILE_PATH"
if [ "$kind" = "symlink" ]; then
  printf '@sym\\n'
  readlink -- "$full"
  exit 0
fi
lastc=$(tail -c 1 -- "$full" 2>/dev/null | od -An -tx1 | tr -d ' \\n')
printf '@nl %s\\n@body\\n' "$([ "$lastc" = "0a" ] && echo 1 || echo 0)"
if [ "\${SKIP:-0}" -gt 0 ]; then
  tail -n "+$((SKIP + 1))" -- "$full" | head -n "$LIMIT_LINES" | head -c "$LIMIT_BYTES"
else
  head -n "$LIMIT_LINES" -- "$full" | head -c "$LIMIT_BYTES"
fi
`

const OPEN_TEXT_SCRIPT = WORKTREE_LOCATE + `
if [ -n "\${OLD_PATH:-}" ] && [ "$WT_HEAD" != "$EMPTY_TREE" ]; then
  sz=$(git -C "$real_w" cat-file -s "$WT_HEAD:$OLD_PATH" 2>/dev/null || echo "")
  if [ -n "$sz" ]; then
    if [ "$sz" -gt "$MAX_WHOLE" ]; then
      printf '\\0%s:OLD_BIG\\0' "$SEP"
    else
      printf '\\0%s:OLD\\0' "$SEP"
      git -C "$real_w" cat-file blob "$WT_HEAD:$OLD_PATH" 2>/dev/null | head -c "$MAX_WHOLE"
    fi
  fi
fi
if [ -n "\${NEW_PATH:-}" ]; then
  kind=$(safe_wt_file "$NEW_PATH") || { printf '\\0%s:ESC\\0' "$SEP"; exit 0; }
  full="$real_w/$NEW_PATH"
  if [ "$kind" = "symlink" ]; then
    printf '\\0%s:NEW\\0' "$SEP"
    readlink -- "$full"
  else
    sz=$(stat -c '%s' -- "$full" 2>/dev/null || echo 0)
    if [ "$sz" -gt "$MAX_WHOLE" ]; then
      printf '\\0%s:NEW_BIG\\0' "$SEP"
    else
      printf '\\0%s:NEW\\0' "$SEP"
      head -c "$MAX_WHOLE" -- "$full"
    fi
  fi
fi
`

const OPEN_IMAGE_SCRIPT = WORKTREE_LOCATE + `
if [ "$SIDE" = "old" ]; then
  [ "$WT_HEAD" = "$EMPTY_TREE" ] && exit 0
  sz=$(git -C "$real_w" cat-file -s "$WT_HEAD:$FILE_PATH" 2>/dev/null || echo "")
  [ -n "$sz" ] || exit 0
  [ "$sz" -gt "$MAX_IMG" ] && { echo @toobig; exit 0; }
  echo @img
  git -C "$real_w" cat-file blob "$WT_HEAD:$FILE_PATH" 2>/dev/null | head -c "$((MAX_IMG + 1))" | base64 | tr -d '\\r\\n'
else
  kind=$(safe_wt_file "$FILE_PATH") || exit 0
  [ "$kind" = "file" ] || exit 0
  full="$real_w/$FILE_PATH"
  sz=$(stat -c '%s' -- "$full" 2>/dev/null || echo 0)
  [ "$sz" -gt "$MAX_IMG" ] && { echo @toobig; exit 0; }
  echo @img
  head -c "$((MAX_IMG + 1))" -- "$full" | base64 | tr -d '\\r\\n'
fi
`

// --- Response helpers ---

const jsonRes = (data: unknown, status = 200) => Response.json(data, { status, headers: NO_STORE })
const wrong = (status: number, why: string, extra: Record<string, string> = {}) =>
  Response.json({ wrong: why }, { status, headers: { ...NO_STORE, ...extra } })
const notFound = () => wrong(404, "Nothing here.")

function imageResponse(bytes: Uint8Array, mime: string, path: string): Response {
  const safeName = baseName(path).replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 200).toWellFormed() || "image"
  const name = encodeURIComponent(safeName).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16)}`)
  return new Response(bytes as BodyInit, {
    status: 200,
    headers: {
      "content-type": mime,
      "content-disposition": `inline; filename*=UTF-8''${name}`,
      "content-security-policy": "default-src 'none'; img-src 'self'; media-src 'self'; sandbox",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    },
  })
}

function parsePart(raw: string | null): { skip: number; oldLine: number; newLine: number } | null {
  if (!raw || raw === "0") return { skip: 0, oldLine: 0, newLine: 0 }
  const m = PART_RE.exec(raw)
  if (!m) return null
  return { skip: Number(m[1]), oldLine: Number(m[2]), newLine: Number(m[3]) }
}

// --- Load summary for a verified mark (for /file, /text, /image) ---

async function summaryForMark(
  p: Project,
  q: QuestDoc,
  tasks: TaskDoc[],
  view: string,
  mark: string,
  data: MarkData,
): Promise<FullSummary | undefined> {
  const cached = cache.get<FullSummary>(`sum:${q.id}:${view}:${mark}`)
  if (cached) return cached
  if (data.k === "e") return undefined
  if (data.k === "g") {
    const res = await loadGitSummary(p, q.id, view, view, mark, data)
    return "err" in res ? undefined : res
  }
  const om = VIEW_OPEN_RE.exec(view)
  if (!om) return undefined
  const t = tasks.find(x => x.n === Number(om[1]))
  if (!t || !isRunningBuilder(q, t) || t.run?.server !== data.s || t.run?.branch !== data.br) return undefined
  const server = openServerFor(t)
  if (!server) return undefined
  const res = await loadOpenSummary(p, q.id, view, view, t, server, mark)
  return "err" in res ? undefined : res
}

// --- Main route handler ---

/**
 * Handles `/changes/<questId>/...` requests:
 * - GET only, owner only (guests and wrong ids get the exact same 404, no session gets 401), no-store, per-user rate limit.
 * - Routes:
 *   - `/changes/<questId>/views`
 *   - `/changes/<questId>/<view>`
 *   - `/changes/<questId>/<view>/file?mark=&path=&part=`
 *   - `/changes/<questId>/<view>/text?mark=&path=`
 *   - `/changes/<questId>/<view>/image?mark=&path=&side=old|new`
 */
export async function changesRoute(r: Request, url: URL, me: Me | undefined): Promise<Response> {
  if (!me) return wrong(401, "Sign in first.")
  if (!me.owner) return notFound()
  if (r.method !== "GET") return wrong(405, "Only GET is allowed here.", { allow: "GET" })
  if (tooMany(`changes ${me.id}`, RATE_LIMIT)) return wrong(429, "Too many requests. Wait a moment.", { "retry-after": "60" })

  const parts = url.pathname.split("/")
  if (parts[1] !== "changes" || parts.length < 4 || parts.length > 5) return notFound()
  const questId = parts[2] ?? ""
  const second = parts[3] ?? ""
  const third = parts[4]
  if (!QUEST_ID_RE.test(questId) || !second) return notFound()

  const q = get("quest", questId) as QuestDoc | undefined
  const p = q ? get("project", q.project) : undefined
  if (!q || !p) return notFound()

  const tasks = tasksOf(q)

  // --- 1. GET /changes/<questId>/views ---
  if (second === "views" && third === undefined) {
    const cat = await resolveCatalog(p, q, tasks)
    const views: ChangeViewOption[] = [
      { id: "quest", title: "Whole quest", ...(cat.quest.note ? { note: cat.quest.note } : {}) },
    ]
    for (const t of tasks) {
      const taskTitle = hide(t.title).replace(/[\x00-\x1f\x7f]/g, " ").trim()
      if (isRunningBuilder(q, t)) {
        views.push({ id: `open-${t.n}`, title: `Task ${t.n}: ${taskTitle} (not committed yet)` })
      }
      const resolved = cat.tasks.get(t.n)
      if (t.commit || t.run?.branch || resolved?.head) {
        views.push({ id: `task-${t.n}`, title: `Task ${t.n}: ${taskTitle}` })
      }
    }
    const body: ChangesViews = { views, commits: cat.commits }
    return jsonRes(body)
  }

  // Validate `<view>` format before going further.
  const view = second
  const taskMatch = VIEW_TASK_RE.exec(view)
  const openMatch = VIEW_OPEN_RE.exec(view)
  const commitMatch = VIEW_COMMIT_RE.exec(view)
  if (view !== "quest" && !taskMatch && !openMatch && !commitMatch) return notFound()

  // --- 2. GET /changes/<questId>/<view> ---
  if (third === undefined) {
    if (openMatch) {
      const n = Number(openMatch[1])
      const t = tasks.find(x => x.n === n)
      if (!t || !isRunningBuilder(q, t)) return notFound()
      const server = openServerFor(t)
      if (!server) return wrong(503, "The server where this builder works is not reachable.")
      const title = `Task ${t.n}: ${hide(t.title)} (not committed yet)`
      const res = await loadOpenSummary(p, q.id, view, title, t, server)
      if ("err" in res) return wrong(503, res.err)
      return jsonRes(res.summary)
    }

    const cat = await resolveCatalog(p, q, tasks)

    if (view === "quest") {
      const title = `Quest ${q.n}: ${hide(q.title)}`
      if (!cat.quest.base || !cat.quest.head) {
        const mark = signMark(q.id, view, { k: "e" })
        const empty: ChangesSummary = {
          view,
          title,
          mark,
          note: cat.quest.note ?? "No changes yet.",
          files: [],
          total: 0,
          added: 0,
          removed: 0,
        }
        return jsonRes(empty)
      }
      const spec: GitMark = { k: "g", b: cat.quest.base, ...(cat.quest.mergeOther ? { m: cat.quest.mergeOther } : {}), h: cat.quest.head }
      const mark = signMark(q.id, view, spec)
      const res = await loadGitSummary(p, q.id, view, title, mark, spec, cat.quest.note)
      if ("err" in res) return wrong(503, res.err)
      return jsonRes(res.summary)
    }

    if (taskMatch) {
      const n = Number(taskMatch[1])
      const t = tasks.find(x => x.n === n)
      if (!t) return notFound()
      const title = `Task ${t.n}: ${hide(t.title)}`
      const sides = cat.tasks.get(n)
      if (!sides?.base || !sides?.head) {
        const mark = signMark(q.id, view, { k: "e" })
        const empty: ChangesSummary = {
          view,
          title,
          mark,
          note: "No pushed commits for this task yet.",
          files: [],
          total: 0,
          added: 0,
          removed: 0,
        }
        return jsonRes(empty)
      }
      const spec: GitMark = { k: "g", b: sides.base, ...(sides.mergeOther ? { m: sides.mergeOther } : {}), h: sides.head }
      const mark = signMark(q.id, view, spec)
      const res = await loadGitSummary(p, q.id, view, title, mark, spec)
      if ("err" in res) return wrong(503, res.err)
      return jsonRes(res.summary)
    }

    if (commitMatch) {
      const asked = commitMatch[1]!
      const matched = cat.commits.filter(c => c.sha === asked || c.sha.startsWith(asked))
      if (matched.length !== 1) return notFound()
      const commit = matched[0]!
      // Compare with first parent (or empty tree for root commit).
      const parentRes = await gitRead(
        p,
        `git rev-parse -q --verify "\${SHA}^1" 2>/dev/null || echo "$EMPTY_TREE"`,
        { SHA: commit.sha, EMPTY_TREE },
        { need: [commit.sha] },
      )
      if (!parentRes.ok || !parentRes.ready) return wrong(503, parentRes.err || "Could not read commit parent.")
      const parent = parentRes.out.trim()
      if (!isValidRev(parent)) return wrong(503, "Could not resolve commit parent.")
      const spec: GitMark = { k: "g", b: parent, h: commit.sha }
      const mark = signMark(q.id, view, spec)
      const title = commit.title || commit.sha.slice(0, 9)
      const res = await loadGitSummary(p, q.id, view, title, mark, spec)
      if ("err" in res) return wrong(503, res.err)
      return jsonRes(res.summary)
    }

    return notFound()
  }

  // --- 3. Sub-routes requiring `mark` and `path`: /file, /text, /image ---
  if (third !== "file" && third !== "text" && third !== "image") return notFound()

  const mark = url.searchParams.get("mark") ?? ""
  const askedPath = url.searchParams.get("path") ?? ""
  if (!mark || !askedPath) return notFound()

  const markData = verifyMark(q.id, view, mark)
  if (!markData || markData.k === "e") return notFound()

  // For open-<n>, ensure the builder is still running on the same server & branch.
  let openServer: Server | undefined
  if (markData.k === "o") {
    if (!openMatch) return notFound()
    const t = tasks.find(x => x.n === Number(openMatch[1]))
    if (!t || !isRunningBuilder(q, t) || t.run?.server !== markData.s || t.run?.branch !== markData.br) return notFound()
    openServer = openServerFor(t)
    if (!openServer) return wrong(503, "The server where this builder works is not reachable.")
  }

  const fullSummary = await summaryForMark(p, q, tasks, view, mark, markData)
  if (!fullSummary) return notFound()
  const entry = fullSummary.byShown.get(askedPath)
  if (!entry) return notFound()

  // Hidden files are NEVER sent as patch, text, or image.
  if (entry.file.kind === "hidden" || isSecretPath(entry.rawPath) || (entry.rawOld && isSecretPath(entry.rawOld))) {
    return notFound()
  }

  // --- 3a. GET /changes/<questId>/<view>/file?mark=&path=&part= ---
  if (third === "file") {
    const partParam = url.searchParams.get("part")
    const part = parsePart(partParam)
    if (!part) return notFound()

    const whole = entry.file.kind === "text" && entry.oldSize <= MAX_WHOLE_BYTES && entry.newSize <= MAX_WHOLE_BYTES

    if (entry.file.kind === "binary" || entry.file.kind === "image") {
      const patch = `${buildGitFileHeader(entry).join("\n")}\n`
      const out: ChangeFilePatch = { path: entry.file.path, patch, whole: false }
      return jsonRes(out)
    }

    const patchCacheKey = markData.k === "g" ? `file:${q.id}:${view}:${mark}:${entry.file.path}:${part.skip}:${part.oldLine}:${part.newLine}` : undefined
    if (patchCacheKey) {
      const hit = cache.get<ChangeFilePatch>(patchCacheKey)
      if (hit) return jsonRes(hit)
    }

    let parsed: ParsedPart
    if (markData.k === "g") {
      const need = [markData.b, markData.m, markData.h].filter((s): s is string => !!s && s !== EMPTY_TREE)
      const res = await gitRead(
        p,
        GIT_FILE_PATCH_SCRIPT,
        {
          BASE: markData.b,
          MERGE_OTHER: markData.m ?? "",
          HEAD: markData.h,
          FILE_PATH: entry.rawPath,
          OLD_PATH: entry.rawOld ?? "",
          SKIP: String(part.skip),
          LIMIT_LINES: String(SERVER_PATCH_LINES + 1),
          LIMIT_BYTES: String(SERVER_PATCH_BYTES + 1),
        },
        { need },
      )
      if (!res.ok || !res.ready) return wrong(503, res.err || "Could not read file patch.")
      const byteLen = Buffer.byteLength(res.out)
      const lineCount = res.out ? res.out.split("\n").length - (res.out.endsWith("\n") ? 1 : 0) : 0
      const serverTruncated = byteLen > SERVER_PATCH_BYTES || lineCount > SERVER_PATCH_LINES
      parsed = await formatGitPatchPart(res.out, entry, part.skip, part.oldLine, part.newLine, serverTruncated)
    } else if (entry.untracked) {
      const res = await withOpenSlot(p.id, () =>
        run(
          openServer!,
          OPEN_UNTRACKED_PATCH_SCRIPT,
          {
            ID: p.id,
            BRANCH: markData.br,
            FILE_PATH: entry.rawPath,
            SKIP: String(part.skip),
            LIMIT_LINES: String(SERVER_PATCH_LINES + 1),
            LIMIT_BYTES: String(SERVER_PATCH_BYTES + 1),
          },
          "",
          OPEN_TIMEOUT_MS,
        ),
      )
      if (!res.ok || /^@nowt$/m.test(res.out) || /^@nope$/m.test(res.out)) return notFound()
      if (res.out.startsWith("@sym\n")) {
        const target = res.out.slice(5).replace(/\n$/, "")
        if (hasPrivateKey(target)) return notFound()
        const hdr = buildGitFileHeader(entry)
        const patch = `${[...hdr, "@@ -0,0 +1,1 @@", "+" + scrubLine(target), "\\ No newline at end of file"].join("\n")}\n`
        parsed = { patch, privateKeyFound: false }
      } else {
        const m = /^@nl ([01])\n@body\n/.exec(res.out)
        if (!m) return notFound()
        const hasNl = m[1] === "1"
        const body = res.out.slice(m[0].length)
        const byteLen = Buffer.byteLength(body)
        const lineCount = body ? body.split("\n").length - (body.endsWith("\n") ? 1 : 0) : 0
        const serverTruncated = byteLen > SERVER_PATCH_BYTES || lineCount > SERVER_PATCH_LINES
        parsed = await formatUntrackedPatchPart(body, entry, part.skip, hasNl, serverTruncated)
      }
    } else {
      const res = await withOpenSlot(p.id, () =>
        run(
          openServer!,
          OPEN_TRACKED_PATCH_SCRIPT,
          {
            ID: p.id,
            BRANCH: markData.br,
            WT_HEAD: markData.h,
            FILE_PATH: entry.rawPath,
            OLD_PATH: entry.rawOld ?? "",
            SKIP: String(part.skip),
            LIMIT_LINES: String(SERVER_PATCH_LINES + 1),
            LIMIT_BYTES: String(SERVER_PATCH_BYTES + 1),
          },
          "",
          OPEN_TIMEOUT_MS,
        ),
      )
      if (!res.ok || /^@nowt$/m.test(res.out)) return notFound()
      const byteLen = Buffer.byteLength(res.out)
      const lineCount = res.out ? res.out.split("\n").length - (res.out.endsWith("\n") ? 1 : 0) : 0
      const serverTruncated = byteLen > SERVER_PATCH_BYTES || lineCount > SERVER_PATCH_LINES
      parsed = await formatGitPatchPart(res.out, entry, part.skip, part.oldLine, part.newLine, serverTruncated)
    }

    if (parsed.privateKeyFound) return notFound()
    const out: ChangeFilePatch = {
      path: entry.file.path,
      patch: parsed.patch,
      whole,
      ...(parsed.next ? { next: parsed.next } : {}),
    }
    if (patchCacheKey) cache.set(patchCacheKey, out, Buffer.byteLength(out.patch) + 200)
    return jsonRes(out)
  }

  // --- 3b. GET /changes/<questId>/<view>/text?mark=&path= ---
  if (third === "text") {
    if (entry.file.kind !== "text") return notFound()
    if (entry.oldSize > MAX_WHOLE_BYTES || entry.newSize > MAX_WHOLE_BYTES) {
      return wrong(413, "This file is too large to load in full.")
    }

    const textCacheKey = markData.k === "g" ? `text:${q.id}:${view}:${mark}:${entry.file.path}` : undefined
    if (textCacheKey) {
      const hit = cache.get<ChangeFileText>(textCacheKey)
      if (hit) return jsonRes(hit)
    }

    const sep = randomBytes(8).toString("hex")
    const oldPath = entry.file.state === "added" ? "" : (entry.rawOld ?? entry.rawPath)
    const newPath = entry.file.state === "deleted" ? "" : entry.rawPath

    let rawOut: string
    if (markData.k === "g") {
      const need = [markData.b, markData.m, markData.h].filter((s): s is string => !!s && s !== EMPTY_TREE)
      const res = await gitRead(
        p,
        GIT_FILE_TEXT_SCRIPT,
        {
          BASE: markData.b,
          MERGE_OTHER: markData.m ?? "",
          HEAD: markData.h,
          OLD_PATH: oldPath,
          NEW_PATH: newPath,
          SEP: sep,
          MAX_WHOLE: String(MAX_WHOLE_BYTES),
          EMPTY_TREE,
        },
        { need },
      )
      if (!res.ok || !res.ready) return wrong(503, res.err || "Could not read file text.")
      rawOut = res.out
    } else {
      const res = await withOpenSlot(p.id, () =>
        run(
          openServer!,
          OPEN_TEXT_SCRIPT,
          {
            ID: p.id,
            BRANCH: markData.br,
            WT_HEAD: markData.h,
            OLD_PATH: oldPath,
            NEW_PATH: newPath,
            SEP: sep,
            MAX_WHOLE: String(MAX_WHOLE_BYTES),
            EMPTY_TREE,
          },
          "",
          OPEN_TIMEOUT_MS,
        ),
      )
      if (!res.ok || /^@nowt$/m.test(res.out)) return notFound()
      rawOut = res.out
    }

    const secs = splitSections(rawOut, sep)
    if (secs.has("ESC")) return notFound()
    if (secs.has("OLD_BIG") || secs.has("NEW_BIG")) {
      return wrong(413, "This file is too large to load in full.")
    }

    const rawOld = secs.has("OLD") ? secs.get("OLD")! : null
    const rawNew = secs.has("NEW") ? secs.get("NEW")! : null

    if ((rawOld !== null && hasPrivateKey(rawOld)) || (rawNew !== null && hasPrivateKey(rawNew))) {
      return notFound()
    }

    const out: ChangeFileText = {
      old: rawOld === null ? null : await scrubText(rawOld),
      new: rawNew === null ? null : await scrubText(rawNew),
    }
    if (textCacheKey) {
      cache.set(textCacheKey, out, (out.old ? Buffer.byteLength(out.old) : 0) + (out.new ? Buffer.byteLength(out.new) : 0) + 128)
    }
    return jsonRes(out)
  }

  // --- 3c. GET /changes/<questId>/<view>/image?mark=&path=&side=old|new ---
  if (third === "image") {
    if (entry.file.kind !== "image") return notFound()
    const side = url.searchParams.get("side")
    if (side !== "old" && side !== "new") return notFound()
    if (side === "old" && entry.file.state === "added") return notFound()
    if (side === "new" && entry.file.state === "deleted") return notFound()
    const filePath = side === "old" ? (entry.rawOld ?? entry.rawPath) : entry.rawPath
    const expectedSize = side === "old" ? entry.oldSize : entry.newSize
    if (expectedSize > MAX_IMAGE_BYTES) return wrong(413, "This image is larger than 5 MB.")

    let rawOut: string
    if (markData.k === "g") {
      const need = [markData.b, markData.m, markData.h].filter((s): s is string => !!s && s !== EMPTY_TREE)
      const res = await gitRead(
        p,
        GIT_FILE_IMAGE_SCRIPT,
        {
          BASE: markData.b,
          MERGE_OTHER: markData.m ?? "",
          HEAD: markData.h,
          SIDE: side,
          FILE_PATH: filePath,
          MAX_IMG: String(MAX_IMAGE_BYTES),
          EMPTY_TREE,
        },
        { need },
      )
      if (!res.ok || !res.ready) return wrong(503, res.err || "Could not read image.")
      rawOut = res.out
    } else {
      const res = await withOpenSlot(p.id, () =>
        run(
          openServer!,
          OPEN_IMAGE_SCRIPT,
          {
            ID: p.id,
            BRANCH: markData.br,
            WT_HEAD: markData.h,
            SIDE: side,
            FILE_PATH: filePath,
            MAX_IMG: String(MAX_IMAGE_BYTES),
            EMPTY_TREE,
          },
          "",
          OPEN_TIMEOUT_MS,
        ),
      )
      if (!res.ok || /^@nowt$/m.test(res.out)) return notFound()
      rawOut = res.out
    }

    if (/^@toobig$/m.test(rawOut)) return wrong(413, "This image is larger than 5 MB.")
    const imgMatch = /(?:^|\n)@img\r?\n/.exec(rawOut)
    if (!imgMatch) return notFound()
    const b64 = rawOut.slice(imgMatch.index + imgMatch[0].length).trim()
    if (!b64) return notFound()

    const bytes = new Uint8Array(Buffer.from(b64, "base64"))
    if (!bytes.byteLength || bytes.byteLength > MAX_IMAGE_BYTES) return wrong(413, "This image is larger than 5 MB.")
    if (bytesHavePrivateKey(bytes)) return notFound()

    const mime = sniff(bytes)
    if (!mime || !ALLOWED_IMAGES.has(mime)) return notFound()

    return imageResponse(bytes, mime, side === "old" ? (entry.file.old ?? entry.file.path) : entry.file.path)
  }

  return notFound()
}
