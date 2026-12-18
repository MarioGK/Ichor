# Packaging & Release Checks

How to produce a Noe build and confirm it is fit to redistribute. For installing and running an anchor, see [quickstart-homelab.md](quickstart-homelab.md).

## 1. Pre-release gates

Run from the repository root. CI (`.github/workflows/ci.yml`, job `checks`) runs the same commands.

| Gate | Command | Passes when |
|---|---|---|
| License policy | `python3 scripts/check-licenses.py` | Every redistributable entry in `docs/licenses-inventory.json` has a license, and none is GPL, AGPL, PolyForm, SSPL, or noncommercial. |
| Inventory completeness | `python3 scripts/generate-notices.py --validate` | Inventory matches `Directory.Packages.props` 1:1 (ids and versions) and vendored JS digests match. |
| Notices freshness | `python3 scripts/generate-notices.py --check` | `THIRD_PARTY_NOTICES.md` equals the rendering of the inventory. |
| CodeAlta closure | `python3 scripts/check-closure.py` | `src/upstream/codealta` holds exactly 28 runtime libraries + 3 dev tools, and `CodeAlta.Upstream.slnx` lists exactly those projects. |
| Shell scripts | `shellcheck scripts/*.sh docker/*.sh` | No findings. |
| Toolchain lockfile | `bash scripts/verify-digests.sh --check-lockfile` | Every pinned artifact in `docker/manifest/toolchain.lock.json` has a valid SHA-256. |

## 2. Updating dependencies

1. Change the pin in `Directory.Packages.props` and restore so the package lands in `~/.nuget/packages`.
2. `python3 scripts/generate-notices.py --refresh` to re-read NuGet metadata into the inventory. Add `--allow-network` for packages missing from the local cache.
3. If a package ships its license as a file (`<license type="file">`), read that file and add the package to `KNOWN_FILE_LICENSES` in `scripts/generate-notices.py` with the license it actually grants. Then refresh again.
4. `python3 scripts/generate-notices.py --validate --write` to regenerate `THIRD_PARTY_NOTICES.md`.
5. `python3 scripts/check-licenses.py` to confirm the policy still passes.

## 3. Building

Host binary (JIT + ReadyToRun; the assembly is named `noe`):

```bash
dotnet publish src/Noe.Host/Noe.Host.csproj -c Release -r linux-x64 --self-contained false \
  -p:PublishReadyToRun=true -o artifacts/publish/linux-x64
```

Upstream CodeAlta solution on its own (warnings are errors):

```bash
./scripts/build-token.sh dotnet build src/upstream/codealta/CodeAlta.Upstream.slnx -c Release -m:2 -nodeReuse:false --nologo
```

Anchor container image:

```bash
docker build -f docker/noe-anchor.Dockerfile -t noe-anchor:local .
```

Sandbox golden images (`docker/sandbox-*.Dockerfile`) are private templates. Noe never publishes images that contain vendor CLIs.

## 4. What ships

- `LICENSE` (MIT) for Noe's own code.
- `THIRD_PARTY_NOTICES.md` with every runtime package. It also carries attribution that some licenses require, such as CC-BY-4.0 for `Isopoh.Cryptography.Argon2`.
- `src/upstream/codealta/LICENSE.CodeAlta` (BSD-2-Clause) for the vendored CodeAlta sources.

Operator-installed CLIs (Claude Code, Codex, and others) are never bundled. Their licenses are listed in `THIRD_PARTY_NOTICES.md` for reference only.
