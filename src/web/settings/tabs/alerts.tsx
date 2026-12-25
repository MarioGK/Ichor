import { isOwner } from "../../../rights.ts"
import { Button } from "../../game/kit.tsx"
import { useLive, type Answer } from "../../live.ts"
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

type ViewProps = { owner: boolean; state: PushState; tz: string; iosNeedsInstall: boolean; onToggle: (want: boolean) => Promise<Answer> | void; onPrefs: (patch: Partial<PushPrefs>) => Promise<Answer> | void; onTest: () => void }
const fine: Answer = { ok: true }

/** Without the live state, so that a check can draw it for anybody. */
export function NotificationsView({ owner, state: s, tz, iosNeedsInstall, onToggle, onPrefs, onTest }: ViewProps) {
  const no = iosNeedsInstall ? "On iPhone and iPad, add Ichor to the home screen first. Then you can turn notifications on here."
    : s.permission === "unsupported" ? "This browser cannot show push notifications."
    : s.permission === "denied" ? "Notifications are blocked in this browser. Change that in the browser’s settings for this site." : ""
  if (no) return <Section><Own s={S.on}><p className="st-note">{no}</p></Own></Section>
  const row = <K extends "needs" | "live" | "called" | "quiet">(k: K, usual: boolean) => <Switch s={k === "live" && !owner ? { ...S.live, name: "When what I wished for is live" } : S[k]} value={s.prefs[k]} usual={usual} save={async v => await onPrefs({ [k]: v }) ?? fine} />
  return <>
    <Section>
      <Switch s={S.on} value={s.on} save={async v => await onToggle(v) ?? fine} />
      {s.error && <p className="why" role="alert">{s.error}</p>}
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
  const owner = isOwner(useLive().me), s = usePush()
  return <NotificationsView owner={owner} state={s} tz={timeZone()} iosNeedsInstall={isIOS() && !isStandalone()}
    onToggle={async want => { await toggle(want, owner); const now = getPushState(); return now.on === want ? fine : { ok: false, why: now.error || "It was not allowed." } }}
    onPrefs={patch => updatePrefs(patch, owner)} onTest={() => void sendTest()} />
}
export const alerts: Tab = { id: "notifications", place: "ichor", name: "Notifications", what: "What reaches you when Ichor is closed.", icon: "bell", scope: "Only this device", who: "all", items: S, now: () => { const s = getPushState(); return s.on ? `On${s.prefs.quiet ? `, quiet ${s.prefs.from} to ${s.prefs.to}` : ""}` : "Off on this device" }, View }
