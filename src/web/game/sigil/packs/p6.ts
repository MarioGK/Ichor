/**
 * Batch 4 (Pack 6 — 12 New Beings: 6 Human + 6 Monster → 72 Total!).
 * Worlds: Monks & Prophets, Theatre & Carnival, Fire & Forge, Kings & Queens, Machines of Bone, Sea & Depth, Hunters & Wood.
 */

import type { BeingPack } from "../types.ts"
import noon from "../portraits/noon.png" with { type: "dataurl" }
import stoker from "../portraits/stoker.png" with { type: "dataurl" }
import czar from "../portraits/czar.png" with { type: "dataurl" }
import vein from "../portraits/vein.png" with { type: "dataurl" }

export const PACK_P6: BeingPack = {
  portraits: { noon, stoker, czar, vein },
  specs: [
    // 6 HUMAN
    { id: "bell", name: "Bell", archetype: "Cracked Temple Bell", world: "monks-prophets", group: "human", finish: "silver", mood: "calm", role: "warden", pack: "p6", line: "Inverted forged iron temple bell with a split rim and glowing clapper-eye; tolls when guards fail." },
    { id: "censer", name: "Censer", archetype: "Hanging Thurible", world: "monks-prophets", group: "human", finish: "split", mood: "wise", role: "healer", pack: "p6", line: "Pierced gothic incense-cage suspended from a top ring; burns out stale corruption slowly." },
    { id: "noon", name: "Noon", archetype: "Comedy-Tragedy Split", world: "theatre-carnival", group: "human", finish: "silver", mood: "sly", role: "seer", pack: "p6", line: "Two overlapping stage masks joined diagonally—one smiling, one weeping; reads both sides of every diff." },
    { id: "stoker", name: "Stoker", archetype: "Furnace-Visor Smith", world: "fire-forge", group: "human", finish: "crimson", mood: "grim", role: "smith", pack: "p6", line: "Sloped iron welding-cowl with glaring ember eyes and a respirator snout; runs hot builds non-stop." },
    { id: "czar", name: "Czar", archetype: "Onion-Dome Sovereign", world: "kings-queens", group: "human", finish: "split", mood: "proud", role: "mason", pack: "p6", line: "Bulbous imperial spire-crown over a high-collared court mask; rules architecture with iron calm." },
    { id: "vein", name: "Vein", archetype: "Sinew-Mask Alchemist", world: "machines-bone", group: "human", finish: "silver", mood: "calm", role: "healer", pack: "p6", line: "Narrow alabaster mask wired with arterial tubes into her jaw; mends live systems without downtime." },
    // 6 MONSTER
    { id: "pyre", name: "Pyre", archetype: "Brazier Fire-Skull", world: "fire-forge", group: "monster", finish: "crimson", mood: "mad", role: "smith", pack: "p6", line: "Open iron brazier-skull erupting with jagged flames; burns legacy hacks into clean ashes." },
    { id: "slag", name: "Slag", archetype: "Molten-Jaw Titan", world: "fire-forge", group: "monster", finish: "split", mood: "grim", role: "mason", pack: "p6", line: "Brooding volcanic brow and lava-split iron jaw; tempers brittle code into bedrock." },
    { id: "bore", name: "Bore", archetype: "Ram-Engine Minotaur", world: "machines-bone", group: "monster", finish: "silver", mood: "proud", role: "warden", pack: "p6", line: "Horned bone-engine bull with bolted steel cheek-pistons and a commanding brow; breaks bottlenecks." },
    { id: "weft", name: "Weft", archetype: "Six-Eyed Bone-Weaver", world: "machines-bone", group: "monster", finish: "split", mood: "sly", role: "scout", pack: "p6", line: "Predatory bone-arachnid with arched brow-eyes and interlocking fangs; threads parallel tasks cleanly." },
    { id: "trench", name: "Trench", archetype: "Abyssal Shark-Fiend", world: "sea-depth", group: "monster", finish: "crimson", mood: "mad", role: "scout", pack: "p6", line: "Dorsal-finned deep shark with scarred gill-cheeks and razor teeth; hunts regressions in the dark." },
    { id: "tusk", name: "Tusk", archetype: "Mammoth-Skull Sage", world: "hunters-wood", group: "monster", finish: "crimson", mood: "wise", role: "seer", pack: "p6", line: "Domed crimson mammoth skull with solemn deep-set eyes and sweeping carved ivory tusks." },
  ],
  sculpts: {
    // BELL — Inverted forged iron temple bell worn as a helm, top loop, flared cracked lip & swinging clapper-eye
    bell: {
      lo: "M27 5H37V11Q48 15 49 34L57 52H39L32 59L25 52H7L15 34Q16 15 27 11Z",
      mid: "M34 11Q48 15 49 34L57 52H33V38L44 31Z",
      hi: "M27 5H34V12Q22 16 20 34L14 52H7L15 34Q16 15 27 11Z",
      red: "M42 36L48 52H41L39 40ZM28 49H36L32 59Z",
      voids: "M29 7H35V10H29ZM19 29H45V38H19ZM25 51H39L32 58Z",
      eye: "M22 31H42V36H22ZM32 50A3.5 3.5 0 1 0 32 57A3.5 3.5 0 1 0 32 50Z",
      spark: "M28 32.5H36V34.5H28Z",
      wonEye: "M22 33.5H42V35H22Z",
      grow: [
        { lo: "M22 2H42V7H22Z", hi: "M22 2H32V7H22Z", red: "M32 2H42V7H32Z" },
        { lo: "M4 51L1 57H19L16 51ZM60 51L63 57H45L48 51Z", hi: "M4 51L1 57H19L16 51Z", red: "M60 51L63 57H45L48 51Z" },
        { lo: "M8 14L2 25L12 31L15 21ZM56 14L62 25L52 31L49 21ZM26 56L32 63L38 56Z", hi: "M8 14L2 25L12 31L15 21Z", red: "M56 14L62 25L52 31L49 21ZM26 56L32 63L38 56Z" },
      ],
    },

    // CENSER — Hanging gothic incense-cage suspended from a top chain ring with diamond ember vents
    censer: {
      lo: "M32 3A5 5 0 1 1 31.9 3ZM22 14L32 10L42 14L50 32L42 52L32 59L22 52L14 32Z",
      mid: "M32 10L42 14L50 32L42 52L32 59V40L44 32Z",
      hi: "M32 10L22 14L14 32L22 52L32 59V40L21 32Z",
      red: "M21 21L32 16L43 21L46 32L43 44L32 50L21 44L18 32Z",
      voids: "M32 5.5A2.5 2.5 0 1 0 32 10.5A2.5 2.5 0 1 0 32 5.5ZM23 23L28 29L23 35L18 29ZM41 23L46 29L41 35L36 29ZM32 35L37 42L32 49L27 42Z",
      eye: "M23 25.5L26.5 29L23 32.5L19.5 29ZM41 25.5L44.5 29L41 32.5L37.5 29Z",
      spark: "M22 28H24V30H22ZM40 28H42V30H40ZM31 40H33V44H31Z",
      wonEye: "M19.5 29.5Q23 32.5 26.5 29.5ZM37.5 29.5Q41 32.5 44.5 29.5Z",
      grow: [
        { lo: "M14 32L6 25L12 38ZM50 32L58 25L52 38Z", hi: "M14 32L6 25L12 38Z", red: "M50 32L58 25L52 38Z" },
        { lo: "M12 19Q5 8 19 6L21 15ZM52 19Q59 8 45 6L43 15Z", red: "M12 19Q5 8 19 6L21 15ZM52 19Q59 8 45 6L43 15Z" },
        { lo: "M4 34Q1 14 14 4L10 24L17 49L10 56ZM60 34Q63 14 50 4L54 24L47 49L54 56Z", hi: "M4 34Q1 14 14 4L10 24L17 49L10 56Z", red: "M60 34Q63 14 50 4L54 24L47 49L54 56Z" },
      ],
    },

    // NOON — Twin overlapping comedy/tragedy split stage mask (left tilted smiling silver, right lower frowning shadow)
    noon: {
      lo: "M10 15L28 9L41 17L55 21L52 46L37 58L24 51L12 45L8 29Z",
      mid: "M35 15L55 21L52 46L37 58L29 48L35 28Z",
      hi: "M10 15L28 9L41 17L33 44L24 51L12 45L8 29Z",
      red: "M35 15L41 17L32 51L26 48Z",
      voids: "M13 24Q21 19 28 24Q21 29 13 24ZM38 33Q45 38 51 33Q45 29 38 33ZM14 36Q22 44 29 36Q22 40 14 36ZM34 48Q41 42 48 48Q41 45 34 48Z",
      eye: "M15 24Q21 21 26.5 24Q21 27 15 24ZM39.5 33Q45 36 49.5 33Q45 31 39.5 33Z",
      spark: "M19.5 23.5H22V25H19.5ZM43.5 32.5H46V34H43.5Z",
      wonEye: "M15 25Q21 22 26.5 25ZM39.5 34Q45 36.5 49.5 34Z",
      grow: [
        { lo: "M17 11L23 2L31 10ZM46 18L59 12L54 23Z", hi: "M17 11L23 2L31 10Z", red: "M46 18L59 12L54 23Z" },
        { lo: "M4 25L11 19L10 44L3 38ZM54 25L61 32L57 52L50 47Z", hi: "M4 25L11 19L10 44L3 38Z", red: "M54 25L61 32L57 52L50 47Z" },
        { lo: "M7 44L11 60L28 54ZM40 57L57 62L60 44L52 46Z", hi: "M7 44L11 60L28 54Z", red: "M40 57L57 62L60 44L52 46Z" },
      ],
    },

    // STOKER (Broad sloped flat-topped foundry welding-hood with bolted cheek-vents, glaring ember eyes & respirator jaw)
    stoker: {
      lo: "M12 10H52L58 29L51 39L42 57H22L13 39L6 29Z",
      mid: "M34 10H52L58 29L51 39L42 57H32V42L46 31Z",
      hi: "M12 10H34L29 22L6 29ZM13 39L26 41L29 57H22Z",
      red: "M15 20H49L53 31L46 43L39 55H25L18 43L11 31Z",
      voids: "M15 25L30 29L28 35.5L16 33ZM49 25L34 29L36 35.5L48 33ZM22 43H42L40 53H24ZM25 46H39V49H25Z",
      eye: "M17.5 27.5L29 30L27.5 34L18 32ZM46.5 27.5L35 30L36.5 34L46 32Z",
      spark: "M22 30H25V32H22ZM39 30H42V32H39Z",
      wonEye: "M17.5 31Q23 34 29 31.5ZM46.5 31Q41 34 35 31.5Z",
      grow: [
        { lo: "M18 10L21 2L32 7L43 2L46 10Z", hi: "M18 10L21 2L32 7V10H18Z", red: "M32 7L43 2L46 10H32Z" },
        { lo: "M3 29L10 24L13 46L5 43ZM61 29L54 24L51 46L59 43Z", hi: "M3 29L10 24L13 46L5 43Z", red: "M61 29L54 24L51 46L59 43Z" },
        { lo: "M12 48L8 62H56L52 48L42 56H22ZM25 6L32 0L39 6Z", hi: "M12 48L8 62H32V56H22Z", red: "M25 6L32 0L39 6ZM32 56H42L52 48L56 62H32Z" },
      ],
    },

    // CZAR — Tall onion-domed imperial iron crown (bulb + needle spire) over a high-collared court mask
    czar: {
      lo: "M32 2L35 12Q46 16 44 27L52 34L48 56L32 60L16 56L12 34L20 27Q18 16 29 12Z",
      mid: "M32 2L35 12Q46 16 44 27L52 34L48 56L32 60V43L43 36Z",
      hi: "M32 2L29 12Q18 16 20 27L32 24ZM12 34L21 29L32 33V60L16 56Z",
      red: "M32 2L35 12Q46 16 44 27H20Q18 16 29 12ZM16 46L32 51L48 46L46 56L32 60L18 56Z",
      voids: "M20 33L30 35L28 40H20ZM44 33L34 35L36 40H44ZM26 44H38L32 47Z",
      eye: "M21.5 34.5L29 36L28 38.5H21.5ZM42.5 34.5L35 36L36 38.5H42.5Z",
      spark: "M24 36H27V37.5H24ZM37 36H40V37.5H37Z",
      wonEye: "M21.5 37H29V38.5H21.5ZM35 37H42.5V38.5H35Z",
      grow: [
        { lo: "M25 7H39V10H25Z", hi: "M25 7H32V10H25Z", red: "M32 7H39V10H32Z" },
        { lo: "M12 16Q16 10 21 16Q20 24 14 27Q8 24 12 16ZM52 16Q48 10 43 16Q44 24 50 27Q56 24 52 16Z", hi: "M12 16Q16 10 21 16Q20 24 14 27Q8 24 12 16Z", red: "M52 16Q48 10 43 16Q44 24 50 27Q56 24 52 16Z" },
        { lo: "M3 31L13 29L15 58L6 54ZM61 31L51 29L49 58L58 54Z", hi: "M3 31L13 29L15 58L6 54Z", red: "M61 31L51 29L49 58L58 54Z" },
      ],
    },

    // VEIN (Redrawn as a serene bone-wired alchemist — narrow aristocratic mask with sad calm eyes & curved crimson sinew tubes feeding her jaw)
    vein: {
      lo: "M32 7Q45 9 47 24L45 43L32 58L19 43L17 24Q19 9 32 7ZM17 29Q7 34 11 49L22 51L21 46Q14 44 16 35ZM47 29Q57 34 53 49L42 51L43 46Q50 44 48 35Z",
      mid: "M32 7Q45 9 47 24L45 43L32 58V41L41 32Z",
      hi: "M32 7Q19 9 17 24L19 43L32 58L27 42L24 23Q26 12 32 10Z",
      red: "M17 29Q7 34 11 49L22 51L21 46Q14 44 16 35ZM47 29Q57 34 53 49L42 51L43 46Q50 44 48 35ZM27 45H37L32 52Z",
      voids: "M20 27Q25 24 30 29Q25 34 20 27ZM44 27Q39 24 34 29Q39 34 44 27Z",
      eye: "M21.5 28Q25 26 29 29Q25 32 21.5 28ZM42.5 28Q39 26 35 29Q39 32 42.5 28Z",
      spark: "M24.5 28.5H26.5V30H24.5ZM37.5 28.5H39.5V30H37.5Z",
      wonEye: "M21.5 29.5Q25 32 29 29.5ZM42.5 29.5Q39 32 35 29.5Z",
      grow: [
        { lo: "M27 8L32 1L37 8Z", red: "M27 8L32 1L37 8Z" },
        { lo: "M18 18Q6 18 5 35L11 33Q11 23 18 23ZM46 18Q58 18 59 35L53 33Q53 23 46 23Z", red: "M18 18Q6 18 5 35L11 33Q11 23 18 23ZM46 18Q58 18 59 35L53 33Q53 23 46 23Z" },
        { lo: "M10 49Q14 62 32 62Q50 62 54 49L46 50Q44 58 32 58Q20 58 18 50Z", hi: "M10 49Q14 62 32 62V58Q20 58 18 50Z", red: "M32 58Q44 58 46 50L54 49Q50 62 32 62Z" },
      ],
    },

    // PYRE — Open iron brazier-skull whose entire top is a fire-basket erupting with towering jagged flames
    pyre: {
      lo: "M15 21L19 7L26 17L32 3L38 17L45 7L49 21L56 24L49 41L42 56H22L15 41L8 24Z",
      mid: "M32 24H56L49 41L42 56H32V42L45 36Z",
      hi: "M8 24H32V30L14 31ZM15 41L28 43L30 56H22Z",
      red: "M15 23L19 7L26 17L32 3L38 17L45 7L49 23Z",
      voids: "M17 31L30 34L28 41L18 39ZM47 31L34 34L36 41L46 39ZM25 46H39L36 53H28Z",
      eye: "M19 33L29 35.5L27.5 39.5L19.5 37.5ZM45 33L35 35.5L36.5 39.5L44.5 37.5Z",
      spark: "M23 35.5H26V37.5H23ZM38 35.5H41V37.5H38ZM31 9L32 5L33 9L32 14Z",
      wonEye: "M19 36.5Q24 39.5 29 37ZM45 36.5Q40 39.5 35 37Z",
      grow: [
        { lo: "M9 21L10 8L18 19ZM55 21L54 8L46 19Z", red: "M9 21L10 8L18 19ZM55 21L54 8L46 19Z" },
        { lo: "M3 24L9 43L18 46L13 24ZM61 24L55 43L46 46L51 24Z", hi: "M3 24L9 43L18 46L13 24Z", red: "M61 24L55 43L46 46L51 24Z" },
        { lo: "M2 15L8 2L19 12L26 1L32 10L38 1L45 12L56 2L62 15L55 25H9Z", red: "M2 15L8 2L19 12L26 1L32 10L38 1L45 12L56 2L62 15L55 25H9Z" },
      ],
    },

    // SLAG (Redrawn as a brooding molten-jawed volcanic titan with heavy furrowed brow-plates, glaring ember eyes & split lava-jaw)
    slag: {
      lo: "M14 12L26 8L32 14L38 8L50 12L56 27L47 41L43 56L32 51L21 56L17 41L8 27Z",
      mid: "M32 14L38 8L50 12L56 27L47 41L43 56L32 51V36L45 27Z",
      hi: "M14 12L26 8L32 14L27 25L8 27ZM17 41L29 42L28 53L21 56Z",
      red: "M27 12L32 23L37 12L34 39L32 55L30 39ZM18 41H46L42 52L32 48L22 52Z",
      voids: "M14 27L29 31.5L26 37.5L15 34.5ZM50 27L35 31.5L38 37.5L49 34.5ZM23 44H41L37 49H27Z",
      eye: "M16.5 29L28 32.5L25.5 36L17 33.5ZM47.5 29L36 32.5L38.5 36L47 33.5Z",
      spark: "M21 32H24V34H21ZM40 32H43V34H40Z",
      wonEye: "M16.5 32.5Q22 35.5 28 33ZM47.5 32.5Q42 35.5 36 33Z",
      grow: [
        { lo: "M12 13L7 3L21 10ZM52 13L57 3L43 10Z", hi: "M12 13L7 3L21 10Z", red: "M52 13L57 3L43 10Z" },
        { lo: "M3 29L12 24L16 46L6 45ZM61 29L52 24L48 46L58 45Z", hi: "M3 29L12 24L16 46L6 45Z", red: "M61 29L52 24L48 46L58 45Z" },
        { lo: "M24 9L32 1L40 9ZM17 52L32 63L47 52L39 54L32 58L25 54Z", red: "M24 9L32 1L40 9ZM17 52L32 63L47 52L32 56Z" },
      ],
    },

    // BORE (Replaced Piston: proud horned bone-engine minotaur with curved forged ram-horns, fierce commanding brow & heavy iron jaw)
    bore: {
      lo: "M6 8Q16 5 23 15H41Q48 5 58 8Q60 22 48 27L52 39L43 56H21L12 39L16 27Q4 22 6 8Z",
      mid: "M33 15H41Q48 5 58 8Q60 22 48 27L52 39L43 56H32V40L44 31Z",
      hi: "M6 8Q16 5 23 15H33L28 26L16 27Q4 22 6 8ZM12 39L26 42L28 56H21Z",
      red: "M23 15H41L44 24H20ZM21 43H43L40 53H24Z",
      voids: "M16 27L30 30.5L28 37L17 34.5ZM48 27L34 30.5L36 37L47 34.5ZM25 45H39V51H25Z",
      eye: "M18.5 29L29 31.5L27.5 35L19 33.5ZM45.5 29L35 31.5L36.5 35L45 33.5Z",
      spark: "M22.5 31.5H25.5V33.5H22.5ZM38.5 31.5H41.5V33.5H38.5Z",
      wonEye: "M18.5 32.5Q23.5 35.5 29 33ZM45.5 32.5Q40.5 35.5 35 33Z",
      grow: [
        { lo: "M2 16Q1 2 14 2L11 12Q7 14 8 23ZM62 16Q63 2 50 2L53 12Q57 14 56 23Z", hi: "M2 16Q1 2 14 2L11 12Q7 14 8 23Z", red: "M62 16Q63 2 50 2L53 12Q57 14 56 23Z" },
        { lo: "M6 37L13 33L19 54L9 53ZM58 37L51 33L45 54L55 53Z", hi: "M6 37L13 33L19 54L9 53Z", red: "M58 37L51 33L45 54L55 53Z" },
        { lo: "M25 15L32 2L39 15ZM18 55L32 63L46 55Z", hi: "M25 15L32 2V15Z", red: "M32 2L39 15H32ZM18 55L32 63L46 55Z" },
      ],
    },

    // WEFT (Replaced Spindle: predatory six-eyed bone-weaver arachnid with sculpted spider-head, arched sly brow & curved interlocking fangs)
    weft: {
      lo: "M17 11L32 7L47 11L55 26L50 42L42 58L36 47L32 51L28 47L22 58L14 42L9 26Z",
      mid: "M32 7L47 11L55 26L50 42L42 58L36 47L32 51V36L45 27Z",
      hi: "M17 11L32 7L29 24L14 31L14 42L22 58L26 44L20 26Z",
      red: "M18 17L32 12L46 17L50 37L32 45L14 37Z",
      voids: "M15 26L28 29L26 37L16 35ZM49 26L36 29L38 37L48 35ZM27 21L32 18L37 21L32 26ZM26 42L32 48L38 42L32 44Z",
      eye: "M17.5 28L26.5 30L25 35L18 33.5ZM46.5 28L37.5 30L39 35L46 33.5ZM29 21.5L32 19.5L35 21.5L32 24.5ZM18 22L22 24L19 26ZM46 22L42 24L45 26Z",
      spark: "M21 30.5H23.5V32.5H21ZM40.5 30.5H43V32.5H40.5ZM31 21H33V23H31Z",
      wonEye: "M17.5 32Q22 35 26.5 32.5ZM46.5 32Q42 35 37.5 32.5Z",
      grow: [
        { lo: "M10 18L2 8L15 11ZM54 18L62 8L49 11Z", hi: "M10 18L2 8L15 11Z", red: "M54 18L62 8L49 11Z" },
        { lo: "M9 34L1 45L14 46ZM55 34L63 45L50 46Z", hi: "M9 34L1 45L14 46Z", red: "M55 34L63 45L50 46Z" },
        { lo: "M2 23L11 16L9 37L2 34ZM62 23L53 16L55 37L62 34ZM21 56L16 63L28 53ZM43 56L48 63L36 53Z", hi: "M2 23L11 16L9 37L2 34ZM21 56L16 63L28 53Z", red: "M62 23L53 16L55 37L62 34ZM43 56L48 63L36 53Z" },
      ],
    },

    // TRENCH (Replaced Maw: terrifying abyssal shark-fiend with swept dorsal crest, scarred gill-cheeks, slanted predator eyes & razor grin)
    trench: {
      lo: "M32 3L41 16L54 22L58 34L48 48L32 59L16 48L6 34L10 22L23 16Z",
      mid: "M32 3L41 16L54 22L58 34L48 48L32 59V41L46 31Z",
      hi: "M32 3L23 16L10 22L6 34L19 31L28 21ZM16 48L26 44L30 58Z",
      red: "M12 24L32 18L52 24L54 36L46 47L32 55L18 47L10 36Z",
      voids: "M13 27L29 31.5L26 37L14 34ZM51 27L35 31.5L38 37L50 34ZM19 41L24 49L28 42L32 50L36 42L40 49L45 41L41 53H23Z",
      eye: "M15.5 29L28 32.5L25.5 35.5L16 33ZM48.5 29L36 32.5L38.5 35.5L48 33Z",
      spark: "M20 31.5H23V33.5H20ZM41 31.5H44V33.5H41Z",
      wonEye: "M15.5 32Q21.5 35 28 33ZM48.5 32Q42.5 35 36 33Z",
      grow: [
        { lo: "M26 14L32 0L38 14Z", hi: "M26 14L32 0V14Z", red: "M32 0L38 14H32Z" },
        { lo: "M2 27L10 21L8 42L2 38ZM62 27L54 21L56 42L62 38Z", hi: "M2 27L10 21L8 42L2 38Z", red: "M62 27L54 21L56 42L62 38Z" },
        { lo: "M10 42L3 58L22 57L17 48ZM54 42L61 58L42 57L47 48Z", hi: "M10 42L3 58L22 57L17 48Z", red: "M54 42L61 58L42 57L47 48Z" },
      ],
    },

    // TUSK (Redrawn as a majestic ancient mammoth-skull sage — real domed skull, solemn hooded brow, long trunk-ridge & sweeping ivory tusks)
    tusk: {
      lo: "M17 10Q32 4 47 10L53 26L48 41L38 45L35 59H29L26 45L16 41L11 26ZM11 33Q3 44 13 58L19 52Q13 44 16 37ZM53 33Q61 44 51 58L45 52Q51 44 48 37Z",
      mid: "M32 7Q41 8 47 10L53 26L48 41L38 45L35 59H32V38L44 28Z",
      hi: "M11 33Q3 44 13 58L19 52Q13 44 16 37ZM53 33Q61 44 51 58L45 52Q51 44 48 37ZM17 10Q25 7 32 7V24L15 26Z",
      red: "M16 14Q32 9 48 14L50 28L44 40L32 44L20 40L14 28Z",
      voids: "M16 25L29 29L27 36L17 34ZM48 25L35 29L37 36L47 34ZM29 14L32 10L35 14L32 20Z",
      eye: "M18.5 27.5L28 30.5L26.5 34.5L19 33ZM45.5 27.5L36 30.5L37.5 34.5L45 33Z",
      spark: "M22 30.5H25V32.5H22ZM39 30.5H42V32.5H39Z",
      wonEye: "M18.5 31Q23 34 28 31.5ZM45.5 31Q41 34 36 31.5Z",
      grow: [
        { lo: "M26 8L32 1L38 8Z", hi: "M26 8L32 1V8Z", red: "M32 1L38 8H32Z" },
        { lo: "M11 16L2 10L5 31L12 26ZM53 16L62 10L59 31L52 26Z", hi: "M11 16L2 10L5 31L12 26Z", red: "M53 16L62 10L59 31L52 26Z" },
        { lo: "M6 39Q0 55 18 63L22 56Q10 51 11 40ZM58 39Q64 55 46 63L42 56Q54 51 53 40Z", hi: "M6 39Q0 55 18 63L22 56Q10 51 11 40ZM58 39Q64 55 46 63L42 56Q54 51 53 40Z" },
      ],
    },
  },
}
