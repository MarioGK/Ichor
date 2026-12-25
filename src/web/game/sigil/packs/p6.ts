/**
 * Batch 4 (Pack 6 — 12 New Beings: 6 Human + 6 Monster → 72 Total!).
 * Worlds: Monks & Prophets, Theatre & Carnival, Fire & Forge, Kings & Queens, Machines of Bone, Sea & Depth, Hunters & Wood.
 */

import type { BeingPack } from "../types.ts"

export const PACK_P6: BeingPack = {
  specs: [
    // 6 HUMAN
    { id: "bell", name: "Bell", archetype: "Cracked Temple Bell", world: "monks-prophets", group: "human", finish: "silver", mood: "calm", role: "warden", pack: "p6", line: "Inverted forged iron temple bell with a split rim and glowing clapper-eye; tolls when guards fail." },
    { id: "censer", name: "Censer", archetype: "Hanging Thurible", world: "monks-prophets", group: "human", finish: "split", mood: "wise", role: "healer", pack: "p6", line: "Pierced gothic incense-cage suspended from a top ring; burns out stale corruption slowly." },
    { id: "noon", name: "Noon", archetype: "Comedy-Tragedy Split", world: "theatre-carnival", group: "human", finish: "silver", mood: "sly", role: "seer", pack: "p6", line: "Two overlapping stage masks joined diagonally—one smiling, one weeping; reads both sides of every diff." },
    { id: "stoker", name: "Stoker", archetype: "Foundry Door-Hood", world: "fire-forge", group: "human", finish: "crimson", mood: "grim", role: "smith", pack: "p6", line: "Riveted iron boiler hood with a glowing coal-door slot; feeds hot pipelines without stopping." },
    { id: "czar", name: "Czar", archetype: "Onion-Dome Sovereign", world: "kings-queens", group: "human", finish: "split", mood: "proud", role: "mason", pack: "p6", line: "Bulbous imperial spire-crown over a high-collared court mask; rules architecture with iron calm." },
    { id: "vein", name: "Vein", archetype: "Piston-Jaw Mask", world: "machines-bone", group: "human", finish: "silver", mood: "calm", role: "healer", pack: "p6", line: "Alabaster surgical mask braced by crimson cheek-pistons; replaces failing parts while live." },
    // 6 MONSTER
    { id: "pyre", name: "Pyre", archetype: "Brazier Fire-Skull", world: "fire-forge", group: "monster", finish: "crimson", mood: "mad", role: "smith", pack: "p6", line: "Open iron brazier-skull erupting with jagged flames; burns legacy hacks into clean ashes." },
    { id: "slag", name: "Slag", archetype: "Magma Crag", world: "fire-forge", group: "monster", finish: "split", mood: "grim", role: "mason", pack: "p6", line: "Asymmetric jagged obsidian crags veined with glowing lava; hardens hot code into bedrock." },
    { id: "piston", name: "Piston", archetype: "Hydraulic Ram-Skull", world: "machines-bone", group: "monster", finish: "silver", mood: "proud", role: "warden", pack: "p6", line: "Bone ram-automaton flanked by heavy side pistons and one cold lens; enforces limits ruthlessly." },
    { id: "spindle", name: "Spindle", archetype: "Bone-Loom Spider", world: "machines-bone", group: "monster", finish: "split", mood: "sly", role: "scout", pack: "p6", line: "Ivory clockwork arachnid with six jewel-eyes and articulated needle legs; weaves fast parallel paths." },
    { id: "maw", name: "Maw", archetype: "Hammerhead Abyss", world: "sea-depth", group: "monster", finish: "crimson", mood: "mad", role: "scout", pack: "p6", line: "Ultra-wide hammerhead T-skull with eyes out on the wing-tips; sweeps wide codebases in one pass." },
    { id: "tusk", name: "Tusk", archetype: "Ancient Mammoth", world: "hunters-wood", group: "monster", finish: "crimson", mood: "wise", role: "seer", pack: "p6", line: "Solemn crimson-hooded mammoth sage framed by massive sweeping downward ivory tusks." },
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

    // STOKER — Heavy riveted cylindrical foundry boiler-hood with a narrow horizontal coal-door visor & offset chimney stack
    stoker: {
      lo: "M18 4H28V12H47L52 20V53L44 58H20L12 53V20L18 12Z",
      mid: "M34 12H47L52 20V53L44 58H32V42L45 36V21H34Z",
      hi: "M18 4H25V13H34V22H12V20L18 12ZM12 37H30V58H20L12 53Z",
      red: "M14 21H50V52L44 56H20L14 52Z",
      voids: "M16 25H48V35H16ZM18 40H46V43H18ZM18 46H46V49H18Z",
      eye: "M19 27.5H45V32.5H19Z",
      spark: "M24 29H40V31H24Z",
      wonEye: "M19 29.5H45V31.5H19Z",
      grow: [
        { lo: "M37 4H46V12H37Z", red: "M37 4H46V12H37ZM18 1L23 5L28 1V5H18Z" },
        { lo: "M4 24H12V48H4ZM52 24H60V48H52Z", hi: "M4 24H12V38H4Z", red: "M52 24H60V48H52Z" },
        { lo: "M15 0L23 4L31 0L28 6H18ZM34 0L41 4L49 0L46 6H37ZM4 51L10 62H54L60 51L51 56H13Z", red: "M15 0L23 4L31 0L28 6H18ZM34 0L41 4L49 0L46 6H37Z", hi: "M4 51L10 62H32V56H13Z" },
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

    // VEIN — Alabaster anatomical mask braced by exposed mechanical crimson-and-steel cheek pistons
    vein: {
      lo: "M32 8L45 14L47 26L56 30V45L47 46L41 58H23L17 46L8 45V30L17 26L19 14Z",
      mid: "M32 8L45 14L47 26L56 30V45L47 46L41 58H32V42L43 35Z",
      hi: "M32 8L19 14L17 26L26 27L32 22ZM18 37L32 41V58H23L17 46Z",
      red: "M9 32H17V43H9ZM47 32H55V43H47ZM25 46H39V51H25Z",
      voids: "M20 26L30 28.5L28 35H20ZM44 26L34 28.5L36 35H44ZM12 30H14.5V45H12ZM49.5 30H52V45H49.5Z",
      eye: "M21.5 28L29 29.5L27.5 33.5H21.5ZM42.5 28L35 29.5L36.5 33.5H42.5Z",
      spark: "M24 29.5H26.5V31.5H24ZM37.5 29.5H40V31.5H37.5Z",
      wonEye: "M21.5 31.5H29V33H21.5ZM35 31.5H42.5V33H35Z",
      grow: [
        { lo: "M10 19H16V30H10ZM48 19H54V30H48Z", hi: "M10 19H16V30H10Z", red: "M48 19H54V30H48Z" },
        { lo: "M3 27H9V49H3ZM55 27H61V49H55Z", hi: "M3 27H9V49H3Z", red: "M55 27H61V49H55Z" },
        { lo: "M14 5L24 3L24 14L14 14ZM40 3L50 5L50 14L40 14ZM16 54L22 63H42L48 54L41 58H23Z", hi: "M14 5L24 3L24 14L14 14ZM16 54L22 63H32V58H23Z", red: "M40 3L50 5L50 14L40 14ZM32 58H41L48 54L42 63H32Z" },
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

    // SLAG — Asymmetric jagged volcanic magma-crag head cleaved by glowing red lava fissures
    slag: {
      lo: "M18 7L35 12L49 6L56 25L50 38L55 51L37 59L17 53L7 37L13 23Z",
      mid: "M35 12L49 6L56 25L50 38L55 51L37 59L33 41L45 29Z",
      hi: "M18 7L35 12L29 27L18 35L17 53L7 37L13 23Z",
      red: "M19 14L33 23L47 13L39 27L52 38L36 39L39 58L29 43L12 41L25 32Z",
      voids: "M15 26L28 31L25 38L14 34ZM48 25L36 31L39 38L49 34Z",
      eye: "M17 28.5L26.5 32L24.5 36L16.5 33ZM46.5 27.5L37.5 32L39.5 36L47.5 33Z",
      spark: "M20.5 31H23.5V33H20.5ZM40.5 31H43.5V33H40.5Z",
      wonEye: "M17 32Q22 35.5 26.5 33ZM47 32Q42 35.5 37.5 33Z",
      grow: [
        { lo: "M12 16L6 4L21 9ZM48 8L59 4L55 21Z", hi: "M12 16L6 4L21 9Z", red: "M48 8L59 4L55 21Z" },
        { lo: "M2 35L9 25L12 49L4 48ZM62 35L54 25L52 49L60 48Z", hi: "M2 35L9 25L12 49L4 48Z", red: "M62 35L54 25L52 49L60 48Z" },
        { lo: "M27 11L36 1L44 10ZM12 52L24 63L37 59L49 63L58 51L47 52L36 56L22 52Z", red: "M27 11L36 1L44 10ZM24 55L36 63L48 55Z" },
      ],
    },

    // PISTON — Bone-and-steel ram-automaton flanked by twin heavy hydraulic cylinders & one cold optical lens
    piston: {
      lo: "M4 17H13V45H4ZM51 17H60V45H51ZM17 12H47L49 38L39 57H25L15 38Z",
      mid: "M34 12H47L49 38L39 57H32V42L43 34ZM51 17H60V45H51Z",
      hi: "M4 17H13V45H4ZM17 12H34V24L16 26ZM16 38L32 42V57H25Z",
      red: "M12 27H17V35H12ZM47 27H52V35H47ZM22 46H42L39 52H25Z",
      voids: "M32 20A10 10 0 1 0 32 40A10 10 0 1 0 32 20ZM6 21H11V24H6ZM53 21H58V24H53Z",
      eye: "M32 24A6 6 0 1 0 32 36A6 6 0 1 0 32 24Z",
      spark: "M30.5 28.5H33.5V31.5H30.5Z",
      wonEye: "M26 30Q32 34 38 30Q32 32 26 30Z",
      grow: [
        { lo: "M6 8H11V18H6ZM53 8H58V18H53Z", hi: "M6 8H11V18H6Z", red: "M53 8H58V18H53Z" },
        { lo: "M6 45H11V57H6ZM53 45H58V57H53ZM24 5H40V12H24Z", hi: "M6 45H11V57H6ZM24 5H32V12H24Z", red: "M53 45H58V57H53ZM32 5H40V12H32Z" },
        { lo: "M1 12H15V17H1ZM49 12H63V17H49ZM1 45H15V50H1ZM49 45H63V50H49ZM26 57H38V63H26Z", hi: "M1 12H15V17H1ZM1 45H15V50H1Z", red: "M49 12H63V17H49ZM49 45H63V50H49ZM26 57H38V63H26Z" },
      ],
    },

    // SPINDLE — Ivory clockwork-bone loom spider with 6 clustered jewel-eyes & curved articulated needle-legs
    spindle: {
      lo: "M10 10L23 20L32 14L41 20L54 10L47 26L60 28L47 36L57 48L42 44L36 57L32 50L28 57L22 44L7 48L17 36L4 28L17 26Z",
      mid: "M32 14L41 20L54 10L47 26L60 28L47 36L57 48L42 44L36 57L32 50L34 34Z",
      hi: "M10 10L23 20L32 14L31 33L28 57L22 44L7 48L17 36L4 28L17 26Z",
      red: "M21 22L32 16L43 22L44 41L32 49L20 41Z",
      voids: "M24 27A3 3 0 1 0 24 33A3 3 0 1 0 24 27ZM40 27A3 3 0 1 0 40 33A3 3 0 1 0 40 27ZM32 23A2.5 2.5 0 1 0 32 28A2.5 2.5 0 1 0 32 23ZM32 34A3 3 0 1 0 32 40A3 3 0 1 0 32 34ZM21 35A2 2 0 1 0 21 39A2 2 0 1 0 21 35ZM43 35A2 2 0 1 0 43 39A2 2 0 1 0 43 35Z",
      eye: "M24 28A2 2 0 1 0 24 32A2 2 0 1 0 24 28ZM40 28A2 2 0 1 0 40 32A2 2 0 1 0 40 28ZM32 24A1.8 1.8 0 1 0 32 27.6A1.8 1.8 0 1 0 32 24ZM32 35A2.2 2.2 0 1 0 32 39.4A2.2 2.2 0 1 0 32 35ZM21 36A1.5 1.5 0 1 0 21 39A1.5 1.5 0 1 0 21 36ZM43 36A1.5 1.5 0 1 0 43 39A1.5 1.5 0 1 0 43 36Z",
      spark: "M23.5 29.5H24.5V30.5H23.5ZM39.5 29.5H40.5V30.5H39.5ZM31.3 36.3H32.7V37.7H31.3Z",
      wonEye: "M21 30H27V31.5H21ZM37 30H43V31.5H37ZM29 37H35V38.5H29Z",
      grow: [
        { lo: "M4 4L16 14L9 20ZM60 4L48 14L55 20Z", hi: "M4 4L16 14L9 20Z", red: "M60 4L48 14L55 20Z" },
        { lo: "M12 47L4 61L22 54ZM52 47L60 61L42 54Z", hi: "M12 47L4 61L22 54Z", red: "M52 47L60 61L42 54Z" },
        { lo: "M2 24L13 15L10 38L1 36ZM62 24L51 15L54 38L63 36ZM26 16L32 2L38 16Z", hi: "M2 24L13 15L10 38L1 36Z", red: "M62 24L51 15L54 38L63 36ZM26 16L32 2L38 16Z" },
      ],
    },

    // MAW — Ultra-wide hammerhead abyssal T-skull (1.4+ aspect) with blazing eyes out on the extreme wing-tips
    maw: {
      lo: "M3 16H61L57 34L44 35L42 55L32 49L22 55L20 35L7 34Z",
      mid: "M34 16H61L57 34L44 35L42 55L32 49V34L46 27Z",
      hi: "M3 16H34V27L7 34ZM21 35L32 37V49L22 55Z",
      red: "M6 18H58L55 32H9ZM23 41H41L38 49L32 46L26 49Z",
      voids: "M6 21H17V29H6ZM47 21H58V29H47ZM24 38L28 45L32 39L36 45L40 38L39 48H25Z",
      eye: "M8 22.5H15.5V27.5H8ZM48.5 22.5H56V27.5H48.5Z",
      spark: "M10.5 24H13V26H10.5ZM51 24H53.5V26H51Z",
      wonEye: "M8 25H15.5V26.5H8ZM48.5 25H56V26.5H48.5Z",
      grow: [
        { lo: "M24 16L32 3L40 16Z", hi: "M24 16L32 3V16Z", red: "M32 3L40 16H32Z" },
        { lo: "M3 16L1 7L14 16ZM61 16L63 7L50 16ZM20 49L14 61L28 54ZM44 49L50 61L36 54Z", hi: "M3 16L1 7L14 16ZM20 49L14 61L28 54Z", red: "M61 16L63 7L50 16ZM44 49L50 61L36 54Z" },
        { lo: "M1 29L16 34L11 52L2 44ZM63 29L48 34L53 52L62 44Z", hi: "M1 29L16 34L11 52L2 44Z", red: "M63 29L48 34L53 52L62 44Z" },
      ],
    },

    // TUSK — Ancient crimson-hooded mammoth sage framed by massive sweeping downward curved white ivory tusks
    tusk: {
      lo: "M16 11Q32 5 48 11L53 26L60 44Q55 60 39 59Q47 51 45 38L38 44L32 58L26 44L19 38Q17 51 25 59Q9 60 4 44L11 26Z",
      mid: "M32 8Q42 8 48 11L53 26L45 38L38 44L32 58V37L43 28Z",
      hi: "M11 26L4 44Q9 60 25 59Q17 51 19 38ZM53 26L60 44Q55 60 39 59Q47 51 45 38ZM16 11Q24 8 32 8V22L16 25Z",
      red: "M16 12Q32 7 48 12L51 27L42 40L32 54L22 40L13 27Z",
      voids: "M17 24Q23 21 29 26Q23 31 17 24ZM47 24Q41 21 35 26Q41 31 47 24ZM32 13L35 18L32 23L29 18Z",
      eye: "M19 25Q23.5 23 28 26Q23.5 29 19 25ZM45 25Q40.5 23 36 26Q40.5 29 45 25Z",
      spark: "M22.5 25.5H25V27H22.5ZM39 25.5H41.5V27H39Z",
      wonEye: "M19 26.5Q23.5 29 28 26.5ZM45 26.5Q40.5 29 36 26.5Z",
      grow: [
        { lo: "M24 9L32 1L40 9Z", hi: "M24 9L32 1V9Z", red: "M32 1L40 9H32Z" },
        { lo: "M12 16L2 10L6 31L13 26ZM52 16L62 10L58 31L51 26Z", hi: "M12 16L2 10L6 31L13 26Z", red: "M52 16L62 10L58 31L51 26Z" },
        { lo: "M3 46Q7 63 29 63L22 57Q11 55 7 43ZM61 46Q57 63 35 63L42 57Q53 55 57 43Z", hi: "M3 46Q7 63 29 63L22 57Q11 55 7 43ZM61 46Q57 63 35 63L42 57Q53 55 57 43Z" },
      ],
    },
  },
}
