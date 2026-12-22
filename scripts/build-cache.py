#!/usr/bin/env python3
"""Let MSBuild reuse build output that CI restored from an earlier commit.

MSBuild compares file times, and a fresh checkout makes every file look new.
`record` stores which source contents the output in artifacts/ was built from.
`prepare` gives an old time to every file whose content is still the same, so
only projects with real changes, and the projects that use them, build again.
"""
import os
from pathlib import Path, PurePosixPath
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
RECORD = ROOT / 'artifacts' / 'source-files.txt'
OLD = 1577836800  # 2020-01-01, older than any restored output


def tracked():
    """Path to blob ID, mode and type of every file in the checked out commit."""
    out = subprocess.run(['git', 'ls-tree', '-r', '-z', 'HEAD'], cwd=ROOT, check=True, capture_output=True, text=True).stdout
    return {path: entry for entry, path in (line.split('\t', 1) for line in out.split('\0') if line)}


def project_of(path, files):
    """The project file closest to a path."""
    for folder in PurePosixPath(path).parents:
        for name in files:
            if name.endswith('.csproj') and PurePosixPath(name).parent == folder:
                return name
    return None


def prepare():
    if not RECORD.exists():
        print('build-cache: no earlier output, building everything')
        return
    now = tracked()
    before = {path: entry for entry, path in (line.split('\t', 1) for line in RECORD.read_text().split('\0') if line)}
    fresh = {path for path, entry in now.items() if before.get(path) != entry}
    # A deleted file leaves nothing behind that looks new. Rebuild the project it was in.
    fresh |= {project for path in before.keys() - now.keys() if (project := project_of(path, now))}
    for path in now.keys() - fresh:
        os.utime(ROOT / path, (OLD, OLD), follow_symlinks=False)
    print(f'build-cache: {len(fresh)} of {len(now)} files changed since the restored output')


def record():
    RECORD.parent.mkdir(exist_ok=True)
    RECORD.write_text('\0'.join(f'{entry}\t{path}' for path, entry in tracked().items()))


if __name__ == '__main__':
    actions = {'prepare': prepare, 'record': record}
    if len(sys.argv) != 2 or sys.argv[1] not in actions:
        sys.exit('usage: build-cache.py prepare|record')
    actions[sys.argv[1]]()
