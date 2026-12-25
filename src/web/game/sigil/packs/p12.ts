/**
 * Pack 12 (Batch 2 — 12 New Beings: 6 Human + 6 Monster).
 * Worlds: Monks & Prophets, Plague & Surgery, Sea & Depth, Insects & Swarm, Stone & Ruin, Machines of Bone, Children's Fears.
 */

import type { BeingPack } from "../types.ts"

export const PACK_P12: BeingPack = {
  specs: [
    // 6 HUMAN
    { id: "trepan", name: "Trepan", archetype: "Caliper Surgeon", world: "plague-surgery", group: "human", finish: "silver", mood: "grim", role: "healer", pack: "p12", line: "Arched steel calipers clamped around a cold brow and barred respirator; drills straight to the root fault." },
    { id: "fetter", name: "Fetter", archetype: "Yoked Penitent", world: "monks-prophets", group: "human", finish: "crimson", mood: "grim", role: "warden", pack: "p12", line: "Crimson-cowled ascetic locked into a wide iron yoke-collar; holds the gate without yielding." },
    { id: "scribe", name: "Scribe", archetype: "Scroll Prophet", world: "monks-prophets", group: "human", finish: "split", mood: "wise", role: "seer", pack: "p12", line: "Swept angular parchment horns crowning a chanting oracle; reads every forgotten contract aloud." },
    { id: "piet", name: "Piet", archetype: "Weeping Marble", world: "stone-ruin", group: "human", finish: "silver", mood: "calm", role: "mason", pack: "p12", line: "Asymmetric draped stone mourning-veil over a serene marble brow; lays foundations meant for centuries." },
    { id: "hinge", name: "Hinge", archetype: "Wound Automaton", world: "machines-bone", group: "human", finish: "split", mood: "proud", role: "mason", pack: "p12", line: "Porcelain-bone courtier with a temple wind-up key and hinged jaw; builds systems that run to the beat." },
    { id: "tatter", name: "Tatter", archetype: "Brimmed Bogey", world: "childrens-fears", group: "human", finish: "crimson", mood: "sly", role: "warden", pack: "p12", line: "Crooked midnight brim tipped low over one peering eye and hooked nose; catches intruders on the stairs." },
    // 6 MONSTER
    { id: "volit", name: "Volit", archetype: "Lionfish Sovereign", world: "sea-depth", group: "monster", finish: "split", mood: "proud", role: "scout", pack: "p12", line: "Venomous dorsal spine-fan flaring behind a fierce abyssal hunter; sweeps deep currents untouched." },
    { id: "darter", name: "Darter", archetype: "Dragonfly Huntress", world: "insects-swarm", group: "monster", finish: "silver", mood: "calm", role: "seer", pack: "p12", line: "Wrap-around faceted compound eyes and swept needle wings; tracks fifty moving parts at once." },
    { id: "brood", name: "Brood", archetype: "Hive Sovereign", world: "insects-swarm", group: "monster", finish: "split", mood: "wise", role: "healer", pack: "p12", line: "Tiered royal carapace with a glowing brow-ocellus and curved pincers; regrows damaged hives whole." },
    { id: "scorp", name: "Scorp", archetype: "Stinger Sovereign", world: "insects-swarm", group: "monster", finish: "crimson", mood: "sly", role: "smith", pack: "p12", line: "Segmented crimson tail arching over an armored brow; strikes hot and seals the weld in one sting." },
    { id: "ratchet", name: "Ratchet", archetype: "Gear-Spine Jackal", world: "machines-bone", group: "monster", finish: "crimson", mood: "mad", role: "smith", pack: "p12", line: "Toothed ratchet-cog spine over a snapping iron jackal jaw; chews raw metal into clean gears." },
    { id: "steed", name: "Steed", archetype: "Rocking-Horse Skull", world: "childrens-fears", group: "monster", finish: "silver", mood: "mad", role: "scout", pack: "p12", line: "Hollow timber horse-skull with spiked mane and curved rocker blade; charges relentlessly through the dark." },
  ],
  sculpts: {
    // 01. TREPAN — Arched surgical calipers clamping temples over a cold narrow mask & barred chin-guard
    trepan: {
      lo: "M12 6Q3 16 14 28L18 46L32 59L46 46L50 28Q61 16 52 6L46 11Q52 18 44 23L41 14H23L20 23Q12 18 18 11Z",
      mid: "M34 14H41L44 23Q52 18 46 11L52 6Q61 16 50 28L46 46L32 59L33 43L42 32Z",
      hi: "M12 6Q3 16 14 28L18 46L26 53L23 36L20 23Q12 18 18 11ZM23 14H34L30 24L20 23Z",
      red: "M24 14H40L37 22H27ZM25 44H39L36 52H28Z",
      voids: "M21 26L30 29L29 35H21ZM43 26L34 29L35 35H43ZM24 44H27.5V51H24ZM30.5 44H33.5V52H30.5ZM36.5 44H40V51H36.5Z",
      eye: "M22.5 28L29 30V33.5H22.5ZM41.5 28L35 30V33.5H41.5Z",
      spark: "M24.5 30H27.5V32H24.5ZM36.5 30H39.5V32H36.5Z",
      wonEye: "M22.5 31H29V33H22.5ZM35 31H41.5V33H35Z",
      grow: [
        { lo: "M29 1H35V15H29ZM24 3H40V7H24Z", hi: "M24 3H32V7H24ZM29 1H32V15H29Z", red: "M32 3H40V7H32Z" },
        { lo: "M6 31L2 45L18 52L18 44ZM58 31L62 45L46 52L46 44Z", hi: "M6 31L2 45L18 52L18 44Z", red: "M58 31L62 45L46 52L46 44Z" },
        { lo: "M12 2Q-1 14 6 33L13 28Q8 15 16 7ZM52 2Q65 14 58 33L51 28Q56 15 48 7ZM22 55L32 63L42 55Z", hi: "M12 2Q-1 14 6 33L13 28Q8 15 16 7Z", red: "M52 2Q65 14 58 33L51 28Q56 15 48 7ZM25 56L32 63L39 56Z" },
      ],
    },

    // 02. FETTER (REBUILT — replaces weak Vigil)
    // Gaunt crimson-cowled ascetic locked inside a dramatic sweeping crescent iron yoke-collar with side stock-locks & blazing defiant eyes!
    fetter: {
      lo: "M32 4Q44 10 46 27L45 37L61 34L58 51L43 52L32 59L21 52L6 51L3 34L19 37L18 27Q20 10 32 4Z",
      mid: "M34 8Q43 13 46 27L45 37L61 34L58 51L43 52L32 59L33 43L43 37Z",
      hi: "M32 4Q20 10 18 27L19 37L3 34L6 51L21 52L25 43L23 23L32 12Z",
      red: "M24 11Q39 14 42 27L40 42L32 47L24 42L22 27Z",
      voids: "M21 25L30.5 28.5L28.5 35L20 33ZM43 25L33.5 28.5L35.5 35L44 33ZM8 40H15V46H8ZM49 40H56V46H49ZM26 42H38L32 48Z",
      eye: "M22.5 27.5L29.5 29.5L28 33.5L21.5 31.5ZM41.5 27.5L34.5 29.5L36 33.5L42.5 31.5Z",
      spark: "M25 29.5H27.5V31.5H25ZM36.5 29.5H39V31.5H36.5Z",
      wonEye: "M22 30.5Q25.5 33.5 29.5 31ZM42 30.5Q38.5 33.5 34.5 31Z",
      grow: [
        { lo: "M6 34L9 21L15 35ZM58 34L55 21L49 35Z", hi: "M6 34L9 21L15 35Z", red: "M58 34L55 21L49 35Z" },
        { lo: "M11 51L7 62L24 61L22 52ZM53 51L57 62L40 61L42 52Z", hi: "M11 51L7 62L24 61L22 52Z", red: "M53 51L57 62L40 61L42 52Z" },
        { lo: "M32 0L45 10L59 13L55 25L45 19L32 7L19 19L9 25L5 13L19 10ZM23 56L32 64L41 56Z", hi: "M32 0L19 10L5 13L9 25L19 19L32 7Z", red: "M32 0L45 10L59 13L55 25L45 19L32 7ZM25 57L32 64L39 57Z" },
      ],
    },

    // 03. SCRIBE (SHARPENED — angular unfurling parchment banners instead of round koala ears!)
    scribe: {
      lo: "M4 12L20 5L32 13L44 5L60 12L52 24L45 26L44 47L32 59L20 47L19 26L12 24Z",
      mid: "M34 12L44 5L60 12L52 24L45 26L44 47L32 59L33 41L42 26Z",
      hi: "M4 12L20 5L32 13L29 25L19 26L12 24ZM20 47L26 39L31 55Z",
      red: "M44 5L60 12L52 24L45 26L41 17ZM25 43H39L36 53H28Z",
      voids: "M11 13L21 10L19 17L12 18ZM53 13L43 10L45 17L52 18ZM21 30L30 33L29 38.5H21ZM43 30L34 33L35 38.5H43ZM27 44H37L35 51H29Z",
      eye: "M22.5 32L29 34V36.5H22.5ZM41.5 32L35 34V36.5H41.5Z",
      spark: "M25 33.5H27.5V35.5H25ZM36.5 33.5H39V35.5H36.5Z",
      wonEye: "M22.5 34.5Q26 37 29 35ZM41.5 34.5Q38 37 35 35Z",
      grow: [
        { lo: "M9 24L4 46L17 42L18 26ZM55 24L60 46L47 42L46 26Z", hi: "M9 24L4 46L17 42L18 26Z", red: "M55 24L60 46L47 42L46 26Z" },
        { lo: "M25 11L32 1L39 11Z", hi: "M25 11L32 1V11Z", red: "M32 1L39 11H32Z" },
        { lo: "M1 12L14 1L24 9L13 52L3 58ZM63 12L50 1L40 9L51 52L61 58Z", hi: "M1 12L14 1L20 9L12 49L3 58Z", red: "M63 12L50 1L44 9L52 49L61 58Z" },
      ],
    },

    // 04. PIET (REBUILT — replaces blocky Basalt)
    // Asymmetric draped Renaissance marble mourning-veil framed by a fractured gothic arch-halo & serene tilted gaze!
    piet: {
      lo: "M35 5Q56 8 58 29L51 32Q51 17 37 13L44 26L44 45L32 58L19 48L9 55L13 27Q15 7 35 5Z",
      mid: "M36 6Q56 8 58 29L51 32Q51 17 37 13L44 26L44 45L32 58L33 42L39 27Z",
      hi: "M35 5Q15 7 13 27L9 55L19 48L22 35L24 19Q28 11 37 12Z",
      red: "M22 36L25 36L23 49L20 46ZM37 36L40 36L40 46L37 48ZM35 5Q51 7 56 20L50 22Q46 13 35 11Z",
      voids: "M42 15Q50 18 51 28L45 28ZM20 28Q25 24 30 29L28 35H20ZM43 28Q38 24 33 29L35 35H43ZM26 44Q32 47 38 44L32 49Z",
      eye: "M21.5 30Q25.5 27.5 29 30.5L27.5 33.5H21.5ZM41.5 30Q37.5 27.5 34 30.5L35.5 33.5H41.5Z",
      spark: "M24 31H27V32.5H24ZM36 31H39V32.5H36Z",
      wonEye: "M21 31.5Q25 35 29 32ZM42 31.5Q38 35 34 32Z",
      grow: [
        { lo: "M5 24Q9 4 28 2L26 9Q13 11 11 26Z", hi: "M5 24Q9 4 28 2L26 9Q13 11 11 26Z" },
        { lo: "M48 33L61 46L44 59L42 47Z", red: "M48 33L61 46L46 58L43 46Z" },
        { lo: "M2 35L7 62L27 62L18 51ZM28 1L36 1L62 21L59 42L51 35L55 21L35 6Z", hi: "M2 35L7 62L25 62L17 51Z", red: "M35 1L62 21L59 42L52 35L55 21L35 6Z" },
      ],
    },

    // 05. HINGE — Porcelain-bone automaton courtier with giant temple wind-up key & hinged jaw
    hinge: {
      lo: "M48 4A7 7 0 0 1 59 15L47 24L45 37L49 46L32 59L15 46L19 37L17 20L32 10L42 16Z",
      mid: "M34 11L42 16L48 4A7 7 0 0 1 59 15L47 24L45 37L49 46L32 59L33 42L41 31Z",
      hi: "M32 10L17 20L19 37L15 46L29 56L24 41L24 23Z",
      red: "M48 4A7 7 0 0 1 59 15L47 24L42 16ZM18 41H46L32 52Z",
      voids: "M51 8A3.5 3.5 0 1 0 56 13A3.5 3.5 0 1 0 51 8ZM20 26L30 29L29 35H20ZM42 26L33 29L34 35H42ZM21 42H43L37 49H27Z",
      eye: "M21.5 28L29 30V33.5H21.5ZM40.5 28L34 30V33.5H40.5Z",
      spark: "M24 30H27V32H24ZM36 30H39V32H36Z",
      wonEye: "M21.5 31Q25 34 29 31.5ZM40.5 31Q37 34 34 31.5Z",
      grow: [
        { lo: "M16 4A7 7 0 0 0 5 15L17 24L22 16Z", hi: "M16 4A7 7 0 0 0 5 15L17 24L22 16Z", voids: "M8 8A3.5 3.5 0 1 0 13 13A3.5 3.5 0 1 0 8 8Z" },
        { lo: "M10 47L4 56L19 61L24 53ZM54 47L60 56L45 61L40 53Z", hi: "M10 47L4 56L19 61L24 53Z", red: "M54 47L60 56L45 61L40 53Z" },
        { lo: "M28 1H36V11H28ZM2 28H16V37H2ZM48 28H62V37H48ZM25 56L32 63L39 56Z", hi: "M28 1H32V11H28ZM2 28H16V37H2Z", red: "M32 1H36V11H32ZM48 28H62V37H48ZM26 57L32 63L38 57Z" },
      ],
    },

    // 06. TATTER — Sharp 3/4 profile midnight bogey-peddler under crooked wide brim, hooked nose & one wicked eye
    tatter: {
      lo: "M41 4L48 21L61 28L47 32L44 47L32 58L22 48L11 45L18 37L11 33L21 26L3 24L25 16Z",
      mid: "M37 12L48 21L61 28L47 32L44 47L32 58L34 42L43 30Z",
      hi: "M41 4L25 16L3 24L27 25L39 17ZM21 26L11 33L18 37L11 45L22 48L24 37Z",
      red: "M41 5L47 21L59 27L37 25L27 17ZM23 45L39 45L32 58Z",
      voids: "M22 29L35.5 27L34.5 36.5L23 35.5ZM22 42L36 43L31 49Z",
      eye: "M24 30.5L33.5 29.5L33 34.5L24.5 34Z",
      spark: "M27.5 31H31V33H27.5Z",
      wonEye: "M24 32.5Q29 35.5 33.5 32Q29 33.5 24 32.5Z",
      grow: [
        { lo: "M41 4L56 1L48 16Z", hi: "M41 4L56 1L47 10Z", red: "M45 9L56 1L48 16Z" },
        { lo: "M15 47L5 58L26 62L27 52ZM45 43L59 54L41 62L39 51Z", hi: "M15 47L5 58L24 60L25 51Z", red: "M45 43L59 54L43 60L40 50Z" },
        { lo: "M2 23L20 11L13 33L1 36ZM48 22L63 26L59 46L45 44Z", hi: "M2 23L20 11L15 24L1 36Z", red: "M48 22L63 26L59 46L47 41Z" },
      ],
    },

    // 07. VOLIT (REBUILT — replaces spinning-top Rostrum)
    // Venomous Lionfish Sovereign: dramatic sweeping asymmetric fan of curved dorsal rays flaring over a fierce deep-sea predator brow & finned cheeks!
    volit: {
      lo: "M17 5L26 20L32 4L38 20L47 5L44 23L61 17L49 32L59 43L43 44L32 58L21 44L5 43L15 32L3 17L20 23Z",
      mid: "M35 20L47 5L44 23L61 17L49 32L59 43L43 44L32 58L33 42L43 32Z",
      hi: "M17 5L26 20L32 4L30 25L20 23L3 17L15 32L5 43L21 44L25 36Z",
      red: "M32 4L38 20L47 5L44 23L32 27L20 23ZM24 44H40L32 58Z",
      voids: "M18 30L30 33.5L28 39.5L18 36.5ZM46 30L34 33.5L36 39.5L46 36.5ZM25 45Q32 50 39 45L32 52Z",
      eye: "M20 32L29 34.5L27.5 38L19.5 36ZM44 32L35 34.5L36.5 38L44.5 36Z",
      spark: "M23 34H26V36H23ZM38 34H41V36H38Z",
      wonEye: "M20 35Q24.5 38 29 36ZM44 35Q39.5 38 35 36Z",
      grow: [
        { lo: "M17 5L9 1L20 15ZM47 5L55 1L44 15Z", hi: "M17 5L9 1L20 15Z", red: "M47 5L55 1L44 15Z" },
        { lo: "M12 43L3 56L22 54ZM52 43L61 56L42 54Z", hi: "M12 43L3 56L22 54Z", red: "M52 43L61 56L42 54Z" },
        { lo: "M1 26L14 29L2 40ZM63 26L50 29L62 40ZM22 55L32 63L42 55Z", hi: "M1 26L14 29L2 40Z", red: "M63 26L50 29L62 40ZM25 56L32 63L39 56Z" },
      ],
    },

    // 08. DARTER — Sleek dragonfly huntress with huge wrap-around compound-eye lobes & swept translucent wings
    darter: {
      lo: "M2 13L21 20Q26 9 32 14Q38 9 43 20L62 13L50 35Q48 47 32 59Q16 47 14 35Z",
      mid: "M34 15Q39 11 43 20L62 13L50 35Q48 47 32 59L33 41L46 31Z",
      hi: "M2 13L21 20Q26 9 32 14L29 29L14 35Q16 45 26 54L23 41Z",
      red: "M26 16L32 12L38 16L32 25ZM25 43L32 59L39 43L32 49Z",
      voids: "M15 23Q22 17 29.5 27Q27.5 38 18 36Q12 31 15 23ZM49 23Q42 17 34.5 27Q36.5 38 46 36Q52 31 49 23ZM27 44L32 53L37 44Z",
      eye: "M17 25Q22.5 20.5 27.5 28Q26 35.5 19.5 34Q15 30 17 25ZM47 25Q41.5 20.5 36.5 28Q38 35.5 44.5 34Q49 30 47 25Z",
      spark: "M21 27L24 25.5L25 29L22 30ZM43 27L40 25.5L39 29L42 30Z",
      wonEye: "M17 29.5Q22.5 34 27.5 29.5ZM47 29.5Q41.5 34 36.5 29.5Z",
      grow: [
        { lo: "M24 14L20 3L31 12ZM40 14L44 3L33 12Z", hi: "M24 14L20 3L31 12Z", red: "M40 14L44 3L33 12Z" },
        { lo: "M14 35L2 44L17 49ZM50 35L62 44L47 49Z", hi: "M14 35L2 44L17 49Z", red: "M50 35L62 44L47 49Z" },
        { lo: "M1 8L19 14L12 24L1 22ZM63 8L45 14L52 24L63 22ZM22 52L32 63L42 52Z", hi: "M1 8L19 14L12 24L1 22Z", red: "M63 8L45 14L52 24L63 22ZM25 54L32 63L39 54Z" },
      ],
    },

    // 09. BROOD — Tiered hive-queen carapace with royal ocellus brow-jewel and curved lower pincers
    brood: {
      lo: "M32 3Q46 9 43 21L53 29L47 41L52 55L38 49L32 58L26 49L12 55L17 41L11 29L21 21Q18 9 32 3Z",
      mid: "M34 5Q45 10 43 21L53 29L47 41L52 55L38 49L32 58L33 41L44 31Z",
      hi: "M32 3Q18 9 21 21L11 29L17 41L12 55L24 47L21 31L29 21Z",
      red: "M23 19L32 14L41 19L45 30L32 27L19 30ZM38 49L52 55L47 41Z",
      voids: "M28 13.5L32 8.5L36 13.5L32 18.5ZM18 29L29.5 33L27.5 39L18 36ZM46 29L34.5 33L36.5 39L46 36ZM26 44H38L32 51Z",
      eye: "M29.5 13.5L32 10.5L34.5 13.5L32 16.5ZM20 31L28 34L26.5 37.5L19.5 35.5ZM44 31L36 34L37.5 37.5L44.5 35.5Z",
      spark: "M23 33.5H26V35.5H23ZM38 33.5H41V35.5H38Z",
      wonEye: "M29 13.5Q32 16 35 13.5ZM20 34Q24 37 28 35ZM44 34Q40 37 36 35Z",
      grow: [
        { lo: "M27 8L32 0L37 8Z", hi: "M27 8L32 0V8Z", red: "M32 0L37 8H32Z" },
        { lo: "M11 27L3 39L14 44ZM53 27L61 39L50 44Z", hi: "M11 27L3 39L14 44Z", red: "M53 27L61 39L50 44Z" },
        { lo: "M18 10L5 18L4 54L14 58L12 31L20 18ZM46 10L59 18L60 54L50 58L52 31L44 18Z", hi: "M18 10L5 18L4 54L12 52L11 28L20 18Z", red: "M46 10L59 18L60 54L52 52L53 28L44 18Z" },
      ],
    },

    // 10. SCORP — Colossal segmented scorpion stinger-tail arching right over an armored brow & wide pincer cheeks
    scorp: {
      lo: "M24 9Q39 -1 52 13Q58 24 47 32L57 42L45 55L32 58L19 55L7 42L18 30L33 27Q44 25 43 16Q39 9 30 13L21 18L19 11Z",
      mid: "M33 27Q44 25 43 16Q44 8 52 13Q58 24 47 32L57 42L45 55L32 58L33 43L46 37Z",
      hi: "M24 9Q35 2 45 7Q38 9 30 13L21 18L19 11ZM7 42L18 30L32 28L26 39L19 55Z",
      red: "M24 9Q39 -1 52 13Q55 20 47 26Q44 14 34 11L21 18L19 11ZM24 46L32 58L40 46L32 50Z",
      voids: "M15 36L28 38L26 45L16 42ZM49 36L36 38L38 45L48 42ZM26 49L32 54.5L38 49Z",
      eye: "M17.5 38L26.5 39.5L25 43L17.5 41ZM46.5 38L37.5 39.5L39 43L46.5 41Z",
      spark: "M20.5 39.5H23.5V41.5H20.5ZM40.5 39.5H43.5V41.5H40.5Z",
      wonEye: "M17.5 40.5Q22 43.5 26.5 41ZM46.5 40.5Q42 43.5 37.5 41Z",
      grow: [
        { lo: "M19 11L11 19L23 18Z", hi: "M19 11L11 19L20 15Z", red: "M19 11L11 19L23 18Z" },
        { lo: "M7 42L1 27L12 22L10 34ZM57 42L63 27L52 22L54 34Z", hi: "M7 42L1 27L12 22L10 34Z", red: "M57 42L63 27L52 22L54 34Z" },
        { lo: "M20 5Q39 -3 58 11Q63 26 53 38L50 31Q56 22 50 12Q38 3 23 9ZM11 50L19 62L32 57L45 62L53 50L43 53L32 57L21 53Z", hi: "M11 50L19 62L32 57L21 53Z", red: "M20 5Q39 -3 58 11Q63 26 53 38L50 31Q56 22 50 12Q38 3 23 9Z" },
      ],
    },

    // 11. RATCHET — Profile mechanical bone-jackal FACING RIGHT with saw-toothed ratchet-cog spine crest & snapping steel jaw
    ratchet: {
      lo: "M49 17L38 16L34 7L26 11L20 5L15 14L6 14L10 24L4 33L13 39L15 55L32 57L40 44L57 43L45 35L57 29Z",
      mid: "M26 11L38 16L49 17L57 29L45 35L57 43L40 44L32 57L29 41L38 28Z",
      hi: "M20 5L15 14L6 14L10 24L4 33L13 39L15 55L24 44L22 25L33 14Z",
      red: "M34 7L26 11L20 5L15 14L27 21L41 19ZM19 42L35 42L32 57L15 55Z",
      voids: "M44 23L30 22L31 30L43 29ZM55 33L36 36L52 41L34 41L31 34Z",
      eye: "M42 24.5L32 24L32.5 28L41.5 27.5Z",
      spark: "M35.5 25H39V27H35.5Z",
      wonEye: "M32 26Q37 29 42 25.5Q37 27 32 26Z",
      grow: [
        { lo: "M38 16L45 7L49 17ZM20 5L14 1L15 14Z", hi: "M20 5L14 1L15 14Z", red: "M38 16L45 7L49 17Z" },
        { lo: "M39 45L53 54L34 57Z", hi: "M39 45L47 51L34 57Z", red: "M42 46L53 54L38 56Z" },
        { lo: "M2 19L11 4L28 1L24 9L14 11L7 26L2 44L14 58L28 62L14 51Z", hi: "M2 19L11 4L28 1L24 9L14 11L7 26Z", red: "M2 27L2 44L14 58L28 62L14 51L8 37Z" },
      ],
    },

    // 12. STEED — Uncanny wooden rocking-horse skull facing right: tall horse-ears, spiked mane, staring eye & curved rocker blade
    steed: {
      lo: "M22 4L30 16L37 6L38 19L58 34L52 43L37 37L34 49Q45 55 55 51L52 57Q32 62 12 57L9 51Q18 54 24 49L15 39L8 31L17 25L10 17L20 15Z",
      mid: "M34 19L38 19L58 34L52 43L37 37L34 49Q45 55 55 51L52 57Q38 61 29 59L30 43L40 31Z",
      hi: "M22 4L30 16L29 29L15 39L8 31L17 25L10 17L20 15ZM9 51Q18 54 24 49L29 59Q18 59 12 57Z",
      red: "M20 15L10 17L17 25L8 31L16 36L24 27ZM37 37L52 43L48 35Z",
      voids: "M30.5 22L42.5 25L39.5 32.5L29.5 29.5ZM37 34.5L54 38.5L49 41.5L36 37.5Z",
      eye: "M32.5 24L40.5 26L38.5 30.5L32 28.5Z",
      spark: "M35 26H38.5V28H35Z",
      wonEye: "M32 26.5Q36 30 40 27Q36 28 32 26.5Z",
      grow: [
        { lo: "M15 15L4 10L12 22ZM11 28L2 34L14 38Z", hi: "M15 15L4 10L12 22Z", red: "M11 28L2 34L14 38Z" },
        { lo: "M28 1H34V16H28Z", hi: "M28 1H31V16H28Z", red: "M31 1H34V16H31Z" },
        { lo: "M3 47Q15 59 32 62Q49 59 61 47L58 56Q45 64 32 64Q19 64 6 56ZM37 6L46 1L41 19Z", hi: "M3 47Q15 59 32 62V64Q19 64 6 56Z", red: "M37 6L46 1L41 19ZM61 47Q49 59 32 62V64Q45 64 58 56Z" },
      ],
    },
  },
}
