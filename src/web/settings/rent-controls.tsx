import { useState } from "react"
import type { Server } from "../../types.ts"
import { copyText } from "../changes/helpers.ts"
import { Button } from "../game/kit.tsx"
import { change } from "../live.ts"
import { MachineConsole } from "./rent-console.tsx"

/** Recovery and inspection controls for a rented machine (no manual wake or removed settings links). */
export function RentControls({ server }: { server: Server; rate?: string; named?: boolean }) {
  const r = server.rented!, ip = r.state === "awake" && r.net?.ip, project = r.project
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")
  if (!project || project === "image") return null
  async function sleep() {
    setMessage("")
    setBusy(true)
    const answer = await change("rent.sleep", { id: server.id }, 20_000)
    setBusy(false)
    if (!answer.ok) setMessage(answer.why ?? "Check the machine status and try again.")
  }
  return <>
    <div className="orders">
      {ip && <Button size="sm" onClick={async () => setMessage(await copyText(ip) ? "IP copied" : "Select the address above to copy it.")}>Copy IP</Button>}
      {r.state === "awake" && server.on && <Button size="sm" loading={busy} asksFirst confirmLabel="Yes, sleep when idle" onClick={sleep}>Sleep after work</Button>}
    </div>
    {r.state === "awake" && server.on && <MachineConsole server={server} />}
    {message && <small role="status">{message}</small>}
  </>
}
