/**
 * Pack 8 (Batch 2, Refined — 12 New Beings: 6 Human + 6 Monster).
 * Worlds: Birds & Storm, Dead & Spirits, Knights & Wardens, Hunters & Wood, Theatre & Carnival, Fire & Forge.
 * Refined after Batch 2 Jury: redrew Fletch (bold winged-brim archer cap + wide hawk feather), Shroud (draped vigil saint with tilted wax tapers), and replaced Harleq with Mummer (Sun-Moon Eclipse Theatre Mask); sharpened Kettle's brim.
 */

import type { BeingPack } from "../types.ts"

export const PACK_P8: BeingPack = {
  specs: [
    // 6 HUMAN
    { id: "valkyr", name: "Valkyr", archetype: "Swan-Wing Valkyrie", world: "birds-storm", group: "human", finish: "silver", mood: "proud", role: "healer", pack: "p8", line: "Twin sickle swan-wings rising from a silver helm; lifts fallen services back into battle." },
    { id: "shroud", name: "Shroud", archetype: "Vigil-Flame Mourner", world: "dead-spirits", group: "human", finish: "crimson", mood: "calm", role: "healer", pack: "p8", line: "Draped funeral veil under an iron vigil-arch and tilted wax tapers; keeps dark logs lit through the night." },
    { id: "kettle", name: "Kettle", archetype: "War-Hat Pikeman", world: "knights-wardens", group: "human", finish: "split", mood: "wise", role: "warden", pack: "p8", line: "Wide sloped steel war-hat and strapped chin-bevor; holds the perimeter steady under siege." },
    { id: "barbut", name: "Barbut", archetype: "T-Slit Barbute", world: "knights-wardens", group: "human", finish: "silver", mood: "grim", role: "smith", pack: "p8", line: "Deep T-carved Italian war-helm with glowing eyes within; hammers contracts into cold steel." },
    { id: "fletch", name: "Fletch", archetype: "Plumed-Cap Archer", world: "hunters-wood", group: "human", finish: "split", mood: "mad", role: "scout", pack: "p8", line: "Tilted hunter's bycocket brim and sweeping hawk-feather over one squinting aiming eye; pins flaky paths on the first shot." },
    { id: "mummer", name: "Mummer", archetype: "Eclipse Sun-Moon Mask", world: "theatre-carnival", group: "human", finish: "crimson", mood: "sly", role: "seer", pack: "p8", line: "Flaring solar rays welded to a curving lunar crescent; reads comedy and catastrophe in the same diff." },
    // 6 MONSTER
    { id: "moose", name: "Moose", archetype: "Shovel-Rack Elk", world: "hunters-wood", group: "monster", finish: "silver", mood: "wise", role: "mason", pack: "p8", line: "Broad scalloped shovel-antlers over a long quiet snout; breaks trails through frozen monoliths." },
    { id: "wyrm", name: "Wyrm", archetype: "Roaring Forge-Dragon", world: "fire-forge", group: "monster", finish: "crimson", mood: "proud", role: "mason", pack: "p8", line: "Swept horned dragon roaring left with furnace jaws wide; breathes molten steel into bare frameworks." },
    { id: "crest", name: "Crest", archetype: "Storm Cockatoo", world: "birds-storm", group: "monster", finish: "split", mood: "sly", role: "scout", pack: "p8", line: "Forward-curling feather crest over a hooked storm-beak; scouts rough winds ahead of the fleet." },
    { id: "ifrit", name: "Ifrit", archetype: "Twisted Flame-Djinn", world: "fire-forge", group: "monster", finish: "crimson", mood: "mad", role: "smith", pack: "p8", line: "Twin curling fire-horns twisting over a fierce ember-beard; reforges bottlenecks in pure heat." },
    { id: "shade", name: "Shade", archetype: "Shattered Mirror-Spirit", world: "dead-spirits", group: "monster", finish: "split", mood: "calm", role: "seer", pack: "p8", line: "Three floating obsidian mirror-shards framing watching eyes; reflects hidden flaws before merge." },
    { id: "ghoul", name: "Ghoul", archetype: "Crooked-Jaw Ghoul", world: "dead-spirits", group: "monster", finish: "silver", mood: "grim", role: "warden", pack: "p8", line: "Broken skull-jaw hanging crooked under sunken sockets; drags dead dependencies out by the roots." },
  ],
  sculpts: {
    // 01. VALKYR — Twin sickle swan-wings sweeping straight up from temples above a calm proud warrior-maiden helm
    valkyr: {
      lo: "M10 2Q19 14 23 23L32 17L41 23Q45 14 54 2Q60 20 47 37L43 51L32 59L21 51L17 37Q4 20 10 2Z",
      mid: "M32 17L41 23Q45 14 54 2Q60 20 47 37L43 51L32 59V41L41 33Z",
      hi: "M10 2Q19 14 23 23L32 17V39L21 51L17 37Q4 20 10 2ZM21 51L32 45V59Z",
      red: "M29 19L32 17L35 19L33.5 34L32 39L30.5 34ZM13 12Q18 20 21 29L15 32Q10 22 13 12ZM51 12Q46 20 43 29L49 32Q54 22 51 12Z",
      voids: "M20 31.5L30 34.5L28 40.5L20 38ZM44 31.5L34 34.5L36 40.5L44 38ZM27.5 47H36.5L32 52Z",
      eye: "M21.5 33L29 35.5L27.5 39L21.5 37ZM42.5 33L35 35.5L36.5 39L42.5 37Z",
      spark: "M24 35H26.5V36.8H24ZM37.5 35H40V36.8H37.5Z",
      wonEye: "M21.5 36Q25.5 39 29 36.5ZM42.5 36Q38.5 39 35 36.5Z",
      grow: [
        { lo: "M28 19L32 5L36 19Z", hi: "M28 19L32 5V19Z", red: "M32 6L35.5 19H32Z" },
        { lo: "M3 15Q4 35 16 44L17 36Q10 27 8 11ZM61 15Q60 35 48 44L47 36Q54 27 56 11Z", hi: "M3 15Q4 35 16 44L17 36Q10 27 8 11Z", red: "M61 15Q60 35 48 44L47 36Q54 27 56 11Z" },
        { lo: "M14 45L6 58L25 62L24 52ZM50 45L58 58L39 62L40 52ZM2 3Q8 28 18 35L14 14ZM62 3Q56 28 46 35L50 14Z", hi: "M14 45L6 58L25 62L22 52ZM2 3Q8 28 18 35L14 14Z", red: "M50 45L58 58L39 62L42 52ZM62 3Q56 28 46 35L50 14Z" },
      ],
    },

    // 02. SHROUD (REDRAWN) — Draped mourning veil beneath a tall wrought-iron vigil-arch with tilted burning candle & flowing split shroud
    shroud: {
      lo: "M32 2Q37 9 34 15Q48 18 52 34L58 57L43 52L32 60L21 52L6 57L12 34Q14 23 22 18L14 9L23 11L29 15Q27 9 32 2Z",
      mid: "M32 15Q48 18 52 34L58 57L43 52L32 60V42L43 34Z",
      hi: "M32 15Q17 18 12 34L6 57L21 52L21 35L28 21ZM14 9L23 11L26 18L19 18Z",
      red: "M32 2Q37 9 34 15L32 17L30 15Q27 9 32 2ZM14 9L21 10L20 15L15 14ZM21 24Q32 19 43 24L45 48L32 54L19 48Z",
      voids: "M21 26Q32 21 43 26L41 44L32 49L23 44ZM12 43L18 51L11 54ZM52 43L46 51L53 54Z",
      eye: "M23 32.5Q27 29.5 30.5 33.5Q27 37 23 32.5ZM41 32.5Q37 29.5 33.5 33.5Q37 37 41 32.5Z",
      spark: "M26 33H28V34.8H26ZM36 33H38V34.8H36ZM31.2 8H32.8V12H31.2Z",
      wonEye: "M23 34Q27 37 30.5 34.5ZM41 34Q37 37 33.5 34.5Z",
      grow: [
        { lo: "M42 18L50 9L41 11L36 16Z", hi: "M42 18L50 9L41 11L36 16Z", red: "M44 10L50 9L46 15Z" },
        { lo: "M12 22Q16 5 32 5Q48 5 52 22L47 22Q44 11 32 11Q20 11 17 22Z", hi: "M12 22Q16 5 32 5V11Q20 11 17 22Z", red: "M32 5Q48 5 52 22L47 22Q44 11 32 11Z" },
        { lo: "M2 46L10 27L9 61L24 62L32 57L40 62L55 61L54 27L62 46L56 62H8Z", hi: "M2 46L10 27L9 61L24 62H8Z", red: "M62 46L54 27L55 61L40 62H56Z" },
      ],
    },

    // 03. KETTLE (SHARPENED) — Wide sloped steel war-hat with flaring brim & angular bevor
    kettle: {
      lo: "M32 4L47 18L62 29L55 37L43 33L40 49L32 58L24 49L21 33L9 37L2 29L17 18Z",
      mid: "M32 4L47 18L62 29L55 37L43 33L40 49L32 58V41L41 34Z",
      hi: "M32 4L17 18L2 29L9 37L21 33L28 24L32 14ZM22 40L32 43V58L24 49Z",
      red: "M15 22Q32 17 49 22L56 29Q32 24 8 29ZM23 44H41L37 51H27Z",
      voids: "M21 31.5L30.5 33.5L29 39.5H21ZM43 31.5L33.5 33.5L35 39.5H43ZM26 46H38L35 51H29Z",
      eye: "M22.5 33.5L29.5 35L28.5 38H22.5ZM41.5 33.5L34.5 35L35.5 38H41.5Z",
      spark: "M25 35H27.5V36.8H25ZM36.5 35H39V36.8H36.5Z",
      wonEye: "M22.5 36Q26 38.5 29.5 36.5ZM41.5 36Q38 38.5 34.5 36.5Z",
      grow: [
        { lo: "M29 9L32 0L35 9Z", hi: "M29 9L32 0V9Z", red: "M32 0L35 9H32Z" },
        { lo: "M11 36L5 50L21 57L22 47ZM53 36L59 50L43 57L42 47Z", hi: "M11 36L5 50L21 57L20 46Z", red: "M53 36L59 50L43 57L44 46Z" },
        { lo: "M1 24L18 11L32 2L46 11L63 24L59 38L49 34L44 20L32 9L20 20L15 34L5 38Z", hi: "M1 24L18 11L32 2V9L20 20L15 34L5 38Z", red: "M32 2L46 11L63 24L59 38L49 34L44 20L32 9Z" },
      ],
    },

    // 04. BARBUT — Tall swept Italian Barbute war-helm with stark T-cut face opening & blazing eyes inside
    barbut: {
      lo: "M32 4Q47 7 50 24L57 44L47 58L35 55V35H29V55L17 58L7 44L14 24Q17 7 32 4Z",
      mid: "M32 4Q47 7 50 24L57 44L47 58L35 55V35L46 31V20Z",
      hi: "M32 4Q17 7 14 24L7 44L17 58L29 55V35L21 31L23 16L32 9Z",
      red: "M29 6H35V22H29ZM12 43L19 41L23 55L17 58ZM52 43L45 41L41 55L47 58Z",
      voids: "M16 24H48V34H36V55H28V34H16Z",
      eye: "M18 26.5L29 28.5L27.5 32.5H18ZM46 26.5L35 28.5L36.5 32.5H46Z",
      spark: "M21.5 28.5H25V30.5H21.5ZM39 28.5H42.5V30.5H39Z",
      wonEye: "M18 29.5Q23.5 32.5 29 30ZM46 29.5Q40.5 32.5 35 30Z",
      grow: [
        { lo: "M28 8L32 0L36 8Z", hi: "M28 8L32 0V8Z", red: "M32 0L36 8H32Z" },
        { lo: "M12 20L3 11L9 32L13 28ZM52 20L61 11L55 32L51 28Z", hi: "M12 20L3 11L9 32L13 28Z", red: "M52 20L61 11L55 32L51 28Z" },
        { lo: "M3 41L1 56L22 62L25 56ZM61 41L63 56L42 62L39 56ZM16 7Q32 -1 48 7L42 12Q32 6 22 12Z", hi: "M3 41L1 56L22 62L22 55Z", red: "M61 41L63 56L42 62L42 55ZM16 7Q32 -1 48 7L42 12Q32 6 22 12Z" },
      ],
    },

    // 05. FLETCH (REDRAWN) — Sharp winged Robin/archer bycocket cap jutting forward-left with a BOLD wide notched hawk-feather sweeping high-right & squinting aiming eye!
    fletch: {
      lo: "M3 29L21 15L35 12L58 3L51 14L60 17L47 26L46 43L33 59L18 47L17 31Z",
      mid: "M32 14L47 26L46 43L33 59V42L41 34Z",
      hi: "M3 29L21 15L35 12L31 24L17 31ZM18 35L31 39L33 59L18 47Z",
      red: "M35 12L58 3L51 14L60 17L45 25L34 21ZM18 42L45 39L43 47L21 50Z",
      voids: "M20 31L30 33L29 38L20 36.5ZM34 32L44 29L43 38L34 38ZM23 45L41 42L38 48L24 49Z",
      eye: "M21.5 33L29 34.5L28 36.5L21.5 35.5ZM35.5 32.5L42.5 31L42 36.5L35.5 36.5Z",
      spark: "M24 34H27V35.5H24ZM38 33H40.5V35H38Z",
      wonEye: "M21.5 34.5H29V36H21.5ZM35.5 34.5Q39 37 42.5 34.5Z",
      grow: [
        { lo: "M42 10L62 10L51 22L45 18Z", red: "M42 10L62 10L51 22L45 18Z" },
        { lo: "M15 44L6 57L26 62L25 53ZM47 41L58 55L40 61L39 52Z", hi: "M15 44L6 57L26 62L24 52Z", red: "M47 41L58 55L40 61L41 51Z" },
        { lo: "M1 24L22 7L45 1L63 1L58 19L63 26L46 31L47 20L34 14L19 19L4 31Z", hi: "M1 24L22 7L38 3L21 15L4 31Z", red: "M45 1L63 1L58 19L63 26L46 31L48 18Z" },
      ],
    },

    // 06. MUMMER (REPLACES HARLEQ) — Asymmetric Eclipse Sun-Moon Theatre Mask: 4 flaring solar rays left welded to a sleek curving lunar crescent right!
    mummer: {
      lo: "M29 4L33 14Q54 11 58 29Q56 54 33 56Q46 47 45 33Q45 21 34 19L33 55L21 48L10 55L15 42L2 38L14 29L3 18L18 20L14 6L26 15Z",
      mid: "M33 14Q54 11 58 29Q56 54 33 56Q46 47 45 33Q45 21 34 19Z",
      hi: "M33 14Q48 14 54 27Q52 46 38 53Q48 45 47 32Q47 20 34 18ZM19 23L33 18V55L21 48L17 35Z",
      red: "M29 4L33 18L19 23L17 37L21 48L10 55L15 42L2 38L14 29L3 18L18 20L14 6L26 15Z",
      voids: "M19 28Q25 24 31 29.5Q25 35 19 28ZM34 29L44 27L43 34.5L34 35ZM22 41Q29 47 36 41L33 48Q27 50 22 41Z",
      eye: "M20.5 28.5Q25 26 29.5 29.5Q25 33 20.5 28.5ZM35.5 30L42.5 28.5L42 33L35.5 33.5Z",
      spark: "M24 29H26.5V30.8H24ZM38 30H40.5V32H38Z",
      wonEye: "M20.5 30Q25 27 29.5 30ZM35.5 31.5Q39 34 42.5 31.5Z",
      grow: [
        { lo: "M51 11L62 4L56 19Z", hi: "M51 11L62 4L56 19Z" },
        { lo: "M48 47L61 55L44 61L39 54ZM14 50L9 62L27 57Z", hi: "M48 47L61 55L44 61L41 53Z", red: "M14 50L9 62L27 57Z" },
        { lo: "M1 27L12 22L2 8L19 12L24 0L34 11Q59 5 63 30Q61 58 34 62L42 55Q56 49 57 30Q55 13 33 15L22 14L9 20Z", red: "M1 27L12 22L2 8L19 12L24 0L34 11L22 16L10 24Z", hi: "M34 11Q59 5 63 30Q61 58 34 62L42 55Q56 49 57 30Q55 13 33 15Z" },
      ],
    },

    // 07. MOOSE — Massive wide horizontal scalloped shovel-paddle antlers over a long quiet drooping elk snout
    moose: {
      lo: "M2 16L9 5L17 12L23 7L27 21H37L41 7L47 12L55 5L62 16L54 27L42 29L39 48L32 61L25 48L22 29L10 27Z",
      mid: "M32 21H37L41 7L47 12L55 5L62 16L54 27L42 29L39 48L32 61V41L39 33Z",
      hi: "M2 16L9 5L17 12L23 7L27 21H33L31 38L32 61L25 48L22 29L10 27Z",
      red: "M27 21H37L35 34L32 40L29 34ZM9 16L17 14L20 22L10 23ZM55 16L47 14L44 22L54 23Z",
      voids: "M23 31.5L30.5 34.5L28.5 40L23 38ZM41 31.5L33.5 34.5L35.5 40L41 38ZM28 49L32 56L36 49Z",
      eye: "M24 33L29.5 35.5L28 38.5L24 37ZM40 33L34.5 35.5L36 38.5L40 37Z",
      spark: "M26 35H28V36.8H26ZM36 35H38V36.8H36Z",
      wonEye: "M24 36Q27 38.5 29.5 36.5ZM40 36Q37 38.5 34.5 36.5Z",
      grow: [
        { lo: "M1 9L9 1L14 10ZM63 9L55 1L50 10Z", hi: "M1 9L9 1L14 10Z", red: "M63 9L55 1L50 10Z" },
        { lo: "M15 29L7 42L23 45ZM49 29L57 42L41 45Z", hi: "M15 29L7 42L23 45Z", red: "M49 29L57 42L41 45Z" },
        { lo: "M1 24L8 29L16 55L26 57ZM63 24L56 29L48 55L38 57ZM27 20L32 6L37 20Z", hi: "M1 24L8 29L16 55L24 54ZM27 20L32 6V20Z", red: "M63 24L56 29L48 55L40 54ZM32 6L37 20H32Z" },
      ],
    },

    // 08. WYRM — Fierce side-profile forge-dragon roaring LEFT with swept horns, razor snout & blazing throat
    wyrm: {
      lo: "M61 6L46 18L60 24L45 29L55 43L37 45L45 58L22 54L5 45L26 39L32 33L3 31L18 18L36 14Z",
      mid: "M36 14L61 6L46 18L60 24L45 29L55 43L37 45L45 58L32 45L41 30Z",
      hi: "M18 18L36 14L44 17L30 29L3 31ZM5 45L26 39L36 45L22 54Z",
      red: "M46 18L61 6L52 19L60 24L45 29L38 22ZM14 34L33 34L27 42L12 43ZM34 45L55 43L45 58L35 52Z",
      voids: "M21 20.5L36 19.5L33 27.5L20 27ZM10 33L16 39L21 34L26 40L32 34L27 43L10 43Z",
      eye: "M23 22L34 21L32 26L22 25.5Z",
      spark: "M27 22.8H30.5V24.8H27Z",
      wonEye: "M22.5 24.5Q28 27 33.5 24Z",
      grow: [
        { lo: "M35 14L50 1L45 14Z", red: "M35 14L50 1L45 14Z" },
        { lo: "M48 31L63 35L53 47L45 43ZM16 53L11 62L36 61L32 54Z", hi: "M16 53L11 62L36 61L32 54Z", red: "M48 31L63 35L53 47L45 43Z" },
        { lo: "M1 26L14 14L8 29ZM2 44L14 49L4 55ZM46 12L63 2L59 18L63 29L53 33Z", hi: "M1 26L14 14L8 29ZM2 44L14 49L4 55Z", red: "M46 12L63 2L59 18L63 29L53 33Z" },
      ],
    },

    // 09. CREST — Forward-curling storm cockatoo crest arching up-left over a fierce hooked raptor beak
    crest: {
      lo: "M12 4Q28 1 39 14L28 13Q38 9 48 18L37 19L51 28L44 43L34 57L22 50L19 36L4 37L14 23L22 18Q16 11 12 4Z",
      mid: "M33 17L51 28L44 43L34 57L29 41L39 30Z",
      hi: "M14 23L33 17L32 34L34 57L22 50L19 36L4 37Z",
      red: "M12 4Q28 1 39 14L28 13Q38 9 48 18L37 19L47 25L33 23L22 18Q16 11 12 4ZM4 37L18 30L19 37Z",
      voids: "M21 25L35 24L33 33L21 32Z",
      eye: "M23 26.5L33.5 26L32 31.5L23 30.5Z",
      spark: "M27 27.5H30V30H27Z",
      wonEye: "M23 29.5Q28 32.5 33 29.5Z",
      grow: [
        { lo: "M4 11Q18 0 34 6L24 10Q14 8 6 16Z", red: "M4 11Q18 0 34 6L24 10Q14 8 6 16Z" },
        { lo: "M43 34L61 36L47 50L38 48Z", hi: "M43 34L54 38L44 46Z", red: "M48 36L61 36L47 50L40 46Z" },
        { lo: "M36 9Q51 3 62 17L49 21L62 29L48 35L45 21ZM21 49L17 62L36 60L34 55Z", hi: "M21 49L17 62L36 60L34 55Z", red: "M36 9Q51 3 62 17L49 21L62 29L48 35L45 21Z" },
      ],
    },

    // 10. IFRIT — Towering twin curling S-curve fire-horns twisting inward above a fierce bearded ember-djinn
    ifrit: {
      lo: "M22 2Q7 9 13 24L19 22Q16 13 24 10Q21 17 26 22H38Q43 17 40 10Q48 13 45 22L51 24Q57 9 42 2Q35 8 32 16Q29 8 22 2ZM16 25H48L46 44L32 61L18 44Z",
      mid: "M32 25H48L46 44L32 61V44L41 36Z",
      hi: "M22 2Q7 9 13 24L19 22Q16 13 24 10Q21 17 26 22L32 16Q29 8 22 2ZM16 25H32V42L24 51L18 44Z",
      red: "M42 2Q57 9 51 24L45 22Q48 13 40 10Q43 17 38 22L32 16Q35 8 42 2ZM21 26H43L41 42L32 52L23 42Z",
      voids: "M19 30.5L30 34.5L28 40.5L19 37.5ZM45 30.5L34 34.5L36 40.5L45 37.5ZM24 45L32 51L40 45L32 56Z",
      eye: "M20.5 32.5L29 35.5L27.5 39L20.5 36.5ZM43.5 32.5L35 35.5L36.5 39L43.5 36.5Z",
      spark: "M23.5 34.5H26V36.5H23.5ZM38 34.5H40.5V36.5H38Z",
      wonEye: "M20.5 35.5Q25 38.5 29 36ZM43.5 35.5Q39 38.5 35 36Z",
      grow: [
        { lo: "M28 16L32 2L36 16Z", red: "M28 16L32 2L36 16Z" },
        { lo: "M15 31L5 25L9 44L17 44ZM49 31L59 25L55 44L47 44Z", hi: "M15 31L5 25L9 44L17 44Z", red: "M49 31L59 25L55 44L47 44Z" },
        { lo: "M10 10Q2 22 8 36L14 31Q9 22 14 15ZM54 10Q62 22 56 36L50 31Q55 22 50 15ZM18 48L14 62L32 58L50 62L46 48Z", hi: "M10 10Q2 22 8 36L14 31ZM18 48L14 62L32 58V54Z", red: "M54 10Q62 22 56 36L50 31ZM46 48L50 62L32 58V54Z" },
      ],
    },

    // 11. SHADE — Three separated floating jagged obsidian mirror-shards forming a fractured phantom face
    shade: {
      lo: "M29 5L11 16L7 39L24 55L28 34ZM35 7L54 14L57 36L40 31ZM34 36L55 41L39 59L28 57Z",
      mid: "M35 7L54 14L57 36L40 31ZM34 36L55 41L39 59L28 57Z",
      hi: "M29 5L11 16L7 39L24 55L23 39L20 21L29 12ZM35 7L46 11L41 25L36 22Z",
      red: "M25 8L29 5L28 34L22 51L24 55L20 35ZM34 36L55 41L49 48L32 42Z",
      voids: "M12 26L25 28.5L23 36.5L12 34ZM39 19L52 21.5L50 29.5L39 27Z",
      eye: "M14 28L23.5 29.5L22 34.5L14 32.5ZM41 21L50.5 22.5L49 27.5L41 25.5Z",
      spark: "M17.5 30H20.5V32H17.5ZM44.5 23H47.5V25H44.5Z",
      wonEye: "M14 31Q19 34 23.5 31.5ZM41 24Q46 27 50.5 24.5Z",
      grow: [
        { lo: "M28 1L36 2L33 10L29 9Z", red: "M28 1L36 2L33 10L29 9Z" },
        { lo: "M2 23L9 14L6 35L2 31ZM56 20L62 12L61 34L57 30Z", hi: "M2 23L9 14L6 35L2 31Z", red: "M56 20L62 12L61 34L57 30Z" },
        { lo: "M11 49L5 61L24 61ZM47 50L59 61L41 62ZM16 5L26 2L22 10ZM41 3L54 6L49 12Z", hi: "M11 49L5 61L24 61ZM16 5L26 2L22 10Z", red: "M47 50L59 61L41 62ZM41 3L54 6L49 12Z" },
      ],
    },

    // 12. GHOUL — Wildly asymmetric broken skeleton-jaw hanging crooked down-left + cracked skull cranium tilted right
    ghoul: {
      lo: "M24 7L45 9L54 24L49 41L38 43L27 60L12 53L18 41L10 31L13 15Z",
      mid: "M35 8L45 9L54 24L49 41L38 43L27 60L29 44L41 31Z",
      hi: "M24 7L13 15L10 31L18 41L12 53L21 56L24 38L23 21L35 12Z",
      red: "M39 9L45 9L42 20L36 18ZM17 42L37 39L32 49L16 49Z",
      voids: "M15 21.5L29 24L27 33L15.5 31ZM35 19.5L49 22L47 32L35 30ZM17 42L36 40L27 55L17 49Z",
      eye: "M17 24L27.5 26L26 31L17 29.5ZM37 22L47.5 24L46 29.5L37 28Z",
      spark: "M20.5 26.5H23.5V28.5H20.5ZM41 24.5H44V26.5H41Z",
      wonEye: "M17 27.5Q22 30.5 27.5 28ZM37 26Q42 29 47.5 26.5Z",
      grow: [
        { lo: "M41 9L50 1L49 14ZM25 8L19 2L29 7Z", hi: "M25 8L19 2L29 7Z", red: "M41 9L50 1L49 14Z" },
        { lo: "M47 38L58 47L41 59L37 47ZM12 37L3 46L14 55Z", hi: "M12 37L3 46L14 55Z", red: "M47 38L58 47L41 59L39 47Z" },
        { lo: "M5 24L13 11L10 35ZM52 17L62 29L51 41ZM12 53L18 63L36 62L30 56Z", hi: "M5 24L13 11L10 35ZM12 53L18 63L28 60Z", red: "M52 17L62 29L51 41ZM28 60L36 62L32 54Z" },
      ],
    },
  },
}
