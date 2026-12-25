/**
 * Ichor Leader & Hero Beings (Round 2) — 24 hand-sculpted hard-faceted masks on a 64×64 grid.
 * 12 human/masked + 12 monster/abstract; 8 silver + 8 split + 8 crimson/black.
 * Per-head upper-left sculptural light planes (no mechanical 50/50 split), class expressed by form,
 * welded Lv 5/10/20 growth, and live state switching via eyes & light planes.
 */

export type SpeciesGroup = "human" | "monster"
export type FinishKind = "silver" | "split" | "crimson"
export type Mood = "calm" | "sly" | "proud" | "grim" | "mad" | "wise"
export type RoleClass = "smith" | "scout" | "healer" | "mason" | "seer" | "warden"
export type BeingState = "resting" | "working" | "fighting" | "won"
export type BeingTheme = "dark" | "light" | "mono" | "mono-dark" | "unlit"

export type BeingSpec = {
  id: string
  name: string
  archetype: string
  group: SpeciesGroup
  finish: FinishKind
  mood: Mood
  role: RoleClass
  line: string
}

export type BeingOptions = {
  theme?: BeingTheme
  size?: number
  title?: string
}

type Sculpt = {
  /** Complete outer silhouette / base shadow mass (prevents subpixel seam cracks). */
  lo: string
  /** Secondary angled mid-tone planes (shadow line wanders across brow, nose, cheek, jaw). */
  mid: string
  /** Upper-left hard-lit key planes (brow ridge, upper cheek, nose/beak spine, rim catch-lights). */
  hi: string
  /** Arterial crimson surface zones (war paint, hood lining, mane, lacquer, blood tears, cracks). */
  red: string
  /** Deep true-black cavities (eye sockets, mouth gates, visor troughs, hood abyss). */
  voids: string
  /** Large, unforgettable, mood-bearing eyes. */
  eye: string
  /** Burning eye-core / pupil spark (lit on Lv 5+, fighting, and won). */
  spark: string
  /** Welded crown anchor (Lv 5 first spire, Lv 10 full crown, Lv 20 sovereign spires). */
  cx: number
  cy: number
  cw: number
  /** Welded neck/chin anchor (Lv 10 armored gorget, Lv 20 sovereign shoulder-mantle). */
  ny: number
  nw: number
}

const r = (n: number): string => {
  const v = Math.round(n * 2) / 2
  return Number.isInteger(v) ? String(v) : v.toFixed(1)
}

/**
 * 24 hand-sculpted Round-2 archetypes.
 * Every vertex is on whole/half units within 64×64; silhouettes vary boldly in ratio, height,
 * asymmetry, profile turn, and crown-to-face proportion.
 */
const SCULPTS: Record<string, Sculpt> = {
  // =========================================================================
  // 12 HUMAN / MASKED ARCHETYPES
  // =========================================================================

  // 01. SABLE — Warrior's Mask (Smith · proud · split)
  // Peaked forged war-helm with flared armored cheek-wings, furnace visor slit & diagonal ember plate.
  sable: {
    lo: "M32 6L44 15L53 26L50 38L44 46L32 58L20 46L14 38L11 26L20 15Z",
    mid: "M32 6L44 15L51 26L36 27L32 22ZM20 46L27 40L32 45L40 40L32 58Z",
    hi: "M32 6L20 15L11 26L25 27L32 22ZM14 36L28 38L31 55L20 46Z",
    red: "M35 38L50 36L44 46L34 54Z",
    voids: "M15 26.5L32 24.5L49 26.5L46 35.5L32 33.5L18 35.5ZM29.5 42L32 50L34.5 42Z",
    eye: "M18 28.5L32 27L46 28.5L44 33L32 31.5L20 33Z",
    spark: "M22 29.5L32 28.5L42 29.5L41 31L32 30.2L23 31Z",
    cx: 32, cy: 7, cw: 10, ny: 52, nw: 14,
  },

  // 02. VESPER — Blood Queen (Mason · proud · split)
  // Huge towering cathedral spire-crown over a small serene ivory-silver face with blood tears.
  vesper: {
    lo: "M32 4L36 16L43 8L46 21L52 15L49 28L44 43L32 55L20 43L15 28L12 15L18 21L21 8L28 16Z",
    mid: "M22 31L32 27L44 31L44 43L32 55L32 44L39 39Z",
    hi: "M20 29L32 26L36 31L32 45L26 50L20 43Z",
    red: "M32 4L36 16L43 8L46 21L52 15L49 28L32 25L15 28L12 15L18 21L21 8L28 16ZM23.5 37L26 37L25 46L23 44ZM38 37L40.5 37L41 44L39 46Z",
    voids: "M21.5 34L26 32L29.5 35L25.5 37.5ZM42.5 34L38 32L34.5 35L38.5 37.5Z",
    eye: "M22.5 34L26 32.8L29 35L25.5 36.5ZM41.5 34L38 32.8L35 35L38.5 36.5Z",
    spark: "M25 34.5H27V35.5H25ZM37 34.5H39V35.5H37Z",
    cx: 32, cy: 5, cw: 12, ny: 50, nw: 11,
  },

  // 03. COWL — Crimson Monk (Healer · calm · crimson)
  // Tall narrow pointed shroud; vivid arterial-red inner cowl framing a stitched quiet veil.
  cowl: {
    lo: "M32 5Q44 14 47 29L49 54L39 58L32 54L25 58L15 54L17 29Q20 14 32 5Z",
    mid: "M32 5Q42 14 45 29L46 52L41 55L42 29Q39 17 32 11Z",
    hi: "M32 5Q20 14 17 29L15 54L21 56L22 29Q24 17 32 11Z",
    red: "M32 12Q40 19 42 31L40 50L32 47L24 50L22 31Q24 19 32 12Z",
    voids: "M32 17Q38.5 23 39.5 33L38 41H26L24.5 33Q25.5 23 32 17ZM25 44H28V47H25ZM30.5 44H33.5V47H30.5ZM36 44H39V47H36Z",
    eye: "M25 31Q28 35.5 31 32Q28 33.5 25 31ZM39 31Q36 35.5 33 32Q36 33.5 39 31Z",
    spark: "M27 32.5H29.5V34H27ZM34.5 32.5H37V34H34.5Z",
    cx: 32, cy: 6, cw: 8, ny: 52, nw: 14,
  },

  // 04. KABUTO — Samurai Face Guard (Smith · proud · crimson)
  // Wide low winged helmet + sweeping horned crest + slatted lacquered menpo jaw-guard.
  kabuto: {
    lo: "M15 8L24 19H40L49 8L46 21L57 29L54 41L46 43L43 53L32 57L21 53L18 43L10 41L7 29L18 21Z",
    mid: "M18 21H46L55 30L52 40L44 41L32 37L20 41L12 40L9 30Z",
    hi: "M15 8L24 19L21 22L14 12ZM7 29L18 21L33 21L29 27L11 32ZM19 41L32 44L32 57L21 53Z",
    red: "M20 40L32 37L44 40L43 53L32 57L21 53ZM49 8L46 21L41 19Z",
    voids: "M17 29L29 31.5L28 37L17 35ZM47 29L35 31.5L36 37L47 35ZM23 45.5H41V48H23ZM25 50H39V52.5H25Z",
    eye: "M18.5 30.5L28 32.5L27 35.5L18.5 34ZM45.5 30.5L36 32.5L37 35.5L45.5 34Z",
    spark: "M22 32.5L25 33.5L22 34.5ZM42 32.5L39 33.5L42 34.5Z",
    cx: 32, cy: 18, cw: 9, ny: 52, nw: 14,
  },

  // 05. KESTREL — Gladiator (Warden · sly · silver)
  // Asymmetric sweeping arena fin-plume leaning right over a barred canted iron mask.
  kestrel: {
    lo: "M22 8Q39 5 49 16L44 21L49 32L45 48L32 57L18 47L14 31L19 19Z",
    mid: "M35 19L49 32L45 48L32 57L35 42L42 33Z",
    hi: "M19 19L33 17L38 25L27 29L14 31ZM16 37L28 40L31 55L18 47Z",
    red: "M22 8Q39 5 49 16L43 20Q36 12 24 14Z",
    voids: "M18 28.5L29 30.5L28 36.5L18 35ZM46 27L35 30.5L36 36L46 34ZM23 42H26V50H23ZM28.5 43H31.5V52H28.5ZM34 43H37V52H34ZM39.5 42H42V49H39.5Z",
    eye: "M19.5 30L28 31.5L27 35L19.5 33.5ZM44.5 28.5L36 31.5L37 34.5L44.5 32.5Z",
    spark: "M22.5 32H25.5V33.5H22.5ZM39 31H42V32.5H39Z",
    cx: 32, cy: 11, cw: 10, ny: 51, nw: 13,
  },

  // 06. CORVUS — Plague Doctor (Healer · wise · split)
  // Side-turned profile! Wide pointed doctor brim + long curved hooked plague beak + blazing lens.
  corvus: {
    lo: "M36 9L48 16L58 23L46 26L46 42L37 52L27 45L10 56L13 40L21 28L8 25L24 16Z",
    mid: "M24 16L48 16L58 23L44 26L46 42L37 52L30 43L37 26Z",
    hi: "M36 9L24 16L8 25L29 24L38 19ZM21 28L35 28L31 41L13 40Z",
    red: "M27 39L10 56L13 40L22 36ZM34 11L46 17L42 20L32 15Z",
    voids: "M24 31L33 27.5L39 33L33 39.5L24 37Z",
    eye: "M26.5 32L33 29.5L37 33.5L32.5 37.5L26.5 35.5Z",
    spark: "M31 33L33 31.5L35 33.5L32.5 35.5Z",
    cx: 35, cy: 10, cw: 9, ny: 48, nw: 12,
  },

  // 07. TRICK — Split Jester (Scout · mad · split)
  // Asymmetric dual fool's horns (high curl left, drooping barb right) + split crimson/silver grin.
  trick: {
    lo: "M8 14Q15 5 28 16L36 16Q52 9 57 25L50 28Q46 21 43 24L45 41L32 56L19 41L21 25Q15 18 11 22Z",
    mid: "M21 25L32 17L32 56L19 41Z",
    hi: "M8 14Q15 5 28 16L32 17L24 27L22 40L32 54L19 41L21 25Q15 18 11 22Z",
    red: "M32 16Q52 9 57 25L50 28Q46 21 43 24L45 41L32 56Z",
    voids: "M21 30L26.5 26L30.5 32L25.5 37.5ZM34 31.5L43 29.5L42 35L34.5 35ZM23.5 41.5Q32 49 40.5 41.5L38 47.5Q32 52 26 47.5Z",
    eye: "M22.5 30.5L26.5 27.5L29.5 32L25.5 36ZM35.5 32L41.5 30.5L41 33.5L35.5 34Z",
    spark: "M25 31.5L26.5 30L28 31.5L26.5 33Z",
    cx: 32, cy: 16, cw: 8, ny: 51, nw: 12,
  },

  // 08. ASH — Blind Prophet (Seer · wise · silver)
  // Tall narrow wrapped blindfold mask split by one huge vertical arterial third-eye on the brow.
  ash: {
    lo: "M32 7L44 14L46 39L39 55L32 58L25 55L18 39L20 14Z",
    mid: "M32 7L44 14L45 27L35 28L32 23ZM18 39L46 36L39 55L32 58Z",
    hi: "M32 7L20 14L18 33L29 31L26 19ZM19 36L34 39L32 58L25 55Z",
    red: "M20 31L44 29L45 35L19 37Z",
    voids: "M32 12L38.5 21L32 30L25.5 21ZM20 32.5L44 30.5V33.5L20 35.5Z",
    eye: "M32 14L36.5 21L32 28L27.5 21Z",
    spark: "M31 21L32 16.5L33 21L32 25.5Z",
    cx: 32, cy: 8, cw: 8, ny: 53, nw: 11,
  },

  // 09. BABA — Iron Crone (Seer · sly · crimson) [Cycle 2 Replacement: sweeping hooded witch profile with hooked chin & sly peering lantern-eye]
  // Swept asymmetric crone-hood curling right, projecting hooked nose & chin left, one blazing sly eye.
  baba: {
    lo: "M48 7Q26 6 15 21L7 33L16 37L12 49L25 57L43 52L50 32Q49 17 56 12Z",
    mid: "M48 7Q31 8 22 22L28 48L43 52L50 32Q49 17 56 12Z",
    hi: "M48 7Q26 6 15 21L7 33L19 32L25 20Q34 11 48 7ZM12 49L25 57L27 46L16 42Z",
    red: "M21 20Q36 17 44 30L39 49L24 51L17 41L19 30Z",
    voids: "M17 26L34 25L36 37L19 39L16 32ZM15 43L27 44L23 49Z",
    eye: "M19.5 29.5L31.5 28L30.5 35L20 35.5Z",
    spark: "M24 30.5L28 30L27.5 33.5L24 33Z",
    cx: 34, cy: 8, cw: 9, ny: 51, nw: 13,
  },

  // 10. PORCELAIN — Cracked Child Mask (Healer · calm · silver)
  // Deceptively smooth small oval mask split by a jagged diagonal blood fracture through one eye.
  porcelain: {
    lo: "M32 12Q46 13 48 29Q48 47 32 56Q16 47 16 29Q18 13 32 12Z",
    mid: "M36 13Q46 15 48 29Q48 47 32 56Q40 44 41 29Q41 19 36 13Z",
    hi: "M32 12Q18 13 16 29Q16 43 26 51Q22 39 24 27Q26 17 34 13Z",
    red: "M42 15L36 26L41 31L34 40L37 51L33 44L30 38L37 30L33 25L39 14Z",
    voids: "M20.5 31.5Q25 27.5 29.5 31.5Q25 36.5 20.5 31.5ZM35 30L44 27.5L43 37L34.5 35.5Z",
    eye: "M22 31.5Q25 29 28.5 31.5Q25 34.5 22 31.5ZM36 31L42.5 29.5L41.5 35.5L35.5 34Z",
    spark: "M24.5 31.5H26.5V33H24.5ZM38.5 31.5L40.5 31V33.5L38.5 33Z",
    cx: 32, cy: 13, cw: 10, ny: 52, nw: 12,
  },

  // 11. BASTION — Gate Warden (Warden · grim · silver)
  // Heavy fortress brow with battlements + wide barred portcullis gate across the entire jaw.
  bastion: {
    lo: "M13 13H22V17H28V13H36V17H42V13H51V43L43 55H21L13 43Z",
    mid: "M34 13H36V17H42V13H51V43L43 55H33V39L44 36V23H34Z",
    hi: "M13 13H22V17H28V13H34V24L18 26V43L23 53L13 43Z",
    red: "M21 39H43V51H21Z",
    voids: "M17 26L30 29L29 35H17ZM47 26L34 29L35 35H47ZM21 40H24.5V51H21ZM27.5 40H30.5V52H27.5ZM33.5 40H36.5V52H33.5ZM39.5 40H43V51H39.5Z",
    eye: "M18.5 28L29 30.5L28 33.5H18.5ZM45.5 28L35 30.5L36 33.5H45.5Z",
    spark: "M22 30.5H26V32H22ZM38 30.5H42V32H38Z",
    cx: 32, cy: 14, cw: 12, ny: 52, nw: 14,
  },

  // 12. QUARRY — Stepped Keystone Mason (Mason · calm · silver) [Cycle 1 Replacement: gothic keystone monolith instead of boxy rectangle]
  // Narrow stepped cathedral-arch masonry head with recessed lancet eye-band and carved plinth jaw.
  quarry: {
    lo: "M25 6H39V13H45V21H51L48 41L41 47V57H23V47L16 41L13 21H19V13H25Z",
    mid: "M33 6H39V13H45V21H51L48 41L41 47V57H32V42L43 37V22H33Z",
    hi: "M25 6H33V14H19V13H25ZM13 21H33V27L16 30L13 21ZM16 37L32 41V57H23V47L16 41Z",
    red: "M25 13H39V15.5H25ZM19 20.5H45V23H19ZM23 46H41V48.5H23Z",
    voids: "M17 29.5L32 25.5L47 29.5L45 38L32 35.5L19 38ZM29.5 49V57H34.5V49Z",
    eye: "M20 31L30 28.5V34.5L20.5 36ZM44 31L34 28.5V34.5L43.5 36Z",
    spark: "M24 31.5H28V33.5H24ZM36 31.5H40V33.5H36Z",
    cx: 32, cy: 7, cw: 8, ny: 53, nw: 11,
  },

  // =========================================================================
  // 12 MONSTER / BEAST / ABSTRACT ARCHETYPES
  // =========================================================================

  // 13. FENRIS — Wolf Hunter (Scout · grim · split)
  // Narrow high-eared predator face + bold diagonal crimson war-paint slash across muzzle.
  fenris: {
    lo: "M13 6L25 18H39L51 6L49 24L54 33L42 44L32 57L22 44L10 33L15 24Z",
    mid: "M39 18L51 6L49 24L54 33L42 44L32 57L34 40L41 25Z",
    hi: "M13 6L25 18L34 19L30 28L10 33L15 24ZM22 44L32 45L32 57Z",
    red: "M17 12L23 19L18 24ZM16 36L43 22L46 27L21 43Z",
    voids: "M17 27.5L29.5 32L27.5 37.5L17 34.5ZM47 27.5L34.5 32L36.5 37.5L47 34.5ZM28.5 47H35.5L32 52Z",
    eye: "M18.5 29L28.5 33L27 36L19 33.5ZM45.5 29L35.5 33L37 36L45 33.5Z",
    spark: "M22 32L25.5 33.5L23.5 34.5ZM42 32L38.5 33.5L40.5 34.5Z",
    cx: 32, cy: 17, cw: 8, ny: 51, nw: 11,
  },

  // 14. BRAMBLE — Stag Sovereign (Healer · wise · silver)
  // Massive towering multi-tine sweeping stag rack over a narrow sculpted bone-mask & stitched veil.
  bramble: {
    lo: "M6 8L12 20L14 10L18 19L23 5L26 23L32 21L38 23L41 5L46 19L50 10L52 20L58 8L54 27L43 32L40 48L32 58L24 48L21 32L10 27Z",
    mid: "M32 21L38 23L41 5L46 19L50 10L52 20L58 8L54 27L43 32L40 48L32 58L35 42Z",
    hi: "M6 8L12 20L14 10L18 19L23 5L26 23L33 21L30 33L23 44L21 32L10 27Z",
    red: "M27 25L32 22L37 25L32 32ZM24 46H40L37 52H27Z",
    voids: "M22.5 35Q26.5 31 30.5 35.5Q26.5 40 22.5 35ZM41.5 35Q37.5 31 33.5 35.5Q37.5 40 41.5 35ZM27 47H29.5V51H27ZM31 47H33V52H31ZM34.5 47H37V51H34.5Z",
    eye: "M23.5 35Q26.5 32.5 29.5 35.5Q26.5 38.5 23.5 35ZM40.5 35Q37.5 32.5 34.5 35.5Q37.5 38.5 40.5 35Z",
    spark: "M25.5 35H27.5V36.5H25.5ZM36.5 35H38.5V36.5H36.5Z",
    cx: 32, cy: 20, cw: 8, ny: 53, nw: 11,
  },

  // 15. KILN — Broken-Horned Oni (Smith · mad · crimson) [Cycle 1 Replacement: chiseled angular oni with upward forged tusks & jagged jaw-grille]
  // Sweeping huge silver left horn, jagged shattered right horn stump, flared brow & upward steel tusks.
  kiln: {
    lo: "M10 3Q5 16 15 26L8 34L17 44L14 55L24 51L32 58L40 51L50 55L47 44L56 34L49 25L53 16L45 19L41 13L37 21L26 20Q16 14 10 3Z",
    mid: "M32 21L37 21L41 13L45 19L53 16L49 25L56 34L47 44L32 58L35 41L46 31Z",
    hi: "M10 3Q5 16 15 26L28 24L25 20Q16 14 10 3ZM14 55L20 39L24 51ZM50 55L44 39L40 51Z",
    red: "M15 26L31 22L48 25L53 34L45 43L32 53L19 43L11 34Z",
    voids: "M15 29.5L29.5 33.5L26 39L16 35.5ZM49 28L34.5 33.5L38 39L48 35.5ZM23 44.5H27.5V50H23ZM30 45H34V52H30ZM36.5 44.5H41V50H36.5Z",
    eye: "M17 31L28.5 34.5L26 37.5L17.5 35ZM47 29.5L35.5 34.5L38 37.5L46.5 34.5Z",
    spark: "M21 33.5L25 35L22 36ZM43 33L39 34.5L42 35.5Z",
    cx: 32, cy: 19, cw: 8, ny: 53, nw: 12,
  },

  // 16. FLARE — Blood-Crested Wraith (Smith · mad · split)
  // Tall concave spectral veil crowned in wild surging arterial flame-blades & burning eyes.
  flare: {
    lo: "M32 3Q38 11 39 18Q47 9 50 19Q46 25 46 31Q41 40 43 49L38 59L32 49L26 59L21 49Q23 40 18 31Q18 25 14 19Q17 9 25 18Q26 11 32 3Z",
    mid: "M32 19L45 25Q41 38 43 49L38 59L32 49L34 36Z",
    hi: "M19 25L32 19L35 28L25 36L26 59L21 49Q23 40 18 31Z",
    red: "M32 3Q38 11 39 18Q47 9 50 19L44 25L32 20L20 25L14 19Q17 9 25 18Q26 11 32 3Z",
    voids: "M19 27L30 33.5L27 40L19.5 36.5ZM45 25L34 33.5L37 40L44.5 36Z",
    eye: "M20 28.5L29 34L26.5 38.5L20.5 35.5ZM44 27L35 34L37.5 38.5L43.5 35Z",
    spark: "M23 33.5L26.5 35L24 36.5ZM40.5 32.5L37.5 35L40 36Z",
    cx: 32, cy: 4, cw: 10, ny: 53, nw: 10,
  },

  // 17. SHRIKE — Raven Spirit (Scout · proud · split)
  // Swept raptor wing-brows + crimson mask-band plunging into a long chiseled silver dagger-beak.
  shrike: {
    lo: "M6 15L22 14L32 10L42 14L58 15L49 32L40 38L32 59L24 38L15 32Z",
    mid: "M32 10L42 14L58 15L49 32L40 38L32 59L33 34Z",
    hi: "M6 15L22 14L32 10L34 25L24 38L32 59L24 38L15 32Z",
    red: "M12 22L32 18L52 22L48 32L32 35L16 32Z",
    voids: "M16 24.5L29.5 27.5L28 33L18 31ZM48 24.5L34.5 27.5L36 33L46 31Z",
    eye: "M18 26L28.5 28.5L27 31.5L19.5 30ZM46 26L35.5 28.5L37 31.5L44.5 30Z",
    spark: "M22 28L25.5 29.5L23 30.5ZM42 28L38.5 29.5L41 30.5Z",
    cx: 32, cy: 11, cw: 9, ny: 52, nw: 10,
  },

  // 18. MARROW — Hollow Skull (Warden · grim · silver)
  // Gaunt bone cranium + weeping arterial streaks down both cheeks into an iron-bolted jaw-brace.
  marrow: {
    lo: "M32 10L45 14L50 25L49 36L42 42L41 54L32 57L23 54L22 42L15 36L14 25L19 14Z",
    mid: "M34 11L45 14L50 25L49 36L42 42L32 45L36 35L41 22Z",
    hi: "M32 10L19 14L14 25L15 36L23 41L28 36L26 23L36 21Z",
    red: "M21 37H25V47L22 45ZM39 37H43L42 45L39 47Z",
    voids: "M18 26.5L30 29L28 37L18.5 35.5ZM46 26.5L34 29L36 37L45.5 35.5ZM32 38L35 44L32 42.5L29 44ZM24 47H27.5V54H24ZM30.5 47H33.5V55H30.5ZM36.5 47H40V54H36.5Z",
    eye: "M20 29L28.5 31L27 35.5L20 34ZM44 29L35.5 31L37 35.5L44 34Z",
    spark: "M23 31.5H26V33.5H23ZM38 31.5H41V33.5H38Z",
    cx: 32, cy: 11, cw: 10, ny: 52, nw: 12,
  },

  // 19. SCYTHE — Mantis Blade (Scout · sly · crimson)
  // Wide upturned mantis triangle + sweeping curved whip-antennae + huge outer crescent eyes.
  scythe: {
    lo: "M8 6Q17 8 24 18L32 21L40 18Q47 8 56 6Q49 14 45 21L58 26L50 38L36 58L32 50L28 58L14 38L6 26L19 21Q15 14 8 6Z",
    mid: "M32 21L45 21L58 26L50 38L36 58L32 50L35 34Z",
    hi: "M8 6Q17 8 24 18L33 21L27 34L28 58L14 38L6 26L19 21Q15 14 8 6Z",
    red: "M24 21L32 23L40 21L47 36L32 49L17 36Z",
    voids: "M9 26.5L26 30.5L23 38L13 35.5ZM55 26.5L38 30.5L41 38L51 35.5Z",
    eye: "M11.5 28L24.5 31.5L22.5 36.5L14.5 34.5ZM52.5 28L39.5 31.5L41.5 36.5L49.5 34.5Z",
    spark: "M16 31.5L21 33L18.5 34.5ZM48 31.5L43 33L45.5 34.5Z",
    cx: 32, cy: 19, cw: 8, ny: 52, nw: 10,
  },

  // 20. CINDER — Furnace Juggernaut (Mason · grim · crimson) [Cycle 2 Replacement: wide anvil-horned iron forge-cyclops instead of squat hex]
  // Broad horizontal anvil-horn brow over a low heavy furnace faceplate & vertical blazing foundry eye.
  cinder: {
    lo: "M4 18L20 13H44L60 18L50 28L47 47L32 56L17 47L14 28Z",
    mid: "M34 13H44L60 18L50 28L47 47L32 56L36 42L44 26Z",
    hi: "M4 18L20 13H35L29 22L14 28ZM17 38L28 42L31 55L17 47Z",
    red: "M16 24H48L46 45L32 53L18 45Z",
    voids: "M32 19L42 32L32 45L22 32ZM21 47L32 51L43 47L32 54Z",
    eye: "M32 22L39 32L32 42L25 32Z",
    spark: "M30.5 32L32 26L33.5 32L32 38Z",
    cx: 32, cy: 14, cw: 10, ny: 51, nw: 13,
  },

  // 21. VIPER — Razor Cobra Hood (Seer · sly · split) [Cycle 1 Replacement: sculpted angular flaring cobra-wings & forked fang-chin instead of round blob]
  // Sharp winged cobra hood ribs curving around a lean venomous head with vertical slit eyes & forked tongue-fangs.
  viper: {
    lo: "M32 9L46 15L59 29L51 43L41 37L38 49L35 58L32 51L29 58L26 49L23 37L13 43L5 29L18 15Z",
    mid: "M32 9L46 15L59 29L51 43L41 37L38 49L35 58L32 51L35 31Z",
    hi: "M32 9L18 15L5 29L13 43L23 37L22 25L32 16ZM24 23L32 18L34 31L26 49L23 37Z",
    red: "M9 29L19 18L24 23L21 36L13 40ZM55 29L45 18L40 23L43 36L51 40ZM32 17L35.5 22L32 27L28.5 22Z",
    voids: "M22.5 30L30 33L28.5 40.5L23 37.5ZM41.5 30L34 33L35.5 40.5L41 37.5ZM14 33L20 31L19 36ZM50 33L44 31L45 36Z",
    eye: "M24 31.5L29 34L28 39L24 36.5ZM40 31.5L35 34L36 39L40 36.5Z",
    spark: "M26 33.5L27.5 35.5L26 37.5L25 35.5ZM38 33.5L39 35.5L38 37.5L36.5 35.5Z",
    cx: 32, cy: 10, cw: 9, ny: 51, nw: 10,
  },

  // 22. GABLE — Spire Gargoyle (Mason · wise · silver) [Cycle 2 Replacement: soaring cathedral wing-ears & stepped gothic buttress face]
  // High swept stone cathedral-wings rising to y=5 above a narrow chiseled gothic buttress-jaw.
  gable: {
    lo: "M7 6L24 19L32 13L40 19L57 6L52 29L43 37L38 56H26L21 37L12 29Z",
    mid: "M32 13L40 19L57 6L52 29L43 37L38 56H32V38L44 27Z",
    hi: "M7 6L24 19L32 13L31 28L21 37L12 29ZM23 40L32 43V56H26Z",
    red: "M26 46H38L36 52H28ZM32 16L35 22L32 26L29 22Z",
    voids: "M18 27L30 31.5L28 38L19 35ZM46 27L34 31.5L36 38L45 35ZM28.5 47.5H35.5V51H28.5Z",
    eye: "M20 29L29 32.5L27.5 36.5L20.5 34ZM44 29L35 32.5L36.5 36.5L43.5 34Z",
    spark: "M23.5 32L26.5 33.5L24.5 34.5ZM40.5 32L37.5 33.5L39.5 34.5Z",
    cx: 32, cy: 14, cw: 8, ny: 53, nw: 10,
  },

  // 23. VEIL — Silent Moth (Seer · calm · crimson)
  // Wide sweeping feathered moth-plumes curving above a delicate narrow dark mask with 3 quiet eyes.
  veil: {
    lo: "M6 12Q18 6 29 19H35Q46 6 58 12Q53 26 42 29L43 44L32 58L21 44L22 29Q11 26 6 12Z",
    mid: "M35 19Q46 6 58 12Q53 26 42 29L43 44L32 58L35 37Z",
    hi: "M22 27L32 22L36 31L27 42L32 58L21 44Z",
    red: "M6 12Q18 6 29 19L24 26Q13 24 6 12ZM58 12Q46 6 35 19L40 26Q51 24 58 12Z",
    voids: "M22 34.5Q26 32 30 35.5Q26 39.5 22 34.5ZM42 34.5Q38 32 34 35.5Q38 39.5 42 34.5ZM32 23.5L36 29L32 34.5L28 29Z",
    eye: "M23 35Q26 33 29 35.5Q26 38 23 35ZM41 35Q38 33 35 35.5Q38 38 41 35ZM32 25L34.5 29L32 33L29.5 29Z",
    spark: "M31 29L32 26.5L33 29L32 31.5Z",
    cx: 32, cy: 18, cw: 7, ny: 53, nw: 10,
  },

  // 24. SCORN — Chain-Jawed Fiend (Warden · mad · crimson)
  // Wide curved lower-horned fiend with barbed iron jaw-clamp & uneven crazed eyes.
  scorn: {
    lo: "M10 10Q10 24 19 25L24 15H40L45 25Q54 24 54 10Q59 24 51 35L47 49L32 58L17 49L13 35Q5 24 10 10Z",
    mid: "M32 15H40L45 25Q54 24 54 10Q59 24 51 35L47 49L32 58L35 41Z",
    hi: "M10 10Q10 24 19 25L24 15H33L28 26L13 35Q5 24 10 10ZM17 43H47L45 49L32 58L19 49Z",
    red: "M15 26L24 17H40L49 26L48 41H16Z",
    voids: "M17.5 29L25 25.5L30.5 32L24.5 38.5ZM34 31L46 28.5L45 34.5L34.5 34.5ZM20 44.5H24V51H20ZM27 45H30.5V53H27ZM33.5 45H37V53H33.5ZM40 44.5H44V51H40Z",
    eye: "M19 29.5L25 27L29.5 32L24.5 37ZM35.5 31.5L44.5 29.5L44 33.5L35.5 33.5Z",
    spark: "M23.5 31.5L25 29.5L26.5 31.5L25 33.5ZM39 31.5H42V32.5H39Z",
    cx: 32, cy: 15, cw: 9, ny: 53, nw: 14,
  },
}

/** Round 2 curated roster: 12 Human + 12 Monster; 8 Silver + 8 Split + 8 Crimson; 4 per Class & Mood. */
export const BEINGS: readonly BeingSpec[] = [
  // 12 HUMAN / MASKED
  { id: "sable", name: "Sable", archetype: "Warrior Mask", group: "human", finish: "split", mood: "proud", role: "smith", line: "Burned-steel visor and ember cheek-plates; turns rough specs into tempered iron." },
  { id: "vesper", name: "Vesper", archetype: "Blood Queen", group: "human", finish: "split", mood: "proud", role: "mason", line: "Cathedral spires over a weeping ivory mask; builds monuments that outlive every rewrite." },
  { id: "cowl", name: "Cowl", archetype: "Crimson Monk", group: "human", finish: "crimson", mood: "calm", role: "healer", line: "Stitched veil inside a blood-lined shroud; mends broken flows without a sound." },
  { id: "kabuto", name: "Kabuto", archetype: "Samurai Guard", group: "human", finish: "crimson", mood: "proud", role: "smith", line: "Lacquered menpo and winged steel; cuts bloat cleanly on the first strike." },
  { id: "kestrel", name: "Kestrel", archetype: "Gladiator", group: "human", finish: "silver", mood: "sly", role: "warden", line: "Sweeping arena plume over a barred visor; tests every guard before the Judge arrives." },
  { id: "corvus", name: "Corvus", archetype: "Plague Doctor", group: "human", finish: "split", mood: "wise", role: "healer", line: "Side-turned crimson beak and single lens; isolates rot before it spreads." },
  { id: "trick", name: "Trick", archetype: "Split Jester", group: "human", finish: "split", mood: "mad", role: "scout", line: "Crooked bells and a split grinning mask; laughs loudest when edge cases snap." },
  { id: "ash", name: "Ash", archetype: "Blind Prophet", group: "human", finish: "silver", mood: "wise", role: "seer", line: "Bandaged eyes beneath a giant third sight; names the hidden failure before tests run." },
  { id: "baba", name: "Baba", archetype: "Iron Crone", group: "human", finish: "crimson", mood: "sly", role: "seer", line: "Hunched crooked shroud and one sly lantern-eye; remembers every old bug by name." },
  { id: "porcelain", name: "Porcelain", archetype: "Cracked Mask", group: "human", finish: "silver", mood: "calm", role: "healer", line: "Smooth alabaster split by one arterial fault; heals fractures from the inside out." },
  { id: "bastion", name: "Bastion", archetype: "Gate Warden", group: "human", finish: "silver", mood: "grim", role: "warden", line: "Battlement brow and portcullis mouth; locks the gate against regressions." },
  { id: "quarry", name: "Quarry", archetype: "Stone Mason", group: "human", finish: "silver", mood: "calm", role: "mason", line: "Stepped basalt blocks veined in crimson mortar; lays foundations that never drift." },

  // 12 MONSTER / ABSTRACT
  { id: "fenris", name: "Fenris", archetype: "Wolf Hunter", group: "monster", finish: "split", mood: "grim", role: "scout", line: "War-painted lupine snout and narrow hunter gaze; tracks root causes fast." },
  { id: "bramble", name: "Bramble", archetype: "Stag Sovereign", group: "monster", finish: "silver", mood: "wise", role: "healer", line: "Towering stag rack above a stitched bone veil; regrows whatever was torn down." },
  { id: "kiln", name: "Kiln", archetype: "Broken Oni", group: "monster", finish: "crimson", mood: "mad", role: "smith", line: "One towering horn, one shattered stump; hammers hot fixes at furnace heat." },
  { id: "flare", name: "Flare", archetype: "Blood Wraith", group: "monster", finish: "split", mood: "mad", role: "smith", line: "Surging arterial mane over a split silver veil; burns dead code to ash." },
  { id: "shrike", name: "Shrike", archetype: "Raven Spirit", group: "monster", finish: "split", mood: "proud", role: "scout", line: "Crimson eye-band and plunging silver beak; strikes straight at the bottleneck." },
  { id: "marrow", name: "Marrow", archetype: "Weeping Skull", group: "monster", finish: "silver", mood: "grim", role: "warden", line: "Blood-streaked bone skull with an iron-locked jaw; never lets bad code pass." },
  { id: "scythe", name: "Scythe", archetype: "Mantis Blade", group: "monster", finish: "crimson", mood: "sly", role: "scout", line: "Swept antennae and razor mantis lobes; measures twice, slices in one motion." },
  { id: "cinder", name: "Cinder", archetype: "Furnace Cyclops", group: "monster", finish: "crimson", mood: "grim", role: "mason", line: "One colossal furnace-eye in riveted crimson iron; casts heavy architecture whole." },
  { id: "viper", name: "Viper", archetype: "Serpent Hood", group: "monster", finish: "split", mood: "sly", role: "seer", line: "Flaring crimson cobra hood and brow jewel; senses traps three branches away." },
  { id: "gable", name: "Gable", archetype: "Spire Gargoyle", group: "monster", finish: "silver", mood: "wise", role: "mason", line: "Carved winged-ear stone guardian; watches the structure hold under storm load." },
  { id: "veil", name: "Veil", archetype: "Silent Moth", group: "monster", finish: "crimson", mood: "calm", role: "seer", line: "Wide crimson moth plumes and three quiet eyes; reads whole diffs in silence." },
  { id: "scorn", name: "Scorn", archetype: "Chain Fiend", group: "monster", finish: "crimson", mood: "mad", role: "warden", line: "Barbed iron jaw-clamp and uneven crazed eyes; chews through sloppy PRs." },
] as const

const BY_ID = new Map<string, BeingSpec>(BEINGS.map((b) => [b.id, b]))

function hashSeed(input: string | number): number {
  const s = String(input)
  let h = 2166136261 >>> 0
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  return h
}

export function resolveBeing(input: string | number | BeingSpec): BeingSpec {
  if (typeof input === "object") return input
  if (typeof input === "string") {
    const named = BY_ID.get(input.toLowerCase())
    if (named) return named
  }
  if (typeof input === "number" && Number.isInteger(input) && input >= 1 && input <= BEINGS.length) {
    return BEINGS[input - 1]!
  }
  return BEINGS[hashSeed(input) % BEINGS.length]!
}

type LevelLayers = {
  /** Welded structural additions painted BEHIND or FLUSH with the head. */
  backLo: string
  backMid: string
  backHi: string
  backRed: string
  /** Welded crown/gorget additions painted IN FRONT of the chin/brow edge. */
  frontLo: string
  frontHi: string
  frontRed: string
}

/**
 * Unmistakable level progression readable instantly at 32 px (zero detached earrings!):
 * - Lv 1: Base being alone.
 * - Lv 5: Eyes ignite with hot core + first forged crown spire welded directly to brow top.
 * - Lv 10: Full 3-spire forged crown + beveled armored steel gorget locking under the chin.
 * - Lv 20: Sovereign outline growth — welded high shoulder-mantle + towering arterial sovereign crown.
 */
function buildLevel(level: number, s: Sculpt): LevelLayers {
  const out: LevelLayers = { backLo: "", backMid: "", backHi: "", backRed: "", frontLo: "", frontHi: "", frontRed: "" }
  if (level < 5) return out

  const cx = s.cx
  const cy = s.cy
  const cw = s.cw
  const ny = s.ny
  const nw = s.nw

  // Lv 5: Unmistakable at 32px — tall forged central crown spire + crimson core gem welded onto crownY
  const spireTop = Math.max(1, cy - 10)
  const baseW = Math.min(7, cw * 0.7)
  out.backLo += `M${r(cx - baseW)} ${r(cy + 3)}L${r(cx)} ${r(spireTop)}L${r(cx + baseW)} ${r(cy + 3)}L${r(cx)} ${r(cy + 4.5)}Z`
  out.backHi += `M${r(cx - baseW)} ${r(cy + 3)}L${r(cx)} ${r(spireTop)}V${r(cy + 4.5)}Z`
  out.backRed += `M${r(cx - 2.5)} ${r(cy + 1.5)}L${r(cx)} ${r(spireTop + 2)}L${r(cx + 2.5)} ${r(cy + 1.5)}L${r(cx)} ${r(cy + 4)}Z`

  if (level >= 10) {
    // Lv 10: Full 3-spire forged crown + beveled armored neck gorget welded BEHIND the chin/beak
    const sideTop = Math.max(1.5, cy - 7.5)
    const lx = Math.max(4, cx - cw - 5)
    const rx = Math.min(60, cx + cw + 5)
    const lHorn = `M${r(cx - cw)} ${r(cy + 5)}L${r(lx)} ${r(sideTop)}L${r(cx - cw + 6)} ${r(cy + 2)}Z`
    const rHorn = `M${r(cx + cw)} ${r(cy + 5)}L${r(rx)} ${r(sideTop)}L${r(cx + cw - 6)} ${r(cy + 2)}Z`
    out.backLo += lHorn + rHorn
    out.backHi += lHorn
    out.backRed += `M${r(cx + cw - 1)} ${r(cy + 4)}L${r(rx - 1)} ${r(sideTop + 1.5)}L${r(cx + cw - 5)} ${r(cy + 2)}Z`

    // Armored steel neck gorget cradling cleanly underneath the chin (never occluding beak or snout)
    const gL = Math.max(7, 32 - nw - 6)
    const gR = Math.min(57, 32 + nw + 6)
    const gBot = Math.min(63, ny + 10)
    out.backLo += `M${r(gL)} ${r(ny - 2)}L32 ${r(ny + 2)}L${r(gR)} ${r(ny - 2)}L${r(gR - 3)} ${r(gBot - 1.5)}L32 ${r(gBot)}L${r(gL + 3)} ${r(gBot - 1.5)}Z`
    out.backHi += `M${r(gL)} ${r(ny - 2)}L32 ${r(ny + 2)}V${r(gBot)}L${r(gL + 3)} ${r(gBot - 1.5)}Z`
    out.backRed += `M${r(gL + 4)} ${r(ny + 2)}L32 ${r(ny + 4)}L${r(gR - 4)} ${r(ny + 2)}L32 ${r(gBot - 1.5)}Z`
  }

  if (level >= 20) {
    // Lv 20: Sovereign outline — welded towering shoulder-mantles rising seamlessly from the gorget
    const mTop = Math.max(20, ny - 26)
    const oL = Math.max(1.5, 32 - nw - 15)
    const oR = Math.min(62.5, 32 + nw + 15)
    const iL = Math.max(9, 32 - nw - 5)
    const iR = Math.min(55, 32 + nw + 5)
    const lMantle = `M${r(oL)} ${r(mTop)}L${r(iL)} ${r(mTop + 9)}L${r(iL + 2)} ${r(ny + 6)}L${r(oL + 3)} ${r(ny + 5)}Z`
    const rMantle = `M${r(oR)} ${r(mTop)}L${r(iR)} ${r(mTop + 9)}L${r(iR - 2)} ${r(ny + 6)}L${r(oR - 3)} ${r(ny + 5)}Z`
    out.backLo += lMantle + rMantle
    out.backHi += lMantle
    out.backMid += rMantle
    out.backRed += `M${r(oL + 2)} ${r(mTop + 5)}L${r(iL)} ${r(mTop + 12)}L${r(iL + 1)} ${r(ny + 5)}L${r(oL + 3.5)} ${r(ny + 3.5)}ZM${r(oR - 2)} ${r(mTop + 5)}L${r(iR)} ${r(mTop + 12)}L${r(iR - 1)} ${r(ny + 5)}L${r(oR - 3.5)} ${r(ny + 3.5)}Z`
  }

  return out
}

type Palette = { lo: string; mid: string; hi: string; red: string; voids: string; eye: string; spark: string }

function paletteFor(theme: BeingTheme, state: BeingState, finish: FinishKind, level: number): Palette {
  if (theme === "mono") {
    return { lo: "#08090c", mid: "#08090c", hi: "#08090c", red: "#08090c", voids: "#ffffff", eye: "#ffffff", spark: "none" }
  }
  if (theme === "mono-dark") {
    return { lo: "#e9edf5", mid: "#e9edf5", hi: "#e9edf5", red: "#e9edf5", voids: "#08090c", eye: "#08090c", spark: "none" }
  }
  if (theme === "unlit") {
    return { lo: "#565d6b", mid: "#565d6b", hi: "#9aa3b2", red: "#5c0a16", voids: "#08090c", eye: "#5c0a16", spark: "none" }
  }

  const light = theme === "light"
  const crimson = finish === "crimson"
  const burnSpark = level >= 5

  if (state === "resting") {
    return light
      ? { lo: "#08090c", mid: "#565d6b", hi: "#565d6b", red: "#5c0a16", voids: "#08090c", eye: "#5c0a16", spark: "none" }
      : { lo: crimson ? "#5c0a16" : "#565d6b", mid: "#565d6b", hi: "#9aa3b2", red: "#5c0a16", voids: "#08090c", eye: "#5c0a16", spark: "none" }
  }

  if (state === "fighting") {
    // Signature Ichor battle-light: deep arterial shadow flush + blazing arterial eyes + white-hot core spark
    return light
      ? { lo: "#5c0a16", mid: crimson ? "#f0203a" : "#08090c", hi: "#565d6b", red: "#f0203a", voids: "#08090c", eye: "#f0203a", spark: "#e9edf5" }
      : { lo: "#5c0a16", mid: crimson ? "#f0203a" : "#9aa3b2", hi: "#e9edf5", red: "#f0203a", voids: "#08090c", eye: "#f0203a", spark: "#e9edf5" }
  }

  if (state === "won") {
    return light
      ? { lo: "#08090c", mid: crimson ? "#b3122a" : "#565d6b", hi: "#9aa3b2", red: "#f0203a", voids: "#08090c", eye: "#f0203a", spark: "#e9edf5" }
      : { lo: crimson ? "#5c0a16" : "#565d6b", mid: crimson ? "#b3122a" : "#e9edf5", hi: "#e9edf5", red: "#f0203a", voids: "#08090c", eye: "#e9edf5", spark: "#f0203a" }
  }

  // working (default active): respects silver / split / crimson finish
  if (light) {
    return {
      lo: crimson ? "#5c0a16" : "#08090c",
      mid: crimson ? "#b3122a" : "#565d6b",
      hi: crimson ? "#9aa3b2" : "#9aa3b2",
      red: crimson ? "#f0203a" : "#b3122a",
      voids: "#08090c",
      eye: "#f0203a",
      spark: burnSpark ? "#e9edf5" : "none",
    }
  }
  return {
    lo: crimson ? "#5c0a16" : "#565d6b",
    mid: crimson ? "#b3122a" : "#9aa3b2",
    hi: "#e9edf5",
    red: crimson ? "#b3122a" : "#b3122a",
    voids: "#08090c",
    eye: "#f0203a",
    spark: burnSpark ? "#e9edf5" : "none",
  }
}

/**
 * Pure function: turns a named being, 1-based index, explicit spec, or seed + level + state
 * into a compact, self-contained 64×64 SVG string (<= 7 paths, <= 1.2 KB at Lv 1–5).
 */
export function beingSvg(
  being: string | number | BeingSpec,
  level = 1,
  state: BeingState = "working",
  options: BeingOptions = {},
): string {
  const spec = resolveBeing(being)
  const sc = SCULPTS[spec.id] ?? SCULPTS.sable!
  const theme = options.theme ?? "dark"
  const pal = paletteFor(theme, state, spec.finish, level)
  const lv = buildLevel(level, sc)

  const lo = lv.backLo + sc.lo + lv.frontLo
  const mid = lv.backMid + sc.mid
  const hi = lv.backHi + sc.hi + lv.frontHi
  const red = lv.backRed + sc.red + lv.frontRed

  const sizeAttr = options.size ? ` width="${options.size}" height="${options.size}"` : ""
  const titleEl = options.title ? `<title>${options.title}</title>` : ""

  const paths: string[] = []
  if (lo) paths.push(`<path class="ib-lo" fill="${pal.lo}" d="${lo}"/>`)
  if (mid && pal.mid !== pal.lo) paths.push(`<path class="ib-mid" fill="${pal.mid}" d="${mid}"/>`)
  if (hi && pal.hi !== pal.lo) paths.push(`<path class="ib-hi" fill="${pal.hi}" d="${hi}"/>`)
  if (red && pal.red !== pal.lo) paths.push(`<path class="ib-r" fill="${pal.red}" d="${red}"/>`)
  if (sc.voids) paths.push(`<path class="ib-v" fill="${pal.voids}" d="${sc.voids}"/>`)
  if (sc.eye) paths.push(`<path class="ib-e" fill="${pal.eye}" d="${sc.eye}"/>`)
  if (sc.spark && pal.spark !== "none") paths.push(`<path class="ib-s" fill="${pal.spark}" d="${sc.spark}"/>`)

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"${sizeAttr} data-being="${spec.id}" data-lv="${level}" data-state="${state}">${titleEl}${paths.join("")}</svg>`
}
