/**
 * Core Pack 1 (12 Human / Masked Beings) — lazy-loaded chunk.
 * Includes the 4 repaired Round-2 masks (Kabuto, Quarry, Baba) and bespoke Lv 5/10/20 growth for every being.
 */

import type { BeingPack } from "../types.ts"
import sable from "../portraits/sable.png" with { type: "dataurl" }
import vesper from "../portraits/vesper.png" with { type: "dataurl" }
import cowl from "../portraits/cowl.png" with { type: "dataurl" }
import kabuto from "../portraits/kabuto.png" with { type: "dataurl" }
import kestrel from "../portraits/kestrel.png" with { type: "dataurl" }
import corvus from "../portraits/corvus.png" with { type: "dataurl" }
import trick from "../portraits/trick.png" with { type: "dataurl" }
import ash from "../portraits/ash.png" with { type: "dataurl" }
import baba from "../portraits/baba.png" with { type: "dataurl" }
import porcelain from "../portraits/porcelain.png" with { type: "dataurl" }

export const PACK_P1: BeingPack = {
  portraits: { sable, vesper, cowl, kabuto, kestrel, corvus, trick, ash, baba, porcelain },
  specs: [
    { id: "sable", name: "Sable", archetype: "Warrior Mask", world: "knights-wardens", group: "human", finish: "split", mood: "proud", role: "smith", pack: "p1", line: "Burned-steel visor and ember cheek-plates; turns rough specs into tempered iron." },
    { id: "vesper", name: "Vesper", archetype: "Blood Queen", world: "kings-queens", group: "human", finish: "split", mood: "proud", role: "mason", pack: "p1", line: "Cathedral spires over a weeping ivory mask; builds monuments that outlive every rewrite." },
    { id: "cowl", name: "Cowl", archetype: "Crimson Monk", world: "monks-prophets", group: "human", finish: "crimson", mood: "calm", role: "healer", pack: "p1", line: "Stitched veil inside a blood-lined shroud; mends broken flows without a sound." },
    { id: "kabuto", name: "Kabuto", archetype: "Crescent Samurai", world: "knights-wardens", group: "human", finish: "crimson", mood: "proud", role: "smith", pack: "p1", line: "Swept lunar crest over lacquered iron and fanged menpo; cuts bloat on the first strike." },
    { id: "kestrel", name: "Kestrel", archetype: "Gladiator", world: "knights-wardens", group: "human", finish: "silver", mood: "sly", role: "warden", pack: "p1", line: "Sweeping arena plume over a barred visor; tests every guard before the Angel arrives." },
    { id: "corvus", name: "Corvus", archetype: "Plague Doctor", world: "plague-surgery", group: "human", finish: "split", mood: "wise", role: "healer", pack: "p1", line: "Side-turned crimson beak and single lens; isolates rot before it spreads." },
    { id: "trick", name: "Trick", archetype: "Split Jester", world: "theatre-carnival", group: "human", finish: "split", mood: "mad", role: "scout", pack: "p1", line: "Crooked bells and a split grinning mask; laughs loudest when edge cases snap." },
    { id: "ash", name: "Ash", archetype: "Blind Prophet", world: "monks-prophets", group: "human", finish: "silver", mood: "wise", role: "seer", pack: "p1", line: "Bandaged eyes beneath a giant third sight; names the hidden failure before tests run." },
    { id: "baba", name: "Baba", archetype: "Veiled Crone", world: "monks-prophets", group: "human", finish: "crimson", mood: "sly", role: "seer", pack: "p1", line: "Parted widow-shroud and one huge ancient eye; remembers every old bug by name." },
    { id: "porcelain", name: "Porcelain", archetype: "Cracked Mask", world: "childrens-fears", group: "human", finish: "silver", mood: "calm", role: "healer", pack: "p1", line: "Smooth alabaster split by one arterial fault; heals fractures from the inside out." },
    { id: "bastion", name: "Bastion", archetype: "Gate Warden", world: "knights-wardens", group: "human", finish: "silver", mood: "grim", role: "warden", pack: "p1", line: "Battlement brow and portcullis mouth; locks the gate against regressions." },
    { id: "quarry", name: "Quarry", archetype: "Ruined Monolith", world: "stone-ruin", group: "human", finish: "silver", mood: "calm", role: "mason", pack: "p1", line: "Fractured temple-stone mask cleaved by an arterial fault; lays foundations that outlast storms." },
  ],
  sculpts: {
    // 01. SABLE — Lv5: forged crest-fin rises + visor ember widens; Lv10: swept gorget beak-plates; Lv20: blazing winged war-crest
    sable: {
      lo: "M32 6L44 15L53 26L50 38L44 46L32 58L20 46L14 38L11 26L20 15Z",
      mid: "M32 6L44 15L51 26L36 27L32 22ZM20 46L27 40L32 45L40 40L32 58Z",
      hi: "M32 6L20 15L11 26L25 27L32 22ZM14 36L28 38L31 55L20 46Z",
      red: "M35 38L50 36L44 46L34 54Z",
      voids: "M15 26.5L32 24.5L49 26.5L46 35.5L32 33.5L18 35.5ZM29.5 42L32 50L34.5 42Z",
      eye: "M18 28.5L32 27L46 28.5L44 33L32 31.5L20 33Z",
      spark: "M22 29.5L32 28.5L42 29.5L41 31L32 30.2L23 31Z",
      wonEye: "M19 30Q32 33 45 30Q32 31.5 19 30Z",
      grow: [
        { lo: "M28 11L32 1L36 11Z", hi: "M28 11L32 1V11Z", red: "M32 2L35.5 11H32Z" },
        { lo: "M14 41L6 49L18 59L24 52ZM50 41L58 49L46 59L40 52Z", hi: "M14 41L6 49L18 59L21 50Z", red: "M48 44L56 49L46 58L42 52Z" },
        { lo: "M18 15L4 7L10 24L17 22ZM46 15L60 7L54 24L47 22Z", hi: "M18 15L4 7L10 24L15 20Z", red: "M46 15L60 7L54 24L49 20Z" },
      ],
    },

    // 02. VESPER — Lv5: crown spires soar + deeper tears; Lv10: cathedral flying buttresses rise; Lv20: full gothic cathedral facade behind her
    vesper: {
      lo: "M32 4L36 16L43 8L46 21L52 15L49 28L44 43L32 55L20 43L15 28L12 15L18 21L21 8L28 16Z",
      mid: "M22 31L32 27L44 31L44 43L32 55L32 44L39 39Z",
      hi: "M20 29L32 26L36 31L32 45L26 50L20 43Z",
      red: "M32 4L36 16L43 8L46 21L52 15L49 28L32 25L15 28L12 15L18 21L21 8L28 16ZM23.5 37L26 37L25 46L23 44ZM38 37L40.5 37L41 44L39 46Z",
      voids: "M21.5 34L26 32L29.5 35L25.5 37.5ZM42.5 34L38 32L34.5 35L38.5 37.5Z",
      eye: "M22.5 34L26 32.8L29 35L25.5 36.5ZM41.5 34L38 32.8L35 35L38.5 36.5Z",
      spark: "M25 34.5H27V35.5H25ZM37 34.5H39V35.5H37Z",
      wonEye: "M22 34.5Q25.5 37.5 29 34.5Q25.5 36 22 34.5ZM42 34.5Q38.5 37.5 35 34.5Q38.5 36 42 34.5Z",
      grow: [
        { lo: "M29 12L32 1L35 12Z", red: "M29 12L32 1L35 12ZM22.5 44L25.5 44L24.5 52L22 49ZM38.5 44L41.5 44L42 49L39.5 52Z" },
        { lo: "M7 28L11 9L16 25V46L10 42ZM57 28L53 9L48 25V46L54 42Z", hi: "M7 28L11 9L14 25V42L10 42Z", red: "M53 9L57 28L54 42L50 38Z" },
        { lo: "M3 46L6 16L13 28V57L24 61H40L51 57V28L58 16L61 46L52 61H12Z", hi: "M3 46L6 16L11 28V56L24 61H12Z", red: "M27 53L32 48L37 53L32 61Z" },
      ],
    },

    // 03. COWL — Lv5: tall hood point rises + scarlet rosary collar; Lv10: inner cathedral arch glows red; Lv20: sweeping priestly shroud wings
    cowl: {
      lo: "M32 5Q44 14 47 29L49 54L39 58L32 54L25 58L15 54L17 29Q20 14 32 5Z",
      mid: "M32 5Q42 14 45 29L46 52L41 55L42 29Q39 17 32 11Z",
      hi: "M32 5Q20 14 17 29L15 54L21 56L22 29Q24 17 32 11Z",
      red: "M32 12Q40 19 42 31L40 50L32 47L24 50L22 31Q24 19 32 12Z",
      voids: "M32 17Q38.5 23 39.5 33L38 41H26L24.5 33Q25.5 23 32 17ZM25 44H28V47H25ZM30.5 44H33.5V47H30.5ZM36 44H39V47H36Z",
      eye: "M25 31Q28 35.5 31 32Q28 33.5 25 31ZM39 31Q36 35.5 33 32Q36 33.5 39 31Z",
      spark: "M27 32.5H29.5V34H27ZM34.5 32.5H37V34H34.5Z",
      wonEye: "M25 32Q28 34.5 31 32ZM39 32Q36 34.5 33 32Z",
      grow: [
        { lo: "M28 9L32 1L36 9Z", hi: "M28 9L32 1V9Z", red: "M25 53L32 59L39 53L32 55Z" },
        { lo: "M15 36Q8 45 7 58L18 60L20 50ZM49 36Q56 45 57 58L46 60L44 50Z", hi: "M15 36Q8 45 7 58L14 59L16 45Z", red: "M49 36Q56 45 57 58L48 59L47 45Z" },
        { lo: "M32 2Q54 10 59 35L56 61L45 56Q52 34 45 14ZM32 2Q10 10 5 35L8 61L19 56Q12 34 19 14Z", hi: "M32 2Q10 10 5 35L8 61L13 56Q10 34 17 14Z", red: "M32 2Q54 10 59 35L56 61L51 56Q54 34 47 14Z" },
      ],
    },

    // 04. KABUTO (REPAIRED — no longer reads as a robot!)
    // Dramatic sweeping silver crescent maedate over domed crimson war-helm, curved shikoro wings, fierce curved eye-slits & fanged menpo.
    kabuto: {
      lo: "M11 4Q17 20 32 19Q47 20 53 4Q53 19 44 24L57 35L51 47L43 45L40 55L32 58L24 55L21 45L13 47L7 35L20 24Q11 19 11 4Z",
      mid: "M32 19Q45 20 53 4Q53 19 44 24L57 35L51 47L43 45L40 55L32 58L35 42L44 31Z",
      hi: "M11 4Q17 20 32 19L30 25L18 25Q11 19 11 4ZM7 35L20 24L27 29L13 47ZM22 45L32 47V58L24 55Z",
      red: "M20 24L32 21L44 24L48 35L42 45L32 54L22 45L16 35Z",
      voids: "M17 31.5Q23 29 30 34L27 38Q21 36 17 31.5ZM47 31.5Q41 29 34 34L37 38Q43 36 47 31.5ZM23 44L32 48L41 44L38 52L32 50L26 52Z",
      eye: "M19 32.5Q24 31 29 34.5L26.5 37Q22 35.5 19 32.5ZM45 32.5Q40 31 35 34.5L37.5 37Q42 35.5 45 32.5Z",
      spark: "M23 33.5L26.5 34.5L24.5 36ZM41 33.5L37.5 34.5L39.5 36Z",
      wonEye: "M19 34Q24 37 29 34.5Q24 35.5 19 34ZM45 34Q40 37 35 34.5Q40 35.5 45 34Z",
      grow: [
        { lo: "M29 18L32 4L35 18Z", hi: "M29 18L32 4V18Z", red: "M32 6L34.5 18H32Z" },
        { lo: "M5 38L2 54L18 59L21 48ZM59 38L62 54L46 59L43 48Z", hi: "M5 38L2 54L16 58L19 48Z", red: "M59 38L62 54L48 58L45 48Z" },
        { lo: "M4 2Q12 22 25 22L22 15Q13 13 4 2ZM60 2Q52 22 39 22L42 15Q51 13 60 2Z", hi: "M4 2Q12 22 25 22L22 15Q13 13 4 2Z", red: "M60 2Q52 22 39 22L42 15Q51 13 60 2Z" },
      ],
    },

    // 05. KESTREL — Lv5: arena plume sweeps taller & blazes red; Lv10: scarred cheek-blade & gorget; Lv20: double feathered champion crest
    kestrel: {
      lo: "M22 8Q39 5 49 16L44 21L49 32L45 48L32 57L18 47L14 31L19 19Z",
      mid: "M35 19L49 32L45 48L32 57L35 42L42 33Z",
      hi: "M19 19L33 17L38 25L27 29L14 31ZM16 37L28 40L31 55L18 47Z",
      red: "M22 8Q39 5 49 16L43 20Q36 12 24 14Z",
      voids: "M18 28.5L29 30.5L28 36.5L18 35ZM46 27L35 30.5L36 36L46 34ZM23 42H26V50H23ZM28.5 43H31.5V52H28.5ZM34 43H37V52H34ZM39.5 42H42V49H39.5Z",
      eye: "M19.5 30L28 31.5L27 35L19.5 33.5ZM44.5 28.5L36 31.5L37 34.5L44.5 32.5Z",
      spark: "M22.5 32H25.5V33.5H22.5ZM39 31H42V32.5H39Z",
      wonEye: "M19.5 32Q24 35 28 32.5ZM44.5 31Q40 34 36 32Z",
      grow: [
        { lo: "M16 9Q36 0 56 15L49 18Q36 6 20 12Z", red: "M16 9Q36 0 56 15L48 17Q36 7 21 11Z" },
        { lo: "M14 44L8 56L25 61L24 52ZM50 44L56 56L39 61L40 52Z", hi: "M14 44L8 56L25 61L22 52Z" },
        { lo: "M10 15Q34 -2 61 20L53 26Q40 10 17 17Z", hi: "M10 15Q26 3 41 6L34 11Q22 10 15 16Z", red: "M38 5Q52 9 61 20L53 26Q46 15 36 11Z" },
      ],
    },

    // 06. CORVUS — Lv5: hat brim sweeps sharper & beak lengthens; Lv10: swept feather-collar blades; Lv20: full cloak of forged blades fans behind him
    corvus: {
      lo: "M36 9L48 16L58 23L46 26L46 42L37 52L27 45L10 56L13 40L21 28L8 25L24 16Z",
      mid: "M24 16L48 16L58 23L44 26L46 42L37 52L30 43L37 26Z",
      hi: "M36 9L24 16L8 25L29 24L38 19ZM21 28L35 28L31 41L13 40Z",
      red: "M27 39L10 56L13 40L22 36ZM34 11L46 17L42 20L32 15Z",
      voids: "M24 31L33 27.5L39 33L33 39.5L24 37Z",
      eye: "M26.5 32L33 29.5L37 33.5L32.5 37.5L26.5 35.5Z",
      spark: "M31 33L33 31.5L35 33.5L32.5 35.5Z",
      wonEye: "M26.5 33.5Q32 37.5 37 33.5Q32 35.5 26.5 33.5Z",
      grow: [
        { lo: "M36 3L51 15L62 24L48 25L36 11ZM12 43L4 60L21 49Z", hi: "M36 3L24 16L34 13Z", red: "M12 43L4 60L17 50Z" },
        { lo: "M46 27L61 42L44 59L38 51ZM23 48L18 62L36 55Z", hi: "M23 48L18 62L31 55Z", red: "M46 27L61 42L48 53L44 43Z" },
        { lo: "M48 22L63 32L55 48L62 59L40 62L44 45ZM22 15L3 20L10 34L2 46L14 42Z", hi: "M22 15L3 20L10 34L17 26Z", red: "M48 22L63 32L55 48L47 38Z" },
      ],
    },

    // 07. TRICK — Lv5: third crooked jester horn erupts + wider grin; Lv10: four curving bells + jester ruff; Lv20: a SECOND laughing split face rises beside his shoulder
    trick: {
      lo: "M8 14Q15 5 28 16L36 16Q52 9 57 25L50 28Q46 21 43 24L45 41L32 56L19 41L21 25Q15 18 11 22Z",
      mid: "M21 25L32 17L32 56L19 41Z",
      hi: "M8 14Q15 5 28 16L32 17L24 27L22 40L32 54L19 41L21 25Q15 18 11 22Z",
      red: "M32 16Q52 9 57 25L50 28Q46 21 43 24L45 41L32 56Z",
      voids: "M21 30L26.5 26L30.5 32L25.5 37.5ZM34 31.5L43 29.5L42 35L34.5 35ZM23.5 41.5Q32 49 40.5 41.5L38 47.5Q32 52 26 47.5Z",
      eye: "M22.5 30.5L26.5 27.5L29.5 32L25.5 36ZM35.5 32L41.5 30.5L41 33.5L35.5 34Z",
      spark: "M25 31.5L26.5 30L28 31.5L26.5 33Z",
      wonEye: "M22.5 32.5Q26 29.5 29.5 32.5ZM35.5 32.5Q38.5 30 41.5 32.5Z",
      grow: [
        { lo: "M26 16Q32 1 42 5Q36 11 36 17Z", hi: "M26 16Q32 1 42 5Q34 9 32 16Z", red: "M32 16Q36 8 42 5Q37 12 36 17Z" },
        { lo: "M12 43L4 55L17 54L23 62L32 55L41 62L47 54L60 55L52 43Z", hi: "M12 43L4 55L17 54L23 62L32 55L21 44Z", red: "M52 43L60 55L47 54L41 62L32 55L43 44Z" },
        { lo: "M2 27Q6 18 19 25L18 46L6 45ZM62 27Q58 18 45 25L46 46L58 45Z", hi: "M2 27Q6 18 19 25L18 46L6 45Z", red: "M62 27Q58 18 45 25L46 46L58 45Z", voids: "M7 31L13 33L9 37ZM8 40Q12 43 16 39L14 43ZM57 31L51 33L55 37ZM56 40Q52 43 48 39L50 43Z", eye: "M8.5 32.5L12 33.5L9.5 35.5ZM55.5 32.5L52 33.5L54.5 35.5Z" },
      ],
    },

    // 08. ASH — Lv5: third eye opens wide + blindfold bleeds; Lv10: radiant brow-fins split open; Lv20: colossal opened third-eye halo crowns the prophet
    ash: {
      lo: "M32 7L44 14L46 39L39 55L32 58L25 55L18 39L20 14Z",
      mid: "M32 7L44 14L45 27L35 28L32 23ZM18 39L46 36L39 55L32 58Z",
      hi: "M32 7L20 14L18 33L29 31L26 19ZM19 36L34 39L32 58L25 55Z",
      red: "M20 31L44 29L45 35L19 37Z",
      voids: "M32 12L38.5 21L32 30L25.5 21ZM20 32.5L44 30.5V33.5L20 35.5Z",
      eye: "M32 14L36.5 21L32 28L27.5 21Z",
      spark: "M31 21L32 16.5L33 21L32 25.5Z",
      wonEye: "M27 21Q32 24.5 37 21Q32 22.5 27 21Z",
      grow: [
        { voids: "M32 9L41 21L32 32L23 21Z", eye: "M32 11.5L38.5 21L32 29.5L25.5 21Z", red: "M23 36L26 36L25 48L22 45ZM38 35L41 35L42 45L39 48Z" },
        { lo: "M19 14L6 10L15 26ZM45 14L58 10L49 26Z", hi: "M19 14L6 10L15 26Z", red: "M45 14L58 10L49 26Z" },
        { lo: "M32 1L49 8L58 24L45 27L42 13L32 8L22 13L19 27L6 24L15 8Z", hi: "M32 1L15 8L6 24L15 24L20 12L32 6Z", red: "M32 1L49 8L58 24L49 24L44 12L32 6Z" },
      ],
    },

    // 09. BABA (REPAIRED — no longer reads as a bird!)
    // Draped crooked widow-shroud framing a shadowed hollow with ONE huge wide peering oracle eye & stitched rune-veil.
    baba: {
      lo: "M31 6Q51 11 54 29L49 48L36 58L20 55L10 42L12 22Q16 9 31 6Z",
      mid: "M31 6Q49 12 52 29L47 47L36 58L38 42L44 26Q41 13 31 10Z",
      hi: "M31 6Q16 9 12 22L10 42L20 55L22 42L18 25Q21 12 31 10Z",
      red: "M22 14Q41 14 45 29L41 47L26 51L17 39L18 23Z",
      voids: "M19 23Q32 15 44 24Q42 38 31 40Q20 38 19 23ZM23 44H28V48H23ZM31 45H36V49H31ZM38 43H42V47H38Z",
      eye: "M22 28Q31.5 21 41 28Q31.5 36.5 22 28Z",
      spark: "M29.5 28L31.5 24.5L33.5 28L31.5 31.5Z",
      wonEye: "M22 28.5Q31.5 33 41 28.5Q31.5 30.5 22 28.5Z",
      grow: [
        { lo: "M23 9L14 2L29 7Z", hi: "M23 9L14 2L29 7Z", red: "M30 37L33 37L34 52L29 50Z" },
        { lo: "M11 38L4 54L18 61L22 52ZM51 41L59 54L42 61L38 52Z", hi: "M11 38L4 54L18 61L18 49Z", red: "M51 41L59 54L42 61L43 49Z" },
        { lo: "M7 17Q18 0 36 2Q54 5 60 24L53 26Q47 10 32 9Q18 9 12 22Z", hi: "M7 17Q18 0 36 2L31 8Q19 8 12 20Z", red: "M36 2Q54 5 60 24L53 26Q47 11 33 8Z" },
      ],
    },

    // 10. PORCELAIN — Lv5: crack branches wider across face; Lv10: shattered shards lift off right temple; Lv20: blazing blood-vein bloom breaks out behind the doll mask
    porcelain: {
      lo: "M32 12Q46 13 48 29Q48 47 32 56Q16 47 16 29Q18 13 32 12Z",
      mid: "M36 13Q46 15 48 29Q48 47 32 56Q40 44 41 29Q41 19 36 13Z",
      hi: "M32 12Q18 13 16 29Q16 43 26 51Q22 39 24 27Q26 17 34 13Z",
      red: "M42 15L36 26L41 31L34 40L37 51L33 44L30 38L37 30L33 25L39 14Z",
      voids: "M20.5 31.5Q25 27.5 29.5 31.5Q25 36.5 20.5 31.5ZM35 30L44 27.5L43 37L34.5 35.5Z",
      eye: "M22 31.5Q25 29 28.5 31.5Q25 34.5 22 31.5ZM36 31L42.5 29.5L41.5 35.5L35.5 34Z",
      spark: "M24.5 31.5H26.5V33H24.5ZM38.5 31.5L40.5 31V33.5L38.5 33Z",
      wonEye: "M21.5 32Q25 35 29 32ZM35.5 32Q39 35 42.5 32Z",
      grow: [
        { lo: "M42 14L50 6L46 18Z", hi: "M42 14L50 6L46 18Z", red: "M38 14L46 8L41 17ZM24 36L26 36L25 46L23 44Z" },
        { lo: "M48 20L58 14L55 29L48 28ZM16 20L8 12L12 27Z", hi: "M16 20L8 12L12 27Z", red: "M48 20L58 14L55 29L48 28Z" },
        { lo: "M32 3L41 13L57 9L52 25L61 36L49 45L45 60L32 54L19 60L15 45L3 36L12 25L7 9L23 13Z", hi: "M32 3L23 13L7 9L12 25L3 36L15 41L16 27L22 14Z", red: "M32 3L41 13L57 9L52 25L61 36L49 45L45 60L32 54L46 43L48 27L42 14Z" },
      ],
    },

    // 11. BASTION — Lv5: fortress battlements rise taller; Lv10: flanking citadel towers rise on both sides; Lv20: full iron fortress gate-arch & blazing portcullis
    bastion: {
      lo: "M13 13H22V17H28V13H36V17H42V13H51V43L43 55H21L13 43Z",
      mid: "M34 13H36V17H42V13H51V43L43 55H33V39L44 36V23H34Z",
      hi: "M13 13H22V17H28V13H34V24L18 26V43L23 53L13 43Z",
      red: "M21 39H43V51H21Z",
      voids: "M17 26L30 29L29 35H17ZM47 26L34 29L35 35H47ZM21 40H24.5V51H21ZM27.5 40H30.5V52H27.5ZM33.5 40H36.5V52H33.5ZM39.5 40H43V51H39.5Z",
      eye: "M18.5 28L29 30.5L28 33.5H18.5ZM45.5 28L35 30.5L36 33.5H45.5Z",
      spark: "M22 30.5H26V32H22ZM38 30.5H42V32H38Z",
      wonEye: "M18.5 31H29V33H18.5ZM35 31H45.5V33H35Z",
      grow: [
        { lo: "M27 5H37V14H27Z", hi: "M27 5H33V14H27Z", red: "M30.5 7H33.5V13H30.5Z" },
        { lo: "M5 10H13V45L19 56H10L5 45ZM51 10H59V45L54 56H45L51 45Z", hi: "M5 10H13V45L10 56L5 45Z", red: "M51 10H59V17H51ZM5 10H13V17H5Z" },
        { lo: "M3 5H11V11H16V5H24V11H28V3H36V11H40V5H48V11H53V5H61V52L49 62H15L3 52Z", hi: "M3 5H11V52L15 62L3 52Z", red: "M19 54H45L42 61H22Z" },
      ],
    },

    // 12. QUARRY (REPAIRED — no longer reads as a toy of bricks!)
    // Weathered fractured monolithic temple-idol cleaved diagonally by a blazing fault-line, recessed arched brow & solemn ancient eyes.
    quarry: {
      lo: "M24 8L43 11L51 22L48 45L36 58L22 55L13 41L15 19Z",
      mid: "M34 10L43 11L51 22L48 45L36 58L32 42L41 26Z",
      hi: "M24 8L15 19L13 41L22 55L28 45L23 26L34 19Z",
      red: "M42 11L35 23L41 28L31 39L35 57L29 44L25 38L34 27L29 21L38 10Z",
      voids: "M17 27Q24 23 30 28L28 35H18ZM46 26Q40 23 35 28L36 35H46ZM24 44H39L36 49H26Z",
      eye: "M19 29Q24 26.5 28.5 29.5L27 33.5H19.5ZM44.5 28.5Q40 26.5 36 29.5L37 33.5H44.5Z",
      spark: "M23 30.5H26V32.5H23ZM38.5 30.5H41.5V32.5H38.5Z",
      wonEye: "M19 31.5H28.5V33H19ZM36 31.5H44.5V33H36Z",
      grow: [
        { lo: "M25 2L38 3L35 11L22 10Z", hi: "M25 2L32 2.5L30 10L22 10Z", red: "M35 3L38 3L35 11L32 10Z" },
        { lo: "M6 26L14 18L13 46L6 41ZM58 24L50 18L49 47L58 40Z", hi: "M6 26L14 18L13 46L6 41Z", red: "M13 31L6 34L13 38ZM51 30L58 33L50 37Z" },
        { lo: "M4 14L20 4L32 1L45 4L60 15L56 50L40 62H22L8 50Z", hi: "M4 14L20 4L14 21L9 46L22 62L8 50Z", red: "M24 55L32 49L40 55L32 62Z" },
      ],
    },
  },
}
