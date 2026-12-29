import { useId, useMemo, useState } from "react"
import { Icon } from "../icons.tsx"
import { copyToClipboard } from "../reply.tsx"
import { injectStyleOnce } from "../style-once.ts"
import { Button, Plate, Sheet, Skeleton, Tabs, pushToast } from "./kit.tsx"
import type { OutputProps } from "./output-fence.tsx"
import { staticDocument } from "./rich-document.ts"
import css from "./rich-output.css" with { type: "text" }

injectStyleOnce("rich-output", css)

const views = [{ id: "preview", label: "Preview" }, { id: "source", label: "Source" }]

function StaticPreview({ text }: { text: string }) {
  const [loaded, setLoaded] = useState<string>()
  const ready = loaded === text
  return <div className="rich-document" aria-busy={!ready}>
    <iframe sandbox="" referrerPolicy="no-referrer" title="Static HTML preview" srcDoc={text}
      onLoad={() => setLoaded(text)} />
    {!ready && <div className="rich-loading" role="status">
      Opening preview…
      <Skeleton lines={3} />
    </div>}
  </div>
}

/** Keep both views local to their message. Closing a fetched report or
 * losing access also unmounts its expanded sheet. */
export default function RichOutput({ format, code, children }: OutputProps) {
  const id = useId()
  const [view, setView] = useState("preview")
  const [expanded, setExpanded] = useState(false)
  const documentText = useMemo(() => format === "HTML" ? staticDocument(code) : undefined, [format, code])
  const source = <pre className="rich-source" tabIndex={0}><code>{code}</code></pre>
  if (format === "HTML" && !documentText) {
    return <div className="rich-unavailable">
      <small>No static HTML to preview. Showing source.</small>
      {source}
    </div>
  }
  const copy = async () => {
    const copied = await copyToClipboard(code)
    if (copied) pushToast("Source copied", { tone: "done", ms: 1500 })
    else pushToast("Select the source to copy it.")
  }
  const controls = (panelId: string) => <>
    <Tabs items={views} label={format + " view"} panelId={panelId} value={view} onChange={setView} />
    {view === "source" && <Button aria-label="Copy source" title="Copy source" icon={<Icon name="copy" size={16} />} onClick={copy}>{null}</Button>}
  </>
  const panel = (panelId: string) => (
    <div id={panelId} role="tabpanel" className="rich-panel" aria-label={format + " " + view}>
      {view === "source" ? source : documentText
        ? <StaticPreview text={documentText} />
        : children}
    </div>
  )

  return <>
    <Plate flush as="section" className="rich-output" aria-label={format}>
      <div className="rich-output-bar">
        <span className="rich-format">{format}</span>
        {controls(id)}
        <Button aria-label={"Expand " + format} title="Expand" icon={<Icon name="expand" size={16} />}
          onClick={() => setExpanded(true)} feelKind={false}>{null}</Button>
      </div>
      {panel(id)}
    </Plate>
    {expanded && <Sheet open title={format} onClose={() => setExpanded(false)} headerExtra={controls(id + "-full")}>
      <div className="rich-expanded">{panel(id + "-full")}</div>
    </Sheet>}
  </>
}
