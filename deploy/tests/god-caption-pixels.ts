import assert from "node:assert/strict"
import { captionCrop, captionInk, captionTextFits, captureCaptionPixels, sameCaption } from "./_god-caption-pixels.ts"
import { lostCaptionInk } from "./god-caption-posts.ts"
import type { PageHandle } from "../phone.ts"

const viewport = { x: 7, y: 11, w: 100, h: 80, innerWidth: 100, innerHeight: 80,
  visibleHeight: 60, dpr: 1, zoom: 1 }
const portrait = { x: 12, y: 15, w: 46, h: 46 }
const line = { x: 12, y: 71, w: 72, h: 2 }
const frame = { id: "one", mode: "card", portrait, line }
const sample = { viewport, frame, sameNode: true, exiting: false }
assert(sameCaption(sample, sample))
assert(!sameCaption(sample, { ...sample, sameNode: false }))
assert(!sameCaption(sample, { ...sample, frame: { ...frame, id: "two" } }))
assert(!sameCaption(sample, { ...sample, frame: { ...frame, portrait: { ...portrait, y: 20 } } }))
assert(!sameCaption(sample, { ...sample, viewport: { ...viewport, y: 0 } }))

// Draw at known device coordinates, independently of the CSS crop calculation.
for (const scale of [1, 1.5, 2]) {
  const width = 100 * scale, height = 80 * scale
  const rgba = new Uint8ClampedArray(width * height * 4)
  function scan(box: typeof line) {
    const c = captionCrop(box, viewport, width, height)
    assert(!c.clipped, "crop leaves captured viewport")
    const data = new Uint8ClampedArray(c.w * c.h * 4)
    for (let row = 0; row < c.h; row++) {
      const i = ((c.y + row) * width + c.x) * 4
      data.set(rgba.subarray(i, i + c.w * 4), row * c.w * 4)
    }
    return captionInk(data)
  }
  function checkPortrait() {
    const p = scan(portrait)
    assert(p.colors >= 4 && p.range > 55 && p.bright >= 15 && p.chroma > 100, "blank portrait")
  }
  function checkLine(box = line) {
    const l = scan(box)
    assert(l.bright > l.pixels * .35, "countdown ink missing")
  }
  assert.throws(checkPortrait, /blank portrait/)
  assert.throws(checkLine, /countdown ink missing/)
  for (let y = 10 * scale; y < 30 * scale; y++) {
    for (let x = 10 * scale; x < 30 * scale; x++) {
      rgba.set([200, (x % 4) * 50, 0, 255], (y * width + x) * 4)
    }
  }
  for (let y = 60 * scale; y < 62 * scale; y++) {
    for (let x = Math.round(5 * scale); x < Math.round(77 * scale); x++) {
      rgba.set([0, 240, 160, 255], (y * width + x) * 4)
    }
  }
  checkPortrait()
  checkLine()
  assert.equal(scan(line).bright, 72 * scale * 2 * scale)
  assert.throws(() => checkLine({ ...line, y: 73 }), /countdown ink missing/)
  assert.throws(() => checkLine({ ...line, x: 6 }), /crop leaves/)
}

// Exercise the exact observer expression with leading outside the clip and
// ink inside it, then cut real glyphs on each axis at a parent boundary.
const fits = new Function("window", "document", "visualViewport", "getComputedStyle", "el",
  "return (" + captionTextFits + ")(el)")
const metrics = { width: 30, fontBoundingBoxAscent: 9, fontBoundingBoxDescent: 9,
  actualBoundingBoxAscent: 5, actualBoundingBoxDescent: 5, actualBoundingBoxLeft: 0, actualBoundingBoxRight: 30 }
const documentStub = {
  createRange: () => ({ selectNodeContents() {}, getBoundingClientRect: () =>
    ({ left: 10, right: 40, width: 30, top: 6, bottom: 24 }) }),
  createElement: () => ({ getContext: () => ({ measureText: () => metrics }) }),
}
const parent = { clientLeft: 0, clientTop: 0, clientWidth: 30, clientHeight: 10,
  getBoundingClientRect: () => ({ left: 10, top: 10 }) }
const label = { innerText: "#42", parentElement: parent, scrollHeight: 18, clientHeight: 10 }
const readable = () => fits({}, documentStub, { offsetLeft: 0, offsetTop: 0, width: 100, height: 80 },
  (el: unknown) => el === parent ? { overflowX: "hidden", overflowY: "hidden" } :
    { overflowX: "visible", overflowY: "visible" }, label)
assert(readable())
// The same ink with the em centre two pixels below the Range centre.
Object.assign(metrics, { fontBoundingBoxAscent: 11, fontBoundingBoxDescent: 7,
  actualBoundingBoxAscent: 7, actualBoundingBoxDescent: 3 })
assert(readable())
// Move just the ink across the top clip.
metrics.actualBoundingBoxAscent = 9
assert(!readable())
metrics.actualBoundingBoxAscent = 7
parent.clientHeight = 7
assert(!readable())
parent.clientHeight = 10
parent.clientWidth = 25
assert(!readable())

// A repaint inside the clip can change antialiasing. A stroke revealed
// across any clip edge, even by a single channel level, must still fail.
const crop = { x: 10, y: 20, w: 8, h: 6 }
const clip = { left: 10, top: 20, right: 18, bottom: 26 }
const raster = new Array<number>((crop.w+4)*(crop.h+4)*4).fill(20)
const channel = (x: number, y: number) => ((y-18)*12 + x-8)*4
raster[channel(12,22)] = 170
const repaint = raster.slice()
repaint[channel(12,22)] = 171
assert.equal(lostCaptionInk(raster,repaint,crop,clip),0)
const missing = raster.slice()
missing[channel(12,22)] = 20
assert.equal(lostCaptionInk(missing,repaint,crop,clip),1)
for (const [x,y] of [[9,22],[18,22],[12,19],[12,26]] as const) {
  const revealed = repaint.slice()
  revealed[channel(x,y)] = 21
  assert.equal(lostCaptionInk(raster,revealed,crop,clip),1)
}
assert.equal(lostCaptionInk(raster,repaint,crop,{...clip,left:12.25}),1)

// A stable blank capture must reach the caller exactly once.
let captures = 0
const blank = { portrait: captionInk(new Uint8ClampedArray(64)), line: null }
const page = {
  engine: "webkit",
  picture: async () => { captures++; return Buffer.alloc(0) },
  eval: async (expr: string) => {
    assert.doesNotMatch(expr, /requestAnimationFrame/, "WebKit frame callbacks can be suspended")
    return expr === "window.pixelReport" ? blank : sample
  },
  waitFor: async (expr: string) => assert.equal(expr, "window.pixelReport"),
} as unknown as PageHandle
assert.deepEqual((await captureCaptionPixels(page, true)).report, blank)
assert.equal(captures, 1)

// A reaction can shift the whole notice while the CSS entrance is held.
let settled = false
captures = 0
const moving = {
  ...page,
  eval: async () => captures && !settled
    ? { ...sample, frame: { ...frame, portrait: { ...portrait, y: portrait.y + 1 } } } : sample,
  waitFor: async (expr: string) => {
    assert.match(expr, /data-reaction/)
    settled = true
  },
} as unknown as PageHandle
await captureCaptionPixels(moving, false)
assert.equal(captures, 2)
assert.ok(settled)
console.log("Caption mapping, two-pixel ink, clipped glyphs, stale frames and blank controls passed")
