/**
 * Browser verification of multi-repo UI across Settings, Chat Header/Sheet, All Gods, and Quest Board
 * at 360, 390, and 1440 px:
 * - Settings: primary repo overview, add extra repo (URL, branch, live), inline edit, reload, confirm remove
 * - Chat Header & Info Sheet: `Repos 2` HUD chip on desktop, structured Repositories panel in Sheet
 * - All Gods: `2 repos` metadata and searching by extra repository name
 * - Quest Board: multi-repo filter bar (`All`, primary, extra) and Reset
 * - Touch target height (>= 44 px), input font size (>= 16 px), zero horizontal overflow, member privacy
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
  // 1. Owner adds, edits, inspects across surfaces, and removes an additional repository at 360/390/1440 px
  await withPage({}, async page => {
    await size(page, 360)
    await enter(page, ichor.url, "owner", "w/cinder/setup/general")
    await page.waitFor(`!!document.querySelector('[data-setting="repos"]')`, { label: "repos setting row" })
    await page.waitFor(`document.querySelector('[data-setting="repos"]')?.innerText.includes("Primary")`, { label: "primary repo card shown" })

    // Open Add repository form
    await page.eval(`(() => {
      const btn = [...document.querySelectorAll('[data-setting="repos"] button')].find(b => b.textContent?.trim() === "Add repository")
      btn?.click()
    })()`)
    await page.waitFor(`!!document.querySelector('[data-setting="repos"] input[aria-label="Repository URL"]')`, { label: "repo URL input" })

    // Verify phone & desktop rules: >= 16 px inputs, >= 44 px buttons, no horizontal overflow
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

    // Fill URL, branch, and live address and submit
    await page.eval(`(() => {
      const set = (sel, val) => {
        const el = document.querySelector(sel)
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, val)
        el.dispatchEvent(new Event("input", { bubbles: true }))
      }
      set('[data-setting="repos"] input[aria-label="Repository URL"]', "https://github.com/TerraScale/ts-orchestrator")
      set('[data-setting="repos"] input[aria-label="Main branch"]', "main")
      set('[data-setting="repos"] input[aria-label="Live address (optional)"]', "https://orch.terrascale.tech")
      const btn = [...document.querySelectorAll('[data-setting="repos"] button')].find(b => b.textContent?.trim() === "Add repository")
      btn?.click()
    })()`)

    await until("repo persisted in store", () => P()?.repos?.some((r: { id: string; url: string; branch: string; live?: string }) =>
      r.id === "ts-orchestrator"
      && r.url === "https://github.com/TerraScale/ts-orchestrator"
      && r.branch === "main"
      && r.live?.replace(/\/$/, "") === "https://orch.terrascale.tech"))
    await page.waitFor(`document.querySelector('[data-setting="repos"]')?.innerText.includes("TerraScale/ts-orchestrator")`, { label: "added repo shown" })
    await page.waitFor(`document.querySelector('[data-setting="repos"]')?.innerText.includes("2 repositories connected")`, { label: "repo count updated" })

    // Inline Edit: rename label and update branch
    await page.eval(`(() => {
      const btn = [...document.querySelectorAll('[data-repo-id="ts-orchestrator"] button')].find(b => b.textContent?.trim() === "Edit")
      btn?.click()
    })()`)
    await page.waitFor(`!!document.querySelector('[data-repo-id="ts-orchestrator"] input[aria-label="Edit repository label"]')`, { label: "edit label input" })
    await page.eval(`(() => {
      const set = (sel, val) => {
        const el = document.querySelector(sel)
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, val)
        el.dispatchEvent(new Event("input", { bubbles: true }))
      }
      set('[data-repo-id="ts-orchestrator"] input[aria-label="Edit repository label"]', "Orchestrator")
      set('[data-repo-id="ts-orchestrator"] input[aria-label="Edit main branch"]', "release")
      const btn = [...document.querySelectorAll('[data-repo-id="ts-orchestrator"] button')].find(b => b.textContent?.trim() === "Save")
      btn?.click()
    })()`)
    await until("edited repo persisted", () => P()?.repos?.some((r: { id: string; name: string; branch: string }) =>
      r.id === "ts-orchestrator" && r.name === "Orchestrator" && r.branch === "release"))
    await page.waitFor(`document.querySelector('[data-repo-id="ts-orchestrator"]')?.innerText.includes("Orchestrator")`, { label: "edited repo label shown" })

    // Reload and verify it persists
    await page.goto(ichor.url + "/#w/cinder/setup/general")
    await page.waitFor(`document.querySelector('[data-setting="repos"]')?.innerText.includes("TerraScale/ts-orchestrator")`, { label: "added repo persists across reload" })

    // 2. Chat Header & Info Sheet at 1440px and 390px
    await size(page, 1440)
    await page.goto(ichor.url + "/#w/cinder")
    await page.waitFor(`!!document.querySelector('.gchat-hud-chip[data-key="repos"]')`, { label: "Repos HUD chip on desktop" })
    await page.eval(`document.querySelector('.gchat-hud-chip[data-key="repos"]')?.click()`)
    await page.waitFor(`document.querySelector('.gchat-repos')?.innerText.includes("Repositories (2)") && document.querySelector('.gchat-repos')?.innerText.includes("Orchestrator")`, { label: "Repositories panel in God Sheet" })
    for (const width of [360, 390, 1440]) {
      await size(page, width)
      const overflow = await page.eval<boolean>(`document.documentElement.scrollWidth > document.documentElement.clientWidth + 1`)
      need(!overflow, `No horizontal overflow in God Sheet at ${width}px`)
    }

    // 3. All Gods directory: shows `2 repos` and searches by extra repo name
    await size(page, 390)
    await page.goto(ichor.url + "/#")
    await page.waitFor(`document.querySelector('.wd-gods [data-god="cinder"]')?.innerText.includes("2 repos")`, { label: "2 repos badge on All Gods" })
    await page.eval(`(() => {
      const el = document.querySelector('.wd-search-input')
      if (!el) return
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, "ts-orchestrator")
      el.dispatchEvent(new Event("input", { bubbles: true }))
    })()`)
    await page.waitFor(`!!document.querySelector('.wd-gods [data-god="cinder"]') && !document.querySelector('.wd-gods [data-god="harbor"]')`, { label: "Find a God matches extra repository" })

    // 4. Quest Board: multi-repo filter bar at 390px and 1440px
    await page.goto(ichor.url + "/#w/cinder/board")
    await page.waitFor(`!!document.querySelector('.gb-repos-bar') && !!document.querySelector('[data-repo-filter="ts-orchestrator"]')`, { label: "Board repo filter bar" })
    for (const width of [360, 390, 1440]) {
      await size(page, width)
      const check = await page.eval<{ overflow: boolean; minTap: number }>(`(() => {
        const pills = [...document.querySelectorAll('.gb-repo-pill')]
        const minTap = Math.min(...pills.map(b => b.getBoundingClientRect().height))
        const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1
        return { overflow, minTap }
      })()`)
      need(!check.overflow, `No horizontal overflow on Board at ${width}px`)
      need(check.minTap >= 44, `Board repo filter pill >= 44px at ${width}px (got ${check.minTap})`)
    }

    // 5. Remove with confirmation in Settings
    await page.goto(ichor.url + "/#w/cinder/setup/general")
    await page.waitFor(`!!document.querySelector('[data-repo-id="ts-orchestrator"]')`, { label: "extra repo ready to remove" })
    await page.eval(`(() => {
      const btn = [...document.querySelectorAll('[data-repo-id="ts-orchestrator"] button')].find(b => b.textContent?.trim() === "Remove")
      btn?.click()
    })()`)
    await page.waitFor(`document.querySelector('[data-setting="repos"] [role="alert"]')?.innerText.includes("Remove Orchestrator")`, { label: "remove confirmation" })
    await page.eval(`(() => {
      const btn = [...document.querySelectorAll('[data-setting="repos"] [role="alert"] button')].find(b => b.textContent?.trim() === "Remove")
      btn?.click()
    })()`)
    await until("repo removed from store", () => !(P()?.repos?.length))
  })

  // 6. Member cannot see Additional Repositories or repository addresses
  await withPage({}, async page => {
    await size(page, 390)
    await enter(page, ichor.url, "mem", "w/harbor/setup/general")
    await page.waitFor(`!!document.querySelector('[data-setting="name"]')`, { label: "member sees name setting" })
    const seesRepos = await page.eval<boolean>(`!!document.querySelector('[data-setting="repos"]')`)
    need(!seesRepos, "Member must not see Additional repositories setting")
  })

  console.log("Multi-repo page: Chromium 360/390/1440 settings (primary/add/edit/remove), chat HUD+sheet, All Gods search, board repo filter, touch/font/overflow and member privacy checks passed.")
} finally {
  await ichor.close()
}
