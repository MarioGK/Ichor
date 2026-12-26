import { join } from "node:path"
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
    // /open redirects. Install its session before navigating to the final document.
    const login = await fetch(url, { redirect: "manual" })
    const cookie = login.headers.getSetCookie().find(c => c.startsWith("ichor="))
    if (!cookie) throw new Error(`WebKit sign-in failed (HTTP ${login.status})`)
    const { origin } = new URL(url)
    await page.setCookie("ichor", cookie.slice("ichor=".length).split(";")[0]!, origin)
    await page.navigate(`${origin}/#w/proj-atlas/chat`)
    await page.waitFor('document.querySelector(".say .voice-btn")', "voice composer")
    const now = Date.now()
    const take: StoredTake = {
      id: "recover-webkit", person: "owner", field: "proj-atlas", target: { project: "proj-atlas" },
      since: now, updated: now, seconds: 4, finished: true, whole: false, rawSamples: 64000, mediaCount: 0,
      pieces: [{ n: 0, startSample: 0, endSample: 64000, overlapped: false, text: "Recover my recording", done: true }],
    }
    // Use the recorder's own schema and writes even if its React effect has
    // not run yet. Memory-only success cannot prove recovery across reload.
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, "../src/web/voice/keep.ts")],
      target: "browser", format: "cjs",
    })
    if (!built.success || !built.outputs[0]) throw new Error(`Cannot bundle voice storage: ${built.logs.join("\n")}`)
    const storage = await built.outputs[0].text()
    await page.eval(`(() => {
      const module = { exports: {} };
      ((module, exports) => {
        ${storage}
      })(module, module.exports);
      const { appendPcm, saveTake } = module.exports;
      const take = ${JSON.stringify(take)};
      window.saveStage = "writing PCM";
      (async () => {
        const pcm = Int16Array.from({length: take.rawSamples}, (_, i) => 5000 * Math.sin(i * 0.07));
        if (!await appendPcm(take.id, 0, pcm)) throw new Error("PCM was only saved in memory");
        window.saveStage = "writing metadata";
        if (!await saveTake(take)) throw new Error("Take was only saved in memory");
        window.savedTake = true;
      })().catch(e => { window.saveError = String(e); });
    })()`)
    try {
      await page.waitFor("window.savedTake || window.saveError", "saved recording")
    } catch (e) {
      const stage = await page.eval("window.saveStage || 'page changed'")
      throw new Error(`${e} (${stage}): ${(await page.takeErrors()).join(", ")}`)
    }
    const error = await page.eval<string | undefined>("window.saveError")
    if (error) throw new Error(`WebKit could not save recording: ${error}`)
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
