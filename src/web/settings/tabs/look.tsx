import { useRef, useSyncExternalStore } from "react"
import { MOMENTS, noteUserGesture, playPreviewSound, prefs, sampleMoment, savePrefs, subscribePrefs, type Prefs, type Strength } from "../../effects.tsx"
import { Choice, Own, Section, Slide, Switch } from "../row.tsx"
import { onDevice } from "../save.ts"
import { items, type Tab } from "../tab.ts"

const S = items({
  strength: { name: "Strength of effects", what: "How much moves and lights up when something happens.", help: "Effects show that a part is done or a quest went live. None keeps everything still and hides nothing.", words: "motion animation movement calm wild vibration" },
  sound: { name: "Sounds", what: "Plays a short sound when something happens.", help: "Such as when a quest is taken, passed or live. It plays only while Ichor is open.", words: "audio mute noise" },
  volume: { name: "Loudness", what: "How loud the sounds are here.", help: "It counts on top of the loudness of your device. Let go to hear it.", words: "volume audio" },
  try: { name: "Try the effects", what: "Tap one to see and hear it with the choices above.", help: "Nothing really happens to a quest. It is only a sample.", words: "sample test preview moment" },
})
const strengths = [["none", "None"], ["calm", "Calm"], ["strong", "Strong"], ["wild", "Wild"]] as const satisfies readonly (readonly [Strength, string])[]
/** Reads it back, because a private window may keep nothing. */
const keep = <K extends keyof Prefs>(k: K, v: Prefs[K]) => onDevice(() => savePrefs({ [k]: v }), () => (JSON.parse(localStorage.getItem("effects") ?? "{}") as Partial<Prefs>)[k] === v)

function View() {
  const p = useSyncExternalStore(subscribePrefs, prefs, prefs), plate = useRef<HTMLDivElement>(null)
  return <>
    <Section title="Effects and sounds" scope="Only on this device">
      <Choice s={S.strength} value={p.strength} usual="strong" options={strengths} save={v => keep("strength", v)} />
      <Switch s={S.sound} value={p.sound} usual={false} save={v => { noteUserGesture(); const kept = keep("sound", v); if (v) playPreviewSound("taken"); return kept }} />
      {p.sound && <Slide s={S.volume} value={p.volume} usual={60} save={v => keep("volume", v)} done={() => playPreviewSound("task")} />}
    </Section>
    <Section title="A sample" scope="Only on this device">
      <Own s={S.try}>
        <div ref={plate} className="sample-plate" aria-label="Sample quest card">
          <div className="sample-plate-head">
            <span className="face" aria-hidden="true"><svg viewBox="0 0 64 64" width="32" height="32"><rect width="64" height="64" rx="14" fill="#14161b" /><path d="M32 10L48 32L32 54L16 32Z" fill="#d41328" /><path d="M32 17L42 32L32 47L22 32Z" fill="#ff5565" opacity="0.55" /><path d="M32 10L48 32L32 54L16 32Z" fill="none" stroke="#dde2eb" strokeWidth="2.5" /></svg></span>
            <div className="sample-plate-title"><b>Quest 7: Sample card</b><small>Sable, level 4</small></div>
          </div>
          <div className="sample-plate-way" data-way="" aria-hidden="true">
            <span className="way-start" /><span className="way-line filled" /><span className="way-node done" data-n="1">1</span><span className="way-line filled" /><span className="way-node active" data-n="2">2</span>
            <span className="way-line" /><span className="way-node" data-n="3">3</span><span className="way-line" /><span className="way-goal" data-goal="" />
          </div>
        </div>
        <div className="moment-grid" role="group" aria-label="Try each moment">{MOMENTS.map(m => <button key={m.name} type="button" onClick={() => { noteUserGesture(); sampleMoment(m.name, plate.current) }}>{m.label}</button>)}</div>
      </Own>
    </Section>
  </>
}
export const look: Tab = { id: "look", place: "ichor", name: "Look and sound", what: "How much moves, and what you hear.", icon: "effects", who: "all", items: S, now: () => { const p = prefs(); return `${strengths.find(s => s[0] === p.strength)![1]} effects, sound ${p.sound ? "on" : "off"}` }, View }
