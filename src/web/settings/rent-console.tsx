import { useState, type ReactNode } from "react"
import type { Server } from "../../types.ts"
import { Button, Field } from "../game/kit.tsx"
import { Icon } from "../icons.tsx"
import { change } from "../live.ts"

export function MachineConsole({ server, controls }: { server: Server; controls: ReactNode }) {
  const r = server.rented!
  const [command, setCommand] = useState("")
  const [busy, setBusy] = useState("")
  const [output, setOutput] = useState("")
  const answers = Object.entries(r.answers ?? {})
  const failed = answers.filter(([, at]) => !at)
  async function run(action: string) {
    if (busy) return
    setBusy(action)
    setOutput("")
    const a = await change("rent.console", { id: server.id, instance: r.instance, action, command: action === "command" ? command : "" }, 90_000)
    setBusy("")
    setOutput(a.ok ? a.output ?? "Finished" : a.why)
  }
  return <details className="st-fold st-console">
    <summary className="fold-sum"><Icon name="down" size={14} />Terminal &amp; logs{failed.length ? ` · ${failed.length} unavailable` : ""}</summary>
    {controls}
    {server.load && <p>{server.load.freeGb.toFixed(1)} GB memory free{server.load.diskGb !== undefined && ` · ${server.load.diskGb.toFixed(1)} GB disk free`}</p>}
    {answers.length > 0 && <details><summary className="fold-sum"><Icon name="down" size={14} />Models ready · {answers.length - failed.length}/{answers.length}</summary>
      {answers.map(([name, at]) => <p key={name}>{name} · {at ? "Ready" : "No answer"}</p>)}
    </details>}
    <div className="orders">
      <Button disabled={!!busy} onClick={() => run("health")}>Diagnostics</Button>
      <Button disabled={!!busy} onClick={() => run("logs")}>Recent logs</Button>
      {!!failed.length && <Button disabled={!!busy} asksFirst confirmLabel="Send test prompts" onClick={() => run("models")}>Retry models</Button>}
    </div>
    <Field label="Shell command" hint="Each command starts a fresh shell. 20 seconds, last 24 KB. Keep secrets out.">
      <textarea rows={2} maxLength={4096} value={command} autoCorrect="off" autoCapitalize="none" spellCheck={false} placeholder="pwd" onChange={e => setCommand(e.target.value)} />
    </Field>
    <div className="orders">
      <Button key={command} disabled={!!busy || !command.trim()} asksFirst confirmLabel="Run on this machine" onClick={() => run("command")}>Run command</Button>
      {output && <Button onClick={() => setOutput("")}>Clear output</Button>}
    </div>
    {busy ? <p role="status">Running…</p> : output && <pre role="status">{output}</pre>}
  </details>
}
