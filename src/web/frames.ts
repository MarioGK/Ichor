/** Shared frame geometry for sigil avatars, used by the page and by the contact sheet script. */
export type FrameKind = "leader" | "workspace" | "room" | "person"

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
  room: { d: "M8 62V28C8 13 19 5 32 2 45 5 56 13 56 28V62Z", x: 11.5, y: 14.5, s: 41 },
  person: { d: "M32 2A30 30 0 1 1 31.9 2Z", x: 11, y: 11, s: 42 },
}
