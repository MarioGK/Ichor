/**
 * Pack 10 (Batch 4, Refined — 12 New Beings: 6 Human + 6 Monster → 48 New Beings, 120 Total).
 * Worlds: Kings & Queens, Fire & Forge, Theatre & Carnival, Knights & Wardens, Dead & Spirits, Hunters & Wood, Birds & Storm.
 * Refined after Batch 4 Jury: redrew Glaive (wide transverse centurion axe-plume over Corinthian cheek-guards), Jackal (iconic Egyptian Anubis side-profile with twin obelisk ears & long straight muzzle), and Vulcan (wide flaring twin-braid smith's beard & furrowed furnace brow).
 */

import type { BeingPack } from "../types.ts"

export const PACK_P10: BeingPack = {
  specs: [
    // 6 HUMAN
    { id: "raja", name: "Raja", archetype: "Plumed-Turban Sovereign", world: "kings-queens", group: "human", finish: "split", mood: "proud", role: "healer", pack: "p10", line: "Wrapped imperial turban crowned with a sweeping crimson aigrette; restores order without raising his voice." },
    { id: "tyrant", name: "Tyrant", archetype: "Sword-Crown King", world: "kings-queens", group: "human", finish: "silver", mood: "grim", role: "mason", pack: "p10", line: "Three upturned forged sword-hilts welded into a brutal crown; enforces strict architecture by decree." },
    { id: "vulcan", name: "Vulcan", archetype: "Twin-Braid Forgemaster", world: "fire-forge", group: "human", finish: "crimson", mood: "mad", role: "smith", pack: "p10", line: "Wide sweeping twin-braided iron beard beneath a furrowed furnace-brow; hammers stubborn builds into shape." },
    { id: "toreo", name: "Toreo", archetype: "Montera Duelist", world: "theatre-carnival", group: "human", finish: "crimson", mood: "sly", role: "warden", pack: "p10", line: "Wide double-bulb montera hat over a cool sharp-chinned matador; lures wild regressions into the cape." },
    { id: "bascin", name: "Bascin", archetype: "Beaked Bascinet", world: "knights-wardens", group: "human", finish: "silver", mood: "grim", role: "mason", pack: "p10", line: "Pointed conical bascinet and jutting steel snout over flared mail; holds the breach without yielding an inch." },
    { id: "glaive", name: "Glaive", archetype: "Transverse-Crest Centurion", world: "knights-wardens", group: "human", finish: "split", mood: "calm", role: "scout", pack: "p10", line: "Wide sweeping transverse axe-plume crowning a Corinthian visor; slices cleanly through tangled merge graphs." },
    // 6 MONSTER
    { id: "jackal", name: "Jackal", archetype: "Anubis Side-Profile", world: "dead-spirits", group: "monster", finish: "split", mood: "wise", role: "seer", pack: "p10", line: "Twin vertical obelisk ears and long straight embalmer muzzle; weighs every pull request against the contract." },
    { id: "taurus", name: "Taurus", archetype: "Lyre-Horned Forge-Bull", world: "fire-forge", group: "monster", finish: "crimson", mood: "proud", role: "smith", pack: "p10", line: "Sweeping lyre-shaped bull horns framing an armored furnace brow; rams straight through legacy bottlenecks." },
    { id: "ibex", name: "Ibex", archetype: "Scimitar-Horn Ibex", world: "hunters-wood", group: "monster", finish: "silver", mood: "calm", role: "healer", pack: "p10", line: "Parallel scimitar horns curving high back in profile; climbs sheer broken builds without slipping." },
    { id: "ibis", name: "Ibis", archetype: "Sickle-Beak Storm-Ibis", world: "birds-storm", group: "monster", finish: "split", mood: "sly", role: "scout", pack: "p10", line: "Curved downward sickle-beak and swept nape-crest; plucks hidden edge cases straight from deep water." },
    { id: "bubo", name: "Bubo", archetype: "Sword-Brow Eagle-Owl", world: "birds-storm", group: "monster", finish: "silver", mood: "wise", role: "seer", pack: "p10", line: "Razor-wide angled sword-brows over huge luminous owl eyes; sees silent race conditions in pitch dark." },
    { id: "mantic", name: "Mantic", archetype: "Stinger-Crown Manticore", world: "fire-forge", group: "monster", finish: "crimson", mood: "mad", role: "warden", pack: "p10", line: "Jagged ember-lion mane crowned by a looming scorpion stinger; guards the citadel with teeth and venom." },
  ],
  sculpts: {
    // 01. RAJA — Wrapped imperial turban tilted right + tall arched crimson aigrette plume sweeping high-left
    raja: {
      lo: "M8 4Q24 1 30 14Q48 7 57 22Q56 35 45 36L43 50L32 59L21 50L19 35Q9 32 12 20Q16 14 21 14Q17 8 8 4Z",
      mid: "M32 13Q48 7 57 22Q56 35 45 36L43 50L32 59V42L42 35Z",
      hi: "M12 20Q18 11 33 13L30 29L19 35Q9 32 12 20ZM20 38L32 41V59L21 50Z",
      red: "M8 4Q24 1 30 14L27 25L20 17Q17 9 8 4ZM23 19Q37 15 53 24L47 32Q34 26 20 30Z",
      voids: "M21 34L30.5 36.5L28 42.5L21 40.5ZM43 34L33.5 36.5L36 42.5L43 40.5ZM26 48H38L32 53Z",
      eye: "M22.5 35.5L29.5 37.5L28 41L22.5 39ZM41.5 35.5L34.5 37.5L36 41L41.5 39Z",
      spark: "M25 37.5H27.5V39.2H25ZM36.5 37.5H39V39.2H36.5Z",
      wonEye: "M22.5 38.5Q26 41 29.5 39ZM41.5 38.5Q38 41 34.5 39Z",
      grow: [
        { lo: "M4 11Q16 3 27 11L19 14Q12 10 6 16Z", red: "M4 11Q16 3 27 11L19 14Q12 10 6 16Z" },
        { lo: "M17 44L7 56L25 61L24 51ZM47 44L57 56L39 61L40 51Z", hi: "M17 44L7 56L25 61L23 51Z", red: "M47 44L57 56L39 61L41 51Z" },
        { lo: "M35 8Q54 2 62 21Q62 39 48 42L52 29Q56 17 40 12ZM10 28Q2 22 6 12L13 18Q10 24 14 29Z", hi: "M10 28Q2 22 6 12L13 18Q10 24 14 29Z", red: "M35 8Q54 2 62 21Q62 39 48 42L52 29Q56 17 40 12Z" },
      ],
    },

    // 02. TYRANT — Heavy crown of 3 tall upturned forged sword-hilts (with cross-guards!) above a ruthless square-jawed king
    tyrant: {
      lo: "M15 4H20V9H24V12H20V20H29V8H25V5H30V1H34V5H39V8H35V20H44V12H40V9H44V4H49V9H53V12H49V46L40 58H24L15 46V12H11V9H15Z",
      mid: "M32 1H34V5H39V8H35V20H44V12H40V9H44V4H49V9H53V12H49V46L40 58H32V41L43 34Z",
      hi: "M15 4H20V9H24V12H20V20H29V8H25V5H30V1H32V23L15 26V12H11V9H15ZM15 37L32 41V58H24L15 46Z",
      red: "M16 19H48V24H16ZM29.5 1H34.5V20H29.5ZM23 44H41L38 51H26Z",
      voids: "M19 28L30.5 31.5L28 37.5L19 35ZM45 28L33.5 31.5L36 37.5L45 35ZM24 45H40L37 51H27Z",
      eye: "M20.5 30L29.5 32.5L28 35.5L20.5 34ZM43.5 30L34.5 32.5L36 35.5L43.5 34Z",
      spark: "M24 32H26.5V33.8H24ZM37.5 32H40V33.8H37.5Z",
      wonEye: "M20.5 33Q25 35.5 29.5 33.5ZM43.5 33Q39 35.5 34.5 33.5Z",
      grow: [
        { lo: "M5 10H10V23H5ZM54 10H59V23H54Z", hi: "M5 10H10V23H5Z", red: "M54 10H59V23H54Z" },
        { lo: "M14 40L5 54L23 61L24 52ZM50 40L59 54L41 61L40 52Z", hi: "M14 40L5 54L23 61L22 51Z", red: "M50 40L59 54L41 61L42 51Z" },
        { lo: "M3 4L14 14V46L4 36ZM61 4L50 14V46L60 36ZM26 57L32 63L38 57Z", hi: "M3 4L14 14V46L4 36Z", red: "M61 4L50 14V46L60 36ZM26 57L32 63L38 57Z" },
      ],
    },

    // 03. VULCAN (REDRAWN) — Wide sweeping twin-braided forge-beard flaring far left & right like embers under a furrowed iron brow!
    vulcan: {
      lo: "M17 11L32 7L47 11L50 27L61 46L47 61L39 45L32 50L25 45L17 61L3 46L14 27Z",
      mid: "M32 7L47 11L50 27L61 46L47 61L39 45L32 50V36L43 29Z",
      hi: "M17 11L32 7V22L14 27ZM3 46L18 35L25 45L17 61Z",
      red: "M17 13L32 9L47 13L48 34H16ZM8 44L22 41L17 61L3 46ZM56 44L42 41L47 61L61 46Z",
      voids: "M17 22.5L30.5 26L28 32.5L17.5 30ZM47 22.5L33.5 26L36 32.5L46.5 30ZM24 37H40L32 45Z",
      eye: "M19 24.5L29.5 27L28 30.5L19 28.5ZM45 24.5L34.5 27L36 30.5L45 28.5Z",
      spark: "M22.5 26.5H25.5V28.5H22.5ZM38.5 26.5H41.5V28.5H38.5Z",
      wonEye: "M19 27.5Q24 30.5 29.5 28.5ZM45 27.5Q40 30.5 34.5 28.5Z",
      grow: [
        { lo: "M15 11L21 2L28 9ZM49 11L43 2L36 9Z", hi: "M15 11L21 2L28 9Z", red: "M49 11L43 2L36 9Z" },
        { lo: "M14 25L4 21L8 37ZM50 25L60 21L56 37ZM27 47L32 61L37 47Z", hi: "M14 25L4 21L8 37ZM27 47L32 61V47Z", red: "M50 25L60 21L56 37ZM32 47H37L32 61Z" },
        { lo: "M26 9L32 0L38 9ZM1 39L14 28L12 58L2 54ZM63 39L50 28L52 58L62 54Z", hi: "M26 9L32 0V9ZM1 39L14 28L12 58L2 54Z", red: "M32 0L38 9H32ZM63 39L50 28L52 58L62 54Z" },
      ],
    },

    // 04. TOREO — Iconic wide double-bulb Spanish montera hat (two big round horizontal side-bulbs!) over a sleek sharp matador face
    toreo: {
      lo: "M19 14H45L48 18Q63 17 63 29Q61 38 46 34L42 48L32 60L22 48L18 34Q3 38 1 29Q1 17 16 18Z",
      mid: "M32 14H45L48 18Q63 17 63 29Q61 38 46 34L42 48L32 60V42L41 35Z",
      hi: "M19 14H32V25L18 34Q3 38 1 29Q1 17 16 18ZM20 37L32 41V60L22 48Z",
      red: "M18 15H46L48 27H16ZM4 26Q10 20 17 24L16 32Q9 34 4 26ZM60 26Q54 20 47 24L48 32Q55 34 60 26Z",
      voids: "M20 31.5L30.5 34L28 40L20 38ZM44 31.5L33.5 34L36 40L44 38ZM27 47H37L32 52Z",
      eye: "M21.5 33.5L29.5 35L28 38.5L21.5 37ZM42.5 33.5L34.5 35L36 38.5L42.5 37Z",
      spark: "M24.5 35H27V36.8H24.5ZM37 35H39.5V36.8H37Z",
      wonEye: "M21.5 36.5Q25.5 39 29.5 37ZM42.5 36.5Q38.5 39 34.5 37Z",
      grow: [
        { lo: "M23 14L32 4L41 14Z", hi: "M23 14L32 4V14Z", red: "M32 4L41 14H32Z" },
        { lo: "M11 41L5 57L24 60L22 48ZM53 41L59 57L40 60L42 48Z", hi: "M11 41L5 57L24 60L21 48Z", red: "M53 41L59 57L40 60L43 48Z" },
        { lo: "M1 16Q12 6 24 12L17 19Q8 18 2 24ZM63 16Q52 6 40 12L47 19Q56 18 62 24ZM25 56L32 63L39 56Z", hi: "M1 16Q12 6 24 12L17 19Q8 18 2 24Z", red: "M63 16Q52 6 40 12L47 19Q56 18 62 24ZM25 56L32 63L39 56Z" },
      ],
    },

    // 05. BASCIN — Pointed conical medieval bascinet helm + protruding steel pig-face visor LEFT + notched chainmail aventail
    bascin: {
      lo: "M34 3L48 20L53 42L61 57L49 54L43 59L32 54L21 59L15 54L6 57L15 41L3 34L17 23L23 13Z",
      mid: "M34 3L48 20L53 42L61 57L49 54L43 59L32 54V37L44 29Z",
      hi: "M34 3L23 13L17 23L3 34L15 41L6 57L15 54L21 59L32 54V39L24 31L33 17Z",
      red: "M24 14L35 6L46 21L33 22ZM15 43H49L47 51H17Z",
      voids: "M12 25L38 28L34 36L10 32.5ZM18 45H25V53H18ZM29 45H36V53H29ZM40 45H47V53H40Z",
      eye: "M15 27L34 29.5L32 34L14 31.5Z",
      spark: "M20 29H28V31.5H20Z",
      wonEye: "M15 30Q24 33.5 33 31Z",
      grow: [
        { lo: "M33 6L47 2L41 13Z", red: "M33 6L47 2L41 13Z" },
        { lo: "M47 19L61 10L53 33L49 30Z", hi: "M47 19L61 10L53 26L48 24Z", red: "M53 16L61 10L53 33L49 27Z" },
        { lo: "M1 34L14 27L10 47L1 45ZM52 35L63 45L62 61L48 56Z", hi: "M1 34L14 27L10 47L1 45Z", red: "M52 35L63 45L62 61L48 56Z" },
      ],
    },

    // 06. GLAIVE (REDRAWN) — Wide sweeping transverse centurion axe-plume crowning a sleek Corinthian war-helm!
    glaive: {
      lo: "M4 18Q32 -1 60 18L51 24Q39 16 36 22L47 28L46 53L36 59V43H28V59L18 53L17 28L28 22Q25 16 13 24Z",
      mid: "M32 20L47 28L46 53L36 59V43L42 36Z",
      hi: "M4 18Q18 8 32 8V19Q23 16 13 24ZM17 28L32 20V38L28 43V59L18 53Z",
      red: "M4 18Q32 -1 60 18L51 24Q32 13 13 24ZM29.5 23H34.5V43H29.5Z",
      voids: "M19 31L30 34L28 40L19 37.5ZM45 31L34 34L36 40L45 37.5ZM28 43H36V58H28Z",
      eye: "M20.5 33L29 35L27.5 38.5L20.5 36.5ZM43.5 33L35 35L36.5 38.5L43.5 36.5Z",
      spark: "M23.5 35H26V36.8H23.5ZM38 35H40.5V36.8H38Z",
      wonEye: "M20.5 36Q25 38.5 29 36.5ZM43.5 36Q39 38.5 35 36.5Z",
      grow: [
        { lo: "M1 12Q32 -2 63 12L57 19Q32 6 7 19Z", red: "M1 12Q32 -2 63 12L57 19Q32 6 7 19Z" },
        { lo: "M16 42L6 53L21 61L22 53ZM48 42L58 53L43 61L42 53Z", hi: "M16 42L6 53L21 61L20 52Z", red: "M48 42L58 53L43 61L44 52Z" },
        { lo: "M3 22L16 28L12 45L2 38ZM61 22L48 28L52 45L62 38ZM29 14L32 0L35 14Z", hi: "M3 22L16 28L12 45L2 38Z", red: "M61 22L48 28L52 45L62 38ZM29 14L32 0L35 14Z" },
      ],
    },

    // 07. JACKAL (REDRAWN) — Iconic Egyptian Anubis side-profile facing RIGHT: twin vertical obelisk ears top-left + long straight muzzle extending right!
    jackal: {
      lo: "M15 2L24 21L29 3L36 21L61 32L56 40L40 40L49 46L37 58L11 58L16 41L13 24Z",
      mid: "M29 3L36 21L61 32L56 40L40 40L49 46L37 58H24L31 38Z",
      hi: "M15 2L24 21L30 22L28 38L24 58H11L16 41L13 24ZM36 21L61 32L43 32Z",
      red: "M17 8L22 20L17 21ZM30 9L34 20L29 20ZM14 46H44L37 58H11Z",
      voids: "M26 26.5L43 29L39 36L25 34ZM15 48H22V56H15ZM26 48H33V56H26Z",
      eye: "M28 28.5L41 30.5L38 34.5L27.5 32.5Z",
      spark: "M32.5 30H36V32.5H32.5Z",
      wonEye: "M27.5 31.5Q34 34.5 40 31.5Z",
      grow: [
        { lo: "M3 31L15 25L14 46L3 44Z", hi: "M3 31L15 25L14 46L3 44Z" },
        { lo: "M44 42L62 46L44 61L37 57Z", red: "M44 42L62 46L44 61L37 57Z" },
        { lo: "M40 16A7 7 0 1 1 54 16A7 7 0 1 1 40 16ZM2 46L8 62H48L57 54L39 58H11Z", hi: "M2 46L8 62H32V58H11Z", red: "M40 16A7 7 0 1 0 54 16A7 7 0 1 0 40 16Z" },
      ],
    },

    // 08. TAURUS — Colossal wide lyre-shaped forge-bull horns curving far out then piercing straight UP like twin lances
    taurus: {
      lo: "M3 5Q1 28 18 30L22 20H42L46 30Q63 28 61 5Q63 35 46 39L42 56H22L18 39Q1 35 3 5Z",
      mid: "M32 20H42L46 30Q63 28 61 5Q63 35 46 39L42 56H32V41L41 34Z",
      hi: "M3 5Q1 28 18 30L22 20H32V40L22 56L18 39Q1 35 3 5Z",
      red: "M22 21H42L45 38L41 53H23L19 38ZM5 17L10 27L5 29ZM59 17L54 27L59 29Z",
      voids: "M20 28.5L30.5 32L28 38L20 35.5ZM44 28.5L33.5 32L36 38L44 35.5ZM25 46H39L36 53H28Z",
      eye: "M21.5 30.5L29.5 33L28 36.5L21.5 34.5ZM42.5 30.5L34.5 33L36 36.5L42.5 34.5Z",
      spark: "M24.5 32.5H27V34.2H24.5ZM37 32.5H39.5V34.2H37Z",
      wonEye: "M21.5 33.5Q25.5 36.5 29.5 34ZM42.5 33.5Q38.5 36.5 34.5 34Z",
      grow: [
        { lo: "M24 20L32 7L40 20Z", hi: "M24 20L32 7V20Z", red: "M32 7L40 20H32Z" },
        { lo: "M21 53L16 62H48L43 53L37 57H27Z", hi: "M21 53L16 62H32V57H27Z", red: "M32 57H37L43 53L48 62H32Z" },
        { lo: "M2 1Q14 14 21 20L15 24Q5 19 1 8ZM62 1Q50 14 43 20L49 24Q59 19 63 8ZM11 39L5 52L20 53ZM53 39L59 52L44 53Z", hi: "M2 1Q14 14 21 20L15 24Q5 19 1 8ZM11 39L5 52L20 53Z", red: "M62 1Q50 14 43 20L49 24Q59 19 63 8ZM53 39L59 52L44 53Z" },
      ],
    },

    // 09. IBEX — Dramatic 3/4 side-profile mountain ibex facing RIGHT with colossal parallel scimitar horns sweeping back-left!
    ibex: {
      lo: "M3 22Q8 2 35 6Q46 8 46 21L60 35L47 43L44 59L32 49L26 37L34 25Q22 14 14 25L19 16Q11 15 3 22Z",
      mid: "M34 15Q42 15 46 21L60 35L47 43L44 59L32 49L37 36L43 26Z",
      hi: "M3 22Q8 2 35 6Q44 7 46 18L34 25Q22 14 14 25L19 16Q11 15 3 22ZM26 37L38 35L44 59L32 49Z",
      red: "M14 9L20 5L22 12L15 14ZM27 6L34 6L34 13L27 13ZM41 37L55 36L47 43L40 42Z",
      voids: "M33 26.5L47 28.5L44 36.5L32 34Z",
      eye: "M35 28.5L45.5 30L43 34.5L34.5 32.5Z",
      spark: "M38.5 30H41.5V32.5H38.5Z",
      wonEye: "M34.5 32Q40 35 45 32Z",
      grow: [
        { lo: "M1 31Q5 16 17 18L11 26Q7 27 5 35Z", hi: "M1 31Q5 16 17 18L11 26Q7 27 5 35Z" },
        { lo: "M24 38L14 54L34 55L32 48ZM43 44L56 54L44 61Z", hi: "M24 38L14 54L34 55L30 46Z", red: "M43 44L56 54L44 61Z" },
        { lo: "M1 14Q12 -1 42 2Q54 5 55 20L47 19Q46 10 34 7Q16 5 6 20Z", hi: "M1 14Q12 -1 30 1L26 7Q14 7 6 20Z", red: "M30 1Q48 2 55 20L47 19Q45 9 29 7Z" },
      ],
    },

    // 10. IBIS — Graceful side-profile storm-ibis facing RIGHT: swept nape-crest left + long downward C-curved sickle beak right!
    ibis: {
      lo: "M3 24L22 13Q36 10 44 21Q60 27 62 53Q52 38 41 34L35 56L17 48L21 32L7 33Z",
      mid: "M33 14Q40 15 44 21Q60 27 62 53Q52 38 41 34L35 56L29 38L39 27Z",
      hi: "M3 24L22 13Q29 11 35 14L31 28L17 48L21 32L7 33Z",
      red: "M3 24L22 13L27 21L7 33ZM44 21Q60 27 62 53Q53 39 42 33L41 25Z",
      voids: "M24 21.5L39 23L36 31L24 29.5Z",
      eye: "M26 23.5L37 24.5L35 29.5L26 28Z",
      spark: "M30 25H33V27.5H30Z",
      wonEye: "M26 27Q31.5 30 37 27.5Z",
      grow: [
        { lo: "M11 16L22 4L28 13Z", hi: "M11 16L22 4L26 12Z", red: "M17 11L22 4L28 13Z" },
        { lo: "M4 34L1 47L19 49L19 36Z", hi: "M4 34L1 47L19 49L17 37Z", red: "M12 41L19 49L1 47L6 41Z" },
        { lo: "M2 16L25 2Q47 2 56 17L45 19Q37 10 23 11L6 22ZM18 49L28 62L44 56L36 51Z", hi: "M2 16L25 2L23 11L6 22ZM18 49L28 62L36 56Z", red: "M25 2Q47 2 56 17L45 19Q37 10 24 10ZM30 57L44 56L36 51Z" },
      ],
    },

    // 11. BUBO — Ultra-wide fierce angled sword-brows shooting far out up-left & up-right over huge luminous eagle-owl eyes!
    bubo: {
      lo: "M1 10L27 21H37L63 10L53 26L47 32L49 48L32 60L15 48L17 32L11 26Z",
      mid: "M32 21H37L63 10L53 26L47 32L49 48L32 60V41L43 34Z",
      hi: "M1 10L27 21H32V41L23 53L15 48L17 32L11 26Z",
      red: "M1 10L25 20L19 26L9 20ZM63 10L39 20L45 26L55 20ZM28 40L32 36L36 40L32 54Z",
      voids: "M16 32A6.5 6.5 0 1 0 29 32A6.5 6.5 0 1 0 16 32ZM35 32A6.5 6.5 0 1 0 48 32A6.5 6.5 0 1 0 35 32Z",
      eye: "M18.5 32A4 4 0 1 0 26.5 32A4 4 0 1 0 18.5 32ZM37.5 32A4 4 0 1 0 45.5 32A4 4 0 1 0 37.5 32Z",
      spark: "M21.5 30.8H23.5V33.2H21.5ZM40.5 30.8H42.5V33.2H40.5Z",
      wonEye: "M18 32.5Q22.5 36.5 27 32.5ZM37 32.5Q41.5 36.5 46 32.5Z",
      grow: [
        { lo: "M18 14L27 3L31 19ZM46 14L37 3L33 19Z", hi: "M18 14L27 3L31 19Z", red: "M46 14L37 3L33 19Z" },
        { lo: "M14 43L4 54L23 59L23 51ZM50 43L60 54L41 59L41 51Z", hi: "M14 43L4 54L23 59L21 50Z", red: "M50 43L60 54L41 59L43 50Z" },
        { lo: "M1 22L14 27L6 45L1 36ZM63 22L50 27L58 45L63 36ZM27 57L32 63L37 57Z", hi: "M1 22L14 27L6 45L1 36Z", red: "M63 22L50 27L58 45L63 36ZM27 57L32 63L37 57Z" },
      ],
    },

    // 12. MANTIC — Jagged furnace-lion mane crowned by a looming curved scorpion-stinger tail arching overhead!
    mantic: {
      lo: "M22 3Q45 0 52 16L43 17Q39 8 28 9L34 17L49 21L59 33L49 43L53 54L38 51L32 60L26 51L11 54L15 43L5 33L15 21L26 17L18 11Z",
      mid: "M32 17L49 21L59 33L49 43L53 54L38 51L32 60V42L43 34Z",
      hi: "M22 3Q36 1 46 10L39 13Q33 8 28 9L22 14L18 11ZM15 21L32 17V39L26 51L11 54L15 43L5 33Z",
      red: "M22 3L18 11L27 11L32 7L45 10L52 16L43 17Q39 8 28 9ZM17 24H47L46 43L32 52L18 43Z",
      voids: "M16 28.5L29.5 33L27 39.5L16.5 36ZM48 28.5L34.5 33L37 39.5L47.5 36ZM22 44H42L38 53H26Z",
      eye: "M18 30.5L28.5 34L26.5 37.5L18 35ZM46 30.5L35.5 34L37.5 37.5L46 35Z",
      spark: "M21.5 33H24.5V35H21.5ZM39.5 33H42.5V35H39.5Z",
      wonEye: "M18 34Q23.5 37 28.5 35ZM46 34Q40.5 37 35.5 35Z",
      grow: [
        { lo: "M11 9L22 2L20 14Z", red: "M11 9L22 2L20 14Z" },
        { lo: "M2 23L15 20L8 37L1 32ZM62 23L49 20L56 37L63 32Z", hi: "M2 23L15 20L8 37L1 32Z", red: "M62 23L49 20L56 37L63 32Z" },
        { lo: "M5 45L6 61L24 57ZM59 45L58 61L40 57ZM39 1Q58 3 61 23L53 22Q51 9 37 7Z", hi: "M5 45L6 61L24 57Z", red: "M59 45L58 61L40 57ZM39 1Q58 3 61 23L53 22Q51 9 37 7Z" },
      ],
    },
  },
}
