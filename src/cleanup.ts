/** Late thread settling and safe worktree removal after a quest ends (and once for older quests). */
import { hide } from "./secret.ts"
import { run, type Ran } from "./servers.ts"
import { all, get, save } from "./store.ts"
import * as t3 from "./t3.ts"
import type { Cleanup, LeftOver, Quest, Server } from "./types.ts"

/** Waits between cleanup retries when a thread refuses to settle or a server does not answer; replaceable in trials. */
export const cleanupTiming = {
  waits: [
    10 * 60_000,
    30 * 60_000,
    60 * 60_000,
    3 * 60 * 60_000,
    6 * 60 * 60_000,
    12 * 60 * 60_000,
  ],
}

/** Whether a quest's next cleanup retry is due now (or it has not been tried yet). */
export function due(q: Quest, now = Date.now()): boolean {
  return !q.closed || !q.cleanup?.next || q.cleanup.next <= now
}

const sanitize = (text: string, max = 300) => hide(text.slice(0, max * 2)).replace(/\s+/g, " ").trim().slice(0, max)
const safePath = (text: string) => hide(text.slice(0, 1_000)).replace(/[\r\n\t]+/g, " ").trim().slice(0, 500)

function stillOver(id: string, state: Quest["state"], ended?: number): Quest | undefined {
  const cur = get("quest", id)
  if (!cur || (cur.state !== "delivered" && cur.state !== "stopped")) return undefined
  if (cur.state !== state || cur.ended !== ended) return undefined
  if (get("project", cur.project)?.archived) return undefined
  return cur
}

/**
 * Removes safe worktrees of one quest on one server, holding the same lock file as ready() in src/t3.ts.
 * Never uses --force, rm -rf, git worktree prune, or git branch -D.
 */
const WORKTREE_SCRIPT = `set -e
export GIT_TERMINAL_PROMPT=0
case "\${ID:-}" in ''|*[!A-Za-z0-9_.-]*|.|..) echo "Invalid project id" >&2; exit 2 ;; esac
MODE="\${MODE:-quest}"
case "$MODE" in
  quest)
    case "\${QN:-}" in ''|*[!0-9]*) echo "Invalid quest number" >&2; exit 2 ;; esac
    ;;
  other)
    ;;
  *) echo "Invalid cleanup mode" >&2; exit 2 ;;
esac
d="$HOME/ichor/projects/$ID"
[ -d "$d/.git" ] || { echo @done; exit 0; }
exec 9>"$d.lock"
flock -w 150 9
fetched=0
for _try in 1 2 3 4; do
  if git -C "$d" fetch -q --prune origin 9>&-; then fetched=1; break; fi
  sleep 0.3
done
[ "$fetched" = "1" ] || exit 1
real_d=$(realpath -e "$d" 2>/dev/null || true)
t3_wt="\${T3CODE_HOME:-$HOME/.t3}/worktrees"
real_root=$(realpath -e "$t3_wt" 2>/dev/null || true)
[ -n "$real_root" ] && real_root="\${real_root%/}/"

is_readonly_branch() {
  [ "$MODE" = "quest" ] || return 1
  case "$1" in
    "ichor/q\${QN}-plan-"?*) return 0 ;;
    "ichor/q\${QN}-judge-"?*) return 0 ;;
    "ichor/q\${QN}-check-"?*) return 0 ;;
    "ichor/q\${QN}-"*"-check-"?*)
      mid="\${1#"ichor/q\${QN}-"}"
      mid="\${mid%%-check-*}"
      case "$mid" in
        ''|*[!0-9]*) return 1 ;;
        *) return 0 ;;
      esac
      ;;
  esac
  return 1
}

check_wt() {
  w="$1"; branch="$2"; locked="$3"
  [ -n "$w" ] || return 0
  [ "$w" != "$d" ] || return 0
  # Rule 2: branch ichor/q<n>-... of exactly this quest (q1 never matches q10),
  # or in "other" mode, ichor/care-* and ichor/god-* not in KEEP and older than one hour.
  if [ "$MODE" = "quest" ]; then
    case "$branch" in
      "refs/heads/ichor/q\${QN}-"*) ;;
      *) return 0 ;;
    esac
  else
    case "$branch" in
      "refs/heads/ichor/care-"*|"refs/heads/ichor/god-"*) ;;
      *) return 0 ;;
    esac
  fi
  short_b="\${branch#refs/heads/}"
  if [ "$MODE" = "other" ] && [ -n "\${KEEP:-}" ] && printf '%s\\n' "$KEEP" | grep -Fxq -- "$short_b"; then
    return 0
  fi

  # Rule 1: real path strictly below \${T3CODE_HOME:-$HOME/.t3}/worktrees/.
  if [ ! -d "$w" ]; then
    printf '@kept %s\\t%s\\n' "folder is missing" "$w"
    return 0
  fi
  if [ "$MODE" = "other" ]; then
    wt_mtime=$(stat -c %Y "$w" 2>/dev/null || stat -f %m "$w" 2>/dev/null || true)
    if [ -z "$wt_mtime" ]; then
      printf '@kept %s\\t%s\\n' "could not read folder age" "$w"
      return 0
    fi
    now_sec=$(date +%s)
    if [ $((now_sec - wt_mtime)) -lt 3600 ]; then
      return 0
    fi
  fi
  real_w=$(realpath -e "$w" 2>/dev/null || true)
  if [ -n "$real_d" ] && [ "$real_w" = "$real_d" ]; then
    return 0
  fi
  if [ -z "$real_root" ] || [ -z "$real_w" ] || [ "\${real_w%/}/" = "$real_root" ] || [ "\${real_w#"$real_root"}" = "$real_w" ]; then
    printf '@kept %s\\t%s\\n' "outside the worktree folder" "$w"
    return 0
  fi

  # Rule 5b: thread must be settled (retryable when still unsettled).
  if [ -n "\${UNSETTLED:-}" ] && printf '%s\\n' "$UNSETTLED" | grep -Fxq -- "$short_b"; then
    printf '@retry %s\\t%s\\n' "its thread is not settled" "$w"
    return 0
  fi

  # Rule 5a: must not be locked.
  if [ "$locked" = "1" ]; then
    printf '@kept %s\\t%s\\n' "worktree is locked" "$w"
    return 0
  fi

  # Rule 3: clean git status and no ignored .env* file with content (node_modules may go).
  st=$(git -C "$w" status --porcelain --untracked-files=all 2>/dev/null) || { printf '@kept %s\\t%s\\n' "Git could not read its status" "$w"; return 0; }
  if [ -n "$st" ]; then
    printf '@kept %s\\t%s\\n' "has uncommitted changes" "$w"
    return 0
  fi
  env_files=$(git -C "$w" -c core.quotePath=false ls-files -o -i --exclude-standard -- ':(glob)**/.env*' ':(exclude,glob)**/node_modules/**' 2>/dev/null) || { printf '@kept %s\\t%s\\n' "Git could not check ignored files" "$w"; return 0; }
  lost=""
  if [ -n "$env_files" ]; then
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      if [ -s "$w/$f" ]; then
        lost="$lost$f "
      fi
    done <<< "$env_files"
  fi
  if [ -n "$lost" ]; then
    printf '@kept %s\\t%s\\n' "has an ignored .env file" "$w"
    return 0
  fi

  # Rule 4: commit must be contained in a branch of origin after fetch --prune.
  # Exception: untouched plan/judge/check worktrees whose HEAD log starts at HEAD
  # and holds only HEAD or commits on an origin branch.
  head=$(git -C "$w" rev-parse -q --verify HEAD 2>/dev/null) || { printf '@kept %s\\t%s\\n' "Git could not read HEAD" "$w"; return 0; }
  in_origin=$(git -C "$d" for-each-ref --contains "$head" --format='%(refname)' 'refs/remotes/origin/' | grep -vx 'refs/remotes/origin/HEAD' || true)
  if [ -z "$in_origin" ]; then
    unchanged=0
    if is_readonly_branch "$short_b" && git -C "$w" reflog exists HEAD 2>/dev/null; then
      hlog_file=$(git -C "$w" rev-parse --path-format=absolute --git-path logs/HEAD 2>/dev/null || true)
      if [ -z "$hlog_file" ] || [ ! -e "$hlog_file" ] || { [ -r "$hlog_file" ] && [ -s "$hlog_file" ] && grep -qE '^[0-9a-f]{40,64} [0-9a-f]{40,64} ' "$hlog_file" 2>/dev/null; }; then
        hlog=$(git -C "$w" log -g --format=%H HEAD 2>/dev/null) || hlog=""
      else
        hlog=""
      fi
      if [ -n "$hlog" ]; then
        oldest=""
        all_ok=1
        while IFS= read -r c; do
          [ -n "$c" ] || continue
          oldest="$c"
          if [ "$c" != "$head" ]; then
            c_in=$(git -C "$d" for-each-ref --contains "$c" --format='%(refname)' 'refs/remotes/origin/' 2>/dev/null | grep -vx 'refs/remotes/origin/HEAD' || true)
            if [ -z "$c_in" ]; then
              all_ok=0
              break
            fi
          fi
        done <<< "$hlog"
        if [ "$all_ok" = "1" ] && [ -n "$oldest" ] && [ "$oldest" = "$head" ]; then
          unchanged=1
        fi
      fi
    fi
    if [ "$unchanged" != "1" ]; then
      printf '@kept %s\\t%s\\n' "commit is not on origin" "$w"
      return 0
    fi
  fi

  if out=$(git -C "$d" worktree remove -- "$w" 2>&1 9>&-); then
    printf '@removed %s\\t%s\\n' "$short_b" "$w"
  else
    why=$(printf '%s' "$out" | head -n 1 | tr '\\t\\r\\n' '   ' | cut -c1-160)
    printf '@kept %s\\t%s\\n' "could not remove: \${why:-git worktree remove failed}" "$w"
  fi
}

wt_list=$(git -C "$d" worktree list --porcelain 9>&-)
cur_w=""; cur_b=""; cur_l="0"
while IFS= read -r line; do
  if [ -z "$line" ]; then
    check_wt "$cur_w" "$cur_b" "$cur_l"
    cur_w=""; cur_b=""; cur_l="0"
  else
    case "$line" in
      "worktree "*) cur_w="\${line#worktree }" ;;
      "branch "*) cur_b="\${line#branch }" ;;
      "detached") cur_b="" ;;
      "locked"|"locked "*) cur_l="1" ;;
    esac
  fi
done <<< "$wt_list"
check_wt "$cur_w" "$cur_b" "$cur_l"
flock -u 9
echo @done
`

function parseLine(line: string, prefix: string): { head: string; path: string } | undefined {
  if (!line.startsWith(prefix)) return undefined
  const rest = line.slice(prefix.length)
  const tab = rest.indexOf("\t")
  if (tab < 0) return undefined
  return { head: rest.slice(0, tab), path: rest.slice(tab + 1) }
}

/**
 * Settles all unsettled [Q<n>] threads and removes safe worktrees across own servers that are on.
 * With `once: true`, runs the first pass for an older already-cleaned quest and hands retryable left-overs to finish().
 */
export async function cleanQuest(q: Quest, opts: { once?: boolean; after?: () => Promise<void> } = {}): Promise<void> {
  const start = stillOver(q.id, q.state, q.ended)
  if (!start) return
  const p = get("project", start.project)
  if (!p || p.archived) return
  if (opts.once) {
    if (!start.cleaned || start.cleanup) return
  } else {
    if (start.cleaned || !due(start)) return
  }

  const own = all("server").filter(s => s.on && !s.rented).sort((a, b) => a.id.localeCompare(b.id))
  const left: LeftOver[] = []
  const visitedHosts = new Set<string>()
  let hasRetryable = false

  for (const s of own) {
    if (!stillOver(start.id, start.state, start.ended)) return
    if (s.load && !s.load.online) {
      left.push({ kind: "server", server: s.id, why: sanitize(s.load.error || "server does not answer") })
      hasRetryable = true
      continue
    }
    const hostKey = s.ssh ?? "@local"
    if (visitedHosts.has(hostKey)) continue

    const threads = await t3.listThreads(s, p)
    if (!stillOver(start.id, start.state, start.ended)) return
    if (!threads) {
      left.push({ kind: "server", server: s.id, why: "server did not list its threads" })
      hasRetryable = true
      continue
    }
    visitedHosts.add(hostKey)

    const prefix = `[Q${start.n}]`
    const unsettled = threads.filter(t => t.title.startsWith(prefix) && !t.settled)
    const unsettledBranches: string[] = []
    let unknownBranch = false

    for (const t of unsettled) {
      if (!stillOver(start.id, start.state, start.ended)) return
      const res = await t3.settle({ server: s.id, thread: t.threadId })
      if (!res.ok) {
        hasRetryable = true
        left.push({
          kind: "thread",
          server: s.id,
          thread: t.threadId,
          ...(t.title ? { title: sanitize(t.title, 120) } : {}),
          ...(t.link ? { link: t.link } : {}),
          why: sanitize(res.why || "could not be settled"),
        })
        const branch = await t3.threadBranch(s, t.threadId)
        if (branch === undefined) unknownBranch = true
        else if (typeof branch === "string" && branch) unsettledBranches.push(branch)
      }
    }

    if (!stillOver(start.id, start.state, start.ended)) return
    if (unknownBranch) continue

    const r = await run(
      s,
      WORKTREE_SCRIPT,
      { ID: p.id, QN: String(start.n), UNSETTLED: unsettledBranches.join("\n") },
      "",
      180_000,
    ).catch((e): Ran => ({ ok: false, out: "", err: String(e) }))
    if (!stillOver(start.id, start.state, start.ended)) return

    if (!r.ok || !/^@done$/m.test(r.out)) {
      hasRetryable = true
      left.push({ kind: "server", server: s.id, why: sanitize(r.err || "could not clean worktrees") })
      continue
    }

    for (const line of r.out.split("\n")) {
      const rem = parseLine(line, "@removed ")
      if (rem) {
        console.log(`Quest ${start.n} cleanup (${s.id}): removed ${rem.path} (${rem.head})`)
        continue
      }
      const kept = parseLine(line, "@kept ")
      if (kept) {
        console.log(`Quest ${start.n} cleanup (${s.id}): kept ${kept.path}: ${kept.head}`)
        left.push({ kind: "worktree", server: s.id, path: safePath(kept.path), why: sanitize(kept.head), final: true })
        continue
      }
      const retry = parseLine(line, "@retry ")
      if (retry) {
        console.log(`Quest ${start.n} cleanup (${s.id}): kept ${retry.path}: ${retry.head}`)
        hasRetryable = true
        left.push({ kind: "worktree", server: s.id, path: safePath(retry.path), why: sanitize(retry.head), final: false })
      }
    }
  }

  const latest = stillOver(start.id, start.state, start.ended)
  if (!latest) return
  const keptLeft = left.slice(0, 100)
  const now = Date.now()

  if (opts.once) {
    if (!latest.cleaned || latest.cleanup) return
    const waitMs = hasRetryable ? cleanupTiming.waits[0] : undefined
    if (waitMs !== undefined) {
      save("quest", { ...latest, closed: true, cleaned: false, cleanup: { tries: 1, at: now, next: now + waitMs, left: keptLeft } })
    } else {
      save("quest", { ...latest, cleanup: { tries: 1, at: now, left: keptLeft } })
    }
    return
  }

  if (latest.cleaned) return
  const tries = (latest.cleanup?.tries ?? 0) + 1
  const waitMs = hasRetryable ? cleanupTiming.waits[tries - 1] : undefined
  if (waitMs === undefined && opts.after) {
    if (!stillOver(start.id, start.state, start.ended)) return
    await opts.after()
  }
  const done = stillOver(start.id, start.state, start.ended)
  if (!done || done.cleaned) return
  const cleanup: Cleanup = waitMs !== undefined
    ? { tries, at: now, next: now + waitMs, left: keptLeft }
    : { tries, at: now, left: keptLeft }
  save("quest", { ...done, cleaned: waitMs === undefined, cleanup })
}

/** One-time cleanup pass for an older quest that was already cleaned before cleanup records existed. */
export async function sweepOld(q: Quest): Promise<void> {
  await cleanQuest(q, { once: true })
}

export type WorktreeResult = {
  ok: boolean
  err?: string
  removed: { branch: string; path: string }[]
  kept: { path: string; why: string; final: boolean }[]
}

/** Runs WORKTREE_SCRIPT for one ended quest ("quest") or for care/old-God branches ("other") on one server. */
export async function runWorktreeCleanup(
  s: Server,
  projectId: string,
  opts:
    | { mode: "quest"; questN: number; unsettled?: string[] }
    | { mode: "other"; keep: string[] },
): Promise<WorktreeResult> {
  const env: Record<string, string> = opts.mode === "quest"
    ? { ID: projectId, MODE: "quest", QN: String(opts.questN), UNSETTLED: (opts.unsettled ?? []).join("\n") }
    : { ID: projectId, MODE: "other", KEEP: opts.keep.join("\n") }
  const r = await run(s, WORKTREE_SCRIPT, env, "", 180_000).catch((e): Ran => ({ ok: false, out: "", err: String(e) }))
  if (!r.ok || !/^@done$/m.test(r.out)) {
    return { ok: false, err: sanitize(r.err || "could not clean worktrees"), removed: [], kept: [] }
  }
  const removed: { branch: string; path: string }[] = []
  const kept: { path: string; why: string; final: boolean }[] = []
  for (const line of r.out.split("\n")) {
    const rem = parseLine(line, "@removed ")
    if (rem) { removed.push({ branch: rem.head, path: safePath(rem.path) }); continue }
    const k = parseLine(line, "@kept ")
    if (k) { kept.push({ path: safePath(k.path), why: sanitize(k.head), final: true }); continue }
    const rt = parseLine(line, "@retry ")
    if (rt) kept.push({ path: safePath(rt.path), why: sanitize(rt.head), final: false })
  }
  return { ok: true, removed, kept }
}
