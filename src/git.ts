/**
 * Git on own servers: one command at a time per repository, under flock, never in the container and never on a rented machine.
 * Projects always require a fresh fetch; the God's own folder can still read its last known state when offline.
 * Read-only inspection uses `gitRead()` on the same clone without taking the lock or fetching unless a needed commit is missing.
 */
import { disconnectedOnlyAgent, worker } from "./server-role.ts"
import { createHash } from "node:crypto"
import { allowed, run, type Ran } from "./servers.ts"
import { all } from "./store.ts"
import { heardShape, shapes } from "./shapes.ts"
import { STRUCTURE } from "./structure.ts"
import { repoTarget, type WorkspaceRepo } from "./repos.ts"
import type { Project, Server } from "./types.ts"

const MEASURING = "The servers are being measured."

const GIT_ENV = `set -e
export GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=3 GIT_CONFIG_KEY_0=gc.auto GIT_CONFIG_VALUE_0=0 GIT_CONFIG_KEY_1=maintenance.auto GIT_CONFIG_VALUE_1=false GIT_CONFIG_KEY_2=commit.gpgsign GIT_CONFIG_VALUE_2=false
`
const GIT = GIT_ENV + `root="$HOME/ichor/git"; mkdir -p "$root"; d="$root/\${ID:?}"
exec 9>"$d.lock"; flock -w 200 9
[ -d "$d/.git" ] || { rm -rf "$d"; git clone -q "$URL" "$d"; }
${STRUCTURE}
cd "$d"; [ "$(git config remote.origin.url)" = "$URL" ] || git remote set-url origin "$URL"; git merge --abort 2>/dev/null || true; git reset -q --hard 2>/dev/null || true; git fetch -q --prune origin
`
// A reverse apply writes an index and temporary objects. Keep them out of every persistent checkout.
// The outer trap survives the analysis script's own EXIT trap and early exits.
const PREVIEW = GIT_ENV + `scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
reference=()
if [ -d "$HOME/ichor/git/$ID/.git" ]; then reference=(--reference-if-able "$HOME/ichor/git/$ID"); fi
git clone -q --no-local --no-checkout "\${reference[@]}" -- "$URL" "$scratch/repo"
cd "$scratch/repo"
export HOME="$scratch"
(
`
const READY = "echo @ready\n"

const HOME_GIT = `set -e
export GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=3 GIT_CONFIG_KEY_0=gc.auto GIT_CONFIG_VALUE_0=0 GIT_CONFIG_KEY_1=maintenance.auto GIT_CONFIG_VALUE_1=false GIT_CONFIG_KEY_2=commit.gpgsign GIT_CONFIG_VALUE_2=false
root="$HOME/ichor/git"; mkdir -p "$root"; d="$root/\${ID:?}"
exec 9>"$d.lock"; flock -w 200 9
OFFLINE=""
if [ ! -d "$d/.git" ]; then
  rm -rf "$d"
  if ! clone_out=$(git clone -q "$URL" "$d" 2>&1); then
    rm -rf "$d"
    err=$(printf '%s' "$clone_out" | tr '\\r\\n' '  ' | head -c 400)
    printf '@offline %s\\n' "\${err:-Clone failed.}"
    exit 0
  fi
fi
cd "$d"
[ "$(git config remote.origin.url)" = "$URL" ] || git remote set-url origin "$URL"
git merge --abort 2>/dev/null || true
git rebase --abort 2>/dev/null || true
git cherry-pick --abort 2>/dev/null || true
git revert --abort 2>/dev/null || true
git reset -q --hard 2>/dev/null || true
git clean -fdq 2>/dev/null || true
if [ "\${DO_FETCH:-1}" = "1" ]; then
  if ! fetch_out=$(git fetch -q --prune origin 2>&1); then
    OFFLINE=$(printf '%s' "$fetch_out" | tr '\\r\\n' '  ' | head -c 400)
    [ -n "$OFFLINE" ] || OFFLINE="Could not reach the remote repository."
    printf '@offline %s\\n' "$OFFLINE"
  else
    git remote set-head origin -a >/dev/null 2>&1 || true
  fi
fi
BRANCH=""
if ref=$(git symbolic-ref -q refs/remotes/origin/HEAD 2>/dev/null); then
  BRANCH="\${ref#refs/remotes/origin/}"
fi
if [ -z "$BRANCH" ] && [ -z "$OFFLINE" ] && [ "\${DO_FETCH:-1}" = "1" ]; then
  BRANCH=$(git ls-remote --symref origin HEAD 2>/dev/null | awk '$1=="ref:" && $3=="HEAD"{sub("^refs/heads/","",$2); print $2; exit}')
fi
if [ -z "$BRANCH" ]; then
  if git rev-parse -q --verify refs/remotes/origin/main >/dev/null 2>&1; then
    BRANCH="main"
  else
    BRANCH=$(git for-each-ref --format='%(refname:lstrip=3)' refs/remotes/origin 2>/dev/null | grep -v '^HEAD$' | head -n 1 || true)
  fi
fi
[ -n "$BRANCH" ] || BRANCH="main"
if head_sha=$(git rev-parse -q --verify "refs/remotes/origin/$BRANCH" 2>/dev/null); then
  EMPTY=0
  REMOTE_HEAD="$head_sha"
else
  EMPTY=1
  REMOTE_HEAD=""
fi
printf '@branch %s\\n@empty %s\\n@rhead %s\\n@ready\\n' "$BRANCH" "$EMPTY" "$REMOTE_HEAD"
`

const GIT_READ = `set -e
export GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 GIT_LITERAL_PATHSPECS=1 GIT_CONFIG_COUNT=4 GIT_CONFIG_KEY_0=gc.auto GIT_CONFIG_VALUE_0=0 GIT_CONFIG_KEY_1=maintenance.auto GIT_CONFIG_VALUE_1=false GIT_CONFIG_KEY_2=core.fsmonitor GIT_CONFIG_VALUE_2=false GIT_CONFIG_KEY_3=core.quotePath GIT_CONFIG_VALUE_3=false
case "\${ID:-}" in ''|*[!A-Za-z0-9_.-]*|.|..) echo "Invalid project id" >&2; exit 2 ;; esac
d="$HOME/ichor/git/$ID"
if [ ! -d "$d/.git" ]; then
  echo @missing
  exit 0
fi
cd "$d"
if [ -n "\${ICHOR_NEED:-}" ]; then
  while IFS= read -r ref; do
    [ -n "$ref" ] || continue
    if ! git rev-parse -q --verify "\${ref}^{commit}" >/dev/null 2>&1; then
      echo @missing
      exit 0
    fi
  done <<< "$ICHOR_NEED"
fi
echo @ready
`

const queues = new Map<string, Promise<unknown>>()
const cloned = new Map<string, string>()

export type Git = Ran & { ready: boolean }
export type HomeGit = Ran & {
  ready: boolean
  offline?: string
  branch: string
  empty: boolean
  head: string
  server?: string
}
export type GitReadOpts = {
  /** Inspection must leave even a missing local clone untouched. */
  noFetch?: boolean
  /** Commits or refs that must exist in the clone before running `script`. If any is missing, fetches once via `git()`. */
  need?: string[]
  /** Timeout in milliseconds (capped at 20,000 ms). */
  ms?: number
  /** Repository id or descriptor when targeting an additional workspace repository. */
  repo?: string | WorkspaceRepo
}

/** Deterministic folder name under $HOME/ichor/git for a home repository address. */
export const homeDirId = (url: string) =>
  `home-${createHash("sha256").update(url).digest("hex").slice(0, 16)}`

function pickOwnServer(key: string, filter?: (s: Server) => boolean): { server: Server } | { err: string } {
  const own = all("server").filter(s => s.on && !s.rented && worker(s) && (!filter || filter(s)))
  const may = own.filter(s => s.load?.online && !disconnectedOnlyAgent(s)).sort((a, b) => a.id.localeCompare(b.id))
  const s = may.find(s => s.id === cloned.get(key)) ?? may[0]
  if (s) return { server: s }
  if (own.some(s => !s.load)) return { err: MEASURING }
  if (!own.length) return { err: filter ? "This project allows no server that is on." : "No own server is on." }
  return { err: filter ? "No own server that this workspace may use answers." : "No own server answers." }
}

/**
 * Git on an own server that answers, one command at a time for each project. Ichor itself holds no code.
 * Only what is pushed counts, so each step may be repeated on another server. `ready` is false when it never got to the step.
 * `may` is asked when its turn in the queue has come: a pause meanwhile stops it.
 */
export function git(p: Project, script: string, env: Record<string, string> = {}, disposable = false, repo?: string | WorkspaceRepo, may?: () => boolean): Promise<Git> {
  const t = repoTarget(p, repo)
  const next = (queues.get(t.id) ?? Promise.resolve()).then(async (): Promise<Git> => {
    if (may && !may()) return { ok: false, ready: false, out: "", err: "It is no longer wanted." }
    const picked = pickOwnServer(t.id, s => allowed(p, s))
    if ("err" in picked) return { ok: false, ready: false, out: "", err: picked.err }
    const s = picked.server
    const body = (t.repo.primary ? shapes(p) : "") + READY + script
    const r = await run(s, disposable ? PREVIEW + body + "\n)" : GIT + body, { ID: t.id, URL: t.url, MAIN: t.branch, GIT_AUTHOR_NAME: "Ichor", GIT_AUTHOR_EMAIL: "ichor@localhost", GIT_COMMITTER_NAME: "Ichor", GIT_COMMITTER_EMAIL: "ichor@localhost", ...env }, "", 300_000)
    const ready = /^@ready$/m.test(r.out)
    if (disposable) return { ...r, ready }
    if (ready) cloned.set(t.id, s.id)
    return { ...r, ready, out: (t.repo.primary ? heardShape(p, r.out) : r.out).trim() }
  })
  queues.set(t.id, next.catch(() => {}))
  return next
}

/**
 * Git for the God's own folder on an own server (never rented, never in the container), under the same flock.
 * When fetch fails on an existing clone, `ready` is still true and `offline` gives the reason so reads still work.
 * Never force-pushes.
 */
export function homeGit(
  url: string,
  script: string,
  env: Record<string, string> = {},
  opts: { input?: string; fetch?: boolean; ms?: number } = {},
): Promise<HomeGit> {
  const key = homeDirId(url)
  const next = (queues.get(key) ?? Promise.resolve()).then(async (): Promise<HomeGit> => {
    const picked = pickOwnServer(key)
    if ("err" in picked) {
      return { ok: false, ready: false, out: "", err: picked.err, offline: picked.err, branch: "main", empty: false, head: "" }
    }
    const s = picked.server
    const r = await run(
      s,
      HOME_GIT + script,
      {
        ID: key,
        URL: url,
        DO_FETCH: opts.fetch === false ? "0" : "1",
        GIT_AUTHOR_NAME: "Ichor",
        GIT_AUTHOR_EMAIL: "ichor@localhost",
        GIT_COMMITTER_NAME: "Ichor",
        GIT_COMMITTER_EMAIL: "ichor@localhost",
        ...env,
      },
      opts.input ?? "",
      opts.ms ?? 120_000,
    )
    const ready = /^@ready$/m.test(r.out)
    const offline = /^@offline (.*)$/m.exec(r.out)?.[1]?.trim() || (!ready ? (r.err || "Could not reach the repository.") : undefined)
    const branch = /^@branch (.*)$/m.exec(r.out)?.[1]?.trim() || "main"
    const empty = /^@empty 1$/m.test(r.out)
    const head = /^@rhead ([0-9a-f]{40,64})$/m.exec(r.out)?.[1] ?? ""
    if (ready) cloned.set(key, s.id)
    return { ...r, ready, offline, branch, empty, head, server: s.id, out: r.out.trim() }
  })
  queues.set(key, next.catch(() => {}))
  return next
}

// --- Read-only Git on the same own-server clone: no lock, no reset, no fetch unless a needed commit is missing ---

const MAX_READS = 3
const READ_TIMEOUT_MS = 20_000

type Slot = { active: number; waiters: (() => void)[] }
const readSlots = new Map<string, Slot>()
const fetching = new Map<string, Promise<Git>>()

async function withReadSlot<T>(key: string, fn: () => Promise<T>): Promise<T> {
  let slot = readSlots.get(key)
  if (!slot) {
    slot = { active: 0, waiters: [] }
    readSlots.set(key, slot)
  }
  if (slot.active >= MAX_READS) {
    await new Promise<void>(resolve => slot!.waiters.push(resolve))
  }
  slot.active++
  try {
    return await fn()
  } finally {
    slot.active--
    const next = slot.waiters.shift()
    if (next) next()
    else if (slot.active === 0) readSlots.delete(key)
  }
}

function fetchOnce(p: Project, repo?: string | WorkspaceRepo): Promise<Git> {
  const t = repoTarget(p, repo)
  const inFlight = fetching.get(t.id)
  if (inFlight) return inFlight
  const req = git(p, "", {}, false, repo).finally(() => {
    if (fetching.get(t.id) === req) fetching.delete(t.id)
  })
  fetching.set(t.id, req)
  return req
}

function afterReady(raw: string): { ready: boolean; body: string } {
  const m = /(?:^|\n)@ready\r?\n/.exec(raw)
  if (m) return { ready: true, body: raw.slice(m.index + m[0].length) }
  if (/(?:^|\n)@ready$/.test(raw)) return { ready: true, body: "" }
  return { ready: false, body: "" }
}

const MISSING_GIT_ERR = /\b(?:bad object|unknown revision|not a valid object name|bad revision|invalid object name)\b/i

/**
 * Read-only Git on an own server's clone ($HOME/ichor/git/<id>): takes no lock, resets nothing, and does not fetch.
 * Only when the clone or a needed commit is missing (`opts.need`, missing clone, or git reports a missing object/revision),
 * fetches once via `git()` and reads again. Never runs on a rented machine. At most 3 concurrent reads per project, 20s timeout.
 */
export async function gitRead(p: Project, script: string, env: Record<string, string> = {}, opts: GitReadOpts = {}): Promise<Git> {
  const timeoutMs = Math.min(Math.max(1_000, opts.ms ?? READ_TIMEOUT_MS), READ_TIMEOUT_MS)
  const need = (opts.need ?? []).filter(Boolean).join("\n")
  const t = repoTarget(p, opts.repo)

  const attempt = (): Promise<{ missing: boolean; res: Git }> => withReadSlot(t.id, async () => {
    const picked = pickOwnServer(t.id, s => allowed(p, s))
    if ("err" in picked) return { missing: false, res: { ok: false, ready: false, out: "", err: picked.err } }
    const s = picked.server
    const r = await run(
      s,
      GIT_READ + script,
      { ...env, ID: t.id, MAIN: t.branch, ICHOR_NEED: need },
      "",
      timeoutMs,
    )
    const { ready, body } = afterReady(r.out)
    if (ready) {
      cloned.set(t.id, s.id)
      if (!r.ok && MISSING_GIT_ERR.test(r.err)) {
        return { missing: true, res: { ok: false, ready: true, out: body, err: r.err } }
      }
      return { missing: false, res: { ok: r.ok, ready: true, out: body, err: r.err } }
    }
    if (/^@missing$/m.test(r.out)) return { missing: true, res: { ok: false, ready: false, out: "", err: "Needed commit is not in the clone yet." } }
    return { missing: false, res: { ok: false, ready: false, out: "", err: r.err || "Could not read the repository." } }
  })

  const first = await attempt()
  if (!first.missing || opts.noFetch) return first.res

  const fetched = await fetchOnce(p, opts.repo)
  if (!fetched.ready) return { ok: false, ready: false, out: "", err: fetched.err || "Could not fetch the repository." }

  const second = await attempt()
  if (second.missing && !second.res.ready) return { ok: false, ready: true, out: "", err: "That commit is not in the repository." }
  return second.res
}
