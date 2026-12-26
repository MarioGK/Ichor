import { hideKeys } from "./rent-keys.ts"
import { hide, looksSecret } from "./secret.ts"
import { run } from "./servers.ts"
import { get } from "./store.ts"
import * as models from "./rent-answers.ts"

const tools = {
  health: "uptime; free -h; df -h .; ps -eo pid,comm,%cpu,%mem --sort=-%cpu | head -12",
  logs: 'for f in "$HOME/.ichor/t3.log" "$HOME/.ichor/npm.log"; do if test -f "$f"; then echo "${f##*/}"; tail -n 50 "$f"; fi; done',
}
const busy = new Set<string>()
export const consoleBusy = (id: string) => busy.has(id)

/** A short command on an already running rental. Results return only to the requesting owner socket. */
export async function inspectRental(id: string, instance: string, action: string, command: string) {
  const s = get("server", id), r = s?.rented
  if (!s?.on || !r || r.state !== "awake" || !instance || instance !== r.instance || !r.project || r.project === "image" || get("settings", "main")?.rent_state?.halted)
    throw new Error("Choose an awake workspace machine that is taking work.")
  if (busy.has(id)) throw new Error("A command is still running here.")
  if (action === "command" && (!command.trim() || looksSecret(command) || hideKeys(command) !== command)) throw new Error("Enter a command without credentials.")
  busy.add(id)
  try {
    if (action === "models") {
      await models.ask(id, Date.now(), true)
      return "Model checks complete. See the results above."
    }
    const script = action === "command" ? command : action === "health" || action === "logs" ? tools[action] : undefined
    if (!script) throw new Error("Unknown machine action.")
    const encoded = Buffer.from(script).toString("base64")
    const result = await run(s, `set -o pipefail; printf %s '${encoded}' | base64 -d | timeout -k 2 20 bash 2>&1 | tail -c 24000`, {}, "", 25_000)
    const output = hide(hideKeys([result.out, result.err].filter(Boolean).join("\n"))).slice(-24000)
    return [result.ok ? "Finished" : "Command failed", output].filter(Boolean).join("\n")
  } finally { busy.delete(id) }
}
