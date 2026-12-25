/** Shared frame geometry for sigil avatars, used by the page and by the contact sheet script. */
export type FrameKind = "leader" | "workspace" | "person"

export const frameStyle = {
  fill: "#08090c",
  stroke: "#9aa3b2",
  strokeWidth: 2.5,
  strokeLinejoin: "round" as const,
  dash: "6 4",
}

export const frames: Record<FrameKind, { d: string; x: number; y: number; s: number }> = {
  leader: { d: "M6 4H58V34C58 47 46 56 32 62 18 56 6 47 6 34Z", x: 10, y: 6.5, s: 44 },
  workspace: { d: "M32 2 59 17V47L32 62 5 47V17Z", x: 11.5, y: 11.5, s: 41 },
  person: { d: "M32 2A30 30 0 1 1 31.9 2Z", x: 11, y: 11, s: 42 },
}
