import { needsLabel, type ScopeCounts } from "../counts.ts"
import { CountUp } from "./kit.tsx"

/** Keep each number beside its label, including when a narrow rail wraps. */
export function NavigationCounts({ counts, surface }: {
  counts: Pick<ScopeCounts, "needsYou" | "running" | "waiting">
  surface: "menu" | "row" | "header" | "directory"
}) {
  const { needsYou, running, waiting } = counts
  const badge = surface === "row" ? "mn-badge" : surface === "directory" ? "wd-god-badge" : undefined
  const number = (value: number) => surface === "directory" ? <CountUp value={value} /> : value
  return <>
    {needsYou > 0 && <span className={surface === "header" ? "wd-head-gold" : undefined} data-tone="you">
      {badge ? <>
        <span className={badge} data-tone="you" role="img" aria-label={needsLabel(needsYou)}>{number(needsYou)}</span>
        {" "}<span aria-hidden="true">{needsYou === 1 ? "needs you" : "need you"}</span>
      </> : needsLabel(needsYou)}
    </span>}
    {running > 0 && <span className={surface === "header" ? "wd-head-live" : undefined} data-tone="run">{number(running)} running</span>}
    {waiting > 0 && <span>{number(waiting)} waiting</span>}
  </>
}
