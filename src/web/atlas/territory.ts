import { CONTROLS_H, type WorldLayout } from "./cities.ts"
import { realmScale } from "./growth.ts"

/** Keep the working cities legible at the original scale. New land extends
 * east, west and south of them, with the same skyline at every level. */
export function territory(layout: WorldLayout, delivered: number) {
  const scale = realmScale(delivered)
  const homeland = { width: layout.width, height: layout.height + CONTROLS_H }
  const offset = Math.ceil(homeland.width * (scale - 1) / 2)
  const width = homeland.width + 2 * offset
  const height = Math.ceil(homeland.height * scale)
  return { width, height, offset, homeland }
}
