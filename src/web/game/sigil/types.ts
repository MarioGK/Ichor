/** Shared types and world taxonomy for Ichor Leader & Hero Beings. */

export type SpeciesGroup = "human" | "monster"
export type FinishKind = "silver" | "split" | "crimson"
export type Mood = "calm" | "sly" | "proud" | "grim" | "mad" | "wise"
export type RoleClass = "smith" | "scout" | "healer" | "mason" | "seer" | "warden"
export type BeingState = "resting" | "working" | "fighting" | "won"
export type BeingTheme = "dark" | "light" | "mono" | "mono-dark" | "unlit"

export type WorldId =
  | "knights-wardens"
  | "monks-prophets"
  | "theatre-carnival"
  | "plague-surgery"
  | "hunters-wood"
  | "sea-depth"
  | "insects-swarm"
  | "birds-storm"
  | "stone-ruin"
  | "fire-forge"
  | "dead-spirits"
  | "kings-queens"
  | "machines-bone"
  | "childrens-fears"

export type PackId =
  | "p1" | "p2" | "p3" | "p4" | "p5" | "p6"
  | "p7" | "p8" | "p9" | "p10"
  | "p11" | "p12" | "p13" | "p14"

export type BeingSpec = {
  id: string
  name: string
  archetype: string
  world: WorldId
  group: SpeciesGroup
  finish: FinishKind
  mood: Mood
  role: RoleClass
  pack: PackId
  line: string
}

export type BeingOptions = {
  /** Stable identity for clothing, kept out of the SVG. */
  wearer?: string
  theme?: BeingTheme
  size?: number
  title?: string
}

/** Per-being additive path delta for one level step (Lv 5, Lv 10, or Lv 20). */
export type GrowthStep = {
  /** Base silhouette extensions painted behind the head. */
  lo?: string
  /** Mid-tone extensions painted behind the head. */
  mid?: string
  /** Lit silver plane extensions. */
  hi?: string
  /** Arterial crimson extensions (crown blood, rising mane, rivers of tears, etc.). */
  red?: string
  /** Additional dark cavities/cuts (bared maw, split brow, etc.). */
  voids?: string
  /** Override or additive eye geometry (e.g. Ash opening the third eye wider). */
  eye?: string
  /** Extra hot eye/core sparks. */
  spark?: string
}

/** Hand-sculpted 64×64 vector mask with wandering upper-left planes and bespoke level growth. */
export type Sculpt = {
  /** Native 128px face painted for this character and bundled only with its pack. */
  portrait?: string
  lo: string
  mid: string
  hi: string
  red: string
  voids: string
  eye: string
  spark: string
  /** Calm/closed eye geometry used in the "won" state (if omitted, falls back to calm dimmed eye). */
  wonEye: string
  /** Bespoke level evolutions: [Lv 5, Lv 10, Lv 20]. Each step builds on the previous. */
  grow: readonly [GrowthStep, GrowthStep, GrowthStep]
}

export type BeingPack = {
  specs: readonly BeingSpec[]
  sculpts: Readonly<Record<string, Sculpt>>
  portraits?: Readonly<Record<string, string>>
}

export const WORLDS: Readonly<Record<WorldId, string>> = {
  "knights-wardens": "Knights & Wardens",
  "monks-prophets": "Monks & Prophets",
  "theatre-carnival": "Theatre & Carnival Masks",
  "plague-surgery": "Plague & Surgery",
  "hunters-wood": "Hunters & Beasts of the Wood",
  "sea-depth": "Sea & Depth",
  "insects-swarm": "Insects & Swarm",
  "birds-storm": "Birds & Storm",
  "stone-ruin": "Stone & Ruin",
  "fire-forge": "Fire & Forge",
  "dead-spirits": "Dead & Spirits",
  "kings-queens": "Kings & Queens",
  "machines-bone": "Machines of Bone",
  "childrens-fears": "Children's Fears",
}
