/**
 * PDF reader using pdfjs-dist legacy build with console warnings silenced.
 */
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import type { Readable } from "../kinds.ts"
import { capText, finalize, MAX_TEXT_CHARS } from "./common.ts"

export async function readPdf(bytes: Uint8Array): Promise<Readable> {
  const missing: string[] = []
  const origConsole = {
    log: console.log,
    warn: console.warn,
    info: console.info,
    debug: console.debug,
    error: console.error,
  }
  const noop = () => {}
  console.log = noop
  console.warn = noop
  console.info = noop
  console.debug = noop
  console.error = noop

  let task: { promise: Promise<unknown>; destroy(): Promise<void> } | undefined
  let passwordNeeded = false
  try {
    const pdfjsRoot = join(dirname(dirname(import.meta.dir)), "node_modules", "pdfjs-dist")
    const localEntry = join(pdfjsRoot, "legacy", "build", "pdf.mjs")
    const localWorker = join(pdfjsRoot, "legacy", "build", "pdf.worker.mjs")
    const pdfjs = existsSync(localEntry)
      ? await import(pathToFileURL(localEntry).href) as typeof import("pdfjs-dist/legacy/build/pdf.mjs")
      : await import("pdfjs-dist/legacy/build/pdf.mjs")
    if (existsSync(localWorker)) {
      pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(localWorker).href
    }
    const standardFontDataUrl = join(pdfjsRoot, "standard_fonts") + "/"
    const pdfOpts = {
      data: new Uint8Array(bytes),
      isEvalSupported: false,
      verbosity: 0,
      standardFontDataUrl,
      useSystemFonts: false,
    } as Parameters<typeof pdfjs.getDocument>[0]
    const loadingTask = pdfjs.getDocument(pdfOpts)
    loadingTask.onPassword = (updatePassword: (pw: string | Error) => void) => {
      passwordNeeded = true
      updatePassword(new Error("No password given"))
    }
    task = loadingTask
    const doc = await loadingTask.promise
    const pages = doc.numPages
    const pageTexts: string[] = []
    let charCount = 0
    let cutAtPage = 0

    for (let p = 1; p <= pages; p++) {
      const page = await doc.getPage(p)
      const content = await page.getTextContent()
      let pageOut = ""
      for (const item of content.items) {
        if (!("str" in item)) continue
        const str = item.str
        if (str) {
          if (pageOut.length > 0 && !pageOut.endsWith("\n") && !pageOut.endsWith(" ") && !str.startsWith(" ")) {
            pageOut += " "
          }
          pageOut += str
        }
        if (item.hasEOL) {
          pageOut += "\n"
        }
      }
      const cleaned = pageOut
        .split("\n")
        .map(line => line.trimEnd())
        .join("\n")
        .trim()
      if (cleaned) {
        const block = pages > 1 ? `## Page ${p}\n${cleaned}` : cleaned
        pageTexts.push(block)
        charCount += block.length + 2
        if (charCount > MAX_TEXT_CHARS) {
          cutAtPage = p
          break
        }
      }
    }

    if (cutAtPage > 0 && cutAtPage < pages) {
      missing.push(`PDF text was cut at page ${cutAtPage} of ${pages}.`)
    }
    const text = capText(pageTexts.join("\n\n"), missing)
    if (!text.trim()) {
      missing.push("This PDF has no readable text (it may contain only scanned images).")
    }
    return finalize({ kind: "pdf", text, pages, missing })
  } catch (err: unknown) {
    const errObj = err as { name?: unknown; code?: unknown; message?: unknown } | null | undefined
    const name = typeof errObj?.name === "string" ? errObj.name : ""
    const code = errObj?.code
    const msg = err instanceof Error
      ? err.message
      : typeof errObj?.message === "string"
        ? errObj.message
        : String(err)
    if (passwordNeeded || name === "PasswordException" || code === 1 || code === 2 || /password/i.test(msg)) {
      return {
        kind: "pdf",
        text: "",
        missing: ["This PDF is password-protected and could not be opened."],
      }
    }
    if (name === "ResolveMessage" || code === "ERR_MODULE_NOT_FOUND" || /Cannot find (package|module)/i.test(msg)) {
      return {
        kind: "pdf",
        text: "",
        missing: ["PDF reader dependency pdfjs-dist is not installed."],
      }
    }
    return {
      kind: "pdf",
      text: "",
      missing: ["This PDF is damaged and could not be read."],
    }
  } finally {
    if (task) {
      await task.destroy().catch(() => {})
    }
    console.log = origConsole.log
    console.warn = origConsole.warn
    console.info = origConsole.info
    console.debug = origConsole.debug
    console.error = origConsole.error
  }
}
