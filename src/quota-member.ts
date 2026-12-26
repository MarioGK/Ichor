/** What Ichor itself knows of the quota: how much of each kind of model is left. Pure, for the server and the page. All else is on quota.mariogk.com. */

export const PROVIDERS = ["claude", "codex", "antigravity", "xai", "zai"] as const
export type Provider = (typeof PROVIDERS)[number]
const NAMES: Record<Provider, string> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity", xai: "xAI", zai: "GLM" }

/** Percent that is left, when it is full again, and how long the whole time is. */
export type Room = { left: number; reset: number; hours: number }
/** `key` is a hash. There is no name, no mail and no plan. */
export type Account = { key: string; provider: Provider; off?: boolean; now?: Room; week?: Room }

export type LeftOf = { /** Percent that is left, over all accounts together. */ left: number; /** When the next part comes back. */ more?: number }
/** No account, no key, no name, no number of accounts, no plan and no money: only these fields go out. */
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

/** Used up before there is more, at the pace since the last time it was full. */
export type RunsOut = { name: string; /** When nothing is left. */ at: number; more: number }

/** The kind of model that ends first, or nothing when all last. It is silent when it cannot know: too early in the time, or one account that lasts. */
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

/** The one line above the frame, and whether Ichor's own login still works. */
export type OwnerLine = { reads: boolean; spent: { name: string; until: number }[]; out?: RunsOut; last?: MemberQuota }
/** The owner's page. The address of the frame goes to nobody else. */
export type OwnerQuota = { url: string; /** Why the page cannot stand in the frame now. */ why?: "away" | "refused"; line: OwnerLine }
