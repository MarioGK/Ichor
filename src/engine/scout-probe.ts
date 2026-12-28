import { ORIGIN } from "../park.ts"

// An absent listing alone cannot exclude a launch that was renamed or deleted.
// Read the original worker's Git and T3 evidence without fetching or refreshing its index.
export const scoutProbe = `set -eo pipefail
cd "$HOME/ichor/projects/$ID"
[ -d .git ]
[ ! -L .git ]
[ "$(pwd -P)" = "$HOME/ichor/projects/$ID" ]
export GIT_OPTIONAL_LOCKS=0
${ORIGIN}
origin_ok
git check-ref-format "refs/heads/$TARGET"
TIP=$(git rev-parse --verify HEAD)
export TIP
[ -n "$TIP" ]
dirty=$(git status --porcelain --untracked-files=normal)
[ -z "$dirty" ]
python3 -I -S - "\${T3CODE_HOME:-$HOME/.t3}" <<'PY'
import datetime, hashlib, json, os, sqlite3, stat, subprocess, sys, time
from pathlib import Path

def require(condition):
    if not condition: sys.exit(1)

def stamp(value):
    return datetime.datetime.strptime(value, "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=datetime.timezone.utc).timestamp()

def identity(path):
    st = path.stat()
    return (st.st_dev, st.st_ino)

def git(*args):
    return subprocess.check_output(["git", *args], text=True)

root, home = Path.cwd(), Path(sys.argv[1])
target, title, since, tip = (os.environ[k] for k in ("TARGET", "TITLE", "SINCE", "TIP"))
require(title and target and git("rev-parse","--show-toplevel").strip() == str(root))
file = home / "userdata/statev2.sqlite"
store = identity(file)
db = sqlite3.connect(file.absolute().as_uri() + "?mode=ro", uri=True, timeout=1)
db.execute("PRAGMA query_only=ON")
db.execute("BEGIN")
(project,), = db.execute("""SELECT project_id FROM projection_projects WHERE workspace_root=?
    AND COALESCE(deleted_at,'')='' AND COALESCE(archived_at,'')=''""", (str(root),)).fetchall()
require(project)

def absent(data):
    require(isinstance(data, dict))
    require(data.get("branch") not in branches and data.get("title") != title)

branches = (target, target + "-parked")
require(not db.execute("""SELECT 1 FROM orchestration_v2_thread_launch_workflows
    WHERE branch IN (?,?) OR title=? LIMIT 1""", (*branches,title)).fetchone())
for name, payload in db.execute("SELECT title,payload_json FROM orchestration_v2_projection_threads WHERE project_id=?", (project,)):
    require(name and name != title)
    absent(json.loads(payload))

# Only older history may have been compacted. Require every sequence from a
# retained event before the attempt through a fresh high-water mark.
start, now = stamp(since), time.time()
previous = anchor = None
for seq, at, kind, body in db.execute("""SELECT sequence,occurred_at,event_type,
        CASE WHEN event_type LIKE 'thread.%' THEN payload_json END
    FROM orchestration_events ORDER BY sequence DESC LIMIT 250000"""):
    if previous is None:
        latest = stamp(at)
        require(latest > start + 60 and now - 300 <= latest <= now + 5)
    else:
        require(seq == previous - 1)
    previous = seq
    if kind.startswith("thread."):
        data = json.loads(body)
        absent(data)
        if kind in ("thread.created","thread.metadata-updated"):
            require(data.get("projectId") and data.get("title") and "branch" in data)
    if at < since and stamp(at) < start:
        anchor = (seq, at)
        break
require(anchor and identity(file) == store)
db.close()

# Acknowledged commands establish a live command journal in this window.
# A start without an acknowledgement must never be treated as a refusal.
journal = Path.home() / ".ichor/agent/journal"
journalId = identity(journal)
acked = False
with os.scandir(journal) as entries:
    for entry in entries:
        if not entry.name.endswith((".acked",".started")): continue
        try:
            info = entry.stat(follow_symlinks=False)
        except FileNotFoundError:
            # Atomic .started -> .acked. Any other disappearance fails closed.
            require(entry.name.endswith(".started"))
            (journal / (entry.name[:-8] + ".acked")).lstat()
            continue
        if start <= info.st_mtime <= start + 300:
            require(stat.S_ISREG(info.st_mode) and entry.name.endswith(".acked"))
            acked = True
require(acked and identity(journal) == journalId)

# Catch a CLI submission still in flight, before its workflow is durable.
proc = Path("/proc")
require((proc / "self/cmdline").is_file())
for process in proc.iterdir():
    if not process.name.isdigit(): continue
    try:
        if process.stat().st_uid != os.getuid(): continue
        args = (process / "cmdline").read_bytes().split(b"\\0")
    except (FileNotFoundError, ProcessLookupError):
        continue
    for value in (title, *branches):
        require(os.fsencode(value) not in args and not any(arg.endswith(b"=" + os.fsencode(value)) for arg in args))

refs = [prefix + name for prefix in ("refs/heads/", "refs/remotes/origin/") for name in branches]
require(not git("for-each-ref", "--format=%(refname)", *refs))
for ref in refs:
    try:
        (root / ".git/logs" / ref).lstat()
    except FileNotFoundError:
        continue
    sys.exit(1)
trees = git("worktree", "list", "--porcelain").splitlines()
for name in branches:
    require("branch refs/heads/" + name not in trees)
    stem = name.replace("/", "-") + "-"
    for folder in (home / "worktrees" / os.environ["ID"], root / ".git/worktrees"):
        try:
            folder.lstat()
        except FileNotFoundError:
            continue
        require(not any(item.name.startswith(stem) for item in folder.iterdir()))
require(git("rev-parse","--verify","HEAD").strip() == tip)
key = [project, str(root), identity(root / ".git"), store, journalId, tip, target, title, since, anchor]
print("@unclaimed", hashlib.sha256(json.dumps(key).encode()).hexdigest())
PY`
