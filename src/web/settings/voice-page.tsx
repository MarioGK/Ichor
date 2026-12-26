/** The tab "Voice". It loads with the dictation, which the first page does not carry. */
import { AUTO_SEND_KEY, useAutoSend, VoiceWords } from "../dictation.tsx"
import { Own, Section, Switch } from "./row.tsx"
import { onDevice } from "./save.ts"
import { VOICE as S } from "./tabs/voice.tsx"

export function VoicePage() {
  const [now, setNow] = useAutoSend()
  return <>
    <Section><Switch s={S.now} value={now} usual={false} save={v => onDevice(() => setNow(v), () => kept() === v)} /></Section>
    <Section who="owner"><Own s={S.words}><VoiceWords /></Own></Section>
  </>
}
const kept = () => { try { return (localStorage.getItem(AUTO_SEND_KEY) ?? "0") === "1" } catch { return false } }
