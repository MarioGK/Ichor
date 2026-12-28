import { live, sessionAccount, type Me } from "../auth.ts"

// Socket identity never comes from an order. Reconnecting creates a new origin.
const connections = new WeakMap<object, { me: Me; device: string }>()

export function openAdminSocket(socket: object, me: Me) {
  connections.set(socket, { me: { ...me }, device: crypto.randomUUID() })
}

export function closeAdminSocket(socket: object) {
  connections.delete(socket)
}

export function adminDevice(socket: object, me: Me) {
  const connection = connections.get(socket)
  if (!connection || connection.me.session !== me.session || connection.me.id !== me.id ||
    connection.me.owner !== me.owner || me.trying || connection.me.trying) return
  const actor = live(me.session)
  if (actor && !actor.trying && actor.id === me.id && actor.owner === me.owner &&
    sessionAccount(me.session, me.id)?.role === (me.owner ? "owner" : "guest")) return connection.device
}
