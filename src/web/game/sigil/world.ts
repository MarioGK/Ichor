/**
 * Ichor World Assets (lazy-loadable independently of initial shell):
 * - All 8 Citadel stages (1..8) × 3 states (whole, cracked, night with lit windows)
 * - Boss Judge (128x128 hero art in waiting, fighting, beaten; 32px sign in ./icons.ts)
 * - Expanded Map Pieces (place in 5 sizes, 2 gates, road, dead-end, fog, finished-stretch,
 *   campaign-banner, bridge, shrine, rift) & 4 quiet engraved Map Grounds
 * - 8 Empty Place vignettes (no-quests, all-done, nothing-needs-you, no-connection,
 *   first-start, no-result, archive, no-heroes)
 *
 * Pure functions returning minimal SVG strings. Zero DOM, React, gold, blur, or text.
 */

import { PALETTES, renderSvg, type Shape, type SigilOpts, type SigilTone } from "./icons.ts"

export type { AngelState, JudgeState, SigilOpts, SigilTone } from "./icons.ts"
export { angelSign, judgeSign } from "./icons.ts"

// ============================================================================
// 1. THE CITADEL — All 8 Stages × 3 States (whole | cracked | night), 160x112
//    Each tower is independently faceted (lit left, shaded right).
//    Night drops towers to brooding shadow-steel with moonlit left rims and
//    blazing arterial windows showing agents actively forging inside.
// ============================================================================

export type CitadelStage = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8
export type CitadelState = "whole" | "cracked" | "night"

export const CITADEL_STAGES: readonly CitadelStage[] = [1, 2, 3, 4, 5, 6, 7, 8]
export const CITADEL_STATES: readonly CitadelState[] = ["whole", "cracked", "night"]

export const CITADEL_STAGE_NAMES: Record<CitadelStage, string> = {
  1: "Seed Keep",
  2: "Watch Keep",
  3: "Twin Bastion",
  4: "Horned Keep",
  5: "Buttressed Keep",
  6: "Outer Spires",
  7: "High Cathedral",
  8: "Sovereign Citadel",
}

// Night mode preserves full light-and-shadow tower faceting (no flat grey mass!):
// keeps crisp moonlit `s1` left facets, `s2` mid bevels, and `s3` deep shadows while
// lighting every keep & tower lancet window brightly in arterial crimson when agents work.
function toNight(whole: readonly Shape[], extraWindows: readonly Shape[]): Shape[] {
  const out: Shape[] = []
  for (let i = 0; i < whole.length; i++) {
    const [f, d, eo] = whole[i]!
    if (f === "r1" || f === "r2" || f === "r3") {
      out.push(["r1", d, eo])
    } else if (i <= 1 && f === "s2") {
      // Quiet the lower bedrock plinth lip at night so the moonlit towers & red windows lead
      out.push(["s3", d, eo])
    } else {
      // Preserve distinct tower s1 (moonlit left) / s2 (mid) / s3 (shadow right) planes!
      out.push([f, d, eo])
    }
  }
  return [...out, ...extraWindows]
}

const CITADEL_WHOLE: Record<CitadelStage, readonly Shape[]> = {
  // Stage 1 — Seed Keep: compact foundation plinth, squat central keep, stub spire
  1: [
    ["s3", "M38 98L50 90H110L122 98L114 104H46Z"],
    ["s2", "M48 92H80V98H42Z"],
    ["s1", "M56 90V52L65 44H80V90Z M70 44V34L80 22V44Z"],
    ["s3", "M80 44H95L104 52V90H80Z M80 22L90 34V44H80Z"],
    ["r1", "M80 70L73 79V90H80Z"],
    ["r2", "M80 70L87 79V90H80Z"],
  ],

  // Stage 2 — Watch Keep: taller keep + spire + low sloped flanking curtain skirts
  2: [
    ["s3", "M28 98L42 90H118L132 98L124 104H36Z"],
    ["s2", "M38 92H80V98H32Z M40 90V72L52 64V90Z"],
    ["s3", "M120 90V72L108 64V90Z"],
    ["s1", "M52 90V46L62 38H80V90Z M68 38V26L80 14V38Z"],
    ["s3", "M80 38H98L108 46V90H80Z M80 14L92 26V38H80Z"],
    ["r1", "M80 25L76 31L80 37Z M80 68L72 78V90H80Z"],
    ["r2", "M80 25L84 31L80 37Z M80 68L88 78V90H80Z"],
  ],

  // Stage 3 — Twin Bastion: two independently faceted inner bastion towers rise on either flank
  3: [
    ["s3", "M22 98L36 90H124L138 98L128 105H32Z"],
    ["s2", "M32 92H80V98H26Z"],
    ["s1", "M36 90V50L45 36V90Z"],
    ["s2", "M45 36L54 50V90H45Z M106 90V50L115 36V90Z"],
    ["s3", "M115 36L124 50V90H115Z M54 90V62L62 56V90Z M98 90V56L106 62V90Z"],
    ["s1", "M60 90V44L70 36V24L80 12V90Z"],
    ["s3", "M80 12L90 24V36L100 44V90H80Z"],
    ["r1", "M80 23L75.5 30L80 37Z M80 66L72 77V90H80Z"],
    ["r2", "M80 23L84.5 30L80 37Z M80 66L88 77V90H80Z"],
  ],

  // Stage 4 — Horned Keep (approved!): emerging twin swept forged-silver blade-horns!
  4: [
    ["s3", "M16 98L32 90H128L144 98L134 105H26Z"],
    ["s2", "M28 92H80V98H22Z"],
    ["s1", "M32 90V44L42 28V90Z"],
    ["s2", "M42 28L52 44V90H42Z M108 90V44L118 28V90Z"],
    ["s3", "M118 28L128 44V90H118Z M52 90V58L61 52V90Z M99 90V52L108 58V90Z"],
    ["s1", "M60 90V44L70 36V22L80 8V90Z"],
    ["s3", "M80 8L90 22V36L100 44V90H80Z"],
    ["s1", "M66 42C54 36 49 25 55 15C58 24 63 31 70 35Z"],
    ["s2", "M94 42C106 36 111 25 105 15C102 24 97 31 90 35Z"],
    ["r1", "M80 21L75 29L80 37Z M80 64L71 76V90H80Z M40 50H44V64H40Z"],
    ["r2", "M80 21L85 29L80 37Z M80 64L89 76V90H80Z M116 50H120V64H116Z"],
  ],

  // Stage 5 — Buttressed Keep: flying buttress arches + outer foundation piers expand footprint
  5: [
    ["s3", "M12 98L28 90H132L148 98L138 105H22Z"],
    ["s2", "M24 92H80V98H18Z"],
    ["s1", "M22 90V66L30 58V90Z M38 90V42L47 26V90Z"],
    ["s2", "M30 58L38 66V90H30Z M47 26L56 42V90H47Z M104 90V42L113 26V90Z M122 90V66L130 58V90Z"],
    ["s3", "M113 26L122 42V90H113Z M130 58L138 66V90H130Z M26 62L39 48V54L26 68Z M134 62L121 48V54L134 68Z"],
    ["s1", "M58 90V42L69 34V20L80 8V90Z"],
    ["s3", "M80 8L91 20V34L102 42V90H80Z"],
    ["s1", "M65 42C51 35 45 23 52 12C56 22 61 30 70 35Z"],
    ["s2", "M95 42C109 35 115 23 108 12C104 22 99 30 90 35Z"],
    ["r1", "M80 21L75 29L80 37Z M80 62L71 75V90H80Z M45 48H49V62H45Z"],
    ["r2", "M80 21L85 29L80 37Z M80 62L89 75V90H80Z M111 48H115V62H111Z"],
  ],

  // Stage 6 — Outer Spires: five-tower silhouette emerges with shorter outer towers (clear growth to 7 & 8!)
  6: [
    ["s3", "M10 99L24 90H136L150 99L140 106H20Z"],
    ["s2", "M22 92H80V99H16Z"],
    ["s1", "M18 90V60L25 48V90Z M42 90V40L50 26V90Z"],
    ["s2", "M25 48L32 60V90H25Z M50 26L58 40V90H50Z M102 90V40L110 26V90Z M128 90V60L135 48V90Z"],
    ["s3", "M110 26L118 40V90H110Z M135 48L142 60V90H135Z M32 90V70L42 60V90Z M128 90V70L118 60V90Z M32 64L43 52V58L32 70Z M128 64L117 52V58L128 70Z"],
    ["s1", "M58 90V42L69 33V20L80 9V90Z"],
    ["s3", "M80 9L91 20V33L102 42V90H80Z"],
    ["s1", "M65 44C51 37 45 24 52 13C56 23 61 31 70 35Z"],
    ["s2", "M95 44C109 37 115 24 108 13C104 23 99 31 90 35Z"],
    ["r1", "M80 21L74.5 30L80 39Z M80 62L71 75V90H80Z M48 48H52V64H48Z"],
    ["r2", "M80 21L85.5 30L80 39Z M80 62L89 75V90H80Z M108 48H112V64H108Z"],
  ],

  // Stage 7 — High Cathedral: tall outer spires with lit lancets, sweeping horns, taller spire
  7: [
    ["s3", "M6 99L22 90H138L154 99L144 106H16Z"],
    ["s2", "M18 92H80V99H12Z"],
    ["s1", "M14 90V52L23 36V90Z M43 90V38L51 22V90Z"],
    ["s2", "M23 36L32 52V90H23Z M51 22L59 38V90H51Z M101 90V38L109 22V90Z M128 90V52L137 36V90Z"],
    ["s3", "M109 22L117 38V90H109Z M137 36L146 52V90H137Z M32 90V66L43 54V90Z M128 90V66L117 54V90Z M32 62L44 48V54L32 68Z M128 62L116 48V54L128 68Z"],
    ["s1", "M59 90V40L69 31V18L80 6V90Z"],
    ["s3", "M80 6L91 18V31L101 40V90H80Z"],
    ["s1", "M64 45C47 37 41 21 48 8C52 20 59 29 69 35Z"],
    ["s2", "M96 45C113 37 119 21 112 8C108 20 101 29 91 35Z"],
    ["r1", "M80 20L73.5 31L80 42Z M80 60L70 74V90H80Z M49 48H53V65H49Z M21 58H25V72H21Z"],
    ["r2", "M80 20L86.5 31L80 42Z M80 60L90 74V90H80Z M107 48H111V65H107Z M135 58H139V72H135Z"],
  ],

  // Stage 8 — Sovereign Citadel: unmistakable final stage with wide outer barbicans, full sweeping sovereign wings & crowned apex!
  8: [
    ["s3", "M2 99L18 90H142L158 99L146 107H14Z"],
    ["s2", "M16 92H80V99H10Z"],
    // Outer barbican flank towers + tall five-spire skyline
    ["s1", "M6 90V68L13 58V90Z M18 90V50L26 30V90Z M44 90V36L52 18V90Z"],
    ["s2", "M26 30L34 50V90H26Z M52 18L60 36V90H52Z M100 90V36L108 18V90Z M126 90V50L134 30V90Z"],
    ["s3", "M108 18L116 36V90H108Z M134 30L142 50V90H134Z M154 90V68L147 58V90Z M34 90V64L44 52V90Z M34 60L45 45V51L34 66Z M126 90V64L116 52V90Z M126 60L115 45V51L126 66Z"],
    // Sovereign central cathedral & needle crown
    ["s1", "M60 90V39L70 29V15L80 2V90Z"],
    ["s3", "M80 2L90 15V29L100 39V90H80Z"],
    // Monumental sweeping sovereign forged-silver blade-wings (broadest & tallest!)
    ["s1", "M64 46C42 36 33 17 44 4C49 18 57 29 69 35Z"],
    ["s2", "M96 46C118 36 127 17 116 4C111 18 103 29 91 35Z"],
    // Arterial sovereign heart-crystal, grand portal, crowned wing-edge flares & full lancet array
    ["r1", "M80 18L72.5 31L80 44Z M80 58L69 73V90H80Z M50 46H54V66H50Z M24 56H28V72H24Z M10 73H13V84H10Z"],
    ["r2", "M80 18L87.5 31L80 44Z M80 58L91 73V90H80Z M106 46H110V66H106Z M132 56H136V72H132Z M147 73H150V84H147Z"],
  ],
}

// Night lit-window overlays (agents working inside the keep at night!)
const CITADEL_NIGHT_WINDOWS: Record<CitadelStage, readonly Shape[]> = {
  1: [["r1", "M65 56H69V66H65Z M91 56H95V66H91Z M78 33H82V42H78Z"]],
  2: [["r1", "M62 52H66V64H62Z M94 52H98V64H94Z M44 76H48V84H44Z M112 76H116V84H112Z"]],
  3: [["r1", "M43 54H47V66H43Z M113 54H117V66H113Z M66 48H70V60H66Z M90 48H94V60H90Z"]],
  4: [["r1", "M65 48H69V60H65Z M91 48H95V60H91Z M40 68H44V78H40Z M116 68H120V78H116Z"]],
  5: [["r1", "M64 46H68V58H64Z M92 46H96V58H92Z M28 70H32V80H28Z M128 70H132V80H128Z"]],
  6: [["r1", "M64 45H68V57H64Z M92 45H96V57H92Z M22 60H26V72H22Z M134 60H138V72H134Z"]],
  7: [["r1", "M65 44H69V56H65Z M91 44H95V56H91Z M49 70H53V80H49Z M107 70H111V80H107Z"]],
  8: [["r1", "M65 44H69V56H65Z M91 44H95V56H91Z M50 70H54V80H50Z M106 70H110V80H106Z M21 76H25V84H21Z M135 76H139V84H135Z"]],
}

// Cracked states for all 8 stages: left skyline stands whole; right flank/bastion/horn cleaved!
const CITADEL_CRACKED: Record<CitadelStage, readonly Shape[]> = {
  1: [
    ["s3", "M38 98L50 90H110L122 98L114 104H46Z"],
    ["s2", "M48 92H80V98H42Z"],
    ["s1", "M56 90V52L65 44H80V90Z M70 44V34L80 22V44Z"],
    ["s3", "M80 22L88 32L83 44H80Z M93 48L106 55L110 90H89L94 72L88 61Z"],
    ["r1", "M90 40L82 56L90 66L83 90H89L95 65L87 55L95 43Z"],
    ["r2", "M80 70L73 79V90H80Z"],
  ],
  2: [
    ["s3", "M28 98L42 90H118L132 98L124 104H36Z"],
    ["s2", "M38 92H80V98H32Z M40 90V72L52 64V90Z"],
    ["s1", "M52 90V46L62 38H80V90Z M68 38V26L80 14V38Z"],
    ["s3", "M80 14L90 25L84 38H80Z M95 44L109 52L114 90H89L95 72L88 61Z"],
    ["s2", "M115 74L125 78L122 90H113Z"],
    ["r1", "M92 36L82 54L91 65L83 90H89L96 64L87 53L97 39Z"],
    ["r2", "M80 68L72 78V90H80Z M80 25L76 31L80 37Z"],
  ],
  3: [
    ["s3", "M22 98L36 90H124L138 98L128 105H32Z"],
    ["s2", "M32 92H80V98H26Z M45 36L54 50V90H45Z"],
    ["s3", "M54 90V62L62 56V90Z"],
    ["s1", "M36 90V50L45 36V90Z M60 90V44L70 36V24L80 12V90Z"],
    ["s3", "M80 12L90 24V36L98 44V90H80Z M106 90V62L116 68L125 58V90Z"],
    ["s2", "M111 45L120 35L130 50L121 58L110 52Z"],
    ["r1", "M108 46L98 63L108 72L97 92H104L114 71L104 62L113 49Z"],
    ["r2", "M80 23L75.5 30L80 37L84.5 30Z M80 66L72 77V90H88V77Z"],
  ],
  4: [
    ["s3", "M16 98L32 90H128L144 98L134 105H26Z"],
    ["s2", "M28 92H80V98H22Z M42 28L52 44V90H42Z"],
    ["s3", "M52 90V58L61 52V90Z"],
    ["s1", "M32 90V44L42 28V90Z M60 90V44L70 36V22L80 8V90Z"],
    ["s1", "M66 42C54 36 49 25 55 15C58 24 63 31 70 35Z"],
    ["s3", "M80 8L90 22V36L98 44V90H80Z"],
    ["s2", "M94 42C100 39 103 34 104 28L98 31C96 34 93 36 90 36Z"],
    ["s3", "M108 90V60L117 66L128 56V90Z"],
    ["s2", "M114 40L124 27L134 45L125 54L113 48Z"],
    ["r1", "M110 42L99 61L109 70L98 92H105L115 69L105 60L115 46Z"],
    ["r2", "M80 21L75 29L80 37L85 29Z M80 64L71 76V90H89V76Z M40 50H44V64H40Z"],
  ],
  5: [
    ["s3", "M12 98L28 90H132L148 98L138 105H22Z"],
    ["s2", "M24 92H80V98H18Z M30 58L38 66V90H30Z M47 26L56 42V90H47Z"],
    ["s3", "M26 62L39 48V54L26 68Z"],
    ["s1", "M22 90V66L30 58V90Z M38 90V42L47 26V90Z M58 90V42L69 34V20L80 8V90Z"],
    ["s1", "M65 42C51 35 45 23 52 12C56 22 61 30 70 35Z"],
    ["s3", "M80 8L91 20V34L99 42V90H80Z M106 90V60L116 66L124 56V90Z M126 90V72L138 64V90Z"],
    ["s2", "M95 42C102 38 106 33 108 26L101 29C98 33 94 35 90 36Z M112 38L121 25L131 44L122 52L110 46Z"],
    ["r1", "M108 40L97 60L107 69L96 92H103L113 68L103 59L113 43Z"],
    ["r2", "M80 21L75 29L80 37L85 29Z M80 62L71 75V90H89V75Z M45 48H49V62H45Z"],
  ],
  6: [
    ["s3", "M8 99L24 90H136L152 99L142 106H18Z"],
    ["s2", "M20 92H80V99H14Z M24 42L32 56V90H24Z M50 24L58 40V90H50Z"],
    ["s3", "M32 90V68L42 58V90Z M32 62L43 50V56L32 68Z"],
    ["s1", "M16 90V56L24 42V90Z M42 90V40L50 24V90Z M58 90V41L69 32V19L80 6V90Z"],
    ["s1", "M65 44C49 36 43 22 50 10C54 21 60 30 70 35Z"],
    ["s3", "M80 6L91 19V32L99 40V90H80Z M105 90V58L114 66L122 56V90Z M128 90V62L138 48L146 64V90Z"],
    ["s2", "M95 44C103 40 108 34 110 26L102 30C99 34 95 36 90 36Z M109 36L118 23L128 42L119 51L108 45Z"],
    ["r1", "M106 39L95 59L105 69L95 93H102L112 68L102 58L112 42Z"],
    ["r2", "M80 20L74 30L80 40L86 30Z M80 62L71 75V90H89V75Z M48 48H52V64H48Z"],
  ],
  7: [
    ["s3", "M6 99L22 90H138L154 99L144 106H16Z"],
    ["s2", "M18 92H80V99H12Z M23 38L32 54V90H23Z M51 22L59 38V90H51Z"],
    ["s3", "M32 90V66L43 54V90Z M32 62L44 48V54L32 68Z"],
    ["s1", "M15 90V54L23 38V90Z M43 90V38L51 22V90Z M59 90V40L69 31V18L80 5V90Z"],
    ["s1", "M64 45C47 37 41 21 48 8C52 20 59 29 69 35Z"],
    ["s3", "M80 5L91 18V31L99 39V90H80Z M104 90V58L114 66L122 55V90Z M128 90V60L138 45L147 62V90Z"],
    ["s2", "M96 45C104 41 109 34 111 26L103 30C100 34 96 36 91 36Z M108 35L117 22L127 41L117 50L106 44Z"],
    ["r1", "M105 38L94 59L104 69L94 94H101L111 68L101 58L111 41Z"],
    ["r2", "M80 20L73.5 31L80 42L86.5 31Z M80 60L70 74V90H90V74Z M49 48H53V65H49Z M21 60H25V72H21Z"],
  ],
  8: [
    ["s3", "M4 99L20 90H140L156 99L144 106H16Z"],
    ["s2", "M18 92H80V99H12Z M23 34L32 52V90H23Z M52 22L60 38V90H52Z"],
    ["s3", "M32 90V66L44 54V90Z M32 62L45 47V53L32 68Z"],
    ["s1", "M14 90V52L23 34V90Z M44 90V38L52 22V90Z M60 90V40L70 30V18L80 4V90Z"],
    ["s1", "M64 46C46 37 39 20 47 7C51 19 58 29 69 35Z"],
    ["s3", "M80 4L90 18V30L98 38V90H80Z"],
    ["s2", "M96 46C104 42 110 35 112 26L104 30C101 34 96 36 91 36Z"],
    ["s3", "M104 90V58L114 66L122 54V90Z M128 90V60L138 44L148 62V90Z"],
    ["s2", "M108 35L117 21L127 40L117 50L106 44Z"],
    ["r1", "M104 38L94 59L104 69L94 94H101L111 68L101 58L111 41Z"],
    ["r2", "M80 20L73 32L80 44L87 32Z M80 60L70 74V90H90V74Z M50 48H54V66H50Z M21 58H25V72H21Z"],
  ],
}

/** Renders the Ichor Citadel at any of its 8 stages (1..8) in whole, cracked, or night state (160x112). */
export function citadel(stage: CitadelStage, state: CitadelState = "whole", opts?: SigilOpts): string {
  const shapes =
    state === "cracked" ? CITADEL_CRACKED[stage]
    : state === "night" ? toNight(CITADEL_WHOLE[stage], CITADEL_NIGHT_WINDOWS[stage])
    : CITADEL_WHOLE[stage]
  return renderSvg("0 0 160 112", shapes, opts)
}

// ============================================================================
// 2. THE ANGEL OF JUDGEMENT — 256x256 Master & 128x128 Encounter Art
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

/** Renders the full 256x256 Angel of Judgement master illustration (waiting, fighting, or beaten). */
export function judge256(state: "waiting" | "fighting" | "beaten", opts?: SigilOpts): string {
  return renderSvg("0 0 256 256", JUDGE_256_SHAPES[state], opts)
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
  return renderSvg("0 0 128 128", JUDGE_128_SHAPES[state], opts)
}

/** Alias of `judge` for the Angel of Judgement. */
export const angel = judge

// ============================================================================
// 3. MAP PIECES — Place in 5 sizes, 2 Gates, Road, Dead End, Fog,
//    Finished Stretch, Campaign Banner, Bridge, Shrine, Rift (64x64)
// ============================================================================

export type MapPlaceSize = 1 | 2 | 3 | 4 | 5

const MAP_PLACE_SHAPES: Record<MapPlaceSize, readonly Shape[]> = {
  // Size 1 (XS — tiny outpost pip)
  1: [
    ["s1", "M32 20L44 32L32 44L20 32ZM32 26L26 32L32 38L38 32Z", 1],
    ["r1", "M32 28L28 32L32 36L36 32Z"],
  ],
  // Size 2 (SM — chamfered waypoint diamond)
  2: [
    ["s1", "M32 13L51 32L32 51L13 32ZM32 21L21 32L32 43L43 32Z", 1],
    ["s3", "M51 32L32 51V43L43 32Z"],
    ["r1", "M32 24L24 32L32 40L40 32Z"],
  ],
  // Size 3 (MD — approved bastion octagon ring with 4 cardinal lugs)
  3: [
    ["s1", "M28 5H36L38 11H44L53 20V26L59 28V32H49V24L40 15H24L15 24V40L24 49H26V53H20L11 44V38L5 36V28L11 26V20L20 11H26Z"],
    ["s3", "M59 32V36L53 38V44L44 53H38L36 59H28L26 53V49H40L49 40V32Z"],
    ["r1", "M32 21L21 32L32 43Z"],
    ["r2", "M32 21L43 32L32 43Z"],
  ],
  // Size 4 (LG — double-ringed fortified cross-keep node)
  4: [
    ["s1", "M26 4H38L41 11H46L53 18V23L60 26V38L53 41V46L46 53H41L38 60H26L23 53H18L11 46V41L4 38V26L11 23V18L18 11H23ZM23 17L17 23V41L23 47H41L47 41V23L41 17Z", 1],
    ["s3", "M60 26V38L53 41V46L46 53H41L38 60H26L23 53V47H41L47 41V23Z"],
    ["r1", "M32 20L20 32L32 44L44 32ZM32 26L26 32L32 38L38 32Z", 1],
    ["r2", "M32 27L27 32L32 37L37 32Z"],
  ],
  // Size 5 (XL — grand regional star-hub with horned cardinal bastions)
  5: [
    ["s1", "M32 2L38 12H46L52 18V26L62 32L52 38V46L46 52H38L32 62L26 52H18L12 46V38L2 32L12 26V18L18 12H26ZM21 19L19 21V43L21 45H43L45 43V21L43 19Z", 1],
    ["s2", "M23 23H41V41H23ZM27 27V37H37V27Z", 1],
    ["s3", "M62 32L52 38V46L46 52H38L32 62V45H43L45 43V32Z"],
    ["r1", "M32 14L27 22H37Z M32 50L27 42H37Z M14 32L22 27V37Z M50 32L42 27V37Z"],
    ["r2", "M28 28H36V36H28Z"],
  ],
}

export const MAP_PLACE_SIZES: readonly MapPlaceSize[] = [1, 2, 3, 4, 5]

/** Renders a map Place node in 5 distinct sizes (1 = XS outpost .. 5 = XL grand hub) on 64x64. */
export function mapPlace(size: MapPlaceSize, opts?: SigilOpts): string {
  return renderSvg("0 0 64 64", MAP_PLACE_SHAPES[size], opts)
}

export type MapPieceName =
  | "place" | "gate" | "gate-open" | "gate-sealed"
  | "bridge" | "shrine" | "rift"
  | "road" | "dead-end" | "fog" | "finished-stretch" | "campaign-banner"

const GATE_OPEN: readonly Shape[] = [
  ["s1", "M8 10L15 6H32V19L23 27V58H9V17L6 14Z"],
  ["s3", "M32 6H49L56 10L58 14L55 17V58H41V27L32 19Z"],
  ["s2", "M6 53H23V58H6Z M41 53H58V58H41Z M14 13H32V19L23 27V18H14Z"],
  ["r1", "M32 28L25 40L32 52Z"],
  ["r2", "M32 28L39 40L32 52Z"],
]

const MAP_PIECE_SHAPES: Record<MapPieceName, readonly Shape[]> = {
  place: MAP_PLACE_SHAPES[3],
  gate: GATE_OPEN,
  "gate-open": GATE_OPEN,

  // Gate Sealed: monolithic fortress portal barred shut by forged iron portcullis (zero red!)
  "gate-sealed": [
    ["s1", "M8 10L15 6H32V19L23 27V58H9V17L6 14Z"],
    ["s3", "M32 6H49L56 10L58 14L55 17V58H41V27L32 19Z"],
    // Heavy iron portcullis bars + cross-lock bar across the threshold
    ["s2", "M26 24H30V58H26Z M34 24H38V58H34Z M23 32H41V37H23Z M23 45H41V50H23Z"],
    ["s1", "M6 53H58V58H6Z"],
  ],

  // Bridge (approved)
  bridge: [
    ["s1", "M4 20H32V30L22 33L16 42V54H4V34L8 30H4Z"],
    ["s3", "M32 20H60V30H56L60 34V54H48V42L42 33L32 30Z"],
    ["s2", "M4 15H25V19H4Z M39 15H60V19H39Z"],
    ["r1", "M32 12L25 22L32 32Z"],
    ["r2", "M32 12L39 22L32 32Z"],
  ],

  // Shrine (approved)
  shrine: [
    ["s1", "M32 5L10 19L16 23L32 13Z"],
    ["s3", "M32 5L54 19L48 23L32 13Z"],
    ["s1", "M12 27L15 22L18 27V49H12Z"],
    ["s3", "M46 27L49 22L52 27V49H46Z"],
    ["s1", "M8 50H32V58H6Z"],
    ["s3", "M32 50H56L58 58H32Z"],
    ["r1", "M32 20L24 34L32 47Z"],
    ["r2", "M32 20L40 34L32 47Z"],
  ],

  // Rift (approved)
  rift: [
    ["s1", "M6 16L29 6L22 22L30 33L16 49L21 58L6 45Z"],
    ["s2", "M11 20L24 13L18 23L25 33L13 46L11 43Z"],
    ["s2", "M45 6L58 19V48L36 58L43 41L35 30L48 16Z"],
    ["s3", "M47 12L54 21V45L41 52L47 40L39 30L51 17Z"],
    ["r1", "M39 7L27 25L34 34L24 57L32 40L26 32L37 16Z"],
    ["r2", "M39 7L42 15L33 32L39 40L24 57L34 42L29 33Z"],
  ],

  // Road: perspectival tapered forged stone causeway with mile-marker notches (pure silver)
  road: [
    ["s1", "M24 8H30L18 56H8Z"],
    ["s3", "M34 8H40L56 56H46Z"],
    ["s2", "M30 12H34V21H30Z M29 26H35V38H29Z M28 43H36V56H28Z"],
  ],

  // Dead end: forged causeway abruptly sealed by a heavy iron barricade wall & fractured drop
  "dead-end": [
    ["s1", "M8 14L14 10H50L56 14V26H8Z"],
    ["s3", "M8 22H56V26H8Z M18 14H24V22H18Z M40 14H46V22H40Z"],
    ["s2", "M22 30H42L48 56H39L35 36H29L25 56H16Z"],
    ["r1", "M14 15H50V19H14Z"],
  ],

  // Fog: sharp faceted angular mist-veil strata (zero blur! pure forged geometry)
  fog: [
    ["s1", "M6 21L18 14H46L58 21L46 25H18Z"],
    ["s2", "M4 34L20 28H56L60 34L44 39H12Z"],
    ["s3", "M10 47L26 42H54L46 51H18Z"],
  ],

  // Finished stretch: completed paved arterial vein spanning cleanly between two milestone piers
  "finished-stretch": [
    ["s1", "M4 22L10 16H18V48H10L4 42Z M46 16H54L60 22V42L54 48H46Z"],
    ["s2", "M18 22H46V27H18Z M18 37H46V42H18Z"],
    ["r1", "M12 28H52V36H12Z"],
    ["r2", "M12 32H52V36H12Z"],
  ],

  // Campaign banner: tall forked swallowtail war-standard hung from a horned cross-spar
  "campaign-banner": [
    ["s1", "M8 10L14 6H50L56 10L50 14H14Z M30 4H34V10H30Z"],
    ["s2", "M16 15H48V58L32 45L16 58Z"],
    ["s3", "M32 15H48V58L32 45Z"],
    ["r1", "M28 15H36V44L32 41L28 44Z"],
  ],
}

export const MAP_PIECE_NAMES = Object.keys(MAP_PIECE_SHAPES) as MapPieceName[]

/** Renders one of the Map Pieces on a 64x64 grid. */
export function mapPiece(kind: MapPieceName, opts?: SigilOpts): string {
  return renderSvg("0 0 64 64", MAP_PIECE_SHAPES[kind], opts)
}

// ============================================================================
// 4. MAP GROUNDS — Quiet Engraved Background Lines (240x240 tileable/layered)
//    Pure geometric hairlines; sit quietly beneath quests and the Citadel.
// ============================================================================

export type MapGroundKind = "grid" | "rings" | "topo" | "veins"
export const MAP_GROUND_KINDS: readonly MapGroundKind[] = ["grid", "rings", "topo", "veins"]

/** Renders a quiet engraved map ground SVG (240x240) suitable for tiling or centering behind the atlas. */
export function mapGround(kind: MapGroundKind, opts: { tone?: SigilTone; size?: number; className?: string } = {}): string {
  const tone = opts.tone ?? "dark"
  const pal = PALETTES[tone]
  const line = tone === "light" ? pal.s2 : pal.s3
  const accent = tone === "light" ? pal.s1 : pal.s2
  const op = tone === "mono" ? "0.45" : tone === "light" ? "0.28" : "0.46"
  const opSoft = tone === "mono" ? "0.28" : tone === "light" ? "0.16" : "0.26"

  const attrs = [`xmlns="http://www.w3.org/2000/svg"`, `viewBox="0 0 240 240"`, `fill="none"`, `aria-hidden="true"`]
  if (opts.size !== undefined) attrs.push(`width="${opts.size}"`, `height="${opts.size}"`)
  if (opts.className) attrs.push(`class="${opts.className}"`)

  let body = ""
  if (kind === "grid") {
    body =
      `<path d="M0 60H240M0 120H240M0 180H240M60 0V240M120 0V240M180 0V240" stroke="${line}" stroke-width="1" opacity="${opSoft}"/>` +
      `<path d="M55 60H65M60 55V65M175 60H185M180 55V65M55 180H65M60 175V185M175 180H185M180 175V185M114 120H126M120 114V126" stroke="${accent}" stroke-width="1.2" opacity="${op}"/>`
  } else if (kind === "rings") {
    body =
      `<circle cx="120" cy="120" r="38" stroke="${line}" stroke-width="1" opacity="${op}"/>` +
      `<circle cx="120" cy="120" r="74" stroke="${line}" stroke-width="1" stroke-dasharray="4 6" opacity="${op}"/>` +
      `<circle cx="120" cy="120" r="110" stroke="${line}" stroke-width="1" opacity="${opSoft}"/>` +
      `<path d="M120 4V18M120 222V236M4 120H18M222 120H236M38 38L46 46M194 194L202 202M202 38L194 46M46 194L38 202" stroke="${accent}" stroke-width="1.2" opacity="${op}"/>`
  } else if (kind === "topo") {
    body =
      `<path d="M14 58L62 30L132 38L196 18L228 62L218 148L172 214L88 222L22 180Z" stroke="${line}" stroke-width="1" opacity="${opSoft}"/>` +
      `<path d="M40 72L82 48L140 56L184 44L204 82L192 146L156 190L94 196L46 164Z" stroke="${line}" stroke-width="1" opacity="${op}"/>` +
      `<path d="M70 90L104 72L146 78L172 104L162 148L128 168L86 160L68 128Z" stroke="${accent}" stroke-width="1.1" stroke-dasharray="6 4" opacity="${op}"/>`
  } else {
    // veins: quiet dormant engraved arterial paths radiating from center
    body =
      `<path d="M120 120L82 76L36 62L10 34 M120 120L164 82L204 56L230 28 M120 120L76 164L42 184L14 218 M120 120L168 160L198 190L228 214" stroke="${line}" stroke-width="1.2" opacity="${op}"/>` +
      `<path d="M82 76L94 34 M164 82L178 36 M76 164L52 134 M168 160L212 144" stroke="${line}" stroke-width="1" stroke-dasharray="3 5" opacity="${opSoft}"/>` +
      `<path d="M120 112L128 120L120 128L112 120Z" stroke="${accent}" stroke-width="1.2" opacity="${op}"/>`
  }
  return `<svg ${attrs.join(" ")}>${body}</svg>`
}

// ============================================================================
// 5. EMPTY PLACE SCENES — All 8 Vignettes (160x96, zero text, zero gold)
//    Each says in one look what state the place is in & what one can do there.
// ============================================================================

export type EmptySceneName =
  | "no-quests" | "all-done" | "nothing-needs-you" | "no-connection"
  | "first-start" | "no-result" | "archive" | "no-heroes"

const EMPTY_SCENE_SHAPES: Record<EmptySceneName, readonly Shape[]> = {
  // 1. No quests: open atlas frame + waiting central socket + descending arterial wish-spark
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
