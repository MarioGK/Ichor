import { mark } from "../../ui.tsx"
import { Button, Empty } from "../kit.tsx"
import type { QuestLookup } from "./use-older-quest.ts"

const icon = <img src={mark} alt="" width={40} height={40} />

/** Stands where the quest would be: on its way, not loaded, or gone. */
export function QuestMissing({ lookup = { state: "missing" }, backLabel, onBack }: {
  lookup?: QuestLookup
  backLabel: string
  onBack: () => void
}) {
  if (lookup.state === "missing") return (
    <div role="status">
      <Empty key="gone" title="This quest is gone" icon={icon}
        text="It may have been removed, belong to another workspace, or no longer be shared with you."
        action={<Button kind="main" onClick={onBack}>{backLabel}</Button>} />
    </div>
  )
  const failed = lookup.state === "failed" ? lookup : undefined
  const again = lookup.state === "loading" && lookup.again
  return (
    <div role="status">
      <Empty key="lookup" icon={icon}
        title={failed ? "This quest could not be loaded" : "Loading quest…"}
        text={!failed ? "Fetching this older quest from Ichor."
          : failed.connected ? `${failed.why} Try again in a moment.`
          : `${failed.why} The quest loads by itself when the connection is back.`}
        action={(failed || again) && (
          <Button kind="main" loading={again} onClick={failed?.retry}>{again ? "Trying again…" : "Try again"}</Button>
        )} />
    </div>
  )
}
