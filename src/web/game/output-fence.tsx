import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react"
import { isClosedFence, type CodeBlock } from "../../blocks.ts"
import { outputFormat } from "../../output-format.ts"

const RichOutput = lazy(() => import("./rich-output.tsx"))

/** Only complete, explicitly labelled top-level fences in a reply can become previews.
 * Leave streamed fragments, literal examples and large files as ordinary source. */
export function previewFence(block: CodeBlock) {
  if (block.code.length > 64_000 || !block.code.trim()) return
  if (isClosedFence(block.raw)) return outputFormat(block.lang)
}

export type OutputProps = { format: "HTML" | "Markdown"; code: string; children?: ReactNode }

export function OutputFence(props: OutputProps) {
  const host = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    if (!host.current) return
    if (typeof IntersectionObserver === "undefined") { setVisible(true); return }
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(e => e.isIntersecting)) return
      observer.disconnect()
      setVisible(true)
    })
    observer.observe(host.current)
    return () => observer.disconnect()
  }, [])
  const source = <pre tabIndex={0}><code>{props.code}</code></pre>
  return <div ref={host} data-rich-output={props.format}>
    {visible ? <Suspense fallback={source}><RichOutput {...props} /></Suspense> : source}
  </div>
}
