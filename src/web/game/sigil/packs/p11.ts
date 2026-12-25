/**
 * Pack 11 (Batch 1 — 12 New Beings: 6 Human + 6 Monster).
 * Worlds: Monks & Prophets, Plague & Surgery, Sea & Depth, Insects & Swarm, Stone & Ruin, Machines of Bone, Children's Fears.
 */

import type { BeingPack } from "../types.ts"

export const PACK_P11: BeingPack = {
  specs: [
    // 6 HUMAN
    { id: "sibyl", name: "Sibyl", archetype: "Veiled Prophet", world: "monks-prophets", group: "human", finish: "split", mood: "wise", role: "seer", pack: "p11", line: "Wind-swept forked shroud over bandaged eyes and a burning brow-slit; hears failing paths early." },
    { id: "tallow", name: "Tallow", archetype: "Wax Hermit", world: "monks-prophets", group: "human", finish: "crimson", mood: "wise", role: "healer", pack: "p11", line: "Living flame crowning a wax-dripping cowl over one calm eye; seals quiet leaks before dawn." },
    { id: "gauze", name: "Gauze", archetype: "Bandaged Ascetic", world: "plague-surgery", group: "human", finish: "silver", mood: "grim", role: "healer", pack: "p11", line: "Criss-crossed surgical linen whipping right and one steady eye; binds torn modules clean." },
    { id: "medusa", name: "Medusa", archetype: "Twin-Viper Marble", world: "stone-ruin", group: "human", finish: "silver", mood: "sly", role: "mason", pack: "p11", line: "Twin rearing stone serpents arching over a sly marble mask; turns brittle state into bedrock." },
    { id: "chime", name: "Chime", archetype: "Astrolabe Oracle", world: "machines-bone", group: "human", finish: "split", mood: "calm", role: "smith", pack: "p11", line: "Tilted planetary arc slicing a hinged bone visage; aligns drifting schedules to the tick." },
    { id: "shroud", name: "Shroud", archetype: "Midnight Phantom", world: "childrens-fears", group: "human", finish: "silver", mood: "grim", role: "warden", pack: "p11", line: "Crooked draped sheet with tattered hem and hollow staring slits; keeps watch through the dark." },
    // 6 MONSTER
    { id: "pincer", name: "Pincer", archetype: "Stag-Beetle Lord", world: "insects-swarm", group: "monster", finish: "split", mood: "proud", role: "smith", pack: "p11", line: "Towering curved mandibles over forged chitin plates; grips heavy refactors without slipping." },
    { id: "chitin", name: "Chitin", archetype: "Rhino-Beetle Knight", world: "insects-swarm", group: "monster", finish: "crimson", mood: "proud", role: "mason", pack: "p11", line: "Sweeping nasal battle-horn over armored crimson shell; drives straight through locked schemas." },
    { id: "cetus", name: "Cetus", archetype: "Whale-Fluke Titan", world: "sea-depth", group: "monster", finish: "silver", mood: "calm", role: "seer", pack: "p11", line: "Sweeping twin whale-flukes arching behind a bone-ribbed abyssal brow; sounds the deepest trenches." },
    { id: "moray", name: "Moray", archetype: "Abyssal Eel", world: "sea-depth", group: "monster", finish: "crimson", mood: "mad", role: "scout", pack: "p11", line: "Lunging profile jaw with notched dorsal crest; snaps up hidden race conditions from the dark." },
    { id: "hare", name: "Hare", archetype: "Midnight Rabbit", world: "childrens-fears", group: "monster", finish: "split", mood: "sly", role: "scout", pack: "p11", line: "One tall ear, one broken ear above a lean nocturnal snout; sprints down twisted edge cases." },
    { id: "jack", name: "Jack", archetype: "Spring-Box Fiend", world: "childrens-fears", group: "monster", finish: "crimson", mood: "mad", role: "warden", pack: "p11", line: "Leaning grinning fiend sprung loose on a coiled iron neck; snaps out whenever guards slip." },
  ],
  sculpts: {
    // 01. SIBYL — Wind-swept forked prophet shroud streaming left, blindfold band, burning third brow-slit
    sibyl: {
      lo: "M42 7Q27 5 18 16L4 23L16 29L11 40L21 40L23 56L37 59L47 46L50 26Q50 12 42 7Z",
      mid: "M35 8Q49 12 50 26L47 46L37 59L35 44L42 33L41 18Z",
      hi: "M42 7Q27 5 18 16L4 23L16 29L25 22L36 15ZM11 40L21 40L29 45L23 56L21 44Z",
      red: "M21 31L46 28L47 36L20 39ZM35 48L44 43L37 59Z",
      voids: "M24 22L34 16L43 22L34 27.5ZM21 32.5L46 30L45 34.5L20 37ZM29 46H38L34 51Z",
      eye: "M27 22L34 18.5L41 22L34 25.5Z",
      spark: "M32 22L34 20L36 22L34 24Z",
      wonEye: "M27 22.5Q34 25.5 41 22.5Q34 23.5 27 22.5Z",
      grow: [
        { lo: "M18 16L1 19L11 29ZM24 11L35 2L44 10Z", hi: "M18 16L1 19L11 29Z", red: "M35 2L44 10L34 12Z" },
        { lo: "M11 40L2 54L18 59L22 48ZM47 43L59 53L44 61L41 51Z", hi: "M11 40L2 54L16 57L20 47Z", red: "M47 43L59 53L46 59L42 50Z" },
        { lo: "M34 1Q58 6 61 30L53 33Q53 14 38 9ZM3 36L14 34L8 50L1 45Z", hi: "M3 36L14 34L8 50L1 45Z", red: "M34 1Q58 6 61 30L53 33Q53 14 38 9Z" },
      ],
    },

    // 02. TALLOW — Burning flame-tongue atop a wax-dripping cowl with bold stalactite drips & fierce vigil eye
    tallow: {
      lo: "M31 2Q42 11 36 20L48 23L53 35L49 52L43 43L39 57L31 59L22 52L16 45L12 33L18 22L27 20Q21 11 31 2Z",
      mid: "M35 21L48 23L53 35L49 52L43 43L39 57L31 59L33 43L42 35Z",
      hi: "M31 2Q24 11 27 20L18 22L12 33L16 45L22 52L25 40L22 27L31 19Z",
      red: "M31 3Q41 11 35 20L45 24L42 42L36 33L31 21Z",
      voids: "M31 7Q34.5 13 31 18.5Q27.5 13 31 7ZM17 29.5L30.5 32L28 40L17 37.5ZM36 33.5L44 31.5L43 37.5L37 38.5ZM25 46H36L31 52Z",
      eye: "M19 31.5L29 33.5L27 38L19 36ZM37.5 34.5L42.5 33.5L42 36.5L38 37Z",
      spark: "M22.5 33.5H26V36H22.5Z",
      wonEye: "M19 34.5Q24 37.5 29 35ZM37.5 35.5Q40 37 42.5 35Z",
      grow: [
        { lo: "M31 0Q44 9 37 21H25Q19 9 31 0Z", red: "M31 0Q43 9 37 21L31 17Z", hi: "M31 0Q20 9 25 21L31 17Z" },
        { lo: "M11 12Q19 19 17 28L9 26Q6 18 11 12ZM52 12Q58 18 55 26L47 28Q45 19 52 12Z", hi: "M11 12Q16 19 14 27L9 26Q6 18 11 12Z", red: "M52 12Q58 18 55 26L49 27Q48 19 52 12Z" },
        { lo: "M7 28L3 45L14 56L20 47ZM56 28L60 45L49 56L43 47ZM24 55L31 63L39 55Z", hi: "M7 28L3 45L14 56L17 44Z", red: "M56 28L60 45L49 56L46 44ZM26 55L31 63L37 55Z" },
      ],
    },

    // 03. GAUZE — Criss-crossed bandaged burn-ward ascetic with whipping linen tails & one fierce surviving eye
    gauze: {
      lo: "M27 7Q42 8 44 21L60 17L47 29L62 36L46 39L41 53L28 58L16 50L13 32Q14 10 27 7Z",
      mid: "M34 10Q43 13 44 21L60 17L47 29L62 36L46 39L41 53L28 58L32 42L41 28Z",
      hi: "M27 7Q14 10 13 32L16 50L28 58L25 43L20 26L33 17Z",
      red: "M16 40L42 32L40 39L17 46ZM45 21L58 18L47 27Z",
      voids: "M16 24L32 28L29 36.5L16 33.5ZM21 14L41 21L40 24L19 17ZM18 42L40 36L39 39.5L19 45.5Z",
      eye: "M18.5 26.5L30 29.5L27.5 34.5L18.5 32Z",
      spark: "M23 29.5H26.5V32H23Z",
      wonEye: "M18.5 29.5Q24 33 29.5 30.5Q24 31.5 18.5 29.5Z",
      grow: [
        { lo: "M45 39L62 47L44 48Z", hi: "M45 39L62 47L48 44Z", red: "M44 42L59 47L44 48Z" },
        { lo: "M15 47L4 55L22 61L26 54ZM42 48L55 58L36 62L36 53Z", hi: "M15 47L4 55L22 61L23 52Z", red: "M42 48L55 58L41 60L38 52Z" },
        { lo: "M35 8L57 4L47 18ZM15 20L2 14L12 28ZM48 25L63 26L50 34Z", hi: "M15 20L2 14L12 28ZM35 8L57 4L47 13Z", red: "M48 25L63 26L50 34Z" },
      ],
    },

    // 04. MEDUSA (REBUILT — replaces spiky Gorgon)
    // Two colossal S-curved rearing stone serpents arching inward over a sleek sly marble face, leaving bold negative-space loops!
    medusa: {
      lo: "M27 7Q11 3 6 19Q4 32 18 35L21 48L32 59L43 48L46 35Q60 32 58 19Q53 3 37 7L35 14Q46 12 49 21Q50 28 43 29L41 21L32 17L23 21L21 29Q14 28 15 21Q18 12 29 14Z",
      mid: "M37 7Q53 3 58 19Q60 32 46 35L43 48L32 59L33 43L42 32L49 21Q46 12 35 14Z",
      hi: "M27 7Q11 3 6 19Q4 32 18 35L21 48L28 54L24 38L21 29Q14 28 15 21Q18 12 29 14Z",
      red: "M23 21L32 17L41 21L32 25ZM25 46Q32 51 39 46L32 53Z",
      voids: "M22 30L30.5 33.5L28 39L21 36.5ZM42 30L33.5 33.5L36 39L43 36.5ZM27 46Q32 49.5 37 46L32 51Z",
      eye: "M23 32L29.5 34.5L27.5 37.5L22.5 35.5ZM41 32L34.5 34.5L36.5 37.5L41.5 35.5Z",
      spark: "M25.5 34H28V36H25.5ZM36 34H38.5V36H36Z",
      wonEye: "M22.5 34.5Q26 37.5 29.5 35ZM41.5 34.5Q38 37.5 34.5 35Z",
      grow: [
        { lo: "M27 12L32 1L37 12L32 16Z", hi: "M27 12L32 1V16Z", red: "M32 2L37 12L32 16Z" },
        { lo: "M17 36L4 42L10 53L21 47ZM47 36L60 42L54 53L43 47Z", hi: "M17 36L4 42L10 53L19 46Z", red: "M47 36L60 42L54 53L45 46Z" },
        { lo: "M12 10L2 2L9 19ZM52 10L62 2L55 19ZM14 52L22 62L32 56L42 62L50 52L40 50L32 55L24 50Z", hi: "M12 10L2 2L9 19ZM14 52L22 62L32 56V55L24 50Z", red: "M52 10L62 2L55 19ZM50 52L42 62L32 56V55L40 50Z" },
      ],
    },

    // 05. CHIME — Diagonal planetary astrolabe ring slicing across a serene hinged bone-and-brass oracle mask
    chime: {
      lo: "M54 5Q63 14 47 32L44 46L32 57L21 48Q7 61 5 52Q4 43 18 30L20 17L32 9L43 15Q48 1 54 5Z",
      mid: "M35 12L43 15L47 32L44 46L32 57L34 40L41 25Z",
      hi: "M32 9L20 17L18 30Q4 43 5 52Q7 57 18 47L26 39L24 22Z",
      red: "M54 5Q63 14 47 32L44 26Q54 14 51 9ZM21 48Q7 61 5 52L13 44L22 45ZM30 10H34V18H30Z",
      voids: "M20.5 27L30 29.5L29 35.5H20.5ZM43.5 27L34 29.5L35 35.5H43.5ZM26 42H38L35 48H29Z",
      eye: "M22 29L29 31V34H22ZM42 29L35 31V34H42Z",
      spark: "M24.5 31H27.5V33H24.5ZM36.5 31H39.5V33H36.5Z",
      wonEye: "M22 32Q25.5 34.5 29 32ZM42 32Q38.5 34.5 35 32Z",
      grow: [
        { lo: "M10 5Q1 14 17 32L21 26Q10 14 13 9ZM44 47Q57 60 59 51Q60 43 46 31L43 37Q52 46 50 50Z", hi: "M10 5Q1 14 17 32L21 26Q10 14 13 9Z", red: "M44 47Q57 60 59 51Q60 43 46 31L43 37Q52 46 50 50Z" },
        { lo: "M29 1H35V10H29ZM29 55H35V63H29Z", hi: "M29 1H32V10H29Z", red: "M32 1H35V10H32ZM29 56H35V63H29Z" },
        { lo: "M32 2A30 30 0 0 1 62 32H57A25 25 0 0 0 32 7ZM32 62A30 30 0 0 1 2 32H7A25 25 0 0 0 32 57Z", hi: "M32 62A30 30 0 0 1 2 32H7A25 25 0 0 0 32 57Z", red: "M32 2A30 30 0 0 1 62 32H57A25 25 0 0 0 32 7Z" },
      ],
    },

    // 06. SHROUD — Crooked peaked midnight ghost-sheet with lean tattered hem and sunken eerie staring slits
    shroud: {
      lo: "M25 4Q42 6 48 23L53 54L43 45L38 58L31 46L24 58L18 45L10 54L16 24Q17 10 25 4Z",
      mid: "M34 8Q44 12 48 23L53 54L43 45L38 58L34 44L41 33Z",
      hi: "M25 4Q17 10 16 24L10 54L18 45L23 35L22 19L32 11Z",
      red: "M24 58L31 46L38 58L31 53ZM19 36L28 39L23 43ZM43 36L35 39L40 43Z",
      voids: "M17.5 24L30 28L27 36L17.5 32ZM45.5 25L33 28L36 36L45.5 32ZM28 40H35L31.5 45Z",
      eye: "M19.5 26.5L28 29L26 33.5L19.5 31ZM43.5 27L35 29L37 33.5L43.5 31Z",
      spark: "M22.5 29H25.5V31.5H22.5ZM37.5 29H40.5V31.5H37.5Z",
      wonEye: "M19.5 29.5Q24 33 28 30.5ZM43.5 29.5Q39 33 35 30.5Z",
      grow: [
        { lo: "M22 6L16 1L32 5Z", hi: "M22 6L16 1L32 5Z", red: "M28 42L31.5 52L35 42Z" },
        { lo: "M14 29L3 44L12 52ZM50 29L61 44L52 52Z", hi: "M14 29L3 44L12 52Z", red: "M50 29L61 44L52 52Z" },
        { lo: "M15 16L2 27L6 58L18 53ZM49 16L62 27L58 58L46 53Z", hi: "M15 16L2 27L6 58L13 51Z", red: "M49 16L62 27L58 58L51 51Z" },
      ],
    },

    // 07. PINCER — Colossal inward-curving stag-beetle mandibles crowning a broad armored insect warlord (brighter won under-planes)
    pincer: {
      lo: "M21 4Q7 12 13 28L10 38L20 53L32 59L44 53L54 38L51 28Q57 12 43 4Q46 15 39 20L41 27H23L25 20Q18 15 21 4Z",
      mid: "M34 27H41L51 28L54 38L44 53L32 59L33 42L44 33Z",
      hi: "M21 4Q7 12 13 28L10 38L20 45L23 27L25 20Q18 15 21 4Z",
      red: "M43 4Q57 12 51 28L41 27L39 20Q46 15 43 4ZM26 28H38L35 34H29Z",
      voids: "M14 34L27 37L25 44L15 41ZM50 34L37 37L39 44L49 41ZM26 48L32 55L38 48Z",
      eye: "M16.5 36L25.5 38L24.5 42L17 40ZM47.5 36L38.5 38L39.5 42L47 40Z",
      spark: "M20 38H23V40H20ZM41 38H44V40H41Z",
      wonEye: "M16.5 38.5Q21 41.5 25.5 39.5ZM47.5 38.5Q43 41.5 38.5 39.5Z",
      grow: [
        { lo: "M17 16L25 14L22 21ZM47 16L39 14L42 21Z", hi: "M17 16L25 14L22 21Z", red: "M47 16L39 14L42 21Z" },
        { lo: "M10 35L2 46L17 56L20 48ZM54 35L62 46L47 56L44 48Z", hi: "M10 35L2 46L17 56L18 47Z", red: "M54 35L62 46L47 56L46 47Z" },
        { lo: "M13 2Q0 12 6 33L13 29Q8 14 17 7ZM51 2Q64 12 58 33L51 29Q56 14 47 7Z", hi: "M13 2Q0 12 6 33L13 29Q8 14 17 7Z", red: "M51 2Q64 12 58 33L51 29Q56 14 47 7Z" },
      ],
    },

    // 08. CHITIN — Bold left-facing rhinoceros-beetle knight with sweeping upturned battle-horn
    chitin: {
      lo: "M16 4Q2 16 14 31L7 37L17 45L26 57L47 52L56 34L48 16L31 15L22 23Q15 15 16 4Z",
      mid: "M33 16L48 16L56 34L47 52L26 57L32 43L43 32Z",
      hi: "M16 4Q2 16 14 31L7 37L17 45L25 40L21 26Q14 16 16 4Z",
      red: "M29 17L46 18L51 33L39 36L31 24ZM19 46L33 47L26 57Z",
      voids: "M21 30L34 27L37 34.5L26 38ZM21 44L35 45L30 51Z",
      eye: "M23.5 31.5L32.5 29.5L35 33.5L27 36Z",
      spark: "M28 31.5H31.5V33.5H28Z",
      wonEye: "M23.5 33Q29 36 34.5 32.5Q29 34 23.5 33Z",
      grow: [
        { lo: "M16 4L5 1L13 13ZM29 16L37 7L44 17Z", hi: "M16 4L5 1L13 13Z", red: "M29 16L37 7L44 17Z" },
        { lo: "M48 16L62 24L57 44L47 52L53 34Z", red: "M48 16L62 24L57 44L51 33Z" },
        { lo: "M14 2Q-1 14 6 33L14 28Q7 15 16 4ZM42 12L58 10L63 32L55 56L36 62L46 50L55 32Z", hi: "M14 2Q-1 14 6 33L14 28Q7 15 16 4Z", red: "M42 12L58 10L63 32L55 56L48 48L55 32Z" },
      ],
    },

    // 09. CETUS (REBUILT — replaces cat-reading Manta)
    // Towering twin sweeping whale-flukes arching outward like an ocean crescent behind a bone-ribbed abyssal leviathan head & baleen jaw!
    cetus: {
      lo: "M3 14Q17 5 32 18Q47 5 61 14Q54 27 45 28L47 45L32 58L17 45L19 28Q10 27 3 14Z",
      mid: "M34 19Q47 7 61 14Q54 27 45 28L47 45L32 58L33 41L43 30Z",
      hi: "M3 14Q17 5 32 18L29 29L19 28Q10 27 3 14ZM17 45L25 38L28 52Z",
      red: "M26 19L32 15L38 19L32 28ZM22 44H42L32 54Z",
      voids: "M19 30L29 33L28 38.5H19ZM45 30L35 33L36 38.5H45ZM22 44H25.5V52H22ZM28 45H31V54H28ZM33 45H36V54H33ZM38.5 44H42V52H38.5Z",
      eye: "M20.5 32L28 34V37H20.5ZM43.5 32L36 34V37H43.5Z",
      spark: "M23.5 34H26.5V36H23.5ZM37.5 34H40.5V36H37.5Z",
      wonEye: "M20.5 34.5Q24.5 37.5 28 35ZM43.5 34.5Q39.5 37.5 36 35Z",
      grow: [
        { lo: "M28 16L32 3L36 16Z", hi: "M28 16L32 3V16Z", red: "M32 4L36 16H32Z" },
        { lo: "M16 39L3 44L14 55L21 49ZM48 39L61 44L50 55L43 49Z", hi: "M16 39L3 44L14 55L19 48Z", red: "M48 39L61 44L50 55L45 48Z" },
        { lo: "M1 8Q16 -1 32 12Q48 -1 63 8L58 20Q47 10 32 18Q17 10 6 20Z", hi: "M1 8Q16 -1 32 12V18Q17 10 6 20Z", red: "M63 8Q48 -1 32 12V18Q47 10 58 20Z" },
      ],
    },

    // 10. MORAY — Fierce profile abyssal eel-dragon with sweeping notched dorsal fin and gaping fanged jaw lunging left
    moray: {
      lo: "M26 7Q48 7 56 26L53 54L36 57L26 48L8 49L20 40L29 38L20 33L6 29L20 19L30 16Z",
      mid: "M37 11Q51 14 56 26L53 54L36 57L37 42L46 29Z",
      hi: "M26 7Q38 7 43 13L30 16L20 19L6 29L22 27L32 20ZM20 40L8 49L26 48L31 44Z",
      red: "M25 14L44 14L49 30L37 44L27 42L34 34L25 29Z",
      voids: "M23 21.5L35 19L37 26L26 28ZM9 31L27 36L11 45L30 44L35 34Z",
      eye: "M25.5 23L34 21L35 25L27.5 26.5Z",
      spark: "M29 22.5H32.5V24.5H29Z",
      wonEye: "M25.5 24.5Q30 27 34.5 23.5Q30 25 25.5 24.5Z",
      grow: [
        { lo: "M28 7L35 1L41 9L50 4L51 16L61 16L55 27Z", hi: "M28 7L35 1L41 9Z", red: "M41 9L50 4L51 16L61 16L55 27Z" },
        { lo: "M15 36L28 36L25 41L15 41Z", hi: "M15 36L21 38L15 41Z", red: "M18 36L28 36L25 41L18 41Z" },
        { lo: "M47 10L63 14L61 42L56 61L32 62L42 54L52 46L55 26Z", red: "M47 10L63 14L61 42L56 61L48 52L55 26Z" },
      ],
    },

    // 11. HARE — Unmistakable tall upright left ear + broken bent right ear over a lean nocturnal hunter snout
    hare: {
      lo: "M19 3L27 21H37L43 6L56 17L47 21L46 27L50 38L32 59L14 38L18 25L14 7Z",
      mid: "M35 21H37L46 27L50 38L32 59L33 43L41 32Z",
      hi: "M19 3L27 21H33L28 31L14 38L18 25L14 7Z",
      red: "M43 6L56 17L47 21L43 16ZM20 12L24 21H20ZM24 44L32 59L40 44L32 49Z",
      voids: "M17 31.5L29.5 35L27.5 41.5L17.5 39ZM47 31.5L34.5 35L36.5 41.5L46.5 39ZM27 47L32 53L37 47Z",
      eye: "M19 33.5L28 36L26.5 39.5L19 38ZM45 33.5L36 36L37.5 39.5L45 38Z",
      spark: "M22 36H25.5V38H22ZM38.5 36H42V38H38.5Z",
      wonEye: "M19 36.5Q23.5 39.5 28 37.5ZM45 36.5Q40.5 39.5 36 37.5Z",
      grow: [
        { lo: "M17 3L12 1L20 12ZM56 17L62 24L49 23Z", hi: "M17 3L12 1L20 12Z", red: "M56 17L62 24L49 23Z" },
        { lo: "M14 36L3 42L14 47L9 55L24 53ZM50 36L61 42L50 47L55 55L40 53Z", hi: "M14 36L3 42L14 47L9 55L22 50Z", red: "M50 36L61 42L50 47L55 55L42 50Z" },
        { lo: "M9 12L2 24L15 28ZM50 4L61 6L56 17ZM23 55L32 63L41 55Z", hi: "M9 12L2 24L15 28Z", red: "M50 4L61 6L56 17ZM25 56L32 63L39 56Z" },
      ],
    },

    // 12. JACK (REBUILT — replaces weak Snatch)
    // Manic leaning Jack-in-the-box spring-fiend bursting off a jagged zig-zag iron spring neck, crooked pointed cap & jagged toothy smile!
    jack: {
      lo: "M12 12L28 9L45 3L43 17L55 24L45 40L32 45L44 50L22 54L41 59H21L33 54L19 50L28 45L15 38L19 22Z",
      mid: "M34 15L43 17L55 24L45 40L32 45L44 50L22 54L41 59H21L33 54L19 50L28 45L33 34L44 26Z",
      hi: "M12 12L28 9L45 3L35 15L22 25L15 38L23 41L19 22Z",
      red: "M28 10L43 17L47 26L33 25L23 19Z",
      voids: "M21 22L31 24L29 30L20 28ZM36 22L47 20L45 27L36 28ZM20 32L27 36L32 32L37 36L44 32L41 40Q32 43 22 39Z",
      eye: "M22.5 23.5L29.5 25L28 28.5L22 27ZM37.5 23.5L45 22L44 25.5L37.5 26.5Z",
      spark: "M25 25H28V27H25ZM40 23.5H43V25.5H40Z",
      wonEye: "M22 26Q26 23 29.5 26.5ZM37.5 25Q41 22.5 44.5 25.5Z",
      grow: [
        { lo: "M45 3L58 5L47 16Z", hi: "M45 3L58 5L49 11Z", red: "M47 10L58 5L47 16Z" },
        { lo: "M7 22L1 33L16 34ZM54 24L63 32L49 38Z", hi: "M7 22L1 33L16 34Z", red: "M54 24L63 32L49 38Z" },
        { lo: "M9 48H55L52 63H12ZM4 12L17 4L14 20Z", hi: "M9 48H27L22 63H12ZM4 12L17 4L14 20Z", red: "M37 48H55L52 63H41Z" },
      ],
    },
  },
}
