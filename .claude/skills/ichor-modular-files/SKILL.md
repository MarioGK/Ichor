---
name: ichor-modular-files
description: Keep Ichor files small, modular, properly styled with Bun + Tailwind v4 CSS, and backed by maintained libraries instead of hand-rolled parsers. Use when creating or refactoring modules, UI screens, stylesheets, or parsers in src/ or deploy/.
---

# Ichor Modular Files

Small, focused files prevent merge clashes between concurrent quests, keep Bun bundles fast, and stay readable. These limits are checked by `deploy/tests/design.ts` and `deploy/tests/dark-only.ts`.

## 1. Modularize for parallel work (no arbitrary line cap)

- **Split by responsibility, not by line count.** There is no hard 600-LOC cap—let a cohesive module be as large as it needs to be, and split whenever distinct responsibilities would cause parallel subagents or concurrent quests to collide in the same file.
- **One line, one thing.** Avoid packing long lists of fields or imports on one line where concurrent quests collide.
- **New thing = new file.** Follow `docs/design.md`: edit shared files only where the new module is registered, with as few lines as possible.

## 2. Split UI screens into focused modules

Do not dump derivation, row markup, mutations, and page framing into one `.tsx` file. Split a screen directory or prefix into:

| File | Responsibility | May import |
|---|---|---|
| `*-model.ts` | Pure derivation, filtering, sorting, formatting (no React, no DOM) | types, `src/` pure helpers |
| `*-view.tsx` | Presentational components and rows | React, kit components, `*-model.ts`, CSS |
| `*-actions.ts` | Event handlers calling `order()` / `change()` and validation | `live.ts` actions, `*-model.ts` |
| `index.tsx` | Thin composition wiring selectors, transitions, and views | siblings, `useLiveStore` |

Keep `src/web/` browser-safe: **never** import `node:*`, `bun:*`, store, server, or key modules anywhere reachable from `src/web/app.tsx` (`deploy/tests/design.ts` fails if you do).

## 3. CSS: Bun native CSS bundler (zero extra CSS compiler deps)

- **Use Bun's built-in Zig CSS bundler** with Ichor's War Table CSS tokens (`src/web/design/tokens.css`). Do NOT add external CSS build plugins (`bun-plugin-tailwind`, Lightning CSS wrappers, PostCSS) that slow `Bun.build` down.
- **Lazy-route CSS in Bun 1.5:** `Bun.build({ splitting: true })` hoists static `import "./foo.css"` from lazy chunks into the initial CSS bundle. For deferred/lazy pages (Board, Quest, History, Folder, Skills, Atlas, etc.), keep `import css from "./foo.css" with { type: "text" }` rendered inside `<style>{css}</style>` so deferred styles stay inside the lazy JS chunk and never inflate the first-page budget (`deploy/tests/route-styles.ts` and `deploy/tests/first-page-loading.ts` enforce this).
- **Do NOT add `<link rel="stylesheet">` tags to `src/web/index.html`** for secondary screens.
- **Dark-only:** write zero light-mode rules (`prefers-color-scheme: light`, `data-theme="light"`, `color-scheme: light`). Checked by `deploy/tests/dark-only.ts`.

## 4. Use focused libraries, do not hand-roll commodity code

Before writing a custom parser, zip reader, validator, or router, check `package.json`. Prefer these maintained libraries already installed in Ichor:

| Need | Use | Do not hand-roll |
|---|---|---|
| Input/schema validation | `valibot` | ad-hoc nested `typeof` chains |
| ZIP / deflate / gzip | `fflate` | manual central-directory byte slicing |
| XML parsing | `fast-xml-parser` | regex XML scrapers |
| Image dimensions | `image-size` | manual PNG/JPEG/WebP header parsing |
| MIME / file-type detection | `file-type` | custom magic-byte tables |
| Markdown parsing | `marked` | regex markdown-to-HTML converters |
| Client state & selectors | `zustand` | manual `Set<() => void>` stores |
| Client routing | `wouter` | manual `location.hash.split("/")` routers |

If a task genuinely needs a small, zero-dependency, well-maintained library not yet in `package.json`, prefer installing it over writing hundreds of lines of brittle protocol/parser code.

## Checklist before finishing

- Distinct responsibilities are modularized cleanly for parallel work without artificial line-count splitting.
- Complex screens split cleanly into `*-model.ts`, `*-view.tsx`, `*-actions.ts`, and `index.tsx`.
- New styling uses War Table CSS tokens (with lazy `with { type: "text" }` CSS on deferred routes); `src/web/index.html` gained no new `<link>` tags; first-page weight budget holds.
- No hand-rolled parser/validator where an installed library fits.
- Verify with:
  ```bash
  bun deploy/tests/design.ts && bun deploy/tests/dark-only.ts
  ```
