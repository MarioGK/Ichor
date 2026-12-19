# Phase D End-to-End Performance Report (`O01–O20`)

> **Pinned Pre-Phase-D Baseline (`-c Release`):** `b2172248574b0f83e4a038b7f3e69b5dc157872dfc2397eaf9cc7596cb44db00` (`b217224`)  
> **Post-Phase-D Snapshot (`-c Release`):** `a13a608883a38895e1e97d3469866a651245b7e0ee75156585d03fd490051504` (`a13a608`)  
> **Structured Baselines:** [`tests/Noe.Benchmarks/Baselines/b217224-baseline.json`](../../tests/Noe.Benchmarks/Baselines/b217224-baseline.json) | [`tests/Noe.Benchmarks/Baselines/a13a608-post-phase-d.json`](../../tests/Noe.Benchmarks/Baselines/a13a608-post-phase-d.json)  
> **Companion Reports:** [SQLite EQP (`O01`)](./eqp/noe-db-eqp.md) | [Docker Layers (`O09`)](./docker-layers.md) | [Client Assets (`O16`)](./client-assets.md) | [Memory & GC (`O18`)](./memory.md) | [Startup & R2R (`O19`)](./startup.md)

---

## 1. Executive Summary & Environment

Phase D executed 19 optimization packets (`O01–O19`) spanning SQLite storage, queues, SSE/Razor streaming, execution/outbox scheduling, providers, compaction, git snapshotting, durable events, GitHub webhook ingress, client assets, GC tuning, Docker layer hygiene, and host startup, followed by correctness audit passes (`O-FINAL-PRE` `ef56cdc`, `FX-EVSEC5` `86abe72`, `O-FINAL-A` `a757d56`).

### Measurement Environment

| Field | Value |
| --- | --- |
| **Host OS** | Linux NixOS 26.05 (Yarara) |
| **CPU** | Intel Xeon CPU E5-2660 v4 @ 2.00 GHz (1 CPU, 46 logical / 46 physical cores) |
| **SDK / Runtime** | `.NET SDK 11.0.100`, `.NET 11.0.0 (11.0.26.53018)`, X64 RyuJIT x86-64-v3 |
| **BenchmarkDotNet** | `v0.15.8`, `InProcessEmitToolchain` (`--inProcess` required on `net11.0` preview because `CsProjCoreToolchain` throws `NotImplementedException` for `RuntimeMoniker.NotRecognized`) |
| **Baseline Suite (`b217224`)** | `37/37` projects built (`0` warnings, `0` errors, `13.47 s`); full test run `4,093` passed / `0` failed / `7` skipped (`5` live cloud + `2` Playwright) |
| **Post-Phase-D Load Test Host Load (`a13a608`)** | Load average `1.84, 2.54, 2.48` across 46 cores (`Noe.LoadTests` `10/10` passed, `0` warnings/errors, `3.0549 s`) |

### Key Outcomes (Measured)

- **Paired microbenchmarks (`O01`, `O04`, `O05`, `O06`, `O11`, `O12`, `O14`, `O15`):** Broad, verified latency and allocation reductions, including `8.24×` faster warm DB restart (`O01`, `-95.3%` alloc), `3.45×` faster SQLite read-pool checkout after restoring all 6 reader PRAGMAs (`O05` post-`M1` Default, `-84.6%` alloc) and `2.48×` faster single-write commit (`-56.1%` alloc), `1.38×–2.07×` faster SQLite queue operations (`O06`), `125.7×` faster stale-epoch retirement (`O11`, `-96.0%` alloc), `13.9×` faster transcript cut-point scanning (`O12`, `-95.1%` alloc), `25.8×` faster multi-handler event filtering (`O14`, `-96.7%` alloc), and `-86.6%` to `-98.3%` lower GitHub webhook ingress allocations (`O15`).
- **End-to-end `-c Release` load tests (`T11a` / `T11b`, `b217224` → `a13a608`):** Total `Noe.LoadTests` wall time edged down `3.0961 s → 3.0549 s` (`-1.3%`). Queue/execution scenarios (`T11a`) improved on throughput and control latency (`S1` enqueue throughput `+88.5%` / `43.4 → 23.0 ms`, `S2` wall `-20.0%` and `ctrl_dispatch` `-68.8%`, `S3` admission `+7.1%`, `S4` CommitNotifier `p99` `57.3 → 48.1 µs` `-16.1%`), though `S1` wakeup tail regressed (`p95` `139.8 → 981.1 µs`, `p99` `14.7 → 19.7 ms`; single run, `51–52` samples). On single-run parallel xUnit `T11b` SSE scenarios, `S1` `heap_delta` fell `8.67 → 7.43 MiB` (`-14.3%`) and `S4` lag resync fell `796.5 → 724.2 ms` (`-9.1%`), while sub-100 ms single-run wall clocks were slightly slower (`S1` wall `84.7 → 96.0 ms` `+13.3%`, `S3` `337.6 → 344.3 ms` `+2.0%`, `S5` `105.2 → 107.6 ms` `+2.3%`).
- **Assets, GC, Docker, Startup:** Non-chat first-load JS dropped `63.42 → 27.07 KB` gzip-6 (`O16`, passing the `<40 KB` budget); Server GC + DATAS + `ConserveMemory=5` + `HeapHardLimitPercent=75` shipped in [`runtimeconfig.template.json`](../../src/Noe.Host/runtimeconfig.template.json) (`O18`); final-stage Docker `RUN` layers dropped (`9 → 2`, `5 → 3`, `2 → 1`) under BuildKit `--check` (`O09`); and framework-dependent `linux-x64` R2R publish reached `168.75 MiB` with `1,152.46 ms` median cold-start `/_noe/livez` (`O19`).
- **Scope Boundary:** `a13a608` is the post-Phase-D measurement snapshot for this report. The final `Noe.Events` prelude security re-check and the final whole-solution `Noe.slnx` ReadyToRun publish verification follow separately.

---

## 2. Measurement Classification & Honesty Policy

Every figure in this report and in `tests/Noe.Benchmarks/Baselines/*.json` comes directly from measured `-c Release` runs, existing `docs/perf/*.md` audits, or direct byte/gzip measurements on this worktree. No values are interpolated or extrapolated. Measurements fall into five distinct evidence classes:

1. **Paired Before/After BenchmarkDotNet (`O01`, `O04`, `O05`, `O06`, `O11`, `O12`, `O14`, `O15`):** Identical benchmark methods executed pre- and post-packet on the same host and toolchain. Each packet's "before" run was taken on its own parent commit (`b217224` for `O01`/`O04`/`O05`/`O06`/`O11`/`O12`/`O15`; `97354c7` for `O14`, which branched after `FX-EVSEC5`). Where a post-audit fix changed a measured hot path (`O05` `ReadPool_OpenAsync` in `ef56cdc`), both pre-fix and post-fix re-measurements are reported explicitly.
2. **Post-Only BenchmarkDotNet (`O02`, `O03`, `O07`, `O08`, `O10`, `O17`, `O18`):** Absolute post-optimization baselines where pre-Phase-D implementations were not separately benchmarked in-process. No before/after speedup ratios are claimed.
3. **Clean-vs-Dirty Path Comparison (`O13`):** Compares the clean-repo fast path against the dirty-repo path within `21f52e63`. This is explicitly **not** a pre- vs post-Phase-D speedup of the same operation.
4. **Static / Asset / Publish Audits (`O09`, `O16`, `O19`):** Static Dockerfile `RUN` counts validated via `docker buildx build --check` (`O09`, no full multi-GB `docker build`), exact `wwwroot/` byte and gzip-6 measurements (`O16`, including post-`117d893`/`c46c1c9` re-measurements at `a13a608`), and published R2R size + 3 cold-start runs (`O19`).
5. **Single-Run `-c Release` Integration Load Tests (`T11a` / `T11b`):** End-to-end xUnit integration runs at `b217224` vs `a13a608`. All scenarios—including single-run jitter and regressions—are reported verbatim.

---

## 3. End-to-End Integration Load Tests (`T11a` / `T11b`, `-c Release`)

Suite summary (`Noe.LoadTests`, `10/10` passed, `0` warnings/errors): **`3.0961 s` (`b217224`) → `3.0549 s` (`a13a608`)** (`-1.3%`).

### 3.1 `T11a` — Queue, SQLite Writers, Backpressure & CommitNotifier (`QueueAndExecutionLoadTests`)

| Scenario & Metric | Baseline (`b217224`) | Post-Phase-D (`a13a608`) | Delta | Notes |
| --- | ---: | ---: | ---: | --- |
| **S1: 96 streams × 3 nodes** — wall | `275.4 ms` | `261.5 ms` | **-5.0%** | `1,632` events, `564` stream rows |
| S1 — event throughput | `5,927 ev/s` | `6,242 ev/s` | **+5.3%** | |
| S1 — FULL-sync enqueue throughput (96 items) | `2,210 enq/s` (`43.4 ms`) | `4,166 enq/s` (`23.0 ms`) | **+88.5%** (`-47.0%` wall) | Driven by `O05`/`O06` writer & queue optimizations |
| S1 — stream row throughput | `2,048 rows/s` | `2,157 rows/s` | **+5.3%** | |
| S1 — wakeup latency `p50` | `69.2 µs` (`52` samples) | `69.0 µs` (`51` samples) | `-0.3%` | Parity on median |
| S1 — wakeup latency `p95` / `p99` / `max` | `139.8 / 14,747.8 / 14,747.8 µs` | `981.1 / 19,700.4 / 19,700.4 µs` | `+601.8%` / `+33.6%` | Single-run tail jitter over 51–52 samples |
| S1 — SQLite batches (`main` / `stream`) | `22` (`204` items) / `53` (`564` items) | `23` (`204` items) / `53` (`564` items) | — | `busy_errors=0`, `retries=0` in both |
| S1 — focus & ring invariants | `192` focused / `1,344` suppressed / `100.0%` ring (`3/0`) | `192` focused / `1,344` suppressed / `100.0%` ring (`3/0`) | Exact match | `192` block finals, `96` turns, `192` journal writes |
| S1 — memory (`heap_before` / `peak_heap` / `working_set`) | `9.43` / `15.68` / `165.49 MiB` | `5.39` / `13.58` / `165.20 MiB` | `-13.4%` peak heap / `-0.2%` WS | |
| **S2: Backpressure (63 bg + 1 reserved fg)** — wall | `263.5 ms` | `210.8 ms` | **-20.0%** | `63/64` bg cap, `97` turns / `1` ctrl / `14` hk acked, `0` busy |
| S2 — foreground admission (`fg_admit`) | `9.89 ms` | `7.71 ms` | **-22.0%** | |
| S2 — control dispatch (`ctrl_dispatch`) | `16.74 ms` | `5.23 ms` | **-68.8%** | |
| **S3: Admission Burst (200 reqs: 100 new + 100 replay)** — wall | `186.7 ms` | `174.4 ms` | **-6.6%** | `100` receipt rows, `100` effect rows, `0` busy |
| S3 — throughput (`req/s`) / batches | `1,071 req/s` (`19` batches) | `1,147 req/s` (`20` batches) | **+7.1%** | |
| **S4: CommitNotifier 1,000 Commits** — wall | `204.2 ms` | `196.2 ms` | **-3.9%** | `1,000/1,000` observed, `0` busy |
| S4 — commit throughput | `4,897 commits/s` | `5,098 commits/s` | **+4.1%** | |
| S4 — wakeup `min` / `p50` / `p95` / `p99` / `mean` | `16.5 / 27.1 / 40.0 / 57.3 / 30.3 µs` | `10.2 / 24.9 / 36.6 / 48.1 / 26.7 µs` | **-38.2% / -8.1% / -8.5% / -16.1% / -11.9%** | Consistent improvement across percentiles (`max`: `1,418.7 → 1,504.6 µs`, `+6.1%`) |

### 3.2 `T11b` — SSE Fan-Out, Focus Suppression, Coalescing, Recovery & Cleanup (`SseFanoutLoadTests`)

| Scenario & Metric | Baseline (`b217224`) | Post-Phase-D (`a13a608`) | Delta | Notes |
| --- | ---: | ---: | ---: | --- |
| **S1: 20-Viewer Fan-out (200 events → 4,000 frames)** — wall | `84.7 ms` | `96.0 ms` | **+13.3%** *(slower)* | Single-run sub-100 ms Kestrel loopback jitter |
| S1 — frame throughput | `47,198 frames/s` | `41,662 frames/s` | **-11.7%** *(slower)* | |
| S1 — cache & Razor render invariants | `200` renders / `3,800` hits (`95.00%`), `39/39` Razor (vs `780`) | `200` renders / `3,800` hits (`95.00%`), `39/39` Razor (vs `780`) | Exact match | |
| S1 — publish→last-viewer latency (`p50` / `p95` / `p99` / `mean`) | `68.49 / 70.50 / 70.55 / 60.52 ms` | `80.02 / 82.14 / 82.17 / 74.35 ms` | `+16.8% / +16.5% / +16.5% / +22.9%` | `max`: `70.55 → 82.18 ms` (`200` samples) |
| S1 — memory (`heap_before` / `peak_heap` / **`heap_delta`** / `working_set`) | `8.22 / 16.89 / 8.67 / 181.73 MiB` | `8.45 / 15.88 / 7.43 / 182.18 MiB` | **`-14.3%` heap delta** (`-6.0%` peak heap, `+0.2%` WS) | Managed allocation delta improved despite wall jitter |
| **S2: Focus Suppression (10 focused + 10 unfocused)** — wall | `6.8 ms` | `6.1 ms` | **-10.3%** | `600` focused frames, `0` unfocused (`50` thread, `10` project) |
| **S3: Coalescing (500 deltas, 200 badges)** — wall | `337.6 ms` | `344.3 ms` | **+2.0%** *(slower)* | Same collapse (`500→2` `250.0×`, `200→1` `200.0×`, `2,507` chars); dominated by coalescing timer windows |
| **S4: Fat Morph Recovery** — `lag_resync` (`head=40`) | `796.5 ms` | `724.2 ms` | **-9.1%** | |
| S4 — `stale_floor_resync` (`last_event_id=5, floor=67, head=121`) | `32.7 ms` | `30.6 ms` | **-6.4%** | |
| **S5: Disconnect & Cleanup (3 rounds × 20 viewers)** — wall | `105.2 ms` | `107.6 ms` | **+2.3%** *(slower)* | `final_registry_active=0`, `final_topic_active=0`, `server_errors=0`, `object_disposed=0` |
| S5 — `max_cleanup_converge` | `11.1 ms` | `10.2 ms` | **-8.1%** | |

> **Honest single-run interpretation:** `T11a` and `T11b` run concurrently under xUnit in a single `-c Release` process, so each commit reflects a single run (no multi-run variance interval was measured). In `T11a` S1, wakeup tail `p95`/`p99` regressed (`139.8 → 981.1 µs` / `14.7 → 19.7 ms` over `51–52` samples) while median wakeup stayed flat (`69.2 → 69.0 µs`). In `T11b` S1, wall clock and publish→last-viewer latency were slower in the `a13a608` single run (`84.7 → 96.0 ms`), while managed `heap_delta` fell `8.67 → 7.43 MiB` (`-14.3%`) and peak heap fell `16.89 → 15.88 MiB` (`-6.0%`), consistent with the paired `O04` allocation reductions (`O03` and `O17` are post-only).

---

## 4. Paired Before/After Microbenchmarks (`O01`, `O04`, `O05`, `O06`, `O11`, `O12`, `O14`, `O15`)

All runs used `BenchmarkDotNet v0.15.8` with `InProcessEmitToolchain` (`--inProcess`) on `.NET 11.0.0` (`-c Release`).

| Packet (Commit) | Benchmark | Before Mean | After Mean | Speedup / Δ Time | Before Alloc | After Alloc | Δ Alloc |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **O01** (`a7e5a5d0`) | `NoeDbInitializer` warm restart (v2 `noe.db`) | `30.716 ms` | `3.728 ms` | **8.24× (-87.9%)** | `272,380 B` | `12,934 B` | **21.06× (-95.3%)** |
| **O04** (`09323ae5`) | `FragmentCache_TryGet_Hit_Hot` | `146.0 ns` | `110.4 ns` | **1.32× (-24.4%)** | `0 B` | `0 B` | `0 B` |
| O04 | `FragmentCache_TryGet_Miss` | `151.9 ns` | `106.0 ns` | **1.43× (-30.2%)** | `0 B` | `0 B` | `0 B` |
| O04 | `FragmentCache_GetOrRender_Hit` | `232.3 ns` | `187.2 ns` | **1.24× (-19.4%)** | `72 B` | `0 B` | **-100.0%** |
| O04 | `FragmentCache_GetOrRender_Miss` | `23,482.9 ns` | `14,295.5 ns` | **1.64× (-39.1%)** | `2,928 B` | `2,368 B` | **-19.1%** |
| O04 | `PooledRenderer_RenderToBuffer` | `26,304.3 ns` | `11,465.7 ns` | **2.29× (-56.4%)** | `2,488 B` | `2,160 B` | **-13.2%** |
| O04 | `PooledRenderer_RenderToString` | `20,478.8 ns` | `12,479.4 ns` | **1.64× (-39.1%)** | `2,792 B` | `2,424 B` | **-13.2%** |
| O04 | `MarkdownRenderer_RenderToHtml` | `64,969.6 ns` | `34,316.7 ns` | **1.89× (-47.2%)** | `29,753 B` | `20,640 B` | **-30.6%** |
| **O05** (`72c349fa` → `ef56cdc`) | `ReadPool_OpenAsync` *(pre-M1 `72c349fa`, `query_only` only)* | `24.10 µs` | `1.916 µs` | `12.58× (-92.0%)` | `2,437 B` | `248 B` | `-89.8%` |
| **O05** (`ef56cdc`, **current**) | **`ReadPool_OpenAsync` *(post-M1 Default, all 6 PRAGMAs)*** | `24.10 µs` | **`6.979 µs`** *(±`0.0995`)* | **3.45× (-71.0%)** | `2,437 B` | **`376 B`** | **-84.6%** |
| O05 (`ef56cdc`) | `ReadPool_OpenAsync` *(post-M1 ShortRun, all 6 PRAGMAs)* | `24.10 µs` | `7.317 µs` | **3.29× (-69.6%)** | `2,437 B` | `376 B` | **-84.6%** |
| O05 (`72c349fa`) | `MainWriter_SingleWrite` | `2,464.35 µs` | `994.983 µs` | **2.48× (-59.6%)** | `4,905 B` | `2,151 B` | **-56.1%** |
| O05 (`72c349fa`) | `MainWriter_BatchedWrites_16` | `211.13 µs` | `139.487 µs` | **1.51× (-33.9%)** | `2,959 B` | `951 B` *(0 Gen0)* | **-67.9%** |
| **O06** (`8cf0aefc`) | `Enqueue_Small_Unordered` | `121.90 µs` | `60.25 µs` | **2.02× (-50.6%)** | — | — | **-41.7%** |
| O06 | `Enqueue_Large_Unordered` | `165.70 µs` | `83.52 µs` | **1.98× (-49.6%)** | — | — | **-43.8%** |
| O06 | `RoundTrip_Unordered` | `885.80 µs` | `486.25 µs` | **1.82× (-45.1%)** | — | — | **-51.2%** |
| O06 | `RoundTrip_OrderingKeyed` | `936.92 µs` | `677.91 µs` | **1.38× (-27.6%)** | — | — | **-49.3%** |
| O06 | `Batch8` | `2,070.66 µs` | `1,349.25 µs` | **1.53× (-34.8%)** | — | — | **-44.7%** |
| O06 | `DequeueNack_OrderingKeyed` | `902.02 µs` | `436.48 µs` | **2.07× (-51.6%)** | — | — | **-56.7%** |
| O06 | `Extend_Lease` | `54.46 µs` | `29.69 µs` | **1.83× (-45.5%)** | — | — | **-29.7%** |
| **O11** (`c6de0a40`) | `AIMD uncontended` | `512.2 ns` | `382.4 ns` | **1.34× (-25.3%)** | `256 B` | `112 B` | **-56.3%** |
| O11 | `AIMD 64-waiter contended` | `214.46 µs` | `158.22 µs` | **1.36× (-26.2%)** | `51.2 KB` | `32.8 KB` | **-35.9%** |
| O11 | `ProcessLeaseAsync (64)` | `575.48 µs` | `391.37 µs` | **1.47× (-32.0%)** | — | — | — |
| O11 | `Worker drain (64)` | `1,169.69 µs` | `1,154.24 µs` | `1.01× (-1.3%)` | — | — | — |
| O11 | `RetireStaleEpochAsync (256 threads)` | `28,349.7 ns` | `225.5 ns` | **125.7× (-99.2%)** | `2,216 B` | `88 B` | **-96.0%** |
| **O12** (`c50703e3`) | `FindCutPoint_500Lines` | `16,926.9 µs` | `1,219.17 µs` | **13.9× (-92.8%)** | `3,899.8 KB` | `190.82 KB` | **-95.1%** |
| O12 | `ContextHandoff_BuildSummary_FullThread` | `517.8 µs` | `65.50 µs` | **7.9× (-87.4%)** | — | — | **-54.8%** |
| O12 | `SideChatDigest` | `354.8 µs` | `56.71 µs` | **6.3× (-84.0%)** | — | — | **-54.3%** |
| O12 | `NormalizedFastPath` | `344.4 µs` | `22.97 µs` | **15.0× (-93.3%)** | — | — | **-75.7%** |
| **O14** (`760c89e1`, base `97354c7`) | `FilterEngine_EvaluateAll_32Handlers_SharedPointers` | `68,357.0 ns` | `2,647.0 ns` | **25.8× (-96.1%)** | `5,584 B` | `184 B` | **-96.7%** |
| O14 | `FilterSet_Matches_SingleHandler_10Rules` | `5,462.8 ns` | `1,634.6 ns` | **3.34× (-70.1%)** | `424 B` | `0 B` | **-100.0%** |
| O14 | `FilterSet_Matches_MissFast_EarlyFail` | `331.2 ns` | `246.6 ns` | **1.34× (-25.5%)** | `48 B` | `0 B` | **-100.0%** |
| O14 | `Runtime_ExecuteAsync_NoOpHandler_LargePayload` | `4,210,884.5 ns` | `3,935,165.7 ns` | **1.07× (-6.5%)** | `1,064,438 B` | `1,052,886 B` | `-1.1%` |
| O14 | `WebhookHygiene_NeutralizeCleanPayload_4KiB` | `707.5 ns` | `676.8 ns` | `1.05× (-4.3%)` | `0 B` | `0 B` | `0 B` |
| **O15** (`60611b85`) | `ExtractFields_PullRequest10KiB_Stream` | `80.91 µs` | `48.90–80.45 µs` | `-39.6%` to `-0.6%` | `36.24 KB` | `4,976 B` | **-86.6%** |
| O15 | `ExtractFields_PullRequest10KiB_ExposedBuffer` | `106.19 µs` | `41.81 µs` | **2.54× (-60.6%)** | `36.24 KB` | `4,976 B` | **-86.6%** |
| O15 | `SpoolInline_PullRequest10KiB_HmacAndSha256` | `425.82 µs` | `338.54 µs` | **1.26× (-20.5%)** | `25.13 KB` | `448 B` *(0 Gen0)* | **-98.3%** |

### Note on `O05` `ReadPool_OpenAsync` Post-`M1` Re-Measurement (`ef56cdc`)

Initial `O05` (`72c349fa`) cached reader connection state in a `ConditionalWeakTable` and applied only `PRAGMA query_only` on pool hits (`24.10 → 1.916 µs`, `248 B`). During `O-FINAL-PRE` (`ef56cdc`), finding `M1` required restoring all 6 reader PRAGMAs per lease via `sqlite3_exec` and removing the `ConditionalWeakTable` (plus adding `ConfigureAwait(false)` on `ChannelWaiter`'s initial wait). Re-measuring `ReadPool_OpenAsync` after `ef56cdc` yielded **`6.979 µs`** (`StdDev 0.0995 µs`, `376 B`) under the BDN Default job and **`7.317 µs`** (`376 B`) under ShortRun — retaining a **3.45× speedup (`-71.0%`)** and **`-84.6%` allocation reduction** over the pre-`O05` `24.10 µs / 2,437 B` baseline with full per-lease PRAGMA safety restored.

---

## 5. Post-Only Microbenchmarks (`O02`, `O03`, `O07`, `O08`, `O10`, `O17`, `O18`) & `O13` Comparison

### 5.1 Post-Only Microbenchmarks (No In-Process Pre-Phase-D BDN Pair)

| Packet (Commit) | Area | Benchmark | Measured Mean | Allocated | Notes |
| --- | --- | --- | ---: | ---: | --- |
| **O02** (`5981e5d7`) | `StreamRingBuffer`, `CommitNotifier`, `SqliteEventStream` | `RingBuffer_TryRead_WithPendingTail` | `632.23 ns` | `184 B` | `ef56cdc` added post-publish inactive-prefix eviction |
| O02 | | `CommitNotifier_SingleTopic_FastPathWait` | `80.90 ns` | `0 B` | |
| O02 | | `CommitNotifier_Prefix_FastPathWait` (`2,048` topics) | `83.55 ns` | `0 B` | |
| O02 | | `Prefix_PublishAndWait` | `368.04 ns` | `168 B` | |
| **O03** (`11219a67`) | `DatastarSseFormatter`, `PipeDatastarStream`, `DatastarFragmentResult` | `FormatPatchElements_SingleLine` | `182.77 ns` | `208 B` | |
| O03 | | `FormatPatchElements_MultiLine` | `554.29 ns` | `416 B` | |
| O03 | | `FormatPatchSignals` | `88.14 ns` | `152 B` | |
| O03 | | `WritePatchElements_MultiLine` | `281.78 ns` | `0 B` | Zero-alloc direct buffer write |
| O03 | | `PipeDatastarStream_PatchElements` | `373.47 ns` | `0 B` | Zero-alloc pipe write |
| O03 | | `PipeDatastarStream_PatchSignals` | `103.99 ns` | `0 B` | Zero-alloc pipe write |
| **O07** (`df6341e9`) | `JournalReplicationCodec` & `LogicalPeerTransport` | `CodecEncode_1KiB` / `CodecDecode_1KiB` | `2.674 µs` / `4.373 µs` | `1,792 B` / `1,904 B` | |
| O07 | | `CodecEncode_64KiB` / `CodecDecode_64KiB` | `11.104 µs` / `4.983 µs` | `66,304 B` / `1,904 B` | |
| O07 | | `LogicalPeerTransport_RoundTrip` / `Burst32` | `12.580 µs` / `171.969 µs` | `970 B` / `19,865 B` | |
| **O08** (`48615edd`) | `SandboxBootstrapCoordinator` & `SandboxLifecycleArbiter` | `ReadinessPoll_InMemory` | `12.10 µs` | `1.99 KB` | |
| O08 | | `ReadinessPoll_Sqlite` | `22.80 ms` *(median `15.55 ms`)* | `331.4 KB` | |
| O08 | | `CompleteBootstrap_ConcurrentRevokeAndEnvUnset` | `16.01 ms` *(median `15.74 ms`)* | `5.65 KB` | Concurrent execution of two `15 ms` ops |
| **O10** (`93eaefc6`) | `DirectApiOptions`, `DirectApiSseParser`, `AdaptivePrefixPrimer`, `EmberOutputGuard` | `ReadFramesAsync_1000` | `339.24 µs` | `256 KB` | `ef56cdc`/`a757d56` added split BOM, `Utf8.IsValid`, lone-surrogate failure, `RecomputeSum` before disable |
| O10 | | `ParseStreamAsync_ChatCompletions_1000` | `1,758.77 µs` | `258 KB` | |
| O10 | | `AdaptivePrefixPrimer` | `1.34 µs` | `720 B` | |
| O10 | | `EmberOutputGuard_Clamped` / `PassThrough` | `265.64 ns` / `54.93 ns` | `296 B` / `48 B` | |
| **O17** (`2fc1e840`) | `NoeSseFrameWriter`, `SharedSseFrameCache`, `NoeSseAppHandler`, `TailDeltaCoalescer` | `TokenDelta_20ViewerFanout` | `10.415 µs` | `1,560 B` | `ef56cdc` added `entry.ThreadId` vs `payload.ThreadId` check on cache miss |
| O17 | | `MixedFocus` | `6.188 µs` | `1,560 B` | |
| O17 | | `SharedSseFrameCache_20ViewerHits` | `1.081 µs` | `0 B` | |
| O17 | | `TailDeltaCoalescer_Burst16AndFlush` | `11.168 µs` | `908 B` | |
| **O18** (`3368fa0b`) | LOH & GC benchmarks (see [`memory.md`](./memory.md)) | `SSE WritePatchElements 4KiB (pooled)` | `1,844.3 ns` | `0 B` | `0` Gen2 |
| O18 | | `SSE FormatPatchElements 96KiB` (Workstation / Server GC) | `319.9 µs` / `1,012.9 µs` | `405,853 B` / `405,311 B` | `124.5` vs `7.8` Gen2 / 1k ops; top LOH follow-up |
| O18 | | `JSON Extract GitHub Webhook 256KiB` | `389.9 µs` | `10,466 B` | `0` Gen2 (pooled `StreamingJsonFieldExtractor`) |

### 5.2 `O13` Clean-vs-Dirty Path Comparison (`21f52e63` + `ef56cdc` + `a757d56`)

`O13` (`GitEvidenceSnapshotter` & `GitTransferPackageExporter`) benchmarked the **clean-repo fast path** against the **dirty-repo path** at `21f52e63` (`--inProcess`), rather than before-vs-after on the same operation:

| Benchmark | Measured Mean | Allocated | Comparison / Context |
| --- | ---: | ---: | --- |
| `GitEvidenceSnapshotter` — **clean fast path** | `9.512 ms` | `199.31 KB` | **`3.59×` lower latency (`-72.2%`) and `-61.7%` less allocation than the dirty path** |
| `GitEvidenceSnapshotter` — **dirty path** | `34.172 ms` | `520.29 KB` | Baseline dirty-tree snapshot path |
| `GitTransferPackageExporter` (`20` refs + `8` untracked) | `186.806 ms` | `2,616.02 KB` | Absolute post-only measurement |

Follow-up fixes in `ef56cdc` and `a757d56` bound the clean fast path to the `git status --porcelain=v2 -z --branch --no-ahead-behind` HEAD OID so clean-path reuse cannot race a concurrent `HEAD` move or spend time computing ahead/behind counts.

---

## 6. Static, Asset, Memory & Startup Audits (`O01`, `O09`, `O16`, `O18`, `O19`)

### 6.1 SQLite `EXPLAIN QUERY PLAN` Audit (`O01`, [`eqp/noe-db-eqp.md`](./eqp/noe-db-eqp.md))

- Audited **53** production queries across **15** table groups on SQLite `3.53.4` (`noe.db` schema v2 + `noe-stream.db` + companion stores).
- `effects` recovery (`ListUnsettledAsync`, `ModeAStore.VerifyRecovery`) is already indexed `SEARCH` via `ix_effects_state_updated` — zero full-table scans.
- **6** genuine `SCAN`s were identified and deferred (`F1–F6` in [`eqp/noe-db-eqp.md`](./eqp/noe-db-eqp.md)) to preserve strict schema-v2 reversibility (`HasPendingModelChanges() == false` and v2→v1 index equality tests). Highest-priority follow-up: `F1` (`thread_transfers` subquery 1 inside `SqliteThreadOwnershipProvider.GetOwnership`).

### 6.2 Docker Layer Hygiene (`O09` `e545dc54`, [`docker-layers.md`](./docker-layers.md))

- **Validation scope:** Validated via `docker buildx build --check`, `shellcheck docker/*.sh`, `sh -n`/`bash -n` on heredocs, and `bash scripts/verify-digests.sh --check-lockfile` (`17` pinned, `8` `TO_PIN_IN_CI`, `10` `referenceBaseImages`). **No full multi-GB `docker build` was run.**
- **Layer counts (`RUN` instructions):**
  - `docker/sandbox-default.Dockerfile`: final `runtime` stage **`9 → 2`** (`-7`); all 8 stages **`23 → 15`** (`-8`). Also fixed 2 pre-existing BuildKit `chmod` heredoc parse errors.
  - `docker/sandbox-vm.Dockerfile`: final `vm-runtime` stage **`5 → 3`** (`-2`).
  - `docker/noe-anchor.Dockerfile`: final `runtime` stage **`2 → 1`** (`-1`); all 2 stages **`3 → 2`** (`-1`).

### 6.3 Client Assets (`O16` `a3c16b8a` + post-`117d893`/`c46c1c9` re-measurement at `a13a608`, [`client-assets.md`](./client-assets.md))

Between `a3c16b8a` (`O16`) and `a13a608`, two UI polish commits (`117d893`, `c46c1c9`) modified **2** of the 21 files under `src/Noe.Web/wwwroot/`:
- `css/noe.css`: `89,754 → 90,600 B` (`+846 B` raw), gzip-6 `12,975 → 13,147 B` (`+172 B`)
- `js/wc/noe-stream-scroll.js`: `27,282 → 27,419 B` (`+137 B` raw), gzip-6 `6,670 → 6,702 B` (`+32 B`)

| Asset Bundle (`src/Noe.Web/wwwroot/`) | Files | Pre-`O16` (`gzip -6`) | At `O16` (`a3c16b8a`, GNU `gzip -6`) | At `a13a608` (Python `gzip.compress(..., 6)`) | At `a13a608` (GNU `gzip -6`) | Raw at `a13a608` | vs 40 KB Target |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **Shell first-load JS (non-chat)** | 7 *(was 12 eager)* | `64,938 B` (`63.42 KB`) | `27,723 B` (`27.07 KB`, **-57.3%**) | `27,721 B` (`27.07 KB`) | `27,723 B` (`27.07 KB`) | `70,697 B` | **PASS** (`-12.9 KB` / `-13,237 B` under) |
| **Chat first-load JS** | 9 *(shell + composer + scroll)* | `64,938 B` (`63.42 KB`) | `47,537 B` (`46.42 KB`, **-26.8%**) | `47,603 B` (`46.49 KB`) | `47,569 B` (`46.45 KB`, **-26.7%**) | `161,818 B` | `+6.5 KB` over (zero-build unminified policy) |
| **First-load CSS** (`tokens.css` + `noe.css`) | 2 | `15,357 B` (`15.00 KB`) | `15,357 B` (`15.00 KB`) | `15,529 B` (`15.17 KB`) | `15,529 B` (`15.17 KB`) | `98,243 B` | `+172 B` from `117d893`/`c46c1c9` |
| **All `wwwroot/` files** | 21 | `88,450 B` (`86.38 KB`) | `89,842 B` (`87.74 KB`) | `90,063 B` (`87.95 KB`) | `90,046 B` (`87.94 KB`) | `371,160 B` | `+204 B` GNU gzip-6 vs `a3c16b8a` |

*(Note: Python `gzip.compress(..., compresslevel=6)` uses zlib while [`client-assets.md`](./client-assets.md) used GNU `gzip -6 -c`; the two compressors differ by `2 B` on shell JS and `34 B` on chat JS on identical bytes, while the actual content delta from `117d893`/`c46c1c9` is exactly `+32 B` gzip-6 JS and `+172 B` gzip-6 CSS under both compressors.)*

### 6.4 Memory & GC Configuration (`O18` `3368fa0b`, [`memory.md`](./memory.md))

- Shipped [`src/Noe.Host/runtimeconfig.template.json`](../../src/Noe.Host/runtimeconfig.template.json) with:
  - `System.GC.Server = true`
  - `System.GC.DynamicAdaptationMode = 1` (DATAS enabled for anchor-to-homelab scaling)
  - `System.GC.ConserveMemory = 5`
  - `System.GC.HeapHardLimitPercent = 75`
- Verified emitted `noe.runtimeconfig.json` and CoreCLR `GC.GetConfigurationVariables()` (`ServerGC=True`, `GCDynamicAdaptationMode=1`, `GCHeapHardLimitPercent=75`).
- Read-only LOH (`>= 85,000 B`) audit across all `src/Noe.*` projects identified 17 LOH-capable sites (led by `DatastarSseFormatter.FormatPatchElements` on 96 KiB payloads at `405,853 B` / 3 LOH arrays per op) and verified zero-LOH streaming on `StreamingJsonFieldExtractor` (`256 KiB` webhook, `0` Gen2) and `SqliteEventStream`/`SqliteQueueEngine`.

### 6.5 Host Startup & ReadyToRun (`O19` `c9da5228`, [`startup.md`](./startup.md))

- `src/Noe.Host/Hosting/NoeHostBuilder.cs` & `NoeServerRunner.cs`: gated response compression registration on `config.Web.ResponseCompression`, gated OpenTelemetry SDK/instrumentation registration on a configured `OtlpEndpoint` (preserving `/_noe` trace filter options), cached static MIME/health/loopback/config objects, and skipped `StaticWebAssetsLoader` when `noe.staticwebassets.runtime.json` is absent in published outputs.
- **`.NET 11` R2R / PGO notes:**
  - `TieredPGO` is default-on in .NET 11 CoreCLR (left unset to preserve defaults).
  - `PublishReadyToRunComposite` is forced to `false` by `.NET 11` `Microsoft.NET.CrossGen.targets` for framework-dependent publishes (`SelfContained != true`), so leaving it unset avoids misleading configuration.
- **Measured `linux-x64` framework-dependent R2R publish (`c9da5228`):** `176,947,140 B` (`168.75 MiB`), `218` files (`noe` apphost `32,144 B`, `noe.dll` `3,734,528 B`).
- **Measured `noe up --demo` cold starts (3 runs):**
  - Run 1 (first launch after publish): `1,801.41 ms` `/_noe/livez`, `1,821.73 ms` `/_noe/readyz`
  - Run 2 (cold process, warm OS page cache): `1,026.33 ms` `/_noe/livez`, `1,045.78 ms` `/_noe/readyz`
  - Run 3 (cold process, warm OS page cache): `1,152.46 ms` `/_noe/livez`, `1,175.96 ms` `/_noe/readyz`
  - **Median:** **`1,152.46 ms`** `/_noe/livez`, **`1,175.96 ms`** `/_noe/readyz` (all static asset checks `200 OK`).

---

## 7. Post-Packet Correctness & Security Hardening Included in `a13a608`

| Pass (Commit) | Packets Covered | Key Correctness / Security Fixes |
| --- | --- | --- |
| **O-FINAL-PRE** (`ef56cdc`) | `O02`, `O05`, `O10`, `O11`, `O12`, `O13`, `O17` | 10 audit findings fixed: post-publish inactive-prefix eviction (`O02`); restored all 6 reader PRAGMAs per lease via `sqlite3_exec`, removed `ConditionalWeakTable`, added `ConfigureAwait(false)` on `ChannelWaiter` (`O05` `M1`); split BOM stripping & `Utf8.IsValid` & `RecomputeSum` before disable (`O10`); timer-throw cleanup (`O11`); strict whole-file `Utf8.IsValid` (`O12`); HEAD OID binding on clean fast path (`O13`); `entry.ThreadId` vs `payload.ThreadId` guard on cache miss (`O17`). |
| **FX-EVSEC5** (`86abe72`) | `Noe.Events` | Metered per-element native work, hardened handler registrations, preserved ordinary workloads (`O14` kept Jint guards / `FacadePrelude.cs` / `CheckActivity` untouched). |
| **O-FINAL-A** (`a757d56`) | `O10`, `O12`, `O13` | Lone-surrogate protocol failure handling (`O10`), live trailing truncated-object UTF-8 tolerance alongside whole-file validation (`O12`), and `--no-ahead-behind` on `git status --porcelain=v2 -z --branch` (`O13`). |

---

## 8. Reproducibility, Snapshot Export & Remaining Follow-Ups

### Reproducing Benchmarks & Load-Test Snapshots

- **BenchmarkDotNet (`net11.0`, requires `--inProcess` on BDN `0.15.8`):**
  ```bash
  ./scripts/build-token.sh dotnet build tests/Noe.Benchmarks/Noe.Benchmarks.csproj -c Release -m:2 -nodeReuse:false --nologo
  dotnet artifacts/bin/Noe.Benchmarks/release/Noe.Benchmarks.dll --inProcess --job short --filter '*O05*'
  ```
- **Load Tests (`T11a` / `T11b`) with optional structured JSON snapshot export:**
  ```bash
  # Default run (zero extra I/O, unchanged output & assertions):
  ./scripts/build-token.sh dotnet test tests/Noe.LoadTests/Noe.LoadTests.csproj -c Release -m:2 -nodeReuse:false --nologo

  # Opt-in per-scenario JSON snapshot capture:
  NOE_LOADTEST_SNAPSHOT_DIR=/tmp/noe-load-snapshots \
    ./scripts/build-token.sh dotnet test tests/Noe.LoadTests/Noe.LoadTests.csproj -c Release -m:2 -nodeReuse:false --nologo
  ```

### Open / Separate Follow-Ups

1. **Final verification passes (outside `O20`):** Final `Noe.Events` prelude security re-check and final `Noe.slnx` ReadyToRun publish verification.
2. **SQLite schema v3 / store indexes (`O01` [`eqp/noe-db-eqp.md`](./eqp/noe-db-eqp.md)):** `F1` (`thread_transfers` hot admission query predicate rewrite or index), `F2` (`provider_grants`), `F3` (`oplog_sync_leases`), `F4` (`sandbox_lifecycle`), `F5` (`effects` `LOWER()`), `F6` (retention scans).
3. **LOH reduction sites (`O18` [`memory.md`](./memory.md)):** `DatastarSseFormatter.FormatPatchElements` (`96 KiB` fat-morph `405.8 KiB` LOH churn), `JournalAttachmentReplicator` double-copy on LOH, `GitHubWebhookIngress.IngestReconciledAsync` `payload.ToArray()`, and `Agent37WebhookVerifier` incremental HMAC.
4. **Chat first-load JS budget (`O16` [`client-assets.md`](./client-assets.md)):** Closing the remaining `~6.5 KB` over `40 KB` on chat views requires either splitting composer popups/queue logic into a deferred sub-module or adopting a Brotli / build-step target.
