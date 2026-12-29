/**
 * Core Pack 2 (12 Monster / Abstract Beings) — lazy-loaded chunk.
 * Includes the repaired Scorn (crossed iron chain-jaw instead of comb) and bespoke Lv 5/10/20 growth for every being.
 */

import type { BeingPack } from "../types.ts"
import fenris from "../portraits/fenris.png" with { type: "dataurl" }
import bramble from "../portraits/bramble.png" with { type: "dataurl" }
import viper from "../portraits/viper.png" with { type: "dataurl" }

export const PACK_P2: BeingPack = {
  portraits: { fenris, bramble, viper },
  specs: [
    { id: "fenris", name: "Fenris", archetype: "Wolf Hunter", world: "hunters-wood", group: "monster", finish: "split", mood: "grim", role: "scout", pack: "p2", line: "War-painted lupine snout and narrow hunter gaze; tracks root causes fast." },
    { id: "bramble", name: "Bramble", archetype: "Stag Sovereign", world: "hunters-wood", group: "monster", finish: "silver", mood: "wise", role: "healer", pack: "p2", line: "Towering stag rack above a stitched bone veil; regrows whatever was torn down." },
    { id: "kiln", name: "Kiln", archetype: "Broken Oni", world: "fire-forge", group: "monster", finish: "crimson", mood: "mad", role: "smith", pack: "p2", line: "One towering horn, one shattered stump; hammers hot fixes at furnace heat." },
    { id: "flare", name: "Flare", archetype: "Blood Wraith", world: "dead-spirits", group: "monster", finish: "split", mood: "mad", role: "smith", pack: "p2", line: "Surging arterial mane over a split silver veil; burns dead code to ash." },
    { id: "shrike", name: "Shrike", archetype: "Raven Spirit", world: "birds-storm", group: "monster", finish: "split", mood: "proud", role: "scout", pack: "p2", line: "Crimson eye-band and plunging silver beak; strikes straight at the bottleneck." },
    { id: "marrow", name: "Marrow", archetype: "Weeping Skull", world: "dead-spirits", group: "monster", finish: "silver", mood: "grim", role: "warden", pack: "p2", line: "Blood-streaked bone skull with an iron-locked jaw; never lets bad code pass." },
    { id: "scythe", name: "Scythe", archetype: "Mantis Blade", world: "insects-swarm", group: "monster", finish: "crimson", mood: "sly", role: "scout", pack: "p2", line: "Swept antennae and razor mantis lobes; measures twice, slices in one motion." },
    { id: "cinder", name: "Cinder", archetype: "Furnace Cyclops", world: "fire-forge", group: "monster", finish: "crimson", mood: "grim", role: "mason", pack: "p2", line: "Anvil-horned crimson juggernaut with one colossal furnace-eye; casts heavy architecture whole." },
    { id: "viper", name: "Viper", archetype: "Serpent Hood", world: "hunters-wood", group: "monster", finish: "split", mood: "sly", role: "seer", pack: "p2", line: "Flaring crimson cobra hood and brow jewel; senses traps three branches away." },
    { id: "gable", name: "Gable", archetype: "Spire Gargoyle", world: "stone-ruin", group: "monster", finish: "silver", mood: "wise", role: "mason", pack: "p2", line: "Soaring cathedral wing-ears and gothic buttress jaw; watches the structure hold under storm load." },
    { id: "veil", name: "Veil", archetype: "Silent Moth", world: "insects-swarm", group: "monster", finish: "crimson", mood: "calm", role: "seer", pack: "p2", line: "Wide crimson moth plumes and three quiet eyes; reads whole diffs in silence." },
    { id: "scorn", name: "Scorn", archetype: "Shackled Fiend", world: "fire-forge", group: "monster", finish: "crimson", mood: "mad", role: "warden", pack: "p2", line: "Curved horns and X-shackled fanged maw; clamps down on sloppy code and never lets go." },
  ],
  sculpts: {
    // 13. FENRIS — Lv5: jagged wolf mane bristles out; Lv10: bares gleaming white fangs in snarling crimson maw; Lv20: wild towering blood-mane erupts
    fenris: {
      lo: "M13 6L25 18H39L51 6L49 24L54 33L42 44L32 57L22 44L10 33L15 24Z",
      mid: "M39 18L51 6L49 24L54 33L42 44L32 57L34 40L41 25Z",
      hi: "M13 6L25 18L34 19L30 28L10 33L15 24ZM22 44L32 45L32 57Z",
      red: "M17 12L23 19L18 24ZM16 36L43 22L46 27L21 43Z",
      voids: "M17 27.5L29.5 32L27.5 37.5L17 34.5ZM47 27.5L34.5 32L36.5 37.5L47 34.5ZM28.5 47H35.5L32 52Z",
      eye: "M18.5 29L28.5 33L27 36L19 33.5ZM45.5 29L35.5 33L37 36L45 33.5Z",
      spark: "M22 32L25.5 33.5L23.5 34.5ZM42 32L38.5 33.5L40.5 34.5Z",
      wonEye: "M19 32.5Q24 35.5 28 33.5ZM45 32.5Q40 35.5 36 33.5Z",
      grow: [
        { lo: "M10 31L3 37L13 43L10 50L22 47ZM54 31L61 37L51 43L54 50L42 47Z", hi: "M10 31L3 37L13 43L10 50L20 45Z", red: "M54 31L61 37L51 43L54 50L44 45Z" },
        { lo: "M23 51L26 62L30 54ZM41 51L38 62L34 54Z", hi: "M23 51L26 62L30 54ZM41 51L38 62L34 54Z", voids: "M24 49H40L32 58Z", red: "M28 51H36L32 56Z" },
        { lo: "M12 18L2 23L9 31L1 42L14 48L12 58L26 57ZM52 18L62 23L55 31L63 42L50 48L52 58L38 57ZM25 18L32 4L39 18Z", hi: "M12 18L2 23L9 31L1 42L12 45Z", red: "M25 18L32 4L39 18ZM52 18L62 23L55 31L63 42L52 45Z" },
      ],
    },

    // 14. BRAMBLE — Lv5: antlers fork wider + blood tips; Lv10: inner brow-tines sprout + crimson veins climb rack; Lv20: towering blood-crowned forest monarch
    bramble: {
      lo: "M6 8L12 20L14 10L18 19L23 5L26 23L32 21L38 23L41 5L46 19L50 10L52 20L58 8L54 27L43 32L40 48L32 58L24 48L21 32L10 27Z",
      mid: "M32 21L38 23L41 5L46 19L50 10L52 20L58 8L54 27L43 32L40 48L32 58L35 42Z",
      hi: "M6 8L12 20L14 10L18 19L23 5L26 23L33 21L30 33L23 44L21 32L10 27Z",
      red: "M27 25L32 22L37 25L32 32ZM24 46H40L37 52H27Z",
      voids: "M22.5 35Q26.5 31 30.5 35.5Q26.5 40 22.5 35ZM41.5 35Q37.5 31 33.5 35.5Q37.5 40 41.5 35ZM27 47H29.5V51H27ZM31 47H33V52H31ZM34.5 47H37V51H34.5Z",
      eye: "M23.5 35Q26.5 32.5 29.5 35.5Q26.5 38.5 23.5 35ZM40.5 35Q37.5 32.5 34.5 35.5Q37.5 38.5 40.5 35Z",
      spark: "M25.5 35H27.5V36.5H25.5ZM36.5 35H38.5V36.5H36.5Z",
      wonEye: "M23.5 36Q26.5 38.5 29.5 36ZM40.5 36Q37.5 38.5 34.5 36Z",
      grow: [
        { lo: "M3 16L6 2L11 17ZM61 16L58 2L53 17Z", hi: "M3 16L6 2L9 14Z", red: "M6 2L9 11L5 12ZM58 2L55 11L59 12ZM23 5L25 13L21 13ZM41 5L39 13L43 13Z" },
        { lo: "M25 19L29 2L32 14L35 2L39 19Z", hi: "M25 19L29 2L32 14Z", red: "M29 2L32 15L35 2L33 17H31Z" },
        { lo: "M1 24L4 4L14 14L19 1L27 17L32 5L37 17L45 1L50 14L60 4L63 24L52 33L47 48L51 59L38 56L32 63L26 56L13 59L17 48L12 33Z", hi: "M1 24L4 4L10 22L17 48L13 59L23 53Z", red: "M4 4L8 16L2 18ZM60 4L56 16L62 18ZM19 1L23 12L17 12ZM45 1L41 12L47 12ZM26 56L32 63L38 56L32 58Z" },
      ],
    },

    // 15. KILN — Lv5: broken right horn erupts in molten arterial fire; Lv10: forge tusks lengthen + ember beard; Lv20: colossal flaming oni horns & forge-mantle
    kiln: {
      lo: "M10 3Q5 16 15 26L8 34L17 44L14 55L24 51L32 58L40 51L50 55L47 44L56 34L49 25L53 16L45 19L41 13L37 21L26 20Q16 14 10 3Z",
      mid: "M32 21L37 21L41 13L45 19L53 16L49 25L56 34L47 44L32 58L35 41L46 31Z",
      hi: "M10 3Q5 16 15 26L28 24L25 20Q16 14 10 3ZM14 55L20 39L24 51ZM50 55L44 39L40 51Z",
      red: "M15 26L31 22L48 25L53 34L45 43L32 53L19 43L11 34Z",
      voids: "M15 29.5L29.5 33.5L26 39L16 35.5ZM49 28L34.5 33.5L38 39L48 35.5ZM23 44.5H27.5V50H23ZM30 45H34V52H30ZM36.5 44.5H41V50H36.5Z",
      eye: "M17 31L28.5 34.5L26 37.5L17.5 35ZM47 29.5L35.5 34.5L38 37.5L46.5 34.5Z",
      spark: "M21 33.5L25 35L22 36ZM43 33L39 34.5L42 35.5Z",
      wonEye: "M17.5 34Q23 37 28 34.5ZM46.5 33.5Q41 37 36 34.5Z",
      grow: [
        { lo: "M41 16Q51 7 56 2Q58 13 49 24Z", red: "M41 16Q51 7 56 2Q58 13 49 24Z" },
        { lo: "M12 58L16 38L23 54ZM52 58L48 38L41 54ZM26 20L32 7L38 20Z", hi: "M12 58L16 38L21 54ZM52 58L48 38L43 54Z", red: "M26 20L32 7L38 20Z" },
        { lo: "M3 16Q2 2 14 2L20 18L4 32ZM61 16Q62 2 50 2L44 18L60 32ZM22 54L32 63L42 54Z", hi: "M3 16Q2 2 14 2L14 16L6 27Z", red: "M61 16Q62 2 50 2L50 16L58 27ZM22 54L32 63L42 54Z" },
      ],
    },

    // 16. FLARE — Lv5: arterial mane surges higher & wider; Lv10: blazing flame-braids stream past cheeks; Lv20: consuming fire-wing halo
    flare: {
      lo: "M32 3Q38 11 39 18Q47 9 50 19Q46 25 46 31Q41 40 43 49L38 59L32 49L26 59L21 49Q23 40 18 31Q18 25 14 19Q17 9 25 18Q26 11 32 3Z",
      mid: "M32 19L45 25Q41 38 43 49L38 59L32 49L34 36Z",
      hi: "M19 25L32 19L35 28L25 36L26 59L21 49Q23 40 18 31Z",
      red: "M32 3Q38 11 39 18Q47 9 50 19L44 25L32 20L20 25L14 19Q17 9 25 18Q26 11 32 3Z",
      voids: "M19 27L30 33.5L27 40L19.5 36.5ZM45 25L34 33.5L37 40L44.5 36Z",
      eye: "M20 28.5L29 34L26.5 38.5L20.5 35.5ZM44 27L35 34L37.5 38.5L43.5 35Z",
      spark: "M23 33.5L26.5 35L24 36.5ZM40.5 32.5L37.5 35L40 36Z",
      wonEye: "M20.5 34Q24.5 37.5 29 35ZM43.5 34Q39.5 37.5 35 35Z",
      grow: [
        { lo: "M14 21Q8 9 11 2Q19 10 22 18ZM50 21Q56 9 53 2Q45 10 42 18Z", red: "M14 21Q8 9 11 2Q19 10 22 18ZM50 21Q56 9 53 2Q45 10 42 18Z" },
        { lo: "M18 31Q5 38 7 54L18 47ZM46 31Q59 38 57 54L46 47Z", hi: "M18 31Q5 38 7 54L15 44Z", red: "M46 31Q59 38 57 54L49 44Z" },
        { lo: "M32 1Q44 7 49 16Q62 12 61 32Q54 44 59 59L43 52ZM32 1Q20 7 15 16Q2 12 3 32Q10 44 5 59L21 52Z", red: "M32 1Q44 7 49 16Q62 12 61 32L51 39ZM32 1Q20 7 15 16Q2 12 3 32L13 39Z" },
      ],
    },

    // 17. SHRIKE — Lv5: raptor crest-plume spikes up; Lv10: swept twin falcon-wings flare from brow; Lv20: full storm-wing pinion mantle behind the beak
    shrike: {
      lo: "M6 15L22 14L32 10L42 14L58 15L49 32L40 38L32 59L24 38L15 32Z",
      mid: "M32 10L42 14L58 15L49 32L40 38L32 59L33 34Z",
      hi: "M6 15L22 14L32 10L34 25L24 38L32 59L24 38L15 32Z",
      red: "M12 22L32 18L52 22L48 32L32 35L16 32Z",
      voids: "M16 24.5L29.5 27.5L28 33L18 31ZM48 24.5L34.5 27.5L36 33L46 31Z",
      eye: "M18 26L28.5 28.5L27 31.5L19.5 30ZM46 26L35.5 28.5L37 31.5L44.5 30Z",
      spark: "M22 28L25.5 29.5L23 30.5ZM42 28L38.5 29.5L41 30.5Z",
      wonEye: "M18.5 28.5Q23.5 31.5 28.5 29.5ZM45.5 28.5Q40.5 31.5 35.5 29.5Z",
      grow: [
        { lo: "M24 13L32 2L40 13Z", hi: "M24 13L32 2V13Z", red: "M32 3L39 13H32Z" },
        { lo: "M15 16L2 7L7 27L15 28ZM49 16L62 7L57 27L49 28Z", hi: "M15 16L2 7L7 27L13 23Z", red: "M49 16L62 7L57 27L51 23Z" },
        { lo: "M14 31L2 46L14 55L25 46ZM50 31L62 46L50 55L39 46Z", hi: "M14 31L2 46L14 55L21 43Z", red: "M50 31L62 46L50 55L43 43Z" },
      ],
    },

    // 18. MARROW — Lv5: weeping blood tears pour past the jaw; Lv10: tears become twin crimson rivers pooling beneath the chin; Lv20: cracked cranium blooms with arterial veins & blood-crown
    marrow: {
      lo: "M32 10L45 14L50 25L49 36L42 42L41 54L32 57L23 54L22 42L15 36L14 25L19 14Z",
      mid: "M34 11L45 14L50 25L49 36L42 42L32 45L36 35L41 22Z",
      hi: "M32 10L19 14L14 25L15 36L23 41L28 36L26 23L36 21Z",
      red: "M21 37H25V47L22 45ZM39 37H43L42 45L39 47Z",
      voids: "M18 26.5L30 29L28 37L18.5 35.5ZM46 26.5L34 29L36 37L45.5 35.5ZM32 38L35 44L32 42.5L29 44ZM24 47H27.5V54H24ZM30.5 47H33.5V55H30.5ZM36.5 47H40V54H36.5Z",
      eye: "M20 29L28.5 31L27 35.5L20 34ZM44 29L35.5 31L37 35.5L44 34Z",
      spark: "M23 31.5H26V33.5H23ZM38 31.5H41V33.5H38Z",
      wonEye: "M20 32.5Q24 35.5 28.5 32.5ZM44 32.5Q40 35.5 35.5 32.5Z",
      grow: [
        { lo: "M20 42L17 61L24 58L25 46ZM44 42L47 61L40 58L39 46Z", red: "M20 37H25L24 59L17 61ZM39 37H44L47 61L40 59Z" },
        { lo: "M14 40L9 62H55L50 40L44 44L47 58H17L20 44Z", red: "M14 40L9 62H55L50 40L44 44L47 58H17L20 44ZM31 11L33 11L35 20L32 25L29 20Z" },
        { lo: "M21 13L13 3L27 10L32 1L37 10L51 3L43 13Z", hi: "M21 13L13 3L27 10L32 1V12Z", red: "M32 1L37 10L51 3L43 13H32Z" },
      ],
    },

    // 19. SCYTHE — Lv5: whip-antennae sweep longer & sharper; Lv10: curved mantis raptorial blades unfold under cheeks; Lv20: full serrated scythe-wing carapace
    scythe: {
      lo: "M8 6Q17 8 24 18L32 21L40 18Q47 8 56 6Q49 14 45 21L58 26L50 38L36 58L32 50L28 58L14 38L6 26L19 21Q15 14 8 6Z",
      mid: "M32 21L45 21L58 26L50 38L36 58L32 50L35 34Z",
      hi: "M8 6Q17 8 24 18L33 21L27 34L28 58L14 38L6 26L19 21Q15 14 8 6Z",
      red: "M24 21L32 23L40 21L47 36L32 49L17 36Z",
      voids: "M9 26.5L26 30.5L23 38L13 35.5ZM55 26.5L38 30.5L41 38L51 35.5Z",
      eye: "M11.5 28L24.5 31.5L22.5 36.5L14.5 34.5ZM52.5 28L39.5 31.5L41.5 36.5L49.5 34.5Z",
      spark: "M16 31.5L21 33L18.5 34.5ZM48 31.5L43 33L45.5 34.5Z",
      wonEye: "M12 31.5Q18.5 35.5 24 33ZM52 31.5Q45.5 35.5 40 33Z",
      grow: [
        { lo: "M16 14Q8 2 2 2Q10 9 19 21ZM48 14Q56 2 62 2Q54 9 45 21Z", hi: "M16 14Q8 2 2 2Q10 9 19 21Z", red: "M48 14Q56 2 62 2Q54 9 45 21Z" },
        { lo: "M13 38L3 53L18 61L24 51ZM51 38L61 53L46 61L40 51Z", hi: "M13 38L3 53L18 61L18 48Z", red: "M51 38L61 53L46 61L46 48Z" },
        { lo: "M6 25L1 14L17 19ZM58 25L63 14L47 19ZM26 20L32 5L38 20Z", hi: "M6 25L1 14L17 19ZM26 20L32 5V20Z", red: "M58 25L63 14L47 19ZM32 5L38 20H32Z" },
      ],
    },

    // 20. CINDER — Lv5: forge-chimney flame vents ignite above brow; Lv10: heavy anvil-horns widen + molten throat opens; Lv20: colossal industrial furnace-crown & molten core
    cinder: {
      lo: "M4 18L20 13H44L60 18L50 28L47 47L32 56L17 47L14 28Z",
      mid: "M34 13H44L60 18L50 28L47 47L32 56L36 42L44 26Z",
      hi: "M4 18L20 13H35L29 22L14 28ZM17 38L28 42L31 55L17 47Z",
      red: "M16 24H48L46 45L32 53L18 45Z",
      voids: "M32 19L42 32L32 45L22 32ZM21 47L32 51L43 47L32 54Z",
      eye: "M32 22L39 32L32 42L25 32Z",
      spark: "M30.5 32L32 26L33.5 32L32 38Z",
      wonEye: "M25 32Q32 35.5 39 32Q32 33.5 25 32Z",
      grow: [
        { lo: "M22 14L25 3L32 9L39 3L42 14Z", red: "M22 14L25 3L32 9L39 3L42 14Z" },
        { lo: "M1 14L18 10L15 26L4 23ZM63 14L46 10L49 26L60 23Z", hi: "M1 14L18 10L15 20L4 23Z", red: "M24 51L32 62L40 51Z" },
        { lo: "M8 41L3 56L22 62L24 52ZM56 41L61 56L42 62L40 52Z", hi: "M8 41L3 56L22 62L19 50Z", red: "M56 41L61 56L42 62L45 50Z" },
      ],
    },

    // 21. VIPER — Lv5: cobra hood spreads wider + brow jewel ignites; Lv10: twin venom-fangs drop low + hood ribs multiply; Lv20: full sovereign king-cobra flare
    viper: {
      lo: "M32 9L46 15L59 29L51 43L41 37L38 49L35 58L32 51L29 58L26 49L23 37L13 43L5 29L18 15Z",
      mid: "M32 9L46 15L59 29L51 43L41 37L38 49L35 58L32 51L35 31Z",
      hi: "M32 9L18 15L5 29L13 43L23 37L22 25L32 16ZM24 23L32 18L34 31L26 49L23 37Z",
      red: "M9 29L19 18L24 23L21 36L13 40ZM55 29L45 18L40 23L43 36L51 40ZM32 17L35.5 22L32 27L28.5 22Z",
      voids: "M22.5 30L30 33L28.5 40.5L23 37.5ZM41.5 30L34 33L35.5 40.5L41 37.5ZM14 33L20 31L19 36ZM50 33L44 31L45 36Z",
      eye: "M24 31.5L29 34L28 39L24 36.5ZM40 31.5L35 34L36 39L40 36.5Z",
      spark: "M26 33.5L27.5 35.5L26 37.5L25 35.5ZM38 33.5L39 35.5L38 37.5L36.5 35.5Z",
      wonEye: "M24 35Q26.5 37.5 29 35.5ZM40 35Q37.5 37.5 35 35.5Z",
      grow: [
        { lo: "M26 11L32 2L38 11Z", hi: "M26 11L32 2V11Z", red: "M32 4L36.5 11H32Z" },
        { lo: "M12 41L6 52L21 47ZM52 41L58 52L43 47Z", hi: "M12 41L6 52L21 47Z", red: "M52 41L58 52L43 47ZM28 53L25 63L31 55ZM36 53L39 63L33 55Z" },
        { lo: "M1 26L14 9L32 5L50 9L63 26L56 49L44 42L55 29L45 14L32 9L19 14L9 29L20 42L8 49Z", hi: "M1 26L14 9L32 5V9L19 14L9 29L8 49Z", red: "M32 5L50 9L63 26L56 49L55 29L45 14L32 9Z" },
      ],
    },

    // 22. GABLE — Lv5: stone spire rises between wing-ears; Lv10: secondary lower cathedral wings unfold; Lv20: towering gothic gargoyle belfry
    gable: {
      lo: "M7 6L24 19L32 13L40 19L57 6L52 29L43 37L38 56H26L21 37L12 29Z",
      mid: "M32 13L40 19L57 6L52 29L43 37L38 56H32V38L44 27Z",
      hi: "M7 6L24 19L32 13L31 28L21 37L12 29ZM23 40L32 43V56H26Z",
      red: "M26 46H38L36 52H28ZM32 16L35 22L32 26L29 22Z",
      voids: "M18 27L30 31.5L28 38L19 35ZM46 27L34 31.5L36 38L45 35ZM28.5 47.5H35.5V51H28.5Z",
      eye: "M20 29L29 32.5L27.5 36.5L20.5 34ZM44 29L35 32.5L36.5 36.5L43.5 34Z",
      spark: "M23.5 32L26.5 33.5L24.5 34.5ZM40.5 32L37.5 33.5L39.5 34.5Z",
      wonEye: "M20 33Q24.5 36 29 33.5ZM44 33Q39.5 36 35 33.5Z",
      grow: [
        { lo: "M27 16L32 1L37 16Z", hi: "M27 16L32 1V16Z", red: "M32 4L35.5 16H32Z" },
        { lo: "M12 28L3 44L17 52L23 40ZM52 28L61 44L47 52L41 40Z", hi: "M12 28L3 44L17 52L20 39Z", red: "M52 28L61 44L47 52L44 39Z" },
        { lo: "M2 2L19 14L12 27L2 18ZM62 2L45 14L52 27L62 18ZM22 55L32 63L42 55Z", hi: "M2 2L19 14L12 21L2 18Z", red: "M62 2L45 14L52 21L62 18ZM26 56L32 63L38 56Z" },
      ],
    },

    // 23. VEIL — Lv5: moth-plume antennae sweep taller; Lv10: lower hindwings unfold symmetrically; Lv20: full lunar death's-head moth wings
    veil: {
      lo: "M6 12Q18 6 29 19H35Q46 6 58 12Q53 26 42 29L43 44L32 58L21 44L22 29Q11 26 6 12Z",
      mid: "M35 19Q46 6 58 12Q53 26 42 29L43 44L32 58L35 37Z",
      hi: "M22 27L32 22L36 31L27 42L32 58L21 44Z",
      red: "M6 12Q18 6 29 19L24 26Q13 24 6 12ZM58 12Q46 6 35 19L40 26Q51 24 58 12Z",
      voids: "M22 34.5Q26 32 30 35.5Q26 39.5 22 34.5ZM42 34.5Q38 32 34 35.5Q38 39.5 42 34.5ZM32 23.5L36 29L32 34.5L28 29Z",
      eye: "M23 35Q26 33 29 35.5Q26 38 23 35ZM41 35Q38 33 35 35.5Q38 38 41 35ZM32 25L34.5 29L32 33L29.5 29Z",
      spark: "M31 29L32 26.5L33 29L32 31.5Z",
      wonEye: "M23 36Q26 38 29 36ZM41 36Q38 38 35 36ZM29.5 29Q32 31.5 34.5 29Z",
      grow: [
        { lo: "M26 18Q20 4 12 2Q21 7 29 18ZM38 18Q44 4 52 2Q43 7 35 18Z", hi: "M26 18Q20 4 12 2Q21 7 29 18Z", red: "M38 18Q44 4 52 2Q43 7 35 18Z" },
        { lo: "M21 31Q5 35 7 53Q18 55 23 45ZM43 31Q59 35 57 53Q46 55 41 45Z", hi: "M21 31Q5 35 7 53Q15 51 21 42Z", red: "M43 31Q59 35 57 53Q49 51 43 42Z" },
        { lo: "M2 15Q9 3 25 14L20 31Q4 31 2 15ZM62 15Q55 3 39 14L44 31Q60 31 62 15Z", red: "M2 15Q9 3 25 14L20 31Q4 31 2 15ZM62 15Q55 3 39 14L44 31Q60 31 62 15Z", voids: "M9 17L14 15L13 21ZM55 17L50 15L51 21Z" },
      ],
    },

    // 24. SCORN (REPAIRED — jaw no longer reads as a comb!)
    // Curved wide devil horns + crossed diagonal X-shackle jaw-clamp over sharp interlocking fangs & crazed uneven eyes.
    scorn: {
      lo: "M9 8Q8 22 18 25L24 14H40L46 25Q56 22 55 8Q60 23 51 35L46 50L32 59L18 50L13 35Q4 23 9 8Z",
      mid: "M32 14H40L46 25Q56 22 55 8Q60 23 51 35L46 50L32 59L35 41Z",
      hi: "M9 8Q8 22 18 25L24 14H33L28 25L13 35Q4 23 9 8ZM19 42L45 50L32 59L18 50ZM45 42L19 50L23 44Z",
      red: "M15 26L24 16H40L49 26L47 41H17Z",
      voids: "M17 28.5L25 25L30.5 32L24.5 38.5ZM34 31L46.5 28L45.5 34.5L34.5 34.5ZM21 43L32 46.5L43 43L36 48.5L42 53L32 50L22 53L28 48.5Z",
      eye: "M19 29.5L25 26.5L29.5 32L24.5 37ZM35.5 31.5L45 29.5L44.5 33.5L35.5 33.5Z",
      spark: "M23.5 31.5L25 29.5L26.5 31.5L25 33.5ZM39 31.5H42V32.5H39Z",
      wonEye: "M19 32Q24.5 35.5 29.5 32.5ZM35.5 32.5Q40 35 44.5 32.5Z",
      grow: [
        { lo: "M5 2Q5 16 14 24L18 19Q11 13 5 2ZM59 2Q59 16 50 24L46 19Q53 13 59 2Z", hi: "M5 2Q5 16 14 24L18 19Q11 13 5 2Z", red: "M59 2Q59 16 50 24L46 19Q53 13 59 2Z" },
        { lo: "M26 15L32 3L38 15ZM14 45L6 54L21 56ZM50 45L58 54L43 56Z", hi: "M14 45L6 54L21 56Z", red: "M26 15L32 3L38 15ZM50 45L58 54L43 56Z" },
        { lo: "M2 27L12 37L3 49L18 59L32 63L46 59L61 49L52 37L62 27L52 29L48 48L32 59L16 48L12 29Z", hi: "M2 27L12 37L3 49L18 59L15 47Z", red: "M62 27L52 37L61 49L46 59L49 47Z" },
      ],
    },
  },
}
