export const OWNER_SLOW_USUAL = "This takes longer than usual, and the God is looking into it."
export const OWNER_SLOW_FIXED = "This takes long, and the God is looking into it."
export const OWNER_ENDED_TWICE = "An agent stopped twice without a result, and the God is looking into it."

export function ownerSlowLine(fromHistory: boolean): string {
  return fromHistory ? OWNER_SLOW_USUAL : OWNER_SLOW_FIXED
}

export function caseLookingLine(c: { what: "slow" | "twice"; line: string; fromHistory?: boolean }): string {
  if (c.what === "twice") return OWNER_ENDED_TWICE
  const fromHistory = c.fromHistory ?? c.line.startsWith("usual here:")
  return ownerSlowLine(fromHistory)
}
