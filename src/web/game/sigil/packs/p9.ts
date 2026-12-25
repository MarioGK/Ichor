/**
 * Pack 9 (Batch 3, Refined — 12 New Beings: 6 Human + 6 Monster).
 * Worlds: Knights & Wardens, Theatre & Carnival, Kings & Queens, Dead & Spirits, Hunters & Wood, Birds & Storm, Fire & Forge.
 * Refined after Batch 3 Jury: redrew Reeve (fierce slanted brow + flaring iron gorget-wings + sweeping headsman cowl-tail), Domino (sweeping masquerade stick-mask fan + curved velvet opera collar), and Marion (tilted puppet control crossbar + skewed wicked nutcracker jaw).
 */

import type { BeingPack } from "../types.ts"

export const PACK_P9: BeingPack = {
  specs: [
    // 6 HUMAN
    { id: "burgon", name: "Burgon", archetype: "Cheek-Wing Burgonet", world: "knights-wardens", group: "human", finish: "silver", mood: "wise", role: "smith", pack: "p9", line: "High combed Renaissance helm with hinged winged cheek-guards; tempers open designs into battle steel." },
    { id: "reeve", name: "Reeve", archetype: "Iron-Collar Headsman", world: "knights-wardens", group: "human", finish: "crimson", mood: "grim", role: "warden", pack: "p9", line: "Swept executioner cowl-tail and flaring iron gorget over fierce slanted eyes; ends broken releases with one stroke." },
    { id: "zanni", name: "Zanni", archetype: "Mustache Commedia", world: "theatre-carnival", group: "human", finish: "split", mood: "sly", role: "seer", pack: "p9", line: "Sweeping upturned handlebar mustache-wings under a jaunty cap; reads every actor's cue before they speak." },
    { id: "domino", name: "Domino", archetype: "Masquerade Phantom", world: "theatre-carnival", group: "human", finish: "crimson", mood: "calm", role: "mason", pack: "p9", line: "Flaring plumed masquerade half-mask and high velvet collar; orchestrates complex builds from the wings." },
    { id: "regent", name: "Regent", archetype: "Double-Crown Monarch", world: "kings-queens", group: "human", finish: "split", mood: "proud", role: "mason", pack: "p9", line: "Tall coiled double-crown sovereign of two realms; binds front and back layers under one law." },
    { id: "sibyl", name: "Sibyl", archetype: "Bone-Pin Oracle", world: "dead-spirits", group: "human", finish: "silver", mood: "wise", role: "healer", pack: "p9", line: "High funeral topknot pierced horizontally by twin bone-needles; stitches severed threads cleanly back together." },
    // 6 MONSTER
    { id: "sabre", name: "Sabre", archetype: "Saber-Tooth Stalker", world: "hunters-wood", group: "monster", finish: "silver", mood: "calm", role: "warden", pack: "p9", line: "Crouched bone-white panther with twin plunging saber-fangs; locks onto regressions and never lets go." },
    { id: "vixen", name: "Vixen", archetype: "Wide-Ear Spirit Fox", world: "hunters-wood", group: "monster", finish: "split", mood: "sly", role: "scout", pack: "p9", line: "Razor-wide horizontal fox ears and needle snout; hears failing edges two branches before anyone else." },
    { id: "hoopoe", name: "Hoopoe", archetype: "Fan-Crest Hoopoe", world: "birds-storm", group: "monster", finish: "crimson", mood: "proud", role: "scout", pack: "p9", line: "Swept five-ray feather fan behind a curved probing beak; flushes hidden bugs straight out of cover." },
    { id: "drake", name: "Drake", archetype: "Horned Cinder-Wyrm", world: "fire-forge", group: "monster", finish: "crimson", mood: "mad", role: "smith", pack: "p9", line: "Swept dragon horns and flaring armored jaw-fins; melts brittle glue code into forged iron." },
    { id: "lament", name: "Lament", archetype: "Weeping-Horn Specter", world: "dead-spirits", group: "monster", finish: "silver", mood: "grim", role: "healer", pack: "p9", line: "Heavy bowed horns drooping beside a hollow mourning mouth; absorbs broken state until the build breathes." },
    { id: "marion", name: "Marion", archetype: "Strung Nutcracker", world: "theatre-carnival", group: "monster", finish: "split", mood: "mad", role: "seer", pack: "p9", line: "Tilted puppet crossbar over a skewed hinged nutcracker jaw; mimics every user flow relentlessly." },
  ],
  sculpts: {
    // 01. BURGON — High curved Renaissance burgonet comb + sculpted hinged cheek-wings
    burgon: {
      lo: "M28 3Q32 1 36 3L39 15Q47 17 48 27L60 35L53 53L41 46L32 58L23 46L11 53L4 35L16 27Q17 17 25 15Z",
      mid: "M32 2Q34 2 36 3L39 15Q47 17 48 27L60 35L53 53L41 46L32 58V41L41 33Z",
      hi: "M28 3Q30 2 32 2V22L16 27L4 35L11 53L23 46L22 33ZM22 41L32 43V58L23 46Z",
      red: "M29.5 4H34.5V22H29.5ZM9 37L17 34L20 45L12 49ZM55 37L47 34L44 45L52 49Z",
      voids: "M19 27.5L30 30.5L28 36.5L19 34.5ZM45 27.5L34 30.5L36 36.5L45 34.5ZM25 44H39L32 52Z",
      eye: "M20.5 29.5L29 31.5L27.5 35L20.5 33.5ZM43.5 29.5L35 31.5L36.5 35L43.5 33.5Z",
      spark: "M23.5 31.5H26V33.2H23.5ZM38 31.5H40.5V33.2H38Z",
      wonEye: "M20.5 32.5Q25 35.5 29 33ZM43.5 32.5Q39 35.5 35 33Z",
      grow: [
        { lo: "M25 12Q32 -1 39 12L35 16H29Z", hi: "M25 12Q29 3 32 3V16H29Z", red: "M32 3Q35 3 39 12L35 16H32Z" },
        { lo: "M1 29L15 24L9 46L1 42ZM63 29L49 24L55 46L63 42Z", hi: "M1 29L15 24L9 46L1 42Z", red: "M63 29L49 24L55 46L63 42Z" },
        { lo: "M13 13Q23 2 32 1Q41 2 51 13L45 18Q38 9 32 8Q26 9 19 18ZM15 51L23 62H41L49 51L39 55H25Z", hi: "M13 13Q23 2 32 1V8Q26 9 19 18ZM15 51L23 62H32V55H25Z", red: "M32 1Q41 2 51 13L45 18Q38 9 32 8ZM32 55H39L49 51L41 62H32Z" },
      ],
    },

    // 02. REEVE (REDRAWN) — Grim iron-collared headsman: sweeping pointed hood-tail draping left + bolted asymmetric shoulder-gorget right + fierce slanted brow!
    reeve: {
      lo: "M17 6Q31 2 43 13L46 29L57 38L49 55L32 58L19 50L18 34L6 48L3 30L13 17Z",
      mid: "M32 7Q38 9 43 13L46 29L57 38L49 55L32 58V41L42 33Z",
      hi: "M17 6Q24 4 32 7L27 23L18 34L6 48L3 30L13 17ZM19 42L32 45V58L19 50Z",
      red: "M19 15Q31 9 42 18L44 43L32 51L20 43ZM46 33L55 39L49 53L43 46Z",
      voids: "M19 26.5L31 30.5L28.5 36.5L19.5 33.5ZM45 26.5L33 30.5L35.5 36.5L44.5 33.5ZM23 44L32 48L41 44L37 51H27Z",
      eye: "M21 28.5L29.5 31.5L28 34.5L21 32.5ZM43 28.5L34.5 31.5L36 34.5L43 32.5Z",
      spark: "M24 30.8H26.8V32.5H24ZM37.2 30.8H40V32.5H37.2Z",
      wonEye: "M21 31.5Q25.5 34.5 29.5 32.5ZM43 31.5Q38.5 34.5 34.5 32.5Z",
      grow: [
        { lo: "M27 8L32 0L37 9Z", hi: "M27 8L32 0V9Z", red: "M32 0L37 9H32Z" },
        { lo: "M4 44L2 61L19 56L16 45ZM53 33L63 23L59 42Z", hi: "M4 44L2 61L19 56L16 45Z", red: "M53 33L63 23L59 42Z" },
        { lo: "M1 21Q8 2 29 1L22 9Q10 11 7 28ZM44 13L57 4L63 24L49 32Z", hi: "M1 21Q8 2 29 1L22 9Q10 11 7 28Z", red: "M44 13L57 4L63 24L49 32Z" },
      ],
    },

    // 03. ZANNI — Giant sweeping upturned handlebar mustache-wings flaring far left & right beneath a tilted carnival cap
    zanni: {
      lo: "M18 6Q33 3 46 13L42 22L45 34L62 32Q57 49 40 46L32 56L24 46Q7 49 2 32L19 34L22 22L14 14Z",
      mid: "M32 6Q39 7 46 13L42 22L45 34L40 46L32 56V40L41 33Z",
      hi: "M18 6Q26 4 33 6L29 22L19 34L2 32Q7 49 24 46L32 42V56L24 46L21 33Z",
      red: "M18 6Q33 3 46 13L42 21H21L14 14ZM32 39Q44 37 62 32Q57 49 40 46L32 44Z",
      voids: "M20 24.5L30.5 27.5L28 33.5L20 31.5ZM44 24.5L33.5 27.5L36 33.5L44 31.5ZM25 45Q32 51 39 45L35 51H29Z",
      eye: "M21.5 26L29.5 28.5L27.5 32L21.5 30ZM42.5 26L34.5 28.5L36.5 32L42.5 30Z",
      spark: "M24.5 28H27V29.8H24.5ZM37 28H39.5V29.8H37Z",
      wonEye: "M21.5 29.5Q25.5 26.5 29.5 29.5ZM34.5 29.5Q38.5 26.5 42.5 29.5Z",
      grow: [
        { lo: "M43 10L57 4L51 17L42 16Z", red: "M43 10L57 4L51 17L42 16Z" },
        { lo: "M1 24Q3 44 19 46L14 38Q8 34 7 25ZM63 24Q61 44 45 46L50 38Q56 34 57 25Z", hi: "M1 24Q3 44 19 46L14 38Q8 34 7 25Z", red: "M63 24Q61 44 45 46L50 38Q56 34 57 25Z" },
        { lo: "M16 49L12 62L32 57L52 62L48 49L32 54ZM9 10L24 2L38 4L25 10Z", hi: "M16 49L12 62L32 57V54ZM9 10L24 2L32 4L22 9Z", red: "M48 49L52 62L32 57V54Z" },
      ],
    },

    // 04. DOMINO (REDRAWN) — Flaring plumed masquerade half-mask sweeping far out-left + smooth arching velvet opera collar wrapping up-right!
    domino: {
      lo: "M2 16Q15 10 24 21Q33 11 45 14Q59 17 58 38L49 48L33 60L19 48L18 34L6 34L12 24Z",
      mid: "M33 14Q46 13 58 38L49 48L33 60V42L44 34Z",
      hi: "M19 25Q26 17 35 16L33 60L19 48L18 34ZM2 16Q12 12 21 21L12 24Z",
      red: "M2 16Q15 10 24 21L36 22L33 35L18 34L6 34L12 24ZM45 14Q59 17 58 38L49 48L46 31Z",
      voids: "M20 26.5Q26 23 31 28.5Q26 34 20 26.5ZM36 28.5L47 26L46 34.5L36 34.5ZM25 45Q33 50 40 44L36 51H28Z",
      eye: "M21.5 27.5Q26 25 30 28.5Q26 32 21.5 27.5ZM37.5 29.5L45.5 27.5L44.5 33L37.5 33Z",
      spark: "M25 28H27.5V29.8H25ZM40 29.5H42.5V31.5H40Z",
      wonEye: "M21.5 29Q26 32 30 29.5ZM37.5 31.5Q41.5 34.5 45.5 31.5Z",
      grow: [
        { lo: "M1 8Q16 2 27 16L18 16Q11 10 4 16Z", red: "M1 8Q16 2 27 16L18 16Q11 10 4 16Z" },
        { lo: "M47 14Q62 8 63 34L56 44Q58 24 47 18ZM15 44L7 57L27 61L24 51Z", hi: "M15 44L7 57L27 61L23 51Z", red: "M47 14Q62 8 63 34L56 44Q58 24 47 18Z" },
        { lo: "M1 26L15 32L7 47L1 39ZM41 53L59 60L62 39L50 46ZM27 14L38 2L48 13Z", hi: "M1 26L15 32L7 47L1 39ZM27 14L38 2V13Z", red: "M41 53L59 60L62 39L50 46ZM38 2L48 13H38Z" },
      ],
    },

    // 05. REGENT — Tall asymmetric Egyptian/Byzantine double-crown with coiled royal horn-curl soaring left
    regent: {
      lo: "M22 3L38 6L41 21L49 24L47 45L32 59L17 45L15 24L23 21L21 12L9 19L6 11Z",
      mid: "M32 5L38 6L41 21L49 24L47 45L32 59V41L41 34Z",
      hi: "M22 3L32 5V22L15 24L17 45L32 59V41L24 33ZM6 11L22 3L21 12L9 19Z",
      red: "M22 3L38 6L41 21H23L21 12L9 19L6 11ZM29 45H35L32 58Z",
      voids: "M19 29.5L30 32L28 38.5L19 36ZM45 29.5L34 32L36 38.5L45 36ZM25 46H39L32 52Z",
      eye: "M20.5 31L29 33L27.5 36.5L20.5 35ZM43.5 31L35 33L36.5 36.5L43.5 35Z",
      spark: "M23.5 33H26V34.8H23.5ZM38 33H40.5V34.8H38Z",
      wonEye: "M20.5 34Q25 37 29 34.5ZM43.5 34Q39 37 35 34.5Z",
      grow: [
        { lo: "M41 14L53 7L54 19L43 22Z", red: "M41 14L53 7L54 19L43 22Z" },
        { lo: "M15 39L6 54L22 59L23 49ZM49 39L58 54L42 59L41 49Z", hi: "M15 39L6 54L22 59L21 48Z", red: "M49 39L58 54L42 59L43 48Z" },
        { lo: "M3 14Q7 1 25 1L20 8Q10 8 8 18ZM41 10Q53 1 61 16L54 21Q50 11 41 15ZM26 55L32 63L38 55Z", hi: "M3 14Q7 1 25 1L20 8Q10 8 8 18Z", red: "M41 10Q53 1 61 16L54 21Q50 11 41 15ZM26 55L32 63L38 55Z" },
      ],
    },

    // 06. SIBYL — Towering funeral topknot pierced horizontally by twin bone-needles sticking far left & right
    sibyl: {
      lo: "M32 5Q40 6 41 15L62 12V18L43 21L46 39L38 57L32 54L26 57L18 39L21 21L2 18V12L23 15Q24 6 32 5Z",
      mid: "M32 5Q40 6 41 15L43 21L46 39L38 57L32 54V39L41 32Z",
      hi: "M32 5Q24 6 23 15L2 12V18L21 21L18 39L26 57L32 54V39L24 31ZM41 15L62 12V16L42 18Z",
      red: "M24 14Q32 10 40 14L41 21H23ZM30 37L32 34L34 37L32 45ZM22 44L25 44L24 53L21 50ZM42 44L39 44L40 53L43 50Z",
      voids: "M20 29Q25.5 25 30.5 31Q25.5 36.5 20 29ZM44 29Q38.5 25 33.5 31Q38.5 36.5 44 29ZM27 45H37L32 51Z",
      eye: "M21.5 29.5Q25.5 27 29.5 31Q25.5 34.5 21.5 29.5ZM42.5 29.5Q38.5 27 34.5 31Q38.5 34.5 42.5 29.5Z",
      spark: "M24.5 30H27V31.8H24.5ZM37 30H39.5V31.8H37Z",
      wonEye: "M21.5 31Q25.5 34 29.5 31.5ZM42.5 31Q38.5 34 34.5 31.5Z",
      grow: [
        { lo: "M16 4L25 14L20 17L12 7ZM48 4L39 14L44 17L52 7Z", hi: "M16 4L25 14L20 17L12 7Z", red: "M48 4L39 14L44 17L52 7Z" },
        { lo: "M7 18L4 36L11 33L11 19ZM57 18L60 36L53 33L53 19Z", hi: "M7 18L4 36L11 33L11 19Z", red: "M57 18L60 36L53 33L53 19Z" },
        { lo: "M15 39L7 56L24 62L26 54ZM49 39L57 56L40 62L38 54ZM29 5L32 0L35 5Z", hi: "M15 39L7 56L24 62L24 52Z", red: "M49 39L57 56L40 62L40 52ZM29 5L32 0L35 5Z" },
      ],
    },

    // 07. SABRE — Sleek crouched panther skull with TWO HUGE downward curved white saber-fangs plunging far below the jaw!
    sabre: {
      lo: "M11 10L23 16H41L53 10L51 28L56 36L46 43L48 62L39 47L32 51L25 47L16 62L18 43L8 36L13 28Z",
      mid: "M32 16H41L53 10L51 28L56 36L46 43L39 47L32 51V37L42 29Z",
      hi: "M11 10L23 16H33L29 33L18 43L8 36L13 28ZM18 43L25 47L16 62ZM46 43L39 47L48 62Z",
      red: "M27 16H37L34 29L32 34L30 29ZM21 40H43L38 48L32 46L26 48Z",
      voids: "M16 25L29.5 29.5L27 35.5L16.5 32.5ZM48 25L34.5 29.5L37 35.5L47.5 32.5ZM25 41H39L36 47H28Z",
      eye: "M18 26.5L28.5 30L26.5 34L18 31.5ZM46 26.5L35.5 30L37.5 34L46 31.5Z",
      spark: "M21.5 29H24.5V31H21.5ZM39.5 29H42.5V31H39.5Z",
      wonEye: "M18 30Q23.5 33.5 28.5 31ZM46 30Q40.5 33.5 35.5 31Z",
      grow: [
        { lo: "M7 6L19 14L13 18ZM57 6L45 14L51 18Z", hi: "M7 6L19 14L13 18Z", red: "M57 6L45 14L51 18Z" },
        { lo: "M11 38L2 47L16 51ZM53 38L62 47L48 51Z", hi: "M11 38L2 47L16 51Z", red: "M53 38L62 47L48 51Z" },
        { lo: "M2 23L13 15L8 38L1 33ZM62 23L51 15L56 38L63 33ZM24 49L32 61L40 49Z", hi: "M2 23L13 15L8 38L1 33Z", red: "M62 23L51 15L56 38L63 33ZM26 50L32 61L38 50Z" },
      ],
    },

    // 08. VIXEN — Ultra-wide horizontal fennec/spirit-fox ears flaring straight OUT left & right over a needle-pointed fox chin
    vixen: {
      lo: "M1 12L23 19H41L63 12L51 32L43 36L32 60L21 36L13 32Z",
      mid: "M32 19H41L63 12L51 32L43 36L32 60V38L43 29Z",
      hi: "M1 12L23 19H33L29 36L32 60L21 36L13 32Z",
      red: "M7 16L22 21L17 28ZM57 16L42 21L47 28ZM21 36L32 42L43 36L32 54Z",
      voids: "M18 28L30 33L27 38.5L18.5 34.5ZM46 28L34 33L37 38.5L45.5 34.5ZM29 48L32 54L35 48Z",
      eye: "M20 29.5L29 33.5L27 37L20 33.5ZM44 29.5L35 33.5L37 37L44 33.5Z",
      spark: "M23 32L26 33.5L24 35ZM41 32L38 33.5L40 35Z",
      wonEye: "M20 33Q24.5 36.5 29 34ZM44 33Q39.5 36.5 35 34Z",
      grow: [
        { lo: "M26 19L32 6L38 19Z", hi: "M26 19L32 6V19Z", red: "M32 6L38 19H32Z" },
        { lo: "M12 34L4 48L22 49ZM52 34L60 48L42 49Z", hi: "M12 34L4 48L22 49Z", red: "M52 34L60 48L42 49Z" },
        { lo: "M1 6Q17 5 26 16L13 15ZM63 6Q47 5 38 16L51 15ZM15 49L12 62L29 57ZM49 49L52 62L35 57Z", hi: "M1 6Q17 5 26 16L13 15ZM15 49L12 62L29 57Z", red: "M63 6Q47 5 38 16L51 15ZM49 49L52 62L35 57Z" },
      ],
    },

    // 09. HOOPOE — Side-profile hoopoe bird facing LEFT: semicircular 5-ray feather fan sweeping top-to-back + slender curved down-beak
    hoopoe: {
      lo: "M23 15L27 3L33 14L42 3L41 16L55 10L46 23L60 25L45 33L42 49L27 55L21 39L2 44Q11 31 19 26Z",
      mid: "M31 15L46 23L45 33L42 49L27 55L29 38L39 27Z",
      hi: "M19 26L31 15L32 33L27 55L21 39L2 44Q11 31 19 26Z",
      red: "M23 15L27 3L33 14L42 3L41 16L55 10L46 23L60 25L45 33L39 24L25 21Z",
      voids: "M21 23.5L35 25L32 33L21 31.5Z",
      eye: "M23 25.5L33.5 26.5L31.5 31L23 30Z",
      spark: "M27 27H30V29.5H27Z",
      wonEye: "M23 28.5Q28 31.5 33 29Z",
      grow: [
        { lo: "M15 11L25 14L20 20L12 16Z", red: "M15 11L25 14L20 20L12 16Z" },
        { lo: "M42 35L61 42L43 55L38 48Z", hi: "M42 35L53 41L41 50Z", red: "M46 37L61 42L43 55L39 48Z" },
        { lo: "M22 4L32 0L46 1L62 9L63 29L51 34L54 20L44 10L31 8Z", red: "M22 4L32 0L46 1L62 9L63 29L54 27L52 13L38 6Z" },
      ],
    },

    // 10. DRAKE — Frontal armored forge-dragon with sweeping horizontal horns, flaring jaw-fins & pointed dragon snout
    drake: {
      lo: "M4 5L22 15L32 12L42 15L60 5L49 24L61 32L46 40L52 49L38 48L32 61L26 48L12 49L18 40L3 32L15 24Z",
      mid: "M32 12L42 15L60 5L49 24L61 32L46 40L52 49L38 48L32 61V41L42 32Z",
      hi: "M4 5L22 15L32 12V37L26 48L12 49L18 40L3 32L15 24ZM26 48L32 45V61Z",
      red: "M16 20L32 16L48 20L47 39L32 52L17 39ZM4 5L19 14L14 21ZM60 5L45 14L50 21Z",
      voids: "M17 24.5L30 31L27 37.5L17 33.5ZM47 24.5L34 31L37 37.5L47 33.5ZM27 47L32 55L37 47Z",
      eye: "M18.5 26.5L29 31.5L26.5 35.5L18.5 32.5ZM45.5 26.5L35 31.5L37.5 35.5L45.5 32.5Z",
      spark: "M22 30L25.5 32L23 33.5ZM42 30L38.5 32L41 33.5Z",
      wonEye: "M18.5 31Q24 34.5 29 32.5ZM45.5 31Q40 34.5 35 32.5Z",
      grow: [
        { lo: "M27 14L32 2L37 14Z", hi: "M27 14L32 2V14Z", red: "M32 2L37 14H32Z" },
        { lo: "M10 49L6 61L24 55ZM54 49L58 61L40 55Z", hi: "M10 49L6 61L24 55Z", red: "M54 49L58 61L40 55Z" },
        { lo: "M1 15L15 2L20 12L5 25ZM63 15L49 2L44 12L59 25ZM2 38L16 42L8 56L1 47ZM62 38L48 42L56 56L63 47Z", hi: "M1 15L15 2L17 11L5 25ZM2 38L16 42L8 56L1 47Z", red: "M63 15L49 2L47 11L59 25ZM62 38L48 42L56 56L63 47Z" },
      ],
    },

    // 11. LAMENT — Bowed downturned weeping horns curving heavily down beside a long hollow crying phantom mouth
    lament: {
      lo: "M14 14Q32 4 50 14Q62 24 58 49L50 47Q52 29 44 25L41 47L32 61L23 47L20 25Q12 29 14 47L6 49Q2 24 14 14Z",
      mid: "M32 8Q42 8 50 14Q62 24 58 49L50 47Q52 29 44 25L41 47L32 61V41L41 33Z",
      hi: "M14 14Q23 8 32 8V38L23 47L20 25Q12 29 14 47L6 49Q2 24 14 14Z",
      red: "M29 11L32 8L35 11L33 24L32 28L31 24ZM22 36L25 36L25 48L22 45ZM42 36L39 36L39 48L42 45Z",
      voids: "M21.5 27.5L30.5 32L28 38.5L21.5 35.5ZM42.5 27.5L33.5 32L36 38.5L42.5 35.5ZM27 42H37L35 55L32 58L29 55Z",
      eye: "M23 29.5L29.5 33L27.5 36.5L23 34ZM41 29.5L34.5 33L36.5 36.5L41 34Z",
      spark: "M25 32H27.5V34H25ZM36.5 32H39V34H36.5Z",
      wonEye: "M23 33Q26.5 36 29.5 33.5ZM41 33Q37.5 36 34.5 33.5Z",
      grow: [
        { lo: "M7 49L9 61L15 50ZM57 49L55 61L49 50Z", hi: "M7 49L9 61L15 50Z", red: "M57 49L55 61L49 50Z" },
        { lo: "M21 10L26 2L32 8L38 2L43 10Z", hi: "M21 10L26 2L32 8V10Z", red: "M32 8L38 2L43 10H32Z" },
        { lo: "M2 24Q3 6 24 3L17 10Q8 13 6 29ZM62 24Q61 6 40 3L47 10Q56 13 58 29ZM28 45H36L32 56Z", hi: "M2 24Q3 6 24 3L17 10Q8 13 6 29Z", red: "M62 24Q61 6 40 3L47 10Q56 13 58 29ZM28 45H36L32 56Z" },
      ],
    },

    // 12. MARION (REDRAWN) — Tilted puppet wooden crossbar above a skewed crazed nutcracker-skull with separated clacking crooked jaw!
    marion: {
      lo: "M9 8L55 3L55 8L36 10L34 15L49 20L52 38L44 43L18 40L12 24L25 16L29 11L9 13ZM19 45L47 47L42 60L21 57Z",
      mid: "M33 16L49 20L52 38L44 43L32 41ZM33 46L47 47L42 60L32 58Z",
      hi: "M9 8L34 5V10L9 13ZM25 16L33 16L32 41L18 40L12 24ZM19 45L33 46L32 58L21 57Z",
      red: "M34 5L55 3L55 8L34 10ZM15 33L24 35L21 40H18ZM49 34L41 36L43 43L46 41ZM23 45L44 47L42 52L22 50Z",
      voids: "M16 24L29 26.5L27 35L17 33ZM35 26L48 24L47 34.5L35 34.5ZM23 48L27 54L30 49L34 55L38 49L41 55L44 49L41 57L23 55Z",
      eye: "M18 26.5L27.5 28L26 33L18.5 31.5ZM36.5 27.5L46.5 26L45.5 32.5L36.5 32.5Z",
      spark: "M21.5 28.8H24.5V31H21.5ZM40 28H43V30.5H40Z",
      wonEye: "M18 30Q23 27 27.5 30.5ZM36.5 30Q41.5 27 46 30Z",
      grow: [
        { lo: "M13 11H16V24H13ZM48 7H51V22H48Z", hi: "M13 11H16V24H13Z", red: "M48 7H51V22H48Z" },
        { lo: "M4 21L13 24L11 40L3 33ZM60 21L51 24L53 40L61 33Z", hi: "M4 21L13 24L11 40L3 33Z", red: "M60 21L51 24L53 40L61 33Z" },
        { lo: "M3 4L61 0L61 7L3 11ZM12 48L6 60L24 62ZM52 49L58 61L40 62Z", hi: "M3 4L32 2V9L3 11ZM12 48L6 60L24 62Z", red: "M32 2L61 0L61 7L32 9ZM52 49L58 61L40 62Z" },
      ],
    },
  },
}
