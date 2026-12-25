/**
 * Ichor Leader & Hero Beings — procedural hard-faceted SVG masks on a 64×64 grid.
 * Pure string generator: no DOM, no dependencies, <= 7 paths and <= 1.2 KB per SVG.
 * Palette strictly from art-brief.md (no gold, no blur, no soft gradients).
 */

export type HeadKind = "skull" | "hood" | "helm" | "beast" | "wraith" | "insect" | "bird" | "titan"
export type EyeKind = "one" | "two" | "three" | "slit" | "closed" | "burning"
export type CrownKind = "none" | "horns" | "antlers" | "halo" | "spikes" | "bloodhair"
export type JawKind = "none" | "fangs" | "visor" | "beard" | "sewn"
export type Mood = "calm" | "sly" | "proud" | "grim" | "mad" | "wise"
export type RoleClass = "smith" | "scout" | "healer" | "mason" | "seer" | "warden"
export type BeingState = "resting" | "working" | "fighting" | "won"
export type BeingTheme = "dark" | "light" | "mono" | "mono-dark" | "unlit"

export type BeingSpec = {
  id: string
  name: string
  head: HeadKind
  eyes: EyeKind
  crown: CrownKind
  jaw: JawKind
  mood: Mood
  role: RoleClass
  line: string
}

export type BeingOptions = {
  theme?: BeingTheme
  /** Include explicit width/height attributes; omit for fluid CSS sizing. */
  size?: number
  /** Accessible title; omitted by default to keep inline SVGs minimal. */
  title?: string
}

/** Socket contract shared by all 8 heads so crowns, eyes, jaws and marks weld as one piece. */
type HeadGeometry = {
  lo: string
  mid: string
  hi: string
  voids: string
  crownY: number
  crownSpan: number
  eyeY: number
  eyeSpan: number
  jawY: number
  jawSpan: number
  markY: number
  /** Horizontal half-width for Lv 10 cheek-veins (inside head) and Lv 20 outer blade-flanks. */
  veinX: number
  wingX: number
  /** True when the head already carves a deep dark face-abyss (e.g. hood). */
  abyss?: boolean
}

const r = (n: number): string => {
  const v = Math.round(n * 2) / 2
  return Number.isInteger(v) ? String(v) : v.toFixed(1)
}

/** Hand-plotted 64×64 hard-faceted heads with upper-left key light and spine at x=32. */
const HEADS: Record<HeadKind, HeadGeometry> = {
  // High domed cranium, sharp flared zygomatic cheeks, deeply pinched jaw with bone-teeth notches
  skull: {
    lo: "M32 12L44.5 15L50 24L51 34L44 40L41 44L39 54L32 56L25 54L23 44L20 40L13 34L14 24L19.5 15Z",
    mid: "M32 12L44.5 15L48 24L32 23ZM23 44L32 46V56L25 54Z",
    hi: "M32 12L19.5 15L14 24L13 34L20 40L24 37L23 26L32 23Z",
    voids: "M32 37.5L35 43.5L32 42L29 43.5ZM27.5 49V55H29.5V49ZM34.5 49V55H36.5V49Z",
    crownY: 13.5, crownSpan: 11.5, eyeY: 31, eyeSpan: 8.5, jawY: 44, jawSpan: 9.5, markY: 17.5, veinX: 14, wingX: 24.5,
  },
  // Sculpted gothic cowl with strong outer blade folds and deep interior face-abyss
  hood: {
    lo: "M32 10Q46.5 16 52 29L55.5 52L45 57L32 52L19 57L8.5 52L12 29Q17.5 16 32 10Z",
    mid: "M32 10Q43.5 15 48 28L44.5 48L50 50L48.5 29Q43.5 16 32 13.5Z",
    hi: "M32 10Q17.5 16 12 29L8.5 52L19 57L21.5 48L18.5 29Q22 18 32 14.5Z",
    voids: "M32 20Q41 24.5 43 33.5L41 48.5L32 45L23 48.5L21 33.5Q23 24.5 32 20Z",
    crownY: 14, crownSpan: 10.5, eyeY: 33, eyeSpan: 7.5, jawY: 43, jawSpan: 9.5, markY: 13.5, veinX: 16.5, wingX: 27,
    abyss: true,
  },
  // Faceted armored sallet/greathelm with central keel and flared lower cheek-guards
  helm: {
    lo: "M32 10L43 14L49 23L51 39L44 47L32 57L20 47L13 39L15 23L21 14Z",
    mid: "M32 10L43 14L46.5 23L32 25ZM20 42L32 47V57L20 47Z",
    hi: "M32 10L21 14L15 23L16 27L32 25ZM14 35L32 38V57L20 47L13 39Z",
    voids: "M32 41L34 49L32 52L30 49Z",
    crownY: 12.5, crownSpan: 10.5, eyeY: 31, eyeSpan: 8.5, jawY: 42.5, jawSpan: 11, markY: 16.5, veinX: 14.5, wingX: 25,
  },
  // High pointed predator ears, broad flared cheek-blades, sharp lupine muzzle
  beast: {
    lo: "M11 8L24 18H40L53 8L50 24L56 32L44 43L32 56L20 43L8 32L14 24Z",
    mid: "M40 18L53 8L48 23L38 24ZM21 41L32 47.5V56L20 43Z",
    hi: "M11 8L24 18H32V47.5L21 41L8 32L14 24Z",
    voids: "M28.5 46H35.5L32 50.5Z",
    crownY: 17, crownSpan: 8, eyeY: 31.5, eyeSpan: 9, jawY: 43, jawSpan: 9.5, markY: 20, veinX: 15.5, wingX: 26.5,
  },
  // Sweeping concave scythe-cheeks and deep twin-bladed forked spirit chin
  wraith: {
    lo: "M32 10L46 16L51 26Q44 37 44 46L39.5 58L32 47.5L24.5 58L20 46Q20 37 13 26L18 16Z",
    mid: "M32 10L46 16L48 25L32 22ZM32 39L40 46L39.5 58L32 47.5Z",
    hi: "M32 10L18 16L13 26Q20 37 20 46L24.5 58L28 47Q24 36 22 25L32 21Z",
    voids: "",
    crownY: 13.5, crownSpan: 10, eyeY: 31, eyeSpan: 8, jawY: 42, jawSpan: 8.5, markY: 17, veinX: 11.5, wingX: 24,
  },
  // High wide compound eye lobes + notched brow + unmistakable open curved pincer mandibles
  insect: {
    lo: "M21 13L32 17L43 13L57 21L54 35L44 43L43 56L34.5 58L36.5 47L32 45L27.5 47L29.5 58L21 56L20 43L10 35L7 21Z",
    mid: "M32 17L43 13L53 22L32 26ZM26 39L32 42L38 39L36.5 47L32 45L27.5 47Z",
    hi: "M21 13L32 17V42L26 39L27.5 47L29.5 58L21 56L20 43L10 35L7 21Z",
    voids: "",
    crownY: 14, crownSpan: 10, eyeY: 29, eyeSpan: 11, jawY: 42, jawSpan: 9, markY: 19, veinX: 16, wingX: 26.5,
  },
  // Swept-up owl/raven wing-brows plunging into a long dominant central hooked dagger-beak
  bird: {
    lo: "M7 16L22 15L32 12L42 15L57 16L49 33L40 39L32 59L24 39L15 33Z",
    mid: "M32 12L42 15L53 18L47 31L32 24ZM32 33L40 39L32 59Z",
    hi: "M7 16L22 15L32 12V59L24 39L15 33Z",
    voids: "",
    crownY: 13.5, crownSpan: 9.5, eyeY: 27.5, eyeSpan: 9.5, jawY: 42, jawSpan: 9, markY: 16.5, veinX: 13.5, wingX: 24.5,
  },
  // Massive brutalist squared architectural monolith with stepped buttresses and flat anvil jaw
  titan: {
    lo: "M15 12H49L53 20V41L46 55H18L11 41V20Z",
    mid: "M32 12H49L51 20H32ZM18 45H46V55H18Z",
    hi: "M15 12H32V55H18L11 41V20Z",
    voids: "M24.5 48V55H28V48ZM36 48V55H39.5V48Z",
    crownY: 12, crownSpan: 13, eyeY: 31, eyeSpan: 9.5, jawY: 43, jawSpan: 13, markY: 16.5, veinX: 16, wingX: 26.5,
  },
}

type PartPaths = { lo?: string; mid?: string; hi?: string; voids?: string; blood?: string }

function buildCrown(kind: CrownKind, h: HeadGeometry): PartPaths {
  const y = h.crownY
  const s = h.crownSpan
  if (kind === "none") return {}

  if (kind === "horns") {
    const lx0 = 32 - s
    const rx0 = 32 + s
    const lxOut = Math.max(3, lx0 - 13)
    const rxOut = Math.min(61, rx0 + 13)
    const lxTip = Math.max(7, lx0 - 3.5)
    const rxTip = Math.min(57, rx0 + 3.5)
    return {
      lo:
        `M${r(lx0 - 1)} ${r(y + 5)}Q${r(lxOut)} ${r(y + 2)} ${r(lxTip)} 3.5Q${r(lxOut + 6.5)} ${r(y - 1.5)} ${r(lx0 + 4.5)} ${r(y + 2)}Z` +
        `M${r(rx0 + 1)} ${r(y + 5)}Q${r(rxOut)} ${r(y + 2)} ${r(rxTip)} 3.5Q${r(rxOut - 6.5)} ${r(y - 1.5)} ${r(rx0 - 4.5)} ${r(y + 2)}Z`,
      hi: `M${r(lx0 - 1)} ${r(y + 5)}Q${r(lxOut)} ${r(y + 2)} ${r(lxTip)} 3.5Q${r(lxOut + 3.5)} ${r(y - 0.5)} ${r(lx0 + 2)} ${r(y + 3)}Z`,
      mid: `M${r(rxTip)} 3.5Q${r(rxOut - 6.5)} ${r(y - 1.5)} ${r(rx0 - 4.5)} ${r(y + 2)}L${r(rx0 - 1.5)} ${r(y + 3.5)}Q${r(rxOut - 4)} ${r(y)} ${r(rxTip)} 3.5Z`,
    }
  }

  if (kind === "antlers") {
    const lx = 32 - s + 0.5
    const rx = 32 + s - 0.5
    const lOut = Math.max(3.5, lx - 14)
    const rOut = Math.min(60.5, rx + 14)
    const lIn = Math.max(11, lx - 2.5)
    const rIn = Math.min(53, rx + 2.5)
    const lPath = `M${r(lx - 1)} ${r(y + 4.5)}L${r(lOut)} 10L${r(lOut + 4)} 8.5L${r(lx - 4.5)} ${r(y - 1.5)}L${r(lIn)} 3.5L${r(lIn + 4)} 4.5L${r(lx - 0.5)} ${r(y - 0.5)}L${r(lx + 4)} ${r(y + 3)}Z`
    const rPath = `M${r(rx + 1)} ${r(y + 4.5)}L${r(rOut)} 10L${r(rOut - 4)} 8.5L${r(rx + 4.5)} ${r(y - 1.5)}L${r(rIn)} 3.5L${r(rIn - 4)} 4.5L${r(rx + 0.5)} ${r(y - 0.5)}L${r(rx - 4)} ${r(y + 3)}Z`
    return { lo: lPath + rPath, hi: lPath, mid: `M${r(rIn)} 3.5L${r(rIn - 4)} 4.5L${r(rx + 0.5)} ${r(y - 0.5)}L${r(rx + 3.5)} ${r(y - 1)}Z` }
  }

  if (kind === "halo") {
    const top = 3.5
    const side = Math.min(25, s + 9.5)
    const cy = y + 4
    const lArc = `M${r(32 - side)} ${r(cy)}C${r(32 - side)} ${r(top + 3)} ${r(32 - side * 0.6)} ${r(top)} 29.5 ${r(top)}V${r(top + 3.5)}C${r(32 - side * 0.55)} ${r(top + 3.5)} ${r(32 - side + 3.5)} ${r(top + 5.5)} ${r(32 - side + 3.5)} ${r(cy)}Z`
    const rArc = `M${r(32 + side)} ${r(cy)}C${r(32 + side)} ${r(top + 3)} ${r(32 + side * 0.6)} ${r(top)} 34.5 ${r(top)}V${r(top + 3.5)}C${r(32 + side * 0.55)} ${r(top + 3.5)} ${r(32 + side - 3.5)} ${r(top + 5.5)} ${r(32 + side - 3.5)} ${r(cy)}Z`
    return { lo: lArc + rArc, hi: lArc, mid: `M34.5 ${r(top)}C${r(32 + side * 0.6)} ${r(top)} ${r(32 + side - 1)} ${r(top + 3)} ${r(32 + side - 1)} ${r(cy - 4)}L${r(32 + side - 3.5)} ${r(cy - 3)}C${r(32 + side - 4)} ${r(top + 5)} ${r(32 + side * 0.55)} ${r(top + 3.5)} 34.5 ${r(top + 3.5)}Z` }
  }

  if (kind === "spikes") {
    const lx = 32 - s
    const rx = 32 + s
    const lTip = Math.max(7.5, lx - 5.5)
    const rTip = Math.min(56.5, rx + 5.5)
    return {
      lo:
        `M27.5 ${r(y + 3)}L32 3L36.5 ${r(y + 3)}Z` +
        `M${r(lx - 1)} ${r(y + 4.5)}L${r(lTip)} 6L${r(lx + 5.5)} ${r(y + 2)}Z` +
        `M${r(rx + 1)} ${r(y + 4.5)}L${r(rTip)} 6L${r(rx - 5.5)} ${r(y + 2)}Z`,
      hi:
        `M27.5 ${r(y + 3)}L32 3V${r(y + 3)}Z` +
        `M${r(lx - 1)} ${r(y + 4.5)}L${r(lTip)} 6L${r(lx + 2.5)} ${r(y + 3)}Z`,
      mid: `M32 3L36.5 ${r(y + 3)}H32Z`,
    }
  }

  // bloodhair: tall sweeping arterial blade-flames echoing the crimson bloom of src/web/brand/icon.svg
  const lx = 32 - s + 1
  const rx = 32 + s - 1
  const cFlame = `M26.5 ${r(y + 3.5)}Q27.5 8.5 32 3Q36.5 8.5 37.5 ${r(y + 3.5)}Z`
  const lFlame = `M${r(lx - 1.5)} ${r(y + 4.5)}Q${r(lx - 6)} 10 ${r(lx - 2)} 5Q${r(lx + 3)} 9 ${r(lx + 5.5)} ${r(y + 3)}Z`
  const rFlame = `M${r(rx + 1.5)} ${r(y + 4.5)}Q${r(rx + 6)} 10 ${r(rx + 2)} 5Q${r(rx - 3)} 9 ${r(rx - 5.5)} ${r(y + 3)}Z`
  return {
    lo: cFlame + lFlame + rFlame,
    blood: cFlame + lFlame + rFlame,
    hi: `M28.5 ${r(y + 2)}Q29.5 9 32 4.5Q31 10 30.5 ${r(y + 2)}Z`,
  }
}

function buildJaw(kind: JawKind, h: HeadGeometry): PartPaths {
  const y = h.jawY
  const s = h.jawSpan
  if (kind === "none") return {}

  if (kind === "fangs") {
    const lx = 32 - s + 1.5
    const rx = 32 + s - 1.5
    const tipY = 60
    return {
      lo:
        `M${r(lx - 3.5)} ${r(y - 2)}L${r(lx + 3.5)} ${r(y + 0.5)}Q${r(lx + 1.5)} ${r(y + 10)} ${r(lx - 2)} ${r(tipY)}Q${r(lx - 3.5)} ${r(y + 9)} ${r(lx - 3.5)} ${r(y - 2)}Z` +
        `M${r(rx + 3.5)} ${r(y - 2)}L${r(rx - 3.5)} ${r(y + 0.5)}Q${r(rx - 1.5)} ${r(y + 10)} ${r(rx + 2)} ${r(tipY)}Q${r(rx + 3.5)} ${r(y + 9)} ${r(rx + 3.5)} ${r(y - 2)}Z`,
      hi: `M${r(lx - 3.5)} ${r(y - 2)}L${r(lx + 1)} ${r(y)}Q${r(lx - 0.5)} ${r(y + 9.5)} ${r(lx - 2)} ${r(tipY)}Q${r(lx - 3.5)} ${r(y + 9)} ${r(lx - 3.5)} ${r(y - 2)}Z`,
      mid: `M${r(rx - 3.5)} ${r(y + 0.5)}L${r(rx)} ${r(y)}Q${r(rx + 0.5)} ${r(y + 9.5)} ${r(rx + 2)} ${r(tipY)}Q${r(rx - 1)} ${r(y + 9.5)} ${r(rx - 3.5)} ${r(y + 0.5)}Z`,
      voids: `M${r(lx + 2.5)} ${r(y + 1)}H${r(rx - 2.5)}L32 ${r(y + 6.5)}Z`,
    }
  }

  if (kind === "visor") {
    const w = s + 3.5
    const bot = Math.min(59.5, y + 14.5)
    return {
      lo: `M${r(32 - w)} ${r(y - 1.5)}L32 ${r(y + 2.5)}L${r(32 + w)} ${r(y - 1.5)}L${r(32 + w - 2.5)} ${r(y + 8.5)}L32 ${r(bot)}L${r(32 - w + 2.5)} ${r(y + 8.5)}Z`,
      mid: `M32 ${r(y + 2.5)}L${r(32 + w)} ${r(y - 1.5)}L${r(32 + w - 2)} ${r(y + 4)}L32 ${r(y + 6.5)}Z`,
      hi: `M${r(32 - w)} ${r(y - 1.5)}L32 ${r(y + 2.5)}V${r(bot)}L${r(32 - w + 2.5)} ${r(y + 8.5)}Z`,
      voids: `M23.5 ${r(y + 3.5)}L29 ${r(y + 5.5)}V${r(y + 9)}L24.5 ${r(y + 7)}ZM40.5 ${r(y + 3.5)}L35 ${r(y + 5.5)}V${r(y + 9)}L39.5 ${r(y + 7)}Z`,
    }
  }

  if (kind === "beard") {
    const w = s + 2.5
    const bot = 60.5
    return {
      lo: `M${r(32 - w)} ${r(y - 1)}H${r(32 + w)}L${r(32 + w - 2)} ${r(y + 9.5)}L${r(32 + w * 0.45)} ${r(y + 13)}L32 ${r(bot)}L${r(32 - w * 0.45)} ${r(y + 13)}L${r(32 - w + 2)} ${r(y + 9.5)}Z`,
      mid: `M27 ${r(y + 1)}H37L35.5 ${r(y + 11)}L32 ${r(bot)}L28.5 ${r(y + 11)}Z`,
      hi: `M${r(32 - w)} ${r(y - 1)}H27.5L28.5 ${r(y + 11)}L32 ${r(bot)}L${r(32 - w * 0.45)} ${r(y + 13)}L${r(32 - w + 2)} ${r(y + 9.5)}Z`,
    }
  }

  // sewn: notched into 4 crisp void bays separated by 3 intact vertical silver stitch bars (never clipped by paint order!)
  const w = Math.max(9.5, s)
  const y0 = r(y + 2)
  const y1 = r(y + 6.5)
  return {
    voids:
      `M${r(32 - w)} ${y0}H25V${y1}H${r(32 - w)}Z` +
      `M27.5 ${y0}H30.5V${y1}H27.5Z` +
      `M33.5 ${y0}H36.5V${y1}H33.5Z` +
      `M39 ${y0}H${r(32 + w)}V${y1}H39Z`,
    hi: `M25 ${r(y + 0.5)}H27.5V${r(y + 8)}H25ZM30.5 ${r(y + 0.5)}H33.5V${r(y + 8)}H30.5Z`,
    mid: `M36.5 ${r(y + 0.5)}H39V${r(y + 8)}H36.5Z`,
  }
}

type EyePaths = { voids: string; eye: string; spark: string }

function buildEyes(kind: EyeKind, h: HeadGeometry, mood: Mood): EyePaths {
  const y = h.eyeY
  const s = h.eyeSpan
  const needSocket = !h.abyss

  if (kind === "one") {
    const tilt = mood === "mad" ? 1.5 : mood === "sly" ? -1 : 0
    return {
      voids: needSocket ? `M21.5 ${r(y)}L32 ${r(y - 6.5)}L42.5 ${r(y)}L32 ${r(y + 6.5)}Z` : "",
      eye: `M25 ${r(y + tilt * 0.5)}L32 ${r(y - 4.5)}L39 ${r(y - tilt * 0.5)}L32 ${r(y + 4.5)}Z`,
      spark: `M30.5 ${r(y)}L32 ${r(y - 3)}L33.5 ${r(y)}L32 ${r(y + 3)}Z`,
    }
  }

  if (kind === "slit") {
    const w = s + 4.5
    const slant = mood === "grim" ? 1.5 : mood === "proud" ? -1.5 : 0
    return {
      voids: needSocket
        ? `M${r(32 - w - 1.5)} ${r(y - 3.5 + slant)}L32 ${r(y - 2)}L${r(32 + w + 1.5)} ${r(y - 3.5 + slant)}L${r(32 + w)} ${r(y + 4 + slant * 0.5)}L32 ${r(y + 2.5)}L${r(32 - w)} ${r(y + 4 + slant * 0.5)}Z`
        : "",
      eye: `M${r(32 - w)} ${r(y - 1.5 + slant)}L32 ${r(y - 0.5)}L${r(32 + w)} ${r(y - 1.5 + slant)}L${r(32 + w - 1)} ${r(y + 2 + slant * 0.5)}L32 ${r(y + 1.5)}L${r(32 - w + 1)} ${r(y + 2 + slant * 0.5)}Z`,
      spark: `M${r(32 - w * 0.65)} ${r(y + slant * 0.35)}H${r(32 + w * 0.65)}V${r(y + 1.2 + slant * 0.35)}H${r(32 - w * 0.65)}Z`,
    }
  }

  if (kind === "closed") {
    const lx = 32 - s
    const rx = 32 + s
    const drop = mood === "wise" ? 3 : 2.5
    return {
      voids: needSocket
        ? `M${r(lx - 5)} ${r(y - 1.5)}Q${r(lx)} ${r(y + 4.5)} ${r(lx + 4.5)} ${r(y - 0.5)}L${r(lx + 4.5)} ${r(y + 2.5)}Q${r(lx)} ${r(y + 6.5)} ${r(lx - 5)} ${r(y + 1.5)}Z` +
          `M${r(rx + 5)} ${r(y - 1.5)}Q${r(rx)} ${r(y + 4.5)} ${r(rx - 4.5)} ${r(y - 0.5)}L${r(rx - 4.5)} ${r(y + 2.5)}Q${r(rx)} ${r(y + 6.5)} ${r(rx + 5)} ${r(y + 1.5)}Z`
        : "",
      eye:
        `M${r(lx - 4.5)} ${r(y - 1)}Q${r(lx)} ${r(y + drop + 1.5)} ${r(lx + 4)} ${r(y)}Q${r(lx)} ${r(y + drop - 1)} ${r(lx - 4.5)} ${r(y - 1)}Z` +
        `M${r(rx + 4.5)} ${r(y - 1)}Q${r(rx)} ${r(y + drop + 1.5)} ${r(rx - 4)} ${r(y)}Q${r(rx)} ${r(y + drop - 1)} ${r(rx + 4.5)} ${r(y - 1)}Z`,
      spark:
        `M${r(lx - 2)} ${r(y + 1.5)}H${r(lx + 2)}V${r(y + 2.5)}H${r(lx - 2)}Z` +
        `M${r(rx - 2)} ${r(y + 1.5)}H${r(rx + 2)}V${r(y + 2.5)}H${r(rx - 2)}Z`,
    }
  }

  if (kind === "burning") {
    const lx = 32 - s
    const rx = 32 + s
    const madTilt = mood === "mad" ? 2 : 0
    return {
      voids: needSocket
        ? `M${r(lx - 5.5)} ${r(y - 6.5)}Q${r(lx + 1)} ${r(y - 3)} ${r(lx + 4.5)} ${r(y + 0.5)}L${r(lx + 2.5)} ${r(y + 4.5)}L${r(lx - 4.5)} ${r(y + 2.5)}Z` +
          `M${r(rx + 5.5)} ${r(y - 6.5 + madTilt)}Q${r(rx - 1)} ${r(y - 3)} ${r(rx - 4.5)} ${r(y + 0.5)}L${r(rx - 2.5)} ${r(y + 4.5)}L${r(rx + 4.5)} ${r(y + 2.5)}Z`
        : "",
      eye:
        `M${r(lx - 4.5)} ${r(y - 6)}Q${r(lx + 0.5)} ${r(y - 2)} ${r(lx + 3.5)} ${r(y + 1)}L${r(lx + 1.5)} ${r(y + 3.5)}Q${r(lx - 2.5)} ${r(y + 2)} ${r(lx - 4.5)} ${r(y - 6)}Z` +
        `M${r(rx + 4.5)} ${r(y - 6 + madTilt)}Q${r(rx - 0.5)} ${r(y - 2)} ${r(rx - 3.5)} ${r(y + 1)}L${r(rx - 1.5)} ${r(y + 3.5)}Q${r(rx + 2.5)} ${r(y + 2)} ${r(rx + 4.5)} ${r(y - 6 + madTilt)}Z`,
      spark:
        `M${r(lx - 2)} ${r(y - 1.5)}L${r(lx + 1.5)} ${r(y + 1)}L${r(lx - 1)} ${r(y + 2)}Z` +
        `M${r(rx + 2)} ${r(y - 1.5 + madTilt * 0.4)}L${r(rx - 1.5)} ${r(y + 1)}L${r(rx + 1)} ${r(y + 2)}Z`,
    }
  }

  if (kind === "three") {
    const lx = 32 - s
    const rx = 32 + s
    const ey = y + 1.5
    const ty = y - 5.5
    return {
      voids: needSocket
        ? `M${r(lx - 5)} ${r(ey - 1.5)}L${r(lx)} ${r(ey - 3)}L${r(lx + 4.5)} ${r(ey + 0.5)}L${r(lx)} ${r(ey + 3.5)}Z` +
          `M${r(rx + 5)} ${r(ey - 1.5)}L${r(rx)} ${r(ey - 3)}L${r(rx - 4.5)} ${r(ey + 0.5)}L${r(rx)} ${r(ey + 3.5)}Z` +
          `M32 ${r(ty - 4.5)}L36 ${r(ty)}L32 ${r(ty + 4.5)}L28 ${r(ty)}Z`
        : "",
      eye:
        `M${r(lx - 4)} ${r(ey - 0.5)}L${r(lx)} ${r(ey - 2)}L${r(lx + 3.5)} ${r(ey + 0.5)}L${r(lx)} ${r(ey + 2.5)}Z` +
        `M${r(rx + 4)} ${r(ey - 0.5)}L${r(rx)} ${r(ey - 2)}L${r(rx - 3.5)} ${r(ey + 0.5)}L${r(rx)} ${r(ey + 2.5)}Z` +
        `M32 ${r(ty - 3.5)}L34.5 ${r(ty)}L32 ${r(ty + 3.5)}L29.5 ${r(ty)}Z`,
      spark: `M31 ${r(ty)}L32 ${r(ty - 2)}L33 ${r(ty)}L32 ${r(ty + 2)}Z`,
    }
  }

  // two: sharp heraldic almond/diamond cuts sculpted by mood
  const lx = 32 - s
  const rx = 32 + s
  const lOut = mood === "grim" ? y - 2.5 : mood === "proud" ? y - 2 : mood === "sly" ? y - 0.5 : mood === "mad" ? y - 3 : y - 0.5
  const lIn = mood === "grim" ? y + 2 : mood === "proud" ? y + 0.5 : mood === "sly" ? y + 1.5 : mood === "mad" ? y + 0.5 : y + 0.5
  const rOut = mood === "grim" ? y - 2.5 : mood === "proud" ? y - 2 : mood === "sly" ? y - 3 : mood === "mad" ? y - 0.5 : y - 0.5
  const rIn = mood === "grim" ? y + 2 : mood === "proud" ? y + 0.5 : mood === "sly" ? y + 2 : mood === "mad" ? y + 2 : y + 0.5
  const lMidT = (lOut + lIn) / 2 - (mood === "mad" ? 3 : mood === "sly" ? 1.5 : 2.2)
  const lMidB = (lOut + lIn) / 2 + (mood === "mad" ? 3 : mood === "sly" ? 1.5 : 2.2)
  const rMidT = (rOut + rIn) / 2 - (mood === "mad" ? 1.3 : mood === "sly" ? 1.5 : 2.2)
  const rMidB = (rOut + rIn) / 2 + (mood === "mad" ? 1.3 : mood === "sly" ? 1.5 : 2.2)

  return {
    voids: needSocket
      ? `M${r(lx - 5.5)} ${r(lOut)}L${r(lx)} ${r(lMidT - 1.5)}L${r(lx + 4.5)} ${r(lIn)}L${r(lx)} ${r(lMidB + 1.5)}Z` +
        `M${r(rx + 5.5)} ${r(rOut)}L${r(rx)} ${r(rMidT - 1.5)}L${r(rx - 4.5)} ${r(rIn)}L${r(rx)} ${r(rMidB + 1.5)}Z`
      : "",
    eye:
      `M${r(lx - 4.5)} ${r(lOut)}L${r(lx)} ${r(lMidT)}L${r(lx + 3.5)} ${r(lIn)}L${r(lx)} ${r(lMidB)}Z` +
      `M${r(rx + 4.5)} ${r(rOut)}L${r(rx)} ${r(rMidT)}L${r(rx - 3.5)} ${r(rIn)}L${r(rx)} ${r(rMidB)}Z`,
    spark:
      `M${r(lx - 1.5)} ${r((lOut + lIn) / 2)}L${r(lx)} ${r((lOut + lIn) / 2 - 1.2)}L${r(lx + 1.5)} ${r((lOut + lIn) / 2)}L${r(lx)} ${r((lOut + lIn) / 2 + 1.2)}Z` +
      `M${r(rx - 1.5)} ${r((rOut + rIn) / 2)}L${r(rx)} ${r((rOut + rIn) / 2 - 1.2)}L${r(rx + 1.5)} ${r((rOut + rIn) / 2)}L${r(rx)} ${r((rOut + rIn) / 2 + 1.2)}Z`,
  }
}

/** Class hint mark: crisp forged glyph welded to brow (or chin when triad third eye occupies brow). */
function buildRoleMark(role: RoleClass, h: HeadGeometry, eyes: EyeKind, jaw: JawKind): string {
  const useChin = eyes === "three" && jaw === "none" && h.markY > 15
  const y = useChin ? Math.min(47, h.jawY + 1) : eyes === "three" ? Math.max(12, h.markY - 3) : h.markY

  switch (role) {
    case "smith": // forged anvil silhouette
      return `M27 ${r(y)}H37L35 ${r(y + 2)}H34V${r(y + 3.5)}H36V${r(y + 5)}H28V${r(y + 3.5)}H30V${r(y + 2)}H29Z`
    case "scout": // sharp upward speed chevron
      return `M27 ${r(y + 4.5)}L32 ${r(y - 0.5)}L37 ${r(y + 4.5)}L34.5 ${r(y + 5)}L32 ${r(y + 2)}L29.5 ${r(y + 5)}Z`
    case "healer": // bold blood vessel cross
      return `M30.5 ${r(y - 0.5)}H33.5V${r(y + 1)}H35.5V${r(y + 4)}H33.5V${r(y + 5.5)}H30.5V${r(y + 4)}H28.5V${r(y + 1)}H30.5Z`
    case "mason": // stepped keystone arch
      return `M27.5 ${r(y + 5)}V${r(y)}H36.5V${r(y + 5)}H34V${r(y + 2)}H30V${r(y + 5)}Z`
    case "seer": // tall vertical sight diamond
      return `M32 ${r(y - 1)}L35 ${r(y + 2)}L32 ${r(y + 5.5)}L29 ${r(y + 2)}Z`
    case "warden": // heavy downward shield chevron
      return `M27 ${r(y)}L32 ${r(y + 2.5)}L37 ${r(y)}L36 ${r(y + 2.5)}L32 ${r(y + 5.5)}L28 ${r(y + 2.5)}Z`
  }
}

/**
 * Level growth additions (zero detached debris, stays 100% the same being, compact bytes):
 * - Lv 1: Base forged being; class mark carved in shadow.
 * - Lv 5: Class mark ignites in arterial red.
 * - Lv 10: Welded arterial cheek-veins carved flush inside the mask + brow crown-spark.
 * - Lv 20: Exalted outer forged blade-wings fitted to head clearance (echoing src/web/brand/icon.svg).
 */
function buildLevelGrowth(level: number, h: HeadGeometry): PartPaths {
  const out: PartPaths = {}
  if (level >= 10) {
    const vx = h.veinX
    const vy = h.eyeY + 5.5
    out.blood =
      `M30.5 ${r(h.crownY)}L32 ${r(h.crownY - 3)}L33.5 ${r(h.crownY)}L32 ${r(h.crownY + 1.5)}Z` +
      `M${r(32 - vx)} ${r(vy)}L${r(32 - vx + 3.5)} ${r(vy + 4)}L${r(32 - vx + 1)} ${r(vy + 4.5)}Z` +
      `M${r(32 + vx)} ${r(vy)}L${r(32 + vx - 3.5)} ${r(vy + 4)}L${r(32 + vx - 1)} ${r(vy + 4.5)}Z`
  }
  if (level >= 20) {
    const lx = Math.max(3, 32 - h.wingX)
    const rx = Math.min(61, 32 + h.wingX)
    const lWing = `M${r(lx + 2)} 21Q${r(lx - 2.5)} 37 ${r(lx + 7)} 56L${r(lx + 4.5)} 44Q${r(lx + 1.5)} 34 ${r(lx + 4)} 24Z`
    const rWing = `M${r(rx - 2)} 21Q${r(rx + 2.5)} 37 ${r(rx - 7)} 56L${r(rx - 4.5)} 44Q${r(rx - 1.5)} 34 ${r(rx - 4)} 24Z`
    out.lo = lWing + rWing
    out.hi = lWing
    out.blood = (out.blood ?? "") + `M${r(lx + 4.5)} 44L${r(lx + 7)} 56L${r(lx + 2.5)} 49ZM${r(rx - 4.5)} 44L${r(rx - 7)} 56L${r(rx - 2.5)} 49Z`
  }
  return out
}

type Palette = { lo: string; mid: string; hi: string; voids: string; blood: string; eye: string; spark: string }

function paletteFor(theme: BeingTheme, state: BeingState): Palette {
  if (theme === "mono") {
    return { lo: "#08090c", mid: "#08090c", hi: "#08090c", voids: "#ffffff", blood: "#08090c", eye: "#ffffff", spark: "none" }
  }
  if (theme === "mono-dark") {
    return { lo: "#e9edf5", mid: "#e9edf5", hi: "#e9edf5", voids: "#08090c", blood: "#e9edf5", eye: "#08090c", spark: "none" }
  }
  if (theme === "unlit") {
    return { lo: "#565d6b", mid: "#565d6b", hi: "#9aa3b2", voids: "#08090c", blood: "#5c0a16", eye: "#5c0a16", spark: "none" }
  }

  const light = theme === "light"
  if (state === "resting") {
    return light
      ? { lo: "#08090c", mid: "#565d6b", hi: "#565d6b", voids: "#08090c", blood: "#5c0a16", eye: "#5c0a16", spark: "none" }
      : { lo: "#565d6b", mid: "#565d6b", hi: "#9aa3b2", voids: "#08090c", blood: "#5c0a16", eye: "#5c0a16", spark: "none" }
  }
  if (state === "fighting") {
    return light
      ? { lo: "#5c0a16", mid: "#08090c", hi: "#565d6b", voids: "#08090c", blood: "#f0203a", eye: "#f0203a", spark: "#e9edf5" }
      : { lo: "#5c0a16", mid: "#9aa3b2", hi: "#e9edf5", voids: "#08090c", blood: "#f0203a", eye: "#f0203a", spark: "#e9edf5" }
  }
  if (state === "won") {
    return light
      ? { lo: "#08090c", mid: "#565d6b", hi: "#9aa3b2", voids: "#08090c", blood: "#f0203a", eye: "#f0203a", spark: "#e9edf5" }
      : { lo: "#565d6b", mid: "#e9edf5", hi: "#e9edf5", voids: "#08090c", blood: "#f0203a", eye: "#e9edf5", spark: "#f0203a" }
  }
  // working (default active)
  return light
    ? { lo: "#08090c", mid: "#565d6b", hi: "#9aa3b2", voids: "#08090c", blood: "#b3122a", eye: "#f0203a", spark: "none" }
    : { lo: "#565d6b", mid: "#9aa3b2", hi: "#e9edf5", voids: "#08090c", blood: "#b3122a", eye: "#f0203a", spark: "none" }
}

/** First round: 24 curated beings across all 8 heads (3 each), 6 classes (4 each), 6 moods (4 each). */
export const BEINGS: readonly BeingSpec[] = [
  // SKULL (3)
  { id: "marrow", name: "Marrow", head: "skull", eyes: "two", crown: "none", jaw: "none", mood: "grim", role: "scout", line: "Bare bone and grim eyes; reads the cold trace of a bug before the trail warms." },
  { id: "ashcrown", name: "Ashcrown", head: "skull", eyes: "three", crown: "halo", jaw: "none", mood: "wise", role: "seer", line: "Crowned in broken iron; names the fracture before the wall cracks." },
  { id: "gristle", name: "Gristle", head: "skull", eyes: "burning", crown: "spikes", jaw: "fangs", mood: "mad", role: "smith", line: "Spiked and grinning; hammers every loose bolt until it sings." },

  // HOOD (3)
  { id: "vesper", name: "Vesper", head: "hood", eyes: "closed", crown: "halo", jaw: "none", mood: "calm", role: "mason", line: "Builds behind sealed eyes; every seam lands square on the first try." },
  { id: "shade", name: "Shade", head: "hood", eyes: "two", crown: "none", jaw: "visor", mood: "sly", role: "scout", line: "Slips through tangled code and returns with the one line that matters." },
  { id: "cinder", name: "Cinder", head: "hood", eyes: "one", crown: "bloodhair", jaw: "none", mood: "proud", role: "smith", line: "One burning gaze beneath a crest of blood; never ships half-forged work." },

  // HELM (3)
  { id: "sable", name: "Sable", head: "helm", eyes: "slit", crown: "spikes", jaw: "visor", mood: "proud", role: "smith", line: "Spiked greathelm and razor visor; turns rough specs into tempered steel." },
  { id: "kestrel", name: "Kestrel", head: "helm", eyes: "two", crown: "horns", jaw: "none", mood: "sly", role: "scout", line: "Horned and swift; tests every edge before the Judge can strike." },
  { id: "anvil", name: "Anvil", head: "helm", eyes: "one", crown: "none", jaw: "beard", mood: "grim", role: "warden", line: "One furnace eye above an iron beard; holds the line when builds break." },

  // BEAST (3)
  { id: "bramble", name: "Bramble", head: "beast", eyes: "two", crown: "antlers", jaw: "none", mood: "wise", role: "healer", line: "Antlered hound of the ward; mends regressions without leaving scars." },
  { id: "fenris", name: "Fenris", head: "beast", eyes: "burning", crown: "none", jaw: "fangs", mood: "grim", role: "warden", line: "Fanged sentinel with furnace eyes; guards the gate and bites back." },
  { id: "trick", name: "Trick", head: "beast", eyes: "one", crown: "horns", jaw: "sewn", mood: "mad", role: "seer", line: "Stitched mouth and one wild eye; spots absurd failures nobody predicted." },

  // WRAITH (3)
  { id: "veil", name: "Veil", head: "wraith", eyes: "closed", crown: "none", jaw: "none", mood: "calm", role: "seer", line: "Quiet twin-bladed spirit; weighs the whole system in a single breath." },
  { id: "scorn", name: "Scorn", head: "wraith", eyes: "slit", crown: "horns", jaw: "sewn", mood: "sly", role: "warden", line: "Horned wraith with a sewn veil; rejects weak work without a word." },
  { id: "flare", name: "Flare", head: "wraith", eyes: "burning", crown: "bloodhair", jaw: "none", mood: "mad", role: "healer", line: "Cauterizes rot with arterial fire so the rest of the codebase lives." },

  // INSECT (3)
  { id: "mantis", name: "Mantis", head: "insect", eyes: "two", crown: "antlers", jaw: "none", mood: "sly", role: "scout", line: "Patient carapace and forked feelers; strikes only when the map is clear." },
  { id: "scarab", name: "Scarab", head: "insect", eyes: "one", crown: "halo", jaw: "none", mood: "proud", role: "mason", line: "Haloed beetle with open mandibles; locks every layer into place." },
  { id: "chitin", name: "Chitin", head: "insect", eyes: "three", crown: "spikes", jaw: "sewn", mood: "grim", role: "healer", line: "Three-eyed surgeon in spiked shell; stitches broken flows back tight." },

  // BIRD (3)
  { id: "corvus", name: "Corvus", head: "bird", eyes: "three", crown: "none", jaw: "none", mood: "wise", role: "seer", line: "Triad-eyed raven mask; sees three moves ahead across every branch." },
  { id: "shrike", name: "Shrike", head: "bird", eyes: "slit", crown: "spikes", jaw: "none", mood: "proud", role: "smith", line: "Crowned raptor with a ruthless slit; trims bloat down to bone and edge." },
  { id: "osprey", name: "Osprey", head: "bird", eyes: "two", crown: "antlers", jaw: "none", mood: "calm", role: "healer", line: "Antlered owl-beak of clean sight; steady hands under red alerts." },

  // TITAN (3)
  { id: "bastion", name: "Bastion", head: "titan", eyes: "slit", crown: "none", jaw: "beard", mood: "calm", role: "warden", line: "Squared monolith with a calm furnace slit and heavy iron beard." },
  { id: "quarry", name: "Quarry", head: "titan", eyes: "closed", crown: "horns", jaw: "visor", mood: "wise", role: "mason", line: "Horned colossus in a bolted visor; cuts heavy stone into clean joints." },
  { id: "kiln", name: "Kiln", head: "titan", eyes: "burning", crown: "bloodhair", jaw: "fangs", mood: "mad", role: "mason", line: "Volcanic monolith crowned in arterial fire; rebuilds foundations at full heat." },
] as const

const BY_ID = new Map<string, BeingSpec>(BEINGS.map((b) => [b.id, b]))

const ALL_HEADS: readonly HeadKind[] = ["skull", "hood", "helm", "beast", "wraith", "insect", "bird", "titan"]
const ALL_EYES: readonly EyeKind[] = ["one", "two", "three", "slit", "closed", "burning"]
const ALL_CROWNS: readonly CrownKind[] = ["none", "horns", "antlers", "halo", "spikes", "bloodhair"]
const ALL_JAWS: readonly JawKind[] = ["none", "fangs", "visor", "beard", "sewn"]
const ALL_MOODS: readonly Mood[] = ["calm", "sly", "proud", "grim", "mad", "wise"]
const ALL_ROLES: readonly RoleClass[] = ["smith", "scout", "healer", "mason", "seer", "warden"]

function hashSeed(input: string | number): number {
  const s = String(input)
  let h = 2166136261 >>> 0
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  return h
}

/** Resolve a named being, numeric 1-based index into BEINGS, explicit spec, or arbitrary seed. */
export function resolveBeing(input: string | number | BeingSpec): BeingSpec {
  if (typeof input === "object") return input
  if (typeof input === "string") {
    const named = BY_ID.get(input.toLowerCase())
    if (named) return named
  }
  if (typeof input === "number" && Number.isInteger(input) && input >= 1 && input <= BEINGS.length) {
    return BEINGS[input - 1]!
  }
  const h = hashSeed(input)
  const head = ALL_HEADS[h % ALL_HEADS.length]!
  const eyes = ALL_EYES[(h >>> 4) % ALL_EYES.length]!
  let crown = ALL_CROWNS[(h >>> 8) % ALL_CROWNS.length]!
  let jaw = ALL_JAWS[(h >>> 12) % ALL_JAWS.length]!
  // Reject silhouette-breaking combinations identified in Round 1 culling
  if ((head === "wraith" || head === "insect" || head === "bird") && jaw === "beard") jaw = "none"
  if (head === "bird" && (jaw === "visor" || jaw === "fangs")) jaw = "none"
  if (head === "insect" && jaw === "visor") jaw = "none"
  if (head === "hood" && crown === "antlers") crown = "halo"
  const mood = ALL_MOODS[(h >>> 16) % ALL_MOODS.length]!
  const role = ALL_ROLES[(h >>> 20) % ALL_ROLES.length]!
  return { id: `seed-${h.toString(36)}`, name: `Seed ${h.toString(36)}`, head, eyes, crown, jaw, mood, role, line: "Forged from seed." }
}

/**
 * Pure function: turns a named being, 1-based index, explicit spec, or seed + level + state
 * into a compact, self-contained 64×64 SVG string (<= 7 paths, <= 1.2 KB at Lv 1–10).
 */
export function beingSvg(
  being: string | number | BeingSpec,
  level = 1,
  state: BeingState = "working",
  options: BeingOptions = {},
): string {
  const spec = resolveBeing(being)
  const theme = options.theme ?? "dark"
  const pal = paletteFor(theme, state)
  const h = HEADS[spec.head]
  const crown = buildCrown(spec.crown, h)
  const jaw = buildJaw(spec.jaw, h)
  const eyes = buildEyes(spec.eyes, h, spec.mood)
  const lv = buildLevelGrowth(level, h)
  const mark = buildRoleMark(spec.role, h, spec.eyes, spec.jaw)

  const lo = [lv.lo, crown.lo, h.lo, jaw.lo].filter(Boolean).join("")
  const mid = [crown.mid, h.mid, jaw.mid].filter(Boolean).join("")
  const hi = [lv.hi, crown.hi, h.hi, jaw.hi].filter(Boolean).join("")
  // Suppress default chin notches when a jaw mask covers them
  const headVoids = (spec.head === "titan" || spec.head === "skull") && spec.jaw !== "none"
    ? (spec.head === "skull" ? "M32 37.5L35 43.5L32 42L29 43.5Z" : "")
    : h.voids
  // At level 1, the class mark is subtly carved in void; at level 5+, it ignites in arterial blood
  const voids = [headVoids, jaw.voids, eyes.voids, level < 5 ? mark : ""].filter(Boolean).join("")
  const blood = [crown.blood, lv.blood, level >= 5 ? mark : ""].filter(Boolean).join("")

  const sizeAttr = options.size ? ` width="${options.size}" height="${options.size}"` : ""
  const titleEl = options.title ? `<title>${options.title}</title>` : ""

  const paths: string[] = []
  if (lo) paths.push(`<path class="ib-lo" fill="${pal.lo}" d="${lo}"/>`)
  if (mid && pal.mid !== pal.lo) paths.push(`<path class="ib-mid" fill="${pal.mid}" d="${mid}"/>`)
  if (hi && pal.hi !== pal.lo) paths.push(`<path class="ib-hi" fill="${pal.hi}" d="${hi}"/>`)
  if (voids) paths.push(`<path class="ib-v" fill="${pal.voids}" d="${voids}"/>`)
  if (blood) paths.push(`<path class="ib-b" fill="${pal.blood}" d="${blood}"/>`)
  if (eyes.eye) paths.push(`<path class="ib-e" fill="${pal.eye}" d="${eyes.eye}"/>`)
  if (eyes.spark && pal.spark !== "none") paths.push(`<path class="ib-s" fill="${pal.spark}" d="${eyes.spark}"/>`)

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"${sizeAttr} data-being="${spec.id}" data-lv="${level}" data-state="${state}">${titleEl}${paths.join("")}</svg>`
}
