/**
 * Git on own servers: one command at a time per repository, under flock, never in the container and never on a rented machine.
 * Projects always require a fresh fetch; the God's own folder can still read its last known state when offline.
 */
import { createHash } from "node:crypto"
import { allowed, run, type Ran } from "./servers.ts"
import { all } from "./store.ts"
import type { Project, Server } from "./types.ts"

const MEASURING = "The servers are being measured."

const GIT = `set -e
export GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=3 GIT_CONFIG_KEY_0=gc.auto GIT_CONFIG_VALUE_0=0 GIT_CONFIG_KEY_1=maintenance.auto GIT_CONFIG_VALUE_1=false GIT_CONFIG_KEY_2=commit.gpgsign GIT_CONFIG_VALUE_2=false
root="$HOME/ichor/git"; mkdir -p "$root"; d="$root/\${ID:?}"
exec 9>"$d.lock"; flock -w 200 9
[ -d "$d/.git" ] || { rm -rf "$d"; git clone -q "$URL" "$d"; }
cd "$d"; git remote set-url origin "$URL"; git merge --abort 2>/dev/null || true; git reset -q --hard 2>/dev/null || true; git fetch -q --prune origin
echo @ready
`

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
git remote set-url origin "$URL"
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

/** Deterministic folder name under $HOME/ichor/git for a home repository address. */
export const homeDirId = (url: string) =>
  `home-${createHash("sha256").update(url).digest("hex").slice(0, 16)}`

function pickOwnServer(key: string, filter?: (s: Server) => boolean): { server: Server } | { err: string } {
  const own = all("server").filter(s => s.on && !s.rented && (!filter || filter(s)))
  const may = own.filter(s => s.load?.online).sort((a, b) => a.id.localeCompare(b.id))
  const s = may.find(s => s.id === cloned.get(key)) ?? may[0]
  if (s) return { server: s }
  if (own.some(s => !s.load)) return { err: MEASURING }
  if (!own.length) return { err: filter ? "This project allows no server that is on." : "No own server is on." }
  return { err: filter ? "No own server that this workspace may use answers." : "No own server answers." }
}

/**
 * Git on an own server that answers, one command at a time for each project. Ichor itself holds no code.
 * Only what is pushed counts, so each step may be repeated on another server. `ready` is false when it never got to the step.
 */
export function git(p: Project, script: string, env: Record<string, string> = {}): Promise<Git> {
  const next = (queues.get(p.id) ?? Promise.resolve()).then(async (): Promise<Git> => {
    const picked = pickOwnServer(p.id, s => allowed(p, s))
    if ("err" in picked) return { ok: false, ready: false, out: "", err: picked.err }
    const s = picked.server
    const r = await run(s, GIT + script, { ID: p.id, URL: p.url, MAIN: p.branch, GIT_AUTHOR_NAME: "Ichor", GIT_AUTHOR_EMAIL: "ichor@localhost", GIT_COMMITTER_NAME: "Ichor", GIT_COMMITTER_EMAIL: "ichor@localhost", ...env }, "", 300_000)
    const ready = /^@ready$/m.test(r.out)
    if (ready) cloned.set(p.id, s.id)
    return { ...r, ready, out: r.out.trim() }
  })
  queues.set(p.id, next.catch(() => {}))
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
