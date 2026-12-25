/**
 * Batch 3 (Pack 5 — 12 New Beings: 6 Human + 6 Monster).
 * Worlds: Hunters & Wood, Birds & Storm, Insects & Swarm, Stone & Ruin, Plague & Surgery.
 */

import type { BeingPack } from "../types.ts"

export const PACK_P5: BeingPack = {
  specs: [
    // 6 HUMAN
    { id: "trapper", name: "Trapper", archetype: "Bear-Trap Hood", world: "hunters-wood", group: "human", finish: "split", mood: "grim", role: "scout", pack: "p5", line: "Fur-tufted hunter cowl over jagged iron trap-jaws; snaps shut on flaky tests." },
    { id: "druid", name: "Druid", archetype: "Living-Bark Mask", world: "hunters-wood", group: "human", finish: "silver", mood: "wise", role: "healer", pack: "p5", line: "Asymmetric oak-bough crown and root beard; heals tangled trees without cutting roots." },
    { id: "tempest", name: "Tempest", archetype: "Lightning-Crest Helm", world: "birds-storm", group: "human", finish: "crimson", mood: "proud", role: "smith", pack: "p5", line: "Jagged twin bolt-fins framing a blazing storm visor; compiles chaos into sharp steel." },
    { id: "cairn", name: "Cairn", archetype: "Balanced Stone Discs", world: "stone-ruin", group: "human", finish: "silver", mood: "calm", role: "mason", pack: "p5", line: "Stacked weathered cairn stones under a floating capstone; balances heavy loads effortlessly." },
    { id: "relic", name: "Relic", archetype: "Broken Marble Bust", world: "stone-ruin", group: "human", finish: "split", mood: "sly", role: "warden", pack: "p5", line: "Classical stone mask missing its upper-right temple; exposes the burning core beneath." },
    { id: "cleaver", name: "Cleaver", archetype: "Shuttered Surgeon", world: "plague-surgery", group: "human", finish: "crimson", mood: "mad", role: "healer", pack: "p5", line: "Bolted iron shutter over the left face and one feverish eye; excises dead weight fast." },
    // 6 MONSTER
    { id: "boar", name: "Boar", archetype: "Ivory-Tusked Brute", world: "hunters-wood", group: "monster", finish: "crimson", mood: "grim", role: "warden", pack: "p5", line: "Broad snout and huge upward curved ivory tusks; charges straight through stale locks." },
    { id: "stryx", name: "Stryx", archetype: "Barn-Owl Disc", world: "birds-storm", group: "monster", finish: "silver", mood: "wise", role: "seer", pack: "p5", line: "Concentric heart-shaped owl facial disc and huge hypnotic eyes; watches every silent diff." },
    { id: "roc", name: "Roc", archetype: "Storm-Hawk Profile", world: "birds-storm", group: "monster", finish: "split", mood: "proud", role: "scout", pack: "p5", line: "Swept-back eagle crest streaming right with a hooked crimson beak; strikes from altitude." },
    { id: "hornet", name: "Hornet", archetype: "Striped Wasp", world: "insects-swarm", group: "monster", finish: "split", mood: "mad", role: "seer", pack: "p5", line: "Bent elbow-antennae and wrap-around compound eyes; sees every race condition at once." },
    { id: "locust", name: "Locust", archetype: "Arched Carapace", world: "insects-swarm", group: "monster", finish: "silver", mood: "sly", role: "smith", pack: "p5", line: "High dorsal shell-shield over long swept cheek-plates; strips waste down to bare bone." },
    { id: "stele", name: "Stele", archetype: "Split Obelisk", world: "stone-ruin", group: "monster", finish: "crimson", mood: "calm", role: "mason", pack: "p5", line: "Tall fractured obelisk peak cradling a hovering rune-eye; anchors every schema in stone." },
  ],
  sculpts: {
    // TRAPPER — Wide fur-tufted hood over a toothed iron bear-trap collar clamped across the jaw
    trapper: {
      lo: "M14 14L24 8H40L50 14L58 29L49 38L56 49L44 58H20L8 49L15 38L6 29Z",
      mid: "M34 8H40L50 14L58 29L49 38L56 49L44 58H32V42L45 31Z",
      hi: "M14 14L24 8H34L27 21L6 29L15 38L8 49L20 58H32L21 43Z",
      red: "M15 21Q32 14 49 21L47 38H17ZM22 46H42L39 54H25Z",
      voids: "M18 25L30 28.5L28 34.5L18 32ZM46 25L34 28.5L36 34.5L46 32ZM18 41L23 48L27 42L32 49L37 42L41 48L46 41L43 54H21Z",
      eye: "M20 27L29 29.5L27.5 33L20 31ZM44 27L35 29.5L36.5 33L44 31Z",
      spark: "M23.5 29.5H26.5V31H23.5ZM37.5 29.5H40.5V31H37.5Z",
      wonEye: "M20 30Q24.5 33 29 30.5ZM44 30Q39.5 33 35 30.5Z",
      grow: [
        { lo: "M17 11L13 2L26 9ZM47 11L51 2L38 9Z", hi: "M17 11L13 2L26 9Z", red: "M47 11L51 2L38 9Z" },
        { lo: "M3 46L10 38L12 56L2 54ZM61 46L54 38L52 56L62 54Z", hi: "M3 46L10 38L12 56L2 54Z", red: "M61 46L54 38L52 56L62 54Z" },
        { lo: "M2 27L12 10L6 38ZM62 27L52 10L58 38ZM17 57L32 63L47 57Z", hi: "M2 27L12 10L6 38Z", red: "M62 27L52 10L58 38ZM21 57L32 63L43 57Z" },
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

    // CAIRN — Balanced sculpted stacked stone cairn discs under a hovering top capstone & serene slit eyes
    cairn: {
      lo: "M24 5Q32 2 40 5Q38 11 32 11Q26 11 24 5ZM17 15Q32 11 47 15Q49 22 44 24H20Q15 22 17 15ZM11 27Q32 23 53 27Q55 37 49 41H15Q9 37 11 27ZM16 44H48Q50 54 41 58H23Q14 54 16 44Z",
      mid: "M33 13Q41 13 47 15Q49 22 44 24H33ZM34 25Q44 25 53 27Q55 37 49 41H34ZM32 44H48Q50 54 41 58H32Z",
      hi: "M24 5Q32 2 34 4V11Q26 11 24 5ZM17 15Q25 12 33 13V24H20Q15 22 17 15ZM11 27Q22 24 34 25V41H15Q9 37 11 27ZM16 44H32V58H23Q14 54 16 44Z",
      red: "M20 23.5H44V26.5H20ZM16 40.5H48V43.5H16Z",
      voids: "M16 30H29V36.5H16ZM35 30H48V36.5H35Z",
      eye: "M18 31.8H28V34.8H18ZM36 31.8H46V34.8H36Z",
      spark: "M21.5 32.5H24.5V34H21.5ZM39.5 32.5H42.5V34H39.5Z",
      wonEye: "M18 33.2H28V34.5H18ZM36 33.2H46V34.5H36Z",
      grow: [
        { lo: "M28 1L32 0L36 1L32 5Z", red: "M28 1L32 0L36 1L32 5Z" },
        { lo: "M4 31Q6 24 10 31Q8 39 4 31ZM60 31Q58 24 54 31Q56 39 60 31Z", hi: "M4 31Q6 24 10 31Q8 39 4 31Z", red: "M60 31Q58 24 54 31Q56 39 60 31Z" },
        { lo: "M8 14Q12 6 16 14Q12 20 8 14ZM56 14Q52 6 48 14Q52 20 56 14ZM12 58H52L46 63H18Z", hi: "M8 14Q12 6 16 14Q12 20 8 14ZM12 58H32V63H18Z", red: "M56 14Q52 6 48 14Q52 20 56 14ZM32 58H52L46 63H32Z" },
      ],
    },

    // RELIC — Classical marble statue bust missing its entire upper-right temple, revealing blazing crimson core inside
    relic: {
      lo: "M19 8L37 9L34 19L42 23L48 21L50 38L43 52L32 59L21 52L14 38L14 19Z",
      mid: "M34 19L42 23L48 21L50 38L43 52L32 59V41L41 34Z",
      hi: "M19 8L37 9L34 19L27 27L24 44L32 59L21 52L14 38L14 19Z",
      red: "M37 9L46 11L48 21L41 24L34 19Z",
      voids: "M18 28L30 29L28 35H19ZM36 27L46 28L45 35H36ZM26 45H38L35 49H29Z",
      eye: "M20 29.5L28.5 30.5L27.5 33.5H20ZM37.5 29L44.5 29.5L44 33.5H37.5Z",
      spark: "M23 31H26V32.5H23ZM40 30.5H42.5V32.5H40Z",
      wonEye: "M20 31.5H28.5V33H20ZM37.5 31.5H44.5V33H37.5Z",
      grow: [
        { lo: "M42 5L54 9L48 18L40 13Z", red: "M42 5L54 9L48 18L40 13Z" },
        { lo: "M10 17L17 7L18 24ZM12 46L17 61H47L52 46L43 54H21Z", hi: "M10 17L17 7L18 24ZM12 46L17 61H32V54H21Z", red: "M32 54H43L52 46L47 61H32Z" },
        { lo: "M40 1L61 7L57 25L47 21L50 11ZM6 25L14 21L13 44L5 39Z", hi: "M6 25L14 21L13 44L5 39Z", red: "M40 1L61 7L57 25L47 21L50 11Z" },
      ],
    },

    // CLEAVER — Asymmetric bolted iron shutter-plate covering the entire left half of the face + one feverish eye on right
    cleaver: {
      lo: "M14 11H35L47 16L52 31L46 49L32 58L18 49L12 31Z",
      mid: "M35 11L47 16L52 31L46 49L32 58V40L43 32Z",
      hi: "M14 11H34V46L18 49L12 31Z",
      red: "M34 11L47 16L52 31L46 49L34 56Z",
      voids: "M17 17H21V21H17ZM17 39H21V43H17ZM36 25L49 28L47 38L36 36ZM27 48H41L38 53H29Z",
      eye: "M38 28L47.5 30L46 36L38 34.5Z",
      spark: "M41.5 30.5H44.5V33H41.5Z",
      wonEye: "M38 32.5Q42.5 35.5 47 33Z",
      grow: [
        { lo: "M8 14H15V46H8Z", hi: "M8 14H15V31H8Z", red: "M8 31H15V46H8Z" },
        { lo: "M14 5H34V12H14ZM35 52L46 62L55 48L46 47Z", hi: "M14 5H34V12H14Z", red: "M35 52L46 62L55 48L46 47Z" },
        { lo: "M3 9L14 4V52L4 47ZM49 16L61 24L57 44L47 45Z", hi: "M3 9L14 4V52L4 47Z", red: "M49 16L61 24L57 44L47 45Z" },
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

    // STELE — Tall needle-sharp fractured obelisk peak split open down the upper spire by a hovering glowing rune-eye
    stele: {
      lo: "M32 3L43 16L47 57H17L21 16Z",
      mid: "M32 3L43 16L47 57H32V38L41 32Z",
      hi: "M32 3L21 16L17 57H30L27 36L32 22Z",
      red: "M21 16L32 8L43 16L45 55H19Z",
      voids: "M32 10L40 24L32 38L24 24ZM22 43H42V47H22ZM25 50H39V54H25Z",
      eye: "M32 14L38 24L32 34L26 24Z",
      spark: "M30.5 24L32 18L33.5 24L32 30Z",
      wonEye: "M26 24Q32 27.5 38 24Q32 25.5 26 24Z",
      grow: [
        { lo: "M17 18L9 11L19 32ZM47 18L55 11L45 32Z", hi: "M17 18L9 11L19 32Z", red: "M47 18L55 11L45 32Z" },
        { lo: "M7 40L17 31V57H9ZM57 40L47 31V57H55Z", hi: "M7 40L17 31V57H9Z", red: "M57 40L47 31V57H55Z" },
        { lo: "M3 55L8 16L16 26L14 59H50L48 26L56 16L61 55L53 62H11Z", hi: "M3 55L8 16L16 26L14 59H32V62H11Z", red: "M61 55L56 16L48 26L50 59H32V62H53Z" },
      ],
    },
  },
}
