/** The tab "Voice". It loads with the dictation, which the first page does not carry. */
import { VoiceWords } from "../dictation.tsx"
import { Own, Section } from "./row.tsx"
import { VOICE as S } from "./tabs/voice.tsx"

export function VoicePage() {
  return <Section who="owner"><Own s={S.words}><VoiceWords /></Own></Section>
}
