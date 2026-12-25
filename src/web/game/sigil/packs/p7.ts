/**
 * Pack 7 (Batch 1, Refined — 12 New Beings: 6 Human + 6 Monster).
 * Worlds: Knights & Wardens, Theatre & Carnival, Kings & Queens, Hunters & Wood, Dead & Spirits, Birds & Storm, Fire & Forge.
 * Refined after Batch 1 Jury: replaced spiky Empress, Peacock, and moth-like Harpy with Arched-Collar Empress, Bear-Pelt Ursa, and Hook-Beak Condor; brightened won states.
 */

import type { BeingPack } from "../types.ts"

export const PACK_P7: BeingPack = {
  specs: [
    // 6 HUMAN
    { id: "hussar", name: "Hussar", archetype: "Winged Lancer", world: "knights-wardens", group: "human", finish: "split", mood: "proud", role: "scout", pack: "p7", line: "Swept feather-wing bolted behind a sharp nasal helm; breaks deadlocked lines on the first charge." },
    { id: "sallet", name: "Sallet", archetype: "Hound-Visor Knight", world: "knights-wardens", group: "human", finish: "silver", mood: "grim", role: "smith", pack: "p7", line: "Swept lobster-tail steel and pointed hound-visor; forges clean cuts under heavy siege." },
    { id: "punch", name: "Punch", archetype: "Hook-Nose Pulcinella", world: "theatre-carnival", group: "human", finish: "crimson", mood: "sly", role: "warden", pack: "p7", line: "Curled fool-cap over a hooked carnival nose and wicked grin; mocks weak checks until they hold." },
    { id: "empress", name: "Empress", archetype: "Arch-Collar Queen", world: "kings-queens", group: "human", finish: "split", mood: "proud", role: "mason", pack: "p7", line: "Towering twin-winged court collar behind a slender crowned mask; orders sprawling systems into law." },
    { id: "ursa", name: "Ursa", archetype: "Bear-Pelt Huntress", world: "hunters-wood", group: "human", finish: "silver", mood: "wise", role: "healer", pack: "p7", line: "Heavy bear-pelt hood and calm scarred mask; carries wounded services safely through winter." },
    { id: "ferry", name: "Ferry", archetype: "Charon Boatman", world: "dead-spirits", group: "human", finish: "crimson", mood: "grim", role: "warden", pack: "p7", line: "Tilted rain-brim hat and tattered shroud over steady eyes; tolls every commit across the river." },
    // 6 MONSTER
    { id: "ram", name: "Ram", archetype: "Spiral-Horned Ram", world: "hunters-wood", group: "monster", finish: "silver", mood: "wise", role: "mason", pack: "p7", line: "Massive coiled mountain horns framing a granite brow; anchors heavy builds against any shock." },
    { id: "crane", name: "Crane", archetype: "Spear-Beak Crane", world: "birds-storm", group: "monster", finish: "split", mood: "calm", role: "scout", pack: "p7", line: "Plunging needle-beak and trailing storm-plume; strikes the exact line with zero wasted motion." },
    { id: "condor", name: "Condor", archetype: "Ruffed Carrion-King", world: "birds-storm", group: "monster", finish: "crimson", mood: "sly", role: "seer", pack: "p7", line: "Bare combed skull and hooked beak rising from a ragged feather ruff; spots dying code from miles above." },
    { id: "salam", name: "Salam", archetype: "Flame-Gill Salamander", world: "fire-forge", group: "monster", finish: "crimson", mood: "mad", role: "smith", pack: "p7", line: "Six jagged ember-gills flaring from a molten grin; thrives inside red-hot refactors." },
    { id: "wisp", name: "Wisp", archetype: "Curled Flame-Wisp", world: "dead-spirits", group: "monster", finish: "split", mood: "calm", role: "healer", pack: "p7", line: "S-curved ghostly flame curling around a quiet mask; guides broken flows gently back to green." },
    { id: "reven", name: "Reven", archetype: "Twin-Profile Janus", world: "dead-spirits", group: "monster", finish: "silver", mood: "mad", role: "seer", pack: "p7", line: "Two outward spectral profiles split by a burning spine; watches past regressions and future diffs at once." },
  ],
  sculpts: {
    // 01. HUSSAR — Towering curved hussar feather-wing behind a sharp tilted nasal-helm
    hussar: {
      lo: "M42 2Q59 8 59 27L52 24L57 35L48 34L52 44L41 42L37 56L26 59L15 48L11 33L16 18L29 12L39 16Q44 9 42 2Z",
      mid: "M29 12L39 16L41 42L37 56L26 59L29 41L36 27Z",
      hi: "M29 12L16 18L11 33L15 48L26 59L23 41L20 26L30 18ZM42 2Q53 6 57 18L47 18Q45 10 42 2Z",
      red: "M44 10Q57 14 59 27L52 24L57 35L48 34L52 44L41 42L40 22ZM25.5 19H28.5V43H25.5Z",
      voids: "M14 29L25.5 32L24 38.5L15 36.5ZM29.5 32L40 29L39 36.5L30.5 38ZM21 46H32L27 51Z",
      eye: "M16 30.5L24.5 33L23.5 36.5L16.5 35ZM31 33L38.5 30.5L38 35L31.5 36.5Z",
      spark: "M19 32.5H22V34.5H19ZM34 32.5H36.5V34.5H34Z",
      wonEye: "M16 33.5Q20.5 36.5 24.5 34ZM31 34Q35 36.5 38.5 33.5Z",
      grow: [
        { lo: "M48 1Q63 10 62 32L55 28L60 40L50 38L53 22Q54 10 48 1Z", red: "M48 1Q63 10 62 32L55 28L60 40L51 37L54 19Z" },
        { lo: "M15 47L7 58L26 62L25 54ZM15 20L5 11L10 27L14 25Z", hi: "M15 47L7 58L26 62L22 53ZM15 20L5 11L10 27L14 25Z" },
        { lo: "M16 3Q2 12 3 34L10 30L5 42L14 41L12 24Q10 12 16 3Z", hi: "M16 3Q2 12 3 34L10 30L5 42L14 41L11 21Z", red: "M13 8Q6 16 6 28L12 25L12 16Z" },
      ],
    },

    // 02. SALLET — Sleek German sallet in right-facing profile: swept lobster-tail left, pointed hound-visor right
    sallet: {
      lo: "M27 11Q43 11 49 24L61 32L49 38L44 53L28 57L19 46L3 42L14 31Q15 15 27 11Z",
      mid: "M32 12Q43 13 49 24L61 32L49 38L44 53L28 57L34 41L46 32Z",
      hi: "M27 11Q15 15 14 31L3 42L19 46L26 39L23 26L35 16ZM29 37L46 37L40 49L28 57L19 46Z",
      red: "M22 14Q34 12 43 20L37 25L21 24ZM21 43L37 45L33 52L21 48Z",
      voids: "M29 26.5L56 31L46 36.5L28 34ZM21 43L36 45L33 51L22 48Z",
      eye: "M31.5 28.5L50 31.5L45 34.5L31 32.5Z",
      spark: "M37 30.5H45V32.5H37Z",
      wonEye: "M31.5 31.5Q40 34.5 48 32Z",
      grow: [
        { lo: "M21 13Q31 3 45 9L38 14Q30 9 23 14Z", hi: "M21 13Q31 3 45 9L36 13Q29 9 23 14Z", red: "M33 6Q40 6 45 9L38 14L33 11Z" },
        { lo: "M1 42L13 33L16 49L4 51ZM28 56L45 61L52 46L44 48Z", hi: "M1 42L13 33L14 46L4 51Z", red: "M28 56L45 61L52 46L44 50Z" },
        { lo: "M17 15L4 5L11 26L16 24ZM45 20L61 12L55 27Z", hi: "M17 15L4 5L11 26L15 22Z", red: "M45 20L61 12L55 27Z" },
      ],
    },

    // 03. PUNCH — Hook-nosed carnival Pulcinella with floppy fool-cap right & protruding grinning chin
    punch: {
      lo: "M28 11Q43 3 57 14L49 22Q44 15 41 22L46 37L38 56L22 57L14 48L24 44L17 38L3 34L17 24Q19 15 28 11Z",
      mid: "M34 14L41 22L46 37L38 56L28 56L34 39L39 24Z",
      hi: "M28 11Q19 15 17 24L3 34L17 38L23 32L22 21L33 14ZM14 48L24 44L30 50L22 57Z",
      red: "M31 10Q43 4 57 14L49 22Q43 14 38 19L26 18Q26 13 31 10ZM23 31L37 30L39 40L26 41Z",
      voids: "M22 23L34 26L31 32.5L21 29.5ZM37 25L44.5 23.5L43.5 30.5L37 30.5ZM21 45Q31 53 39 45L35 53Q27 55 21 45Z",
      eye: "M23.5 24.5L32.5 27L30.5 30.5L23 28.5ZM38 26L43.5 25L43 29L38 29Z",
      spark: "M26.5 26.5H29.5V28.5H26.5ZM40 26.5H42V28H40Z",
      wonEye: "M23 27.5Q28 24.5 32.5 28ZM38 28Q40.5 25.5 43.5 28Z",
      grow: [
        { lo: "M53 16L61 23L54 30L49 22Z", hi: "M53 16L61 23L56 26L50 21Z", red: "M54 21L61 23L54 30L50 24Z" },
        { lo: "M12 52L4 61L20 61L28 63L37 61L52 61L44 49L38 56H22Z", hi: "M12 52L4 61L20 61L26 57Z", red: "M44 49L52 61L37 61L35 56Z" },
        { lo: "M19 14Q12 2 2 9L11 19Q16 14 19 18ZM47 29L62 34L50 44L45 38Z", hi: "M19 14Q12 2 2 9L11 19Z", red: "M47 29L62 34L50 44L45 38Z" },
      ],
    },

    // 04. EMPRESS (REDRAWN) — Towering twin-arched Medici/imperial butterfly collar soaring behind a slender crowned queen
    empress: {
      lo: "M10 9Q24 9 29 22L32 10L35 22Q40 9 54 9Q62 24 53 45L42 48L32 59L22 48L11 45Q2 24 10 9Z",
      mid: "M32 10L35 22Q40 9 54 9Q62 24 53 45L42 48L32 59V41L41 33Z",
      hi: "M10 9Q24 9 29 22L23 28L22 48L11 45Q2 24 10 9ZM22 29L32 21L33 38L32 59L22 48Z",
      red: "M11 14Q21 15 26 24L20 43L13 41Q7 26 11 14ZM53 14Q43 15 38 24L44 43L51 41Q57 26 53 14ZM29 19L32 10L35 19L32 25Z",
      voids: "M17 20L24 27L17 34Q12 27 17 20ZM47 20L40 27L47 34Q52 27 47 20ZM22 33L30 35L28 40L22 38ZM42 33L34 35L36 40L42 38ZM28 47Q32 50 36 47L32 52Z",
      eye: "M23 34.5L29 36L28 38.5L23 37ZM41 34.5L35 36L36 38.5L41 37Z",
      spark: "M25.5 36H27.5V37.5H25.5ZM36.5 36H38.5V37.5H36.5Z",
      wonEye: "M23 36.5Q26 39 29.5 37ZM41 36.5Q38 39 34.5 37Z",
      grow: [
        { lo: "M24 14L27 3L32 11L37 3L40 14Z", hi: "M24 14L27 3L32 11V14Z", red: "M32 11L37 3L40 14H32Z" },
        { lo: "M3 16Q6 2 22 4L18 11Q10 10 7 22ZM61 16Q58 2 42 4L46 11Q54 10 57 22Z", hi: "M3 16Q6 2 22 4L18 11Q10 10 7 22Z", red: "M61 16Q58 2 42 4L46 11Q54 10 57 22Z" },
        { lo: "M8 45L4 58L24 62L23 51ZM56 45L60 58L40 62L41 51ZM28 57L32 63L36 57Z", hi: "M8 45L4 58L24 62L21 51Z", red: "M56 45L60 58L40 62L43 51ZM28 57L32 63L36 57Z" },
      ],
    },

    // 05. URSA (REPLACES HARPY) — Heavy round-eared bear-pelt hood draped over a calm scarred huntress mask
    ursa: {
      lo: "M10 9A8 8 0 0 1 25 12Q32 10 39 12A8 8 0 0 1 54 9Q58 17 50 24L53 38L44 43L48 56L38 48L32 58L26 48L16 56L20 43L11 38L14 24Q6 17 10 9Z",
      mid: "M32 11Q35 11 39 12A8 8 0 0 1 54 9Q58 17 50 24L53 38L44 43L48 56L38 48L32 58V40L42 32Z",
      hi: "M10 9A8 8 0 0 1 25 12Q28 11 32 11V21L19 27L11 38L20 43L16 56L26 48L24 31ZM25 40L32 42V58L26 48Z",
      red: "M13 13A3.5 3.5 0 1 0 20 13A3.5 3.5 0 1 0 13 13ZM44 13A3.5 3.5 0 1 0 51 13A3.5 3.5 0 1 0 44 13ZM29.5 18H34.5L32 29ZM25 44L32 48L39 44L32 52Z",
      voids: "M18 28.5Q24 24.5 30 30Q24 35.5 18 28.5ZM46 28.5Q40 24.5 34 30Q40 35.5 46 28.5ZM18 41L23 47L19 52ZM46 41L41 47L45 52Z",
      eye: "M19.5 29Q24 26.5 29 30Q24 33 19.5 29ZM44.5 29Q40 26.5 35 30Q40 33 44.5 29Z",
      spark: "M23 29.5H25.5V31H23ZM38.5 29.5H41V31H38.5Z",
      wonEye: "M19.5 30.5Q24 33.5 29 31ZM44.5 30.5Q40 33.5 35 31Z",
      grow: [
        { lo: "M12 46L5 59L18 56ZM52 46L59 59L46 56Z", hi: "M12 46L5 59L18 56Z", red: "M52 46L59 59L46 56Z" },
        { lo: "M22 12L26 2L32 10L38 2L42 12Z", hi: "M22 12L26 2L32 10V12Z", red: "M32 10L38 2L42 12H32Z" },
        { lo: "M3 30L12 20L10 49L2 45ZM61 30L52 20L54 49L62 45ZM25 54L32 63L39 54Z", hi: "M3 30L12 20L10 49L2 45Z", red: "M61 30L52 20L54 49L62 45ZM25 54L32 63L39 54Z" },
      ],
    },

    // 06. FERRY — Steeply tilted wide Charon rain-brim hat + gaunt hooded boatman face & draped asymmetric shroud
    ferry: {
      lo: "M2 27L22 10L41 7L62 21L46 29L43 47L32 58L22 51L12 61L11 41L18 28Z",
      mid: "M32 9L41 7L62 21L46 29L43 47L32 58V40L42 32Z",
      hi: "M2 27L22 10L34 8L28 22L18 28ZM11 41L18 33L22 51L12 61Z",
      red: "M21 15L41 9L57 20L45 25L18 24ZM24 31L39 30L38 43L25 43Z",
      voids: "M21 32L30 34L28 40L21 38ZM41 31L33 34L35 40L41 37.5ZM26 45H36L32 52Z",
      eye: "M22.5 33.5L29 35L27.5 38.5L22.5 37ZM39.5 33L34 35L35.5 38.5L39.5 36.5Z",
      spark: "M25 35H27.5V37H25ZM36 35H38.5V37H36Z",
      wonEye: "M22.5 36Q26 38.5 29 36.5ZM39.5 36Q36.5 38.5 34 36.5Z",
      grow: [
        { lo: "M3 28L7 43L11 28ZM56 23L59 40L52 26Z", hi: "M3 28L7 43L11 28Z", red: "M56 23L59 40L52 26Z" },
        { lo: "M43 40L56 59L40 59L36 51ZM22 10L34 1L45 8Z", hi: "M22 10L34 1L36 8Z", red: "M43 40L56 59L40 59L38 49Z" },
        { lo: "M1 21L21 3L46 2L63 17L57 24L41 11L21 13L5 28ZM4 47L16 63H48L60 47L48 54H16Z", hi: "M1 21L21 3L36 2L21 13L5 28ZM4 47L16 63H32V54H16Z", red: "M36 2L46 2L63 17L57 24L41 11Z" },
      ],
    },

    // 07. RAM — Massive curled spiral mountain-ram horns with circular air-holes around a sculpted granite snout
    ram: {
      lo: "M16 7Q3 11 4 28Q5 43 18 44L22 37Q13 36 13 27Q13 18 22 18L24 46L32 59L40 46L42 18Q51 18 51 27Q51 36 42 37L46 44Q59 43 60 28Q61 11 48 7Q39 5 32 13Q25 5 16 7Z",
      mid: "M32 13Q39 5 48 7Q61 11 60 28Q59 43 46 44L42 37Q51 36 51 27Q51 18 42 18L40 46L32 59V39L39 30Z",
      hi: "M16 7Q3 11 4 28Q5 43 18 44L22 37Q13 36 13 27Q13 18 22 18L24 46L32 59V41L27 28L32 13Q25 5 16 7Z",
      red: "M27 16L32 13L37 16L35 28L32 34L29 28ZM6 21L13 20L12 26L5 27ZM58 21L51 20L52 26L59 27Z",
      voids: "M23 27L30 31.5L28 37L23 34ZM41 27L34 31.5L36 37L41 34ZM28 47L32 54L36 47Z",
      eye: "M24 29L29.5 32L28 35.5L24 33.5ZM40 29L34.5 32L36 35.5L40 33.5Z",
      spark: "M25.5 31.5H28V33H25.5ZM36 31.5H38.5V33H36Z",
      wonEye: "M24 32.5Q27 35 29.5 33ZM40 32.5Q37 35 34.5 33Z",
      grow: [
        { lo: "M25 13L32 2L39 13Z", hi: "M25 13L32 2V13Z", red: "M32 3L38 13H32Z" },
        { lo: "M14 43Q11 55 24 57L23 50Q18 48 19 42ZM50 43Q53 55 40 57L41 50Q46 48 45 42Z", hi: "M14 43Q11 55 24 57L23 50Q18 48 19 42Z", red: "M50 43Q53 55 40 57L41 50Q46 48 45 42Z" },
        { lo: "M14 2Q1 7 1 28Q2 48 18 50L15 44Q6 41 6 28Q6 13 18 9ZM50 2Q63 7 63 28Q62 48 46 50L49 44Q58 41 58 28Q58 13 46 9Z", hi: "M14 2Q1 7 1 28Q2 48 18 50L15 44Q6 41 6 28Q6 13 18 9Z", red: "M50 2Q63 7 63 28Q62 48 46 50L49 44Q58 41 58 28Q58 13 46 9Z" },
      ],
    },

    // 08. CRANE — Plunging needle spear-beak down-left + aristocratic swept storm-plume streaming right
    crane: {
      lo: "M24 10Q38 7 47 16L61 12L49 23L59 29L43 32L37 44L28 42L4 58L19 31L18 19Z",
      mid: "M30 10Q40 9 47 16L61 12L49 23L59 29L43 32L37 44L28 42L31 29Z",
      hi: "M24 10Q32 8 38 11L32 22L19 31L4 58L24 39L29 31L18 19Z",
      red: "M24 10Q38 7 47 16L40 20L24 16ZM44 17L61 12L49 23L59 29L43 29Z",
      voids: "M22 20L36 22L32 30L21 28Z",
      eye: "M24 22L34 23.5L31 28.5L23 26.5Z",
      spark: "M27.5 24H30.5V26.5H27.5Z",
      wonEye: "M23.5 25.5Q28.5 28.5 33.5 26Z",
      grow: [
        { lo: "M37 11L57 3L48 16Z", hi: "M37 11L57 3L46 12Z", red: "M44 11L57 3L48 16Z" },
        { lo: "M37 33L58 44L41 53L31 44Z", hi: "M37 33L49 42L35 47Z", red: "M43 36L58 44L41 53L34 45Z" },
        { lo: "M22 10Q34 1 63 2L52 15L63 24L49 34L62 49L38 58L32 45L44 37L47 21L41 12Z", hi: "M22 10Q34 1 54 2L42 10Z", red: "M48 11L63 2L52 15L63 24L49 34L62 49L44 43L47 24Z" },
      ],
    },

    // 09. CONDOR (REPLACES PEACOCK) — Hunched bald combed vulture/condor profile facing RIGHT with huge hooked carrion beak & ragged collar ruff
    condor: {
      lo: "M26 7Q38 4 45 14L50 11L53 19Q62 24 60 39L52 34L44 36L40 44L52 51L41 59L30 53L21 60L12 50L4 52L11 36L20 33Q18 16 26 7Z",
      mid: "M34 8Q42 9 45 14L50 11L53 19Q62 24 60 39L52 34L44 36L40 44L52 51L41 59L31 46L39 30Z",
      hi: "M26 7Q18 16 20 33L11 36L4 52L12 50L21 60L30 53L29 37L27 21L35 12ZM46 21Q57 24 58 36L51 31L46 28Z",
      red: "M27 8Q39 5 45 14L50 11L53 19L43 24L24 22Q22 13 27 8ZM20 33L40 35L35 45L17 44Z",
      voids: "M29 19L44 21L41 29L29 27ZM16 42L24 52L19 56ZM31 44L39 54L34 56Z",
      eye: "M31 21L42 22.5L40 27.5L31 26Z",
      spark: "M35.5 23H38.5V25.5H35.5Z",
      wonEye: "M31 24.5Q36.5 27.5 42 25Z",
      grow: [
        { lo: "M31 7L36 1L40 7L45 2L48 11Z", red: "M31 7L36 1L40 7L45 2L48 11Z" },
        { lo: "M4 37L1 56L17 59L14 48ZM43 44L61 52L47 62L39 56Z", hi: "M4 37L1 56L17 59L14 48Z", red: "M43 44L61 52L47 62L39 56Z" },
        { lo: "M15 24L2 14L9 36ZM18 14L10 3L25 10ZM49 16L63 23L61 45L53 35Z", hi: "M15 24L2 14L9 36ZM18 14L10 3L25 10Z", red: "M49 16L63 23L61 45L55 34Z" },
      ],
    },

    // 10. SALAM — Blazing axolotl/salamander forge-beast with 6 jagged flame-gill plumes flaring from both cheeks
    salam: {
      lo: "M22 14Q32 10 42 14L47 21L59 11L52 25L62 29L51 35L59 45L45 43L38 55H26L19 43L5 45L13 35L2 29L12 25L5 11L17 21Z",
      mid: "M32 12Q38 12 42 14L47 21L51 35L45 43L38 55H32V38L44 31Z",
      hi: "M22 14Q28 11 33 12L31 28L26 55L19 43L13 35L17 21ZM5 11L17 21L12 25ZM2 29L13 28L13 35Z",
      red: "M47 21L59 11L52 25L62 29L51 35L59 45L45 43L46 27ZM17 21L5 11L12 25L2 29L13 35L5 45L19 43L18 27ZM25 14Q32 11 39 14L38 22H26Z",
      voids: "M19.5 26Q25 22 30.5 28Q25 33.5 19.5 26ZM44.5 26Q39 22 33.5 28Q39 33.5 44.5 26ZM22 41Q32 48 42 41L39 49H25Z",
      eye: "M21 26.5Q25 23.5 29.5 28Q25 32 21 26.5ZM43 26.5Q39 23.5 34.5 28Q39 32 43 26.5Z",
      spark: "M24 27H26.5V29H24ZM37.5 27H40V29H37.5Z",
      wonEye: "M21 28Q25 31.5 29.5 28.5ZM43 28Q39 31.5 34.5 28.5Z",
      grow: [
        { lo: "M26 14L29 4L32 11L35 4L38 14Z", hi: "M26 14L29 4L32 11V14Z", red: "M32 11L35 4L38 14H32Z" },
        { lo: "M14 45L8 58L25 56ZM50 45L56 58L39 56Z", hi: "M14 45L8 58L25 56Z", red: "M50 45L56 58L39 56Z" },
        { lo: "M1 19L12 4L22 14L32 1L42 14L52 4L63 19L54 32L63 49L46 53L32 62L18 53L1 49L10 32Z", hi: "M1 19L12 4L16 17L6 32L1 49L18 53L14 42Z", red: "M52 4L63 19L54 32L63 49L46 53L32 62L24 55H40Z" },
      ],
    },

    // 11. WISP — Dynamic S-curved spectral flame curling sharply left at top, whipping tail bottom-right
    wisp: {
      lo: "M17 5Q36 2 45 17Q53 31 44 45Q52 50 56 59Q38 59 29 51Q13 44 13 28Q13 18 24 14Q19 10 17 5Z",
      mid: "M33 10Q43 13 45 17Q53 31 44 45Q52 50 56 59Q38 59 29 51L36 42L42 27Z",
      hi: "M17 5Q30 3 38 11L29 19Q18 21 18 33Q18 45 31 51Q13 44 13 28Q13 18 24 14Q19 10 17 5Z",
      red: "M17 5Q36 2 45 17L35 19Q28 11 19 10ZM44 45Q52 50 56 59Q43 58 34 51L41 44Z",
      voids: "M18 25L29.5 29.5L26 36.5L18 33.5ZM34 29.5L44 25L42.5 34.5L34.5 35.5ZM26 40L32 48L37 40Z",
      eye: "M19.5 27L28 30.5L25.5 34.5L19.5 32ZM35.5 30.5L42.5 27L41.5 33L35.5 34Z",
      spark: "M22.5 30H25V32H22.5ZM38 30H40.5V32H38Z",
      wonEye: "M19.5 31Q24 34.5 28 32ZM35.5 32Q39.5 34.5 42.5 31Z",
      grow: [
        { lo: "M42 13Q51 4 58 7Q54 16 45 20Z", red: "M42 13Q51 4 58 7Q54 16 45 20Z" },
        { lo: "M14 39Q3 44 5 57Q16 56 24 49Z", hi: "M14 39Q3 44 5 57Q16 56 24 49Z" },
        { lo: "M8 15Q17 0 40 2Q58 7 60 28Q58 43 49 46Q59 52 62 62Q35 63 22 54Q4 46 6 24Z", hi: "M8 15Q17 0 40 2L31 8Q15 10 11 26Q10 42 22 54Q4 46 6 24Z", red: "M40 2Q58 7 60 28L51 31Q52 13 38 7Z" },
      ],
    },

    // 12. REVEN — Back-to-back twin spectral Janus profiles facing LEFT and RIGHT, split by a burning central spine
    reven: {
      lo: "M32 4L38 14L50 18L59 29L51 34L57 41L46 47L42 58L32 50L22 58L18 47L7 41L13 34L5 29L14 18L26 14Z",
      mid: "M32 4L38 14L50 18L59 29L51 34L57 41L46 47L42 58L32 50V14Z",
      hi: "M32 4L26 14L14 18L5 29L13 34L7 41L18 47L22 58L32 50V14ZM36 16L48 20L54 27L39 24Z",
      red: "M32 4L36 16L34 48L32 54L30 48L28 16Z",
      voids: "M13 24.5L25 27.5L22.5 34.5L13.5 31.5ZM51 24.5L39 27.5L41.5 34.5L50.5 31.5ZM14 39L24 41L21 46ZM50 39L40 41L43 46Z",
      eye: "M15 26.5L23.5 28.5L22 33L15 30.5ZM49 26.5L40.5 28.5L42 33L49 30.5Z",
      spark: "M18 28.5H20.5V30.5H18ZM43.5 28.5H46V30.5H43.5Z",
      wonEye: "M15 29.5Q19.5 32.5 23.5 30ZM49 29.5Q44.5 32.5 40.5 30Z",
      grow: [
        { lo: "M27 12L32 0L37 12Z", red: "M27 12L32 0L37 12Z" },
        { lo: "M14 48L6 58L21 62L25 53ZM50 48L58 58L43 62L39 53Z", hi: "M14 48L6 58L21 62L23 53Z", red: "M50 48L58 58L43 62L41 53Z" },
        { lo: "M11 19L3 8L19 11L32 1L45 11L61 8L53 19L43 15L32 7L21 15ZM28 52L32 63L36 52Z", hi: "M11 19L3 8L19 11L32 1V7L21 15Z", red: "M32 1L45 11L61 8L53 19L43 15L32 7ZM28 52L32 63L36 52Z" },
      ],
    },
  },
}
