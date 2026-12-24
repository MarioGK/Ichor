/** The documents of the server, live. */
import { useSyncExternalStore } from "react"
import type { Change, Docs, Kind } from "../types.ts"

type All = { [K in Kind]: Docs[K][] }
export type State = All & { state: "opening" | "open" | "closed" | "locked"; wrong: string }
let now: State = { state: "opening", wrong: "", server: [], project: [], message: [], quest: [], task: [] }
const listeners = new Set<() => void>()
const set = (x: Partial<State>) => { now = { ...now, ...x }; for (const f of listeners) f() }
export const useLive = () => useSyncExternalStore(f => (listeners.add(f), () => listeners.delete(f)), () => now)

let ws: WebSocket | undefined, version = "", opened = false, tries = 0
function open() {
  ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/live`)
  opened = false
  ws.onopen = () => { opened = true; tries = 0 }
  ws.onmessage = e => {
    const m = JSON.parse(e.data) as { hello: string; docs: All } | { wrong: string } | Change
    if ("hello" in m) {
      // A new version is live: take it.
      if (version && version !== m.hello) return location.reload()
      version = m.hello
      set({ ...m.docs, state: "open", wrong: "" })
    } else if ("wrong" in m) set({ wrong: m.wrong })
    else {
      const rest = (now[m.kind] as { id: string }[]).filter(d => d.id !== ("gone" in m ? m.gone : m.doc.id))
      set({ [m.kind]: "gone" in m ? rest : [...rest, m.doc] } as Partial<State>)
    }
  }
  ws.onclose = () => {
    tries++
    set({ state: !opened && !version && tries > 1 ? "locked" : "closed" })
    setTimeout(open, Math.min(4000, 200 * tries))
  }
}
open()
export function order(name: string, x: object = {}) { set({ wrong: "" }); ws?.readyState === 1 ? ws.send(JSON.stringify({ order: name, ...x })) : set({ wrong: "Ichor is not connected right now." }) }
