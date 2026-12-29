import { createRoot } from "react-dom/client"
import { SigilFrameView } from "../../src/web/game/kit/sigil-frame.tsx"

export { loadAllBeings, loadBeingPack, beingSvg } from "../../src/web/game/sigil/being.ts"

/** Validate the underlying pixels as well as the SVG viewport. A 16px mask
 * stretched over a 128px viewBox would pass a markup-only assertion. */
export async function checkNativeFace(svg: string) {
  const data = new DOMParser().parseFromString(svg, "image/svg+xml").querySelector("image")?.getAttribute("href")
  if (!data?.startsWith("data:image/png;base64,")) throw Error("Expected a self-contained portrait")
  const face = new Image()
  face.src = data
  await face.decode()
  if (face.naturalWidth !== 128 || face.naturalHeight !== 128) throw Error("Wrong native portrait size")
  const canvas = document.createElement("canvas")
  canvas.width = canvas.height = 128
  const ctx = canvas.getContext("2d")!
  ctx.drawImage(face, 0, 0)
  const pixels = ctx.getImageData(0, 0, 128, 128).data
  const colors = new Set(new Uint32Array(pixels.buffer))
  if (!colors.has(0) || colors.size < 10) throw Error("Blank or flattened portrait")
  // Compare the decoded pixels, independent of metadata and PNG compression.
  return canvas.toDataURL()
}

/** Exercise the internal task discriminator and the public Angel frame together.
 * A task may carry its Leader's ID and level, neither belongs on the Angel. */
export async function checkRoleFrames() {
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const states = ["waiting", "fighting", "beaten"] as const
  try {
    root.render(<>
      {states.map(state => <div key={state}>
        <SigilFrameView kind="angel" judgeState={state} size={36} />
        <SigilFrameView kind="judge" judgeState={state} size={36} sigil={1} level={10} />
      </div>)}
      <section>
        <SigilFrameView kind="leader" being="Ichor" active />
        <SigilFrameView kind="ichor" being="Ichor" active />
      </section>
    </>)
    for (let i = 0; i < 120 && host.querySelectorAll(":scope > div img").length < 6; i++) await new Promise(requestAnimationFrame)
    if (host.querySelectorAll(":scope > div img").length !== 6) throw Error("Angel frames did not load")
    const [chat, work] = host.querySelectorAll<HTMLImageElement>("section img")
    if (!chat || chat.src !== work?.src) throw Error("Ichor changed identity in the work list")
    const angels = new Set<string>()
    for (const row of host.querySelectorAll(":scope > div")) {
      const [angel, task] = row.querySelectorAll("img")
      if (angel!.src !== task!.src || row.querySelector(".gk-sigil-lv")) throw Error("An Angel task is wearing a Leader's portrait or level")
      await task!.decode()
      await checkNativeFace(decodeURIComponent(task!.src.slice(task!.src.indexOf(",") + 1)))
      angels.add(angel!.src)
    }
    return angels.size
  } finally {
    root.unmount()
    host.remove()
  }
}
