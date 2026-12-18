# F01 Feasibility Spike — Pure Blazor Static SSR + `HtmlRenderer` + Datastar SSE on `.NET 11.0.100`

- **Date:** 2026-12-18
- **Runtime / SDK:** `.NET SDK 11.0.100` (`297acf930f`), `net11.0`, `LangVersion=preview`, `runtime-async=on`, Linux `x64`
- **Executable Proof:** [F01HtmlRendererSpikeTests.cs](../../tests/Noe.Web.Tests/Spikes/F01HtmlRendererSpikeTests.cs)
- **Plan Reference:** Master Architecture Plan v2 §18.1–§18.5

---

## Executive Verdict

**GO — architecture validated with three high-value findings to carry directly into `U01b`.**

| Area | Verdict | Decision / Action for `U01b` |
|---|---|---|
| Pure Blazor Static SSR (`AddRazorComponents()` + `RazorComponentResult<T>`) | **Confirmed** | Zero interactive scripts (`blazor.web.js` / `blazor.server.js`) emitted; works cleanly on `.NET 11.0.100`. |
| Pooled `HtmlRenderer` + `ArrayBufferWriter<byte>` | **Confirmed** | **14.78 µs mean / 1,480 B/render** (Release). Prefer UTF-8 `IBufferWriter<byte>` adapter over `StringWriter` (**39.5% fewer allocations**, **1.62× faster mean**). |
| `HtmlRenderer` root retention & 512-render recycling | **Mandatory** | **100% of root components (`1,024/1,024`) stay pinned in memory until `DisposeAsync()`**. Recycling at 512 renders caps retention and keeps steady-state heap flat (+28.9 KiB vs +5,553.2 KiB). |
| SSE headers, buffering & HTTPS compression | **Confirmed** | `IHttpsCompressionFeature.Mode = HttpsCompressionMode.DoNotCompress`, `IHttpResponseBodyFeature.DisableBuffering()`, `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`, and `Last-Event-ID` verified on ASP.NET Core 11 over HTTPS. |
| `.NET 11` `<CacheView>` | **Split behavior** | Public in **`Microsoft.AspNetCore.Components` (assembly `Microsoft.AspNetCore.Components.Endpoints`)**, *not* `Components.Web`. **Caches inside `RazorComponentResult<T>`**, but **silently renders uncached (no exception) inside standalone `HtmlRenderer`**. Use `<CacheView>` on full pages AND `NoeFragmentCache` for SSE fragments. |
| Server SSE emitter (`PipeWriter` vs `StarFederation.Datastar 1.4.0`) | **Winner: `PipeWriter` emitter** | **0.0 B/frame**, **0.94 µs** (`PatchElementsUtf8`) / **0.40 µs** (`PatchSignals`), 0 extra NuGet deps vs 3.0 MB `FSharp.Core` + F# bridging + missing HTTP/2 & buffering controls in `StarFederation.Datastar 1.4.0`. |
| Datastar 1.0.5 watchdog & `requestCancellation` | **2 plan fixes needed in `U01b`** | `datastar-fetch` dispatches on `document` (`e.detail.el.id`, **not** `e.target.id`), and `requestCancellation: "auto"` keys by exact URL string (`data-init` and `noe-reconnect` must use the identical URL). |

---

## 1. `HtmlRenderer` Benchmark & Root Component Retention (`.NET 11.0.100`)

Measured in [F01HtmlRendererSpikeTests.cs](../../tests/Noe.Web.Tests/Spikes/F01HtmlRendererSpikeTests.cs) over **1,000 renders** after 100 warmup renders, using `Dispatcher.InvokeAsync` + `RenderComponentAsync<T>` + `WriteHtmlTo(...)`, recycling the `HtmlRenderer` every 512 renders.

### 1.1 Allocation & Latency Measurements (`N = 1,000` renders)

| Configuration | Target Buffer | Parameters | Payload | Mean (µs) | p50 (µs) | p95 (µs) | p99 (µs) | Thread Alloc (B/render) | Total Alloc (B/render) |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| **Release** | Pooled `StringWriter` (`StringBuilder`) | `ParameterView.FromDictionary` (4 params) | 198 B | 23.93 | 10.40 | 28.60 | 43.90 | 2,447 | 2,540 |
| **Release** | `Utf8BufferTextWriter` → `ArrayBufferWriter<byte>` | `ParameterView.FromDictionary` (4 params) | 198 B | **14.78** | **13.00** | **23.20** | **37.90** | **1,480** | **1,480** |
| **Release** | `Utf8BufferTextWriter` → `ArrayBufferWriter<byte>` | `ParameterView.Empty` | 52 B | **9.04** | **8.10** | **10.40** | **25.90** | **1,122** | **1,122** |
| Debug | Pooled `StringWriter` (`StringBuilder`) | `ParameterView.FromDictionary` (4 params) | 198 B | 96.08 | 23.00 | 62.30 | 2,949.70 | 2,877 | 2,881 |
| Debug | `Utf8BufferTextWriter` → `ArrayBufferWriter<byte>` | `ParameterView.FromDictionary` (4 params) | 198 B | 36.19 | 22.10 | 43.00 | 100.90 | 1,910 | 1,910 |
| Debug | `Utf8BufferTextWriter` → `ArrayBufferWriter<byte>` | `ParameterView.Empty` | 52 B | 17.61 | 15.00 | 23.90 | 49.60 | 1,328 | 1,328 |

**Takeaways:**
- Writing directly from `HtmlRootComponent.WriteHtmlTo(TextWriter)` through a reusable UTF-8 `TextWriter` backed by `ArrayBufferWriter<byte>` eliminates the intermediate `string` (`sb.ToString()`) and second UTF-8 transcoding pass, cutting per-render allocations by **39.5%** (`2,447 B` → `1,480 B` in Release) and feeding UTF-8 spans straight into `PipeDatastarStream` or the shared `(stream_seq, kind)` render cache.
- At ~15 µs/render (~67,000 renders/sec on a single core), `IRazorFragmentRenderer` has wide headroom even under 96 concurrent agents (where hot token deltas bypass `HtmlRenderer` per §18.6 and completed Markdown blocks are rendered once and shared across all viewers).

### 1.2 Root Component Retention Proof (Without vs With 512-Render Recycling)

`F01_HtmlRenderer_RetainsRootComponentsUntilDisposed_AndRecyclingCapsRetention` renders **1,024** `SpikeRetentionProbeComponent` instances (each holding a 4,096 B `byte[]` field) and tracks every instance with a `WeakReference<SpikeRetentionProbeComponent>`, forcing aggressive compacting GC (`GC.Collect` + `WaitForPendingFinalizers` + `GC.Collect`) before and after disposal:

| Mode (1,024 renders × 4 KiB payload) | Alive Before Dispose | Alive After Dispose | Heap Delta While Open (Release / Debug) | Heap Delta After Dispose (Release / Debug) |
|---|---:|---:|---:|---:|
| **No Recycling** (1 long-lived `HtmlRenderer`) | **1,024 / 1,024 (100%)** | **0 / 1,024** | **+5,553.2 KiB** / +5,772.6 KiB | +865.1 KiB / +1,084.6 KiB |
| **Recycled every 512 renders** (`SpikePooledHtmlRenderer`) | **0 / 1,024** (peak ≤ 511) | **0 / 1,024** | **+28.9 KiB** / +28.9 KiB | — |

**Conclusion:** `.NET 11` `HtmlRenderer` (inheriting `StaticHtmlRenderer` / `Renderer`) **retains every root `ComponentState` and component instance in its internal component table until `Dispose()` / `DisposeAsync()`**. Without recycling, a long-lived `HtmlRenderer` leaks unbounded memory. Recycling every **512 renders** (per §18.2 `PooledFragmentRenderer`) is **mandatory** and empirically proven to bound memory cleanly.

### 1.3 `.NET 11` DI Caveat for `PooledFragmentRenderer`

When `builder.Services.AddRazorComponents()` is registered in the host container, `HtmlRenderer`'s base `Renderer` constructor resolves `IEnumerable<ICascadingValueSupplier>`, which activates `SupplyParameterFromForm` → `IOptions<RazorComponentsServiceOptions>` → `DefaultRazorComponentsServiceOptionsConfiguration`, requiring `IConfiguration`.
- In production (`Noe.Host`), `WebApplication.CreateBuilder()` registers `IConfiguration`, and each `RendererLease` in `PooledFragmentRenderer` must own an `AsyncServiceScope` created from the host's `IServiceScopeFactory` (disposed and recreated on recycle).
- In isolated unit tests that construct a bare `new ServiceCollection()`, either omit `AddRazorComponents()` or register an `IConfiguration` instance.

---

## 2. ASP.NET Core 11 SSE Production Controls & `PipeWriter` Emitter

### 2.1 Verified ASP.NET Core 11 Pipeline Controls

Verified in `F01_AspNetCore11_SseEndpoint_VerifiesDisableBuffering_HttpsCompressionDoNotCompress_Headers_AndLastEventId` against an in-process `WebApplication` + `TestServer` over `https://localhost` with `UseResponseCompression()` (`EnableForHttps = true`):

1. **`IHttpsCompressionFeature.Mode = HttpsCompressionMode.DoNotCompress`:**
   - Proven with a positive control: when `text/event-stream` was intentionally added to `ResponseCompressionOptions.MimeTypes`, the control endpoint *without* `DoNotCompress` returned `Content-Encoding: gzip`, whereas `/sse/app` setting `IHttpsCompressionFeature.Mode = HttpsCompressionMode.DoNotCompress` returned **empty `Content-Encoding`**.
   - Note on middleware ordering: `UseResponseCompression()` replaces `IHttpsCompressionFeature` on `HttpContext.Features` for downstream handlers, so the SSE handler reads and mutates the live `ResponseCompressionBody` feature directly before calling `Response.StartAsync()`.
2. **`ResponseCompressionDefaults.MimeTypes`:** Verified that `text/event-stream` is **not** in the default list, and `U01b` will still explicitly exclude it as defense-in-depth alongside `HttpsCompressionMode.DoNotCompress`.
3. **`IHttpResponseBodyFeature.DisableBuffering()`:** Verified callable before `Response.StartAsync()` via spy feature wrapper.
4. **Required headers:**
   - `Content-Type: text/event-stream`
   - `Cache-Control: no-cache, no-transform` (parsed by `HttpClient` as `CacheControl.NoCache == true && CacheControl.NoTransform == true`)
   - `X-Accel-Buffering: no`
5. **`Last-Event-ID` reconnect header:** Read cleanly via `ctx.Request.Headers["Last-Event-ID"]`.
6. **Pure Static SSR page check:** `RazorComponentResult<T>` with only `AddRazorComponents()` returns full HTML with **no** `blazor.web.js` or `blazor.server.js`.

### 2.2 Zero-Dependency `PipeWriter` Emitter (`SpikePipeDatastarStream`)

Verified wire formatting directly into `System.IO.Pipelines.PipeWriter` against Datastar 1.0.5's SSE parser (`$n` + `qn` + `F` in `src/Noe.Web/wwwroot/js/datastar-1.0.5.js`):
- `event: datastar-patch-elements\n`, optional `id: <int64>\n`, optional `data: selector <css>\n`, optional `data: mode <mode>\n` (omitted when `Outer`), multiline HTML split across `\r\n`, `\n`, and `\r` with every line prefixed by `data: elements `, terminated by `\n`.
- `event: datastar-patch-signals\n`, optional `id: <int64>\n`, optional `data: onlyIfMissing true\n`, line-prefixed `data: signals <json>\n`, terminated by `\n`.
- `: keepalive\n\n` SSE comment.

**Measured Per-Frame Performance (`N = 1,000` frames, reusable `PipeWriter`):**

| Configuration | Operation | Mean (µs) | p50 (µs) | p99 (µs) | Alloc (B/frame) |
|---|---|---:|---:|---:|---:|
| **Release** | `PatchElementsUtf8` (multiline HTML + selector + mode + id) | **0.942** | **0.900** | **1.400** | **0.0** |
| **Release** | `PatchSignals` (JSON + id) | **0.400** | **0.400** | **0.400** | **0.0** |
| Debug | `PatchElementsUtf8` | 1.044 | 1.000 | 1.500 | 0.0 |
| Debug | `PatchSignals` | 0.490 | 0.500 | 0.700 | 0.0 |

For N-viewer fan-out (§18.5 rule 7), frames can also be pre-formatted once into a shared `ReadOnlyMemory<byte>` buffer and written straight to each subscriber's `HttpResponse.BodyWriter` with zero per-viewer rendering or formatting work.

---

## 3. `.NET 11` `<CacheView>` API Discovery & Fallback Decision

Verified via reflection and runtime tests in `F01_DotNet11_CacheView_ApiDiscovery_AndBehaviorInRazorComponentResultVsHtmlRenderer`:

### 3.1 Exact `.NET 11.0.0` API Shape

- **Not in `Microsoft.AspNetCore.Components.Web`:** `typeof(HtmlRenderer).Assembly.GetType("Microsoft.AspNetCore.Components.Web.CacheView")` is **`null`**.
- **Actual location:** **`Microsoft.AspNetCore.Components.CacheView`** in assembly **`Microsoft.AspNetCore.Components.Endpoints`** (included in `Microsoft.AspNetCore.App`).
- **Public `[Parameter]` properties (13):**
  - `ChildContent : RenderFragment`
  - `CacheKey : string?`
  - `Enabled : bool` (default `true`)
  - `ExpiresAfter : TimeSpan?`
  - `ExpiresOn : DateTimeOffset?`
  - `ExpiresSliding : TimeSpan?` (unsupported when backed by `HybridCache`)
  - `VaryBy : string?`
  - `VaryByQuery : string?`
  - `VaryByRoute : string?`
  - `VaryByHeader : string?`
  - `VaryByCookie : string?`
  - `VaryByUser : bool`
  - `VaryByCulture : bool`
- **Service configuration (`Microsoft.AspNetCore.Components.Endpoints.RazorComponentsServiceOptions`):**
  - `CacheViewSizeLimit : long` (defaults to 100 MB; `0` disables caching)
  - `CacheViewHybridCache : HybridCache?` (uses registered `HybridCache` if set/present, otherwise internal in-memory store)
- **Companion types in `Microsoft.AspNetCore.Components`:**
  - `CacheBehavior` (`Rerender`, `Throw`)
  - `[CacheBehavior(CacheBehavior)]`
  - `[CacheCondition(CacheVaryBy)]`
  - `CacheVaryBy` (`None`, `Query`, `Route`, `Header`, `Cookie`, `User`, `Culture`)

### 3.2 Dual-Pipeline Behavior (`RazorComponentResult` vs Standalone `HtmlRenderer`)

| Host Renderer | Sequence Tested | Output | Leaf Render Count | Caching Active? |
|---|---|---|---:|---|
| **`RazorComponentResult<T>`** (`EndpointHtmlRenderer`) | `GET /cached/v1`, `GET /cached/v1`, `GET /cached/v2` | `rev=v1#1`, `rev=v1#1`, `rev=v2#2` | **2** | **Yes** |
| **Standalone `HtmlRenderer`** (with host `AddRazorComponents()` DI) | Render `v1`, Render `v1` | `rev=v1#1`, `rev=v1#2` | **2** (no exception) | **No (passthrough)** |

**Decision:**
1. `<CacheView>` is **safe to use in shared `.razor` components** — rendering a component containing `<CacheView>` through standalone `HtmlRenderer` does not throw.
2. Because `<CacheView>` only caches inside ASP.NET Core's `EndpointHtmlRenderer` (`RazorComponentResult<TPage>`), **`NoeFragmentCache`** (keyed by `(component, entityId, revision)` / `(stream_seq, kind)`) **is required** to cache and share pre-rendered UTF-8 payloads for `HtmlRenderer` SSE fragments. Use `<CacheView>` for static full-page subtrees and `NoeFragmentCache` for SSE fragments.

---

## 4. Comparison: Zero-Dependency `PipeWriter` Emitter vs `StarFederation.Datastar 1.4.0`

Metadata and binaries inspected directly from the local NuGet cache (`StarFederation.Datastar 1.4.0`, `StarFederation.Datastar.FSharp 1.4.0`, `FSharp.Core 6.0.0`) without modifying any `.csproj`.

| Dimension | Zero-Dependency `PipeDatastarStream` (`PipeWriter`) | `StarFederation.Datastar 1.4.0` |
|---|---|---|
| **Extra NuGet packages** | **0** (~150 LOC C# in `Noe.Web`) | 3 (`StarFederation.Datastar`, `StarFederation.Datastar.FSharp`, `FSharp.Core 6.0.0`) |
| **Binary footprint** | **~6 KB** (part of `Noe.Web.dll`) | **~3.57 MB** (`StarFederation.Datastar.dll` 47 KB + `.FSharp.dll` 82 KB + `FSharp.Core.dll` 3.0 MB + 13 satellite resource DLLs ~440 KB) |
| **Target frameworks** | Native **`net11.0`** | `net8.0`, `net9.0`, `net10.0` (no `net11.0` TFM yet) |
| **License** | MIT (Noe own code) | MIT (`StarFederation.Datastar` + `FSharp.Core`) |
| **Per-frame allocations** | **0.0 B/frame** (`ReadOnlySpan<byte>` + `Utf8Formatter`) | Allocates `string` payloads + C#-to-F# marshaling (`ToFSharp`, `ToFSharpList`, `FSharpValueOption`, `FSharpList<string>`) per call |
| **Per-frame latency (Release)** | **0.94 µs** (`PatchElementsUtf8`), **0.40 µs** (`PatchSignals`) | Higher (F# task builder + list/option marshaling + string line-splitting) |
| **Shared N-viewer fan-out** | Native (`WriteRawFrameAsync(ReadOnlyMemory<byte>)`) | Not supported (accepts `string`, re-formats per connection) |
| **SSE `: keepalive` comments** | Native (`CommentAsync`) | Not part of `IDatastarService` surface |
| **HTTP/2 & proxy safety** | Sets `Content-Type`, `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`, `DisableBuffering()`, `HttpsCompressionMode.DoNotCompress`; never sets HTTP/1.1 `Connection: keep-alive` | Emits `Connection: keep-alive` (HTTP/1.1 header); does **not** set `X-Accel-Buffering: no`, `DisableBuffering()`, or `HttpsCompressionMode.DoNotCompress` |
| **Signal request reading** | Handled cleanly by Minimal APIs + source-generated `System.Text.Json` | Convenience `ReadSignalsAsync<T>()` / `[FromSignals]` (uses reflection `JsonSerializer`) |

### Winner & Recommendation

**Winner: Zero-dependency `PipeWriter` emitter (`PipeDatastarStream` behind `IDatastarStream`).**

- Zero NuGet dependencies, zero `FSharp.Core` (3+ MB) baggage, **0.0 B/frame** allocations, sub-microsecond serialization, native support for pre-rendered shared UTF-8 frames and `: keepalive` comments, and full compliance with §18.5 HTTP/2 / buffering / compression rules.
- **Follow-up for coordinator:** `StarFederation.Datastar` and `StarFederation.Datastar.FSharp` in `Directory.Packages.props` can be removed once F01 is signed off (not modified in this spike per ownership rules).

---

## 5. Static Audit of Bundled `datastar-1.0.5.js` (Required Fixes for `U01b`)

Inspecting the actual vendored bundle [datastar-1.0.5.js](../../src/Noe.Web/wwwroot/js/datastar-1.0.5.js) revealed three concrete runtime details that directly impact `U01b`:

1. **Watchdog event target bug in §18.5 sketch:**
   - In `datastar-1.0.5.js`, `datastar-fetch` is dispatched on **`document`**, passing the initiating element in `detail.el`:
     ```js
     de = (e, t, n) => d.dispatchEvent(new CustomEvent("datastar-fetch", { detail: { type: e, el: t, argsRaw: n } }))
     ```
   - Therefore `e.target` is always `document` (`e.target?.id` is `undefined`).
   - **Fix for `U01b` (`noe-sse-watchdog.js`):** Change `if (e.target?.id !== "noe-sse") return;` to **`if (e.detail?.el?.id !== "noe-sse") return;`**. Event types confirmed: `"started"`, `"finished"`, `"error"`, `"retrying"`, `"retries-failed"`.
2. **`requestCancellation: "auto"` keys by exact URL string, not by DOM element:**
   - In `datastar-1.0.5.js`:
     ```js
     if (w === "auto" || Q) { let j = tn.get(t) ?? new Map; j.get(a)?.abort(), j.set(a, R), tn.set(t, j) }
     ```
   - `tn` maps `HTTP method` → `Map<urlString, AbortController>`.
   - In §18.4, `data-init="@@get('/sse/app?cid=@Cid&rev=@Rev')"` and `data-on:noe-reconnect__window="@@get('/sse/app?cid=@Cid')"` use **different URL strings**, so the first watchdog reconnect would **not** abort the `data-init` fetch client-side (relying solely on server-side `cid` dedup).
   - **Fix for `U01b`:** Use the **exact same URL string** in both `data-init` and `data-on:noe-reconnect__window` (e.g. `'/sse/app?cid=@Cid'`, passing initial `rev` via a header or initial query/cookie, or passing a shared `AbortController` via `{requestCancellation: window.__noeSseAbort}`).
3. **`openWhenHidden` default & `Last-Event-ID` across reconnects:**
   - `@get` defaults to `openWhenHidden: false` (`Ee("get", "GET", !1)`), which aborts the fetch when `document.hidden` becomes `true` and reconnects on `visibilitychange` while preserving `q["last-event-id"]` inside the same `Gn` closure.
   - A watchdog-triggered `noe-reconnect` invokes a *new* `@get(...)` call with a fresh header map (no previous `last-event-id`), confirming that §18.5 rule 5's **server-side `cid` cursor (10-minute TTL)** is required alongside `Last-Event-ID`.
   - Also confirmed: `@get` sends `Datastar-Request: true` and `Accept: text/event-stream, text/html, application/json` automatically, and excludes `_`-prefixed signals via default `exclude: /(^|\.)_/`.

---

## 6. Verification

```bash
./scripts/build-token.sh dotnet test tests/Noe.Web.Tests/Noe.Web.Tests.csproj -m:2 -nodeReuse:false --filter "FullyQualifiedName~F01"
```

All 8 spike tests in `F01HtmlRendererSpikeTests` pass in both Debug and Release with **0 warnings** (`TreatWarningsAsErrors=true`).
