import type { MomentDetail } from "./types.ts"

// A ticket follows shallow copies through lazy loading and replay. It lives
// only as long as the event or its caption, even if the queue discards it.
const ticket = Symbol("caption occurrence")
type Ticket = { id: number; ready?: () => void }
type Event = MomentDetail & { [ticket]?: Ticket }
let sequence = 0
let visible: Ticket | undefined

export function captionTicket(detail: Event): Ticket {
  return detail[ticket] ??= { id: ++sequence }
}

export function showTicket(next?: Ticket) {
  visible = next
  next?.ready?.()
}

export function whenNamed(detail: Event, run: (id: number) => void) {
  const event = captionTicket(detail)
  const play = () => {
    event.ready = undefined
    run(event.id)
  }
  if (event === visible) play()
  else event.ready = play
}
