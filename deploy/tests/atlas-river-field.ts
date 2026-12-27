import assert from "node:assert/strict"
import { realmScale } from "../../src/web/atlas/growth.ts"

const field = "../../src/web/atlas/river-field.ts"
assert.ok(await Bun.file(new URL(field, import.meta.url)).exists(), "Atlas crossings require shared river geometry")
const { riverField, riverShape, terrainSize } = await import(field) as typeof import("../../src/web/atlas/river-field.ts")

// Exercise the phone pixel minimum, height cap and desktop width cap.
// Expected backing sizes include rounding the homeland separately.
for (const [width, height, delivered, w, h, homeW, homeH] of [
  [360, 640, 0, 450, 800, 225, 400],
  [390, 844, 5, 398, 860, 189, 409],
  [1440, 900, 100, 1080, 675, 432, 270],
] as const) {
  const scale = realmScale(delivered)
  const offset = Math.ceil(width * (scale-1)/2)
  const land = { width: width + 2*offset, height: Math.ceil(height*scale), offset, homeland: { width, height } }
  const size = terrainSize(land.width, land.height, land.homeland)
  assert.deepEqual(size, { w, h, homeW, homeH })
  const center = (y: number) => w/2 + Math.sin((y-homeH*.42)/23)*homeW*.08 + Math.sin(y/14)*homeW*.045
  for (const sky of [true, false]) {
    const painted = riverShape(size, sky)
    const wet = riverField(land, sky)
    const sample = (x: number, y: number, expected: boolean) => {
      assert.equal(wet((x+.5)*land.width/w, (y+.5)*land.height/h), expected,
        `${width} sky=${sky} canvas pixel (${x}, ${y})`)
    }
    const ground = Math.round(homeH*.235)+7
    assert.equal(painted.base, sky ? ground : 0)
    sample(Math.round(center(0)), 0, !sky)
    sample(Math.round(center(ground-1)), ground-1, !sky)
    sample(Math.round(center(ground)), ground, true)
    const y = Math.round(homeH*.62), x = Math.round(center(y))
    const radius = Math.round(4+10*y/h+4*Math.sin(y/11))+2
    assert.deepEqual(painted.rows[y], { start: x-radius, length: 2*radius+1 })
    sample(x, y, true)
    sample(0, y, false)
    sample(x, h, false)
    for (const side of [-1, 1]) {
      sample(x+side*radius, y, true)
      sample(x+side*(radius+1), y, false)

      // Far enough along each valley to be clear of the main channel.
      const join = Math.round(homeH+(h-homeH)*(side < 0 ? .35 : .75))
      const i = Math.round(w*.32), col = Math.round(center(join)+side*i)
      const stream = join-i*.42+Math.sin(i/21)*12+Math.sin(i/6)*2
      const half = 4+Math.sin(i/12)*2
      const start = Math.round(stream-half), length = Math.round(2*half+1)
      assert.deepEqual(painted.branches[side < 0 ? 0 : 1]![col], { start, length })
      sample(col, Math.round(stream), true)
      sample(col, start-1, false)
      sample(col, start, true)
      sample(col, start+length-1, true)
      sample(col, start+length, false)
    }
    console.log(`Atlas river ${width}x${height} scale=${scale} sky=${sky} main banks and both tributaries agree`)
  }
}
