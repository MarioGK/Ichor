/**
 * Batch 1 (Pack 3 — 12 New Beings: 6 Human + 6 Monster).
 * Worlds: Sea & Depth, Plague & Surgery, Theatre & Carnival, Knights & Wardens, Insects & Swarm, Machines of Bone.
 */

import type { BeingPack } from "../types.ts"

export const PACK_P3: BeingPack = {
  specs: [
    // 6 HUMAN
    { id: "dredge", name: "Dredge", archetype: "Diving Bell", world: "sea-depth", group: "human", finish: "crimson", mood: "grim", role: "warden", pack: "p3", line: "Bolted abyssal diving dome with a caged porthole; drags sunken bugs back to light." },
    { id: "sutur", name: "Sutur", archetype: "Head-Mirror Surgeon", world: "plague-surgery", group: "human", finish: "silver", mood: "calm", role: "healer", pack: "p3", line: "Cold circular head-mirror above a strapped mouth-veil; cuts clean and stitches tight." },
    { id: "pierrot", name: "Pierrot", archetype: "Moon Clown", world: "theatre-carnival", group: "human", finish: "split", mood: "wise", role: "seer", pack: "p3", line: "Tilted lunar cone-cap and one crimson teardrop; sees the tragedy hidden in quick hacks." },
    { id: "doge", name: "Doge", archetype: "Venetian Bauta", world: "theatre-carnival", group: "human", finish: "crimson", mood: "sly", role: "scout", pack: "p3", line: "Wide tricorn shadow and jutting carnival chin; slips past guards wearing a polite grin." },
    { id: "templar", name: "Templar", archetype: "Cross Greathelm", world: "knights-wardens", group: "human", finish: "silver", mood: "proud", role: "warden", pack: "p3", line: "Flat-crowned iron bucket split by a blazing arterial cross; holds the contract unbroken." },
    { id: "joust", name: "Joust", archetype: "Frog-Mouth Helm", world: "knights-wardens", group: "human", finish: "split", mood: "grim", role: "smith", pack: "p3", line: "Side-thrusting lance-helm and streaming ribbon; drives straight through blocked queues." },
    // 6 MONSTER
    { id: "kraken", name: "Kraken", archetype: "Deep Cephalopod", world: "sea-depth", group: "monster", finish: "crimson", mood: "sly", role: "mason", pack: "p3", line: "Bulbous crimson mantle over coiled lower tentacles; grips six services at once." },
    { id: "angler", name: "Angler", archetype: "Abyssal Lure", world: "sea-depth", group: "monster", finish: "split", mood: "mad", role: "scout", pack: "p3", line: "Gaping needle-toothed abyssal jaw under a hanging blood-lure; baits race conditions." },
    { id: "nautil", name: "Nautil", archetype: "Chambered Shell", world: "sea-depth", group: "monster", finish: "silver", mood: "wise", role: "seer", pack: "p3", line: "Asymmetric spiral shell around a sunken ocean eye; measures deep pressure without panic." },
    { id: "leech", name: "Leech", archetype: "Ringed Lamprey", world: "plague-surgery", group: "monster", finish: "crimson", mood: "mad", role: "healer", pack: "p3", line: "Segmented crimson body and circular toothed sucker; drains stale state until healthy." },
    { id: "pupa", name: "Pupa", archetype: "Split Chrysalis", world: "insects-swarm", group: "monster", finish: "silver", mood: "calm", role: "mason", pack: "p3", line: "Hanging ribbed cocoon cracked cleanly open; emerges refactored and whole." },
    { id: "rivet", name: "Rivet", archetype: "Clockwork Skull", world: "machines-bone", group: "monster", finish: "split", mood: "proud", role: "smith", pack: "p3", line: "Bone jaw hinged to an exposed crimson cogwheel; turns messy scripts into clockwork." },
  ],
  sculpts: {
    // DREDGE — Bolted diving bell helm with round grated porthole viewport & side valve-wheels
    dredge: {
      lo: "M32 7Q49 8 51 25L56 29V41L50 44L53 56H11L14 44L8 41V29L13 25Q15 8 32 7Z",
      mid: "M32 7Q49 8 51 25L56 29V41L50 44L53 56H32V46L44 37V22Z",
      hi: "M32 7Q15 8 13 25L8 29V41L14 44L11 56H27L22 44L20 24Q22 12 32 10Z",
      red: "M16 20Q32 13 48 20L49 45H15Z",
      voids: "M32 20A13 13 0 1 0 32 46A13 13 0 1 0 32 20ZM17 49H22V53H17ZM42 49H47V53H42Z",
      eye: "M23 31A9 9 0 0 1 30 24V31ZM34 24A9 9 0 0 1 41 31H34ZM23 35H30V42A9 9 0 0 1 23 35ZM34 35H41A9 9 0 0 1 34 42Z",
      spark: "M25 27H29V30H25ZM35 27H39V30H35Z",
      wonEye: "M22 33Q32 37 42 33Q32 35 22 33Z",
      grow: [
        { lo: "M27 2H37V9H27Z", hi: "M27 2H32V9H27Z", red: "M32 2H37V9H32Z" },
        { lo: "M3 26H10V44H3ZM54 26H61V44H54Z", hi: "M3 26H10V36H3Z", red: "M54 26H61V44H54Z" },
        { lo: "M4 47L1 61H63L60 47L52 54H12Z", hi: "M4 47L1 61H32V54H12Z", red: "M32 54H52L60 47L63 61H32Z" },
      ],
    },

    // SUTUR — Wide offset circular surgical head-mirror disc above a strapped cloth veil & single cold eye
    sutur: {
      lo: "M22 5A12 12 0 1 1 21.9 5ZM17 24H47L45 47L32 58L19 47Z",
      mid: "M33 24H47L45 47L32 58L35 40Z",
      hi: "M22 5A12 12 0 1 0 22 29A12 12 0 1 0 22 5ZM17 24H33V38L19 47Z",
      red: "M17 38H47L45 47L32 55L19 47ZM22 12A5 5 0 1 0 22 22A5 5 0 1 0 22 12Z",
      voids: "M22 15A2 2 0 1 0 22 19A2 2 0 1 0 22 15ZM20 29L30 31V36L20 35ZM34 31L44 29V35L34 36ZM24 41L27 49H24.5L22 41ZM31 41H33.5V51H31ZM38 41L40 41L37.5 49H35Z",
      eye: "M21.5 30.5L29 32V34.5L21.5 34ZM35 32L42.5 30.5V34L35 34.5Z",
      spark: "M24 32H27V33.5H24ZM37 32H40V33.5H37Z",
      wonEye: "M21.5 33H29V34.5H21.5ZM35 33H42.5V34.5H35Z",
      grow: [
        { lo: "M34 11A9 9 0 1 1 33.9 11Z", hi: "M34 11A9 9 0 1 0 34 29Z", red: "M34 15A5 5 0 1 0 34 25A5 5 0 1 0 34 15Z" },
        { lo: "M6 28L18 24V44L9 41ZM58 28L46 24V44L55 41Z", hi: "M6 28L18 24V38L9 41Z", red: "M58 28L46 24V38L55 41Z" },
        { lo: "M4 17L12 12L17 48L24 62L32 57L40 62L47 48L52 12L60 17L53 56L32 63L11 56Z", hi: "M4 17L12 12L17 48L11 56Z", red: "M60 17L52 12L47 48L53 56Z" },
      ],
    },

    // PIERROT — Tall conical moon-clown cap tilted hard left over a serene teardrop stage mask
    pierrot: {
      lo: "M12 4L47 22L48 41L36 57L22 54L16 37L20 22Z",
      mid: "M33 17L47 22L48 41L36 57L34 40Z",
      hi: "M12 4L34 17L26 26L23 44L34 55L22 54L16 37L20 22Z",
      red: "M12 4L47 22L43 27L19 21ZM24 38L27 42L24 47L21 42Z",
      voids: "M21 30Q25.5 26.5 30 31Q25.5 35.5 21 30ZM35 30Q39.5 26.5 44 31Q39.5 35.5 35 30ZM28 48Q33 45 38 48Q33 52 28 48Z",
      eye: "M22.5 30.5Q25.5 28.5 29 31Q25.5 33.5 22.5 30.5ZM36 30.5Q39.5 28.5 43 31Q39.5 33.5 36 30.5Z",
      spark: "M25 30.5H27V32H25ZM38.5 30.5H40.5V32H38.5Z",
      wonEye: "M22 31.5Q25.5 34.5 29 31.5ZM36 31.5Q39.5 34.5 43 31.5Z",
      grow: [
        { lo: "M5 2L16 5L12 14Z", red: "M5 2L16 5L12 14Z" },
        { lo: "M8 46Q17 57 32 54Q47 57 56 46L51 60Q32 63 13 60Z", hi: "M8 46Q17 57 32 54V61Q19 62 13 60Z", red: "M56 46Q47 57 32 54V61Q45 62 51 60Z" },
        { lo: "M54 6Q44 10 43 22Q54 18 57 31Q63 17 54 6Z", hi: "M54 6Q44 10 43 22Q50 15 54 6Z", red: "M54 6Q63 17 57 31Q54 20 46 21Z" },
      ],
    },

    // DOGE — Wide tricorn Venetian hat + long projecting angular bauta chin-mask + sly cat-slits
    doge: {
      lo: "M4 21L22 9L32 14L42 9L60 21L47 28L44 45L32 60L20 45L17 28Z",
      mid: "M32 14L42 9L60 21L47 28L44 45L32 60L34 40Z",
      hi: "M4 21L22 9L32 14L27 25L17 28ZM19 36L32 41V60L20 45Z",
      red: "M17 26H47L45 43L32 55L19 43Z",
      voids: "M18 30L30 33.5L27 38L19 35.5ZM46 30L34 33.5L37 38L45 35.5Z",
      eye: "M20 31.5L29 34L27 36.5L20.5 34.5ZM44 31.5L35 34L37 36.5L43.5 34.5Z",
      spark: "M24 33.5H27V35H24ZM37 33.5H40V35H37Z",
      wonEye: "M20 33.5Q24.5 36.5 29 34.5ZM44 33.5Q39.5 36.5 35 34.5Z",
      grow: [
        { lo: "M19 10L25 2L32 13L39 2L45 10Z", hi: "M19 10L25 2L32 13Z", red: "M32 13L39 2L45 10Z" },
        { lo: "M6 25L1 36L17 44L18 31ZM58 25L63 36L47 44L46 31Z", hi: "M6 25L1 36L17 44L17 31Z", red: "M58 25L63 36L47 44L47 31Z" },
        { lo: "M4 18Q15 2 32 2Q49 2 60 18L55 21Q45 9 32 9Q19 9 9 21ZM16 47L9 61L28 60ZM48 47L55 61L36 60Z", hi: "M16 47L9 61L28 60Z", red: "M48 47L55 61L36 60Z" },
      ],
    },

    // TEMPLAR — Flat-topped bucket greathelm split by a bold arterial cross spanning brow to chin
    templar: {
      lo: "M14 10H50L52 46L32 58L12 46Z",
      mid: "M35 10H50L52 46L32 58V44L44 38V24H35Z",
      hi: "M14 10H30V24H14ZM13 35H29V54L12 46Z",
      red: "M29 10H35V57H29ZM13 24H51V36H13Z",
      voids: "M16 26.5H29V33.5H16ZM35 26.5H48V33.5H35ZM20 41H25V47H20ZM39 41H44V47H39Z",
      eye: "M18 28.5H28V31.5H18ZM36 28.5H46V31.5H36Z",
      spark: "M21 29.3H25V30.7H21ZM39 29.3H43V30.7H39Z",
      wonEye: "M18 30H28V31.5H18ZM36 30H46V31.5H36Z",
      grow: [
        { lo: "M28 2H36V11H28ZM22 5H42V8.5H22Z", red: "M28 2H36V11H28ZM22 5H42V8.5H22Z" },
        { lo: "M4 22L13 13V47L6 41ZM60 22L51 13V47L58 41Z", hi: "M4 22L13 13V41L6 41Z", red: "M60 22L51 13V41L58 41Z" },
        { lo: "M2 10L12 4L14 50L22 62H42L50 50L52 4L62 10L57 54L44 63H20L7 54Z", hi: "M2 10L12 4L14 50L7 54Z", red: "M62 10L52 4L50 50L57 54Z" },
      ],
    },

    // JOUST — Dramatic side-pointing frog-mouth jousting lance-helm jutting sharply right + streaming crest
    joust: {
      lo: "M16 14Q27 8 42 15L59 24L45 31L54 41L36 57L14 51L17 31L6 20Z",
      mid: "M32 14L42 15L59 24L45 31L54 41L36 57L31 40L40 27Z",
      hi: "M16 14Q27 8 42 15L34 25L17 31L14 51L28 53L31 37L46 31L59 24Z",
      red: "M6 20L19 14L23 23L11 29ZM31 35L53 40L36 57L27 48Z",
      voids: "M24 22L54 23.5L44 30L23 29Z",
      eye: "M27 24L48 25L43 28.5L26.5 27.5Z",
      spark: "M34 25.5H43V27H34Z",
      wonEye: "M27 26.5H45V28H27Z",
      grow: [
        { lo: "M2 12L19 13L12 24Z", red: "M2 12L19 13L12 24Z" },
        { lo: "M36 22L63 23L47 32ZM13 50L8 62L36 61L36 56Z", hi: "M36 22L63 23L47 26Z", red: "M13 50L8 62L36 61L36 56Z" },
        { lo: "M1 6Q16 3 34 11L25 18Q12 13 3 22ZM3 28L16 30L10 47L2 41Z", red: "M1 6Q16 3 34 11L25 18Q12 13 3 22ZM3 28L16 30L10 47L2 41Z" },
      ],
    },

    // KRAKEN — Bulbous domed crimson cephalopod mantle over coiled sweeping lower tentacles
    kraken: {
      lo: "M32 5Q51 8 49 27L46 37Q58 41 58 53Q51 60 44 52L41 44L38 59L32 49L26 59L23 44L20 52Q13 60 6 53Q6 41 18 37L15 27Q13 8 32 5Z",
      mid: "M32 5Q51 8 49 27L46 37Q58 41 58 53Q51 60 44 52L39 40L42 22Z",
      hi: "M32 5Q13 8 15 27L24 25Q22 12 32 9ZM6 53Q6 41 18 37L22 44L14 55Z",
      red: "M17 20Q32 11 47 20L45 39L32 45L19 39Z",
      voids: "M18 28L30 32.5L28 38.5L18 35.5ZM46 28L34 32.5L36 38.5L46 35.5Z",
      eye: "M20 30L29 33.5L27.5 37L20 34.5ZM44 30L35 33.5L36.5 37L44 34.5Z",
      spark: "M21.5 32.5H27.5V34H21.5ZM36.5 32.5H42.5V34H36.5Z",
      wonEye: "M20 33.5Q24.5 36.5 29 34.5ZM44 33.5Q39.5 36.5 35 34.5Z",
      grow: [
        { lo: "M14 23L4 17L12 33ZM50 23L60 17L52 33Z", hi: "M14 23L4 17L12 33Z", red: "M50 23L60 17L52 33Z" },
        { lo: "M11 54Q2 62 3 47L11 45ZM53 54Q62 62 61 47L53 45ZM29 52L32 63L35 52Z", hi: "M11 54Q2 62 3 47L11 45Z", red: "M53 54Q62 62 61 47L53 45ZM29 52L32 63L35 52Z" },
        { lo: "M2 31Q2 12 18 5L14 19Q8 25 8 36ZM62 31Q62 12 46 5L50 19Q56 25 56 36Z", hi: "M2 31Q2 12 18 5L14 19Q8 25 8 36Z", red: "M62 31Q62 12 46 5L50 19Q56 25 56 36Z" },
      ],
    },

    // ANGLER — Gaping abyssal tooth-filled jaw beneath a curved forehead fishing-stalk & glowing blood lure
    angler: {
      lo: "M32 3Q46 3 48 16L44 17Q43 8 34 8L37 18L54 27L51 47L32 58L13 47L10 27L27 18L29 8Q22 8 22 15L16 14Q18 3 32 3Z",
      mid: "M33 18L54 27L51 47L32 58L36 42L46 30Z",
      hi: "M10 27L27 18L33 18L26 30L13 47ZM22 15Q22 8 32 8V4Q18 4 16 14Z",
      red: "M32 9L37 16L32 23L27 16ZM15 39H49L45 48L32 55L19 48Z",
      voids: "M14 29L24 27L25 35L15 34ZM50 29L40 27L39 35L49 34ZM17 40L21 48L24 41L28 50L32 41L36 50L40 41L43 48L47 40L44 53H20Z",
      eye: "M16 30L23 28.5L23.5 33.5L16.5 33ZM48 30L41 28.5L40.5 33.5L47.5 33Z",
      spark: "M19 30.5H21.5V32.5H19ZM42.5 30.5H45V32.5H42.5ZM31 14H33V18H31Z",
      wonEye: "M16 32H23.5V33.5H16ZM40.5 32H48V33.5H40.5Z",
      grow: [
        { lo: "M32 1L39 10L32 19L25 10Z", red: "M32 1L39 10L32 19L25 10Z", spark: "M30.5 10L32 6L33.5 10L32 14Z" },
        { lo: "M4 25L12 27L11 45L4 39ZM60 25L52 27L53 45L60 39Z", hi: "M4 25L12 27L11 45L4 39Z", red: "M60 25L52 27L53 45L60 39Z" },
        { lo: "M14 48L10 62L24 55L32 63L40 55L54 62L50 48Z", hi: "M14 48L10 62L24 55L20 49Z", red: "M50 48L54 62L40 55L44 49Z" },
      ],
    },

    // NAUTIL — Asymmetric spiral chambered nautilus shell coiling tightly around a deep hooded ocean eye
    nautil: {
      lo: "M34 6Q57 8 56 32Q55 54 32 57Q11 56 9 36Q8 21 21 16L13 28L12 43L27 49Q39 48 41 34Q41 21 29 20Q21 20 20 28L15 24Q18 6 34 6Z",
      mid: "M34 6Q57 8 56 32Q55 54 32 57L36 46Q48 42 48 28Q47 14 34 12Z",
      hi: "M34 6Q18 6 15 24L22 22Q24 13 35 12ZM12 43L27 49L25 56Q11 54 9 36Z",
      red: "M42 12L49 18L43 24L38 17ZM48 29L55 32L51 41L44 37ZM36 46L41 54L30 56L29 48Z",
      voids: "M14 27L35 23L38 41L16 44Z",
      eye: "M18 33Q27 25 35 33Q27 41 18 33Z",
      spark: "M25 33L27 29.5L29 33L27 36.5Z",
      wonEye: "M18 33.5Q27 37.5 35 33.5Q27 35.5 18 33.5Z",
      grow: [
        { lo: "M5 31L14 27L13 42L4 40Z", hi: "M5 31L14 27L13 36L4 36Z", red: "M4 36L13 36L13 42L4 40Z" },
        { lo: "M35 1L48 6L43 13L33 7ZM58 20L63 34L54 36L54 24Z", hi: "M35 1L48 6L43 13L33 7Z", red: "M58 20L63 34L54 36L54 24Z" },
        { lo: "M6 45L2 58L21 57L14 48ZM39 55L55 61L59 44L49 48Z", hi: "M6 45L2 58L21 57L14 48Z", red: "M39 55L55 61L59 44L49 48Z" },
      ],
    },

    // LEECH — Tall ring-segmented lamprey body with a wide circular toothed sucker maw below pale eyes
    leech: {
      lo: "M32 5Q46 6 47 22L44 35L49 47Q46 59 32 59Q18 59 15 47L20 35L17 22Q18 6 32 5Z",
      mid: "M32 5Q46 6 47 22L44 35L49 47Q46 59 32 59V48L41 36Z",
      hi: "M32 5Q18 6 17 22L28 20Q25 10 32 8ZM15 47L22 36L25 49L21 56Z",
      red: "M18 16H46V21H18ZM19 25H45V30H19ZM17 44Q32 37 47 44Q46 57 32 58Q18 57 17 44Z",
      voids: "M21 21H28V26H21ZM36 21H43V26H36ZM32 41A8 8 0 1 0 32 57A8 8 0 1 0 32 41Z",
      eye: "M22 22H27V25H22ZM37 22H42V25H37ZM32 45L35 49L32 53L29 49Z",
      spark: "M24 22.8H25.5V24.2H24ZM38.5 22.8H40V24.2H38.5Z",
      wonEye: "M22 23.5H27V25H22ZM37 23.5H42V25H37Z",
      grow: [
        { lo: "M11 45L17 39V54L10 52ZM53 45L47 39V54L54 52Z", hi: "M11 45L17 39V54L10 52Z", red: "M53 45L47 39V54L54 52Z" },
        { lo: "M11 19L18 12V28L10 26ZM53 19L46 12V28L54 26Z", hi: "M11 19L18 12V28L10 26Z", red: "M53 19L46 12V28L54 26Z" },
        { lo: "M19 6L10 1L14 14ZM45 6L54 1L50 14ZM8 55L18 63H46L56 55L47 52H17Z", hi: "M19 6L10 1L14 14Z", red: "M45 6L54 1L50 14ZM18 57H46L42 63H22Z" },
      ],
    },

    // PUPA — Hanging ribbed chrysalis-cocoon split cleanly open down the upper shell to reveal luminous eyes
    pupa: {
      lo: "M30 4H34V11L46 21L49 38L39 58H25L15 38L18 21L30 11Z",
      mid: "M34 11L46 21L49 38L39 58H32V42L41 34Z",
      hi: "M30 4H34V11L18 21L15 38L25 58H31L23 39L26 22Z",
      red: "M22 41H42L40 46H24ZM25 50H39L37 55H27Z",
      voids: "M32 14L44 26L41 39L32 36L23 39L20 26Z",
      eye: "M23 28.5Q27 24.5 30.5 29.5Q27 34.5 23 28.5ZM41 28.5Q37 24.5 33.5 29.5Q37 34.5 41 28.5Z",
      spark: "M26 28.5H28.5V30.5H26ZM35.5 28.5H38V30.5H35.5Z",
      wonEye: "M23 30Q27 33 30.5 30ZM41 30Q37 33 33.5 30Z",
      grow: [
        { lo: "M18 21L9 14L15 33ZM46 21L55 14L49 33Z", hi: "M18 21L9 14L15 33Z", red: "M46 21L55 14L49 33Z" },
        { lo: "M15 33L4 28L9 47L19 48ZM49 33L60 28L55 47L45 48Z", hi: "M15 33L4 28L9 47L19 48Z", red: "M49 33L60 28L55 47L45 48Z" },
        { lo: "M18 20Q4 4 2 22Q4 41 16 47ZM46 20Q60 4 62 22Q60 41 48 47Z", hi: "M18 20Q4 4 2 22Q8 32 16 35Z", red: "M46 20Q60 4 62 22Q56 32 48 35Z" },
      ],
    },

    // RIVET — Hinged bone-and-iron skull with an exposed toothed crimson clockwork cogwheel on the left temple
    rivet: {
      lo: "M12 10H18L20 14L26 10L44 13L50 25L48 41L40 56H24L18 44L14 35L7 33V27L11 24L8 18L13 15Z",
      mid: "M34 11L44 13L50 25L48 41L40 56H32V42L43 34Z",
      hi: "M26 10L34 11L32 27L21 31L20 45L28 56H24L18 44L16 29Z",
      red: "M16 11L20 14L23 19L20 26L15 31L9 29L8 23L11 16Z",
      voids: "M15 21A3 3 0 1 0 15 27A3 3 0 1 0 15 21ZM23 28H32V36H23ZM36 27L46 29L44 36H36ZM25 44H41V49H25Z",
      eye: "M24.5 29.5H30.5V34.5H24.5ZM37.5 29L44.5 30.5L43.5 34.5H37.5Z",
      spark: "M26.5 31H28.5V33H26.5ZM40 31H42V33H40Z",
      wonEye: "M24.5 32H30.5V33.5H24.5ZM37.5 32H44V33.5H37.5Z",
      grow: [
        { lo: "M47 12L53 8L57 14L53 20L58 26L52 31L48 25Z", red: "M47 12L53 8L57 14L53 20L58 26L52 31L48 25Z" },
        { lo: "M17 44L11 54L19 62L25 55ZM47 44L53 54L45 62L39 55Z", hi: "M17 44L11 54L19 62L25 55Z", red: "M47 44L53 54L45 62L39 55Z" },
        { lo: "M26 2H38V11H26ZM16 5H24L22 12L14 9ZM40 5H48L50 12L42 12Z", hi: "M26 2H32V11H26ZM16 5H24L22 12L14 9Z", red: "M32 2H38V11H32ZM40 5H48L50 12L42 12Z" },
      ],
    },
  },
}
