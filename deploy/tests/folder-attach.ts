/**
 * End-to-end real-browser test for attaching whole folders on desktop (src/web/attach-folder.tsx).
 *
 * - Without `ICHOR_PAGE=1`, prints plainly that the page part was not run and exits 0.
 * - With `ICHOR_PAGE=1`, starts real Ichor (`src/main.ts`) via `startIchor()` with throwaway data
 *   and drives headless Chromium:
 *   1. Desktop 1440px has the `Attach a folder` button (>=44px, accessible name, `<input webkitdirectory>`).
 *   2. Dropping a real nested folder together with a loose file via CDP `Input.dispatchDragEvent` delivers
 *      the loose file and one `<folder>.zip`; downloading the zip back from the server yields every nested
 *      path and exact byte content (verified with CRC-32).
 *   3. Choosing a real folder with the `Attach a folder` button zips and delivers every nested path and content.
 *   4. Holding zip creation deterministically (patched `File.prototype.arrayBuffer` gate, never fixed waits):
 *      - Packing chip shows plain status ("Making zip…") and allows removal; removing cancels and sends nothing.
 *      - Clicking Send during zip creation waits, then sends the message with the zip exactly once.
 *      - Switching to another workspace while zipping places the finished zip into the original workspace's box.
 *      - Captures 1440px dark & light screenshots (`ICHOR_SHOTS=1`) with one folder being made and one ready.
 *   5. Empty folder, >50 MB folder (sparse file, zero content reads), >2,000-file folder, and unreadable file
 *      each show their plain sentence; several notes stack without hiding each other or the text being written.
 *   6. Ten attached files plus a folder (dropped and picked) keep 10 and state what was left out.
 *   7. At 1440px (dark and light), nothing scrolls the page sideways.
 *   8. With touch at 360px and 390px, the `Attach a folder` button and `webkitdirectory` input are absent.
 */
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { findChromium, launchPage, startIchor, type IchorServer, type Page } from "../page-kit.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

if (process.env.ICHOR_PAGE !== "1") {
  console.log("Page checks in deploy/tests/folder-attach.ts were not run (set ICHOR_PAGE=1 to run browser checks). 0 checks ran.")
  process.exit(0)
}

function locateChromium(): string | undefined {
  const fromKit = findChromium()
  if (fromKit) return fromKit
  if (existsSync("/nix/store")) {
    try {
      const dirs = readdirSync("/nix/store")
        .filter(d => d.includes("-chromium-"))
        .sort()
      for (let i = dirs.length - 1; i >= 0; i--) {
        const bin = join("/nix/store", dirs[i]!, "bin", "chromium")
        if (existsSync(bin)) return bin
      }
    } catch {}
  }
  return undefined
}

const chromeBin = locateChromium()
if (!chromeBin) {
  console.error("Cannot run deploy/tests/folder-attach.ts: no Chromium browser was found (checked ICHOR_CHROME, Playwright, and /nix/store).")
  process.exit(1)
}

const shotsDir = process.env.ICHOR_SHOTS
  ? (process.env.ICHOR_SHOTS === "1" ? join(homedir(), "ichor", "shots") : resolve(process.env.ICHOR_SHOTS))
  : undefined
if (shotsDir) mkdirSync(shotsDir, { recursive: true })

const dec = new TextDecoder("utf-8", { fatal: true })

type ZipEntry = { name: string; bytes: Uint8Array; crc: number }

/** Reads a stored ZIP (method 0) returned by the server and verifies every entry's CRC-32. */
function readStoredZip(raw: Uint8Array): Map<string, Uint8Array> {
  const v = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  let eocd = -1
  for (let i = raw.byteLength - 22; i >= Math.max(0, raw.byteLength - 65557); i--) {
    if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break }
  }
  need(eocd >= 0, "Server zip missing EOCD signature.")
  const total = v.getUint16(eocd + 10, true)
  const cdSize = v.getUint32(eocd + 12, true)
  const cdOffset = v.getUint32(eocd + 16, true)
  need(cdOffset + cdSize <= eocd, "Server zip central directory out of bounds.")

  const out = new Map<string, Uint8Array>()
  let pos = cdOffset
  for (let i = 0; i < total; i++) {
    need(v.getUint32(pos, true) === 0x02014b50, `Bad CD header at ${pos}`)
    const method = v.getUint16(pos + 10, true)
    const crc = v.getUint32(pos + 16, true)
    const compSize = v.getUint32(pos + 20, true)
    const uncompSize = v.getUint32(pos + 24, true)
    const nameLen = v.getUint16(pos + 28, true)
    const extraLen = v.getUint16(pos + 30, true)
    const commentLen = v.getUint16(pos + 32, true)
    const localOff = v.getUint32(pos + 42, true)
    const name = dec.decode(raw.subarray(pos + 46, pos + 46 + nameLen))
    pos += 46 + nameLen + extraLen + commentLen

    need(method === 0 && compSize === uncompSize, `Unexpected zip compression on ${name}`)
    need(v.getUint32(localOff, true) === 0x04034b50, `Bad local header for ${name}`)
    const lNameLen = v.getUint16(localOff + 26, true)
    const lExtraLen = v.getUint16(localOff + 28, true)
    const dataStart = localOff + 30 + lNameLen + lExtraLen
    const bytes = raw.slice(dataStart, dataStart + uncompSize)
    const actualCrc = (Bun.hash.crc32(bytes) >>> 0)
    need(actualCrc === crc, `CRC mismatch for ${name}`)
    out.set(name, bytes)
  }
  return out
}

const tmpRoot = mkdtempSync(join(tmpdir(), "ichor-folder-attach-"))

// 1. Real nested folder + loose file for CDP drag-drop
const dropFolder = join(tmpRoot, "release-kit")
mkdirSync(join(dropFolder, "docs", "deep"), { recursive: true })
const dropFiles = {
  "readme.txt": "RELEASE-KIT-ROOT-ALPHA",
  "docs/plan.md": "# Plan\nRELEASE-KIT-DOCS-BETA\n",
  "docs/deep/config.json": JSON.stringify({ code: "RELEASE-KIT-DEEP-GAMMA", n: 42 }),
}
writeFileSync(join(dropFolder, "readme.txt"), dropFiles["readme.txt"])
writeFileSync(join(dropFolder, "docs", "plan.md"), dropFiles["docs/plan.md"])
writeFileSync(join(dropFolder, "docs", "deep", "config.json"), dropFiles["docs/deep/config.json"])
const dropBin = new Uint8Array([0, 1, 2, 127, 128, 254, 255])
writeFileSync(join(dropFolder, "docs", "deep", "raw.bin"), dropBin)

const looseFile = join(tmpRoot, "cover-note.txt")
writeFileSync(looseFile, "LOOSE-COVER-NOTE-99")

// 2. Real nested folder for `Attach a folder` button (`webkitdirectory`)
const pickFolder = join(tmpRoot, "design-assets")
mkdirSync(join(pickFolder, "icons", "v2"), { recursive: true })
writeFileSync(join(pickFolder, "index.txt"), "PICKED-ROOT-101")
writeFileSync(join(pickFolder, "icons", "v2", "badge.txt"), "PICKED-NESTED-202")

// 3. Real folder for gated Send / Cancel / Workspace-switch checks
const slowFolder = join(tmpRoot, "slow-pack")
mkdirSync(join(slowFolder, "sub"), { recursive: true })
writeFileSync(join(slowFolder, "sub", "item.txt"), "SLOW-PACK-CONTENT-303")

// 4. Empty folder
const emptyFolder = join(tmpRoot, "empty-box")
mkdirSync(emptyFolder, { recursive: true })

// 5. Over-50-MB folder (sparse file -> instant on disk, 0 bytes read by folder.ts)
const bigFolder = join(tmpRoot, "huge-pack")
mkdirSync(bigFolder, { recursive: true })
const bigFile = join(bigFolder, "giant.bin")
writeFileSync(bigFile, "")
truncateSync(bigFile, 51 * 1024 * 1024)

// 6. Over-2,000-files folder (2,001 tiny files -> rejected by count before reading any file)
const manyFolder = join(tmpRoot, "too-many")
mkdirSync(manyFolder, { recursive: true })
for (let i = 0; i < 2001; i++) {
  writeFileSync(join(manyFolder, `f${i}.txt`), "x")
}

// 7. Folder with one readable + one file whose read we fail deterministically
const unreadableFolder = join(tmpRoot, "mixed-read")
mkdirSync(unreadableFolder, { recursive: true })
writeFileSync(join(unreadableFolder, "keep.txt"), "READABLE-SIBLING-404")
writeFileSync(join(unreadableFolder, "locked.txt"), "WILL-FAIL-READ")

// 8. Ten loose files + extra folder for 10-file limit check
const tenFiles: string[] = []
for (let i = 1; i <= 10; i++) {
  const p = join(tmpRoot, `slot-${String(i).padStart(2, "0")}.txt`)
  writeFileSync(p, `slot file ${i}\n`)
  tenFiles.push(p)
}
const extraFolder = join(tmpRoot, "eleventh-dir")
mkdirSync(extraFolder, { recursive: true })
writeFileSync(join(extraFolder, "extra.txt"), "left out")

let checks = 0
const check = (ok: unknown, what: string) => { need(ok, what); checks++ }

async function dispatchDrop(p: Page, paths: string[]) {
  const dragData = { items: [], files: paths.map(x => resolve(x)), dragOperationsMask: 1 }
  await p.cdp("Input.dispatchDragEvent", { type: "dragEnter", x: 500, y: 400, data: dragData })
  await p.cdp("Input.dispatchDragEvent", { type: "dragOver", x: 500, y: 400, data: dragData })
  await p.cdp("Input.dispatchDragEvent", { type: "drop", x: 500, y: 400, data: dragData })
}

async function installZipGate(p: Page) {
  await p.eval(`(() => {
    if (window.__zipGateInstalled) return;
    window.__zipGateInstalled = true;
    const orig = Blob.prototype.arrayBuffer;
    window.__zipGate = null;
    window.__zipHit = 0;
    window.__failReadName = '';
    window.__holdZip = () => {
      let release;
      const promise = new Promise(r => { release = r; });
      window.__zipGate = { promise, release };
      window.__zipHit = 0;
    };
    window.__releaseZip = () => {
      const g = window.__zipGate;
      window.__zipGate = null;
      g?.release?.();
    };
    File.prototype.arrayBuffer = function() {
      if (window.__failReadName && this.name === window.__failReadName) {
        return Promise.reject(new DOMException('Permission denied', 'NotReadableError'));
      }
      if (window.__zipGate) {
        window.__zipHit++;
        return window.__zipGate.promise.then(() => orig.call(this));
      }
      return orig.call(this);
    };
  })()`)
}

async function setTextarea(p: Page, value: string) {
  await p.eval(`(() => {
    const ta = document.querySelector('.say textarea');
    if (!ta) throw new Error('Composer textarea not found');
    ta.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, ${JSON.stringify(value)});
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
  await p.waitFor(`document.querySelector('.say textarea')?.value === ${JSON.stringify(value)}`, { timeout: 4_000, label: "textarea updated" })
}

async function fetchMediaBytes(p: Page, mediaId: string): Promise<{ bytes: Uint8Array; nosniff: boolean; attachment: boolean }> {
  const res = await p.eval<{ b64: string; nosniff: boolean; attachment: boolean; status: number }>(`(async () => {
    const r = await fetch('/media/' + encodeURIComponent(${JSON.stringify(mediaId)}));
    const buf = new Uint8Array(await r.arrayBuffer());
    let bin = '';
    for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
    return {
      status: r.status,
      b64: btoa(bin),
      nosniff: (r.headers.get('x-content-type-options') || '').toLowerCase() === 'nosniff',
      attachment: (r.headers.get('content-disposition') || '').toLowerCase().includes('attachment'),
    };
  })()`)
  need(res.status === 200, `GET /media/${mediaId} returned ${res.status}`)
  return { bytes: new Uint8Array(Buffer.from(res.b64, "base64")), nosniff: res.nosniff, attachment: res.attachment }
}

async function switchTheme(p: Page, theme: "dark" | "light") {
  await p.setTheme(theme)
  await p.waitFor(`matchMedia('(prefers-color-scheme: ${theme})').matches`, { timeout: 4_000, label: `theme ${theme}` })
}

const now = Date.now()
let ichor: IchorServer | undefined
let page: Page | undefined
let phonePage: Page | undefined
const tStart = Date.now()

try {
  ichor = await startIchor({
    env: { ICHOR_OWNER: "owner@example.com" },
    docs: [
      {
        kind: "project",
        id: "p1",
        doc: {
          id: "p1",
          name: "Forge",
          url: "https://example.invalid/forge.git",
          branch: "main",
          rule: "any",
          servers: [],
          push: "alone",
          models: { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" },
        },
      },
      {
        kind: "project",
        id: "p2",
        doc: {
          id: "p2",
          name: "Citadel",
          url: "https://example.invalid/citadel.git",
          branch: "main",
          rule: "any",
          servers: [],
          push: "alone",
          models: { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" },
        },
      },
    ],
  })

  const queryMessages = (projectId: string) => {
    const db = new Database(join(ichor!.home, "ichor.db"), { readonly: true })
    try {
      const rows = db.query("SELECT json FROM docs WHERE kind = 'message'").all() as { json: string }[]
      return rows
        .map(r => JSON.parse(r.json) as { id: string; project?: string; text?: string; media?: string[] })
        .filter(m => m.project === projectId)
    } finally {
      db.close()
    }
  }

  const queryMediaById = (id: string) => {
    const db = new Database(join(ichor!.home, "ichor.db"), { readonly: true })
    try {
      const row = db.query("SELECT json FROM docs WHERE kind = 'media' AND id = ?").get(id) as { json: string } | null
      return row ? JSON.parse(row.json) as { id: string; name: string; type: string; size: number; kind?: string } : undefined
    } finally {
      db.close()
    }
  }

  try {
    page = await launchPage({ chromeBin, viewport: { width: 1440, height: 900, scale: 1, mobile: false, touch: false }, theme: "dark" })
  } catch (err) {
    console.error(`Cannot run deploy/tests/folder-attach.ts: Chromium failed to start (${err instanceof Error ? err.message : String(err)}).`)
    process.exit(1)
  }

  await ichor.signIn(page, "w/p1/chat")
  await page.waitFor(`!!document.querySelector('.say textarea') && !!document.querySelector('.say button[aria-label="Attach a folder"]')`, {
    timeout: 12_000,
    label: "desktop composer with Attach a folder button",
  })
  await installZipGate(page)

  // ---------------------------------------------------------------------------
  // 1. Desktop button presence, size (>=44px), accessible name, webkitdirectory input
  // ---------------------------------------------------------------------------
  const btnInfo = await page.eval<{
    exists: boolean
    w: number
    h: number
    label: string
    hasWebkitDir: boolean
    webkitDirProp: boolean
  }>(`(() => {
    const btn = document.querySelector('.say button[aria-label="Attach a folder"]');
    const inp = document.querySelector('.say input[type="file"][webkitdirectory]');
    const r = btn?.getBoundingClientRect();
    return {
      exists: !!btn && !!inp,
      w: r ? r.width : 0,
      h: r ? r.height : 0,
      label: btn?.getAttribute('aria-label') || '',
      hasWebkitDir: !!inp && inp.hasAttribute('webkitdirectory'),
      webkitDirProp: !!inp && !!inp.webkitdirectory,
    };
  })()`)
  check(btnInfo.exists && btnInfo.hasWebkitDir && btnInfo.webkitDirProp, `Desktop Attach a folder button/input missing: ${JSON.stringify(btnInfo)}`)
  check(btnInfo.w >= 43.5 && btnInfo.h >= 43.5, `Attach a folder button smaller than 44px: ${JSON.stringify(btnInfo)}`)
  check(btnInfo.label === "Attach a folder", `Unexpected accessible name: ${btnInfo.label}`)

  // ---------------------------------------------------------------------------
  // 2. Drop real nested folder + loose file via CDP -> send -> verify server zip & loose file
  // ---------------------------------------------------------------------------
  await dispatchDrop(page, [dropFolder, looseFile])
  await page.waitFor(`document.querySelectorAll('.tray li.chip[data-state="ready"]').length === 2`, {
    timeout: 12_000,
    label: "dropped folder zip and loose file uploaded",
  })
  const dropChips = await page.eval<Array<{ name: string; kind: string; id: string }>>(`
    [...document.querySelectorAll('.tray li.chip')].map(li => ({
      name: li.querySelector('b')?.textContent || '',
      kind: li.querySelector('.chip-kind')?.textContent?.trim() || '',
      id: li.getAttribute('data-media-id') || '',
    }))
  `)
  const zipChip = dropChips.find(c => c.name === "release-kit.zip")
  const looseChip = dropChips.find(c => c.name === "cover-note.txt")
  check(!!zipChip && zipChip.kind === "Zip" && !!zipChip.id, `Expected release-kit.zip chip, got ${JSON.stringify(dropChips)}`)
  check(!!looseChip && looseChip.kind === "Text" && !!looseChip.id, `Expected cover-note.txt chip, got ${JSON.stringify(dropChips)}`)

  await setTextarea(page, "Dropped folder and loose file")
  await page.eval(`document.querySelector('.say .send').click()`)
  await page.waitFor(
    `document.querySelectorAll('.tray li').length === 0 && (document.querySelector('.gchat-stream')?.textContent || '').includes('Dropped folder and loose file')`,
    { timeout: 10_000, label: "dropped folder message arrived in chat" },
  )

  const dropMsg = queryMessages("p1").find(m => m.text === "Dropped folder and loose file")
  check(!!dropMsg && (dropMsg.media?.length ?? 0) === 2, `Expected message with 2 attachments, got ${JSON.stringify(dropMsg)}`)
  const dropMediaDocs = (dropMsg!.media ?? []).map(id => queryMediaById(id)).filter((x): x is NonNullable<typeof x> => !!x)
  const serverZipDoc = dropMediaDocs.find(m => m.name === "release-kit.zip")
  const serverLooseDoc = dropMediaDocs.find(m => m.name === "cover-note.txt")
  check(!!serverZipDoc && !!serverLooseDoc, `Server media docs missing zip or loose file: ${JSON.stringify(dropMediaDocs)}`)

  // Download zip back from server and check every nested path & byte content + security headers
  const gotZip = await fetchMediaBytes(page, serverZipDoc!.id)
  check(gotZip.nosniff && gotZip.attachment, `Server zip download missing nosniff/attachment headers: ${JSON.stringify({ nosniff: gotZip.nosniff, attachment: gotZip.attachment })}`)
  const entries = readStoredZip(gotZip.bytes)
  check(entries.size === 4, `Expected 4 entries in server release-kit.zip, got ${entries.size}: ${[...entries.keys()].join(", ")}`)
  for (const [rel, expectedText] of Object.entries(dropFiles)) {
    const raw = entries.get(rel)
    check(!!raw && dec.decode(raw) === expectedText, `Server zip entry ${rel} content mismatch`)
  }
  const gotBin = entries.get("docs/deep/raw.bin")
  check(!!gotBin && gotBin.length === dropBin.length && gotBin.every((b, i) => b === dropBin[i]), "Server zip binary entry docs/deep/raw.bin mismatch")

  // Download loose file back from server and check content
  const gotLoose = await fetchMediaBytes(page, serverLooseDoc!.id)
  check(dec.decode(gotLoose.bytes) === "LOOSE-COVER-NOTE-99", "Server loose file content mismatch")

  // ---------------------------------------------------------------------------
  // 3. Choose a folder with the `Attach a folder` button -> send -> verify server zip
  // ---------------------------------------------------------------------------
  await page.chooseFiles('.say input[type="file"][webkitdirectory]', [pickFolder])
  await page.waitFor(`document.querySelectorAll('.tray li.chip[data-state="ready"]').length === 1`, {
    timeout: 12_000,
    label: "picked folder zip ready",
  })
  const pickedChipName = await page.eval<string>(`document.querySelector('.tray li.chip b')?.textContent || ''`)
  check(pickedChipName === "design-assets.zip", `Expected design-assets.zip from button pick, got ${pickedChipName}`)

  await setTextarea(page, "Picked folder via button")
  await page.eval(`document.querySelector('.say .send').click()`)
  await page.waitFor(
    `document.querySelectorAll('.tray li').length === 0 && (document.querySelector('.gchat-stream')?.textContent || '').includes('Picked folder via button')`,
    { timeout: 10_000, label: "picked folder message arrived" },
  )
  const pickMsg = queryMessages("p1").find(m => m.text === "Picked folder via button")
  check(!!pickMsg && pickMsg.media?.length === 1, `Expected picked message with 1 zip, got ${JSON.stringify(pickMsg)}`)
  const pickedZipBytes = (await fetchMediaBytes(page, pickMsg!.media![0]!)).bytes
  const pickedEntries = readStoredZip(pickedZipBytes)
  check(
    pickedEntries.size === 2
    && dec.decode(pickedEntries.get("index.txt")!) === "PICKED-ROOT-101"
    && dec.decode(pickedEntries.get("icons/v2/badge.txt")!) === "PICKED-NESTED-202",
    `Picked server zip entries mismatch: ${[...pickedEntries.keys()].join(", ")}`,
  )

  // ---------------------------------------------------------------------------
  // 4. Screenshots at 1440px (dark & light) with one ready folder zip + one folder being made
  //    AND 1440px layout / no sideways scroll check
  // ---------------------------------------------------------------------------
  await dispatchDrop(page, [dropFolder])
  await page.waitFor(`document.querySelectorAll('.tray li.chip[data-state="ready"]').length === 1`, {
    timeout: 10_000,
    label: "ready zip for screenshot",
  })

  await page.eval(`window.__holdZip()`)
  await dispatchDrop(page, [pickFolder])
  await page.waitFor(
    `window.__zipHit > 0 && document.querySelectorAll('.tray li.chip[data-state="packing"]').length === 1`,
    { timeout: 10_000, label: "packing chip held deterministically" },
  )
  const packingInfo = await page.eval<{ text: string; bar: boolean; removeH: number }>(`(() => {
    const li = document.querySelector('.tray li.chip[data-state="packing"]');
    const r = li?.querySelector('.chip-remove')?.getBoundingClientRect();
    return {
      text: li?.textContent || '',
      bar: !!li?.querySelector('.chip-bar[data-indeterminate="true"]'),
      removeH: r ? r.height : 0,
    };
  })()`)
  check(packingInfo.text.includes("design-assets") && packingInfo.text.includes("Making zip") && packingInfo.bar, `Packing chip text/bar wrong: ${JSON.stringify(packingInfo)}`)
  check(packingInfo.removeH >= 43.5, `Packing chip remove button under 44px: ${packingInfo.removeH}`)

  for (const theme of ["dark", "light"] as const) {
    await switchTheme(page, theme)
    const overflow = await page.eval<boolean>(`document.documentElement.scrollWidth > window.innerWidth + 1`)
    check(!overflow, `1440px ${theme}: page scrolled sideways`)
    if (shotsDir) {
      await page.shot(join(shotsDir, `folder-attach-1440-${theme}.png`))
    }
  }
  await switchTheme(page, "dark")

  // Remove the packing chip while held, release gate, and verify the zip is discarded (only ready release-kit.zip remains)
  await page.eval(`document.querySelector('.tray li.chip[data-state="packing"] .chip-remove').click()`)
  await page.waitFor(`document.querySelectorAll('.tray li.chip[data-state="packing"]').length === 0`, { timeout: 4_000, label: "packing chip removed" })
  await page.eval(`window.__releaseZip()`)
  // Also clear the ready release-kit.zip chip
  await page.eval(`document.querySelector('.tray li.chip .chip-remove')?.click()`)
  await page.waitFor(`document.querySelectorAll('.tray li.chip').length === 0`, { timeout: 4_000, label: "tray cleared" })

  // ---------------------------------------------------------------------------
  // 5. Removing a packing chip after clicking Send sends NOTHING
  // ---------------------------------------------------------------------------
  const msgsBeforeCancel = queryMessages("p1").length
  await page.eval(`window.__holdZip()`)
  await dispatchDrop(page, [slowFolder])
  await page.waitFor(
    `window.__zipHit > 0 && document.querySelectorAll('.tray li.chip[data-state="packing"]').length === 1`,
    { timeout: 10_000, label: "slow-pack held for cancel test" },
  )
  await page.eval(`document.querySelector('.say .send').click()`)
  await page.waitFor(`(document.querySelector('.say .note')?.textContent || '').includes('Sends when the files are through.')`, {
    timeout: 4_000,
    label: "queued send status shown while packing",
  })
  // Remove chip while zipping + queued -> release gate -> nothing is uploaded or sent
  await page.eval(`document.querySelector('.tray li.chip[data-state="packing"] .chip-remove').click()`)
  await page.waitFor(`document.querySelectorAll('.tray li.chip').length === 0`, { timeout: 4_000, label: "cancelled packing chip gone" })
  await page.eval(`window.__releaseZip()`)
  // Wait a few animation frames so any stray microtask/promise completion settles
  await page.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`)
  const afterCancelNote = await page.eval<string>(`document.querySelector('.say .note')?.textContent || ''`)
  check(!afterCancelNote.includes("Sends when the files are through."), `Queued notice stuck after removing chip: ${afterCancelNote}`)
  check(await page.eval<number>(`document.querySelectorAll('.tray li.chip').length`) === 0, "Cancelled folder chip reappeared after release")
  check(queryMessages("p1").length === msgsBeforeCancel, "Cancelled folder still sent a message")

  // ---------------------------------------------------------------------------
  // 6. Send during the making of the zip waits and then sends ONCE
  // ---------------------------------------------------------------------------
  const msgsBeforeWaitSend = queryMessages("p1").length
  await page.eval(`window.__holdZip()`)
  await dispatchDrop(page, [slowFolder])
  await page.waitFor(
    `window.__zipHit > 0 && document.querySelectorAll('.tray li.chip[data-state="packing"]').length === 1`,
    { timeout: 10_000, label: "slow-pack held for Send-waits test" },
  )
  await setTextarea(page, "Wait for zip then send once")
  // Click Send twice while packing to make sure it still sends only once
  await page.eval(`document.querySelector('.say .send').click(); document.querySelector('.say .send').click();`)
  await page.waitFor(`(document.querySelector('.say .note')?.textContent || '').includes('Sends when the files are through.')`, {
    timeout: 4_000,
    label: "Send queued while zip is being made",
  })
  check(queryMessages("p1").length === msgsBeforeWaitSend, "Message sent prematurely before zip finished")

  await page.eval(`window.__releaseZip()`)
  await page.waitFor(
    `document.querySelectorAll('.tray li').length === 0 && (document.querySelector('.gchat-stream')?.textContent || '').includes('Wait for zip then send once')`,
    { timeout: 12_000, label: "queued message sent after zip finished" },
  )
  const sentWaitMsgs = queryMessages("p1").filter(m => m.text === "Wait for zip then send once")
  check(sentWaitMsgs.length === 1 && sentWaitMsgs[0]!.media?.length === 1, `Expected message sent once with 1 zip, got ${JSON.stringify(sentWaitMsgs)}`)
  const waitedEntries = readStoredZip((await fetchMediaBytes(page, sentWaitMsgs[0]!.media![0]!)).bytes)
  check(dec.decode(waitedEntries.get("sub/item.txt")!) === "SLOW-PACK-CONTENT-303", "Waited zip content mismatch")

  // ---------------------------------------------------------------------------
  // 7. Switching to another workspace while zipping puts the zip into the original workspace's box
  // ---------------------------------------------------------------------------
  await page.eval(`window.__holdZip()`)
  await dispatchDrop(page, [slowFolder])
  await page.waitFor(
    `window.__zipHit > 0 && document.querySelectorAll('.tray li.chip[data-state="packing"]').length === 1`,
    { timeout: 10_000, label: "slow-pack held before workspace switch" },
  )
  await page.goto(`${ichor.url}/#w/p2/chat`)
  await page.waitFor(`location.pathname === '/citadel/chat' && document.querySelectorAll('.tray li.chip').length === 0`, {
    timeout: 8_000,
    label: "switched to p2 with empty tray",
  })
  await page.eval(`window.__releaseZip()`)
  await page.waitFor(`(localStorage.getItem('files p1') || '').includes('slow-pack.zip')`, {
    timeout: 12_000,
    label: "zip finished and saved into p1 box while viewing p2",
  })
  check(await page.eval<number>(`document.querySelectorAll('.tray li.chip').length`) === 0, "p2 tray should remain empty when p1 zip finishes")
  await page.goto(`${ichor.url}/#w/p1/chat`)
  await page.waitFor(
    `location.pathname === '/forge/chat' && [...document.querySelectorAll('.tray li.chip[data-state="ready"] b')].some(b => b.textContent === 'slow-pack.zip')`,
    { timeout: 8_000, label: "slow-pack.zip visible in p1 box upon return" },
  )
  check(true, "Switching workspaces kept the zip in the box where it was dropped")
  await page.eval(`for (const btn of [...document.querySelectorAll('.tray .chip-remove')]) btn.click()`)
  await page.waitFor(`document.querySelectorAll('.tray li.chip').length === 0`, { timeout: 4_000, label: "p1 tray cleared" })

  // ---------------------------------------------------------------------------
  // 8. Empty, >50 MB, >2,000 files, and unreadable-file notes stack without hiding each other or typed text
  // ---------------------------------------------------------------------------
  await setTextarea(page, "Keep my typed draft visible")
  await dispatchDrop(page, [emptyFolder])
  await page.waitFor(`(document.querySelector('.say .note')?.textContent || '').includes('empty-box')`, {
    timeout: 8_000,
    label: "empty folder note shown",
  })

  await dispatchDrop(page, [bigFolder])
  await page.waitFor(`(document.querySelector('.say .note')?.textContent || '').includes('huge-pack')`, {
    timeout: 8_000,
    label: ">50 MB folder note shown",
  })

  await dispatchDrop(page, [manyFolder])
  await page.waitFor(`(document.querySelector('.say .note')?.textContent || '').includes('too-many')`, {
    timeout: 10_000,
    label: ">2000 files folder note shown",
  })

  await page.eval(`window.__failReadName = 'locked.txt'`)
  await dispatchDrop(page, [unreadableFolder])
  await page.waitFor(`(document.querySelector('.say .note')?.textContent || '').includes('locked.txt')`, {
    timeout: 8_000,
    label: "unreadable file note shown",
  })
  await page.eval(`window.__failReadName = ''`)

  const noteCheck = await page.eval<{
    lines: string[]
    taValue: string
    taVisible: boolean
    noOverlap: boolean
    overflow: boolean
  }>(`(() => {
    const lines = [...document.querySelectorAll('.say .note .note-line')].map(el => el.textContent || '');
    const ta = document.querySelector('.say textarea');
    const taR = ta.getBoundingClientRect();
    const noteR = document.querySelector('.say .note').getBoundingClientRect();
    return {
      lines,
      taValue: ta.value,
      taVisible: taR.height >= 40 && taR.top >= 0 && taR.bottom <= window.innerHeight + 2,
      noOverlap: noteR.top >= taR.bottom - 1,
      overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    };
  })()`)
  const allNotes = noteCheck.lines.join("\n")
  check(noteCheck.lines.length >= 4, `Expected >=4 distinct stacked note lines, got ${JSON.stringify(noteCheck.lines)}`)
  check(allNotes.includes("empty-box") && /empty/i.test(allNotes), `Missing empty folder note: ${allNotes}`)
  check(allNotes.includes("huge-pack") && allNotes.includes("50 MB"), `Missing >50 MB folder note: ${allNotes}`)
  check(allNotes.includes("too-many") && allNotes.includes("2,001") && allNotes.includes("2,000"), `Missing >2,000 files note: ${allNotes}`)
  check(allNotes.includes("locked.txt"), `Missing unreadable file note: ${allNotes}`)
  check(noteCheck.taValue === "Keep my typed draft visible" && noteCheck.taVisible && noteCheck.noOverlap, `Notes hid or overlapped typed text: ${JSON.stringify(noteCheck)}`)
  check(!noteCheck.overflow, "Page scrolled sideways with stacked notes")

  // Readable sibling from mixed-read still zipped and uploaded; remove it before the 10-file check
  await page.waitFor(`document.querySelectorAll('.tray li.chip[data-state="ready"]').length === 1`, { timeout: 8_000, label: "mixed-read.zip uploaded" })
  await page.eval(`for (const btn of [...document.querySelectorAll('.tray .chip-remove')]) btn.click()`)
  await page.waitFor(`document.querySelectorAll('.tray li.chip').length === 0`, { timeout: 4_000, label: "tray cleared for 10-file check" })

  // ---------------------------------------------------------------------------
  // 9. Ten files and a folder say what was left out (both drop and button pick)
  // ---------------------------------------------------------------------------
  await page.chooseFiles('.say input[type="file"]', tenFiles)
  await page.waitFor(`document.querySelectorAll('.tray li.chip[data-state="ready"]').length === 10`, {
    timeout: 15_000,
    label: "10 loose files ready",
  })

  await dispatchDrop(page, [extraFolder])
  await page.waitFor(`(document.querySelector('.say .note')?.textContent || '').includes('eleventh-dir')`, {
    timeout: 6_000,
    label: "left-out folder sentence shown after drop",
  })
  const tenNoteDrop = await page.eval<string>(`document.querySelector('.say .note')?.textContent || ''`)
  check(tenNoteDrop.includes("10 files") && tenNoteDrop.includes("eleventh-dir") && tenNoteDrop.includes("left out"), `Left-out drop note unclear: ${tenNoteDrop}`)
  check(await page.eval<number>(`document.querySelectorAll('.tray li.chip').length`) === 10, "Tray exceeded 10 files after dropping 11th folder")

  await page.chooseFiles('.say input[type="file"][webkitdirectory]', [pickFolder])
  await page.waitFor(`(document.querySelector('.say .note')?.textContent || '').includes('design-assets')`, {
    timeout: 6_000,
    label: "left-out folder sentence shown after button pick",
  })
  check(await page.eval<number>(`document.querySelectorAll('.tray li.chip').length`) === 10, "Tray exceeded 10 files after picking 11th folder")

  // ---------------------------------------------------------------------------
  // 10. Touch phone viewports at 360px and 390px: `Attach a folder` button is absent and takes no room
  // ---------------------------------------------------------------------------
  phonePage = await launchPage({ chromeBin, viewport: { width: 390, height: 844, scale: 2, mobile: true, touch: true }, theme: "dark" })
  await ichor.signIn(phonePage, "w/p1/chat")
  await phonePage.waitFor(`!!document.querySelector('.say textarea') && !!document.querySelector('.say button[aria-label="Attach files"]')`, {
    timeout: 12_000,
    label: "phone composer mounted at 390px",
  })

  for (const vp of [
    { name: "390px", width: 390, height: 844, scale: 2, mobile: true, touch: true },
    { name: "360px", width: 360, height: 800, scale: 2, mobile: true, touch: true },
  ]) {
    await phonePage.setViewport(vp)
    await phonePage.waitFor(`window.innerWidth === ${vp.width}`, { timeout: 4_000, label: `phone viewport ${vp.name}` })
    for (const theme of ["dark", "light"] as const) {
      await switchTheme(phonePage, theme)
      const ph = await phonePage.eval<{ folderBtns: number; folderInputs: number; overflow: boolean }>(`(() => ({
        folderBtns: document.querySelectorAll('.say button[aria-label="Attach a folder"]').length,
        folderInputs: document.querySelectorAll('.say input[webkitdirectory]').length,
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      }))()`)
      check(ph.folderBtns === 0 && ph.folderInputs === 0, `${vp.name} ${theme}: Attach a folder button/input must not exist on touch phone: ${JSON.stringify(ph)}`)
      check(!ph.overflow, `${vp.name} ${theme}: phone page scrolled sideways`)
    }
  }

  // Also verify live switch from desktop to 390px touch removes the button dynamically
  await page.setViewport({ width: 390, height: 844, scale: 2, mobile: true, touch: true })
  await page.waitFor(`document.querySelectorAll('.say button[aria-label="Attach a folder"]').length === 0`, {
    timeout: 4_000,
    label: "Attach a folder button removed when switching to touch viewport",
  })
  check(true, "Attach a folder button disappeared live on switch to 390px touch")

  const secs = ((Date.now() - tStart) / 1000).toFixed(1)
  console.log(`All ${checks} browser checks in deploy/tests/folder-attach.ts passed in ${secs}s.`)
} finally {
  await phonePage?.close()
  await page?.close()
  await ichor?.close()
  rmSync(tmpRoot, { recursive: true, force: true })
}
