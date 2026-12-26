/** Scenery is registered to the painting, below all city controls. One sprite holds
 * two cloud banks from the eastern marsh, the cathedral's windows and a lantern. */
import { memo, useSyncExternalStore } from "react"
import { prefs, subscribePrefs } from "../effects/prefs.ts"

// Trace the painted roads from the gates. Activity changes the number of lights,
// never the positions of the cities. Keep the busiest world to four paths.
const roads = [
  "M794 442 Q854 484 876 427 T899 377 Q912 355 891 340 Q871 328 874 306 Q873 287 821 273 Q786 254 789 236 Q760 211 780 198 L748 181",
  "M543 440 L497 466 C466 466 482 442 458 435 S452 392 418 382 Q401 373 428 354 C482 327 422 301 518 276 Q574 255 596 236 L636 223",
  "M660 525 C687 524 710 501 741 503 Q790 505 813 482 Q855 445 882 481 Q892 488 888 507 T928 533 Q949 533 959 547 L991 555",
  "M518 276 C490 265 514 241 461 242 Q440 242 453 220 Q459 213 457 200 Q454 190 473 180 L517 168 L565 144 Q590 134 594 117 L613 116",
]

const percent = (px: number) => px / 1344 * 100 + "%"
const pose = (x: number, y: number, width: number) => ({ left: percent(x), top: y / 756 * 100 + "%", width: percent(width) })

export const Weather = memo(function Weather({ running, width }: { running: number; width: number }) {
  const { strength } = useSyncExternalStore(subscribePrefs, prefs, prefs)
  return <div className="atlas-weather" aria-hidden="true" data-strength={strength} style={{ width }}>
    <div className="atlas-spire" style={pose(614, 208, 128)} />
    <div className="atlas-flare" style={pose(648, 190, 64)} />
    <div className="atlas-mist" style={pose(835, 124, 272)} />
    <div className="atlas-mist atlas-mist-low" style={pose(868, 381, 348)} />
    <div className="atlas-mist atlas-mist-west" style={pose(290, 206, 250)} />
    <div className="atlas-mist atlas-mist-valley" style={pose(468, 552, 278)} />
    {running > 0 && <svg viewBox="0 0 1344 756" width="100%" height="100%" aria-hidden="true">
      {roads.slice(0, running).map((path, i) =>
        <g key={path} className="atlas-courier" style={{ offsetPath: `path("${path}")`, animationDelay: `-${[3, 7, 4, 2][i]}s` }}>
          <svg x="-21" y="-21" width="42" height="42" viewBox="128 128 128 128" overflow="hidden">
            <image width="256" height="256" href="/weather-v1.webp" />
          </svg>
        </g>)}
    </svg>}
  </div>
})
