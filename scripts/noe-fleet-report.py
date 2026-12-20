#!/usr/bin/env python3
"""Send a host utilization heartbeat to Noe over HTTPS."""

import argparse
import hashlib
import http.client
import json
import os
from pathlib import Path
import platform
import re
import secrets
import shutil
import subprocess
import sys
import time
from urllib.parse import urlsplit

MIB = 1024 ** 2
GIB = 1024 ** 3


def system_output(*command):
    return subprocess.check_output(command, text=True, timeout=5)


def linux_metrics():
    def cpu_ticks():
        with open("/proc/stat") as stream:
            values = [int(value) for value in stream.readline().split()[1:9]]
        return sum(values), values[3] + values[4]

    total_before, idle_before = cpu_ticks()
    time.sleep(0.25)
    total, idle = cpu_ticks()
    elapsed = total - total_before
    cpu = 100 * (1 - (idle - idle_before) / elapsed) if elapsed else 0

    memory = {}
    for line in Path("/proc/meminfo").read_text().splitlines():
        name, value = line.split(":", 1)
        memory[name] = int(value.split()[0]) * 1024
    total_memory = memory["MemTotal"]
    used_memory = total_memory - memory.get("MemAvailable", memory["MemFree"])
    uptime = int(float(Path("/proc/uptime").read_text().split()[0]))
    return cpu, used_memory, total_memory, uptime


def mac_metrics():
    top = system_output("/usr/bin/top", "-l", "2", "-s", "1", "-n", "0")
    idle = re.findall(r"CPU usage:.*?([\d.]+)% idle", top)
    if not idle:
        raise ValueError("Could not read macOS CPU usage")
    cpu = 100 - float(idle[-1])
    total_memory = int(system_output("/usr/sbin/sysctl", "-n", "hw.memsize"))
    boot = system_output("/usr/sbin/sysctl", "-n", "kern.boottime")
    boot_time = re.search(r"\bsec\s*=\s*(\d+)", boot)
    if not boot_time:
        raise ValueError("Could not read macOS boot time")
    uptime = int(time.time()) - int(boot_time[1])
    vm = system_output("/usr/bin/vm_stat")
    page_size = re.search(r"page size of (\d+) bytes", vm)
    if not page_size:
        raise ValueError("Could not read macOS VM page size")
    pages = {name: int(count) for name, count in re.findall(r"^([^:\n]+):\s+(\d+)\.$", vm, re.M)}
    reclaimable = sum(pages.get(name, 0) for name in
                      ("Pages free", "Pages inactive", "Pages speculative"))
    used_memory = total_memory - int(page_size[1]) * reclaimable
    return cpu, used_memory, total_memory, uptime


def metrics():
    system = platform.system()
    if system == "Linux":
        cpu, used_memory, total_memory, uptime = linux_metrics()
    elif system == "Darwin":
        cpu, used_memory, total_memory, uptime = mac_metrics()
    else:
        raise ValueError("The fleet reporter supports Linux and macOS")
    disk = shutil.disk_usage(Path.home())
    return {
        "cpuPercent": round(min(100, max(0, cpu)), 2),
        "memoryUsedMb": min(total_memory, max(0, used_memory)) // MIB,
        "memoryTotalMb": total_memory // MIB,
        "diskUsedGb": round(disk.used / GIB, 2),
        "diskTotalGb": round(disk.total / GIB, 2),
        "load1m": os.getloadavg()[0],
        "uptimeSeconds": max(0, uptime),
    }


def initialize(path):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    key = secrets.token_hex(32).encode("ascii")
    file = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(file, "wb") as stream:
        stream.write(key)
    print(hashlib.sha256(key).hexdigest())


def report(url, key, sample):
    body = json.dumps(sample, allow_nan=False).encode("ascii")
    connection = http.client.HTTPSConnection(url.hostname, url.port, timeout=10)
    try:
        connection.request("POST", "/api/fleet/report", body=body, headers={
            "Authorization": f"Bearer {key}",
            "Content-Type": "application/json",
            "Content-Length": str(len(body)),
        })
        status = connection.getresponse().status
        if not 200 <= status < 300:
            raise RuntimeError(f"Noe returned HTTP {status}")
    finally:
        connection.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url")
    parser.add_argument("--key-file", type=Path)
    parser.add_argument("--init", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--loop", action="store_true")
    args = parser.parse_args()

    if args.dry_run:
        print(json.dumps(metrics(), allow_nan=False))
        return 0
    if args.key_file is None:
        parser.error("--key-file is required")
    if args.init:
        initialize(args.key_file)
        return 0

    url = urlsplit(args.url or "")
    if (url.scheme != "https" or not url.hostname or url.username is not None
            or url.path not in ("", "/") or url.query or url.fragment):
        parser.error("--url must be the HTTPS origin of the Noe server")
    key = args.key_file.read_text(encoding="ascii").strip()
    if not re.fullmatch(r"[0-9a-f]{64}", key):
        parser.error("invalid key file")

    while True:
        try:
            report(url, key, metrics())
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError, http.client.HTTPException) as exc:
            print(f"Fleet report failed ({exc})", file=sys.stderr, flush=True)
            if not args.loop:
                return 1
        if not args.loop:
            return 0
        time.sleep(45)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        print(f"Fleet reporter failed ({exc})", file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        sys.exit(0)
