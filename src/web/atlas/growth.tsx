import { useReducer } from "react"
import type { Project } from "../../types.ts"
import { Button } from "../game/kit.tsx"
import { Icon } from "../icons.tsx"
import type { WorldModel } from "./cities.ts"
import { growth, realmStyles, savedRealmStyle, saveRealmStyle, type RealmStyle } from "./growth.ts"
import css from "./growth.css" with { type: "text" }

export function useGrowth(world: WorldModel, project: Project) {
  const [, refresh] = useReducer(value => value + 1, 0)
  const status = growth(world, project)
  const saved = savedRealmStyle(project.id)
  return {
    ...status,
    style: saved && status.unlocked.includes(saved) ? saved : status.style,
    setStyle(style: RealmStyle) {
      if (!status.unlocked.includes(style)) return
      saveRealmStyle(project.id, style)
      refresh()
    },
  }
}

export function GrowthPanel({ growth: realm }: {
  world: WorldModel
  project: Project
  growth: ReturnType<typeof useGrowth>
}) {
  return <details className="atlas-growth">
    <style>{css}</style>
    <summary>
      <Icon name="trophy" size={16} />
      <span>Map level {realm.level}</span>
      <small>{realm.specialty || "Upgrades"}</small>
      <Icon name="down" size={14} />
    </summary>
    <div className="atlas-growth-body">
      <label className="atlas-growth-progress">
        <span>{realm.delivered}/{realm.nextAt} deliveries · Map expands at level {realm.level + 1}</span>
        <progress value={realm.delivered} max={realm.nextAt} />
      </label>
      {realm.nextFortAt && <p>{realm.nextFortAt === 10 ? "Citadel becomes a capital"
        : realm.delivered >= 10 ? "Capital grows" : "Citadel grows"} at {realm.nextFortAt} {realm.nextFortAt === 1 ? "delivery" : "deliveries"}.</p>}
      <div className="atlas-growth-options" role="group" aria-label="Map appearance">
        {realmStyles.filter(option => realm.unlocked.includes(option.id)).map(option =>
          <Button key={option.id} kind={realm.style === option.id ? "main" : "quiet"} size="sm"
            aria-pressed={realm.style === option.id} onClick={() => realm.setStyle(option.id)}>
            {option.label}
          </Button>,
        )}
      </div>
      {realm.nextStyleAt !== undefined && <p>New map appearance at {realm.nextStyleAt} deliveries.</p>}
      {realm.cityLevels.length > 0 && <ul className="atlas-growth-cities" aria-label="City levels">
        {realm.cityLevels.map(city => <li key={city.id}>
          <strong>{city.name}</strong>
          <span>Level {city.level}</span>
          <progress value={city.delivered} max={city.nextAt}
            aria-label={`${city.name} progress to level ${city.level + 1}`} />
          <small>{city.delivered}/{city.nextAt} delivered</small>
        </li>)}
      </ul>}
    </div>
  </details>
}
