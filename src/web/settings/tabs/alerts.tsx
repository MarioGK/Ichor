import { useId } from "react"
import { Button } from "../../game/kit.tsx"
import { useOwner, type Answer } from "../../live.ts"
import { getPushState, isIOS, isStandalone, sendTest, timeZone, toggle, updatePrefs, usePush, type PushPrefs, type PushState } from "../../notify.tsx"
import { Own, Section, Switch, Time } from "../row.tsx"
import { items, type Tab } from "../tab.ts"

const S = items({
  on: { name: "Notify this device when Ichor is closed", what: "A short message reaches you when something waits for you.", help: "Your phone or browser asks once whether it may. Each device has its own choice.", words: "push alert bell message phone" },
  needs: { name: "When something needs me", what: "Such as a question, or a quest that waits for your yes.", help: "Without it, work may stand still until you look by yourself.", words: "question waiting ask" },
  live: { name: "When something is live", what: "Tells you each time a quest is done.", help: "On a busy day that can be many.", words: "delivered finished done" },
  called: { name: "When somebody answers me or calls me by name", what: "In a chat that you share with others.", help: "Everything else that others write stays silent.", words: "mention at" },
  quiet: { name: "Quiet hours", what: "Nothing disturbs you in this time.", help: "What comes meanwhile is kept and told once at the end.", words: "night sleep silent do not disturb" },
  from: { name: "From", what: "The quiet begins.", help: "In the time zone of this device.", words: "quiet hours begin night" },
  to: { name: "To", what: "The quiet ends, and you get what you missed.", help: "In the time zone of this device.", words: "quiet hours end morning" },
  test: { name: "Send a test", what: "Shows whether a message really arrives here.", help: "It comes within some seconds. If it does not, look into the settings of your phone or browser.", words: "try check" },
})

type ViewProps = { owner: boolean; state: PushState; tz: string; iosNeedsInstall: boolean; onToggle: (want: boolean) => void; onPrefs: (patch: Partial<PushPrefs>) => Promise<Answer> | void; onTest: () => void }
const fine: Answer = { ok: true }

/** Without the live state, so that a check can draw it for anybody. */
export function NotificationsView({ owner, state: s, tz, iosNeedsInstall, onToggle, onPrefs, onTest }: ViewProps) {
  const id = useId()
  const no = iosNeedsInstall ? "In Safari, use Share to add Ichor to the home screen. Open that icon to turn on notifications."
    : s.permission === "unsupported" ? "This browser cannot show push notifications. Open Ichor directly in Chrome, Firefox or Safari."
    : s.permission === "denied" ? isIOS() ? "Notifications are blocked. Allow Ichor in Settings › Notifications, then reopen it."
      : "Notifications are blocked in this browser. Allow notifications for Ichor in site settings, then reload." : ""
  if (no) return <Section><Own s={S.on}><p className="st-note">{no}</p></Own></Section>
  const error = s.error || (!s.on && s.testWrong && s.testMsg)
  const pending = s.busy ? s.on ? "Turning off…" : "Connecting…" : !s.checked ? "Checking this device…" : ""
  const row = <K extends "needs" | "live" | "called" | "quiet">(k: K, usual: boolean) => <Switch s={k === "live" && !owner ? { ...S.live, name: "When what I wished for is live" } : S[k]} value={s.prefs[k]} usual={usual} save={async v => await onPrefs({ [k]: v }) ?? fine} />
  return <>
    <Section>
      {/* Only the browser and Ichor together can confirm this switch. Keep it out of optimistic settings saves. */}
      <Own s={S.on} id={id} side={<span className="st-switch switch">
        <input type="checkbox" role="switch" id={id} aria-describedby={`${id}-w`} checked={s.on} disabled={!!pending || s.testing} onChange={e => onToggle(e.target.checked)} />
      </span>}>
        {pending ? <small role="status">{pending}</small> : error && <div className="st-note" data-bad="">
          <p className="why" role="alert">{error}</p>
          <div className="orders"><Button onClick={() => onToggle(!s.on)}>Try again</Button></div>
        </div>}
      </Own>
      {s.on && <>{row("needs", true)}{owner ? row("live", false) : row("live", true)}{!owner && row("called", true)}</>}
    </Section>
    {s.on && <Section title="Rest" note={s.prefs.quiet ? tz : undefined}>
      {row("quiet", true)}
      {s.prefs.quiet && <>
        <Time s={S.from} value={s.prefs.from} usual="22:00" save={async from => await onPrefs({ from }) ?? fine} />
        <Time s={S.to} value={s.prefs.to} usual="07:00" save={async to => await onPrefs({ to }) ?? fine} />
      </>}
      <p className="dim">What comes at night arrives as one message in the morning.</p>
      <Own s={S.test}><div className="orders"><Button loading={s.testing} disabled={s.busy} onClick={onTest}>Send it now</Button>{s.testMsg && <small role="status" className={s.testWrong ? "why" : undefined}>{s.testMsg}</small>}</div></Own>
    </Section>}
  </>
}
function View() {
  const owner = useOwner(), s = usePush()
  return <NotificationsView owner={owner} state={s} tz={timeZone()} iosNeedsInstall={isIOS() && !isStandalone()}
    onToggle={want => void toggle(want, owner)}
    onPrefs={patch => updatePrefs(patch, owner)} onTest={() => void sendTest()} />
}
export const alerts: Tab = { id: "notifications", place: "ichor", name: "Notifications", what: "What reaches you when Ichor is closed.", icon: "bell", scope: "Only this device", who: "all", items: S, now: () => { const s = getPushState(); return s.on ? `On${s.prefs.quiet ? `, quiet ${s.prefs.from} to ${s.prefs.to}` : ""}` : "Off on this device" }, View }
