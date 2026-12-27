/** What somebody writes to a quest or into the tavern stays when the page loads again or Ichor starts anew, as in the chat. */
import { useCallback, useState } from "react"
import { hide } from "../secret.ts"

const at = (field: string) => `text ${field}`
const read = (field: string) => { try { return localStorage.getItem(at(field)) ?? "" } catch { return "" } }
const kept = (text: string) => hide(text).slice(0, 20_000)
/** Whether something half written waits there. */
export const hasText = (field: string) => typeof localStorage !== "undefined" && !!read(field).trim()

/** Like `useState("")`, but kept on this device until it is sent or emptied. A key is never kept. */
export function useKeptText(field: string): [string, (text: string, sent?: string) => void] {
  const [text, set] = useState(() => typeof localStorage === "undefined" ? "" : read(field))
  const put = useCallback((next: string, sent?: string) => {
    // A panel may have reopened with a new draft before the old save finishes.
    set(current => sent === undefined || current === sent ? next : current)
    try {
      if (sent !== undefined && read(field) !== kept(sent)) return
      if (next.trim()) localStorage.setItem(at(field), kept(next))
      else localStorage.removeItem(at(field))
    } catch {}
  }, [field])
  return [text, put]
}
