import type { TeachRule } from "../src/types.ts"
import type { Page } from "./page-kit.ts"
import { stored } from "./settings-kit.ts"

const q = JSON.stringify
const card = 'document.querySelector(".tc-card")'
const purpose = `${card}.querySelector('[data-field="for"]')`
const rows = `[...${card}.querySelectorAll('textarea[data-field="example"]')]`
const add = `${card}.querySelector(".tc-add-example")`

async function paste(page: Page, text: string) {
  await page.eval(`navigator.clipboard.writeText(${q(text)})`)
  await page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "v", code: "KeyV", commands: ["Paste"] })
  await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "v", code: "KeyV" })
}

async function checkText(page: Page, field: string, name: string, max: number, saved: (value: string) => Promise<void>) {
  const hint = `${field}.closest(".tc-field").querySelector('[role="alert"]')`
  const check = async (value: string, excess: boolean) => {
    const feedback = excess
      ? `${hint}?.innerText.includes("${name}") && ${hint}.innerText.includes("${max}") && ${field}.getAttribute("aria-describedby") === ${hint}.id`
      : `!${hint}`
    await page.waitFor(`${field}.value === ${q(value)} && ${feedback}`, { label: `${name} at ${value.length}, excess warning ${excess}` })
  }
  const typed = "t".repeat(max)
  await page.eval(`${field}.focus(); ${field}.select()`)
  await page.keys(typed)
  await check(typed, false)
  await page.press("x")
  await check(typed, true)
  await saved(typed)

  await page.eval(`${field}.select()`)
  await page.keys("ends")
  await check("ends", false)
  await page.eval(`${field}.setSelectionRange(1, 3)`)
  await paste(page, "p".repeat(max - 1))
  await check("ends", true)
  await page.eval(`${field}.setSelectionRange(1, 3)`)
  const middle = "p".repeat(max - 2)
  await paste(page, middle)
  const exact = "e" + middle + "s"
  await check(exact, false)
  await saved(exact)
  return exact
}

/** The first card of a fresh owner page. Only the real Teach order writes to the store. */
export async function checkTeachCards(page: Page, home: string): Promise<void> {
  const id = await page.eval<string>(`${card}.dataset.rule`)
  const saved = async (label: string, matches: (rule: TeachRule) => boolean) => {
    for (const end = Date.now() + 15_000; Date.now() < end; await Bun.sleep(50)) {
      const rules: TeachRule[] | undefined = stored(home, "settings", "main").teach
      const rule = rules?.find(r => r.id === id)
      if (rule && matches(rule)) return
    }
    throw new Error(`Teach did not store ${label}`)
  }
  await page.cdp("Browser.grantPermissions", {
    origin: await page.eval<string>("location.origin"), permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
  })
  await page.eval(`if (!${purpose}) ${card}.querySelector(".tc-head").click()`)
  await page.waitFor(`!!${purpose}`)
  const target = await checkText(page, purpose, "Purpose", 300, text => saved("purpose", r => r.for === text))
  const examples = await page.eval<string[]>(`${rows}.map(e => e.value)`)
  const saveRows = () => saved(`${examples.length} examples in order`, r => r.for === target && q(r.examples) === q(examples))
  const count = async (n: number) => {
    await page.waitFor(`${rows}.length === ${n} && !!${add} === ${n < 12}`, { label: `${n} examples and Add available only below 12` })
  }
  const blank = async () => {
    await count(examples.length + 1)
    await page.waitFor(`document.activeElement === ${rows}.at(-1) && document.activeElement.value === ""`, { label: "focused blank example" })
  }
  await page.eval(`${add}.click()`)
  await blank()
  const example = await checkText(page, `${rows}.at(-1)`, "Example", 160, text =>
    saved("example", r => q(r.examples) === q([...examples, text])))
  examples.push(example)

  while (examples.length < 12) {
    await page.press("Enter")
    await blank()
    await saveRows()
    const text = `Example ${examples.length + 1}`
    await page.keys(text)
    examples.push(text)
    await count(examples.length)
  }
  await page.press("Enter")
  await count(12)
  await page.waitFor(`document.activeElement === ${rows}[11] && document.activeElement.value === "Example 12"`, { label: "Enter stays at 12" })
  await saveRows()

  await page.eval(`${rows}[11].closest(".tc-example").querySelector(".tc-icon").click()`)
  examples.pop()
  await count(11)
  await saveRows()
  await page.eval(`${add}.click()`)
  await blank()
  await page.keys("Replacement")
  examples.push("Replacement")
  await count(12)
  await saveRows()
}
