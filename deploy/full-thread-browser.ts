/** Full-thread scenarios for the real AgentPage browser harness. */
import { strict as assert } from "node:assert"
import { join } from "node:path"

type Browser = {
  send(method: string, params: Record<string, unknown>): Promise<unknown>
  eval<T>(expression: string): Promise<T>
  shot(path: string): Promise<void>
}

export function threadFixture() {
  let offline = false
  let live: "off" | "running" | "finished" = "off"
  let requests = 0
  const entries = [
    { role: "user", text: "Please check the patch on a narrow phone.\n" + "x".repeat(120_010) + '<img src="https://invalid.example" onerror="window.__xss=1">end of original prompt' },
    { role: "assistant", text: "I’ll check that the longest lines wrap without hiding the controls." },
    { role: "user", text: "Which screen sizes do the layout tests cover?" },
    { role: "assistant", text: "I chose the **browser test** in `src/web/agent.tsx:18`.\n\n```ts\nconst widths = [360, 390, 1440]\n```" },
    { role: "tool", title: "Read test settings", kind: "command_execution", status: "completed", text: "grep widths layout.test.ts\nconst widths = [360, 390, 1440]" },
    { role: "tool", title: "Search results · exit 1", kind: "command_execution", status: "failed", text: "grep tablet layout.test.ts" },
    { role: "assistant", text: "Verified two phone widths, 360 and 390 px, and a 1440 px desktop." },
  ].map((entry, i) => ({ ...entry, i, at: Date.now() - (7 - i) * 60_000 }))

  return {
    fetch(url: URL) {
      requests++
      if (offline) return Response.json({ error: "The worker is offline." }, { status: 503 })
      const tools = url.searchParams.get("tools")
      if (tools !== "0" && tools !== "1") return new Response("Missing tools", { status: 400 })
      const earlier = url.searchParams.get("before")
      if (earlier !== null && earlier !== "2") return new Response("Bad cursor", { status: 400 })
      const rows = earlier ? entries.slice(0, 2) : entries.slice(2)
      if (live === "finished" && !earlier) rows.push({ ...entries.at(-1)!, i: entries.length, text: "The new test finished." })
      return Response.json({
        running: live === "running",
        mark: live,
        entries: rows.filter(row => tools === "1" || row.role !== "tool"),
        before: earlier ? undefined : 2,
      })
    },
    async check(cdp: Browser, wait: (expr: string, what: string) => Promise<void>, shots?: string) {
      assert.equal(requests, 0, "Full thread fetched before opening")
      assert.ok(await cdp.eval("document.querySelector('[data-open-thread]') !== null"), "Full thread is missing from the agent page")
      // Capture the exact browser clipboard/download payloads without changing the operator’s clipboard or Downloads.
      await cdp.eval(`(() => {
        Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.__copied = text } } })
        const blobs = new Map(), create = URL.createObjectURL.bind(URL)
        URL.createObjectURL = blob => { const href = create(blob); blobs.set(href, blob); return href }
        const click = HTMLAnchorElement.prototype.click
        HTMLAnchorElement.prototype.click = function() {
          if (!this.download) return click.call(this)
          window.__filename = this.download
          blobs.get(this.href).text().then(text => { window.__download = text })
        }
      })()`)
      const ready = 'document.querySelector(\'.full-thread[aria-busy="false"]\')'
      const roles = "[...document.querySelectorAll('[data-entry-role]')].map(el => el.dataset.entryRole).join(',')"
      for (const width of [360, 390, 1440]) {
        const mobile = width < 600
        await cdp.send("Emulation.setDeviceMetricsOverride", { width, height: width === 360 ? 780 : 844, deviceScaleFactor: 1, mobile })
        await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: mobile })
        async function tap(selector: string) {
          const target = JSON.stringify(selector)
          await wait(`document.querySelector(${target} + ':not(:disabled)')`, selector)
          if (selector !== "[data-open-thread]") await cdp.eval(`document.querySelector(${target}).scrollIntoView({block: "nearest"})`)
          await cdp.eval("Promise.all(document.getAnimations().filter(a => a.effect.getComputedTiming().iterations === 1).map(a => a.finished.catch(() => {}))).then(() => true)")
          const { x, y, height, reachable } = await cdp.eval<{ x: number; y: number; height: number; reachable: boolean }>(`(() => {
            const el = document.querySelector(${target}), r = el.getBoundingClientRect()
            const x = r.x + r.width / 2, y = r.y + r.height / 2
            return { x, y, height: r.height, reachable: el.contains(document.elementFromPoint(x, y)) }
          })()`)
          // DOMRect subtracts fractional transformed edges, even on a 44px button.
          assert.ok(reachable && height + 0.001 >= 44, `${selector} at ${width}px is ${height}px high and reachable=${reachable} (${x}, ${y})`)
          if (mobile) {
            await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] })
            await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
          } else {
            for (const type of ["mousePressed", "mouseReleased"]) await cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 })
          }
        }
        const capture = async (name: string) => {
          assert.ok(await cdp.eval(`[document.documentElement, ...document.querySelectorAll('.gk-sheet, .full-thread, .full-thread pre, .thread-text')].every(el => el.scrollWidth <= el.clientWidth + 1)`), `Horizontal overflow at ${width} in ${name}`)
          if (shots) await cdp.shot(join(shots, `thread-${width}-${name}.png`))
        }
        await capture("agent")
        await tap("[data-open-thread]")
        await wait(`${ready} && ${roles} === "user,assistant,assistant"`, "messages without tool calls")
        await cdp.eval("document.fonts.ready.then(() => true)")
        await Bun.sleep(240)
        await wait("document.querySelector('.thread-text [data-language=typescript] span[style]')", "highlighted code")
        assert.ok(await cdp.eval("document.querySelector('.thread-text strong')?.textContent === 'browser test' && document.querySelector('.thread-text code a')?.hash.endsWith('/changes/quest/src%2Fweb%2Fagent.tsx?line=18')"), "Markdown and file link")
        await capture("text")
        await tap("[data-thread-focus]")
        await wait("document.querySelector('[data-thread-focus][aria-pressed=true]') && !document.querySelector('[data-thread-tools]')", "distraction free reading")
        await capture("focus")
        await tap("[data-thread-focus]")
        await tap("[data-message='3'] [data-thread-copy]")
        await wait("window.__copied?.includes('**browser test**')", "copied original message")
        await cdp.eval("getSelection().selectAllChildren(document.querySelector('.thread-text strong'))")
        await tap("[data-thread-copy=selection]")
        await wait("window.__copied === 'browser test'", "copied selected passage")
        await cdp.eval("getSelection().removeAllRanges()")
        const download = async (tools: boolean) => {
          await cdp.eval("window.__download = null")
          await tap("[data-thread-export]")
          await wait("window.__download?.includes('end of original prompt')", "export fetched earlier pages")
          assert.ok(await cdp.eval(`window.__filename.endsWith('.md') && window.__download.includes('grep widths') === ${tools} &&
            window.__download.indexOf('end of original prompt') < window.__download.indexOf('**browser test**')`), "export order and tool visibility")
        }
        await download(false)
        await tap("[data-thread-tools]")
        await wait(`${ready} && ${roles} === "user,assistant,tool,tool,assistant"`, "tool in chronological order")
        assert.equal(await cdp.eval(`document.querySelector('.full-thread details').open`), false)
        await download(true)
        await tap("[data-thread-group] > summary")
        await tap("[data-entry-role=tool] > summary")
        await wait("document.querySelector('.full-thread details[open] pre')?.innerText.includes('const widths')", "tool output")
        await capture("tools")
        await tap("[data-thread-timeline]")
        await wait("['turn', 'decision', 'error', 'milestone'].every(k => document.querySelector('[data-thread-jump=' + k + ']'))", "timeline landmarks")
        await capture("timeline")
        await tap("[data-thread-jump=error]")
        await wait("document.querySelector('details[data-failed][data-message][open]') && !document.querySelector('.thread-timeline')", "jump to failed command")
        await tap("[data-thread-older]")
        await wait(`${ready} && ${roles} === "user,assistant,user,assistant,tool,tool,assistant"`, "earlier messages prepended")
        assert.ok(await cdp.eval(`document.querySelector('.thread-text').textContent.endsWith('end of original prompt') && !document.querySelector('.thread-text img') && !window.__xss`))
        assert.ok(await cdp.eval("document.querySelector('.full-thread').scrollWidth <= document.querySelector('.full-thread').clientWidth + 1"), "Long prompt overflowed")
        await tap("button[aria-label='Jump to start of loaded messages']")
        await wait("document.querySelector('.full-thread').scrollTop === 0", "jump to first message")
        await tap("button[aria-label='Jump to latest']")
        const atBottom = "((el) => el.scrollTop > 0 && el.scrollHeight - el.clientHeight - el.scrollTop < 2)(document.querySelector('.full-thread'))"
        await wait(atBottom, "jump to newest message")
        const beforeToggle: number = requests
        for (const show of [false, true, false]) {
          await tap("[data-thread-tools]")
          const expected = show ? "user,assistant,user,assistant,tool,tool,assistant" : "user,assistant,user,assistant,assistant"
          await wait(`${ready} && ${roles} === "${expected}" && ${atBottom}`, "changing tool visibility kept the earlier page and reading position")
          assert.ok(await cdp.eval("document.querySelector('.thread-text').textContent.endsWith('end of original prompt')"))
          assert.equal(requests, beforeToggle, "Already loaded tool calls were fetched again")
        }
        offline = true
        await tap("[data-thread-refresh]")
        await wait("document.querySelector('.full-thread [role=alert]')", "unavailable thread")
        offline = false
        if (width === 390) live = "running"
        await tap(".full-thread [role=alert] button")
        await wait(`${ready} && !document.querySelector('.full-thread [role=alert]') && ${roles} === "user,assistant,assistant"`, "retry restored messages")
        if (width === 390) {
          await wait("document.querySelector('[data-thread-live]')", "live indicator")
          await tap("[data-thread-live] summary")
          await capture("live")
          offline = true
          await cdp.eval("window.dispatchEvent(new Event('online'))")
          await wait("document.querySelector('[data-thread-disconnected]') && document.querySelector('.thread-text')", "disconnect retains text")
          offline = false
          live = "finished"
          await cdp.eval("window.dispatchEvent(new Event('online'))")
          await wait("document.querySelector('.full-thread').innerText.includes('The new test finished.') && !document.querySelector('[data-thread-live]')", "reconnect shows final message")
          live = "off"
          console.log("PASS live thread activity, disconnect, reconnect, final message")
        }
        await tap(".gk-sheet-close")
        await wait("!document.querySelector('.full-thread') && document.body.textContent.includes('Taken for granted')", "back to agent")
        console.log(`PASS full thread ${width}px, ${mobile ? "touch" : "mouse"}, Markdown, syntax, file links, copy, export, focus, timeline, grouped calls off/on, earlier 120K+ prompt, jump to start/latest, position retained on toggle, offline retry, no overflow`)
      }
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 2, mobile: false })
    },
  }
}
