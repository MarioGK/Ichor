import { Icon } from "../ui.tsx"
import type { CityCard } from "./city-model.ts"
import type { CityWait } from "./city-waits.ts"
import { angelCopy } from "./model.ts"

export function toggleWaits(current: string | undefined, id: string) {
  return current === id ? undefined : id
}

export function waitingSource(cards: readonly CityCard[], id?: string) {
  return id ? cards.find(card => card.quest.id === id && card.waits?.length) : undefined
}

type Props = {
  source: string
  title: string
  waits: readonly CityWait[]
  expanded: boolean
  onToggle: () => void
  onLocal: (id: string) => void
}

export function CityDisclosure({ source, title, waits, expanded, onToggle, onLocal }: Props) {
  const listId = `city-waits-${encodeURIComponent(source)}`
  return <>
    <button type="button" className="atlas-wait-toggle" aria-expanded={expanded}
      aria-controls={listId} onClick={onToggle}>
      <Icon name="down" size={16} />Waits for {waits.length}
    </button>
    <ul className="atlas-waits" id={listId} role="list" aria-label={`${title} waits for`} hidden={!expanded}>
      {expanded && waits.map(wait => <li key={wait.id}>
        <a href={wait.href} onClick={event => {
          if (wait.local && !event.defaultPrevented && event.button === 0 &&
            !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) onLocal(wait.id)
        }}>
          <span>#{wait.n} {angelCopy(wait.title)}</span>
          <span>{wait.location}</span>
        </a>
      </li>)}
    </ul>
  </>
}
