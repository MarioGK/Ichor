/** The second tab of the Servers page: what was ordered today, in plain words. */
import { useState } from "react"
import { feel } from "../effects/feel.ts"
import { order } from "../live.ts"
import { clock } from "../ui.tsx"
import { Button } from "./kit.tsx"
import type { TodayOrderItem } from "./servers.tsx"

const FIRST = 40

export function OrdersToday({ orders, onGo }: { orders: readonly TodayOrderItem[]; onGo: (to: string) => void }) {
  const [most, setMost] = useState(FIRST)
  if (!orders.length) return <p className="sv-m-meta">Nothing ordered yet today.</p>
  return (
    <section className="sv-sec" aria-label="Orders of today">
      <div className="sv-orders">
        {orders.slice(0, most).map(item => (
          <div key={item.id} className="sv-order">
            <div className="sv-order-top">
              <span className="sv-order-title">{item.title}</span>
              <time className="sv-order-time">{clock(item.at)}</time>
            </div>
            <p className="sv-order-cause">{item.cause}</p>
            <div className="sv-order-foot">
              <span>{item.place}</span>
              {item.undoRoutineId && <Button kind="quiet" size="sm" onClick={() => order("routine.undo", { id: item.undoRoutineId })}>Undo</Button>}
              {item.href && <Button size="sm" feelKind={false} type="button" className="sv-order-link" onClick={() => { feel("open"); onGo(item.href!) }}>Open</Button>}
            </div>
          </div>
        ))}
      </div>
      {orders.length > most && <Button kind="quiet" onClick={() => setMost(n => n + 100)}>Show more ({orders.length - most})</Button>}
    </section>
  )
}
