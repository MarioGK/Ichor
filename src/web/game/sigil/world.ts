/**
 * Ichor World Assets (lazy-loadable independently of initial shell):
 * - Boss Judge (128x128 hero art in waiting, fighting, beaten; 32px sign in ./icons.ts)
 * - 8 Empty Place vignettes (no-quests, all-done, nothing-needs-you, no-connection,
 *   first-start, no-result, archive, no-heroes)
 *
 * Pure functions returning minimal SVG strings. Zero DOM, React, gold, blur, or text.
 */

import { renderSvg, type Shape, type SigilOpts } from "./icons.ts"
import waiting from "./portraits/angel-waiting.png" with { type: "dataurl" }
import reviewing from "./portraits/angel-reviewing.png" with { type: "dataurl" }
import passed from "./portraits/angel-passed.png" with { type: "dataurl" }

export type { AngelState, JudgeState, SigilOpts, SigilTone } from "./icons.ts"
export { angelSign, judgeSign } from "./icons.ts"

// ============================================================================
// THE ANGEL OF JUDGEMENT — 256x256 Master & 128x128 Encounter Art
//    Exported as both `judge` / `judge256` (preserved names) and `angel` / `angel256`.
//    No bull horns — terrible and beautiful, direct kin of src/web/brand/icon.svg:
//    - 3 blade-wings per side (forged silver outside, arterial red inside)
//    - Broken-ring forged-steel halo standing behind a faceless lancet helm w/ eye slits
//    - Scales as arms, closed blade body
//    Silhouettes:
//    - waiting:  CLOSED DROP (folded blade-wing cloak, whole steel halo, level scales)
//    - fighting: WIDE STAR OF WINGS (6 curved blades open + red inside, burning halo, chest fire, swung scales)
//    - beaten:   LOW WIDE TRIANGLE (satisfied, kneeling frontal, wings lowered to ground,
//                bowed helm, level scales, intact halo ring resting in front, small ember)
// ============================================================================

const JUDGE_256_SHAPES: Record<"waiting" | "fighting" | "beaten", readonly Shape[]> = {
  // Waiting (AW1 + AW3): CLOSED DROP — whole forged steel broken-ring halo, sleek faceless helm,
  // level scales, 3 curved brand-kin blade-wings per side folded tightly around the blade body!
  waiting: [
    // Whole forged steel broken-ring halo behind the helm
    ["s1", "M121 10C82 14 58 44 62 78L76 74C73 48 92 26 121 23Z"],
    ["s2", "M135 10C174 14 198 44 194 78L180 74C183 48 164 26 135 23Z"],
    ["s3", "M135 10C174 14 198 44 194 78L185 75C188 49 169 25 135 18Z"],
    // Sleek faceless lancet helm (NO horns!) with true evenodd recessed visor
    ["s1", "M128 24L104 46L108 86L128 100L148 86L152 46ZM112 58L128 65L144 58L140 74L128 80L116 74Z", 1],
    ["s3", "M128 24L152 46L148 86L128 100V80L140 74L144 58L128 65Z"],
    // Cold dim eye slits inside dark visor
    ["r2", "M115 62L125 66V70L116 67Z M141 62L131 66V70L140 67Z"],
    // Level scales as arms across shoulders
    ["s1", "M22 104L58 94H198L234 104L198 112H58Z"],
    ["s3", "M58 104H234L198 112H58Z"],
    ["s2", "M40 114L24 152L40 166L56 152ZM40 130L32 149H48Z", 1],
    ["s3", "M216 114L200 152L216 166L232 152ZM216 130L208 149H224Z", 1],
    // Inner arterial glow sleeping strictly inside the folded blade-wing seams
    ["r2", "M128 114L88 164L128 242L168 164Z"],
    // 3 curved forged-silver blade-wings per side FOLDED tightly into a pure CLOSED DROP!
    ["s1", "M72 114C56 148 66 190 102 226L98 192C84 166 84 138 90 114Z M94 114C86 152 94 196 123 246V114Z"],
    ["s2", "M184 114C200 148 190 190 154 226L158 192C172 166 172 138 166 114Z M162 114C170 152 162 196 133 246V114Z"],
    ["s3", "M162 114C170 152 162 196 133 246V208C152 178 158 146 154 114Z"],
  ],

  // Fighting (AF4 + AF5): WIDE STAR OF WINGS — same broken-ring halo BURNING RED,
  // 3 sweeping curved brand-kin blade-wings per side wide open w/ red inside (all 6 tips break free!),
  // fire roaring in chest, scales swung as weapons, bowed faceless helm w/ 2 burning slits!
  fighting: [
    // Same broken-ring halo BURNING BRIGHT RED behind the bowed helm!
    ["r1", "M120 6C74 10 46 44 52 84L68 78C64 48 86 24 120 20Z M136 6C182 10 210 44 204 84L188 78C192 48 170 24 136 20Z"],
    // Roaring arterial fire in chest + red inner blade-wing linings (recessed so all 6 silver tips pierce into a star!)
    ["r1", "M128 112L90 168L110 218L128 248L146 218L166 168Z"],
    ["r2", "M98 110L34 74L50 112L94 126Z M158 110L222 74L206 112L162 126Z M98 144L44 186L72 198L108 162Z M158 144L212 186L184 198L148 162Z"],
    // 3 colossal sweeping curved brand-kin forged-silver blade-wings per side filling the square!
    ["s1", "M98 100C58 74 28 40 12 10C16 56 44 94 94 120Z M94 126C50 122 18 134 4 152C38 156 70 152 100 142Z M104 152C70 176 46 212 38 246C72 224 96 196 116 168Z"],
    ["s2", "M158 100C198 74 228 40 244 10C240 56 212 94 162 120Z M162 126C206 122 238 134 252 152C218 156 186 152 156 142Z M152 152C186 176 210 212 218 246C184 224 160 196 140 168Z"],
    ["s3", "M244 10C240 56 212 94 162 120L168 108C208 82 230 48 244 10Z M252 152C218 156 186 152 156 142L160 134C192 140 222 142 252 152Z"],
    // Swung tilted weaponized scale-arms slashing across the star!
    ["s1", "M14 116L242 70L238 86L18 130Z"],
    ["s3", "M128 93L242 70L238 86L128 108Z"],
    ["s2", "M26 128L8 160L26 176L44 158ZM26 142L18 156H34Z", 1],
    ["s3", "M230 84L212 116L230 132L248 114ZM230 98L222 112H238Z", 1],
    // Same faceless helm BOWED FORWARD with TWO BURNING ARTERIAL SLITS glaring at you!
    ["s1", "M128 30L94 54L102 108L128 126L154 108L162 54ZM104 68L128 82L152 68L145 98L128 108L111 98Z", 1],
    ["s3", "M128 30L162 54L154 108L128 126V108L145 98L152 68L128 82Z"],
    ["r1", "M108 75L124 84V93L111 85Z M148 75L132 84V93L145 85Z"],
  ],

  // Beaten / Satisfied (AB4 refined): LOW WIDE TRIANGLE — not broken, satisfied!
  // Kneels frontal on one knee, 3 blade-wings per side lowered gracefully to the ground around him,
  // head bowed, scales level & clear, intact forged halo resting as a ring IN FRONT OF HIM, small ember!
  beaten: [
    // 3 curved blade-wings per side lowered smoothly to the earth forming a pure LOW WIDE TRIANGLE!
    ["s1", "M102 82C62 110 34 156 14 210H42C58 170 78 130 108 106Z M98 118C70 144 52 176 48 210H74C80 182 92 152 108 132Z M102 152L82 210H102L116 164Z"],
    ["s2", "M154 82C194 110 222 156 242 210H214C198 170 178 130 148 106Z M158 118C186 144 204 176 208 210H182C176 182 164 152 148 132Z M154 152L174 210H154L140 164Z"],
    ["s3", "M154 82C194 110 222 156 242 210H222C204 170 184 130 154 106Z"],
    // Kneeling frontal chest & bent knee + small quiet ember
    ["s2", "M104 158H124V210H100Z"],
    ["s3", "M132 158H152L156 210H132Z"],
    ["r2", "M125 168H131V186L128 192L125 186Z"],
    // Level scales resting calm & clear across his lowered shoulders (pans hang cleanly outside upper wing slope!)
    ["s1", "M14 132L56 124H200L242 132L200 140H56Z"],
    ["s3", "M56 132H242L200 140H56Z"],
    ["s2", "M28 142L14 170L28 182L42 170ZM28 153L22 167H34Z", 1],
    ["s3", "M228 142L214 170L228 182L242 170ZM228 153L222 167H234Z", 1],
    // Same faceless helm BOWED SOLEMNLY (thin dim eye line — satisfied, grants passage!)
    ["s1", "M128 84L104 104L108 144L128 158L148 144L152 104ZM112 122L128 130L144 122L140 136L128 142L116 136Z", 1],
    ["s3", "M128 84L152 104L148 144L128 158V142L140 136L144 122L128 130Z"],
    ["r2", "M115 126L125 130V132.5L116 129Z M141 126L131 130V132.5L140 129Z"],
    // Same broken-ring forged halo resting INTACT as a flat ring on the ground IN FRONT OF HIM!
    ["s1", "M120 206C76 207 46 216 46 227C46 238 78 247 128 247C178 247 210 238 210 227C210 216 180 207 136 206V214C170 215 192 221 192 227C192 233 164 239 128 239C92 239 64 233 64 227C64 221 86 215 120 214Z"],
    ["s3", "M136 206C180 207 210 216 210 227C210 238 178 247 128 247V239C164 239 192 233 192 227C192 221 170 215 136 214Z"],
  ],
}

// One 128px master at both sizes. Keep the vector silhouettes for print, mono and
// server rendering where an unbundled asset import is a path instead of image data.
const portraits = { waiting, fighting: reviewing, beaten: passed }
function angelPortrait(state: keyof typeof portraits, size: 128 | 256, opts?: SigilOpts) {
  const data = portraits[state]
  if ((opts?.tone && opts.tone !== "dark") || !data.startsWith("data:image/png;base64,")) return
  const frame = renderSvg(`0 0 ${size} ${size}`, [], opts)
  const dim = opts?.active === false ? ' style="filter:grayscale(1)"' : ""
  const sampling = opts?.size && opts.size < 128 ? "" : ' image-rendering="pixelated"'
  return frame.replace("</svg>", `<image width="${size}" height="${size}"${sampling}${dim} href="${data}"/></svg>`)
}

/** Renders the large Angel of Judgement illustration (waiting, fighting, or beaten). */
export function judge256(state: "waiting" | "fighting" | "beaten", opts?: SigilOpts): string {
  return angelPortrait(state, 256, opts) ?? renderSvg("0 0 256 256", JUDGE_256_SHAPES[state], opts)
}

/** Alias of `judge256` for the Angel of Judgement. */
export const angel256 = judge256

// 128x128 encounter art (cleanly simplified half-scale coordinates from the 256px master)
function scalePathHalf(d: string): string {
  return d.replace(/-?\d+(?:\.\d+)?/g, (num) => {
    const half = Math.round((Number(num) / 2) * 2) / 2
    return String(half)
  })
}

const JUDGE_128_SHAPES: Record<"waiting" | "fighting" | "beaten", readonly Shape[]> = {
  waiting:  JUDGE_256_SHAPES.waiting.map(([f, d, eo]) => eo ? [f, scalePathHalf(d), eo] : [f, scalePathHalf(d)]),
  fighting: JUDGE_256_SHAPES.fighting.map(([f, d, eo]) => eo ? [f, scalePathHalf(d), eo] : [f, scalePathHalf(d)]),
  beaten:   JUDGE_256_SHAPES.beaten.map(([f, d, eo]) => eo ? [f, scalePathHalf(d), eo] : [f, scalePathHalf(d)]),
}

/** Renders the 128x128 Angel of Judgement encounter art (waiting, fighting, or beaten). */
export function judge(state: "waiting" | "fighting" | "beaten", opts?: SigilOpts): string {
  return angelPortrait(state, 128, opts) ?? renderSvg("0 0 128 128", JUDGE_128_SHAPES[state], opts)
}

/** Alias of `judge` for the Angel of Judgement. */
export const angel = judge

// ============================================================================
// EMPTY PLACE SCENES — All 8 Vignettes (160x96, zero text, zero gold)
//    Each says in one look what state the place is in & what one can do there.
// ============================================================================

export type EmptySceneName =
  | "no-quests" | "all-done" | "nothing-needs-you" | "no-connection"
  | "first-start" | "no-result" | "archive" | "no-heroes"

const EMPTY_SCENE_SHAPES: Record<EmptySceneName, readonly Shape[]> = {
  // 1. No quests: open frame + waiting central socket + descending arterial wish-spark
  "no-quests": [
    ["s3", "M10 66L34 50H126L150 66L126 84H34ZM36 56L22 66L36 78H124L138 66L124 56Z", 1],
    ["s2", "M24 64H54V68H24Z M106 64H136V68H106Z"],
    ["s1", "M80 54L62 66L80 78L98 66ZM80 59L70 66L80 73L90 66Z", 1],
    ["s1", "M76 8H84V21L80 26L76 21Z M69 18L73 14L80 21L87 14L91 18L80 29Z"],
    ["r1", "M80 31L71 43L80 55Z"],
    ["r2", "M80 31L89 43L80 55Z"],
  ],

  // 2. All done: quiet victor's pedestal crowned by a lit four-point beacon star & twin wings
  "all-done": [
    ["s3", "M24 80L38 72H122L136 80V86H24Z"],
    ["s2", "M44 64H116L122 72H38Z"],
    // Swept victory wreath wings
    ["s1", "M42 54C36 42 40 28 52 20L56 26C47 32 45 42 50 50L64 56L60 62C49 61 44 58 42 54Z"],
    ["s2", "M118 54C124 42 120 28 108 20L104 26C113 32 115 42 110 50L96 56L100 62C111 61 116 58 118 54Z"],
    // Radiant completion star & forged checkmark resting above
    ["s1", "M80 12L74 28L58 34L74 40L80 56L86 40L102 34L86 28Z"],
    ["r1", "M80 24L72 34L80 44L88 34Z"],
  ],

  // 3. Nothing needs you: perfectly level forged balance scales resting calm & steady on a plinth
  "nothing-needs-you": [
    ["s3", "M26 80L38 74H122L134 80V86H26Z"],
    // Upright center pillar
    ["s1", "M77 18H83V74H77Z"],
    // Perfectly horizontal balanced beam
    ["s1", "M36 28L44 24H116L124 28L116 32H44Z"],
    // Twin symmetrical level resting pans
    ["s2", "M48 33L36 53L42 62H54L60 53ZM48 41L42 52H54Z", 1],
    ["s2", "M112 33L100 53L106 62H118L124 53ZM112 41L106 52H118Z", 1],
    // Calm quiet fulcrum bar (soft deep arterial equilibrium)
    ["r2", "M74 24H86V32H74Z"],
  ],

  // 4. No connection: severed forged bridge/vein ends facing an open dark chasm
  "no-connection": [
    // Left broken bridge span jutting into void
    ["s1", "M12 44H64L56 54L62 64H12V54H24V44Z"],
    ["s3", "M12 58H60L54 68H22V82H12Z"],
    // Right broken bridge span facing back across empty chasm
    ["s2", "M148 44H96L104 54L98 64H148V54H136V44Z"],
    ["s3", "M148 58H100L106 68H138V82H148Z"],
    // Severed jagged break bolt floating dark & severed in the middle void
    ["r1", "M76 22L84 22L77 36L85 36L73 54L77 41L70 41Z"],
    ["s3", "M68 74H92V78H68Z"],
  ],

  // 5. First start: young unlit Outpost Keep with true evenodd doorway cutout & bright arterial ignition spark
  "first-start": [
    ["s3", "M24 82L42 74H118L136 82L124 88H36Z"],
    ["s2", "M54 74V46L66 38H80V54L74 60V74Z M70 38V28L80 18V38Z"],
    ["s3", "M80 38H94L106 46V74H86V60L80 54Z M80 18L90 28V38H80Z"],
    ["s3", "M40 74V60L54 54V74Z M120 74V60L106 54V74Z"],
    ["r1", "M80 4L73 14L80 22L87 14Z M64 14L70 11L72 16Z M96 14L90 11L88 16Z"],
  ],

  // 6. No result: forged octagonal search lens hovering over empty grid bars with hollow center
  "no-result": [
    // Faint empty result rows beneath
    ["s3", "M18 32H54V37H18Z M18 46H48V51H18Z M18 60H58V65H18Z M112 32H142V37H112Z M116 46H142V51H116Z"],
    // Large forged octagonal magnifying lens centered on an empty hollow void
    ["s1", "M68 18H92L104 30V54L92 66H68L56 54V30ZM72 25L63 34V50L72 59H88L97 50V34L88 25Z", 1],
    ["s2", "M96 60L116 80L109 87L89 67Z"],
    // Subtle slashed empty bar inside the lens
    ["s3", "M71 40H89V44H71Z"],
  ],

  // 7. Archive: sealed beveled obsidian iron vault-coffer resting safe with hinged clasp
  "archive": [
    // Vault base shelf
    ["s3", "M22 82H138V88H22Z"],
    // Heavy beveled iron coffer lid (upper-left lit!)
    ["s1", "M36 26L46 18H114L124 26V40H36Z"],
    ["s2", "M36 35H124V40H36Z"],
    // Coffer body with recessed front panel
    ["s2", "M40 43H120V80H40ZM50 52V71H110V52Z", 1],
    ["s3", "M92 43H120V80H92ZM92 52V71H110V52Z", 1],
    // Forged silver lock clasp centered on seam (calm, safe, recoverable)
    ["s1", "M72 34H88V52L80 58L72 52ZM77 40V48H83V40Z", 1],
  ],

  // 8. No heroes: three forged hall shield alcoves — silent flanks, waiting central summon throne
  "no-heroes": [
    ["s3", "M16 82L28 76H132L144 82V88H16Z"],
    ["s3", "M26 28H50V52C50 61 44 67 38 70C32 67 26 61 26 52ZM31 33V51C31 57 34 61 38 64C42 61 45 57 45 51V33Z", 1],
    ["s3", "M110 28H134V52C134 61 128 67 122 70C116 67 110 61 110 52ZM115 33V51C115 57 118 61 122 64C126 61 129 57 129 51V33Z", 1],
    ["s1", "M60 16H80V22H66V50C66 59 72 65 80 69V75C68 70 60 62 60 51Z"],
    ["s2", "M80 16H100V51C100 62 92 70 80 75V69C88 65 94 59 94 50V22H80Z"],
    ["s1", "M77 45H83V64L80 68L77 64Z"],
    ["r1", "M80 27L72 37L80 47Z"],
    ["r2", "M80 27L88 37L80 47Z"],
  ],
}

export const EMPTY_SCENE_NAMES = Object.keys(EMPTY_SCENE_SHAPES) as EmptySceneName[]

/** Renders one of the 8 Empty Place vignettes (160x96). */
export function emptyScene(kind: EmptySceneName, opts?: SigilOpts): string {
  return renderSvg("0 0 160 96", EMPTY_SCENE_SHAPES[kind], opts)
}
