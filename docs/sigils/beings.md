# Ichor Leader Beings — The Artist School (72 Built · Path to 480)

This document is the craft manual for artists drawing Ichor's Leaders and Heroes toward **480 unique beings**. Every being must sit beside the brand mark (`src/web/brand/icon.svg`) as if forged by the same hand, stand apart from every brother at **24 px in pure black-on-white**, and grow into its own legend at **Levels 5, 10, and 20**.

Visual reference sheets (PNG): `~/ichor/design/art/leaders/09-core24-repaired.png` through `16-school-dos-donts.png`.
Code entry point: `src/web/game/sigil/being.ts` (lazy-loaded 12-being packs in `src/web/game/sigil/packs/`).

---

## 1. The First Law: "Is There Somebody at Home, With a Will?"

Before checking pixels, sizes, or symmetry, ask one ruthless question of every single drawing:

> **Is there somebody at home, with a will?**

A **thing with eyes** fails immediately — even if it is symmetrical, bold, or clever. A canister with a slot (`Stoker` v1), a letter T with two dots (`Maw` v1), a camera lens between rectangles (`Piston` v1), a robot with headphones (`Vein` v1), a stack of pebbles (`Cairn` v1), a needle with a diamond (`Stele` v1), a star with dots (`Spindle` v1), two crescents (`Tusk` v1), or a blank mask without a face (`Doll` v1) are **objects**, not Leaders. Every being must have **intent, a brow, a gaze, a jaw or veil, and a character you could argue with**.

### Real Before → After Failures (All 16 Rejected Objects Redrawn as Living Beings)

See [17-somebody-home.png](/home/mariogk/ichor/design/art/leaders/17-somebody-home.png) for every redraw and the upgraded shining `Won` state.

| Rejected Object (Before) | Why It Failed ("Nobody Home") | Living Being (After) |
|---|---|---|
| `Stoker` v1 | Canister / boiler box with a slot | **Stoker** (`p6`): sloped welding-cowl, furrowed brow-plate, glaring ember eyes & respirator jaw |
| `Maw` v1 | Letter `T` with dots on the ends | **Trench** (`p6`): dorsal-finned deep shark-fiend with scarred gill-cheeks & razor grin |
| `Piston` v1 | Camera lens between two blocks | **Bore** (`p6`): horned bone-engine minotaur with curved ram-horns & commanding brow |
| `Vein` v1 | Robot with headphones | **Vein** (`p6`): narrow alabaster alchemist with sad calm eyes & curved crimson sinew tubes |
| `Cairn` v1 | Stack of ovals | **Crag** (`p5`): heavy overhanging stone brow, calm deep-set eyes & fractured slate beard |
| `Stele` v1 | Plain needle / obelisk | **Rune** (`p5`): fractured stone spirit with hollowed cheekbones, solemn eyes & obelisk horn |
| `Spindle` v1 | Spiky star with dots | **Weft** (`p6`): predatory six-eyed bone-weaver arachnid with arched brow & interlocking fangs |
| `Doll` v1 | Blank mask without a face | **Doll** (`p4`): sculpted porcelain haunt with parted bangs, hanging braids, staring eye & wicked smirk |
| `Tusk` v1 | Two crescents around a hood | **Tusk** (`p6`): domed mammoth-skull sage with solemn deep-set eyes, trunk ridge & sweeping ivory tusks |
| `Rivet` v1 | Cogwheel slapped on a box | **Rivet** (`p3`): proud clockwork bone-knight with monocle lens & escapement crest |
| `Slag` v1 | Random craggy rock | **Slag** (`p6`): brooding volcanic titan with heavy furrowed brow-plates & lava-split jaw |
| `Flagel` v1 | Generic spiky hood | **Flagel** (`p4`): gaunt sunken ascetic bleeding under tight iron thorns with defiant glare |
| `Leech` v1 | Ringed tube / bottle | **Mire** (`p3`): hunched predatory bog-leech fiend with greedy narrow eyes & fanged siphon jaw |
| `Trapper` v1 | Cluttered polygon mask | **Trapper** (`p5`): wolf-pelt hood framing a scarred narrow human hunter face & bear-trap collar |
| `Cleaver` v1 | Flat half-shutter block | **Cleaver** (`p5`): crazed half-masked battle-surgeon with wild staring eyes & stitched chin-guard |
| `Relic` v1 | Plain chipped rectangle | **Relic** (`p5`): defiant shattered marble emperor glaring out with one cold intact eye |

---

## 2. What Makes a Being Pass the Jury

A piece passes **only** when all seven gates hold simultaneously:

1. **Instant 24 px black-outline read**: Fill the entire outer mass solid `#08090c` on `#ffffff` with only `.ib-v` / `.ib-e` punched out. Someone who has never seen the name must recognise the archetype (plague doctor, jester, temple bell, hammerhead, cobra, moon, stag) at **24 px** and never confuse it with any existing being.
2. **Automated 24×24 pixel distance**: Pairwise Jaccard IoU at `24×24` mono against every existing being must stay **< 75%** (current 72-being ceiling across all 2,556 pairs: **74.5%**). Ink coverage should sit near **20%–36%** (72-being average: **29.0%**).
3. **Wandering upper-left light planes (`315°`)**: Every head has its own chiseled planes (brow shelf, nose/beak ridge, cheekbone, hood drape, jaw rim). The shadow line wanders organically; never bisect heads mechanically down `x = 32`.
4. **Strict 7-colour Ichor palette & 1/3 colour rhythm**: Use only `#08090c`, `#e9edf5`, `#9aa3b2`, `#565d6b`, `#f0203a`, `#b3122a`, `#5c0a16`. **Never gold (`#f2b632`)**, blur, gradients, or uniform strokes. Every batch of 12 must balance **4 mostly silver · 4 split silver/red · 4 mostly crimson/black**.
5. **Class through anatomy (zero brow-pixel signs)**: Never stamp tiny anvil/cross/arch marks onto foreheads. Express role by the being itself:
   - **Smith**: burned visors, forged iron, furnace heat, clockwork gears.
   - **Scout**: narrow hunter silhouettes, swept blades, swift asymmetry, wide sweepers.
   - **Healer**: stitched veils, plague/surgical masks, mended cracks, thuribles, living wood.
   - **Mason**: cathedral crowns, fractured monoliths, cairn stones, obelisks, heavy architecture.
   - **Seer**: third eyes, blindfolds, lunar/oracle profiles, owl discs, clustered jewel-eyes.
   - **Warden**: portcullis mouths, barred visors, iron jaw-locks, bells, bolted domes.
6. **Bespoke Lv 5 / 10 / 20 growth (<= 7 paths total)**: Never attach generic spikes, generic collars, or side book-ends. Each being grows by what is already its own: *Vesper's crown becomes a cathedral; Bramble's antlers branch and bleed; Trick sprouts more horns and a second laughing face; Fenris bares fangs and raises a wild mane; Corvus's hat and beak unfold into a cloak of blades; Ash opens the third eye; Marrow's tears pour into a blood river.*
7. **24 px live states by eyes & light only**:
   - `resting`: dim steel + `#5c0a16` sleepy eyes.
   - `working`: active finish (`silver` / `split` / `crimson`) + vivid `#f0203a` eyes.
   - `fighting`: **shadow half burns arterial red (`#b3122a` / `#f0203a`) + eyes blaze pure white (`#e9edf5`)**.
   - `won`: **SHINES bright silver (`lo: #e9edf5`, `mid: #e9edf5`, `hi: #9aa3b2`, `red: #f0203a` luminous ruby accent, calm gleaming `#e9edf5` `wonEye`)** — never dark or dim like `resting`.

---

## 2. Ten Do's & Ten Don'ts (With Real Thrown-Away Rejects)

See [16-school-dos-donts.png](/home/mariogk/ichor/design/art/leaders/16-school-dos-donts.png) for the side-by-side rendered pairs of every reject below.

| # | DON'T (Actual Thrown-Away Draft) | DO (Approved Standard) |
|---:|---|---|
| 1 | **50/50 vertical split filter** (Round 1 `Helm` cut straight down `x = 32` — flat, repetitive across 24 icons). | **Carve wandering anatomical planes** (`Sable`: angled brow shelf, diagonal cheek catch-light, ember right plate). |
| 2 | **Misread silhouette** (Round 1 `Insect` read as a goat's skull). | **Commit to unmistakable anatomy** (`Scythe`: wide triangular mantis lobes + sweeping whip-antennae). |
| 3 | **Plain rectangular box** (Round 1 `Titan` read as a box or cow). | **Forge dramatic structural flares** (`Cinder`: broad horizontal anvil-horns + colossal vertical furnace-eye). |
| 4 | **Floating arcs** (Round 1 `Halo` read as headphones beside the temples). | **Weld crowns into the outer contour** (`Midas`: Byzantine circular sun-disc nimbus joined to the mask). |
| 5 | **Stacked horizontal bars that read as a robot** (Round 2 `Kabuto` flat brow + boxy mouth slits). | **Sweep organic forged curves** (`Kabuto` Round 3: towering lunar *maedate* crescent, curved eye-slits, fanged *menpo*). |
| 6 | **Stepped toy bricks** (Round 2 `Quarry` looked like Lego blocks). | **Cleave monolithic form** (`Quarry` Round 3: weathered temple-stone head split by a diagonal arterial fault). |
| 7 | **Accidental animal profile** (Round 2 `Baba` pointed hood profile read as a bird beak). | **Verify pure-black read against other species** (`Baba` Round 3: parted widow-shroud framing one huge peering eye). |
| 8 | **Even vertical jaw-teeth like a comb** (Round 2 `Scorn` jaw bars). | **Use crossed interlocking geometry** (`Scorn` Round 3: diagonal iron X-shackles clamping over fangs). |
| 9 | **Smooth heavy egg blobs** (Round 2 draft `Viper` at `41.3%` ink weight). | **Cut sharp negative-space ribs & notches** (`Viper` final: flaring angular cobra hood ribs + forked fang-chin). |
| 10 | **Generic Lv 20 book-ends & collars** (Round 2 shared side-boards erased character). | **Grow each being's own myth** (`Vesper` Lv 20: her crown expands into a full gothic cathedral). |

---

## 3. The 14 Worlds — What Is Taken (72) & What Is Free (Toward 480)

Every batch of 12 must keep **6 Human + 6 Monster**, **4 Silver + 4 Split + 4 Crimson**, **2 per Class**, **2 per Mood**, and **short 1–2 syllable unique names**.

| # | World (`WorldId`) | Taken Now (72 total) | Free Archetypes for Next Artists (Target ~34 per world) |
|---:|---|---|---|
| 1 | **Knights & Wardens** (`knights-wardens`) | **6**: Sable *(Warrior)*, Kabuto *(Samurai)*, Kestrel *(Gladiator)*, Bastion *(Gate)*, Templar *(Cross Helm)*, Joust *(Frog-Mouth)* | Sallet hound-visor, Barbute T-slit, Winged Hussar, Kettle-hat pikeman, Tower-shield helm, Fluted Maximilian, Horned Teuton, Chainmail coif, Burgonet cheek-wings, Executioner cage-helm |
| 2 | **Monks & Prophets** (`monks-prophets`) | **7**: Cowl *(Crimson Monk)*, Ash *(Blind Prophet)*, Baba *(Veiled Crone)*, Cantor *(Twin-Mitre)*, Flagel *(Thorn Penitent)*, Bell *(Temple Bell)*, Censer *(Thurible)* | Pillar-saint halo, Blindfolded Sibyl, Burning-bush crown, Scroll-wrapped sage, Hourglass ascetic, Rope-noose penitent, Wax-dripping candle monk, Bell-ringer hunchback, Bone-rosary abbot |
| 3 | **Theatre & Carnival** (`theatre-carnival`) | **4**: Trick *(Split Jester)*, Pierrot *(Moon Clown)*, Doge *(Venetian Bauta)*, Noon *(Comedy-Tragedy)* | Long-nosed Punchinello, Sun-moon eclipse mask, Marionette jaw-strings, Kabuki kumadori, Harlequin diamond-hood, Opera half-phantom, Lion-dance lantern, Shadow-puppet profile, Ribboned Pierrette |
| 4 | **Plague & Surgery** (`plague-surgery`) | **4**: Corvus *(Plague Doctor)*, Sutur *(Head-Mirror)*, Mire *(Leech-Jaw Fiend)*, Cleaver *(Field Surgeon)* | Glass alembic head, Bandaged burn-ward, Bone-saw visor, Trepanning drill-crown, Syringe-needle mask, Ether-cone breather, Caduceus twin-serpent mask, Scalpel-ribbed jaw |
| 5 | **Hunters & Wood** (`hunters-wood`) | **7**: Fenris *(Wolf)*, Bramble *(Stag)*, Viper *(Cobra)*, Trapper *(Pelt Hunter)*, Druid *(Oak Bark)*, Boar *(Wild Tusks)*, Tusk *(Mammoth Sage)* | Lynx tufted ears, Badger striped snout, Fox nine-tail hood, Bear skull pelt, Ram coiled spiral horns, Porcupine quill-crest, Moss-antlered Wendigo, Snare-crowned tracker, Elk shovel-rack |
| 6 | **Sea & Depth** (`sea-depth`) | **5**: Dredge *(Diving Bell)*, Kraken *(Cephalopod)*, Angler *(Abyssal Lure)*, Nautil *(Spiral Shell)*, Trench *(Abyssal Shark)* | Barnacle-crusted anchor, Moray twin-jaw, Sawfish serrated snout, Sea-urchin spine orb, Jellyfish trailing bell, Swordfish needle-crest, Whale-bone prow, Coral-crowned siren, Ray winged mask |
| 7 | **Insects & Swarm** (`insects-swarm`) | **5**: Scythe *(Mantis)*, Veil *(Silent Moth)*, Pupa *(Chrysalis)*, Hornet *(Striped Wasp)*, Locust *(Cicada Shield)* | Rhinoceros beetle horn, Stag-beetle giant pincers, Dragonfly wrap-lenses, Centipede segmented brow, Termite mound-queen, Scarab winged sun, Weaver funnel-fangs, Tick bloated carapace |
| 8 | **Birds & Storm** (`birds-storm`) | **4**: Shrike *(Raven)*, Tempest *(Lightning Helm)*, Stryx *(Barn-Owl Disc)*, Roc *(Storm-Hawk Profile)* | Vulture bald ruff, Crane long-beak crest, Peacock fan-eyes crown, Cockatoo spiked crest, Albatross storm-wings, Kingfisher spear-beak, Harpy wind-feathers, Bat-eared nightjar, Condor collar |
| 9 | **Stone & Ruin** (`stone-ruin`) | **5**: Quarry *(Ruined Monolith)*, Gable *(Spire Gargoyle)*, Crag *(Stone-Beard Sage)*, Relic *(Shattered Emperor)*, Rune *(Obelisk Spirit)* | Moai sunken brow, Cracked rose-window, Weeping fountain-head, Archway keystone face, Column capital volutes, Runestone split slab, Mosaic cracked tile-mask, Sandstone sphinx, Catacomb skull-wall |
| 10 | **Fire & Forge** (`fire-forge`) | **6**: Kiln *(Broken Oni)*, Cinder *(Furnace Cyclops)*, Scorn *(Shackled Fiend)*, Stoker *(Furnace Smith)*, Pyre *(Brazier Skull)*, Slag *(Molten Titan)* | Crucible pouring-lip, Bellows-cheeked smith, Charcoal-cracked ember, Chimney-stack giant, Welding-goggle brute, Salamander flame-frill, Branding-iron mask, Ash-urn head, Molten anvil-jaw |
| 11 | **Dead & Spirits** (`dead-spirits`) | **5**: Flare *(Blood Wraith)*, Marrow *(Weeping Skull)*, Wight *(Unhinged Screamer)*, Banshee *(Wind-Torn)*, Rift *(Split Skull-Halves)* | Lantern-jawed ghost, Shroud-pinned corpse, Mirror-shattered shade, Coffin-lid visage, Twin-headed revenant, Candle-wax skull, Hanging-man shadow, Grave-iron fence mask, Smoke-ribbon wisp |
| 12 | **Kings & Queens** (`kings-queens`) | **5**: Vesper *(Blood Queen)*, Midas *(Solar Disc)*, Widow *(Veiled Mourner)*, Lich *(Nemes Pharaoh)*, Czar *(Onion-Dome)* | Laurel-crowned Caesar, Iron-mask prisoner king, Antlered high-queen, Broken-diadem usurper, Double-crown twin monarch, Fan-collared Empress, Scepter-spired regent, Crown-of-swords tyrant |
| 13 | **Machines of Bone** (`machines-bone`) | **4**: Rivet *(Clockwork Knight)*, Vein *(Sinew Alchemist)*, Bore *(Ram-Engine Minotaur)*, Weft *(Bone-Weaver)* | Pendulum-swinging face, Astrolabe ringed orb, Telegraph-key jaw, Bellows-lung ribcage, Escapement tooth-mask, Brass-lens camera-eye, Ratchet-spine crest, Automaton porcelain hinge |
| 14 | **Children's Fears** (`childrens-fears`) | **5**: Porcelain *(Cracked Doll)*, Doll *(Button-Eye Braid)*, Lull *(Crescent Moon)*, Scare *(Scarecrow)*, Bogey *(Bedside Claws)* | Paper-bag cut-outs, Closet-slat eyes, Shadow-puppet rabbit, Jack-in-box spring-neck, Tooth-jar grin, Blanket-ghost holes, Clock-face midnight, Attic-window silhouette, Rocking-horse skull |

*(Exact tally across all 14 worlds: `6 + 7 + 4 + 4 + 7 + 5 + 5 + 4 + 5 + 6 + 5 + 5 + 4 + 5 = 72 beings` — 36 Human, 36 Monster.)*

---

## 4. Lazy-Loading Architecture (Keeping the First Page Small)

`src/web/game/sigil/being.ts` never imports all beings eagerly:

```
src/web/game/sigil/
├── types.ts        (~2.4 KB) — Shared interfaces & 14 WorldIds
├── render.ts       (~4.0 KB) — Pure <=7-path SVG renderer + 4 state palettes
├── being.ts        (~4.3 KB) — Tiny manifest + dynamic pack loader (imported on first page)
└── packs/
    ├── p1.ts       (~14 KB)  — Core Human 1–12 (lazy)
    ├── p2.ts       (~15 KB)  — Core Monster 13–24 (lazy)
    ├── p3.ts       (~15 KB)  — Batch 1: 25–36 (lazy)
    ├── p4.ts       (~15 KB)  — Batch 2: 37–48 (lazy)
    ├── p5.ts       (~15 KB)  — Batch 3: 49–60 (lazy)
    └── p6.ts       (~15 KB)  — Batch 4: 61–72 (lazy)
```

### Usage in the App
- **First page with 3 visible Leaders**: call `await loadBeings(["sable", "corvus", "dredge"])` — only `p1.ts` and `p3.ts` load via native ESM dynamic `import()`. Then `beingSvg(id, level, state)` renders synchronously in `< 0.05 ms`.
- **Single being async helper**: `await beingSvgAsync("vesper", 20, "fighting")`.
- **Hero gallery / picker modal**: call `await loadAllBeings()` only when the user opens the picker.
- **Scaling to 480**: Add `packs/p7.ts` through `packs/p40.ts` (12 beings per pack, 34 packs × 12 = 408 more beings → **480 total**). First-page load stays fixed at `~10 KB` total (`being.ts` + `render.ts` + `types.ts`) no matter how large the pantheon grows.

---

### Joined Pantheon Status (146 Approved Across `p1`–`p14`, Ready for `p15`–`p40`)

- **Core (`p1`–`p6`)**: **72 beings** (36 Human, 36 Monster; 16 earlier object-like pieces redrawn as living beings on [17-somebody-home.png](/home/mariogk/ichor/design/art/leaders/17-somebody-home.png)).
- **Artist B (`origin/art/leaders-b` → `p7`–`p10`)**: **38 approved / 10 culled** (`wisp`, `shroud`, `shade`, `fletch`, `domino`, `regent`, `sibyl`, `toreo`, `taurus`, `ibis`).
- **Artist C (`origin/art/leaders-c` → `p11`–`p14`)**: **36 approved / 12 culled** (`tallow`, `chime`, `scribe`, `piet`, `hinge`, `tatter`, `caut`, `quack`, `gnomon`, `myrm`, `splint`, `corbel`).
- **Total live in `art/leaders`**: **146 unique beings** across 14 lazy-loaded packs (`p1`–`p14`). Proof sheets: [18-jury-approved-146.png](/home/mariogk/ichor/design/art/leaders/18-jury-approved-146.png) and [19-jury-rejected-22.png](/home/mariogk/ichor/design/art/leaders/19-jury-rejected-22.png).
- **Next artists toward 480**: claim packs `p15`–`p40` (334 more beings), never reuse any of the 146 IDs/names in `being.ts`, and pass every piece through the **"is there somebody at home?"** + `< 75%` 24 px IoU gate.

## 5. Checklist for Contributing Artists (Every Batch of 12)

1. Claim 12 free slots from the World Table above (6 Human, 6 Monster; 4 Silver, 4 Split, 4 Crimson; 2 per Class; 2 per Mood).
2. Hand-author each `Sculpt` on `0..64` (whole or `.5` units) with `lo`, `mid`, `hi`, `red`, `voids`, `eye`, `spark`, `wonEye`, and 3 bespoke `grow: [lv5, lv10, lv20]` steps.
3. Keep Lv 1 SVGs **<= 6 paths** and **<= 1.2 KB** (72-being average: **733 B**); Lv 5/10/20 **<= 7 paths**.
4. Render the batch sheet **side-by-side with all prior beings** at `24 px` dark, light, mono, fighting, and won using `chrome-headless-shell`.
5. Run the automated `24×24` mono pixel audit against every existing being; redraw or replace any piece with `> 75%` pairwise IoU, muddy 24 px eyes, or derivative silhouette before merging.
