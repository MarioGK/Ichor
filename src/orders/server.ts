/** Orders of the page: server. */
import * as v from "valibot"
import type { Orders } from "../orders.ts"
import * as agents from "../agents.ts"
import { forgetMachine } from "../elastic.ts"
import { forGods, GOD_HOME, worker } from "../server-role.ts"
import { ownName } from "../own.ts"
import { get, remove, save } from "../store.ts"
import { parse, vMatch, vNum, no, match, id, flag, opt, SERVER, SSH } from "../asked.ts"

const vServerSsh = v.pipe(
  v.union([v.null(), v.literal(""), vMatch(SSH, "That is no SSH name.")], "That is no SSH name."),
  v.transform(s => s || null),
)
const vQuietDays = v.optional(v.pipe(vNum(1, 365), v.integer("Days must be a whole number from 1 to 365.")))

export const orders = {
  server(x) {
    const name = match(x.id, SERVER, "A server needs a short name: small letters, digits and -.")
    const old = get("server", name)
    if (!old && name === ownName()) no(`${name} runs Ichor itself. It takes no work and cannot be switched off.`)
    // Generic server controls must never admit a sleeper, a draining worker or a recovery-only disk.
    if (old?.rented && (x.ssh !== undefined || (x.on === true && !old.on &&
        (old.rented.state !== "awake" || old.rented.drain || old.rented.recoveryUntil || old.rented.why ||
          old.rented.recovered || old.rented.sleepCycle)))) no("Ichor looks after a rented server itself.")
    const ssh = x.ssh === undefined ? (old ? old.ssh : name) : parse(vServerSsh, x.ssh)
    const on = opt(x.on, flag) ?? old?.on ?? true
    const only = name === GOD_HOME
    if (x.gods !== undefined && flag(x.gods) !== only) no("Only beta-gods runs God and Angel threads.")
    if (only && old?.rented) no("A rented server cannot host Gods.")
    if (only && (!ssh || !forGods({ id: name, ssh, on, only: "gods" }) || (old && ssh !== old.ssh))) no("The God server must stay on beta.")
    if (!only && !worker({ id: name, ssh, on })) no("Beta is reserved for Gods and Angels.")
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
    const days = parse(vQuietDays, x.days) ?? old.quietThreads?.days ?? 7
    save("server", { ...old, quietThreads: { on, days } })
  },
} satisfies Orders
