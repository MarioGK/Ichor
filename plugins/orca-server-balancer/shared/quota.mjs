// Turns the usage that Orca already collects into rows with a pace, using the same rules as Ichor's limits view:
// compare the share used with the share of the window that has passed.

const NAMES = {
  claude: 'Claude',
  codex: 'Codex',
  gemini: 'Gemini',
  'opencode-go': 'OpenCode Go',
  kimi: 'Kimi',
  minimax: 'MiniMax',
  grok: 'Grok',
  antigravity: 'Antigravity',
  cursor: 'Cursor',
  copilot: 'Copilot',
  zcode: 'GLM',
  muse: 'Muse',
  deepseek: 'DeepSeek',
  'mistral-vibe': 'Mistral Vibe'
}

/** Agents that "Automatic" may choose between. */
const AUTOMATIC = ['claude', 'codex']

const clamp = (value) => Math.min(100, Math.max(0, value))

function windowsOf(limits) {
  const list = []
  const add = (label, window, shortest = 1) => {
    if (window && Number.isFinite(window.usedPercent)) {
      list.push({
        label,
        used: clamp(window.usedPercent),
        minutes: window.windowMinutes >= shortest ? window.windowMinutes : null,
        resetsAt: window.resetsAt ?? null
      })
    }
  }
  add('5 hours', limits.session)
  add('Week', limits.weekly)
  add('Fable, week', limits.fableWeekly)
  // Some providers report a week as the length of a monthly limit. Its pace would be wrong, so it gets none.
  add('Month', limits.monthly, 28 * 24 * 60)
  // Buckets repeat the plan windows for some providers, so they only show when nothing else does.
  if (list.length === 0) for (const bucket of limits.buckets ?? []) add(bucket.name, bucket)
  return list
}

function moneyOf(limits) {
  const extra = limits.extraUsage
  if (extra?.unit === 'credits') return extra.unlimited ? 'Unlimited credits' : `${extra.balance} credits left`
  if (extra?.unit === 'currency' && extra.enabled && extra.balance != null) {
    return `${extra.balance} ${extra.currencyCode} of extra usage left`
  }
  const prepaid = limits.prepaidBalance?.entries ?? []
  return prepaid.length > 0 ? prepaid.map((entry) => `${entry.total} ${entry.currencyCode}`).join(', ') + ' left' : null
}

function account(limits, id, label, active) {
  return {
    provider: limits.provider,
    name: NAMES[limits.provider] ?? limits.provider,
    id,
    label,
    active,
    plan: limits.planType ?? null,
    windows: windowsOf(limits),
    money: moneyOf(limits),
    resets: limits.rateLimitResetCredits?.availableCount ?? 0,
    updatedAt: limits.updatedAt || null,
    stale: limits.status === 'ok' ? limits.error : null
  }
}

/** Reads the answer of `account list --json`. Accounts without numbers are only named. */
export function readQuota(result) {
  const all = result?.rateLimits ?? {}
  const accounts = []
  const missing = []
  const labelOf = (provider, id) => {
    const saved = result?.[provider]?.accounts?.find((entry) => entry.id === id)
    return saved?.displayName ?? saved?.label ?? saved?.email ?? null
  }
  for (const limits of Object.values(all)) {
    if (!limits || typeof limits !== 'object' || Array.isArray(limits) || !limits.provider || !limits.status) continue
    const id = result?.[limits.provider]?.activeAccountId ?? null
    const row = account(limits, id, labelOf(limits.provider, id), true)
    if (row.windows.length > 0 || row.money) accounts.push(row)
    else missing.push({ name: row.name, reason: limits.error ?? null })
  }
  for (const [provider, list] of [
    ['claude', all.inactiveClaudeAccounts],
    ['codex', all.inactiveCodexAccounts]
  ]) {
    for (const entry of list ?? []) {
      if (!entry.rateLimits) continue
      const row = account(entry.rateLimits, entry.accountId, labelOf(provider, entry.accountId), false)
      if (row.windows.length > 0) accounts.push(row)
    }
  }
  return { accounts, missing }
}

/** Where usage stands against even use of the window. Null when the reset time is unknown. */
export function paceOf(window, now) {
  if (!window.resetsAt || !window.minutes) return null
  const length = window.minutes * 60_000
  const left = Math.max(0, window.resetsAt - now)
  const elapsed = clamp(((length - left) / length) * 100)
  const ahead = window.used - elapsed
  let label = 'On pace'
  let tone = 'ok'
  if (window.used >= 100) [label, tone] = ['Limit hit', 'bad']
  else if (elapsed < 5 && window.used < 15) [label, tone] = ['Just reset', 'quiet']
  else if (ahead >= 10) [label, tone] = ['Use less', 'warn']
  else if (ahead <= -10 && window.used <= 85) [label, tone] = ['Use more', 'good']
  return { elapsed, label, tone }
}

/** The agent with the most usable quota: every window must have room, then the tightest one decides. */
export function pickAgent(accounts, available = AUTOMATIC) {
  let best = null
  for (const row of accounts) {
    if (!row.active || !AUTOMATIC.includes(row.provider) || !available.includes(row.provider)) continue
    // The Fable limit only counts for one model, so it does not hold back the others.
    const windows = row.windows.filter((window) => !window.label.startsWith('Fable'))
    if (windows.length === 0) continue
    const left = Math.min(...windows.map((window) => 100 - window.used))
    if (left > 0 && (!best || left > best.left)) best = { agent: row.provider, name: row.name, left }
  }
  return best
}
