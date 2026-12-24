# The thirteen parts, and the rules for new ones

Decided by the owner on 2026-12-23 and built the same day. This page says what each part is, and the rules that let them fit together. They hold for every new feature. What Orca and T3 Code have beyond this is in [feature-gaps.md](feature-gaps.md). Undo per turn comes next.

## The parts

| Part | What you get |
|---|---|
| 1. Navigation | A clean menu: Questions on top, then bots, projects and threads, and one Settings entry at the bottom. Servers, routines, memory reviews, secrets, models, tools and the rest are pages of Settings. Missions live in a tab of the right panel. Pages change without a flash |
| 2. Workspaces | Separate places, each with its own accounts, projects, bots, threads, secrets, tools and models. A switcher on top of the menu. Settings, Accounts lists every provider on every server with its sign-in |
| 3. Models | Settings, Models lists every model of every provider. Switch them on or off and mark favorites. All menus show favorites first and leave out what is off |
| 4. Tools and skills | MCP servers and skills are kept by the brain once and reach every thread on every worker, for each workspace, with exceptions for a bot or a project |
| 5. Browser | Agents open pages, click, type, read and take pictures. You see the browser in the right panel, and open an app that runs on a worker |
| 6. Events | A bot or routine starts on a GitHub event or any webhook. Missions wait for checks, reviews and webhooks. A check before a run starts no model when there is nothing to do. Quiet runs |
| 7. Rooms | A thread with several bots and you. `@bot` calls a bot into any thread |
| 8. Notifications | Push with Ichor closed, with a choice for each bot, and one feed of what finished, failed or needs you |
| 9. Threads | Edit an earlier message and go on from there, fork from any message with its memory, change and reorder waiting messages |
| 10. Search and cost | Search in every message with filters. Tokens and cost for each thread, bot, mission and model |
| 11. Files | Attach any file, large pastes become files. Previews of Markdown, HTML, images, PDF and CSV. Upload, download, rename, move and delete |
| 12. Promises | What prompts and pages promise and the code does not do yet: `routines/` and `missions/` in the repository of a bot, reading a whole thread, steering OpenCode, limits of the memory index, the work journal, disk protection, keys that become secrets |
| 13. Agent 37 | Machines on demand through its API: they start when turns wait, sleep when nothing runs, and are deleted when nobody needs them. With limits for a day and a month |

## Rules for all parts

**Workspaces.** `Project`, `Bot`, `Thread`, `Secret`, `Routine`, `Mission` and `Playbook` have `workspace`. Empty is the first workspace. `Req.workspace` is the one the browser looks at. A new kind of document gets the field too. New things take it from their bot, project or thread, and from `q.workspace` when they have none. Lists filter by it. Part 2 adds that to what exists; every other part does it for what it adds. `wire.Turn.account` and `wire.Place.Login.account` say whose sign-ins the agent uses.

**Settings.** A feature with settings has a page `/settings/<name>` and one line in `settings_tabs` in `brain/settings.blood`. The page calls `settings_tabs` first thing inside its `wrap`. Do not add entries to the menu. Part 1 owns `brain/shell.blood`, `web/ichor.css` and the look of Settings.

**Rights.** Register each address in `access_rules` in `brain/access.blood`, each live topic in `topic_right`, and each built-in model tool in `tool_right` in `brain/access_tools.blood`. For operations shared by the JSON API, CLI and outside MCP clients, give the right in `api_ops`; `api_rules` registers it. Without a rule, access is denied to everyone. List allowed actions explicitly, using `|` for alternatives and `*` for an id. Place specific rules first. Check the result as a viewer. Pages use `q.can("right")` to decide which controls to offer.

**Right panel.** `World.work_panel` draws the selected tab. Add a kind in `panel_tabs` and give it a function in `World.work_panel`. Links inside the panel start with `?panel=<tab>`. `web/panel.js` remembers renamed, reordered and closed tabs, the files that stay open and additional tabs of the same kind. Include any new parameters that belong to the panel in `PANEL_WORDS` in `web/ichor.js`.

**Tools of Ichor for models** join in `World.tools_for` and `World.use_tool`, tools that need the machine in `agent/tools.blood`.

**Commands.** Everything a person can do with a key or from the palette is one line in `commands()` in `brain/commands.blood`: a name that never changes, its group, the words, the usual keys with the condition under which they work, and what it does. The palette, the shortcuts, Settings, Shortcuts and the hints on buttons come from this line, and nothing else is needed.

- Most commands use a control that is already there: `act: "click:thread.settle"` presses the control with that `data-c`, also when it is in a closed menu. `show:composer.model` goes to a field and opens its list, `panel:files` shows or closes a tab of the panel, `go:/address` opens a page, `menu:name` opens a list inside the palette (one more line in `World.palette_list`), and `run:name:argument` calls `ichor.commands.name(argument, event)`, which a script of the feature adds. ` or ` between two tries the second when the first is not possible.
- A command that is not possible on the open page is not in the palette, and its key does what it does in the browser. So a line may wait for a control that does not exist yet. These still wait: `composer.stash`, `browser.new`, `browser.zoom-in`, `browser.zoom-out`, `browser.zoom-reset`, `browser.find`, `usage.cost`, `usage.tokens`, `usage.limits`, `usage.day`, `usage.week`, `usage.month`, `usage.quarter`, and the functions `themes`, `appearance` and `themeEditor`. Use these names for the controls, or change the line.
- `ichor.onMain(root => …)` runs a script for the main part now and for each page that comes. `ichor.announce(text)` lets a screen reader hear something, and `ichor.early.push(event => …)` gives an open part its keys before any command.
- The list of models opens as a popover with `data-picker="model"`, so that the condition `modelPickerOpen` knows it.
- Do not listen for shortcuts anywhere else. Keys that belong to one part, such as the arrows in a list, stay with that part.
- In a step: `b.press("Control+Shift+s")`. A script can ask `ichor.can('thread.settle')`, do `ichor.run('thread.settle')` and show a short message with `ichor.say(text)`.

**Where code goes.** New features live in new files: `brain/<feature>.blood`, `web/<feature>.css` (it joins the other styles by itself), `journey/steps_<feature>.blood`. Shared files such as `features.blood`, `hooks.blood`, `tools.blood`, `model.blood`, `wire.blood` and `package.blood` get only the few lines that join a feature. Give private helpers and constants names with the feature in them: a package is one namespace, so two helpers named `row` collide.

**Providers.** Ichor works with Claude Code, Codex, Antigravity and OpenCode, and with no others. `wire.Provider` has a name for each, and `Other { id }` for a provider from before in an old thread (`p.gone()` says so). So match it with a last arm. `p.name()` is its word in addresses and keys, `p.title()` its name for people. Settings, Providers (`brain/providers.blood`) shows each program on each server with its state, and installs, updates and removes it (`agent/installs.blood`, `brain/updates.blood`). What a server says about a program is in `wire.Offer`: `path`, `version`, `newest`, `busy` with the progress, `note` with the reason, and `broken`. `World.set_up_provider(host, p, "install")` starts an installation from anywhere. An agent finds programs with `cli(env, name)` and never by their bare name, because the folder of Ichor is the last one in `PATH`. Which model bots, coding and summaries use, and who takes over when a provider fails, is in `brain/model_uses.blood`.

**Chips.** Something that a person puts into a message besides words is a chip: a link `[label](ichor:kind/value)` in the text, so a message stays Markdown. The page adds one with `ichor.chip({kind, label, value})`; a value of any length is fine. A new kind needs a line in `chip_kinds`, what a model reads in `World.chip_says`, and what a click shows in `World.chip_card`, all in `brain/chips.blood`. An element of a page and notes on a page have their value as JSON, see `PageElement` and `PageNotes` there. What the lists after `@`, `/`, `$` and `#` offer is in `brain/suggest.blood`. Notices at the composer are `ichor.note({id, text, tone, actions})`, and small controls go into `#composer-extra`. The field is `<ichor-editor>`: find it with `#composer [name=text]`, never with `textarea`, because a person can choose either.

**Old data stays readable.** The live database is in use. New fields need a default. Never rename or remove a stored field.

**The journey.** Every control has `data-c` and a step that uses it and waits for its effect. A new feature adds a part: a file with one function, and one line in `all_parts` and `live` in `journey/steps.blood`. A part makes everything it needs. Never start the sign-in of a provider in a step with a copied sign-in: that ends the real one.

**Signs.** Each kind of thing has one icon and one color, in `kit/signs.blood`: threads blue, bots violet, rooms pink, projects teal, missions orange. They are the same in the menu, on the page, in tabs, in the palette and in empty lists. Amber only means that something needs a person. A page passes its kind to `bar`, and a new kind gets a line in `sign_of`. Style sheets are joined into one, so a class name must belong to one feature only.

**Colors.** Ichor has a black mode, a light mode and themes, so a style never has a color of its own. The names are at the top of `web/ichor.css`, each with its value on white and on black, and `var(--name)` is all that a feature writes:

- **Crimson is the color of the brand, and there is no blue accent.** `--accent` is for words, lines, rings and dots. A filled surface is `--accent-deep` with `--accent-ink` on it, and `--accent-hover` under the pointer. `--glow` is its light, for example `box-shadow: 0 0 7px var(--glow)`, and only something that lives has it: work that runs, the field that has the focus.
- **What went wrong is never crimson.** It is ember, `--bad`, and it always has words and the triangle: `kit.badge(.Bad, ...)`, `kit.dot(.Bad, ...)`, `.wrong`, `.toast.bad` and `.note.bad` have it by themselves, anything else takes `mask: var(--sign-wrong) center / contain no-repeat`. "Needs you" is `--ask`, gold, with a diamond as its dot. Delivered is `--good`.
- Surfaces from the page up: `--bg`, `--card`, `--raised` (pointer on a row), `--active` (chosen or pressed), `--chosen` (a card that is open beside). Behind a dialog: `--shade`.
- Lines: `--line`, `--line-strong` (around controls), `--line-hover`. Words: `--text`, `--soft`, `--muted`, `--faint`. Links in texts: `--link`.
- Controls: `--accent` with `--accent-ink` on it, `--on` and `--off` with `--knob` for switches, `--quiet` for a dot or bar that says nothing.
- States: `--good`, `--bad`, `--busy`, `--ask`. Kinds of things: `--blue`, `--violet`, `--pink`, `--teal`, `--orange`, `--green`, `--sky`, `--slate`, `--clay`.
- Code: `--code-bg`, `--code-text`, `--code-keyword` and its sisters, and `font: var(--code-size)/1.6 var(--mono)`. Terminals: `--screen-bg`, `--screen-text`, `--a0` to `--a15`.
- A tint is `color-mix(in srgb, var(--good) 12%, var(--bg))`, see-through it is `color-mix(in srgb, var(--good) 12%, transparent)`. Never mix with `#000`, `black` or `white`, and never write `rgb(...)`, `white` or a hex color. The same holds for colors in `style="..."` and in drawings that Blood writes.

**Choices of the look.** Every choice about how Ichor looks is one line in `look_choices` in `brain/look.blood`, and the page, the reset button, "Only for this browser" and the live change in all windows come from it. A style reads a mark of `<html>`, such as `html[data-wrap="off"]`, a script `document.documentElement.dataset.wrap` and the event `ichor-look`, the brain `w.look_on(q, "look.math")`. These wait for the feature that uses them: `look.math` (`data-math="on"`: draw formulas), `look.branch` (`data-branch="on"`: keep the branch below the composer after the first message). A piece of the details of a thread has `data-detail="<name>"` from `thread_details` in `brain/look_places.blood`, and then people can hide and move it. Sizes of the window are divided by `var(--zoom)`: `calc(60dvh / var(--zoom))`.

**Texts.** Write every text in English; there is no other language and there are no Labs. Times, dates and numbers are written in one form (`14:05`, `Mon 28 Dec 09:00`, `2026-12-23`, `1,234.5 tokens`), and `Region.html` in `brain/region.blood` puts them into the way of the region that a person chose, also in live updates. So a name or a text that a person or a model wrote gets `("translate", "no")` on its element, unless it is inside of `.md`, `pre` or `code`.

**Context menu.** Rare actions go into the menu that a right click, a long press or the menu key opens, not into more buttons. Give the element `kit.context("/menu/<kind>/<id>")`, add the kind to `World.menu_act` in `brain/menus.blood` and to `World.workspace_at`, and answer with `kit.choices(...)`. A line does its work with the usual `kit.Act`, `.Menu(address)` leads to another menu, and `stay` keeps a menu open for switches. `kit.button(..., .Menu(address))` opens the same menu from a button. An action that can be undone answers with `Reply.Offer`. In the journey: `b.right_click`, `b.long_press`, `b.click_with`, `b.drag_to`, `b.swipe` and `b.rest_on` in `journey/gestures.blood`.

**Threads in lists.** Where a thread stands is in `Thread.stand`, and `World.take_step` changes it. A list leaves out what `World.is_listed` refuses, and a search what `World.is_findable` refuses. The list on the left is another one for each browser: `World.pref(.Device(session), ...)` keeps what one browser wants.

**Speed.** A page answers in under 50 ms on the brain. Nothing slow runs while the world is locked.
