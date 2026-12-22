# Client Assets Performance, Deduplication & Byte Budget (`wwwroot/`)

Phase D Packet O16 audit and optimization report for `src/Noe.Web/wwwroot/` (21 files total).

## Summary of Changes

1. **Deduplicated RFC 9562 UUIDv7 generation (`js/noe-uuid.js`)**
   - Removed verbatim `generateUuidV7()` copies from `js/wc/noe-composer.js` (7 call sites) and `js/wc/noe-diff.js` (2 call sites).
   - Both Web Components now import `{ uuidv7 } from "../noe-uuid.js"`, sharing the single monotonic RFC 9562 §6.2 counter implementation already loaded by `js/noe.js` and `js/noe-nav.js` (zero extra network requests, full ES module & `window.noeUuid` compatibility preserved).

2. **Shared constructable `CSSStyleSheet` (`adoptedStyleSheets`) across all 4 Web Components**
   - `js/wc/noe-composer.js` (11.2 KB CSS), `js/wc/noe-diff.js` (10.1 KB CSS), `js/wc/noe-terminal.js` (4.8 KB CSS), and `js/wc/noe-stream-scroll.js` (3.8 KB CSS) now construct and call `replaceSync(STYLES)` once at module level and adopt the shared `CSSStyleSheet` into each shadow root via `root.adoptedStyleSheets = [sharedStyleSheet]`.
   - Automatic `<style>` element fallback is preserved if `CSSStyleSheet.prototype.replaceSync` or `adoptedStyleSheets` is unavailable.

3. **Eliminated forced synchronous layout thrashing in `js/wc/noe-stream-scroll.js`**
   - **Coalesced `MutationObserver` work into `requestAnimationFrame`**: The mutation callback now records added elements / removal / attribute flags in O(1) without calling `querySelector(HUMAN_SELECTOR)`, `ResizeObserver.observe()`, or `_updateJumpButton()` synchronously on every streamed text delta.
   - **Narrowed observation scope**: Removed `"class"` from `attributeFilter` (keeping the 7 semantic `data-*` attributes) so streaming cursor/status class toggles do not trigger mutation callbacks; `ResizeObserver` now observes only message-level nodes (`parent === this || parent?.parentElement === this`) rather than every inline streamed `<span>`.
   - **Batched read/write phases & rAF-throttled scroll/wheel handling**:
     - `scroll` and upward `wheel` listeners throttle through `_scheduleScroll()` (`requestAnimationFrame`).
     - `_captureAnchor()` caches `scroller.getBoundingClientRect()` once outside the loop and uses `eRect.bottom >= sRect.top` (eliminating per-element `scroller.getBoundingClientRect()` and redundant `el.offsetHeight` reads).
     - `_scheduleSync()`, `_handleScroll()`, and `_refreshTicks()` strictly separate layout reads from DOM writes, pass pre-read geometry into `_updateJumpButton()` and `_updateActiveTick()`, remove the redundant post-write `_offsetTopInScroller()` reflow after `s.scrollTop += delta`, and insert tick buttons via a single `DocumentFragment`.

4. **On-demand lazy loading of Web Components (`js/noe.js`)**
   - Previously, `js/noe.js` dynamically imported `./wc/index.js`, which statically imported all 4 Web Components (`noe-composer.js`, `noe-stream-scroll.js`, `noe-diff.js`, `noe-terminal.js`) on every first paint—even on non-chat views and even when `<noe-diff>` / `<noe-terminal>` side panes were closed.
   - `js/noe.js` now scans for present custom-element tags on load and observes DOM insertions (`MutationObserver` that disconnects once all 4 tags have loaded), importing each component module only when its tag enters the DOM. `js/wc/index.js` remains intact for direct module consumers.

5. **CSS Audit (`css/tokens.css`, `css/noe.css`)**
   - `css/tokens.css`: Untouched. Preserves `#000000` OLED default, 115 OLED custom properties / 58 explicit light-mode overrides (plus `--noe-cursor-*` in `noe.css`), and 100% `TokensContrastTests` WCAG compliance.
   - `css/noe.css`: Audited all 3,929 lines (501 top-level blocks). Confirmed 0 brace imbalances, 0 malformed declarations, 0 undefined `var(--noe-*)` references, 0 duplicate properties within any rule, 0 duplicate top-level rule blocks, 0 trailing whitespace, and 0 consecutive blank lines. Kept untouched to preserve full readability and visual stability.
   - `js/datastar-1.0.5.js`: 100% unmodified.

---

## Loading Architecture (`NoeShell.razor`)

`src/Noe.Web/Layout/NoeShell.razor` emits the following first-paint asset references:

- **CSS (first paint)**:
  - `/css/tokens.css`
  - `/css/noe.css`
- **JS (first paint, `<script type="module">`)**:
  - `/js/datastar-1.0.5.js` (unmodified vendor runtime)
  - `/js/noe.js` → static imports: `noe-watchdog.js`, `noe-nav.js`, `noe-drafts.js`, `noe-kbd.js`, `noe-uuid.js`
- **Icons / PWA metadata**:
  - `/icons/icon.svg` (`<link rel="icon">`)
  - `/manifest.webmanifest` (`<link rel="manifest">`)
  - `/icons/sprite.svg` (fetched when `<svg><use href="/icons/sprite.svg#...">` renders)
- **On-demand Web Components (loaded only when tag enters DOM)**:
  - Chat views (`ProjectChatView.razor`, `ThreadView.razor`): `js/wc/noe-composer.js`, `js/wc/noe-stream-scroll.js`
  - Side pane Diffs tab (`PaneDiffsTab.razor`): `js/wc/noe-diff.js`
  - Side pane Terminal tab (`PaneTerminalTab.razor`): `js/wc/noe-terminal.js`
  - Barrel module (not fetched by shell; preserved for direct imports): `js/wc/index.js`
- **Background / Offline assets (not on first paint)**:
  - `/sw.js` (registered on `window` `load` event)
  - `/offline.html`, `/js/offline.js`, `/icons/icon-maskable.svg` (service-worker precache / offline fallback)

---

## First-Load JS & CSS Budget vs 40 KB Target

Measured via `gzip -6 -c | wc -c` and `gzip -9 -c | wc -c` (stdin, matching HTTP `Content-Encoding: gzip` without filename headers):

| Bundle / View | Files | Raw (B) | Gzip-6 (B) | Gzip-6 (KB) | Gzip-9 (B) | Gzip-9 (KB) | vs 40 KB (40,960 B) Target |
|---|---:|---:|---:|---:|---:|---:|---|
| **Before: First-load JS (all pages, eager `wc/index.js`)** | 12 | 236,702 | 64,938 | 63.42 KB | 64,712 | 63.20 KB | +23,978 B over |
| **After: Shell first-load JS (non-chat pages)** | 7 | 70,697 | **27,723** | **27.07 KB** | **27,697** | **27.05 KB** | **-13,237 B under (PASS)** |
| **After: Chat initial JS (shell + composer + stream-scroll)** | 9 | 161,681 | **47,537** | **46.42 KB** | **47,414** | **46.30 KB** | +6,577 B over (-17,401 B / -26.8% vs before) |
| **First-load CSS (`tokens.css` + `noe.css`)** | 2 | 97,397 | 15,357 | 15.00 KB | 15,103 | 14.75 KB | Unchanged |

> **Honest budget note**: Non-chat routes (Home, Onboarding, Settings, Sandboxes, Events, Analytics) now ship **27.07 KB gzip-6** of first-load JS—well under the 40 KB budget (-57.3% vs before). Chat views drop from **63.42 KB** to **46.42 KB gzip-6** (-26.8%) because `noe-diff.js` (9.5 KB) and `noe-terminal.js` (8.9 KB) no longer load on first paint. Remaining 6.4 KB over 40 KB on chat views reflects Noe's deliberate zero-build-step / readable-unminified ES module policy (`datastar-1.0.5.js` 14.1 KB + shell 13.6 KB + `noe-composer.js` 13.1 KB + `noe-stream-scroll.js` 6.7 KB); closing that final gap without sacrificing readability would require either a build-time minifier/Brotli budget target or splitting composer popups/queue logic into a deferred sub-module.

---

## Complete 21-File Inventory (Before vs After)

Measured with `wc -c`, `gzip -6 -c | wc -c`, and `gzip -9 -c | wc -c` on stdin (`git show HEAD:<path>` vs working tree):

| Asset (`wwwroot/...`) | Load Tier | Raw Before | Raw After | Δ Raw | Gzip-6 Before | Gzip-6 After | Δ Gzip-6 | Gzip-9 Before | Gzip-9 After | Δ Gzip-9 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `css/noe.css` | First-load CSS | 89,754 | 89,754 | 0 | 12,975 | 12,975 | 0 | 12,732 | 12,732 | 0 |
| `css/tokens.css` | First-load CSS | 7,643 | 7,643 | 0 | 2,382 | 2,382 | 0 | 2,371 | 2,371 | 0 |
| `icons/icon-maskable.svg` | PWA / SW | 653 | 653 | 0 | 342 | 342 | 0 | 342 | 342 | 0 |
| `icons/icon.svg` | First-load Icon | 690 | 690 | 0 | 364 | 364 | 0 | 364 | 364 | 0 |
| `icons/sprite.svg` | Icon Sprite | 14,782 | 14,782 | 0 | 2,627 | 2,627 | 0 | 2,575 | 2,575 | 0 |
| `js/datastar-1.0.5.js` | First-load JS (vendor) | 35,673 | 35,673 | 0 | 14,128 | 14,128 | 0 | 14,118 | 14,118 | 0 |
| `js/noe-drafts.js` | First-load JS | 6,026 | 6,026 | 0 | 2,373 | 2,373 | 0 | 2,371 | 2,371 | 0 |
| `js/noe-kbd.js` | First-load JS | 6,463 | 6,463 | 0 | 2,319 | 2,319 | 0 | 2,310 | 2,310 | 0 |
| `js/noe-nav.js` | First-load JS | 7,219 | 7,219 | 0 | 2,857 | 2,857 | 0 | 2,856 | 2,856 | 0 |
| `js/noe-uuid.js` | First-load JS | 1,667 | 1,667 | 0 | 945 | 945 | 0 | 945 | 945 | 0 |
| `js/noe-watchdog.js` | First-load JS | 5,066 | 5,066 | 0 | 2,055 | 2,055 | 0 | 2,055 | 2,055 | 0 |
| `js/noe.js` | First-load JS | 6,906 | 8,583 | +1,677 | 2,602 | 3,046 | +444 | 2,602 | 3,042 | +440 |
| `js/offline.js` | Offline fallback | 767 | 767 | 0 | 359 | 359 | 0 | 359 | 359 | 0 |
| `js/wc/index.js` | Barrel (not shell-loaded) | 768 | 768 | 0 | 323 | 323 | 0 | 323 | 323 | 0 |
| `js/wc/noe-composer.js` | Lazy WC (chat) | 63,910 | 63,702 | -208 | 13,274 | 13,144 | -130 | 13,187 | 13,064 | -123 |
| `js/wc/noe-diff.js` | Lazy WC (diffs pane) | 44,517 | 44,352 | -165 | 9,624 | 9,533 | -91 | 9,565 | 9,480 | -85 |
| `js/wc/noe-stream-scroll.js` | Lazy WC (chat) | 22,827 | 27,282 | +4,455 | 5,667 | 6,670 | +1,003 | 5,649 | 6,653 | +1,004 |
| `js/wc/noe-terminal.js` | Lazy WC (terminal pane) | 35,660 | 36,326 | +666 | 8,771 | 8,937 | +166 | 8,731 | 8,906 | +175 |
| `manifest.webmanifest` | PWA manifest | 535 | 535 | 0 | 258 | 258 | 0 | 258 | 258 | 0 |
| `offline.html` | Offline fallback | 5,361 | 5,361 | 0 | 1,987 | 1,987 | 0 | 1,987 | 1,987 | 0 |
| `sw.js` | Service Worker (`load`) | 6,865 | 6,865 | 0 | 2,218 | 2,218 | 0 | 2,218 | 2,218 | 0 |
| **Total (all 21 files)** | — | **363,752** | **370,177** | **+6,425** | **88,450** | **89,842** | **+1,392** | **87,918** | **89,329** | **+1,411** |

## Stylesheet bundle and caching (December 2026)

The app grew to 30 render-blocking stylesheets, sent without a `Cache-Control` header. The host now joins them once at
startup (`src/Noe.Web/Assets/NoeStylesheetBundle.cs`) and serves `/css/noe.bundle.css?v=<content hash>`, compressed once
and cached as immutable. The files in `wwwroot/css` stay separate; there is still no Node build step.

- Add a new sheet to `NoeStylesheetBundle.Files`. Order is cascade order. Use absolute `url(/...)` paths.
- In Development, or when a sheet is missing, the page links the files one by one.
- Fonts are cached for 30 days, icons for 1 day and vendor files for 1 hour. Other static files revalidate (`no-cache`).
