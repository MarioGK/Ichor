import { getAutoSend, setAutoSend, useAutoSend, VoiceWords } from "../../dictation.tsx"
import { Own, Section, Switch } from "../row.tsx"
import { onDevice } from "../save.ts"
import { items, type Tab } from "../tab.ts"

const S = items({
  auto: { name: "Send right away", what: "Sends dictated words as soon as they are ready, without tapping Send.", help: "When off, dictated words stay in the writing box so you can check or edit them first.", words: "voice dictation speak microphone auto send" },
  words: { name: "Words I use", what: "Names and words Ichor should spell right, and what it hears instead.", help: "Added to the speech prompt so project names and terms are spelled right. Only the owner sees or changes this list.", words: "vocabulary dictionary spelling pronunciation speech", who: "owner" },
})

const keepAuto = (v: boolean) => onDevice(() => setAutoSend(v), () => localStorage.getItem("ichor.voice.autoSend") === (v ? "1" : "0"))

function View() {
  const [autoSend] = useAutoSend()
  return <Section>
    <Switch s={S.auto} value={autoSend} usual={false} save={keepAuto} />
    <Own s={S.words}><VoiceWords /></Own>
  </Section>
}

export const voice: Tab = {
  id: "voice",
  place: "ichor",
  name: "Dictation",
  what: "How spoken words turn into text on this device.",
  icon: "mic",
  scope: "Only this device",
  who: "all",
  items: S,
  now: () => (getAutoSend() ? "Send right away" : "Check before sending"),
  View,
}
