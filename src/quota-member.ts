export const PROVIDERS = ["claude", "codex", "antigravity", "xai", "zai"] as const
export type Provider = (typeof PROVIDERS)[number]
const NAMES: Record<Provider, string> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity", xai: "xAI", zai: "GLM" }

export type Room = { left: number; reset: number; hours: number }
export type Account = { key: string; provider: Provider; off?: boolean; now?: Room; week?: Room }

export type LeftOf = {  left: number;  more?: number }
export type MemberQuota = { at?: number; models: { id: Provider; name: string; now?: LeftOf; week?: LeftOf }[] }

export function memberQuota(accounts: readonly Account[], at?: number): MemberQuota {
  const models: MemberQuota["models"] = []
  for (const id of PROVIDERS) {
    const over = (which: "now" | "week"): LeftOf | undefined => {
      const rooms = accounts.flatMap(a => a.provider === id && !a.off && a[which] ? [a[which]] : [])
      const back = rooms.filter(r => r.left < 100).map(r => r.reset)
      return rooms.length ? { left: Math.round(rooms.reduce((n, r) => n + r.left, 0) / rooms.length), ...(back.length && { more: Math.min(...back) }) } : undefined
    }
    const now = over("now"), week = over("week")
    if (now || week) models.push({ id, name: NAMES[id], ...(now && { now }), ...(week && { week }) })
  }
  return { ...(at !== undefined && { at }), models }
}

export type RunsOut = { name: string;  at: number; more: number }

export function runsOut(accounts: readonly Account[], now = Date.now()): RunsOut | undefined {
  let soonest: RunsOut | undefined
  for (const id of PROVIDERS) for (const which of ["now", "week"] as const) {
    const mine = accounts.filter(a => a.provider === id && !a.off)
    const paces = mine.map(a => {
      const r = a[which]
      if (!r || r.reset <= now || r.hours <= 0) return
      const past = r.hours * 3_600_000 - (r.reset - now)
      if (past < r.hours * 3_600_000 / 5) return
      const pace = (100 - r.left) / past
      return pace > 0 && now + r.left / pace < r.reset ? { left: r.left, pace, reset: r.reset } : undefined
    })
    if (!paces.length || paces.some(p => !p)) continue
    const sum = (f: (p: { left: number; pace: number }) => number) => paces.reduce((n, p) => n + f(p!), 0)
    const at = now + sum(p => p.left) / sum(p => p.pace), more = Math.min(...paces.map(p => p!.reset))
    if (at < more - 600_000 && (!soonest || at < soonest.at)) soonest = { name: NAMES[id], at, more }
  }
  return soonest
}

export type OwnerLine = { reads: boolean; spent: { name: string; until: number }[]; out?: RunsOut; last?: MemberQuota }
export type OwnerQuota = { url: string;  why?: "away" | "refused"; line: OwnerLine }
