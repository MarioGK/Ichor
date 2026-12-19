# Noe Memory, GC Runtime Configuration & LOH Allocation Audit (O18)

## 1. `.NET 11` GC Runtime Configuration (`src/Noe.Host/runtimeconfig.template.json`)

`src/Noe.Host/runtimeconfig.template.json` configures CoreCLR's garbage collector for `Noe.Host` (`noe.dll`) across both resource-constrained homelab / sandbox nodes and multi-core anchor nodes:

```json
{
  "configProperties": {
    "System.GC.Server": true,
    "System.GC.DynamicAdaptationMode": 1,
    "System.GC.ConserveMemory": 5,
    "System.GC.HeapHardLimitPercent": 75
  }
}
```

### Rationale

| Property | Value | Verified in `.NET 11.0` `libcoreclr.so` | Purpose |
| --- | --- | --- | --- |
| `System.GC.Server` | `true` | Yes (`System.GC.Server`) | Enables Server GC with per-heap parallel mark/sweep for high-concurrency SSE fan-out, SQLite actor throughput, and multi-thread agent turns on anchor hosts. |
| `System.GC.DynamicAdaptationMode` | `1` | Yes (`System.GC.DynamicAdaptationMode`) | Explicitly enables DATAS (Dynamic Adaptation To Application Sizes) so Server GC dynamically scales heap count up on busy multi-core anchors and shrinks back down on idle or small homelab/sandbox nodes instead of pre-allocating full per-core heaps. |
| `System.GC.ConserveMemory` | `5` | Yes (`System.GC.ConserveMemory`) | Mid-range memory conservation (`0`–`9` scale) trading slight GC frequency for tighter steady-state RSS and LOH/SOH fragmentation control on memory-constrained nodes. |
| `System.GC.HeapHardLimitPercent` | `75` | Yes (`System.GC.HeapHardLimitPercent`) | Caps the managed GC heap at 75% of available system/cgroup memory (decimal percentage in `runtimeconfig.json`; distinct from hex in `DOTNET_GCHeapHardLimitPercent`) so GC triggers backpressure and reclamation well before the Linux OOM killer terminates `noe`. |

### Verified Emitted `artifacts/bin/Noe.Host/release/noe.runtimeconfig.json`

Built with `./scripts/build-token.sh dotnet build src/Noe.Host/Noe.Host.csproj -c Release -m:2 -nodeReuse:false --nologo` (0 warnings, 0 errors). Exact emitted file:

```json
{
  "runtimeOptions": {
    "tfm": "net11.0",
    "frameworks": [
      {
        "name": "Microsoft.NETCore.App",
        "version": "11.0.0"
      },
      {
        "name": "Microsoft.AspNetCore.App",
        "version": "11.0.0"
      }
    ],
    "configProperties": {
      "System.GC.Server": true,
      "System.GC.DynamicAdaptationMode": 1,
      "System.GC.ConserveMemory": 5,
      "System.GC.HeapHardLimitPercent": 75,
      "System.Reflection.Metadata.MetadataUpdater.IsSupported": false,
      "System.Reflection.NullabilityInfoContext.IsSupported": true,
      "System.Runtime.Serialization.EnableUnsafeBinaryFormatterSerialization": false
    }
  }
}
```

### Runtime Boot & Configuration Verification

1. `dotnet artifacts/bin/Noe.Host/release/noe.dll --help` booted cleanly with exit code `0`.
2. `./scripts/build-token.sh dotnet test tests/Noe.UnitTests/Noe.UnitTests.csproj -c Release -m:2 -nodeReuse:false --filter "FullyQualifiedName~HostWiringTests"` passed **57/57** tests (0 failed, 0 skipped, 14 s).
3. Executing `O18MemoryLohBenchmarks` directly with `dotnet exec --runtimeconfig artifacts/bin/Noe.Host/release/noe.runtimeconfig.json` reported from CoreCLR:
   - `GC=Concurrent Server` (`GCSettings.IsServerGC = True`)
   - `GC.GetConfigurationVariables()`: `ServerGC=True`, `GCDynamicAdaptationMode=1`, `GCHeapHardLimitPercent=75`, `GCHeapHardLimit=25769803776` (24.0 GiB = 75% of the host's 32 GiB effective limit).
   - Note: `GC.GetConfigurationVariables()` in CoreCLR does not mirror `GCConserveMemory` in its dictionary output; CoreCLR reads `System.GC.ConserveMemory` directly from `runtimeconfig.json` `configProperties` (`CLRConfig`).

---

## 2. Read-Only LOH Allocation Audit Across `src/` (>= 85,000 Bytes)

In .NET 11, objects >= **85,000 bytes** (~83.0 KiB) are allocated directly on the Large Object Heap (LOH / Generation 3) and can only be reclaimed during full Gen2 collections. This audit scanned all first-party `src/Noe.*` projects in `Noe.slnx` for `new byte[...]`, `Array.Resize`, `ArrayBufferWriter<byte>`, `MemoryStream`, `File.ReadAllBytes`, and large collection backing arrays. (Code fixes are intentionally deferred to disjoint packets `O04`, `O07`, `O12`, `O15`, and follow-up perf packets.)

### 2.1 High-Priority LOH-Capable Sites (>= 85,000 Bytes Possible)

| Location | Allocation Pattern | Effective Ceiling / Trigger | Impact & Recommended Follow-Up |
| --- | --- | --- | --- |
| `src/Noe.Web/Sse/DatastarSseFormatter.cs:116-127` | `new ArrayBufferWriter<byte>(htmlUtf8.Length + 96)` + `buffer.WrittenSpan.ToArray()` | Any fat-morph / main-region HTML patch >= ~83 KiB | **Measured hot path:** For a 96 KiB HTML payload, `ArrayBufferWriter` allocates ~98 KiB (LOH), doubles on multi-line `data: elements ` prefix expansion to ~197 KiB (LOH), then `.ToArray()` allocates ~110 KiB (LOH) = **405,853 B / 3 LOH arrays per frame**, driving **124.5 Gen2/1k ops** (Workstation) / **7.8 Gen2/1k ops** (Server). Use `PooledByteBufferWriter` for the formatting scratch buffer and avoid double-buffering on direct pipe writes. |
| `src/Noe.Web/Streaming/NoeSseFrameWriter.cs:489-522` | `DatastarSseFormatter.FormatPatchElements(...)` + `Concat` (`new byte[length]`) | Combined `#main` + `noe-stream-scroll` refresh frames >= 85 KiB | Allocates `mainPatch`, `streamPatch`, and a third concatenated `byte[]` on LOH when `refreshStream == true`. Write both frames sequentially into a single `PooledByteBufferWriter` or stream directly to `PipeWriter`. |
| `src/Noe.Web/Streaming/NoeStreamContracts.cs:176` | `new byte[SpanOpen.Length + UTF8.GetByteCount(encoded) + SpanClose.Length]` | Large single token delta >= ~85 KiB | Small for normal token deltas (128 B -> 528 B total), but unbounded if a single provider delta chunk is > 85 KiB. Consider streaming/chunking or pooled encoding for large deltas. |
| `src/Noe.Web/Endpoints/NoeAppEndpoints.cs:2259` | `bytes = new byte[checked((int)file.Length)]` | Fallback upload path when `store is null` (up to `maxBytes`, multi-MiB) | Production uses `AttachmentCasStore.StageAsync` (streamed), but demo/in-memory fallback materializes the entire uploaded file onto LOH. |
| `src/Noe.Web/Streaming/InMemoryNoeEventStream.cs:16,19` | `List<StreamEntry>` growing to `DefaultCapacity = 50_000` | `65,536 * 8 = 524,288` B backing array on LOH (demo/dev mode only) | Production uses `SqliteEventStream` (`StreamRingBuffer` with `InMemoryRingCapacity = 8_192` -> `65,536` B, safely on SOH). |
| `src/Noe.Mesh/Replication/JournalAttachmentReplicator.cs:1063,1192` | `bytes = new byte[stream.Length]` | Up to `_options.MaxAttachmentBytes` (default **50 MiB** via `JournalStorageOptions.DefaultAttachmentMaxBytes`) | Replicating any attachment >= 85 KiB allocates the entire blob on LOH, and then `JournalReplicationCodec.Encode` (`src/Noe.Mesh/Replication/JournalReplicationCodec.cs:24`) allocates a **second** `new byte[5 + header + payload]` copy on LOH (2× blob size on LOH per RPC!). Stream or chunk attachment RPCs over pooled buffers. |
| `src/Noe.Mesh/Replication/JournalAttachmentReplicator.cs:1546` | `using var frameMs = new MemoryStream()` (oversized frame fallback) | Up to `JournalStorageOptions.DefaultMaxFrameLineBytes` (**16 MiB**) | Geometric `MemoryStream` growth across 128 KiB -> 256 KiB -> ... -> 16 MiB produces multiple LOH arrays for oversized single frames. |
| `src/Noe.Data/Journals/ThreadJournalStore.cs:488` | `var buffer = new byte[toRead]` in `ReadChunkAsync` | `DefaultChunkMaxBytes = 1 MiB` (`MaxChunkBytes` default 256 KiB in replication) | Every journal chunk read >= 85 KiB allocates a fresh LOH `byte[]`. Pooling via `IMemoryOwner<byte>` / `ArrayPool<byte>.Shared` would eliminate replication LOH churn. |
| `src/Noe.Data/Journals/JournalFrame.cs:156` | `var lineWithNewline = new byte[lineSpan.Length + 1]` | Up to `MaxFrameLineBytes` (**16 MiB**) | Frames with large tool outputs/diffs (>= 85 KiB) allocate both `ArrayBufferWriter<byte>` growth buffers and `lineWithNewline` on LOH. |
| `src/Noe.Queues/Engine/SqliteQueueEngine.cs:1857` | `ReadBlob`: `byte[] buffer = new byte[length]` | Fallback when SQLite reader does not return `byte[]` directly | Currently only used for digests/small blobs, but unbounded if large blobs are stored; keep payload blobs bounded or pooled. |
| `src/Noe.GitHub/Ingress/GitHubWebhookIngress.cs:183` | `new MemoryStream(payload.ToArray(), writable: false)` in `IngestReconciledAsync` | Up to `DefaultMaxBodyBytes` (**25 MiB**) | Unnecessarily copies `ReadOnlyMemory<byte>` into a brand-new `byte[]` on LOH before passing to `GitHubEventNormalizer`. Use `MemoryMarshal.TryGetArray` or a `ReadOnlyMemoryStream` wrapper with zero copy. |
| `src/Noe.GitHub/Ingress/GitHubInboxStore.cs:431` | `new ArrayBufferWriter<byte>(e.PayloadJson.Length + 1024)` | Bounded by normalized envelope (large captured comment/review up to 65,536 chars -> ~66–196 KiB UTF-8) | Can cross 85 KiB when a captured GitHub review/comment body approaches `MaxCapturedStringChars = 65_536`. |
| `src/Noe.Provider.Antigravity/AntigravityWorkspaceFileReader.cs:37-42` | `new byte[min(limit, 64 KiB)]` + `Array.Resize` doubling | Caller-supplied `maxBytes` (> 64 KiB doubles to 128 KiB+ on LOH) | Reading workspace files > 64 KiB triggers LOH resizing and copies. Use `PooledByteBufferWriter` or stream directly into `StreamReader`. |
| `src/Noe.Providers/Claude/Transport/ClaudeLineSplitter.cs:23,66` | `_buffer = new byte[min(maxLineBytes, 16 KiB)]` + `Array.Resize` doubling | Up to `_maxLineBytes` (if > 85 KiB, `_buffer` stays pinned on LOH for the transport lifetime) | Acceptable if long-lived per session, but intermediate doubling steps (128 KiB, 256 KiB, ...) leave LOH garbage before stabilizing. |
| `src/Noe.Compaction/Claude/ClaudeCompactionBridge.cs:88,151-152,166-176` & `ClaudeRecovery.cs:113` | `File.ReadAllBytes(...)`, `StringBuilder` -> `Utf8.GetBytes`, `[.. copyBytes, .. rendered]` | Full Claude session JSONL transcript (commonly 100 KiB – 10+ MiB) | Cold path (compaction only), but materializes multiple simultaneous LOH copies (`copyBytes`, `sourceBytes`, `rendered`, `staged`, plus UTF-16 `string`). |
| `src/Noe.Sandboxes/Agent37/Agent37WebhookVerifier.cs:262` | `byte[] payload = new byte[prefixBytes.Length + rawBodyBytes.Length]` | Webhook body length (>= 85 KiB enters LOH) | Replace with `IncrementalHash.CreateHMAC(HashAlgorithmName.SHA256, keyBytes)` to hash `prefixBytes` and `rawBodyBytes` with zero payload copy. |
| `src/Noe.Secrets/Crypto/VaultCipher.cs:41,68` | `new byte[plaintext.Length]` / `new byte[envelope.Ciphertext.Length]` | Bounded by secret value size (normally < 4 KiB; LOH only if > 85 KiB secret) | Low frequency; enforce secret size caps if not already bounded upstream. |

### 2.2 Verified SOH-Bounded / Safe Sites (< 85,000 Bytes)

These `new byte[...]` sites were inspected and verified to remain below the 85,000-byte LOH threshold under default limits:

- `src/Noe.Git/Transfer/HardenedTarArchive.cs:225`: `new byte[81920]` (80 KiB, safe SOH; prefer `ArrayPool<byte>.Shared` under concurrent imports).
- `src/Noe.Mesh/Replication/JournalAttachmentReplicator.cs:247`: `new byte[81_920]` (80 KiB, safe SOH; prefer `ArrayPool<byte>.Shared`).
- `src/Noe.Registry/Skills/SkillBundleHasher.cs:17,116`: `StreamBufferSize = 81920` (80 KiB, safe SOH; reused across all files in a bundle).
- `src/Noe.Agents/Drive/NestedAgentsLoader.cs:172`: capped at `DriveStoreOptions.DefaultMaxAgentsFileBytes = 64 * 1024` (64 KiB, SOH by default; only LOH if overridden > 85 KiB).
- `src/Noe.Desktop/BootstrapTarget.cs:322`: capped at `MaxBootstrapCodeFileBytes = 16 * 1024` (16 KiB, safe SOH).
- `src/Noe.Providers/DirectApi/DirectApiProviderAdapter.cs:872`: capped at `MaxErrorBytes = 16 * 1024` (16 KiB, safe SOH).
- `src/Noe.Registry/Mcp/McpConfigImporter.cs:58`: capped at `64 * 1024` (64 KiB, safe SOH).
- `src/Noe.Queues/Stream/StreamRingBuffer.cs:28`: `new StreamEntry[8_192]` -> `65,536` B (64 KiB reference array on x64, safe SOH).
- Small fixed buffers (<= 16 KiB): `NetBirdCliRunner.cs:161` (`8192`), `GitProcessRunner.cs:90` (`8192`), `OpenCodeProviderFactory.cs:385` (`8192`), `SharedSnapshotPage.razor:123` (`8192`), `OpenCodeVersionProbe.cs:351` (`4096`), `StaticHostProvider.cs:303` (`<= 4096`), `AntigravityMcpReadinessClient.cs:273` (`16384`), `NoeSseFrameWriter.cs` (Sse) (`29`), `NoeSseAppHandler.cs:237` (`32`), `SqliteQueueEngine.cs:238` (`32`).

### 2.3 Already-Pooled / Zero-LOH Exemplars

- `src/Noe.Web/Rendering/PooledByteBufferWriter.cs`: rents growable buffers from `ArrayPool<byte>.Shared` and hands off without copying via `DetachToPooledHtml()`.
- `src/Noe.GitHub/Ingress/StreamingJsonFieldExtractor.cs:92-138`: forward-only `Utf8JsonReader` over an `ArrayPool<byte>.Shared`-rented 64 KiB refillable buffer; validated in O18 benchmarks with **0 Gen2 / LOH collections** on a 256 KiB payload.
- `src/Noe.GitHub/Ingress/GitHubWebhookBodySpooler.cs:99-181`: pools read chunks and inline buffers via `ArrayPool<byte>.Shared`, spilling > 256 KiB bodies to staging files.
- `src/Noe.Web/Sse/NoeUiCommandHandler.cs:149`, `src/Noe.Web/Pty/PtyEndpoints.cs:326`, `src/Noe.Providers/Claude/Transport/ProcessClaudeStreamTransport.cs:135`, `src/Noe.Data/Journals/ThreadJournalStore.cs:1037,1158`: all properly rent and return via `ArrayPool<byte>.Shared`.

*(Note: `src/upstream/codealta/**` contains vendored upstream reference code not included in `Noe.slnx` and is excluded from the `Noe.Host` runtime audit.)*

---

## 3. Measured BenchmarkDotNet & `GC.GetGCMemoryInfo()` Results

All measurements were collected from [`tests/Noe.Benchmarks/O18MemoryLohBenchmarks.cs`](../../tests/Noe.Benchmarks/O18MemoryLohBenchmarks.cs) on:

- **Host:** Linux NixOS 26.05 (Yarara), Intel Xeon CPU E5-2660 v4 2.00GHz (1 CPU, 46 logical / 46 physical cores)
- **Runtime / SDK:** `.NET 11.0.0 (11.0.0, 11.0.26.53018)`, X64 RyuJIT x86-64-v3, `.NET SDK 11.0.100`
- **BenchmarkDotNet:** `v0.15.8`, `InProcessEmitToolchain` (used because BDN 0.15.8's `CsProjCoreToolchain` does not yet recognize the `net11.0` `RuntimeMoniker`), `--warmupCount 1 --iterationCount 3 --launchCount 1`, `[MemoryDiagnoser]`

### 3.1 Full Hot-Path Suite (Default Workstation GC)

Command:
```bash
dotnet artifacts/bin/Noe.Benchmarks/release/Noe.Benchmarks.dll --filter '*O18*' --warmupCount 1 --iterationCount 3 --launchCount 1
```

| Method | Mean | Error | StdDev | Gen0 / 1k | Gen1 / 1k | Gen2 / 1k | Allocated / op |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `SSE WritePatchElements 4KiB (pooled IBufferWriter)` | 1,844.3 ns | 2,017.9 ns | 110.61 ns | - | - | - | 0 B |
| `SSE FormatPatchElements 4KiB (alloc byte[])` | 5,570.6 ns | 3,488.1 ns | 191.19 ns | 2.0676 | 0.0610 | - | 17,304 B |
| `SSE FormatPatchElements 96KiB (LOH >= 85KiB)` | 319,894.5 ns | 128,162.5 ns | 7,025.02 ns | 124.5117 | 124.5117 | **124.5117** | **405,853 B** |
| `SSE EncodeDeltaSpan 128B` | 470.5 ns | 637.8 ns | 34.96 ns | 0.0629 | - | - | 528 B |
| `StreamRing InMemory Append` | 248.0 ns | 148.5 ns | 8.14 ns | 0.0248 | 0.0246 | - | 208 B |
| `StreamRing SqliteEventStream Append` | 387,701.2 ns | 1,361,763.2 ns | 74,642.83 ns | 0.4883 | - | - | 7,641 B |
| `Queue SqliteQueueEngine Enqueue` | 2,526,508.6 ns | 7,615,991.3 ns | 417,458.18 ns | - | - | - | 10,597 B |
| `JSON Extract GitHub Webhook 4KiB` | 27,419.5 ns | 103,228.0 ns | 5,658.27 ns | 1.9531 | 0.0305 | - | 16,409 B |
| `JSON Extract GitHub Webhook 256KiB (pooled stream)` | 389,919.2 ns | 263,327.6 ns | 14,433.88 ns | 0.9766 | - | - | 10,466 B |
| `GC GetGCMemoryInfo + GetTotalAllocatedBytes` | 113.7 ns | 326.4 ns | 17.89 ns | 0.0343 | - | - | 288 B |

### 3.2 `Noe.Host` Emitted `noe.runtimeconfig.json` Comparison (Server GC + DATAS + ConserveMemory=5 + HeapHardLimitPercent=75)

Command:
```bash
dotnet exec --runtimeconfig artifacts/bin/Noe.Host/release/noe.runtimeconfig.json \
  artifacts/bin/Noe.Benchmarks/release/Noe.Benchmarks.dll \
  --filter '*O18*LohFrame*' '*O18*GcTelemetry*' --warmupCount 1 --iterationCount 3 --launchCount 1
```

| Method | Mean | Error | StdDev | Gen0 / 1k | Gen1 / 1k | Gen2 / 1k | Allocated / op |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `SSE FormatPatchElements 96KiB (LOH >= 85KiB)` | 1,012,861.0 ns | 3,420,569.3 ns | 187,492.95 ns | 7.8125 | 7.8125 | **7.8125** | **405,311 B** |
| `GC GetGCMemoryInfo + GetTotalAllocatedBytes` | 478.5 ns | 1,741.5 ns | 95.46 ns | 0.0024 | - | - | 288 B |

### 3.3 Exact `GC.GetGCMemoryInfo()` & `GC.GetConfigurationVariables()` Snapshots

Captured in `[GlobalCleanup]` immediately after benchmark execution:

| Run & Benchmark | `IsServerGC` | `DynamicAdaptationMode` | `HeapHardLimitPercent` | `HeapSizeBytes` | `LohAfterBytes` (Gen3) | `PohAfterBytes` (Gen4) | `TotalAvailableMemoryBytes` | `AllocatedDeltaBytes` |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Workstation: `SSE WritePatchElements 4KiB (pooled)` | `False` | `1` | `0` | 2,462,456 B | 1,652,792 B | 24,528 B | 25,769,803,776 B | 966,128 B |
| Workstation: `SSE FormatPatchElements 96KiB (LOH)` | `False` | `1` | `0` | 2,776,672 B | 1,955,320 B | 24,528 B | 25,769,803,776 B | 5,819,533,704 B |
| Workstation: `JSON Extract GitHub Webhook 256KiB` | `False` | `1` | `0` | 3,009,864 B | 2,086,448 B | 24,528 B | 25,769,803,776 B | 150,976,288 B |
| `noe.runtimeconfig.json`: `SSE FormatPatchElements 96KiB (LOH)` | `True` | `1` | `75` | 2,669,616 B | 2,143,392 B | 24,528 B | 25,769,803,776 B | 2,906,420,904 B |
| `noe.runtimeconfig.json`: `GC GetGCMemoryInfo` | `True` | `1` | `75` | 821,736 B | 302,528 B | 24,528 B | 25,769,803,776 B | 4,228,975,736 B |

### 3.4 Key Takeaways

1. **Zero-allocation SSE path works when pooled:** `DatastarSseFormatter.WritePatchElements` into a reused `PooledByteBufferWriter` runs at **1.84 µs** with **0 B/op** allocated.
2. **Fat-morph SSE formatting is the #1 LOH hot spot:** `DatastarSseFormatter.FormatPatchElements` on a 96 KiB HTML body allocates **405.8 KiB/op** (4.2× payload size across 3 LOH arrays) and triggers **124.5 Gen2 GCs / 1k ops** under Workstation GC (and **7.8 Gen2 GCs / 1k ops** at **1.01 ms/op** under 46-core Server GC). Moving its scratch buffer to `PooledByteBufferWriter` (in the SSE optimization packet) will cut LOH churn by ~75% immediately.
3. **Pooled streaming JSON extraction stays completely off LOH:** `GitHubEventNormalizer.NormalizeAsync` (backed by `StreamingJsonFieldExtractor`) parsed a 256 KiB webhook payload in **389.9 µs** with only **10,466 B/op** allocated and **0 Gen2 collections**.
4. **Stream ring & SQLite queue enqueue stay off LOH:** `InMemoryNoeEventStream.AppendAsync` (**208 B/op**), `SqliteEventStream.AppendAsync` (**7,641 B/op**), and `SqliteQueueEngine.EnqueueAsync` (**10,597 B/op**) all stay entirely in SOH with **0 Gen2 collections**.
5. **`GC.GetGCMemoryInfo()` allocates 288 B per call:** Keep GC memory introspection on periodic telemetry scrape intervals rather than per-message hot loops; use `GC.GetTotalAllocatedBytes(precise: false)` when an allocation-free counter is needed.
