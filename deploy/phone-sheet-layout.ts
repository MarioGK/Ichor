import type { PageHandle } from "./phone.ts"

type Bounds = {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
  overflowX: number
  overflowY: number
  visible: boolean
}

export type SheetLayout = {
  width: number
  height: number
  visualWidth: number
  visualHeight: number
  scale: number
  pixelRatio: number
  document: Bounds
  header: Bounds
  grid: Bounds
  tiles: {
    figure: Bounds
    caption: Bounds
    text: string
    fontSize: number
    image: Bounds
    naturalWidth: number
    naturalHeight: number
  }[]
}

// Read the final layout in the same tab and at the same scale as Page.captureScreenshot.
export async function measureSheet(page: PageHandle): Promise<SheetLayout> {
  return page.eval<SheetLayout>(`(async () => {
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
    const bounds = el => ({
      ...el.getBoundingClientRect().toJSON(),
      overflowX: el.scrollWidth - el.clientWidth,
      overflowY: el.scrollHeight - el.clientHeight,
      visible: el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
    })
    return {
      width: innerWidth, height: innerHeight,
      visualWidth: visualViewport.width, visualHeight: visualViewport.height,
      scale: visualViewport.scale, pixelRatio: devicePixelRatio,
      document: bounds(document.documentElement),
      header: bounds(document.querySelector("h1")),
      grid: bounds(document.querySelector(".grid")),
      tiles: Array.from(document.querySelectorAll("figure"), figure => {
        const caption = figure.querySelector("figcaption")
        const image = figure.querySelector("img")
        return {
          figure: bounds(figure), caption: bounds(caption), text: caption.innerText,
          fontSize: parseFloat(getComputedStyle(caption).fontSize),
          image: bounds(image), naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight,
        }
      }),
    }
  })()`)
}
