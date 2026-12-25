/**
 * Pack 14 (Batch 4 — 12 New Beings: 6 Human + 6 Monster → 48 New Beings Total across p11–p14).
 * Worlds: Monks & Prophets, Plague & Surgery, Sea & Depth, Insects & Swarm, Stone & Ruin, Machines of Bone, Children's Fears.
 */

import type { BeingPack } from "../types.ts"

export const PACK_P14: BeingPack = {
  specs: [
    // 6 HUMAN
    { id: "hunch", name: "Hunch", archetype: "Bell-Ringer", world: "monks-prophets", group: "human", finish: "crimson", mood: "grim", role: "warden", pack: "p14", line: "Towering hunched crimson shoulder-cowl over one glaring belfry eye; sounds the alarm before walls crack." },
    { id: "lector", name: "Lector", archetype: "Stole Deacon", world: "monks-prophets", group: "human", finish: "split", mood: "wise", role: "seer", pack: "p14", line: "Peaked monastic cowl with a long scarlet stole cascading right; reads the buried footnotes everyone skips." },
    { id: "splint", name: "Splint", archetype: "Halo Surgeon", world: "plague-surgery", group: "human", finish: "silver", mood: "calm", role: "healer", pack: "p14", line: "Cold surgical mask bolted into an overhead steel traction brace; holds shattered systems straight while they knit." },
    { id: "brine", name: "Brine", archetype: "Drowned Admiral", world: "sea-depth", group: "human", finish: "crimson", mood: "grim", role: "warden", pack: "p14", line: "Sweeping storm-admiral bicorne above a salt-scarred crimson glare; keeps every fleet on course through squalls." },
    { id: "laurel", name: "Laurel", archetype: "Marble Wreath-King", world: "stone-ruin", group: "human", finish: "silver", mood: "calm", role: "mason", pack: "p14", line: "Weathered classical marble face crowned by asymmetric carved stone laurels; sets enduring laws in stone." },
    { id: "fugue", name: "Fugue", archetype: "Organ-Pipe Noble", world: "machines-bone", group: "human", finish: "split", mood: "proud", role: "seer", pack: "p14", line: "Descending bone organ-pipes crowning a tall aristocratic visor; hears dissonance across ten services." },
    // 6 MONSTER
    { id: "graft", name: "Graft", archetype: "Stitched Chimera", world: "plague-surgery", group: "monster", finish: "crimson", mood: "mad", role: "healer", pack: "p14", line: "Two mismatched predator halves sewn down a jagged seam; splices dying modules back into one pulse." },
    { id: "teuth", name: "Teuth", archetype: "Arrow-Fin Squid", world: "sea-depth", group: "monster", finish: "split", mood: "mad", role: "scout", pack: "p14", line: "Razor spear-mantle plunging over wide abyssal eyes and splayed talon-arms; darts through deep currents." },
    { id: "goliath", name: "Goliath", archetype: "Trident Beetle", world: "insects-swarm", group: "monster", finish: "split", mood: "proud", role: "smith", pack: "p14", line: "Tall central horn flanked by twin curved beetle spears; lifts heavy migrations cleanly off the floor." },
    { id: "corbel", name: "Corbel", archetype: "Spiral Ram-God", world: "stone-ruin", group: "monster", finish: "silver", mood: "wise", role: "mason", pack: "p14", line: "Massive coiled sandstone ram-horns wrapping a stoic carved muzzle; bears the weight of the whole cornice." },
    { id: "vane", name: "Vane", archetype: "Weathervane Rooster", world: "machines-bone", group: "monster", finish: "silver", mood: "sly", role: "smith", pack: "p14", line: "Forged iron-and-bone rooster with jagged comb and sharp beak; turns straight into shifting winds first." },
    { id: "grin", name: "Grin", archetype: "Attic Cheshire", world: "childrens-fears", group: "monster", finish: "crimson", mood: "sly", role: "scout", pack: "p14", line: "Crooked lynx-eared shadow-cat with a huge vertical-fanged smile; spots hidden cracks in the dark." },
  ],
  sculpts: {
    // 01. HUNCH — Asymmetric hunched Notre-Dame bell-ringer
    hunch: {
      lo: "M38 5Q56 9 56 30L50 57L34 54L27 47L14 47L16 36L8 29L19 19L26 11Q32 5 38 5Z",
      mid: "M38 5Q56 9 56 30L50 57L34 54L36 39L45 26Q46 13 38 5Z",
      hi: "M26 11L19 19L8 29L16 36L14 47L26 44L27 25L37 13Z",
      red: "M31 11Q48 13 50 30L46 52L34 49L37 32L29 19Z",
      voids: "M15 24.5L29.5 27L27.5 34.5L16.5 32.5ZM33 25L43 22L42 30L33 31ZM19 40H34L28 46.5Z",
      eye: "M18 27L27.5 28.5L26 32.5L18 31ZM34.5 26.5L41 24.5L40.5 28.5L34.5 29.5Z",
      spark: "M21.5 28.5H24.5V30.5H21.5Z",
      wonEye: "M18 29.5Q23 32.5 27.5 30ZM34.5 28Q38 30 41 27.5Z",
      grow: [
        { lo: "M38 5L47 1L56 14Z", hi: "M38 5L47 1L50 9Z", red: "M44 5L47 1L56 14Z" },
        { lo: "M14 47L5 58L25 61L27 51ZM50 45L61 52L47 62Z", hi: "M14 47L5 58L24 60L25 51Z", red: "M50 45L61 52L47 62Z" },
        { lo: "M2 18L19 6L12 29L2 34ZM45 2Q63 9 62 38L55 43Q58 18 44 9Z", hi: "M2 18L19 6L15 20L2 34Z", red: "M45 2Q63 9 62 38L55 43Q58 18 44 9Z" },
      ],
    },

    // 02. LECTOR — Peaked monastic cowl with a long scarlet deacon's stole cascading far down the right flank
    lector: {
      lo: "M27 4L40 15L42 29L52 24L57 59L44 54L41 44L29 56L16 44L14 23Z",
      mid: "M31 8L40 15L42 29L41 44L29 56L30 40L37 26Z",
      hi: "M27 4L14 23L16 44L26 53L22 37L23 19Z",
      red: "M42 29L52 24L57 59L44 54L41 44ZM23 42H35L29 56Z",
      voids: "M17.5 27L28 30L27 36.5H17.5ZM39 27L30 30L31 36.5H39ZM22 43H35L29 49.5Z",
      eye: "M19 29L26.5 31V34.5H19ZM37.5 29L31.5 31V34.5H37.5Z",
      spark: "M21.5 31H24.5V33H21.5ZM33 31H36V33H33Z",
      wonEye: "M19 32Q23 35 26.5 32.5ZM37.5 32Q34.5 35 31.5 32.5Z",
      grow: [
        { lo: "M23 10L27 0L32 10Z", hi: "M23 10L27 0V10Z", red: "M27 0L32 10H27Z" },
        { lo: "M14 27L5 33L4 58L16 53L15 38Z", hi: "M14 27L5 33L4 58L14 51Z" },
        { lo: "M44 13L59 17L62 62L49 58L51 27ZM10 15L2 24L12 31Z", hi: "M10 15L2 24L12 31Z", red: "M44 13L59 17L62 62L52 57L52 26Z" },
      ],
    },

    // 03. SPLINT (UPGRADED — overhead surgical traction halo + spiked cheek bolt, zero mug-handle read!)
    splint: {
      lo: "M15 5H57V46L44 46L39 52L27 59L15 47L13 24L22 15L22 11H15ZM29 11V14L42 19L45 25H51V11Z",
      mid: "M33 14L42 19L45 25V46L39 52L27 59L29 41L39 30Z",
      hi: "M15 5H57V11H29V14L22 15L13 24L15 47L27 59L24 41L21 24Z",
      red: "M45 20H57V26H45ZM44 40H57V46H44ZM22 44H34L28 53Z",
      voids: "M27 11H51V21H43L37 15H27ZM45 26H52V40H45ZM17.5 26L28 29L27 35.5H17.5ZM39.5 26L30 29L31 35.5H39.5ZM22 43H34L28 50Z",
      eye: "M19 28L27 30V33.5H19ZM38 28L31 30V33.5H38Z",
      spark: "M22 30H25V32H22ZM32.5 30H35.5V32H32.5Z",
      wonEye: "M19 31H27V33H19ZM31 31H38V33H31Z",
      grow: [
        { lo: "M5 5H16V24H5V18H10V11H5Z", hi: "M5 5H16V11H5Z", red: "M5 18H15V24H5Z" },
        { lo: "M5 24H11V46H17V51H5Z", hi: "M5 24H11V46H5Z" },
        { lo: "M2 1H62V8H2ZM15 55L28 64L41 55Z", hi: "M2 1H32V8H2Z", red: "M32 1H62V8H32ZM19 56L28 64L37 56Z" },
      ],
    },

    // 04. BRINE (REBUILT — replaces muddy Ahab)
    // Grim Drowned Naval Admiral in a wind-tilted asymmetric sweeping bicorne hat, jagged collar & fierce crimson glare!
    brine: {
      lo: "M3 24Q17 11 33 11Q49 4 62 14L49 27L46 41L53 49L39 51L32 58L25 51L12 49L18 41L15 29Z",
      mid: "M33 11Q49 4 62 14L49 27L46 41L53 49L39 51L32 58L33 42L43 30Z",
      hi: "M3 24Q17 11 33 11L30 24L15 29ZM18 41L12 49L25 51L28 44Z",
      red: "M15 29L33 23L49 27L44 43L32 53L20 43ZM29 12L35 18L41 9Z",
      voids: "M19 30.5L30 34L28 40L19 37.5ZM45 30.5L34 34L36 40L45 37.5ZM25 45H39L32 52Z",
      eye: "M21 32.5L29 35L27.5 38.5L20.5 36.5ZM43 32.5L35 35L36.5 38.5L43.5 36.5Z",
      spark: "M23.5 35H26.5V37H23.5ZM37.5 35H40.5V37H37.5Z",
      wonEye: "M21 35.5Q25 38.5 29 36.5ZM43 35.5Q39 38.5 35 36.5Z",
      grow: [
        { lo: "M28 11L36 2L42 10Z", hi: "M28 11L36 2L35 11Z", red: "M36 2L42 10L35 11Z" },
        { lo: "M12 49L3 59L23 60L24 51ZM53 49L61 59L41 60L40 51Z", hi: "M12 49L3 59L23 60L24 51Z", red: "M53 49L61 59L41 60L40 51Z" },
        { lo: "M1 18Q18 3 34 6Q50 -2 63 8L58 21Q45 11 33 15Q19 15 6 27ZM22 56L32 64L42 56Z", hi: "M1 18Q18 3 34 6L33 15Q19 15 6 27Z", red: "M34 6Q50 -2 63 8L58 21Q45 11 33 15ZM25 57L32 64L39 57Z" },
      ],
    },

    // 05. LAUREL (REBUILT — replaces window-pane Mosaic)
    // Weathered classical marble emperor-oracle crowned by sweeping asymmetric carved-stone laurel branches flaring up-left & up-right!
    laurel: {
      lo: "M12 6L23 15L19 20L5 18L16 29L18 46L32 59L46 46L48 29L59 18L45 20L41 15L52 6L46 25L32 16L18 25Z",
      mid: "M33 17L46 25L52 6L41 15L45 20L59 18L48 29L46 46L32 59L33 42L43 32Z",
      hi: "M12 6L23 15L19 20L5 18L16 29L18 46L28 55L24 38L23 23L33 17Z",
      red: "M24 20L32 15L40 20L32 27ZM38 37L41 37L41 48L38 49Z",
      voids: "M20 29.5L30 33L28 39H20ZM44 29.5L34 33L36 39H44ZM26 46H38L32 52Z",
      eye: "M21.5 31.5L29 34V37H21.5ZM42.5 31.5L35 34V37H42.5Z",
      spark: "M24 34H27V35.5H24ZM37 34H40V35.5H37Z",
      wonEye: "M21.5 34.5Q25 37.5 29 35ZM42.5 34.5Q39 37.5 35 35Z",
      grow: [
        { lo: "M21 12L26 2L32 15L38 2L43 12L32 17Z", hi: "M21 12L26 2L32 15V17Z", red: "M32 15L38 2L43 12L32 17Z" },
        { lo: "M13 33L2 39L16 49ZM51 33L62 39L48 49Z", hi: "M13 33L2 39L16 49Z", red: "M51 33L62 39L48 49Z" },
        { lo: "M5 8L18 1L14 15L2 25L12 31ZM59 8L46 1L50 15L62 25L52 31ZM22 55L32 64L42 55Z", hi: "M5 8L18 1L14 15L2 25L12 31Z", red: "M59 8L46 1L50 15L62 25L52 31ZM25 56L32 64L39 56Z" },
      ],
    },

    // 06. FUGUE — Aristocratic bone-automaton crowned by descending cathedral organ-pipes sweeping tall-left to low-right!
    fugue: {
      lo: "M14 3H20V16H24V7H30V18H34V11H40V20H44V16H50V39L42 51L32 59L22 51L14 39Z",
      mid: "M34 11H40V20H44V16H50V39L42 51L32 59L33 42L44 33Z",
      hi: "M14 3H20V16H24V7H30V24L14 39L22 51L28 54L24 38Z",
      red: "M24 7H30V18H24ZM34 11H40V20H34ZM25 45H39L32 59Z",
      voids: "M18 28L30 31.5L29 37.5H18ZM46 28L34 31.5L35 37.5H46ZM25 45H39L32 52Z",
      eye: "M19.5 30L28.5 32.5V35.5H19.5ZM44.5 30L35.5 32.5V35.5H44.5Z",
      spark: "M22.5 32.5H25.5V34.5H22.5ZM38.5 32.5H41.5V34.5H38.5Z",
      wonEye: "M19.5 33Q24 36 28.5 33.5ZM44.5 33Q40 36 35.5 33.5Z",
      grow: [
        { lo: "M6 12H12V36H6ZM52 22H58V40H52Z", hi: "M6 12H12V36H6Z", red: "M52 22H58V40H52Z" },
        { lo: "M14 45L6 54L23 61L24 52ZM50 45L58 54L41 61L40 52Z", hi: "M14 45L6 54L23 61L22 51Z", red: "M50 45L58 54L41 61L42 51Z" },
        { lo: "M2 4H6V46H2ZM58 10H62V46H58ZM24 1H30V8H24ZM34 4H40V12H34Z", hi: "M2 4H6V46H2ZM24 1H30V8H24Z", red: "M58 10H62V46H58ZM34 4H40V12H34Z" },
      ],
    },

    // 07. GRAFT — Asymmetric Frankenstein surgical monster: horned skull-half stitched crookedly to a lower fanged predator-half!
    graft: {
      lo: "M15 4L27 16L33 14L35 23L47 18L56 29L51 44L35 58L32 50L19 54L12 41L15 24Z",
      mid: "M35 23L47 18L56 29L51 44L35 58L32 50L36 37L46 28Z",
      hi: "M15 4L27 16L33 14L31 32L19 54L12 41L15 24Z",
      red: "M31 15L35 23L47 18L53 29L43 38L32 39L28 21Z",
      voids: "M16.5 24L29 28L27 35.5L16.5 32.5ZM36.5 30.5L49.5 27.5L48.5 36L36.5 37ZM21 42L32 46L44 41L39 51L24 49Z",
      eye: "M18.5 26.5L27.5 29.5L26 33.5L18 31ZM38.5 32L47.5 30L46.5 34.5L38.5 35.5Z",
      spark: "M21.5 29H24.5V31H21.5ZM41.5 31.5H44.5V33.5H41.5Z",
      wonEye: "M18.5 29.5Q23 33 27.5 30.5ZM38.5 33.5Q43 36 47 32.5Z",
      grow: [
        { lo: "M47 18L59 10L55 26Z", red: "M47 18L59 10L55 26Z" },
        { lo: "M12 37L2 46L17 55ZM51 42L62 49L45 59Z", hi: "M12 37L2 46L17 55Z", red: "M51 42L62 49L45 59Z" },
        { lo: "M6 12L17 1L14 23ZM34 15L42 4L44 20ZM22 54L34 64L46 54Z", hi: "M6 12L17 1L14 23Z", red: "M34 15L42 4L44 20ZM26 55L34 64L42 55Z" },
      ],
    },

    // 08. TEUTH (REBUILT — replaces ribbon-like Thresh)
    // Giant Abyssal Arrow-Squid: razor spear-mantle & triangular stabilizer fins plunging over wide glowing abyssal eyes & 4 splayed talon-arms!
    teuth: {
      lo: "M32 2L54 19L43 26L46 41L58 55L44 49L40 60L32 48L24 60L20 49L6 55L18 41L21 26L10 19Z",
      mid: "M32 2L54 19L43 26L46 41L58 55L44 49L40 60L32 48L33 34L41 25Z",
      hi: "M32 2L10 19L21 26L18 41L6 55L20 49L24 60L28 45L26 24Z",
      red: "M32 2L54 19L43 26L32 21ZM25 42L32 51L39 42Z",
      voids: "M19 30A5.5 5.5 0 1 0 30 33A5.5 5.5 0 1 0 19 30ZM34 33A5.5 5.5 0 1 0 45 30A5.5 5.5 0 1 0 34 33ZM27 43H37L32 48Z",
      eye: "M21 31.5A3.2 3.2 0 1 0 27.5 31.5A3.2 3.2 0 1 0 21 31.5ZM36.5 31.5A3.2 3.2 0 1 0 43 31.5A3.2 3.2 0 1 0 36.5 31.5Z",
      spark: "M23 30.5H25.5V32.5H23ZM38.5 30.5H41V32.5H38.5Z",
      wonEye: "M21 32.5Q24.5 35.5 28 32.5ZM36 32.5Q39.5 35.5 43 32.5Z",
      grow: [
        { lo: "M10 19L2 14L17 26ZM54 19L62 14L47 26Z", hi: "M10 19L2 14L17 26Z", red: "M54 19L62 14L47 26Z" },
        { lo: "M16 42L2 45L14 55ZM48 42L62 45L50 55Z", hi: "M16 42L2 45L14 55Z", red: "M48 42L62 45L50 55Z" },
        { lo: "M22 10L32 0L42 10L62 24L52 34L44 24L32 7L20 24L12 34L2 24ZM28 54L32 64L36 54Z", hi: "M22 10L32 0V7L20 24L12 34L2 24Z", red: "M32 0L42 10L62 24L52 34L44 24L32 7ZM28 54L32 64L36 54Z" },
      ],
    },

    // 09. GOLIATH — Towering 3-horned Atlas/Hercules trident-beetle titan!
    goliath: {
      lo: "M32 2L36 19L45 19L55 5L56 26L49 35L46 51L32 59L18 51L15 35L8 26L9 5L19 19L28 19Z",
      mid: "M34 19H45L55 5L56 26L49 35L46 51L32 59L33 42L44 32Z",
      hi: "M32 2L28 19H19L9 5L8 26L15 35L18 51L26 45L23 28L32 18Z",
      red: "M32 2L36 19L45 19L55 5L52 24L32 28L12 24L19 19H28ZM25 46L32 59L39 46Z",
      voids: "M18 31L30 34L28 40L18 37ZM46 31L34 34L36 40L46 37ZM25 46L32 54L39 46Z",
      eye: "M20 33L28.5 35L27 38.5L19.5 36.5ZM44 33L35.5 35L37 38.5L44.5 36.5Z",
      spark: "M23 35H26V37H23ZM38 35H41V37H38Z",
      wonEye: "M20 36Q24.5 39 28.5 37ZM44 36Q39.5 39 35.5 37Z",
      grow: [
        { lo: "M27 10L32 0L37 10ZM9 5L3 1L8 16ZM55 5L61 1L56 16Z", hi: "M9 5L3 1L8 16ZM27 10L32 0V10Z", red: "M55 5L61 1L56 16ZM32 0L37 10H32Z" },
        { lo: "M15 35L3 44L17 55L20 47ZM49 35L61 44L47 55L44 47Z", hi: "M15 35L3 44L17 55L19 47Z", red: "M49 35L61 44L47 55L45 47Z" },
        { lo: "M2 15L12 24L5 37L1 27ZM62 15L52 24L59 37L63 27ZM22 55L32 64L42 55Z", hi: "M2 15L12 24L5 37L1 27Z", red: "M62 15L52 24L59 37L63 27ZM25 56L32 64L39 56Z" },
      ],
    },

    // 10. CORBEL — Massive curling spiral sandstone ram-horns wrapping tight around a stoic temple ram-god!
    corbel: {
      lo: "M18 7Q5 10 5 27Q5 43 19 45L22 39Q13 38 13 27Q13 17 22 17L24 23L32 18L40 23L42 17Q51 17 51 27Q51 38 42 39L45 45Q59 43 59 27Q59 10 46 7Q37 7 32 14Q27 7 18 7ZM21 27H43L41 47L32 59L23 47Z",
      mid: "M32 14Q37 7 46 7Q59 10 59 27Q59 43 45 45L42 39Q51 38 51 27Q51 17 42 17L40 23L43 27L41 47L32 59L33 41L39 27Z",
      hi: "M18 7Q5 10 5 27Q5 43 19 45L22 39Q13 38 13 27Q13 17 22 17L24 23L21 27L23 47L29 55L27 38L32 18Z",
      red: "M26 19L32 14L38 19L32 27ZM25 46H39L32 57Z",
      voids: "M22 30L30 33L29 38.5H22ZM42 30L34 33L35 38.5H42ZM27 46H37L32 52Z",
      eye: "M23.5 32L29 34V37H23.5ZM40.5 32L35 34V37H40.5Z",
      spark: "M25.5 34H28V35.5H25.5ZM36 34H38.5V35.5H36Z",
      wonEye: "M23.5 35Q26.5 37.5 29 35.5ZM40.5 35Q37.5 37.5 35 35.5Z",
      grow: [
        { lo: "M27 12L32 2L37 12Z", hi: "M27 12L32 2V12Z", red: "M32 2L37 12H32Z" },
        { lo: "M10 43L6 57L23 56L22 47ZM54 43L58 57L41 56L42 47Z", hi: "M10 43L6 57L23 56L22 47Z", red: "M54 43L58 57L41 56L42 47Z" },
        { lo: "M14 4Q1 8 1 28Q1 47 16 51L18 45Q6 41 6 27Q6 13 18 9ZM50 4Q63 8 63 28Q63 47 48 51L46 45Q58 41 58 27Q58 13 46 9ZM23 56L32 64L41 56Z", hi: "M14 4Q1 8 1 28Q1 47 16 51L18 45Q6 41 6 27Q6 13 18 9Z", red: "M50 4Q63 8 63 28Q63 47 48 51L46 45Q58 41 58 27Q58 13 46 9ZM26 57L32 64L38 57Z" },
      ],
    },

    // 11. VANE — Gothic clockwork bone-rooster facing right: sharp jagged iron comb, pointed beak & spiked neck-collar
    vane: {
      lo: "M18 11L25 3L30 12L38 3L41 15L49 11L46 22L61 29L45 35L50 45L40 43L37 58L19 52L16 37L3 31L16 24L8 14Z",
      mid: "M34 13L38 3L41 15L49 11L46 22L61 29L45 35L50 45L40 43L37 58L32 42L42 30Z",
      hi: "M18 11L25 3L30 12L28 24L16 24L8 14ZM3 31L16 24L27 29L19 52L16 37Z",
      red: "M25 3L30 12L38 3L41 15L49 11L44 21L24 19ZM45 35L50 45L40 43Z",
      voids: "M30 22.5L42.5 25L40.5 32.5L29.5 30ZM43 32L57 29.5L44 35.5Z",
      eye: "M32 24.5L40.5 26.5L39 30.5L31.5 29Z",
      spark: "M35 26.5H38.5V28.5H35Z",
      wonEye: "M31.5 27.5Q36 30.5 40.5 27.5Q36 29 31.5 27.5Z",
      grow: [
        { lo: "M18 11L13 2L24 9ZM49 11L58 8L47 21Z", hi: "M18 11L13 2L24 9Z", red: "M49 11L58 8L47 21Z" },
        { lo: "M17 45L5 54L25 60L26 51ZM39 48L53 58L34 62Z", hi: "M17 45L5 54L25 60L25 51Z", red: "M39 48L53 58L34 62Z" },
        { lo: "M2 22L14 14L9 37L1 44ZM55 21L63 29L55 37Z", hi: "M2 22L14 14L11 29L1 44Z", red: "M55 21L63 29L55 37Z" },
      ],
    },

    // 12. GRIN — Nocturnal Cheshire attic-cat nightmare: crooked asymmetric lynx-tufted ears, hypnotic eyes & colossal vertical-fanged smile!
    grin: {
      lo: "M10 4L25 18H39L55 7L51 24L60 35L49 51Q32 61 15 51L4 35L13 24Z",
      mid: "M34 18H39L55 7L51 24L60 35L49 51Q40 56 32 56V43L46 34Z",
      hi: "M10 4L25 18H34L28 29L13 24L4 35L15 51Q22 55 29 56L22 44Z",
      red: "M16 16L32 18L48 16L48 35H16Z",
      voids: "M15 24.5L29.5 30L26.5 36.5L15 32.5ZM49 24.5L34.5 30L37.5 36.5L49 32.5ZM15 40Q32 46 49 40L44 50Q32 56 20 50Z",
      eye: "M17.5 27L28 31L26 34.5L17 31.5ZM46.5 27L36 31L38 34.5L47 31.5ZM23 43H26V50H23ZM30.5 44H33.5V52H30.5ZM38 43H41V50H38Z",
      spark: "M21 30H24.5V32H21ZM39.5 30H43V32H39.5Z",
      wonEye: "M17.5 30.5Q22.5 27.5 28 31.5ZM46.5 30.5Q41.5 27.5 36 31.5Z",
      grow: [
        { lo: "M10 4L3 1L12 16ZM55 7L62 4L52 19Z", hi: "M10 4L3 1L12 16Z", red: "M55 7L62 4L52 19Z" },
        { lo: "M4 35L1 47L15 52ZM60 35L63 47L49 52Z", hi: "M4 35L1 47L15 52Z", red: "M60 35L63 47L49 52Z" },
        { lo: "M15 52L22 63L32 57L42 63L49 52ZM24 18L32 5L40 18Z", hi: "M15 52L22 63L32 57V56L21 53ZM24 18L32 5V18Z", red: "M49 52L42 63L32 57V56L43 53ZM32 5L40 18H32Z" },
      ],
    },
  },
}
