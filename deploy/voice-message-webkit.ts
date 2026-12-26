import { findWebKit, WebKitBrowser } from "./phone.ts"
import type { StoredTake } from "../src/web/voice/keep.ts"

/** Recover a finished, unuploaded take through the same IndexedDB path as a reloaded phone. */
export async function webKitRecovery(url: string): Promise<string> {
  const { bin, why } = findWebKit()
  if (!bin) return `Not run. ${why}`
  const browser = await WebKitBrowser.launch(bin)
  try {
    const page = await browser.newPage()
    await page.setViewport(360, 640, "dark")
    await page.navigate(url)
    await page.waitFor('location.hash.includes("proj-atlas") || document.querySelector(".say .voice-btn")', "signed in")
    await page.eval('location.hash = "w/proj-atlas/chat"')
    await page.waitFor('document.querySelector(".say .voice-btn")', "voice composer")
    const now = Date.now()
    const take: StoredTake = {
      id: "recover-webkit", person: "owner", field: "proj-atlas", target: { project: "proj-atlas" },
      since: now, updated: now, seconds: 4, finished: true, whole: false, rawSamples: 64000, mediaCount: 0,
      pieces: [{ n: 0, startSample: 0, endSample: 64000, overlapped: false, text: "Recover my recording", done: true }],
    }
    // The driver evaluates synchronously. Wait for the transaction to commit before reloading.
    await page.eval(`(() => {
      const req = indexedDB.open("ichor-voice");
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(["takes", "chunks"], "readwrite");
        const take = ${JSON.stringify(take)};
        tx.objectStore("takes").put(take);
        const pcm = Int16Array.from({length: take.rawSamples}, (_, i) => 5000 * Math.sin(i * 0.07));
        tx.objectStore("chunks").put({take: take.id, kind: "pcm", seq: 0, data: pcm.buffer});
        tx.oncomplete = () => { db.close(); window.savedTake = true; };
      };
    })()`)
    await page.waitFor("window.savedTake", "saved recording")
    await page.eval("location.reload()")
    await page.waitFor(`!window.savedTake && document.querySelectorAll('.tray .chip-sound[data-state="ready"]').length === 1 &&
      document.querySelector(".say textarea")?.value.toLowerCase().includes("recover my recording")`, "one restored upload and draft")
    for (const [width, selector] of [[360, ".tray .chip-sound"], [390, '[data-media-id="mv_sound_1"]']] as const) {
      await page.setViewport(width, 760, "dark")
      await page.eval(`(() => {
        const card = document.querySelector('${selector}');
        card.scrollIntoView({block:"center"});
        card.querySelector(".vm-speed").click();
        card.querySelector(".vm-play").click();
      })()`)
      await page.waitFor(`(() => {
        const a = document.querySelector('${selector} audio');
        return !a.paused && a.currentTime > 0.1 && a.playbackRate === ${width === 360 ? 1.5 : 2} &&
          document.documentElement.scrollWidth <= innerWidth + 1;
      })()`, `WebKit playback at ${width}px`, 10000)
    }
    await page.close()
    return "Recovered a seeded take after reload and played the preview and chat recording at 360 and 390 px."
  } finally {
    await browser.close()
  }
}
