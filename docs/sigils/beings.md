# Ichor Leader Beings — Authoring Rules & Plan for 480

Leader and hero avatars are abstract, hard-faceted masks and heads — human, monstrous, or spectral, never realistic faces or people. They live in the same forge as the brand mark (`src/web/brand/icon.svg`): forged silver planes lit from the upper left, true-black sockets, and living arterial red eyes and veins.

Generator: `src/web/game/sigil/being.ts` (`beingSvg(being, level, state, options)` and `BEINGS`).
Contact sheets (PNG): `~/ichor/design/art/leaders/`.

---

## 1. Ten Craft Rules (For Every Artist)

1. **Grid & precision**: `viewBox="0 0 64 64"`. Every vertex sits on a whole or half unit (`0.5`). Keep primary silhouette inside `x ∈ [4, 60]`, `y ∈ [3, 60.5]`.
2. **Optical spine**: Symmetry axis at `x = 32`; optical eye center at `y = 27.5–33`.
3. **Hard upper-left key light (`315°`)**: Left facets catch `.ib-hi` (`#e9edf5`), secondary bevels take `.ib-mid` (`#9aa3b2`), right and lower planes drop to `.ib-lo` (`#565d6b`). Never use soft gradients, blur, drop shadows, or uniform-width outline strokes.
4. **Strict 7-colour palette**: `#08090c` (void), `#e9edf5` / `#9aa3b2` / `#565d6b` (forged silver), `#f0203a` / `#b3122a` / `#5c0a16` (arterial red). **Never use gold (`#f2b632`)** — gold means only "the owner must act."
5. **Shape & byte budget**: At most **6 `<path>` elements** at Lv 1–10 (**7** at Lv 20 / fighting with eye sparks), merged by tone class so seams never crack. Keep Lv 1–10 SVGs **≤ 1.2 KB** (Round 1 average: **946 B**, max **1,145 B**).
6. **Zero stray specks**: No tiny floating blood drops, pinholes, or `< 2.5 u` details that turn into dirt at 20 px.
7. **20 px silhouette test**: Fill solid black on white (`theme: "mono"`, with `.ib-v` and `.ib-e` punched out). Every head and every chosen being must read cleanly at 20 px and separate beside its neighbours at 24 px in one colour.
8. **Socket welding**: Crowns embed `2–5 u` inside the brow plane (`crownY`); jaws lock onto `(jawY, jawSpan)`; eyes carve their own fitted socket void unless the head already provides an interior abyss (`hood`). Nothing floats.
9. **State by eyes and light only**: `resting`, `working`, `fighting`, and `won` never change silhouette geometry — only palette values on `.ib-lo`, `.ib-mid`, `.ib-hi`, `.ib-b`, `.ib-e`, and `.ib-s`.
10. **Level adds presence, never replaces identity**: Lv 1 = carved mark, Lv 5 = arterial mark ignition, Lv 10 = welded interior cheek-veins + brow spark, Lv 20 = outer forged blade-flanks echoing `icon.svg`.

---

## 2. Grammar & Socket Contract

Every being is composed from six fields:

```
BEING = HEAD + EYES + CROWN + JAW + MOOD + ROLE (class mark)
```

### Shared Head Socket Interface

When authoring a new head, supply all 4 tone paths (`lo`, `mid`, `hi`, `voids`) plus exact anchor numbers:

| Field | Purpose | Range (64 grid) |
|---|---|---|
| `lo` | Complete outer shadow silhouette (prevents subpixel seam cracks) | `x: 7..57, y: 8..59` |
| `mid` | Secondary chiseled right/lower bevels | inside `lo` |
| `hi` | Upper-left hard-lit metal plane | left half of `lo` |
| `voids` | Head-specific cavities (nasal cleft, teeth notches, cowl abyss) | inside `lo` |
| `crownY`, `crownSpan` | Temple root height and half-width where crowns embed | `y: 12..17, span: 8..13` |
| `eyeY`, `eyeSpan` | Optical eye-line and half-spacing between twin eyes | `y: 27.5..33, span: 7.5..11` |
| `jawY`, `jawSpan` | Lower-face join height and half-width for masks/fangs/beards | `y: 42..44, span: 8.5..13` |
| `markY` | Forehead center for the class mark (auto-shifts when `eyes = three`) | `y: 13.5..20` |
| `veinX`, `wingX` | Interior cheek-vein half-span (Lv 10) and outer blade clearance (Lv 20) | `veinX: 11.5..16.5`, `wingX: 24..27` |
| `abyss` | `true` if head already carves a full interior face void (e.g. `hood`) | boolean |

### Tone Classes & CSS Live-Switching

Every generated `<svg>` bakes standalone `fill` attributes (so `<img>` and data URIs work with zero CSS) **and** carries semantic classes (`.ib-lo`, `.ib-mid`, `.ib-hi`, `.ib-v`, `.ib-b`, `.ib-e`, `.ib-s`) plus `data-being`, `data-lv`, and `data-state`. Because SVG presentation attributes have zero CSS specificity, the app can switch themes or states in CSS without re-rendering:

| Mode / State | `.ib-hi` | `.ib-mid` | `.ib-lo` | `.ib-v` | `.ib-b` | `.ib-e` | `.ib-s` |
|---|---|---|---|---|---|---|---|
| Dark · `working` | `#e9edf5` | `#9aa3b2` | `#565d6b` | `#08090c` | `#b3122a` | `#f0203a` | `none` |
| Dark · `resting` | `#9aa3b2` | `#565d6b` | `#565d6b` | `#08090c` | `#5c0a16` | `#5c0a16` | `none` |
| Dark · `fighting` | `#e9edf5` | `#9aa3b2` | `#5c0a16` | `#08090c` | `#f0203a` | `#f0203a` | `#e9edf5` |
| Dark · `won` | `#e9edf5` | `#e9edf5` | `#565d6b` | `#08090c` | `#f0203a` | `#e9edf5` | `#f0203a` |
| Light · `working` | `#9aa3b2` | `#565d6b` | `#08090c` | `#08090c` | `#b3122a` | `#f0203a` | `none` |
| Unlit (dormant) | `#9aa3b2` | `#565d6b` | `#565d6b` | `#08090c` | `#5c0a16` | `#5c0a16` | `none` |
| Mono (black on white) | `#08090c` | `#08090c` | `#08090c` | `#ffffff` | `#08090c` | `#ffffff` | `none` |

### Moods (Geometry Attitude)

- `calm`: symmetric, level almond/closed gaze.
- `sly`: narrow aperture with asymmetric outer lift (canted glance).
- `proud`: lifted outer brow angle and crisp vertical poise.
- `grim`: heavy inward-downward brow slant (fierce V-cut across bridge).
- `mad`: asymmetric aperture — one wide blazing eye, one narrow slash.
- `wise`: elevated calm arch or solemn closed/triad sight.

### Class Hints (Integrated Marks, Never Floating Icons)

Carved in `.ib-v` at Lv 1; ignited in arterial `.ib-b` at Lv 5+:

- **Smith**: forged anvil silhouette (wide horn top, pinched waist, heavy base).
- **Scout**: sharp upward speed chevron (`^`).
- **Healer**: bold arterial vessel cross (`+`).
- **Mason**: stepped keystone arch (`⊓`).
- **Seer**: tall vertical sight diamond (`♦`).
- **Warden**: heavy downward shield chevron (`v`).

---

## 3. Round 1 — 8 Heads & 24 Chosen Beings

Round 1 ships **8 heads** (`skull`, `hood`, `helm`, `beast`, `wraith`, `insect`, `bird`, `titan`), **6 eyes** (`one`, `two`, `three`, `slit`, `closed`, `burning`), **6 crowns** (`none`, `horns`, `antlers`, `halo`, `spikes`, `bloodhair`), and **5 jaws** (`none`, `fangs`, `visor`, `beard`, `sewn`), yielding **24 hand-curated beings** (3 per head, 4 per class, 4 per mood).

### Forbidden / Culled Combinations (Hard Rules Learned Visually)

Throw away anything that hides a head's defining contour or blurs at 24 px:

- **`bird` + `beard` / `visor` / `fangs`**: obscures the plunging raptor beak and collapses `bird` into a generic wide mask.
- **`insect` + `visor` / `beard`**: hides the open curved pincer mandibles that separate `insect` from `helm` and `bird`.
- **`wraith` + `beard`**: fills in the twin-blade forked chin.
- **`hood` + `antlers`**: thin tines tangle awkwardly with the pointed cowl peak.
- **Duplicate jaw+eye twins across similar heads** (e.g. `helm + slit + beard` beside `titan + slit + beard`): collapsed into one silhouette in 24 px mono; separated `Anvil` to `helm + one + beard`.
- **Floating Lv 10 temple triangles**: removed in favour of interior cheek-veins carved flush inside the mask planes.

### Blind Jury Sheet Key (`~/ichor/design/art/leaders/04-jury-blind.png`)

12 new beings mixed unlabelled with 6 legacy sigils (`01-fang`, `04-eye`, `05-chalice`, `10-key`, `27-antlers`, `36-tower`):

- New beings: `#01 marrow`, `#03 sable`, `#04 bramble`, `#06 veil`, `#07 vesper`, `#08 mantis`, `#10 bastion`, `#11 ashcrown`, `#13 corvus`, `#15 shade`, `#16 fenris`, `#18 kestrel`.
- Legacy sigils: `#02 01-fang`, `#05 04-eye`, `#09 05-chalice`, `#12 10-key`, `#14 27-antlers`, `#17 36-tower`.

---

## 4. Plan for 480 Beings (10× Scale Without Quality Drop)

Do **not** dump raw Cartesian products into the app. To reach **~480 unmistakable, 10/10 beings**, expand the hand-drawn part library first so the candidate pool is ~4× larger than 480, then cull down to the best 480 by silhouette distance and human jury review.

### Target Part Counts

| Axis | Round 1 (Now) | Target for 480 | New Parts to Draw |
|---|---:|---:|---|
| **HEAD** | 8 | **20** | Add 12 distinct silhouettes: `oni`, `jackal`, `stag`, `golem`, `seraph`, `plague`, `cyclops`, `jester`, `serpent`, `moth`, `valkyrie`, `reliquary` |
| **EYES** | 6 | **10** | Add 4: `four` (arachnid cluster), `hollow` (deep shadow socket w/ pinpoint spark), `scar` (vertical slashed lid), `crescent` (upturned lunar arcs) |
| **CROWN** | 6 | **10** | Add 4: `crescent` (lunar horns), `laurel` (forged blade-wreath), `mitre` (tall split bishop-crest), `veins` (branching arterial roots) |
| **JAW / MASK** | 5 | **8** | Add 3: `grille` (vertical portcullis bars), `mandible` (outer side-pincers), `collar` (high flared gorget wings) |
| **MOOD** | 6 | **6** | Fixed (`calm`, `sly`, `proud`, `grim`, `mad`, `wise`) |
| **CLASS** | 6 | **6** | Fixed (`smith`, `scout`, `healer`, `mason`, `seer`, `warden`) |

### Combinatorial Math & Culling Funnel

1. **Raw visual space** (excluding mood & class): `20 heads × 10 eyes × 10 crowns × 8 jaws = 16,000` raw silhouettes.
2. **Compatibility matrix filter (~60% kept)**: Every head declares an explicit allow-list of compatible crowns and jaws (for example, `bird` and `plague` forbid `beard`/`visor`; `hood` forbids wide `antlers`; `moth` prefers `none`/`halo`/`crescent`). This removes ~6,400 clashing mixes immediately.
3. **Budget per head**: Target **24 chosen beings per head** (`20 heads × 24 = 480 beings`), evenly distributed across all 6 classes (`80` per class) and 6 moods (`80` per mood).
4. **Automated 24 px mono silhouette-distance gate**:
   - Rasterize candidate pool for each head at `24×24` in `mono` mode using headless Chromium (or a tiny canvas/bitmap rasterizer).
   - Compute pairwise Jaccard / Hamming distance on the `24×24` binary masks.
   - Reject any pair whose `24×24` mono overlap exceeds **88%** (too visually similar in a 1-colour list!).
   - Greedily select the top **36 farthest-apart candidates** per head.
5. **Artist Jury (36 → 24 per head)**:
   - Render the 36 candidates per head onto a contact sheet at `20 / 32 / 64 / 160 px` (dark, light, mono) and **look** at them.
   - Cut the weakest 12 (cluttered silhouettes, muddy inner voids, weak mood read, or parts that feel "pasted on").
   - Name the surviving 24, verify class-hint clarity at Lv 5, and lock them into the roster table.
6. **Runtime loading & size discipline**:
   - Never ship 480 static `.svg` files (`~450 KB`). Ship only the **part geometry table** (~12 KB gzipped for 20 heads + 10 eyes + 10 crowns + 8 jaws) and a compact 480-row **roster manifest** (~14 KB, lazy-loaded only when the roster picker or hero gallery opens).
   - `beingSvg()` stays pure, synchronous, zero-dependency, and generates any of the 480 beings on demand in `< 0.1 ms`.

### Parallel Artist Split (How 4 Artists Build the 480 Together)

- **Artist A (Human / Armored — 5 heads)**: `skull`, `hood`, `helm`, `valkyrie`, `reliquary` → 120 beings.
- **Artist B (Beasts / Predators — 5 heads)**: `beast`, `bird`, `jackal`, `stag`, `serpent` → 120 beings.
- **Artist C (Monsters / Carapace — 5 heads)**: `insect`, `oni`, `moth`, `plague`, `cyclops` → 120 beings.
- **Artist D (Abstract / Spectral — 5 heads)**: `wraith`, `titan`, `golem`, `seraph`, `jester` → 120 beings.

Every artist builds against the same `HeadGeometry` socket contract in `src/web/game/sigil/being.ts` and must pass the same blind 20 px jury sheet before merging.
