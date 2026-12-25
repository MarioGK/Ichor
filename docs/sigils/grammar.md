# Ichor Quest Sigil Grammar (v2 — Handover Ready)

A quest sigil is not an illustration, not a generic app-store icon, and never an object with a badge stuck in a corner. It is a **forged compositional emblem** built from four layers that lock together as one piece:

```
SIGIL = GROUND (plate) + SUBJECT (forged steel noun) + ACT (morphology-driven arterial verb) + STATE (app overlay)
```

Every piece must sit beside Ichor's brand mark (`src/web/brand/icon.svg`) as if cut by the same hand.

---

## 1. The Canvas, Grid, Budgets, and Two-Tier Sizing

| Rule | Standard |
|---|---|
| Coordinate grid | `viewBox="0 0 64 64"`, points on whole or half units (`0.5` step). |
| Subject safe box | Expanded bold mass inside **`12..52`** (`~36–40 u` span) so subjects dominate the plate — never a frame with tiny dirt inside. |
| Minimum feature width | `>= 3 u` for solid bars and negative cutouts so nothing collapses at `20 px`. |
| Shape & byte budget | At most **8 shapes** and **1.2 KB** per solo piece (all 48 shipped subjects use **2–6 paths** and **`<= 0.54 KB`**). |
| Forbidden | Soft gradients, blurs, drop shadows, uniform-width outlines, text, emoji, tiny dangling drops, and gold (`#f2b632`, reserved strictly for "owner must act"). |

### Two-Tier Optical Sizing (Built into `questSigil`)
`questSigil(subject, act, ground, state, { size })` inspects `size` automatically:
- **Micro tier (`size <= 28 px`):** Ground bevel thins to a `1.8 u` border (`microInner`), the Subject enlarges (`microScale` `0.88–1.04`), and the Act reduces to **one bold arterial cut, edge, or forged part** (`>= 3.5 u` thick). Judge notches hide at `<= 28 px` so the bright silver rim stays crisp.
- **Full tier (`size >= 32 px` or omitted):** Full two-tone faceted Ground bevels, full morphology-driven Act with `<mask>` integration, and complete State rim.

---

## 2. World Character & Material Law

Do **not** draw generic UI-kit icons (flat iPhones, cartoon magnifying glasses, bubbly sparkles, scalloped retail badges). Translate every modern concept into Ichor's forged world — **cut blades, horned steel, obsidian blood-glass, altar silhouettes, chain, bone, and wax seals** — while keeping the silhouette **100% recognizable at 20 px without a label**:
- A phone (`slate`) is a chamfered obsidian scrying-slab with blade-notched corners.
- A mirror (`mirror`) is a horned gothic scrying glass on an altar foot.
- A magnifier (`lens`) is a notched blood-glass oculus on a dagger hilt.
- A chest (`vault`) is a gabled iron reliquary coffer with a diamond blood-lock.
- A scroll (`scroll`) has spiked iron scroll-rods and rune-carved vellum.

### Hard Upper-Left Light (`-45°`) & 7 Semantic Tokens
Pieces declare tone tokens, never hex codes:

| Token | Role | Dark (`building`) | Planned (unlit) | Silhouette (`20 px` test) |
|---|---|---|---|---|
| `hi` | Lit forged silver (upper-left) | `#e9edf5` | `#9aa3b2` | `#08090c` |
| `mid` | Neutral forged silver body | `#9aa3b2` | `#6c7484` | `#08090c` |
| `lo` | Shadow forged silver (lower-right) | `#565d6b` | `#424854` | `#08090c` |
| `void` | Carved negative cutout / cavity | `#08090c` | `#08090c` | `#ffffff` |
| `aHi` | Lit arterial red (upper-left Act) | `#f0203a` | `#7d8696` | `#08090c` |
| `aMid` | Shadow arterial red (lower-right Act) | `#b3122a` | `#565d6b` | `#08090c` |
| `aLo` | Deep arterial recess | `#5c0a16` | `#323742` | `#08090c` |

---

## 3. Subject Contract: `form` + `sockets` + Optional `forgePart`

Every Subject in `src/web/game/sigil/subjects.ts` declares its structural **`form`** so Acts adapt physically instead of repeating one stamp:

| `form` | Use for | Examples |
|---|---|---|
| `"flat"` | Slabs, pages, banners, tablets, frames | `map`, `scroll`, `slate`, `banner`, `canvas`, `tally`, `grid`, `window`, `book`, `tag`, `film` |
| `"standing"` | Upright monuments, vessels, pedestals, battlements | `anvil`, `bell`, `mirror`, `crown`, `vault`, `server`, `tray`, `crucible`, `seal`, `chronicle`, `prism`, `lock`, `wall`, `beacon`, `hand`, `heart` |
| `"round"` | Circular, radial, or ring forms | `lens`, `eye`, `mask`, `wheel`, `dial`, `coin` |
| `"open"` | Arches, chains, bridges, split or spanned forms | `voice`, `gate`, `chain`, `thread`, `chime`, `wing`, `bridge`, `dock`, `scale` |
| `"long"` | Tall slender shafts, weapons, needles | `blade`, `key`, `hourglass`, `quill`, `anchor`, `bolt` |

```ts
interface SubjectSockets {
  heart: [number, number]             // Real structural mass center (mend, sever, seek, wake)
  crown: [number, number]             // Top emergence point (forge, wake)
  flankL: [number, number]            // Left silhouette edge (surge, bind, ward, merge)
  flankR: [number, number]            // Right silhouette edge (bind, ward, merge)
  base: [number, number]              // Lowest anchor (ward cradle)
  span: [number, number]              // Tight half-extents [rx, ry]
  cutAngle?: number                   // Break angle perpendicular to grain (e.g. chain: 45, lens: -45)
  forgePart?: [string, string]        // Optional bespoke [aHi, aMid] missing piece grown in red metal by `forge`
}
```

**Lessons learned while drawing 48 subjects (follow strictly):**
1. **Never place a boxy `<rect>` mask over curved or pointed tops** (it chews a flat bite out of `mask` foreheads and `crown` peaks). Always match the `<mask>` polygon tightly to the cutting shape.
2. **Never let `ward` fill a solid lower mask** — it amputates `lens` handles, `anvil` feet, and `seal` ribbons. Scale the Subject intact (`0.80–0.86`) and wrap its contour cleanly.
3. **Keep `mend` whole again (never crossed out!):** never draw a straight diagonal slash or an X over the subject (that reads as `sever`/forbidden). Instead, render the repaired lower-right shard (or lower shaft on `long`) of the Subject's OWN silhouette in glowing arterial red metal set back flush across a fine `1.6 u` dark kintsugi seam, held by two small contour-following silver stitch-pins.
4. **Never make `shift` a circular arrow loop** — on rectangular subjects like `map` it reads as a browser refresh button. Use a `32%`-opacity steel afterimage + masked arterial displacement chevron stepping the bright subject forward.
5. **Keep `surge` crumb-free:** never mask-chop the left edge of a subject (it leaves detached silver crumbs on `anvil` and `blade`); shear gently (`skewX(-9)` or `+12°` on `long`) and place 1–2 bold arterial wake-cuts cleanly behind the left edge.
6. **Use `sever` ONLY for taking away / removing / silencing.** Everyone reads a diagonal red slash as "off / removed"; document and enforce this in `catalogue.ts`.
7. **Keep the first page light (lazy packs):** `subjects.ts` holds core 48; Artist A's 33 subjects live in `subjects-a.ts` and load on demand via `ensureSubjects(ids)`. Artist B plugs `subjects-b.ts` in via `registerSubjectPackLoader("b", names, () => import("./subjects-b.ts").then(m => m.SUBJECTS_B))`.

---

## 4. The 12 Shipped Acts (Morphology Summary)

| Act | Plain meaning | How it morphs by Subject `form` |
|---|---|---|
| `forge` | Make new / build | Uses bespoke `forgePart` when set; else grows upper-right red corner (`flat`), red cathedral crest (`standing`/`open`), upper-right red arc (`round`), or red spear-tip (`long`). |
| `mend` | Repair / fix / heal | Glowing arterial weld + heavy clamp across real break: diagonal kintsugi (`flat`/`standing`), tight ring splice (`round`), vertical cleft + horizontal bar (`open`), horizontal shaft splint (`long`). |
| `surge` | Speed up / optimize | Physically shears Subject (`skewX(-13)`) + trailing wake-blades (`flat`/`standing`/`open`), streams comet-plume (`round`), or cants shaft `+18°` with spine slipstream (`long`). |
| `ward` | Protect / guard / verify | Armored top+bottom caps (`flat`), twin bastion wing-jaws under `base` (`standing`/`open`), twin perimeter crescent jaws (`round`), or twin vertical scabbard-rails (`long`). |
| `bind` | Connect / link / sync | Horizontal conduit clasps biting `flankL`/`flankR` to Ground walls; adds wrapped shaft collar on `long`. |
| `sever` | Take away ONLY | Double-bevel arterial slash cleaving through a `6.6 u` dark furrow opposing `mend`'s angle. |
| `seek` | Find / show / inspect | 4 cardinal crosshair needles on `round`; 4 corner sight-brackets on angular forms + pierced `heart` diamond. |
| `shift` | Replace / rename / move | Ghosted shadow-steel echo + masked arterial step-wedge (diagonal `↗` on `flat`/`long`, horizontal `→` on `standing`/`round`/`open`). |
| `polish` | Clean / refine / clarify | Razor 4-point whetstone corner-glint + honed upper-left bevel (spine gleam on `long`, crescent rim on `round`, L-bevel on angular forms). |
| `split` | Divide / branch / shard | Vertical crimson wedge driving through `heart`, physically parting left and right masked halves apart (`±2.8 u`). |
| `merge` | Join / unify / converge | Opposing left & right arterial anvil-wedges pressing inward into a glowing vertical center fusion seam. |
| `wake` | Trigger / automate | Tight-masked arterial lightning-needle striking `crown` + ignited `heart` diamond. |
| `teach` | Explain / guide / doc | Three crisp arterial illumination beams rising from top (`flat`/`standing`/`round`), or twin flanking beams (`open`/`long`). |
| `grow` | Scale / expand / multiply | Twin stepped rising arterial expansion chevrons (`flat`/`standing`/`open`), four outward diagonal fangs (`round`), or ascending upper-shaft wings (`long`). |

---

## 5. The 6 Shipped Grounds & Optical Seats

| Ground | Silhouette | Quest kind | Full seat / scale | Micro seat / scale |
|---|---|---|---|---|
| `tile` | Compact chamfered square (`5..59`) | Small single-task quest | `(32, 32)` / `0.92` | `(32, 32)` / `1.04` |
| `hex` | Pointy-top Blood Atlas hexagon (`2.5..61.5`) | System, engine, infra, multi-part | `(32, 32)` / `0.90` | `(32, 32)` / `1.00` |
| `shield` | Forged heater shield (`4.5..61.5`) | Core UX, safety, owner feature | `(32, 30.5)` / `0.88` (`wardPinch: 3.2`) | `(32, 30.5)` / `0.98` |
| `crest` | Winged sovereign citadel honour-crest (`1.5..62.5`) | Flagship / identity milestone | `(32, 33)` / `0.90` | `(32, 33)` / `1.00` |
| `diamond` | Chamfered 4-point Blood Atlas lozenge (`2..62`) | Research, review, audit, spike | `(32, 32)` / `0.78` (`wardPinch: 4`) | `(32, 32)` / `0.88` |
| `arch` | Pointed gothic archway (`2.5..59`) | Shared space, Rooms, team, guests | `(32, 35)` / `0.89` | `(32, 35)` / `0.99` |

---

## 6. Choosing a Sigil & Handover Checklist

- **Planned quests (Leader):** Leader reads `LEADER_CATALOGUE` (`1,726` chars, `< 3,000` budget) and outputs `{ subject, act, ground }`, checked by `validateSigilChoice()`.
- **Fallback without Leader choice:** `chooseFor(title, goal)` scores EN/PT/DE plain-word vocabularies with whole-word root deduplication, avoids `AVOIDED_PAIRS`, and returns `"none"` rather than guessing wrong.
- **Before merging any new piece from [`docs/sigils/plan.md`](plan.md):**
  1. Pass the 20 px black-on-white silhouette test (`theme: "silhouette"`).
  2. Render against all 12 acts and all 6 grounds in Chromium at `20` (micro), `32`, `64`, and `152 px` on dark & light and visually inspect every cell.
  3. Add EN, PT, and DE `near` words to `catalogue.ts` and keep `LEADER_CATALOGUE.length < 3000`.
  4. Run `bun run check` (`deploy/tests/quest-sigils.ts` verifies shape/byte budgets, all combinations, `< 2 ms` for 60 sigils, and `chooseFor`).
