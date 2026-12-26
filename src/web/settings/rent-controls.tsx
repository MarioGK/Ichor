import { MachineConsole } from "./rent-console.tsx"
import { useState } from "react"
import type { Server } from "../../types.ts"
import { copyText } from "../changes/helpers.ts"
import { Button } from "../game/kit.tsx"
import { change, useLiveSlice } from "../live.ts"
import { go } from "../ui.tsx"

export function RentControls({ server, rate, named }: { server: Server; rate?: string; named?: boolean }) {
  const r = server.rented!, ip = r.state === "awake" && r.net?.ip, project = r.project
  const enabled = useLiveSlice(s => {
    const main = s.settings.find(m => m.id === "main")
    return !!project && !!main?.rent.on && !main.rent_state?.halted && main.rents?.[project]?.own?.on !== false
  })
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")
  if (!project || project === "image") return null
  async function request(action: "sleep" | "wake") {
    setMessage("")
    setBusy(true)
    const answer = await change("rent." + action, { id: server.id }, 20_000)
    setBusy(false)
    if (!answer.ok) setMessage(answer.why ?? "Check the machine status and try again.")
  }
  return <>
    <div className="orders">
      {ip && <Button onClick={async () => setMessage(await copyText(ip) ? "IP copied" : "Select the address above to copy it.")}>Copy IP</Button>}
      {r.state === "awake" && server.on && <Button loading={busy} asksFirst confirmLabel="Yes, sleep when idle" onClick={() => request("sleep")}>Sleep after work</Button>}
      {r.state === "asleep" && enabled && rate && <Button loading={busy} asksFirst confirmLabel={`Wake for ${rate}/hour`} onClick={() => request("wake")}>Wake now</Button>}
      {named && <Button onClick={() => go(`w/${project}/setup/rent`)}>Workspace limits</Button>}
    </div>
    {r.state === "awake" && server.on && <MachineConsole server={server} />}
    {message && <small role="status">{message}</small>}
  </>
}
