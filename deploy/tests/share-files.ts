// Verification for sharing any file from the phone into Ichor:
// - `src/web/app.webmanifest` (`*/*` plus main MIME groups and Office/PDF/zip, keeping `image/*`)
// - `src/web/sw.js` (`takeShare`: nameless files, no full-file ArrayBuffer copy, error handling)
// - `src/web/game/gate.tsx` & `src/web/game/gate.css` (`Share`: middle-truncated name, plain kind & size,
//   magic-byte-only image preview, no SVG/HTML rendering or script execution, store error recovery)
// - `README.md` (`Notifications and sharing`)
//
// Without `ICHOR_PAGE=1` (as in `bun run check`), runs fast static/manifest checks, states plainly
// that browser checks were not run, and exits with 0.
// With `ICHOR_PAGE=1`, starts real Ichor via `startIchor` of `deploy/page-kit.ts`, runs all browser
// checks through the real Service Worker in headless Chromium, and writes 390px dark/light screenshots
// to `$HOME/ichor/shots/`.
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { findChromium, launchPage, startIchor, type Page } from "../page-kit.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const REPO = resolve(import.meta.dir, "../..")
const SAMPLES = join(import.meta.dir, "samples", "files")

const REQUIRED_ACCEPT = [
  "*/*",
  "image/*",
  "audio/*",
  "video/*",
  "text/*",
  "application/*",
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/zip",
]

// ---------------------------------------------------------------------------
// 1. Static & manifest checks (always run)
// ---------------------------------------------------------------------------

let unitChecks = 0
function check(ok: unknown, what: string): asserts ok {
  need(ok, what)
  unitChecks++
}

{
  const manifest = JSON.parse(readFileSync(join(REPO, "src/web/app.webmanifest"), "utf8")) as {
    share_target?: {
      action?: string
      method?: string
      enctype?: string
      params?: { files?: { name?: string; accept?: string[] }[] }
    }
  }
  const filesParam = manifest.share_target?.params?.files?.find(f => f.name === "files")
  const accept = filesParam?.accept ?? []
  check(Array.isArray(accept), "app.webmanifest share_target.params.files[0].accept must be an array")
  for (const mime of REQUIRED_ACCEPT) {
    check(accept.includes(mime), `app.webmanifest accept list must include ${mime}`)
  }

  const sw = readFileSync(join(REPO, "src/web/sw.js"), "utf8")
  check(!/new\s+Response\(\s*await\s+\w+\.arrayBuffer\(\)/.test(sw), "sw.js must pass the File directly to Response without a full-file arrayBuffer() copy")
  check(!/catch\s*\{\s*\}\s*\n\s*return\s+new\s+Response\(null,\s*\{\s*status:\s*303,\s*headers:\s*\{\s*location:\s*"\/"\s*\}\s*\}\)/.test(sw), "sw.js must not swallow takeShare errors silently")
  check(sw.includes("share_err"), "sw.js must surface storage/form errors via the redirect URL")

  const readmeLine = readFileSync(join(REPO, "README.md"), "utf8")
    .split("\n")
    .find(l => l.startsWith("- **Notifications and sharing**"))
  check(!!readmeLine, "README.md must keep the Notifications and sharing line")
  check(!readmeLine.includes("sharing text, links or pictures"), "README.md must no longer say sharing only pictures")
  check(readmeLine.includes("50 MB"), "README.md Notifications and sharing line must mention 50 MB")
  check(/never\s+run|ever\s+run/i.test(readmeLine), "README.md Notifications and sharing line must say nothing in an attached file is ever run")
}

if (process.env.ICHOR_PAGE !== "1") {
  console.log(`All ${unitChecks} share unit checks passed. Page checks were not run (set ICHOR_PAGE=1 to run browser checks).`)
  process.exit(0)
}

// ---------------------------------------------------------------------------
// 2. Real-browser & real-service-worker checks (`ICHOR_PAGE=1`)
// ---------------------------------------------------------------------------

const chromeBin = findChromium()
if (!chromeBin) {
  console.error("No Chromium browser was found (checked ICHOR_CHROME and ~/.cache/ms-playwright).")
  process.exit(1)
}

const docxB64 = readFileSync(join(SAMPLES, "brief.docx")).toString("base64")
const zipB64 = readFileSync(join(SAMPLES, "bundle.zip")).toString("base64")
const pdfB64 = readFileSync(join(SAMPLES, "guide.pdf")).toString("base64")
// Valid 1x1 PNG (67 bytes)
const pngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

type SharePayload = {
  title?: string
  text?: string
  url?: string
  files?: Array<{ name: string; type: string; b64?: string; text?: string; fillBytes?: number }>
  rawBody?: { contentType: string; body: string }
}

/** Sends POST /share through the real Service Worker and navigates to the redirect URL it returned. */
async function postShareAndLand(page: Page, payload: SharePayload): Promise<string> {
  const dest = await page.eval<string>(`(async () => {
    const p = ${JSON.stringify(payload)};
    const b64ToBytes = s => {
      const bin = atob(s);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    };
    let res;
    if (p.rawBody) {
      res = await fetch("/share", {
        method: "POST",
        headers: { "content-type": p.rawBody.contentType },
        body: p.rawBody.body,
      });
    } else {
      const fd = new FormData();
      if (p.title) fd.append("title", p.title);
      if (p.text) fd.append("text", p.text);
      if (p.url) fd.append("url", p.url);
      for (const f of p.files || []) {
        let bytes;
        if (f.b64) bytes = b64ToBytes(f.b64);
        else if (typeof f.fillBytes === "number") bytes = new Uint8Array(f.fillBytes);
        else bytes = new TextEncoder().encode(f.text || "");
        const file = new File([bytes], f.name, { type: f.type });
        fd.append("files", file, f.name);
      }
      res = await fetch("/share", { method: "POST", body: fd });
    }
    return res.url;
  })()`)
  await page.goto(dest)
  return dest
}

/** Evaluates JavaScript inside the active Service Worker for `origin` using CDP Target attachment. */
async function evalInServiceWorker(page: Page, origin: string, expression: string): Promise<unknown> {
  const { targetInfos } = await page.cdp("Target.getTargets") as {
    targetInfos: Array<{ targetId: string; type: string; url: string }>
  }
  const sw = targetInfos.find(t => t.type === "service_worker" && t.url.startsWith(origin))
  if (!sw) throw new Error(`No active service_worker target found for ${origin}`)
  const { sessionId } = await page.cdp("Target.attachToTarget", { targetId: sw.targetId, flatten: false }) as { sessionId: string }
  try {
    const msgId = Math.floor(Math.random() * 1e6) + 100
    const reply = await new Promise<any>((ok, fail) => {
      const timer = setTimeout(() => fail(new Error("Timed out waiting for SW Runtime.evaluate reply")), 8000)
      // Attach listener through a one-shot helper on Target.receivedMessageFromTarget via sendMessageToTarget
      const cdpAny = (page as any).cdpClient
      const set: Set<(p: any) => void> = cdpAny.listeners.get("Target.receivedMessageFromTarget") ?? new Set()
      const fn = (params: any) => {
        if (params.sessionId !== sessionId) return
        const parsed = JSON.parse(params.message)
        if (parsed.id !== msgId) return
        clearTimeout(timer)
        set.delete(fn)
        ok(parsed)
      }
      set.add(fn)
      cdpAny.listeners.set("Target.receivedMessageFromTarget", set)
      void page.cdp("Target.sendMessageToTarget", {
        sessionId,
        message: JSON.stringify({
          id: msgId,
          method: "Runtime.evaluate",
          params: { expression, awaitPromise: true, returnByValue: true },
        }),
      }).catch(err => { clearTimeout(timer); set.delete(fn); fail(err) })
    })
    if (reply.error) throw new Error(`SW CDP error: ${reply.error.message}`)
    if (reply.result?.exceptionDetails) {
      throw new Error(`SW eval error: ${reply.result.exceptionDetails.exception?.description ?? reply.result.exceptionDetails.text}`)
    }
    return reply.result?.result?.value
  } finally {
    await page.cdp("Target.detachFromTarget", { sessionId }).catch(() => {})
  }
}

async function waitForShareSheet(page: Page, label = "share dialog") {
  await page.waitFor(`!!document.querySelector('[role="dialog"][aria-labelledby="share-title"]')`, { timeout: 10_000, label })
}

async function dismissShareSheet(page: Page) {
  const closed = await page.eval<boolean>(`(() => {
    const dlg = document.querySelector('[role="dialog"][aria-labelledby="share-title"]');
    if (!dlg) return true;
    const btn = dlg.querySelector(".gt-share-foot button");
    if (btn) btn.click();
    return !!btn;
  })()`)
  need(closed, "Could not find dismiss button on share sheet")
  await page.waitFor(`!document.querySelector('[role="dialog"][aria-labelledby="share-title"]')`, { timeout: 5_000, label: "share dialog closed" })
}

let browserChecks = 0
function bcheck(ok: unknown, what: string): asserts ok {
  need(ok, what)
  browserChecks++
}

const server = await startIchor({
  docs: [
    {
      kind: "project",
      id: "p-lantern",
      doc: {
        id: "p-lantern",
        name: "Lantern",
        url: "https://example.invalid/lantern.git",
        branch: "main",
        rule: "any",
        servers: [],
        push: "alone",
        models: {
          god: "claudeAgent/claude-opus-5-6:medium",
          leader: "claudeAgent/claude-opus-5-6:high",
          party: "claudeAgent/claude-opus-5-6:medium",
          judge: "claudeAgent/claude-opus-5-6:high",
          helper: "claudeAgent/claude-haiku-5-5:low",
        },
        at: Date.now() - 60_000,
      },
    },
    {
      kind: "project",
      id: "p-harbor",
      doc: {
        id: "p-harbor",
        name: "Harbor",
        url: "https://example.invalid/harbor.git",
        branch: "main",
        rule: "any",
        servers: [],
        push: "alone",
        models: {
          god: "claudeAgent/claude-opus-5-6:medium",
          leader: "claudeAgent/claude-opus-5-6:high",
          party: "claudeAgent/claude-opus-5-6:medium",
          judge: "claudeAgent/claude-opus-5-6:high",
          helper: "claudeAgent/claude-haiku-5-5:low",
        },
        at: Date.now() - 120_000,
      },
    },
    {
      kind: "room",
      id: "r-hall",
      doc: {
        id: "r-hall",
        name: "Guild Hall",
        owner: "owner",
        members: ["owner"],
        gods: ["p-lantern"],
        at: Date.now() - 30_000,
      },
    },
  ],
})

let page: Page | undefined
const shotsDir = join(homedir(), "ichor", "shots")
mkdirSync(shotsDir, { recursive: true })
const shotDark = join(shotsDir, "share-sheet-dark-390.png")
const shotLight = join(shotsDir, "share-sheet-light-390.png")

try {
  // 2a. Verify the bundled manifest served by real Ichor has */* and image/*
  {
    const html = await fetch(server.url).then(r => r.text())
    const href = html.match(/rel="manifest"[^>]*href="([^"]+)"|href="([^"]+)"[^>]*rel="manifest"/)?.slice(1).find(Boolean)
    bcheck(!!href, "Served index.html must link a bundled webmanifest")
    const mRes = await fetch(new URL(href!, server.url))
    bcheck(mRes.ok, `Bundled manifest ${href} returned ${mRes.status}`)
    const manifest = await mRes.json() as {
      share_target?: {
        action?: string
        method?: string
        enctype?: string
        params?: { files?: { name?: string; accept?: string[] }[] }
      }
    }
    const accept = manifest.share_target?.params?.files?.find(f => f.name === "files")?.accept ?? []
    bcheck(manifest.share_target?.action === "/share" && manifest.share_target?.method === "POST", "Bundled manifest share_target must POST to /share")
    for (const mime of REQUIRED_ACCEPT) {
      bcheck(accept.includes(mime), `Bundled manifest share_target must accept ${mime}`)
    }
  }

  // 2b. Launch Chromium (fail with a plain sentence if Chromium cannot start)
  try {
    page = await launchPage({ chromeBin, viewport: "phone", theme: "dark" })
  } catch (err) {
    console.error(`Chromium failed to start (${chromeBin}): ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }

  await server.signIn(page)
  await page.waitFor(`!!document.querySelector(".app")`, { timeout: 10_000, label: "app shell mounted" })

  // Wait for the real Service Worker (/sw.js) to activate and control this page.
  await page.waitFor(`(async () => {
    if (!navigator.serviceWorker) return false;
    const reg = await navigator.serviceWorker.ready;
    return !!(reg && reg.active && navigator.serviceWorker.controller);
  })()`, { timeout: 10_000, label: "service worker active and controlling page" })
  bcheck(true, "Service worker /sw.js activated and controls the page")

  // 2c. Capture 390px dark & light screenshots of the share sheet with a Word file and a zip
  {
    await page.setViewport({ width: 390, height: 844, scale: 3, mobile: true, touch: true })
    await page.setTheme("dark")
    await postShareAndLand(page, {
      text: "Latest design brief and assets.",
      files: [
        { name: "brief.docx", type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", b64: docxB64 },
        { name: "bundle.zip", type: "application/zip", b64: zipB64 },
      ],
    })
    await waitForShareSheet(page, "Word + zip share sheet")
    const shotInfo = await page.eval<{ text: string; imgCount: number }>(`(() => {
      const dlg = document.querySelector('[role="dialog"][aria-labelledby="share-title"]');
      const preview = dlg?.querySelector(".gt-share-preview");
      return {
        text: preview?.innerText || "",
        imgCount: preview ? preview.querySelectorAll("img").length : -1,
      };
    })()`)
    bcheck(shotInfo.text.includes("brief.docx") && shotInfo.text.includes("Word"), `Word file must show name and kind, got: ${shotInfo.text}`)
    bcheck(shotInfo.text.includes("bundle.zip") && shotInfo.text.includes("Zip"), `Zip file must show name and kind, got: ${shotInfo.text}`)
    bcheck(shotInfo.imgCount === 0, `Word + zip share sheet must not render <img> thumbnails, got ${shotInfo.imgCount}`)
    await page.shot(shotDark)
    await page.setTheme("light")
    await Bun.sleep(100)
    await page.shot(shotLight)
    await page.setTheme("dark")
    bcheck(existsSync(shotDark) && existsSync(shotLight), "390px dark and light screenshots written")
    await dismissShareSheet(page)
  }

  // 2d. Main 5-file share: docx, zip, nameless PDF, SVG with script, HTML named photo.png
  {
    const svgWithScript = `<svg xmlns="http://www.w3.org/2000/svg" onload="window.__shareXss=(window.__shareXss||0)+1"><script>window.__shareXss=(window.__shareXss||0)+10;document.documentElement.dataset.xss="svg"</script><rect width="48" height="48" fill="#d41328"/></svg>`
    const htmlAsPng = `<!doctype html><html><head><script>window.__shareXss=(window.__shareXss||0)+100;document.documentElement.dataset.xss="html"</script></head><body><img src="x" onerror="window.__shareXss=999"><h1>Fake photo</h1></body></html>`

    const dest = await postShareAndLand(page, {
      text: "Check all five shared files",
      url: "https://example.com/spec",
      files: [
        { name: "brief.docx", type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", b64: docxB64 },
        { name: "bundle.zip", type: "application/zip", b64: zipB64 },
        { name: "", type: "application/pdf", b64: pdfB64 },
        { name: "diagram.svg", type: "image/svg+xml", text: svgWithScript },
        { name: "photo.png", type: "image/png", text: htmlAsPng },
      ],
    })
    bcheck(new URL(dest).search === "", `Normal 5-file share must redirect cleanly without query error, got ${dest}`)
    await waitForShareSheet(page, "5-file share sheet")

    const sheet = await page.eval<{
      items: Array<{ name: string; meta: string; hasImg: boolean; text: string }>
      previewImgs: number
      previewText: string
      xss: unknown
      dataXss: string | undefined
      injectedScripts: number
    }>(`(() => {
      const dlg = document.querySelector('[role="dialog"][aria-labelledby="share-title"]');
      const preview = dlg.querySelector(".gt-share-preview");
      const lis = [...dlg.querySelectorAll(".gt-share-file")];
      return {
        items: lis.map(li => ({
          name: li.querySelector(".gt-share-name")?.getAttribute("title") || "",
          meta: li.querySelector(".gt-share-meta")?.textContent || "",
          hasImg: !!li.querySelector("img"),
          text: li.textContent || "",
        })),
        previewImgs: preview.querySelectorAll("img").length,
        previewText: preview.innerText || "",
        xss: window.__shareXss,
        dataXss: document.documentElement.dataset.xss,
        injectedScripts: dlg.querySelectorAll("script, iframe, object, embed").length,
      };
    })()`)

    bcheck(sheet.items.length === 5, `Expected 5 files in share sheet, got ${sheet.items.length}: ${JSON.stringify(sheet.items)}`)
    bcheck(sheet.previewImgs === 0, `Neither SVG nor HTML-as-photo.png may render an <img>, got ${sheet.previewImgs}`)
    bcheck(sheet.xss === undefined && sheet.dataXss === undefined && sheet.injectedScripts === 0, `Script left a mark: xss=${sheet.xss} dataXss=${sheet.dataXss}`)
    bcheck(sheet.previewText.includes("Check all five shared files") && sheet.previewText.includes("https://example.com/spec"), "Share sheet must show shared text and link")

    const expectRow = (idx: number, name: string, kindWord: string, sizeRe: RegExp) => {
      const row = sheet.items[idx]
      bcheck(!!row, `Missing share row ${idx}`)
      bcheck(row.name === name, `Row ${idx} expected name "${name}", got "${row.name}"`)
      bcheck(row.meta.includes(kindWord), `Row ${idx} (${name}) expected kind "${kindWord}", got "${row.meta}"`)
      bcheck(sizeRe.test(row.meta), `Row ${idx} (${name}) expected size in meta, got "${row.meta}"`)
      bcheck(!row.hasImg, `Row ${idx} (${name}) must not draw an image`)
    }
    expectRow(0, "brief.docx", "Word", /\d+\s*(B|KB|MB)/)
    expectRow(1, "bundle.zip", "Zip", /\d+\s*(B|KB|MB)/)
    expectRow(2, "file.pdf", "PDF", /\d+\s*(B|KB|MB)/)
    expectRow(3, "diagram.svg", "SVG", /\d+\s*(B|KB|MB)/)
    expectRow(4, "photo.png", "Web page", /\d+\s*(B|KB|MB)/)

    // Responsive overflow & >=44px tap targets at 360px (touch), 390px (touch), and 1440px (desktop)
    for (const vp of [
      { label: "360px", width: 360, height: 740, scale: 2, mobile: true, touch: true },
      { label: "390px", width: 390, height: 844, scale: 3, mobile: true, touch: true },
      { label: "1440px", width: 1440, height: 900, scale: 1, mobile: false, touch: false },
    ]) {
      await page.setViewport(vp)
      const geom = await page.eval<{
        docOverflow: boolean
        dlgOverflow: boolean
        smallButtons: Array<{ text: string; w: number; h: number }>
      }>(`(() => {
        const dlg = document.querySelector('[role="dialog"][aria-labelledby="share-title"]');
        const btns = [...dlg.querySelectorAll("button")].map(b => {
          const r = b.getBoundingClientRect();
          return { text: (b.textContent || "").trim().slice(0, 30), w: Math.round(r.width), h: Math.round(r.height) };
        });
        return {
          docOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
          dlgOverflow: dlg.scrollWidth > dlg.clientWidth + 1,
          smallButtons: btns.filter(b => b.h < 44 || b.w < 44),
        };
      })()`)
      bcheck(!geom.docOverflow && !geom.dlgOverflow, `Horizontal overflow at ${vp.label}: ${JSON.stringify(geom)}`)
      bcheck(geom.smallButtons.length === 0, `Tap targets under 44px at ${vp.label}: ${JSON.stringify(geom.smallButtons)}`)
    }

    // Choose workspace "Lantern", verify uploads reach the composer tray, and send the message
    await page.setViewport({ width: 390, height: 844, scale: 3, mobile: true, touch: true })
    const picked = await page.eval<boolean>(`(() => {
      const rows = [...document.querySelectorAll(".gt-share-row")];
      const lantern = rows.find(r => (r.textContent || "").includes("Lantern"));
      if (!lantern) return false;
      lantern.click();
      return true;
    })()`)
    bcheck(picked, "Must be able to pick workspace Lantern in share sheet")

    await page.waitFor(`!document.querySelector('[role="dialog"][aria-labelledby="share-title"]')`, { timeout: 5_000, label: "share sheet closed after picking workspace" })
    await page.waitFor(`document.querySelectorAll(".tray li").length === 5`, { timeout: 10_000, label: "all 5 files in composer tray" })

    // Wait for all 5 uploads to finish without error
    await page.waitFor(`(() => {
      const lis = [...document.querySelectorAll(".tray li")];
      if (lis.length !== 5) return false;
      return lis.every(li => !li.hasAttribute("data-wrong") && !(li.textContent || "").includes("Uploading"));
    })()`, { timeout: 15_000, label: "all 5 uploads finished in tray" })

    const trayInfo = await page.eval<{ names: string[]; imgs: number; draft: string }>(`(() => ({
      names: [...document.querySelectorAll(".tray li b")].map(b => b.textContent || ""),
      imgs: document.querySelectorAll(".tray li img").length,
      draft: document.querySelector(".say textarea")?.value || "",
    }))()`)
    bcheck(trayInfo.names.length === 5 && trayInfo.names.includes("file.pdf") && trayInfo.names.includes("brief.docx"), `Tray missing uploaded files: ${JSON.stringify(trayInfo.names)}`)
    bcheck(trayInfo.imgs === 0, `Tray must not draw <img> for SVG or HTML-as-photo.png, got ${trayInfo.imgs}`)
    bcheck(trayInfo.draft.includes("Check all five shared files") && trayInfo.draft.includes("https://example.com/spec"), `Draft text missing in composer: ${trayInfo.draft}`)

    // Send the message and verify it arrives with all 5 files
    await page.eval(`document.querySelector(".say .send").click()`)
    await page.waitFor(`document.querySelectorAll(".tray li").length === 0`, { timeout: 10_000, label: "composer tray cleared after send" })
    await page.waitFor(`(document.body.innerText || "").includes("Check all five shared files")`, { timeout: 10_000, label: "sent message visible in chat" })

    // Verify in server SQLite store that the message arrived with all 5 media files
    const db = new Database(join(server.home, "ichor.db"), { readonly: true })
    try {
      const msgRows = db.query("SELECT json FROM docs WHERE kind = 'message'").all() as { json: string }[]
      const mediaRows = db.query("SELECT json FROM docs WHERE kind = 'media'").all() as { json: string }[]
      const msgs = msgRows.map(r => JSON.parse(r.json) as { text?: string; media?: string[] })
      const medias = mediaRows.map(r => JSON.parse(r.json) as { id: string; name: string; kind?: string })
      const sent = msgs.find(m => m.text?.includes("Check all five shared files"))
      bcheck(!!sent && (sent.media?.length ?? 0) === 5, `Sent message must arrive with 5 media IDs on server, got: ${JSON.stringify(sent)}`)
      const sentNames = (sent.media ?? []).map(id => medias.find(m => m.id === id)?.name)
      for (const expectedName of ["brief.docx", "bundle.zip", "file.pdf", "diagram.svg", "photo.png"]) {
        bcheck(sentNames.includes(expectedName), `Persisted message media missing ${expectedName}, got: ${JSON.stringify(sentNames)}`)
      }
    } finally {
      db.close()
    }

    const xssAfterSend = await page.eval<unknown>(`window.__shareXss || document.documentElement.dataset.xss`)
    bcheck(!xssAfterSend, `Script executed after sending: ${String(xssAfterSend)}`)
  }

  // 2e. Real nameless PNG stays named picture.png and DOES show a thumbnail preview
  {
    await postShareAndLand(page, {
      files: [{ name: "", type: "image/png", b64: pngB64 }],
    })
    await waitForShareSheet(page, "real PNG share sheet")
    const picInfo = await page.eval<{ name: string; meta: string; imgSrc: string }>(`(() => {
      const li = document.querySelector(".gt-share-file");
      return {
        name: li?.querySelector(".gt-share-name")?.getAttribute("title") || "",
        meta: li?.querySelector(".gt-share-meta")?.textContent || "",
        imgSrc: li?.querySelector("img.gt-share-thumb")?.getAttribute("src") || "",
      };
    })()`)
    bcheck(picInfo.name === "picture.png", `Nameless real PNG should stay picture.png, got "${picInfo.name}"`)
    bcheck(picInfo.meta.includes("Picture"), `Real PNG should show Picture kind, got "${picInfo.meta}"`)
    bcheck(picInfo.imgSrc.startsWith("blob:"), `Real PNG must render a blob: thumbnail preview, got "${picInfo.imgSrc}"`)
    await dismissShareSheet(page)
  }

  // 2f. Long filename (200 chars) keeps ending visible and causes no horizontal overflow at 360px
  {
    const longName = `${"quarterly-report-".repeat(11)}final.docx`
    await page.setViewport({ width: 360, height: 740, scale: 2, mobile: true, touch: true })
    await postShareAndLand(page, {
      files: [{ name: longName, type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", b64: docxB64 }],
    })
    await waitForShareSheet(page, "long filename share sheet")
    const longCheck = await page.eval<{ tail: string; overflow: boolean }>(`(() => {
      const dlg = document.querySelector('[role="dialog"][aria-labelledby="share-title"]');
      const tail = dlg?.querySelector(".filename-tail")?.textContent || "";
      return {
        tail,
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1 || dlg.scrollWidth > dlg.clientWidth + 1,
      };
    })()`)
    bcheck(longCheck.tail.endsWith(".docx"), `Middle-truncated filename must keep .docx visible, got tail="${longCheck.tail}"`)
    bcheck(!longCheck.overflow, "200-char filename must not cause horizontal overflow at 360px")
    await dismissShareSheet(page)
  }

  // 2g. 11 files + 1 over 50 MB: text & 10 files kept, 11th and >50 MB named with reasons
  {
    const eleven = Array.from({ length: 11 }, (_, i) => ({
      name: `note-${String(i + 1).padStart(2, "0")}.txt`,
      type: "text/plain",
      text: `Note ${i + 1}`,
    }))
    await postShareAndLand(page, {
      text: "Keep this text with limits",
      url: "https://example.com/keep",
      files: [
        ...eleven,
        { name: "huge.bin", type: "application/octet-stream", fillBytes: 50 * 1024 * 1024 + 1024 },
      ],
    })
    await waitForShareSheet(page, "11 files + >50 MB share sheet")
    const lim = await page.eval<{ kept: number; skip: string; text: string }>(`(() => {
      const dlg = document.querySelector('[role="dialog"][aria-labelledby="share-title"]');
      return {
        kept: dlg.querySelectorAll(".gt-share-file").length,
        skip: dlg.querySelector(".gt-share-skip")?.textContent || "",
        text: dlg.querySelector(".gt-share-text")?.textContent || "",
      };
    })()`)
    bcheck(lim.kept === 10, `Expected 10 kept files, got ${lim.kept}`)
    bcheck(lim.text.includes("Keep this text with limits") && lim.text.includes("https://example.com/keep"), "Text and link must not be lost when files exceed limits")
    bcheck(lim.skip.includes("note-11.txt") && lim.skip.includes("10-file"), `11th file must be named with 10-file reason, got: ${lim.skip}`)
    bcheck(lim.skip.includes("huge.bin") && lim.skip.includes("50 MB"), `>50 MB file must be named with 50 MB reason, got: ${lim.skip}`)
    await dismissShareSheet(page)
  }

  // 2h. Store that throws (full store failure, partial file failure, and broken form)
  {
    // Full failure: caches.open throws QuotaExceededError inside the real SW
    await evalInServiceWorker(page, server.url, `(() => {
      self.__origCachesOpen = self.caches.open.bind(self.caches);
      self.caches.open = async () => { throw new DOMException("Quota exceeded", "QuotaExceededError"); };
    })()`)
    try {
      const dest = await postShareAndLand(page, {
        text: "Will fail to store",
        files: [{ name: "brief.docx", type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", b64: docxB64 }],
      })
      bcheck(dest.includes("share_err=full"), `Full store failure should redirect with share_err=full, got ${dest}`)
      await waitForShareSheet(page, "store-error share sheet")
      const errState = await page.eval<{ search: string; err: string; rows: number }>(`(() => {
        const dlg = document.querySelector('[role="dialog"][aria-labelledby="share-title"]');
        return {
          search: location.search,
          err: dlg?.querySelector(".gt-share-err")?.textContent || "",
          rows: dlg?.querySelectorAll(".gt-share-row").length ?? -1,
        };
      })()`)
      bcheck(errState.search === "", `URL mark share_err must be removed afterwards, got location.search="${errState.search}"`)
      bcheck(errState.err.includes("attach it with the clip instead"), `Store failure must show plain sentence with clip hint, got "${errState.err}"`)
      bcheck(errState.rows === 0, "Empty failed share should not offer workspace picker")
      await dismissShareSheet(page)
    } finally {
      await evalInServiceWorker(page, server.url, `(() => {
        if (self.__origCachesOpen) { self.caches.open = self.__origCachesOpen; delete self.__origCachesOpen; }
      })()`)
    }

    // Partial failure: Cache.prototype.put throws QuotaExceededError only for /__share/file/1
    await evalInServiceWorker(page, server.url, `(() => {
      self.__origCachePut = Cache.prototype.put;
      Cache.prototype.put = function(req, res) {
        if (String(req).includes("/__share/file/1")) {
          return Promise.reject(new DOMException("Quota exceeded", "QuotaExceededError"));
        }
        return self.__origCachePut.call(this, req, res);
      };
    })()`)
    try {
      await postShareAndLand(page, {
        text: "Keep this note",
        url: "https://example.com/kept",
        files: [
          { name: "small.txt", type: "text/plain", text: "fits fine" },
          { name: "did-not-fit.zip", type: "application/zip", b64: zipB64 },
        ],
      })
      await waitForShareSheet(page, "partial store failure share sheet")
      const partial = await page.eval<{ text: string; kept: string[]; skip: string; err: string }>(`(() => {
        const dlg = document.querySelector('[role="dialog"][aria-labelledby="share-title"]');
        return {
          text: dlg?.querySelector(".gt-share-text")?.textContent || "",
          kept: [...dlg.querySelectorAll(".gt-share-name")].map(el => el.getAttribute("title") || ""),
          skip: dlg?.querySelector(".gt-share-skip")?.textContent || "",
          err: dlg?.querySelector(".gt-share-err")?.textContent || "",
        };
      })()`)
      bcheck(partial.text.includes("Keep this note") && partial.text.includes("https://example.com/kept"), "Text and link must survive partial storage failure")
      bcheck(partial.kept.length === 1 && partial.kept[0] === "small.txt", `File that fit must be kept, got ${JSON.stringify(partial.kept)}`)
      bcheck(partial.skip.includes("did-not-fit.zip") && /storage|room|kept/i.test(partial.skip), `File that failed to store must be named with reason, got: ${partial.skip}`)
      bcheck(partial.err.includes("attach it with the clip instead"), `Partial store failure must show clip hint, got: ${partial.err}`)
      await dismissShareSheet(page)
    } finally {
      await evalInServiceWorker(page, server.url, `(() => {
        if (self.__origCachePut) { Cache.prototype.put = self.__origCachePut; delete self.__origCachePut; }
      })()`)
    }

    // Broken form: invalid multipart/form-data body
    {
      const dest = await postShareAndLand(page, {
        rawBody: { contentType: "multipart/form-data; boundary=broken-boundary", body: "not valid multipart" },
      })
      bcheck(dest.includes("share_err=form"), `Broken form should redirect with share_err=form, got ${dest}`)
      await waitForShareSheet(page, "broken-form share sheet")
      const formErr = await page.eval<{ search: string; err: string }>(`(() => ({
        search: location.search,
        err: document.querySelector(".gt-share-err")?.textContent || "",
      }))()`)
      bcheck(formErr.search === "", `Broken form URL mark must be stripped, got "${formErr.search}"`)
      bcheck(formErr.err.includes("attach it with the clip instead"), `Broken form must show clip hint, got "${formErr.err}"`)
      await dismissShareSheet(page)
    }
  }

  console.log(`All ${unitChecks} unit checks and ${browserChecks} browser checks passed in Chromium.`)
  console.log(`Screenshots: ${shotDark}, ${shotLight}`)
} finally {
  await page?.close()
  await server.close()
}
