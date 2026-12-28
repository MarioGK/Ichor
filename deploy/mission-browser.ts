import assert from "node:assert/strict"
import { join } from "node:path"

type Browser = {
  send(method: string, params: Record<string, unknown>): Promise<unknown>
  eval<T>(expression: string): Promise<T>
  shot(path: string): Promise<void>
}

export function missionFixture() {
  const child = "worker:child%:1"
  let polls = 0
  let requests = 0
  const time = Date.now()
  return {
    fetch(url: URL) {
      if (!url.pathname.startsWith("/agents/quest/q15/")) return
      const root = url.pathname.split("/").at(-1)!
      if (url.searchParams.get("child") === child && url.searchParams.has("full")) {
        return Response.json({ running: false, entries: [{ i: 1, role: "assistant", text: "Read the delegated thread." }] })
      }
      if (!url.searchParams.has("tree")) return
      requests++
      const active = root === "th-running"
      if (active) polls++
      const response = Response.json({
        root, running: active, mark: String(requests),
        descendants: active ? [
          { thread: child, parent: root, title: "Review mobile layout", status: "running", running: true },
          { thread: "nested", parent: child, title: "Check safe areas", status: "completed", running: false },
        ] : [],
        activity: active ? [
          { thread: root, entry: { i: 2, at: time, role: "assistant", text: "Checking the new reader." } },
          { thread: child, entry: { i: 3, at: time + 2000, role: "tool", title: "Reading the layout", text: "private raw output" } },
          ...(polls > 1 ? [{ thread: child, entry: { i: 4, at: time + 4000, role: "assistant", text: "The narrow layout passed." } }] : []),
        ] : [],
      })
      // A slow finished run must not block a new snapshot of a running one.
      return root === "th-lost" && polls === 1 ? Bun.sleep(9000).then(() => response) : response
    },
    async check(cdp: Browser, wait: (expr: string, what: string) => Promise<void>, shots?: string) {
      assert.equal(requests, 0)
      assert.ok(await cdp.eval("!!document.querySelector('[data-mission]')"), "Mission control is missing from Agents")
      const click = async (selector: string) => {
        const expr = "document.querySelector(" + JSON.stringify(selector) + ")"
        await wait(expr, selector)
        await cdp.eval(expr + ".click()")
      }
      for (const width of [360, 390, 1440]) {
        await cdp.send("Emulation.setDeviceMetricsOverride", { width, height: 844, deviceScaleFactor: 1, mobile: width < 600 })
        await click("[data-mission]")
        await wait("document.querySelector('.mission-feed')?.innerText.includes('Reading the layout')", "delegated call")
        await wait("document.querySelector('.mission-feed')?.innerText.includes('The narrow layout passed.')", "live activity refreshed")
        assert.ok(await cdp.eval("!document.querySelector('.mission-feed').innerText.includes('private raw output')"))
        if (shots) await cdp.shot(join(shots, `activity-${width}.png`))
        await click(".mission [role=tab]:last-child")
        await wait("document.querySelector('.mission-tree')?.innerText.includes('Check safe areas')", "nested agent")
        await Bun.sleep(250)
        assert.ok(await cdp.eval("[...document.querySelectorAll('.mission,.mission-tree,.mission-tree button')].every(el=>el.scrollWidth<=el.clientWidth+1 && el.clientHeight>=42)"))
        if (shots) await cdp.shot(join(shots, `mission-${width}.png`))
        await click(".mission-tree [data-depth='1'] button")
        await wait("document.querySelector('.full-thread')?.innerText.includes('Read the delegated thread.')", "correct encoded child opened")
        await click(".gk-sheet-close")
        await wait("!!document.querySelector('.mission-tree')", "tree after reading")
        await click(".gk-sheet-close")
        await wait("!document.querySelector('.mission')", "closed mission")
        console.log(`PASS mission control ${width}px, live feed, nested tree, child thread and return`)
      }
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 2, mobile: false })
    },
  }
}
