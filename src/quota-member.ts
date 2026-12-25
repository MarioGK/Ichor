/** What a member sees of the quota: how much of each kind of model is left, and when there is more. Pure, for the server and the page. */
import { PROVIDER_META, PROVIDER_ORDER, selectAccountPacingWindow, type QuotaMode, type QuotaProvider, type QuotaView } from "./quota-math.ts"

export type LeftOf = { /** Percent that is left, over all accounts together. */ left: number; /** When the next part comes back. */ more?: number }
/** No account, no key, no name, no number of accounts, no plan and no money: only these fields go out. */
export type MemberQuota = { at?: number; models: { id: QuotaProvider; name: string; now?: LeftOf; week?: LeftOf }[] }

export function memberQuota(view: QuotaView): MemberQuota {
  const models: MemberQuota["models"] = []
  for (const id of PROVIDER_ORDER) {
    const read = view.accounts.filter(a => a.provider === id && !a.disabled && a.data)
    const over = (mode: QuotaMode): LeftOf | undefined => {
      const lefts: number[] = [], back: number[] = []
      for (const a of read) {
        const { win } = selectAccountPacingWindow(a.data, mode)
        const left = win?.remainingPercent ?? (win?.usedPercent != null ? 100 - win.usedPercent : undefined)
        if (left === undefined || !Number.isFinite(left)) continue
        lefts.push(Math.max(0, Math.min(100, left)))
        if (left < 100 && win?.resetAtMs) back.push(win.resetAtMs)
      }
      return lefts.length ? { left: Math.round(lefts.reduce((a, b) => a + b, 0) / lefts.length), ...(back.length && { more: Math.min(...back) }) } : undefined
    }
    const now = over("session"), week = over("weekly")
    if (now || week) models.push({ id, name: PROVIDER_META[id].label, ...(now && { now }), ...(week && { week }) })
  }
  return { ...(view.at !== undefined && { at: view.at }), models }
}
