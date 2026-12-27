import { hide } from "../secret.ts"
import { liveSnapshot } from "./live.ts"
import { parseDraftReply, type DraftReply } from "./outbox.ts"

// The local owner keeps the original question, tray and citation keys.
// Other sign-ins (including a second owner login) never inherit those keys.
export function readerKey(id: string, reader = liveSnapshot().me?.id): string {
  if (reader === "owner" || (!reader && typeof window === "undefined")) return id
  return JSON.stringify([reader, id])
}

// Write words and destination together. A partial storage write must never
// leave today's text paired with yesterday's reply target.
export function readReplyDraft(chat: string, reader: string | undefined, privateChat: boolean) {
  if (!reader) return { text: "" }
  function targetOf(raw: unknown) {
    if (raw && typeof raw === "object" && "project" in raw && raw.project !== chat) return undefined
    const re = parseDraftReply(raw)
    return re && { ...re, text: re.question ? "" : hide(re.text) }
  }
  try {
    const raw = localStorage.getItem(replyKey(reader, chat))
    if (raw !== null) {
      const saved = JSON.parse(raw)
      const re = targetOf(saved.re)
      if (typeof saved.text === "string" && (!saved.re || re)) return { text: hide(saved.text), re }
    } else if (reader !== "owner" || privateChat) {
      const legacy = readerKey(chat, reader)
      const target = localStorage.getItem(`reply ${legacy}`)
      const re = target ? targetOf(JSON.parse(target)) : undefined
      if (!target || re) return { text: hide(localStorage.getItem(`draft ${legacy}`) ?? ""), re }
    }
  } catch {}
  return { text: "" }
}

const replyKey = (reader: string, chat: string) => "ichor.reply:" + JSON.stringify([reader, chat])

export function saveReplyDraft(chat: string, reader: string | undefined, text: string, re?: DraftReply) {
  if (!reader) return
  const key = replyKey(reader, chat)
  try {
    const legacy = readerKey(chat, reader)
    // Keep an empty record if it shadows a legacy draft, including after Send.
    if (!text && !re && !(localStorage.getItem(`reply ${legacy}`) || localStorage.getItem(`draft ${legacy}`))) {
      localStorage.removeItem(key)
      return
    }
    localStorage.setItem(key, JSON.stringify({ text: hide(text), re: re && { ...re, text: re.question ? "" : hide(re.text) } }))
  } catch {}
}
