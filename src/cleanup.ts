/** Late thread settling and safe worktree removal after a quest ends (and once for older quests). */
import { checkout, writeCleanup } from "./repair-admission.ts"
import { cleanRepair, type Repair, type RepairOutcome } from "./repair-cleanup.ts"
import { questSnapshot } from "./quest-thread-snapshot.ts"
import { fastListAllRepos, readQuestInventory } from "./quest-thread-inventory.ts"
import { isMultiRepo, repoTarget } from "./repos.ts"
import { inspectHost, settleMember, sweepFolders } from "./cleanup-capacity.ts"
import { settleQuestThread, withQuestThread } from "./thread-pending.ts"
import { sending } from "./thread-sending.ts"
import { hasLiveDescendant, liveSnapshot, poolLimit } from "./threads.ts"
import { retainedWork } from "./worker-backup.ts"
import { holdsBranch } from "./delivery-retention.ts"
import type { Kept } from "./engine/kept.ts"
import { threadGitSafety } from "./thread-safety.ts"
import { hide } from "./secret.ts"
import { run, type Ran } from "./servers.ts"
import { all, automationPaused, confirmWrite, get, manualOnly, save } from "./store.ts"
import * as t3 from "./t3.ts"
import type { Cleanup, LeftOver, Project, Quest, Server } from "./types.ts"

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
  return !q.closed || !q.cleanup?.next || q.cleanup.next <= now ||
    (!!q.cleanup.repairDue && q.cleanup.repairDue.at <= now && repairsEnabled())
}

function repairsEnabled() {
  return !automationPaused && !manualOnly && !!get("schedule", "threads")?.on
}

const sanitize = (text: string, max = 300) => hide(text.slice(0, max * 2)).replace(/\s+/g, " ").trim().slice(0, max)
const safePath = (text: string) => hide(text.slice(0, 1_000)).replace(/[\r\n\t]+/g, " ").trim().slice(0, 500)

function stillOver(q: Quest): Quest | undefined {
  const cur = get("quest", q.id)
  if (!cur || (cur.state !== "delivered" && cur.state !== "stopped")) return undefined
  if (cur.state !== q.state || cur.ended !== q.ended || cur.outcomeId !== q.outcomeId || cur.project !== q.project || cur.n !== q.n) return undefined
  if (cur.undo?.state === "taking" || cur.undo?.state === "bringing" || get("project", cur.project)?.archived) return undefined
  return cur
}

/**
 * Removes safe worktrees of the selected branches on one server, holding the same lock file as ready() in src/t3.ts.
 * Never uses --force, rm -rf, git worktree prune, or git branch -D.
 */
const WORKTREE_SCRIPT = `set -e
${threadGitSafety}
case "\${ID:-}" in ''|*[!A-Za-z0-9_.-]*|.|..) echo "Invalid project id" >&2; exit 2 ;; esac
MODE="\${MODE:-quest}"
EXACT_BRANCH="\${EXACT_BRANCH:-}"
case "$MODE" in
  quest)
    case "\${QN:-}" in ''|*[!0-9]*) echo "Invalid quest number" >&2; exit 2 ;; esac
    if [ -n "$EXACT_BRANCH" ]; then
      case "$QN:$EXACT_BRANCH" in
        "7:ichor/q7-3-check-1si6m"|"8:ichor/q8-1-check-3ejcj") ;;
        *) echo "Invalid exact check branch target" >&2; exit 2 ;;
      esac
    fi
    ;;
  all)
    [[ "$QNS" =~ ^[0-9]+(,[0-9]+)*$ ]] && [ -z "$EXACT_BRANCH" ] || exit 2
    batch_count=0
    ;;
  other)
    if [ -n "$EXACT_BRANCH" ]; then
      echo "Exact branch is only allowed in quest mode" >&2; exit 2
    fi
    ;;
  *) echo "Invalid cleanup mode" >&2; exit 2 ;;
esac
d="$HOME/ichor/projects/$ID"
for p in "$HOME" "$HOME/ichor" "$HOME/ichor/projects"; do
  if [ -e "$p" ] || [ -L "$p" ]; then
    if [ ! -d "$p" ] || [ ! -r "$p" ] || [ ! -x "$p" ]; then echo "Project folder parent is not accessible" >&2; exit 1; fi
  fi
done
if [ ! -e "$d" ] && [ ! -L "$d" ]; then
  if [ "$MODE" = all ]; then echo "@batch 0"; fi
  echo @done; exit 0
fi
workspace || { echo "Project repository is invalid or inaccessible" >&2; exit 1; }
exec 9>>"$d.lock"
flock -w 150 -E 42 9 || {
  if [ "$?" = 42 ]; then echo @checkout-busy; fi
  exit 1
}
wt_list=$(listing) || { echo "Incomplete worktree listing" >&2; exit 1; }
fetched=0
for _try in 1 2 3 4; do
  if git -C "$d" fetch -q --prune origin 9>&-; then fetched=1; break; fi
  sleep 0.3
done
[ "$fetched" = "1" ] || exit 1
real_d=$(realpath -e "$d" 2>/dev/null || true)
real_d_git=$(realpath -e "$d/.git" 2>/dev/null || true)
if [ -n "$EXACT_BRANCH" ] && { [ -z "$real_d" ] || [ -z "$real_d_git" ]; }; then echo "Could not resolve project repository path" >&2; exit 1; fi
t3_wt="\${T3CODE_HOME:-$HOME/.t3}/worktrees"
real_root=$(realpath -e "$t3_wt" 2>/dev/null || true)
if [ -n "$real_root" ]; then real_root="\${real_root%/}/"; fi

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
  if [ -n "\${REPAIR_BRANCH:-}" ]; then
    [ "$branch" = "refs/heads/$REPAIR_BRANCH" ] || return 0
    repair_found=1
    [ "$w" = "$REPAIR_PATH" ] || { echo "Repair checkout changed" >&2; exit 1; }
  fi
  if [ -n "\${SKIP_REPAIRS:-}" ] && grep -Fxq -- "\${branch#refs/heads/}" <<< "$SKIP_REPAIRS"; then return 0; fi
  # Rule 2: branch ichor/q<n>-... of exactly this quest (q1 never matches q10),
  # or one exact full branch ref when EXACT_BRANCH is set,
  # or in "other" mode, ichor/care-* and ichor/god-* not in KEEP and older than one hour.
  if [ "$MODE" = "quest" ]; then
    if [ -n "$EXACT_BRANCH" ]; then
      [ "$branch" = "refs/heads/$EXACT_BRANCH" ] || return 0
    else
      case "$branch" in
        "refs/heads/ichor/q\${QN}-"*) ;;
        *) return 0 ;;
      esac
    fi
  else
    case "$branch" in
      "refs/heads/ichor/care-"*|"refs/heads/ichor/god-"*) ;;
      *) return 0 ;;
    esac
  fi
  if [ "$w" = "$d" ]; then
    printf '@kept %s\\t%s\\n' "is the main repository folder" "$w"
    return 0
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
      if [ "$batch_target" = other ]; then printf '@retry %s\\t%s\\n' "folder is too recent" "$w"; fi
      return 0
    fi
  fi
  real_w=$(realpath -e "$w" 2>/dev/null || true)
  if [ -n "$real_d" ] && [ "$real_w" = "$real_d" ]; then
    if [ -n "$EXACT_BRANCH$batch_target" ]; then
      printf '@kept %s\\t%s\\n' "is the main repository folder" "$w"
    fi
    return 0
  fi
  if [ -z "$real_root" ] || [ -z "$real_w" ] || [ "\${real_w%/}/" = "$real_root" ] || [ "\${real_w#"$real_root"}" = "$real_w" ]; then
    printf '@kept %s\\t%s\\n' "outside the worktree folder" "$w"
    return 0
  fi

  if [ -n "$EXACT_BRANCH" ]; then
    wt_ref=$(git -C "$w" symbolic-ref -q HEAD 2>/dev/null || true)
    if [ "$wt_ref" != "refs/heads/$EXACT_BRANCH" ]; then printf '@kept %s\\t%s\\n' "worktree branch identity is uncertain" "$w"; return 0; fi
    wt_top=$(git -C "$w" rev-parse --show-toplevel 2>/dev/null || true)
    real_wt_top=""; if [ -n "$wt_top" ]; then real_wt_top=$(realpath -e "$wt_top" 2>/dev/null || true); fi
    if [ -z "$real_wt_top" ] || [ "$real_wt_top" != "$real_w" ]; then printf '@kept %s\\t%s\\n' "worktree path identity is uncertain" "$w"; return 0; fi
    wt_common=$(git -C "$w" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)
    real_wt_common=""; if [ -n "$wt_common" ]; then real_wt_common=$(realpath -e "$wt_common" 2>/dev/null || true); fi
    if [ -z "$real_wt_common" ] || [ -z "$real_d_git" ] || [ "$real_wt_common" != "$real_d_git" ]; then printf '@kept %s\\t%s\\n' "worktree repository identity is uncertain" "$w"; return 0; fi
  fi

  # Rule 5b: thread must be settled (retryable when still unsettled).
  if [ -n "\${UNSETTLED:-}" ] && printf '%s\\n' "$UNSETTLED" | grep -Fxq -e "$short_b" -e "$branch"; then
    printf '@retry %s\\t%s\\n' "its thread is not settled" "$w"
    return 0
  fi

  # Rule 5a: must not be locked.
  if [ "$locked" = "1" ]; then
    printf '@kept %s\\t%s\\n' "worktree is locked" "$w"
    return 0
  fi

  head=$(git -C "$w" rev-parse --verify HEAD) || exit 1
  stamp=$(identity "$w" "$branch" "$head") || {
    printf '@kept %s\\t%s\\n' "worktree identity is uncertain or locked" "$w"
    return 0
  }
  if ! registered "$wt_list" "$w" "$branch" "$head"; then
    echo "Ambiguous or changed worktree" >&2; exit 1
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
      if [ -s "$w/$f" ] || [ ! -r "$w/$f" ] || [ -L "$w/$f" ]; then
        lost="$lost$f "
      fi
    done <<< "$env_files"
  fi
  if [ -n "$lost" ]; then
    printf '@kept %s\\t%s\\n' "has an ignored .env file" "$w"
    return 0
  fi
  # The two old checks may contain private databases or other files hidden by Git's ignore rules.
  if [ -n "$EXACT_BRANCH" ]; then
    other_ignored=$(git -C "$w" -c core.quotePath=false ls-files -o -i --exclude-standard -- . ':(exclude,glob)node_modules/**' ':(exclude,glob)**/node_modules/**' ':(exclude,glob).env*' ':(exclude,glob)**/.env*' 2>/dev/null) || { printf '@kept %s\\t%s\\n' "Git could not check ignored files" "$w"; return 0; }
    if [ -n "$other_ignored" ]; then
      printf '@kept %s\\t%s\\n' "has an ignored private file" "$w"
      return 0
    fi
  fi

  # Rule 4: commit must be contained in a branch of origin after fetch --prune.
  # Exception: untouched plan/judge/check worktrees whose HEAD log starts at HEAD
  # and holds only HEAD or commits on an origin branch.
  unchanged=0
  in_origin_raw=$(git -C "$d" for-each-ref --contains "$head" --format='%(refname)' 'refs/remotes/origin/' 2>/dev/null) || { printf '@kept %s\\t%s\\n' "Git could not check origin history" "$w"; return 0; }
  in_origin=$(printf '%s\\n' "$in_origin_raw" | grep -vx 'refs/remotes/origin/HEAD' || true)
  if [ -z "$in_origin" ]; then
    if is_readonly_branch "$short_b" && git -C "$w" reflog exists HEAD 2>/dev/null; then
      hlog_file=$(git -C "$w" rev-parse --path-format=absolute --git-path logs/HEAD 2>/dev/null || true)
      hlog_ok=0; hlog_lines=0
      if [ -n "$hlog_file" ]; then
        if [ ! -e "$hlog_file" ] && [ ! -L "$hlog_file" ]; then
          hlog_ok=1
        elif [ -f "$hlog_file" ] && [ ! -L "$hlog_file" ] && [ -r "$hlog_file" ] && [ -s "$hlog_file" ]; then
          hlog_ok=1; prev_new=""
          while IFS= read -r rline || [ -n "$rline" ]; do
            if ! printf '%s\\n' "$rline" | grep -qE '^[0-9a-f]{40,64} [0-9a-f]{40,64} '; then hlog_ok=0; break; fi
            old_oid="\${rline%% *}"; rest="\${rline#* }"; new_oid="\${rest%% *}"
            if [ "$hlog_lines" -eq 0 ]; then
              case "$old_oid" in *[!0]*) hlog_ok=0; break ;; esac
              if [ "$new_oid" != "$head" ]; then hlog_ok=0; break; fi
            elif [ "$old_oid" != "$prev_new" ]; then
              hlog_ok=0; break
            fi
            prev_new="$new_oid"; hlog_lines=$((hlog_lines + 1))
          done < "$hlog_file"
          if [ "$hlog_ok" = "1" ] && { [ "$hlog_lines" -eq 0 ] || [ "$prev_new" != "$head" ]; }; then hlog_ok=0; fi
        fi
      fi
      if [ "$hlog_ok" = "1" ]; then hlog=$(git -C "$w" log -g --format=%H HEAD 2>/dev/null) || hlog=""; else hlog=""; fi
      if [ -n "$hlog" ]; then
        oldest=""
        all_ok=1
        glog_lines=0
        while IFS= read -r c; do
          [ -n "$c" ] || continue
          glog_lines=$((glog_lines + 1))
          oldest="$c"
          if [ "$c" != "$head" ]; then
            c_in_raw=$(git -C "$d" for-each-ref --contains "$c" --format='%(refname)' 'refs/remotes/origin/' 2>/dev/null) || { all_ok=0; break; }
            c_in=$(printf '%s\\n' "$c_in_raw" | grep -vx 'refs/remotes/origin/HEAD' || true)
            if [ -z "$c_in" ]; then
              all_ok=0
              break
            fi
          fi
        done <<< "$hlog"
        if [ "$hlog_lines" -gt 0 ] && [ "$glog_lines" -ne "$hlog_lines" ]; then
          all_ok=0
        fi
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

  advertised=$(git -C "$d" ls-remote --heads origin 9>&-) || exit 1
  if [ "$unchanged" = 1 ]; then
    # The untouched read-only exception depends on the same intact HEAD history.
    again=$(git -C "$w" log -g --format=%H HEAD) || exit 1
    [ "$again" = "$hlog" ] || { echo "Worktree history changed" >&2; exit 1; }
    while IFS= read -r c; do
      [ "$c" = "$head" ] || on_origin "$c" || exit 1
    done <<< "$hlog"
  elif ! on_origin "$head"; then
    printf '@retry %s\\t%s\\n' "origin history changed" "$w"
    return 0
  fi
  current=$(listing) || exit 1
  if ! registered "$current" "$w" "$branch" "$head"; then
    printf '@retry %s\\t%s\\n' "worktree changed or is in use" "$w"
    return 0
  fi
  if ! clean_tree "$w"; then
    if [ -z "$EXACT_BRANCH" ] && [ -z "\${REPAIR_BRANCH:-}" ]; then
      st_now=$(git -C "$w" status --porcelain --untracked-files=all --ignore-submodules=none 2>/dev/null) || {
        printf '@retry %s\\t%s\\n' "worktree changed or is in use" "$w"
        return 0
      }
      if [ -z "$st_now" ]; then
        ign_now=$(git -C "$w" -c core.quotePath=false ls-files -o -i --exclude-standard -- . ':(exclude,glob)node_modules/**' ':(exclude,glob)**/node_modules/**' 2>/dev/null) || {
          printf '@retry %s\\t%s\\n' "worktree changed or is in use" "$w"
          return 0
        }
        if [ -n "$ign_now" ]; then
          env_now=$(git -C "$w" -c core.quotePath=false ls-files -o -i --exclude-standard -- ':(glob).env*' ':(glob)**/.env*' ':(exclude,glob)node_modules/**' ':(exclude,glob)**/node_modules/**' 2>/dev/null) || {
            printf '@retry %s\\t%s\\n' "worktree changed or is in use" "$w"
            return 0
          }
          env_lost=""
          if [ -n "$env_now" ]; then
            while IFS= read -r f; do
              [ -n "$f" ] || continue
              if [ -s "$w/$f" ] || [ ! -r "$w/$f" ] || [ -L "$w/$f" ]; then
                env_lost="$env_lost$f "
              fi
            done <<< "$env_now"
          fi
          if [ -z "$env_lost" ] && now=$(identity "$w" "$branch" "$head") && [ "$now" = "$stamp" ]; then
            printf '@kept %s\\t%s\\n' "has ignored files" "$w"
            return 0
          fi
        fi
      fi
    fi
    printf '@retry %s\\t%s\\n' "worktree changed or is in use" "$w"
    return 0
  fi
  if ! now=$(identity "$w" "$branch" "$head") || [ "$now" != "$stamp" ]; then
    printf '@retry %s\\t%s\\n' "worktree changed or is in use" "$w"
    return 0
  fi
  if out=$(git -C "$d" worktree remove -- "$w" 2>&1 9>&-); then
    printf '@removed %s\\t%s\\n' "$short_b" "$w"
  else
    why=$(printf '%s' "$out" | head -n 1 | tr '\\t\\r\\n' '   ' | cut -c1-160)
    printf '@kept %s\\t%s\\n' "could not remove: \${why:-git worktree remove failed}" "$w"
  fi
}

# Restrict each stanza before applying the same single-target safety checks.
dispatch_wt() {
  if [ "$MODE" != all ]; then check_wt "$@"; return; fi
  local MODE QN batch_target
  case "$2" in
    refs/heads/ichor/q*-*)
      QN="\${2#refs/heads/ichor/q}"; QN="\${QN%%-*}"
      [[ "$QN" =~ ^[0-9]+$ && ",$QNS," == *",$QN,"* ]] || return 0
      MODE=quest
      ;;
    refs/heads/ichor/care-*|refs/heads/ichor/god-*)
      MODE=other; QN=other
      ;;
    *) return 0 ;;
  esac
  batch_count=$((batch_count+1))
  batch_target="$QN"
  echo "@target $QN"
  check_wt "$@"
}

current=$(listing) || exit 1
[ "$current" = "$wt_list" ] || { echo "Worktrees changed during fetch" >&2; exit 1; }
if [ -n "$EXACT_BRANCH" ]; then
  target_ref="refs/heads/$EXACT_BRANCH"
  stanzas=0; match_count=0; match_w=""; match_b=""; match_l="0"
  cur_w=""; cur_b=""; cur_l="0"; cur_kind=""
  scan_wt() {
    [ -n "$cur_w" ] || return 0
    stanzas=$((stanzas + 1))
    if [ -z "$cur_kind" ]; then echo "Could not determine worktree branch identity: $cur_w" >&2; exit 1; fi
    if [ "$cur_b" = "$target_ref" ]; then match_count=$((match_count + 1)); match_w="$cur_w"; match_b="$cur_b"; match_l="$cur_l"; fi
  }
  while IFS= read -r line; do
    if [ -z "$line" ]; then
      scan_wt; cur_w=""; cur_b=""; cur_l="0"; cur_kind=""
    else
      case "$line" in
        "worktree "*) if [ -n "$cur_w" ]; then echo "Malformed worktree listing" >&2; exit 1; fi; cur_w="\${line#worktree }" ;;
        "branch "*) if [ -n "$cur_kind" ]; then echo "Ambiguous worktree stanza for $cur_w" >&2; exit 1; fi; cur_b="\${line#branch }"; cur_kind="branch" ;;
        "detached") if [ -n "$cur_kind" ]; then echo "Ambiguous worktree stanza for $cur_w" >&2; exit 1; fi; cur_b=""; cur_kind="detached" ;;
        "bare") if [ -n "$cur_kind" ]; then echo "Ambiguous worktree stanza for $cur_w" >&2; exit 1; fi; cur_b=""; cur_kind="bare" ;;
        "locked"|"locked "*) cur_l="1" ;;
      esac
    fi
  done <<< "$wt_list"
  scan_wt
  if [ "$stanzas" -eq 0 ]; then echo "Incomplete worktree listing" >&2; exit 1; fi
  if [ "$match_count" -gt 1 ]; then echo "Ambiguous match: multiple worktrees for $EXACT_BRANCH" >&2; exit 1; fi
  if [ "$match_count" -eq 1 ]; then check_wt "$match_w" "$match_b" "$match_l"; fi
else
  cur_w=""; cur_b=""; cur_l="0"
  while IFS= read -r line; do
    if [ -z "$line" ]; then
      dispatch_wt "$cur_w" "$cur_b" "$cur_l"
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
  dispatch_wt "$cur_w" "$cur_b" "$cur_l"
fi
if [ -n "\${REPAIR_BRANCH:-}" ] && [ -z "\${repair_found:-}" ]; then
  [ ! -e "$REPAIR_PATH" ] && [ ! -L "$REPAIR_PATH" ] && [ -x "\${REPAIR_PATH%/*}" ] || exit 1
  echo @absent
fi
flock -u 9
if [ "$MODE" = all ]; then echo "@batch $batch_count"; fi
echo @done
`

function parseLine(line: string, prefix: string): { head: string; path: string } | undefined {
  if (!line.startsWith(prefix)) return undefined
  const rest = line.slice(prefix.length)
  const tab = rest.indexOf("\t")
  if (tab < 0) return undefined
  return { head: rest.slice(0, tab), path: rest.slice(tab + 1) }
}

/** A deleted quest has no public record on which to save cleanup progress. */
export async function sweepQuestServers(p: Project, n: number, valid: () => boolean, recovery?: Map<string, Repair>,
  reserve?: (id: string) => Promise<boolean>) {
  const hosts = new Map<string, Server[]>()
  const servers = recovery
    ? [...new Set([...recovery.values()].map(r => r.server))].flatMap(id => get("server", id) ?? [])
    : all("server")
  for (const s of servers.filter(s => s.on && !s.rented).sort((a, b) => a.id.localeCompare(b.id))) {
    const key = s.ssh ?? "@local"
    const aliases = hosts.get(key) ?? []
    aliases.push(s)
    hosts.set(key, aliases)
  }
  const recorded = recovery?.values().next().value
  const quest = recorded ? get("quest", recorded.quest) : all("quest").find(q => q.project === p.id && q.n === n)
  if (recovery && (!quest || quest.project !== p.id || quest.n !== n)) return
  const snapshot = questSnapshot(quest?.id ?? "")
  const repairs = recovery ?? new Map<string, Repair>()
  if (!recovery && quest?.state === "delivered") for (const [id, proof] of snapshot().repairReuses) {
    if (proof.quest === quest.id && proof.project === p.id && proof.thread === id)
      repairs.set(id, proof)
  }
  const outcomes = new Map<string, RepairOutcome>()
  for (const id of repairs.keys()) outcomes.set(id, { kind: "deferred" })
  const cleared = new Map<string, string>()
  const retainedIds = new Set<string>()
  const held = () => quest && retainedWork(get("quest", quest.id) ?? quest)
  const prefix = `[Q${n}]`
  const results = await Promise.all([...hosts].map(async ([host, aliases]) => {
    const left: LeftOver[] = []
    let transientUnsettled = false
    const members = [...repairs.values()].filter(r => aliases.some(a => a.id === r.server))
    if (recovery && !members.length) return { left, transientUnsettled }
    const online = (s: Server) => {
      const cur = get("server", s.id)
      return cur?.on && !cur.rented && !cur.agent?.revoked && cur.agent?.joined === s.agent?.joined &&
        (cur.ssh ?? "@local") === host && cur.load?.online !== false
    }
    const memberServers = new Set(members.map(r => r.server))
    aliases.sort((a, b) => Number(memberServers.has(b.id)) - Number(memberServers.has(a.id)))
    const listed = await inspectHost(async () => {
      for (const s of aliases) {
        if (!valid()) return
        if (!online(s)) continue
        const list = await (members.length && !isMultiRepo(p) ? readQuestInventory(s, p, "initial") : fastListAllRepos(s, p)).catch(() => undefined)
        if (list && online(s)) return { s, list }
      }
    })
    if (!valid()) return { left, transientUnsettled }
    if (!listed) {
      const s = aliases[0]!
      left.push({ kind: "server", server: s.id, why: sanitize(s.load?.error || (online(s) ? "server did not list its threads" : "server does not answer")) })
      return { left, transientUnsettled }
    }
    const { s, list } = listed
    const current = () => valid() && online(s)
    if (!recovery && list.some(t => !t || typeof t.title !== "string" || !t.threadId)) {
      left.push({ kind: "server", server: s.id, why: "incomplete thread list" })
      return { left, transientUnsettled }
    }
    // Serialize sibling Git probes on this host. A failed identity check must
    // never fall through to the title-based pass or to general folder removal.
    if (quest) for (const proof of members) {
      const id = proof.thread
      const worker = aliases.find(a => a.id === proof.server)
      const readyWorker = () => !!worker && repairsEnabled() && valid() && !!online(worker)
      const inventory = worker && readyWorker() && (!proof.repo && worker === s ? list : await readQuestInventory(worker, p, "initial", proof.repo))
      let entered = false
      const gitId = proof.repo ? repoTarget(p, proof.repo).id : p.id
      const outcome = worker && inventory && await withQuestThread(worker.id, id, async () => {
        if (!readyWorker() || (reserve && !(await reserve(id)))) return
        entered = true
        if (inventory.some(t => !t || typeof t.title !== "string" || !t.threadId)) return { kind: "held" } as const
        return cleanRepair(worker, p, quest, proof, inventory, snapshot, readyWorker, (path, ready) =>
          checkout(worker, gitId, () => sweepFolders(async () => {
            if (!ready()) return false
            const result = await cleanFolders(worker, gitId, { mode: "quest", questN: n, repair: { branch: proof.branch, path } },
              () => { if (!ready()) throw Error("Repair evidence changed") })
            if (result.deferred) return
            return result.ok && !result.kept.length && ready()
          })))
      }).catch(() => entered ? { kind: "held" } as const : undefined)
      if (outcome) outcomes.set(id, outcome)
      if (outcome && outcome.kind === "cleared") cleared.set(id, outcome.path)
      else {
        const prior = quest.cleanup?.left.find(x => x.kind === "thread" && x.thread === id && x.server === proof.server)
        const checked = outcome && outcome.kind === "held"
        left.push({ kind: "thread", server: proof.server, thread: id,
          why: checked ? "thread is active or protected" : "repair checkout unavailable",
          ...(prior?.kind === "thread" && { repairTries: prior.repairTries,
            repairChecked: prior.repairTries === 3 && checked ? true : prior.repairChecked }) })
      }
    }
    if (recovery) return { left, transientUnsettled }
    const candidates = list.filter(t => t.title.startsWith(prefix) && !t.settled && !repairs.has(t.threadId))
    const failures = await poolLimit(candidates, 6, t => settleMember(async () => {
      if (!current()) return
      const id = t.threadId
      const retained = held()
      if (retained?.threads.has(id)) return
      if (retained?.titles.has(t.title) || holdsBranch(retained?.branches, "branch" in t && t.branch)) {
        retainedIds.add(id)
        return
      }
      let worktreePath = "worktreePath" in t && typeof t.worktreePath === "string" ? t.worktreePath : undefined
      if (!repairsEnabled()) {
        const branch = ("branch" in t && typeof t.branch === "string" ? t.branch : undefined) ??
          await t3.threadBranch(s, id).catch(() => undefined)
        // Turning off thread settlement must not release parked refs discovered
        // only by the branch lookup. The final Git cleanup runs independently.
        const reserved = held()?.branches
        if (holdsBranch(reserved, branch) || (reserved?.size && branch === undefined)) retainedIds.add(id)
        const item: LeftOver = { kind: "thread", server: s.id, thread: id, title: sanitize(t.title, 120),
          ...(t.link ? { link: t.link } : {}), why: "thread cleanup is paused or disabled" }
        return { item, branch, worktreePath }
      }
      const res = await withQuestThread(s.id, id, async (): Promise<t3.Settled> => {
        if (!current()) return { ok: false }
        if (!repairsEnabled()) return { ok: false, why: "thread cleanup is paused or disabled" }
        // A concurrent open-quest pass or Take back may have won the guard.
        const initial = liveSnapshot()
        if (initial.repairReuses.has(id)) return { ok: false, why: "repair evidence changed" }
        const before = initial.claims.get(id)
        const info = await t3.threadInfo(s, id, true)
        if (!info.ok) return info.gone ? { ok: true } : { ok: false, why: info.unavailable ? "Thread details unavailable" : info.why }
        const shown = info.thread
        // Some inventories omit the branch. Even a thread without a stored
        // claim can point at the retained worktree on the final read.
        if (holdsBranch(held()?.branches, shown.branch)) {
          retainedIds.add(id)
          return { ok: true }
        }
        if (shown.worktreePath) worktreePath = shown.worktreePath
        const change = shown.threadId !== id ? "threadId"
          : (t.parentThreadId || shown.parentThreadId) ? "parent"
          : shown.title !== t.title ? "title"
          : shown.projectId !== t.projectId ? "project"
          : (before?.branch && shown.branch !== before.branch) ? "branch"
          : (!before?.branch && !shown.branch?.startsWith(`ichor/q${n}-`)) ? "branch-prefix"
          : ("branch" in t && t.branch !== shown.branch) ? "branch"
          : ("worktreePath" in t && t.worktreePath !== shown.worktreePath) ? "worktreePath"
          : ("runCount" in t && t.runCount !== shown.runCount) ? "runCount"
          : ("latestRunId" in t && t.latestRunId !== shown.latestRunId) ? "latestRunId"
          : (t.createdAt && shown.createdAt && shown.createdAt !== t.createdAt) ? "createdAt"
          : shown.activeRunId != null ? "active-run"
          : shown.pinned ? "pinned"
          : shown.snoozed ? "snoozed"
          : busyThread(shown) ? "busy"
          : undefined
        if (change) return { ok: false, why: `thread identity or activity changed (${change})` }
        if (shown.settled) return { ok: true }
        const pendingItem = { server: s.id, thread: id, title: sanitize(t.title, 120) }
        const guardReason = (ownIntent?: object) => {
          if (!current()) return "server-offline"
          if (!repairsEnabled()) return "disabled"
          const snap = liveSnapshot()
          const claim = snap.claims.get(id)
          const hold = held()
          return snap.repairReuses.has(id) ? "repair-reuse"
            : JSON.stringify(before) !== JSON.stringify(claim) ? "claim-changed"
            : (busyThread(t) || shown.status !== t.status || shown.updatedAt !== t.updatedAt) ? "busy"
            : hasLiveDescendant(id, list, snap, Date.now(), { questId: quest?.id ?? "" }) ? "live-descendant"
            : list.some(other => other !== t && other.threadId === id) ? "duplicate-thread"
            : (hold?.threads.has(id) || hold?.titles.has(t.title) || holdsBranch(hold?.branches, shown.branch)) ? "retained"
            : snap.pendingTitles.get(p.id)?.has(t.title) ? "pending-title"
            : snap.blocked.has(id) ? "blocked"
            : snap.activeRunIds.has(id) ? "active-run"
            : get("schedule", "threads")?.keep?.includes(id) ? "keep-list"
            : all("routine").some(r => r.lifecyclePending?.some(item => item.thread === id && item !== ownIntent)) ? "lifecycle-pending"
            : holdsBranch(snap.activeBranchesByProject.get(p.id), shown.branch) ? "active-branch"
            : snap.unknownActiveBranchProjects.has(p.id) ? "unknown-active-branch"
            : (claim && (!quest || claim.project !== p.id || claim.quest !== quest.id ||
                (claim.server && !aliases.some(a => a.id === claim.server)))) ? "claim-mismatch"
            : undefined
        }
        const guard = guardReason()
        if (guard) return { ok: false, why: guard === "disabled" ? "thread cleanup is paused or disabled" : `thread is active or protected (${guard})` }
        const settledRes = await settleQuestThread(pendingItem, () => guardReason(pendingItem) === undefined)
        if (settledRes.ok) return { ok: true }
        return { ok: false, why: settledRes.why ?? (settledRes.unsure ? "Settlement outcome unavailable" : "could not be settled") }
      }).catch(e => ({ ok: false, why: String(e) }))
      if (!current() || res.ok) return
      const branch = await t3.threadBranch(s, id).catch(() => undefined)
      const reserved = held()?.branches
      if (holdsBranch(reserved, branch) || (reserved?.size && branch === undefined)) retainedIds.add(id)
      const item: LeftOver = { kind: "thread", server: s.id, thread: id, title: sanitize(t.title, 120),
        ...(t.link ? { link: t.link } : {}), why: sanitize(res.why || "could not be settled") }
      return { item, branch, worktreePath }
    }))
    if (!valid()) return { left, transientUnsettled }
    const unsettled: string[] = []
    const unsettledByPath = new Map<string, string>()
    let unknown = false
    for (const failure of failures) if (failure) {
      left.push(failure.item)
      if (failure.item.kind === "thread") {
        console.log(`Quest ${n} cleanup (${s.id}): kept thread ${failure.item.thread}: ${failure.item.why}`)
        if (failure.worktreePath) {
          unsettledByPath.set(failure.worktreePath.replace(/\/+$/, ""), `thread=${failure.item.thread}: ${failure.item.why}`)
        }
      }
      if (failure.branch === undefined) unknown = true
      else if (failure.branch) unsettled.push(failure.branch)
    }
    if (unknown) return { left, transientUnsettled }
    let hadTransientHold = false
    let hadRetainedHold = false
    const result = await checkout(s, p.id, () => sweepFolders(async () => {
      if (!current()) return
      const snap = liveSnapshot()
      if (snap.unknownActiveBranchProjects.has(p.id)) return
      const retainedBranches = [...held()?.branches ?? []]
      hadRetainedHold = retainedBranches.length > 0
      hadTransientHold = [...sending.keys()].some(tid => snap.claims.get(tid)?.project === p.id) ||
        all("routine").some(r => r.lifecyclePending?.some(item => snap.claims.get(item.thread)?.project === p.id))
      return cleanFolders(s, p.id, { mode: "quest", questN: n,
        skipRepairs: [...retainedBranches, ...[...repairs.values(), ...snap.repairReuses.values()].filter(r => r.project === p.id && r.quest === quest?.id).map(r => r.branch)],
        unsettled: [...retainedBranches, ...snap.activeBranchesByProject.get(p.id) ?? [], ...unsettled] })
    }))
    if (!valid()) return { left, transientUnsettled }
    if (!result?.ok) left.push({ kind: "server", server: s.id, why: result?.err || "server changed during cleanup" })
    else {
      for (const rem of result.removed) console.log(`Quest ${n} cleanup (${s.id}): removed ${rem.path} (${rem.branch})`)
      for (const kept of result.kept) {
        const detail = kept.why === "its thread is not settled" ? unsettledByPath.get(kept.path.replace(/\/+$/, "")) : undefined
        console.log(`Quest ${n} cleanup (${s.id}): kept ${kept.path}: ${detail ? `${kept.why} [${detail}]` : kept.why}`)
        left.push({ kind: "worktree", server: s.id, ...kept })
        if (!kept.final && kept.why === "its thread is not settled" && !detail && !unsettled.length && !hadRetainedHold && hadTransientHold) {
          transientUnsettled = true
        }
      }
    }
    return { left, transientUnsettled }
  }))
  if (!valid()) return
  // A newly observed alias can also have its own parked ref in the quest history.
  const latest = quest && get("quest", quest.id) as Kept | undefined
  const prior = latest?.retainedCheckouts
  if (latest && prior && retainedIds.size) {
    const threads = [...new Set([...prior.threads, ...retainedIds])]
    if (threads.length !== prior.threads.length) save("quest", { ...latest, retainedCheckouts: { ...prior, threads } } as Kept)
  }
  const left = results.flatMap(r => r.left)
  const transientWorktree = results.some(r => r.transientUnsettled)
  const retained: string[] = []
  for (const proof of repairs.values()) if (!cleared.has(proof.thread)) {
    retained.push(proof.branch)
    if (left.some(x => x.kind === "thread" && x.thread === proof.thread)) continue
    // A missing inventory must not erase the only index entry for a worker return.
    const old = quest?.cleanup?.left.find(x => x.kind === "thread" && x.thread === proof.thread && x.server === proof.server)
    left.push(old ?? { kind: "thread", thread: proof.thread, server: proof.server, why: "repair checkout unavailable" })
  }
  return { outcomes, cleared, retained, left, transientWorktree, hasRetryable: left.some(x => x.kind !== "worktree" || !x.final) }
}

/** Settle non-repair leftover threads recorded on an already-cleaned terminal quest (thread UI only, never removes folders). */
export function recoverTerminalThreads(q: Quest, ids: Set<string>) {
  return writeCleanup(q.id, async () => {
    const start = stillOver(q)
    const p = start && get("project", start.project)
    const cleanup = start?.cleanup
    if (!start || !p || !cleanup || !start.cleaned || !repairsEnabled() || start.cleanup !== q.cleanup) return
    const snap0 = liveSnapshot()
    const keep = new Set(get("schedule", "threads")?.keep ?? [])
    const held0 = retainedWork(start)
    const items = cleanup.left.filter((item): item is Extract<LeftOver, { kind: "thread" }> =>
      item.kind === "thread" && ids.has(item.thread) && (item.repairTries ?? 0) < 3 &&
      !snap0.repairReuses.has(item.thread) && !snap0.blocked.has(item.thread) &&
      !snap0.activeRunIds.has(item.thread) && !keep.has(item.thread) && !held0.threads.has(item.thread))
    if (!items.length) return
    const valid = () => {
      const project = get("project", p.id), now = stillOver(start)
      return now?.cleanup === cleanup && now.cleaned === true && project?.url === p.url &&
        project.branch === p.branch && repairsEnabled()
    }
    const byServer = new Map<string, typeof items>()
    for (const item of items) {
      const s = get("server", item.server)
      if (!s?.on || s.rented || s.agent?.revoked || s.load?.online === false) continue
      const list = byServer.get(s.id) ?? []
      list.push(item)
      byServer.set(s.id, list)
    }
    const prefix = `[Q${start.n}]`
    const settled = new Set<string>(), held = new Map<string, string>(), deferred = new Set<string>()
    await Promise.all([...byServer].map(async ([serverId, members]) => {
      const s = get("server", serverId)
      if (!s || !valid()) return
      const current = () => {
        const worker = get("server", serverId)
        return valid() && worker?.on && !worker.rented && !worker.agent?.revoked &&
          worker.load?.online !== false && worker.ssh === s.ssh && worker.agent?.joined === s.agent?.joined
      }
      const rows = await fastListAllRepos(s, p, undefined, true).catch(() => undefined)
      if (!rows || !current() || rows.some(t => !t?.threadId?.trim() || typeof t.title !== "string") ||
          new Set(rows.map(t => t.threadId)).size !== rows.length) {
        for (const item of members) deferred.add(`${serverId}\0${item.thread}`)
        return
      }
      await poolLimit(members, 4, async item => {
        const key = `${serverId}\0${item.thread}`
        const row = rows.find(t => t.threadId === item.thread)
        if (row && row.settled && !row.parentThreadId && !row.readOnly && row.movedTo == null &&
            row.title.startsWith(prefix) && current()) {
          settled.add(key)
          return
        }
        const outcome = await withQuestThread(serverId, item.thread, async (): Promise<{ kind: "settled" | "deferred" } | { kind: "held"; why: string }> => {
          if (!current()) return { kind: "deferred" }
          const beforeSnap = liveSnapshot()
          const beforeClaim = beforeSnap.claims.get(item.thread)
          const info = await t3.threadInfo(s, item.thread, true).catch(() => undefined)
          if (!info || !current()) return { kind: "deferred" }
          if (!info.ok) return info.gone ? { kind: "settled" } : info.unavailable ? { kind: "deferred" } : { kind: "held", why: sanitize(info.why || "thread details rejected") }
          const shown = info.thread
          if (shown.threadId !== item.thread) return { kind: "held", why: "thread identity or activity changed (threadId)" }
          if (shown.settled) return { kind: "settled" }
          if (!row) return { kind: "held", why: "thread missing from project inventory" }
          if (row.parentThreadId || shown.parentThreadId || !row.title.startsWith(prefix)) return { kind: "held", why: "thread identity or activity changed (title)" }
          const change = (row.projectId && shown.projectId !== row.projectId) ? "project"
            : (shown.title !== row.title) ? "title"
            : (beforeClaim?.branch ? shown.branch !== beforeClaim.branch : !shown.branch?.startsWith(`ichor/q${start.n}-`)) ? "branch"
            : ("branch" in row && row.branch && row.branch !== shown.branch) ? "branch"
            : (shown.status !== row.status) ? "status"
            : (shown.updatedAt !== row.updatedAt) ? "updatedAt"
            : (shown.createdAt && row.createdAt && shown.createdAt !== row.createdAt) ? "createdAt"
            : ("latestRunId" in row && row.latestRunId !== shown.latestRunId) ? "latestRunId"
            : ("runCount" in row && row.runCount !== shown.runCount) ? "runCount"
            : ("worktreePath" in row && row.worktreePath !== shown.worktreePath) ? "worktreePath"
            : shown.activeRunId != null ? "active-run"
            : shown.pinned ? "pinned"
            : shown.snoozed ? "snoozed"
            : (busyThread(shown) || busyThread(row)) ? "busy"
            : undefined
          if (change) return { kind: "held", why: `thread identity or activity changed (${change})` }
          const pendingItem = { server: serverId, thread: item.thread, title: sanitize(row.title, 120) }
          const guardReason = (ownIntent?: object) => {
            if (!current()) return "invalid"
            const snap = liveSnapshot(), hold = retainedWork(stillOver(start) ?? start)
            const claim = snap.claims.get(item.thread)
            return JSON.stringify(beforeClaim) !== JSON.stringify(claim) ? "claim-changed"
              : snap.blocked.has(item.thread) ? "blocked"
              : snap.activeRunIds.has(item.thread) ? "active-run"
              : snap.repairReuses.has(item.thread) ? "repair-reuse"
              : (hold.threads.has(item.thread) || hold.titles.has(row.title) || holdsBranch(hold.branches, shown.branch) ||
                  holdsBranch(hold.branches, "branch" in row && row.branch)) ? "retained"
              : snap.pendingTitles.get(p.id)?.has(row.title) ? "pending-title"
              : get("schedule", "threads")?.keep?.includes(item.thread) ? "keep-list"
              : holdsBranch(snap.activeBranchesByProject.get(p.id), shown.branch) ? "active-branch"
              : snap.unknownActiveBranchProjects.has(p.id) ? "unknown-active-branch"
              : all("routine").some(r => r.pendingThread?.thread === item.thread ||
                  r.lifecyclePending?.some(x => x.thread === item.thread && x !== ownIntent)) ? "lifecycle-pending"
              : hasLiveDescendant(item.thread, rows, snap, Date.now(), { questId: start.id }) ? "live-descendant"
              : (claim && (claim.project !== p.id || claim.quest !== start.id ||
                  (claim.server && claim.server !== serverId) ||
                  (claim.branch && claim.branch !== shown.branch))) ? "claim-mismatch"
              : undefined
          }
          const guard = guardReason()
          if (guard === "invalid" || guard === "lifecycle-pending") return { kind: "deferred" }
          if (guard) return { kind: "held", why: `thread is active or protected (${guard})` }
          const res = await settleQuestThread(pendingItem, () => guardReason(pendingItem) === undefined)
          if (res.ok) return { kind: "settled" }
          if (res.unsure || !current()) return { kind: "deferred" }
          return { kind: "held", why: sanitize(res.why || "could not be settled") }
        }).catch(() => ({ kind: "deferred" as const }))
        if (outcome.kind === "settled") settled.add(key)
        else if (outcome.kind === "held") held.set(key, outcome.why)
        else deferred.add(key)
      })
    }))
    const now = stillOver(start)
    if (!now || !valid() || (!settled.size && !held.size)) return deferred.size ? "deferred" : undefined
    const left: LeftOver[] = cleanup.left.flatMap((item): LeftOver[] => {
      if (item.kind !== "thread") return [item]
      const key = `${item.server}\0${item.thread}`
      if (settled.has(key)) return []
      const why = held.get(key)
      if (why !== undefined) return [{ ...item, why, repairTries: (item.repairTries ?? 0) + 1 }]
      return [item]
    })
    save("quest", { ...now, cleanup: { ...cleanup, left } })
    await confirmWrite("quest", start.id)
    if (deferred.size) return "deferred"
    if (left.some(item => item.kind === "thread" && held.has(`${item.server}\0${item.thread}`) && (item.repairTries ?? 0) < 3)) return "held"
  })
}

/** Resume only the recorded members. Keep delivery, branch retirement and the
 * ordinary finish deadline independent of this bounded repair pass. */
export function recoverRepairs(q: Quest, ids: Set<string>) {
  return writeCleanup(q.id, async () => {
    const now = stillOver(q)
    if (now && now.cleanup === q.cleanup && (now.cleaned || !due(now))) return inspectRecorded(now, ids, false)
  })
}

// An early ordinary pass is restricted to old, exhausted records with a
// pending ordinary deadline. It never increments or resets repairTries.
async function inspectRecorded(q: Quest, ids: Set<string>, ordinary: boolean) {
  const p = get("project", q.project), cleanup = q.cleanup
  if (!p || !cleanup || (q.state !== "delivered" && !(q.state === "stopped" && q.cleaned && !ordinary)) || !repairsEnabled()) return
  const snap = liveSnapshot(undefined, { questId: q.id })
  const targets = new Map<string, Repair>()
  for (const item of cleanup.left) {
    if (item.kind !== "thread" || !ids.has(item.thread)) continue
    if (ordinary ? (item.repairTries !== 3 || item.repairChecked) : (item.repairTries ?? 0) >= 3) continue
    const proof = snap.repairReuses.get(item.thread)
    if (!proof || proof.server !== item.server || proof.quest !== q.id || proof.project !== p.id ||
        snap.blocked.has(item.thread) || snap.activeRunIds.has(item.thread) ||
        get("schedule", "threads")?.keep?.includes(item.thread)) continue
    targets.set(item.thread, proof)
  }
  let reserved = cleanup
  const valid = () => {
    const project = get("project", p.id), now = stillOver(q)
    return now?.cleanup === reserved && now.cleaned === q.cleaned && project?.url === p.url &&
      project.branch === p.branch && repairsEnabled()
  }
  const charged = new Set<string>()
  async function reserve(id: string) {
    const now = stillOver(q)
    if (!now || !valid() || charged.has(id)) return false
    charged.add(id)
    reserved = { ...reserved, left: reserved.left.map(item =>
      item.kind === "thread" && item.thread === id && item.server === targets.get(id)?.server
        ? { ...item, repairChecked: true, repairTries: ordinary ? 3 : (item.repairTries ?? 0) + 1 } : item) }
    save("quest", { ...now, cleanup: reserved })
    await confirmWrite("quest", q.id)
    return valid()
  }
  if (!valid() || (!ordinary && !targets.size)) return
  const result = targets.size ? await sweepQuestServers(p, q.n, valid, targets, reserve) : undefined
  const now = stillOver(q)
  if (!now || !valid() || (targets.size && !result)) return
  const deferred = [...targets.keys()].filter(id => result?.outcomes.get(id)?.kind === "deferred")
  const left = reserved.left.filter(item => {
    if (item.kind === "thread") return !result?.cleared.has(item.thread) || item.server !== targets.get(item.thread)?.server
    if (item.kind !== "worktree") return true
    for (const [id, path] of result?.cleared ?? [])
      if (item.path === path && item.server === targets.get(id)?.server) return false
    return true
  }).map(item => {
    if (item.kind !== "thread") return item
    if (ordinary && ids.has(item.thread) && !targets.has(item.thread) && item.repairTries === 3)
      return { ...item, repairChecked: true }
    if (!charged.has(item.thread) || !deferred.includes(item.thread)) return item
    return cleanup.left.find(old => old.kind === "thread" && old.thread === item.thread && old.server === item.server) ?? item
  })
  const next = { ...reserved, left }
  if (ordinary) {
    delete next.repairDue
    const delays = cleanup.repairDue?.delays ?? 0
    if (deferred.length) next.repairDue = { threads: deferred, delays: delays + 1,
      at: Date.now() + Math.min(60_000, 2_000 * 2 ** delays) }
  }
  if (ordinary || deferred.some(id => charged.has(id)) || result?.cleared.size) {
    save("quest", { ...now, cleanup: next })
    await confirmWrite("quest", q.id)
  }
  if (deferred.length) return "deferred"
  if (left.some(item => item.kind === "thread" && targets.has(item.thread) && (item.repairTries ?? 0) < 3)) return "held"
}

function transientLeftOver(x: LeftOver, hasLiveDescendantLeft = false): boolean {
  if (x.kind === "server") {
    return x.why.includes("Worktrees changed during fetch") ||
      x.why === "server did not list its threads" ||
      x.why === "server changed during cleanup" ||
      x.why === "Checkout unavailable" ||
      x.why === "Checkout busy"
  }
  if (x.kind === "thread") {
    return x.why === "thread is active or protected (active-run)" ||
      x.why === "thread is active or protected (lifecycle-pending)" ||
      x.why === "thread is active or protected (claim-changed)" ||
      x.why === "thread identity or activity changed (active-run)" ||
      (!hasLiveDescendantLeft && x.why === "thread identity or activity changed (busy)") ||
      x.why === "Thread details unavailable" ||
      x.why === "repair checkout unavailable" ||
      x.why === "repair evidence changed" ||
      x.why === "Settlement outcome unavailable"
  }
  if (x.kind === "worktree" && !x.final) {
    return x.why === "origin history changed" ||
      x.why === "worktree changed or is in use"
  }
  return false
}

function busyThread(t: t3.Listed | Extract<t3.ThreadInfo, { ok: true }>["thread"]) {
  return !t3.endedWorker(t) || t3.pendingTurn(t) || t.pinned || t.snoozed ||
    ("activeRunId" in t && t.activeRunId != null)
}

/**
 * Settles all unsettled [Q<n>] threads and removes safe worktrees across own servers that are on.
 * With `once: true`, runs the first pass for an older already-cleaned quest and hands retryable left-overs to finish().
 */
export async function cleanQuest(q: Quest, opts: { once?: boolean; after?: (retained: string[]) => Promise<void> } = {}): Promise<void> {
  return writeCleanup(q.id, () => finishCleanup(q, opts))
}

async function finishCleanup(q: Quest, opts: { once?: boolean; after?: (retained: string[]) => Promise<void> }) {
  const start = stillOver(q)
  if (!start) return
  const p = get("project", start.project)
  if (!p || p.archived) return
  if (opts.once) {
    if (!start.cleaned || start.cleanup) return
  } else {
    if (start.cleaned || !due(start)) return
    if (start.closed && start.cleanup?.repairDue && (start.cleanup.next ?? 0) > Date.now()) {
      await inspectRecorded(start, new Set(start.cleanup.repairDue.threads), true)
      return
    }
  }

  const valid = () => {
    const project = get("project", p.id), now = stillOver(start)
    return !!now && now.cleanup === start.cleanup && project?.url === p.url && project.branch === p.branch
  }
  const result = await sweepQuestServers(p, start.n, valid)
  if (!result) return
  const { hasRetryable, left } = result
  const latest = stillOver(start)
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
  const normal = hasRetryable ? cleanupTiming.waits[tries - 1] : undefined
  const hasLiveDescendantLeft = left.some(x => x.kind === "thread" && x.why === "thread is active or protected (live-descendant)")
  const transient = result.transientWorktree || left.some(x => transientLeftOver(x, hasLiveDescendantLeft))
  const fastWaits = [2_000, 5_000, 15_000, 30_000, 60_000]
  const waitMs = normal !== undefined && transient && tries <= fastWaits.length
    ? Math.min(normal, fastWaits[tries - 1]!)
    : normal
  if (waitMs === undefined && opts.after) {
    if (!stillOver(start)) return
    await opts.after(result.retained)
  }
  const done = stillOver(start)
  if (!done || done.cleaned || !valid()) return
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
  deferred?: true
  err?: string
  removed: { branch: string; path: string; questN?: number }[]
  kept: { path: string; why: string; final: boolean; questN?: number }[]
}

const EXACT_CHECK_TARGETS: ReadonlyArray<readonly [number, string]> = [
  [7, "ichor/q7-3-check-1si6m"],
  [8, "ichor/q8-1-check-3ejcj"],
]

function isAllowedExactCheck(questN: number, branch: string): boolean {
  return EXACT_CHECK_TARGETS.some(([n, b]) => n === questN && b === branch)
}

/** A batch includes only the listed quest numbers plus care/old-God branches.
 * The legacy single-quest mode also accepts an exact allowlisted check branch. */
export async function runWorktreeCleanup(...args: Parameters<typeof cleanFolders>): Promise<WorktreeResult> {
  return await checkout(args[0], args[1], () => cleanFolders(...args)) ??
    { ok: false, deferred: true, err: "Checkout busy", removed: [], kept: [] }
}

async function cleanFolders(
  s: Server,
  projectId: string,
  opts:
    | { mode: "quest"; questN: number; unsettled?: string[]; exactBranch?: string; repair?: { branch: string; path: string }; skipRepairs?: string[] }
    | { mode: "batch"; quests: number[]; unsettled: string[] }
    | { mode: "other"; keep: string[] },
  recheck?: () => void,
): Promise<WorktreeResult> {
  if (opts.mode === "quest" && opts.exactBranch !== undefined) {
    if (typeof opts.exactBranch !== "string" || !isAllowedExactCheck(opts.questN, opts.exactBranch)) {
      return { ok: false, err: "Invalid exact check branch target", removed: [], kept: [] }
    }
  }
  const invalid: WorktreeResult = { ok: false, err: "Incomplete worktree batch", removed: [], kept: [] }
  if (opts.mode === "batch" && (!opts.quests.length || opts.quests.some(n => !Number.isSafeInteger(n) || n < 1))) return invalid
  const env: Record<string, string> = opts.mode === "quest"
    ? {
        ID: projectId,
        MODE: "quest",
        QN: String(opts.questN),
        UNSETTLED: (opts.unsettled ?? []).join("\n"),
        EXACT_BRANCH: opts.exactBranch ?? "",
      }
    : opts.mode === "batch"
    ? { ID: projectId, MODE: "all", QNS: opts.quests.join(","), UNSETTLED: opts.unsettled.join("\n"), EXACT_BRANCH: "", KEEP: "" }
    : { ID: projectId, MODE: "other", KEEP: opts.keep.join("\n"), EXACT_BRANCH: "" }
  if (opts.mode === "quest") {
    env.SKIP_REPAIRS = (opts.skipRepairs ?? []).join("\n")
    env.REPAIR_BRANCH = opts.repair?.branch ?? ""
    env.REPAIR_PATH = opts.repair?.path ?? ""
    if (opts.repair && (!/^ichor\/q[0-9]+-[0-9]+-[a-z0-9]+$/.test(opts.repair.branch) ||
        !opts.repair.branch.startsWith(`ichor/q${opts.questN}-`) || !opts.repair.path.startsWith("/") ||
        /[\0\r\n\t]/.test(opts.repair.path) || opts.exactBranch)) return invalid
  }
  const r = await run(s, WORKTREE_SCRIPT, env, "", 180_000, recheck).catch((e): Ran => ({ ok: false, out: "", err: String(e) }))
  const repair = opts.mode === "quest" && opts.repair
  // This exact failure precedes dispatch_wt, so no removal was attempted.
  if (repair && !r.ok && !r.lost && !r.out && r.err.trimEnd() === "Worktrees changed during fetch")
    return { ok: false, deferred: true, err: r.err.trimEnd(), removed: [], kept: [] }
  if (r.notStarted || (!r.ok && !r.lost && !r.err && r.out.trim() === "@checkout-busy"))
    return { ok: false, deferred: true, err: "Checkout unavailable", removed: [], kept: [] }
  if (!r.ok || r.lost || !/(?:^|\n)@done$/.test(r.out.trimEnd())) {
    return { ok: false, err: sanitize(r.err || "could not clean worktrees"), removed: [], kept: [] }
  }
  const removed: WorktreeResult["removed"] = []
  const kept: WorktreeResult["kept"] = []
  const lines = r.out.trimEnd().split("\n")
  lines.pop() // @done
  const footer = opts.mode === "batch" ? lines.pop() : undefined
  const seen = new Set<string>()
  let target: string | undefined
  for (const line of lines) {
    if (opts.mode === "batch" && !target) {
      if (!line.startsWith("@target ")) return invalid
      target = line.slice(8)
      if (target !== "other" && !opts.quests.some(n => String(n) === target)) return invalid
      continue
    }
    const rem = parseLine(line, "@removed ")
    const k = parseLine(line, "@kept ")
    const rt = parseLine(line, "@retry ")
    const entry = rem ?? k ?? rt
    if (opts.mode === "batch") {
      if (!entry?.head || !entry.path.startsWith("/") || safePath(entry.path) !== entry.path || seen.has(entry.path) ||
          (rem && !(target === "other" ? /^ichor\/(care|god)-/.test(rem.head) : rem.head.startsWith(`ichor/q${target}-`)))) return invalid
      seen.add(entry.path)
    }
    const scope = target && target !== "other" ? { questN: Number(target) } : {}
    if (rem) removed.push({ ...scope, branch: rem.head, path: safePath(rem.path) })
    if (k) kept.push({ ...scope, path: safePath(k.path), why: sanitize(k.head), final: true })
    if (rt) kept.push({ ...scope, path: safePath(rt.path), why: sanitize(rt.head), final: false })
    target = undefined
  }
  if (opts.mode === "batch" && (target || footer !== `@batch ${seen.size}`)) return invalid
  if (opts.mode === "quest" && opts.exactBranch !== undefined) {
    if (removed.length + kept.length > 1 || removed.some(x => x.branch !== opts.exactBranch)) {
      return { ok: false, err: "Unexpected exact check cleanup result", removed: [], kept: [] }
    }
  }
  // Only a single, complete pre-removal retry for this exact checkout
  // can defer the reservation. Mixed or uncertain replies stay charged.
  if (repair) {
    if (lines.length !== 1) return invalid
    const retry = parseLine(lines[0]!, "@retry ")
    if (!r.err && retry?.path === repair.path && ["its thread is not settled", "origin history changed",
      "worktree changed or is in use"].includes(retry.head))
      return { ok: false, deferred: true, err: sanitize(retry.head), removed, kept }
    if (lines[0] !== "@absent" && (removed[0]?.branch !== repair.branch || removed[0]?.path !== repair.path)) return invalid
  }
  return { ok: true, removed, kept }
}
