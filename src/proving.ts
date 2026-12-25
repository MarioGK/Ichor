/** Runs task and quest proofs on an own server in a fresh checkout, hides secrets, and keeps the real output. */
import { createHash } from "node:crypto"
import { keep, read } from "./media.ts"
import { hide } from "./secret.ts"
import { allowed, reserve, room, run } from "./servers.ts"
import { all, get } from "./store.ts"
import type { Project, Proof, ProofRun, Prove, Server, WaitCause } from "./types.ts"

const LEAST_DISK_GB = 8
const MAX_PER_SERVER = 3
const OUT_MAX = 8_000
const SERVER_CAP = 102_400

/** Timing defaults; tests may set `seconds` to shorten the command time limit. */
export const timing = {
  /** Overrides `Prove.minutes` when set (in seconds). */
  seconds: undefined as number | undefined,
  /** Seconds per minute for `Prove.minutes`. */
  minuteSeconds: 60,
  /** Leftover checkouts older than this many hours are removed at the next run. */
  pruneHours: 2,
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex")

function clampMinutes(minutes?: number): number {
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) return 5
  return Math.min(30, minutes)
}

function limitSeconds(what: Prove): number {
  if (timing.seconds !== undefined) return Math.max(1, Math.round(timing.seconds))
  return Math.max(1, Math.round(clampMinutes(what.minutes) * timing.minuteSeconds))
}

/** Validates a relative file path for `before` runs: no leading `/`, no `..`, no options, no control chars. */
function checkFilePath(raw: string): { ok: true; path: string } | { ok: false; why: string } {
  if (!raw || /[\0\r\n\\]/.test(raw)) return { ok: false, why: `Invalid test file path: ${raw.slice(0, 120)}` }
  if (raw.startsWith("/") || raw.startsWith("-") || raw.startsWith(":(")) {
    return { ok: false, why: `Invalid test file path: ${raw}` }
  }
  const parts = raw.split("/")
  if (parts.some(seg => seg === "..")) return { ok: false, why: `Invalid test file path: ${raw}` }
  const cleaned = parts.filter(seg => seg !== "" && seg !== ".").join("/")
  if (!cleaned || cleaned === "." || cleaned.startsWith("-")) {
    return { ok: false, why: `Invalid test file path: ${raw}` }
  }
  return { ok: true, path: cleaned }
}

function validRef(ref: string | undefined): ref is string {
  return !!ref && !ref.startsWith("-") && !/[\s\0]/.test(ref)
}

function repoId(projectId: string): string {
  return projectId.replace(/[^A-Za-z0-9._-]/g, "_") || "project"
}

/** Own servers only (never rented) that are on, online and allowed, with the most room. Same wait words as `place()`. */
function pickServer(p: Project, quest?: string): Server | { wait: string; cause?: WaitCause } {
  const may = all("server").filter(s => !s.rented && s.on && allowed(p, s))
  const best = may.map(s => ({ s, r: room(s, quest) })).sort((a, b) => b.r - a.r)[0]
  if (best && best.r > 0) return best.s
  if (may.some(s => !s.load)) return { wait: "The servers are being measured." }
  if (!may.length) return { wait: "This project allows no server that is on.", cause: "room" }
  if (!may.some(s => s.load?.online)) return { wait: "No server answers.", cause: "room" }
  if (may.every(s => !s.load?.online || (s.load.diskGb ?? Infinity) < LEAST_DISK_GB)) {
    return { wait: "The disk is full on every server. Free some space.", cause: "room" }
  }
  return { wait: "All servers are full. It starts as soon as one has room.", cause: "room" }
}

// Per-server concurrency queue: at most 3 commands at a time per server.
const serverSlots = new Map<string, { active: number; queue: (() => void)[] }>()

async function withServerSlot<T>(serverId: string, fn: () => Promise<T>): Promise<T> {
  let slot = serverSlots.get(serverId)
  if (!slot) {
    slot = { active: 0, queue: [] }
    serverSlots.set(serverId, slot)
  }
  if (slot.active >= MAX_PER_SERVER) {
    await new Promise<void>(resolve => slot!.queue.push(resolve))
  } else {
    slot.active++
  }
  try {
    return await fn()
  } finally {
    const next = slot.queue.shift()
    if (next) next()
    else {
      slot.active--
      if (slot.active === 0) serverSlots.delete(serverId)
    }
  }
}

/** Looks up a finished `ProofRun` with the same key already stored on a task or quest of this project. */
function findCachedRun(projectId: string, key: string): ProofRun | undefined {
  const quests = all("quest").filter(q => q.project === projectId)
  for (const q of quests) {
    for (const pr of q.proofs ?? []) {
      if (pr.now?.key === key) return pr.now
      if (pr.before?.key === key) return pr.before
    }
  }
  const questIds = new Set(quests.map(q => q.id))
  for (const t of all("task")) {
    if (!questIds.has(t.quest)) continue
    for (const pr of t.proofs ?? []) {
      if (pr.now?.key === key) return pr.now
      if (pr.before?.key === key) return pr.before
    }
  }
}

type RunResult = { run: ProofRun } | { wait: string; cause?: WaitCause } | { bad: string }
const inflight = new Map<string, Promise<RunResult>>()

// --- Output sanitization, secret hiding and middle cut ---

const END_PRIVATE_KEY = /^[^\n]*-----END [A-Z ]{0,40}PRIVATE KEY(?: [A-Z ]{0,20})?-----*[^\n]*(?:\n|$)/m
const BEGIN_PRIVATE_KEY = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: [A-Z ]{0,20})?-*/

function cleanText(raw: string): string {
  return raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b(?:[()#%*+][0-9A-Za-z]|[@-Z\\-_])/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
}

/** Drops everything up to an END private key line when an END line appears before any BEGIN line. */
function dropLeadingKeyTail(text: string): string {
  let out = text
  for (;;) {
    const end = END_PRIVATE_KEY.exec(out)
    if (!end) return out
    const begin = BEGIN_PRIVATE_KEY.exec(out)
    if (begin && begin.index < end.index) return out
    out = out.slice(end.index + end[0].length)
  }
}

function trimHeadLine(s: string, budget: number): string {
  if (s.length <= budget) return s.endsWith("\n") ? s.slice(0, -1) : s
  let h = s.slice(0, budget)
  if (s[budget] !== "\n") {
    const nl = h.lastIndexOf("\n")
    if (nl > 0) h = h.slice(0, nl)
  }
  return h.endsWith("\n") ? h.slice(0, -1) : h
}

function trimTailLine(s: string, budget: number): string {
  if (s.length <= budget) return s.startsWith("\n") ? s.slice(1) : s
  let t = s.slice(-budget)
  if (s[s.length - budget - 1] !== "\n") {
    const nl = t.indexOf("\n")
    if (nl >= 0 && nl < t.length - 1) t = t.slice(nl + 1)
  }
  return t.startsWith("\n") ? t.slice(1) : t
}

/** Cuts the middle of already-hidden output to at most `max` characters at line ends. */
function cutMiddle(head: string, tail: string | undefined, extraOmitted = 0, max = OUT_MAX): string {
  if (tail === undefined && extraOmitted === 0 && head.length <= max) return head
  const headSrc = head
  const tailSrc = tail ?? head
  const sepMax = 48
  const budget = Math.max(0, max - sepMax)
  const headBudget = Math.floor(budget / 2)
  const tailBudget = budget - headBudget
  let h = trimHeadLine(headSrc, headBudget)
  let t = trimTailLine(tailSrc, tailBudget)
  const omitted = tail === undefined
    ? Math.max(0, head.length - h.length - t.length) + extraOmitted
    : Math.max(0, head.length - h.length) + Math.max(0, tail.length - t.length) + extraOmitted
  const marker = `... (${omitted} characters left out) ...`
  const join = () => [h, marker, t].filter(Boolean).join("\n")
  let res = join()
  if (res.length > max) {
    const over = res.length - max
    if (h.length >= over) h = h.slice(0, h.length - over)
    else t = t.slice(Math.min(t.length, over))
    res = join()
  }
  return res.slice(0, max)
}

function sanitizeOutput(raw: { all?: string; head?: string; tail?: string; omittedBytes?: number }): string {
  if (raw.all !== undefined) {
    const cleaned = dropLeadingKeyTail(cleanText(raw.all))
    const hidden = hide(cleaned)
    return cutMiddle(hidden, undefined, 0, OUT_MAX)
  }
  const head = hide(cleanText(raw.head ?? ""))
  const tail = hide(dropLeadingKeyTail(cleanText(raw.tail ?? "")))
  return cutMiddle(head, tail, raw.omittedBytes ?? 0, OUT_MAX)
}

function lastNonEmptyLine(text: string): string {
  const lines = text.split("\n")
  for (let i = lines.length - 1; i >= 0; i--) {
    const s = lines[i]!.trim()
    if (s) return s.length <= 200 ? s : `${s.slice(0, 199)}…`
  }
  return ""
}

// --- Remote server scripts ---

const GIT_ENV = `export GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=3 GIT_CONFIG_KEY_0=gc.auto GIT_CONFIG_VALUE_0=0 GIT_CONFIG_KEY_1=maintenance.auto GIT_CONFIG_VALUE_1=false GIT_CONFIG_KEY_2=commit.gpgsign GIT_CONFIG_VALUE_2=false`

/** Ensures the bare clone exists, fetches needed commits under flock, prunes old checkouts, and resolves trees/files. */
const PREP_SCRIPT = `set -e
${GIT_ENV}
root="$HOME/ichor/proofs"
mkdir -p "$root"
d="$root/\${ID:?}.git"
prune_min="\${PRUNE_MIN:-120}"
find "$root" -maxdepth 1 -mindepth 1 -type d -name 'wt-*' -mmin +"$prune_min" -exec rm -rf -- {} + 2>/dev/null || true
(
  exec 9>"$d.lock"
  flock -w 200 9
  if [ ! -f "$d/HEAD" ]; then
    rm -rf -- "$d"
    git clone --bare -q "$URL" "$d"
  fi
  git -C "$d" remote set-url origin "$URL"
  git -C "$d" worktree prune --expire "\${prune_min}.minutes.ago" 2>/dev/null || true
  fetch_ref() {
    local c="$1"
    [ -z "$c" ] && return 0
    if ! git -C "$d" cat-file -e "\${c}^{commit}" 2>/dev/null; then
      git -C "$d" fetch -q origin "$c" 2>/dev/null || git -C "$d" fetch -q origin '+refs/heads/*:refs/remotes/origin/*' '+refs/tags/*:refs/tags/*'
    fi
  }
  fetch_ref "$COMMIT"
  fetch_ref "\${BASE:-}"
)
ct=$(git -C "$d" rev-parse --verify "\${COMMIT}^{tree}")
printf '@commit-tree %s\\n' "$ct"
if [ -n "\${BASE:-}" ]; then
  bt=$(git -C "$d" rev-parse --verify "\${BASE}^{tree}")
  printf '@base-tree %s\\n' "$bt"
fi
if [ -n "\${CHECK_FILES:-}" ]; then
  while IFS= read -r f; do
    [ -z "$f" ] && continue
    if obj=$(git -C "$d" rev-parse --verify "\${COMMIT}:\${f}" 2>/dev/null); then
      printf '@file %s %s\\n' "$obj" "$f"
    else
      printf '@missing %s\\n' "$f"
    fi
  done <<< "$CHECK_FILES"
fi
printf '@prep-ok\\n'`

/** Runs one command in its own fresh detached worktree with timeout, ICHOR_PROOF cleanup, and capped output. */
const RUN_SCRIPT = `set -e
${GIT_ENV}
root="$HOME/ichor/proofs"
mkdir -p "$root"
d="$root/\${ID:?}.git"
wt=$(mktemp -d "$root/wt-XXXXXX")
out=$(mktemp "$root/out-XXXXXX")
rcf=$(mktemp "$root/rc-XXXXXX")
hf=$(mktemp "$root/hf-XXXXXX")
tf=$(mktemp "$root/tf-XXXXXX")
tf2=$(mktemp "$root/tf2-XXXXXX")

kill_proof_procs() {
  local pids p found i
  pids=$(grep -z -l -F -x -- "ICHOR_PROOF=$KEY" /proc/[0-9]*/environ 2>/dev/null | sed 's|/proc/||;s|/environ||') || true
  found=0
  for p in $pids; do
    [ "$p" = "$$" ] && continue
    [ -O "/proc/$p" ] || continue
    kill -TERM "$p" 2>/dev/null || true
    found=1
  done
  if [ "$found" -eq 1 ]; then
    sleep 0.2
    for i in 1 2 3; do
      pids=$(grep -z -l -F -x -- "ICHOR_PROOF=$KEY" /proc/[0-9]*/environ 2>/dev/null | sed 's|/proc/||;s|/environ||') || true
      found=0
      for p in $pids; do
        [ "$p" = "$$" ] && continue
        [ -O "/proc/$p" ] || continue
        kill -KILL "$p" 2>/dev/null || true
        found=1
      done
      [ "$found" -eq 0 ] && break
      sleep 0.05
    done
  fi
}

cleaned_procs=0
cleanup() {
  [ "\${cleaned_procs:-0}" -eq 1 ] || kill_proof_procs
  if [ -n "\${wt:-}" ]; then
    git -C "$d" worktree remove --force "$wt" 2>/dev/null || true
    rm -rf -- "$wt" 2>/dev/null || true
  fi
  rm -f -- "\${out:-}" "\${rcf:-}" "\${hf:-}" "\${tf:-}" "\${tf2:-}" 2>/dev/null || true
}
trap cleanup EXIT

git -C "$d" worktree add -q --detach "$wt" "$CHECKOUT"
if [ -n "\${FILES:-}" ]; then
  while IFS= read -r f; do
    [ -z "$f" ] && continue
    if ! git -C "$wt" checkout "$NEW_COMMIT" -- ":(literal)$f" 2>/dev/null; then
      printf '@bad-file %s\\n@proof-done\\n' "$f"
      exit 0
    fi
  done <<< "$FILES"
fi

t0=$(date +%s%3N)
set +e
(
  cd "$wt"
  env CI=1 NO_COLOR=1 ICHOR_PROOF="$KEY" timeout -k 5 "$LIMIT" bash -c 'got_term=0; trap "got_term=1" TERM; bash -c "$1"; rc=$?; [ "$got_term" -eq 0 ] && printf "%d" "$rc" > "$2"' _ "$CMD" "$rcf" </dev/null >"$out" 2>&1
)
trc=$?
set -e
t1=$(date +%s%3N)
kill_proof_procs
cleaned_procs=1

ms=$((t1 - t0))
[ "$ms" -lt 0 ] && ms=0
got=$(cat "$rcf" 2>/dev/null || true)
late=0
code="$got"
if [ -z "$got" ] && { [ "$trc" -eq 124 ] || [ "$trc" -eq 137 ]; }; then
  late=1
  code=""
elif [ -z "$got" ]; then
  code="$trc"
fi

sz=$(wc -c < "$out" | tr -d '[:space:]')
cap=${SERVER_CAP}
printf '@code %s\\n@late %s\\n@ms %s\\n@size %s\\n' "$code" "$late" "$ms" "$sz"
if [ "$sz" -le $((cap * 2)) ]; then
  printf '@all '
  base64 < "$out" | tr -d '\\n\\r'
  printf '\\n'
else
  head -c "$cap" "$out" > "$hf"
  hsz=$(wc -c < "$hf" | tr -d '[:space:]')
  hlb=$(tail -c 1 "$hf" | od -An -tx1 | tr -d ' \\n\\r\\t')
  if [ "$hlb" != "0a" ]; then
    hpart=$(tail -n 1 "$hf" | wc -c | tr -d '[:space:]')
    if [ "$hpart" -lt "$hsz" ]; then
      hkeep=$((hsz - hpart))
      head -c "$hkeep" "$hf" > "$tf2"
      mv "$tf2" "$hf"
      hsz="$hkeep"
    fi
  fi
  tail -c $((cap + 1)) "$out" > "$tf"
  tfb=$(head -c 1 "$tf" | od -An -tx1 | tr -d ' \\n\\r\\t')
  tail -c +2 "$tf" > "$tf2"
  if [ "$tfb" != "0a" ]; then
    tsz0=$(wc -c < "$tf2" | tr -d '[:space:]')
    tfirst=$(head -n 1 "$tf2" | wc -c | tr -d '[:space:]')
    if [ "$tfirst" -lt "$tsz0" ]; then
      tail -c +$((tfirst + 1)) "$tf2" > "$tf"
      mv "$tf" "$tf2"
    fi
  fi
  tsz=$(wc -c < "$tf2" | tr -d '[:space:]')
  omitted=$((sz - hsz - tsz))
  [ "$omitted" -lt 0 ] && omitted=0
  printf '@omitted %s\\n@head ' "$omitted"
  base64 < "$hf" | tr -d '\\n\\r'
  printf '\\n@tail '
  base64 < "$tf2" | tr -d '\\n\\r'
  printf '\\n'
fi
printf '@proof-done\\n'`

type PrepInfo = {
  commitTree: string
  baseTree?: string
  files: Map<string, string>
  missing: Set<string>
}

async function prepRepo(
  server: Server,
  p: Project,
  commit: string,
  base: string | undefined,
  filesToCheck: string[],
): Promise<PrepInfo | { wait: string; cause?: WaitCause }> {
  const pruneMin = Math.max(1, Math.round(timing.pruneHours * 60))
  const env: Record<string, string> = {
    ID: repoId(p.id),
    URL: p.url,
    COMMIT: commit,
    PRUNE_MIN: String(pruneMin),
    ...(base ? { BASE: base } : {}),
    ...(filesToCheck.length ? { CHECK_FILES: filesToCheck.join("\n") } : {}),
  }
  const r = await run(server, PREP_SCRIPT, env, "", 180_000).catch(e => ({ ok: false, out: "", err: String(e) }))
  if (!r.ok || !/^@prep-ok$/m.test(r.out)) {
    const detail = r.err || "The server did not finish preparing the repository."
    const isGit = /\b(git|fatal:|repository|ref|object|fetch|clone)\b/i.test(detail)
    return { wait: isGit ? `Git waits: ${detail}` : `Server ${server.id} failed: ${detail}`, cause: isGit ? "git" : "room" }
  }
  const commitTree = /^@commit-tree ([0-9a-f]+)$/m.exec(r.out)?.[1]
  if (!commitTree) return { wait: `Server ${server.id} gave no commit tree.`, cause: "room" }
  const baseTree = /^@base-tree ([0-9a-f]+)$/m.exec(r.out)?.[1]
  const files = new Map<string, string>()
  const missing = new Set<string>()
  for (const line of r.out.split("\n")) {
    if (line.startsWith("@file ")) {
      const sp = line.indexOf(" ", 6)
      if (sp > 6) files.set(line.slice(sp + 1), line.slice(6, sp))
    } else if (line.startsWith("@missing ")) {
      missing.add(line.slice(9))
    }
  }
  return { commitTree, baseTree, files, missing }
}

async function executeRun(
  server: Server,
  p: Project,
  spec: {
    key: string
    checkout: string
    tree: string
    newCommit: string
    files: string[]
    cmd: string
    limitSec: number
  },
): Promise<RunResult> {
  return withServerSlot(server.id, async () => {
    const env: Record<string, string> = {
      ID: repoId(p.id),
      CHECKOUT: spec.checkout,
      NEW_COMMIT: spec.newCommit,
      CMD: spec.cmd,
      KEY: spec.key,
      LIMIT: String(spec.limitSec),
      ...(spec.files.length ? { FILES: spec.files.join("\n") } : {}),
    }
    const outerMs = spec.limitSec * 1000 + 90_000
    const r = await run(server, RUN_SCRIPT, env, "", outerMs).catch(e => ({ ok: false, out: "", err: String(e) }))
    if (!r.ok || !/^@proof-done$/m.test(r.out)) {
      const detail = r.err || "The connection ended before the command finished."
      return { wait: `Server ${server.id} failed: ${detail}`, cause: "room" }
    }
    const badFile = /^@bad-file (.*)$/m.exec(r.out)?.[1]
    if (badFile) return { bad: `File "${badFile}" could not be checked out from the new commit.` }

    const lateStr = /^@late ([01])$/m.exec(r.out)?.[1]
    const codeStr = /^@code (.*)$/m.exec(r.out)?.[1]
    const msStr = /^@ms (\d+)$/m.exec(r.out)?.[1]
    if (!lateStr || codeStr === undefined || !msStr) {
      return { wait: `Server ${server.id} gave an incomplete proof answer.`, cause: "room" }
    }
    const late = lateStr === "1"
    const code = late ? null : Number(codeStr)
    if (!late && !Number.isInteger(code)) {
      return { wait: `Server ${server.id} gave an invalid exit code.`, cause: "room" }
    }
    const ms = Number(msStr)

    const decodeB64 = (b64: string) => new TextDecoder("utf-8", { fatal: false }).decode(Buffer.from(b64, "base64"))
    const allMatch = /^@all (.*)$/m.exec(r.out)
    let outputText: string
    if (allMatch) {
      outputText = sanitizeOutput({ all: decodeB64(allMatch[1]!) })
    } else {
      const headB64 = /^@head (.*)$/m.exec(r.out)?.[1] ?? ""
      const tailB64 = /^@tail (.*)$/m.exec(r.out)?.[1] ?? ""
      const omittedBytes = Number(/^@omitted (\d+)$/m.exec(r.out)?.[1] ?? 0)
      outputText = sanitizeOutput({ head: decodeB64(headB64), tail: decodeB64(tailB64), omittedBytes })
    }

    const hiddenCmd = hide(spec.cmd).replace(/\r?\n/g, " ")
    const header = [
      `$ ${hiddenCmd}`,
      `exit ${code === null ? "timeout" : code} · ${(ms / 1000).toFixed(1)}s · ${server.id} · ${spec.checkout.slice(0, 8)}`,
    ].join("\n")
    const docText = outputText ? `${header}\n\n${outputText}` : `${header}\n`

    let outId: string | undefined
    try {
      const media = await keep(new TextEncoder().encode(docText), {
        name: `proof-${spec.checkout.slice(0, 8)}.txt`,
        by: "ichor",
        project: p.id,
        type: "text/plain",
      })
      outId = media.id
    } catch (e) {
      console.warn("Proof output could not be stored:", e instanceof Error ? e.message : String(e))
    }

    const proofRun: ProofRun = {
      key: spec.key,
      commit: spec.checkout,
      tree: spec.tree,
      code,
      ...(late ? { late: true } : {}),
      ms,
      at: Date.now(),
      server: server.id,
      last: lastNonEmptyLine(outputText),
      ...(outId ? { out: outId } : {}),
    }
    return { run: proofRun }
  })
}

function runOrReuse(
  server: Server,
  p: Project,
  spec: {
    key: string
    checkout: string
    tree: string
    newCommit: string
    files: string[]
    cmd: string
    limitSec: number
  },
): Promise<RunResult> {
  const cached = findCachedRun(p.id, spec.key)
  if (cached) return Promise.resolve({ run: cached })
  const existing = inflight.get(spec.key)
  if (existing) return existing
  const promise = executeRun(server, p, spec).finally(() => {
    if (inflight.get(spec.key) === promise) inflight.delete(spec.key)
  })
  inflight.set(spec.key, promise)
  return promise
}

/** Pure verdict for a proof run (and optional run on the code from before). */
export function verdict(what: Prove, now: ProofRun, before?: ProofRun): { state: "ok" | "bad"; why?: string } {
  const expected = what.exit ?? 0
  const mins = clampMinutes(what.minutes)
  if (now.late || now.code === null) {
    return { state: "bad", why: `Stopped after ${mins} ${mins === 1 ? "minute" : "minutes"} (time limit).` }
  }
  if (now.code !== expected) {
    return { state: "bad", why: `Exited with ${now.code}, expected ${expected}.` }
  }
  if (what.before) {
    if (!before) return { state: "bad", why: "It did not run on the code from before." }
    if (!before.late && before.code !== null && before.code === expected) {
      return { state: "bad", why: "It also passes on the code from before, so it proves nothing." }
    }
  } else if (before && !before.late && before.code !== null && before.code === expected) {
    return { state: "bad", why: "It also passes on the code from before, so it proves nothing." }
  }
  return { state: "ok" }
}

/** Runs all `run` wants side by side on one own server; picture and page wants come back with state `none`. */
export async function prove(
  p: Project,
  x: { quest?: string; commit: string; base?: string; wants: Prove[] },
): Promise<{ wait: string; cause?: WaitCause } | { proofs: Proof[] }> {
  const wants = x.wants ?? []
  if (!wants.length) return { proofs: [] }

  const storedWhat = (w: Prove): Prove => (w.run !== undefined ? { ...w, run: hide(w.run) } : { ...w })

  const hasRuns = wants.some(w => typeof w.run === "string" && w.run.trim().length > 0)
  if (!hasRuns) {
    return {
      proofs: wants.map((w, i) => ({ id: `P${i + 1}`, what: storedWhat(w), state: "none" })),
    }
  }

  if (!validRef(x.commit)) {
    return {
      proofs: wants.map((w, i) =>
        w.run ? { id: `P${i + 1}`, what: storedWhat(w), state: "bad", why: "Invalid commit reference." } : { id: `P${i + 1}`, what: storedWhat(w), state: "none" },
      ),
    }
  }

  const needsBase = wants.some(w => !!w.run && !!w.before)
  const server = pickServer(p, x.quest)
  if ("wait" in server) return server

  const qn = x.quest ? get("quest", x.quest)?.n : undefined
  const release = reserve(server.id, qn ? `[Q${qn}] proof` : "proof")
  try {
    // Validate `files` paths up front and gather unique valid paths to resolve in `commit`.
    const pathErrors = new Map<number, string>()
    const cleanFilesByWant = new Map<number, string[]>()
    const uniqueFiles = new Set<string>()
    for (let i = 0; i < wants.length; i++) {
      const w = wants[i]!
      if (!w.run || !w.before) continue
      const list: string[] = []
      for (const raw of w.files ?? []) {
        const chk = checkFilePath(raw)
        if (!chk.ok) { pathErrors.set(i, chk.why); break }
        list.push(chk.path)
        uniqueFiles.add(chk.path)
      }
      if (!pathErrors.has(i)) cleanFilesByWant.set(i, [...new Set(list)].sort())
    }

    const prepBase = needsBase && validRef(x.base) ? x.base : undefined
    const prep = await prepRepo(server, p, x.commit, prepBase, [...uniqueFiles])
    if ("wait" in prep) return prep

    type EntryResult = { proof: Proof } | { wait: string; cause?: WaitCause }
    const results: EntryResult[] = await Promise.all(
      wants.map(async (w, i): Promise<EntryResult> => {
        const id = `P${i + 1}`
        const what = storedWhat(w)
        if (!w.run || !w.run.trim()) {
          return { proof: { id, what, state: "none" } }
        }
        const pathErr = pathErrors.get(i)
        if (pathErr) {
          return { proof: { id, what, state: "bad", why: pathErr } }
        }

        const cmd = w.run
        const lim = limitSeconds(w)
        const nowKey = sha256(JSON.stringify(["now", p.id, prep.commitTree, cmd, lim]))

        if (w.before) {
          if (!prepBase || !prep.baseTree) {
            return { proof: { id, what, state: "bad", why: "No base commit was given for the code from before." } }
          }
          const files = cleanFilesByWant.get(i) ?? []
          const missing = files.find(f => prep.missing.has(f) || !prep.files.has(f))
          if (missing) {
            return { proof: { id, what, state: "bad", why: `File "${missing}" is not in the new commit.` } }
          }
          const fileEntries = files.map(f => [f, prep.files.get(f)!] as const)
          const beforeKey = sha256(JSON.stringify(["before", p.id, prep.baseTree, fileEntries, cmd, lim]))

          const [nowRes, beforeRes] = await Promise.all([
            runOrReuse(server, p, { key: nowKey, checkout: x.commit, tree: prep.commitTree, newCommit: x.commit, files: [], cmd, limitSec: lim }),
            runOrReuse(server, p, { key: beforeKey, checkout: prepBase, tree: prep.baseTree, newCommit: x.commit, files, cmd, limitSec: lim }),
          ])
          if ("wait" in nowRes) return nowRes
          if ("wait" in beforeRes) return beforeRes
          if ("bad" in nowRes) return { proof: { id, what, state: "bad", why: nowRes.bad } }
          if ("bad" in beforeRes) return { proof: { id, what, state: "bad", why: beforeRes.bad } }

          const v = verdict(what, nowRes.run, beforeRes.run)
          return {
            proof: {
              id,
              what,
              state: v.state,
              now: nowRes.run,
              before: beforeRes.run,
              ...(v.why ? { why: v.why } : {}),
            },
          }
        }

        const nowRes = await runOrReuse(server, p, {
          key: nowKey,
          checkout: x.commit,
          tree: prep.commitTree,
          newCommit: x.commit,
          files: [],
          cmd,
          limitSec: lim,
        })
        if ("wait" in nowRes) return nowRes
        if ("bad" in nowRes) return { proof: { id, what, state: "bad", why: nowRes.bad } }

        const v = verdict(what, nowRes.run)
        return {
          proof: {
            id,
            what,
            state: v.state,
            now: nowRes.run,
            ...(v.why ? { why: v.why } : {}),
          },
        }
      }),
    )

    const waited = results.find((r): r is { wait: string; cause?: WaitCause } => "wait" in r)
    if (waited) return waited
    return { proofs: results.map(r => (r as { proof: Proof }).proof) }
  } finally {
    release()
  }
}

/** Formats command, exit code, time and the end of stored output for sending back to an agent. */
export async function proofText(proof: Proof, most = 3_000): Promise<string> {
  const limit = Math.max(0, Math.floor(most))
  if (!limit) return ""
  const lines: string[] = []
  if (proof.what.run) lines.push(`$ ${hide(proof.what.run).replace(/\r?\n/g, " ")}`)
  else if (proof.what.page) lines.push(`Page: ${proof.what.page}`)
  else if (proof.what.picture) lines.push(`Picture: ${proof.what.picture}`)

  if (proof.now) {
    const status = proof.now.late || proof.now.code === null ? "timed out" : `exit ${proof.now.code}`
    lines.push(`Now: ${status} in ${(proof.now.ms / 1000).toFixed(1)}s`)
  }
  if (proof.before) {
    const status = proof.before.late || proof.before.code === null ? "timed out" : `exit ${proof.before.code}`
    lines.push(`Before: ${status} in ${(proof.before.ms / 1000).toFixed(1)}s`)
  }
  if (proof.why) lines.push(`Why: ${proof.why}`)

  const head = lines.join("\n")
  if (head.length >= limit) return head.slice(0, limit)

  let body = ""
  const mediaId = proof.now?.out ?? proof.before?.out
  if (mediaId) {
    const got = await read(mediaId).catch(() => undefined)
    if (got) {
      const full = new TextDecoder("utf-8", { fatal: false }).decode(got.bytes)
      // Drop our 2-line storage header (`$ cmd\nexit ...`) so we don't repeat it.
      const sep = full.indexOf("\n\n")
      body = sep >= 0 ? full.slice(sep + 2) : ""
    }
  }
  if (!body && proof.now?.last) body = proof.now.last
  body = hide(body).trimEnd()
  if (!body) return head

  const avail = limit - head.length - 1
  if (avail <= 0) return head
  if (body.length <= avail) return `${head}\n${body}`

  const prefix = "...\n"
  const tailBudget = Math.max(0, avail - prefix.length)
  if (!tailBudget) return head
  let tail = body.slice(-tailBudget)
  if (body[body.length - tailBudget - 1] !== "\n") {
    const nl = tail.indexOf("\n")
    if (nl >= 0 && nl < tail.length - 1) tail = tail.slice(nl + 1)
  }
  return `${head}\n${prefix}${tail}`.slice(0, limit)
}
