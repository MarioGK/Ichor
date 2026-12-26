/** Cloud banks and flickering lights below the interactive terrain. */
import { memo, useSyncExternalStore } from "react"
import { prefs, subscribePrefs } from "../effects/prefs.ts"

const percent = (px: number) => px / 1344 * 100 + "%"
const pose = (x: number, y: number, width: number) => ({ left: percent(x), top: y / 756 * 100 + "%", width: percent(width) })

export const Weather = memo(function Weather({ width, offset, height }: { width: number; offset: number; height: number }) {
  const { strength } = useSyncExternalStore(subscribePrefs, prefs, prefs)
  return <div className="atlas-weather" aria-hidden="true" data-strength={strength} style={{ width, left: -offset }}>
    <div style={{ position: "absolute", left: offset, right: offset, height }}>
      <div className="atlas-spire" style={pose(614, 208, 128)} />
      <div className="atlas-flare" style={pose(648, 190, 64)} />
      <div className="atlas-mist" style={pose(835, 124, 272)} />
      <div className="atlas-mist atlas-mist-low" style={pose(868, 381, 348)} />
      <div className="atlas-mist atlas-mist-west" style={pose(290, 206, 250)} />
      <div className="atlas-mist atlas-mist-valley" style={pose(468, 552, 278)} />
    </div>
  </div>
})
