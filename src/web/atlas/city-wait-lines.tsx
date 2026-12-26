import { useLayoutEffect, useRef, useState, type RefObject } from "react"
import { cityWaitPaths, type WaitCard, type WaitPath } from "./city-wait-paths.ts"
import css from "./city-wait-lines.css" with { type: "text" }

type Props = {
  bodyRef: RefObject<HTMLDivElement | null>
  sourceId: string
  targetIds: readonly string[]
}

function measure(body: HTMLElement) {
  const origin = body.getBoundingClientRect()
  function box(el: Element) {
    const rect = el.getBoundingClientRect()
    return {
      left: rect.left - origin.left, right: rect.right - origin.left,
      top: rect.top - origin.top, bottom: rect.bottom - origin.top,
    }
  }
  const cards: WaitCard[] = []
  for (const link of body.querySelectorAll<HTMLElement>(".atlas-city-card[data-place]")) {
    const item = link.closest(".atlas-city-list > li")
    if (!item || !link.dataset.place) continue
    const card = box(link)
    if (card.right <= card.left || card.bottom <= card.top) continue
    cards.push({ id: link.dataset.place, card, item: box(item) })
  }
  return cards
}

export function CityWaitLines({ bodyRef, sourceId, targetIds }: Props) {
  const style = useRef<HTMLStyleElement>(null)
  const [paths, setPaths] = useState<WaitPath[]>([])
  useLayoutEffect(() => {
    // On first mount a child's layout effect can precede its parent's ref.
    const body = bodyRef.current ?? style.current?.parentElement
    if (!body || !targetIds.length) {
      setPaths([])
      return
    }
    const draw = () => {
      setPaths(cityWaitPaths(measure(body), sourceId, targetIds))
    }
    const resize = new ResizeObserver(draw)
    const observeLayout = () => {
      resize.disconnect()
      resize.observe(body)
      for (const el of body.querySelectorAll(".atlas-city-list > li, .atlas-city-card, h2")) resize.observe(el)
      draw()
    }
    // Reorders can move a card without changing any observed size.
    const changes = new MutationObserver(records => {
      if (records.some(record => !(record.target instanceof SVGElement))) observeLayout()
    })
    changes.observe(body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-place"] })
    document.fonts.addEventListener("loadingdone", draw)
    observeLayout()
    return () => {
      resize.disconnect()
      changes.disconnect()
      document.fonts.removeEventListener("loadingdone", draw)
    }
  }, [bodyRef, sourceId, targetIds])

  return <>
    <style ref={style}>{css}</style>
    {paths.length > 0 && <svg className="atlas-city-wait-lines" aria-hidden="true">
      {paths.map(({ targetId, d }) => <path key={targetId} data-target={targetId} d={d} />)}
    </svg>}
  </>
}
