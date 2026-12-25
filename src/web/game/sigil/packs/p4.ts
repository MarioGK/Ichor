/**
 * Batch 2 (Pack 4 — 12 New Beings: 6 Human + 6 Monster).
 * Worlds: Kings & Queens, Monks & Prophets, Children's Fears, Dead & Spirits.
 */

import type { BeingPack } from "../types.ts"

export const PACK_P4: BeingPack = {
  specs: [
    // 6 HUMAN
    { id: "midas", name: "Midas", archetype: "Sunburst Death-Mask", world: "kings-queens", group: "human", finish: "split", mood: "proud", role: "smith", pack: "p4", line: "Radiating solar crown over a blindfolded funeral mask; turns raw bronze into finished law." },
    { id: "widow", name: "Widow", archetype: "Veiled Mourner", world: "kings-queens", group: "human", finish: "crimson", mood: "calm", role: "seer", pack: "p4", line: "Draped mourning tiara and pleated crimson lace; watches quietly until the weak link shows." },
    { id: "cantor", name: "Cantor", archetype: "Twin-Mitre Singer", world: "monks-prophets", group: "human", finish: "silver", mood: "wise", role: "healer", pack: "p4", line: "Split bishop's mitre above an open chanting mouth; brings broken builds back into tune." },
    { id: "flagel", name: "Flagel", archetype: "Thorn Penitent", world: "monks-prophets", group: "human", finish: "crimson", mood: "grim", role: "warden", pack: "p4", line: "Bound hood under a jagged crown of iron thorns; endures brutal test suites without flinching." },
    { id: "doll", name: "Doll", archetype: "Button-Eye Twin-Braid", world: "childrens-fears", group: "human", finish: "silver", mood: "mad", role: "scout", pack: "p4", line: "Wide twin ribbon-braids and one X-stitched button eye; grins while breaking fragile UI." },
    { id: "lull", name: "Lull", archetype: "Crescent Moon-Face", world: "childrens-fears", group: "human", finish: "split", mood: "calm", role: "seer", pack: "p4", line: "Curved lunar profile peering from a dark hollow; spots night-shift bugs nobody else sees." },
    // 6 MONSTER
    { id: "wight", name: "Wight", archetype: "Unhinged Screamer", world: "dead-spirits", group: "monster", finish: "silver", mood: "grim", role: "mason", pack: "p4", line: "Elongated hollow jaw unhinged in a silent howl; exposes rotting foundations immediately." },
    { id: "banshee", name: "Banshee", archetype: "Wind-Torn Spirit", world: "dead-spirits", group: "monster", finish: "split", mood: "mad", role: "scout", pack: "p4", line: "Razor hair-blades streaming hard to the right; sweeps through dead branches at storm speed." },
    { id: "scare", name: "Scare", archetype: "Knotted Scarecrow", world: "childrens-fears", group: "monster", finish: "split", mood: "sly", role: "healer", pack: "p4", line: "Tilted knotted burlap sack with X-stitched eyes and straw tufts; patches holes fast." },
    { id: "bogey", name: "Bogey", archetype: "Bedside Claws", world: "childrens-fears", group: "monster", finish: "crimson", mood: "sly", role: "warden", pack: "p4", line: "Hunched shadow peering over two hooked clawed hands; guards the edge so nothing slips past." },
    { id: "rift", name: "Rift", archetype: "Split Skull-Halves", world: "dead-spirits", group: "monster", finish: "crimson", mood: "proud", role: "smith", pack: "p4", line: "Two floating skull-halves bound by a blazing vertical blood-seam; splits monoliths cleanly." },
    { id: "lich", name: "Lich", archetype: "Nemes Pharaoh", world: "kings-queens", group: "monster", finish: "silver", mood: "wise", role: "mason", pack: "p4", line: "Flared striped pharaoh headcloth and cobra brow; builds architectures meant to last ages." },
  ],
  sculpts: {
    // MIDAS (Upgraded after Batch 2 audit: Byzantine circular solar-disc nimbus with 4 cardinal rays instead of spiky crown like Vesper)
    midas: {
      lo: "M32 3L36 10A22 22 0 0 1 54 27L61 31L54 35A22 22 0 0 1 44 48L32 59L20 48A22 22 0 0 1 10 35L3 31L10 27A22 22 0 0 1 28 10Z",
      mid: "M32 18L44 25L43 47L32 59V40L39 34Z",
      hi: "M20 25L32 18L35 33L32 59L20 47Z",
      red: "M32 3L36 10A22 22 0 0 1 54 27L61 31L54 35A22 22 0 0 1 45 45L44 25L32 18L20 25L19 45A22 22 0 0 1 10 35L3 31L10 27A22 22 0 0 1 28 10ZM21 30H43V36H21Z",
      voids: "M22 31H42V35H22ZM27 47H37L32 52Z",
      eye: "M23.5 31.8L29.5 32.8L28 34.5H23.5ZM40.5 31.8L34.5 32.8L36 34.5H40.5Z",
      spark: "M25.5 32.5H28V33.8H25.5ZM36 32.5H38.5V33.8H36Z",
      wonEye: "M23.5 33.2H29.5V34.2H23.5ZM34.5 33.2H40.5V34.2H34.5Z",
      grow: [
        { lo: "M12 11L18 17L11 19ZM52 11L46 17L53 19Z", hi: "M12 11L18 17L11 19Z", red: "M52 11L46 17L53 19Z" },
        { lo: "M11 45L6 54L19 52ZM53 45L58 54L45 52Z", hi: "M11 45L6 54L19 52Z", red: "M53 45L58 54L45 52Z" },
        { lo: "M32 0L38 9L52 4L50 18L63 23L56 32L63 41L50 46L52 60L32 56L12 60L14 46L1 41L8 32L1 23L14 18L12 4L26 9Z", red: "M32 0L38 9L52 4L50 18L63 23L56 32L51 24L32 14L13 24L8 32L1 23L14 18L12 4L26 9Z" },
      ],
    },

    // WIDOW — Draped crimson mourning tiara + long pleated veil covering lower face with steady glowing eyes
    widow: {
      lo: "M32 6L41 13L52 19L55 57L43 53L32 59L21 53L9 57L12 19L23 13Z",
      mid: "M32 6L41 13L52 19L55 57L43 53L32 59V36L45 30Z",
      hi: "M32 6L23 13L12 19L9 57L19 52L20 27L32 16Z",
      red: "M20 18L32 11L44 18L47 51L32 57L17 51Z",
      voids: "M18 24Q32 19 46 24V34Q32 31 18 34ZM21 39H24V51H21ZM27.5 39H30.5V54H27.5ZM33.5 39H36.5V54H33.5ZM40 39H43V51H40Z",
      eye: "M21 27.5Q25 25 29.5 28.5Q25 32 21 27.5ZM43 27.5Q39 25 34.5 28.5Q39 32 43 27.5Z",
      spark: "M24 28H26.5V29.5H24ZM37.5 28H40V29.5H37.5Z",
      wonEye: "M21 29Q25 31.5 29.5 29ZM43 29Q39 31.5 34.5 29Z",
      grow: [
        { lo: "M24 12L32 1L40 12Z", hi: "M24 12L32 1V12Z", red: "M32 2L39 12H32Z" },
        { lo: "M12 19L4 36L5 61L15 56ZM52 19L60 36L59 61L49 56Z", hi: "M12 19L4 36L5 61L13 55Z", red: "M52 19L60 36L59 61L51 55Z" },
        { lo: "M16 14L8 4L22 10L32 1L42 10L56 4L48 14Z", hi: "M16 14L8 4L22 10L32 1V12Z", red: "M32 1L42 10L56 4L48 14H32Z" },
      ],
    },

    // CANTOR — Tall twin-peaked split bishop's mitre (M-silhouette) above an open chanting mouth-oval
    cantor: {
      lo: "M18 5L32 16L46 5L49 27L46 47L32 58L18 47L15 27Z",
      mid: "M32 16L46 5L49 27L46 47L32 58V40L42 32Z",
      hi: "M18 5L32 16V37L18 47L15 27Z",
      red: "M16 22H48V26H16ZM30.5 14H33.5V39H30.5Z",
      voids: "M18 29Q24 27 29.5 31Q24 35 18 29ZM46 29Q40 27 34.5 31Q40 35 46 29ZM32 39Q38 42 36 51Q32 55 28 51Q26 42 32 39Z",
      eye: "M20 30Q24 28.5 28.5 31Q24 33.5 20 30ZM44 30Q40 28.5 35.5 31Q40 33.5 44 30Z",
      spark: "M23 30.5H25.5V32H23ZM38.5 30.5H41V32H38.5Z",
      wonEye: "M20 31.5Q24 34 28.5 31.5ZM44 31.5Q40 34 35.5 31.5Z",
      grow: [
        { lo: "M15 2L29 14L17 18ZM49 2L35 14L47 18Z", hi: "M15 2L29 14L17 18Z", red: "M49 2L35 14L47 18Z" },
        { lo: "M15 39L7 54L19 61L24 51ZM49 39L57 54L45 61L40 51Z", hi: "M15 39L7 54L19 61L20 49Z", red: "M49 39L57 54L45 61L44 49Z" },
        { lo: "M5 24Q10 5 22 4L16 25ZM59 24Q54 5 42 4L48 25ZM29 44L32 51L35 44Z", hi: "M5 24Q10 5 22 4L16 25Z", red: "M59 24Q54 5 42 4L48 25ZM29 44L32 51L35 44Z" },
      ],
    },

    // FLAGEL — Tight bound penitent hood wrapped in a jagged crown of iron thorns biting across the brow
    flagel: {
      lo: "M10 11L21 16L25 6L32 14L39 6L43 16L54 11L48 23L56 29L46 33L44 49L32 58L20 49L18 33L8 29L16 23Z",
      mid: "M32 14L39 6L43 16L54 11L48 23L56 29L46 33L44 49L32 58V40L40 31Z",
      hi: "M10 11L21 16L25 6L32 14L29 25L8 29L16 23ZM19 35L32 39V58L20 49Z",
      red: "M17 21H47L45 48L32 56L19 48Z",
      voids: "M19 29L30 33L28 39L19 36ZM45 29L34 33L36 39L45 36ZM25 46L32 49L39 46L32 53Z",
      eye: "M21 31L29 34L27.5 37.5L21 35ZM43 31L35 34L36.5 37.5L43 35Z",
      spark: "M24 33.5H27V35H24ZM37 33.5H40V35H37Z",
      wonEye: "M21 34Q25 37 29 34.5ZM43 34Q39 37 35 34.5Z",
      grow: [
        { lo: "M4 17L17 21L10 27ZM60 17L47 21L54 27ZM30 13L32 2L34 13Z", hi: "M4 17L17 21L10 27Z", red: "M60 17L47 21L54 27ZM30 13L32 2L34 13Z" },
        { lo: "M13 38L5 44L19 47ZM51 38L59 44L45 47Z", hi: "M13 38L5 44L19 47Z", red: "M51 38L59 44L45 47Z" },
        { lo: "M2 7L17 15L14 3L27 12L32 1L37 12L50 3L47 15L62 7L53 27L62 35L47 37L55 54L39 55L32 63L25 55L9 54L17 37L2 35L11 27Z", red: "M2 7L17 15L11 27L2 35L17 37L9 54L25 55L32 63L39 55L55 54L47 37L62 35L53 27L62 7L47 15L32 12L17 15Z" },
      ],
    },

    // DOLL — Wide twin-braided / twin-bow silhouette framing one button-eye & one X-stitched eye + eerie grin
    doll: {
      lo: "M14 14L32 12L50 14L61 23L57 42L48 45L45 56L32 54L19 56L16 45L7 42L3 23Z",
      mid: "M35 13L50 14L61 23L57 42L48 45L45 56L32 54L37 40Z",
      hi: "M14 14L35 13L31 27L22 43L19 56L16 45L7 42L3 23Z",
      red: "M4 23L14 15L17 28L7 32ZM60 23L50 15L47 28L57 32ZM21 43Q32 50 43 43L40 48Q32 53 24 48Z",
      voids: "M24 31A5.5 5.5 0 1 0 24 31.1ZM36 26L40 30L44 26L46 28L42 32L46 36L44 38L40 34L36 38L34 36L38 32L34 28Z",
      eye: "M24 28A3 3 0 1 0 24 34A3 3 0 1 0 24 28ZM37 29L40 31.5L43 29L41 32L43 35L40 32.5L37 35L39 32Z",
      spark: "M23 30H25V32H23Z",
      wonEye: "M19 32Q24 35.5 29 32ZM35 32Q40 35.5 45 32Z",
      grow: [
        { lo: "M19 13L13 3L28 11ZM45 13L51 3L36 11Z", red: "M19 13L13 3L28 11ZM45 13L51 3L36 11Z" },
        { lo: "M5 42L2 59L15 58L17 45ZM59 42L62 59L49 58L47 45Z", hi: "M5 42L2 59L15 58L15 45Z", red: "M59 42L62 59L49 58L49 45Z" },
        { lo: "M2 16L13 2L32 10L51 2L62 16L58 34L48 25L32 14L16 25L6 34Z", red: "M2 16L13 2L32 10L51 2L62 16L53 21L32 13L11 21Z" },
      ],
    },

    // LULL — Classic creepy C-shaped crescent moon profile with one peering eye in the hollow & red nightcap
    lull: {
      lo: "M42 6Q13 8 10 33Q13 58 44 58Q29 50 32 42L43 36L33 29Q30 16 42 6Z",
      mid: "M42 6Q27 11 24 24L33 29L43 36L32 42Q29 50 44 58Q24 57 18 44L25 32Z",
      hi: "M42 6Q13 8 10 33Q13 54 34 57Q19 49 18 33Q19 15 39 8Z",
      red: "M42 6L56 12L48 20L36 14ZM33 29L43 36L32 42L26 35Z",
      voids: "M21 25L34 28L31 35L20 33Z",
      eye: "M22.5 27L32 29L30 33.5L22 32Z",
      spark: "M26.5 29H29V31H26.5Z",
      wonEye: "M22 30.5Q27 33.5 32 30.5Z",
      grow: [
        { lo: "M46 11L60 22L50 26L43 16Z", red: "M46 11L60 22L50 26L43 16Z" },
        { lo: "M48 31L52 24L56 31L62 34L56 37L52 44L48 37L42 34Z", hi: "M48 31L52 24L56 31L62 34L56 37L52 44L48 37L42 34Z" },
        { lo: "M44 2Q6 3 3 33Q6 62 48 61Q26 59 17 44Q12 33 17 20Q26 7 44 2Z", hi: "M44 2Q6 3 3 33Q6 55 31 60Q12 52 10 33Q12 12 44 2Z", red: "M51 30L52 27L53 30L56 31L53 32L52 35L51 32L48 31Z" },
      ],
    },

    // WIGHT — Elongated hollow skull-jaw unhinged wide open in a silent scream beneath a sunken brow-crown
    wight: {
      lo: "M32 6L46 14L49 29L42 39L45 55L32 60L19 55L22 39L15 29L18 14Z",
      mid: "M32 6L46 14L49 29L42 39L45 55L32 60V48L39 36Z",
      hi: "M32 6L18 14L15 29L22 39L19 55L26 57L27 38L24 22L34 15Z",
      red: "M25 39H39L37 56L32 58L27 56Z",
      voids: "M19 22L30 25L28 33L19 31ZM45 22L34 25L36 33L45 31ZM26 37H38L36 55L32 57L28 55Z",
      eye: "M21 24.5L29 27L27.5 31L21 29.5ZM43 24.5L35 27L36.5 31L43 29.5Z",
      spark: "M24 27H26.5V29H24ZM37.5 27H40V29H37.5Z",
      wonEye: "M21 28.5Q25 31.5 29 28.5ZM43 28.5Q39 31.5 35 28.5Z",
      grow: [
        { lo: "M18 14L11 4L24 10ZM46 14L53 4L40 10Z", hi: "M18 14L11 4L24 10Z", red: "M46 14L53 4L40 10ZM29 41H35L32 54Z" },
        { lo: "M14 29L5 39L19 52L21 40ZM50 29L59 39L45 52L43 40Z", hi: "M14 29L5 39L19 52L18 40Z", red: "M50 29L59 39L45 52L46 40Z" },
        { lo: "M10 18L2 8L7 32L2 50L18 61L24 54ZM54 18L62 8L57 32L62 50L46 61L40 54Z", hi: "M10 18L2 8L7 32L2 50L18 61L16 47Z", red: "M54 18L62 8L57 32L62 50L46 61L48 47Z" },
      ],
    },

    // BANSHEE — Wild wind-whipped horizontal hair-blades streaming hard right from a gaunt screaming face
    banshee: {
      lo: "M10 16Q23 6 44 10L61 12L46 19L62 24L45 29L59 36L40 39L51 47L32 51L21 57L11 45L8 29Z",
      mid: "M24 11L44 10L61 12L46 19L62 24L45 29L59 36L40 39L51 47L32 51L31 32Z",
      hi: "M10 16Q23 6 44 10L31 20L19 25L18 43L27 53L21 57L11 45L8 29Z",
      red: "M35 11L61 12L46 19L62 24L45 29L59 36L38 38L34 24Z",
      voids: "M12 27L22 25L21 33L13 32ZM25 26L35 28L33 34L25 33ZM15 39L28 40L24 51L16 48Z",
      eye: "M13.5 28L20.5 26.5L20 31.5L14 31ZM26.5 27.5L33.5 29L32 32.5L26.5 31.5Z",
      spark: "M16 28.5H18.5V30.5H16ZM29 29H31V31H29Z",
      wonEye: "M13.5 30H20.5V31.5H13.5ZM26.5 30.5H33V32H26.5Z",
      grow: [
        { lo: "M28 9L52 2L45 12Z", red: "M28 9L52 2L45 12Z" },
        { lo: "M30 48L59 54L41 59L23 56Z", red: "M30 48L59 54L41 59L23 56Z" },
        { lo: "M2 22L14 9L10 27ZM3 35L13 36L7 53L2 46ZM48 2L63 4L55 15Z", hi: "M2 22L14 9L10 27ZM3 35L13 36L7 53L2 46Z", red: "M48 2L63 4L55 15Z" },
      ],
    },

    // SCARE — Slouched tilted burlap scarecrow sack tied at top with a ragged knot, X-eyes & jagged cheek-straw
    scare: {
      lo: "M21 5L33 10L41 6L37 16L49 23L56 36L47 39L54 46L41 56H22L10 47L17 39L8 35L16 22L26 16Z",
      mid: "M33 10L41 6L37 16L49 23L56 36L47 39L54 46L41 56H31V38L43 29Z",
      hi: "M21 5L33 10L31 24L16 22L8 35L17 39L10 47L22 56H31L23 41Z",
      red: "M24 14H40L38 19H26ZM17 42Q32 49 46 42L42 48Q32 53 21 48Z",
      voids: "M19 25L23 29L27 25L29 27L25 31L29 35L27 37L23 33L19 37L17 35L21 31L17 27ZM36 27L40 31L44 27L46 29L42 33L46 37L44 39L40 35L36 39L34 37L38 33L34 29Z",
      eye: "M21 29.5L23 31.5L25 29.5L24 32L25 34L23 32.5L21 34L22 32ZM38 31.5L40 33.5L42 31.5L41 34L42 36L40 34.5L38 36L39 34Z",
      spark: "M22 31H24V33H22ZM39 33H41V35H39Z",
      wonEye: "M18 32Q23 35 28 32ZM35 33.5Q40 36.5 45 33.5Z",
      grow: [
        { lo: "M11 21L2 14L13 28ZM53 21L62 14L51 28Z", hi: "M11 21L2 14L13 28Z", red: "M53 21L62 14L51 28Z" },
        { lo: "M22 56L16 63L27 57L32 63L37 57L48 63L42 56Z", hi: "M22 56L16 63L27 57Z", red: "M37 57L48 63L42 56Z" },
        { lo: "M4 10Q24 1 32 9Q40 1 60 10L48 21L32 14L16 21Z", hi: "M4 10Q24 1 32 9V14L16 21Z", red: "M32 9Q40 1 60 10L48 21L32 14Z" },
      ],
    },

    // BOGEY — Wide hunched shadow-monster peering over two huge clawed hands gripping the bottom edge
    bogey: {
      lo: "M32 9Q51 11 54 31L51 44L59 41L56 59H41L38 45L26 45L23 59H8L5 41L13 44L10 31Q13 11 32 9Z",
      mid: "M32 9Q51 11 54 31L51 44L59 41L56 59H41L38 45L32 45Z",
      hi: "M32 9Q13 11 10 31L22 25Q22 14 32 12ZM5 41L13 44L26 45L23 59H8Z",
      red: "M14 23Q32 14 50 23L49 44H15Z",
      voids: "M15 26L29 29L27 38L16 36ZM49 24L35 29L37 38L48 35ZM11 45H14V57H11ZM17 46H20V57H17ZM44 46H47V57H44ZM50 45H53V57H50Z",
      eye: "M17 28.5L27.5 31L26 36L17.5 34.5ZM47 26.5L36.5 31L38 36L46.5 33.5Z",
      spark: "M21 31.5H24V34H21ZM40 31H43V33.5H40Z",
      wonEye: "M17 32.5Q22 35.5 27.5 33ZM47 32Q42 35.5 36.5 33Z",
      grow: [
        { lo: "M6 42L2 29L11 37ZM58 42L62 29L53 37Z", hi: "M6 42L2 29L11 37Z", red: "M58 42L62 29L53 37Z" },
        { lo: "M15 14L9 3L24 11ZM49 14L55 3L40 11Z", hi: "M15 14L9 3L24 11Z", red: "M49 14L55 3L40 11Z" },
        { lo: "M1 22L10 12L10 36L1 40ZM63 22L54 12L54 36L63 40ZM25 46L32 61L39 46Z", hi: "M1 22L10 12L10 36L1 40Z", red: "M63 22L54 12L54 36L63 40ZM25 46L32 61L39 46Z" },
      ],
    },

    // RIFT — Two floating skull-halves torn apart by a blazing vertical arterial rift running straight down the center
    rift: {
      lo: "M28 8L14 14L9 27L12 43L22 57L29 53L26 36L29 22ZM36 8L50 14L55 27L52 43L42 57L35 53L38 36L35 22Z",
      mid: "M36 8L50 14L55 27L52 43L42 57L35 53L38 36L35 22Z",
      hi: "M28 8L14 14L9 27L12 43L22 57L25 44L21 26L29 14Z",
      red: "M28 5L32 1L36 5L34 22L37 36L34 55L32 62L30 55L27 36L30 22Z",
      voids: "M13 26L25 28L23 36L13 34ZM51 26L39 28L41 36L51 34Z",
      eye: "M15 28L24 29.5L22.5 34.5L15 33ZM49 28L40 29.5L41.5 34.5L49 33Z",
      spark: "M18 30H21V32.5H18ZM43 30H46V32.5H43ZM31 12H33V50H31Z",
      wonEye: "M15 31.5H24V33H15ZM40 31.5H49V33H40Z",
      grow: [
        { lo: "M25 6L32 0L39 6L35 16H29Z", red: "M25 6L32 0L39 6L35 16H29Z" },
        { lo: "M2 20L10 15L8 34L2 30ZM62 20L54 15L56 34L62 30Z", hi: "M2 20L10 15L8 34L2 30Z", red: "M62 20L54 15L56 34L62 30Z" },
        { lo: "M13 48L5 58L24 62L29 53ZM51 48L59 58L40 62L35 53Z", hi: "M13 48L5 58L24 62L27 54Z", red: "M51 48L59 58L40 62L37 54Z" },
      ],
    },

    // LICH (Upgraded after Batch 2 audit: carved deep lappet separation notches to drop ink from 42.7% to ~30% and sharpen pharaoh silhouette)
    lich: {
      lo: "M29 3H35L37 12L49 16L58 34L51 57L43 57L46 39L42 40L39 51L32 58L25 51L22 40L18 39L21 57L13 57L6 34L15 16L27 12Z",
      mid: "M35 12L49 16L58 34L51 57L43 57L46 39L42 40L39 51L32 58V40L44 33Z",
      hi: "M15 16L29 12L26 30L22 40L18 39L21 57L13 57L6 34ZM25 40L32 44V58L25 51Z",
      red: "M29 3H35L37 16L32 22L27 16ZM11 26H19V30H11ZM45 26H53V30H45ZM12 42H19V46H12ZM45 42H52V46H45Z",
      voids: "M21 27L30 29.5L28 36L21 34.5ZM43 27L34 29.5L36 36L43 34.5ZM27 44H37L32 51Z",
      eye: "M22.5 29L29 31L27.5 34.5L22.5 33ZM41.5 29L35 31L36.5 34.5L41.5 33Z",
      spark: "M24.5 31H27V32.5H24.5ZM37 31H39.5V32.5H37Z",
      wonEye: "M22.5 32Q26 34.5 29 32.5ZM41.5 32Q38 34.5 35 32.5Z",
      grow: [
        { lo: "M27 12L32 1L37 12Z", red: "M27 12L32 1L37 12Z" },
        { lo: "M28 54L32 63L36 54Z", hi: "M28 54L32 63V54Z", red: "M32 54H36L32 63Z" },
        { lo: "M13 15L3 8L6 34L14 25ZM51 15L61 8L58 34L50 25Z", hi: "M13 15L3 8L6 34L12 24Z", red: "M51 15L61 8L58 34L52 24Z" },
      ],
    },
  },
}
