#!/usr/bin/env bash
set -euo pipefail

# Verify downloaded artifact SHA-256 digests against docker/manifest/toolchain.lock.json.
#
# Usage:
#   scripts/verify-digests.sh [--lockfile PATH] [--arch ARCH] <tool-name> <file>
#   scripts/verify-digests.sh [--lockfile PATH] [--arch ARCH] --dir <directory>
#   scripts/verify-digests.sh [--lockfile PATH] [--require-lockfile] [--strict] --check-lockfile

LOCKFILE="${NOE_TOOLCHAIN_LOCKFILE:-docker/manifest/toolchain.lock.json}"
ARCH="${NOE_TARGET_ARCH:-linux/amd64}"
MODE="single"
TARGET_DIR=""
REQUIRE_LOCKFILE="false"
STRICT="false"
POSITIONAL=()

usage() {
  cat <<'EOF'
Usage:
  verify-digests.sh [--lockfile PATH] [--arch ARCH] <tool-name> <downloaded-file>
  verify-digests.sh [--lockfile PATH] [--arch ARCH] --dir <downloads-dir>
  verify-digests.sh [--lockfile PATH] [--require-lockfile] [--strict] --check-lockfile

Options:
  --lockfile PATH     Path to toolchain.lock.json (default: docker/manifest/toolchain.lock.json)
  --arch ARCH         Target platform/architecture (default: linux/amd64)
  --dir DIR           Verify all artifacts in DIR matching lockfile filenames
  --check-lockfile    Validate lockfile JSON structure and SHA-256 digest formats
  --require-lockfile  Fail if the lockfile does not exist (with --check-lockfile)
  --strict            Fail on TO_PIN_IN_CI placeholder digests (with --check-lockfile)
  -h, --help          Show this help message
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --lockfile)
      if [ "$#" -lt 2 ]; then
        echo "ERROR: --lockfile requires a path argument" >&2
        exit 2
      fi
      LOCKFILE="$2"
      shift 2
      ;;
    --arch)
      if [ "$#" -lt 2 ]; then
        echo "ERROR: --arch requires a value" >&2
        exit 2
      fi
      ARCH="$2"
      shift 2
      ;;
    --dir)
      if [ "$#" -lt 2 ]; then
        echo "ERROR: --dir requires a directory argument" >&2
        exit 2
      fi
      MODE="dir"
      TARGET_DIR="$2"
      shift 2
      ;;
    --check-lockfile)
      MODE="check"
      shift
      ;;
    --require-lockfile)
      REQUIRE_LOCKFILE="true"
      shift
      ;;
    --strict)
      STRICT="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      while [ "$#" -gt 0 ]; do
        POSITIONAL+=("$1")
        shift
      done
      ;;
    -*)
      echo "ERROR: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
    *)
      POSITIONAL+=("$1")
      shift
      ;;
  esac
done

compute_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print tolower($1)}'
  else
    echo "ERROR: neither sha256sum nor shasum is available" >&2
    exit 1
  fi
}

normalize_digest() {
  local raw="$1"
  local lower
  lower="$(printf '%s' "$raw" | tr '[:upper:]' '[:lower:]')"
  printf '%s' "${lower#sha256:}"
}

is_valid_sha256() {
  local digest="$1"
  [[ "$digest" =~ ^[0-9a-f]{64}$ ]]
}

# Extract pinned entries as US-delimited lines: name<US>arch<US>filename<US>digest
# (ASCII Unit Separator 0x1f avoids bash collapsing consecutive TAB delimiters when fields are empty.)
extract_entries_tsv() {
  local lockfile="$1"
  if command -v jq >/dev/null 2>&1; then
    jq -r '
      def sep: "\u001f";
      def default_arch:
        if (.targetPlatform | type) == "object" and (.targetPlatform.os // "") != "" and (.targetPlatform.arch // "") != "" then
          "\(.targetPlatform.os)/\(.targetPlatform.arch)"
        else
          "*"
        end;
      def url_basename($url):
        if ($url | type) == "string" and ($url | test("^https?://")) then
          ($url | split("?")[0] | split("/") | last)
        else
          ""
        end;
      def get_digest:
        (.sha256 // .digest // .checksum // "");
      def emit_platform_map($name; $obj; $def_arch):
        if ($obj | type) == "object" and (($obj.platforms // $obj.arches // null) | type) == "object" then
          ($obj.platforms // $obj.arches)
          | to_entries[]
          | [$name, .key, (.value.filename // $obj.filename // url_basename(.value.url // $obj.url)), (.value | get_digest)]
          | join(sep)
        elif ($obj | type) == "object" then
          [$name, ($obj.arch // $obj.platform // $def_arch), ($obj.filename // url_basename($obj.url)), ($obj | get_digest)]
          | join(sep)
        else
          empty
        end;
      def emit_nested_entry($section; $key; $obj; $def_arch):
        if ($obj | type) == "object" then
          emit_platform_map("\($section).\($key)"; $obj; $def_arch),
          (if ($obj.auxiliaryArtifacts | type) == "object" then
             $obj.auxiliaryArtifacts | to_entries[]
             | emit_platform_map("\($section).\($key).\(.key)"; .value; $def_arch)
           else
             empty
           end),
          (if ($obj.v1CompatibilityPin | type) == "object" then
             emit_platform_map("\($section).\($key).v1CompatibilityPin"; $obj.v1CompatibilityPin; $def_arch)
           else
             empty
           end)
        else
          empty
        end;
      if type == "array" then
        .[] | select(type == "object")
        | emit_platform_map(.name // .id // .tool // "unnamed"; .; "*")
      elif type == "object" then
        if ((.toolchains // null) | type) == "object"
           or ((.vendorClis // null) | type) == "object"
           or ((.vmExtras // null) | type) == "object"
           or ((.referenceBaseImages // null) | type) == "object" then
          . as $root
          | ($root | default_arch) as $def_arch
          | ("toolchains", "vendorClis", "vmExtras") as $section
          | ($root[$section] // null)
          | select(type == "object")
          | to_entries[]
          | emit_nested_entry($section; .key; .value; $def_arch)
        elif ((.tools // .artifacts // .components // null) | type) == "array" then
          (.tools // .artifacts // .components)[]
          | select(type == "object")
          | emit_platform_map(.name // .id // .tool // "unnamed"; .; "*")
        elif ((.tools // .artifacts // .components // null) | type) == "object" then
          (.tools // .artifacts // .components)
          | to_entries[]
          | emit_platform_map(.key; .value; "*")
        else
          to_entries[]
          | select(.key != "targetPlatform" and .key != "agent37Limits")
          | select(.value | type == "object")
          | emit_platform_map(.key; .value; "*")
        end
      else
        error("lockfile root must be a JSON object or array")
      end
    ' "$lockfile"
  elif command -v python3 >/dev/null 2>&1; then
    python3 - "$lockfile" <<'PY'
import json
import os
import sys
from urllib.parse import urlparse

SEP = "\x1f"

with open(sys.argv[1], "r", encoding="utf-8") as fh:
    data = json.load(fh)

def default_arch(root):
    tp = root.get("targetPlatform")
    if isinstance(tp, dict) and tp.get("os") and tp.get("arch"):
        return f"{tp['os']}/{tp['arch']}"
    return "*"

def url_basename(url):
    if isinstance(url, str) and (url.startswith("http://") or url.startswith("https://")):
        return os.path.basename(urlparse(url).path)
    return ""

def get_digest(obj):
    for k in ("sha256", "digest", "checksum"):
        v = obj.get(k)
        if isinstance(v, str) and v:
            return v
    return ""

def emit(name, obj, def_arch="*"):
    if not isinstance(obj, dict):
        return
    pmap = obj.get("platforms") or obj.get("arches")
    if isinstance(pmap, dict):
        for arch, val in pmap.items():
            if isinstance(val, dict):
                fn = val.get("filename") or obj.get("filename") or url_basename(val.get("url") or obj.get("url"))
                print(SEP.join((name, arch, fn, get_digest(val))))
    else:
        arch = obj.get("arch") or obj.get("platform") or def_arch
        fn = obj.get("filename") or url_basename(obj.get("url"))
        print(SEP.join((name, arch, fn, get_digest(obj))))

def emit_nested(section, key, obj, def_arch):
    if not isinstance(obj, dict):
        return
    emit(f"{section}.{key}", obj, def_arch)
    aux = obj.get("auxiliaryArtifacts")
    if isinstance(aux, dict):
        for aux_key, aux_val in aux.items():
            emit(f"{section}.{key}.{aux_key}", aux_val, def_arch)
    v1_pin = obj.get("v1CompatibilityPin")
    if isinstance(v1_pin, dict):
        emit(f"{section}.{key}.v1CompatibilityPin", v1_pin, def_arch)

if isinstance(data, list):
    for item in data:
        if isinstance(item, dict):
            emit(item.get("name") or item.get("id") or item.get("tool") or "unnamed", item)
elif isinstance(data, dict):
    nested_sections = ("toolchains", "vendorClis", "vmExtras")
    if any(isinstance(data.get(k), dict) for k in (*nested_sections, "referenceBaseImages")):
        def_arch = default_arch(data)
        for section in nested_sections:
            sec_obj = data.get(section)
            if isinstance(sec_obj, dict):
                for k, v in sec_obj.items():
                    emit_nested(section, k, v, def_arch)
    else:
        container = data.get("tools") or data.get("artifacts") or data.get("components")
        if isinstance(container, list):
            for item in container:
                if isinstance(item, dict):
                    emit(item.get("name") or item.get("id") or item.get("tool") or "unnamed", item)
        elif isinstance(container, dict):
            for k, v in container.items():
                emit(k, v)
        else:
            for k, v in data.items():
                if k in ("targetPlatform", "agent37Limits"):
                    continue
                if isinstance(v, dict):
                    emit(k, v)
else:
    raise SystemExit("lockfile root must be a JSON object or array")
PY
  else
    echo "ERROR: neither jq nor python3 is available to parse $lockfile" >&2
    exit 1
  fi
}

# Extract referenceBaseImages entries as US-delimited lines: name<US>platform<US>digest
extract_reference_images_tsv() {
  local lockfile="$1"
  if command -v jq >/dev/null 2>&1; then
    jq -r '
      if type == "object" and (.referenceBaseImages | type) == "object" then
        .referenceBaseImages
        | to_entries[]
        | select(.value | type == "object")
        | ["referenceBaseImages.\(.key)", (.value.platform // "*"), (.value.digest // "")]
        | join("\u001f")
      else
        empty
      end
    ' "$lockfile"
  elif command -v python3 >/dev/null 2>&1; then
    python3 - "$lockfile" <<'PY'
import json
import sys

SEP = "\x1f"

with open(sys.argv[1], "r", encoding="utf-8") as fh:
    data = json.load(fh)

if isinstance(data, dict) and isinstance(data.get("referenceBaseImages"), dict):
    for key, val in data["referenceBaseImages"].items():
        if isinstance(val, dict):
            platform = val.get("platform") or "*"
            digest = val.get("digest") or ""
            print(SEP.join((f"referenceBaseImages.{key}", platform, digest)))
PY
  else
    echo "ERROR: neither jq nor python3 is available to parse $lockfile" >&2
    exit 1
  fi
}

arch_matches() {
  local entry_arch="$1"
  local want_arch="$2"
  local norm_entry norm_want
  if [ "$entry_arch" = "*" ] || [ -z "$entry_arch" ]; then
    return 0
  fi
  norm_entry="${entry_arch//\//-}"
  norm_want="${want_arch//\//-}"
  [ "$norm_entry" = "$norm_want" ]
}

verify_file_digest() {
  local label="$1"
  local file="$2"
  local expected_raw="$3"
  local expected actual

  if [ ! -f "$file" ]; then
    echo "ERROR: file not found for '$label': $file" >&2
    return 1
  fi

  expected="$(normalize_digest "$expected_raw")"
  if ! is_valid_sha256 "$expected"; then
    echo "ERROR: invalid pinned SHA-256 for '$label': '$expected_raw'" >&2
    return 1
  fi

  actual="$(compute_sha256 "$file")"
  if [ "$actual" != "$expected" ]; then
    echo "ERROR: SHA-256 mismatch for '$label' ($file)" >&2
    echo "  expected: $expected" >&2
    echo "  actual:   $actual" >&2
    return 1
  fi

  echo "verify-digests: OK ($label -> $file: $actual)"
  return 0
}

if [ "$MODE" = "check" ]; then
  if [ ! -f "$LOCKFILE" ]; then
    if [ "$REQUIRE_LOCKFILE" = "true" ]; then
      echo "ERROR: lockfile not found: $LOCKFILE" >&2
      exit 1
    fi
    echo "verify-digests: $LOCKFILE not found; skipping lockfile check."
    exit 0
  fi

  entries_tsv="$(extract_entries_tsv "$LOCKFILE")"
  ref_images_tsv="$(extract_reference_images_tsv "$LOCKFILE")"
  count=0
  ref_count=0
  errors=0
  unpinned_names=()

  while IFS=$'\x1f' read -r name entry_arch _filename digest_raw; do
    [ -z "$name" ] && continue
    count=$((count + 1))
    if [ "$digest_raw" = "TO_PIN_IN_CI" ]; then
      unpinned_names+=("$name")
      echo "WARN: unpinned SHA-256 placeholder (TO_PIN_IN_CI) for '$name' (arch=$entry_arch)" >&2
      continue
    fi
    digest="$(normalize_digest "$digest_raw")"
    if ! is_valid_sha256 "$digest"; then
      echo "ERROR: invalid or missing SHA-256 digest for '$name' (arch=$entry_arch): '$digest_raw'" >&2
      errors=$((errors + 1))
    fi
  done <<< "$entries_tsv"

  while IFS=$'\x1f' read -r ref_name ref_platform ref_digest_raw; do
    [ -z "$ref_name" ] && continue
    ref_count=$((ref_count + 1))
    ref_lower="$(printf '%s' "$ref_digest_raw" | tr '[:upper:]' '[:lower:]')"
    if [[ "$ref_lower" != sha256:* ]] || ! is_valid_sha256 "${ref_lower#sha256:}"; then
      echo "ERROR: invalid or missing sha256: digest for '$ref_name' (platform=$ref_platform): '$ref_digest_raw'" >&2
      errors=$((errors + 1))
    fi
  done <<< "$ref_images_tsv"

  if [ "$errors" -gt 0 ]; then
    echo "ERROR: $LOCKFILE failed digest validation with $errors error(s)" >&2
    exit 1
  fi

  unpinned_count="${#unpinned_names[@]}"
  pinned_count=$((count - unpinned_count))
  if [ "$unpinned_count" -gt 0 ]; then
    unpinned_list="$(printf ', %s' "${unpinned_names[@]}")"
    unpinned_list="${unpinned_list#, }"
    if [ "$STRICT" = "true" ]; then
      echo "ERROR: $LOCKFILE has $unpinned_count unpinned TO_PIN_IN_CI entry/entries in --strict mode: $unpinned_list" >&2
      exit 1
    fi
    echo "verify-digests: WARN ($LOCKFILE valid schema; $pinned_count pinned, $unpinned_count unpinned TO_PIN_IN_CI, $ref_count referenceBaseImages valid)" >&2
    echo "verify-digests: unpinned entries: $unpinned_list" >&2
    exit 0
  fi

  echo "verify-digests: OK ($LOCKFILE valid, $pinned_count pinned artifact entry/entries, $ref_count referenceBaseImages valid)"
  exit 0
fi

if [ ! -f "$LOCKFILE" ]; then
  echo "ERROR: lockfile not found: $LOCKFILE" >&2
  exit 1
fi

entries_tsv="$(extract_entries_tsv "$LOCKFILE")"

if [ "$MODE" = "single" ]; then
  if [ "${#POSITIONAL[@]}" -ne 2 ]; then
    echo "ERROR: expected <tool-name> <downloaded-file>" >&2
    usage >&2
    exit 2
  fi
  want_name="${POSITIONAL[0]}"
  want_file="${POSITIONAL[1]}"
  matched="false"
  matched_digest=""

  while IFS=$'\x1f' read -r name entry_arch _filename digest_raw; do
    [ -z "$name" ] && continue
    if { [ "$name" = "$want_name" ] || [ "${name##*.}" = "$want_name" ]; } && arch_matches "$entry_arch" "$ARCH"; then
      matched="true"
      matched_digest="$digest_raw"
      break
    fi
  done <<< "$entries_tsv"

  if [ "$matched" != "true" ]; then
    echo "ERROR: tool '$want_name' (arch=$ARCH) not found in $LOCKFILE" >&2
    exit 1
  fi

  verify_file_digest "$want_name" "$want_file" "$matched_digest"
  exit 0
fi

if [ "$MODE" = "dir" ]; then
  if [ ! -d "$TARGET_DIR" ]; then
    echo "ERROR: directory not found: $TARGET_DIR" >&2
    exit 1
  fi

  checked=0
  errors=0
  while IFS=$'\x1f' read -r name entry_arch filename digest_raw; do
    [ -z "$name" ] && continue
    if ! arch_matches "$entry_arch" "$ARCH"; then
      continue
    fi
    target_file=""
    if [ -n "$filename" ] && [ -f "$TARGET_DIR/$filename" ]; then
      target_file="$TARGET_DIR/$filename"
    elif [ -f "$TARGET_DIR/$name" ]; then
      target_file="$TARGET_DIR/$name"
    else
      continue
    fi
    checked=$((checked + 1))
    if ! verify_file_digest "$name" "$target_file" "$digest_raw"; then
      errors=$((errors + 1))
    fi
  done <<< "$entries_tsv"

  if [ "$errors" -gt 0 ]; then
    echo "ERROR: $errors artifact digest verification(s) failed in $TARGET_DIR" >&2
    exit 1
  fi
  if [ "$checked" -eq 0 ]; then
    echo "ERROR: no files in $TARGET_DIR matched entries in $LOCKFILE (arch=$ARCH)" >&2
    exit 1
  fi
  echo "verify-digests: OK (verified $checked artifact(s) in $TARGET_DIR)"
  exit 0
fi
