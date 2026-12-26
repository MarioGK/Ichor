/**
 * The candidate looks keep what one did: button icons stay whole in the second and third look,
 * and on Teach an added example and a changed model choice are there after a reload.
 * Run: `bun deploy/tests/looks-keep.ts`. Needs Chromium, no Ichor server.
 */
import { looksRoute } from "../../src/looks/serve.ts"
import { PAGE_IDS, type LookId } from "../../src/looks/types.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"

const WIDTHS = [
  { width: 360, height: 640, scale: 2, mobile: true, touch: true },
  { width: 390, height: 844, scale: 2, mobile: true, touch: true },
  { width: 1440, height: 900, scale: 1, mobile: false, touch: false },
] as const

const TEACH: Record<LookId, { form: string; list: string; count: string; primary: string; backup: string }> = {
  first: {
    form: "[data-ex-form]",
    list: "[data-ex-list]",
    count: "[data-ex-count]",
    primary: "select[data-job-primary]",
    backup: "select[data-job-backup]",
  },
  second: {
    form: "[data-example-form]",
    list: "[data-examples-list]",
    count: "[data-example-count]",
    primary: 'select[data-persist$=":model"]',
    backup: 'select[data-persist$=":instead"]',
  },
  third: {
    form: "[data-example-form]",
    list: "[data-ex-list]",
    count: "[data-ex-count]",
    primary: "select[data-job-primary]",
    backup: "select[data-job-backup]",
  },
}

const faults: string[] = []
function fault(look: LookId, page: string, width: number, value: string) {
  faults.push(`[${look}] ${page} @ ${width} | ${value}`)
}

async function checkIcons(page: Page, base: string, look: "second" | "third") {
  const button = look === "second" ? ".ch-btn" : ".lr-btn"
  for (const id of PAGE_IDS) {
    await page.setViewport(WIDTHS[0])
    await page.goto(`${base}/looks/${look}/${id}`)
    for (const vp of WIDTHS) {
      await page.setViewport(vp)
      await Bun.sleep(80)
      const found = await page.eval<string[]>(`(() => {
        const out = [];
        for (const btn of document.querySelectorAll(${JSON.stringify(button)})) {
          const svg = btn.querySelector("svg");
          const box = btn.getBoundingClientRect();
          const cs = getComputedStyle(btn);
          if (!svg || box.width < 0.5 || box.height < 0.5 || cs.visibility === "hidden" || btn.closest("[hidden]")) continue;
          if (getComputedStyle(svg).display === "none") continue;
          const name = (btn.getAttribute("aria-label") || btn.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 32);
          const want = Number(svg.getAttribute("width"));
          const got = svg.getBoundingClientRect().width;
          if (want && got < want - 0.5) out.push('"' + name + '" icon is ' + got.toFixed(1) + " of " + want + " px wide");
          const left = box.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft);
          const right = box.right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight);
          for (const child of btn.children) {
            const r = child.getBoundingClientRect();
            const position = getComputedStyle(child).position;
            if (!r.width || position === "absolute" || position === "fixed") continue;
            const beyond = Math.max(left - r.left, r.right - right);
            if (beyond > 1.6) out.push('"' + name + '" ' + child.tagName.toLowerCase() + " reaches " + beyond.toFixed(1) + " px into the padding");
          }
        }
        const scroll = document.documentElement.scrollWidth;
        if (scroll > window.innerWidth + 1) out.push("page scrolls sideways: " + scroll + " > " + window.innerWidth);
        return out;
      })()`)
      for (const value of found) fault(look, id, vp.width, value)
    }
  }
}

type Teach = {
  items: number
  matches: number
  count: string
  primary: string
  backup: string
  primaryName: string
  backupName: string
  cadence: string
  summary: string
  status: string
}

/** What the first job on Teach shows now. */
function readTeach(page: Page, look: LookId, example: string): Promise<Teach> {
  const s = TEACH[look]
  return page.eval<Teach>(`(() => {
    const q = sel => document.querySelector(sel);
    const items = [...q(${JSON.stringify(s.list)}).querySelectorAll("li")];
    const primary = q(${JSON.stringify(s.primary)});
    const backup = q(${JSON.stringify(s.backup)});
    const name = sel => (sel.options[sel.selectedIndex]?.textContent || "").split(" (")[0];
    const text = sel => (q(sel)?.textContent || "").trim();
    return {
      items: items.length,
      matches: items.filter(li => li.textContent.includes(${JSON.stringify(example)})).length,
      count: text(${JSON.stringify(s.count)}),
      primary: primary.value,
      backup: backup.value,
      primaryName: name(primary),
      backupName: name(backup),
      cadence: text("[data-job-cadence]"),
      summary: text("[data-job-summary]"),
      status: text("[data-teach-status]"),
    };
  })()`)
}

async function checkReload(page: Page, base: string, look: LookId) {
  const s = TEACH[look]
  const width = WIDTHS[1].width
  const bad = (value: string) => fault(look, "teach", width, value)
  const example = `Keep me after a reload (${look} ${Date.now()})`

  await page.setViewport(WIDTHS[1])
  await page.goto(`${base}/looks/${look}/teach`)
  await page.eval(`(sessionStorage.clear(), localStorage.clear())`)
  await page.reload()
  const before = await readTeach(page, look, example)

  await page.eval(`(() => {
    const form = document.querySelector(${JSON.stringify(s.form)});
    const input = form.querySelector("input");
    input.value = ${JSON.stringify(example)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    form.requestSubmit();
  })()`)
  const chosen = await page.eval<{ primary: string; backup: string }>(`(() => {
    const choose = (selector, prefer) => {
      const select = document.querySelector(selector);
      const others = [...select.options].map(o => o.value).filter(v => v !== select.value);
      select.value = others.includes(prefer) ? prefer : others[0];
      select.dispatchEvent(new Event("input", { bubbles: true }));
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return select.value;
    };
    return { primary: choose(${JSON.stringify(s.primary)}, "deepseek"), backup: choose(${JSON.stringify(s.backup)}) };
  })()`)

  await page.reload()
  const after = await readTeach(page, look, example)
  const total = before.items + 1
  if (after.matches !== 1) bad(`added example is there ${after.matches} times after a reload, want 1`)
  if (after.items !== total) bad(`${after.items} examples after a reload, want ${total}`)
  if (Number(after.count.match(/\d+/)?.[0]) !== total) bad(`example count says "${after.count}", want ${total}`)
  if (after.primary !== chosen.primary) bad(`first model is "${after.primary}" after a reload, chose "${chosen.primary}"`)
  if (after.backup !== chosen.backup) bad(`backup model is "${after.backup}" after a reload, chose "${chosen.backup}"`)

  const often = chosen.primary === "deepseek"
  if (look === "first") {
    const want = often ? "OFTEN · LOW COST" : "ONLY WHEN NEEDED"
    if (after.cadence !== want) bad(`badge says "${after.cadence}", want "${want}"`)
    if (after.status.includes("RULE UPDATED")) bad(`a reload says "${after.status}"`)

    await page.eval(`(() => {
      const items = [...document.querySelector(${JSON.stringify(s.list)}).querySelectorAll("li")];
      items.find(li => li.textContent.includes(${JSON.stringify(example)}))?.querySelector(".wt-ex-del")?.click();
    })()`)
    await page.reload()
    const removed = await readTeach(page, look, example)
    if (removed.matches !== 0) bad("removed example came back after a reload")
    if (removed.items !== before.items) bad(`${removed.items} examples after removing, want ${before.items}`)
  }
  if (look === "third") {
    const want = often ? "Use often" : "When needed"
    if (after.cadence !== want) bad(`tag says "${after.cadence}", want "${want}"`)
    const summary = `${after.primaryName} first · ${after.backupName} takes over`
    if (after.summary !== summary) bad(`summary says "${after.summary}", want "${summary}"`)
  }
}

const chrome = findChromium()
if (!chrome) {
  console.log("No Chromium found: browser checks of the looks (icons, reload) skipped.")
  process.exit(0)
}

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    return (await looksRoute(new URL(req.url).pathname)) ?? new Response("Not found", { status: 404 })
  },
})
try {
  const base = `http://127.0.0.1:${server.port}`
  await withPage({ chromeBin: chrome }, async page => {
    for (const look of ["second", "third"] as const) await checkIcons(page, base, look)
    for (const look of ["first", "second", "third"] as const) await checkReload(page, base, look)
  })
} finally {
  server.stop(true)
}

if (faults.length) {
  console.error(`Looks keep check failed with ${faults.length} fault(s):`)
  for (const f of faults) console.error(`  ${f}`)
  process.exit(1)
}
console.log("Looks keep check passed: icons are whole, examples and model choices stay after a reload.")
process.exit(0)
