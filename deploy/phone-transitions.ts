import type { PageHandle, PhoneFault } from "./phone.ts"

type KeyboardOptions = {
  pageName: string
  context: string
  width: number
  height: number
  theme: "dark" | "light"
  safeArea?: boolean
  testVisualViewport?: boolean
}

export async function keyboardChecks(
  page: PageHandle,
  opts: KeyboardOptions,
  fields: { idx: number; label: string }[],
  script: (idx: number, height: number, width: number) => string,
): Promise<PhoneFault[]> {
  const { width, height, theme, safeArea } = opts
  const reduced = Math.max(240, height - 300)
  const search = opts.testVisualViewport === true
  let emulated = false
  const faults: PhoneFault[] = []
  function fault(phase: string, detail: string) {
    faults.push({ engine: page.engine, page: opts.pageName, context: `${opts.context} ${phase}`, kind: "keyboard", detail })
  }

  async function wait(layout: number, visual: number, label: string) {
    const panel = visual === height
      ? `r.bottom > ${reduced + 2} && r.bottom <= ${height + 2}`
      : `r.bottom <= ${reduced + 2}`
    await page.waitFor(`(() => {
      if (innerHeight !== ${layout} || Math.round(visualViewport.height) !== ${visual}) return false;
      ${search ? `const r = document.querySelector(".sr-panel")?.getBoundingClientRect();
      return r && r.height > 0 && r.top >= -2 && ${panel};` : "return true;"}
    })()`, label, 4000)
  }

  async function restore() {
    try {
      await page.eval("document.activeElement?.blur?.()")
    } finally {
      try {
        if (search || emulated) await page.setFakeVisualViewport?.(null)
        emulated = false
      } finally {
        await page.setViewport(width, height, theme, safeArea)
      }
    }
    if (search) {
      await page.waitFor(`innerHeight === ${height}`, "restored layout", 4000)
      // Search tests a visual-only keyboard resize. Restore native dimensions
      // first so the next visual viewport event starts from the real layout.
      if (await page.eval(`Math.round(visualViewport.height) === ${reduced}`)) {
        try {
          await page.setViewport(width, height - 1, theme, safeArea)
          await page.waitFor(`innerHeight === ${height - 1}`, "refresh visual viewport", 4000)
        } finally {
          await page.setViewport(width, height, theme, safeArea)
        }
      }
      await page.waitFor(`Math.round(visualViewport.height) === ${height}`, "native visual viewport", 4000)
      await page.setFakeVisualViewport!(null)
    } else if (page.engine === "webkit" && page.setFakeVisualViewport) {
      await page.waitFor(`innerWidth === ${width} && innerHeight === ${height}`, "restored layout", 4000)
      // Ordinary keyboard trials emulate both rectangles. WPE can keep the
      // exact prior keyboard size after restoring its native layout. Restore
      // the visual emulation until the document is replaced on navigation.
      if (await page.eval(`Math.round(visualViewport.height) === ${reduced}`)) {
        emulated = true
        await page.setFakeVisualViewport(height)
      }
    }
    await wait(height, height, search ? "restored Search panel" : "restored viewport")
  }

  async function report(name: string, error: unknown) {
    const sizes = await page.eval(`[innerHeight, visualViewport?.height, document.querySelector(".sr-panel")?.getBoundingClientRect().bottom]`)
      .catch(e => String(e))
    fault(name, `${error} (layout, visualViewport, Search bottom: ${sizes}, keyboard limit ${reduced}px)`)
  }

  async function reset() {
    try {
      await restore()
      return true
    } catch (error) {
      await report("restore", error)
      return false
    }
  }

  async function phase(name: string, check: () => Promise<void>) {
    let restored: boolean
    try {
      await check()
    } catch (error) {
      await report(name, error)
    } finally {
      restored = await reset()
    }
    return restored
  }

  for (const field of fields) {
    const restored = await phase(`keyboard ${field.label}`, async () => {
      if (search) await page.setFakeVisualViewport?.(null)
      await page.setViewport(width, reduced, theme, false)
      // WPE can report the old visual viewport even after the layout resized.
      // Simulate the keyboard inset in that case, still checking both dimensions.
      if (!search && page.engine === "webkit" && page.setFakeVisualViewport) {
        await page.waitFor(`innerHeight === ${reduced}`, "keyboard layout", 4000)
        if (await page.eval(`Math.round(visualViewport.height) === ${height}`)) {
          emulated = true
          await page.setFakeVisualViewport(reduced)
        }
      }
      await wait(reduced, reduced, "keyboard height")
      const result = await page.eval<{ faults: string[] }>(script(field.idx, reduced, width))
      for (const detail of result.faults) fault("keyboard", detail)
    })
    if (!restored) return faults
  }
  if (search) {
    if (!fields.length && !await reset()) return faults
    await phase("visualViewport", async () => {
      await page.setFakeVisualViewport!(reduced)
      await wait(height, reduced, "Search above the keyboard")
    })
  }
  return faults
}
