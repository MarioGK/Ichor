import type { PageHandle } from "../phone"

// Range includes leading and font descent even for a line of digits. Measure
// the ink around the em centre, then intersect with real overflow clips.
export const captionTextFits = String.raw`(el => {
  const text = el.innerText.trim()
  if (!text) return false
  const range = document.createRange()
  range.selectNodeContents(el)
  const r = range.getBoundingClientRect()
  const style = getComputedStyle(el)
  const ctx = window.captionMetrics ??= document.createElement('canvas').getContext('2d')
  ctx.font = [style.fontStyle,style.fontWeight,style.fontSize,style.fontFamily].join(' ')
  ctx.textBaseline = 'middle'
  const m = ctx.measureText(text)
  const scale = el.offsetHeight ? el.getBoundingClientRect().height / el.offsetHeight : 1
  const top = (r.top+r.bottom)/2 - m.actualBoundingBoxAscent*scale
  const bottom = (r.top+r.bottom)/2 + m.actualBoundingBoxDescent*scale
  const left = r.left - m.actualBoundingBoxLeft*scale
  const right = r.right + (m.actualBoundingBoxRight-m.width)*scale
  const v = visualViewport
  if (!(r.width > 0 && bottom > top && left >= v.offsetLeft-1 && right <= v.offsetLeft+v.width+1 &&
      top >= v.offsetTop-1 && bottom <= v.offsetTop+v.height+1)) return false
  for (let p=el; p; p=p.parentElement) {
    const s = getComputedStyle(p)
    if (s.overflowX === 'visible' && s.overflowY === 'visible') continue
    const b = p.getBoundingClientRect()
    const sx = p.offsetWidth ? b.width/p.offsetWidth : 1
    const sy = p.offsetHeight ? b.height/p.offsetHeight : 1
    const x = b.left + p.clientLeft*sx, y = b.top + p.clientTop*sy
    if (s.overflowX !== 'visible' && (left < x-1 || right > x+p.clientWidth*sx+1)) return false
    if (s.overflowY !== 'visible' && (top < y-1 || bottom > y+p.clientHeight*sy+1)) return false
  }
  return true
})`

type Box = { x: number; y: number; w: number; h: number }
type Viewport = Box & { innerWidth: number; innerHeight: number; dpr: number; zoom: number; visibleHeight: number }
type Sample = { frame: any; viewport: Viewport; sameNode: boolean; exiting: boolean }

// Shared verbatim with the synthetic raster contract. Never search nearby
// pixels for a better match, particularly for the two CSS pixel countdown.
export function captionCrop(box: Box, viewport: Box, width: number, height: number) {
  const sx = width / viewport.w, sy = height / viewport.h
  const x = Math.round((box.x - viewport.x) * sx), y = Math.round((box.y - viewport.y) * sy)
  const right = Math.round((box.x + box.w - viewport.x) * sx)
  const bottom = Math.round((box.y + box.h - viewport.y) * sy)
  const clipped = box.x < viewport.x || box.y < viewport.y || box.x + box.w > viewport.x + viewport.w ||
    box.y + box.h > viewport.y + viewport.h || right <= x || bottom <= y
  return { x, y, w: right - x, h: bottom - y, clipped }
}

export function captionInk(data: Uint8ClampedArray) {
  let bright = 0, low = 255, high = 0, chroma = 0
  const colors = new Set<number>()
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i]!, g = data[i+1]!, b = data[i+2]!, v = Math.max(r,g,b)
    colors.add((r >> 4)*256 + (g >> 4)*16 + (b >> 4))
    if (v > 115) bright++
    if (v - Math.min(r,g,b) > 36) chroma++
    low = Math.min(low,v)
    high = Math.max(high,v)
  }
  return { pixels: data.length / 4, bright, chroma, range: high - low, colors: colors.size }
}

function sample(before: boolean) {
  return `(() => {
    const node = document.querySelector('[data-god-caption]')
    const v = visualViewport
    // setFakeVisualViewport shadows height for keyboard layout only. Both
    // screenshot APIs still capture the native viewport from its own origin.
    const height = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(v),'height')?.get?.call(v) ?? v.height
    if (${before}) window.captionCaptureNode = node
    return {frame:window.sample(),sameNode:window.captionCaptureNode === node,
      exiting:!!node?.hasAttribute('data-exiting'),
      viewport:{x:v.offsetLeft,y:v.offsetTop,w:v.width,h:height,visibleHeight:v.height,innerWidth,innerHeight,
        dpr:devicePixelRatio,zoom:v.scale}}
  })()`
}

export function sameCaption(a: Sample, b: Sample) {
  const f = a.frame, g = b.frame
  if (!b.sameNode || a.exiting !== b.exiting || JSON.stringify(a.viewport) !== JSON.stringify(b.viewport)) return false
  for (const key of ["id","moment","mode","words","count","painted","compact","crowded","phase"]) {
    if (f[key] !== g[key]) return false
  }
  for (const key of ["r","portrait","line","close","toggle","headline","title","number"]) {
    const p = f[key]?.rect ?? f[key], q = g[key]?.rect ?? g[key]
    if (!p || !q) {
      if (!!p !== !!q) return false
      continue
    }
    for (const dim of ["x","y","w","h"]) {
      // Its left edge stays fixed. Only the live deadline can shorten it.
      if (key === "line" && dim === "w" && q.w <= p.w && q.w > 0) continue
      if (Math.abs(p[dim] - q[dim]) > .5) return false
    }
  }
  return true
}

async function decode(page: PageHandle, png: Buffer, { frame: f, viewport }: Sample) {
  const boxes = { portrait:f.portrait ?? null, line:f.line ?? null, headline:f.headline?.rect ?? null, title:f.title?.rect ?? null,
    card:f.r, edge:f.r && {...f.r,w:4}, close:f.close }
  // WebKit Runtime.evaluate does not await promises. Decode the captured
  // image at native resolution on a detached canvas and poll for completion.
  await page.eval(`(() => {
    window.pixelReport = null
    const img = new Image()
    img.onload = () => {
      const canvas = document.createElement('canvas')
      const width = canvas.width = img.naturalWidth, height = canvas.height = img.naturalHeight
      const ctx = canvas.getContext('2d')
      ctx.drawImage(img,0,0)
      const viewport = ${JSON.stringify(viewport)}
      const report = {width:Math.round(viewport.w),height:Math.round(viewport.h),viewport,
        image:{width,height,scaleX:width/viewport.w,scaleY:height/viewport.h},crops:{}}
      for (const [name,box] of Object.entries(${JSON.stringify(boxes)})) {
        const crop = box && (${captionCrop.toString()})(box,viewport,width,height)
        report.crops[name] = {css:box,image:crop}
        report[name] = !crop || crop.clipped ? null :
          (${captionInk.toString()})(ctx.getImageData(crop.x,crop.y,crop.w,crop.h).data)
      }
      window.pixelReport = report
    }
    img.onerror = () => window.pixelReport = {error:'Invalid caption PNG'}
    img.src = 'data:image/png;base64,${png.toString("base64")}'
  })()`)
  await page.waitFor("window.pixelReport", "decoded caption screenshot", 4000)
  const report = await page.eval("window.pixelReport")
  if (report.error) throw new Error(report.error)
  return report
}

export async function captureCaptionPixels(page: PageHandle, analyze: boolean):
    Promise<{ png: Buffer; frame: any; report: any }> {
  const picture = page.picture ?? page.screenshot
  if (!picture) throw new Error("Missing caption screenshot API")
  let mismatch = ""
  for (let attempt = 1; attempt <= 3; attempt++) {
    await page.eval(`(() => {
      window.captionPainted = false
      requestAnimationFrame(() => requestAnimationFrame(() => { window.captionPainted = true }))
    })()`)
    await page.waitFor("window.captionPainted", "caption paint", 2500)
    const before = await page.eval<Sample>(sample(true))
    const png = await picture()
    const after = await page.eval<Sample>(sample(false))
    if (!sameCaption(before, after)) {
      mismatch = JSON.stringify({before,after})
      continue
    }
    // Never resample based on ink. Even a completely blank crop is evidence.
    const report = analyze ? await decode(page, png, before) : undefined
    return { png, frame: before.frame, report }
  }
  throw new Error("Caption changed during screenshot: " + mismatch)
}
