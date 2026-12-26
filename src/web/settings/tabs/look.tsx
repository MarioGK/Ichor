import { noteUserGesture, playPreviewSound, prefs, savePrefs, type Prefs, type Strength } from "../../effects.tsx"
import { MotionNotice, useAsksLess, usePrefs } from "../../game/effects-controls.tsx"
import { saveDevice, useDevice, usualDevice } from "../../device.ts"
import { Choice, Own, Section, Slide, Switch } from "../row.tsx"
import { onDevice } from "../save.ts"
import { items, type Tab } from "../tab.ts"

const S = items({
  read: { name: "Size of what you read", what: "Messages, plans and results in larger letters.", help: "Buttons and lists stay as they are, so that everything still fits.", words: "text font letters large big zoom eyes" },
  strength: { name: "Strength of effects", what: "How much moves and lights up when something happens.", help: "Effects show that a part is done or a quest went live. None keeps everything still and hides nothing.", words: "motion animation movement calm wild vibration" },
  sound: { name: "Sounds", what: "Plays a short sound when something happens.", help: "Such as when a quest is taken, passed or live. It plays only while Ichor is open.", words: "audio mute noise" },
  volume: { name: "Loudness", what: "How loud the sounds are here.", help: "It counts on top of the loudness of your device. Let go to hear it.", words: "volume audio" },
  all: { name: "All effects", what: "Play each one, and see how often you really met it today.", help: "Each shows what it tells and where you meet it. Nothing happens to a real quest.", words: "sample test try preview moment play" },
})
const strengths = [["none", "None"], ["calm", "Calm"], ["strong", "Strong"], ["wild", "Wild"]] as const satisfies readonly (readonly [Strength, string])[]
/** Reads it back, because a private window may keep nothing. */
const keep = <K extends keyof Prefs>(k: K, v: Prefs[K]) => onDevice(() => savePrefs({ [k]: v }), () => (JSON.parse(localStorage.getItem("effects") ?? "{}") as Partial<Prefs>)[k] === v)

function View() {
  const p = usePrefs(), d = useDevice()
  return <>
    {useAsksLess() && <Section><div data-setting="motion"><MotionNotice /></div></Section>}
    <Section>
      <Choice s={S.strength} value={p.strength} usual="strong" options={strengths} save={v => keep("strength", v)} />
      <Switch s={S.sound} value={p.sound} usual={false} save={v => { noteUserGesture(); const kept = keep("sound", v); if (v) playPreviewSound("taken"); return kept }} />
      {p.sound && <Slide s={S.volume} value={p.volume} usual={60} save={v => keep("volume", v)} done={() => playPreviewSound("task")} />}
    </Section>
    <Section>
      <Choice s={S.read} value={d.read} usual={usualDevice.read} options={[["usual", "Usual"], ["large", "Large"], ["largest", "Largest"]]} save={read => { let there = false; return onDevice(() => { there = saveDevice({ read }) }, () => there) }}><div className="md st-sample"><p>Your quest is live. The Angel tried it on a phone.</p></div></Choice>
    </Section>
    <Section><Own s={S.all}><a className="button" href="#settings/effects">See and play all effects</a></Own></Section>
  </>
}
export const look: Tab = { id: "look", place: "ichor", name: "Look and sound", what: "How much moves, and what you hear.", icon: "effects", scope: "Only this device", who: "all", items: S, now: () => { const p = prefs(); return `${strengths.find(s => s[0] === p.strength)![1]} effects, sound ${p.sound ? "on" : "off"}` }, View }
