# Ichor Forged Asset System & Unified Catalogue

Complete craft rules and single catalogue for every UI icon, emblem, Angel of Judgement encounter art, Level mark (1–50), Trophy Hall Relic part, and Empty Place scene in Ichor.

## Module Map

| Module | Contents | Load boundary |
|---|---|---|
| `src/web/game/sigil/icons.ts` | Palette + `renderSvg`, **Core UI icons**, **6 quest states**, **5 steps**, **6 class crests**, **32 px `angelSign` / `judgeSign`** | Initial shell (lightweight) |
| `src/web/game/sigil/icons-more.ts` | **Extended UI icons** (standalone and commands) | Shared by `Icon` in the shell and secondary pages |
| [icon-parts.ts](../../src/web/game/sigil/icon-parts.ts) | **Subjects and action marks** for the command icons | Only the named combinations are assembled at startup |
| `src/web/game/sigil/levels.ts` | **10 Level Tier Marks** covering `1–50` (one every 5 levels, number stands beside) | Lazy: Heroes & Leader profiles |
| `src/web/game/sigil/relics.ts` | **10 Large Treasure Cores** (75% of canvas) × **3 quiet bases** × **4 crowns** (`none` + 3 special) × **3 rank metals** (`silver`/`steel`/`glass`) | Lazy: Trophy Hall |
| `src/web/game/sigil/world.ts` | **Angel of Judgement (`angel256`/`judge256` & `angel`/`judge`)**, **8 Empty Place scenes** | Lazy: Angel encounter page, empty views |

---

## 1. Craft Rules

0. **Icons have one colour.** The owner: "I want the icons to be only white not multi color". Every UI icon, step, quest-state sign and class crest is solid white (near black on a light page), drawn by `renderIcon`: all parts solid, `k` is a hole. An icon must be clear from its outline alone. Silver and red stay for quest pictures, beings, the Angel, and relics.
1. **Grids & snapping:** `36×36` (UI icons, compact Angel signs, emblems and crests), `64×64` (levels and relics), `128×128` (Boss Judge), `160×96` (empty scenes). Snap every coordinate to integer or `.5` units.
2. **Closed faceted polygons:** Give illustrated scenes stepped silhouettes. UI icons use horizontal and vertical pixel runs only.
3. **Form-following light:** For illustrated scenes use upper-left hard light (`s1` `#e9edf5`, `s2` `#9aa3b2`, `s3` `#565d6b`). Half-light/half-dark splits belong on architectural towers and relics. UI icons, emblems and crests stay a single solid colour.
4. **Strict 7-color palette, zero gold:** `#08090c`, `#e9edf5`, `#9aa3b2`, `#565d6b`, `#f0203a`, `#b3122a`, `#5c0a16`. Gold (`#f2b632`) means *"the owner must act"* and never enters an SVG. Zero pink, zero blur, zero soft gradients, zero `<text>`.
5. **One solid colour, no red or grey parts in icons:** Every UI icon, quest-state sign, step emblem, and class crest is drawn in one solid colour (white on dark, near-black on light, or `currentColor` via CSS) with zero red and zero grey parts; `k` cuts a real hole. Selective, varied arterial red stays only in multi-colour artwork (quest pictures, beings, the Angel, and relics).
6. **One meaning, one sign:** `stepEmblem("judge") === questState("judging")` (scales with open pans); `stepEmblem("live") === questState("live")` (4-point beacon star); Settings uses `gear` (no separate wrench).
7. **True cutouts:** Cut holes with `fill-rule="evenodd"` or real gaps (`>=3 u` on 36-grid, `>=3 u` on 64-grid) so `mono` black-on-white silhouettes stay open.
8. **Size & shape discipline:** UI icons `<=5` paths / `<600 B`; 64-grid assets `<=9` paths / `<1.2 KB`; Angel `<=16` paths / `<1.4 KB`.
9. **Zero micro-dirt:** No 1–2 px floating droplets or hairlines that smudge at 16–20 px.
10. **Chromium QA gate:** Render at 16/20 px mono silhouette plus 20/32/64/128 px dark & light. Keep only pieces recognized without labels and equal in weight to neighbors.
11. **No touching seams:** Shapes that belong together overlap or are one path, because edges that only touch show a hairline.

---

## 2. UI Icons Catalogue

The shared [core](../../src/web/game/sigil/icons.ts) and [extended](../../src/web/game/sigil/icons-more.ts) tables include adaptations of [Carson Hung’s gamifiedUI icons](https://github.com/carsonhung/gamifiedUI/tree/44fe00b55c62177e4d19c0f306b19731f26da0c8/packages/gamifiedui-icons/svg) under [Apache 2.0](../../vendor/gamifiedui-icons/LICENSE). Keep the [notice](../../vendor/gamifiedui-icons/NOTICE) with the artwork. Use the static silhouettes. Widen thin details and turn shading into solid ink or clear gaps. The helmet represents Heroes, the flag represents Quests and the speech bubble represents God chat. Ichor supplies its own inbox tray, Send arrow and quest symbols.

Draw each icon on a **36×36 pixel grid**. Store the bitmap as nine rows of eighteen Unicode braille cells. Each cell holds two columns of four independent dots. The [pixel renderer](../../src/web/game/sigil/pixel-icon.ts) traces the outline and cutouts into a single SVG path, so the viewer needs no special font. Keep main strokes about six pixels wide. Inspect 14 px first, then check 36 px or larger for fine detail. The navigation and quest badges share the same checkmark, chevrons and scales.

Use [Icon](../../src/web/icons.tsx) with a stable name and a visible action label. Give icon-only buttons an accessible name. The same command keeps its sign across screens. Render a comparison sheet with `bun deploy/icons.ts`. Run [the icon checks](../../deploy/tests/icons.ts) with `bun deploy/tests/icons.ts`.

### Core First-Page Icons (`icons.ts`)

| Name | Meaning | When to use | Never use it for |
|---|---|---|---|
| `back` | Return one screen up | Board→God, Quest→Board, Settings→Menu | Undo edit (`undo`), collapse drawer (`down`) |
| `plus` | Create or add | Add workspace, server, note, routine, person | Positive diff (`diff`), healer crest |
| `close` | Dismiss or remove chip | Close modal/notice/search/lightbox, remove chip | Delete permanent record (`trash`), halt agent (`stop`) |
| `down` | Expand or jump down | Fold toggle, collapsed Quota drawer, jump to newest messages | Download file (`download`), sort descending (`sort`) |
| `list` | Menu / list view | Switch to the menu of Gods or list layout | Ordered tasks (`queue`), sort (`sort`) |
| `stop` | Hard halt | Stop quest, stop recording, stop all rented servers, stopped task mark | Pause temporarily (`pause`), dismiss (`close`) |
| `clip` | Attach files | Attach files in composer | Copy link (`link`), pin item (`pin`) |
| `out` | Open externally | External URL or T3 Code thread link | Export bundle (`export`), upload (`upload`) |
| `tune` | Workspace calibration | Workspace setup sliders & model tuning | Global app settings (`gear`), search filter (`filter`) |
| `file` | Generic document | Attached file, log, or non-image artifact | Screenshot/image (`picture`), note (`note`) |
| `send` | Submit wish or message | Primary send button in composer/wish bar | Deploy live (`launch`), external link (`out`) |
| `mic` | Record audio | Start voice recording from microphone | Audio playback wave (`voice`), mute speakers (`sound-off`) |
| `voice` | Live speech / audio wave | Voice playback bar or active spoken mode | Start recording (`mic`), game SFX (`sound-on`) |
| `server` | Compute machines | Servers page & host status | Database store (`store`), repository (`repo`) |
| `gear` | Global Settings | Canonical Settings entry & automated rules | Workspace-only sliders (`tune`), bug repair (`repair`) |
| `quests` | Quests board / posted quest | Navigate to quest list / board, and `posted` quest state (distinct from `asking` diamond at 14 px) | Single step (`next`), campaign banner |
| `chat` | The chat of a God | Open primary conversation view | Open notes (`note`), notifications (`bell`) |
| `inbox` | Needs-you queue | Pending asks waiting across workspaces | Archive (`archive`), file download (`download`) |
| `heroes` | Leaders roster | Open Heroes & skill tree tab | Single user (`person`), letting a person in (`user-add`) |
| `trophy` | Trophy Hall | Open delivered relics hall | Leader rank (`rank`), live star (`live`) |
| `search` | Search overlay | Open or run search across workspaces | Filter pills (`filter`), info tooltip (`info`) |
| `picture` | Image or screenshot | Pick/upload/view screenshot or custom logo | Generic file (`file`), workspace hex (`workspace`) |
| `check` | Done / verified | Completed line, done step/task/node mark, passed check or Angel round, proven row, confirm (`kit.tsx`) | Live quest beacon (`questState("live")`) |
| `bolt` | Fast / powered / active | Energy, live pulse, quick action (`kit.tsx`) | Offline fault (`offline`), stuck quest |
| `clock` | Time & ETA | Running duration or ETA badge (`kit.tsx`) | Full changelog (`history`), recurring habit (`schedule`) |
| `repair` | Forged wrench / fix | Repairing an Angel problem or bug (`kit.tsx`), and `repair` task role | Global settings (`gear`), build hammer (`step:build`) |
| `next` | Queued next step / start | Upcoming line in "Left" list (`kit.tsx`), and task graph start (`way.tsx`) | Send wish (`send`), external link (`out`) |
| `now` | Happening right now | Active running line (`kit.tsx`), active step (`now.tsx`), running task (`tasks.tsx`), running proof (`proof.tsx`) | Skip/override (`start-anyway`) |
| `you` | Owner action required | Needs-you banner, card header (`kit.tsx`), and `asking` quest state (gold applied via CSS) | Technical error (`alert`) |
| `keys` | Keyboard shortcuts | Desktop shortcut legend trigger (`kit.tsx`) | Chat composer (`chat`) |
| `info` | Developer tooltip | Explain a stat or metric (`kit.tsx`) | Error alert (`alert`), note (`note`) |
| `empty` | Unlit placeholder glyph | Small inline empty indicator (`kit.tsx`), later step (`now.tsx`), waiting task (`tasks.tsx`) | Full empty vignette (`emptyScene`) |
| `first` | Move to the front | Prioritize a waiting quest | Start immediately (`start-anyway`) |

### Command Icons (`icon-parts.ts`)

For example, `<Icon name="open-quest" size={16} />` pairs a quest pennant with the same arrow as `open-chat`. To register a command, add a named `commandIcon(subject, mark)` pair in [COMMAND_ICONS](../../src/web/game/sigil/icon-parts.ts). Reserve the lower-right 18×18 pixels for the action mark. All combinations are checked for overlap and duplicate silhouettes at 14 px. Only give a combination a name when its meaning is clear.

| Action | Named combinations | Meaning |
|---|---|---|
| Copy | `copy-link`, `copy-text`, `copy-name`, `copy-number`, `copy-code`, `copy-path` | Copy the URL, displayed text, name or title, quest number, code, or file path respectively |
| Open | `open-tab`, `open-chat`, `open-quest`, `open-board`, `open-settings`, `open-files`, `open-inbox` | Open a new tab or go directly to the named destination |
| Find | `search-here`, `find-user`, `find-file` | Start a search or find a person or file |
| Create | `new-note`, `new-folder`, `new-chat` | Create a note, folder or conversation |
| Navigation | `jump-latest` | Jump to the latest chat message |
| Quest | `quest-done`, `quest-paused`, `quest-first` | Completed, paused or prioritized quest in a menu. Use `StateIcon` on quest rows |
| Inbox | `inbox-read` | Mark an inbox item as read |
| Member | `user-add`, `user-remove` | Invite a person to a God or remove a member |
| Scope | `make-quest`, `add-scope` | Promote a follow-up to a quest or add to a running quest |

### Standalone Extended Icons (`icons-more.ts`)

| Name | Meaning | When to use | Never use it for |
|---|---|---|---|
| `up` | Collapse / scroll top | Collapse open drawer or jump to top | Upload (`upload`), launch (`launch`) |
| `home` | Root workspace | Return to default landing | Workspace chat (`chat`) |
| `sidebar` | Toggle side panel | Open/close desktop rail or board aside | Diff view (`diff`) |
| `expand` | Fullscreen / enlarge | Open screenshot lightbox or expand card | External link (`out`) |
| `collapse` | Shrink / exit full | Minimize card or exit lightbox | Close modal (`close`) |
| `more` | Overflow menu | Three stacked hard blocks for the chat/header menu button | Main navigation list (`list`) |
| `judge` | Angel / judgement log | Open Angel encounter log, round summary, or in-trial Angel round mark | Full Angel boss art (`angel()`) |
| `history` | Past quest log | Open quest times, retries & changelog | Undo typing (`undo`), ETA (`clock`) |
| `room` | Shared space | What several people share | Private God (`chat`), Heroes (`heroes`) |
| `workspace` | Project container | Workspace / project tile icon | Server host (`server`), file (`file`) |
| `folder` | God's folder | Open or attach files from the God's folder | Generic file (`file`), archive (`archive`) |
| `mention` | `@` reference | Insert Leader, member, or quest mention | Link (`link`) |
| `reply` | Inline reply | Reply to a specific message or problem | Navigate back (`back`), undo (`undo`) |
| `quote` | Cited passage | Cite selected words, and mark a cited passage above the writing box and in a message | Reply to a whole message (`reply`) |
| `play` | Play media | Play back a recorded voice note | Resume quest (`resume`) |
| `waveform-stop` | Discard recording | Throw away active voice recording | Hard-stop quest (`stop`), delete saved (`trash`) |
| `upload` | Upload asset / pushing | Upload logo picture or file, and `pushing` quest state | Deploy prompt (`launch`) |
| `download` | Save locally | Download attachment or proof export | Inbox (`inbox`), jump down (`down`) |
| `pause` | Temporary hold | Pause a quest or server | Permanent stop (`stop`) |
| `resume` | Continue work | `Go on` or `Use again` on paused item | Retry failure (`retry`), play audio (`play`) |
| `retry` | Try again | Retry a stuck/failed quest or check, or sent-back Angel round (`quest.tsx`) | Reload app (`refresh`), undo (`undo`) |
| `start-anyway` | Override queue | `Start anyway` on waiting quest | Normal resume (`resume`) |
| `decline` | Refuse suggestion | `No` on an optional suggestion | Close dialog (`close`), delete (`trash`) |
| `change-scope` | Redirect quest | `Change something` on running quest | Rename inline (`edit`) |
| `tidy` | Care: tidy up | `Tidy up now` workspace maintenance | Delete (`trash`), improve (`improve`) |
| `improve` | Care: improve | `Improve now` architecture/UX pass | Tidy (`tidy`), rank (`rank`) |
| `launch` | Push live | Deploy passed quest to production, and `push?` quest state | Send message (`send`) |
| `schedule` | Recurring routine | Add/edit scheduled habit (`habits.tsx`) | ETA (`clock`), history (`history`) |
| `queue` | Waiting outbox | Queued wishes or stacked promises | Main menu (`list`) |
| `edit` | Inline rename/edit | Edit queued message, Leader name, routine | Redirect quest (`change-scope`) |
| `trash` | Permanent delete | Remove server, delete routine/queued msg | Recoverable archive (`archive`), close (`close`) |
| `archive` | Recoverable stow | Archive workspace or Leader | Permanent delete (`trash`), inbox (`inbox`) |
| `restore` | Unarchive | `Bring it back` from archive | Undo typing (`undo`), retry (`retry`) |
| `undo` | Revert edit/action | Undo typing limits or revert routine | Go back (`back`), restore archive (`restore`) |
| `save` | Persist form | `Save limits` or save routine | Download (`download`) |
| `copy` | Copy to clipboard | Copy link, hash, or command | Duplicate workspace |
| `forget` | Erase memory | `Forget` item in `Known` memory list | Archive (`archive`), clear search (`close`) |
| `note` | Open note | Add or read God note (`settings.tsx`) | Chat (`chat`), file (`file`) |
| `pin` | Pin to top | Keep workspace/quest pinned | Attach (`clip`) |
| `tag` | Area filter | Filter by area (e.g. Reading & Print) | Mention (`mention`) |
| `link` | Deep link | Link to a place in Ichor | External window (`out`), attach (`clip`) |
| `export` | Export data | Export highlights or proof bundle | External link (`out`) |
| `filter` | Narrow subset | Filter quests/trophies by state or area | Calibration sliders (`tune`), sort (`sort`) |
| `sort` | Reorder list | Sort by time, rounds, or recency | Filter (`filter`) |
| `scope-one` | Single workspace | Search current workspace only | Person (`person`) |
| `scope-all` | All workspaces | Search across every workspace | Current workspace (`workspace`) |
| `calendar` | Weekday picker | Choose days in routines (`habits.tsx`) | ETA (`clock`), history (`history`) |
| `person` | User / guest | Account identity or member of a God | Heroes roster (`heroes`) |
| `sign-in` | Authenticate | `Sign in with TerraScale` | External link (`out`) |
| `sign-out` | Leave / log out | Sign out | Close modal (`close`) |
| `lock` | Access boundary | Signed-out or read-only guest lock | Stuck quest (`stuck`) |
| `shield` | Safety / proof | Permission guard, security check, or checking task mark (`tasks.tsx`) | Warden crest (`classCrest("warden")`) |
| `bell` | Push alerts | Enable or test push notifications | Game SFX (`sound-on`) |
| `bell-off` | Muted alerts | Silenced push notifications | Muted SFX (`sound-off`) |
| `sound-on` | Game audio on | Forged sound effects enabled | Voice wave (`voice`), push (`bell`) |
| `sound-off` | Game audio off | Silent effects mode | Mute mic (`mic-off`) |
| `mic-off` | Mic muted | Microphone disabled or blocked | Mute audio (`sound-off`) |
| `model` | AI model chip | Pick or allow model (`now.tsx`) | Global settings (`gear`) |
| `cpu` | Active agents | Running builder/checker count | Server list (`server`) |
| `rent-cloud` | Cloud rent pool | Rented machines section (`servers.tsx`) | Local server (`server`) |
| `sleep` | Sleep servers | `Stop and sleep all` rented machines | Dark theme (`theme-dark`), pause (`pause`) |
| `cost` | Spend readout | Dollar spend or daily limit | Trophy (`trophy`) |
| `gauge` | Quota / usage dial | Quota | Clock / ETA (`clock`), speed relic |
| `branch` | Git branch | Folded technical branch detail | Quest priority (`first`) |
| `commit` | Git commit | Individual commit proof link | Quest step (`next`) |
| `diff` | Code changes | Changed lines/files stat | Add (`plus`) |
| `tests` | Test suite / tester role | Automated check/test proof readout, and `tester` task role | Single tick (`check`) |
| `round` | Judge round | Round counter (`Round 2`) | Retry (`retry`), refresh (`refresh`) |
| `repo` | Git repository | Add repository URL field | Generic file (`file`) |
| `store` | Data store | Store health/connection notice | Server rack (`server`) |
| `offline` | Disconnected | No network / offline outbox | Locked auth (`lock`), stopped (`stop`) |
| `refresh` | Reload / refresh | Reload when new Ichor build is ready | Retry quest (`retry`) |
| `theme-dark` | Obsidian theme | Switch to dark mode | Sleep machines (`sleep`) |
| `theme-light` | Paper theme | Switch to light mode | Live quest (`live`) |
| `effects` | FX strength | `None / Calm / Strong / Wild` selector | Improve (`improve`), live (`live`) |
| `alert` | System fault / stuck | Error banner, limit warning, stuck step/task/node mark, or unverified proof (`proof.tsx`) | Needs-you gold prompt (`you`) |
| `rank` | Level summary | Compact XP/level stat readout | Specific `levelMark(1..50)` |

---

## 3. Emblems, Angel of Judgement & Class Crests

### Quest States (`questState`) & Steps (`stepEmblem`)

| Name | Meaning | When to use | Never use it for |
|---|---|---|---|
| `planned` | Hollow blueprint diamond | Planned quest stage on cards/badges (for compact 14 px `posted` state, `quests` pennant keeps it distinct from `asking`) | Empty placeholder (`empty`) |
| `building` | Twin drive chevrons | Active code/build underway | Live quest (`live`) |
| `waiting` | Forged hourglass | Queued, behind another quest, or paused | Stuck/broken (`stuck`) |
| `judging` / step `judge` | Scales with open pans | Quest with the Angel or judgement step (one sign!) | Angel boss art (`angel()`) |
| `live` / step `live` | Four-point beacon star | Delivered live quest, Live step, or task graph delivery goal (`way.tsx`) | Light theme (`theme-light`) |
| `stuck` | Sheared octagonal seal | Blocked/failed quest needing attention | Paused (`waiting`), Angel fighting |
| step `plan` | Drafting compass + arc | Step 1: Plan | Quest state `planned` |
| step `build` | Angled forged war-hammer | Step 2: Build | Smith class crest (anvil) |
| step `check` | Broad verification blade | Step 3: Check | Final live state (`live`) |

### Class Crests (`classCrest`, `36×36`)

| Name | Motif | When to use | Never use it for |
|---|---|---|---|
| `smith` | Horned forged anvil + ember | Core builders & feature smiths | Build step (hammer) |
| `scout` | Swept falcon-wing spear | Exploration, research, UX pathfinders | Live beacon star |
| `healer` | Closing petals + stitched suture | Bugfixers, reliability, recovery | Generic cross or repair icon |
| `mason` | Battlemented arch & courses | Architecture, infra, foundations | Workspace identity |
| `seer` | Forged almond eye + slit iris | Review, foresight, strategy | Search lens |
| `warden` | Horned bastion shield | Security, tests, safety guards | Generic `shield` UI icon |

### The Angel of Judgement (`angel256`/`judge256` 256×256, `angel`/`judge` 128×128, `angelSign`/`judgeSign` 36×36)

The compact 32 px sign uses the same single-colour pixel grid as the other icons. The full encounter art adds forged silver wings and red highlights.

| State | 32 px outline & visual form | When to use | Never use it for |
|---|---|---|---|
| `waiting` | **Closed drop** — wings folded around him like a cloak, whole steel halo, level scales; still, holy, dangerous | Before review starts or between rounds | Passive waiting quest (`waiting`) |
| `fighting` | **Wide star of wings** with raised halo and extended arms | Active Angel judgement round with open problems | Normal building state |
| `beaten` | **Low triangle** with a bowed head and folded wings above a lowered halo | Judgement passed / Angel grants passage | Stuck or crashed quest |

---

## 4. Level Marks 1–50 (`src/web/game/sigil/levels.ts`)

Ten unmistakable heraldic marks—one for every five levels (`levelMark(1..50)` or `levelTierMark(1..10)`), paired with the tabular level number beside it:
- **Tier 1 (`L1–5` · Iron I):** Single forged silver chevron.
- **Tier 2 (`L6–10` · Iron II):** Twin stacked chevrons + forged keystone bar.
- **Tier 3 (`L11–15` · Steel I):** Chamfered iron shield surround embracing twin chevrons.
- **Tier 4 (`L16–20` · Steel II):** Shield-bound with first burning arterial heart spear.
- **Tier 5 (`L21–25` · Silver I):** Twin swept forged blade-wings flare from the shield flanks.
- **Tier 6 (`L26–30` · Silver II):** Arterial wing-inlays + crimson core blade.
- **Tier 7 (`L31–35` · Crimson I):** Curved forged crown-horns rise above the winged shield.
- **Tier 8 (`L36–40` · Crimson II):** Five-point jagged iron diadem crowns the winged crest.
- **Tier 9 (`L41–45` · Sovereign I):** Brand-DNA curved outer blade-wings + glowing crimson wing-bevels.
- **Tier 10 (`L46–50` · Sovereign II):** Apex imperial crest with soaring double wings & cathedral crown spire.
- **Never use** for quest counts, round numbers, or developer stats.

---

## 5. Trophy Hall Relics (`src/web/game/sigil/relics.ts` — Curated Treasures)

- **Large Treasure Core (`y=6..51`, 75% of canvas):** 2–4 iconic shapes per work kind.
- **Quiet Low Base (`y=52..60`, by quest size):** `small` (low bar), `medium` (stepped dais), `large` (broad bastion plinth).
- **Special Crown (ONLY for distinction, growing directly out of the core):** `none` (default), `first-try` (twin crest spires), `great-size` (sweeping sovereign horns), `streak` (blazing arterial flame-crest).
- **Rank Metals:** `silver` (forged silver), `steel` (dark tempered steel), `glass` (faceted arterial red glass with silver trim).

| Core | Treasure | When to use | Never use it for |
|---|---|---|---|
| `pages` | Book of Blades | Use when a quest ships a new screen, layout, or visual flow. | Copy-only tweaks (`words`), icons (`pictures`) |
| `engine` | Iron Heart of Plates | Use when a quest builds core runtime logic, orchestration, or infrastructure. | Pure speed tuning (`speed`), storage schema (`data`) |
| `speed` | Winged Arrowhead | Use when a quest cuts latency, boosts frame rate, or shrinks load cost. | New visual pages (`pages`), bug repair (`repair`) |
| `safety` | Locked Eye | Use when a quest hardens auth, permissions, data safety, or privacy. | General bugfix (`repair`) |
| `words` | Quill in a Wound | Use when a quest refines copy, docs, prompts, or plain-language clarity. | Artwork (`pictures`), UI layout (`pages`) |
| `pictures` | Blood Glass Mirror | Use when a quest delivers artwork, icons, logos, or media handling. | Screen layout (`pages`), audio (`sound`) |
| `sound` | Forged War-Horn | Use when a quest adds audio effects, voice messages, or sound craft. | Notifications (`people`), speed (`speed`) |
| `data` | Hourglass of Bone | Use when a quest shapes storage, indexing, sync, search, or state. | Runtime engine (`engine`), auth (`safety`) |
| `people` | Twin Masks | Use when a quest serves shared work, invites, roles, or team workflows. | Auth locks (`safety`), copy (`words`) |
| `repair` | Broken & Mended Slim Sword | Use when a quest fixes a bug, heals a broken flow, or closes an Angel wound. | Brand-new features (`pages`/`engine`) |

---

## 6. Empty Place Vignettes (`emptyScene`, `160×96`)

| Name | Meaning | When to use | Never use it for |
|---|---|---|---|
| `no-quests` | Open socket + descending wish spark | Empty quest board | Everything already shipped (`all-done`) |
| `all-done` | Radiant beacon star cradled in victory wings | Zero open quests, at least one shipped live | Brand-new workspace (`first-start`) |
| `nothing-needs-you` | Perfectly level calm scales on plinth | Needs-you queue is empty while work runs | Network offline (`no-connection`) |
| `no-connection` | Severed forged bridge + break bolt | Offline / store unreachable screen | Empty search (`no-result`) |
| `first-start` | Unlit young outpost keep + ignition flare | First-ever onboarding before any workspace/wish | Returning user with archived items (`archive`) |
| `no-result` | Octagonal search lens over blank rows | Search or filter returned 0 matches | Empty quest board (`no-quests`) |
| `archive` | Sealed beveled iron coffer with clasp | Viewing archived workspaces or Leaders | Permanent deletion or error |
| `no-heroes` | Three hall shield alcoves, center waiting | Heroes page before any Leader is assigned | Active roster |
