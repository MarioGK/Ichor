# Ichor Quest Sigil Grammar

A quest sigil is not an illustration and not an icon with a corner badge. It is a **forged compositional emblem** built from four layers that lock together as a single piece:

```
SIGIL = GROUND (plate) + SUBJECT (steel noun) + ACT (arterial verb) + STATE (app overlay)
```

Every piece must sit beside Ichor's brand mark (`src/web/brand/icon.svg`) as if cut by the same hand.

---

## 1. The Canvas, Grid, and Budgets

| Rule | Standard |
|---|---|
| Coordinate grid | `viewBox="0 0 64 64"`, points on whole or half units (`0.5` step). |
| Optical center | `(32, 32)` before Ground seating. |
| Subject safe box | Main mass inside `16..48` (`~28×28` core), optical area `~280–340 u²` so every subject carries equal visual weight. |
| Minimum feature width | `>= 2.5 u` (`>= 3 u` preferred) for solid strokes and negative cutouts so nothing collapses at `20 px`. |
| Shape & byte budget | At most **8 shapes** and **1.2 KB** per individual piece (Round 1 subjects use 4–6 paths and `<= 0.48 KB`). |
| Forbidden | Soft gradients, blurs, drop shadows, uniform-width line art, text, emoji, realistic detail, tiny dangling blood drops, and gold (`#f2b632`, reserved strictly for "owner must act"). |

---

## 2. Light, Facets, and Semantic Material Tokens

Light is **hard, directional, and always from the upper-left (`-45°`)**. Never draw soft outlines; define form by sharp faceted planes meeting at hard edges.

Pieces never hardcode hex colors. They declare one of **7 semantic tone tokens**, resolved at render time by `src/web/game/sigil/quest.ts`:

| Token | Meaning | Dark (`building`) | Light (`building`) | Planned (unlit) | Silhouette (`20 px` check) |
|---|---|---|---|---|---|
| `hi` | Lit forged silver (upper-left facet) | `#e9edf5` | `#e9edf5` | `#9aa3b2` | `#08090c` |
| `mid` | Neutral forged silver body | `#9aa3b2` | `#9aa3b2` | `#6c7484` | `#08090c` |
| `lo` | Shadow forged silver (lower-right) | `#565d6b` | `#565d6b` | `#424854` | `#08090c` |
| `void` | Carved negative cutout / cavity | `#08090c` | `#0d0f14` | `#08090c` | `#ffffff` |
| `aHi` | Lit arterial red (upper-left Act facet) | `#f0203a` | `#f0203a` | `#7d8696` | `#08090c` |
| `aMid` | Shadow arterial red (lower-right Act) | `#b3122a` | `#b3122a` | `#565d6b` | `#08090c` |
| `aLo` | Deep arterial recess | `#5c0a16` | `#5c0a16` | `#323742` | `#08090c` |

**Material law:** The Subject is **forged silver** (`hi` / `mid` / `lo` + `void`). The Act is **arterial red** (`aHi` / `aMid` / `aLo`). The Ground is **true black obsidian** (`#08090c` / `#0d0f14`) framed by a two-tone faceted steel bevel.

---

## 3. Subject Contract (Sockets)

Every Subject declares 7 geometric anchors so any Act can cut, grip, crown, cradle, or orbit it without floating or guessing:

```ts
interface SubjectSockets {
  heart: [number, number]   // Real structural mass center for mend, sever, seek pip
  crown: [number, number]   // Top crest where forge carves a notch and erupts
  flankL: [number, number]  // Left outer silhouette edge for surge, bind, ward
  flankR: [number, number]  // Right outer silhouette edge for bind, ward
  base: [number, number]    // Lowest mass point where ward cradles underneath
  span: [number, number]    // Tight half-extents [rx, ry] for seek and shift framing
  cutAngle?: number         // Cleavage angle for mend (default -35°); must cross the subject's grain
  mendOffset?: number       // Staple spacing from heart along cutAngle so both staples hit metal (default 5.2)
}
```

**Artist rules for sockets:**
1. `heart` must sit on solid mass (or centered across a ring where `mendOffset` reaches both ring walls, e.g. `lens` uses `mendOffset: 6.8`). Never place `heart` in an empty bottom doorway (`gate` places `heart` on the keystone arch at `[32, 23.5]`).
2. `cutAngle` must cross **perpendicular** to a diagonal subject's main axis (`chain` runs NE–SW so `cutAngle: 45`; `lens` handle runs NW–SE so `cutAngle: -45`).
3. `flankL` and `flankR` must lie on the actual silhouette edges near the subject's waist (`key` clamps onto the shaft collar `[27.5, 31]` and `[36.5, 31]`, not empty space beside the shaft).

---

## 4. Act Integration Law (Zero Corner Badges)

An Act is NEVER a small icon stamped in a corner. Every Act is a **physical operation** combining three tools:
1. **Subject micro-transform** (shift or gentle `0.78–0.86` scale) to create natural headroom, wake room, or cradle space inside every Ground.
2. **SVG `<mask>` negative-space carving** (pure `#000` cutouts on `#fff`, deterministic ID `qm-${subject}-${act}-${ground}` so 60 sigils on one page never collide) so crimson steel visibly bites into, notches, or cleaves the silver metal with a crisp `1.8–3.2 u` dark furrow.
3. **Arterial faceted geometry** (`aHi` upper-left + `aMid` lower-right) locking directly into the Subject's declared sockets.

### The 8 Round-1 Acts (Orthogonal Topologies)

| Act | Plain meaning | Physical operation on Subject | Topology |
|---|---|---|---|
| `forge` | Make new / build | Subject scales `0.84` and drops `+4.2 u`; V-notch carved at `crown`; 4-point crimson star erupts upward from the steel. | Top emergence (`↑`) |
| `mend` | Repair / fix / heal | `3.8 u` dark fracture slices across `heart` at `cutAngle`; twin crimson staples bridge perpendicular across the crack. | Diagonal suture (`╲` + staples) |
| `surge` | Speed up / optimize | Subject scales `0.85` and thrusts `+4.6 u` right; twin swept crimson wake-blades bite into the trailing `flankL`. | Left thrust (`→`) |
| `ward` | Protect / guard / verify | Subject scales `0.78` and lifts `-4.2 u` intact into twin forged crimson bastion jaws cradling `base` (echoes Ichor's brand wings). Mask is a thin halo ONLY along the blade edge — never amputate the subject. | Lower embrace (`⌣`) |
| `bind` | Connect / link / sync | Subject scales `0.86`; twin crimson conduit clasps bite `1.5 u` onto `flankL` and `flankR` and bridge straight to the Ground's inner walls. | Horizontal bridge (`↔`) |
| `sever` | Cut away / remove / prune | Long double-bevel crimson blade slices diagonally through a `6.4 u` dark furrow across `heart`, always opposing `mend`'s angle (`+42°` vs `-42°`). | Diagonal slash (`╱`) |
| `seek` | Find / search / inspect | Subject scales `0.84`; four inward crimson reticle corners frame `span` and a masked crimson diamond seats at `heart`. | Four corners + core (`◆`) |
| `shift` | Move / replace / rename / reset | Subject scales `0.80`; twin opposing forged crimson sickle-blades orbit clockwise around `span`. | Orbital swap (`↻`) |

---

## 5. Ground Contract (Plates & Optical Seats)

Every Ground plate encodes quest size or kind through a distinct outer silhouette inside `2..62`, a two-tone faceted outer bevel (`bevelHi` upper-left, `bevelLo` lower-right), and an obsidian interior (`inner`).

Crucially, each Ground declares its own **optical seat** `(seatX, seatY)`, **`scale`**, horizontal **`walls`** (for `bind`), optional **`wardPinch`** (for tapered bases like `shield`), and **contour-matched state paths** (`buildingTicks`, `judgeNotches`):

| Ground | Silhouette | Quest kind | Optical seat | Scale |
|---|---|---|---|---|
| `tile` | Compact chamfered square (`6..58`) | Small, surgical, single-task quest | `(32, 32)` | `0.94` |
| `hex` | Pointy-top hexagon (`3..61`) | System, engine, workflow, multi-part quest | `(32, 32)` | `0.93` |
| `shield` | Angular forged heater shield (`5..61`) | Core user-facing feature, UX, or safety guarantee | `(32, 28.5)` | `0.88` (`wardPinch: 2.8`) |
| `crest` | Stepped citadel medallion (`2..62`) | Flagship, milestone, or identity-defining quest | `(32, 32)` | `0.95` |

---

## 6. State Overlays (Drawn by the App)

States never alter the Subject or Act geometry; they transform the palette and the Ground's outer rim:

- **`planned`** (*Not yet lit*): Palette desaturates to muted pewter; solid bevel hides; outer contour renders as a `2 u` dashed steel rim (`5 3.5`).
- **`building`** (*Being built*): Live forged silver + arterial red; two `2.6 u` arterial forging ticks hug the Ground's exact upper-left and lower-right bevel corners.
- **`judge`** (*With the Judge*): High-contrast pure-silver outer trial rim (`#e9edf5` on dark, `#1c2029` on light) with four arterial-red inward cardinal trial notches biting the bevel (echoes the Blood Atlas Judge node).
- **`live`** (*Shipped & permanently lit*): Brightest silver + solid `2.4 u` arterial-red outer seal + deep crimson-lit obsidian interior (`#26070d`).

---

## 7. Honest Awkward Pairs & How the Grammar Avoids Them

All `16 × 8 × 4 = 512` combinations were rendered and visually inspected. Geometrically, **all 512 render cleanly without clipping, amputations, or unreadable collisions**. Five pairs are flagged in `AVOIDED_PAIRS` (`src/web/game/sigil/catalogue.ts`) because they double in meaning or tighten detail at `20 px`:

1. **`lens + seek`** (*semantic double*): Both say "search/inspect". Prefer the thing being searched + `seek` (e.g. `scroll + seek`), or `lens + forge/surge` when building or speeding up search itself.
2. **`chain + bind`** (*semantic double*): Both say "link together". Prefer the concrete items being connected (`gate + bind`, `voice + bind`), or `chain + ward/surge`.
3. **`blade + sever`** (*semantic double*): A blade cut by a blade repeats the cutting verb and narrows the vertical shaft. Prefer the target being cut + `sever` (`bell + sever`, `gate + sever`).
4. **`hourglass + surge`** (*semantic double*): Prefer the concrete thing sped up + `surge` (`blade + surge`, `anvil + surge`); reserve `hourglass + surge` only for timers/ETAs themselves.
5. **`eye + seek`** (*tight at 20 px*): The `seek` heart-pip replaces the eye's vertical slit; clear at `64 px`, tighter in `20 px` monochrome. Prefer `eye + forge/mend/shift` for media work.

`validateSigilChoice()` checks exact piece names, suggests nearest plain-word matches on typos, and returns a structured warning if a Leader picks an avoided pair.

---

## 8. Artist Verification Checklist (Required Before Shipping Any New Piece)

Before adding a Subject, Act, or Ground from [`docs/sigils/plan.md`](plan.md):

1. **Pure 20 px silhouette test**: Render Subject alone in `theme: "silhouette"` (`#08090c` on `#ffffff`) at `20 px`. Someone who does not know its name must recognize it immediately.
2. **Weight parity**: Place it beside `anvil`, `bell`, `map`, and `key` at `20 px` and `64 px`. Optical fill must match (`~280–340 u²`).
3. **Full matrix sweep**: Render the new piece against ALL existing Acts and ALL Grounds in headless Chromium (`20, 32, 64, 160 px` on dark `#08090c` and light `#f5f6f8`), inspect every cell visually, and tune sockets (`heart`, `flankL`, `flankR`, `cutAngle`, `mendOffset`) until zero collisions remain.
4. **Budget gate**: Verify `<= 8` shapes and `<= 1.2 KB` per piece, and confirm 60 composed sigils render in `< 2 ms`.
