# Noe Desktop Shell (`Noe.Desktop`)

`Noe.Desktop` (`noe-desktop`) is a thin, pure-C# **NeoAstra 1.15.1** WebView shell that connects directly to Noe's loopback Kestrel listener (`http://127.0.0.1:18400`) or, when explicitly enabled, a remote private HTTPS anchor.

Selection rationale and package forensics live in [docs/spikes/F02-desktop-shell.md](spikes/F02-desktop-shell.md).

## Architecture & Security Invariants

- **Explicit main-thread NeoAstra lifecycle:** Uses `NeoApplication.Run` + `NeoEnvironment` + `NeoAstra` directly on the main thread (`[STAThread]`). Does **not** use `NeoAstra.Hosting` (Windows-only for UI thread ownership).
- **No JS bridge, no `app://` scheme:** `NeoAstraOptions.BridgePolicy` is set to `NeoBridgePolicy.Disabled`, `NeoEnvironmentOptions.CustomSchemes` is empty, and `Noe.Desktop.csproj` sets `<NeoAstraFrontendEnabled>false</NeoAstraFrontendEnabled>`.
- **Separate Kestrel lifecycle:** Closing `noe-desktop` does not stop `Noe.Host`, active agent swarms, or webhooks.
- **Persistent cookie profile (`UserDataRoot`):** Always passes `<NOE_HOME>/desktop-webview` (created `0700` on Unix) so `HttpOnly; SameSite=Strict` `noe_session` cookies persist across restarts on all three OSes (including WebKitGTK 6.0 `data/cookies.sqlite`).
- **One-use bootstrap credential exchange (Astra M21):**
  - Reads the credential from `--bootstrap-code-file <path>` (immediately zeroed and deleted) or `NOE_BOOTSTRAP_CODE` (immediately unset).
  - Navigates directly to `http://127.0.0.1:<port>/auth/bootstrap#c=<credential>`. The URL fragment never reaches HTTP request lines or server logs.
  - Rejects bootstrap credentials for non-loopback targets.
  - Redacts fragments and query strings from `ToString()`, diagnostics, and error output; never prints navigated URIs.
- **Origin pinning & external links:**
  - `NavigationRequested`: allows same-origin navigations; sends user-initiated external `http://`/`https://` links (no userinfo credentials, bounded length) to the OS default browser via `NeoNavigationDecision.OpenExternal`; cancels everything else.
  - `NewWindowRequested`: routes user-initiated same-origin popups to the current view (`NavigateCurrent`); sends user-initiated external `http://`/`https://` links to the OS default browser (`OpenExternal`); cancels non-user-initiated popups and non-HTTP(S) schemes (`file:`, `javascript:`, `data:`, `app:`, `mailto:`, etc.).
- **Target validation:** Loopback (`127.0.0.1`, `[::1]`, `localhost`) allows `http://` or `https://`. Remote targets require HTTPS and explicit consent from the selected configuration source.
- **OLED-first window framing:** True-black `#000000` background before first paint (`IsVisible = false` until initial `NavigationCompleted` or 2 s fallback), dark title-bar polish where supported, title `"Noe"`, default `1440×900`, minimum client size `420×600`.

## Connect to a remote brain

Save a URL once, then start Noe from the launcher or terminal.

```bash
noe-desktop --url https://brain.example/ --allow-remote-https --save-url --configure-only
noe-desktop --self-check
noe-desktop
```

Sign in at `/auth/login` inside the WebView. Remote targets reject `--bootstrap-code-file`, `NOE_BOOTSTRAP_CODE` and bootstrap fragments. The WebView keeps its own cookie profile under `<NOE_HOME>/desktop-webview`.

The first applicable source wins. Invalid settings in that source stop startup.

1. `--url` with `--allow-remote-https` for remote HTTPS, or `--port` for loopback.
2. `NOE_URL` with `NOE_ALLOW_REMOTE_HTTPS=1` for remote HTTPS.
3. `<NOE_HOME>/desktop.json`, for example `{"url":"https://brain.example/","allowRemoteHttps":true}`.
4. `http://127.0.0.1:18400/`.

`--data-dir` overrides `NOE_HOME`, which defaults to `~/.noe`. Saving requires an explicit `--url` free of userinfo, query strings and fragments. The shell atomically replaces the file with Unix mode `0600`. Omit `--configure-only` to launch immediately.

Use `noe-desktop --reset-url --configure-only` to forget the URL while keeping cookies. Without `--configure-only`, reset selects default loopback for that launch. Environment settings apply again on the next launch.

`--self-check` prints the redacted target, source and profile directory. On Linux it reports GTK 4 and WebKitGTK 6.0 availability. Missing libraries or a missing display do not fail the offline check.

## Install on Omarchy or Arch Linux

With the .NET 11 SDK, Python 3, GTK 4 and WebKitGTK 6.0 installed, run from the repository root.

```bash
dotnet publish src/Noe.Host -c Release -p:PublishReadyToRun=false
dotnet publish src/Noe.Desktop -c Release
python3 packaging/linux/install-user.py --dry-run
python3 packaging/linux/install-user.py --brain-url https://brain.example/ --allow-remote-https
```

Omit both URL flags to keep the current configuration. The installer copies both publish trees to `~/.local/lib/noe/`, installs wrappers in `~/.local/bin`, installs the launcher and icon under `~/.local/share`, and runs the offline check. For custom builds, pass `--host-publish-dir` and `--desktop-publish-dir` pointing to the folders containing `noe` and `noe-desktop`. The graphical session needs the wrapper directory (overridable with `--bin-dir`) on its `PATH` for `Exec=noe-desktop`.

## Platform Runtime Dependencies

### Linux & NixOS (GTK 4 + WebKitGTK 6.0)

`libneoastra_native.so` targets **GTK 4 + WebKitGTK 6.0 + libsoup 3** (`GLIBC_2.14` on x64 / `GLIBC_2.17` on arm64; musl/Alpine is unsupported).

- **Debian / Ubuntu 24.04+:** `sudo apt-get install libgtk-4-1 libwebkitgtk-6.0-4`
- **Fedora:** `sudo dnf install gtk4 webkitgtk6.0`
- **Arch:** `sudo pacman -S gtk4 webkitgtk-6.0`
- **NixOS wrapper / devShell requirements:**
  - Wrap `noe-desktop` with `wrapGAppsHook4` (or populate `LD_LIBRARY_PATH`) with:
    `webkitgtk_6_0`, `gtk4`, `libsoup_3`, **`vulkan-loader`**, `glib`, `graphene`, `pango`, `cairo`, `harfbuzz`, `gdk-pixbuf`.
  - **`libvulkan.so.1` (`pkgs.vulkan-loader`) is a hard `DT_NEEDED` dependency** even when `GSK_RENDERER=gl` is active; omitting it causes `dlopen` to fail before GTK initializes.
  - **`pkgs.glib-networking`** (`GIO_EXTRA_MODULES="${pkgs.glib-networking}/lib/gio/modules"`) is required by `libsoup-3.0` for TLS/HTTPS connections in remote mode.
- **Wayland + NVIDIA:** NeoAstra 1.15.1 automatically selects `GSK_RENDERER=gl` (`ngl` before GTK 4.20) when NVIDIA drivers are detected; override with `GSK_RENDERER=vulkan` if desired.
- **SIGHUP:** Ignored on Unix so terminal hangup does not close the desktop window.

### macOS (WKWebView)

- **Apple Silicon minimum OS caveat (`minos=26.0.0`):** `NeoAstra.Core 1.15.1`'s `runtimes/osx-arm64/native/libneoastra_native.dylib` is compiled with Mach-O **`minos=26.0.0`** (macOS 26 Tahoe+). Intel (`osx-x64`) is `minos=15.0.0`. Apple Silicon Macs on macOS 15 or older cannot load the bundled dylib and should use the browser/PWA surface (or rebuild `libneoastra_native.dylib` with a lower deployment target and set `NEOASTRA_NATIVE_LIBRARY`).
- **External links:** WKWebView only marks genuine `<a href="..." target="_blank" rel="noopener">` activations as `IsUserInitiated = true`.
- **Profile storage:** On macOS 14+, `UserDataRoot` maps to a persistent `WKWebsiteDataStore` managed under `~/Library/WebKit/<app>/WebsiteDataStore/`.

### Windows (WebView2)

- **Runtime requirement:** Evergreen WebView2 Runtime is preinstalled on Windows 11. On minimal Windows 10 systems where it is missing, `Noe.Desktop` catches `NeoErrorCode.RuntimeUnavailable` and prints the Evergreen installer link (`https://developer.microsoft.com/en-us/microsoft-edge/webview2/`).
- **Zero extra CRT / loader DLLs:** `neoastra_native.dll` statically links both `WebView2LoaderStatic.lib` and the C/C++ runtime.
- **Output & manifest:** Builds as `WinExe` on Windows (no console flash) with `[STAThread]` on `Main` and `src/Noe.Desktop/app.manifest` declaring Windows 8/10/11 compatibility, **PerMonitorV2** DPI awareness, and Common Controls v6.

## Verification Status

- Verified on headless NixOS 26.05 (`linux-x64`, `.NET 11.0.100`, `TreatWarningsAsErrors=true`): Release build (0 warnings, 0 errors) and `--self-check` (option parsing, bootstrap URI construction, secret redaction, credential file/env cleanup, loopback guard, navigation/new-window policies, and runtime diagnostics).
- Live GUI rendering, cookie persistence across restarts, and OS external-browser handoff require graphical Windows 11, macOS 26 (arm64) / 15+ (x64), and GTK 4/WebKitGTK 6.0 Linux hosts (deferred to interactive QA / CI).
