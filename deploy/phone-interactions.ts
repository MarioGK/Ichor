import type { PageHandle, PhoneFault } from "./phone.ts"
import { shareIssues } from "./phone-share.ts"
import { editorIssues } from "./phone-editor.ts"

// Measure the first line from the actual content origin. A wrapped draft has no single middle.
export function writingIssues(): string[] {
  const issues: string[] = []
  for (const field of document.querySelectorAll<HTMLTextAreaElement>(".write textarea")) {
    const height = field.getBoundingClientRect().height
    if (!height || !field.value || field.value.includes("\n")) continue
    const css = getComputedStyle(field)
    const line = parseFloat(css.lineHeight)
    const top = parseFloat(css.paddingTop)
    const padding = top + parseFloat(css.paddingBottom)
    if (field.scrollHeight > padding + line + 1) {
      // scrollHeight also includes unused space in an oversized field.
      const probe = field.cloneNode(false) as HTMLTextAreaElement
      probe.value = field.value
      Object.assign(probe.style, { position: "absolute", visibility: "hidden", width: css.width, height: "0px", minHeight: "0px" })
      field.after(probe)
      const content = probe.scrollHeight
      probe.value = "x"
      const wrapped = content > probe.scrollHeight + 1
      probe.remove()
      if (wrapped) continue
    }
    const center = parseFloat(css.borderTopWidth) + top + line / 2 - field.scrollTop
    if (!Number.isFinite(center) || Math.abs(center - height / 2) > 1) {
      issues.push(`Write line center ${center.toFixed(1)}px, field center ${(height / 2).toFixed(1)}px`)
    }
  }
  return issues
}

// Run before the general audit scrolls controls into view.
export const interactionChecks = `
  if (document.querySelector(".gt-share")) for (const msg of (${shareIssues.toString()})()) add("clipped", msg);
  if (document.activeElement?.matches(".folder-editor textarea")) for (const msg of (${editorIssues.toString()})()) add("keyboard", msg);
  if (!document.querySelector("dialog[open], .gt-share-back, .sr-back")) {
    for (const msg of (${writingIssues.toString()})()) add("clipped", msg);
  }
`

type Options = {
  page: PageHandle
  width: number
  height: number
  safeArea: boolean
  theme: "dark" | "light"
  capturePanels?: { label: string; png: Buffer }[]
}
type Audit = typeof import("./phone.ts").auditPage
const write = ".write textarea"
const edit = ".folder-editor .folder-textarea"

async function settle(page: PageHandle) {
  // WPE can suspend animation frames in a background tab. Compare layout across
  // inspector polls instead, including the viewport and the focused control.
  if (page.engine === "webkit") {
    const layout = `JSON.stringify([innerWidth, innerHeight, visualViewport?.height,
      document.activeElement?.getBoundingClientRect(), document.activeElement?.scrollHeight])`
    await page.eval("window.__phoneLayout = null")
    await page.waitFor(`(() => {
      const previous = window.__phoneLayout;
      window.__phoneLayout = ${layout};
      return previous === window.__phoneLayout;
    })()`, "stable interaction layout", 4000)
    return
  }
  await page.eval("window.__painted = false; requestAnimationFrame(() => requestAnimationFrame(() => window.__painted = true)); void 0")
  await page.waitFor("window.__painted", "two frames after interaction", 4000)
}

async function input(page: PageHandle, selector: string, text: string) {
  await page.eval(`(() => {
    const field = document.querySelector(${JSON.stringify(selector)});
    field.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, ${JSON.stringify(text)});
    field.dispatchEvent(new Event("input", { bubbles: true }));
  })()`)
  await settle(page)
  await retained(page, selector, text)
}

async function retained(page: PageHandle, selector: string, text: string) {
  if (!await page.eval(`document.activeElement?.matches(${JSON.stringify(selector)}) && document.activeElement.value === ${JSON.stringify(text)}`)) {
    throw new Error(`${selector} lost focus or changed the draft`)
  }
}

async function click(page: PageHandle, selector: string, label: string) {
  const button = `[...document.querySelectorAll(${JSON.stringify(selector)})].find(b =>
    !b.disabled && b.getClientRects().length && (b.getAttribute("aria-label") || b.textContent.trim()) === ${JSON.stringify(label)})`
  await page.waitFor(button, label, 5000)
  await page.eval(`(${button}).scrollIntoView({block:"nearest"})`)
  await settle(page)
  await page.eval(`(() => {
    const b = ${button};
    const r = b.getBoundingClientRect();
    const hit = () => b.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2));
    if (!hit()) throw Error(${JSON.stringify(label + " is covered")});
    // A DOM click skips WebKit's focus transfer between touchend and click.
    if (b.closest(".folder-editor")) {
      b.focus({ preventScroll: true });
      if (!hit()) throw Error("Folder action moved during tap: " + b.textContent);
    }
    b.click();
  })()`)
}

export async function interactions(opts: Options, route: string, audit: Audit) {
  const { page, width, height, theme, safeArea, capturePanels } = opts
  const faults: PhoneFault[] = []
  let state = route, checked = 0
  const context = () => `much owner ${width}x${height} ${theme} ${state}`
  const inspect = async (name: string, keyboard = false) => {
    state = name
    await settle(page)
    if (capturePanels && page.screenshot) {
      const label = name === "share" ? `share (${theme})` : `${name} ${width} (${theme})`
      capturePanels.push({ label, png: await page.screenshot() })
    }
    faults.push(...await audit(page, {
      pageName: route, context: context(), width, height, theme, safeArea, checkKeyboard: keyboard,
    }))
    checked++
  }
  const reduced = height - 300
  async function keyboard(run: () => Promise<void>, visualOnly = false) {
    let emulated = visualOnly
    try {
      if (visualOnly) await page.setFakeVisualViewport!(reduced)
      else await page.setViewport(width, reduced, theme, false)
      await page.waitFor(visualOnly ? `visualViewport.height <= ${reduced + 1}` : `innerHeight <= ${reduced}`, "keyboard open", 4000)
      if (!visualOnly && page.engine === "webkit" && page.setFakeVisualViewport &&
          await page.eval(`Math.round(visualViewport.height) === ${height}`)) {
        emulated = true
        await page.setFakeVisualViewport(reduced)
      }
      await settle(page)
      await run()
    } finally {
      try {
        if (emulated) await page.setFakeVisualViewport!(null)
      } finally {
        if (!visualOnly) await page.setViewport(width, height, theme, safeArea)
      }
      await page.waitFor(`innerHeight === ${height}`, "keyboard closed", 4000)
      await settle(page)
    }
  }

  async function writing() {
    state = "write"
    await page.waitFor('document.querySelector(".write textarea")', state)
    const original = await page.eval<string>('document.querySelector(".write textarea").value')
    try {
      await input(page, write, "One line")
      await keyboard(async () => {
        for (const [name, text] of [
          ["write-line", "One line"], ["write-multiline", "Wrap these words across the field. ".repeat(12)],
          ["write-return", "Back"],
        ] as const) {
          state = name
          // Exercise both states. WebKit keeps the jump controls on screen,
          // Chromium returns to the end through the hit-tested button.
          const checkFollow = name === "write-multiline" && page.engine === "chromium"
          if (name === "write-multiline") {
            await page.eval(`(() => {
              const chat = document.querySelector(".gchat .chat")
              chat.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -200 }))
              chat.scrollTop = 0
            })()`)
            await page.waitFor('document.querySelector(".gchat button.fresh")', "reading earlier messages")
          }
          if (checkFollow) {
            await click(page, ".gchat button.fresh", "To the end")
            await page.waitFor(`(() => {
              const chat = document.querySelector(".gchat .chat")
              return chat.scrollHeight - chat.clientHeight - chat.scrollTop <= 2 && !document.querySelector(".gchat button.fresh")
            })()`, "returned to chat end", 4000)
            await retained(page, write, "One line")
          }
          await input(page, write, text)
          const expected = name === "write-multiline" ? Math.max(96, reduced * .34) : 44
          if (checkFollow) {
            await page.eval("window.__phoneLayout = null")
            await page.waitFor(`(() => {
              const chat = document.querySelector(".gchat .chat")
              const field = document.querySelector(".write textarea").getBoundingClientRect()
              const previous = window.__phoneLayout
              window.__phoneLayout = JSON.stringify([chat.scrollTop, chat.scrollHeight, chat.clientHeight, field])
              return previous === window.__phoneLayout &&
                chat.scrollHeight - chat.clientHeight - chat.scrollTop <= 2 && !document.querySelector(".gchat button.fresh")
            })()`, "stable multiline composer following chat end", 4000)
            await retained(page, write, text)
          }
          // The composer requests its usual height. On a short screen it can
          // scroll internally to leave a full tap target in the conversation.
          const { size, requested, chat } = await page.eval(`(() => {
            const field = document.activeElement
            return { size: field.getBoundingClientRect().height, requested: parseFloat(field.style.height),
              chat: document.querySelector(".gchat .chat").getBoundingClientRect().height }
          })()`)
          const constrained = size < expected && chat <= 45
          if (chat < 43.5 || size < 43.5 || !(Math.abs(requested - expected) <= 1) ||
              (!constrained && Math.abs(size - expected) > 1)) {
            throw Error(`${name} height ${size}px, requested ${requested}px, expected ${expected}px, chat ${chat}px`)
          }
          await inspect(name)
        }
      })
    } finally {
      await input(page, write, original)
      await page.eval("document.activeElement.blur()")
      await settle(page)
    }
  }

  async function folder() {
    state = "folder-edit"
    await click(page, ".folder-file-bar button", "Edit")
    await page.waitFor('document.querySelector(".folder-editor .folder-textarea")', state)
    const draft = await page.eval<string>('document.querySelector(".folder-editor textarea").value') + "\nUnsent edit"
    let cancelled = false
    try {
      await input(page, edit, draft)
      await inspect(state)
      const check = async (name: string) => {
        await retained(page, edit, draft)
        await inspect(name)
        await retained(page, edit, draft)
      }
      // A preceding field audit can leave a simulated height over WPE's native viewport.
      if (page.engine === "webkit") await page.setFakeVisualViewport?.(null)
      await keyboard(() => check("folder-keyboard"))
      if (page.setFakeVisualViewport) {
        // A matching innerHeight alone can hide a collapsed 100dvh shell. Check
        // layout after the visual-only resize forces WebKit to recalculate CSS.
        await keyboard(async () => {
          await page.waitFor(`innerHeight === ${height} && document.querySelector(".app")?.clientHeight === ${height}`,
            "full folder layout behind the visual keyboard", 4000)
          await check("folder-visualViewport")
        }, true)
      }
      await retained(page, edit, draft)
      await click(page, ".folder-editor button[type=button]", "Cancel")
      await page.waitFor('!document.querySelector(".folder-editor") && document.querySelector(".folder-card")', "folder edit cancelled")
      cancelled = true
    } finally {
      // Do not leave an uncancelled draft in localStorage to poison a later pass on the same context.
      if (!cancelled) {
        await page.eval(`(() => {
          for (const k of Object.keys(localStorage)) {
            if (k.startsWith("ichor.folder.draft:")) localStorage.removeItem(k);
          }
        })()`).catch(() => {})
      }
    }
  }

  async function quota() {
    state = "quota-menu"
    await click(page, ".qf-menu", "Menu")
    await click(page, ".mn-foot-btn", "Quota")
    await page.waitFor('document.querySelector(".qf-page .qf-line button")', "Quota owner line")
    await inspect(state)
    await click(page, ".qf-line button", "Sign Ichor in")
    await page.waitFor('document.querySelector(".qf-page .qf-own input[name=user]") && document.querySelector(".qf-own input[type=password]")', "Quota sign-in form")
    await inspect("quota-sign-in", true)
    await click(page, ".qf-own button[type=button]", "Cancel")
    await page.waitFor('!document.querySelector(".qf-own") && document.querySelector(".qf-line button")', "Quota sign-in cancelled")
    await click(page, ".qf-menu", "Menu")
    await page.waitFor('!document.querySelector(".qf-page") && document.querySelector(".app[data-view=menu] .mn-foot")', "Quota closed")
  }

  async function fresh() {
    state = "start-fresh"
    await click(page, ".fresh-phone-menu button", "Workspace options")
    await click(page, ".fresh-menu [role=menuitem]", "Start fresh")
    await page.waitFor('document.querySelector("dialog.fresh-dialog[open] .fresh-dialog-actions .go")', state)
    await inspect(state)
    await click(page, "dialog.fresh-dialog[open] [data-fresh-focus]", "Cancel")
    await page.waitFor('!document.querySelector("dialog.fresh-dialog[open]") && document.querySelector(".fresh-menu-btn")', "Start fresh cancelled")
  }

  async function share(long: boolean) {
    state = long ? "share-long" : "share"
    await page.eval(`void (async () => {
      const c = await caches.open("ichor-share");
      await c.put("/__share/meta", new Response(JSON.stringify({
        at: Date.now(), title: "Shared mobile reading note",
        text: "Check how shared content looks on a 360px and 390px phone screen. ".repeat(${long ? 30 : 1}).trim(),
        url: "https://example.invalid/shared-article", files: [], skipped: []
      }), { headers: { "content-type": "application/json" } }));
      window.dispatchEvent(new Event("focus"));
    })()`)
    await page.waitFor('document.querySelector(".gt-share-text") && document.querySelectorAll(".gt-share-row").length >= 6', state)
    await page.eval(`(() => {
      const rows = [...document.querySelectorAll(".gt-share-row")];
      if (!${long}) for (const row of rows.slice(6)) row.parentElement.hidden = true;
      const visible = rows.filter(row => row.getClientRects().length);
      if (${long} ? visible.length < 6 : visible.length !== 6) throw Error("Unexpected Share workspace count");
      const row = ${long} ? rows.at(-1) : rows[0];
      row.focus();
      row.scrollIntoView({block:"nearest"});
      if (${long}) {
        const preview = document.querySelector(".gt-share-preview");
        preview.scrollTop = preview.scrollHeight;
        if (!preview.scrollTop || preview.scrollHeight - preview.clientHeight - preview.scrollTop > 1 ||
            !["auto","scroll"].includes(getComputedStyle(preview).overflowY)) throw Error("Long Share preview cannot scroll to the end");
      }
    })()`)
    await settle(page)
    await page.waitFor(`document.querySelector(".gt-share-row:focus") === [...document.querySelectorAll(".gt-share-row")].at(${long ? -1 : 0})`, state + " row focused")
    await inspect(state)
    await click(page, ".gt-share-foot button", "Cancel")
    await page.waitFor('!document.querySelector(".gt-share-back")', state + " cancelled")
  }

  try {
    if (route === "workspace-chat") {
      await writing()
      await fresh()
    }
    if (route === "folder-file") await folder()
    if (route === "quota") await quota()
    if (route === "share") {
      await share(false)
      await share(true)
    }
  } catch (error) {
    faults.push({ engine: page.engine, page: route, context: context(), kind: "route", detail: String(error) })
  }
  return { faults, checked }
}
