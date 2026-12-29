/**
 * Batch 3 (Pack 5 — 12 New Beings: 6 Human + 6 Monster).
 * Worlds: Hunters & Wood, Birds & Storm, Insects & Swarm, Stone & Ruin, Plague & Surgery.
 */

import type { BeingPack } from "../types.ts"
import trapper from "../portraits/trapper.png" with { type: "dataurl" }
import druid from "../portraits/druid.png" with { type: "dataurl" }
import tempest from "../portraits/tempest.png" with { type: "dataurl" }
import crag from "../portraits/crag.png" with { type: "dataurl" }
import relic from "../portraits/relic.png" with { type: "dataurl" }
import cleaver from "../portraits/cleaver.png" with { type: "dataurl" }
import stryx from "../portraits/stryx.png" with { type: "dataurl" }

export const PACK_P5: BeingPack = {
  portraits: { trapper, druid, tempest, crag, relic, cleaver, stryx },
  specs: [
    // 6 HUMAN
    { id: "trapper", name: "Trapper", archetype: "Pelt-Hooded Hunter", world: "hunters-wood", group: "human", finish: "split", mood: "grim", role: "scout", pack: "p5", line: "Wolf-pelt hood framing a scarred narrow hunter face and jagged jaw-collar; corners flaky bugs." },
    { id: "druid", name: "Druid", archetype: "Living-Bark Mask", world: "hunters-wood", group: "human", finish: "silver", mood: "wise", role: "healer", pack: "p5", line: "Asymmetric oak-bough crown and root beard; heals tangled trees without cutting roots." },
    { id: "tempest", name: "Tempest", archetype: "Lightning-Crest Helm", world: "birds-storm", group: "human", finish: "crimson", mood: "proud", role: "smith", pack: "p5", line: "Jagged twin bolt-fins framing a blazing storm visor; compiles chaos into sharp steel." },
    { id: "crag", name: "Crag", archetype: "Stone-Beard Sage", world: "stone-ruin", group: "human", finish: "silver", mood: "calm", role: "mason", pack: "p5", line: "Heavy overhanging slate brow and weathered stone beard; holds foundations steady under weight." },
    { id: "relic", name: "Relic", archetype: "Shattered Emperor", world: "stone-ruin", group: "human", finish: "split", mood: "sly", role: "warden", pack: "p5", line: "Classical marble face blown open at the temple, glaring out with one cold intact eye." },
    { id: "cleaver", name: "Cleaver", archetype: "Field-Ward Surgeon", world: "plague-surgery", group: "human", finish: "crimson", mood: "mad", role: "healer", pack: "p5", line: "Half-masked crimson battle-surgeon with wild staring eyes and a stitched chin-guard; excises rot fast." },
    // 6 MONSTER
    { id: "boar", name: "Boar", archetype: "Ivory-Tusked Brute", world: "hunters-wood", group: "monster", finish: "crimson", mood: "grim", role: "warden", pack: "p5", line: "Broad snout and huge upward curved ivory tusks; charges straight through stale locks." },
    { id: "stryx", name: "Stryx", archetype: "Barn-Owl Disc", world: "birds-storm", group: "monster", finish: "silver", mood: "wise", role: "seer", pack: "p5", line: "Concentric heart-shaped owl facial disc and huge hypnotic eyes; watches every silent diff." },
    { id: "roc", name: "Roc", archetype: "Storm-Hawk Profile", world: "birds-storm", group: "monster", finish: "split", mood: "proud", role: "scout", pack: "p5", line: "Swept-back eagle crest streaming right with a hooked crimson beak; strikes from altitude." },
    { id: "hornet", name: "Hornet", archetype: "Striped Wasp", world: "insects-swarm", group: "monster", finish: "split", mood: "mad", role: "seer", pack: "p5", line: "Bent elbow-antennae and wrap-around compound eyes; sees every race condition at once." },
    { id: "locust", name: "Locust", archetype: "Arched Carapace", world: "insects-swarm", group: "monster", finish: "silver", mood: "sly", role: "smith", pack: "p5", line: "High dorsal shell-shield over long swept cheek-plates; strips waste down to bare bone." },
    { id: "rune", name: "Rune", archetype: "Obelisk-Crowned Spirit", world: "stone-ruin", group: "monster", finish: "crimson", mood: "calm", role: "mason", pack: "p5", line: "Fractured stone spirit crowned by a cleaved obelisk horn and solemn gazing eyes; carves schemas to last." },
  ],
  sculpts: {
    // TRAPPER (Redrawn as a fierce human wood-hunter in a wolf-pelt cowl, squinting predator eyes & scarred jaw)
    trapper: {
      lo: "M12 7L24 16H40L52 7L51 25L56 39L45 55L32 59L19 55L8 39L13 25Z",
      mid: "M35 16H40L52 7L51 25L56 39L45 55L32 59V44L44 33Z",
      hi: "M12 7L24 16H35L28 24L13 25ZM8 39L19 36L24 55L19 55Z",
      red: "M17 22Q32 16 47 22L45 48L32 55L19 48ZM35 34L43 44L39 46L32 36Z",
      voids: "M19 27L30 30.5L28 36L19.5 34ZM45 27L34 30.5L36 36L44.5 34ZM23 44L27 49L32 45L37 49L41 44L38 52H26Z",
      eye: "M21 29L29 31.5L27.5 34.5L21 33ZM43 29L35 31.5L36.5 34.5L43 33Z",
      spark: "M24 31.5H27V33H24ZM37 31.5H40V33H37Z",
      wonEye: "M21 32Q25 35 29 32.5ZM43 32Q39 35 35 32.5Z",
      grow: [
        { lo: "M15 22L5 17L10 34ZM49 22L59 17L54 34Z", hi: "M15 22L5 17L10 34Z", red: "M49 22L59 17L54 34Z" },
        { lo: "M11 45L5 58L24 61L21 52ZM53 45L59 58L40 61L43 52Z", hi: "M11 45L5 58L24 61L21 52Z", red: "M53 45L59 58L40 61L43 52Z" },
        { lo: "M4 5L22 14L12 24L2 16ZM60 5L42 14L52 24L62 16ZM26 16L32 3L38 16Z", hi: "M4 5L22 14L12 24L2 16Z", red: "M60 5L42 14L52 24L62 16ZM26 16L32 3L38 16Z" },
      ],
    },

    // DRUID — Carved living-bark mask framed by sweeping asymmetric oak-bough crown left & twisted root-beard
    druid: {
      lo: "M9 4Q24 4 31 15L45 19L48 39L39 51L43 60L33 54L27 61L24 51L17 42L15 24Q5 17 9 4Z",
      mid: "M31 15L45 19L48 39L39 51L43 60L33 54L36 37Z",
      hi: "M9 4Q24 4 31 15L27 28L23 49L27 61L24 51L17 42L15 24Q5 17 9 4Z",
      red: "M9 4Q21 5 26 14L17 19Q9 14 9 4ZM31 20L34 29L30 39L33 50L28 42L27 30Z",
      voids: "M19 28Q24 25 29 29.5Q24 34 19 28ZM35 29.5Q40 25 45 28Q40 34 35 29.5ZM26 42Q32 45 38 42L35 47H29Z",
      eye: "M20.5 28.5Q24 27 28 29.5Q24 32 20.5 28.5ZM36 29.5Q40 27 43.5 28.5Q40 32 36 29.5Z",
      spark: "M23.5 29H25.5V30.5H23.5ZM38.5 29H40.5V30.5H38.5Z",
      wonEye: "M20.5 30Q24 32.5 28 30ZM36 30Q40 32.5 43.5 30Z",
      grow: [
        { lo: "M36 16Q47 5 57 7Q54 19 45 21Z", red: "M36 16Q47 5 57 7Q54 19 45 21Z" },
        { lo: "M17 45L8 56L19 59L24 51ZM46 44L56 55L45 59L40 50Z", hi: "M17 45L8 56L19 59L24 51Z", red: "M46 44L56 55L45 59L40 50Z" },
        { lo: "M3 18Q2 2 22 2L17 12Q8 14 10 28ZM61 18Q62 2 42 2L47 12Q56 14 54 28Z", hi: "M3 18Q2 2 22 2L17 12Q8 14 10 28Z", red: "M61 18Q62 2 42 2L47 12Q56 14 54 28Z" },
      ],
    },

    // TEMPEST — Winged lightning-crest storm-helm with twin jagged bolt-fins shooting diagonally from temples
    tempest: {
      lo: "M4 8L19 15L14 21L24 18L32 10L40 18L50 21L45 15L60 8L51 25L56 30L46 37L43 50L32 58L21 50L18 37L8 30L13 25Z",
      mid: "M32 10L40 18L50 21L45 15L60 8L51 25L56 30L46 37L43 50L32 58V40L42 32Z",
      hi: "M4 8L19 15L14 21L24 18L32 10L30 26L8 30L13 25ZM20 39L32 42V58L21 50Z",
      red: "M19 23L32 18L45 23L44 48L32 56L20 48Z",
      voids: "M18 28L32 32L46 28L44 36L32 38L20 36ZM28 45L32 52L36 45Z",
      eye: "M20 30L32 33.5L44 30L42.5 34.5L32 36.5L21.5 34.5Z",
      spark: "M25 32.5L32 34.5L39 32.5L32 35.5Z",
      wonEye: "M20.5 33.5Q32 36.5 43.5 33.5Z",
      grow: [
        { lo: "M28 13L34 1L31 8L37 7L30 16Z", hi: "M28 13L34 1L31 8L37 7L30 16Z" },
        { lo: "M2 37L16 35L11 45L20 48L8 56L12 47L3 44ZM62 37L48 35L53 45L44 48L56 56L52 47L61 44Z", hi: "M2 37L16 35L11 45L20 48L8 56L12 47L3 44Z", red: "M62 37L48 35L53 45L44 48L56 56L52 47L61 44Z" },
        { lo: "M1 2L24 11L15 2L32 8L49 2L40 11L63 2L52 21L41 16L32 11L23 16L12 21Z", red: "M1 2L24 11L32 8L40 11L63 2L52 21L32 12L12 21Z" },
      ],
    },

    // CRAG (Replaced Cairn: ancient stone-bearded sage with heavy overhanging monolith brow, deep calm eyes & fractured slate beard)
    crag: {
      lo: "M15 11L32 7L49 11L53 24L47 38L44 52L32 60L20 52L17 38L11 24Z",
      mid: "M32 7L49 11L53 24L47 38L44 52L32 60V42L43 32Z",
      hi: "M15 11L32 7L30 23L11 24ZM17 38L28 41L32 60L20 52Z",
      red: "M28 11L32 23L29 37L34 45L32 58L29 45L26 36L28 22ZM15 23H49V26H15Z",
      voids: "M16 26L29 28.5L27 35L17 33.5ZM48 26L35 28.5L37 35L47 33.5ZM23 42H41L38 46H26Z",
      eye: "M18 28L28 30L26.5 33.5L18.5 32.5ZM46 28L36 30L37.5 33.5L45.5 32.5Z",
      spark: "M22 30H25V32H22ZM39 30H42V32H39Z",
      wonEye: "M18 31Q23 34 28 31.5ZM46 31Q41 34 36 31.5Z",
      grow: [
        { lo: "M21 9L25 2L39 2L43 9Z", hi: "M21 9L25 2H32V9Z", red: "M32 2H39L43 9H32Z" },
        { lo: "M16 42L10 56L25 61L21 49ZM48 42L54 56L39 61L43 49Z", hi: "M16 42L10 56L25 61L21 49Z", red: "M48 42L54 56L39 61L43 49Z" },
        { lo: "M5 17L16 10L11 33L4 29ZM59 17L48 10L53 33L60 29ZM25 56L32 64L39 56Z", hi: "M5 17L16 10L11 33L4 29Z", red: "M59 17L48 10L53 33L60 29ZM25 56L32 64L39 56Z" },
      ],
    },

    // RELIC (Redrawn as a living defiant shattered marble emperor — proud carved brow, narrow glaring intact eye & jagged crimson temple burst)
    relic: {
      lo: "M15 11L34 7L38 15L49 12L44 24L54 27L47 41L41 54L32 59L21 53L14 39L11 23Z",
      mid: "M34 15L44 24L54 27L47 41L41 54L32 59V41L41 33Z",
      hi: "M15 11L34 7L32 23L22 29L21 53L14 39L11 23Z",
      red: "M34 7L49 12L44 24L54 27L45 33L34 25L32 16Z",
      voids: "M17 26L30 29.5L28 36L18 34ZM36 27L47 26L45 35L36 35ZM23 44Q32 49 41 44L38 49H26Z",
      eye: "M19 28.5L29 31L27.5 34.5L19.5 33ZM37.5 28.5L45.5 28L44.5 33.5L37.5 33.5Z",
      spark: "M23 30.5H26V32.5H23ZM40.5 30H43V32H40.5Z",
      wonEye: "M19 32Q24 35 29 32.5ZM37.5 32Q41.5 34.5 45.5 32Z",
      grow: [
        { lo: "M36 3L55 7L48 19L37 14Z", red: "M36 3L55 7L48 19L37 14Z" },
        { lo: "M7 14L17 9L14 27L5 24ZM16 49L12 61H52L48 49L40 56H24Z", hi: "M7 14L17 9L14 27L5 24ZM16 49L12 61H32V56H24Z", red: "M32 56H40L48 49L52 61H32Z" },
        { lo: "M42 1L62 9L57 32L47 27L51 14ZM3 26L13 21L13 46L3 41Z", hi: "M3 26L13 21L13 46L3 41Z", red: "M42 1L62 9L57 32L47 27L51 14Z" },
      ],
    },

    // CLEAVER (Redrawn as a crazed living battle-surgeon — asymmetric crimson iron cheek-guard, wild staring eyes & stitched chin-strap)
    cleaver: {
      lo: "M19 10Q32 5 45 10L53 23L50 44L39 58H25L14 44L11 23Z",
      mid: "M32 7Q40 8 45 10L53 23L50 44L39 58H32V40L43 32Z",
      hi: "M19 10Q26 7 32 7L30 22L11 23ZM14 44L27 42L29 58H25Z",
      red: "M12 22H33V43L15 44ZM33 38H50L44 53L33 56Z",
      voids: "M16 25L29 27L28 36L17 35ZM35 25L49 23L47 36L35 35ZM21 44H25V51H21ZM29 45H33V53H29ZM37 44H41V51H37Z",
      eye: "M18.5 27.5L27.5 29L27 34L19 33.5ZM37 27.5L47 26L45.5 34L37 33.5Z",
      spark: "M22 29.5H24.5V32H22ZM40.5 28.5H43.5V31.5H40.5Z",
      wonEye: "M18.5 31.5Q23 34.5 27.5 32ZM37 31.5Q42 34.5 46.5 32Z",
      grow: [
        { lo: "M13 13L7 4L23 9ZM51 13L57 4L41 9Z", hi: "M13 13L7 4L23 9Z", red: "M51 13L57 4L41 9Z" },
        { lo: "M5 24L13 21V45L6 41ZM59 24L51 21V45L58 41Z", hi: "M5 24L13 21V45L6 41Z", red: "M59 24L51 21V45L58 41Z" },
        { lo: "M14 49L10 62H54L50 49L40 57H24ZM26 7L32 1L38 7Z", hi: "M14 49L10 62H32V57H24Z", red: "M26 7L32 1L38 7ZM32 57H40L50 49L54 62H32Z" },
      ],
    },

    // BOAR — Low brutal wild-boar snout with huge upward-sweeping curved white ivory tusks
    boar: {
      lo: "M13 13L24 19H40L51 13L49 26L56 34L60 22Q62 41 49 48L43 56H21L15 48Q2 41 4 22L8 34L15 26Z",
      mid: "M33 19H40L51 13L49 26L56 34L49 48L43 56H32V42L44 33Z",
      hi: "M4 22Q2 41 15 48L22 45Q11 39 10 28ZM60 22Q62 41 49 48L42 45Q53 39 54 28ZM13 13L24 19H33L28 28L15 26Z",
      red: "M17 20H47L50 38L42 54H22L14 38Z",
      voids: "M18 28L29 31.5L27 36.5L18 34ZM46 28L35 31.5L37 36.5L46 34ZM24 41H40L37 49H27Z",
      eye: "M20 29.5L28 32L26.5 35L20 33.5ZM44 29.5L36 32L37.5 35L44 33.5Z",
      spark: "M23 31.5H26V33H23ZM38 31.5H41V33H38Z",
      wonEye: "M20 32.5Q24 35 28 33ZM44 32.5Q40 35 36 33Z",
      grow: [
        { lo: "M22 19L27 7L32 16L37 7L42 19Z", red: "M22 19L27 7L32 16L37 7L42 19Z" },
        { lo: "M2 13Q0 37 14 50L19 45Q9 34 9 20ZM62 13Q64 37 50 50L45 45Q55 34 55 20Z", hi: "M2 13Q0 37 14 50L19 45Q9 34 9 20ZM62 13Q64 37 50 50L45 45Q55 34 55 20Z" },
        { lo: "M14 50L9 62H55L50 50L42 56H22ZM24 17L32 2L40 17Z", hi: "M14 50L9 62H32V56H22Z", red: "M24 17L32 2L40 17ZM32 56H42L50 50L55 62H32Z" },
      ],
    },

    // STRYX — Huge concentric heart-shaped barn-owl facial disc with massive hypnotic eyes & tiny hooked beak
    stryx: {
      lo: "M32 18Q44 7 55 18Q61 32 49 46L32 58L15 46Q3 32 9 18Q20 7 32 18Z",
      mid: "M32 18Q44 7 55 18Q61 32 49 46L32 58V40L46 31Z",
      hi: "M32 18Q20 7 9 18Q3 32 15 46L26 53L25 38L16 25Q22 15 32 22Z",
      red: "M28 38L32 34L36 38L32 51ZM32 18L36 12L32 24L28 12Z",
      voids: "M21 31A7.5 7.5 0 1 0 21 31.1ZM43 31A7.5 7.5 0 1 0 43 31.1Z",
      eye: "M21 26.5A4.5 4.5 0 1 0 21 35.5A4.5 4.5 0 1 0 21 26.5ZM43 26.5A4.5 4.5 0 1 0 43 35.5A4.5 4.5 0 1 0 43 26.5Z",
      spark: "M20 29.5H22V32.5H20ZM42 29.5H44V32.5H42Z",
      wonEye: "M15.5 31.5Q21 36 26.5 31.5ZM37.5 31.5Q43 36 48.5 31.5Z",
      grow: [
        { lo: "M12 13L5 3L21 11ZM52 13L59 3L43 11Z", hi: "M12 13L5 3L21 11Z", red: "M52 13L59 3L43 11Z" },
        { lo: "M12 43L4 55L22 57L24 51ZM52 43L60 55L42 57L40 51Z", hi: "M12 43L4 55L22 57L22 50Z", red: "M52 43L60 55L42 57L42 50Z" },
        { lo: "M2 22L8 4L27 11L32 2L37 11L56 4L62 22L53 31L48 16L32 14L16 16L11 31Z", hi: "M2 22L8 4L27 11L32 2V14L16 16L11 31Z", red: "M32 2L37 11L56 4L62 22L53 31L48 16L32 14Z" },
      ],
    },

    // ROC — Swept-back side-profile storm-hawk crest streaming right with hooked crimson beak left
    roc: {
      lo: "M24 12L58 8L46 18L60 22L46 30L56 37L38 42L27 56L19 42L6 45L14 29L18 19Z",
      mid: "M28 13L58 8L46 18L60 22L46 30L56 37L38 42L27 56L29 36Z",
      hi: "M24 12L58 8L37 21L18 29L27 56L19 42L14 29L18 19Z",
      red: "M15 28L6 45L20 41L24 32ZM41 11L58 8L46 18L36 16Z",
      voids: "M20 22L36 24L32 32L20 30Z",
      eye: "M22 24L34 25.5L31 30.5L22 29Z",
      spark: "M26.5 26H30V28.5H26.5Z",
      wonEye: "M22 27.5Q27.5 30.5 33 28Z",
      grow: [
        { lo: "M27 11L44 2L39 12Z", red: "M27 11L44 2L39 12Z" },
        { lo: "M27 42L54 48L36 56L25 54Z", hi: "M27 42L44 48L32 54Z", red: "M38 44L54 48L36 56L32 52Z" },
        { lo: "M22 10L63 2L52 14L63 24L50 32L61 44L39 46L44 34L50 22L44 13Z", red: "M22 10L63 2L52 14L63 24L50 32L44 22L48 11Z" },
      ],
    },

    // HORNET — Striped crimson-and-silver wasp head with sharp bent elbow-antennae, huge wrap-around compound eyes & needle pincers
    hornet: {
      lo: "M11 6L21 4L27 16H37L43 4L53 6L46 19L55 28L51 44L38 58L32 50L26 58L13 44L9 28L18 19Z",
      mid: "M32 16H37L43 4L53 6L46 19L55 28L51 44L38 58L32 50L35 33Z",
      hi: "M11 6L21 4L27 16H33L29 33L26 58L13 44L9 28L18 19Z",
      red: "M22 16H42L44 23H20ZM24 27H40L38 34H26ZM26 39H38L32 49Z",
      voids: "M11 27Q16 20 24 26L23 41Q15 41 11 27ZM53 27Q48 20 40 26L41 41Q49 41 53 27Z",
      eye: "M13 28Q17 22.5 22.5 27.5L22 39Q16 38.5 13 28ZM51 28Q47 22.5 41.5 27.5L42 39Q48 38.5 51 28Z",
      spark: "M16 30H19.5V34H16ZM44.5 30H48V34H44.5Z",
      wonEye: "M13.5 33Q18 37 22.5 34.5ZM50.5 33Q46 37 41.5 34.5Z",
      grow: [
        { lo: "M4 13L11 6L18 15L8 16ZM60 13L53 6L46 15L56 16Z", hi: "M4 13L11 6L18 15L8 16Z", red: "M60 13L53 6L46 15L56 16Z" },
        { lo: "M12 43L3 53L19 59L25 53ZM52 43L61 53L45 59L39 53Z", hi: "M12 43L3 53L19 59L22 52Z", red: "M52 43L61 53L45 59L42 52Z" },
        { lo: "M2 22L14 14L9 35L2 34ZM62 22L50 14L55 35L62 34ZM28 16L32 2L36 16Z", hi: "M2 22L14 14L9 35L2 34Z", red: "M62 22L50 14L55 35L62 34ZM28 16L32 2L36 16Z" },
      ],
    },

    // LOCUST — Armored cicada/locust carapace with towering arched dorsal hood-shield & long downward cheek plates
    locust: {
      lo: "M32 4Q47 8 47 26L53 39L47 58L39 50L32 57L25 50L17 58L11 39L17 26Q17 8 32 4Z",
      mid: "M32 4Q47 8 47 26L53 39L47 58L39 50L32 57V38L42 29Z",
      hi: "M32 4Q17 8 17 26L11 39L17 58L25 50L23 32L32 16Z",
      red: "M24 14Q32 9 40 14L38 25H26ZM26 42H38L32 53Z",
      voids: "M14 29L27 32L25 40L14 38ZM50 29L37 32L39 40L50 38Z",
      eye: "M16 31L26 33.5L24.5 38.5L16 36.5ZM48 31L38 33.5L39.5 38.5L48 36.5Z",
      spark: "M19.5 33.5H23V35.5H19.5ZM41 33.5H44.5V35.5H41Z",
      wonEye: "M16 35Q21 38 26 35.5ZM48 35Q43 38 38 35.5Z",
      grow: [
        { lo: "M17 14L6 4L14 23ZM47 14L58 4L50 23Z", hi: "M17 14L6 4L14 23Z", red: "M47 14L58 4L50 23Z" },
        { lo: "M11 38L3 49L13 61L18 52ZM53 38L61 49L51 61L46 52Z", hi: "M11 38L3 49L13 61L16 50Z", red: "M53 38L61 49L51 61L48 50Z" },
        { lo: "M2 24Q6 6 24 2L16 24ZM62 24Q58 6 40 2L48 24Z", hi: "M2 24Q6 6 24 2L16 24Z", red: "M62 24Q58 6 40 2L48 24Z" },
      ],
    },

    // RUNE (Replaced Stele: obelisk-crowned ancient stone spirit with real hollowed cheekbones, solemn eyes & carved obelisk horn)
    rune: {
      lo: "M32 2L40 16L52 24L47 43L38 58H26L17 43L12 24L24 16Z",
      mid: "M32 2L40 16L52 24L47 43L38 58H32V42L43 34Z",
      hi: "M32 2L24 16L12 24L22 28L32 21ZM17 43L27 44L30 58H26Z",
      red: "M24 16L32 7L40 16L48 27L44 43L32 54L20 43L16 27Z",
      voids: "M17 29L30 32.5L28 39L18 36.5ZM47 29L34 32.5L36 39L46 36.5ZM32 13L35 20L32 26L29 20ZM26 47H38L35 52H29Z",
      eye: "M19 31L29 33.5L27.5 37L19.5 35.5ZM45 31L35 33.5L36.5 37L44.5 35.5Z",
      spark: "M23 33.5H26V35H23ZM38 33.5H41V35H38ZM31 18H33V22H31Z",
      wonEye: "M19 34.5Q24 37.5 29 35ZM45 34.5Q40 37.5 35 35Z",
      grow: [
        { lo: "M19 18L11 7L24 14ZM45 18L53 7L40 14Z", hi: "M19 18L11 7L24 14Z", red: "M45 18L53 7L40 14Z" },
        { lo: "M4 29L14 23L16 46L6 42ZM60 29L50 23L48 46L58 42Z", hi: "M4 29L14 23L16 46L6 42Z", red: "M60 29L50 23L48 46L58 42Z" },
        { lo: "M2 16L14 5L12 29L2 26ZM62 16L50 5L52 29L62 26ZM21 56L32 63L43 56Z", hi: "M2 16L14 5L12 29L2 26Z", red: "M62 16L50 5L52 29L62 26ZM24 56L32 63L40 56Z" },
      ],
    },
  },
}
