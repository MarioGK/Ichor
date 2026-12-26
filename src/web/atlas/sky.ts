/** Canvas and settlement placement share the same horizon, including the strip below the map. */
export const HORIZON = .235
export const SUN_RADIUS = .36
export const SUN_HEIGHT = .7

/** Allow towers to rise above the trees on either side, keeping the solar disc clear. */
export function skyline(width: number, height: number) {
  const horizon = height * HORIZON
  const radius = Math.ceil(horizon * SUN_RADIUS) + 8
  return {
    ground: Math.ceil(horizon) + 6,
    sun: { x: width / 2 - radius, y: 0, w: radius * 2, h: Math.ceil(horizon * SUN_HEIGHT) + radius },
  }
}
