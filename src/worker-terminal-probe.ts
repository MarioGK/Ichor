// Use the same bytes for the immutable writer receipt and the last check before submission.
// Keep the index separate from the working tree, including when both changed the same path.
export const fileVersions = `  git rev-parse HEAD || exit 1
  git ls-files -s -z || exit 1
  git diff --no-ext-diff --no-textconv --binary || exit 1
  git ls-files --others --exclude-standard -z | while IFS= read -r -d '' f; do
    printf '%s\\0' "$f"
    stat -c %f -- "$f"
    if [ -L "$f" ]; then readlink -- "$f"; else [ -f "$f" ] && sha256sum -- "$f" || exit 1; fi
  done`

// thread show can omit a queued turn behind a failed one. Read the same T3
// projections as hear.py, in one snapshot, without exposing any transcript.
export const terminal = `python3 -I -S - "\${T3CODE_HOME:-$HOME/.t3}/userdata/statev2.sqlite" "$HOME/ichor/projects/$ID" "$THREAD" "$BRANCH" "\${VERIFY_WORK:-}" 2>/dev/null <<'PY'
import hashlib, json, sqlite3, subprocess, sys
from pathlib import Path
file, checkout, thread, branch, expected = sys.argv[1:]
db = sqlite3.connect(Path(file).absolute().as_uri() + "?mode=ro", uri=True, timeout=1)
db.execute("PRAGMA query_only=ON")
db.execute("BEGIN")
(payload,), = db.execute("""SELECT t.payload_json FROM orchestration_v2_projection_threads t
    JOIN projection_projects p ON p.project_id=t.project_id
    WHERE t.thread_id=? AND p.workspace_root=? AND COALESCE(t.deleted_at,'')='' AND COALESCE(p.deleted_at,'')=''""",
    (thread, checkout)).fetchall()
row = json.loads(payload)
if row.get("branch") != branch or row.get("activeRunId"):
    sys.exit(1)
runs = db.execute("SELECT run_id, status FROM orchestration_v2_projection_runs WHERE thread_id=? ORDER BY run_id", (thread,)).fetchall()
if not runs or not {status for _, status in runs} <= {"completed", "cancelled", "interrupted", "failed", "rolled_back"}:
    sys.exit(1)
if db.execute("SELECT 1 FROM orchestration_v2_projection_runtime_requests WHERE thread_id=? AND status='pending' LIMIT 1", (thread,)).fetchone():
    sys.exit(1)
for provider, in db.execute("SELECT payload_json FROM orchestration_v2_projection_provider_threads WHERE thread_id=?", (thread,)):
    if json.loads(provider).get("pendingBackgroundTasks"):
        sys.exit(1)
db.close()
# park() skips missing or mismatched worktrees. A skipped checkout is not a backup.
tree = row["worktreePath"]
def git(*args):
    return subprocess.check_output(["git", "-C", tree, *args], text=True, timeout=2).strip()
if ((expected and not Path(tree).samefile(expected)) or Path(tree).resolve() == Path(checkout).resolve() or git("symbolic-ref", "HEAD") != "refs/heads/" + branch or
    not Path(git("rev-parse", "--path-format=absolute", "--git-common-dir")).samefile(Path(checkout) / ".git")):
    sys.exit(1)
# Hash on the worker, without buffering the diff or sending any file contents.
versions = subprocess.check_output(["bash", "-c", ${JSON.stringify(`set -eo pipefail
export GIT_OPTIONAL_LOCKS=0
{
${fileVersions}
} | sha256sum`)}], cwd=tree, timeout=20, text=True).split()[0]
print("@terminal", hashlib.sha256(json.dumps([runs, versions]).encode()).hexdigest()[:16])
PY`
