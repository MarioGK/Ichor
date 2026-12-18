# F02 — Desktop Shell Feasibility Spike: NeoAstra 1.15.1 vs Photino.NET 4.0.16 on .NET 11.0.100

- **Packet:** F02 (blocks `U11` — `Noe.Desktop`)
- **Date:** 2026-12-18
- **Target SDK / Runtime:** `.NET SDK 11.0.100` (`net11.0`, `LangVersion=preview`, `Features=runtime-async=on`, `TreatWarningsAsErrors=true`, `PublishReadyToRun=true`)
- **Decision:** **Select `NeoAstra 1.15.1`** (using explicit `NeoApplication.Run` + `NeoEnvironment` + `NeoAstra` with `NeoBridgePolicy.Disabled`, zero `app://` custom schemes, and `<NeoAstraFrontendEnabled>false</NeoAstraFrontendEnabled>`). Reject `Photino.NET 4.0.16`.

---

## 1. Executive Recommendation

**Choose `NeoAstra 1.15.1` for `U11` (`Noe.Desktop`).**

Both packages restore, compile with zero warnings/errors, and publish ReadyToRun binaries on `.NET 11.0.100`, and both can open `http://127.0.0.1:<port>/auth/bootstrap...` without custom `app://` schemes. However, `NeoAstra 1.15.1` is the clear winner for Noe's security model, OLED UI, cookie persistence, and platform longevity:

1. **Navigation & popup security boundary:** NeoAstra exposes first-class `NavigationRequested` and `NewWindowRequested` decisions (`Allow`, `Cancel`, `OpenExternal`) across Windows, macOS, and Linux, letting `Noe.Desktop` strictly lock the WebView to the loopback/NetBird origin and route external links (e.g., GitHub PRs) to the system browser. Photino.NET 4.0.16 exposes **neither** event in its managed API or Linux native exports.
2. **Cookie persistence & bootstrap hygiene (Astra M21):** NeoAstra's `NeoEnvironmentOptions.UserDataRoot` isolates and persists `HttpOnly; SameSite=Strict` cookies on all three OSes (including Linux `data/cookies.sqlite` via a dedicated WebKitGTK 6.0 `WebKitNetworkSession`), injects zero JS globals when `BridgePolicy = NeoBridgePolicy.Disabled`, and never prints navigated URLs to stdout. Photino.NET 4.0.16 unconditionally injects `window.external`, uses WebKit2GTK's default session without `webkit_cookie_manager_set_persistent_storage` on Linux, and **prints the full navigated URL (including the bootstrap credential) to stdout by default** unless `SetLogVerbosity(0)` is set.
3. **Modern Linux stack & Wayland:** NeoAstra targets **GTK 4 + WebKitGTK 6.0 + libsoup 3** (with automatic NVIDIA Wayland `GSK_RENDERER=gl` workaround and `GLIBC_2.14`/`2.17` baseline). Photino.NET 4.0.16 targets legacy **GTK 3 + WebKit2GTK 4.1 + `libnotify.so.4`** and requires `GLIBC_2.38` / `GLIBCXX_3.4.31`.
4. **OLED true-black startup (D22) & desktop ergonomics:** NeoAstra supports native `NeoWindowOptions.BackgroundColor = new NeoColor(0, 0, 0, 255)`, hidden-until-first-paint reveal, async cancelable `CloseRequested`, `ProcessFailed` recovery, `NeoSingleInstance`, `NeoWindowStateController`, and `NeoTrayService`. Photino.NET lacks a window background color property (causing white flash on OLED startup), single-instance support, and renderer crash events.
5. **Maintenance & ecosystem alignment:** `NeoAstra 1.15.1` (BSD-2-Clause, published 2026-11-30, 30 releases) is actively maintained and already proven on `net11.0` in `CodeAlta.csproj`. `Photino.NET 4.0.16` (Apache-2.0, published 2025-01-23) has had no release in ~23 months.

**Primary tradeoff to accept and document:** `NeoAstra.Core 1.15.1`'s `osx-arm64` native library is built with Mach-O `minos=26.0.0` (macOS 26 Tahoe+ on Apple Silicon; `osx-x64` is `minos=15.0.0`). Apple Silicon users on macOS 15 or older must either use the browser/PWA surface or wait for/build a lower deployment-target `libneoastra_native.dylib`. See §5 for exact per-OS caveats.

---

## 2. Package & Binary Forensic Comparison

All figures below were measured directly from the unpacked NuGet packages (`NeoAstra 1.15.1`, `NeoAstra.Core 1.15.1`, `Photino.NET 4.0.16`, `Photino.Native 4.0.22`) and from `dotnet build`/`dotnet publish` runs on `.NET SDK 11.0.100` (NixOS 26.05, `linux-x64`).

| Dimension | `NeoAstra 1.15.1` (`+ NeoAstra.Core 1.15.1`) | `Photino.NET 4.0.16` (`+ Photino.Native 4.0.22`) |
|---|---|---|
| **License** | **BSD-2-Clause** (plus Microsoft.Web.WebView2 1.0.4078.44 static loader notice for Windows) | **Apache-2.0** |
| **Release Date / Velocity** | `2026-11-30` (30 releases, active) | `2025-01-23` (32 releases, ~23 months stale) |
| **Packaged TFMs** | `net10.0` (rolls forward cleanly on `net11.0`) | `net8.0`, `net9.0` (rolls forward cleanly on `net11.0`) |
| **NuGet Dependencies** | `NeoAstra`: `NeoAstra.Core 1.15.1`, `Microsoft.Extensions.Hosting.Abstractions 10.0.14` (upgrades to `11.0.1`).<br/>`NeoAstra.Core` alone: **zero dependencies**. | `Photino.Native 4.0.22` |
| **`.NET 11.0.100` Build** (`Release`, `TreatWarningsAsErrors`, `LangVersion=preview`, `runtime-async=on`, `UseArtifactsOutput`, `PublishReadyToRun`) | **PASS** (0 warnings, 0 errors; no Node/npm invoked when no `neoastra.json`/`frontend/` exists) | **PASS** (0 warnings, 0 errors) |
| **Published `linux-x64` Size** (`--no-self-contained`, ReadyToRun) | `NeoAstra`: **6.1 MB** (`NeoAstra.dll` 3.7 MB + `NeoAstra.Core.dll` 1.9 MB + `libneoastra_native.so` 434 KB)<br/>`NeoAstra.Core` only: **2.4 MB** | **448 KB** (`Photino.NET.dll` 172 KB + `Photino.Native.so` 215 KB) |
| **Desktop RIDs Shipped** | `win-x64` (2.2 MB), `win-arm64` (2.1 MB), `osx-x64` (413 KB), `osx-arm64` (441 KB), `linux-x64` (434 KB), `linux-arm64` (494 KB) *(plus preview mobile RIDs in `NeoAstra.Core`)* | `win-x64` (304 KB + 164 KB), `win-arm64` (300 KB + 140 KB), `osx-x64` (448 KB universal), `osx-arm64` (448 KB universal), `linux-x64` (215 KB), `linux-arm64` (242 KB) |
| **Linux Native Engine & ABI** | **GTK 4 (`libgtk-4.so.1`) + WebKitGTK 6.0 (`libwebkitgtk-6.0.so.4`) + `libsoup-3.0.so.0` + `libvulkan.so.1`** | **GTK 3 (`libgtk-3.so.0`) + WebKit2GTK 4.1 (`libwebkit2gtk-4.1.so.0`) + `libnotify.so.4`** |
| **Linux `GLIBC` / `GLIBCXX` Floor** | `GLIBC_2.14` (x64) / `GLIBC_2.17` (arm64), `GLIBCXX_3.4.30` | **`GLIBC_2.38`**, **`GLIBCXX_3.4.31`** (both x64 and arm64; fails on Debian 12 Bookworm) |
| **macOS Native Engine & `minos`** | **WKWebView** — `osx-x64`: **`minos=15.0.0`** (SDK 15.5); `osx-arm64`: **`minos=26.0.0`** (SDK 26.5) | **WKWebView** — universal fat dylib on both RIDs: **`minos=14.0.0`** (SDK 14.5) |
| **Windows Native Engine & CRT** | **WebView2** — single `neoastra_native.dll` with **`WebView2LoaderStatic.lib` and CRT statically linked** (no `WebView2Loader.dll`, no VC++ Redistributable) | **WebView2** — `Photino.Native.dll` + separate `WebView2Loader.dll`, static CRT (no VC++ Redistributable) |
| **Navigation / New-Window Interception** | **Yes:** `NavigationRequested`, `NewWindowRequested` with `Allow`/`Cancel`/`OpenExternal` | **No** managed API or Linux native hook |
| **JS Bridge Opt-Out** | **Yes:** `NeoBridgePolicy.Disabled` (default on `NeoAstraOptions`) injects nothing | **No:** unconditionally injects `window.external.{sendMessage,receiveMessage}` |
| **Dedicated Cookie / Profile Store** | **Yes:** `NeoEnvironmentOptions.UserDataRoot` on all 3 OSes (including Linux `data/cookies.sqlite`) | Windows `TemporaryFilesPath` only; Linux uses default `WebKitWebContext` with no persistent cookie manager call |
| **OLED True-Black Window BG** | **Yes:** `NeoWindowOptions.BackgroundColor = new NeoColor(0, 0, 0, 255)` + hidden-before-first-paint | **No** (only `Transparent` bool; flashes white) |
| **Native Load Error Diagnostics** | Structured `NeoAstraNativeLibraryException` (`Probes`, `MissingDependencies`, `Guidance`) | Raw `System.ApplicationException` wrapping `DllNotFoundException` |
| **CodeAlta Precedent** | Used directly in `CodeAlta.csproj` on `net11.0` (`NeoAstra 1.15.1`, `PublishReadyToRun=true`) | Not used in CodeAlta |

---

## 3. Bootstrap Credential Exchange & Non-`app://` HTTP Navigation (Astra M21)

### 3.1 No `app://` Custom Scheme Required

`NeoAstra`'s `NeoApp` high-level helper assumes a bundled SPA on `app://neoastra` with `neoastra.json`. `Noe.Desktop` **must not** use `NeoApp`, `neoastra.json`, or `CustomSchemes`. Instead, it composes the low-level `NeoAstra.Core` primitives directly (available in both `NeoAstra 1.15.1` and `NeoAstra.Core 1.15.1`):

- `NeoEnvironmentOptions.CustomSchemes` is left empty.
- `NeoAstraOptions.BridgePolicy` is set to `NeoBridgePolicy.Disabled` (no document-start JS bridge, no `@neoastra/client`, no RPC host).
- `NeoAstra.NavigateAsync(Uri)` navigates directly to `http://127.0.0.1:<port>/auth/bootstrap#c=<credential>` (or remote mode `https://<anchor-private-host>/`).
- `buildTransitive/NeoAstra.props` evaluates `NeoAstraFrontendEnabled` to `false` automatically when neither `neoastra.json` nor `frontend/` exists; `U11` should also set `<NeoAstraFrontendEnabled>false</NeoAstraFrontendEnabled>` in `Noe.Desktop.csproj` as defense-in-depth so no frontend restore/build target can ever trigger.

### 3.2 Fragment (`#c=...`) vs Query (`?code=...`) Alignment

Per `plan.md` §18.8 (Astra M21), the bootstrap endpoint **must use a URL fragment (`#c=<credential>`) rather than a query parameter (`?code=...`)**, so the one-use 256-bit credential never appears in HTTP request lines, Kestrel access logs, or proxy logs:

1. `Noe.Desktop` requests a one-use bootstrap credential (256-bit, 60 s TTL) from `Noe.Host` over the user-owned local IPC channel (Unix socket / named pipe).
2. `Noe.Desktop` calls `await view.NavigateAsync(new Uri($"http://127.0.0.1:{port}/auth/bootstrap#c={credential}"));` (both `#c=...` and `?code=...` are preserved verbatim by `NavigateAsync` across WebView2, WKWebView, and WebKitGTK, and NeoAstra does not echo navigated URIs to stdout).
3. The static `/auth/bootstrap` page reads `location.hash`, **immediately strips it** via `history.replaceState(null, "", "/auth/bootstrap")`, `POST`s the credential with `Origin: http://127.0.0.1:<port>` to redeem it, receives `Set-Cookie: noe_session=...; HttpOnly; SameSite=Strict; Path=/`, and calls `location.replace("/")` (leaving no `/auth/bootstrap` history entry; verified documented in NeoAstra `known-limitations.md` for WebView2 and WebKitGTK 2.52).
4. `Noe.Host` enforces `Host` (`127.0.0.1:<port>` or `localhost:<port>`), `Origin` on non-GET requests, single-use invalidation, and strict CSP.

> **Why Photino.NET fails M21 ergonomics:** During our spike run on `.NET 11.0.100`, Photino's default logger emitted `Photino.NET: "Noe".Load(http://127.0.0.1:18400/auth/bootstrap#c=example-one-use-token)` directly to stdout—leaking the bootstrap secret unless `SetLogVerbosity(0)` is explicitly enforced.

### 3.3 Minimal `U11` Skeleton (`NeoAstra 1.15.1`, Pure HTTP Loopback)

```csharp
using NeoAstra;

[STAThread]
static int Main(string[] args)
{
    var loopbackOrigin = new Uri("http://127.0.0.1:18400");
    var bootstrapUri = new Uri(loopbackOrigin, $"/auth/bootstrap#c={oneUseCredential}");

    return NeoApplication.Run(
        new NeoApplicationOptions { ApplicationName = "Noe" },
        async app =>
        {
            var window = app.CreateWindow(new NeoWindowOptions
            {
                Label = "main",
                Title = "Noe",
                Width = 1280,
                Height = 840,
                BackgroundColor = new NeoColor(0, 0, 0, 255), // D22 OLED true black
                IsVisible = false,
            });

            var environment = await app.CreateEnvironmentAsync(new NeoEnvironmentOptions
            {
                // Required so WebKitGTK 6.0 persists HttpOnly cookies in data/cookies.sqlite
                // instead of falling back to the shared in-memory default session.
                UserDataRoot = Path.Combine(noeDataDir, "webview"),
            });

            var features = NeoBrowserFeatures.ApplicationShell();
            features.DevTools = isDevMode;
            features.ContextMenus = true;
            features.HistoryNavigation = true; // SSR + history.pushState navigation

            var view = await environment.CreateWebViewAsync(
                NeoAstraHost.FillWindow(window),
                new NeoAstraOptions
                {
                    ViewLabel = "main",
                    BridgePolicy = NeoBridgePolicy.Disabled,
                    BrowserFeatures = features,
                });

            view.NavigationRequested = req =>
            {
                if (Uri.Compare(req.Uri, loopbackOrigin,
                    UriComponents.SchemeAndServer, UriFormat.Unescaped, StringComparison.OrdinalIgnoreCase) == 0)
                    return ValueTask.FromResult(new NeoNavigationDecision(NeoDecisionAction.Allow));

                if (req.IsUserInitiated && req.Uri.Scheme is "http" or "https")
                    return ValueTask.FromResult(new NeoNavigationDecision(NeoDecisionAction.OpenExternal));

                return ValueTask.FromResult(new NeoNavigationDecision(NeoDecisionAction.Cancel));
            };

            view.NewWindowRequested = req =>
                ValueTask.FromResult(req.IsUserInitiated && req.TargetUri?.Scheme is "http" or "https"
                    ? new NeoNewWindowDecision(NeoDecisionAction.OpenExternal)
                    : new NeoNewWindowDecision(NeoDecisionAction.Cancel));

            var firstLoad = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            view.NavigationCompleted += (_, _) => firstLoad.TrySetResult();

            await view.NavigateAsync(bootstrapUri);
            await Task.WhenAny(firstLoad.Task, Task.Delay(TimeSpan.FromSeconds(2)));
            window.Show();
            app.NotifyReady();
        });
}
```

---

## 4. Kestrel + WebView Lifecycle Separation

`Noe.Desktop` (`noe-desktop`) and `Noe.Host` (`noe`) have distinct lifecycles:

1. **Primary model (separate processes — recommended for `U11`):**
   - `Noe.Host` runs Kestrel (and owns `noe.db` via `noe.lock`) as a background service/daemon or spawned child process.
   - `Noe.Desktop` runs `NeoApplication.Run` on its own process **main thread** (required for AppKit on macOS and STA COM on Windows), acquires `NeoSingleInstance`, fetches the bootstrap credential over local IPC, and opens the WebView.
   - Closing `Noe.Desktop` does **not** kill active agent swarms, webhooks, or SSE backends in `Noe.Host`; reopening `Noe.Desktop` re-attaches via a fresh bootstrap credential (or existing `noe_session` cookie).
2. **Optional embedded/single-process launcher (if `noe desktop` ever hosts Kestrel in-process):**
   - Start Kestrel via `await webApp.StartAsync()` on a background thread (never blocking `Main`), then run `NeoApplication.Run(...)` **directly on the process main thread**.
   - **Do not use `NeoAstra.Hosting` (`UseNeoAstra` Generic Host integration)** for cross-platform desktop: NeoAstra's own `application-lifecycle-and-hosting.md` explicitly warns that `NeoHostedService` spawns a separate UI thread and is qualified only on Windows, not macOS AppKit main-thread ownership.
   - Wire `app.Stopping` → `webApp.StopAsync()` with a bounded shutdown timeout so Kestrel drains cleanly before process exit.

---

## 5. Exact Platform Caveats for `U11`

### 5.1 NixOS (Verified on NixOS 26.05 Yarara, `linux-x64`)

- **Shared libraries not in default `LD_LIBRARY_PATH`:** Running the published `linux-x64` binary directly on NixOS failed as expected with `NeoAstraNativeLibraryException` because `libneoastra_native.so` requires 16 non-libc ELF `DT_NEEDED` libraries:
  `libwebkitgtk-6.0.so.4`, `libgtk-4.so.1`, `libjavascriptcoregtk-6.0.so.1`, `libsoup-3.0.so.0`, **`libvulkan.so.1`**, `libgraphene-1.0.so.0`, `libpangocairo-1.0.so.0`, `libpango-1.0.so.0`, `libharfbuzz.so.0`, `libgdk_pixbuf-2.0.so.0`, `libcairo-gobject.so.2`, `libcairo.so.2`, `libgmodule-2.0.so.0`, `libgio-2.0.so.0`, `libgobject-2.0.so.0`, `libglib-2.0.so.0` (plus `libstdc++.so.6`, `libgcc_s.so.1`, `libm.so.6`, `libc.so.6`).
- **Critical NixOS gotcha (`libvulkan.so.1` + `glib-networking`):**
  - `libvulkan.so.1` (`pkgs.vulkan-loader`) is a hard `DT_NEEDED` link even if `GSK_RENDERER=gl` is selected at runtime—omitting it causes `dlopen` to fail before `main` reaches GTK.
  - `pkgs.glib-networking` (`GIO_EXTRA_MODULES="${pkgs.glib-networking}/lib/gio/modules"`) is required by `libsoup-3.0` for TLS/HTTPS connections (essential for remote mode against a NetBird HTTPS anchor).
- **NixOS `devShell` / wrapper requirement:** Wrap `noe-desktop` with `wrapGAppsHook4` (or export `LD_LIBRARY_PATH` containing `webkitgtk_6_0`, `gtk4`, `libsoup_3`, `vulkan-loader`, `glib`, `graphene`, `pango`, `cairo`, `harfbuzz`, `gdk-pixbuf` plus `GIO_EXTRA_MODULES` from `glib-networking`).
- **Headless / sandboxed shells:** WebKitGTK requires an X11 or Wayland display and unprivileged user namespaces for its web-process sandbox (standard on NixOS desktops; in restricted CI containers without userns, pages fail to load unless `WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1` is set for test runs only).

### 5.2 Linux (Debian / Ubuntu / Fedora / Arch)

- **Required runtime packages:** GTK 4 + WebKitGTK 6.0 (`sudo apt-get install libgtk-4-1 libwebkitgtk-6.0-4` on Debian/Ubuntu 24.04+; `sudo dnf install gtk4 webkitgtk6.0` on Fedora; `sudo pacman -S gtk4 webkitgtk-6.0` on Arch). Musl Linux (Alpine) is unsupported.
- **Mandatory `UserDataRoot`:** Without `UserDataRoot`, WebKitGTK falls back to its shared default `webkitgtk` session where **cookies are in-memory only and do not survive restart**. `U11` must always pass a dedicated per-user directory (e.g., `$XDG_DATA_HOME/noe/webview`, `0700`).
- **NVIDIA + Wayland:** NeoAstra 1.15.1 automatically sets `GSK_RENDERER=gl` (`ngl` before GTK 4.20) on Wayland when `/sys/module/nvidia_drm` or `/proc/driver/nvidia/version` is present, avoiding GTK 4 Vulkan DMA-BUF frame-copy stalls. Users can override with `GSK_RENDERER=vulkan`.
- **Window placement:** GTK 4 exposes no window coordinates on Wayland or X11 (`NeoWindow.Position`, `MoveToDisplay`, `ClientToScreen` are best-effort/unsupported); window size and maximized/fullscreen states work.
- **Ignore `SIGHUP`:** Follow `CodeAlta/Program.cs` pattern on Unix (`!OperatingSystem.IsWindows()`) if `Noe.Desktop` ever spawns child tools so terminal hangup does not kill the GUI window.

### 5.3 macOS

- **Apple Silicon minimum OS version (`minos=26.0.0`):** Forensic Mach-O inspection confirmed `runtimes/osx-arm64/native/libneoastra_native.dylib` is compiled with **`minos=26.0.0`, `sdk=26.5.0`** (macOS 26 Tahoe+), whereas `osx-x64` is `minos=15.0.0`, `sdk=15.5.0`. On Apple Silicon Macs running macOS 15 or older, `dlopen` fails with `built for macOS 26.0 which is newer than running OS`. Mitigation: document macOS 26+ for the Apple Silicon native shell (browser/PWA remains available on macOS 14/15; if macOS 15 arm64 native support becomes required later, either upgrade when upstream lowers deployment target or rebuild `libneoastra_native.dylib` with `MACOSX_DEPLOYMENT_TARGET=15.0` and point `NEOASTRA_NATIVE_LIBRARY` at it).
- **Main-thread ownership:** `NeoApplication.Run` must execute on the process main thread (AppKit requirement).
- **Cookie storage container:** On macOS 14+, `UserDataRoot` maps to a persistent `WKWebsiteDataStore` stored under `~/Library/WebKit/<bundle-id-or-exe>/WebsiteDataStore/` (not inside the `UserDataRoot` directory itself). Use `NeoApplication.DeleteUserDataRootAsync` to clear it on sign-out/reset.
- **External links (`IsUserInitiated`):** WKWebView only marks real `<a href>` clicks/Enter activations as `IsUserInitiated = true` (not JS `window.open` / `location.href` inside a click handler). `Noe.Web` must render external links as genuine `<a href="..." target="_blank" rel="noopener">` elements.
- **DevTools:** WKWebView has no programmatic `OpenDevTools()` API; debug via Safari Develop menu or right-click Inspect when enabled.

### 5.4 Windows

- **Zero extra native DLLs / no VC++ Redistributable:** `neoastra_native.dll` statically links both `WebView2LoaderStatic.lib` (WebView2 SDK `1.0.4078.44`) and the C/C++ runtime.
- **WebView2 Runtime dependency:** Preinstalled on Windows 11; on minimal Windows 10 installs where Evergreen WebView2 is absent, `CreateEnvironmentAsync` throws `NeoAstraException` with `Code == NeoErrorCode.RuntimeUnavailable`. `U11` must catch this and either surface the Evergreen installer link or fall back to launching the loopback bootstrap URL in the default browser.
- **Entry point & manifest:** Mark `Main` with `[STAThread]`, set `<OutputType>WinExe</OutputType>` on Windows (avoids console window flash), and include an `app.manifest` declaring Windows 8/10/11 compatibility and PerMonitorV2 DPI awareness (matching `CodeAlta/app.manifest`).
- **Profile cleanup:** WebView2 can hold files under `UserDataRoot` briefly after shutdown; `NeoApplication.DeleteUserDataRootAsync` already retries for up to 30 seconds.
- **Licensing (`U12e`):** `THIRD_PARTY_NOTICES.md` must include `NeoAstra`'s BSD-2-Clause license and the reproduced `Microsoft.Web.WebView2 1.0.4078.44` notice from `NeoAstra`'s `THIRD-PARTY-NOTICES.md`.

---

## 6. Package Choice Detail (`NeoAstra 1.15.1` vs `NeoAstra.Core 1.15.1`)

`Directory.Packages.props` already pins `<PackageVersion Include="NeoAstra" Version="1.15.1" />`.

- **Recommended default for `U11`:** Reference **`NeoAstra`** (`1.15.1`) with `<NeoAstraFrontendEnabled>false</NeoAstraFrontendEnabled>`. This gives `U11` `NeoWindowStateController` (persistent window geometry), `NeoWindowPolishService` (dark title bar), `NeoTrayService`, `NeoExternalOpener`, and `NeoSingleInstance` with zero Node/npm build steps (6.1 MB ReadyToRun on `linux-x64`).
- **Optional lean trim:** If `U11` needs only the window + WebView + `NeoSingleInstance` without tray or window-state helpers, switching the package reference to `NeoAstra.Core` (`1.15.1`) drops the published footprint to **2.4 MB** and removes the `NeoAstra.Generator` analyzer and `Microsoft.Extensions.Hosting.Abstractions` dependency entirely.

---

## 7. Verification Scope & Honest Limits

| Check | Status | Method / Evidence |
|---|---|---|
| NuGet metadata, licenses, TFMs, transitive deps for `NeoAstra 1.15.1`, `NeoAstra.Core 1.15.1`, `Photino.NET 4.0.16`, `Photino.Native 4.0.22` | **Verified** | Unpacked `.nupkg` & `.nuspec` inspection + NuGet v3 index query |
| ELF `DT_NEEDED`, `GLIBC`/`GLIBCXX` symbol versions (`linux-x64`, `linux-arm64`) | **Verified** | `readelf -d`, `readelf -V`, `nm -D`, `ldd` on NixOS 26.05 |
| Mach-O `LC_BUILD_VERSION` (`minos`, `sdk`, architectures) for `osx-x64` & `osx-arm64` | **Verified** | Direct Mach-O header parser over both packages' `.dylib` binaries |
| PE import tables for `win-x64` & `win-arm64` DLLs | **Verified** | Direct PE import directory parser over `neoastra_native.dll`, `Photino.Native.dll`, `WebView2Loader.dll` |
| Managed API surface (`NavigationRequested`, `NewWindowRequested`, `BackgroundColor`, `BridgePolicy`, `UserDataRoot`) | **Verified** | Runtime reflection on `net11.0` over `Photino.NET.dll` and `NeoAstra.Core.dll` + XML docs + `CodeAlta` reference inspection |
| `.NET 11.0.100` Release build + `PublishReadyToRun=true` + `runtime-async=on` + `UseArtifactsOutput=true` + `TreatWarningsAsErrors=true` without `neoastra.json` or `app://` | **Verified** | Live `dotnet build` / `dotnet run --check-types` / `dotnet publish -r linux-x64` in scratch workspace (0 warnings, 0 errors) |
| Headless NixOS native loader behavior & Photino stdout credential-leak behavior | **Verified** | Executed both published `linux-x64` binaries on NixOS 26.05 without WebKitGTK in `LD_LIBRARY_PATH` |
| Live GUI rendering + end-to-end cookie persistence across restarts on Windows 11, macOS 26, and graphical Linux/NixOS | **Deferred to `U11` / CI** | This spike ran on a headless NixOS 26.05 environment (`DISPLAY=` unset, no `webkitgtk_6_0` in `LD_LIBRARY_PATH`); `U11` must run interactive desktop smoke checks on all three target OSes (especially verifying `noe_session` cookie persistence across restart and `OpenExternal` link handoff) |
