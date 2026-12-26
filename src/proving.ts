/** Runs task and quest proofs on an own server in a fresh checkout, hides secrets, and keeps the real output. */
import { createHash } from "node:crypto"
import { agentWorkshop } from "./agent-workshop.ts"
import { agentFailure, agentFinish, agentProof, agentSetup, agentWait, providerWait } from "./agent-proof.ts"
import { keep, read } from "./media.ts"
import { proveKey, required, type ProofScope } from "./proof-scope.ts"
import { hide } from "./secret.ts"
import { run, takes } from "./servers.ts"
import { elsewhere, queued, shopServers, shopWait, takeAgain, takeShop, type Shop } from "./shop.ts"
import { WAIT_SHOP } from "./status.ts"
import { all, get } from "./store.ts"
import type { Project, Proof, ProofRun, Prove, Server, Task, WaitCause } from "./types.ts"

/** Commands of one job that run side by side: three, and more on a server with very many cores. Each may use several cores itself. On a rented machine more than it has cores: a test of a page mostly waits for its browser. */
const perServer = (id: string) => {
  if (typeof timing.slots === "number" && Number.isFinite(timing.slots) && timing.slots >= 1) return Math.floor(timing.slots)
  const s = get("server", id), cores = s?.load?.cores ?? 0
  return Math.max(3, s?.rented ? Math.ceil(cores * 1.5) : Math.floor(cores / 12))
}
const OUT_MAX = 8_000
/** A command that ran longer than this is tried again side by side with others. */
const SLOW_MS = 45_000
const SERVER_CAP = 102_400

/** Timing defaults; tests may set `seconds` to shorten the command time limit. */
export const timing = {
  /** Overrides `Prove.minutes` when set (in seconds). */
  seconds: undefined as number | undefined,
  /** Seconds per minute for `Prove.minutes`. */
  minuteSeconds: 60,
  /** Leftover checkouts older than this many hours are removed at the next run. */
  pruneHours: 2,
  /** How often it looks whether a workshop is free, and for how long. */
  shopMs: 500, shopWaitMs: 20 * 60_000,
  /** Test-only override for commands allowed side by side on one server. */
  slots: undefined as number | undefined,
}

export { proveKey }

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

const GIT_AUTH = /permission denied|authentication failed|could not read username|repository not found/i

// The commands running side by side on a server, bounded by perServer(id).
type ServerSlot = { active: number; queue: (() => void)[] }
const serverSlots = new Map<string, ServerSlot>()

/** Whether a rented machine can run one command more than it has cores: those that wait for a browser need hardly any. Not when memory is short. */
export function roomForMore(s: Server | undefined, active: number): boolean {
  const l = s?.load
  return !!s?.rented && !!l?.online && active < l.cores * 3 && l.load1 < l.cores * 0.75 && l.freeGb > 2.5
}
/** One more every two seconds, so that the next look already sees what the last one costs. */
let looking: ReturnType<typeof setInterval> | undefined
function lookForRoom() {
  looking ??= setInterval(() => {
    let waits = false
    for (const [id, slot] of serverSlots) {
      const head = slot.queue[0]
      if (head && slot.active >= perServer(id) && roomForMore(get("server", id), slot.active)) { slot.queue.shift(); slot.active++; head() }
      queued.set(id, slot.queue.length)
      if (slot.queue.length) waits = true
    }
    if (!waits) { clearInterval(looking); looking = undefined; queued.clear() }
  }, 2_000)
}

function drainServerSlot(serverId: string, slot: ServerSlot) {
  while (slot.queue.length > 0 && slot.active < perServer(serverId)) {
    const head = slot.queue.shift()!
    slot.active++
    head()
  }
  if (slot.active === 0 && slot.queue.length === 0) {
    serverSlots.delete(serverId)
  }
}

async function withServerSlot<T>(serverId: string, fn: () => Promise<T>, free = false): Promise<T> {
  if (free) return await fn()
  let slot = serverSlots.get(serverId)
  if (!slot) {
    slot = { active: 0, queue: [] }
    serverSlots.set(serverId, slot)
  }
  if (slot.queue.length === 0 && slot.active < perServer(serverId)) {
    slot.active++
  } else {
    await new Promise<void>(resolve => { slot!.queue.push(resolve); lookForRoom() })
  }
  try {
    return await fn()
  } finally {
    slot.active--
    drainServerSlot(serverId, slot)
  }
}

const matchesExpectedRun = (run: ProofRun | undefined, key: string, expected: number): run is ProofRun =>
  !!run && run.key === key && !run.late && run.code !== null && run.code === expected

/** Looks up a finished `ProofRun` with the same key and expected exit already stored on a task or quest of this project. */
function findCachedRun(projectId: string, key: string, expected = 0): ProofRun | undefined {
  const quests = all("quest").filter(q => q.project === projectId)
  for (const q of quests) {
    for (const pr of q.proofs ?? []) {
      if (matchesExpectedRun(pr.now, key, expected)) return pr.now
      if (matchesExpectedRun(pr.before, key, expected)) return pr.before
    }
  }
  const questIds = new Set(quests.map(q => q.id))
  for (const t of all("task")) {
    if (!questIds.has(t.quest)) continue
    for (const pr of t.proofs ?? []) {
      if (matchesExpectedRun(pr.now, key, expected)) return pr.now
      if (matchesExpectedRun(pr.before, key, expected)) return pr.before
    }
  }
}

type RunResult = { run: ProofRun; failure?: string } | { wait: string; cause?: WaitCause } | { bad: string }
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
find "$root" -maxdepth 1 -mindepth 1 -type d \\( -name 'wt-*' -o -name 'tmp-*' \\) -mmin +"$prune_min" -exec rm -rf -- {} + 2>/dev/null || true
(
  exec 9>"$d.lock"
  flock -w 200 9
  if [ ! -f "$d/HEAD" ]; then
    rm -rf -- "$d"
    git clone --bare -q "$URL" "$d"
  fi
  [ "$(git -C "$d" config remote.origin.url)" = "$URL" ] || git -C "$d" remote set-url origin "$URL"
  git -C "$d" worktree prune --expire "\${prune_min}.minutes.ago" 2>/dev/null || true
  fetch_ref() {
    local c="$1"
    [ -z "$c" ] && return 0
    if ! git -C "$d" cat-file -e "\${c}^{commit}" 2>/dev/null; then
      git -C "$d" fetch -q origin "$c" 2>/dev/null || git -C "$d" fetch -q origin '+refs/heads/*:refs/remotes/origin/*' '+refs/tags/*:refs/tags/*'
    fi
  }
  fetch_ref "$COMMIT"
  for b in \${BASES:-}; do fetch_ref "$b"; done
)
ct=$(git -C "$d" rev-parse --verify "\${COMMIT}^{tree}")
printf '@commit-tree %s\\n' "$ct"
for b in \${BASES:-}; do
  bt=$(git -C "$d" rev-parse --verify "\${b}^{tree}")
  printf '@base-tree %s %s\\n' "$b" "$bt"
done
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
const RUN_SCRIPT = (agent: boolean) => `set -e
${GIT_ENV}
root="$HOME/ichor/proofs"
mkdir -p "$root"
# On a rented machine a command ends with its connection, and each release of Ichor cuts that. So the work goes on by itself, and this only waits for it.
if [ -n "\${ICHOR_RENTED:-}" ] && [ -z "\${ICHOR_ALONE:-}" ] && [ -f "$0" ] && command -v setsid >/dev/null 2>&1; then
  find "$root" -maxdepth 1 -name 'say-*' -mmin +120 -delete 2>/dev/null || true
  say=$(mktemp "$root/say-XXXXXX"); cp "$0" "$say.sh"
  code=0; ICHOR_ALONE=1 setsid bash "$say.sh" </dev/null >"$say" 2>"$say.err" & wait $! || code=$?
  cat "$say"; cat "$say.err" >&2; rm -f -- "$say" "$say.err" "$say.sh"; exit "$code"
fi
d="$root/\${ID:?}.git"
# The number of this process is in the name: what a killed run left behind goes with the next one.
for f in "$root"/wt-*-* "$root"/tmp-*-* "$root"/home-*-*; do
  [ -d "$f" ] || continue
  o=\${f##*/}; o=\${o#*-}; o=\${o%%-*}
  case "$o" in ''|*[!0-9]*) continue ;; esac
  kill -0 "$o" 2>/dev/null || rm -rf -- "$f" 2>/dev/null || true
done
wt=$(mktemp -d "$root/wt-$$-XXXXXX")
out=$(mktemp "$root/out-XXXXXX")
rcf=$(mktemp "$root/rc-XXXXXX")
hf=$(mktemp "$root/hf-XXXXXX")
tf=$(mktemp "$root/tf-XXXXXX")
tf2=$(mktemp "$root/tf2-XXXXXX")
# Only what this one run started is ended. The key alone is the same for two checks of the same code side by side: they ended each other.
mark="$KEY-\${wt##*/wt-}"

# One job at a time on a server, also when Ichor was started again and its last job still runs there. The same job may go on.
# What was already run for exactly this code is not run again.
shop="$root/shop"; mkdir -p "$shop" "$root/done"
find "$root/done" -maxdepth 1 -type f -mmin +1440 -delete 2>/dev/null || true
exec 8>"$root/done/$KEY.lock"
if [ -z "\${AGAIN:-}" ]; then
  # Only a run that ended with the expected exit counts again; what was cut off counts again only when bounded by the same time.
  known() {
    local f="$root/done/$KEY.e\${EXPECT:-0}"
    if [ -s "$f" ]; then printf %s "$f"; return 0; fi
    if [ -n "\${BOUNDED:-}" ] && [ -s "$root/done/$KEY.$LIMIT" ]; then printf %s "$root/done/$KEY.$LIMIT"; return 0; fi
    return 1
  }
  if ! flock -w "$LIMIT" 8 && ! known >/dev/null; then
    # The same command began before Ichor was started again and has not ended in all this time either.
    for i in 1 2 3; do
      for o in $(grep -z -l -F -x -- "KEY=$KEY" /proc/[0-9]*/environ 2>/dev/null | sed 's|/proc/||;s|/environ||'); do [ "$o" = "$$" ] || kill -KILL "$o" 2>/dev/null || true; done
      sleep 0.1
    done
    rm -f -- "$out" "$rcf" "$hf" "$tf" "$tf2"; rmdir "$wt"
    printf '@code \\n@late 1\\n@ms %s\\n@size 0\\n@all \\n@proof-done\\n' "$((LIMIT * 1000))"; exit 0
  fi
  if had=$(known); then cat "$had"; rm -f -- "$out" "$rcf" "$hf" "$tf" "$tf2"; rmdir "$wt"; exit 0; fi
else
  # Who asks for the same after a restart waits for this second try, and does not begin it again.
  flock -n 8 || true
fi
waited=0
while [ "$JOB" != light ]; do
  exec 7>"$shop/lock"; flock 7
  other=0
  for f in "$shop"/run-*; do
    [ -e "$f" ] || continue
    if ! kill -0 "\${f##*-}" 2>/dev/null; then rm -f -- "$f"
    elif [ "$(cat "$f" 2>/dev/null)" != "$JOB" ]; then other=1; fi
  done
  if [ "$other" -eq 0 ]; then printf '%s' "$JOB" > "$shop/run-$$"; exec 7>&-; break; fi
  exec 7>&-
  waited=$((waited + 1))
  # Ichor gives each server one job at a time. So another one is left over from before Ichor was started again, and nobody waits for it.
  if [ "$waited" -eq 10 ]; then
    for f in "$shop"/run-*; do
      j=$(cat "$f" 2>/dev/null) || continue
      [ -n "$j" ] && [ "$j" != "$JOB" ] && [ "$j" != light ] || continue
      for o in $(grep -z -l -F -x -- "JOB=$j" /proc/[0-9]*/environ 2>/dev/null | sed 's|/proc/||;s|/environ||'); do kill -KILL "$o" 2>/dev/null || true; done
    done
  fi
  if [ "$waited" -gt 120 ]; then rm -f -- "$out" "$rcf" "$hf" "$tf" "$tf2"; rmdir "$wt"; echo "@busy"; exit 0; fi
  sleep 1
done

kill_proof_procs() {
  local pids p found i
  pids=$(grep -z -l -F -x -- "ICHOR_PROOF=$mark" /proc/[0-9]*/environ 2>/dev/null | sed 's|/proc/||;s|/environ||') || true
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
      pids=$(grep -z -l -F -x -- "ICHOR_PROOF=$mark" /proc/[0-9]*/environ 2>/dev/null | sed 's|/proc/||;s|/environ||') || true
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
  # A test starts programs without the mark, such as an Ichor of its own, and leaves them behind when it is cut off. They still stand in the
  # folder of this run, or in one that is gone already. On 25 December 26 of them held 6 of the 8 GB of a rented machine.
  for p in $(find /proc -mindepth 2 -maxdepth 2 -name cwd \\( -lname "$wt" -o -lname "$wt/*" -o -lname "$wt (deleted)" -o -lname "$root/wt-* (deleted)" \\) -printf '%h\\n' 2>/dev/null | sed 's|/proc/||'); do
    [ "$p" = "$$" ] || kill -KILL "$p" 2>/dev/null || true
  done
}

cleaned_procs=0
cleanup() {
  [ "\${cleaned_procs:-0}" -eq 1 ] || kill_proof_procs
  rm -f -- "$shop/run-$$" 2>/dev/null || true
  if [ -n "\${wt:-}" ]; then
    git -C "$d" worktree remove --force "$wt" 2>/dev/null || true
    rm -rf -- "$wt" 2>/dev/null || true
  fi
  [ -z "\${td:-}" ] || rm -rf -- "$td" 2>/dev/null || true
  [ -z "\${hd:-}" ] || rm -rf -- "$hd" 2>/dev/null || true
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

# A fresh copy has no packages yet, and a test that needs them would fail for nothing. What is written in the lock file is put there first.
# A command may change HOME. Then the small starters of mise find no program, so their real folders come first.
if command -v mise >/dev/null 2>&1; then
  real=$(cd "$wt" && mise bin-paths 2>/dev/null | paste -sd: -) || real=""
  [ -z "$real" ] || export PATH="$real:$PATH"
fi
# A /tmp of its own: every start of bun or node reads the folders above it, and a /tmp with 58,000 left-overs made that take up to 50 seconds
# instead of 0.3 (gamma, 25 December 2026). It also goes away with the job.
# Somebody waits for this, so it goes before what else runs on the server.
fast=()
if systemd-run --user --scope -q -p CPUWeight=5000 true >/dev/null 2>&1; then fast=(systemd-run --user --scope -q -p CPUWeight=5000); fi
own() { "\${fast[@]}" "$@"; }
if [[ "$root" != /tmp/* ]] && td=$(mktemp -d "$root/tmp-$$-XXXXXX") && unshare --user --map-current-user --keep-caps --mount bash -c 'mount --bind "$0" /tmp' "$td" 2>/dev/null; then
  own() { "\${fast[@]}" unshare --user --map-current-user --keep-caps --mount bash -c 'mount --bind "$0" /tmp && exec "$@"' "$td" "$@"; }
fi
packages() {
  [ -f package.json ] && [ ! -e node_modules ] || return 0
  if [ -f bun.lock ] || [ -f bun.lockb ]; then set -- bun install --frozen-lockfile
  elif [ -f pnpm-lock.yaml ]; then set -- pnpm install --frozen-lockfile
  elif [ -f package-lock.json ]; then set -- npm ci --no-audit --no-fund
  elif [ -f yarn.lock ]; then set -- yarn install --frozen-lockfile
  else return 0; fi
  command -v "$1" >/dev/null 2>&1 || return 0
  own env CI=1 ICHOR_PROOF="$mark" timeout -k 5 60 "$@" </dev/null >/dev/null 2>&1 || true
}
( cd "$wt" && packages ) || true

# A home of its own for each run: nothing of another run is read there, and nothing is written into the real one. Tools and what they have
# fetched are still found where they are.
hd=$(mktemp -d "$root/home-$$-XXXXXX")
real="$HOME"
keep=("HOME=$hd")
set_if() { [ -n "\${!1:-}" ] || [ ! -e "$2" ] || keep+=("$1=$2"); }
set_if MISE_DATA_DIR "$real/.local/share/mise"; set_if MISE_CONFIG_DIR "$real/.config/mise"; set_if MISE_CACHE_DIR "$real/.cache/mise"; set_if MISE_STATE_DIR "$real/.local/state/mise"
set_if PLAYWRIGHT_BROWSERS_PATH "$real/.cache/ms-playwright"; set_if BUN_INSTALL_CACHE_DIR "$real/.bun/install/cache"; set_if npm_config_cache "$real/.npm"
set_if NUGET_PACKAGES "$real/.nuget/packages"; set_if CARGO_HOME "$real/.cargo"; set_if RUSTUP_HOME "$real/.rustup"; set_if GOMODCACHE "$real/go/pkg/mod"
${agent ? agentSetup : 'set_if GIT_CONFIG_GLOBAL "$real/.gitconfig"'}
t0=$(date +%s%3N)
set +e
(
  cd "$wt"
  own env ${agent ? "-i" : ""} CI=1 NO_COLOR=1 ICHOR_PROOF="$mark" "\${keep[@]}" timeout -k 5 "$LIMIT" bash -c 'got_term=0; trap "got_term=1" TERM; bash -c "$1"; rc=$?; [ "$got_term" -eq 0 ] && printf "%d" "$rc" > "$2"' _ "$CMD" "$rcf" </dev/null ${agent ? ">>" : ">"}"$out" 2>&1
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
# Killed before its time was over: somebody needed the place. That says nothing about the test, so it waits for its turn again.
if [ -z "$got" ] && [ "$trc" -eq 137 ] && [ "$ms" -lt $((LIMIT * 1000)) ]; then
  echo "@busy"; exit 0
fi
if [ -z "$got" ] && { [ "$trc" -eq 124 ] || [ "$trc" -eq 137 ]; }; then
  late=1
  code=""
elif [ -z "$got" ]; then
  code="$trc"
fi

${agent ? agentFinish : ""}
sz=$(wc -c < "$out" | tr -d '[:space:]')
cap=${SERVER_CAP}
answer() {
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
printf '@proof-done\\n'
}
${agent ? "answer; exit 0" : ""}
# What was cut off says nothing for one that gives it longer, and real timeouts or unexpected exits never mask a fresh run.
# Bounded cutoffs are kept: tests cut off at four minutes began again after each release of Ichor (quests 38 and 57, 26 December 2026).
if [ "$late" -eq 0 ]; then
  to="$root/done/$KEY.e$code"
  answer > "$to.new"
  mv "$to.new" "$to"
  cat "$to"
elif [ -n "\${BOUNDED:-}" ]; then
  to="$root/done/$KEY.$LIMIT"
  answer > "$to.new"
  mv "$to.new" "$to"
  cat "$to"
else
  answer
fi`

type PrepInfo = {
  commitTree: string
  baseTrees: Map<string, string>
  files: Map<string, string>
  missing: Set<string>
}

async function prepRepo(
  server: Server,
  p: Project,
  commit: string,
  bases: string[],
  filesToCheck: string[],
): Promise<PrepInfo | { wait: string; cause?: WaitCause; owner?: boolean }> {
  const pruneMin = Math.max(1, Math.round(timing.pruneHours * 60))
  const env: Record<string, string> = {
    ID: repoId(p.id),
    URL: p.url,
    COMMIT: commit,
    PRUNE_MIN: String(pruneMin),
    ...(bases.length ? { BASES: bases.join(" ") } : {}),
    ...(filesToCheck.length ? { CHECK_FILES: filesToCheck.join("\n") } : {}),
  }
  const r = await run(server, PREP_SCRIPT, env, "", 180_000).catch(e => ({ ok: false, out: "", err: String(e) }))
  if (!r.ok || !/^@prep-ok$/m.test(r.out)) {
    const detail = r.err || "The server did not finish preparing the repository."
    const isAuth = GIT_AUTH.test(detail)
    const isGit = isAuth || /\b(git|fatal:|repository|ref|object|fetch|clone)\b/i.test(detail)
    return {
      wait: isGit ? `Git waits: ${detail}` : `Server ${server.id} failed: ${detail}`,
      cause: isAuth ? "owner" : isGit ? "git" : "room",
      ...(isAuth && { owner: true }),
    }
  }
  const commitTree = /^@commit-tree ([0-9a-f]+)$/m.exec(r.out)?.[1]
  if (!commitTree) return { wait: `Server ${server.id} gave no commit tree.`, cause: "room" }
  const baseTrees = new Map([...r.out.matchAll(/^@base-tree (\S+) ([0-9a-f]+)$/gm)].map(m => [m[1]!, m[2]!]))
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
  return { commitTree, baseTrees, files, missing }
}

type RunSpec = {
  key: string
  checkout: string
  tree: string
  newCommit: string
  files: string[]
  cmd: string
  limitSec: number
  expected?: number
  bounded?: boolean
}

async function executeRun(
  server: Server,
  p: Project,
  spec: RunSpec,
  job: string,
  /** What was found out before does not count. */
  anew = false,
  /** Another job works on that server, and this one neither waits for it nor ends it. */
  beside = false,
): Promise<RunResult> {
  return withServerSlot(server.id, async () => {
    const env: Record<string, string> = {
      ID: repoId(p.id),
      CHECKOUT: spec.checkout,
      NEW_COMMIT: spec.newCommit,
      CMD: spec.cmd,
      KEY: spec.key,
      LIMIT: String(spec.limitSec),
      EXPECT: String(spec.expected ?? 0),
      ...(spec.bounded ? { BOUNDED: "1" } : {}),
      // Several jobs may run on a rented machine at once, so there none waits for another.
      JOB: server.rented || beside ? "light" : job,
      // Its cores are all for tests, so the whole check may use every one of them.
      ...(server.rented && { ICHOR_RENTED: "1" }),
      PROOF_OF: job,
      ...(anew ? { AGAIN: "1" } : {}),
      ...(spec.files.length ? { FILES: spec.files.join("\n") } : {}),
    }
    const outerMs = spec.limitSec * 1000 + 300_000
    const probe = agentProof(p, spec.cmd)
    const r = await run(server, RUN_SCRIPT(!!probe), env, "", outerMs).catch(e => ({ ok: false, out: "", err: String(e) }))
    if (probe && (!r.ok || /^@agent-unavailable$/m.test(r.out) || !/^@proof-done$/m.test(r.out))) return agentWait
    if (/^@busy$/m.test(r.out)) return { wait: `Server ${server.id} still ends its last job.`, cause: "room" }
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

    const evidence = probe ? decodeB64(/^@agent (.*)$/m.exec(r.out)?.[1] ?? "") : ""
    const unavailable = probe && code === 0 && providerWait(probe, evidence)
    if (unavailable) return unavailable
    const failure = !probe || late ? undefined
      : code !== 0 ? `Agent proof exited with ${code}, expected 0.` : agentFailure(probe, evidence)
    if (probe) outputText = cutMiddle([outputText, sanitizeOutput({ all: evidence }), failure].filter(Boolean).join("\n"), undefined)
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
    return { run: proofRun, failure }
  }, job === "light")
}

function runOrReuse(
  server: Server,
  p: Project,
  spec: RunSpec,
  job: string,
  expected = spec.expected ?? 0,
): Promise<RunResult> {
  if (agentProof(p, spec.cmd)) return executeRun(server, p, spec, job, true)
  const cached = findCachedRun(p.id, spec.key, expected)
  if (cached) return Promise.resolve({ run: cached })
  const existing = inflight.get(spec.key)
  if (existing) return existing
  const promise = executeRun(server, p, spec.expected === expected ? spec : { ...spec, expected }, job).finally(() => {
    if (inflight.get(spec.key) === promise) inflight.delete(spec.key)
  })
  inflight.set(spec.key, promise)
  return promise
}

function nowFailed(what: Prove, now: ProofRun): boolean {
  const expected = what.exit ?? 0
  return !!now.late || now.code === null || now.code !== expected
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

export const lightShop = (p: Project): Shop | { wait: string; cause?: WaitCause; owner?: boolean } => {
  // It takes seconds and somebody waits for it, so it goes where the least is going on, rented or not.
  const part = (s: Server) => (s.load?.load1 ?? 0) / Math.max(1, s.load?.cores ?? 1)
  const server = shopServers(p).sort((a, b) => part(a) - part(b))[0]
  return server ? { server, leave: () => {} } : shopWait(p)
}

/** Ends everything that runs on a server for one version of a repository. */
export const endProof = (server: Server, p: Project, commit: string) => run(server, `for i in 1 2 3 4 5; do
  pids=$(grep -z -l -F -x -- "PROOF_OF=$END" /proc/[0-9]*/environ 2>/dev/null | sed 's|/proc/||;s|/environ||') || true
  [ -n "$pids" ] || break
  kill -KILL $pids 2>/dev/null || true
  sleep 0.2
done`, { END: `${repoId(p.id)}:${commit}` }, "", 30_000).catch(() => undefined)

/** Whether two runs failed with the same words. Numbers such as times and ports may differ. */
async function sameFault(a: ProofRun, b: ProofRun): Promise<boolean> {
  if (a.late || b.late) return !!a.late && !!b.late
  const text = async (run: ProofRun) => { const got = run.out ? await read(run.out).catch(() => undefined) : undefined; return got ? new TextDecoder().decode(got.bytes).split("\n\n").slice(1).join("\n\n") : "" }
  const words = async (run: ProofRun) => (failedLines(await text(run), 2_000) || run.last || "").replace(/\d+(?:\.\d+)?/g, "#").trim()
  const [x, y] = [await words(a), await words(b)]
  // A test that main does not have yet fails there too, but for another reason.
  return !!x && x === y && !/not found|no such file|no scenario/i.test(x)
}

/** Whether a run failed for want of time, or of the network. */
async function slowly(run: ProofRun): Promise<boolean> {
  const got = run.out ? await read(run.out).catch(() => undefined) : undefined
  return /time[d]?[ -]?out|too (?:long|slow)|took \d|\d ?ms\b|fps|ECONN|ENOTFOUND|could not read Username|rate limit/i.test(`${run.last ?? ""}\n${got ? failedLines(new TextDecoder().decode(got.bytes), 4_000) : ""}`)
}

/** Waits for a free workshop, or with `own` for a place to try again what failed on a rented machine. */
async function shopFor(p: Project, what: string, own = false): Promise<Shop | { wait: string; cause?: WaitCause; owner?: boolean }> {
  for (const end = Date.now() + timing.shopWaitMs; ;) {
    const shop = own ? takeAgain(p) : takeShop(p, what)
    if (shop) return shop
    const w = own ? { wait: WAIT_SHOP, cause: "room" as const } : shopWait(p)
    if (!/turn|measured/.test(w.wait) || Date.now() > end) return w
    await Bun.sleep(timing.shopMs)
  }
}

/**
 * Runs all `run` wants side by side in one workshop; picture and page wants come back with state `none`.
 * `bases` names the old code for each want, else `base` counts for all. Wants in `first` run before the others, and when one of them fails the others need not run.
 * `on` is a workshop that the caller already holds.
 */
export async function prove(
  p: Project,
  x: { quest?: string; commit: string; base?: string; bases?: (string | undefined)[]; wants: Prove[]; ids?: string[]; n?: number; first?: number[]; on?: Server; /** A few seconds only: it waits for no workshop. */ light?: boolean; /** Longer than this many seconds no command holds up the quest: then it is not proven, and no fault. */ most?: number; /** The version of the main branch. What fails there in the same way is no fault of this one. */ main?: string; /** Those of `wants` that show something new. They fail on the main branch by nature, so that excuses nothing. */ news?: number[]; /** What fails on a rented machine is tried again there, not on an own server. */ stay?: boolean; onUpdate?: (proofs: Proof[]) => void },
): Promise<{ wait: string; cause?: WaitCause; owner?: boolean } | { proofs: Proof[] }> {
  const wants = x.wants ?? []
  if (!wants.length) return { proofs: [] }

  const idOf = (i: number) => x.ids?.[i] || `P${i + 1}`
  const taskN = x.n !== undefined ? { n: x.n } : {}
  const storedWhat = (w: Prove): Prove => (w.run !== undefined ? { ...w, run: hide(w.run) } : { ...w })

  const hasRuns = wants.some(w => typeof w.run === "string" && w.run.trim().length > 0)
  if (!hasRuns) {
    const proofs: Proof[] = wants.map((w, i) => ({ id: idOf(i), ...taskN, what: storedWhat(w), state: "none" }))
    x.onUpdate?.(proofs)
    return { proofs }
  }

  if (!validRef(x.commit)) {
    const proofs: Proof[] = wants.map((w, i) =>
      w.run ? { id: idOf(i), ...taskN, what: storedWhat(w), state: "bad", why: "Invalid commit reference." } : { id: idOf(i), ...taskN, what: storedWhat(w), state: "none" },
    )
    x.onUpdate?.(proofs)
    return { proofs }
  }

  const baseOf = (i: number) => { const b = x.bases ? x.bases[i] : x.base; return wants[i]!.run && wants[i]!.before && validRef(b) ? b : undefined }
  const qn = x.quest ? get("quest", x.quest)?.n : undefined
  const probes = wants.map(w => agentProof(p, w.run))
  const onlyAgents = wants.every((w, i) => !w.run?.trim() || probes[i])
  const label = qn ? `Quest ${qn}` : "proof"
  const shop = onlyAgents ? await agentWorkshop(p, label, x.on)
    : x.on ? { server: x.on, leave: () => {} }
    : x.light ? lightShop(p) : await shopFor(p, label)
  if ("wait" in shop) return shop
  const server = shop.server
  let extra: Shop | undefined
  // `on` and `light` together: that server is chosen already, and it waits for nobody there.
  const job = x.light ? "light" : `${repoId(p.id)}:${x.commit}`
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

    const main = x.main && validRef(x.main) && x.main !== x.commit ? x.main : undefined
    const bases = [...new Set([...wants.map((_, i) => baseOf(i)), main].filter((b): b is string => !!b))]
    const prep = await prepRepo(server, p, x.commit, bases, [...uniqueFiles])
    if ("wait" in prep) return onlyAgents && prep.cause === "room" ? agentWait : prep

    // A mixed batch keeps its ordinary workshop. Acquire at most one other
    // reservation, and only if the live check actually reaches its turn.
    const prepareAgent = async () => {
      const selected = await agentWorkshop(p, label, server)
      if ("wait" in selected) return selected
      if (selected.server.id === server.id) return { server }
      extra = selected
      const ready = await prepRepo(selected.server, p, x.commit, bases, [...uniqueFiles])
      if ("wait" in ready) return ready.cause === "room" ? agentWait : ready
      return { server: selected.server }
    }
    let agent: ReturnType<typeof prepareAgent> | undefined

    const live: Proof[] = wants.map((w, i) => ({
      id: idOf(i),
      ...taskN,
      what: storedWhat(w),
      state: w.run?.trim() ? "runs" : "none",
    }))
    x.onUpdate?.([...live])
    const publish = (i: number, proof: Proof) => {
      live[i] = proof
      x.onUpdate?.([...live])
    }

    type RetrySpec = {
      index: number
      id: string
      what: Prove
      before?: ProofRun
      spec: RunSpec
    }
    type EntryResult = { proof: Proof; retry?: RetrySpec } | { wait: string; cause?: WaitCause }
    const tooLong = (w: Prove, ...runs: (ProofRun | undefined)[]) => x.most !== undefined && x.most <= limitSeconds(w) && runs.some(o => o?.late)
    // A workshop cutoff cannot establish that the old code fails, even if a retry now passes.
    const assess = (what: Prove, now: ProofRun, before?: ProofRun) =>
      !nowFailed(what, now) && tooLong(what, before)
        ? { state: "none" as const, why: "Not proven: the workshop stopped the check on the code from before." }
        : verdict(what, now, before)
    const long = (i: number, what: Prove, now: ProofRun, before?: ProofRun): EntryResult => {
      const mins = Math.max(1, Math.round(x.most! / 60)), proof: Proof = { id: idOf(i), ...taskN, what, state: "none", now, ...(before && { before }), why: `Not proven: it takes longer than ${mins} ${mins === 1 ? "minute" : "minutes"}, and that holds up no quest.` }
      publish(i, proof)
      return { proof }
    }
    const one = async (w: Prove, i: number): Promise<EntryResult> => {
        const id = idOf(i)
        const what = storedWhat(w)
        if (!w.run || !w.run.trim()) {
          const proof: Proof = { id, ...taskN, what, state: "none" }
          return { proof }
        }
        const pathErr = pathErrors.get(i)
        if (pathErr) {
          const proof: Proof = { id, ...taskN, what, state: "bad", why: pathErr }
          publish(i, proof)
          return { proof }
        }

        const probe = probes[i]
        const target = probe && !onlyAgents ? await (agent ??= prepareAgent()) : { server }
        if ("wait" in target) return target
        const cmd = w.run
        const expected = w.exit ?? 0
        const fullLimit = limitSeconds(w)
        const lim = Math.min(x.most ?? Infinity, fullLimit)
        const bounded = x.most !== undefined && x.most <= fullLimit
        const nowKey = sha256(JSON.stringify(["now", p.id, prep.commitTree, cmd, fullLimit]))
        const nowSpec: RunSpec = { key: nowKey, checkout: x.commit, tree: prep.commitTree, newCommit: x.commit, files: [] as string[], cmd, limitSec: lim, expected, ...(bounded ? { bounded: true } : {}) }

        if (w.before) {
          const prepBase = baseOf(i), baseTree = prepBase && prep.baseTrees.get(prepBase)
          if (!prepBase || !baseTree) {
            const proof: Proof = { id, ...taskN, what, state: "bad", why: "No base commit was given for the code from before." }
            publish(i, proof)
            return { proof }
          }
          const files = cleanFilesByWant.get(i) ?? []
          const missing = files.find(f => prep.missing.has(f) || !prep.files.has(f))
          if (missing) {
            const proof: Proof = { id, ...taskN, what, state: "bad", why: `File "${missing}" is not in the new commit.` }
            publish(i, proof)
            return { proof }
          }
          const fileEntries = files.map(f => [f, prep.files.get(f)!] as const)
          const beforeKey = sha256(JSON.stringify(["before", p.id, baseTree, fileEntries, cmd, lim]))

          const [nowRes, beforeRes] = await Promise.all([
            runOrReuse(target.server, p, nowSpec, job, expected),
            // Only the current version may reuse a workshop cutoff. A baseline needs a fresh answer.
            runOrReuse(target.server, p, { key: beforeKey, checkout: prepBase, tree: baseTree, newCommit: x.commit, files, cmd, limitSec: lim, expected }, job, expected),
          ])
          if ("wait" in nowRes) return nowRes
          if ("wait" in beforeRes) return beforeRes
          if ("bad" in nowRes) {
            const proof: Proof = { id, ...taskN, what, state: "bad", why: nowRes.bad }
            publish(i, proof)
            return { proof }
          }
          if ("bad" in beforeRes) {
            const proof: Proof = { id, ...taskN, what, state: "bad", why: beforeRes.bad }
            publish(i, proof)
            return { proof }
          }

          if (!probe && tooLong(w, nowRes.run)) return long(i, what, nowRes.run, beforeRes.run)
          const v = nowRes.failure ? { state: "bad" as const, why: nowRes.failure } : assess(what, nowRes.run, beforeRes.run)
          const proof: Proof = {
            id,
            ...taskN,
            what,
            state: v.state,
            now: nowRes.run,
            before: beforeRes.run,
            ...(v.why ? { why: v.why } : {}),
          }
          if (!probe && nowFailed(what, nowRes.run)) {
            return { proof, retry: { index: i, id, what, before: beforeRes.run, spec: nowSpec } }
          }
          publish(i, proof)
          return { proof }
        }

        const nowRes = await runOrReuse(target.server, p, nowSpec, job, expected)
        if ("wait" in nowRes) return nowRes
        if ("bad" in nowRes) {
          const proof: Proof = { id, ...taskN, what, state: "bad", why: nowRes.bad }
          publish(i, proof)
          return { proof }
        }

        if (!probe && tooLong(w, nowRes.run)) return long(i, what, nowRes.run)
        const v = nowRes.failure ? { state: "bad" as const, why: nowRes.failure } : verdict(what, nowRes.run)
        const proof: Proof = {
          id,
          ...taskN,
          what,
          state: v.state,
          now: nowRes.run,
          ...(v.why ? { why: v.why } : {}),
        }
        if (!probe && nowFailed(what, nowRes.run)) {
          return { proof, retry: { index: i, id, what, spec: nowSpec } }
        }
        publish(i, proof)
        return { proof }
    }

    const proofs: Proof[] = wants.map((w, i): Proof => ({ id: idOf(i), ...taskN, what: storedWhat(w), state: w.run?.trim() ? "waits" : "none" }))
    const first = new Set((x.first ?? []).filter(i => !!wants[i]?.run?.trim()))
    const rest = wants.map((_, i) => i).filter(i => !first.has(i))
    // What failed the last time runs before the rest: while it still fails, the others say nothing new.
    for (const part of first.size ? [[...first], rest] : [rest]) {
    const results: EntryResult[] = await Promise.all(part.map(i => one(wants[i]!, i)))
    const waited = results.find((r): r is { wait: string; cause?: WaitCause } => "wait" in r)
    if (waited) return waited

    results.forEach((r, k) => { proofs[part[k]!] = (r as { proof: Proof }).proof })
    let retries = results
      .map(r => (r as { proof: Proof; retry?: RetrySpec }).retry)
      .filter((r): r is RetrySpec => !!r)

    // A failing proof gets one more fresh try without locking other work off the server.
    // A rented machine is not quite like our servers (its fonts, its speed). Most of what fails there is only unsteady, so it is tried
    // again there at once. What fails twice counts only when an own server says the same.
    const slow = (r: RetrySpec) => (proofs[r.index]?.now?.ms ?? 0) > SLOW_MS
    // From the image it has the same tools as our servers. So the same words twice are a fault of the work, and no own server has to say it
    // again: on 26 December most of what failed waited minutes for that, and the machine stood idle. What was only too slow is still asked.
    const alike = !!server.rented?.from && server.rented.from !== "agent37-base"
    // An own server can confirm rented-machine failures unless the caller asked to stay on this machine or no own server is available.
    const canConfirmOwn = !!server.rented && !x.stay && all("server").some(s => s.on && !s.rented && takes(p, s))
    // On another one what ran for long is not run a second time: with four slow trials that failed, one test took half an hour (quest 14).
    const long_ = canConfirmOwn && !alike ? retries.filter(slow) : []
    const asksMain = (r: RetrySpec, tree: string | undefined) => !!main && !!tree && !r.what.before && !x.news?.includes(r.index)
    const onMain = (at: Server, tree: string, r: RetrySpec, beside: boolean) =>
      executeRun(at, p, { ...r.spec, key: sha256(JSON.stringify(["now", p.id, tree, r.spec.cmd, r.spec.limitSec])), checkout: main!, tree, newCommit: main!, files: [] }, job, false, beside)
    /** On a full server a page test failed on main too, and a finished quest was sent out of its train for it (quest 42, 25 December 2026). */
    const alsoOnMain = async (r: RetrySpec, run_: ProofRun, there: Promise<RunResult>) => {
      const got = await there
      if (!("run" in got) || !nowFailed(r.what, got.run) || !await sameFault(run_, got.run)) return false
      proofs[r.index] = { id: r.id, ...taskN, what: r.what, state: "none", now: run_, why: "Not proven: it fails in the same way on the main branch, so it is no fault of this quest." }
      publish(r.index, proofs[r.index]!)
      return true
    }
    if (canConfirmOwn && retries.length > long_.length) {
      const tree = main && prep.baseTrees.get(main)
      const tried = await Promise.all(retries.filter(r => !long_.includes(r)).map(async r => {
        const there = alike && slow(r) && asksMain(r, tree) ? onMain(server, tree!, r, false) : undefined
        return { r, first: proofs[r.index]?.now, there, x: await executeRun(server, p, r.spec, job, true) }
      }))
      const sure = new Set<RetrySpec>()
      for (const { r, first, there, x: res } of tried) {
        if (!("run" in res)) continue
        if (nowFailed(r.what, res.run)) {
          if (!alike || !first || res.run.late || !await sameFault(first, res.run) || await slowly(res.run)) continue
          sure.add(r)
          if (asksMain(r, tree) && await alsoOnMain(r, res.run, there ?? onMain(server, tree!, r, false))) continue
        }
        const v = assess(r.what, res.run, r.before)
        proofs[r.index] = { id: r.id, ...taskN, what: r.what, state: v.state, now: res.run, ...(r.before ? { before: r.before } : {}), ...(v.why ? { why: v.why } : {}) }
        publish(r.index, proofs[r.index]!)
      }
      retries = [...tried.filter(({ r, x: res }) => !sure.has(r) && (!("run" in res) || nowFailed(r.what, res.run))).map(({ r }) => r), ...long_]
    }
    if (retries.length) {
    const judged = canConfirmOwn
    // An own server may be busy for long. Until it has an answer the place here is free for other tests.
    const finish = async (): Promise<{ wait: string; cause?: WaitCause } | undefined> => {
    const again = judged ? await shopFor(p, qn ? `Quest ${qn}, once more` : "proof, once more", true) : undefined
    if (again && "wait" in again) return again
    const second = again?.server ?? server
    try {
    let mainTree = main && prep.baseTrees.get(main)
    if (again) {
      const ready = await prepRepo(second, p, x.commit, main ? [main] : [], [])
      if ("wait" in ready) return ready
      mainTree = main && ready.baseTrees.get(main)
    }
    const once = async (r: RetrySpec, earlyMain: boolean): Promise<{ wait: string; cause?: WaitCause } | undefined> => {
      const asks = asksMain(r, mainTree), early = asks && earlyMain ? onMain(second, mainTree!, r, !!again) : undefined
      const retryRes = await executeRun(second, p, r.spec, job, true, !!again)
      if ("wait" in retryRes) return retryRes
      if ("bad" in retryRes) {
        const proof: Proof = {
          id: r.id,
          ...taskN,
          what: r.what,
          state: "bad",
          ...(r.before ? { before: r.before } : {}),
          why: retryRes.bad,
        }
        proofs[r.index] = proof
        publish(r.index, proof)
        return
      }
      if (tooLong(r.what, retryRes.run)) { proofs[r.index] = (long(r.index, r.what, retryRes.run, r.before) as { proof: Proof }).proof; return }
      if (asks && nowFailed(r.what, retryRes.run) && await alsoOnMain(r, retryRes.run, early ?? onMain(second, mainTree!, r, !!again))) return
      const v = assess(r.what, retryRes.run, r.before)
      const proof: Proof = {
        id: r.id,
        ...taskN,
        what: r.what,
        state: v.state,
        now: retryRes.run,
        ...(r.before ? { before: r.before } : {}),
        ...(v.why ? { why: v.why } : {}),
      }
      proofs[r.index] = proof
      publish(r.index, proof)
    }
    // Ordinary retries run fresh one after the other without taking the whole server. What takes minutes runs side by side, and at the same time on main.
    const many = retries.filter(slow), few = retries.filter(r => !many.includes(r))
    for (const r of few) { const w = await once(r, false); if (w) return w }
    for (const w of await Promise.all(many.map(r => once(r, true)))) if (w) return w
    } finally { again?.leave() }
    }
    const held = judged ? await elsewhere(server.id, finish) : await finish()
    if (held) return held
    }
    if (part.some(i => proofs[i]!.state === "bad")) break
    }

    return { proofs }
  } finally {
    extra?.leave()
    if (!onlyAgents || server.id !== x.on?.id) shop.leave()
  }
}

const FAILED = /^\s*(?:FAIL|FAILED|Failed|Error|error|ERROR|fatal|panic|Traceback|AssertionError|TypeError|ReferenceError|SyntaxError|Uncaught|not ok|✗|✖|✘|×|\(fail\))\b|^\s*[✗✖✘×]|\berror (?:TS\d+|CS\d+|\[E\d+\])|: error:|^E\s{2,}\S|\b(?:ERROR|FATAL)\b|\bTimed out\b|\bdid not (?:arrive|start)\b/
/** A summary that counts nothing, or a test whose name only speaks of errors. */
const NO_FAILURE = /^\s*(?:PASS|ok|✓|✔)\b|^\s*[✓✔]|\b0 (?:failed|failures|errors)\b|^\s*(?:FAIL|Failed)\s*:?\s*0\b/

/** The lines of an output that say what failed, each once and in order, in at most `most` characters. */
export function failedLines(output: string, most: number): string {
  const seen = new Set<string>(), out: string[] = []
  let left = most
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.replace(/\x1b\[[0-9;]*m/g, "").trim().slice(0, 300)
    if (!line || seen.has(line) || !FAILED.test(line) || NO_FAILURE.test(line)) continue
    if (line.length + 1 > left || out.length >= 20) break
    seen.add(line); out.push(line); left -= line.length + 1
  }
  return out.join("\n")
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

  // A long output often ends with things that passed. The lines that say what failed come first, else nobody knows what to repair.
  const failed = failedLines(body, Math.floor(avail * 0.45))
  const prefix = failed ? `What failed:\n${failed}\n...\n` : "...\n"
  const tailBudget = Math.max(0, avail - prefix.length)
  if (!tailBudget) return head
  let tail = body.slice(-tailBudget)
  if (body[body.length - tailBudget - 1] !== "\n") {
    const nl = tail.indexOf("\n")
    if (nl >= 0 && nl < tail.length - 1) tail = tail.slice(nl + 1)
  }
  return `${head}\n${prefix}${tail}`.slice(0, limit)
}

// --- Parsing, validation, merging and prompt formatting of proofs ---

const PROOF_MAX = 6

function cleanStr(x: unknown, max: number): string {
  if (typeof x !== "string") return ""
  return hide(x.trim().slice(0, max * 2)).trim().slice(0, max)
}

function parseProveEntry(raw: unknown): { ok: true; entry: Prove } | { ok: false } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false }
  const r = raw as Record<string, unknown>
  const runCmd = cleanStr(r.run, 2_000)
  const picture = cleanStr(r.picture, 300)
  const page = cleanStr(r.page, 500)
  const kinds = Number(!!runCmd) + Number(!!picture) + Number(!!page)
  if (kinds !== 1) return { ok: false }
  const why = cleanStr(r.why, 400)
  const entry: Prove = {}
  if (runCmd) {
    entry.run = runCmd
    if (typeof r.exit === "number" && Number.isInteger(r.exit) && r.exit >= 0 && r.exit <= 255 && r.exit !== 0) {
      entry.exit = r.exit
    }
    if (typeof r.minutes === "number" && Number.isFinite(r.minutes) && r.minutes > 0) {
      entry.minutes = Math.min(30, r.minutes)
    }
    if (r.before === true) {
      entry.before = true
      if (Array.isArray(r.files)) {
        const files = r.files.slice(0, 40).map(f => cleanStr(f, 200)).filter(Boolean)
        if (files.length) entry.files = files
      }
    }
  } else if (picture) {
    entry.picture = picture
  } else {
    entry.page = page
  }
  if (why) entry.why = why
  return { ok: true, entry }
}

/** Reads at most 6 proof entries through clean(), clamping minutes to 30 and keeping valid entries. */
export function readProve(raw: unknown, max = PROOF_MAX): Prove[] {
  if (!Array.isArray(raw)) return []
  const out: Prove[] = []
  for (const item of raw.slice(0, max)) {
    const parsed = parseProveEntry(item)
    if (parsed.ok) out.push(parsed.entry)
  }
  return out
}

// Only omit whole, literal arguments of a plain search. Keep separators inside quotes inert.
function withoutSearchLiterals(cmd: string): string {
  if (/[\\`]|\$\(/.test(cmd) || cmd.replace(/['"]/g, "").includes("--pre")) return cmd
  const search = /^[ \t]*(?:[ef]?grep|rg|git[ \t]+grep)[ \t]/
  let plain = search.test(cmd)
  let uncertain = false
  const checked = cmd.replace(/'[^']*'|"[^"]*"|&&|\|\||[;|\n]|['"&#<>]/g, (part: string, at: number) => {
    if (/^(?:&&|\|\||[;|\n])$/.test(part)) {
      plain = search.test(cmd.slice(at + part.length))
    } else if (part.length < 2) {
      uncertain = true
    } else if (plain && !part.includes("$") && /[ \t]/.test(cmd.charAt(at - 1))
      && /^(?:[ \t;|\n]|&&|$)/.test(cmd.slice(at + part.length))) {
      return "''"
    }
    return part
  })
  // Keep the original checks if another argument could affect HOME, even inside quotes.
  return uncertain || /\b(?:HOME|env|unset)\b/.test(checked) ? cmd : checked
}

/** True when a shell command assigns, appends to, unsets, or clears HOME (which breaks mise shims such as bun). */
export function changesHome(cmd: string): boolean {
  if (!cmd) return false
  const raw = withoutSearchLiterals(cmd)
  const plain = raw.replace(/'([^\s'";|&()`\n]*)'|"([^\s'";|&()`\n$]*)"/g, "$1$2")
  // HOME=... or HOME+=... (excluding == comparisons and variables ending in HOME like ICHOR_HOME=)
  if (/(?:^|[\s;|&(`'"\n])HOME(?:\+=|=(?!=))/.test(raw) || /(?:^|[\s;|&(`'"\n])HOME(?:\+=|=(?!=))/.test(plain)) return true
  // unset ... HOME
  if (/(?:^|[\s;|&(`'"\n])unset\s+(?:(?:-[a-zA-Z]+|--)\s+)*(?:[A-Za-z_][A-Za-z0-9_]*\s+)*HOME(?=$|[\s;|&)'"`\n])/.test(plain)) return true
  // env [opts] -u HOME / --unset=HOME / --unset HOME / - / -i / --ignore-environment / attached -S / --split-string=
  if (/(?:^|[\s;|&(`'"\n])env\s+(?:(?:(?:-u|--unset|-C|-S)\s+(?:'[^']*'|"[^"]*"|\S+)|-[a-zA-Z]+|--[a-zA-Z-]+(?:=\S+)?)\s+)*(?:(?:-u\s*|--unset(?:=|\s+))HOME|(?:-S|--split-string=)(?:HOME(?:\+=|=(?!=))\S*|-|-[a-zA-Z]*i|--ignore-environment|-u\s*HOME|--unset(?:=|\s+)HOME)|-|-[a-zA-Z]*i|--ignore-environment)(?=$|[\s;|&)'"`\n])/.test(plain)) return true
  return false
}

/** Validates proof entries (and optional plan test commands) in a raw Leader plan. Returns one complaint line per problem. */
export function planProofProblems(rawTasks: unknown, maxTasks = 20, rawTests?: unknown): string[] {
  const problems: string[] = []
  const validTasks = Array.isArray(rawTasks)
    ? rawTasks.slice(0, maxTasks).flatMap((t, i) => {
      if (!t || typeof t !== "object" || Array.isArray(t)) return []
      const rec = t as Record<string, unknown>
      if (!cleanStr(rec.title, 120) || !cleanStr(rec.brief, 50_000)) return []
      const rawN = Number(rec.n)
      const num = Number.isInteger(rawN) && rawN > 0 ? rawN : i + 1
      const role = (["scout", "builder", "tester"] as const).find(r => r === rec.role) ?? "builder"
      return [{ rec, num, role }]
    })
    : []

  for (const { rec, num, role } of validTasks) {
    const rawProof = Array.isArray(rec.proof) ? rec.proof : []
    if (role === "scout") {
      for (let j = 0; j < Math.min(rawProof.length, PROOF_MAX); j++) {
        const parsed = parseProveEntry(rawProof[j])
        if (!parsed.ok) {
          problems.push(`task ${num}, proof ${j + 1}: must have exactly one of run, picture, or page`)
        } else if (parsed.entry.run && changesHome(parsed.entry.run)) {
          problems.push(`task ${num}, proof ${j + 1}: must not change HOME (then mise does not find bun)`)
        }
      }
      continue
    }
    if (!rawProof.length) {
      problems.push(`task ${num}: has no proof`)
      continue
    }
    if (rawProof.length > PROOF_MAX) {
      problems.push(`task ${num}: ${rawProof.length} proof entries, at most ${PROOF_MAX}`)
    }
    const good: Prove[] = []
    for (let j = 0; j < Math.min(rawProof.length, PROOF_MAX); j++) {
      const parsed = parseProveEntry(rawProof[j])
      if (!parsed.ok) {
        problems.push(`task ${num}, proof ${j + 1}: must have exactly one of run, picture, or page`)
      } else {
        if (parsed.entry.run && changesHome(parsed.entry.run)) {
          problems.push(`task ${num}, proof ${j + 1}: must not change HOME (then mise does not find bun)`)
        }
        good.push(parsed.entry)
      }
    }
    if (!good.length) continue
    if (role === "tester") {
      if (!good.some(e => !!e.run)) {
        problems.push(`task ${num}: tester needs a proof command (run)`)
      }
    } else if (!good.some(e => !!e.run) && !good.some(e => !!e.why)) {
      // A command without a word about it is good enough: asking the Leader again for that cost minutes.
      problems.push(`task ${num}: builder proof needs a command, or why with a picture or page`)
    }
  }

  if (Array.isArray(rawTests)) {
    for (let i = 0; i < Math.min(rawTests.length, 40); i++) {
      const item = rawTests[i]
      if (typeof item === "string" && changesHome(item)) {
        problems.push(`tests[${i + 1}]: must not change HOME (then mise does not find bun)`)
      }
    }
  }
  return problems
}

/** True when a self-made task's agent-supplied proof meets the rule (before: true command, or why with picture/page). */
export function hasRequiredTaskProof(entries: readonly Prove[]): boolean {
  return entries.some(e => (!!e.run && e.before === true) || (!!e.why && (!!e.picture || !!e.page)))
}

/** A command that checks the whole project. It says the same for every part, so it runs once for the quest, just before the Angel. */
export const checksAll = (run: string) =>
  /(?:^|&&|;)\s*(?:(?:bun|npm|pnpm|yarn)(?: run)? (?:check|test|ci|verify|phone)|bun (?:run )?(?:\.\/)?deploy\/(?:check|tests|phone)\.ts|make(?: check| test| ci)?|cargo test|go test \.\/\.\.\.|dotnet test|pytest|just (?:check|test|ci))\s*$/.test(run.trim())

/** Splits the proofs of a part: what runs now, and what a later part or the whole quest runs anyway. A test that must fail on the old code always runs now. */
export function splitProve(wants: readonly Prove[], laterParts: readonly Pick<Task, "prove">[] = []): { now: Prove[]; later: Prove[] } {
  const ahead = new Set(laterParts.flatMap(t => t.prove ?? []).filter(w => w.run).map(w => proveKey(w)))
  const now: Prove[] = [], later: Prove[] = []
  for (const w of wants) (w.run && !w.before && (checksAll(w.run) || ahead.has(proveKey(w))) ? later : now).push(w)
  return { now, later }
}

/** Combines planned and agent-added proofs, deduplicating identical entries. */
export function mergeProve(planned?: readonly Prove[], added?: readonly Prove[]): Prove[] {
  const out: Prove[] = []
  const seen = new Set<string>()
  for (const list of [planned ?? [], added ?? []]) {
    for (const entry of list) {
      const k = proveKey(entry)
      if (seen.has(k)) continue
      seen.add(k)
      out.push(entry)
      if (out.length >= 12) return out
    }
  }
  return out
}

export type QuestProofPlan = {
  /** All quest proof entries in stable ID order (commands, pictures, pages). */
  entries: {
    id: string
    n?: number
    what: Prove
    before?: ProofRun
    shot?: string
    status?: number
    why?: string
    base?: string
    /** It runs when the quest is live. */
    after?: boolean
  }[]
  /** Indices into `entries` that are command runs to execute at the quest commit. */
  runIndexes: number[]
  /** Wants to pass to `prove()` (matching `runIndexes`), and the old code that a test with `before` must fail on. */
  runWants: Prove[]
  runBases: (string | undefined)[]
  /** Stable IDs matching `runIndexes`. */
  runIds: string[]
}

/** The old code that a test must fail on: the main branch without this quest, and for a repair the quest as it was before the repair. */
export const OLD_MAIN = "main"
const oldCode = (t: Pick<Task, "role" | "base">) => t.role === "repair" && t.base ? t.base : OLD_MAIN

/** Collects the required quest-level proof entries from done tasks with stable P1, P2 IDs across rounds. */
export function collectQuestProofs(tasks: readonly Task[], existing?: readonly Proof[], scope?: ProofScope): QuestProofPlan {
  const idByKey = new Map<string, string>()
  let maxId = 0
  // A superseded check keeps its ID where no active one has it. Two entries never share one: the later result would hide the other.
  const claimed = new Set<string>()
  for (const p of [...(existing ?? []), ...(scope?.history ?? [])]) {
    const m = /^P(\d+)$/.exec(p.id)
    if (m) maxId = Math.max(maxId, Number(m[1]))
    const k = proveKey(p.what, p.n)
    if (idByKey.has(k) || claimed.has(p.id)) continue
    idByKey.set(k, p.id)
    claimed.add(p.id)
  }
  const idFor = (what: Prove, n?: number) => {
    const k = proveKey(what, n)
    const old = idByKey.get(k)
    if (old) return old
    const next = `P${++maxId}`
    idByKey.set(k, next)
    return next
  }

  const byKey = new Map<string, QuestProofPlan["entries"][number]>()
  const done = [...tasks].filter(t => t.state === "done").sort((a, b) => a.n - b.n)
  for (const t of done) {
    const source: Proof[] = t.proofs?.length
      ? t.proofs
      : (t.prove ?? []).map((what, i) => ({ id: `P${i + 1}`, n: t.n, what, state: "none" as const }))
    for (const pr of source) {
      if (!required(scope, t.n, [pr.what]).length) continue
      const k = proveKey(pr.what, t.n)
      const cur = byKey.get(k)
      if (!cur) {
        byKey.set(k, {
          id: idFor(pr.what, t.n),
          n: t.n,
          what: pr.what,
          base: oldCode(t),
          ...(pr.before && { before: pr.before }),
          ...(pr.shot && { shot: pr.shot }),
          ...(pr.status !== undefined && { status: pr.status }),
          ...(pr.why && !pr.what.run && { why: pr.why }),
        })
      } else if (pr.what.run && !cur.before && pr.before) {
        cur.before = pr.before
      }
      // Two parts name the same test, and one says that it must fail on the old code: that counts, seen from the part that says it.
      if (cur && pr.what.run && pr.what.before && !cur.what.before) {
        cur.what = { ...cur.what, before: true, ...(pr.what.files?.length ? { files: pr.what.files } : {}) }
        cur.base = oldCode(t)
      }
    }
  }

  for (const run of scope?.planned ?? []) {
    if ([...byKey.values()].some(e => e.what.run === run)) continue
    byKey.set(proveKey({ run }), { id: idFor({ run }), what: { run }, base: OLD_MAIN })
  }

  const numOf = (id: string) => Number(/^P(\d+)$/.exec(id)?.[1] ?? 0)
  const entries = [...byKey.values()].sort((a, b) => numOf(a.id) - numOf(b.id))
  const runIndexes: number[] = []
  const runWants: Prove[] = []
  const runBases: (string | undefined)[] = []
  const runIds: string[] = []
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!
    if (!e.what.run?.trim()) continue
    runIndexes.push(i)
    runWants.push(e.what)
    runBases.push(e.base)
    runIds.push(e.id)
  }
  return { entries, runIndexes, runWants, runBases, runIds }
}

/**
 * Before going live only one thing counts for the whole: that it starts. With such a test in the repository, the whole check of the
 * parts runs afterwards. `only` leaves out the tests of the parts too, when the Angel has seen them pass already.
 */
export function startFirst(plan: QuestProofPlan, starts: string | undefined, only = false, older = false): QuestProofPlan {
  if (!starts && !older) return plan
  const keep = plan.runIndexes.map((_, i) => i).filter(i => !only && !checksAll(plan.runWants[i]!.run ?? ""))
  const what: Prove = { run: starts ?? "", minutes: 3, why: "It starts." }, first = starts ? [{ id: "P0", what }] : []
  const entries = [...first, ...plan.entries.filter(e => e.id !== "P0").map(e => checksAll(e.what.run ?? "") ? { ...e, after: true } : e)]
  const at = (i: number) => entries.findIndex(e => e.id === plan.runIds[i])
  return {
    entries,
    runIndexes: [...first.map(() => 0), ...keep.map(at)],
    runWants: [...first.map(() => what), ...keep.map(i => plan.runWants[i]!)],
    runBases: [...first.map(() => undefined), ...keep.map(i => plan.runBases[i])],
    runIds: [...first.map(() => "P0"), ...keep.map(i => plan.runIds[i]!)],
  }
}

/** Merges `prove()` output (or live updates) back into the full quest proof list, carrying over `before`, picture and page entries. */
export function mergeQuestProofs(plan: QuestProofPlan, ran?: readonly Proof[], had?: readonly Proof[]): Proof[] {
  const byRunIdx = new Map<number, Proof>()
  if (ran) {
    for (let r = 0; r < plan.runIndexes.length; r++) {
      if (ran[r]) byRunIdx.set(plan.runIndexes[r]!, ran[r]!)
    }
  }
  return plan.entries.map((e, i): Proof => {
    const got = byRunIdx.get(i)
    if (got) {
      return {
        ...got,
        id: e.id,
        ...(e.n !== undefined && { n: e.n }),
        what: e.what,
        ...(e.before && { before: e.before }),
      }
    }
    if (e.after) return { id: e.id, ...(e.n !== undefined && { n: e.n }), what: e.what, state: "waits", why: "It runs as soon as this is live." }
    // Not asked for this time: what it said the last time stands.
    const before = had?.find(p => p.id === e.id)
    if (before && e.what.run && !plan.runIds.includes(e.id)) return before
    return {
      id: e.id,
      ...(e.n !== undefined && { n: e.n }),
      what: e.what,
      state: e.what.run ? "runs" : "none",
      ...(e.before && { before: e.before }),
      ...(e.shot && { shot: e.shot }),
      ...(e.status !== undefined && { status: e.status }),
      ...(e.why && { why: e.why }),
    }
  })
}

/** Short bullet list of planned proofs to show a builder/tester what Ichor will run. */
export function formatProveList(wants?: readonly Prove[]): string {
  if (!wants?.length) return ""
  return wants.map(w => {
    if (w.run) {
      const cmd = hide(w.run).replace(/\s+/g, " ").trim()
      const meta = [
        w.before ? `before: true${w.files?.length ? ` (${w.files.join(", ")})` : ""}` : "",
        w.exit !== undefined && w.exit !== 0 ? `exit ${w.exit}` : "",
        w.minutes ? `${w.minutes}m` : "",
      ].filter(Boolean).join(", ")
      return `- \`${cmd}\`${meta ? ` [${meta}]` : ""}`
    }
    if (w.picture) return `- Picture: ${w.picture}${w.why ? ` (${w.why})` : ""}`
    return `- Page: ${w.page}${w.why ? ` (${w.why})` : ""}`
  }).join("\n")
}

/** Formats proofs made by Ichor for the Judge or helper check (at most `maxEach` chars per proof). */
export async function formatProofs(proofs?: readonly Proof[], maxEach = 600): Promise<string> {
  if (!proofs?.length) return ""
  const blocks = await Promise.all(proofs.map(async pr => {
    const limit = Math.max(40, Math.floor(maxEach))
    if (pr.what.run) {
      const nowPart = pr.now
        ? `now: ${pr.now.late || pr.now.code === null ? "timeout" : `exit ${pr.now.code}`} (${(pr.now.ms / 1000).toFixed(1)}s)`
        : `state: ${pr.state}`
      const beforePart = pr.before
        ? `, before: ${pr.before.late || pr.before.code === null ? "timeout" : `exit ${pr.before.code}`} (${(pr.before.ms / 1000).toFixed(1)}s)`
        : ""
      const cmd = hide(pr.what.run).replace(/\r?\n/g, " ")
      const head = `[${pr.id}] $ ${cmd} — ${nowPart}${beforePart}${pr.why ? ` (${pr.why})` : ""}`
      if (head.length >= limit) return head.slice(0, limit)
      let tail = ""
      if (pr.now?.out) {
        const got = await read(pr.now.out).catch(() => undefined)
        if (got) {
          const full = new TextDecoder("utf-8", { fatal: false }).decode(got.bytes)
          const sep = full.indexOf("\n\n")
          tail = hide(sep >= 0 ? full.slice(sep + 2) : "").trim()
        }
      }
      if (!tail && pr.now?.last) tail = hide(pr.now.last).trim()
      if (!tail) return head
      const avail = limit - head.length - 1
      if (avail <= 4) return head
      if (tail.length <= avail) return `${head}\n${tail}`
      const slice = tail.slice(-(avail - 4))
      const nl = slice.indexOf("\n")
      const cleanTail = nl >= 0 && nl < slice.length - 1 ? slice.slice(nl + 1) : slice
      return `${head}\n...\n${cleanTail}`.slice(0, limit)
    }
    if (pr.what.picture) {
      return `[${pr.id}] picture: ${pr.what.picture} (${pr.shot ? "saved" : "none"}${pr.what.why ? `; ${pr.what.why}` : ""})`.slice(0, limit)
    }
    const st = typeof pr.status === "number" ? `HTTP ${pr.status}` : pr.state
    return `[${pr.id}] page: ${pr.what.page} (${st}${pr.what.why ? `; ${pr.what.why}` : ""})`.slice(0, limit)
  }))
  return blocks.join("\n")
}
