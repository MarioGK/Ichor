/**
 * Synchronizes accepted skills from the God's home repository (`skills/<name>/`) to own servers and rented machines.
 * Keeps owner acceptance state and accepted file blobs in a private SQLite file `${home}/skills.db` (mode 0600),
 * never in store.ts. Never overwrites, links over, or removes any foreign skill or modified Ichor skill.
 * Far-side scripts use only bash, coreutils, and tar, with all content passed through `run()` stdin (`input`).
 */
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { chmodSync } from "node:fs"
import * as homeFolder from "./home.ts"
import { looksSecret } from "./secret.ts"
import { run } from "./servers.ts"
import { all, get, home as ichorHome, listen } from "./store.ts"
import type { Server } from "./types.ts"

/*
 * Proven skill discovery places on gamma (2026-12-25, isolated temp HOME with one unique probe skill per candidate
 * directory, plus a relative-symlink probe; no models called, no sign-in files read or copied):
 *
 * - Codex 0.180.0 (`codex app-server`, JSON-RPC `skills/list`):
 *     Lists ~/.agents/skills and ~/.codex/skills (plus relative symlinks targeting ~/.agents/skills).
 *     Does NOT list ~/.claude/skills, ~/.gemini/*, or ~/.config/opencode/*.
 *     -> Covered by the real folder in ~/.agents/skills/<name>.
 *
 * - OpenCode v2.6.7 (`opencode serve` on a free port, `GET /api/skill` with its printed password after plugin boot):
 *     Lists ~/.agents/skills, ~/.claude/skills (follows symlinks), ~/.config/opencode/skills,
 *     ~/.config/opencode/skill, and ~/.opencode/skills.
 *     Does NOT list ~/.codex/skills or ~/.gemini/*.
 *     -> Covered by ~/.agents/skills/<name> (and ~/.claude/skills/<name>).
 *
 * - Claude Code 2.1.357 (`claude -p --verbose --output-format stream-json` against a local 400 dummy endpoint):
 *     `system/init` `skills`/`slash_commands` and outgoing request list ONLY ~/.claude/skills (including relative
 *     symlink `../../.agents/skills/<name>`). Does NOT list ~/.agents/skills, ~/.codex/skills, ~/.gemini/*, or
 *     ~/.config/opencode/*.
 *     -> Needs symlink ~/.claude/skills/<name> -> ../../.agents/skills/<name>.
 *
 * - Antigravity (`agy` 1.6.4):
 *     Unauthenticated `agy acp` `session/new` in a temp HOME stops at "Authentication required" (not proven
 *     unauthenticated). Proven from gamma's `agy` binary + built-in `agy-customizations/SKILL.md` ("Global
 *     Configuration: ~/.gemini/config/" -> `~/.gemini/config/skills/<name>/SKILL.md`) and live `~/.gemini/config/skills`
 *     symlinks (`../../../.agents/skills/<name>`).
 *     -> Needs symlink ~/.gemini/config/skills/<name> -> ../../../.agents/skills/<name>.
 *
 * - delta: not seen (asks for Tailscale sign-in).
 */
const CANONICAL_DIR = ".agents/skills"
const INSTALL_LINKS: readonly { dir: string; prefix: string }[] = [
  { dir: ".claude/skills", prefix: "../../.agents/skills/" },
  { dir: ".gemini/config/skills", prefix: "../../../.agents/skills/" },
]
const EXTRA_KNOWN_DIRS: readonly string[] = [
  ".codex/skills",
  ".gemini/skills",
  ".gemini/antigravity/skills",
  ".gemini/antigravity-cli/skills",
  ".config/opencode/skills",
  ".config/opencode/skill",
]
const ALL_KNOWN_DIRS: readonly string[] = [
  CANONICAL_DIR,
  ...INSTALL_LINKS.map(l => l.dir),
  ...EXTRA_KNOWN_DIRS,
]
const LOCK_FILE = ".agents/.skill-lock.json"
const ICHOR_MANIFEST = ".ichor/skills.json"
/** One line `NAME HASH` while a fresh install is between moving its folder in and listing it. */
const ICHOR_UNFINISHED = ".ichor/skills.unfinished"
const ICHOR_LOCK = ".ichor/skills.lock"

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
const HEX64 = /^[0-9a-f]{64}$/
const MAX_FILE_BYTES = 100 * 1024
const MAX_SKILL_FILES = 200
const MAX_SKILL_TOTAL_BYTES = 2 * 1024 * 1024

/** Background scan timings; replaceable in tests. */
export const skillsTiming = {
  quickMs: 30_000,
  fullMs: 5 * 60_000,
  tickMs: 1_000,
}

// --- Public types (exact exported names and shapes) ---

export type SkillOn = {
  server: string
  state: "same" | "different" | "missing" | "waiting" | "not-allowed" | "unknown"
  ours: boolean
  by?: string
  hash?: string
  why?: string
}

export type SkillRow = {
  name: string
  description: string
  library: boolean
  to?: "own" | "rented"
  accepted: boolean
  waiting?: { hash: string; who: string; why: string; at: number; changed: boolean }
  bad?: string
  on: SkillOn[]
}

export type SkillsView = {
  state: "off" | "ok" | "offline"
  commit?: string
  why?: string
  looked?: number
  servers: { id: string; rented: boolean; online: boolean; at?: number; why?: string }[]
  skills: SkillRow[]
}

export type SkillTarget = "own" | "rented"

// --- Private SQLite store: ${home}/skills.db (mode 0600) ---

type AcceptedRow = {
  name: string
  hash: string
  commit_sha: string
  target: SkillTarget
  files_json: string
  description: string
  at: number
}

type StoredFile = { path: string; b64: string; exec: boolean }

type AcceptedSkill = {
  name: string
  hash: string
  commit: string
  to: SkillTarget
  files: homeFolder.LibraryFile[]
  description: string
  at: number
}

const dbPath = `${ichorHome}/skills.db`
const db = new Database(dbPath, { create: true })
chmodSync(dbPath, 0o600)
db.run("PRAGMA journal_mode = WAL")
if (process.env.ICHOR_TEST) db.run("PRAGMA synchronous = OFF")
db.run(`CREATE TABLE IF NOT EXISTS accepted (
  name TEXT PRIMARY KEY,
  hash TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  target TEXT NOT NULL CHECK(target IN ('own', 'rented')),
  files_json TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL
)`)

const qAllAccepted = db.query<AcceptedRow, []>("SELECT * FROM accepted ORDER BY name ASC")
const qGetAccepted = db.query<AcceptedRow, [string]>("SELECT * FROM accepted WHERE name = ?")
const qPutAccepted = db.query(
  "INSERT INTO accepted (name, hash, commit_sha, target, files_json, description, at) VALUES (?, ?, ?, ?, ?, ?, ?) " +
  "ON CONFLICT(name) DO UPDATE SET hash = excluded.hash, commit_sha = excluded.commit_sha, target = excluded.target, files_json = excluded.files_json, description = excluded.description, at = excluded.at",
)
const qSetTarget = db.query("UPDATE accepted SET target = ? WHERE name = ?")
const qDelAccepted = db.query("DELETE FROM accepted WHERE name = ?")

function decodeAccepted(row: AcceptedRow): AcceptedSkill {
  let raw: StoredFile[] = []
  try { raw = JSON.parse(row.files_json) as StoredFile[] } catch {}
  const files: homeFolder.LibraryFile[] = raw.map(f => {
    const buf = Buffer.from(f.b64, "base64")
    return { path: f.path, data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), exec: !!f.exec }
  })
  return {
    name: row.name,
    hash: row.hash,
    commit: row.commit_sha,
    to: row.target,
    files,
    description: row.description,
    at: row.at,
  }
}

function encodeFiles(files: readonly homeFolder.LibraryFile[]): string {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const out: StoredFile[] = sorted.map(f => ({
    path: f.path,
    b64: Buffer.from(f.data).toString("base64"),
    exec: !!f.exec,
  }))
  return JSON.stringify(out)
}

function getAccepted(name: string): AcceptedSkill | undefined {
  const row = qGetAccepted.get(name)
  return row ? decodeAccepted(row) : undefined
}

function allAccepted(): Map<string, AcceptedSkill> {
  const map = new Map<string, AcceptedSkill>()
  for (const row of qAllAccepted.all()) map.set(row.name, decodeAccepted(row))
  return map
}

function saveAccepted(name: string, hash: string, commit: string, to: SkillTarget, files: readonly homeFolder.LibraryFile[], description: string) {
  qPutAccepted.run(name, hash, commit, to, encodeFiles(files), description, Date.now())
}

// --- Hashing, binary detection, and USTAR tar builder ---

/** Canonical SHA-256 over all file paths (byte-sorted), executable bits, and file bytes. Matches far-side `hash_dir`. */
export function skillHash(files: readonly { path: string; data: Uint8Array; exec?: boolean }[]): string {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const lines = sorted.map(f => {
    const mode = f.exec ? "x" : "-"
    const sha = createHash("sha256").update(f.data).digest("hex")
    return `${mode} ${sha} ${f.path}\n`
  })
  return createHash("sha256").update(lines.join(""), "utf8").digest("hex")
}

function isBinary(data: Uint8Array): boolean {
  for (let i = 0; i < data.length; i++) if (data[i] === 0) return true
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(data)
    return false
  } catch {
    return true
  }
}

function skillDescription(name: string, files: readonly { path: string; data: Uint8Array }[]): string {
  const sm = files.find(f => f.path === "SKILL.md")
  if (!sm) return ""
  const parsed = homeFolder.parseSkill(`skills/${name}/SKILL.md`, Buffer.from(sm.data).toString("utf8"))
  return parsed.ok ? parsed.description : ""
}

function parseDescriptionFromHead(name: string, headText: string): string {
  const parsed = homeFolder.parseSkill(`skills/${name}/SKILL.md`, headText)
  if (parsed.ok) return parsed.description
  const m = /^description:\s*(.+)$/m.exec(headText)
  return m ? m[1]!.trim().replace(/^['"]|['"]$/g, "").slice(0, 1024) : ""
}

/** Pure-TypeScript POSIX USTAR tar encoder for a skill's files (supports binary data, subdirs, and 0755/0644 modes). */
function makeTar(files: readonly homeFolder.LibraryFile[]): Uint8Array {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const chunks: Uint8Array[] = []
  const writeStr = (buf: Uint8Array, offset: number, len: number, str: string) => {
    const b = Buffer.from(str, "utf8")
    buf.set(b.subarray(0, len), offset)
  }
  const writeOct = (buf: Uint8Array, offset: number, len: number, val: number) => {
    const s = val.toString(8).padStart(len - 1, "0")
    writeStr(buf, offset, len - 1, s)
    buf[offset + len - 1] = 0
  }

  for (const f of sorted) {
    const hdr = new Uint8Array(512)
    let namePart = f.path
    let prefixPart = ""
    if (Buffer.byteLength(f.path, "utf8") > 100) {
      const slash = f.path.lastIndexOf("/")
      if (slash > 0 && slash <= 155 && f.path.length - slash - 1 <= 100) {
        prefixPart = f.path.slice(0, slash)
        namePart = f.path.slice(slash + 1)
      } else {
        throw new Error(`Skill file path too long for tar: ${f.path}`)
      }
    }
    writeStr(hdr, 0, 100, namePart)
    writeOct(hdr, 100, 8, f.exec ? 0o755 : 0o644)
    writeOct(hdr, 108, 8, 0)
    writeOct(hdr, 116, 8, 0)
    writeOct(hdr, 124, 12, f.data.byteLength)
    writeOct(hdr, 136, 12, 0)
    hdr.fill(0x20, 148, 156)
    hdr[156] = 0x30 // '0' regular file
    writeStr(hdr, 257, 6, "ustar")
    hdr[262] = 0
    writeStr(hdr, 263, 2, "00")
    if (prefixPart) writeStr(hdr, 345, 155, prefixPart)

    let sum = 0
    for (let i = 0; i < 512; i++) sum += hdr[i]!
    const chk = sum.toString(8).padStart(6, "0")
    writeStr(hdr, 148, 6, chk)
    hdr[154] = 0
    hdr[155] = 0x20

    chunks.push(hdr)
    if (f.data.byteLength > 0) {
      const paddedLen = Math.ceil(f.data.byteLength / 512) * 512
      const dataBlock = new Uint8Array(paddedLen)
      dataBlock.set(f.data, 0)
      chunks.push(dataBlock)
    }
  }
  chunks.push(new Uint8Array(1024)) // End-of-archive two zero blocks
  const total = chunks.reduce((n, c) => n + c.byteLength, 0)
  const out = new Uint8Array(total)
  let pos = 0
  for (const c of chunks) {
    out.set(c, pos)
    pos += c.byteLength
  }
  return out
}

// --- Far-side bash helpers (pure bash, coreutils, tar only) ---

const HASH_DIR_FN = `hash_dir() {
  local dir="$1"
  (
    cd "$dir" || exit 1
    local tmp own_tmp=0
    if [ -n "\${HASH_TMP:-}" ]; then
      tmp="$HASH_TMP"
    else
      tmp=$(mktemp -d)
      own_tmp=1
      trap 'rm -rf "$tmp"' EXIT
    fi
    LC_ALL=C find . -type f -print0 | LC_ALL=C sort -z > "$tmp/f"
    LC_ALL=C find . -type l -print0 | LC_ALL=C sort -z > "$tmp/l"
    {
      if [ -s "$tmp/f" ]; then
        xargs -0 -r stat -c '%a' -- < "$tmp/f" > "$tmp/m"
        xargs -0 -r sha256sum -- < "$tmp/f" > "$tmp/h"
        awk '
          NR==FNR {
            m=$0
            d=(length(m) >= 3) ? substr(m, length(m)-2, 1) : "0"
            modes[NR]=(d=="1"||d=="3"||d=="5"||d=="7") ? "x" : "-"
            next
          }
          {
            if (substr($0, 1, 1) == "\\\\") {
              sha=substr($0, 2, 64)
              p=substr($0, 68)
            } else {
              sha=substr($0, 1, 64)
              p=substr($0, 67)
            }
            sub(/^\\.\\//, "", p)
            printf "%s\\t%s %s %s\\n", p, modes[FNR], sha, p
          }
        ' "$tmp/m" "$tmp/h"
      fi
      if [ -s "$tmp/l" ]; then
        while IFS= read -r -d '' f; do
          p="\${f#./}"
          t=$(readlink -- "$f")
          s=$(printf '%s' "$t" | sha256sum | awk '{print $1}')
          printf '%s\\tl %s %s\\n' "$p" "$s" "$p"
        done < "$tmp/l"
      fi
    } | LC_ALL=C sort -t $'\\t' -k1,1 | cut -f2- | sha256sum | awk '{print $1}'
  )
}
`

const KNOWN_DIRS_BASH = ALL_KNOWN_DIRS.map(d => `"${d}"`).join(" ")
const EXTRA_DIRS_BASH = EXTRA_KNOWN_DIRS.map(d => `"${d}"`).join(" ")

const SCAN_SCRIPT = `set -e
${HASH_DIR_FN}
HASH_TMP=$(mktemp -d)
trap 'rm -rf "$HASH_TMP"' EXIT
if [ -f "$HOME/${ICHOR_MANIFEST}" ]; then
  b64=$(base64 < "$HOME/${ICHOR_MANIFEST}" | tr -d '\\r\\n')
  printf '@ichor %s\\n' "$b64"
fi
if [ -f "$HOME/${LOCK_FILE}" ]; then
  b64=$(base64 < "$HOME/${LOCK_FILE}" | tr -d '\\r\\n')
  printf '@lock %s\\n' "$b64"
fi
if [ -f "$HOME/${ICHOR_UNFINISHED}" ]; then
  u_name=""
  IFS=' ' read -r u_name _ < "$HOME/${ICHOR_UNFINISHED}" || true
  printf '@unfinished\\t%s\\n' "$u_name"
fi
KNOWN_DIRS=(${KNOWN_DIRS_BASH})
declare -A primary_dir
declare -A primary_place
for rel in "\${KNOWN_DIRS[@]}"; do
  base="$HOME/$rel"
  [ -d "$base" ] || continue
  for e in "$base"/*; do
    [ -e "$e" ] || [ -L "$e" ] || continue
    name="\${e##*/}"
    case "$name" in
      .*|*$'\t'*|*$'\n'*) continue ;;
    esac
    if [ -L "$e" ]; then
      is_link=1
      link_target=$(readlink -- "$e" 2>/dev/null || true)
    else
      is_link=0
      link_target=""
    fi
    if [ -f "$e/SKILL.md" ]; then
      has_skill=1
      real=$(readlink -f -- "$e" 2>/dev/null || true)
      if [ -z "\${primary_dir[$name]+x}" ]; then
        primary_dir["$name"]="$real"
        primary_place["$name"]="$rel"
      fi
    else
      has_skill=0
      real=""
    fi
    printf '@entry\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$rel" "$name" "$has_skill" "$is_link" "$link_target" "$real"
  done
done
if [ "\${FULL_SCAN:-0}" = "1" ]; then
  for name in "\${!primary_dir[@]}"; do
    real="\${primary_dir[$name]}"
    place="\${primary_place[$name]}"
    [ -d "$real" ] || continue
    h=$(hash_dir "$real" 2>/dev/null || true)
    if [ -n "$h" ]; then
      printf '@hash\\t%s\\t%s\\t%s\\n' "$name" "$place" "$h"
    fi
    if [ -f "$real/SKILL.md" ]; then
      hb64=$(head -c 2048 "$real/SKILL.md" | base64 | tr -d '\\r\\n')
      printf '@head\\t%s\\t%s\\n' "$name" "$hb64"
    fi
  done
fi
echo "@done"
`

const BRING_SCRIPT = `set -e
${HASH_DIR_FN}
mkdir -p "$HOME/.ichor"
exec 9>"$HOME/${ICHOR_LOCK}"
flock -w 120 9

tmpin=$(mktemp "$HOME/.ichor/.in.XXXXXX")
HASH_TMP=$(mktemp -d)
trap 'rm -rf "$tmpin" "$HASH_TMP"' EXIT
cat > "$tmpin"
last_line=$(tail -n 1 "$tmpin" 2>/dev/null || true)
if [ "$last_line" != "END" ]; then
  echo "@truncated"
  exit 1
fi

# Recover any interrupted fallback swap before cleaning up stale staging/removal folders (safe under flock).
if [ -d "$HOME/${CANONICAL_DIR}" ]; then
  for sw in "$HOME/${CANONICAL_DIR}"/.ichor-swap.*; do
    [ -d "$sw" ] || continue
    sw_base="\${sw##*/}"
    sw_rest="\${sw_base#.ichor-swap.}"
    sw_name="\${sw_rest%.*}"
    sw_target="$HOME/${CANONICAL_DIR}/$sw_name"
    if [ -n "$sw_name" ] && [ ! -e "$sw_target" ] && [ ! -L "$sw_target" ]; then
      if [ -d "$sw/old" ]; then
        mv -n -T "$sw/old" "$sw_target" 2>/dev/null || true
      elif [ -d "$sw/dir" ]; then
        mv -n -T "$sw/dir" "$sw_target" 2>/dev/null || true
      fi
    fi
    if [ -e "$sw_target" ] || [ -L "$sw_target" ]; then
      rm -rf "$sw" 2>/dev/null || true
    fi
  done
  rm -rf "$HOME/${CANONICAL_DIR}"/.ichor-tmp.* "$HOME/${CANONICAL_DIR}"/.ichor-rm.* 2>/dev/null || true
fi

KNOWN_DIRS=(${KNOWN_DIRS_BASH})
EXTRA_DIRS=(${EXTRA_DIRS_BASH})

in_lock_file() {
  local name="$1"
  [ -f "$HOME/${LOCK_FILE}" ] || return 1
  tr -d ' \\t\\r\\n' < "$HOME/${LOCK_FILE}" | grep -qF "\\"$name\\":{"
}

exists_anywhere() {
  local name="$1"
  local rel p
  for rel in "\${KNOWN_DIRS[@]}"; do
    p="$HOME/$rel/$name"
    if [ -e "$p" ] || [ -L "$p" ]; then
      return 0
    fi
  done
  return 1
}

exists_in_extra() {
  local name="$1"
  local rel p
  for rel in "\${EXTRA_DIRS[@]}"; do
    p="$HOME/$rel/$name"
    if [ -e "$p" ] || [ -L "$p" ]; then
      return 0
    fi
  done
  return 1
}

links_intact() {
  local name="$1"
  local l1="$HOME/.claude/skills/$name"
  local l2="$HOME/.gemini/config/skills/$name"
  [ -L "$l1" ] && [ "$(readlink -- "$l1")" = "../../.agents/skills/$name" ] || return 1
  [ -L "$l2" ] && [ "$(readlink -- "$l2")" = "../../../.agents/skills/$name" ] || return 1
  return 0
}

is_unchanged_ours() {
  local name="$1" old_hash="$2"
  local target="$HOME/${CANONICAL_DIR}/$name"
  if in_lock_file "$name"; then return 1; fi
  if exists_in_extra "$name"; then return 1; fi
  [ -d "$target" ] && [ ! -L "$target" ] || return 1
  links_intact "$name" || return 1
  local cur_hash
  cur_hash=$(hash_dir "$target" 2>/dev/null || true)
  [ "$cur_hash" = "$old_hash" ]
}

declare -A state_hash
declare -A state_commit
dirty=0

write_manifest() {
  local tmpf="$HOME/${ICHOR_MANIFEST}.tmp.$$"
  {
    printf '{"version":1,"skills":{'
    local first=1 name h c
    for name in $(printf '%s\\n' "\${!state_hash[@]}" | LC_ALL=C sort); do
      [ -n "$name" ] || continue
      h="\${state_hash[$name]}"
      c="\${state_commit[$name]}"
      if [ "$first" = "0" ]; then printf ','; fi
      first=0
      printf '"%s":{"name":"%s","hash":"%s","commit":"%s","places":[".agents/skills/%s",".claude/skills/%s",".gemini/config/skills/%s"]}' \\
        "$name" "$name" "$h" "$c" "$name" "$name" "$name"
    done
    printf '}}\\n'
  } > "$tmpf"
  chmod 0600 "$tmpf" 2>/dev/null || true
  mv -f "$tmpf" "$HOME/${ICHOR_MANIFEST}"
}

# A fresh install that was cut after its folder was moved in but before it was listed: take away what is still
# exactly ours, so that it can be installed anew. The intent goes last, so a cut here is repaired next time too.
if [ -f "$HOME/${ICHOR_UNFINISHED}" ]; then
  u_name=""
  u_hash=""
  IFS=' ' read -r u_name u_hash < "$HOME/${ICHOR_UNFINISHED}" || true
  u_target="$HOME/${CANONICAL_DIR}/$u_name"
  if [[ "$u_name" =~ ^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$ ]] &&
    ! grep -qF "\\"$u_name\\":{\\"name\\":\\"$u_name\\"" "$HOME/${ICHOR_MANIFEST}" 2>/dev/null &&
    ! in_lock_file "$u_name" && ! exists_in_extra "$u_name" &&
    [ -d "$u_target" ] && [ ! -L "$u_target" ] &&
    [ "$(hash_dir "$u_target" 2>/dev/null || true)" = "$u_hash" ]; then
    l1="$HOME/.claude/skills/$u_name"
    l2="$HOME/.gemini/config/skills/$u_name"
    if [ -L "$l1" ] && [ "$(readlink -- "$l1")" = "../../.agents/skills/$u_name" ]; then rm -f -- "$l1"; fi
    if [ -L "$l2" ] && [ "$(readlink -- "$l2")" = "../../../.agents/skills/$u_name" ]; then rm -f -- "$l2"; fi
    rmtmp=$(mktemp -d "$HOME/${CANONICAL_DIR}/.ichor-rm.XXXXXX")
    mv -T "$u_target" "$rmtmp/old"
    rm -rf "$rmtmp"
  fi
  rm -f -- "$HOME/${ICHOR_UNFINISHED}"
fi

# First pass: load KEEP entries and verify they are still intact.
while IFS=' ' read -r cmd a1 a2 a3 a4 a5; do
  if [ "$cmd" = "KEEP" ]; then
    name="$a1"; old_hash="$a2"; old_commit="$a3"
    if is_unchanged_ours "$name" "$old_hash"; then
      state_hash["$name"]="$old_hash"
      state_commit["$name"]="$old_commit"
      printf '@kept\\t%s\\t%s\\n' "$name" "$old_hash"
    else
      dirty=1
      printf '@tampered\\t%s\\n' "$name"
    fi
  elif [ "$cmd" = "PRE" ]; then
    # Previous manifest entry for skills we are about to update or remove (kept until processed).
    state_hash["$a1"]="$a2"
    state_commit["$a1"]="$a3"
  fi
done < "$tmpin"

# Second pass: REMOVE and INSTALL actions.
while IFS=' ' read -r cmd a1 a2 a3 a4 a5; do
  if [ "$cmd" = "REMOVE" ]; then
    name="$a1"; old_hash="$a2"
    if is_unchanged_ours "$name" "$old_hash"; then
      l1="$HOME/.claude/skills/$name"
      l2="$HOME/.gemini/config/skills/$name"
      [ -L "$l1" ] && [ "$(readlink -- "$l1")" = "../../.agents/skills/$name" ] && rm -f -- "$l1"
      [ -L "$l2" ] && [ "$(readlink -- "$l2")" = "../../../.agents/skills/$name" ] && rm -f -- "$l2"
      target="$HOME/${CANONICAL_DIR}/$name"
      rmtmp=$(mktemp -d "$HOME/${CANONICAL_DIR}/.ichor-rm.XXXXXX")
      mv -T "$target" "$rmtmp/old"
      rm -rf "$rmtmp"
      unset 'state_hash[$name]' 2>/dev/null || true
      unset 'state_commit[$name]' 2>/dev/null || true
      dirty=1
      write_manifest
      printf '@removed\\t%s\\n' "$name"
    else
      unset 'state_hash[$name]' 2>/dev/null || true
      unset 'state_commit[$name]' 2>/dev/null || true
      dirty=1
      write_manifest
      printf '@kept_foreign\\t%s\\n' "$name"
    fi
  elif [ "$cmd" = "INSTALL" ]; then
    name="$a1"; new_hash="$a2"; old_hash="$a3"; commit="$a4"; tar_b64="$a5"
    mkdir -p "$HOME/${CANONICAL_DIR}"
    target="$HOME/${CANONICAL_DIR}/$name"
    if [ "$old_hash" = "-" ]; then
      if in_lock_file "$name" || exists_anywhere "$name"; then
        printf '@foreign\\t%s\\texists\\n' "$name"
        continue
      fi
      stage=$(mktemp -d "$HOME/${CANONICAL_DIR}/.ichor-tmp.XXXXXX")
      mkdir -p "$stage/dir"
      if ! (umask 022; printf '%s' "$tar_b64" | base64 -d | tar --no-same-owner -xf - -C "$stage/dir"); then
        rm -rf "$stage"
        printf '@error\\t%s\\ttar_failed\\n' "$name"
        exit 1
      fi
      got_hash=$(hash_dir "$stage/dir" 2>/dev/null || true)
      if [ "$got_hash" != "$new_hash" ]; then
        rm -rf "$stage"
        printf '@error\\t%s\\thash_mismatch\\n' "$name"
        exit 1
      fi
      # Say what is about to be installed, so that a cut before the list is written can be undone.
      intent=$(mktemp "$HOME/${ICHOR_UNFINISHED}.XXXXXX")
      printf '%s %s\\n' "$name" "$new_hash" > "$intent"
      chmod 0600 "$intent" 2>/dev/null || true
      mv -f "$intent" "$HOME/${ICHOR_UNFINISHED}"
      mv -n -T "$stage/dir" "$target" 2>/dev/null || true
      if [ -e "$stage/dir" ]; then
        rm -rf "$stage"
        rm -f -- "$HOME/${ICHOR_UNFINISHED}"
        printf '@foreign\\t%s\\tappeared\\n' "$name"
        continue
      fi
      mkdir -p "$HOME/.claude/skills" "$HOME/.gemini/config/skills"
      l1="$HOME/.claude/skills/$name"
      l2="$HOME/.gemini/config/skills/$name"
      if ! ln -s -T "../../.agents/skills/$name" "$l1" 2>/dev/null; then
        mv -T "$target" "$stage/rollback" 2>/dev/null || true
        rm -rf "$stage"
        rm -f -- "$HOME/${ICHOR_UNFINISHED}"
        printf '@foreign\\t%s\\tlink_exists\\n' "$name"
        continue
      fi
      if ! ln -s -T "../../../.agents/skills/$name" "$l2" 2>/dev/null; then
        rm -f -- "$l1"
        mv -T "$target" "$stage/rollback" 2>/dev/null || true
        rm -rf "$stage"
        rm -f -- "$HOME/${ICHOR_UNFINISHED}"
        printf '@foreign\\t%s\\tlink_exists\\n' "$name"
        continue
      fi
      rm -rf "$stage"
      state_hash["$name"]="$new_hash"
      state_commit["$name"]="$commit"
      dirty=1
      write_manifest
      rm -f -- "$HOME/${ICHOR_UNFINISHED}"
      printf '@installed\\t%s\\t%s\\n' "$name" "$new_hash"
    else
      if ! is_unchanged_ours "$name" "$old_hash"; then
        unset 'state_hash[$name]' 2>/dev/null || true
        unset 'state_commit[$name]' 2>/dev/null || true
        dirty=1
        write_manifest
        printf '@tampered\\t%s\\n' "$name"
        continue
      fi
      stage=$(mktemp -d "$HOME/${CANONICAL_DIR}/.ichor-swap.$name.XXXXXX")
      mkdir -p "$stage/dir"
      if ! (umask 022; printf '%s' "$tar_b64" | base64 -d | tar --no-same-owner -xf - -C "$stage/dir"); then
        rm -rf "$stage"
        printf '@error\\t%s\\ttar_failed\\n' "$name"
        exit 1
      fi
      got_hash=$(hash_dir "$stage/dir" 2>/dev/null || true)
      if [ "$got_hash" != "$new_hash" ]; then
        rm -rf "$stage"
        printf '@error\\t%s\\thash_mismatch\\n' "$name"
        exit 1
      fi
      # Prefer single-syscall RENAME_EXCHANGE (zero window where $target is absent).
      # On older coreutils without --exchange, ignore HUP/PIPE across the two renames and keep old/dir in
      # .ichor-swap.<name>.* so an abrupt kill between the two renames restores old instead of deleting it.
      trap '' HUP PIPE
      if mv --exchange -T "$stage/dir" "$target" 2>/dev/null; then
        rm -rf "$stage"
      else
        if ! mv -T "$target" "$stage/old"; then
          trap - HUP PIPE
          rm -rf "$stage"
          printf '@error\\t%s\\tswap_old_failed\\n' "$name"
          exit 1
        fi
        if ! mv -T "$stage/dir" "$target"; then
          mv -T "$stage/old" "$target" 2>/dev/null || true
          trap - HUP PIPE
          rm -rf "$stage"
          printf '@error\\t%s\\tswap_new_failed\\n' "$name"
          exit 1
        fi
        rm -rf "$stage"
      fi
      state_hash["$name"]="$new_hash"
      state_commit["$name"]="$commit"
      dirty=1
      write_manifest
      trap - HUP PIPE
      printf '@updated\\t%s\\t%s\\n' "$name" "$new_hash"
    fi
  fi
done < "$tmpin"

if [ "$dirty" = "1" ]; then
  write_manifest
fi
echo "@done"
`

const TAKE_READ_SCRIPT = `set -e
${HASH_DIR_FN}
KNOWN_DIRS=(${KNOWN_DIRS_BASH})
found=""
for rel in "\${KNOWN_DIRS[@]}"; do
  cand="$HOME/$rel/$SKILL_NAME"
  if [ -f "$cand/SKILL.md" ]; then
    found="$cand"
    break
  fi
done
if [ -z "$found" ]; then
  echo "@notfound"
  exit 0
fi
dir=$(readlink -f -- "$found" 2>/dev/null || true)
if [ -z "$dir" ] || [ ! -d "$dir" ]; then
  echo "@notfound"
  exit 0
fi
cd "$dir"
count=0
total=0
while IFS= read -r -d '' entry; do
  rel="\${entry#./}"
  if [ -d "$entry" ] && [ ! -L "$entry" ]; then
    continue
  fi
  if [ -L "$entry" ] || [ ! -f "$entry" ]; then
    printf '@bad\\tnonplain\\t%s\\n' "$rel"
    exit 0
  fi
  count=$((count + 1))
  if [ "$count" -gt ${MAX_SKILL_FILES} ]; then
    printf '@bad\\ttoomany\\t%s\\n' "$count"
    exit 0
  fi
  sz=$(stat -c '%s' -- "$entry")
  if [ "$sz" -gt ${MAX_FILE_BYTES} ]; then
    printf '@bad\\ttoobig\\t%s\\t%s\\n' "$rel" "$sz"
    exit 0
  fi
  total=$((total + sz))
  if [ "$total" -gt ${MAX_SKILL_TOTAL_BYTES} ]; then
    printf '@bad\\ttotalbig\\t%s\\n' "$total"
    exit 0
  fi
done < <(LC_ALL=C find . -mindepth 1 -print0 | LC_ALL=C sort -z)

actual_hash=$(hash_dir "$dir")
printf '@hash\\t%s\\n' "$actual_hash"
if [ "$actual_hash" != "$EXPECT_HASH" ]; then
  printf '@mismatch\\t%s\\n' "$actual_hash"
  exit 0
fi

while IFS= read -r -d '' entry; do
  rel="\${entry#./}"
  m=$(stat -c '%a' -- "$entry")
  d="\${m: -3:1}"
  if [ "\${#m}" -lt 3 ]; then d="0"; fi
  case "$d" in
    1|3|5|7) ex=1 ;;
    *) ex=0 ;;
  esac
  b64=$(base64 < "$entry" | tr -d '\\r\\n')
  printf '@file\\t%s\\t%s\\t%s\\n' "$ex" "$rel" "$b64"
done < <(LC_ALL=C find . -type f -print0 | LC_ALL=C sort -z)
echo "@done"
`

// --- In-memory per-server state and listeners ---

type IchorManifestEntry = {
  name: string
  hash: string
  commit: string
  places: string[]
}

type DiskEntry = {
  place: string
  name: string
  hasSkill: boolean
  isLink: boolean
  linkTarget: string
  realPath: string
}

type ServerSkillInfo = {
  name: string
  hash?: string
  ours: boolean
  tampered?: boolean
  by?: string
  description?: string
  places: string[]
}

type ServerScanState = {
  online: boolean
  at?: number
  fullAt?: number
  why?: string
  ichor: Map<string, IchorManifestEntry>
  lockBy: Map<string, string>
  /** All names existing in ANY known place (even without SKILL.md), to prevent foreign overwrites. */
  anyPresent: Set<string>
  /** A name whose fresh install was cut before it was listed; the next bring repairs it. */
  unfinished: Set<string>
  /** Valid skills (entries with SKILL.md, non-hidden) keyed by name. */
  skills: Map<string, ServerSkillInfo>
}

const serverStates = new Map<string, ServerScanState>()
const serverQueues = new Map<string, Promise<unknown>>()
const bringWanted = new Set<string>()
const fullWanted = new Set<string>()
const retryAfter = new Map<string, number>()
const inFlight = new Set<string>()
const listeners = new Set<() => void>()

/** Subscribe to changes in skill view state (acceptance, targets, scans, brings, library updates). */
export const listenSkills = (f: () => void) => (listeners.add(f), () => void listeners.delete(f))

function notifySkills() {
  for (const f of listeners) try { f() } catch {}
}

function serializeForServer<T>(serverId: string, fn: () => Promise<T>): Promise<T> {
  const prev = serverQueues.get(serverId) ?? Promise.resolve()
  const next = prev.catch(() => {}).then(fn)
  serverQueues.set(serverId, next.catch(() => {}))
  return next
}

function isLibraryReady(): boolean {
  const st = homeFolder.status()
  if (st.state === "off") return false
  return st.syncedAt !== undefined
}

function reconcileRemovedFromLibrary() {
  const st = homeFolder.status()
  if (st.state !== "ok" || st.syncedAt === undefined) return
  const lib = homeFolder.library()
  if (lib.offline) return
  let removedAny = false
  for (const acc of allAccepted().values()) {
    if (!lib.skills.has(acc.name)) {
      qDelAccepted.run(acc.name)
      removedAny = true
    }
  }
  if (removedAny) {
    markAllServersForBring()
    notifySkills()
  }
}

function markAllServersForBring() {
  for (const s of all("server")) {
    if (s.on && (!s.rented || s.rented.state === "awake")) {
      bringWanted.add(s.id)
      retryAfter.delete(s.id)
    }
  }
}

function serverNeedsBring(server: Server, scan: ServerScanState): boolean {
  if (!isLibraryReady()) return false
  if (scan.unfinished.size) return true
  const desired = desiredForServer(server)
  for (const [name, rec] of scan.ichor) {
    const want = desired.get(name)
    const info = scan.skills.get(name)
    if (!want || rec.hash !== want.hash || !info || !info.ours || info.tampered) return true
  }
  for (const name of desired.keys()) {
    if (!scan.ichor.has(name) && !scan.lockBy.has(name) && !scan.anyPresent.has(name)) return true
  }
  return false
}

function canLoopTouch(s: Server): boolean {
  if (!s.on) return false
  if (s.rented && s.rented.state !== "awake") return false
  return !!s.load?.online
}

// --- Parsing scan output ---

function parseIchorManifest(b64: string): Map<string, IchorManifestEntry> {
  const out = new Map<string, IchorManifestEntry>()
  if (!b64) return out
  try {
    const raw = JSON.parse(Buffer.from(b64, "base64").toString("utf8")) as { skills?: Record<string, Partial<IchorManifestEntry>> }
    for (const [k, v] of Object.entries(raw?.skills ?? {})) {
      if (!v || typeof v.hash !== "string" || !HEX64.test(v.hash)) continue
      const name = typeof v.name === "string" && SLUG.test(v.name) ? v.name : k
      if (!SLUG.test(name)) continue
      out.set(name, {
        name,
        hash: v.hash,
        commit: typeof v.commit === "string" ? v.commit : "",
        places: Array.isArray(v.places) ? v.places.filter((x): x is string => typeof x === "string") : [],
      })
    }
  } catch {}
  return out
}

function parseSkillLock(b64: string): Map<string, string> {
  const out = new Map<string, string>()
  if (!b64) return out
  try {
    const raw = JSON.parse(Buffer.from(b64, "base64").toString("utf8")) as { skills?: Record<string, { source?: unknown }> }
    for (const [name, info] of Object.entries(raw?.skills ?? {})) {
      if (!name) continue
      const src = typeof info?.source === "string" && info.source.trim() ? info.source.trim() : "external"
      out.set(name, src)
    }
  } catch {}
  return out
}

function parseScanOutput(out: string, full: boolean, prev?: ServerScanState): ServerScanState {
  let ichor = new Map<string, IchorManifestEntry>()
  let lockBy = new Map<string, string>()
  const entriesByName = new Map<string, DiskEntry[]>()
  const anyPresent = new Set<string>()
  const unfinished = new Set<string>()
  const hashes = new Map<string, string>()
  const heads = new Map<string, string>()

  for (const line of out.split("\n")) {
    if (line.startsWith("@ichor ")) {
      ichor = parseIchorManifest(line.slice("@ichor ".length).trim())
    } else if (line.startsWith("@lock ")) {
      lockBy = parseSkillLock(line.slice("@lock ".length).trim())
    } else if (line.startsWith("@unfinished\t")) {
      const name = line.slice("@unfinished\t".length)
      if (name) unfinished.add(name)
    } else if (line.startsWith("@entry\t")) {
      const [, place = "", name = "", hasSkill = "0", isLink = "0", linkTarget = "", realPath = ""] = line.split("\t")
      if (!place || !name) continue
      anyPresent.add(name)
      if (hasSkill !== "1") continue
      let list = entriesByName.get(name)
      if (!list) {
        list = []
        entriesByName.set(name, list)
      }
      list.push({ place, name, hasSkill: true, isLink: isLink === "1", linkTarget, realPath })
    } else if (line.startsWith("@hash\t")) {
      const [, name = "", , hash = ""] = line.split("\t")
      if (name && HEX64.test(hash)) hashes.set(name, hash)
    } else if (line.startsWith("@head\t")) {
      const [, name = "", b64 = ""] = line.split("\t")
      if (name && b64) {
        const txt = Buffer.from(b64, "base64").toString("utf8")
        heads.set(name, parseDescriptionFromHead(name, txt))
      }
    }
  }

  const now = Date.now()
  const skills = new Map<string, ServerSkillInfo>()

  for (const [name, list] of entriesByName) {
    const rec = ichor.get(name)
    const by = lockBy.get(name)
    const places = list.map(e => e.place)
    const prevInfo = prev?.skills.get(name)
    const diskHash = full ? hashes.get(name) : (prevInfo?.hash ?? (rec && !by ? rec.hash : undefined))
    const description = heads.get(name) ?? prevInfo?.description

    let ours = false
    let tampered = false
    if (rec && !by) {
      const canon = list.find(e => e.place === CANONICAL_DIR)
      const inExtra = list.some(e => EXTRA_KNOWN_DIRS.includes(e.place))
      const linksOk = INSTALL_LINKS.every(l => {
        const entry = list.find(e => e.place === l.dir)
        return !!entry && entry.isLink && entry.linkTarget === `${l.prefix}${name}`
      })
      const canonOk = !!canon && !canon.isLink
      const hashOk = full ? diskHash === rec.hash : (!prevInfo?.tampered && (!diskHash || diskHash === rec.hash))
      if (canonOk && linksOk && !inExtra && hashOk) {
        ours = true
      } else {
        ours = false
        tampered = true
      }
    }

    skills.set(name, {
      name,
      ...(diskHash && { hash: diskHash }),
      ours,
      ...(tampered && { tampered: true }),
      ...(by && { by }),
      ...(description && { description }),
      places,
    })
  }

  return {
    online: true,
    at: now,
    fullAt: full ? now : prev?.fullAt,
    ichor,
    lockBy,
    anyPresent,
    unfinished,
    skills,
  }
}

async function scanServer(server: Server, full: boolean): Promise<ServerScanState> {
  if (server.rented && server.rented.state !== "awake" && server.rented.state !== "making") {
    throw new Error("This rented machine is not awake.")
  }
  const r = await run(server, SCAN_SCRIPT, { FULL_SCAN: full ? "1" : "0" }, "", full ? 90_000 : 30_000)
  if (!r.ok || !/^@done$/m.test(r.out)) {
    const why = r.err || "Could not scan skills on this server."
    const prev = serverStates.get(server.id)
    const next: ServerScanState = {
      online: false,
      at: prev?.at,
      fullAt: prev?.fullAt,
      why,
      ichor: prev?.ichor ?? new Map(),
      lockBy: prev?.lockBy ?? new Map(),
      anyPresent: prev?.anyPresent ?? new Set(),
      unfinished: prev?.unfinished ?? new Set(),
      skills: prev?.skills ?? new Map(),
    }
    serverStates.set(server.id, next)
    notifySkills()
    throw new Error(why)
  }
  const state = parseScanOutput(r.out, full, serverStates.get(server.id))
  serverStates.set(server.id, state)
  notifySkills()
  return state
}

// --- Bringing accepted skills to one server ---

function desiredForServer(server: Server): Map<string, AcceptedSkill> {
  const lib = homeFolder.library()
  const out = new Map<string, AcceptedSkill>()
  for (const acc of allAccepted().values()) {
    if (!lib.skills.has(acc.name)) continue
    if (server.rented && acc.to !== "rented") continue
    out.set(acc.name, acc)
  }
  return out
}

/**
 * Brings the accepted skill set for this kind of server (`own` vs `rented`) and resolves when it is there.
 * Throws if the server cannot be reached or the install fails; does nothing when the library is off or never read.
 */
export async function bring(server: Server): Promise<void> {
  if (!isLibraryReady()) return
  if (server.rented) {
    if (server.rented.state !== "awake" && server.rented.state !== "making") {
      throw new Error("This rented machine is not awake.")
    }
  } else if (!server.on) {
    throw new Error("This server is turned off.")
  }

  reconcileRemovedFromLibrary()

  await serializeForServer(server.id, async () => {
    const scan = await scanServer(server, false)
    const desired = desiredForServer(server)

    const lines: string[] = []
    let needsAction = scan.unfinished.size > 0

    for (const [name, rec] of scan.ichor) {
      const want = desired.get(name)
      const info = scan.skills.get(name)
      if (!want) {
        lines.push(`PRE ${name} ${rec.hash} ${rec.commit || "0000000"}`)
        lines.push(`REMOVE ${name} ${rec.hash}`)
        needsAction = true
      } else if (rec.hash !== want.hash) {
        lines.push(`PRE ${name} ${rec.hash} ${rec.commit || "0000000"}`)
        const tarB64 = Buffer.from(makeTar(want.files)).toString("base64")
        lines.push(`INSTALL ${name} ${want.hash} ${rec.hash} ${want.commit || "0000000"} ${tarB64}`)
        needsAction = true
      } else if (!info || !info.ours || info.tampered) {
        // Manifest still claims ownership, but links/dir look wrong -> run KEEP verification to clean up manifest safely.
        lines.push(`KEEP ${name} ${rec.hash} ${rec.commit || "0000000"}`)
        needsAction = true
      } else {
        lines.push(`KEEP ${name} ${rec.hash} ${rec.commit || "0000000"}`)
      }
    }

    for (const [name, want] of desired) {
      if (scan.ichor.has(name)) continue
      // Foreign skill in any known place or .skill-lock.json: never touch it. A cut install of ours is asked again:
      // the script removes it only while it is unchanged, and says `@foreign` otherwise.
      if (scan.lockBy.has(name) || (scan.anyPresent.has(name) && !scan.unfinished.has(name))) continue
      const tarB64 = Buffer.from(makeTar(want.files)).toString("base64")
      lines.push(`INSTALL ${name} ${want.hash} - ${want.commit || "0000000"} ${tarB64}`)
      needsAction = true
    }

    if (!needsAction) return

    lines.push("END")
    const r = await run(server, BRING_SCRIPT, {}, lines.join("\n") + "\n", 120_000)
    if (!r.ok || !/^@done$/m.test(r.out)) {
      const why = r.err || "Could not bring skills to this server."
      const prev = serverStates.get(server.id)
      if (prev) serverStates.set(server.id, { ...prev, online: false, why })
      notifySkills()
      throw new Error(why)
    }

    // Refresh state with a full scan so view() immediately reflects exact hashes and foreign detections.
    await scanServer(server, true)
  })
}

// --- Owner decisions: accept, where, ownerSaved, take ---

/**
 * Accepts the currently waiting version of a skill in the library.
 * Refuses if `hash` does not match the version currently waiting, if the skill is bad, or if it contains a secret.
 */
export function accept(name: string, hash: string, to?: SkillTarget): { ok: true } | { ok: false; error: string } {
  if (homeFolder.status().state === "off") return { ok: false, error: "The God's folder is turned off." }
  if (!SLUG.test(name)) return { ok: false, error: "Invalid skill name." }
  if (!HEX64.test(hash)) return { ok: false, error: "Invalid skill hash." }
  if (to !== undefined && to !== "own" && to !== "rented") return { ok: false, error: "Choose own or rented." }

  const lib = homeFolder.library()
  const sk = lib.skills.get(name)
  if (!sk) return { ok: false, error: "This skill is not in the library." }
  if (sk.bad) return { ok: false, error: sk.bad }

  const curHash = skillHash(sk.files)
  if (curHash !== hash) return { ok: false, error: "This skill changed since you looked. Read the latest version first." }

  const prev = getAccepted(name)
  if (prev && prev.hash === curHash) return { ok: false, error: "This version is already accepted." }

  for (const f of sk.files) {
    if (looksSecret(f.path) || looksSecret(Buffer.from(f.data).toString("utf8"))) {
      return { ok: false, error: "Refused: this skill contains text that looks like a key or secret." }
    }
  }

  const target: SkillTarget = to ?? prev?.to ?? "own"
  const desc = skillDescription(name, sk.files)
  saveAccepted(name, curHash, lib.commit, target, sk.files, desc)
  markAllServersForBring()
  notifySkills()
  return { ok: true }
}

/** Changes where an accepted skill may go (`"own"` or `"rented"`). Changing rented -> own removes it from rented machines. */
export function where(name: string, to: SkillTarget): { ok: true } | { ok: false; error: string } {
  if (to !== "own" && to !== "rented") return { ok: false, error: "Choose own or rented." }
  const prev = getAccepted(name)
  if (!prev) return { ok: false, error: "Accept this skill before choosing where it goes." }
  if (prev.to === to) return { ok: true }
  qSetTarget.run(to, name)
  markAllServersForBring()
  notifySkills()
  return { ok: true }
}

export type OwnerSavedInput =
  | Record<string, string>
  | Map<string, string>
  | readonly { path: string; text?: string; op?: string }[]

/**
 * Called right after the owner saves files in the page (`home.save`).
 * Auto-accepts a skill ONLY when `SKILL.md` at HEAD matches byte-for-byte what the owner wrote AND every other file in
 * the skill folder is identical (path, exec bit, bytes) to what was accepted before (or there are none).
 */
export function ownerSaved(paths: OwnerSavedInput): string[] {
  const lib = homeFolder.library()
  if (!lib.skills.size) return []

  const writtenByPath = new Map<string, string>()
  if (paths instanceof Map) {
    for (const [p, t] of paths) if (typeof p === "string" && typeof t === "string") writtenByPath.set(p, t)
  } else if (Array.isArray(paths)) {
    for (const item of paths) {
      if (!item || typeof item.path !== "string" || typeof item.text !== "string") continue
      if (item.op && item.op !== "write") continue
      writtenByPath.set(item.path, item.text)
    }
  } else if (paths && typeof paths === "object") {
    for (const [p, t] of Object.entries(paths)) if (typeof t === "string") writtenByPath.set(p, t)
  }

  const acceptedNames: string[] = []
  for (const [path, writtenText] of writtenByPath) {
    const m = /^skills\/([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)\/SKILL\.md$/.exec(path)
    if (!m) continue
    const name = m[1]!
    const sk = lib.skills.get(name)
    if (!sk || sk.bad) continue

    const headSkillMd = sk.files.find(f => f.path === "SKILL.md")
    if (!headSkillMd || headSkillMd.exec) continue
    const writtenBytes = Buffer.from(writtenText, "utf8")
    if (Buffer.compare(Buffer.from(headSkillMd.data), writtenBytes) !== 0) continue

    const prev = getAccepted(name)
    const headOthers = sk.files.filter(f => f.path !== "SKILL.md")
    const prevOthers = (prev?.files ?? []).filter(f => f.path !== "SKILL.md")
    if (headOthers.length !== prevOthers.length) continue
    let othersMatch = true
    for (let i = 0; i < headOthers.length; i++) {
      const a = headOthers[i]!, b = prevOthers[i]!
      if (a.path !== b.path || a.exec !== b.exec || Buffer.compare(Buffer.from(a.data), Buffer.from(b.data)) !== 0) {
        othersMatch = false
        break
      }
    }
    if (!othersMatch) continue

    const curHash = skillHash(sk.files)
    const desc = skillDescription(name, sk.files)
    saveAccepted(name, curHash, lib.commit, prev?.to ?? "own", sk.files, desc)
    acceptedNames.push(name)
  }

  if (acceptedNames.length) {
    markAllServersForBring()
    notifySkills()
  }
  return acceptedNames
}

/**
 * Copies a server-only skill (not yet in the library) into the library in one commit, after verifying its exact hash,
 * file types, size/count limits, and absence of keys/secrets. Marks it accepted with `to = "own"`.
 * On the source server it stays foreign and is shown as `"same"`.
 */
export async function take(name: string, serverId: string, hash: string): Promise<{ ok: true } | { ok: false; error: string }> {
  if (homeFolder.status().state === "off") return { ok: false, error: "The God's folder is turned off." }
  if (!SLUG.test(name)) return { ok: false, error: "This skill name is not allowed (use lowercase letters, numbers, and hyphens)." }
  if (!HEX64.test(hash)) return { ok: false, error: "Invalid skill hash." }
  if (homeFolder.library().skills.has(name)) return { ok: false, error: "A skill with this name is already in the library." }

  const server = get("server", serverId)
  if (!server || !server.on) return { ok: false, error: "That server is not available." }
  if (server.rented && server.rented.state !== "awake") return { ok: false, error: "That rented machine is not awake." }

  const r = await serializeForServer(server.id, () =>
    run(server, TAKE_READ_SCRIPT, { SKILL_NAME: name, EXPECT_HASH: hash }, "", 90_000),
  )
  if (!r.ok) return { ok: false, error: r.err || "Could not read the skill from that server." }
  if (/^@notfound$/m.test(r.out)) return { ok: false, error: "That skill was not found on the server." }

  const badLine = r.out.split("\n").find(l => l.startsWith("@bad\t"))
  if (badLine) {
    const [, kind = "", detail = ""] = badLine.split("\t")
    if (kind === "nonplain") return { ok: false, error: `Refused: ${detail || "an entry"} is not a plain file.` }
    if (kind === "toomany") return { ok: false, error: `Refused: this skill has too many files (limit is ${MAX_SKILL_FILES}).` }
    if (kind === "toobig") return { ok: false, error: `Refused: ${detail || "a file"} exceeds the 100 KB limit.` }
    if (kind === "totalbig") return { ok: false, error: "Refused: this skill exceeds the 2 MB total size limit." }
    return { ok: false, error: "Refused: this skill cannot be taken into the library." }
  }
  if (/^@mismatch\t/m.test(r.out)) {
    return { ok: false, error: "This skill changed on the server since you looked. Scan again first." }
  }
  if (!/^@done$/m.test(r.out)) {
    return { ok: false, error: "Could not finish reading the skill from that server." }
  }

  const files: homeFolder.LibraryFile[] = []
  let totalBytes = 0
  for (const line of r.out.split("\n")) {
    if (!line.startsWith("@file\t")) continue
    const [, ex = "0", rel = "", b64 = ""] = line.split("\t")
    if (!rel || !homeFolder.validReadPath(`skills/${name}/${rel}`)) {
      return { ok: false, error: "Refused: this skill contains a file path that is not allowed." }
    }
    const buf = Buffer.from(b64, "base64")
    if (buf.byteLength > MAX_FILE_BYTES) return { ok: false, error: `Refused: ${rel} exceeds the 100 KB limit.` }
    totalBytes += buf.byteLength
    if (totalBytes > MAX_SKILL_TOTAL_BYTES) return { ok: false, error: "Refused: this skill exceeds the 2 MB total size limit." }
    files.push({
      path: rel,
      data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      exec: ex === "1",
    })
  }

  if (!files.length) return { ok: false, error: "That skill has no files." }
  if (files.length > MAX_SKILL_FILES) return { ok: false, error: `Refused: this skill has too many files (limit is ${MAX_SKILL_FILES}).` }

  const computed = skillHash(files)
  if (computed !== hash) {
    return { ok: false, error: "The skill contents did not match the hash that was shown." }
  }

  for (const f of files) {
    if (looksSecret(f.path) || looksSecret(Buffer.from(f.data).toString("utf8"))) {
      return { ok: false, error: "Refused: this skill contains text that looks like a key or secret." }
    }
  }

  const skillMd = files.find(f => f.path === "SKILL.md")
  if (!skillMd) return { ok: false, error: "Refused: this skill is missing SKILL.md." }
  const parsed = homeFolder.parseSkill(`skills/${name}/SKILL.md`, Buffer.from(skillMd.data).toString("utf8"))
  if (!parsed.ok) return { ok: false, error: `Refused: ${parsed.error}` }

  const saved = await homeFolder.saveSkill(name, files, `Take skill ${name} into the library`, "the owner")
  if (!saved.ok) return { ok: false, error: saved.error }

  saveAccepted(name, hash, saved.commit, "own", files, parsed.description)
  markAllServersForBring()
  notifySkills()
  return { ok: true }
}

// --- Read-only views for the page ---

/** Count of library skills waiting for owner acceptance (new or changed, excluding bad skills). */
export function waiting(): number {
  if (homeFolder.status().state === "off") return 0
  const lib = homeFolder.library()
  const accepted = allAccepted()
  let n = 0
  for (const [name, sk] of lib.skills) {
    if (sk.bad) continue
    const acc = accepted.get(name)
    if (!acc || acc.hash !== skillHash(sk.files)) n++
  }
  return n
}

/** Returns the current and previously accepted texts of a library skill, so the owner can review before accepting. */
export function text(name: string): { name: string; hash: string; files: { path: string; text: string; was?: string; binary?: boolean }[] } | undefined {
  if (!SLUG.test(name)) return undefined
  const lib = homeFolder.library()
  const sk = lib.skills.get(name)
  const acc = getAccepted(name)
  if ((!sk || sk.bad) && !acc) return undefined

  const curFiles = sk && !sk.bad ? sk.files : acc!.files
  const curHash = skillHash(curFiles)
  const curMap = new Map(curFiles.map(f => [f.path, f]))
  const prevMap = acc && acc.hash !== curHash ? new Map(acc.files.map(f => [f.path, f])) : undefined

  const allPaths = new Set<string>(curMap.keys())
  if (prevMap) for (const p of prevMap.keys()) allPaths.add(p)

  const formatFile = (f: homeFolder.LibraryFile | undefined): { text: string; binary: boolean } => {
    if (!f) return { text: "", binary: false }
    if (isBinary(f.data)) return { text: `(binary file, ${f.data.byteLength} bytes)`, binary: true }
    return { text: Buffer.from(f.data).toString("utf8"), binary: false }
  }

  const files = [...allPaths]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map(path => {
      const cur = formatFile(curMap.get(path))
      const prev = prevMap ? prevMap.get(path) : undefined
      const prevFmt = prev ? formatFile(prev) : undefined
      const bin = cur.binary || !!prevFmt?.binary
      return {
        path,
        text: cur.text,
        ...(prevFmt !== undefined && { was: prevFmt.text }),
        ...(bin && { binary: true }),
      }
    })

  return { name, hash: curHash, files }
}

/** Builds the complete SkillsView snapshot for the UI page. */
export function view(): SkillsView {
  const hst = homeFolder.status()
  const lib = homeFolder.library()
  const accepted = allAccepted()

  const serversList = all("server")
    .filter(s => s.rented?.state !== "leaving")
    .sort((a, b) => {
      if (!!a.rented !== !!b.rented) return a.rented ? 1 : -1
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    })

  let latestLooked: number | undefined
  const serversView = serversList.map(s => {
    const scan = serverStates.get(s.id)
    if (scan?.at !== undefined && (latestLooked === undefined || scan.at > latestLooked)) latestLooked = scan.at
    let online = false
    let why: string | undefined
    if (s.rented && s.rented.state === "asleep") {
      online = false
      why = "Asleep."
    } else if (s.rented && s.rented.state === "making") {
      online = false
      why = "Starting..."
    } else if (!s.on) {
      online = false
      why = "Off."
    } else if (!s.load?.online) {
      online = false
      why = s.load?.error || "Offline."
    } else if (scan && !scan.online) {
      online = false
      why = scan.why
    } else {
      online = true
    }
    return {
      id: s.id,
      rented: !!s.rented,
      online,
      ...(scan?.at !== undefined && { at: scan.at }),
      ...(why && { why }),
    }
  })

  // Collect all skill names: everything in library + everything discovered on any server.
  const allNames = new Set<string>()
  for (const name of lib.skills.keys()) allNames.add(name)
  for (const s of serversList) {
    const scan = serverStates.get(s.id)
    if (!scan) continue
    for (const name of scan.skills.keys()) allNames.add(name)
  }

  const skillsRows: SkillRow[] = []

  for (const name of [...allNames].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const libSk = lib.skills.get(name)
    const acc = libSk ? accepted.get(name) : undefined
    const inLibrary = !!libSk
    const libHash = libSk && !libSk.bad ? skillHash(libSk.files) : undefined

    let waitingInfo: SkillRow["waiting"]
    if (libSk && !libSk.bad && libHash && (!acc || acc.hash !== libHash)) {
      waitingInfo = {
        hash: libHash,
        who: libSk.who || "unknown",
        why: libSk.why || "",
        at: libSk.at,
        changed: !!acc,
      }
    }

    let description = ""
    if (libSk && !libSk.bad) description = skillDescription(name, libSk.files)
    if (!description && acc?.description) description = acc.description
    if (!description) {
      for (const s of serversList) {
        const d = serverStates.get(s.id)?.skills.get(name)?.description
        if (d) {
          description = d
          break
        }
      }
    }

    // For server-only skills (not in library), check if multiple servers disagree on hash.
    const nonLibHashes = new Set<string>()
    if (!inLibrary) {
      for (const s of serversList) {
        const info = serverStates.get(s.id)?.skills.get(name)
        if (info?.hash) nonLibHashes.add(info.hash)
      }
    }

    const on: SkillOn[] = serversList.map(s => {
      const scan = serverStates.get(s.id)
      const srvView = serversView.find(x => x.id === s.id)!
      if (!scan || !srvView.online) {
        return {
          server: s.id,
          state: "unknown",
          ours: false,
          ...(srvView.why && { why: srvView.why }),
        }
      }
      const info = scan.skills.get(name)
      const lockBy = info?.by ?? scan.lockBy.get(name)

      if (inLibrary) {
        if (libSk.bad) {
          if (info) {
            return {
              server: s.id,
              state: acc && info.hash === acc.hash ? "same" : "different",
              ours: info.ours,
              ...(lockBy && { by: lockBy }),
              ...(info.hash && { hash: info.hash }),
            }
          }
          return { server: s.id, state: "missing", ours: false, ...(lockBy && { by: lockBy }) }
        }
        if (!acc) {
          if (info) {
            return {
              server: s.id,
              state: info.hash && info.hash === libHash ? "same" : "different",
              ours: false,
              ...(lockBy && { by: lockBy }),
              ...(info.hash && { hash: info.hash }),
            }
          }
          return {
            server: s.id,
            state: "waiting",
            ours: false,
            ...(lockBy && { by: lockBy }),
          }
        }
        // Accepted skill in library
        if (s.rented && acc.to === "own") {
          if (info) {
            return {
              server: s.id,
              state: "not-allowed",
              ours: false,
              ...(lockBy && { by: lockBy }),
              ...(info.hash && { hash: info.hash }),
              why: "Own servers only; foreign copy left alone.",
            }
          }
          return {
            server: s.id,
            state: "not-allowed",
            ours: false,
            ...(lockBy && { by: lockBy }),
          }
        }
        if (info) {
          if (info.hash) {
            const same = info.hash === acc.hash
            return {
              server: s.id,
              state: same ? "same" : "different",
              ours: info.ours,
              ...(lockBy && { by: lockBy }),
              hash: info.hash,
              ...(!info.ours && info.tampered && { why: "Changed on the server, so Ichor leaves it alone." }),
            }
          }
          return {
            server: s.id,
            state: "unknown",
            ours: info.ours,
            ...(lockBy && { by: lockBy }),
          }
        }
        return {
          server: s.id,
          state: "missing",
          ours: false,
          ...(lockBy && { by: lockBy }),
          ...(lockBy && { why: `Kept by ${lockBy}.` }),
        }
      }

      // Server-only skill (not in library)
      if (!info) {
        return {
          server: s.id,
          state: "missing",
          ours: false,
          ...(lockBy && { by: lockBy }),
        }
      }
      const state: SkillOn["state"] = !info.hash
        ? "unknown"
        : nonLibHashes.size > 1
          ? "different"
          : "same"
      return {
        server: s.id,
        state,
        ours: info.ours,
        ...(lockBy && { by: lockBy }),
        ...(info.hash && { hash: info.hash }),
      }
    })

    skillsRows.push({
      name,
      description,
      library: inLibrary,
      ...(acc && { to: acc.to }),
      accepted: !!acc,
      ...(waitingInfo && { waiting: waitingInfo }),
      ...(libSk?.bad && { bad: libSk.bad }),
      on,
    })
  }

  return {
    state: hst.state,
    ...(lib.commit && { commit: lib.commit }),
    ...((lib.offline || hst.offline) && { why: lib.offline || hst.offline }),
    ...(latestLooked !== undefined && { looked: latestLooked }),
    servers: serversView,
    skills: skillsRows,
  }
}

// --- Full scan trigger and background loop ---

/** Triggers an immediate full scan (with hashes) on all eligible online servers in parallel. */
export async function look(): Promise<void> {
  const servers = all("server").filter(canLoopTouch)
  await Promise.all(
    servers.map(s =>
      serializeForServer(s.id, () => scanServer(s, true)).catch(() => {}),
    ),
  )
}

// Subscriptions for library and server transitions.
let lastHomeCommit = ""
homeFolder.listenHome(() => {
  const lib = homeFolder.library()
  reconcileRemovedFromLibrary()
  if (lib.commit && lib.commit !== lastHomeCommit) {
    lastHomeCommit = lib.commit
    markAllServersForBring()
  }
  notifySkills()
})

const wasOnline = new Map<string, boolean>()
listen(c => {
  if (c.kind !== "server") return
  if ("gone" in c) {
    serverStates.delete(c.gone)
    wasOnline.delete(c.gone)
    bringWanted.delete(c.gone)
    fullWanted.delete(c.gone)
    notifySkills()
    return
  }
  const s = c.doc
  const nowUp = canLoopTouch(s)
  const prevUp = wasOnline.get(s.id) ?? false
  wasOnline.set(s.id, nowUp)
  if (nowUp && !prevUp) {
    bringWanted.add(s.id)
    fullWanted.add(s.id)
    retryAfter.delete(s.id)
  }
  if (!nowUp && prevUp) {
    const prev = serverStates.get(s.id)
    if (prev && prev.online) serverStates.set(s.id, { ...prev, online: false, why: s.load?.error || "Offline." })
  }
  notifySkills()
})

/**
 * Background loop for skill syncing and server scanning.
 * - Immediately brings accepted skills when library or decisions change, or when a server comes back online.
 * - Quick look (directory & manifest list, no file hashing) about every 30 s.
 * - Full scan (with content hashes) about every 5 minutes, after a change, and when `look()` is called.
 * - Never calls a rented machine that is not awake, and one slow server never holds up the others.
 */
export async function skillsLoop(signal?: AbortSignal): Promise<void> {
  // Seed initial online servers for first sync + full scan.
  for (const s of all("server")) {
    const up = canLoopTouch(s)
    wasOnline.set(s.id, up)
    if (up) {
      bringWanted.add(s.id)
      fullWanted.add(s.id)
    }
  }

  while (!signal?.aborted) {
    homeFolder.homeTick()
    const now = Date.now()
    const ready = isLibraryReady()

    for (const s of all("server")) {
      if (!canLoopTouch(s) || inFlight.has(s.id)) continue
      const waitUntil = retryAfter.get(s.id) ?? 0
      if (now < waitUntil) continue
      const st = serverStates.get(s.id)
      const needsBring = ready && bringWanted.has(s.id)
      const needsFull = fullWanted.has(s.id) || !st?.fullAt || now - st.fullAt >= skillsTiming.fullMs
      const needsQuick = !st?.at || now - st.at >= skillsTiming.quickMs

      if (!needsBring && !needsFull && !needsQuick) continue

      inFlight.add(s.id)
      if (needsBring) bringWanted.delete(s.id)
      if (needsFull) fullWanted.delete(s.id)

      void (async () => {
        try {
          if (needsBring) {
            await bring(s)
            retryAfter.delete(s.id)
            if (needsFull && !serverStates.get(s.id)?.fullAt) {
              await serializeForServer(s.id, () => scanServer(s, true))
            }
          } else if (needsFull) {
            const scanned = await serializeForServer(s.id, () => scanServer(s, true))
            retryAfter.delete(s.id)
            if (serverNeedsBring(s, scanned)) bringWanted.add(s.id)
          } else if (needsQuick) {
            const scanned = await serializeForServer(s.id, () => scanServer(s, false))
            retryAfter.delete(s.id)
            if (serverNeedsBring(s, scanned)) bringWanted.add(s.id)
          }
        } catch {
          // Recorded on serverStates by bring/scanServer; retry later without stalling other servers.
          if (needsBring) bringWanted.add(s.id)
          retryAfter.set(s.id, Date.now() + 5_000)
        } finally {
          inFlight.delete(s.id)
        }
      })()
    }

    await new Promise<void>(resolve => {
      if (signal?.aborted) return resolve()
      const t = setTimeout(resolve, skillsTiming.tickMs)
      signal?.addEventListener("abort", () => { clearTimeout(t); resolve() }, { once: true })
    })
  }
}
