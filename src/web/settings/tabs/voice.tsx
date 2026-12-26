import { later } from "../../game/later.tsx"
import { items, type Tab } from "../tab.ts"

export const VOICE = items({
  now: { name: "Send right away", what: "Sends what you said as soon as its text is ready, on this device.", help: "Otherwise the text stands in the field, so that you can read and change it before you send it.", words: "dictation speech microphone automatic speak talk" },
  words: { name: "Words I use", what: "Names and words that Ichor should spell right, and what it hears instead.", help: "The names of your Gods, Leaders, servers and open quests are known already. When you correct a dictated word by hand, Ichor offers once to remember it here.", words: "dictation vocabulary spelling names speech dictionary", who: "owner" },
})
const View = later(async () => (await import("../voice-page.tsx")).VoicePage, "div")
export const voice: Tab = { id: "voice", place: "ichor", name: "Voice", what: "How dictation writes down what you say.", icon: "mic", who: "all", items: VOICE, shows: s => s.live.speech, now: ({ live, role }) => role === "owner" ? `${live.settings.find(s => s.id === "main")?.words?.length ?? 0} own words` : undefined, View }
