import { conditions } from "../../../setting-metadata.ts"
import { later } from "../../game/later.tsx"
import { items, type Tab } from "../tab.ts"

export const VOICE = items({
  words: {
    name: "Voice dictionary", what: "Save a spelling once for all your Gods.",
    help: "Ichor already knows the names of your Gods, Leaders, servers and open quests. After you correct a dictated word by hand, Ichor offers to remember it.",
    words: "dictation vocabulary spelling names speech dictionary microphone speak talk", who: "owner",
  },
})
const View = later(async () => (await import("../voice-page.tsx")).VoicePage, "div")
export const voice: Tab = {
  id: "voice", place: "ichor", name: "Voice", what: "Choose how Ichor spells names when you dictate.",
  icon: "mic", who: "owner", items: VOICE, shows: conditions.speech, View,
  now: ({ live }) => {
    const count = live.settings.find(s => s.id === "main")?.words?.length ?? 0
    return `${count} saved ${count === 1 ? "word" : "words"}`
  },
}
