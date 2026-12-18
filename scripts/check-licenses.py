#!/usr/bin/env python3
"""Check docs/licenses-inventory.json for disallowed licenses in redistributables.

Blocks GPL, AGPL, PolyForm, SSPL, and noncommercial (CC-BY-NC) licenses in any
redistributed component. Every redistributable entry must carry a license: either a
declared SPDX field (licenseExpression, license, ...) or a resolvedLicense backed by
licenseFile/licenseEvidence (NuGet packages that ship the license as a file).
Uses Python 3.11+ standard library only (including tomllib).
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import tomllib  # noqa: F401 - stdlib-only check; also supports optional TOML policy files
from pathlib import Path
from typing import Any

# Blocked license patterns (case-insensitive).
# Uses word boundaries so LGPL is not conflated with GPL while blocking all
# GPL, AGPL, Affero, PolyForm (including PolyForm-NC), and SSPL variants.
BLOCKED_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("AGPL", re.compile(r"\bAGPL(?:[-_.\s]?v?\d(?:\.\d)?)?(?:-only|-or-later|\+)?\b", re.IGNORECASE)),
    ("AGPL", re.compile(r"\bGNU\s+Affero\s+General\s+Public\s+License\b", re.IGNORECASE)),
    ("GPL", re.compile(r"\bGPL(?:[-_.\s]?v?\d(?:\.\d)?)?(?:-only|-or-later|\+)?\b", re.IGNORECASE)),
    ("GPL", re.compile(r"\bGNU\s+General\s+Public\s+License\b", re.IGNORECASE)),
    ("PolyForm", re.compile(r"\bPolyForm(?:[-_.\s][A-Za-z0-9._-]+)*\b", re.IGNORECASE)),
    ("SSPL", re.compile(r"\bSSPL(?:[-_.\s]?v?\d(?:\.\d)?)?\b", re.IGNORECASE)),
    ("SSPL", re.compile(r"\bServer\s+Side\s+Public\s+License\b", re.IGNORECASE)),
    ("NonCommercial", re.compile(r"\bCC-BY(?:-SA)?-NC\b", re.IGNORECASE)),
    ("NonCommercial", re.compile(r"\bNon-?Commercial\b", re.IGNORECASE)),
]

NON_REDISTRIBUTABLE_VALUES = {
    "operator-installed",
    "operator_installed",
    "operator-only",
    "operator_only",
    "non-redistributable",
    "non_redistributable",
    "not-redistributed",
    "not_redistributed",
    "external",
    "dev-only",
    "dev_only",
    "test-only",
    "test_only",
    "build-only",
    "build_only",
    "ideas-only",
    "ideas_only",
    "reference-only",
    "reference_only",
    "none",
    "false",
}

CONTAINER_KEYS = (
    "entries",
    "components",
    "packages",
    "dependencies",
    "items",
    "inventory",
)

SECTION_KEYS = (
    "nuget",
    "native",
    "js",
    "javascript",
    "oci",
    "vendor",
    "cli",
    "upstream",
)


def _strip_outer_parens(expr: str) -> str:
    s = expr.strip()
    while s.startswith("(") and s.endswith(")"):
        depth = 0
        balanced = True
        for i, ch in enumerate(s):
            if ch == "(":
                depth += 1
            elif ch == ")":
                depth -= 1
                if depth == 0 and i < len(s) - 1:
                    balanced = False
                    break
        if balanced and depth == 0:
            s = s[1:-1].strip()
        else:
            break
    return s


def _split_top_level(expr: str, operator: str) -> list[str]:
    """Split an SPDX-style expression on top-level OR / AND keywords."""
    parts: list[str] = []
    depth = 0
    buf: list[str] = []
    i = 0
    n = len(expr)
    op_upper = operator.upper()
    op_len = len(op_upper)

    while i < n:
        ch = expr[i]
        if ch == "(":
            depth += 1
            buf.append(ch)
            i += 1
            continue
        if ch == ")":
            depth = max(0, depth - 1)
            buf.append(ch)
            i += 1
            continue
        if depth == 0 and expr[i : i + op_len].upper() == op_upper:
            before_ok = i == 0 or expr[i - 1].isspace() or expr[i - 1] == ")"
            after_idx = i + op_len
            after_ok = after_idx == n or expr[after_idx].isspace() or expr[after_idx] == "("
            if before_ok and after_ok:
                part = "".join(buf).strip()
                if part:
                    parts.append(part)
                buf = []
                i = after_idx
                continue
        buf.append(ch)
        i += 1

    tail = "".join(buf).strip()
    if tail:
        parts.append(tail)
    return parts


def _blocked_reasons_in_expr(expr: str) -> list[str]:
    """Return blocked license families if the expression cannot be satisfied without one.

    Handles SPDX OR (permissive alternative satisfies compliance) and AND (all
    terms must be compliant).
    """
    cleaned = _strip_outer_parens(expr)
    if not cleaned:
        return ["MISSING_OR_EMPTY"]

    or_branches = _split_top_level(cleaned, "OR")
    if len(or_branches) > 1:
        branch_reasons = [_blocked_reasons_in_expr(branch) for branch in or_branches]
        # If any OR alternative is completely clean, the recipient may elect it.
        if any(not reasons for reasons in branch_reasons):
            return []
        merged: list[str] = []
        for reasons in branch_reasons:
            for r in reasons:
                if r not in merged:
                    merged.append(r)
        return merged

    and_terms = _split_top_level(cleaned, "AND")
    if len(and_terms) > 1:
        merged = []
        for term in and_terms:
            for r in _blocked_reasons_in_expr(term):
                if r not in merged:
                    merged.append(r)
        return merged

    hits: list[str] = []
    for family, pattern in BLOCKED_PATTERNS:
        if pattern.search(cleaned) and family not in hits:
            hits.append(family)
    return hits


def _is_redistributable(entry: dict[str, Any]) -> bool:
    for bool_key in ("redistributable", "redistributed", "shipped", "bundled"):
        if bool_key in entry and isinstance(entry[bool_key], bool):
            return entry[bool_key]

    for str_key in ("distribution", "redistribution", "scope", "usage", "mode"):
        val = entry.get(str_key)
        if isinstance(val, str):
            norm = val.strip().lower()
            if norm in NON_REDISTRIBUTABLE_VALUES:
                return False

    # Fail closed: entries without an explicit non-redistributable marker are treated as redistributed.
    return True


def _extract_entries(data: Any) -> list[tuple[str, dict[str, Any]]]:
    entries: list[tuple[str, dict[str, Any]]] = []

    if isinstance(data, list):
        for idx, item in enumerate(data):
            if isinstance(item, dict):
                entries.append((f"[{idx}]", item))
        return entries

    if not isinstance(data, dict):
        raise ValueError(f"Expected JSON object or array at top level, got {type(data).__name__}")

    found_structured = False
    for key in CONTAINER_KEYS:
        val = data.get(key)
        if isinstance(val, list):
            found_structured = True
            for idx, item in enumerate(val):
                if isinstance(item, dict):
                    entries.append((f"{key}[{idx}]", item))

    for key in SECTION_KEYS:
        val = data.get(key)
        if isinstance(val, list):
            found_structured = True
            for idx, item in enumerate(val):
                if isinstance(item, dict):
                    entries.append((f"{key}[{idx}]", item))
        elif isinstance(val, dict):
            found_structured = True
            for sub_name, sub_item in val.items():
                if isinstance(sub_item, dict):
                    merged = {"name": sub_name, **sub_item}
                    entries.append((f"{key}.{sub_name}", merged))

    if not found_structured:
        for key, val in data.items():
            if isinstance(val, list) and all(isinstance(x, dict) for x in val):
                for idx, item in enumerate(val):
                    entries.append((f"{key}[{idx}]", item))

    return entries


def _extract_name(entry: dict[str, Any], fallback: str) -> str:
    for key in ("name", "component", "package", "id"):
        val = entry.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return fallback


# Fields that carry a declared license (SPDX expression or free text). Every
# populated field is checked, so a permissive expression cannot mask a blocked
# resolved license (or vice versa).
DECLARED_LICENSE_KEYS = ("license", "spdx", "spdx_id", "spdxId", "licenseExpression", "licenses")

# License resolved from a bundled license file (NuGet <license type="file">),
# as written by scripts/generate-notices.py. Only accepted alongside evidence.
RESOLVED_LICENSE_KEY = "resolvedLicense"
RESOLVED_EVIDENCE_KEYS = ("licenseFile", "licenseEvidence")


def _string_values(val: Any) -> list[str]:
    if isinstance(val, str):
        return [val.strip()] if val.strip() else []
    if isinstance(val, list):
        return [str(x).strip() for x in val if x is not None and str(x).strip()]
    return []


def _has_text(entry: dict[str, Any], key: str) -> bool:
    val = entry.get(key)
    return isinstance(val, str) and bool(val.strip())


def _extract_licenses(entry: dict[str, Any]) -> tuple[list[str], list[str]]:
    """Return (licenses_to_check, problems).

    Collects every declared license field plus ``resolvedLicense``. A
    ``resolvedLicense`` with no declared expression (license shipped as a file)
    is accepted only when ``licenseFile`` or ``licenseEvidence`` records where
    it came from.
    """
    licenses: list[str] = []
    for key in DECLARED_LICENSE_KEYS:
        for lic in _string_values(entry.get(key)):
            if lic not in licenses:
                licenses.append(lic)

    problems: list[str] = []
    resolved = _string_values(entry.get(RESOLVED_LICENSE_KEY))
    if resolved and not licenses and not any(_has_text(entry, k) for k in RESOLVED_EVIDENCE_KEYS):
        problems.append(
            f"'{RESOLVED_LICENSE_KEY}' has no declared expression and no "
            f"{'/'.join(RESOLVED_EVIDENCE_KEYS)} evidence"
        )
    for lic in resolved:
        if lic not in licenses:
            licenses.append(lic)
    return licenses, problems


def check_inventory(inventory_path: Path, require_inventory: bool = False) -> int:
    if not inventory_path.exists():
        msg = (
            f"check-licenses: {inventory_path} not found yet "
            "(generated/populated by packet C07d)."
        )
        if require_inventory:
            print(f"ERROR: {msg}", file=sys.stderr)
            return 1
        print(f"{msg} Skipping inventory check.")
        return 0

    try:
        raw = inventory_path.read_text(encoding="utf-8")
        if inventory_path.suffix.lower() == ".toml":
            data = tomllib.loads(raw)
        else:
            data = json.loads(raw)
    except Exception as exc:  # noqa: BLE001
        print(f"ERROR: failed to parse {inventory_path}: {exc}", file=sys.stderr)
        return 1

    try:
        entries = _extract_entries(data)
    except ValueError as exc:
        print(f"ERROR: invalid inventory format in {inventory_path}: {exc}", file=sys.stderr)
        return 1

    redistributed_count = 0
    violations: list[str] = []

    for loc, entry in entries:
        name = _extract_name(entry, loc)
        if not _is_redistributable(entry):
            continue

        redistributed_count += 1
        if entry.get("disallowed") is True:
            violations.append(f"{name} ({loc}): flagged disallowed=true in redistributable entry")

        licenses, problems = _extract_licenses(entry)
        for problem in problems:
            violations.append(f"{name} ({loc}): {problem}")
        if not licenses:
            violations.append(
                f"{name} ({loc}): missing or empty license field in redistributable entry"
            )
            continue

        for lic in licenses:
            if lic.upper() in {"UNKNOWN", "TBD", "TODO", "NONE", "UNSPECIFIED"}:
                violations.append(
                    f"{name} ({loc}): unresolved license '{lic}' in redistributable entry"
                )
                continue
            blocked = _blocked_reasons_in_expr(lic)
            if blocked:
                families = ", ".join(blocked)
                violations.append(
                    f"{name} ({loc}): blocked license family [{families}] in '{lic}'"
                )

    if violations:
        print(
            f"ERROR: check-licenses found {len(violations)} violation(s) in {inventory_path}:",
            file=sys.stderr,
        )
        for v in violations:
            print(f"  - {v}", file=sys.stderr)
        return 1

    print(
        f"check-licenses: OK ({inventory_path}: {len(entries)} entries, "
        f"{redistributed_count} redistributable, 0 blocked)"
    )
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=(
            "Validate docs/licenses-inventory.json and block GPL/AGPL/PolyForm/SSPL "
            "licenses in redistributables."
        )
    )
    parser.add_argument(
        "--inventory",
        type=Path,
        default=Path("docs/licenses-inventory.json"),
        help="Path to license inventory JSON/TOML file (default: docs/licenses-inventory.json)",
    )
    parser.add_argument(
        "--require-inventory",
        action="store_true",
        help="Exit non-zero if the inventory file does not exist yet",
    )
    args = parser.parse_args(argv)
    return check_inventory(args.inventory, require_inventory=args.require_inventory)


if __name__ == "__main__":
    raise SystemExit(main())
