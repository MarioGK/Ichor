/**
 * Browser verification of Additional Repositories settings UI at 360, 390, and 1440 px:
 * - Owner adds https://github.com/TerraScale/ts-orchestrator (main), verifies store persistence and reload
 * - Checks touch target height (>= 44 px), input font size (>= 16 px), and zero horizontal overflow
 * - Confirms member does not see Additional Repositories
 * - Owner removes the repository via confirmation and verifies store persistence
 */
import { findChromium, withPage } from "../page-kit.ts"
import { enter, start, stored } from "../settings-kit.ts"
import { size } from "../settings-shots.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

if (!findChromium()) {
  console.log("Multi-repo page: no Chromium here, skipped.")
  process.exit(0)
}

const ichor = await start()
const P = () => stored(ichor.home, "project", "cinder")
async function until(what: string, f: () => unknown, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(40)) if (f()) return
  throw new Error(`Timed out waiting for: ${what}`)
}

try {
  // 1. Owner adds and removes an additional repository on mobile (360px), phone (390px), and desktop (1440px)
  await withPage({}, async page => {
    await size(page, 360)
    await enter(page, ichor.url, "owner", "w/cinder/setup/general")
    await page.waitFor(`!!document.querySelector('[data-setting="repos"]')`, { label: "repos setting row" })

    // Open Add repository form
    await page.eval(`(() => {
      const btn = [...document.querySelectorAll('[data-setting="repos"] button')].find(b => b.textContent?.trim() === "Add repository")
      btn?.click()
    })()`)
    await page.waitFor(`!!document.querySelector('[data-setting="repos"] input[aria-label="Repository URL"]')`, { label: "repo URL input" })

    // Verify phone rules at 360 px: >= 16 px inputs, >= 44 px buttons, no horizontal overflow
    for (const width of [360, 390, 1440]) {
      await size(page, width)
      const check = await page.eval<{ overflow: boolean; minFont: number; minTap: number }>(`(() => {
        const root = document.querySelector('[data-setting="repos"]')
        const inputs = [...root.querySelectorAll('input')]
        const buttons = [...root.querySelectorAll('button:not(.gk-tip-btn)')]
        const minFont = Math.min(...inputs.map(i => parseFloat(getComputedStyle(i).fontSize)))
        const minTap = Math.min(...buttons.map(b => b.getBoundingClientRect().height))
        const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1
        return { overflow, minFont, minTap }
      })()`)
      need(!check.overflow, `No horizontal overflow at ${width}px`)
      need(check.minFont >= 16, `Input font size >= 16px at ${width}px (got ${check.minFont})`)
      need(check.minTap >= 44, `Button height >= 44px at ${width}px (got ${check.minTap})`)
    }

    // Fill URL and submit
    await page.eval(`(() => {
      const set = (sel, val) => {
        const el = document.querySelector(sel)
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, val)
        el.dispatchEvent(new Event("input", { bubbles: true }))
      }
      set('[data-setting="repos"] input[aria-label="Repository URL"]', "https://github.com/TerraScale/ts-orchestrator")
      set('[data-setting="repos"] input[aria-label="Main branch"]', "main")
      const btn = [...document.querySelectorAll('[data-setting="repos"] button')].find(b => b.textContent?.trim() === "Add repository")
      btn?.click()
    })()`)

    await until("repo persisted in store", () => P()?.repos?.some((r: { id: string; url: string; branch: string }) =>
      r.id === "ts-orchestrator" && r.url === "https://github.com/TerraScale/ts-orchestrator" && r.branch === "main"))
    await page.waitFor(`document.querySelector('[data-setting="repos"]')?.innerText.includes("TerraScale/ts-orchestrator")`, { label: "added repo shown" })

    // Reload and verify it stays visible
    await page.goto(ichor.url + "/#w/cinder/setup/general")
    await page.waitFor(`document.querySelector('[data-setting="repos"]')?.innerText.includes("TerraScale/ts-orchestrator")`, { label: "added repo persists across reload" })

    // Remove with confirmation
    await page.eval(`(() => {
      const btn = [...document.querySelectorAll('[data-setting="repos"] button')].find(b => b.textContent?.trim() === "Remove")
      btn?.click()
    })()`)
    await page.waitFor(`document.querySelector('[data-setting="repos"] [role="alert"]')?.innerText.includes("Remove ts-orchestrator")`, { label: "remove confirmation" })
    await page.eval(`(() => {
      const btn = [...document.querySelectorAll('[data-setting="repos"] [role="alert"] button')].find(b => b.textContent?.trim() === "Remove")
      btn?.click()
    })()`)
    await until("repo removed from store", () => !(P()?.repos?.length))
  })

  // 2. Member cannot see Additional Repositories
  await withPage({}, async page => {
    await size(page, 390)
    await enter(page, ichor.url, "mem", "w/harbor/setup/general")
    await page.waitFor(`!!document.querySelector('[data-setting="name"]')`, { label: "member sees name setting" })
    const seesRepos = await page.eval<boolean>(`!!document.querySelector('[data-setting="repos"]')`)
    need(!seesRepos, "Member must not see Additional repositories setting")
  })

  console.log("Multi-repo page: Chromium 360/390/1440 add, reload, remove, touch/font/overflow and member privacy checks passed.")
} finally {
  await ichor.close()
}
