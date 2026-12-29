/**
 * Ichor Leader & Hero Beings — lazy-loading entry point.
 * Only loads the pack chunk(s) for the beings actually shown on screen.
 */

import { pixelBeing } from "./pixel-being.ts"
import { renderSculpt, vacantBeingSvg } from "./render.ts"
import type { BeingOptions, BeingPack, BeingSpec, BeingState, PackId, Sculpt } from "./types.ts"

export * from "./types.ts"
export { renderSculpt, vacantBeingSvg } from "./render.ts"

/**
 * Compact roster index: maps each being id -> pack chunk (and 1-based slot order).
 * Sculpt paths stay out of the first-page bundle until their pack is loaded on demand.
 */
export const BEING_PACKS: readonly PackId[] = [
  "p1", "p2", "p3", "p4", "p5", "p6",
  "p7", "p8", "p9", "p10",
  "p11", "p12", "p13", "p14",
] as const

const PACK_MANIFEST: Readonly<Record<PackId, readonly string[]>> = {
  p1: ["sable", "vesper", "cowl", "kabuto", "kestrel", "corvus", "trick", "ash", "baba", "porcelain", "bastion", "quarry"],
  p2: ["fenris", "bramble", "kiln", "flare", "shrike", "marrow", "scythe", "cinder", "viper", "gable", "veil", "scorn"],
  p3: ["dredge", "sutur", "pierrot", "doge", "templar", "joust", "kraken", "angler", "nautil", "mire", "pupa", "rivet"],
  p4: ["midas", "widow", "cantor", "flagel", "doll", "lull", "wight", "banshee", "scare", "bogey", "rift", "lich"],
  p5: ["trapper", "druid", "tempest", "crag", "relic", "cleaver", "boar", "stryx", "roc", "hornet", "locust", "rune"],
  p6: ["bell", "censer", "noon", "stoker", "czar", "vein", "pyre", "slag", "bore", "weft", "trench", "tusk"],
  p7: ["hussar", "sallet", "punch", "empress", "ursa", "ferry", "ram", "crane", "condor", "salam", "reven"],
  p8: ["valkyr", "kettle", "barbut", "mummer", "moose", "wyrm", "crest", "ifrit", "ghoul"],
  p9: ["burgon", "reeve", "zanni", "sabre", "vixen", "hoopoe", "drake", "lament", "marion"],
  p10: ["raja", "tyrant", "vulcan", "bascin", "glaive", "jackal", "ibex", "bubo", "mantic"],
  p11: ["sibyl", "gauze", "medusa", "shroud", "pincer", "chitin", "cetus", "moray", "hare", "jack"],
  p12: ["trepan", "fetter", "volit", "darter", "brood", "scorp", "ratchet", "steed"],
  p13: ["maris", "vault", "abbot", "blight", "kelpie", "spout", "shears", "chatter"],
  p14: ["hunch", "lector", "brine", "laurel", "fugue", "graft", "teuth", "goliath", "vane", "grin"],
}

export const BEING_IDS: readonly string[] = BEING_PACKS.flatMap((p) => PACK_MANIFEST[p] ?? [])

const ID_TO_PACK = new Map<string, PackId>()
for (const pack of BEING_PACKS) {
  for (const id of PACK_MANIFEST[pack] ?? []) ID_TO_PACK.set(id, pack)
}

const LOADED_PACKS = new Map<PackId, Promise<BeingPack>>()
const SPEC_CACHE = new Map<string, BeingSpec>()
const SCULPT_CACHE = new Map<string, Sculpt>()

/** Register a loaded pack (used internally by lazy loaders or by tests/preloaders). */
export function registerBeingPack(pack: BeingPack): void {
  for (const spec of pack.specs) {
    SPEC_CACHE.set(spec.id, spec)
    const sc = pack.sculpts[spec.id]
    const portrait = pack.portraits?.[spec.id]
    if (sc) SCULPT_CACHE.set(spec.id, portrait ? { ...sc, portrait } : sc)
  }
}

/** Every reader of this pack shares its request and at most one network retry. */
export async function loadBeingPack(packId: PackId): Promise<BeingPack> {
  let pending = LOADED_PACKS.get(packId)
  if (!pending) {
    const read = async (): Promise<BeingPack> => {
      switch (packId) {
        case "p1": { const m = await import("./packs/p1.ts"); registerBeingPack(m.PACK_P1); return m.PACK_P1 }
        case "p2": { const m = await import("./packs/p2.ts"); registerBeingPack(m.PACK_P2); return m.PACK_P2 }
        case "p3": { const m = await import("./packs/p3.ts"); registerBeingPack(m.PACK_P3); return m.PACK_P3 }
        case "p4": { const m = await import("./packs/p4.ts"); registerBeingPack(m.PACK_P4); return m.PACK_P4 }
        case "p5": { const m = await import("./packs/p5.ts"); registerBeingPack(m.PACK_P5); return m.PACK_P5 }
        case "p6": { const m = await import("./packs/p6.ts"); registerBeingPack(m.PACK_P6); return m.PACK_P6 }
        case "p7": { const m = await import("./packs/p7.ts"); registerBeingPack(m.PACK_P7); return m.PACK_P7 }
        case "p8": { const m = await import("./packs/p8.ts"); registerBeingPack(m.PACK_P8); return m.PACK_P8 }
        case "p9": { const m = await import("./packs/p9.ts"); registerBeingPack(m.PACK_P9); return m.PACK_P9 }
        case "p10": { const m = await import("./packs/p10.ts"); registerBeingPack(m.PACK_P10); return m.PACK_P10 }
        case "p11": { const m = await import("./packs/p11.ts"); registerBeingPack(m.PACK_P11); return m.PACK_P11 }
        case "p12": { const m = await import("./packs/p12.ts"); registerBeingPack(m.PACK_P12); return m.PACK_P12 }
        case "p13": { const m = await import("./packs/p13.ts"); registerBeingPack(m.PACK_P13); return m.PACK_P13 }
        case "p14": { const m = await import("./packs/p14.ts"); registerBeingPack(m.PACK_P14); return m.PACK_P14 }
      }
    }
    pending = read().catch(async error => {
      if (!(error instanceof TypeError) || typeof window === "undefined") throw error
      await new Promise<void>(resume => {
        if (navigator.onLine === false) window.addEventListener("online", () => resume(), { once: true })
        else window.setTimeout(resume, 400)
      })
      return read()
    }).catch(error => {
      // A failed download must not keep every later view in the vacant mask.
      LOADED_PACKS.delete(packId)
      throw error
    })
    LOADED_PACKS.set(packId, pending)
  }
  return pending
}

function hashSeed(input: string | number): number {
  const s = String(input)
  let h = 2166136261 >>> 0
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  return h
}

/** Resolve any named id, 1-based index, or arbitrary seed to a canonical being id without loading packs. */
export function resolveBeingId(input: string | number | BeingSpec): string {
  if (typeof input === "object") return input.id
  if (typeof input === "string") {
    const low = input.toLowerCase()
    if (ID_TO_PACK.has(low)) return low
  }
  if (typeof input === "number" && Number.isInteger(input) && input >= 1 && input <= BEING_IDS.length) {
    return BEING_IDS[input - 1]!
  }
  return BEING_IDS[hashSeed(input) % BEING_IDS.length]!
}

/** Load only the pack(s) required for the listed beings. */
export async function loadBeings(inputs: readonly (string | number | BeingSpec)[]): Promise<BeingSpec[]> {
  const ids = inputs.map(resolveBeingId)
  const needed = new Set<PackId>()
  for (const id of ids) {
    if (!SCULPT_CACHE.has(id)) {
      const p = ID_TO_PACK.get(id)
      if (p) needed.add(p)
    }
  }
  await Promise.all([...needed].map(loadBeingPack))
  return ids.map((id) => SPEC_CACHE.get(id)!).filter(Boolean)
}

/** Load all available packs (for full hero gallery / pickers when opened). */
export async function loadAllBeings(packs: readonly PackId[] = BEING_PACKS): Promise<BeingSpec[]> {
  // A missing pack must not hide the rest of the picker. Keep the original
  // order so saved IDs and the other Leaders' previews stay stable.
  await Promise.allSettled(packs.map(loadBeingPack))
  const out: BeingSpec[] = []
  for (const p of packs) {
    for (const id of PACK_MANIFEST[p] ?? []) {
      const s = SPEC_CACHE.get(id)
      if (s) out.push(s)
    }
  }
  return out
}

/** Return metadata for a loaded being (or undefined if its pack has not been loaded yet). */
export function getBeingSpec(input: string | number | BeingSpec): BeingSpec | undefined {
  if (typeof input === "object") return input
  return SPEC_CACHE.get(resolveBeingId(input))
}

/**
 * Synchronous SVG generator for any loaded being.
 * Returns a tiny vacant mask if the being's pack has not been loaded yet; call `loadBeings()` first.
 */
export function beingSvg(
  being: string | number | BeingSpec,
  level = 1,
  state: BeingState = "working",
  options: BeingOptions = {},
): string {
  const id = resolveBeingId(being)
  const spec = typeof being === "object" ? being : SPEC_CACHE.get(id)
  const sc = SCULPT_CACHE.get(id)
  if (!spec || !sc) return vacantBeingSvg(id, options)
  return pixelBeing(spec, sc, BEING_IDS.indexOf(id), level, state, options, hashSeed(options.wearer ?? id)) ?? renderSculpt(spec, sc, level, state, options)
}
