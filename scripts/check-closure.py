#!/usr/bin/env python3
"""Compute and verify the transitive <ProjectReference> closure and physical C# line counts
for the vendored CodeAlta upstream harvest.

Counting method:
  Physical C# lines = total newline-terminated (or final non-empty) lines across all *.cs
  files inside each project directory, excluding bin/, obj/, and node_modules/.
  Generated code, comments, and blank lines are ALL INCLUDED.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

EXCLUDED_DIRS = {"bin", "obj", "node_modules"}

PROPOSED_30 = [
    "CodeAlta.Core",
    "CodeAlta.Agent",
    "CodeAlta.Agent.OpenAI",
    "CodeAlta.Agent.Anthropic",
    "CodeAlta.Agent.GoogleGenAI",
    "CodeAlta.Agent.Mistral",
    "CodeAlta.Agent.Xai",
    "CodeAlta.Agent.Claude",
    "CodeAlta.Acp",
    "CodeAlta.CodexAppServer",
    "CodeAlta.Orchestration",
    "CodeAlta.Catalog",
    "CodeAlta.Hosting",
    "CodeAlta.CodeMode",
    "CodeAlta.Credentials",
    "CodeAlta.Search",
    "CodeAlta.Plugins.Abstractions",
    "CodeAlta.Plugin.Mcp",
    "CodeAlta.Plugin.CodexCli",
    "CodeAlta.Plugin.Git",
    "CodeAlta.Plugin.Statistics",
    "CodeAlta.Plugin.Browser",
    "CodeAlta.Browser",
    "CodeAlta.Artifacts",
    "CodeAlta.Fleet.Protocol",
    "CodeAlta.Fleet",
    "CodeAlta.LiveTool",
    "CodeAlta.Acp.Generator",
    "CodeAlta.CodexAppServer.Generator",
    "CodeAlta.Agent.ModelsDev.Updater",
]

EXTRA_REASONS = {
    "CodeAlta.Agent.Copilot": (
        "Transitive dependency of `CodeAlta.Hosting` (which registers Copilot providers/accounts). "
        "Removed in packet **C08c**."
    ),
    "CodeAlta.Artifacts.Format": (
        "Transitive dependency of `CodeAlta.Artifacts` and `CodeAlta.Plugins.Abstractions`. "
        "Retained in final 28-library runtime set."
    ),
    "CodeAlta.Fleet.Update": (
        "Transitive dependency of `CodeAlta.Fleet`. "
        "Dropped after packet **C08d** extracts Fleet move helpers into `Noe.Upstream.Extract`."
    ),
    "CodeAlta.ModelServers": (
        "Transitive dependency of `CodeAlta.Fleet` and `CodeAlta.LiveTool`. "
        "Dropped after packet **C08d** extracts Fleet/LiveTool helpers into `Noe.Upstream.Extract`."
    ),
    "CodeAlta.NativeEngines": (
        "Transitive dependency of `CodeAlta.Agent.Claude`, `CodeAlta.Agent.Copilot`, "
        "`CodeAlta.CodexAppServer`, `CodeAlta.Plugin.Browser`, and `CodeAlta.Sandbox`. "
        "Retained in final 28-library runtime set."
    ),
    "CodeAlta.Plugins": (
        "Transitive dependency of `CodeAlta.Orchestration` and `CodeAlta.LiveTool`. "
        "Retained in final 28-library runtime set."
    ),
    "CodeAlta.Sandbox": (
        "Transitive dependency of `CodeAlta.Orchestration` (local sandbox execution). "
        "Removed in packet **C08f** (`CapabilityNotSupported` stubs)."
    ),
}


def strip_ns(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def parse_csproj(csproj_path: Path) -> tuple[list[str], list[str]]:
    """Return (project_references, non_ref_parent_paths)."""
    tree = ET.parse(csproj_path)
    root = tree.getroot()
    proj_dir = csproj_path.parent
    refs: list[str] = []
    non_ref_parent: list[str] = []

    for elem in root.iter():
        tag = strip_ns(elem.tag)
        if tag == "ProjectReference":
            inc = elem.attrib.get("Include", "")
            if inc:
                norm = os.path.normpath(os.path.join(str(proj_dir), inc.replace("\\", "/")))
                ref_name = Path(norm).stem
                if ref_name not in refs:
                    refs.append(ref_name)
        else:
            for attr in ("Include", "Update", "Remove", "Project", "HintPath"):
                val = elem.attrib.get(attr, "")
                if ".." in val:
                    non_ref_parent.append(f"<{tag} {attr}=\"{val}\">")

    return sorted(refs), non_ref_parent


def discover_projects(root_dir: Path) -> dict[str, dict]:
    projects: dict[str, dict] = {}
    for child in sorted(root_dir.iterdir()):
        if not child.is_dir() or child.name in EXCLUDED_DIRS:
            continue
        csprojs = sorted(child.glob("*.csproj"))
        if not csprojs:
            continue
        if len(csprojs) > 1:
            raise RuntimeError(f"Multiple .csproj files in {child}: {csprojs}")
        csproj = csprojs[0]
        name = csproj.stem
        refs, parent_paths = parse_csproj(csproj)
        cs_files = 0
        cs_lines = 0
        for dirpath, dirnames, filenames in os.walk(child):
            dirnames[:] = sorted(d for d in dirnames if d not in EXCLUDED_DIRS)
            for fname in sorted(filenames):
                if fname.endswith(".cs"):
                    cs_files += 1
                    fpath = os.path.join(dirpath, fname)
                    with open(fpath, "rb") as fh:
                        cs_lines += sum(1 for _ in fh)
        projects[name] = {
            "name": name,
            "dir": child.name,
            "csproj": f"{child.name}/{csproj.name}",
            "refs": refs,
            "parent_paths": parent_paths,
            "cs_files": cs_files,
            "cs_lines": cs_lines,
        }
    return projects


def compute_closure(projects: dict[str, dict], seed: list[str]) -> tuple[list[str], list[str]]:
    missing = [s for s in seed if s not in projects]
    if missing:
        raise RuntimeError(f"Seed projects missing from directory: {missing}")

    visited: set[str] = set()
    stack = list(seed)
    while stack:
        cur = stack.pop()
        if cur in visited:
            continue
        visited.add(cur)
        for ref in projects[cur]["refs"]:
            if ref not in projects:
                raise RuntimeError(f"Broken ProjectReference: {cur} -> {ref} (not found)")
            if ref not in visited:
                stack.append(ref)

    closure = sorted(visited)
    extras = sorted(visited - set(seed))
    return closure, extras


def render_closure_md(
    projects: dict[str, dict],
    seed: list[str],
    closure: list[str],
    extras: list[str],
    commit: str | None = None,
    notes: str | None = None,
) -> str:
    seed_set = set(seed)
    reverse_deps: dict[str, list[str]] = {n: [] for n in closure}
    for n in closure:
        for ref in projects[n]["refs"]:
            if ref in reverse_deps:
                reverse_deps[ref].append(n)

    seed_lines = sum(projects[n]["cs_lines"] for n in seed)
    seed_files = sum(projects[n]["cs_files"] for n in seed)
    closure_lines = sum(projects[n]["cs_lines"] for n in closure)
    closure_files = sum(projects[n]["cs_files"] for n in closure)

    lines = [
        "# CodeAlta Upstream Dependency Closure",
        "",
        "> Machine-generated by `scripts/check-closure.py`. Do not edit by hand.",
        "",
    ]
    if commit:
        lines.extend([f"- **Upstream commit:** `{commit}`", ""])
    lines.extend(
        [
            "## Summary",
            "",
            "| Metric | Count |",
            "|---|---:|",
            f"| Proposed seed projects | {len(seed)} |",
            f"| Transitive closure projects | {len(closure)} |",
            f"| Extra projects added by closure | {len(extras)} |",
            f"| C# files (proposed {len(seed)}) | {seed_files:,} |",
            f"| Physical C# lines (proposed {len(seed)}) | {seed_lines:,} |",
            f"| C# files (closure {len(closure)}) | {closure_files:,} |",
            f"| Physical C# lines (closure {len(closure)}) | {closure_lines:,} |",
            "",
            "**Line counting method:** total physical lines across all `*.cs` files inside each project directory "
            "(excluding `bin/`, `obj/`, and `node_modules/`), **including generated code, comments, and blank lines** "
            "(binary line count via `sum(1 for _ in fh)`).",
            "",
            "## Why Each of the 7 Extra Projects Is Included (Pre-Reduction)",
            "",
            "Packets **C08a–C08f** reduce this 37-project unchanged closure down to 28 runtime libraries + 3 dev tools.",
            "",
            "| Project | Direct Dependents in Closure | C# Files | Physical Lines | Disposition in C08a–C08f |",
            "|---|---|---:|---:|---|",
        ]
    )
    for e in extras:
        p = projects[e]
        deps = ", ".join(f"`{d}`" for d in sorted(reverse_deps[e]))
        reason = EXTRA_REASONS.get(e, "Transitive `<ProjectReference>` dependency.")
        lines.append(f"| `{e}` | {deps} | {p['cs_files']:,} | {p['cs_lines']:,} | {reason} |")

    lines.extend(
        [
            "",
            f"## Full {len(closure)}-Project Closure Table",
            "",
            "| Project | Role | C# Files | Physical Lines | Direct `<ProjectReference>`s |",
            "|---|---|---:|---:|---|",
        ]
    )
    for n in closure:
        p = projects[n]
        role = "Proposed" if n in seed_set else "Closure extra"
        refs = ", ".join(f"`{r}`" for r in p["refs"]) if p["refs"] else "*(none)*"
        lines.append(f"| `{n}` | {role} | {p['cs_files']:,} | {p['cs_lines']:,} | {refs} |")

    parent_hits = [(n, projects[n]["parent_paths"]) for n in closure if projects[n]["parent_paths"]]
    lines.extend(["", "## External File References (Outside Project Directory)", ""])
    if not parent_hits:
        lines.append("None. All 37 `.csproj` files are self-contained inside their project directories (only `<ProjectReference>` elements use `..`).")
    else:
        for n, hits in parent_hits:
            lines.append(f"- `{n}`: {', '.join(hits)}")

    if notes:
        lines.extend(["", "## Build & NuGet Compatibility Notes", "", notes.strip()])

    lines.append("")
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "root",
        nargs="?",
        default="src/upstream/codealta",
        help="Directory containing CodeAlta project folders (default: src/upstream/codealta)",
    )
    parser.add_argument("--commit", default=None, help="Upstream commit SHA to record in CLOSURE.md")
    parser.add_argument("--write-closure-md", default=None, help="Write CLOSURE.md to this path")
    parser.add_argument("--notes-file", default=None, help="Optional markdown file appended under Build Notes")
    parser.add_argument("--json", action="store_true", help="Print machine-readable JSON summary")
    parser.add_argument("--verify", action="store_true", help="Fail if root does not exactly equal the 37-project closure")
    args = parser.parse_args()

    root = Path(args.root)
    if not root.is_dir():
        print(f"ERROR: directory not found: {root}", file=sys.stderr)
        return 1

    projects = discover_projects(root)
    closure, extras = compute_closure(projects, PROPOSED_30)
    all_present = sorted(projects.keys())
    unreferenced = sorted(set(all_present) - set(closure))

    seed_lines = sum(projects[n]["cs_lines"] for n in PROPOSED_30)
    closure_lines = sum(projects[n]["cs_lines"] for n in closure)
    seed_files = sum(projects[n]["cs_files"] for n in PROPOSED_30)
    closure_files = sum(projects[n]["cs_files"] for n in closure)

    if args.write_closure_md:
        notes = Path(args.notes_file).read_text(encoding="utf-8") if args.notes_file else None
        md = render_closure_md(projects, PROPOSED_30, closure, extras, commit=args.commit, notes=notes)
        Path(args.write_closure_md).write_text(md, encoding="utf-8")

    if args.json:
        print(
            json.dumps(
                {
                    "root": str(root),
                    "counting_method": "total physical lines in *.cs files incl. generated, comments, and blanks (excl. bin/obj/node_modules)",
                    "proposed_count": len(PROPOSED_30),
                    "closure_count": len(closure),
                    "extras": extras,
                    "unreferenced": unreferenced,
                    "proposed_cs_files": seed_files,
                    "proposed_cs_lines": seed_lines,
                    "closure_cs_files": closure_files,
                    "closure_cs_lines": closure_lines,
                    "projects": closure,
                },
                indent=2,
            )
        )
    else:
        print(f"Root: {root}")
        print("Counting method: total physical *.cs lines incl. generated, comments, and blanks (excl. bin/obj/node_modules)")
        print(f"Proposed projects: {len(PROPOSED_30)} ({seed_files:,} files, {seed_lines:,} physical lines)")
        print(f"Closure projects:  {len(closure)} ({closure_files:,} files, {closure_lines:,} physical lines)")
        print(f"Extra ({len(extras)}): {', '.join(extras)}")
        if unreferenced:
            print(f"Unreferenced projects in root ({len(unreferenced)}): {', '.join(unreferenced)}")

    if args.verify and unreferenced:
        print(f"ERROR: root contains unreferenced projects outside closure: {unreferenced}", file=sys.stderr)
        return 2

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
