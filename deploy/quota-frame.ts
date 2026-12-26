import type { PageHandle } from "./phone.ts"
import { FAKE_SECRETS, type FakeQuotaHandle } from "./quota-fake.ts"

type Snapshot = {
  ready: boolean
  enabled: boolean
  hasFay: boolean
  disabled: string[]
  gemini: string[]
  chips: string[]
  error?: string
  hint?: string
}

async function inspect(p: PageHandle, origin: string, action: string) {
  await p.eval(`window.snapshot = null
    if (!window.listeningQuota) {
      window.listeningQuota = true
      addEventListener("message", e => {
        if (e.origin === ${JSON.stringify(origin)} && e.source === document.querySelector(".qf-box iframe")?.contentWindow && e.data?.quotaSnapshot)
          window.snapshot = e.data.quotaSnapshot
      })
    }
    document.querySelector(".qf-box iframe").contentWindow.postMessage({ inspectQuota: ${JSON.stringify(action)} }, ${JSON.stringify(origin)})
    1`)
  await p.waitFor("!!window.snapshot", "the real Quota app's test helper", 3000)
  return p.eval<Snapshot>("window.snapshot")
}

export async function firstRead(name: string, p: PageHandle, fake: FakeQuotaHandle, reopen: (mark: string) => Promise<void>, shot: (label: string) => Promise<void>) {
  async function settled(enabling = false) {
    for (const end = Date.now() + 15_000; Date.now() < end; await Bun.sleep(80)) {
      const s = await inspect(p, fake.url, "read")
      if (s.ready && (!enabling || s.disabled.includes("80% left"))) return s
    }
    throw new Error("The real Quota app did not finish its first readings")
  }
  const off = await settled()
  if (off.enabled || off.hasFay || fake.counts.disabledUsage || fake.counts.authFiles !== 1 || !off.gemini.includes("64% left"))
    throw new Error("Disabled off must omit Fay while reading active accounts")
  console.log(`${name} real assets: Disabled off, lists=${fake.counts.authFiles}, disabled usage=${fake.counts.disabledUsage}`)
  await inspect(p, fake.url, "enable")
  await settled(true)

  fake.resetCounts()
  await reopen("disabled-on")
  const on = await settled()
  console.log(`${name} real assets: Disabled on, lists=${fake.counts.authFiles}, disabled usage=${fake.counts.disabledUsage}, Gemini summaries=${fake.counts.agSummary}, Fay=${on.disabled}, Dan=${on.gemini}, chips=${on.chips.length}`)
  if (!on.enabled || fake.counts.authFiles !== 1 || fake.counts.disabledUsage !== 1 || !on.disabled.includes("80% left"))
    throw new Error("Saved Disabled must read and display Fay on the first cycle")
  if (!fake.counts.agSummary || !on.gemini.includes("72% left") || !on.gemini.includes("64% left") || on.chips.some(c => /gemini|%/i.test(c)))
    throw new Error("Dan must show Gemini meters without per-model chips")
  for (const label of ["disabled", "gemini"]) { await inspect(p, fake.url, label); await shot(label) }

  fake.setFailAccount({ authIndex: FAKE_SECRETS.authIndexClaude1, status: 429 })
  await reopen("failure")
  await settled()
  const failed = await inspect(p, fake.url, "failure")
  if (failed.error !== "429" || !failed.hint?.includes("rate limited")) throw new Error("Missing synthetic 429 or its hint")
  await shot("failure")
  fake.setFailAccount(null)
}
