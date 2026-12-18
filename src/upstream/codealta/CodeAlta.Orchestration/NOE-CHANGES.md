# C08f — Local sandbox removal

Based on CodeAlta `089bd4349363410d23dc886624dfab7a3f7d6ff5`. This packet changes only the orchestration project. The coordinator owns removal of the upstream sandbox project and central package pin.

## Execution contract

There are **zero silent unsandboxed fallback paths** for local sandbox requests in this project. A requested or inherited profile blocks execution with `CapabilityNotSupported`. APIs use a refusal, a failed result, or a `NotSupportedException` containing that code. Inspecting a restricted session reports the profile and its `Problem` without starting anything.

An explicit `off` is case-insensitive. An omitted choice inherits the first applicable model, provider, project, space, user or host setting. A managed sandbox requirement always wins. Only an unrestricted session may use the normal host tools, subject to their existing permission checks. A sandbox check, worker request or `outside_sandbox` command is unsupported even with full trust.

## Modified files

| File | Change |
| --- | --- |
| `CodeAlta.Orchestration.csproj` | Removed the project reference to CodeAlta.Sandbox and its transitive Microsoft.Mxc.Sdk dependency. |
| `Hosting/CodeAltaHostOptions.cs` | Removed backend and proxy options. Kept the host default profile. |
| `Hosting/CodeAltaHost.cs` | Removed backend wiring, proxy ports, profile variable resolution and the sandbox-only cache of shell secrets. Kept credential confirmation and masking. |
| `Hosting/HeadlessSessionContracts.cs` | Documented the supported headless choices. |
| `Hosting/HeadlessSessionDriver.cs` | Refused profiles before opening a session and applied explicit off before creating a draft. |
| `Hosting/CodeModeAgents.cs` | Rejected local and remote profile requests and prevented a child from bypassing parent or inherited requirements. |
| `Jobs/SessionJobService.cs` | Added the runtime check before launching a job with either the default or a supplied starter. |
| `Runtime/OwnedSessionCommandService.cs` | Passed the initial headless choice through draft creation. |
| `Runtime/SessionExecutionPolicy.cs` | Carried that choice into the execution options. |
| `Runtime/OwnedSessionCommandService.Sandbox.cs` | Rejected profiles before mutation. Allowed returning to scope selection only when the effective result is unrestricted. |
| `Runtime/SessionRuntimeService.Sandbox.cs` | Kept scope precedence and session state. Replaced backend profile resolution with an explicit refusal. Removed browser reach and proxy creation. |
| `Runtime/SessionRuntimeService.SandboxCheck.cs` | Reported unavailability and refused checks and worker configuration without starting probes. |
| `Runtime/SessionRuntimeService.SandboxTools.cs` | Guarded attachment, provider runs, built-in tools, unattended tools, jobs, MCP and script storage. Rejected outside commands before handler dispatch. |
| `Runtime/SessionRuntimeService.cs` | Enforced creation, attachment, steering, model override and policy checks. Removed worker disposal and sandbox secret reads. |
| `Runtime/SessionRuntimeService.Leases.cs` | Removed worker cleanup on lease release. |
| `Runtime/SessionRuntimeService.Memory.cs` | Resolved drafts from their descriptors when no attachment exists. |
| `Runtime/SessionPermissionService.cs` | Denied outside commands before automatic approval, review or callback registration. |
| `Runtime/Plugins/PluginOrchestrationBridge.cs` | Rejected explicit profile requests before plugin augmentation. |
| `Runtime/SessionFallbackCoordinator.cs` | Prevented provider fallback for a restricted session. |
| `Runtime/SessionRuntimeService.Branch.cs` | Refused forks requiring confinement. |
| `Runtime/SessionRuntimeService.FleetFloor.cs` | Refused remote work for restricted or unknown parents. |
| `Runtime/SessionRuntimeService.RemoteSessions.cs` | Removed the local confinement type and rejected remote child requests naming a profile. |
| `Runtime/SessionRuntimeService.SessionMoves.cs` | Blocked restricted exports and rejected incoming profiles or confinement requirements at preparation and installation. |

## Removed files

| File | Removed behavior |
| --- | --- |
| `Runtime/Sandbox/SessionSandboxWorkers.cs` | Worker pool, process and browser launch, proxy lifecycle and backend leases. |
| `Runtime/Sandbox/SandboxOutsideCommands.cs` | Outside-command schema, argument stripping, platform advice and retry suggestions. |
| `Runtime/Sandbox/SandboxedProviders.cs` | Provider allowlist for local confinement. |
| `Runtime/SessionRuntimeService.SandboxVariables.cs` | Profile variable resolution and caching. |

This file, `NOE-CHANGES.md`, records the packet and its checks.

## Verification

The project restored and built in Release with warnings treated as errors. The source scan and resolved libraries contained no dependency on the removed sandbox project or SDK.

A temporary local harness passed 75 checks. It exercised explicit off under a restrictive default, inherited profiles, malformed configuration, mandatory policy, provider and model selection, headless sessions, plugins, jobs, and outside commands under full trust. An unrestricted command ran successfully. Refused commands never created the test marker, and a policy change blocked a previously prepared job before its custom starter ran.

## C08b

The upstream pin remains CodeAlta `089bd4349363410d23dc886624dfab7a3f7d6ff5`. C08f's execution restrictions still apply.

### Host options

Leaving `CodeAltaHostOptions.NoeBridge` null preserves upstream behavior. Setting it to `new NoeOrchestrationBridgeOptions()` exposes the borrowed `CodeAltaHost.NoeBridge` and enables all three protections below. Set an individual switch to false to retain the upstream service.

| Switch | Effect |
| --- | --- |
| `DisableStatisticsArchiveTimers` | Excludes the built-in Statistics plugin before activation. Its history worker and retirement writer share the same activation, so this also excludes its cards and commands. A borrowed runtime with Statistics active is rejected. The archive directory and its sibling `.initialized` marker remain untouched for backup and import. |
| `DisableSessionResumeTimers` | Skips restoration and prevents new quota failures from scheduling timers or saving rows. `ExportPendingResumesAsync` reads all pending records, including overdue ones, through a read-only SQLite connection. This avoids the normal store's schema migration and repair behavior. Noe owns the one-time import into admission and effects. |
| `DisableLocalSessionCoordination` | Omits the lease registry, idle lease sweep and external session follower even when the host requested leases or marker watching. Noe owns peer and epoch coordination. |

### Command and event contract

Use `INoeSessionActorBridge.SubmitAsync` only after Noe's E02b admission service authorizes and persists the command. The bridge echoes the command ID, session ID and owner epoch. Noe owns durable receipts, payload conflict checks and epoch fencing. The upstream command ID remains an in-memory retry key.

- `Start` takes a new hyphenated GUID session ID, a configured provider key and optionally a catalog project ID and title. `Open` attaches an existing session. `Send` addresses an attached session.
- Pass the target from `GetStateAsync` to `Steer`, `Interrupt` and `Compact`. The owner rechecks the observed attachment and run on its actor. The normal idle compact route consults the optional C08a `CompactionHook` on capable attachments. `Close` disposes an idle attachment and ends its subscriptions while preserving the journal.
- Results report `Accepted`, `Busy`, `NotFound` or `Failed`. An owned receipt reports command completion. Interrupt acceptance means cancellation was signalled. Cancelling a wait after admission leaves the owner's work running.
- Enumerate `SubscribeAsync` before reading state. Each subscriber has a bounded live stream separate from CodeAlta's original reader. Cursor positions span sessions within one runtime. The state cursor is sampled before the actor query. Buffer overflow ends the affected stream with an error so the reader can resynchronize. Durable replay belongs to Noe.

### Integration points and verification

The host options and composition live in `Hosting/CodeAltaHostOptions.cs` and `Hosting/CodeAltaHost.cs`. The upstream runtime edits cover hook lifetime in `Runtime/AgentHub.cs`, timer guards in `Runtime/SessionFallbackCoordinator.Resume.cs` and live publication in `Runtime/SessionRuntimeEventPublisher.cs`. The facade, owner and runtime partials, export and smoke test live under `NoeBridge/`. The project excludes the standalone test from the production assembly.

Run from the repository root with the .NET 11 SDK.

```sh
./scripts/build-token.sh dotnet build src/upstream/codealta/CodeAlta.Orchestration/CodeAlta.Orchestration.csproj -c Release -m:2 -nodeReuse:false --nologo
./scripts/build-token.sh dotnet run --file src/upstream/codealta/CodeAlta.Orchestration/NoeBridge/Tests/BridgeSmoke.cs -c Release
```
