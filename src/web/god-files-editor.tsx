import { useLayoutEffect, useMemo, useRef, useState } from "react"
import { Button } from "./game/kit.tsx"
import { Icon } from "./icons.tsx"
import { step, written, type Edit } from "./god-files-model.ts"
import { SourceLine } from "./god-files-syntax.tsx"

type Props = { edit: Edit; lang: string; update: (edit: Edit) => void; finding: boolean; closeFind: () => void }

function locationAt(text: string, offset: number) {
  const before = text.slice(0, offset)
  return { line: before.split("\n").length, column: offset - before.lastIndexOf("\n") }
}

function occurrences(text: string, query: string) {
  if (!query) return []
  const literal = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return Array.from(text.matchAll(new RegExp(literal, "giu")), match => match.index)
}

/** The native textarea owns input, the clipboard, selection and IME. Its noninteractive twin owns only the ink. */
export function CodeEditor({ edit, lang, update, finding, closeFind }: Props) {
  const field = useRef<HTMLTextAreaElement>(null)
  const layer = useRef<HTMLPreElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const seeking = useRef(false)
  const [caret, setCaret] = useState(edit.selection.end)
  const [query, setQuery] = useState("")
  const [index, setIndex] = useState(0)
  const [windowStart, setWindowStart] = useState(0)
  const [windowSize, setWindowSize] = useState(60)
  const lines = useMemo(() => edit.text.split("\n"), [edit.text])
  // A 100 KB file can contain 100,000 newlines. Keep only the visible rows plus overscan for very tall files.
  const virtual = lines.length > 1000
  const start = virtual ? Math.min(windowStart, lines.length - 1) : 0
  const matches = useMemo(() => occurrences(edit.text, finding ? query : ""), [edit.text, query, finding])
  const selected = matches.length ? index % matches.length : 0
  const offset = matches[selected]
  const hit = offset === undefined ? undefined : locationAt(edit.text, offset)
  const position = hit ?? locationAt(edit.text, caret)

  function sync() {
    const el = field.current, paint = layer.current
    if (!el || !paint) return
    const row = parseFloat(getComputedStyle(el).lineHeight)
    paint.style.width = el.clientWidth + "px"
    paint.style.transform = `translateY(${start * row - el.scrollTop}px)`
    if (virtual) {
      paint.style.setProperty("--file-shift", -el.scrollLeft + "px")
      setWindowStart(Math.max(0, Math.floor(el.scrollTop / row) - 8))
      setWindowSize(Math.ceil(el.clientHeight / row) + 16)
    } else paint.style.removeProperty("--file-shift")
  }

  useLayoutEffect(() => {
    const el = field.current!
    el.scrollTop = edit.scroll
    el.setSelectionRange(edit.selection.start, edit.selection.end)
  }, [])

  useLayoutEffect(() => {
    const observer = new ResizeObserver(sync)
    observer.observe(field.current!)
    sync()
    return () => observer.disconnect()
  }, [start, virtual])

  useLayoutEffect(() => {
    const el = field.current!
    const { start, end } = edit.selection
    if (el.selectionStart !== start || el.selectionEnd !== end) el.setSelectionRange(start, end)
    setCaret(end)
    sync()
  }, [edit.text])

  useLayoutEffect(() => {
    if (!finding) return
    const el = field.current!
    const selection = el.value.slice(el.selectionStart, el.selectionEnd)
    if (selection && !selection.includes("\n")) { setQuery(selection); setIndex(0) }
    search.current?.select()
  }, [finding])

  // A distant result needs two paints. After it appears the owner can scroll freely again.
  useLayoutEffect(() => { seeking.current = offset !== undefined }, [offset, query])
  useLayoutEffect(() => {
    if (!seeking.current || offset === undefined || !hit) return
    const el = field.current!
    el.setSelectionRange(offset, offset + query.length)
    const mark = layer.current?.querySelector("mark")
    const row = parseFloat(getComputedStyle(el).lineHeight)
    if (virtual && !mark) {
      el.scrollTop = (hit.line - 1) * row - el.clientHeight / 2
    } else if (mark) {
      seeking.current = false
      const target = mark.getBoundingClientRect(), bounds = el.getBoundingClientRect()
      if (target.top < bounds.top || target.bottom > bounds.bottom) el.scrollTop += target.top - bounds.top - bounds.height / 2
      if (virtual && (target.left < bounds.left || target.right > bounds.right)) el.scrollLeft += target.left - bounds.left - bounds.width / 2
    }
    sync()
  }, [offset, query, start])

  function next(by: number) {
    if (matches.length) setIndex((selected + by + matches.length) % matches.length)
  }

  function revert(which: "undo" | "redo") {
    const next = step(edit, which)
    if (next === edit) return
    update(next)
  }

  return <>
    {finding && <div className="god-file-find" role="search" aria-label="Find in file">
      <input type="search" aria-label="Find in file" ref={search} value={query} placeholder="Find in file" enterKeyHint="next"
        autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
        onChange={event => { setQuery(event.currentTarget.value); setIndex(0) }}
        onKeyDown={event => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); next(event.shiftKey ? -1 : 1) }
        }} />
      <small role="status">{matches.length ? `${selected + 1}/${matches.length}` : query ? "No match" : ""}</small>
      <Button aria-label="Previous match" title="Previous match (Shift + Enter)" disabled={!matches.length} icon={<Icon name="up" size={16} />} onClick={() => next(-1)}>{null}</Button>
      <Button aria-label="Next match" title="Next match (Enter)" disabled={!matches.length} icon={<Icon name="down" size={16} />} onClick={() => next(1)}>{null}</Button>
      <Button aria-label="Close find" title="Close find (Esc)" icon={<Icon name="close" size={16} />} onClick={closeFind}>{null}</Button>
    </div>}
    <div className="god-file-surface" data-virtual={virtual || undefined}>
      <pre aria-hidden="true" ref={layer} className="god-file-source">
        {lines.slice(start, virtual ? start + windowSize : undefined).map((text, i) => {
          const line = start + i + 1
          return <SourceLine key={line} text={text} line={line} lang={lang} length={query.length}
            match={hit?.line === line ? hit.column - 1 : undefined} />
        })}
      </pre>
      <textarea ref={field} aria-label="File contents" value={edit.text} wrap={virtual ? "off" : "soft"}
        autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
        onScroll={event => { edit.scroll = event.currentTarget.scrollTop; sync() }}
        onSelect={event => {
          const el = event.currentTarget
          if (el.selectionStart !== edit.selection.start || el.selectionEnd !== edit.selection.end) edit.typed = undefined
          edit.selection = { start: el.selectionStart, end: el.selectionEnd }
          setCaret(el.selectionDirection === "backward" ? el.selectionStart : el.selectionEnd)
        }}
        onChange={event => {
          const el = event.currentTarget, type = (event.nativeEvent as InputEvent).inputType
          if (type === "historyUndo" || type === "historyRedo") return revert(type === "historyUndo" ? "undo" : "redo")
          update(written(edit, el.value, { start: el.selectionStart, end: el.selectionEnd }, type === "insertText"))
        }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || !(event.ctrlKey || event.metaKey) || event.altKey) return
          const key = event.key.toLowerCase()
          if (key === "z" || key === "y") {
            event.preventDefault()
            revert(key === "y" || event.shiftKey ? "redo" : "undo")
          }
        }} />
    </div>
    <div className="god-file-position">
      <span>Ln {position.line}, Col {position.column}</span>
      <span>{lang}</span>
      <Button size="sm" title="Undo (Ctrl / Cmd + Z)" aria-label="Undo" disabled={!edit.undo.length}
        icon={<Icon name="undo" size={16} />} onClick={() => revert("undo")}>{null}</Button>
      <Button size="sm" title="Redo (Ctrl / Cmd + Shift + Z)" aria-label="Redo" disabled={!edit.redo.length}
        icon={<Icon name="undo" size={16} />} onClick={() => revert("redo")}>{null}</Button>
    </div>
  </>
}
