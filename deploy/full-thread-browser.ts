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
  let requests = 0
  const entries = [
    { role: "user", text: "Please check the patch on a narrow phone.\n" + "x".repeat(120_010) + '<img src="https://invalid.example" onerror="window.__xss=1">end of original prompt' },
    { role: "assistant", text: "I’ll check that the longest lines wrap without hiding the controls." },
    { role: "user", text: "Which screen sizes do the layout tests cover?" },
    { role: "assistant", text: "I’ll check the browser test for the exact widths." },
    { role: "tool", title: "Read test settings", text: "grep widths layout.test.ts\nconst widths = [360, 390, 1440]" },
    { role: "assistant", text: "The tests cover two phone widths, 360 and 390 px, and a 1440 px desktop." },
  ].map((entry, i) => ({ ...entry, i, at: Date.now() - (6 - i) * 60_000 }))

  return {
    fetch(url: URL) {
      requests++
      if (offline) return Response.json({ error: "The worker is offline." }, { status: 503 })
      const tools = url.searchParams.get("tools")
      if (tools !== "0" && tools !== "1") return new Response("Missing tools", { status: 400 })
      const earlier = url.searchParams.get("before")
      if (earlier !== null && earlier !== "2") return new Response("Bad cursor", { status: 400 })
      const rows = earlier ? entries.slice(0, 2) : entries.slice(2)
      return Response.json({
        entries: rows.filter(row => tools === "1" || row.role !== "tool"),
        before: earlier ? undefined : 2,
      })
    },
    async check(cdp: Browser, wait: (expr: string, what: string) => Promise<void>, shots?: string) {
      assert.equal(requests, 0, "Full thread fetched before opening")
      assert.ok(await cdp.eval("document.querySelector('[data-open-thread]') !== null"), "Full thread is missing from the agent page")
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
          assert.ok(reachable && height >= 44, `${selector} at ${width}px is ${height}px high and reachable=${reachable} (${x}, ${y})`)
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
        await capture("text")
        await tap("[data-thread-tools]")
        await wait(`${ready} && ${roles} === "user,assistant,tool,assistant"`, "tool in chronological order")
        assert.equal(await cdp.eval(`document.querySelector('.full-thread details').open`), false)
        await tap(".full-thread summary")
        await wait("document.querySelector('.full-thread details[open] pre')?.innerText.includes('const widths')", "tool output")
        await capture("tools")
        await tap("[data-thread-older]")
        await wait(`${ready} && ${roles} === "user,assistant,user,assistant,tool,assistant"`, "earlier messages prepended")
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
          const expected = show ? "user,assistant,user,assistant,tool,assistant" : "user,assistant,user,assistant,assistant"
          await wait(`${ready} && ${roles} === "${expected}" && ${atBottom}`, "changing tool visibility kept the earlier page and reading position")
          assert.ok(await cdp.eval("document.querySelector('.thread-text').textContent.endsWith('end of original prompt')"))
          assert.equal(requests, beforeToggle, "Already loaded tool calls were fetched again")
        }
        offline = true
        await tap("[data-thread-refresh]")
        await wait("document.querySelector('.full-thread [role=alert]')", "unavailable thread")
        offline = false
        await tap(".full-thread [role=alert] button")
        await wait(`${ready} && !document.querySelector('.full-thread [role=alert]') && ${roles} === "user,assistant,assistant"`, "retry restored messages")
        await tap(".gk-sheet-close")
        await wait("!document.querySelector('.full-thread') && document.body.textContent.includes('Taken for granted')", "back to agent")
        console.log(`PASS full thread ${width}px, ${mobile ? "touch" : "mouse"}, tool calls off/on, earlier 120K+ prompt, jump to start/latest, position retained on toggle, offline retry, no overflow`)
      }
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 2, mobile: false })
    },
  }
}
