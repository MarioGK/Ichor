# Ichor quest sigils

A quest keeps its saved subject, act and ground as it moves through the game. The frame shows the current state. The sidebar, map, board, chat and quest page use the same [renderer](../../src/web/game/sigil/quest.ts).

## 1. Pixel grid and sizing

| Rule | Standard |
|---|---|
| Source | Keep the SVG view box at `0 0 64 64` and draw the subject inside `12..52`. Existing socket positions and saved choices stay valid. |
| Sprite grid | [The path converter](../../src/web/game/sigil/quest-pixels.ts) follows each edge through the centres of 32 rows. Each cell spans two source units. It reuses the same stepped contours for the subject, action and mask. |
| Path commands | Use explicit absolute `M`, `H`, `V`, `L` and `Z` commands. The quill also uses `C`. Keep strokes and gaps at least three units wide so they survive at 20 px. |
| Rendering | Set `shape-rendering="crispEdges"` on the SVG. Use solid colours. Keep gold for owner actions, and leave out gradients, filters, drop shadows, text and emoji. |
| Budget | A solo subject has 2–8 facets and fits in 1.2 KB. |

The `size` argument to `questSigil` selects the scale and detail.

- **Up to 28 px** uses a three-unit rim and a larger subject. Each action has one main visual cue. The Angel’s frame keeps its bright edge and drops the four notches.
- **Above 28 px or when omitted** uses a four-unit rim with the full action, including masks and secondary facets where needed. The Important quests panel uses this tier at 36 px.

| State | Frame |
|---|---|
| Planned | Muted, dashed edge |
| Building | Light upper edge, shaded lower edge and two red corner marks |
| Angel review | Bright silver edge with four red notches at full size |
| Live | Solid crimson edge around a dark red plate |

## 2. Subject design

Choose a silhouette that reads at 20 px without a label. Use the materials and shapes of Ichor’s world to represent familiar tools.

- A phone (`slate`) is a chamfered obsidian scrying-slab with blade-notched corners.
- A mirror (`mirror`) is a horned gothic scrying glass on an altar foot.
- A magnifier (`lens`) is a notched blood-glass oculus on a dagger hilt.
- A chest (`vault`) is a gabled iron reliquary coffer with a diamond blood-lock.
- A scroll (`scroll`) has spiked iron scroll-rods and rune-carved vellum.

### Upper-left light and colour

Each facet declares one of seven tokens. The renderer supplies the colour for the quest state.

| Token | Role | Building | Planned | Silhouette test |
|---|---|---|---|---|
| `hi` | Upper-left silver | `#fff4ee` | `#b8adbf` | `#08090c` |
| `mid` | Silver body | `#b8adbf` | `#87788d` | `#08090c` |
| `lo` | Lower-right shadow | `#685873` | `#574c62` | `#08090c` |
| `void` | Cutout | `#100d15` | `#100d15` | `#ffffff` |
| `aHi` | Red highlight | `#ff4865` | `#958498` | `#08090c` |
| `aMid` | Red shadow | `#ba2048` | `#685873` | `#08090c` |
| `aLo` | Deep red recess | `#741735` | `#493d52` | `#08090c` |

---

## 3. Subject form, sockets and optional `forgePart`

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

### Drawing subjects

1. Match each mask to the shape of its cut. A rectangular mask flattens the peaks of a crown.
2. For `ward`, scale the whole subject first and wrap the guard around it. Leave room for lens handles, anvil feet and seal ribbons.
3. For `mend`, join the red repair to the original silhouette across a narrow seam. At full size, use two silver stitches to show where the parts meet.
4. For `shift`, show the old position at 32% opacity behind the new one. Move the bright subject forward with a red chevron.
5. For `surge`, lean the subject forward and draw its wake behind the left edge. Keep the subject in one piece.
6. Reserve the red slash in `sever` for removing, disabling or silencing something.
7. Keep the 48 core drawings in `subjects.ts`. Load the 33 drawings in `subjects-a.ts` and 30 in `subjects-b.ts` on demand with `ensureSubjects(ids)`.

---

## 4. The 16 actions

| Act | Plain meaning | How it morphs by Subject `form` |
|---|---|---|
| `forge` | Make new / build | Uses bespoke `forgePart` when set; else grows upper-right red corner (`flat`), red cathedral crest (`standing`/`open`), upper-right red arc (`round`), or red spear-tip (`long`). |
| `mend` | Repair / fix / heal | A red shard fills the lower right of the subject, or the lower shaft of a long object. |
| `surge` | Speed up / optimize | A short wake trails a tilted object. Long shafts lean 12° and round objects leave a plume. |
| `ward` | Protect / guard / verify | Armored top+bottom caps (`flat`), twin bastion wing-jaws under `base` (`standing`/`open`), twin perimeter crescent jaws (`round`), or twin vertical scabbard-rails (`long`). |
| `bind` | Connect / link / sync | Horizontal conduit clasps biting `flankL`/`flankR` to Ground walls; adds wrapped shaft collar on `long`. |
| `sever` | Take away ONLY | A stepped red slash crosses the heart socket. The sign of `cutAngle` flips it vertically on the sprite grid. |
| `seek` | Find / show / inspect | 4 cardinal crosshair needles on `round`; 4 corner sight-brackets on angular forms + pierced `heart` diamond. |
| `shift` | Replace / rename / move | Ghosted shadow-steel echo + masked arterial step-wedge (diagonal `↗` on `flat`/`long`, horizontal `→` on `standing`/`round`/`open`). |
| `polish` | Clean / refine / clarify | Razor 4-point whetstone corner-glint + honed upper-left bevel (spine gleam on `long`, crescent rim on `round`, L-bevel on angular forms). |
| `split` | Divide / branch / shard | Vertical crimson wedge driving through `heart`, physically parting left and right masked halves apart (`±2.8 u`). |
| `merge` | Join / unify / converge | Opposing left & right arterial anvil-wedges pressing inward into a glowing vertical center fusion seam. |
| `wake` | Trigger / automate | Tight-masked arterial lightning-needle striking `crown` + ignited `heart` diamond. |
| `teach` | Explain / guide / doc | Three crisp arterial illumination beams rising from top (`flat`/`standing`/`round`), or twin flanking beams (`open`/`long`). |
| `grow` | Scale / expand / multiply | Twin stepped rising arterial expansion chevrons (`flat`/`standing`/`open`), four outward diagonal fangs (`round`), or ascending upper-shaft wings (`long`). |
| `weigh` | Compare / evaluate | A balance beam supports the subject over a fulcrum with a diamond at each end. |
| `seal` | Confirm / sign | A red wax seal closes the lower edge or wraps around a shaft. |

---

## 5. The 6 Shipped Grounds & Optical Seats

| Ground | Silhouette | Quest kind | Full seat / scale | Micro seat / scale |
|---|---|---|---|---|
| `tile` | Square with stepped corners | Small single-task quest | `(32, 32)` / `0.92` | `(32, 32)` / `1.04` |
| `hex` | Hexagon with a stepped roof | System, engine, infra, multi-part | `(32, 32)` / `0.90` | `(32, 32)` / `1.00` |
| `shield` | Shield with a tapered base | Core UX, safety, owner feature | `(32, 30.5)` / `0.88` (`wardPinch: 3.2`) | `(32, 30.5)` / `0.98` |
| `crest` | Crest with raised corners | Flagship / identity milestone | `(32, 33)` / `0.90` | `(32, 33)` / `1.00` |
| `diamond` | Diamond with four short flat tips | Research, review, audit, spike | `(32, 32)` / `0.78` (`wardPinch: 4`) | `(32, 32)` / `0.88` |
| `arch` | Arch with a stepped peak | Shared space, Rooms, team, guests | `(32, 35)` / `0.89` | `(32, 35)` / `0.99` |

---

## 6. Choosing a Sigil & Handover Checklist

- **Planned quests (Leader):** Leader reads `LEADER_CATALOGUE` (under 3,000 characters) and outputs `{ subject, act, ground }`, checked by `validateSigilChoice()`.
- **Fallback without Leader choice:** `chooseFor(title, goal)` scores EN/PT/DE plain-word vocabularies with whole-word root deduplication, avoids `AVOIDED_PAIRS`, and returns `"none"` rather than guessing wrong.
- **Before merging any new piece from [`docs/sigils/plan.md`](plan.md):**
  1. Pass the 20 px black-on-white silhouette test (`theme: "silhouette"`).
  2. Render against all 16 acts and all 6 grounds in Chromium at `20` (micro), `32`, `64`, and `152 px` on dark & light and visually inspect every cell.
  3. Add EN, PT, and DE `near` words to `catalogue.ts` and keep `LEADER_CATALOGUE.length < 3000`.
  4. Run `bun deploy/tests/quest-sigils.ts` and `bun run check`. The [sigil test](../../deploy/tests/quest-sigils.ts) covers the 10,656 combinations of 111 subjects, 16 actions and six grounds. It checks stepped edges, state changes, lazy packs, shape and byte budgets, `chooseFor`, and a two-millisecond budget for 60 sigils.
