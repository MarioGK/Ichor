"""
Runs on a server of the pool and tells Ichor what happens in T3 Code, over the one connection that started it.
It only reads, and only the tables of threads: T3 Code writes each change there at once. It opens no port and needs no key.
Orders come as lines of JSON on stdin, news goes out as lines of JSON. When stdin ends, it ends.
"""
import http.client, json, os, select, sqlite3, sys, threading, time

HOME = os.environ.get("T3CODE_HOME") or os.path.expanduser("~/.t3")
RUNTIME = os.path.join(HOME, "userdata", "server-runtime.json")
FILE = os.path.join(HOME, "userdata", "statev2.sqlite")
LIVE = ("queued", "preparing", "starting", "running", "waiting")
P = "orchestration_v2_projection_"
STEP, LOAD_EVERY = 0.05, 2.0


def out(x):
    sys.stdout.write(json.dumps(x, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def leave(why):
    out({"no": why})
    sys.exit(3)


def runtime():
    try:
        with open(RUNTIME) as f:
            x = json.load(f)
        return x.get("serverVersion"), x.get("startedAt"), int(x.get("port") or 3773)
    except (OSError, ValueError, TypeError):
        return None, None, 3773


class Threads:
    def __init__(self):
        self.db = sqlite3.connect(f"file:{FILE}?mode=ro", uri=True, timeout=1, isolation_level=None)
        self.db.execute("PRAGMA query_only=1")
        # Asks for every column that is used, so another shape of the tables is seen here and not in the middle of the work.
        for sql in (
            f"SELECT thread_id, ordinal, status FROM {P}runs LIMIT 1",
            f"SELECT thread_id, status FROM {P}runtime_requests LIMIT 1",
            f"SELECT thread_id, payload_json FROM {P}provider_threads LIMIT 1",
            f"SELECT turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json FROM {P}turn_items LIMIT 1",
        ):
            self.db.execute(sql).fetchall()

    def version(self):
        return self.db.execute("PRAGMA data_version").fetchone()[0]

    def last(self, thread):
        """The newest message: its id, who wrote it, when it changed. A reply that was taken back does not count."""
        rows = self.db.execute(
            f"SELECT turn_item_id, type, status, updated_at FROM {P}turn_items WHERE thread_id=? AND type IN ('user_message','assistant_message') ORDER BY ordinal DESC LIMIT 5", (thread,))
        for item, kind, status, at in rows.fetchall():
            if kind == "assistant_message" and status == "cancelled" and not self.text(item):
                continue
            return item, "assistant" if kind == "assistant_message" else "user", at
        return None, None, None

    def text(self, item):
        row = self.db.execute(f"SELECT payload_json FROM {P}turn_items WHERE turn_item_id=?", (item,)).fetchone()
        if not row or not row[0]:
            return ""
        try:
            parsed = json.loads(row[0])
        except (ValueError, TypeError):
            return ""
        text = parsed.get("text") if isinstance(parsed, dict) else ""
        return text if isinstance(text, str) else ""

    def look(self, thread):
        """What T3 Code's own `thread show` says of a thread: busy, ask, done, or a word that Ichor looks up itself."""
        counts = dict(self.db.execute(f"SELECT status, COUNT(*) FROM {P}runs WHERE thread_id=? GROUP BY status", (thread,)).fetchall())
        runs = sum(counts.values())
        if not runs:
            return "none", 0
        if self.db.execute(f"SELECT 1 FROM {P}runtime_requests WHERE thread_id=? AND status='pending' LIMIT 1", (thread,)).fetchone():
            return "ask", runs
        if any(s in counts for s in LIVE):
            return "busy", runs
        for (payload,) in self.db.execute(f"SELECT payload_json FROM {P}provider_threads WHERE thread_id=?", (thread,)).fetchall():
            if not payload:
                continue
            try:
                parsed = json.loads(payload)
            except (ValueError, TypeError):
                continue
            if isinstance(parsed, dict) and parsed.get("pendingBackgroundTasks"):
                return "background", runs
        end = self.db.execute(f"SELECT status FROM {P}runs WHERE thread_id=? ORDER BY ordinal DESC LIMIT 1", (thread,)).fetchone()[0]
        return ("done" if end == "completed" else "ended"), runs


class Watched:
    def __init__(self):
        self.ask, self.say, self.told, self.item, self.sent, self.at = 0, False, None, None, 0, None


def tell(threads, name, w):
    """Says what is new of one thread, all of it from the same moment."""
    threads.db.execute("BEGIN")
    try:
        state, runs = threads.look(name)
        item = role = at = None
        if state == "done" or (w.say and state == "busy"):
            item, role, at = threads.last(name)
        provider = provider_signal(threads.db, name, runs) if state == "busy" else None
        now = (state, runs, w.ask, provider) + ((item, at) if state == "done" else ())
        fresh = now != w.told
        writing = state == "busy" and w.say and role == "assistant" and (item, at) != (w.item, w.at)
        text = threads.text(item) if item and role == "assistant" and ((fresh and state == "done") or writing) else ""
    except BaseException:
        try:
            threads.db.execute("ROLLBACK")
        except sqlite3.Error:
            pass
        raise
    threads.db.execute("COMMIT")
    if fresh:
        w.told = now
        out({"id": name, "n": w.ask, "state": state, "runs": runs, **({"provider": provider} if provider else {}), **({"role": role, "text": text} if state == "done" else {})})
    if writing:
        # Only what has been added goes out. Another message, or one that was written anew, begins at the start.
        if item != w.item or len(text) < w.sent:
            w.sent = 0
        out({"id": name, "say": item, "runs": runs, "from": w.sent, "text": text[w.sent:]})
        w.item, w.sent, w.at = item, len(text), at


def ticks():
    with open("/proc/stat") as f:
        t = [int(x) for x in f.readline().split()[1:9]]
    return sum(t) - t[3] - t[4], sum(t)


t3 = {"up": True}


def knock():
    """Whether T3 Code answers. On its own, so that a slow answer holds up nothing."""
    missed = 0
    while True:
        c = None
        try:
            c = http.client.HTTPConnection("127.0.0.1", runtime()[2], timeout=3)
            c.request("HEAD", "/")
            c.getresponse()
            missed = 0
        except (OSError, http.client.HTTPException):
            missed += 1
        finally:
            if c is not None:
                try:
                    c.close()
                except OSError:
                    pass
        t3["up"] = missed < 2
        time.sleep(4)


def stalls(resource, group):
    # PSI is optional on older kernels and in restricted containers.
    try:
        with open("/proc/pressure/" + resource) as f:
            for line in f:
                if line.startswith(group + " avg10="):
                    n = float(line.split()[1].split("=")[1])
                    if 0 <= n <= 100:
                        return n
    except (OSError, ValueError, IndexError):
        pass
    return 0


def load(before, clock):
    # The controller sent its timestamp before this helper received it.
    # Add only elapsed monotonic time here. Transit can age a reading, never
    # make an old reading fresh or put it in the controller's future.
    sent, received = clock
    sampled_at = sent + (time.monotonic_ns() - received) // 1_000_000
    with open("/proc/loadavg") as f:
        average = float(f.read().split()[0])
    mem = {}
    with open("/proc/meminfo") as f:
        for line in f:
            k, v = line.split(":")
            if k in ("MemTotal", "MemAvailable"):
                mem[k] = int(v.split()[0])
    disk = os.statvfs(os.path.expanduser("~"))
    now = ticks()
    out({"load": {"memoryFull": stalls("memory", "full"), "cpuSome": stalls("cpu", "some"),
                  "sampledAt": sampled_at, "average": average, "cores": len(os.sched_getaffinity(0)), "ticks": [*before, *now], "free": mem["MemAvailable"], "total": mem["MemTotal"], "disk": disk.f_bavail * disk.f_frsize // 1024, "t3": t3["up"]}})
    return now


def main():
    begun = runtime()
    if not os.path.exists(FILE):
        leave("T3 Code keeps its threads in another place now.")
    try:
        threads = Threads()
    except sqlite3.Error as e:
        leave(f"T3 Code keeps its threads in another form now: {e}")
    threading.Thread(target=knock, daemon=True).start()
    out({"hi": begun[0] or "?"})
    clock = None
    watched, rest, seen, due, before, retry_asked = {}, b"", None, time.monotonic() + 1, ticks(), set()
    while True:
        ready, _, _ = select.select([0], [], [], STEP)
        asked = set(retry_asked)
        retry_asked.clear()
        if ready:
            more = os.read(0, 65536)
            if not more:
                return
            *lines, rest = (rest + more).split(b"\n")
            for line in filter(None, lines):
                try:
                    x = json.loads(line)
                except (ValueError, TypeError):
                    continue
                if not isinstance(x, dict):
                    continue
                if "clock" in x:
                    clock = (x["clock"], time.monotonic_ns())
                    continue
                name = x.get("id")
                if not name:
                    continue
                if x.get("drop"):
                    watched.pop(name, None)
                    continue
                w = watched.setdefault(name, Watched())
                w.ask = x.get("n", w.ask)
                if bool(x.get("say")) != w.say:
                    w.say, w.item, w.sent, w.at = bool(x.get("say")), None, 0, None
                asked.add(name)
        try:
            now = threads.version()
            for name in list(watched) if now != seen else asked:
                if name in watched:
                    tell(threads, name, watched[name])
            seen = now
        except sqlite3.OperationalError as e:
            if "locked" in str(e).lower() or "busy" in str(e).lower():
                retry_asked = asked
                time.sleep(0.1)
                continue
            raise
        if clock is not None and time.monotonic() >= due:
            due = time.monotonic() + LOAD_EVERY
            before = load(before, clock)
            if runtime()[:2] != begun[:2]:
                leave("T3 Code was started again.")


try:
    main()
except BrokenPipeError:
    os._exit(0)
except KeyboardInterrupt:
    pass
except (sqlite3.Error, ValueError, KeyError, OSError) as e:
    try:
        leave(f"Listening stopped: {type(e).__name__}: {str(e)[:200]}")
    except BrokenPipeError:
        os._exit(0)
