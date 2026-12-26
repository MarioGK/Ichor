/**
 * The GitHub page in a real browser, tapped through from the settings to "Every workspace works", against a made-up GitHub.
 * On 360, 390 and 1440 px: nothing scrolls sideways, what is tapped is 44 px high, and the next step is seen without scrolling.
 * `SHOTS=folder` keeps pictures.
 */
import { fakeGithub } from "../github-fake.ts"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"
import { freePort } from "../side.ts"

function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what); passed++ }
let passed = 0
if (!findChromium()) { console.log("GitHub page: no browser here, skipped."); process.exit(0) }

const g = fakeGithub(), port = await freePort(), shots = process.env.SHOTS
g.repos = [["MarioGK/Ichor", true], ["bryta-tech/bryta", true], ["TerraScale/terrascale", false]].map(([full, priv]) => ({ full: full as string, private: priv as boolean, pushed: "2026-12-25T10:00:00Z" }))
const project = (id: string, url: string) => ({ kind: "project", id, doc: { id, name: id, url, branch: "main", rule: "any", servers: [], push: "ask", models: { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" } } })
const ichor = await startIchor({
  docs: [project("Ichor", "git@github.com:MarioGK/Ichor.git"), project("Bryta", "git@github.com:bryta-tech/bryta.git"), project("TerraScale", "git@github.com:TerraScale/terrascale.git")],
  env: { ICHOR_PORT: `${port}`, ICHOR_ORIGIN: `http://127.0.0.1:${port}`, ICHOR_TEST: "1", ICHOR_GITHUB_API: g.url, ICHOR_GITHUB_URL: g.url },
})
const sizes = [[360, 640], [390, 844], [1440, 900]] as const
const size = (page: Page, [width, height]: readonly [number, number]) => page.setViewport({ width, height, scale: width < 1000 ? 2 : 1, mobile: width < 1000, touch: width < 1000 })

/** Looks at the page in every size. `next` is the button that has to be seen without scrolling. */
async function sized(page: Page, name: string, next?: string) {
  for (const s of sizes) {
    await size(page, s)
    await page.eval(`document.querySelector(".page").scrollTo(0, 0)`)
    await Bun.sleep(150)
    const x = await page.eval<{ wide: number; small: string[]; next?: [number, number]; bottom: number }>(`(() => {
      const root = document.querySelector(".gh-page"), seen = [...document.querySelectorAll(".gh-page a, .gh-page button, .bar-top button")]
      const n = ${JSON.stringify(next ?? "")} && seen.find(e => e.textContent.trim() === ${JSON.stringify(next ?? "")})?.getBoundingClientRect()
      const bar = [...document.querySelectorAll("nav, .gm-bar")].map(e => ({ e, r: e.getBoundingClientRect() })).filter(x => getComputedStyle(x.e).position === "fixed" && x.r.height && x.r.top > innerHeight / 2).map(x => x.r.top)
      return { wide: Math.max(document.documentElement.scrollWidth - innerWidth, root.scrollWidth - root.clientWidth, root.parentElement.scrollWidth - root.parentElement.clientWidth),
        small: seen.filter(e => e.getBoundingClientRect().height < 44 && innerWidth < 1000).map(e => e.textContent || e.ariaLabel), next: n ? [n.top, n.bottom] : undefined, bottom: Math.min(innerHeight, ...bar) }
    })()`)
    need(x.wide <= 0, `${name} scrolls sideways at ${s[0]} px.`)
    need(!x.small.length, `${name} has small targets at ${s[0]} px: ${x.small}`)
    if (next) need(x.next && x.next[0] >= 0 && x.next[1] <= x.bottom, `"${next}" is not seen at ${s[0]} px: ${x.next} of ${x.bottom}`)
    if (shots) await page.shot(`${shots}/${name}-${s[0]}.png`)
  }
  await size(page, sizes[1])
  // The list beside it goes first. Before that, everything still stands somewhere else.
  await page.waitFor(`!document.querySelector(".st-side")`, { label: "the page of the phone" })
  await Bun.sleep(100)
}
async function tap(page: Page, words: string, selector?: string) {
  const target = selector
    ? `document.querySelector(${JSON.stringify(selector)})`
    : `[...document.querySelectorAll("a, button")].find(e => e.textContent.trim() === ${JSON.stringify(words)})`
  const at = await page.waitFor<[number, number]>(`(() => {
    const e = ${target}
    if (!e?.getClientRects().length) return
    e.scrollIntoView({ block: "center" })
    const r = e.getBoundingClientRect()
    return [r.x + r.width / 2, r.y + r.height / 2]
  })()`, { label: `the button ${words}` })
  await page.tap(at)
}
const says = (page: Page, words: string) => page.waitFor(`document.body.innerText.toLowerCase().includes(${JSON.stringify(words.toLowerCase())})`, { label: words })

try {
  await withPage({}, async page => {
    await size(page, sizes[1])
    await ichor.signIn(page, "settings")
    await tap(page, "More settings", ".st-group[data-open] .st-more > summary")
    await tap(page, "GitHub", 'a[href="#settings/github"]')
    await says(page, "Connect Ichor to GitHub")
    await sized(page, "1-make", "Make the Ichor app")
    await tap(page, "Make the Ichor app")
    await page.waitFor(`location.href.startsWith(${JSON.stringify(g.url)}) && !!document.querySelector("#create")`, { label: "GitHub's page" })
    need(g.form?.manifest.name === "Ichor Gods" && g.form.state.length > 30, "The app does not arrive filled in.")
    await page.eval(`document.querySelector("#create").click()`)
    await page.waitFor(`location.pathname === "/settings/github"`, { label: "the way back" })
    await says(page, "0 of 3 workspaces work.")
    await sized(page, "2-install", "Install on bryta-tech")
    need(await page.eval(`document.querySelectorAll('.gh-page [data-kind="you"]').length`) === 1, "There is not one golden button.")

    g.asked = ["bryta-tech"]; g.installed = [{ id: 1, account: "MarioGK", repos: "all" }, { id: 2, account: "TerraScale", repos: ["TerraScale/docs"] }]
    await tap(page, "Look again")
    await says(page, "1 of 3 workspaces work.")
    await says(page, "still has to approve")
    await says(page, "Choose terrascale")
    await sized(page, "3-between", "Look at GitHub")

    // Nobody taps: the page sees by itself, when it is looked at again, what GitHub told.
    g.asked = []; g.installed = [...g.installed.slice(0, 1), { id: 2, account: "TerraScale", repos: ["TerraScale/terrascale"] }, { id: 3, account: "bryta-tech", repos: "all" }]
    const body = JSON.stringify({ action: "created" })
    need((await fetch(`${ichor.url}/github/hook`, { method: "POST", body, headers: { "x-github-event": "installation", "x-github-delivery": "delivery-1", "x-hub-signature-256": g.sign(body) } })).status === 202, "The event is refused.")
    await page.eval(`document.dispatchEvent(new Event("visibilitychange"))`)
    await says(page, "Every workspace works.")
    await sized(page, "4-works")

    g.mode = "down"
    await tap(page, "Look again")
    await says(page, "GitHub does not answer right now.")
    await sized(page, "5-quiet")
  })
} finally { await ichor.close(); g.stop() }
console.log(`The GitHub page: ${passed} checks.`)
process.exit(0)
