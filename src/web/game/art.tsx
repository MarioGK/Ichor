import { useEffect, useMemo, useState, type CSSProperties } from "react"
import { beingSvg, getBeingSpec, loadBeings, type BeingState } from "./sigil/being.ts"

let questMod: typeof import("./sigil/quest.ts") | undefined
let questPending: Promise<typeof import("./sigil/quest.ts")> | undefined
const loadQuestMod = () => questPending ??= import("./sigil/quest.ts").then(m => (questMod = m), e => { questPending = undefined; throw e })

const urls = new Map<string, string>()

export function svgUrl(svg: string): string {
  const hit = urls.get(svg)
  if (hit) return hit
  if (urls.size > 512) urls.clear()
  const url = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
  urls.set(svg, url)
  return url
}

export function SvgArt({ svg, size, className, style }: { svg: string; size?: number; className?: string; style?: CSSProperties }) {
  return <img className={className} style={style} src={svgUrl(svg)} width={size} height={size} alt="" aria-hidden="true" draggable={false} />
}

export function useBeing(being: string | number | undefined): boolean {
  const [, again] = useState(0)
  const ready = being === undefined || !!getBeingSpec(being)
  useEffect(() => {
    if (ready || being === undefined) return
    let here = true
    loadBeings([being]).then(() => { if (here) again(n => n + 1) }, () => {})
    return () => { here = false }
  }, [being, ready])
  return ready
}

export function useSubject(subject: string | undefined): boolean {
  const [, again] = useState(0)
  const ready = subject === undefined || (questMod ? questMod.isSubjectLoaded(subject) : false)
  useEffect(() => {
    if (ready || subject === undefined) return
    let here = true
    loadQuestMod()
      .then(m => m.ensureSubjects([subject]))
      .then(() => { if (here) again(n => n + 1) }, () => {})
    return () => { here = false }
  }, [subject, ready])
  return ready
}

export function BeingArt({ being, wearer, level = 1, state = "working", theme, size }: {
  being: string | number
  wearer?: string
  level?: number
  state?: BeingState
  theme: "dark" | "light"
  size: number
}) {
  const ready = useBeing(being)
  const svg = useMemo(() => beingSvg(being, level, state, { wearer, theme, size }), [being, wearer, level, state, theme, size, ready])
  return <img src={svgUrl(svg)} width={size} height={size} alt="" aria-hidden="true" draggable={false} data-being={being} />
}
