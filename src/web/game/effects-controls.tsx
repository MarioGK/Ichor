/** How strong effects are, sound, and what the device says about motion. On the settings page and on the page "Effects". */
import { useSyncExternalStore } from "react"
import { noteUserGesture, playPreviewSound, prefs, savePrefs, subscribePrefs, type Strength } from "../effects.tsx"
import { deviceAsksLess, watchDevice } from "../effects/prefs.ts"
import { Button } from "./kit.tsx"
import "./effects-page.css"

const STRENGTHS: readonly [Strength, string][] = [["none", "None"], ["calm", "Calm"], ["strong", "Strong"], ["wild", "Wild"]]

export const usePrefs = () => useSyncExternalStore(subscribePrefs, prefs)
export const useAsksLess = () => useSyncExternalStore(watchDevice, deviceAsksLess)

const agent = typeof navigator === "undefined" ? "" : navigator.userAgent
const apple = /iPhone|iPad/.test(agent), android = /Android/.test(agent)
export const device = apple || android ? "phone" : "computer"
const place = apple ? "On the iPhone it is called Reduce Motion: Settings, Accessibility, Motion."
  : android ? "On Android it is called Remove animations: Settings, Accessibility."
  : "It is in the settings of your computer, under Accessibility."

/** Says plainly why nothing moves, and offers to show it in Ichor alone. Nothing changes without the tap. */
export function MotionNotice({ onShow }: { onShow?: () => void }) {
  const less = useAsksLess(), { anyway } = usePrefs()
  if (!less) return null
  return <div className="fx-notice" role="note" data-anyway={anyway || undefined}>
    {anyway ? <>
      <p><b>Effects show in Ichor.</b> Your {device} asks for less motion, and you said to show them anyway.</p>
      <Button size="lg" full onClick={() => savePrefs({ anyway: false })}>Follow my {device} again</Button>
    </> : <>
      <p><b>Your {device} asks for less motion, so nothing moves in Ichor.</b> You miss: parts that fill, quests that light up when they go live, wounds that close. All of it still stands there in words.</p>
      <Button kind="main" size="lg" full onClick={() => { savePrefs({ anyway: true }); onShow?.() }}>Show effects anyway</Button>
      <p className="dim">Only in Ichor and only on this {device}. {place}</p>
    </>}
  </div>
}

export function SoundSwitch({ label = "Play sounds on this device" }: { label?: string }) {
  const p = usePrefs()
  return <label className="switch fx-sound">
    <input type="checkbox" role="switch" checked={p.sound} onChange={e => {
      const on = e.target.checked
      noteUserGesture()
      savePrefs({ sound: on })
      if (on) playPreviewSound("taken")
    }} />
    {label}
  </label>
}

export function Loudness() {
  const p = usePrefs()
  if (!p.sound) return null
  return <label className="effects-volume">
    <span className="effects-volume-head"><span>Loudness</span><output>{p.volume}%</output></span>
    <input type="range" min={0} max={100} value={p.volume} aria-label="Loudness"
      onChange={e => savePrefs({ volume: Number(e.target.value) })}
      onPointerUp={() => playPreviewSound("task")} onKeyUp={() => playPreviewSound("task")} />
  </label>
}

export function StrengthChoice() {
  const p = usePrefs()
  return <div className="effects-strength">
    <span>Strength of effects</span>
    <div className="strength-group" role="group" aria-label="Strength of effects">
      {STRENGTHS.map(([value, label]) => <button key={value} type="button" aria-pressed={p.strength === value} onClick={() => savePrefs({ strength: value })}>{label}</button>)}
    </div>
  </div>
}

/** The part of the settings page about effects. */
export function EffectsSection() {
  return <section className="effects-section"><h2>Effects and sound</h2>
    <MotionNotice />
    <StrengthChoice />
    <SoundSwitch />
    <Loudness />
    <div className="orders"><a className="button" href="#settings/effects">See and play all effects</a></div>
  </section>
}
