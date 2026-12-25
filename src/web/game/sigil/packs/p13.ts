/**
 * Pack 13 (Batch 3 — 12 New Beings: 6 Human + 6 Monster).
 * Worlds: Monks & Prophets, Plague & Surgery, Sea & Depth, Insects & Swarm, Stone & Ruin, Machines of Bone, Children's Fears.
 */

import type { BeingPack } from "../types.ts"

export const PACK_P13: BeingPack = {
  specs: [
    // 6 HUMAN
    { id: "caut", name: "Caut", archetype: "Bone-Saw Surgeon", world: "plague-surgery", group: "human", finish: "split", mood: "grim", role: "healer", pack: "p13", line: "Notched bone-saw crest curving over a cold surgical mask; trims rotted branches in one pass." },
    { id: "quack", name: "Quack", archetype: "Plague-Barber", world: "plague-surgery", group: "human", finish: "crimson", mood: "sly", role: "healer", pack: "p13", line: "Tilted crimson top-hat over a hooked breather and glinting lens; doses ugly bugs before they spread." },
    { id: "maris", name: "Maris", archetype: "Wave-Crest Siren", world: "sea-depth", group: "human", finish: "silver", mood: "calm", role: "seer", pack: "p13", line: "Breaking crest of silver sea-foam arching over a serene drowned brow; reads tides hours ahead." },
    { id: "vault", name: "Vault", archetype: "Lancet Saint", world: "stone-ruin", group: "human", finish: "silver", mood: "wise", role: "mason", pack: "p13", line: "Pointed cathedral gable with a pierced rose-window brow; raises stone arches that never sag." },
    { id: "abbot", name: "Abbot", archetype: "Crozier Prelate", world: "monks-prophets", group: "human", finish: "split", mood: "wise", role: "warden", pack: "p13", line: "Curved pastoral crozier crowning a solemn hooded prelate; herds stray tasks back inside bounds." },
    { id: "gnomon", name: "Gnomon", archetype: "Sundial Oracle", world: "machines-bone", group: "human", finish: "silver", mood: "calm", role: "seer", pack: "p13", line: "Swept ivory sundial fin cutting diagonally off a calm bone brow; measures every shadow to the second." },
    // 6 MONSTER
    { id: "blight", name: "Blight", archetype: "Plague Rat-Lord", world: "plague-surgery", group: "monster", finish: "crimson", mood: "sly", role: "scout", pack: "p13", line: "Notched-ear vermin profile with sharp snout and feverish eye; sniffs out hidden leaks through every wall." },
    { id: "kelpie", name: "Kelpie", archetype: "Abyssal Sea-Dragon", world: "sea-depth", group: "monster", finish: "split", mood: "proud", role: "scout", pack: "p13", line: "Spiny crested sea-dragon lunging left on a curved neck-fin; rides deep currents faster than storms." },
    { id: "myrm", name: "Myrm", archetype: "Army-Ant Soldier", world: "insects-swarm", group: "monster", finish: "crimson", mood: "proud", role: "smith", pack: "p13", line: "Deep-cleft armored ant cranium over crossing sickle mandibles; carries ten times its own weight." },
    { id: "spout", name: "Spout", archetype: "Rain-Spout Gargoyle", world: "stone-ruin", group: "monster", finish: "silver", mood: "grim", role: "mason", pack: "p13", line: "Cathedral stone gargoyle lunging off its corbel with swept ears and roaring spout-jaw; drains flood loads." },
    { id: "shears", name: "Shears", archetype: "Scissor-Horn Stalker", world: "machines-bone", group: "monster", finish: "split", mood: "mad", role: "smith", pack: "p13", line: "Bone-skull predator crowned by twin hollow scissor-rings and crossed X-jaws; snips dead code clean." },
    { id: "chatter", name: "Chatter", archetype: "Nutcracker Fiend", world: "childrens-fears", group: "monster", finish: "crimson", mood: "mad", role: "warden", pack: "p13", line: "Flared-mustache wooden toy-soldier with a snapping square-toothed jaw; cracks reckless merges on sight." },
  ],
  sculpts: {
    // 01. CAUT — Sweeping notched bone-saw crest curving diagonally over a cold surgical mask
    caut: {
      lo: "M10 10L20 5L22 12L30 4L33 13L42 8L44 19L49 30L44 47L32 59L20 47L15 30L18 19L7 19Z",
      mid: "M33 13L42 8L44 19L49 30L44 47L32 59L33 42L43 32Z",
      hi: "M10 10L20 5L22 12L30 4L31 20L18 19L7 19ZM15 30L28 33L29 53L20 47Z",
      red: "M18 19L33 13L44 19L45 28L18 28ZM26 45H38L32 57Z",
      voids: "M18 28L30 31.5L28 38L18 35ZM46 27L34 31.5L36 37.5L46 34.5ZM25 45H39L35 52H29Z",
      eye: "M20 30L29 32.5L27.5 36L20 34ZM44 29.5L35 32.5L36.5 35.5L44 33.5Z",
      spark: "M23 32.5H26V34.5H23ZM38 32H41V34H38Z",
      wonEye: "M20 33Q24.5 36 29 34ZM44 32.5Q39.5 35.5 35 33.5Z",
      grow: [
        { lo: "M42 8L53 4L50 18L44 19ZM7 19L2 10L12 10Z", hi: "M7 19L2 10L12 10Z", red: "M42 8L53 4L50 18L44 19Z" },
        { lo: "M15 38L5 46L18 56L21 48ZM49 38L59 46L46 56L43 48Z", hi: "M15 38L5 46L18 56L20 47Z", red: "M49 38L59 46L46 56L44 47Z" },
        { lo: "M5 17L16 1L24 9L32 0L40 9L52 2L59 24L49 27L46 13L32 7L16 11Z", hi: "M5 17L16 1L24 9L32 0V7L16 11Z", red: "M32 0L40 9L52 2L59 24L49 27L46 13L32 7Z" },
      ],
    },

    // 02. QUACK — Facing RIGHT: tilted tall plague-barber top-hat over stubby hooked breather & single glinting monocle
    quack: {
      lo: "M22 4L45 9L42 21L56 26L46 31L58 43L43 44L36 56L19 52L16 32L7 25L18 20Z",
      mid: "M34 7L45 9L42 21L56 26L46 31L58 43L43 44L36 56L33 41L43 32Z",
      hi: "M22 4L35 7L32 21L18 20L7 25L16 32L19 52L27 45L24 27Z",
      red: "M22 4L45 9L42 21L18 20ZM43 33L58 43L43 44L39 39Z",
      voids: "M26.5 29A7 7 0 1 0 40.5 29A7 7 0 1 0 26.5 29ZM39 42L53 42L42 49Z",
      eye: "M29.5 29A4.2 4.2 0 1 0 38 29A4.2 4.2 0 1 0 29.5 29Z",
      spark: "M32.5 27.5H35.5V30.5H32.5Z",
      wonEye: "M29.5 29.5Q34 33 38 29.5Q34 31 29.5 29.5Z",
      grow: [
        { lo: "M23 4L28 0L47 5L45 10Z", hi: "M23 4L28 0L37 2.5L35 7Z", red: "M37 2.5L47 5L45 10L35 7Z" },
        { lo: "M16 36L4 46L19 58L24 51ZM41 47L53 58L34 61L36 53Z", hi: "M16 36L4 46L19 58L21 48Z", red: "M41 47L53 58L36 60L38 52Z" },
        { lo: "M4 23L17 14L12 37L2 34ZM45 21L62 24L59 38L49 32ZM46 39L63 45L48 50Z", hi: "M4 23L17 14L14 27L2 34Z", red: "M45 21L62 24L59 38L49 32ZM46 39L63 45L48 50Z" },
      ],
    },

    // 03. MARIS — Sweeping breaking ocean-wave curl arching high over the left brow of a serene drowned sea-queen
    maris: {
      lo: "M48 6Q23 0 10 17Q4 26 14 31Q16 20 27 18L44 21L46 42L32 59L18 44L17 31L26 24Q21 15 36 13Q46 12 48 6Z",
      mid: "M33 20L44 21L46 42L32 59L33 42L41 31Z",
      hi: "M48 6Q23 0 10 17Q4 26 14 31Q16 20 27 18L34 19L30 27L17 31L18 44L27 53L24 38Z",
      red: "M27 18L44 21L42 28L25 25ZM25 46Q32 51 39 46L32 59Z",
      voids: "M20 30L30 33L28 38.5L19.5 36ZM44 30L34 33L36 38.5L44.5 36ZM27 46Q32 49.5 37 46L32 52Z",
      eye: "M21.5 32L29 34L27.5 37L21 35ZM42.5 32L35 34L36.5 37L43 35Z",
      spark: "M24 34H27V35.5H24ZM37 34H40V35.5H37Z",
      wonEye: "M21 34.5Q25 37.5 29 35ZM43 34.5Q39 37.5 35 35Z",
      grow: [
        { lo: "M48 6Q57 9 58 22L48 24Q50 14 44 10Z", red: "M48 6Q57 9 58 22L48 24Q50 14 44 10Z" },
        { lo: "M16 37L3 44L17 55L21 47ZM46 37L61 44L47 55L43 47Z", hi: "M16 37L3 44L17 55L20 47Z", red: "M46 37L61 44L47 55L44 47Z" },
        { lo: "M5 24Q6 1 36 1Q59 1 62 28L55 30Q54 11 36 8Q16 8 11 26ZM22 55L32 63L42 55Z", hi: "M5 24Q6 1 36 1V8Q16 8 11 26Z", red: "M36 1Q59 1 62 28L55 30Q54 11 36 8ZM25 56L32 63L39 56Z" },
      ],
    },

    // 04. VAULT — Tall sharp Gothic cathedral lancet gable with overhanging gargoyle eaves & pierced rose-window brow
    vault: {
      lo: "M32 1L60 27L47 30L45 53L32 59L19 53L17 30L4 27Z",
      mid: "M32 1L60 27L47 30L45 53L32 59L33 40L43 29Z",
      hi: "M32 1L4 27L17 30L19 53L28 57L24 38L23 23L32 9Z",
      red: "M27 13L32 7L37 13L32 23ZM25 46H39L32 57Z",
      voids: "M32 13A4.5 4.5 0 1 0 32 22A4.5 4.5 0 1 0 32 13ZM20 31L30 34L28 39.5H20ZM44 31L34 34L36 39.5H44ZM26 47H38L32 53Z",
      eye: "M21.5 33L29 35V38H21.5ZM42.5 33L35 35V38H42.5Z",
      spark: "M24 35H27V36.5H24ZM37 35H40V36.5H37Z",
      wonEye: "M21.5 36Q25 38.5 29 36.5ZM42.5 36Q39 38.5 35 36.5Z",
      grow: [
        { lo: "M12 19L12 6L19 15ZM52 19L52 6L45 15Z", hi: "M12 19L12 6L19 15Z", red: "M52 19L52 6L45 15Z" },
        { lo: "M6 31L3 56L18 57L17 34ZM58 31L61 56L46 57L47 34Z", hi: "M6 31L3 56L18 57L17 34Z", red: "M58 31L61 56L46 57L47 34Z" },
        { lo: "M2 27L32 0L62 27L55 31L32 8L9 31ZM22 57L32 64L42 57Z", hi: "M2 27L32 0V8L9 31Z", red: "M32 0L62 27L55 31L32 8ZM25 58L32 64L39 58Z" },
      ],
    },

    // 05. ABBOT — Towering pastoral crozier-hook curving boldly over a solemn hooded prelate
    abbot: {
      lo: "M42 4Q57 5 55 19Q53 26 46 25Q47 16 40 15Q36 15 36 22L45 31L43 49L32 59L21 49L17 31L26 21V13Q26 4 42 4Z",
      mid: "M36 22L45 31L43 49L32 59L33 42L40 31Z",
      hi: "M42 4Q26 4 26 13V21L17 31L21 49L28 55L24 38L28 24Z",
      red: "M42 4Q57 5 55 19Q53 26 46 25Q47 16 40 15Q36 15 36 21L32 14Q33 5 42 4ZM24 45H40L32 59Z",
      voids: "M20 31L30 34L28 39.5H20ZM43 31L33 34L35 39.5H43ZM26 46H38L32 53Z",
      eye: "M22 33L29 35V38H22ZM41 33L34 35V38H41Z",
      spark: "M24.5 35H27.5V36.5H24.5ZM36 35H39V36.5H36Z",
      wonEye: "M22 35.5Q25.5 38.5 29 36ZM41 35.5Q37.5 38.5 34 36Z",
      grow: [
        { lo: "M17 31L7 39L18 49ZM45 31L55 39L44 49Z", hi: "M17 31L7 39L18 49Z", red: "M45 31L55 39L44 49Z" },
        { lo: "M22 10Q10 10 10 24L18 24Q17 17 24 17Z", hi: "M22 10Q10 10 10 24L18 24Q17 17 24 17Z" },
        { lo: "M42 1Q62 3 60 22Q58 32 47 32L46 26Q54 25 55 17Q56 8 42 6ZM14 45L7 60L26 61ZM48 45L55 60L36 61Z", hi: "M14 45L7 60L26 61Z", red: "M42 1Q62 3 60 22Q58 32 47 32L46 26Q54 25 55 17Q56 8 42 6ZM48 45L55 60L36 61Z" },
      ],
    },

    // 06. GNOMON (REBUILT — replaces weak Pendul)
    // Aristocratic ivory bone-automaton seer crowned by a tall swept triangular sundial fin jutting sharply up-right & meridian jaw-arc!
    gnomon: {
      lo: "M54 3L44 26L53 33L46 47L32 59L18 47L11 33L19 24L25 14L44 12Z",
      mid: "M35 16L44 26L53 33L46 47L32 59L33 42L43 32Z",
      hi: "M54 3L25 14L19 24L11 33L18 47L28 54L24 37L28 21Z",
      red: "M54 3L44 26L34 22L44 12ZM24 45H40L32 55Z",
      voids: "M19 29L30 32.5L28 38.5H19ZM45 29L34 32.5L36 38.5H45ZM26 46H38L32 52Z",
      eye: "M20.5 31L29 33.5V36.5H20.5ZM43.5 31L35 33.5V36.5H43.5Z",
      spark: "M23.5 33.5H26.5V35.5H23.5ZM37.5 33.5H40.5V35.5H37.5Z",
      wonEye: "M20.5 34.5Q25 37.5 29 35ZM43.5 34.5Q39 37.5 35 35Z",
      grow: [
        { lo: "M18 19L4 23L14 33ZM46 21L60 22L50 32Z", hi: "M18 19L4 23L14 33Z", red: "M46 21L60 22L50 32Z" },
        { lo: "M13 43L4 54L22 59L23 50ZM51 43L60 54L42 59L41 50Z", hi: "M13 43L4 54L22 59L21 49Z", red: "M51 43L60 54L42 59L43 49Z" },
        { lo: "M6 27Q13 3 41 1L36 8Q16 10 12 29ZM58 31Q56 56 32 63Q8 56 6 38L12 38Q14 52 32 57Q50 52 52 33Z", hi: "M6 27Q13 3 41 1L36 8Q16 10 12 29Z", red: "M58 31Q56 56 32 63V57Q50 52 52 33Z" },
      ],
    },

    // 07. BLIGHT — Sharp left-facing Plague Rat-Lord profile with tall notched ears, long pointed snout & feverish eye
    blight: {
      lo: "M32 4L41 16L52 8L53 26L57 44L42 56L25 51L17 44L4 37L19 25L27 16Z",
      mid: "M41 16L52 8L53 26L57 44L42 56L35 42L44 29Z",
      hi: "M32 4L27 16L19 25L4 37L17 44L26 39L26 24L35 15Z",
      red: "M35 15L51 14L53 31L40 42L27 38L32 23ZM14 40L29 44L25 51Z",
      voids: "M21 28L34 25.5L35 34L23 35ZM10 38.5L27 42L20 47.5Z",
      eye: "M23.5 29.5L32.5 28L33 32.5L24.5 33.5Z",
      spark: "M27 29.5H30.5V31.5H27Z",
      wonEye: "M23.5 31Q28.5 34 33 30.5Q28.5 32 23.5 31Z",
      grow: [
        { lo: "M32 4L24 1L28 15ZM52 8L61 5L54 22Z", hi: "M32 4L24 1L28 15Z", red: "M52 8L61 5L54 22Z" },
        { lo: "M4 37L1 45L18 48ZM46 46L61 53L41 59Z", hi: "M4 37L1 45L18 48Z", red: "M46 46L61 53L41 59Z" },
        { lo: "M48 18L63 22L60 47L48 61L24 62L36 53L51 45L53 27Z", red: "M48 18L63 22L60 47L48 61L39 54L51 45L53 27Z" },
      ],
    },

    // 08. KELPIE (REBUILT — replaces lollipop Skewer)
    // Proud S-curved abyssal Sea-Horse Dragon facing LEFT: spiny dorsal fin-crest arching along the neck, slender sea-dragon snout, curved ear-fin!
    kelpie: {
      lo: "M25 6L35 12L46 4L44 17L57 18L47 28L57 38L44 43L49 58L29 56L28 40L6 39L19 29L13 21L24 16Z",
      mid: "M35 12L46 4L44 17L57 18L47 28L57 38L44 43L49 58L29 56L33 41L41 28Z",
      hi: "M25 6L24 16L13 21L19 29L6 39L26 37L29 22L36 14Z",
      red: "M46 4L44 17L57 18L47 28L57 38L44 43L37 33L40 16ZM29 47L44 47L49 58L29 56Z",
      voids: "M21 22L34 20L34 28.5L22 29ZM9 35L28 33L25 38L10 38Z",
      eye: "M23 23.5L32.5 22L32 26.5L23.5 27Z",
      spark: "M26.5 23.5H30V25.5H26.5Z",
      wonEye: "M23 25Q28 28 32.5 24.5Q28 26 23 25Z",
      grow: [
        { lo: "M25 6L15 2L22 15ZM35 12L37 1L43 11Z", hi: "M25 6L15 2L22 15Z", red: "M35 12L37 1L43 11Z" },
        { lo: "M29 45L14 55L31 62L36 54Z", hi: "M29 45L14 55L31 62L32 53Z" },
        { lo: "M51 9L63 11L60 28L63 48L47 62L42 54L54 43L52 24Z", red: "M51 9L63 11L60 28L63 48L47 62L44 53L54 43L52 24Z" },
      ],
    },

    // 09. MYRM — Deep-cleft heart-shaped Army-Ant Soldier cranium (slimmed cleanly to ~33% ink) over crossing sickle mandibles
    myrm: {
      lo: "M19 7Q29 7 32 23Q35 7 45 7Q55 10 52 29L44 41L49 56L35 58L32 49L29 58L15 56L20 41L12 29Q9 10 19 7Z",
      mid: "M35 12Q40 7 45 7Q55 10 52 29L44 41L49 56L35 58L33 43L42 32Z",
      hi: "M19 7Q29 7 32 23L28 33L20 41L12 29Q9 10 19 7ZM15 56L20 41L26 48L29 58Z",
      red: "M17 12Q26 12 31 24Q36 12 47 12Q51 17 49 28L32 32L15 28Q13 17 17 12Z",
      voids: "M16 29L29 33L27 39.5L16.5 36.5ZM48 29L35 33L37 39.5L47.5 36.5ZM22 46L32 52L42 46L37 56H27Z",
      eye: "M18.5 31L27.5 34L26 37.5L18 35.5ZM45.5 31L36.5 34L38 37.5L46 35.5Z",
      spark: "M21.5 33.5H24.5V35.5H21.5ZM39.5 33.5H42.5V35.5H39.5Z",
      wonEye: "M18.5 34Q23 37 27.5 35ZM45.5 34Q41 37 36.5 35Z",
      grow: [
        { lo: "M14 10L4 3L11 19ZM50 10L60 3L53 19Z", hi: "M14 10L4 3L11 19Z", red: "M50 10L60 3L53 19Z" },
        { lo: "M14 48L4 55L18 62L25 56ZM50 48L60 55L46 62L39 56Z", hi: "M14 48L4 55L18 62L25 56Z", red: "M50 48L60 55L46 62L39 56Z" },
        { lo: "M8 22L1 36L13 44ZM56 22L63 36L51 44ZM26 22L32 4L38 22Z", hi: "M8 22L1 36L13 44ZM26 22L32 4V22Z", red: "M56 22L63 36L51 44ZM32 4L38 22H32Z" },
      ],
    },

    // 10. SPOUT — Iconic Notre-Dame profile rain-spout gargoyle lunging LEFT off its stone corbel!
    spout: {
      lo: "M35 16L58 5L49 23L61 24L49 36L52 55L34 55L26 44L6 45L19 37L6 29L22 22Z",
      mid: "M37 18L58 5L49 23L61 24L49 36L52 55L34 55L34 40L44 28Z",
      hi: "M35 16L22 22L6 29L22 30L35 21ZM19 37L6 45L26 44L30 40Z",
      red: "M44 13L58 5L49 23L42 20ZM27 42L38 42L34 55Z",
      voids: "M23 25L37 22L36 30.5L24.5 31.5ZM8 32L29 36L11 43L31 42L34 34Z",
      eye: "M25.5 26.5L35 24.5L34.5 28.5L26.5 29.5Z",
      spark: "M29 26H32.5V28H29Z",
      wonEye: "M25.5 28Q30.5 30.5 35 27Q30.5 28.5 25.5 28Z",
      grow: [
        { lo: "M35 16L43 2L45 14Z", hi: "M35 16L43 2L41 14Z", red: "M41 14L43 2L45 14Z" },
        { lo: "M51 35L63 40L52 54Z", red: "M51 35L63 40L52 54Z" },
        { lo: "M36 53H62V62H28ZM49 21L63 13L62 29Z", hi: "M36 53H48V62H28Z", red: "M49 21L63 13L62 29ZM48 53H62V62H48Z" },
      ],
    },

    // 11. SHEARS — Bone-skull predator crowned by twin hollow scissor-rings & crossed X-mandible blades
    shears: {
      lo: "M13 6A9 9 0 1 0 25 22L17 31L20 42L12 58L32 47L52 58L44 42L47 31L39 22A9 9 0 1 0 51 6L32 17Z",
      mid: "M34 17L51 6A9 9 0 1 1 39 22L47 31L44 42L52 58L32 47L33 36L42 29Z",
      hi: "M13 6A9 9 0 1 0 25 22L17 31L20 42L12 58L27 46L24 31L32 17Z",
      red: "M24 20L32 15L40 20L32 27ZM32 42L52 58L38 45Z",
      voids: "M12 11A4.5 4.5 0 1 0 20 17A4.5 4.5 0 1 0 12 11ZM44 11A4.5 4.5 0 1 0 52 17A4.5 4.5 0 1 0 44 11ZM20 28.5L30.5 32L29 38L20 35.5ZM44 28.5L33.5 32L35 38L44 35.5Z",
      eye: "M22 30.5L29.5 33L28 36.5L21.5 34.5ZM42 30.5L34.5 33L36 36.5L42.5 34.5Z",
      spark: "M24.5 33H27.5V35H24.5ZM36.5 33H39.5V35H36.5Z",
      wonEye: "M22 33.5Q25.5 36.5 29.5 34.5ZM42 33.5Q38.5 36.5 34.5 34.5Z",
      grow: [
        { lo: "M27 15L32 2L37 15Z", hi: "M27 15L32 2V15Z", red: "M32 2L37 15H32Z" },
        { lo: "M17 31L4 36L16 46ZM47 31L60 36L48 46Z", hi: "M17 31L4 36L16 46Z", red: "M47 31L60 36L48 46Z" },
        { lo: "M12 58L4 63L26 53ZM52 58L60 63L38 53ZM4 16L1 29L15 27ZM60 16L63 29L49 27Z", hi: "M12 58L4 63L26 53ZM4 16L1 29L15 27Z", red: "M52 58L60 63L38 53ZM60 16L63 29L49 27Z" },
      ],
    },

    // 12. CHATTER (REBUILT — replaces cute Hush)
    // Manic Wooden Nutcracker Nightmare: flared shako crown, huge spiked handlebar mustache-wings, wild eyes & snapping hinged wooden jaw!
    chatter: {
      lo: "M16 4L32 8L48 4L45 19L48 31L62 35L53 45L45 42L43 58H21L19 42L11 45L2 35L16 31L19 19Z",
      mid: "M33 8L48 4L45 19L48 31L62 35L53 45L45 42L43 58H32V42L44 37Z",
      hi: "M16 4L33 8L28 21L16 31L2 35L11 45L19 42L21 58H29L25 41Z",
      red: "M16 4L32 8L48 4L45 19H19ZM21 43H43V56H21Z",
      voids: "M19 23L30 27L29 33H19ZM45 23L34 27L35 33H45ZM23 44H27.5V54H23ZM30 44H34V55H30ZM36.5 44H41V54H36.5Z",
      eye: "M21 25L29 28V31.5H21ZM43 25L35 28V31.5H43Z",
      spark: "M23.5 27.5H26.5V29.5H23.5ZM37.5 27.5H40.5V29.5H37.5Z",
      wonEye: "M21 28.5Q25 25.5 29 29ZM43 28.5Q39 25.5 35 29Z",
      grow: [
        { lo: "M26 7L32 0L38 7Z", hi: "M26 7L32 0V7Z", red: "M32 0L38 7H32Z" },
        { lo: "M13 44L3 53L19 57ZM51 44L61 53L45 57Z", hi: "M13 44L3 53L19 57Z", red: "M51 44L61 53L45 57Z" },
        { lo: "M8 4L14 19L3 27L16 31ZM56 4L50 19L61 27L48 31ZM20 57L32 64L44 57Z", hi: "M8 4L14 19L3 27L16 31Z", red: "M56 4L50 19L61 27L48 31ZM23 57L32 64L41 57Z" },
      ],
    },
  },
}
