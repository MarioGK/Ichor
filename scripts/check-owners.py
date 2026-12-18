#!/usr/bin/env python3
"""Verify changed files against exclusive single-owner paths in OWNERS.toml.

Parses OWNERS.toml using Python 3.11+ tomllib (stdlib only) and verifies that
changes for --packet <ID> relative to --base <ref> do not touch exclusive paths
owned by another packet or by the coordinator.
"""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
import tomllib
from pathlib import Path


def normalize_path(path: str) -> str:
    norm = path.replace("\\", "/").strip()
    while norm.startswith("./"):
        norm = norm[2:]
    return norm.lstrip("/")


def glob_to_regex(pattern: str) -> re.Pattern[str]:
    """Convert a repository path glob (supporting *, ?, **, /**, **/) to a regex."""
    pat = normalize_path(pattern)
    out: list[str] = ["^"]
    i = 0
    n = len(pat)
    while i < n:
        if pat[i : i + 3] == "**/":
            out.append("(?:.+/)?")
            i += 3
        elif pat[i : i + 3] == "/**":
            out.append("(?:/.*)?")
            i += 3
        elif pat[i : i + 2] == "**":
            out.append(".*")
            i += 2
        elif pat[i] == "*":
            out.append("[^/]*")
            i += 1
        elif pat[i] == "?":
            out.append("[^/]")
            i += 1
        else:
            out.append(re.escape(pat[i]))
            i += 1
    out.append("$")
    return re.compile("".join(out))


def load_owners(owners_path: Path) -> list[tuple[str, str, re.Pattern[str]]]:
    if not owners_path.exists():
        raise FileNotFoundError(f"OWNERS registry not found: {owners_path}")

    with owners_path.open("rb") as fh:
        data = tomllib.load(fh)

    rules: list[tuple[str, str, re.Pattern[str]]] = []

    coordinator = data.get("coordinator", {})
    if not isinstance(coordinator, dict):
        raise ValueError("[coordinator] section in OWNERS.toml must be a table")
    coord_paths = coordinator.get("paths", [])
    if not isinstance(coord_paths, list) or not all(isinstance(p, str) for p in coord_paths):
        raise ValueError("[coordinator].paths in OWNERS.toml must be a list of strings")
    for pattern in coord_paths:
        rules.append(("coordinator", pattern, glob_to_regex(pattern)))

    packets = data.get("packets", {})
    if not isinstance(packets, dict):
        raise ValueError("[packets] section in OWNERS.toml must be a table")
    for packet_id, patterns in packets.items():
        if not isinstance(patterns, list) or not all(isinstance(p, str) for p in patterns):
            raise ValueError(f"[packets].{packet_id} in OWNERS.toml must be a list of strings")
        for pattern in patterns:
            rules.append((packet_id, pattern, glob_to_regex(pattern)))

    return rules


def _run_git(args: list[str], cwd: Path | None = None) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args],
        cwd=cwd,
        capture_output=True,
        text=True,
        check=False,
    )


def get_changed_files(base_ref: str, head_ref: str | None = None, include_working_tree: bool = True) -> list[str]:
    changed: set[str] = set()

    if head_ref is not None:
        mb = _run_git(["merge-base", base_ref, head_ref])
        if mb.returncode == 0 and mb.stdout.strip():
            diff = _run_git(["diff", "--name-only", "--no-renames", mb.stdout.strip(), head_ref])
        else:
            diff = _run_git(["diff", "--name-only", "--no-renames", base_ref, head_ref])
        if diff.returncode != 0:
            raise RuntimeError(f"git diff failed for {base_ref}..{head_ref}: {diff.stderr.strip()}")
        for line in diff.stdout.splitlines():
            if line.strip():
                changed.add(normalize_path(line))
        return sorted(changed)

    mb = _run_git(["merge-base", base_ref, "HEAD"])
    if mb.returncode == 0 and mb.stdout.strip():
        diff_committed = _run_git(["diff", "--name-only", "--no-renames", mb.stdout.strip(), "HEAD"])
        if diff_committed.returncode != 0:
            raise RuntimeError(f"git diff failed: {diff_committed.stderr.strip()}")
        for line in diff_committed.stdout.splitlines():
            if line.strip():
                changed.add(normalize_path(line))
    else:
        diff_base = _run_git(["diff", "--name-only", "--no-renames", base_ref])
        if diff_base.returncode != 0:
            raise RuntimeError(f"git diff failed for base '{base_ref}': {diff_base.stderr.strip()}")
        for line in diff_base.stdout.splitlines():
            if line.strip():
                changed.add(normalize_path(line))

    if include_working_tree:
        for wt_args in (
            ["diff", "--name-only", "--no-renames", "HEAD"],
            ["diff", "--name-only", "--no-renames", "--cached"],
            ["ls-files", "--others", "--exclude-standard"],
        ):
            res = _run_git(wt_args)
            if res.returncode == 0:
                for line in res.stdout.splitlines():
                    if line.strip():
                        changed.add(normalize_path(line))

    return sorted(changed)


def owner_matches_packet(owner: str, packet_id: str) -> bool:
    if owner.lower() == "coordinator" and packet_id.lower() == "coordinator":
        return True
    return owner == packet_id


def check_files(
    packet_id: str,
    files: list[str],
    rules: list[tuple[str, str, re.Pattern[str]]],
) -> list[str]:
    violations: list[str] = []
    for raw_path in files:
        norm = normalize_path(raw_path)
        for owner, pattern, regex in rules:
            if regex.match(norm) and not owner_matches_packet(owner, packet_id):
                violations.append(
                    f"{norm}: exclusively owned by '{owner}' (pattern '{pattern}'), "
                    f"not '{packet_id}'"
                )
    return violations


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=(
            "Check changed files against exclusive single-owner paths in OWNERS.toml."
        )
    )
    parser.add_argument(
        "--owners",
        type=Path,
        default=Path("OWNERS.toml"),
        help="Path to OWNERS.toml (default: OWNERS.toml)",
    )
    parser.add_argument(
        "--packet",
        help="Packet ID performing the change (e.g. T13, D03, coordinator)",
    )
    parser.add_argument(
        "--base",
        help="Base git ref to diff against (e.g. main, origin/main, HEAD~1)",
    )
    parser.add_argument(
        "--head",
        default=None,
        help="Optional head git ref (default: HEAD plus working tree changes)",
    )
    parser.add_argument(
        "--no-working-tree",
        action="store_true",
        help="Ignore uncommitted working-tree/untracked files when --head is omitted",
    )
    parser.add_argument(
        "--files",
        nargs="*",
        default=None,
        help="Explicit list of file paths to check instead of running git diff",
    )
    parser.add_argument(
        "--validate-only",
        action="store_true",
        help="Validate OWNERS.toml syntax and schema only, then exit",
    )
    args = parser.parse_args(argv)

    try:
        rules = load_owners(args.owners)
    except Exception as exc:  # noqa: BLE001
        print(f"ERROR: failed to load {args.owners}: {exc}", file=sys.stderr)
        return 1

    if args.validate_only:
        print(f"check-owners: OK ({args.owners} valid, {len(rules)} exclusive path rules)")
        return 0

    if not args.packet:
        parser.error("--packet is required unless --validate-only is specified")

    if args.files is not None:
        files = [normalize_path(f) for f in args.files if f.strip()]
    elif args.base:
        try:
            files = get_changed_files(
                base_ref=args.base,
                head_ref=args.head,
                include_working_tree=not args.no_working_tree,
            )
        except RuntimeError as exc:
            print(f"ERROR: {exc}", file=sys.stderr)
            return 1
    else:
        parser.error("either --base <ref> or --files <paths...> is required")

    violations = check_files(args.packet, files, rules)
    if violations:
        print(
            f"ERROR: check-owners found {len(violations)} ownership violation(s) "
            f"for packet '{args.packet}':",
            file=sys.stderr,
        )
        for v in violations:
            print(f"  - {v}", file=sys.stderr)
        return 1

    print(
        f"check-owners: OK (packet={args.packet}, checked {len(files)} file(s), "
        "0 ownership violations)"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
