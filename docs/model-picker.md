# Model picker

Design notes for people working on Ichor's model picker. T3 Code's picker is the reference; never mention or link to T3 Code in `src/`.

## 1. What makes it good

Checked on 25 December 2026 against installed T3 Code build `0.1.18-nightly.20261225.6787` (`~/.t3/runtime/versions/0.1.18-nightly.20261225.6787/client/assets/ProviderModelPicker-DrkMZpp1.js` and `ChatView-uygBsarP.js`) and public source `pingdotgg/t3code` (`apps/mobile-nitro/src/features/modelPicker/ModelPicker.tsx`).

**Web**

- **Anchored, compact panel:** opens at the trigger button; the list pane is at most 360 px wide and 346 px high, with a 192 px thinking-level column beside it. On narrow windows the level column stacks below the list.
- **Left provider rail (44 px):** a star for favourites, a divider line, then one logo per provider. A 3 × 20 px bar slides to the active entry in 200 ms and stands still with reduced motion.
- **Smart starting tab:** opens on favourites whenever any selectable favourite exists, and falls back to the present model's provider when there are none (or when the provider is locked, needs setup, or the active model is unavailable).
- **Ranked global search:** pinned at the top, searches across all providers at once, and hides the rail while a query is typed.
- **Scannable single-line rows (~32 px):** provider logo, model name, check mark on the present model, small `New` or `Unavailable` tags, a favourite star (kept visible on starred rows in provider lists and search, shown on hover/focus/touch elsewhere), and jump-key hints for the first nine rows. Older non-favourite models fold behind `Show more` / `Show less`.
- **Two-step flow without friction:** picking a model applies it at once; when levels are present, the panel stays open and focus moves to the level column (without levels, it closes). Each level row (32 px) shows its name and either a check mark (when chosen) or `Default` (when it is the default and not chosen, kept screen-reader-only once chosen).
- **Full keyboard and touch care:** arrows move through lists, `Enter` picks, `Left` from an empty search (or `Shift+Tab`) moves to the rail, `Right` returns to search or moves from search to levels, `Left` returns from levels to search, and `Escape` closes. On touch (`pointer: coarse`), search is not auto-focused so the keyboard does not pop open by itself.

**Phone app**

- Opens as a sheet with the same favourites-and-providers rail (44 × 44 px buttons), model rows at least 48 px tall, and 44 × 44 px star buttons; options sit pinned below when height allows.
- Choosing a model applies it and closes the sheet.

## 2. The same in Ichor

- Left rail with favourites on top, a divider, and makers below, with a sliding active bar that respects reduced motion.
- Top search across all makers, hiding the rail while typing.
- Short, scannable model rows with a check mark on the present model.
- Picking a model takes effect at once.
- Thinking levels beside the model list on desktop (and stacked below on narrow screens).
- Same keyboard navigation: arrows, `Enter`, `Left` from empty search to the rail, `Right` to the levels, `Left` back, `Escape` to close.
- Keyboard stays closed on the phone when the picker opens or when switching rail tabs.

## 3. Different in Ichor

- Each maker has a [20 px logo](../src/web/brand/provider-logo.tsx) in its brand colors. New makers use initials until their mark is available. The picker loads all [artwork](../src/web/brand/providers/README.md) locally.
- **Another one** beside search opens manual entry even while the catalogue is loading.
- **First list shows the present model, then favourites:** the present model is visible at once on open, even if it is not starred.
- **Short "good for" line and a Details view:** keeps what quest 21 introduced—plain guidance on what each model suits, with history and servers tucked into Details.
- **Picking a level closes the picker:** once the level is chosen, the whole choice is complete and needs no extra tap to dismiss.
- **Phone levels as a bottom row of buttons:** keeps them within thumb reach and leaves more vertical room for the model list.
- **Tap only marks at a limit, in "Allow another model" and on the page Teach:** picking in those flows triggers an action, so a tap highlights the choice first instead of firing immediately.
- **`Alt+1` to `Alt+9` instead of `Ctrl` or `Cmd`:** browsers reserve `Ctrl`/`Cmd`+`1`–`9` for switching tabs.
- **The mark stands for the maker's name on the desktop:** so that model names fit; screen readers still hear the name, and the phone still shows it.
- **Details begins with the whole "good for" sentence:** the line in the row may be cut.
- **Always dark:** Ichor has no light mode (`AGENTS.md`, enforced by `deploy/tests/dark-only.ts`).
- **No `Show more` fold:** Ichor's model catalogue does not tag which models are older.

## 4. Taps, before and after

| Action | Before | After |
|---|---|---|
| Switch to a favourite with its fitting level | 3 | 2 |
| Switch to a favourite with another level | 3 | 3 |
| Change only the thinking level | 2 | 2 |
| Switch to a model of another maker | 3 + scrolling | 3, no scrolling |

`deploy/tests/model-picker.ts` counts the first case (switching to a favourite with its fitting level).

## 5. Where it lives

- Picker core: `src/web/models.tsx`, `src/web/model-rail.ts`, `src/web/model-levels.tsx`, `src/web/models.css`.
- Call sites: `src/web/model-places.tsx` and `src/web/model-settings.tsx`.
- Screenshots: run `bun deploy/tests/model-picker.ts --shots`; outputs are written to `$HOME/ichor/shots`.
- Fit: `bun deploy/tests/model-picker-fit.ts` checks whole names at 1440 px, the typed field above a low phone window and the whole sentence in Details. With `--shots` it writes `q85-1440-head.png`, `q85-1440-settings.png`, `q85-390-typed.png`, `q85-360-typed.png` and `q85-390-details.png`.

## 6. Not tried

- A real iPhone (Safari touch targets, on-screen keyboard, and safe-area insets have not been verified on physical iPhone hardware).
