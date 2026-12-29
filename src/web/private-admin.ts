import type { AdminSend, AdminSubscribe } from "./game/admin-model.ts"

type Channel = { subscribeAdmin: AdminSubscribe; sendAdmin: AdminSend }
const disconnected = "Private controls could not load. Nothing was sent."

/** A navigation or a lost connection can cancel a lazy module download.
 * Retry only the read subscription, never a change. The channel verifies each action. */
export function privateAdmin(load: () => Promise<Channel>, onReconnect: (resume: () => void) => () => void) {
  const subscribeAdmin: AdminSubscribe = (listener, scope) => {
    let closed = false, pending = false
    let unsubscribe: (() => void) | undefined, reconnect: (() => void) | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    const read = async (first = false) => {
      if (closed || pending || unsubscribe) return
      pending = true
      let channel: Channel
      try {
        channel = await load()
      } catch {
        pending = false
        if (closed) return
        reconnect ??= onReconnect(() => { void read() })
        if (first) retry = setTimeout(() => { void read() }, 400)
        listener({ authorized: false, connected: false, history: [], confirmations: [], error: disconnected })
        return
      }
      if (closed) return
      reconnect?.()
      reconnect = undefined
      clearTimeout(retry)
      const off = channel.subscribeAdmin(listener, scope)
      if (closed) off()
      else unsubscribe = off
    }
    void read(true)
    return () => {
      if (closed) return
      closed = true
      clearTimeout(retry)
      reconnect?.()
      unsubscribe?.()
    }
  }
  const sendAdmin: AdminSend = async action => {
    let channel: Channel
    try { channel = await load() }
    catch { return { ok: false, offline: true, why: disconnected } }
    return channel.sendAdmin(action)
  }
  return { subscribeAdmin, sendAdmin }
}
