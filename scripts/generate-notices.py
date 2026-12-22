#!/usr/bin/env python3
"""License inventory manager, validator, and deterministic THIRD_PARTY_NOTICES.md generator.

Owned by packet C07d; invoked by packaging packet U12e and CI check T13.

Usage:
  python3 scripts/generate-notices.py --validate
  python3 scripts/generate-notices.py --check
  python3 scripts/generate-notices.py --write
  python3 scripts/generate-notices.py --stdout
  python3 scripts/generate-notices.py --refresh [--allow-network]
"""

from __future__ import annotations

import argparse
import concurrent.futures
import difflib
import glob
import hashlib
import io
import json
import os
import re
import sys
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from collections import Counter
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_INVENTORY = REPO_ROOT / "docs" / "licenses-inventory.json"
DEFAULT_PACKAGES_PROPS = REPO_ROOT / "Directory.Packages.props"
DEFAULT_OUTPUT = REPO_ROOT / "THIRD_PARTY_NOTICES.md"

REQUIRED_VENDORED_REPOS = {
    "CodeAlta",
    "codealta-factory",
    "t3code",
    "vmbridge",
}

REQUIRED_JS_ASSETS = {
    "monaco-editor",
    "wterm-core-wasm",
    "wterm-dom",
}

REQUIRED_OPERATOR_CLIS = {
    "claude-code",
    "codex",
    "opencode",
    "pi",
    "agy",
    "netbird",
}

DISALLOWED_LICENSE_RE = re.compile(
    r"(?<![A-Z0-9])("
    r"A?L?GPL|GPLv\d|AGPLv\d|LGPLv\d|SSPL|BSL|BUSL|POLYFORM|NONCOMMERCIAL|"
    r"PROPRIETARY|COMMERCIAL|CC-BY-SA|CC-BY-NC|EPL|MPL|CDDL|EUPL|CPAL|"
    r"OSL|RPL|SLEEPYCAT|COMMONS-CLAUSE|NOASSERTION"
    r")(?![A-Z0-9])|-NC(?:-|$)|-SA(?:-|$)",
    re.IGNORECASE,
)

# Known non-SPDX <license type="file"> packages verified against their bundled license texts.
KNOWN_FILE_LICENSES: dict[str, dict[str, Any]] = {
    "JsonPointer.Net": {
        "resolvedLicense": "MIT",
        "licenseClassification": "permissive-with-osmf-binary-eula",
        "licenseEvidence": "Bundled OSMFEULA.txt states source and redistribution are licensed under MIT",
        "advisory": (
            "Bundled OSMFEULA.txt attaches an Open Source Maintenance Fee to pre-compiled "
            "NuGet binary releases for revenue-generating users with >= US$10,000 annual gross "
            "revenue. Source code and redistribution remain MIT (Sections 3-4); commercial "
            "operators may pay the OSMF, self-compile from MIT source, or substitute an MIT-only package."
        ),
    },
    "JsonSchema.Net": {
        "resolvedLicense": "MIT",
        "licenseClassification": "permissive-with-osmf-binary-eula",
        "licenseEvidence": "Bundled OSMFEULA.txt states source and redistribution are licensed under MIT",
        "advisory": (
            "Bundled OSMFEULA.txt attaches an Open Source Maintenance Fee to pre-compiled "
            "NuGet binary releases for revenue-generating users with >= US$10,000 annual gross "
            "revenue. Source code and redistribution remain MIT (Sections 3-4); commercial "
            "operators may pay the OSMF, self-compile from MIT source, or substitute an MIT-only package."
        ),
    },
    "Isopoh.Cryptography.Argon2": {
        "resolvedLicense": "CC-BY-4.0",
        "licenseClassification": "permissive-attribution",
        "licenseEvidence": "Bundled LICENSE file: Creative Commons Attribution 4.0 International (http://creativecommons.org/licenses/by/4.0/)",
        "advisory": (
            "Package LICENSE file is CC-BY-4.0 (not MIT as earlier placeholder notes listed). "
            "Permissive and commercial-use allowed, with mandatory attribution satisfied by THIRD_PARTY_NOTICES.md."
        ),
    },
    "Microsoft.ML.OnnxRuntime.Managed": {
        "resolvedLicense": "MIT",
        "licenseClassification": "permissive",
        "licenseEvidence": "Bundled LICENSE.txt (Copyright (c) Microsoft Corporation, MIT License)",
    },
}

TEMP_PACKAGE_ADVISORIES: dict[str, tuple[str, str]] = {}

DEV_AND_TEST_PACKAGES: dict[str, str] = {
    "Microsoft.EntityFrameworkCore.Design": "dev-tool",
    "Microsoft.AspNetCore.Mvc.Testing": "testing",
    "Microsoft.Extensions.TimeProvider.Testing": "testing",
    "NJsonSchema.CodeGeneration.CSharp": "dev-tool",
    "MinVer": "dev-tool",
    "Microsoft.NET.Test.Sdk": "testing",
    "MSTest": "testing",
    "xunit": "testing",
    "xunit.runner.visualstudio": "testing",
    "FsCheck": "testing",
    "FsCheck.Xunit": "testing",
    "NSubstitute": "testing",
    "Microsoft.Playwright": "testing",
    "BenchmarkDotNet": "testing",
    "Microsoft.Testing.Extensions.TrxReport": "testing",
}


def parse_directory_packages_props(props_path: Path) -> list[tuple[str, str]]:
    """Parse all <PackageVersion Include='...' Version='...' /> entries."""
    tree = ET.parse(props_path)
    root = tree.getroot()
    packages: list[tuple[str, str]] = []
    for elem in root.iter():
        if elem.tag.endswith("PackageVersion"):
            pkg_id = elem.attrib.get("Include", "").strip()
            version = elem.attrib.get("Version", "").strip()
            if pkg_id and version:
                packages.append((pkg_id, version))
    return packages


def classify_license_text(text: str) -> str | None:
    """Heuristically identify SPDX license from a bundled LICENSE file snippet."""
    lower = text.lower()
    if "polyform noncommercial" in lower:
        return "PolyForm-Noncommercial-1.0.0"
    if "gnu affero general public license" in lower:
        return "AGPL-3.0-only"
    if "gnu general public license" in lower:
        return "GPL-3.0-only"
    if "creativecommons.org/licenses/by/4.0" in lower:
        return "CC-BY-4.0"
    if "open source maintenance fee agreement" in lower and "mit license" in lower:
        return "MIT"
    if "permission is hereby granted, free of charge" in lower and "substantial portions of the software" in lower:
        return "MIT"
    if "apache license" in lower and "version 2.0" in lower:
        return "Apache-2.0"
    if "redistribution and use in source and binary forms" in lower:
        if "neither the name of" in lower:
            return "BSD-3-Clause"
        return "BSD-2-Clause"
    if "permission to use, copy, modify, and/or distribute this software" in lower:
        return "ISC"
    return None


def _parse_nuspec_bytes(data: bytes, pkg_id: str, version: str, source: str, pdir: Path | None) -> dict[str, Any]:
    ns_root = ET.fromstring(data)
    meta = next((c for c in ns_root if c.tag.endswith("metadata")), None)

    license_expr: str | None = None
    license_file: str | None = None
    license_url: str | None = None
    authors: str | None = None
    copyright_str: str | None = None
    project_url: str | None = None
    repo_url: str | None = None

    if meta is not None:
        for child in meta:
            tag = child.tag.split("}")[-1]
            text = child.text.strip() if child.text and child.text.strip() else None
            if tag == "license":
                ltype = child.attrib.get("type", "").strip().lower()
                if ltype == "expression":
                    license_expr = text
                elif ltype == "file":
                    license_file = text
            elif tag == "licenseUrl":
                license_url = text
            elif tag == "authors":
                authors = text
            elif tag == "copyright":
                copyright_str = text
            elif tag == "projectUrl":
                project_url = text
            elif tag == "repository":
                url = child.attrib.get("url", "").strip()
                if url:
                    repo_url = url

    resolved_license = license_expr
    license_evidence = f"NuSpec <license type=\"expression\">{license_expr}</license>" if license_expr else None
    license_classification = "permissive"
    advisory: str | None = None

    if not resolved_license and pkg_id in KNOWN_FILE_LICENSES:
        known = KNOWN_FILE_LICENSES[pkg_id]
        resolved_license = known["resolvedLicense"]
        license_classification = known["licenseClassification"]
        license_evidence = known["licenseEvidence"]
        advisory = known.get("advisory")
    elif not resolved_license and license_file and pdir is not None:
        candidate = pdir / license_file.replace("\\", "/")
        if candidate.is_file():
            snippet = candidate.read_text(encoding="utf-8", errors="replace")[:2000]
            resolved_license = classify_license_text(snippet)
            license_evidence = f"Bundled {license_file}"

    category = "runtime"
    redistributable = True
    if pkg_id in DEV_AND_TEST_PACKAGES:
        category = DEV_AND_TEST_PACKAGES[pkg_id]
        redistributable = False
    elif pkg_id in TEMP_PACKAGE_ADVISORIES:
        category, temp_adv = TEMP_PACKAGE_ADVISORIES[pkg_id]
        advisory = f"{advisory} {temp_adv}".strip() if advisory else temp_adv

    return {
        "id": pkg_id,
        "version": version,
        "category": category,
        "redistributable": redistributable,
        "licenseExpression": license_expr,
        "licenseFile": license_file,
        "resolvedLicense": resolved_license,
        "licenseUrl": license_url,
        "licenseEvidence": license_evidence,
        "authors": authors,
        "copyright": copyright_str,
        "projectUrl": project_url,
        "repositoryUrl": repo_url,
        "metadataSource": source,
        "licenseClassification": license_classification,
        "disallowed": False,
        "advisory": advisory,
    }


def inspect_nuget_package(
    pkg_id: str,
    version: str,
    nuget_cache: Path,
    allow_network: bool,
) -> dict[str, Any]:
    """Read package metadata from ~/.nuget/packages, falling back to NuGet v3 API if allowed."""
    pdir = nuget_cache / pkg_id.lower() / version.lower()
    nuspec = pdir / f"{pkg_id.lower()}.nuspec"
    if not nuspec.is_file() and pdir.is_dir():
        alts = sorted(glob.glob(str(pdir / "*.nuspec")))
        if alts:
            nuspec = Path(alts[0])

    if nuspec.is_file():
        return _parse_nuspec_bytes(nuspec.read_bytes(), pkg_id, version, "local-cache", pdir)

    if not allow_network:
        raise FileNotFoundError(
            f"NuSpec for {pkg_id} {version} not found in {pdir} (pass --allow-network to query NuGet API)"
        )

    url = f"https://api.nuget.org/v3-flatcontainer/{pkg_id.lower()}/{version.lower()}/{pkg_id.lower()}.nuspec"
    req = urllib.request.Request(url, headers={"User-Agent": "Noe-License-Audit/1.0"})
    with urllib.request.urlopen(req, timeout=25) as resp:
        raw_nuspec = resp.read()
    entry = _parse_nuspec_bytes(raw_nuspec, pkg_id, version, "nuget-api", None)

    if not entry["resolvedLicense"] and entry["licenseFile"]:
        nupkg_url = (
            f"https://api.nuget.org/v3-flatcontainer/{pkg_id.lower()}/{version.lower()}/"
            f"{pkg_id.lower()}.{version.lower()}.nupkg"
        )
        req2 = urllib.request.Request(nupkg_url, headers={"User-Agent": "Noe-License-Audit/1.0"})
        with urllib.request.urlopen(req2, timeout=30) as resp2:
            zbytes = resp2.read()
        with zipfile.ZipFile(io.BytesIO(zbytes)) as zf:
            target = entry["licenseFile"].replace("\\", "/").lstrip("/").lower()
            for name in zf.namelist():
                if name.lower() == target:
                    snippet = zf.read(name).decode("utf-8", errors="replace")[:2000]
                    entry["resolvedLicense"] = classify_license_text(snippet)
                    entry["licenseEvidence"] = f"Bundled {entry['licenseFile']} (fetched from NuGet nupkg)"
                    break

    return entry


def is_license_allowed(expr: str | None, allowed_set: set[str]) -> tuple[bool, str]:
    """Evaluate whether a license expression is permissible for redistribution.

    Returns (allowed, reason). Rejects empty, unknown, copyleft, noncommercial, or proprietary licenses.
    """
    if not expr or not expr.strip():
        return False, "missing license expression"

    cleaned = expr.strip()
    # Handle simple SPDX OR / AND expressions without parentheses first.
    or_branches = [b.strip(" ()") for b in re.split(r"\s+OR\s+", cleaned)]
    branch_errors: list[str] = []
    for branch in or_branches:
        and_tokens = [t.strip(" ()") for t in re.split(r"\s+AND\s+", branch)]
        branch_ok = True
        for token in and_tokens:
            if DISALLOWED_LICENSE_RE.search(token):
                branch_ok = False
                branch_errors.append(f"disallowed copyleft/noncommercial/proprietary token '{token}'")
                break
            if token not in allowed_set:
                branch_ok = False
                branch_errors.append(f"unapproved license token '{token}'")
                break
        if branch_ok:
            return True, "allowed"

    return False, "; ".join(branch_errors) if branch_errors else f"disallowed license '{cleaned}'"


def check_entry_license(
    repo_root: Path, section: str, entry: dict[str, Any], allowed_set: set[str]
) -> tuple[bool, str]:
    license_id = entry.get("resolvedLicense")
    if license_id != "OFL-1.1":
        return is_license_allowed(license_id, allowed_set)

    # Keep the font exception out of the general dependency allowlist.
    path = Path(entry.get("path") or "")
    if (
        section != "jsAssets"
        or not entry.get("vendored")
        or path.suffix != ".woff2"
        or not path.is_relative_to("src/Noe.Web/wwwroot/fonts")
        or ".." in path.parts
    ):
        return False, "OFL-1.1 is limited to bundled WOFF2 fonts"
    license_file = path.with_name("OFL.txt")
    if entry.get("licenseFile") != license_file.as_posix() or not (repo_root / license_file).is_file():
        return False, f"missing bundled font license {license_file}"
    if "SIL OPEN FONT LICENSE Version 1.1" not in (repo_root / license_file).read_text(encoding="utf-8"):
        return False, f"expected SIL OFL 1.1 text in {license_file}"
    return True, "allowed"


def sha256_file(path: Path) -> tuple[str, int]:
    data = path.read_bytes()
    return hashlib.sha256(data).hexdigest(), len(data)


def validate_inventory(
    inventory: dict[str, Any],
    props_path: Path,
    repo_root: Path,
) -> tuple[list[str], list[str], dict[str, Any]]:
    """Validate inventory completeness, digests, and zero disallowed licenses in redistributables."""
    errors: list[str] = []
    advisories: list[str] = []

    policy = inventory.get("policy", {})
    allowed_set = set(policy.get("allowedRedistributableLicenses", []))
    if not allowed_set:
        errors.append("policy.allowedRedistributableLicenses is empty or missing.")

    # 1. Verify 100% NuGet coverage against Directory.Packages.props
    props_pkgs = parse_directory_packages_props(props_path)
    props_map = {pid: ver for pid, ver in props_pkgs}

    nuget_entries = inventory.get("nugetPackages", [])
    inv_map: dict[str, dict[str, Any]] = {}
    for entry in nuget_entries:
        pid = entry.get("id")
        if not pid:
            errors.append("Found nugetPackages entry missing 'id'.")
            continue
        if pid in inv_map:
            errors.append(f"Duplicate NuGet package entry in inventory: {pid}")
        inv_map[pid] = entry

    for pid, ver in props_pkgs:
        if pid not in inv_map:
            errors.append(f"Package '{pid}' ({ver}) from Directory.Packages.props is missing from inventory.")
        elif inv_map[pid].get("version") != ver:
            errors.append(
                f"Version mismatch for '{pid}': Directory.Packages.props has '{ver}', "
                f"inventory has '{inv_map[pid].get('version')}'."
            )

    for pid in sorted(inv_map.keys() - props_map.keys()):
        errors.append(f"Stale NuGet package '{pid}' in inventory not present in Directory.Packages.props.")

    # 2. Validate required sections and entries
    vendored = inventory.get("vendoredAndPortedRepos", [])
    vendored_ids = {e.get("id") for e in vendored}
    for req_id in sorted(REQUIRED_VENDORED_REPOS - vendored_ids):
        errors.append(f"Missing required vendored/ported repo entry: {req_id}")

    js_assets = inventory.get("jsAssets", [])
    js_ids = {e.get("id") for e in js_assets}
    for req_id in sorted(REQUIRED_JS_ASSETS - js_ids):
        errors.append(f"Missing required JS asset entry: {req_id}")

    native_assets = inventory.get("nativeAndRuntimeAssets", [])

    clis = inventory.get("operatorInstalledClis", [])
    cli_ids = {e.get("id") for e in clis}
    for req_id in sorted(REQUIRED_OPERATOR_CLIS - cli_ids):
        errors.append(f"Missing required operator-installed CLI entry: {req_id}")

    excluded = inventory.get("excludedReferences", [])

    brand_assets = inventory.get("providerBrandAssets", [])
    brand_paths = {entry["path"] for entry in brand_assets}
    provider_icons = repo_root / "src/Noe.Web/wwwroot/icons/providers"
    for asset in sorted(provider_icons.glob("*.svg")):
        if asset.relative_to(repo_root).as_posix() not in brand_paths:
            errors.append(f"Provider icon missing attribution: {asset.name}")
    for entry in brand_assets:
        asset = repo_root / entry["path"]
        if not asset.is_file() or sha256_file(asset)[0] != entry["sha256"]:
            errors.append(f"Provider icon missing or digest changed: {entry['path']}")

    # 3. Validate metadata & licenses for NuGet packages (both redistributable and dev/test)
    disallowed_redistributables = 0
    license_counts: Counter[str] = Counter()

    def check_redistributable_entry(section: str, entry: dict[str, Any], enforce_all: bool = False) -> None:
        nonlocal disallowed_redistributables
        eid = entry.get("id", "<unknown>")
        resolved = entry.get("resolvedLicense")
        is_redist = bool(entry.get("redistributable"))

        if not entry.get("authors"):
            errors.append(f"{section}/{eid}: missing 'authors'.")
        if not (entry.get("projectUrl") or entry.get("repositoryUrl")):
            errors.append(f"{section}/{eid}: missing 'projectUrl' and 'repositoryUrl'.")
        if section == "nugetPackages":
            if not (entry.get("licenseExpression") or entry.get("licenseFile") or entry.get("licenseUrl")):
                errors.append(f"{section}/{eid}: missing license metadata (licenseExpression/licenseFile/licenseUrl).")

        if resolved:
            license_counts[resolved] += 1

        if is_redist or enforce_all:
            ok, reason = check_entry_license(repo_root, section, entry, allowed_set)
            if not ok:
                disallowed_redistributables += 1
                errors.append(f"DISALLOWED LICENSE in {section}/{eid} ({resolved}): {reason}")
            if entry.get("disallowed") is True:
                disallowed_redistributables += 1
                errors.append(f"{section}/{eid} is flagged disallowed=true while marked redistributable/in-repo.")

        if entry.get("advisory"):
            advisories.append(f"{section}/{eid} ({resolved}): {entry['advisory']}")

    for entry in nuget_entries:
        check_redistributable_entry("nugetPackages", entry, enforce_all=True)

    for entry in vendored:
        if not entry.get("redistributable"):
            errors.append(f"vendoredAndPortedRepos/{entry.get('id')}: expected redistributable=true.")
        check_redistributable_entry("vendoredAndPortedRepos", entry, enforce_all=True)

    for entry in js_assets:
        check_redistributable_entry("jsAssets", entry, enforce_all=True)
        if entry.get("vendored"):
            rel_path = entry.get("path")
            expected_sha = entry.get("sha256")
            expected_bytes = entry.get("bytes")
            if not rel_path or not expected_sha:
                errors.append(f"jsAssets/{entry.get('id')}: vendored asset missing path or sha256.")
            else:
                abs_path = repo_root / rel_path
                if not abs_path.is_file():
                    errors.append(f"jsAssets/{entry.get('id')}: vendored file not found at {rel_path}.")
                else:
                    actual_sha, actual_bytes = sha256_file(abs_path)
                    if actual_sha != expected_sha:
                        errors.append(
                            f"jsAssets/{entry.get('id')}: SHA-256 mismatch for {rel_path} "
                            f"(expected {expected_sha}, got {actual_sha})."
                        )
                    if expected_bytes is not None and actual_bytes != expected_bytes:
                        errors.append(
                            f"jsAssets/{entry.get('id')}: byte size mismatch for {rel_path} "
                            f"(expected {expected_bytes}, got {actual_bytes})."
                        )

    for entry in native_assets:
        check_redistributable_entry("nativeAndRuntimeAssets", entry, enforce_all=True)

    # 4. Operator-installed CLIs and excluded references MUST NEVER be marked redistributable
    for entry in clis:
        eid = entry.get("id", "<unknown>")
        if entry.get("redistributable") is not False:
            errors.append(f"operatorInstalledClis/{eid}: MUST have redistributable=false.")
        if not entry.get("resolvedLicense"):
            errors.append(f"operatorInstalledClis/{eid}: missing resolvedLicense.")
        if not entry.get("projectUrl"):
            errors.append(f"operatorInstalledClis/{eid}: missing projectUrl.")

    for entry in excluded:
        eid = entry.get("id", "<unknown>")
        if entry.get("redistributable") is not False:
            errors.append(f"excludedReferences/{eid}: MUST have redistributable=false.")
        if entry.get("disallowed") is not True:
            errors.append(f"excludedReferences/{eid}: expected disallowed=true.")

    # 5. Verify summary counters if present
    summary = inventory.get("summary")
    if isinstance(summary, dict):
        expected_counts = {
            "nugetPackages": len(nuget_entries),
            "vendoredAndPortedRepos": len(vendored),
            "jsAssets": len(js_assets),
            "nativeAndRuntimeAssets": len(native_assets),
            "operatorInstalledClis": len(clis),
            "excludedReferences": len(excluded),
            "disallowedInRedistributables": disallowed_redistributables,
        }
        for key, val in expected_counts.items():
            if summary.get(key) != val:
                errors.append(f"summary.{key} mismatch: inventory has {summary.get(key)}, computed {val}.")

    stats = {
        "nugetCount": len(nuget_entries),
        "vendoredCount": len(vendored),
        "jsCount": len(js_assets),
        "nativeCount": len(native_assets),
        "cliCount": len(clis),
        "excludedCount": len(excluded),
        "disallowedInRedistributables": disallowed_redistributables,
        "licenseCounts": dict(sorted(license_counts.items())),
    }
    return errors, advisories, stats


def _attribution(entry: dict[str, Any]) -> str:
    copy = entry.get("copyright")
    auth = entry.get("authors")
    if copy:
        return copy
    if auth:
        return f"Authors: {auth}"
    return "—"


def _escape_md_cell(value: str | None) -> str:
    if not value:
        return "—"
    return value.replace("|", "\\|").replace("\r", " ").replace("\n", " ").strip()


def render_notices(inventory: dict[str, Any]) -> str:
    """Deterministically render THIRD_PARTY_NOTICES.md from docs/licenses-inventory.json."""
    lines: list[str] = []
    project = inventory.get("project", {})
    policy = inventory.get("policy", {})

    lines.append("# Third-Party Notices")
    lines.append("")
    lines.append(
        "<!-- Generated deterministically by scripts/generate-notices.py from docs/licenses-inventory.json. "
        "Do not edit manually; run `python3 scripts/generate-notices.py --write` after updating the inventory. -->"
    )
    lines.append("")
    lines.append(
        f"**{project.get('name', 'Noe')}** original source code is licensed under "
        f"**{project.get('license', 'MIT')}** (`{project.get('repository', 'https://github.com/MarioGK/Noe')}`)."
    )
    lines.append(
        "This document enumerates all third-party repositories, browser/static assets, native components, "
        "NuGet dependencies, operator-installed CLIs, and excluded references."
    )
    lines.append("")

    # Policy summary
    lines.append("## Distribution & Licensing Policy")
    lines.append("")
    for rule in policy.get("rules", []):
        lines.append(f"- {rule}")
    lines.append("")

    # Vendored & Ported Repositories
    lines.append("## Vendored & Ported Repositories")
    lines.append("")
    vendored = sorted(
        inventory.get("vendoredAndPortedRepos", []),
        key=lambda e: (e.get("id", "").lower(), e.get("version", "")),
    )
    for repo in vendored:
        ver_bits = []
        if repo.get("version"):
            ver_bits.append(f"v{repo['version']}" if not str(repo["version"]).startswith("v") else str(repo["version"]))
        if repo.get("commit"):
            ver_bits.append(f"`{repo['commit']}`")
        ver_str = f" ({', '.join(ver_bits)})" if ver_bits else ""
        url = repo.get("projectUrl", "")
        notes = f" — {repo['notes']}" if repo.get("notes") else ""
        lines.append(
            f"- **{repo['id']}**{ver_str} — {_attribution(repo)} — **{repo['resolvedLicense']}** (`{url}`){notes}"
        )
    lines.append("")

    # Browser & Static JS Assets
    lines.append("## Browser & Static Assets")
    lines.append("")
    lines.append("| Asset | Package / Version | License | Status & Integrity | Attribution | Project |")
    lines.append("|---|---|---|---|---|---|")
    js_assets = sorted(
        inventory.get("jsAssets", []),
        key=lambda e: (e.get("id", "").lower(), e.get("version", "")),
    )
    for asset in js_assets:
        pkg_ver = f"`{asset.get('package', asset['id'])}` {asset.get('version', '')}".strip()
        if asset.get("vendored"):
            status = f"Vendored (`{asset.get('path')}`, {asset.get('bytes')} B, sha256 `{asset.get('sha256')}`)"
        else:
            status = f"Planned (`{asset.get('path')}`; not yet vendored)"
        url = asset.get("projectUrl", "")
        lines.append(
            f"| `{_escape_md_cell(asset['id'])}` "
            f"| {_escape_md_cell(pkg_ver)} "
            f"| {_escape_md_cell(asset.get('resolvedLicense'))} "
            f"| {_escape_md_cell(status)} "
            f"| {_escape_md_cell(_attribution(asset))} "
            f"| `{_escape_md_cell(url)}` |"
        )
    lines.append("")

    # Native & Embedded Runtime Components
    native_assets = sorted(
        inventory.get("nativeAndRuntimeAssets", []),
        key=lambda e: e.get("id", "").lower(),
    )
    if native_assets:
        lines.append("## Native & Embedded Runtime Components")
        lines.append("")
        for nat in native_assets:
            notes = f" — {nat['notes']}" if nat.get("notes") else ""
            lines.append(
                f"- **{nat['id']}** ({nat.get('version', 'bundled')}) — {_attribution(nat)} — "
                f"**{nat['resolvedLicense']}** (`{nat.get('projectUrl', '')}`){notes}"
            )
        lines.append("")

    # NuGet Packages (Redistributable Runtime)
    nuget_all = sorted(
        inventory.get("nugetPackages", []),
        key=lambda e: (e.get("id", "").lower(), e.get("version", "")),
    )
    nuget_runtime = [p for p in nuget_all if p.get("redistributable")]
    nuget_dev = [p for p in nuget_all if not p.get("redistributable")]

    lines.append(f"## NuGet Packages — Redistributable Runtime ({len(nuget_runtime)})")
    lines.append("")
    lines.append("| Package | Version | License | Attribution | Project |")
    lines.append("|---|---|---|---|---|")
    for pkg in nuget_runtime:
        lic = pkg.get("resolvedLicense") or "UNKNOWN"
        if pkg.get("licenseFile"):
            lic = f"{lic} (via `{pkg['licenseFile']}`)"
        url = pkg.get("projectUrl") or pkg.get("repositoryUrl") or ""
        lines.append(
            f"| `{_escape_md_cell(pkg['id'])}` "
            f"| `{_escape_md_cell(pkg['version'])}` "
            f"| {_escape_md_cell(lic)} "
            f"| {_escape_md_cell(_attribution(pkg))} "
            f"| `{_escape_md_cell(url)}` |"
        )
    lines.append("")

    # NuGet Packages (Dev / Test Only)
    lines.append(f"## NuGet Packages — Development, Build & Testing Only ({len(nuget_dev)})")
    lines.append("")
    lines.append("These packages are used only during development, code generation, or test execution and are not shipped in runtime distributions.")
    lines.append("")
    lines.append("| Package | Version | Category | License | Attribution | Project |")
    lines.append("|---|---|---|---|---|---|")
    for pkg in nuget_dev:
        lic = pkg.get("resolvedLicense") or "UNKNOWN"
        if pkg.get("licenseFile"):
            lic = f"{lic} (via `{pkg['licenseFile']}`)"
        url = pkg.get("projectUrl") or pkg.get("repositoryUrl") or ""
        lines.append(
            f"| `{_escape_md_cell(pkg['id'])}` "
            f"| `{_escape_md_cell(pkg['version'])}` "
            f"| {_escape_md_cell(pkg.get('category', 'testing'))} "
            f"| {_escape_md_cell(lic)} "
            f"| {_escape_md_cell(_attribution(pkg))} "
            f"| `{_escape_md_cell(url)}` |"
        )
    lines.append("")

    # Operator-Installed CLIs
    lines.append("## Operator-Installed External CLIs (Not Redistributed by Noe)")
    lines.append("")
    lines.append(
        "Noe never redistributes vendor CLIs or publishes public container images containing them. "
        "Operators install these tools in private templates in accordance with each vendor's terms."
    )
    lines.append("")
    lines.append("| Tool | Upstream Package | License | Distribution Model | Project | Notes |")
    lines.append("|---|---|---|---|---|---|")
    clis = sorted(
        inventory.get("operatorInstalledClis", []),
        key=lambda e: e.get("id", "").lower(),
    )
    for cli in clis:
        lines.append(
            f"| `{_escape_md_cell(cli['id'])}` "
            f"| `{_escape_md_cell(cli.get('package', cli['id']))}` "
            f"| {_escape_md_cell(cli.get('resolvedLicense'))} "
            f"| {_escape_md_cell(cli.get('distributionModel'))} "
            f"| `{_escape_md_cell(cli.get('projectUrl'))}` "
            f"| {_escape_md_cell(cli.get('notes'))} |"
        )
    lines.append("")

    brand_assets = sorted(inventory.get("providerBrandAssets", []), key=lambda entry: entry["name"])
    if brand_assets:
        lines.append("## Provider brand assets")
        lines.append("")
        lines.append("The provider marks identify their respective services. The original marks are distributed as published by their owners.")
        lines.append("")
        for entry in brand_assets:
            lines.append(
                f"- **{entry['name']}** by {entry['owner']}. [Official source]({entry['source']})"
                f" · [Brand usage terms]({entry['guidelines']})"
            )
        lines.append("")

    # Excluded References
    excluded = sorted(
        inventory.get("excludedReferences", []),
        key=lambda e: e.get("id", "").lower(),
    )
    if excluded:
        lines.append("## Excluded References (Zero Code Copied)")
        lines.append("")
        for ex in excluded:
            lines.append(
                f"- **{ex['id']}** — **{ex['resolvedLicense']}** (`{ex.get('projectUrl', '')}`) — {ex.get('notes', '')}"
            )
        lines.append("")

    # Compliance Advisories
    advisory_items = [p for p in nuget_all if p.get("advisory")]
    if advisory_items:
        lines.append("## Compliance Advisories")
        lines.append("")
        for item in advisory_items:
            lines.append(
                f"- **`{item['id']}` {item['version']}** (`{item['resolvedLicense']}`): {item['advisory']}"
            )
        lines.append("")

    return "\n".join(lines)


def refresh_inventory(
    inventory_path: Path,
    props_path: Path,
    repo_root: Path,
    allow_network: bool,
) -> dict[str, Any]:
    """Refresh NuGet entries and vendored JS asset digests while preserving curated sections."""
    inventory = json.loads(inventory_path.read_text(encoding="utf-8"))
    props_pkgs = parse_directory_packages_props(props_path)
    nuget_cache = Path(os.environ.get("NUGET_PACKAGES", str(Path.home() / ".nuget" / "packages")))

    def _fetch(item: tuple[str, str]) -> dict[str, Any]:
        return inspect_nuget_package(item[0], item[1], nuget_cache, allow_network)

    with concurrent.futures.ThreadPoolExecutor(max_workers=12) as executor:
        refreshed_nuget = list(executor.map(_fetch, props_pkgs))

    refreshed_nuget.sort(key=lambda e: (e["id"].lower(), e["version"]))
    inventory["nugetPackages"] = refreshed_nuget

    for asset in inventory.get("jsAssets", []):
        if asset.get("vendored") and asset.get("path"):
            abs_path = repo_root / asset["path"]
            if abs_path.is_file():
                digest, size = sha256_file(abs_path)
                asset["sha256"] = digest
                asset["bytes"] = size

    allowed_set = set(inventory.get("policy", {}).get("allowedRedistributableLicenses", []))
    disallowed_count = 0
    for section in ("nugetPackages", "vendoredAndPortedRepos", "jsAssets", "nativeAndRuntimeAssets"):
        for entry in inventory.get(section, []):
            ok, _ = check_entry_license(repo_root, section, entry, allowed_set)
            entry["disallowed"] = not ok
            if not ok:
                disallowed_count += 1

    advisories_count = sum(1 for p in refreshed_nuget if p.get("advisory"))
    inventory["summary"] = {
        "nugetPackages": len(refreshed_nuget),
        "vendoredAndPortedRepos": len(inventory.get("vendoredAndPortedRepos", [])),
        "jsAssets": len(inventory.get("jsAssets", [])),
        "nativeAndRuntimeAssets": len(inventory.get("nativeAndRuntimeAssets", [])),
        "operatorInstalledClis": len(inventory.get("operatorInstalledClis", [])),
        "excludedReferences": len(inventory.get("excludedReferences", [])),
        "disallowedInRedistributables": disallowed_count,
        "advisoriesCount": advisories_count,
    }

    inventory_path.write_text(json.dumps(inventory, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return inventory


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Validate docs/licenses-inventory.json and deterministically render THIRD_PARTY_NOTICES.md."
    )
    parser.add_argument("--inventory", type=Path, default=DEFAULT_INVENTORY, help="Path to licenses-inventory.json")
    parser.add_argument(
        "--packages-props",
        type=Path,
        default=DEFAULT_PACKAGES_PROPS,
        help="Path to Directory.Packages.props",
    )
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT, help="Target path for THIRD_PARTY_NOTICES.md")
    parser.add_argument("--validate", action="store_true", help="Validate inventory completeness and license policy")
    parser.add_argument(
        "--check",
        action="store_true",
        help="Verify output file matches deterministic render (CI mode; exits non-zero on drift)",
    )
    parser.add_argument("--write", action="store_true", help="Write rendered THIRD_PARTY_NOTICES.md to --output")
    parser.add_argument("--stdout", action="store_true", help="Print rendered THIRD_PARTY_NOTICES.md to stdout")
    parser.add_argument(
        "--refresh",
        action="store_true",
        help="Refresh NuGet metadata and JS asset hashes in licenses-inventory.json",
    )
    parser.add_argument(
        "--allow-network",
        action="store_true",
        help="Allow falling back to api.nuget.org when refreshing packages missing from local cache",
    )

    args = parser.parse_args(argv)

    if not any([args.validate, args.check, args.write, args.stdout, args.refresh]):
        args.write = True

    if args.refresh:
        inventory = refresh_inventory(args.inventory, args.packages_props, REPO_ROOT, args.allow_network)
        print(f"Refreshed {args.inventory} ({len(inventory['nugetPackages'])} NuGet packages).")
    else:
        if not args.inventory.is_file():
            print(f"ERROR: inventory file not found: {args.inventory}", file=sys.stderr)
            return 1
        inventory = json.loads(args.inventory.read_text(encoding="utf-8"))

    if args.validate:
        errors, advisories, stats = validate_inventory(inventory, args.packages_props, REPO_ROOT)
        # Verify deterministic rendering
        rendered_a = render_notices(inventory)
        rendered_b = render_notices(inventory)
        if rendered_a != rendered_b:
            errors.append("Non-deterministic notice rendering detected.")

        print(
            f"Inventory validated: {stats['nugetCount']} NuGet packages, "
            f"{stats['vendoredCount']} vendored/ported repos, "
            f"{stats['jsCount']} JS assets, "
            f"{stats['nativeCount']} native assets, "
            f"{stats['cliCount']} operator-installed CLIs, "
            f"{stats['excludedCount']} excluded references."
        )
        print(f"License breakdown (in-repo/redistributable): {json.dumps(stats['licenseCounts'])}")
        print(f"Disallowed licenses in redistributables: {stats['disallowedInRedistributables']}")
        if advisories:
            print(f"Compliance advisories ({len(advisories)}):")
            for adv in advisories:
                print(f"  - [ADVISORY] {adv}")
        if errors:
            print(f"Validation FAILED with {len(errors)} error(s):", file=sys.stderr)
            for err in errors:
                print(f"  - {err}", file=sys.stderr)
            return 1
        print("Validation PASSED (0 disallowed licenses).")

    if args.stdout or args.check or args.write:
        rendered = render_notices(inventory)
        if args.stdout:
            sys.stdout.write(rendered)
        if args.check:
            if not args.output.is_file():
                print(f"CHECK FAILED: target file does not exist: {args.output}", file=sys.stderr)
                return 1
            existing = args.output.read_text(encoding="utf-8")
            if existing != rendered:
                diff = difflib.unified_diff(
                    existing.splitlines(keepends=True),
                    rendered.splitlines(keepends=True),
                    fromfile=str(args.output),
                    tofile=f"{args.output} (generated)",
                )
                sys.stderr.writelines(diff)
                print(
                    f"CHECK FAILED: {args.output} is out of date. "
                    "Run `python3 scripts/generate-notices.py --write` to update.",
                    file=sys.stderr,
                )
                return 1
            print(f"CHECK PASSED: {args.output} matches docs/licenses-inventory.json.")
        if args.write:
            args.output.write_text(rendered, encoding="utf-8")
            print(f"Wrote {args.output} ({len(rendered.encode('utf-8'))} bytes).")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
