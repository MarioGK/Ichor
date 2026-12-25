# Ichor Forged Sigil & Icon System

This document is the craft specification for every UI icon, emblem, level mark, class crest, citadel, Judge state, trophy relic, map piece, and empty-place vignette in Ichor. It exists so multiple artists can draw the rest of the library as if one hand made every piece.

Code modules:
- `src/web/game/sigil/icons.ts` — pure SVG string generators for UI icons (`24×24`), quest states, steps, level marks, and class crests (`64×64`).
- `src/web/game/sigil/world.ts` — pure SVG string generators for the Citadel (`160×112`), Judge (`64×64`), composable Relics (`64×64`), Map Pieces (`64×64`), and Empty Place scenes (`160×96`). Lazy-load this module only when the map, Judge, trophy hall, or empty state is shown.

---

## 1. The Ten Rules (Non-Negotiable)

1. **Grid & snapping.** UI icons live on `viewBox="0 0 24 24"` (2 u safe margin, active box `2..22`). Emblems, crests, level marks, Judge, relics, and map pieces live on `viewBox="0 0 64 64"` (4–6 u margin, active box `4..60`). Citadel uses `0 0 160 112`; Empty Places use `0 0 160 96`. Every coordinate lands on an integer or `.5` unit.
2. **Filled faceted geometry — never thin uniform strokes.** Do not draw with constant-width `stroke` noodles or rounded line caps. Build every bar, blade, ring, and bevel from closed faceted `<path>` polygons with 45° or 30° chiseled cut ends and forged taper.
3. **Hard upper-left light.** Split major volumes along a clean ridge: upper-left faces take `s1` (lit forged silver), neutral planes take `s2`, and lower-right shadow bevels take `s3`. On architectural multi-tower structures (Citadel), facet *each tower* independently so adjacent towers never merge into a flat wall.
4. **Strict 7-color palette — gold is forbidden.** Every asset draws exclusively from true black (`#08090c`), forged silver (`#e9edf5`, `#9aa3b2`, `#565d6b`), and arterial crimson (`#f0203a`, `#b3122a`, `#5c0a16`). Gold (`#f2b632`) means *"the owner must act"* and belongs only to UI chrome — never inside an SVG asset. No pink highlights, no soft gradients, no `<filter>` blurs, no `<text>`.
5. **One arterial accent facet.** On UI icons, place at most one sharp arterial facet (`r1`) where something is on, alive, or active. Passing `active: false` demotes `r1` to `s1` so quiet chrome and active controls come from the exact same drawing.
6. **True negative-space cutouts.** Never rely on painting `#08090c` shapes on top of silhouettes to fake holes. Cut windows, rings, and inner splits using `fill-rule="evenodd"` or real geometric air gaps (`>= 2.0 u` on `24×24`, `>= 3.0 u` on `64×64`) so black-on-white `mono` silhouettes stay crisp.
7. **Shape and byte budgets.** UI icons: `<= 5` paths, `< 600 B`. Emblems, crests, level marks, relics, map pieces, Judge: `<= 9` paths (target `4–8`), `< 1.2 KB`. Citadel & empty scenes: `<= 15` paths, `< 1.3 KB`.
8. **Zero micro-dirt.** No floating 1–2 px droplets, hairline cracks, or tiny decorative dots that turn into grey smudge at 16–20 px.
9. **Optical weight and centering.** Balance ink mass around `(12, 12)` on `24×24` (~30–40% solid ink) and `(32, 32)` on `64×64` (~45–55% solid ink). Shift triangles and chevrons slightly toward their heavy edge so rows of neighbors read with equal weight.
10. **Visual verification gate.** Render every new piece via headless Chromium at `16 px` (UI) or `20 px` (emblems) in solid black-on-white silhouette, plus `20/32/64/160 px` on `#08090c` dark and `#f5f6f8` light. A piece passes only when recognized without its name at 20 px, equal in weight to its neighbors, and with nothing left to remove.

---

## 2. Theme & Tone Mapping

Every path carries a semantic class (`s1`, `s2`, `s3`, `r1`, `r2`, `r3`, `k`). One SVG definition serves all four surface modes:

| Class | Role | `dark` (`#08090c`) | `light` (`#f5f6f8`) | `mono` (silhouette) | `dim` (unlit) |
|---|---|---|---|---|---|
| `s1` | Lit upper-left silver | `#e9edf5` | `#9aa3b2` | `currentColor` | `#9aa3b2` |
| `s2` | Mid steel plane | `#9aa3b2` | `#565d6b` | `currentColor` | `#565d6b` |
| `s3` | Shadow bevel | `#565d6b` | `#08090c` | `currentColor` | `#2d323d` |
| `r1` | Lit arterial facet | `#f0203a` | `#f0203a` | `currentColor` | `#565d6b` |
| `r2` | Deep arterial facet | `#b3122a` | `#b3122a` | `currentColor` | `#3b414e` |
| `r3` | Arterial fissure/shadow | `#5c0a16` | `#5c0a16` | `currentColor` | `#20242c` |
| `k` | Obsidian void (rare) | `#08090c` | `#f5f6f8` | omitted | `#08090c` |

---

## 3. Composable Growth Systems (How to Draw the Rest)

### A. Level Marks 1–50 (`64×64`)
Levels 1–5 are implemented in `icons.ts` as the Tier I reference. Levels 6–50 follow a deterministic **5-tier × 10-rank heraldic grammar** with zero text:
- **Sub-rank 1–5 within every tier:** `1` = 1 chevron + pip, `2` = 2 chevrons + pip, `3` = 3 chevrons + pip, `4` = 2 chevrons + horned keystone cap + central diamond, `5` = half-tier milestone shield-cradle + crowned diamond.
- **Sub-rank 6–10 within every tier:** mirrors 1–5 with an **arterial bottom chevron / dual-facet crimson core** and top needle finial; `10, 20, 30, 40, 50` add a full tier crown.
- **Tier Frames:**
  - **Tier I (1–10):** Bare chevron stack (implemented for 1–5).
  - **Tier II (11–20):** Chamfered hexagonal iron border framing the chevrons (`x=8..56`).
  - **Tier III (21–30):** Twin swept side blade-wings flanking the iron frame.
  - **Tier IV (31–40):** Horned sovereign crest crowning the winged frame.
  - **Tier V (41–50):** Full split-wing imperial crest echoing `src/web/brand/icon.svg`; Level 50 lights the twin wings with arterial inner bevels.

### B. Citadel 8-Stage Growth Arc (`160×112`)
Stages `1`, `4`, and `8` (whole & cracked) are implemented in `world.ts`. All 8 stages grow from the same bedrock anchor (`y=90..106`) and central arterial portal (`x=70..90, y=60..90`):
1. **Stage 1 (drawn) — Outpost Keep:** Single keep, short needle spire, low curtain skirts.
2. **Stage 2 — Watch Keep:** Left flank gains a low square watchtower; keep rises 6 u taller.
3. **Stage 3 — Twin Wall Keep:** Symmetrical low flanking towers; central spire gains arterial beacon diamond.
4. **Stage 4 (drawn) — Rising Bastion:** Tall twin inner bastions + emerging horned forged-silver wings around the spire.
5. **Stage 5 — Buttressed Bastion:** Angled flying buttresses join inner bastions to outer foundation piers.
6. **Stage 6 — Outer Spire Keep:** Left and right outer spires rise to `y=48`; inner bastions gain lit lancets.
7. **Stage 7 — High Cathedral:** Central spire sharpens to `y=6`; wings broaden to full cathedral span.
8. **Stage 8 (drawn) — Sovereign Citadel:** Full five-spire monumental skyline with sweeping brand-DNA blade wings and four lit arterial lancet pairs.

**Cracked rule (any stage):** Leave the left silhouette intact so the landmark stays recognizable; shear the right bastion/wing along a single 35°–40° jagged diagonal fault line filled with a burning `r1` arterial chasm, displace the upper-right cap outward, and snap the right horn short. Never use gold inside the citadel SVG.

### C. Trophy Hall Relics (`64×64`)
Relics are composed from three strictly bounded vertical socket zones so every `base × core × crown` combination joins cleanly:
- **Base (`y=44..58`, top join `x=24..40, y=44`):** `plinth`, `claw`, `anvil`, `pillar`.
- **Core (`y=18..46`, optical center `32,32`):** `prism`, `chalice`, `orb`, `blade`.
- **Crown (`y=4..26`, clears core shoulders at `y=20`):** `horns`, `halo`, `spire`, `laurel`.
Render order in `relic()`: `base` → `crown` → `core` (so the core's arterial facets sit proud over both join seams).

---

## 4. Full UI Icon Inventory (~120 Icons)

Audited from every button, tab, link, composer tool, setting, server control, quest action, search filter, and game HUD control across `src/web/*.tsx` and `design/game/`. The **24 icons marked `drawn`** are live in `src/web/game/sigil/icons.ts`; the remaining **96 (`planned`)** are ready for artists to draw using the rules above.

### Navigation & Layout (14)

| # | Name | Status | Meaning | Never use it for |
|---|---|---|---|---|
| 1 | `back` | drawn | Return one level up (board→God, quest→board, settings→menu) | Undo a text/routine edit (`undo`) or collapse a drawer (`down`) |
| 2 | `forward` | planned | Step forward in history or carousel | Send a message (`send`) or go live (`launch`) |
| 3 | `down` | drawn | Expand/collapse a folded section, jump to newest messages | Download a file (`download`) or move an item down a list |
| 4 | `up` | planned | Collapse an open section or jump to top of chat | Upload a file (`upload`) or promote a priority (`priority-high`) |
| 5 | `close` | drawn | Dismiss a modal, notice, error banner, search bar, or chip | Delete permanent data (`trash`) or stop a running agent (`stop`) |
| 6 | `list` | drawn | Switch to Gods/Rooms menu list or compact list layout | Checklist/tasks (`checklist`) or sort order (`sort`) |
| 7 | `map` | drawn | Open the Blood Atlas map view | Pin a message (`pin`) or external link (`out`) |
| 8 | `home` | planned | Return to root landing / primary workspace citadel | Workspace settings (`tune`) or archive restore (`restore`) |
| 9 | `out` | drawn | Open external link or T3 Code thread in another window | Share/invite (`share`) or export file (`export`) |
| 10 | `menu-more` | planned | Overflow menu (`…`) for secondary row actions | Settings (`settings`) or loading indicator |
| 11 | `sidebar` | planned | Toggle desktop rail / quest board aside panel | Split diff view (`diff`) or full screen (`expand`) |
| 12 | `expand` | planned | Enlarge screenshot/preview to lightbox or full height | Open external URL (`out`) or add item (`plus`) |
| 13 | `collapse` | planned | Shrink expanded details or exit fullscreen lightbox | Close/dismiss modal (`close`) or archive (`archive`) |
| 14 | `anchor` | planned | Jump to a specific message/round anchor link | Copy link (`link`) or pin (`pin`) |

### Core Game & Workspace Destinations (14)

| # | Name | Status | Meaning | Never use it for |
|---|---|---|---|---|
| 15 | `quests` | drawn | Open the Quests board / quest list | Single task step (`checklist`) or flag/report abuse (`alert`) |
| 16 | `chat` | drawn | Open conversation with the God or a Room | Open notes (`note`) or direct notification (`bell`) |
| 17 | `heroes` | drawn | Open the Leaders / Heroes roster & skill tree | Single user account (`person`) or room invite (`user-add`) |
| 18 | `trophy` | drawn | Open the Trophy Hall of delivered relics | Level/XP mark (`rank`) or star/favorite (`star`) |
| 19 | `inbox` | drawn | Needs-you queue / pending asks across spaces | Archive box (`archive`) or file download (`download`) |
| 20 | `server` | drawn | Open Servers & rented machines view | Workspace repository (`repo`) or database store (`store`) |
| 21 | `settings` | drawn | Open global app Settings & tool configuration | Workspace-specific tuning (`tune`) or automated rules (`gear`) |
| 22 | `gear` | drawn | Automated engines, care routines, or system mechanics | Global user preferences (`settings`) or audio sliders (`tune`) |
| 23 | `tune` | drawn | Workspace/Room settings, calibration sliders, model rules | Global settings (`settings`) or search filters (`filter`) |
| 24 | `citadel` | planned | Focus/center the map on the Citadel landmark | Home screen (`home`) or Mason class crest |
| 25 | `judge` | planned | Open Judge fight log / review rounds | Quest state emblem (`questState("judging")`) or legal terms |
| 26 | `history` | planned | Open quest time/round history & changelog | Undo last action (`undo`) or clock ETA (`clock`) |
| 27 | `room` | planned | Multi-person shared Room destination | Private God chat (`chat`) or Heroes roster (`heroes`) |
| 28 | `workspace` | planned | Workspace / project repository container | Folder on disk (`folder`) or server host (`server`) |

### Messaging, Composer & Media (16)

| # | Name | Status | Meaning | Never use it for |
|---|---|---|---|---|
| 29 | `send` | drawn | Submit a wish, chat message, or quest change | Share externally (`share`) or launch deploy (`launch`) |
| 30 | `clip` | drawn | Attach files to a message or wish | Copy permalink (`link`) or pin item (`pin`) |
| 31 | `mic` | drawn | Record a voice message from the microphone | Play voice/audio output (`voice`) or mute speaker (`sound-off`) |
| 32 | `voice` | drawn | Voice waveform, audio playback, or live speech indicator | Start mic recording (`mic`) or sound effects toggle (`sound-on`) |
| 33 | `picture` | drawn | Attach, upload, replace, or open an image/screenshot | Generic document (`file`) or workspace avatar (`workspace`) |
| 34 | `file` | drawn | Generic attached document, log, or artifact file | Image/screenshot (`picture`) or copy text (`copy`) |
| 35 | `mention` | planned | Insert `@` mention for a Leader, room member, or quest | Email address or external link (`out`) |
| 36 | `reply` | planned | Reply inline to a specific message or Judge problem | Return to previous page (`back`) or undo (`undo`) |
| 37 | `quote` | planned | Quote earlier text or problem proof in composer | Chat tab (`chat`) or note (`note`) |
| 38 | `camera` | planned | Capture a fresh screenshot or photo | Pick existing image (`picture`) or video call |
| 39 | `play` | planned | Play back recorded voice clip or preview animation | Resume a paused quest (`resume`) |
| 40 | `pause-media` | planned | Pause audio/voice playback | Pause a running quest or server (`pause`) |
| 41 | `waveform-stop` | planned | Discard an in-progress voice recording | Stop a quest (`stop`) or delete saved item (`trash`) |
| 42 | `markdown` | planned | Toggle formatted preview vs plain text | Edit prose (`edit`) or code diff (`diff`) |
| 43 | `upload` | planned | Upload a custom workspace logo or file | Push git branch (`push`) or move up (`up`) |
| 44 | `download` | planned | Save an attachment, proof, or export locally | Receive in inbox (`inbox`) or expand section (`down`) |

### Quest & Execution Lifecycle Actions (18)

| # | Name | Status | Meaning | Never use it for |
|---|---|---|---|---|
| 45 | `plus` | drawn | Create/add a workspace, room, server, note, routine, or invite | Positive numeric increment or healer crest |
| 46 | `stop` | drawn | Hard-stop a running quest, recording, or all rented servers | Pause temporarily (`pause`) or dismiss dialog (`close`) |
| 47 | `pause` | planned | Pause a quest or pause a server temporarily | Permanent stop (`stop`) or audio pause (`pause-media`) |
| 48 | `resume` | planned | Resume a paused quest (`Go on`) or re-enable server (`Use again`) | Retry after failure (`retry`) or start audio (`play`) |
| 49 | `retry` | planned | Try a stuck or failed quest/check again (`Try again`) | Reload browser (`refresh`) or undo (`undo`) |
| 50 | `start-anyway` | planned | Override wait/queue order (`Start anyway`) | Normal resume (`resume`) or launch live (`launch`) |
| 51 | `approve` | planned | Accept a suggestion (`Do it`), answer, or confirm choice | Verified test pass (`check-circle`) |
| 52 | `decline` | planned | Decline a suggestion (`No`) without deleting history | Close modal (`close`) or permanent delete (`trash`) |
| 53 | `make-quest` | planned | Promote a follow-up item (`Make a quest of it`) | Generic add (`plus`) or open board (`quests`) |
| 54 | `add-scope` | planned | Append extra scope to an active quest (`Add something`) | Create brand-new workspace (`plus`) |
| 55 | `change-scope` | planned | Modify direction on an active quest (`Change something`) | Inline rename (`edit`) |
| 56 | `tidy` | planned | Trigger workspace `Tidy up now` care pass | Delete data (`trash`) or improve architecture (`improve`) |
| 57 | `improve` | planned | Trigger workspace `Improve now` care pass | Tidy formatting (`tidy`) or level up (`rank`) |
| 58 | `launch` | planned | Push/deploy a passed quest live | Send chat message (`send`) or upload logo (`upload`) |
| 59 | `repair` | planned | Fix a cracked citadel or Judge-found problem | App settings (`settings`) or build step |
| 60 | `skip` | planned | Skip an optional check or non-blocking step | Stop quest (`stop`) or forward navigation (`forward`) |
| 61 | `schedule` | planned | Add or edit a recurring routine / habit (`habits.tsx`) | ETA countdown (`clock`) or quest history (`history`) |
| 62 | `queue` | planned | Show queued messages or waiting promises (`outbox`/`promises`) | Main menu list (`list`) or inbox asks (`inbox`) |

### Editing, Clipboard & Data Hygiene (14)

| # | Name | Status | Meaning | Never use it for |
|---|---|---|---|---|
| 63 | `edit` | planned | Edit a queued message, Leader name/field, or routine | Change quest scope (`change-scope`) |
| 64 | `trash` | planned | Permanently delete a queued message, routine, or server | Archive reversibly (`archive`) or dismiss banner (`close`) |
| 65 | `archive` | planned | Archive a workspace, room, or Leader (recoverable) | Permanent delete (`trash`) or inbox (`inbox`) |
| 66 | `restore` | planned | Bring back an archived workspace, room, or Leader | Undo typing (`undo`) or retry failed quest (`retry`) |
| 67 | `undo` | planned | Undo typing limits or revert a completed routine | Navigate back (`back`) or restore archived workspace (`restore`) |
| 68 | `save` | planned | Commit edited server limits or routine changes | Download file (`download`) or approve suggestion (`approve`) |
| 69 | `copy` | planned | Copy invitation link, command, or commit hash | Duplicate a workspace or open file (`file`) |
| 70 | `copied` | planned | Ephemeral confirmation after clipboard copy | Permanent quest delivery (`live`) |
| 71 | `forget` | planned | Remove a remembered fact/note (`Known` list in `ui.tsx`) | Archive (`archive`) or clear search input (`close`) |
| 72 | `note` | planned | Add or read an open note for a God (`settings.tsx`/`board.tsx`) | Chat message (`chat`) or document attachment (`file`) |
| 73 | `pin` | planned | Pin a workspace, quest, or note to top | Map location (`map`) or attach file (`clip`) |
| 74 | `tag` | planned | Area/category filter pill (e.g. Reading & Print) | Mention (`mention`) or search (`search`) |
| 75 | `link` | planned | Invitation link or deep link inside Ichor | External window (`out`) or file attachment (`clip`) |
| 76 | `export` | planned | Export highlights, proof bundle, or logs | External link (`out`) or upload (`upload`) |

### Search, Filter & Organization (10)

| # | Name | Status | Meaning | Never use it for |
|---|---|---|---|---|
| 77 | `search` | drawn | Open search overlay or query across workspaces | Zoom into screenshot (`zoom-in`) or inspect diff (`diff`) |
| 78 | `filter` | planned | Narrow quests, trophies, or history by state/area | Workspace tuning (`tune`) or sort order (`sort`) |
| 79 | `sort` | planned | Reorder lists (newest, slowest, most rounds) | Filter subset (`filter`) or drag handle (`drag`) |
| 80 | `scope-one` | planned | Restrict search to current workspace (`search.tsx`) | Single user (`person`) |
| 81 | `scope-all` | planned | Expand search to all workspaces (`search.tsx`) | Global atlas map (`map`) |
| 82 | `group` | planned | Toggle grouped view (active / waiting / done) | Menu list (`list`) |
| 83 | `drag` | planned | Reorderable grab handle | Menu list (`list`) or tune sliders (`tune`) |
| 84 | `calendar` | planned | Day-of-week selector in routines (`habits.tsx`) | History log (`history`) or live ETA (`clock`) |
| 85 | `clock` | planned | Elapsed running time or ETA range | Quest history (`history`) or recurring schedule (`schedule`) |
| 86 | `zoom-in` | planned | Zoom into map or screenshot lightbox | Global search (`search`) |

### People, Access, Rooms & Notifications (12)

| # | Name | Status | Meaning | Never use it for |
|---|---|---|---|---|
| 87 | `person` | planned | Individual signed-in user or guest identity | Leaders roster (`heroes`) |
| 88 | `user-add` | planned | Generate room invitation link / invite guest | Add workspace (`plus`) |
| 89 | `user-remove` | planned | Remove a member from a room (`room.kick`) | Leave room yourself (`sign-out`) or archive (`archive`) |
| 90 | `sign-in` | planned | Sign in with TerraScale (`app.tsx`) | External link (`out`) |
| 91 | `sign-out` | planned | Sign out or leave a shared room (`room.leave`) | External link (`out`) or close modal (`close`) |
| 92 | `lock` | planned | Signed-out / locked state or read-only guest boundary | Stuck quest (`questState("stuck")`) or private key |
| 93 | `shield` | planned | Security / permission boundary or test proof gate | Warden class crest (`classCrest("warden")`) |
| 94 | `bell` | planned | Push notifications & test notification (`notify.tsx`) | Sound effects toggle (`sound-on`) |
| 95 | `bell-off` | planned | Muted notifications | Muted game audio (`sound-off`) |
| 96 | `sound-on` | planned | Game audio / forged sound effects enabled (`effects.tsx`) | Voice message (`voice`) or push notifications (`bell`) |
| 97 | `sound-off` | planned | Game audio silent (`Off means silent`) | Mute microphone (`mic-off`) |
| 98 | `mic-off` | planned | Microphone blocked or muted | Mute speakers (`sound-off`) |

### Developer Stats, Infrastructure & System Health (22)

| # | Name | Status | Meaning | Never use it for |
|---|---|---|---|---|
| 99 | `model` | planned | AI model selector & allowed-model chips (`now.tsx`/`settings.tsx`) | Generic settings (`gear`) or hero avatar (`heroes`) |
| 100 | `cpu` | planned | Compute / active worker agent count | Server list (`server`) |
| 101 | `rent-cloud` | planned | Rented cloud machines & auto-rent toggle (`servers.tsx`) | Local server (`server`) or upload (`upload`) |
| 102 | `sleep` | planned | Stop and sleep all rented machines (`rent.stop`) | Dark theme (`theme-dark`) or pause (`pause`) |
| 103 | `cost` | planned | Spend limit / cost readout (`money()` in `ui.tsx`) | Trophy reward (`trophy`) |
| 104 | `branch` | planned | Git branch / worktree indicator (folded technical details) | Map veins (`map`) |
| 105 | `commit` | planned | Individual git commit proof link | Quest step (`stepEmblem`) |
| 106 | `diff` | planned | Code changes count (`changes` stat in `glance.ts`) | Sidebar toggle (`sidebar`) |
| 107 | `tests` | planned | Automated test suite pass/fail readout | Single check step (`stepEmblem("check")`) |
| 108 | `round` | planned | Judge round counter (`Round 2`) | Retry action (`retry`) or refresh (`refresh`) |
| 109 | `repo` | planned | Git repository URL when adding a workspace | Generic file (`file`) or server (`server`) |
| 110 | `store` | planned | Local/remote data store connection status (`live.store`) | Server rack (`server`) |
| 111 | `offline` | planned | No connection / queued outbox indicator | Locked auth (`lock`) or stopped quest (`stop`) |
| 112 | `refresh` | planned | Reload page when a new Ichor version is ready (`live.update`) | Retry a quest (`retry`) or undo (`undo`) |
| 113 | `theme-dark` | planned | Switch surface to true-black obsidian mode | Sleep servers (`sleep`) |
| 114 | `theme-light` | planned | Switch surface to forged-steel light paper mode | Live quest beacon (`questState("live")`) |
| 115 | `effects` | planned | Effects strength selector (`None / Calm / Strong / Wild`) | Improve workspace (`improve`) or live star (`live`) |
| 116 | `haptics` | planned | Mobile touch vibration feedback toggle | Sound effects (`sound-on`) or voice (`voice`) |
| 117 | `alert` | planned | Error banner or limit-reached warning (non-gold technical fault) | Needs-you gold prompt (`inbox`) |
| 118 | `info` | planned | Developer stat tooltip / explanation trigger | Alert (`alert`) or open note (`note`) |
| 119 | `keyboard` | planned | Keyboard shortcut hints (desktop only) | Chat composer (`chat`) |
| 120 | `rank` | planned | Leader XP / level summary stat indicator | Trophy hall (`trophy`) or specific `levelMark(n)` |

---

## 5. QA & Jury Workflow for Contributors

1. Add path geometry to `src/web/game/sigil/icons.ts` (UI/emblems) or `src/web/game/sigil/world.ts` (world/scenes).
2. Confirm shape count (`<= 5` UI, `<= 8` emblems) and byte size (`< 1.2 KB`).
3. Render through headless Chromium (`~/.cache/ms-playwright/chromium_headless_shell-*/chrome-headless-shell`) at `16 px` / `20 px` mono silhouette (black on `#ffffff`), `20 px` / `32 px` / `64 px` / `160 px` on `#08090c` and `#f5f6f8`.
4. Place new pieces unlabeled alongside 6 existing marks and test recognition at `20 px` without labels. Throw away and redraw any mark that blurs, loses interior cutouts in `mono`, feels lighter/heavier than neighbors, or relies on color to be told apart.
5. Run `bun run check` before committing.
