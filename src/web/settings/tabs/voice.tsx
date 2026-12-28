import { conditions } from "../../../setting-metadata.ts"
import { later } from "../../game/later.tsx"
import { items, type Tab } from "../tab.ts"

export const VOICE = items({
  words: { name: "Words I use", what: "Names and words that Ichor should spell right, and what it hears instead.", help: "The names of your Gods, Leaders, servers and open quests are known already. When you correct a dictated word by hand, Ichor offers once to remember it here.", words: "dictation vocabulary spelling names speech dictionary microphone speak talk", who: "owner" },
})
const View = later(async () => (await import("../voice-page.tsx")).VoicePage, "div")
export const voice: Tab = { id: "voice", place: "ichor", name: "Voice", what: "How dictation writes down what you say.", icon: "mic", who: "owner", items: VOICE, shows: conditions.speech, now: ({ live }) => `${live.settings.find(s => s.id === "main")?.words?.length ?? 0} own words`, View }
