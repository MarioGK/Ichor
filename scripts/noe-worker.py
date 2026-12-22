#!/usr/bin/env python3
"""Run Noe work on this machine.

Downloads the worker that matches the coordinator, runs it, and replaces it after a Noe update without
interrupting work that is already running. `install` starts it now and at every boot.
"""

import argparse
import glob
import http.client
import os
from pathlib import Path
import platform
import random
import re
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import time
from urllib.parse import urlsplit

PACKAGE_PATH = "/api/fleet/worker/package"
CHECK_SECONDS = 30
# Noe answers again soon after a restart. Then the new version should start without a long wait.
RETRY_SECONDS = 3
MAX_PACKAGE_BYTES = 300 * 1024 ** 2
LABEL = "net.noe.worker"
TOOL_PATHS = ("~/.local/bin", "/run/current-system/sw/bin", "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin")


def log(message):
    print(message, flush=True)


def parse_url(value):
    url = urlsplit(value or "")
    local = url.hostname in ("127.0.0.1", "localhost", "::1")
    if (not (url.scheme == "https" or url.scheme == "http" and local) or not url.hostname or url.username is not None
            or url.path not in ("", "/") or url.query or url.fragment):
        raise argparse.ArgumentTypeError("must be the HTTPS origin of the Noe server")
    return url


def connect(url, timeout):
    kind = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
    return kind(url.hostname, url.port, timeout=timeout)


class RefusedError(RuntimeError):
    """Noe is up but gives this server no package. Trying again quickly does not help."""


def request(url, key, method, timeout=30):
    connection = connect(url, timeout)
    connection.request(method, PACKAGE_PATH, headers={"Authorization": f"Bearer {key}"})
    response = connection.getresponse()
    if response.status != 200:
        connection.close()
        refused = {401: "this server's key is not paired with Noe", 404: "Noe has no worker package"}
        if response.status in refused:
            raise RefusedError(refused[response.status])
        raise RuntimeError(f"Noe returned HTTP {response.status}")
    version = response.getheader("X-Noe-Version", "")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._+-]{0,99}", version):
        connection.close()
        raise RuntimeError("Noe sent no valid version")
    return connection, response, version


def current_version(url, key):
    connection, _, version = request(url, key, "HEAD")
    connection.close()
    return version


def fetch(url, key, versions):
    """Download and unpack the current package. Returns its version and folder."""
    connection, response, version = request(url, key, "GET", timeout=120)
    try:
        target = versions / version
        if (target / "noe.dll").exists():
            return version, target
        versions.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=versions, prefix=".new-") as scratch:
            archive = Path(scratch) / "package.tar.gz"
            size = 0
            with archive.open("wb") as stream:
                while chunk := response.read(1024 * 1024):
                    size += len(chunk)
                    if size > MAX_PACKAGE_BYTES:
                        raise RuntimeError("the worker package is too large")
                    stream.write(chunk)
            unpacked = Path(scratch) / "files"
            unpacked.mkdir()
            with tarfile.open(archive) as package:
                for member in package:
                    name = member.name.removeprefix("./")
                    if not member.isfile() or "/" in name or name in ("", "..") or "\\" in name:
                        raise RuntimeError("the worker package has an unexpected entry")
                    with package.extractfile(member) as source, (unpacked / name).open("wb") as output:
                        shutil.copyfileobj(source, output)
            if not (unpacked / "noe.dll").exists():
                raise RuntimeError("the worker package is incomplete")
            shutil.rmtree(target, ignore_errors=True)
            unpacked.rename(target)
        return version, target
    finally:
        connection.close()


def tool_path():
    seen = []
    for entry in [*os.environ.get("PATH", "").split(":"), *(os.path.expanduser(path) for path in TOOL_PATHS)]:
        if entry and entry not in seen:
            seen.append(entry)
    return ":".join(seen)


def find_dotnet(given):
    candidates = [given, os.environ.get("NOE_DOTNET"), shutil.which("dotnet", path=tool_path()),
                  os.path.expanduser("~/.local/share/mise/dotnet-root/dotnet"), os.path.expanduser("~/.dotnet/dotnet"),
                  "/usr/share/dotnet/dotnet", "/usr/local/share/dotnet/dotnet"]
    for candidate in candidates:
        if not candidate or not os.path.exists(candidate):
            continue
        try:
            runtimes = subprocess.run([candidate, "--list-runtimes"], capture_output=True, text=True, timeout=20).stdout
        except (OSError, subprocess.SubprocessError):
            continue
        if re.search(r"^Microsoft\.AspNetCore\.App 11\.", runtimes, re.M):
            return candidate
    raise RuntimeError("install the ASP.NET Core 11 runtime first, or pass --dotnet")


VARIABLES = {"claude": "NOE_CLAUDE_EXECUTABLE", "codex": "NOE_CODEX_EXECUTABLE", "opencode": "NOE_OPENCODE_EXECUTABLE",
             "agy": "NOE_ANTIGRAVITY_EXECUTABLE"}


def find_clis():
    """Absolute paths of the CLIs. Noe gives every call an empty home, where launchers such as mise shims fail,
    so each candidate has to answer `--version` in one."""
    mise = os.path.expanduser("~/.local/share/mise/installs")
    installed = {"claude": [f"{mise}/claude/latest/claude"],
                 "codex": glob.glob(f"{mise}/npm-openai-codex/latest/lib/node_modules/@openai/codex/node_modules/@openai/*/vendor/*/bin/codex"),
                 "opencode": [], "agy": []}
    found = {}
    with tempfile.TemporaryDirectory() as home:
        for name, candidates in installed.items():
            given = os.environ.get(VARIABLES[name])
            for candidate in [given, *candidates, *(os.path.join(entry, name) for entry in tool_path().split(":"))]:
                if not candidate or not os.access(candidate, os.X_OK):
                    continue
                try:
                    check = subprocess.run([candidate, "--version"], env={"HOME": home, "PATH": tool_path()}, cwd=home,
                                           stdin=subprocess.DEVNULL, capture_output=True, timeout=60)
                except (OSError, subprocess.SubprocessError):
                    continue
                if check.returncode == 0:
                    found[name] = candidate
                    break
    return found


def start(dotnet, folder, args):
    environment = dict(os.environ, PATH=tool_path(), DOTNET_gcServer="0", DOTNET_NOLOGO="1", NOE_BUILD_VERSION=folder.name, AGY_CLI_DISABLE_AUTO_UPDATE="1")
    command = [dotnet, str(folder / "noe.dll"), "worker", "--url", args.url.geturl(), "--key-file", str(args.key_file),
               "--state", str(args.data / "state" / folder.name)]
    clis = find_clis()
    for name, variable in VARIABLES.items():
        # A path that does not exist keeps the worker from offering a CLI that cannot run.
        environment[variable] = clis.get(name, str(args.data / f"no-{name}"))
    log(f"Starting Noe worker {folder.name} with {', '.join(clis.values()) or 'no model CLI'}")
    return subprocess.Popen(command, env=environment, start_new_session=True)


def stop(process, seconds):
    """SIGTERM lets running work finish. Noe moves whatever is still running afterwards to another server."""
    if process.poll() is None:
        process.send_signal(signal.SIGTERM)
        try:
            process.wait(seconds)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()


def run(args):
    key = args.key_file.read_text(encoding="ascii").strip()
    if not re.fullmatch(r"[0-9a-f]{64}", key):
        raise ValueError("invalid key file")
    dotnet = find_dotnet(args.dotnet)
    versions = args.data / "versions"
    current, current_version_name, finishing, failed, problem = None, None, [], {}, None
    stopping = []
    for name in (signal.SIGTERM, signal.SIGINT):
        signal.signal(name, lambda *_: stopping.append(True))

    while not stopping:
        finishing = [(process, name) for process, name in finishing if process.poll() is None]
        if current is not None and current.poll() is not None:
            log(f"The worker stopped with code {current.returncode}. Starting it again")
            current = None
        try:
            version = current_version(args.url, key)
            retry = failed.get(version, 0) <= time.monotonic()
            if (version != current_version_name or current is None) and retry:
                version, folder = fetch(args.url, key, versions)
                replacement = start(dotnet, folder, args)
                time.sleep(5)
                if replacement.poll() is not None:
                    # Keep the working version until this one can start.
                    failed[version] = time.monotonic() + 120
                    log(f"Noe worker {version} could not start. Trying again in two minutes")
                else:
                    if current is not None:
                        log(f"Replacing {current_version_name}. Its running work finishes first")
                        current.send_signal(signal.SIGTERM)
                        finishing.append((current, current_version_name))
                    current, current_version_name = replacement, version
                    # A finishing worker still runs from its own version and state folders.
                    clean(args.data, {version, *(name for _, name in finishing), *(path.name for path in newest(versions, 2))})
            delay, problem = CHECK_SECONDS, None
        except (OSError, RuntimeError, http.client.HTTPException, tarfile.TarError) as error:
            if str(error) != problem:
                log(f"Could not check for updates: {error}")
            problem = str(error)
            if current is None and (known := newest(versions, 1)):
                # The coordinator may be restarting. The worker itself keeps trying to connect.
                current, current_version_name = start(dotnet, known[0], args), known[0].name
            delay = CHECK_SECONDS if isinstance(error, RefusedError) else RETRY_SECONDS
        for _ in range(int(delay * 2 * random.uniform(0.75, 1.25))):
            if stopping or current is not None and current.poll() is not None:
                break
            time.sleep(0.5)

    log("Stopping")
    processes = [process for process in [current, *(process for process, _ in finishing)] if process is not None]
    for process in processes:
        if process.poll() is None:
            process.send_signal(signal.SIGTERM)
    deadline = time.monotonic() + args.stop_seconds
    for process in processes:
        stop(process, max(1, deadline - time.monotonic()))


def newest(versions, count):
    if not versions.is_dir():
        return []
    folders = [path for path in versions.iterdir() if not path.name.startswith(".") and (path / "noe.dll").exists()]
    return sorted(folders, key=lambda path: path.stat().st_mtime, reverse=True)[:count]


def clean(data, keep):
    for parent in (data / "versions", data / "state"):
        if parent.is_dir():
            for path in parent.iterdir():
                # A download that was killed leaves its folder behind. A running one is minutes old at most.
                if path.name.startswith(".new-") and time.time() - path.stat().st_mtime < 3600:
                    continue
                if path.name not in keep:
                    shutil.rmtree(path, ignore_errors=True)


UNIT = """[Unit]
Description=Noe worker
After=network-online.target

[Service]
ExecStart={command}
Restart=always
RestartSec=5
KillMode=mixed
TimeoutStopSec=90
Nice=5
OOMPolicy=continue
NoNewPrivileges=true
UMask=0077

[Install]
WantedBy=default.target
"""


def install(args):
    find_dotnet(args.dotnet)
    program = Path.home() / ".local/lib/noe/noe-worker.py"
    program.parent.mkdir(parents=True, exist_ok=True)
    source = Path(__file__).resolve()
    if source != program:
        temporary = program.with_suffix(".new")
        shutil.copyfile(source, temporary)
        temporary.chmod(0o755)
        temporary.replace(program)
    python = shutil.which("python3", path=tool_path()) or sys.executable
    command = [python, str(program), "run", "--url", args.url.geturl(), "--key-file", str(args.key_file.resolve())]
    if args.dotnet:
        command += ["--dotnet", args.dotnet]
    if platform.system() == "Darwin":
        import plistlib
        plist = Path.home() / "Library/LaunchAgents" / f"{LABEL}.plist"
        plist.parent.mkdir(parents=True, exist_ok=True)
        log_file = str(Path.home() / "Library/Logs/noe-worker.log")
        plist.write_bytes(plistlib.dumps({
            "Label": LABEL, "ProgramArguments": command, "RunAtLoad": True, "KeepAlive": True, "ThrottleInterval": 10,
            "ExitTimeOut": 90, "Nice": 5, "LimitLoadToSessionType": "Background",
            "StandardOutPath": log_file, "StandardErrorPath": log_file, "Umask": 0o077}))
        domain = f"user/{os.getuid()}"
        subprocess.run(["launchctl", "bootout", f"{domain}/{LABEL}"], capture_output=True)
        for _ in range(100):
            if subprocess.run(["launchctl", "print", f"{domain}/{LABEL}"], capture_output=True).returncode:
                break
            time.sleep(1)
        subprocess.run(["launchctl", "bootstrap", domain, str(plist)], check=True)
        log("macOS starts it at boot only if you sign in on the screen. Otherwise run after a restart: "
            f"launchctl bootstrap {domain} {plist}")
        log(f"Installed. Log: {log_file}")
        return
    unit = Path.home() / ".config/systemd/user/noe-worker.service"
    unit.parent.mkdir(parents=True, exist_ok=True)
    quoted = " ".join('"' + part.replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%") + '"' for part in command)
    unit.write_text(UNIT.format(command=quoted))
    subprocess.run(["systemctl", "--user", "daemon-reload"], check=True)
    subprocess.run(["systemctl", "--user", "enable", "noe-worker.service"], check=True)
    subprocess.run(["systemctl", "--user", "restart", "noe-worker.service"], check=True)
    linger = subprocess.run(["loginctl", "show-user", str(os.getuid()), "-p", "Linger", "--value"], capture_output=True, text=True)
    if linger.stdout.strip() != "yes":
        log("Run `loginctl enable-linger` so the worker also runs while you are signed out")
    log("Installed. Log: journalctl --user -u noe-worker -f")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=("run", "install"))
    parser.add_argument("--url", type=parse_url, required=True)
    parser.add_argument("--key-file", type=Path, required=True)
    parser.add_argument("--dotnet")
    parser.add_argument("--data", type=Path, default=Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share") / "noe-worker")
    parser.add_argument("--stop-seconds", type=int, default=75)
    args = parser.parse_args()
    if not args.key_file.is_file():
        parser.error("the key file does not exist")
    (install if args.command == "install" else run)(args)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as problem:
        sys.exit(f"Noe worker failed: {problem}")
