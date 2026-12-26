/**
 * Keyboard shortcut registry and `?` help sheet.
 */
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { SheetView } from "./overlay.tsx"

export type KeyBinding = {
  key: string
  label: string
  group?: string
  run: (e: KeyboardEvent) => void | boolean
  allowInInput?: boolean
}

type RegisteredBinding = KeyBinding & { id: string }

const keyBindings = new Map<string, RegisteredBinding>()
const keyListeners = new Set<() => void>()
let cachedBindings: RegisteredBinding[] = []

function emitKeys() {
  cachedBindings = [...keyBindings.values()]
  for (const f of keyListeners) f()
}

function subscribeKeys(fn: () => void) {
  keyListeners.add(fn)
  return () => { keyListeners.delete(fn) }
}

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return !!target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')
}

let globalKeyAttached = false
function attachGlobalKeys() {
  if (globalKeyAttached || typeof window === "undefined") return
  globalKeyAttached = true
  window.addEventListener("keydown", e => {
    if (e.metaKey || e.ctrlKey || e.altKey) return
    const editing = isEditable(e.target)
    const list = cachedBindings
    for (let i = list.length - 1; i >= 0; i--) {
      const b = list[i]!
      if (b.key !== e.key) continue
      if (editing && !b.allowInInput) continue
      const res = b.run(e)
      if (res !== false) e.preventDefault()
      return
    }
  })
}

/** Register keyboard shortcuts for the current page/component; automatically shown when pressing `?`. */
export function useKeys(bindings: readonly KeyBinding[], active = true) {
  const scopeId = useId()
  const ref = useRef(bindings)
  ref.current = bindings

  useEffect(() => {
    if (!active) return
    attachGlobalKeys()
    const ids: string[] = []
    ref.current.forEach((b, i) => {
      const id = `${scopeId}:${i}`
      ids.push(id)
      keyBindings.set(id, { ...b, id, run: e => ref.current[i]?.run(e) })
    })
    emitKeys()
    return () => {
      for (const id of ids) keyBindings.delete(id)
      emitKeys()
    }
  }, [active, scopeId, bindings.map(b => `${b.key}:${b.label}`).join("|")])
}

/** Press `?` anywhere to open a forged sheet listing every active shortcut. */
export function KeysHelp({ extra }: { extra?: readonly { key: string; label: string; group?: string }[] }) {
  const [open, setOpen] = useState(false)
  const registered = useSyncExternalStore(subscribeKeys, () => cachedBindings, () => cachedBindings)

  useKeys(
    [{ key: "?", label: "Show keyboard shortcuts", group: "General", run: () => setOpen(v => !v) }],
    true,
  )

  const rows = useMemo(() => {
    const seen = new Set<string>()
    const out: { key: string; label: string; group: string }[] = []
    for (const item of [...registered, ...(extra ?? [])]) {
      const sig = `${item.key}::${item.label}`
      if (seen.has(sig)) continue
      seen.add(sig)
      out.push({ key: item.key, label: item.label, group: item.group ?? "Page" })
    }
    return out
  }, [registered, extra])

  return (
    <SheetView open={open} onClose={() => setOpen(false)} title="Keyboard shortcuts" subtitle="Press ? to toggle, Escape to close" tone="calm">
      <div className="gk-keys-grid">
        {rows.map(r => (
          <div className="gk-keys-row" key={`${r.key}:${r.label}`}>
            <span>{r.label}</span>
            <span className="gk-keys-combo">
              <kbd className="gk-kbd">{r.key}</kbd>
            </span>
          </div>
        ))}
      </div>
    </SheetView>
  )
}
