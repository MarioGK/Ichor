/**
 * Synchronizes accepted skills from the God's home repository (`skills/<name>/`) to own servers and rented machines.
 * Keeps owner acceptance state and accepted file blobs (base64-encoded) in private-store (`skills_accepted`),
 * never in store.ts. Never overwrites, links over, or removes any foreign skill or modified Ichor skill.
 * Far-side scripts use only bash, coreutils, and tar, with all content passed through `run()` stdin (`input`).
 */
import { createHash } from "node:crypto"
import * as homeFolder from "./home.ts"
import { confirmPrivate, privateTable } from "./private-store.ts"
import { looksSecret } from "./secret.ts"
import { skillBringScript } from "./skill-bring.ts"
import { SkillCheckQueue, type Check } from "./skill-check-queue.ts"
import { makeSkillScan } from "./skill-scan.ts"
import { skillDispatch } from "./skill-dispatch.ts"
import { run } from "./servers.ts"
import { all, get, listen } from "./store.ts"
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
  ".opencode/skills",
  ".config/opencode/skills",
  ".config/opencode/skill",
]
const ALL_KNOWN_DIRS: readonly string[] = [
  CANONICAL_DIR,
  ...INSTALL_LINKS.map(l => l.dir),
  ...EXTRA_KNOWN_DIRS,
]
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
  fullTimeoutMs: 90_000,
  quickTimeoutMs: 30_000,
  retryMs: 5_000,
}

// --- Public types (exact exported names and shapes) ---

export type SkillOn = {
  server: string
  state: "same" | "different" | "missing" | "waiting" | "unknown"
  ours: boolean
  by?: string
  hash?: string
  why?: string
}

export type SkillRow = {
  name: string
  description: string
  library: boolean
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

// --- Private store: `skills_accepted` ---

type AcceptedRow = {
  name: string
  hash: string
  commit_sha: string
  files_json: string
  description: string
  at: number
}

type StoredFile = { path: string; b64: string; exec: boolean }

type AcceptedSkill = {
  name: string
  hash: string
  commit: string
  files: homeFolder.LibraryFile[]
  description: string
  at: number
}

const acceptedTable = privateTable<AcceptedRow>("skills_accepted")

function acceptedFiles(row: AcceptedRow): homeFolder.LibraryFile[] {
  let raw: StoredFile[] = []
  try { raw = JSON.parse(row.files_json) as StoredFile[] } catch {}
  return raw.map(f => {
    const buf = Buffer.from(f.b64, "base64")
    return { path: f.path, data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), exec: !!f.exec }
  })
}

// Legacy rows may have a target field. Acceptance now applies to every worker.
function decodeAccepted(row: AcceptedRow): AcceptedSkill {
  return {
    name: row.name,
    hash: row.hash,
    commit: row.commit_sha,
    get files() { return acceptedFiles(row) },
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
  const row = acceptedTable.get(name)
  return row ? decodeAccepted(row) : undefined
}

function allAccepted(): Map<string, AcceptedSkill> {
  const map = new Map<string, AcceptedSkill>()
  const rows = acceptedTable.all().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const row of rows) map.set(row.name, decodeAccepted(row))
  return map
}

function saveAccepted(name: string, hash: string, commit: string, files: readonly homeFolder.LibraryFile[], description: string) {
  acceptedTable.set(name, {
    name,
    hash,
    commit_sha: commit,
    files_json: encodeFiles(files),
    description,
    at: Date.now(),
  })
}

// --- Hashing, binary detection, and tar builder ---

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

/** POSIX tar encoder with pax extended paths for a skill's files (supports binary data, subdirs, and 0755/0644 modes). */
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

  function entry(path: string, data: Uint8Array, mode: number, type: "0" | "x") {
    const hdr = new Uint8Array(512)
    writeStr(hdr, 0, 100, path)
    writeOct(hdr, 100, 8, mode)
    writeOct(hdr, 108, 8, 0)
    writeOct(hdr, 116, 8, 0)
    writeOct(hdr, 124, 12, data.byteLength)
    writeOct(hdr, 136, 12, 0)
    hdr.fill(0x20, 148, 156)
    hdr[156] = type.charCodeAt(0)
    writeStr(hdr, 257, 6, "ustar")
    hdr[262] = 0
    writeStr(hdr, 263, 2, "00")

    let sum = 0
    for (let i = 0; i < 512; i++) sum += hdr[i]!
    const chk = sum.toString(8).padStart(6, "0")
    writeStr(hdr, 148, 6, chk)
    hdr[154] = 0
    hdr[155] = 0x20

    chunks.push(hdr)
    if (data.byteLength > 0) {
      const paddedLen = Math.ceil(data.byteLength / 512) * 512
      const dataBlock = new Uint8Array(paddedLen)
      dataBlock.set(data, 0)
      chunks.push(dataBlock)
    }
  }

  for (const f of sorted) {
    if (Buffer.byteLength(f.path) > 100) {
      // A POSIX pax path overrides the following header's short name. The
      // record length includes its own decimal digits, the space and newline.
      const field = ` path=${f.path}\n`
      const bytes = Buffer.byteLength(field)
      let length = bytes + 1
      while (length !== bytes + String(length).length) length = bytes + String(length).length
      entry("PaxHeader", Buffer.from(length + field), 0o644, "x")
    }
    entry(f.path, f.data, f.exec ? 0o755 : 0o644, "0")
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

const SCAN_SCRIPT = makeSkillScan(HASH_DIR_FN, KNOWN_DIRS_BASH)

const BRING_SCRIPT = skillBringScript(HASH_DIR_FN, KNOWN_DIRS_BASH, EXTRA_DIRS_BASH)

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
  conflict?: boolean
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
const checks = new SkillCheckQueue(checkServer)
const bringWanted = new Set<string>()
const fullWanted = new Set<string>()
const retryAfter = new Map<string, number>()
const decisions = skillDispatch()
const listeners = new Set<() => void>()

/** Subscribe to changes in skill view state (acceptance, scans, brings, library updates). */
export const listenSkills = (f: () => void) => (listeners.add(f), () => void listeners.delete(f))

function notifySkills() {
  for (const f of listeners) try { f() } catch {}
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
      acceptedTable.del(acc.name)
      removedAny = true
    }
  }
  if (removedAny) {
    markAllServersForBring(true)
    notifySkills()
  }
}

function markAllServersForBring(immediate = false) {
  for (const s of all("server")) {
    if (s.on && (!s.rented || s.rented.state === "awake")) {
      bringWanted.add(s.id)
      retryAfter.delete(s.id)
      if (immediate && canLoopTouch(s)) decisions.wake(s.id)
    }
  }
}

function serverNeedsBring(server: Server, scan: ServerScanState): boolean {
  if (!isLibraryReady()) return false
  if (scan.unfinished.size) return true
  const desired = desiredSkills()
  for (const [name, rec] of scan.ichor) {
    const want = desired.get(name)
    const info = scan.skills.get(name)
    if (!want || rec.hash !== want.hash || !info || !info.ours || info.tampered) return true
  }
  for (const name of desired.keys()) {
    if (scan.ichor.has(name) || scan.lockBy.has(name)) continue
    // A foreign entry blocks writes, but a dangling link alone cannot supply a skill at startup.
    if (!scan.anyPresent.has(name) || (server.rented?.state === "making" && !scan.skills.has(name))) return true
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
        commit: typeof v.commit === "string" && /^[a-f0-9]{7,64}$/.test(v.commit) ? v.commit : "",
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
  const extraPresent = new Set<string>()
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
      if (SLUG.test(name)) unfinished.add(name)
    } else if (line.startsWith("@entry\t")) {
      const fields = line.split("\t")
      const [, place = "", name = "", hasSkill = "0", isLink = "0", linkTarget = "", realPath = ""] = fields
      if (!place || !name || fields.length < 7) throw new Error("Incomplete skill directory entry.")
      anyPresent.add(name)
      if (EXTRA_KNOWN_DIRS.includes(place)) extraPresent.add(name)
      if (hasSkill !== "1") continue
      let list = entriesByName.get(name)
      if (!list) {
        list = []
        entriesByName.set(name, list)
      }
      list.push({ place, name, hasSkill: true, isLink: isLink === "1", linkTarget, realPath })
    } else if (line.startsWith("@hash\t")) {
      const [, name = "", place = "", hash = ""] = line.split("\t")
      if (!HEX64.test(hash) || entriesByName.get(name)?.[0]?.place !== place) {
        throw new Error(`Could not verify the hash of skill ${name}.`)
      }
      hashes.set(name, hash)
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
    if (full && !diskHash) throw new Error(`Could not verify the hash of skill ${name}.`)
    const description = heads.get(name) ?? prevInfo?.description

    let ours = false
    let tampered = false
    if (rec && !by) {
      const canon = list.find(e => e.place === CANONICAL_DIR)
      const linksOk = INSTALL_LINKS.every(l => {
        const entry = list.find(e => e.place === l.dir)
        return !!entry && entry.isLink && entry.linkTarget === `${l.prefix}${name}`
      })
      const canonOk = !!canon && !canon.isLink
      const hashOk = full ? diskHash === rec.hash : (!prevInfo?.tampered && (!diskHash || diskHash === rec.hash))
      if (canonOk && linksOk && !extraPresent.has(name) && hashOk) {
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
      conflict: list.some(entry => entry.realPath !== list[0]!.realPath),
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

// Re-read before every transport and before publishing. A removed id may already
// have been reused by the time a slow command returns.
type CurrentServer = () => Server

function currentServer(id: string, removed: AbortSignal, requested?: Server): CurrentServer {
  const expected = requested ?? get("server", id)
  return () => {
    const s = get("server", id)
    if (!s || !expected || removed.aborted || s.ssh !== expected.ssh ||
        !!s.rented !== !!expected.rented || s.rented?.instance !== expected.rented?.instance ||
        s.rented?.project !== expected.rented?.project || s.rented?.key !== expected.rented?.key ||
        !(canLoopTouch(s) || (requested?.rented?.state === "making" && s.rented?.state === "making"))) {
      throw new Error("This server is no longer available.")
    }
    return s
  }
}

async function withFailureState(id: string, current: CurrentServer, work: () => Promise<void>) {
  try {
    await work()
    retryAfter.delete(id)
  } catch (error) {
    current()
    const prev = serverStates.get(id)
    const why = (error instanceof Error ? error.message : String(error)) || "Could not check skills."
    serverStates.set(id, {
      online: false, why, at: prev?.at, fullAt: prev?.fullAt,
      ichor: prev?.ichor ?? new Map(),
      lockBy: prev?.lockBy ?? new Map(),
      anyPresent: prev?.anyPresent ?? new Set(),
      unfinished: prev?.unfinished ?? new Set(),
      skills: prev?.skills ?? new Map(),
    })
    retryAfter.set(id, Date.now() + skillsTiming.retryMs)
    notifySkills()
    throw error
  }
}

async function scanServer(current: CurrentServer, full: boolean): Promise<ServerScanState> {
  const server = current()
  const prev = serverStates.get(server.id)
  // A quick listing cannot clear an earlier verification failure.
  full ||= prev?.online === false
  const ms = full ? skillsTiming.fullTimeoutMs : skillsTiming.quickTimeoutMs
  const r = await run(server, SCAN_SCRIPT, { FULL_SCAN: full ? "1" : "0" }, "", ms)
  if (!r.ok) throw new Error(r.err || "Skill scan failed on this server.")
  if (!/(?:^|\n)@done\s*$/.test(r.out)) throw new Error(r.err || "Incomplete skill scan (missing @done).")
  current()
  const state = parseScanOutput(r.out, full, prev)
  serverStates.set(server.id, state)
  notifySkills()
  return state
}

async function checkServer(id: string, check: Check, removed: AbortSignal) {
  const background = check.background && !check.background.signal?.aborted
  if (!background && !check.manual) return
  const current = currentServer(id, removed)
  current()
  if (!check.manual && Date.now() < (retryAfter.get(id) ?? 0)) return
  const install = background && isLibraryReady() && bringWanted.delete(id)
  // Consume only the requests known at start. Changes during the scan stay pending.
  const full = fullWanted.delete(id) || check.full || !!install
  try {
    await withFailureState(id, current, async () => {
      const scan = await scanServer(current, full)
      if (!background || check.background?.signal?.aborted) return
      if (install || serverNeedsBring(current(), scan)) {
        const verified = full ? scan : await scanServer(current, true)
        if (!check.background?.signal?.aborted) await installSkills(current, verified, check.background?.signal)
      }
    })
  } catch (error) {
    if (!removed.aborted && install) bringWanted.add(id)
    throw error
  }
}

// --- Bringing accepted skills to one server ---

function safeFiles(name: string, files: homeFolder.LibraryFile[]) {
  return !looksSecret(name) && files.some(f => f.path === "SKILL.md") && files.every(f =>
    homeFolder.validReadPath(`skills/${name}/${f.path}`) &&
    !looksSecret(f.path) && !looksSecret(Buffer.from(f.data).toString("utf8")))
}

function desiredSkills(): Map<string, AcceptedSkill> {
  const lib = homeFolder.library()
  const out = new Map<string, AcceptedSkill>()
  for (const acc of allAccepted().values()) {
    if (!lib.skills.has(acc.name) || !/^[a-f0-9]{7,64}$/.test(acc.commit)) continue
    // A newer HEAD can still be waiting. Validate the accepted snapshot itself.
    const files = acc.files
    if (!safeFiles(acc.name, files) || skillHash(files) !== acc.hash) continue
    out.set(acc.name, { ...acc, files })
  }
  return out
}

/**
 * Brings every accepted shared skill to this server and resolves when it is there.
 * Throws if the server cannot be reached or the install fails; does nothing when the library is off or never read.
 */
export async function bring(server: Server): Promise<void> {
  await bringSkills(server)
  // Background dispatch skips starting machines. Check the last full scan against
  // current decisions, including withdrawals made while the worker was writing.
  if (server.rented?.state === "making" && isLibraryReady()) {
    const scan = serverStates.get(server.id)
    if (!scan?.online || serverNeedsBring(server, scan)) throw new Error("The worker's skills are not current yet.")
  }
}

function eligible(id: string, signal?: AbortSignal) {
  const current = get("server", id)
  return !signal?.aborted && current && canLoopTouch(current) ? current : undefined
}

async function bringSkills(server: Server): Promise<void> {
  if (!isLibraryReady()) return
  if (server.rented) {
    if (server.rented.state !== "awake" && server.rented.state !== "making") {
      throw new Error("This rented machine is not awake.")
    }
  } else if (!server.on) {
    throw new Error("This server is turned off.")
  }

  reconcileRemovedFromLibrary()

  await checks.exclusive(server.id, async removed => {
    const current = currentServer(server.id, removed, server)
    await withFailureState(server.id, current, async () => {
      const scan = await scanServer(current, true)
      await installSkills(current, scan)
    })
  })
}

async function installSkills(current: CurrentServer, scan: ServerScanState, signal?: AbortSignal) {
  if (!isLibraryReady()) return
  async function send(lines: string[], desired: Map<string, AcceptedSkill>) {
    // Agent fallback and multipart exec may resume after a revision changes or is withdrawn.
    function recheck() {
      if (signal?.aborted || !isLibraryReady()) throw new Error("Skill delivery stopped.")
      current()
      const latest = desiredSkills()
      if (latest.size !== desired.size || [...desired].some(([name, skill]) => latest.get(name)?.hash !== skill.hash)) {
        throw new Error("Shared library changed during delivery.")
      }
    }
    lines.push("END")
    const r = await run(current(), BRING_SCRIPT, {}, lines.join("\n") + "\n", 120_000, recheck)
    if (!r.ok || !/^@done$/m.test(r.out)) throw new Error(r.err || "Could not bring skills to this server.")
  }

  // A fallback swap may also have stopped between renames, leaving only dangling links.
  // Let the locked script restore it before deciding whether an update is safe.
  if (scan.unfinished.size || [...scan.ichor.keys()].some(name => !scan.skills.has(name))) {
    const desired = desiredSkills()
    const recovery: string[] = []
    for (const [name, rec] of scan.ichor) {
      const missing = !scan.skills.has(name) && !scan.unfinished.has(name)
      recovery.push(`${missing ? "MISSING" : "PRE"} ${name} ${rec.hash} ${rec.commit || "0000000"}`)
    }
    for (const name of scan.unfinished) {
      const want = desired.get(name)
      recovery.push(`RECOVER ${name} ${want?.hash ?? "-"} ${want?.commit || "-"}`)
    }
    await send(recovery, desired)
    if (signal?.aborted || !isLibraryReady()) return
    scan = await scanServer(current, true)
    if (scan.unfinished.size) throw new Error("Skill recovery is incomplete.")
    if (signal?.aborted || !isLibraryReady()) return
  }

  const desired = desiredSkills()
  const lines: string[] = []
  let needsAction = false

  for (const [name, rec] of scan.ichor) {
    const want = desired.get(name)
    const info = scan.skills.get(name)
    if (!want) {
      lines.push(`PRE ${name} ${rec.hash} ${rec.commit || "0000000"}`)
      lines.push(`REMOVE ${name} ${rec.hash}`)
      needsAction = true
    } else if (info?.ours && rec.hash !== want.hash) {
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
    if (scan.lockBy.has(name) || scan.anyPresent.has(name)) continue
    const tarB64 = Buffer.from(makeTar(want.files)).toString("base64")
    lines.push(`INSTALL ${name} ${want.hash} - ${want.commit || "0000000"} ${tarB64}`)
    needsAction = true
  }

  if (!needsAction) return

  await send(lines, desired)
  if (signal?.aborted) return

  // Verify the actual disk after an install, including any foreign detections.
  await scanServer(current, true)
}

// --- Owner decisions: accept, ownerSaved, take ---

/**
 * Accepts the currently waiting version of a skill in the library.
 * Refuses if `hash` does not match the version currently waiting, if the skill is bad, or if it contains a secret.
 */
export function accept(name: string, hash: string): { ok: true } | { ok: false; error: string } {
  if (homeFolder.status().state === "off") return { ok: false, error: "The God's folder is turned off." }
  if (!SLUG.test(name)) return { ok: false, error: "Invalid skill name." }
  if (!HEX64.test(hash)) return { ok: false, error: "Invalid skill hash." }

  const lib = homeFolder.library()
  const sk = lib.skills.get(name)
  if (!sk) return { ok: false, error: "This skill is not in the library." }
  if (sk.bad) return { ok: false, error: sk.bad }

  const curHash = skillHash(sk.files)
  if (curHash !== hash) return { ok: false, error: "This skill changed since you looked. Read the latest version first." }

  const prev = getAccepted(name)
  if (prev && prev.hash === curHash) return { ok: false, error: "This version is already accepted." }

  if (!safeFiles(name, sk.files)) return { ok: false, error: "Refused: this skill contains text that looks like a key or secret." }

  const desc = skillDescription(name, sk.files)
  saveAccepted(name, curHash, lib.commit, sk.files, desc)
  markAllServersForBring(true)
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
  let changed = false
  for (const [path, writtenText] of writtenByPath) {
    const m = /^skills\/([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)\/SKILL\.md$/.exec(path)
    if (!m) continue
    const name = m[1]!
    const sk = lib.skills.get(name)
    if (!sk || sk.bad || !safeFiles(name, sk.files)) continue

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
    if (prev?.hash !== curHash) changed = true
    const desc = skillDescription(name, sk.files)
    saveAccepted(name, curHash, lib.commit, sk.files, desc)
    acceptedNames.push(name)
  }

  if (acceptedNames.length) {
    if (changed) markAllServersForBring(true)
    notifySkills()
  }
  return acceptedNames
}

/**
 * Copies a server-only skill (not yet in the library) into the library in one commit, after verifying its exact hash,
 * file types, size/count limits, and absence of keys/secrets. Accepts it for every worker.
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

  const r = await checks.exclusive(server.id, removed =>
    run(currentServer(server.id, removed)(), TAKE_READ_SCRIPT, { SKILL_NAME: name, EXPECT_HASH: hash }, "", 90_000),
  ).catch(error => ({ ok: false, out: "", err: String(error) }))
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

  return addSkill(name, files, hash)
}

export function publishMethod(name: string, text: string, token: string, checkOnly: boolean) {
  const files = [{ path: "SKILL.md", data: Buffer.from(text), exec: false }]
  return addSkill(name, files, skillHash(files), { token, checkOnly })
}

async function addSkill(
  name: string, files: homeFolder.LibraryFile[], hash: string,
  publication?: { token: string; checkOnly: boolean },
): Promise<{ ok: true } | { ok: false; error: string; unpublished?: boolean }> {
  if (skillHash(files) !== hash) {
    return { ok: false, error: "The skill contents did not match the hash that was shown." }
  }

  const skillMd = files.find(f => f.path === "SKILL.md")
  if (!skillMd) return { ok: false, error: "Refused: this skill is missing SKILL.md." }
  if (!safeFiles(name, files)) return { ok: false, error: "Refused: this skill contains text that looks like a key or secret." }
  const parsed = homeFolder.parseSkill(`skills/${name}/SKILL.md`, Buffer.from(skillMd.data).toString("utf8"))
  if (!parsed.ok) return { ok: false, error: `Refused: ${parsed.error}` }

  const why = publication ? "Add reviewed skill" : `Take skill ${name} into the library`
  const saved = await homeFolder.saveSkill(name, files, why, "the owner", publication)
  if (!saved.ok) return saved

  if (publication) {
    // A matching Git trailer proves this push, but the skill may have changed since.
    const library = homeFolder.library()
    const current = library.skills.get(name)
    if (library.offline || !current || current.bad || skillHash(current.files) !== hash) {
      return { ok: false, error: "Could not verify the reviewed skill in the library." }
    }
    const previous = getAccepted(name)
    if (previous) {
      if (previous.hash !== hash) return { ok: false, error: "Another revision was accepted." }
      await confirmPrivate("skills_accepted", name)
      return { ok: true }
    }
  }

  saveAccepted(name, hash, saved.commit, files, parsed.description)
  markAllServersForBring(true)
  notifySkills()
  if (publication) await confirmPrivate("skills_accepted", name)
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
        // Only the primary copy is hashed. Another client can load a different directory.
        if (info?.conflict) {
          return {
            server: s.id,
            state: "different",
            ours: false,
            ...(lockBy && { by: lockBy }),
            why: "Multiple copies on this server. Ichor leaves them alone.",
          }
        }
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
      checks.check(s.id, { full: true, manual: true }).catch(() => {}),
    ),
  )
}

// Subscriptions for library and server transitions.
let lastHomeCommit = ""
let libraryReady = false
homeFolder.listenHome(() => {
  const lib = homeFolder.library()
  reconcileRemovedFromLibrary()
  const ready = isLibraryReady()
  const firstSnapshot = ready && !libraryReady
  libraryReady = ready
  if (firstSnapshot || (lib.commit && lib.commit !== lastHomeCommit)) {
    lastHomeCommit = lib.commit
    markAllServersForBring(firstSnapshot)
  }
  notifySkills()
})

const connections = new Map<string, { up: boolean; connected: boolean }>()
function rememberConnection(s: Server) {
  const previous = connections.get(s.id)
  const up = canLoopTouch(s)
  const connected = !!s.agent?.connected
  connections.set(s.id, { up, connected })
  return { up, wasUp: previous?.up, reconnected: connected && !previous?.connected }
}

listen(c => {
  if (c.kind !== "server") return
  if ("gone" in c) {
    checks.remove(c.gone)
    serverStates.delete(c.gone)
    connections.delete(c.gone)
    retryAfter.delete(c.gone)
    bringWanted.delete(c.gone)
    fullWanted.delete(c.gone)
    notifySkills()
    return
  }
  const s = c.doc
  const { up, wasUp, reconnected } = rememberConnection(s)
  if (up && (!wasUp || reconnected)) {
    bringWanted.add(s.id)
    fullWanted.add(s.id)
    retryAfter.delete(s.id)
    decisions.wake(s.id)
  }
  if (!up && wasUp) {
    const prev = serverStates.get(s.id)
    if (prev && prev.online) serverStates.set(s.id, { ...prev, online: false, why: s.load?.error || "Offline." })
  }
  notifySkills()
})

/**
 * Background loop for skill syncing and server scanning.
 * - Wakes on owner decisions, reconnects and the first library snapshot. Periodic work retries failures.
 * - Quick look (directory & manifest list, no file hashing) about every 30 s.
 * - Full scan (with content hashes) about every 5 minutes, after a change, and when `look()` is called.
 * - Never calls a rented machine that is not awake, and one slow server never holds up the others.
 */
export async function skillsLoop(signal?: AbortSignal): Promise<void> {
  // Seed initial online servers for first sync + full scan.
  for (const s of all("server")) {
    if (rememberConnection(s).up) {
      retryAfter.delete(s.id)
      bringWanted.add(s.id)
      fullWanted.add(s.id)
    }
  }

  function schedule(s: Server, periodic: boolean) {
    if (signal?.aborted || !canLoopTouch(s) || decisions.busy(s.id)) return
    const now = Date.now()
    if (now < (retryAfter.get(s.id) ?? 0)) return
    const st = serverStates.get(s.id)
    const needsBring = isLibraryReady() && bringWanted.has(s.id)
    const needsFull = fullWanted.has(s.id) || !st?.online || !st?.fullAt || now - st.fullAt >= skillsTiming.fullMs
    const needsQuick = !st?.at || now - st.at >= skillsTiming.quickMs
    if (!needsBring && (!periodic || (!needsFull && !needsQuick))) return

    decisions.started(s.id)
    void checks.check(s.id, { full: needsFull, manual: false, background: { signal } })
      .catch(() => {})
      .finally(() => decisions.finished(s.id))
  }

  await decisions.run(id => {
    const s = eligible(id, signal)
    if (s) {
      retryAfter.delete(id)
      schedule(s, false)
    }
  }, () => {
    homeFolder.homeTick()
    for (const s of all("server")) schedule(s, true)
  }, () => skillsTiming.tickMs, signal)
}
