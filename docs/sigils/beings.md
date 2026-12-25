# Ichor Leader Beings — Round 2 Authoring Rules & Plan for 480

Leader and hero avatars are abstract, hard-faceted sculptural masks — **half human/masked, half monster/abstract**, never realistic faces. They belong to the exact same forge as `src/web/brand/icon.svg`: sculpted steel planes catching hard upper-left light, deep true-black sockets, and living arterial red as a structural material (not just eye dots).

Generator: `src/web/game/sigil/being.ts` (`beingSvg(being, level, state, options)` and `BEINGS`).
Contact sheets (PNG): `~/ichor/design/art/leaders/05-beings-24.png` through `08-human-monster-palette.png`.

---

## 1. Ten Craft Rules (For Every Artist)

1. **Grid & precision**: `viewBox="0 0 64 64"`, every vertex on whole or `.5` units. Keep primary silhouettes inside `x ∈ [4, 60]`, `y ∈ [3, 59]`; Lv 20 sovereign growth may reach `x ∈ [1.5, 62.5]`, `y ∈ [1, 63]`.
2. **Per-head sculptural light planes (never a 50/50 split)**: Hard upper-left key light (`315°`), but the shadow boundary MUST wander across each head's own anatomy — brow shelf, nose/beak ridge, cheekbone wedge, hood fold, jaw rim. Never bisect heads mechanically down `x = 32`.
3. **Strict 7-colour Ichor palette**: `#08090c` (void), `#e9edf5` / `#9aa3b2` / `#565d6b` (forged silver), `#f0203a` / `#b3122a` / `#5c0a16` (arterial red). **Never use gold (`#f2b632`)**, blur, soft gradients, or uniform-width strokes.
4. **Three-way colour rhythm (1/3 silver · 1/3 split · 1/3 crimson/black)**: Across any roster, ~1/3 are mostly forged silver, ~1/3 split silver + crimson zones (red hood lining, war paint, red crown, blood tears, red mane, red beak), and ~1/3 mostly dark crimson/obsidian with razor silver lit rims.
5. **Bold silhouette & aspect variety**: Vary proportions aggressively — tall/narrow (`0.53` aspect), wide/low (`1.25`), towering crown over small face, three-quarter/side profile (`Corvus`, `Baba`), and strong asymmetry (broken horn `Kiln`, crooked bells `Trick`, diagonal blood fracture `Porcelain`, sweeping arena plume `Kestrel`).
6. **Class through form, zero pixel brow-marks**: Never stamp tiny symbols on the forehead (they turn to pixel dirt at 24 px). Express role through anatomy: Smith = burned visor/furnace heat; Scout = narrow hunter silhouette/swept blades; Healer = stitched veil/plague mask/mended fracture; Mason = cathedral spires/stepped stone/carved gargoyle/foundry iron; Seer = giant third eye/blindfold/oracle cowl/moth triad; Warden = portcullis gate mouth/barred visor/locked jaw.
7. **Unforgettable eyes**: Eyes carry the character's mood at 24 px. Draw each pair custom to its mask — large, bold, and instantly legible without squinting.
8. **Budget**: At most **6 `<path>` elements** at Lv 1 (`7` at Lv 5+/fighting with `.ib-s` sparks), merged by tone class (`.ib-lo`, `.ib-mid`, `.ib-hi`, `.ib-r`, `.ib-v`, `.ib-e`, `.ib-s`). Round 2 Lv 1 SVGs average **748 B** (max **893 B**); Lv 5 max **1,065 B**.
9. **Levels that earn pride at 32 px (no detached earrings)**:
   - **Lv 1**: Base mask.
   - **Lv 5**: Eyes ignite with a white-hot core + first tall forged crown spire welded directly onto `(cx, cy)`.
   - **Lv 10**: Full 3-spire forged crown + beveled armored steel neck gorget welded cleanly behind `(ny, nw)` (never occluding beaks or snouts).
   - **Lv 20**: Sovereign outline — high shoulder-mantles rise seamlessly from the gorget behind the jaw; the outline itself grows while the face stays untouched.
10. **States by eyes and light only**: `resting` (dim shadow-crimson eyes & cool steel), `working` (active finish palette), `fighting` (signature `#5c0a16` arterial shadow flush + blazing `#f0203a` red + `#e9edf5` hot eye cores), `won` (gleaming forged white eyes over crimson spark & bright silver planes).

---

## 2. Round 2 Curated 24 (12 Human · 12 Monster)

| # | Id | Name | Archetype | Group | Finish | Class | Mood | Lv1 Bytes |
|---:|---|---|---|---|---|---|---|---|
| 01 | `sable` | Sable | Warrior Mask | human | split | smith | proud | 678 B |
| 02 | `vesper` | Vesper | Blood Queen | human | split | mason | proud | 781 B |
| 03 | `cowl` | Cowl | Crimson Monk | human | crimson | healer | calm | 755 B |
| 04 | `kabuto` | Kabuto | Samurai Guard | human | crimson | smith | proud | 793 B |
| 05 | `kestrel` | Kestrel | Gladiator | human | silver | warden | sly | 753 B |
| 06 | `corvus` | Corvus | Plague Doctor | human | split | healer | wise | 667 B |
| 07 | `trick` | Trick | Split Jester | human | split | scout | mad | 773 B |
| 08 | `ash` | Ash | Blind Prophet | human | silver | seer | wise | 631 B |
| 09 | `baba` | Baba | Iron Crone | human | crimson | seer | sly | 670 B |
| 10 | `porcelain` | Porcelain | Cracked Mask | human | silver | healer | calm | 746 B |
| 11 | `bastion` | Bastion | Gate Warden | human | silver | warden | grim | 713 B |
| 12 | `quarry` | Quarry | Stone Mason | human | silver | mason | calm | 729 B |
| 13 | `fenris` | Fenris | Wolf Hunter | monster | split | scout | grim | 724 B |
| 14 | `bramble` | Bramble | Stag Sovereign | monster | silver | healer | wise | 893 B |
| 15 | `kiln` | Kiln | Broken Oni | monster | crimson | smith | mad | 864 B |
| 16 | `flare` | Flare | Blood Wraith | monster | split | smith | mad | 778 B |
| 17 | `shrike` | Shrike | Raven Spirit | monster | split | scout | proud | 679 B |
| 18 | `marrow` | Marrow | Weeping Skull | monster | silver | warden | grim | 782 B |
| 19 | `scythe` | Scythe | Mantis Blade | monster | crimson | scout | sly | 750 B |
| 20 | `cinder` | Cinder | Furnace Cyclops | monster | crimson | mason | grim | 615 B |
| 21 | `viper` | Viper | Serpent Hood | monster | split | seer | sly | 823 B |
| 22 | `gable` | Gable | Spire Gargoyle | monster | silver | mason | wise | 713 B |
| 23 | `veil` | Veil | Silent Moth | monster | crimson | seer | calm | 796 B |
| 24 | `scorn` | Scorn | Chain Fiend | monster | crimson | warden | mad | 835 B |

---

## 3. Automated 24 px Jury & Two Replacement Cycles

All 24 beings were rasterized at `24×24` in pure black-on-white (`theme: "mono"`) via headless Chromium and tested across all **276 pairs** for Jaccard IoU overlap, ink weight %, and bounding aspect ratio, mixed unlabelled with **8 benchmark reference silhouettes** on `07-jury-24px-audit.png`.

- **Round 1 discards**: Dropped generic `insect` (read as goat skull), boxy `titan` (box/cow), floating `halo` ("headphones"), spindly `antlers` ("short sticks"), mechanical 50/50 centerline splits, tiny brow pixel class icons, and detached Lv 20 earring blades.
- **Round 2 Jury Cycle 1 (3 weakest replaced)**:
  1. `quarry` — read as a boxy TV rectangle at 24 px (`70.8%` IoU vs `gable`) → replaced with a tall stepped cathedral keystone-arch masonry mask (`64.4%` IoU vs `gable`).
  2. `viper` — round egg blob with `41.3%` ink weight (nearly 2× median) → replaced with sharp flaring angular cobra-wing ribs & forked fang-chin (`31.3%` ink).
  3. `kiln` — flat boxy red jaw too close to `kabuto` → resculpted with flared oni cheekbones, upward curved forged tusks, and a barred furnace jaw.
- **Round 2 Jury Cycle 2 (next 3 weakest replaced)**:
  1. `cinder` — squat hexagon with pentagonal center hole (`30.6%` ink) → replaced with a wide horizontal anvil-horned iron forge-cyclops (`1.25` aspect, `28.5%` ink).
  2. `gable` — heavy `34.4%` ink mass crowding `kabuto`/`fenris` → replaced with soaring cathedral stone wing-ears (`y = 6`) over a narrow gothic buttress jaw (`25.0%` ink).
  3. `baba` — tilted bell blob (`30.7%` ink) → replaced with a true side-profile crooked witch hood, projecting hooked chin, and peering lantern-eye.
- **Final 24 px Audit Metrics**:
  - Pairwise 24×24 IoU ceiling across all 276 pairs: **`70.8%`** (`vesper` vs `porcelain` — visually unmistakable due to Vesper's jagged 5-spire crown vs Porcelain's smooth oval).
  - Ink weight range: **`21.7%–31.9%`** (avg **`25.6%`**).
  - Aspect ratio spread: **`0.53`** (`ash`) to **`1.25`** (`cinder`).
  - Blind 32-slot sheet (`07-jury-24px-audit.png`) reference keys: `#03 hollow-knight`, `#07 valkyrie-crest`, `#11 reaper-cowl`, `#15 iron-crown`, `#19 dragon-maw`, `#23 eclipse-eye`, `#27 citadel-gate`, `#31 ichor-brand`.

---

## 4. Plan for 480 Beings (Without Losing Sculptural Craft)

Naive Cartesian head+eye+crown+jaw assembly produced the "flat filter" look rejected in Round 1. Scaling to **480 beings** keeps the Round 2 sculptural standard by organizing around **archetype families with bespoke plane-lit variants**:

1. **40 Sculpted Base Archetypes** (20 human/masked + 20 monster/abstract — extending the 24 above with 16 more distinct silhouettes: `valkyrie`, `executioner`, `bishop`, `oracle-twin`, `harlequin`, `inquisitor`, `iron-maiden`, `sentinel`, `jackal`, `seraph`, `wyvern`, `arachnid`, `wendingo`, `boar`, `owl-king`, `leviathan`).
2. **4 Structural Variants per Archetype** (drawn with matched wandering light planes, never slapped-on parts):
   - Crown / crest variation (bare, broken/asymmetric, horned/spired, veiled/plumed)
   - Jaw / mask variation (bare, barred/portcullis, stitched/scarred, tusked/beaked)
3. **3 Material Finishes per Variant** (`silver`, `split`, `crimson`) with bespoke war-paint / tear / crack / lacquer plane assignments (`40 × 4 × 3 = 480` curated beings).
4. **Selection Gate (Mandatory for Every Batch of 40)**:
   - Run the automated `24×24` mono Chromium pixel audit: reject any candidate exceeding `78%` IoU with an existing roster member or falling outside `20%–33%` ink weight.
   - Run a blind `24 px` sheet with reference game emblems and perform **two 3-weakest replacement cycles** per batch of 24 before locking.
5. **Bundle & Lazy-Loading**:
   - Store the 24 core archetypes in `src/web/game/sigil/being.ts` (~12 KB gzipped).
   - Split the remaining 456 into 19 lazy-loaded archetype-pack chunks (`src/web/game/sigil/packs/*.ts`, ~10 KB each), loaded on demand only when a Leader uses that archetype or the gallery opens.
