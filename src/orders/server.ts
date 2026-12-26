/** Orders of the page: server. */
import type { Orders } from "../orders.ts"
import * as agents from "../agents.ts"
import { forgetMachine } from "../elastic.ts"
import { ownName } from "../own.ts"
import { get, remove, save } from "../store.ts"
import { no, match, id, flag, num, opt, SERVER, SSH } from "../asked.ts"

export const orders = {
  server(x) {
    const name = match(x.id, SERVER, "A server needs a short name: small letters, digits and -.")
    const old = get("server", name)
    if (!old && name === ownName()) no(`${name} runs Ichor itself. It takes no work and cannot be switched off.`)
    if (old?.rented && x.ssh !== undefined) no("Ichor looks after a rented server itself.")
    const ssh = x.ssh === undefined ? (old ? old.ssh : name) : x.ssh === null || x.ssh === "" ? null : match(x.ssh, SSH, "That is no SSH name.")
    const on = opt(x.on, flag) ?? old?.on ?? true
    const only = opt(x.gods, flag) ?? old?.only === "gods"
    if (only && old?.rented) no("A rented server costs money while it is awake, so it is not kept for the Gods.")
    const { only: _, ...rest } = old ?? { id: name }
    save("server", { ...rest, ssh, on, ...(only && { only: "gods" as const }) })
  },
  "server.gone"(x) {
    const name = id(x.id)
    const old = get("server", name)
    if (!old && name === ownName()) no(`${name} runs Ichor itself. It takes no work and cannot be switched off.`)
    // Without its document nobody would end the machine, and it would go on costing money.
    if (old?.rented) {
      forgetMachine(name)
      agents.revoke(name)
      return
    }
    agents.revoke(name)
    remove("server", name)
  },
  "server.quiet"(x) {
    const old = get("server", id(x.id)) ?? no("There is no such server.")
    if (old.rented) no("Only your own servers can settle your own threads.")
    const on = opt(x.on, flag) ?? false
    const days = x.days === undefined ? (old.quietThreads?.days ?? 7) : num(x.days, 1, 365)
    if (!Number.isInteger(days)) no("Days must be a whole number from 1 to 365.")
    save("server", { ...old, quietThreads: { on, days } })
  },
} satisfies Orders
