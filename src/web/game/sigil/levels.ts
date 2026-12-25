/**
 * Ichor Level Marks 1 to 50 — 10 Unmistakable Heraldic Marks (One Every 5 Levels).
 * The numeric level sits beside the mark; each of the 10 marks visibly eclipses the one before.
 * Pure functions returning minimal 64x64 SVG text. Lazy-load only on Heroes / Leader views.
 */

import { renderSvg, type Shape, type SigilOpts } from "./icons.ts"

export type LevelTier = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10

export type LevelTierMeta = {
  tier: LevelTier
  rank: string
  min: number
  max: number
  title: string
}

export const LEVEL_TIERS: readonly LevelTierMeta[] = [
  { tier: 1,  rank: "Iron",      min: 1,  max: 5,  title: "Iron I · Single Chevron" },
  { tier: 2,  rank: "Iron",      min: 6,  max: 10, title: "Iron II · Twin Chevrons & Pip" },
  { tier: 3,  rank: "Steel",     min: 11, max: 15, title: "Steel I · Shield-Bound" },
  { tier: 4,  rank: "Steel",     min: 16, max: 20, title: "Steel II · Blooded Shield" },
  { tier: 5,  rank: "Silver",    min: 21, max: 25, title: "Silver I · Blade-Winged" },
  { tier: 6,  rank: "Silver",    min: 26, max: 30, title: "Silver II · Arterial Wings" },
  { tier: 7,  rank: "Crimson",   min: 31, max: 35, title: "Crimson I · Horned Crest" },
  { tier: 8,  rank: "Crimson",   min: 36, max: 40, title: "Crimson II · Crowned Diadem" },
  { tier: 9,  rank: "Sovereign", min: 41, max: 45, title: "Sovereign I · Grand Blade-Wings" },
  { tier: 10, rank: "Sovereign", min: 46, max: 50, title: "Sovereign II · Apex Imperial Crest" },
]

export function tierOfLevel(level: number): LevelTierMeta {
  const n = Math.max(1, Math.min(50, Math.round(level)))
  const idx = Math.floor((n - 1) / 5)
  return LEVEL_TIERS[idx]!
}

const TIER_SHAPES: Record<LevelTier, readonly Shape[]> = {
  // Tier 1 (L1-5): Single forged silver chevron — humble, pure silver
  1: [
    ["s1", "M12 22L32 40L52 22V30L32 48L12 30Z"],
    ["s3", "M32 40L52 22V30L32 48Z"],
  ],

  // Tier 2 (L6-10): Twin stacked chevrons + sharp forged keystone bar above
  2: [
    ["s1", "M22 14L27 10H37L42 14L38 19H26Z M12 22L32 39L52 22V29L32 46L12 29Z"],
    ["s2", "M12 34L32 51L52 34V41L32 58L12 41Z"],
    ["s3", "M32 39L52 22V29L32 46Z M32 51L52 34V41L32 58Z"],
  ],

  // Tier 3 (L11-15): Chamfered iron shield surround embracing twin chevrons
  3: [
    ["s1", "M11 10H53V36L32 57L11 36ZM16 15V34L32 50L48 34V15Z", 1],
    ["s3", "M32 10H53V36L32 57V50L48 34V15H32Z"],
    ["s2", "M20 22L32 33L44 22V28L32 39L20 28Z M20 31L32 42L44 31V37L32 48L20 37Z"],
  ],

  // Tier 4 (L16-20): Blooded Steel — shield-bound with burning arterial core spear & top notch
  4: [
    ["s1", "M11 10H26L32 5L38 10H53V36L32 57L11 36ZM16 15V34L32 50L48 34V15Z", 1],
    ["s3", "M32 5L38 10H53V36L32 57V50L48 34V15H32Z"],
    ["s2", "M20 32L32 43L44 32V38L32 49L20 38Z"],
    ["r1", "M32 17L24 27L32 37L40 27Z"],
  ],

  // Tier 5 (L21-25): Winged Silver — twin swept forged blade-wings flare from the shield flanks!
  5: [
    ["s1", "M3 15L14 21V37L5 29Z M12 11H52V36L32 56L12 36ZM17 16V34L32 49L47 34V16Z", 1],
    ["s3", "M61 15L50 21V37L59 29Z M32 11H52V36L32 56V49L47 34V16H32Z"],
    ["s2", "M21 21L32 31L43 21V27L32 37L21 27Z"],
    ["r1", "M21 31L32 41L43 31V37L32 47L21 37Z"],
  ],

  // Tier 6 (L26-30): Blood-Winged Silver — arterial wing-inlays + radiant crimson core blade!
  6: [
    ["s1", "M2 13L13 19V38L4 29Z M12 10H26L32 5L38 10H52V36L32 57L12 36ZM17 15V34L32 50L47 34V15Z", 1],
    ["s3", "M62 13L51 19V38L60 29Z M32 5L38 10H52V36L32 57V50L47 34V15H32Z"],
    ["r1", "M5 17L11 21V30L6 25Z M59 17L53 21V30L58 25Z M32 18L24 30L32 44L40 30Z"],
  ],

  // Tier 7 (L31-35): Horned Crimson — twin curved forged crown-horns rise above the winged shield!
  7: [
    ["s1", "M14 4C11 11 15 17 24 19L26 14C20 12 18 8 19 4Z M3 17L13 22V39L5 31Z"],
    ["s2", "M50 4C53 11 49 17 40 19L38 14C44 12 46 8 45 4Z M61 17L51 22V39L59 31Z"],
    ["s1", "M14 14H50V37L32 57L14 37ZM19 19V35L32 49L45 35V19Z", 1],
    ["s3", "M32 14H50V37L32 57V49L45 35V19H32Z"],
    ["r1", "M32 11L27 21H37Z M21 31L32 42L43 31V37L32 48L21 37Z M32 21L26 29L32 37L38 29Z"],
  ],

  // Tier 8 (L36-40): Crowned Crimson — jagged five-point iron diadem crowns the horned winged crest!
  8: [
    // Five-point crown diadem + wide twin wing-blades
    ["s1", "M16 7L23 13L32 4L41 13L48 7L46 17H18Z M2 16L13 21V40L4 31Z"],
    ["s3", "M32 4L41 13L48 7L46 17H32Z M62 16L51 21V40L60 31Z"],
    ["s1", "M14 16H50V38L32 58L14 38ZM19 21V36L32 50L45 36V21Z", 1],
    ["s3", "M32 16H50V38L32 58V50L45 36V21H32Z"],
    ["r1", "M4 19L11 23V32L6 27Z M60 19L53 23V32L58 27Z M32 22L22 34L32 48L42 34Z"],
  ],

  // Tier 9 (L41-45): Grand Sovereign — brand-DNA sweeping curved wing-blades embrace the crowned crest!
  9: [
    // Massive sweeping brand-DNA outer blade-wings
    ["s1", "M12 5C3 16 2 30 8 42L16 46V26C11 20 11 12 16 6Z"],
    ["s2", "M52 5C61 16 62 30 56 42L48 46V26C53 20 53 12 48 6Z"],
    // Crowned central shield
    ["s1", "M17 12L24 5L32 11L40 5L47 12V38L32 58L17 38ZM22 17V36L32 50L42 36V17Z", 1],
    ["s3", "M32 11L40 5L47 12V38L32 58V50L42 36V17H32Z"],
    // Glowing arterial wing-bevels + blazing heart blade
    ["r1", "M9 14C6 23 7 32 11 39L14 41V27C11 22 10 18 9 14Z M55 14C58 23 57 32 53 39L50 41V27C53 22 54 18 55 14Z M32 20L23 34L32 48L41 34Z"],
  ],

  // Tier 10 (L46-50): Apex Sovereign — soaring double-winged brand crest + cathedral crown spire + blazing furnace!
  10: [
    // Soaring brand-DNA double blade-wings
    ["s1", "M13 4C2 16 1 32 9 45L18 49V26C12 20 12 11 17 5Z M32 1L25 13H39Z"],
    ["s2", "M51 4C62 16 63 32 55 45L46 49V26C52 20 52 11 47 5Z"],
    // Imperial crowned shield + lower keel spire
    ["s1", "M16 13L23 7L32 13L41 7L48 13V39L32 61L16 39ZM21 18V37L32 53L43 37V18Z", 1],
    ["s3", "M32 13L41 7L48 13V39L32 61V53L43 37V18H32Z"],
    // Blazing arterial wing-flares, crown spire jewel & roaring sovereign heart!
    ["r1", "M9 13C6 23 7 34 12 42L16 44V27C12 21 11 17 9 13Z M55 13C58 23 57 34 52 42L48 44V27C52 21 53 17 55 13Z M32 18L22 34L32 51L42 34Z"],
    ["r2", "M32 18L42 34L32 51V36L37 32Z"],
  ],
}

/** Renders the heraldic Level Mark for any level 1..50 (10 distinct tiers, one every 5 levels) on 64x64. */
export function levelMark(level: number, opts?: SigilOpts): string {
  const { tier } = tierOfLevel(level)
  return renderSvg("0 0 64 64", TIER_SHAPES[tier], opts)
}

/** Renders one of the 10 level tier marks directly by tier index (1..10). */
export function levelTierMark(tier: LevelTier, opts?: SigilOpts): string {
  return renderSvg("0 0 64 64", TIER_SHAPES[tier], opts)
}
