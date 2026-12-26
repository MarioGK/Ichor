/** What somebody writes to a quest or into the tavern stays when the page loads again or Ichor starts anew, as in the chat. */
import { useCallback, useState } from "react"
import { hide } from "../secret.ts"

const at = (field: string) => `text ${field}`
const read = (field: string) => { try { return localStorage.getItem(at(field)) ?? "" } catch { return "" } }
/** Whether something half written waits there. */
export const hasText = (field: string) => typeof localStorage !== "undefined" && !!read(field).trim()

/** Like `useState("")`, but kept on this device until it is sent or emptied. A key is never kept. */
export function useKeptText(field: string): [string, (text: string) => void] {
  const [text, set] = useState(() => typeof localStorage === "undefined" ? "" : read(field))
  const put = useCallback((next: string) => {
    set(next)
    try { if (next.trim()) localStorage.setItem(at(field), hide(next).slice(0, 20_000)); else localStorage.removeItem(at(field)) } catch {}
  }, [field])
  return [text, put]
}
