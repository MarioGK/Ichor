# CodeAlta Upstream Extraction Provenance (`Noe.Upstream.Extract`)

- **Upstream repository:** CodeAlta (v5.2.0)
- **Upstream commit:** `089bd4349363410d23dc886624dfab7a3f7d6ff5` (preserved in git history; the 6 original upstream directories `CodeAlta.Agent.Copilot`, `CodeAlta.Fleet`, `CodeAlta.Fleet.Update`, `CodeAlta.LiveTool`, `CodeAlta.ModelServers`, and `CodeAlta.Sandbox` were trimmed from `src/upstream/codealta/` in C08 / U12e)
- **License:** BSD-2-Clause, Copyright (c) Alexandre Mutel
- **Packet:** `C08d`
- **Project dependencies:** `Noe.Primitives` only (zero dependency on any `CodeAlta.*` project)

Every extracted file in `src/Noe.Upstream.Extract/` carries the attribution header:

```csharp
// Ported from CodeAlta (089bd434, BSD-2-Clause), Copyright (c) Alexandre Mutel.
```

## Extracted File & Type Mapping

| Extracted File | Extracted Types | Upstream Source Path(s) (`089bd4349363410d23dc886624dfab7a3f7d6ff5`) | Notes |
|---|---|---|---|
| `FleetAtomicFiles.cs` | `FleetAtomicFiles` | `src/upstream/codealta/CodeAlta.Fleet/Identity/FleetFiles.cs` | Owner-only Unix modes (`0700` dir, `0600` file), fsync + atomic sibling rename, `TryWriteNew`. Drops `CodeAlta.Core.IO.StagedFileReplacement` dependency. |
| `FleetBase32.cs` | `FleetBase32` | `src/upstream/codealta/CodeAlta.Fleet/Identity/Base32.cs` | Unpadded upper-case RFC 4648 base32 encoding. Adds empty-input fast path. |
| `FleetMachineLabels.cs` | `FleetMachineLabels` | `src/upstream/codealta/CodeAlta.Fleet/Server/FleetMachineLabels.cs` | Label validation, trimming, case-insensitive deduplication, and atomic `labels.json` read/write via `FleetAtomicFiles`. |
| `FleetMoveTransfer.cs` | `FleetMoveLimits`, `FleetMoveStates`, `FleetMoveOffer`, `FleetMoveOfferResult`, `FleetMoveChunk`, `FleetMoveChunkResult`, `FleetMoveRef`, `FleetMoveStepResult`, `FleetMoveRecord`, `FleetMoveStatus`, `FleetMovePreview`, `FleetMoveResult`, `FleetMoveStagedArchive`, `FleetMoveTransfer` | `src/upstream/codealta/CodeAlta.Fleet/NodeApi/FleetMoveContracts.cs`, `src/upstream/codealta/CodeAlta.Fleet/Moves/FleetMoveReceiver.cs`, `src/upstream/codealta/CodeAlta.Fleet/Moves/FleetMoveSender.cs`, `src/upstream/codealta/CodeAlta.Fleet/NodeApi/FleetNodeService.Moves.cs` | Standalone move DTOs, bounds (`512 KiB` chunk, `4 GiB` archive), move-id/SHA-256/offer/chunk validation, resume-offset clamping, pack-once staged archive writer, and quiet directory cleanup. Drops `CodeAlta.Orchestration`, `CodeAlta.Catalog`, and `CodeAlta.Fleet.Protocol` dependencies. |
| `FleetRepositoryPaths.cs` | `FleetRepositoryPaths` | `src/upstream/codealta/CodeAlta.Fleet/Moves/FleetRepositoryClone.cs` | Network URL validation (`https`/`http`/`ssh`/`git`/scp-like; rejects local/`file://` paths and backslashes) and safe `<cloneRoot>/<key>` containment check preventing traversal. |
| `LiveToolExitCodes.cs` | `LiveToolExitCodes` | `src/upstream/codealta/CodeAlta.LiveTool/AltaExitCodes.cs` | Stable exit codes `0`–`7`. |
| `LiveToolJsonlWriter.cs` | `LiveToolJsonlWriter` | `src/upstream/codealta/CodeAlta.LiveTool/AltaJsonlWriter.cs` | Compact JSONL result/error/warning writers. Built-in record formatting uses `Utf8JsonWriter` without reflection; record `type` defaults to `alta.*` and is customizable. |
| `LiveToolPaths.cs` | `LiveToolPaths` | `src/upstream/codealta/CodeAlta.LiveTool/BuiltInAltaCommandContributor.cs` (lines 6956–6965, 7267–7331), `src/upstream/codealta/CodeAlta.LiveTool/AltaHelpText.cs` (lines 53–56) | Windows `\\?\` / `\\?\UNC\` prefix stripping, root-preserving canonicalization, separator-boundary descendant checks, line-ending normalization, and `TryResolveSafeRelativePath` traversal guard. |
| `LiveToolText.cs` | `LiveToolText` | `src/upstream/codealta/CodeAlta.LiveTool/Scripts/CodeModeDiscovery.cs` (lines 237, 515–559, 645), `src/upstream/codealta/CodeAlta.LiveTool/Scripts/AltaScriptBinding.cs` (lines 736–741), `src/upstream/codealta/CodeAlta.LiveTool/BuiltInAltaCommandContributor.cs` (lines 2175–2176), `src/upstream/codealta/CodeAlta.Agent/Runtime/InstructionDocumentLoader.cs` (lines 673–707) | UTF-8-safe byte truncation, line-boundary truncation (hardened so `maxBytes == 0` returns `""` with `truncated = true` for non-empty input and negative throws), UTF-8 head/tail clipping (`ClipHeadTailUtf8`), surrogate-safe char truncation, `FirstSentence`, `TokenizeIdentifier`, and `EscapeHelpTemplate`. |
| `LiveToolTimeLimit.cs` | `LiveToolTimeLimit` | `src/upstream/codealta/CodeAlta.LiveTool/AltaTimeLimit.cs` | Pausable, nestable linked `CancellationTokenSource` deadline using .NET `Lock` and `Environment.TickCount64`. |
| `LiveToolTranscriptFormatter.cs` | `LiveToolCommandResult`, `LiveToolTranscriptFormatter` | `src/upstream/codealta/CodeAlta.LiveTool/AltaTranscriptFormatter.cs`, `src/upstream/codealta/CodeAlta.LiveTool/AltaContracts.cs` (lines 130–170) | Flat JSONL transcript builder enforcing record and UTF-8 byte caps (including header overhead) while dropping `CodeAlta.Agent` (`AgentToolAppResult`) dependency. |

Note: `AssemblyMarker.cs` is a Noe-authored marker type retained unchanged from the project scaffold.

## Excluded Dependencies

This extraction intentionally pulls in **none** of:
- `CodeAlta.Fleet.Update`
- `CodeAlta.ModelServers`
- `CodeAlta.Sandbox`
- `CodeAlta.Orchestration`
- `CodeAlta.Browser`

## Closure Reduction Impact (Verified Against `src/upstream/codealta/CLOSURE.md`)

Once `C08d` lands, the coordinator can drop **`CodeAlta.Fleet`**, **`CodeAlta.Fleet.Update`**, **`CodeAlta.ModelServers`**, and **`CodeAlta.LiveTool`** from the runtime closure. Combined with `C08c` and `C08f`, this reaches the target **28 runtime libraries + 3 dev tools**:

| Group | Projects | C# Files | Physical Lines |
|---|---:|---:|---:|
| Unchanged closure (`CLOSURE.md`) | 37 (30 proposed + 7 extra) | 2,321 | 518,068 |
| Dropped after `C08d`: `CodeAlta.Fleet` (141 / 34,989), `CodeAlta.Fleet.Update` (26 / 5,241), `CodeAlta.ModelServers` (20 / 7,287), `CodeAlta.LiveTool` (125 / 46,414) | −4 | −312 | −93,931 |
| Dropped by `C08c`: `CodeAlta.Agent.Copilot` | −1 | −18 | −3,824 |
| Dropped by `C08f`: `CodeAlta.Sandbox` | −1 | −24 | −5,792 |
| **Remaining target closure** | **31 (28 runtime + 3 dev tools)** | **1,967** | **414,521** |
| — Runtime libraries | 28 | 1,948 | 408,983 |
| — Dev tools (`Acp.Generator`, `CodexAppServer.Generator`, `Agent.ModelsDev.Updater`) | 3 | 19 | 5,538 |

Arithmetic check: `1,948 + 19 + 312 + 18 + 24 = 2,321` files; `408,983 + 5,538 + 93,931 + 3,824 + 5,792 = 518,068` lines.

Dependency check against the `<ProjectReference>` table in `CLOSURE.md`:
- **0** of the 31 remaining projects reference `CodeAlta.Fleet`, `CodeAlta.Fleet.Update`, `CodeAlta.ModelServers`, or `CodeAlta.LiveTool`.
- The only cross-references from the remaining 31 projects to any of the 6 dropped projects are:
  - `CodeAlta.Hosting` → `CodeAlta.Agent.Copilot` (removed in `C08c`)
  - `CodeAlta.Orchestration` → `CodeAlta.Sandbox` (removed in `C08f`)
