#!/usr/bin/env python3
"""Verify the trimmed CodeAlta upstream harvest: exactly 28 runtime libraries + 3 dev tools.

Checks (all run on every invocation; exit 2 on any failure):
  1. Every one of the 31 kept projects exists (one .csproj per project directory).
  2. No other project directory exists (in particular none of the 6 removed projects).
  3. The transitive <ProjectReference> closure of the 31 kept projects is exactly those 31,
     and the closure of the 28 runtime libraries stays inside the runtime set (no runtime
     library depends on a dev tool).
  4. CodeAlta.Upstream.slnx lists exactly the 31 kept .csproj files.
  5. No kept .csproj names a removed project in <ProjectReference> or <InternalsVisibleTo>.
  6. No kept .csproj reaches outside its project directory except through <ProjectReference>.

Counting method:
  Physical C# lines = total newline-terminated (or final non-empty) lines across all *.cs
  files inside each project directory, excluding bin/, obj/, and node_modules/.
  Generated code, comments, and blank lines are ALL INCLUDED.
"""

from __future__ import annotations

import argparse
import difflib
import json
import os
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_ROOT = REPO_ROOT / "src" / "upstream" / "codealta"
SOLUTION_NAME = "CodeAlta.Upstream.slnx"
EXCLUDED_DIRS = {"bin", "obj", "node_modules"}

RUNTIME_28 = [
    "CodeAlta.Acp",
    "CodeAlta.Agent",
    "CodeAlta.Agent.Anthropic",
    "CodeAlta.Agent.Claude",
    "CodeAlta.Agent.GoogleGenAI",
    "CodeAlta.Agent.Mistral",
    "CodeAlta.Agent.OpenAI",
    "CodeAlta.Agent.Xai",
    "CodeAlta.Artifacts",
    "CodeAlta.Artifacts.Format",
    "CodeAlta.Browser",
    "CodeAlta.Catalog",
    "CodeAlta.CodeMode",
    "CodeAlta.CodexAppServer",
    "CodeAlta.Core",
    "CodeAlta.Credentials",
    "CodeAlta.Fleet.Protocol",
    "CodeAlta.Hosting",
    "CodeAlta.NativeEngines",
    "CodeAlta.Orchestration",
    "CodeAlta.Plugin.Browser",
    "CodeAlta.Plugin.CodexCli",
    "CodeAlta.Plugin.Git",
    "CodeAlta.Plugin.Mcp",
    "CodeAlta.Plugin.Statistics",
    "CodeAlta.Plugins",
    "CodeAlta.Plugins.Abstractions",
    "CodeAlta.Search",
]

DEV_TOOLS_3 = [
    "CodeAlta.Acp.Generator",
    "CodeAlta.CodexAppServer.Generator",
    "CodeAlta.Agent.ModelsDev.Updater",
]

KEPT_31 = sorted(RUNTIME_28 + DEV_TOOLS_3)

DEV_TOOL_PURPOSE = {
    "CodeAlta.Acp.Generator": "Regenerates the `CodeAlta.Acp` protocol types from the ACP schema.",
    "CodeAlta.CodexAppServer.Generator": "Regenerates the `CodeAlta.CodexAppServer` protocol types from the Codex app-server schema.",
    "CodeAlta.Agent.ModelsDev.Updater": "Refreshes the bundled models.dev catalog snapshot used by `CodeAlta.Agent`.",
}

# Removed from the unchanged 37-project closure (upstream 089bd434). Counts are the
# pre-removal figures recorded by the 37-project CLOSURE.md.
REMOVED_6: dict[str, dict[str, object]] = {
    "CodeAlta.Agent.Copilot": {
        "files": 18,
        "lines": 3824,
        "packet": "C08c",
        "disposition": "`CodeAlta.Hosting` no longer registers Copilot providers/accounts; directory deleted in U12e.",
    },
    "CodeAlta.Sandbox": {
        "files": 24,
        "lines": 5792,
        "packet": "C08f",
        "disposition": "`CodeAlta.Orchestration` uses `CapabilityNotSupported` stubs instead of local sandbox execution; directory deleted in U12e.",
    },
    "CodeAlta.Fleet": {
        "files": 141,
        "lines": 34989,
        "packet": "C08d",
        "disposition": "Fleet identity/move helpers extracted into `Noe.Upstream.Extract`; directory deleted in U12e.",
    },
    "CodeAlta.Fleet.Update": {
        "files": 26,
        "lines": 5241,
        "packet": "C08d",
        "disposition": "Only needed by `CodeAlta.Fleet`; directory deleted in U12e.",
    },
    "CodeAlta.ModelServers": {
        "files": 20,
        "lines": 7287,
        "packet": "C08d",
        "disposition": "Only needed by `CodeAlta.Fleet` and `CodeAlta.LiveTool`; directory deleted in U12e.",
    },
    "CodeAlta.LiveTool": {
        "files": 125,
        "lines": 46414,
        "packet": "C08d",
        "disposition": "LiveTool helpers extracted into `Noe.Upstream.Extract` (ask contracts live in `CodeAlta.Orchestration`); directory deleted in U12e.",
    },
}

BASELINE_37 = {"projects": 37, "files": 2321, "lines": 518068}

DEFAULT_NOTES = """\
- Built with root `Directory.Packages.props` (no `src/upstream/codealta/Directory.Packages.props` override) and `TreatWarningsAsErrors=true` from `src/upstream/codealta/Directory.Build.props`.
- Command: `./scripts/build-token.sh dotnet build src/upstream/codealta/CodeAlta.Upstream.slnx -c Release -m:2 -nodeReuse:false --nologo`
- Expected result: **0 Warning(s), 0 Error(s)**.
- `Microsoft.Copilot.SDK` and `Microsoft.Mxc.Sdk` are no longer referenced by any project after the trim; only their `Directory.Packages.props` pins remain (see `docs/licenses-inventory.json` advisories).
"""


def strip_ns(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def parse_csproj(csproj_path: Path) -> dict[str, list[str]]:
    """Return project references, InternalsVisibleTo targets, and non-reference parent paths."""
    root = ET.parse(csproj_path).getroot()
    proj_dir = csproj_path.parent
    refs: list[str] = []
    ivt: list[str] = []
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
            continue
        if tag == "InternalsVisibleTo":
            inc = elem.attrib.get("Include", "").strip()
            if inc:
                ivt.append(inc)
        for attr in ("Include", "Update", "Remove", "Project", "HintPath"):
            val = elem.attrib.get(attr, "")
            if ".." in val:
                non_ref_parent.append(f'<{tag} {attr}="{val}">')

    return {"refs": sorted(refs), "ivt": ivt, "parent_paths": non_ref_parent}


def discover_projects(root_dir: Path) -> tuple[dict[str, dict], list[str]]:
    projects: dict[str, dict] = {}
    errors: list[str] = []
    for child in sorted(root_dir.iterdir()):
        if not child.is_dir() or child.name in EXCLUDED_DIRS:
            continue
        csprojs = sorted(child.glob("*.csproj"))
        if not csprojs:
            continue
        if len(csprojs) > 1:
            errors.append(f"multiple .csproj files in {child.name}: {[c.name for c in csprojs]}")
            continue
        csproj = csprojs[0]
        name = csproj.stem
        if name != child.name:
            errors.append(f"project {csproj.name} does not match its directory {child.name}")
        parsed = parse_csproj(csproj)
        cs_files = 0
        cs_lines = 0
        for dirpath, dirnames, filenames in os.walk(child):
            dirnames[:] = sorted(d for d in dirnames if d not in EXCLUDED_DIRS)
            for fname in sorted(filenames):
                if fname.endswith(".cs"):
                    cs_files += 1
                    with open(os.path.join(dirpath, fname), "rb") as fh:
                        cs_lines += sum(1 for _ in fh)
        projects[name] = {
            "name": name,
            "dir": child.name,
            "csproj": f"{child.name}/{csproj.name}",
            **parsed,
            "cs_files": cs_files,
            "cs_lines": cs_lines,
        }
    return projects, errors


def compute_closure(projects: dict[str, dict], seed: list[str]) -> tuple[list[str], list[str]]:
    """Return (closure, broken_reference_messages) for the seed projects that exist."""
    visited: set[str] = set()
    broken: list[str] = []
    stack = [s for s in seed if s in projects]
    while stack:
        cur = stack.pop()
        if cur in visited:
            continue
        visited.add(cur)
        for ref in projects[cur]["refs"]:
            if ref not in projects:
                broken.append(f"broken <ProjectReference>: {cur} -> {ref} (project not found)")
            elif ref not in visited:
                stack.append(ref)
    return sorted(visited), sorted(set(broken))


def solution_projects(solution_path: Path) -> list[str]:
    root = ET.parse(solution_path).getroot()
    paths = []
    for elem in root.iter():
        if strip_ns(elem.tag) == "Project":
            path = elem.attrib.get("Path", "").replace("\\", "/").strip()
            if path:
                paths.append(path)
    return paths


def verify(root: Path, projects: dict[str, dict], discovery_errors: list[str]) -> list[str]:
    errors = list(discovery_errors)
    kept = set(KEPT_31)
    removed = set(REMOVED_6)

    # 1 + 2: exact project set on disk.
    for name in sorted(kept - projects.keys()):
        errors.append(f"kept project missing from {root}: {name}")
    for name in sorted(projects.keys() - kept):
        kind = "removed project still present" if name in removed else "unexpected project"
        errors.append(f"{kind}: {name}")
    for name in sorted(removed):
        if (root / name).exists():
            errors.append(f"removed project directory still exists: {root / name}")

    # 3: closure stays inside the kept set; runtime libraries never need dev tools.
    closure, broken = compute_closure(projects, KEPT_31)
    errors.extend(broken)
    for name in sorted(set(closure) - kept):
        errors.append(f"closure of the 31 kept projects pulls in {name}")
    runtime_closure, _ = compute_closure(projects, RUNTIME_28)
    for name in sorted(set(runtime_closure) - set(RUNTIME_28)):
        errors.append(f"runtime closure pulls in non-runtime project {name}")

    # 4: solution lists exactly the kept projects.
    solution_path = root / SOLUTION_NAME
    if not solution_path.is_file():
        errors.append(f"solution not found: {solution_path}")
    else:
        sln = solution_projects(solution_path)
        expected = sorted(f"{n}/{n}.csproj" for n in KEPT_31)
        for dup in sorted({p for p in sln if sln.count(p) > 1}):
            errors.append(f"{SOLUTION_NAME} lists {dup} more than once")
        for missing in sorted(set(expected) - set(sln)):
            errors.append(f"{SOLUTION_NAME} is missing {missing}")
        for extra in sorted(set(sln) - set(expected)):
            errors.append(f"{SOLUTION_NAME} lists non-kept project {extra}")

    # 5 + 6: no stale references to removed projects; no files outside project dirs.
    for name in sorted(kept & projects.keys()):
        p = projects[name]
        for ref in p["refs"]:
            if ref in removed:
                errors.append(f"{name} has <ProjectReference> to removed project {ref}")
        for target in p["ivt"]:
            if target in removed:
                errors.append(f"{name} has stale <InternalsVisibleTo Include=\"{target}\" />")
        for hit in p["parent_paths"]:
            errors.append(f"{name} references a file outside its project directory: {hit}")

    return errors


def render_closure_md(projects: dict[str, dict], commit: str | None, notes: str | None) -> str:
    kept = [n for n in KEPT_31 if n in projects]
    reverse_deps: dict[str, list[str]] = {n: [] for n in kept}
    for n in kept:
        for ref in projects[n]["refs"]:
            if ref in reverse_deps:
                reverse_deps[ref].append(n)

    def totals(names: list[str]) -> tuple[int, int]:
        return (
            sum(projects[n]["cs_files"] for n in names if n in projects),
            sum(projects[n]["cs_lines"] for n in names if n in projects),
        )

    rt_files, rt_lines = totals(RUNTIME_28)
    dev_files, dev_lines = totals(DEV_TOOLS_3)
    all_files, all_lines = totals(KEPT_31)
    rm_files = sum(int(v["files"]) for v in REMOVED_6.values())
    rm_lines = sum(int(v["lines"]) for v in REMOVED_6.values())

    def refs_cell(n: str) -> str:
        refs = projects[n]["refs"]
        return ", ".join(f"`{r}`" for r in refs) if refs else "*(none)*"

    def dependents_cell(n: str) -> str:
        deps = sorted(reverse_deps[n])
        return ", ".join(f"`{d}`" for d in deps) if deps else "*(none)*"

    lines = [
        "# CodeAlta Upstream Dependency Closure",
        "",
        "> Machine-generated by `scripts/check-closure.py --write-closure-md src/upstream/codealta/CLOSURE.md`. Do not edit by hand.",
        "",
    ]
    if commit:
        lines.extend([f"- **Upstream commit:** `{commit}`", ""])
    lines.extend(
        [
            "## Summary",
            "",
            f"The unchanged {BASELINE_37['projects']}-project harvest was trimmed by packets **C08a–C08f** and **U12e** "
            f"to **{len(RUNTIME_28)} runtime libraries + {len(DEV_TOOLS_3)} dev tools = {len(KEPT_31)} projects**. "
            "Every project's transitive `<ProjectReference>` closure stays inside this set, and "
            f"`{SOLUTION_NAME}` lists exactly these {len(KEPT_31)} projects.",
            "",
            "| Metric | Projects | C# Files | Physical C# Lines |",
            "|---|---:|---:|---:|",
            f"| Runtime libraries | {len(RUNTIME_28)} | {rt_files:,} | {rt_lines:,} |",
            f"| Dev tools | {len(DEV_TOOLS_3)} | {dev_files:,} | {dev_lines:,} |",
            f"| **Trimmed closure (total)** | **{len(KEPT_31)}** | **{all_files:,}** | **{all_lines:,}** |",
            f"| Removed projects (pre-removal counts) | {len(REMOVED_6)} | {rm_files:,} | {rm_lines:,} |",
            f"| Unchanged baseline closure | {BASELINE_37['projects']} | {BASELINE_37['files']:,} | {BASELINE_37['lines']:,} |",
            "",
            "**Line counting method:** total physical lines across all `*.cs` files inside each project directory "
            "(excluding `bin/`, `obj/`, and `node_modules/`), **including generated code, comments, and blank lines** "
            "(binary line count via `sum(1 for _ in fh)`). Kept-project counts include Noe edits (see each project's "
            "`NOE-CHANGES.md`), so they differ from the unchanged baseline.",
            "",
            f"## Runtime Libraries ({len(RUNTIME_28)})",
            "",
            "| Project | C# Files | Physical Lines | Direct `<ProjectReference>`s | Direct Dependents |",
            "|---|---:|---:|---|---|",
        ]
    )
    for n in sorted(RUNTIME_28):
        if n not in projects:
            continue
        p = projects[n]
        lines.append(f"| `{n}` | {p['cs_files']:,} | {p['cs_lines']:,} | {refs_cell(n)} | {dependents_cell(n)} |")

    lines.extend(
        [
            "",
            f"## Dev Tools ({len(DEV_TOOLS_3)})",
            "",
            "Build-time generators/updaters. They are built by the solution but are not referenced by any runtime library.",
            "",
            "| Project | C# Files | Physical Lines | Direct `<ProjectReference>`s | Purpose |",
            "|---|---:|---:|---|---|",
        ]
    )
    for n in sorted(DEV_TOOLS_3):
        if n not in projects:
            continue
        p = projects[n]
        lines.append(f"| `{n}` | {p['cs_files']:,} | {p['cs_lines']:,} | {refs_cell(n)} | {DEV_TOOL_PURPOSE[n]} |")

    lines.extend(
        [
            "",
            f"## Removed Projects ({len(REMOVED_6)})",
            "",
            f"Removed from the unchanged {BASELINE_37['projects']}-project closure. File and line counts are the pre-removal figures. "
            "`scripts/check-closure.py` fails if any of these directories reappears or if a kept `.csproj` still names one in "
            "`<ProjectReference>` or `<InternalsVisibleTo>`.",
            "",
            "| Project | C# Files | Physical Lines | Packet | Disposition |",
            "|---|---:|---:|---|---|",
        ]
    )
    for n in sorted(REMOVED_6):
        v = REMOVED_6[n]
        lines.append(f"| `{n}` | {int(v['files']):,} | {int(v['lines']):,} | **{v['packet']}** | {v['disposition']} |")

    lines.extend(
        [
            "",
            "## Verification",
            "",
            "`python3 scripts/check-closure.py` (run by CI) exits non-zero unless all of these hold:",
            "",
            f"1. All {len(KEPT_31)} kept projects exist, one `.csproj` per directory, and no other project directory exists.",
            f"2. The `<ProjectReference>` closure of the {len(KEPT_31)} kept projects is exactly those {len(KEPT_31)}; "
            f"the closure of the {len(RUNTIME_28)} runtime libraries contains no dev tool.",
            f"3. `{SOLUTION_NAME}` lists exactly the {len(KEPT_31)} kept `.csproj` files.",
            "4. No kept `.csproj` names a removed project in `<ProjectReference>` or `<InternalsVisibleTo>`.",
            "5. No kept `.csproj` references a file outside its project directory except via `<ProjectReference>`.",
        ]
    )

    if notes:
        lines.extend(["", "## Build & NuGet Compatibility Notes", "", notes.strip()])

    lines.append("")
    return "\n".join(lines)


def read_upstream_commit(root: Path) -> str | None:
    upstream = root / "UPSTREAM.json"
    if not upstream.is_file():
        return None
    try:
        commit = json.loads(upstream.read_text(encoding="utf-8")).get("commit")
    except (OSError, ValueError):
        return None
    return commit if isinstance(commit, str) and commit else None


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument(
        "root",
        nargs="?",
        default=str(DEFAULT_ROOT),
        help="Directory containing CodeAlta project folders (default: src/upstream/codealta)",
    )
    parser.add_argument("--commit", default=None, help="Upstream commit SHA for CLOSURE.md (default: UPSTREAM.json commit)")
    parser.add_argument("--notes-file", default=None, help="Markdown appended under Build Notes (default: built-in notes)")
    parser.add_argument("--write-closure-md", default=None, metavar="PATH", help="Write CLOSURE.md to PATH")
    parser.add_argument(
        "--check-closure-md",
        default=None,
        metavar="PATH",
        help="Fail if PATH differs from the CLOSURE.md this script would generate",
    )
    parser.add_argument("--json", action="store_true", help="Print a machine-readable JSON summary")
    parser.add_argument(
        "--verify",
        action="store_true",
        help="Accepted for compatibility; verification always runs",
    )
    args = parser.parse_args()

    root = Path(args.root)
    if not root.is_dir():
        print(f"ERROR: directory not found: {root}", file=sys.stderr)
        return 1

    projects, discovery_errors = discover_projects(root)
    errors = verify(root, projects, discovery_errors)

    commit = args.commit or read_upstream_commit(root)
    notes = Path(args.notes_file).read_text(encoding="utf-8") if args.notes_file else DEFAULT_NOTES
    rendered = render_closure_md(projects, commit, notes)

    if args.write_closure_md:
        Path(args.write_closure_md).write_text(rendered, encoding="utf-8")
        print(f"Wrote {args.write_closure_md}")

    if args.check_closure_md:
        target = Path(args.check_closure_md)
        existing = target.read_text(encoding="utf-8") if target.is_file() else ""
        if existing != rendered:
            sys.stderr.writelines(
                difflib.unified_diff(
                    existing.splitlines(keepends=True),
                    rendered.splitlines(keepends=True),
                    fromfile=str(target),
                    tofile=f"{target} (generated)",
                )
            )
            errors.append(f"{target} is stale; re-run with --write-closure-md {target}")

    kept_present = [n for n in KEPT_31 if n in projects]
    files = sum(projects[n]["cs_files"] for n in kept_present)
    lines = sum(projects[n]["cs_lines"] for n in kept_present)

    if args.json:
        print(
            json.dumps(
                {
                    "root": str(root),
                    "counting_method": "total physical lines in *.cs files incl. generated, comments, and blanks (excl. bin/obj/node_modules)",
                    "runtime_count": len(RUNTIME_28),
                    "dev_tool_count": len(DEV_TOOLS_3),
                    "project_count": len(kept_present),
                    "cs_files": files,
                    "cs_lines": lines,
                    "runtime": sorted(RUNTIME_28),
                    "dev_tools": sorted(DEV_TOOLS_3),
                    "removed": sorted(REMOVED_6),
                    "errors": errors,
                },
                indent=2,
            )
        )
    else:
        print(f"Root: {root}")
        print(
            f"Kept projects: {len(kept_present)}/{len(KEPT_31)} "
            f"({len(RUNTIME_28)} runtime + {len(DEV_TOOLS_3)} dev tools; {files:,} files, {lines:,} physical lines)"
        )
        print(f"Removed projects: {len(REMOVED_6)} ({', '.join(sorted(REMOVED_6))})")

    if errors:
        print(f"ERROR: check-closure found {len(errors)} problem(s):", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 2

    print(f"check-closure: OK ({len(KEPT_31)} projects = {len(RUNTIME_28)} runtime + {len(DEV_TOOLS_3)} dev tools)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
