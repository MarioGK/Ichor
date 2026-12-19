# Noe Host Startup Latency & ReadyToRun Optimization (O19)

## Environment

- **SDK / Runtime:** .NET `11.0.100` (`Microsoft.NETCore.App` `11.0.0`, `Microsoft.AspNetCore.App` `11.0.0`)
- **Platform:** Linux `x64` (`linux-x64`, NixOS 26.05)
- **Compiler features:** `<Features>$(Features);runtime-async=on</Features>` inherited from `Directory.Build.props`
- **ReadyToRun:** `<PublishReadyToRun>true</PublishReadyToRun>` in `src/Noe.Host/Noe.Host.csproj`

## Optimizations Applied

### 1. `src/Noe.Host/Hosting/NoeHostBuilder.cs`
- **Conditional response compression registration:** `services.AddResponseCompression(...)` (Brotli/Gzip providers and options) is now registered only when `config.Web.ResponseCompression` is `true`, matching the existing `app.UseResponseCompression()` guard.
- **Static MIME type cache:** Replaced per-call LINQ `.Concat(...).Except(...).ToArray()` with a `static readonly string[] CompressedMimeTypes` array and a static options lambda.
- **Gated OpenTelemetry wiring:** `AddTelemetry` always registers the `AspNetCoreTraceInstrumentationOptions` `/_noe` path-exclusion filter when `config.Telemetry.Enabled` is `true` (preserving options-consumer expectations and caller-registered exporters), but skips `AddOpenTelemetry()`, `WithTracing()`, `WithMetrics()`, ASP.NET Core / HTTP / Runtime instrumentation, and OTel hosted services unless `config.Telemetry.OtlpEndpoint` is actually configured.
- **Static host-builder caches:** Cached `HostApplicationName`, `HostAssemblyInformationalVersion`, `TelemetrySources`, `ReadyHealthCheckTags`, `EmptyConfiguration` (used by `KestrelCertificatesOnly` when no `Kestrel:Certificates` keys exist, while still replacing Kestrel's default loader with `reloadOnChange: false`), `ExcludeNoePathsFromTrace`, and static health-check predicates.

### 2. `src/Noe.Host/Hosting/NoeServerRunner.cs`
- **Static web assets manifest guard:** `UseStaticAssets` now checks `HasStaticWebAssetsRuntimeManifest(app)` before invoking `StaticWebAssetsLoader.UseStaticWebAssets(...)`. Published outputs ship `wwwroot/` and `noe.staticwebassets.endpoints.json` without `noe.staticwebassets.runtime.json`, avoiding unnecessary `StaticWebAssetsLoader` execution on startup while preserving build-output/test behavior.
- **Zero-allocation static caches:** Cached `LoopbackHosts` (`["127.0.0.1", "localhost", "[::1]"]`) instead of allocating per call in `AddLoopbackHosts`, and narrowed `RootAliasFileProvider` to `string[]` for non-allocating `foreach` iteration over allowed static prefixes.

### 3. `src/Noe.Host/Noe.Host.csproj` & .NET 11 ReadyToRun Evaluation
- **`<PublishReadyToRun>true</PublishReadyToRun>`:** Preserved. `dotnet publish -c Release -r linux-x64 --self-contained false` succeeds with `0` warnings and `0` errors.
- **`<TieredPGO>` evaluation:** Left unset because Dynamic PGO (`TieredPGO`) is already enabled by default in .NET 8+ / .NET 11 CoreCLR (`Microsoft.NET.Sdk.targets` only emits `System.Runtime.TieredPGO` in `runtimeconfig.json` when explicitly overridden).
- **`<PublishReadyToRunComposite>` evaluation:** Left unset. In .NET 11 `Microsoft.NET.CrossGen.targets` (line 24), `PublishReadyToRunComposite` is forced to `false` whenever `SelfContained != true`, so composite R2R does not apply to framework-dependent publishes and leaving it unset avoids breaking static web assets or framework-dependent R2R deployment.
- **Runtime config:** `src/Noe.Host/runtimeconfig.template.json` was not modified (owned by O18).

## Published Output Size

Command:

```bash
dotnet publish src/Noe.Host/Noe.Host.csproj -c Release -r linux-x64 --self-contained false -o <tempDir>
```

| Metric | Value |
| --- | ---: |
| Total published directory size | `176,947,140` bytes (`168.75 MiB`) |
| Published file count | `218` files |
| `noe` native apphost | `32,144` bytes |
| `noe.dll` (R2R) | `3,734,528` bytes |
| `noe.staticwebassets.endpoints.json` | `151,174` bytes |
| `noe.staticwebassets.runtime.json` | Absent (skipped at startup) |

## Cold-Start Measurements (`noe up --demo`)

Each run spawned `<tempDir>/noe up --demo --port <ephemeralPort>` as a fresh process (note: `noe up` validates `--port` in `1..65535`, so each run bound a freshly allocated ephemeral loopback port), polled `GET /_noe/livez` until HTTP `200`, then polled `GET /_noe/readyz` until HTTP `200`, verified static asset serving (`GET /css/noe.css` and `GET /_content/Noe.Web/css/noe.css` both `200 OK`), and terminated the process via `SIGTERM`.

| Run | Port | Spawn -> `GET /_noe/livez` (200) | Spawn -> `GET /_noe/readyz` (200) | Static assets (`/css/noe.css`) | Notes |
| --- | ---: | ---: | ---: | --- | --- |
| 1 | `60445` | `1801.41 ms` | `1821.73 ms` | `200` (`89,754 B`) | First cold launch after publish |
| 2 | `60235` | `1026.33 ms` | `1045.78 ms` | `200` (`89,754 B`) | Cold process, warm OS page cache |
| 3 | `53427` | `1152.46 ms` | `1175.96 ms` | `200` (`89,754 B`) | Cold process, warm OS page cache |
| **Median** | — | **`1152.46 ms`** | **`1175.96 ms`** | **`200`** | `stage=ready`, `lifecycle=healthy` |

## Microbenchmarks

In-process host construction benchmarks are defined in `tests/Noe.Benchmarks/O19StartupBenchmarks.cs`:
- `CreateWebApplication_DefaultConfig`: `NoeHostBuilder.CreateWebApplication([], config)` with default compression on and telemetry enabled without an OTLP endpoint.
- `CreateWebApplication_CompressionOff_TelemetryOff`: `NoeHostBuilder.CreateWebApplication([], config)` with compression and telemetry disabled.
- `BuildDemoApplication`: `NoeServerRunner.BuildDemoApplication(demoConfig)`.

Run via:

```bash
dotnet run -c Release --project tests/Noe.Benchmarks/Noe.Benchmarks.csproj -- --filter '*O19StartupBenchmarks*'
```

## Security Invariants Preserved (`FX-HOST-WIRE2`)

All `FX-HOST-WIRE2` host hardening invariants remain intact and verified by unit tests:
- `ContentRootPath = AppContext.BaseDirectory` and `WebRootPath = ResolveWebRootPath()`.
- `EnvironmentName = Production` by default, ignoring `ASPNETCORE_ENVIRONMENT` and `DOTNET_ENVIRONMENT`.
- `Kestrel:Certificates`-only loader (`reloadOnChange: false`) with `urls`, `http_ports`, `https_ports`, and `preferHostingUrls` cleared.
- `TryGetNoeListener()` + `ScopeMiddleware` returning `404` on untagged Kestrel connections.
- `UnconfiguredSecretRedactor` in production with no ephemeral production vault.
- `NoeListenEndpoint.IsAnyAddress` wildcard exclusion in host allow-lists.
- `NoeHttpContextUserBridge` preferring `principal.WorkspaceId`.
- `NoeLifecycle.cs` single-process `noe.lock` advisory lockfile.
