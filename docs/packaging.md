# Packaging & Release Checks

How to produce a web-native Noe build (single symmetric `noe` host binary with embedded Blazor SSR + SignalR UI, self-hosted Monaco Editor 0.58.0, and thin `Noe.CodeAlta.Bridge` adapter) and confirm it is fit to redistribute. For installing and running an anchor, see [quickstart-homelab.md](quickstart-homelab.md).

## 1. Pre-release gates

Run from the repository root. CI (`.github/workflows/ci.yml`, job `checks`) runs the same commands.

| Gate | Command | Passes when |
|---|---|---|
| License policy | `python3 scripts/check-licenses.py --inventory docs/licenses-inventory.json` | Every redistributable entry in `docs/licenses-inventory.json` has an allowed license, and none is GPL, AGPL, PolyForm, SSPL, or noncommercial. |
| Inventory completeness | `python3 scripts/generate-notices.py --validate` | Inventory matches `Directory.Packages.props` 1:1 (ids and versions) and vendored JS/asset digests (including self-hosted Monaco Editor 0.58.0) match. |
| Notices freshness | `python3 scripts/generate-notices.py --check` | `THIRD_PARTY_NOTICES.md` equals the deterministic rendering of `docs/licenses-inventory.json`. |
| Zero-drift CodeAlta closure | `python3 scripts/check-closure.py` | `src/upstream/codealta` holds exactly 28 runtime libraries + 3 dev tools with no drift, and `CodeAlta.Upstream.slnx` lists exactly those projects. |
| Ownership registry | `python3 scripts/check-owners.py --validate-only` | `OWNERS.toml` validates cleanly. |
| Shell scripts | `shellcheck scripts/*.sh docker/*.sh` | No findings. |
| Toolchain lockfile | `bash scripts/verify-digests.sh --check-lockfile` | Every pinned artifact in `docker/manifest/toolchain.lock.json` has a valid SHA-256. |
| Web JS syntax | `for f in src/Noe.Web/wwwroot/js/**/*.js; do node --check "$f"; done` | Every shipped browser script parses cleanly (no Node build step required at runtime). |

## 2. Updating dependencies

1. Change the pin in `Directory.Packages.props` and restore so the package lands in `~/.nuget/packages`.
2. `python3 scripts/generate-notices.py --refresh` to re-read NuGet metadata into `docs/licenses-inventory.json`. Add `--allow-network` for packages missing from the local cache.
3. If a package ships its license as a file (`<license type="file">`), read that file and add the package to `KNOWN_FILE_LICENSES` in `scripts/generate-notices.py` with the license it actually grants. Then refresh again.
4. `python3 scripts/generate-notices.py --validate --write` to regenerate `THIRD_PARTY_NOTICES.md`.
5. `python3 scripts/check-licenses.py --inventory docs/licenses-inventory.json` to confirm the policy still passes.

## 3. Building

Noe ships **zero native desktop binaries**; the single symmetric `noe` host serves the Blazor SSR + Interactive Server (`/_blazor`) UI, SignalR hub (`/hubs/noe`), online-only PWA (`manifest.webmanifest`, `sw.js`, `/_noe/version`), self-hosted Monaco Editor 0.58.0 assets, and `Noe.CodeAlta.Bridge` runtime.

Host binary (JIT + ReadyToRun; the assembly is named `noe`):

```bash
dotnet publish src/Noe.Host/Noe.Host.csproj -c Release -r linux-x64 --self-contained false \
  -p:PublishReadyToRun=true -o artifacts/publish/linux-x64
```

Upstream CodeAlta solution on its own (zero-drift verification; warnings are errors):

```bash
./scripts/build-token.sh dotnet build src/upstream/codealta/CodeAlta.Upstream.slnx -c Release -m:2 -nodeReuse:false --nologo
```

Anchor container image (multi-arch `linux/amd64` and `linux/arm64` via `buildx`):

```bash
docker build -f docker/noe-anchor.Dockerfile -t noe-anchor:local .
```

Sandbox golden images (`docker/sandbox-*.Dockerfile`) are private templates. Noe never publishes images that contain vendor CLIs.

## 4. What ships

- `LICENSE` (MIT) for Noe's own code (`Noe.Host`, `Noe.Web`, `Noe.CodeAlta.Bridge`, and core libraries).
- `THIRD_PARTY_NOTICES.md` with every runtime NuGet package and vendored web asset (including `monaco-editor` 0.58.0 under MIT in `src/Noe.Web/wwwroot/vendor/monaco/`). It also carries attribution that some licenses require, such as CC-BY-4.0 for `Isopoh.Cryptography.Argon2`.
- `src/upstream/codealta/LICENSE.CodeAlta` (BSD-2-Clause) for the vendored zero-drift CodeAlta sources.
- Only the unmodified BSD-3-Clause `netbird` client/CLI is installed in the anchor image; NetBird AGPLv3 server components are never vendored or bundled.

Operator-installed CLIs (Claude Code, Codex, OpenCode, Pi, Antigravity `agy`) are never bundled. Their licenses are listed in `THIRD_PARTY_NOTICES.md` for reference only.
