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
  wearer?: string
  theme?: BeingTheme
  size?: number
  title?: string
}

export type GrowthStep = {
  lo?: string
  mid?: string
  hi?: string
  red?: string
  voids?: string
  eye?: string
  spark?: string
}

export type Sculpt = {
  portrait?: string
  lo: string
  mid: string
  hi: string
  red: string
  voids: string
  eye: string
  spark: string
  wonEye: string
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
