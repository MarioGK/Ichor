import { FLASH_ANGEL } from "../../../model-sets.ts"
/** The "Teach" settings tabs: model rule cards, live "Try it", and (for one God) the earlier routing words kept unchanged. */
import { Button } from "../../game/kit.tsx"
import { useMemo, useState } from "react"
import { missing } from "../../../model-sets.ts"
import { label, splitModel } from "../../../model-words.ts"
import { hide } from "../../../secret.ts"
import { rulesFor } from "../../../teach.ts"
import type { Project, Tier } from "../../../types.ts"
import { change } from "../../live.ts"
import { joinWords, useModels, type ModelsHook } from "../../models.tsx"
import { TeachCards } from "../../teach/cards.tsx"
import { TeachTry } from "../../teach/try.tsx"
import { Own, Section, Text } from "../row.tsx"
import { items, type Tab, type ViewProps } from "../tab.ts"

const MAX_ALLOWED = 20

const CARDS = {
  name: "Model rules",
  what: "Which model to use for each kind of work, with your own examples.",
  help: "The God and the Leaders read these rules and pick matching models for each part. They hold for all Gods unless a God has its own.",
  words: "neon astra opus sonnet deepseek which model rules examples routing",
}

const TRY = {
  name: "Try it",
  what: "Test a made-up wish to see which model would take each part.",
  help: "Nothing is started or changed. You see which model and which rule would match each part of the wish.",
  words: "test preview try wish routing model rules",
}

export const TEACH_ALL_ITEMS = items({
  cards: CARDS,
  try: TRY,
})

export const TEACH_GOD_ITEMS = items({
  cards: CARDS,
  words: {
    name: "Your earlier words",
    what: "What you wrote about models before. The God still reads it.",
    help: "The model cards above count more when both talk about the same work. You can keep, edit or clear this text at any time.",
    words: "routing instructions rules which model for what text",
    who: "owner",
  },
  try: TRY,
})

export function EarlierWords({ p, catalog }: { p: Project; catalog?: ModelsHook }) {
  const fetched = useModels()
  const cat = catalog ?? fetched
  const [allowTiers, setAllowTiers] = useState<{ party: boolean; judge: boolean; helper: boolean }>({
    party: true,
    judge: false,
    helper: false,
  })
  const [why, setWhy] = useState("")

  const routingText = p.routing ?? ""
  const partyModels = useMemo(
    () => [p.models.party, ...(p.allowed?.party ?? [])].filter((x): x is string => !!x),
    [p.models.party, p.allowed?.party],
  )
  const missingSpecs = useMemo(
    () => missing(routingText, cat.models, partyModels),
    [routingText, cat.models, partyModels],
  )
  const missingNames = useMemo(
    () => missingSpecs.map(spec => {
      const k = splitModel(spec).key
      return cat.models.find(m => m.key === k)?.name || label(k, cat.models) || k
    }),
    [missingSpecs, cat.models],
  )

  const allowMissing = async () => {
    if (!missingSpecs.length) return
    const chosenTiers: Tier[] = []
    if (allowTiers.party) chosenTiers.push("party")
    if (allowTiers.judge && p.models.judge !== FLASH_ANGEL) chosenTiers.push("judge")
    if (allowTiers.helper) chosenTiers.push("helper")
    if (!chosenTiers.length) return

    const nextAllowed: Partial<Record<Tier, string[]>> = {}
    for (const tier of chosenTiers) {
      const cur = [...(p.allowed?.[tier] ?? [])]
      const haveKeys = new Set([p.models[tier], ...cur].filter((x): x is string => !!x).map(x => splitModel(x).key))
      for (const spec of missingSpecs) {
        const key = splitModel(spec).key
        if (!haveKeys.has(key) && cur.length < MAX_ALLOWED) {
          cur.push(spec)
          haveKeys.add(key)
        }
      }
      nextAllowed[tier] = cur
    }
    const a = await change("project", { id: p.id, allowed: nextAllowed })
    setWhy(a.ok ? "" : a.why)
  }

  const anyTierTicked = allowTiers.party || allowTiers.judge || allowTiers.helper

  return <Text
    s={TEACH_GOD_ITEMS.words}
    value={routingText}
    lines={4}
    max={2000}
    placeholder="Extra notes about models, if you need any."
    save={routing => change("project", { id: p.id, routing: hide(routing) })}
  >
    {!routingText.trim() && <p className="dim">The cards above are enough, though you can still write extra words here.</p>}
    {why && <p className="st-note" data-bad="" role="alert">Not saved. {why}</p>}
    {missingSpecs.length > 0 && <div className="notice ms-missing" role="region" aria-label="Models named in your text">
      <p>
        Your text names {joinWords(missingNames)}, which {missingNames.length === 1 ? "is" : "are"} not allowed yet.
      </p>
      <div className="ms-missing-tiers">
        <label className="check">
          <input
            type="checkbox"
            checked={allowTiers.party}
            onChange={e => setAllowTiers(prev => ({ ...prev, party: e.target.checked }))}
          />
          Party
        </label>
        {p.models.judge !== FLASH_ANGEL && <label className="check">
          <input
            type="checkbox"
            checked={allowTiers.judge}
            onChange={e => setAllowTiers(prev => ({ ...prev, judge: e.target.checked }))}
          />
          Angel
        </label>}
        <label className="check">
          <input
            type="checkbox"
            checked={allowTiers.helper}
            onChange={e => setAllowTiers(prev => ({ ...prev, helper: e.target.checked }))}
          />
          Helpers
        </label>
      </div>
      <div className="orders">
        <Button kind="main" type="button" className="go" disabled={!anyTierTicked} onClick={() => void allowMissing()}>
          {missingSpecs.length === 1 ? "Allow it" : "Allow them"}
        </Button>
      </div>
    </div>}
  </Text>
}

function TeachAll() {
  return <>
    <Section wide><Own s={TEACH_ALL_ITEMS.cards}><TeachCards /></Own></Section>
    <Section wide><Own s={TEACH_ALL_ITEMS.try}><TeachTry /></Own></Section>
  </>
}

function TeachGod({ p }: ViewProps) {
  if (!p) return null
  return <>
    <Section wide><Own s={TEACH_GOD_ITEMS.cards}><TeachCards p={p} /></Own></Section>
    <Section wide><Own s={TEACH_GOD_ITEMS.try}><TeachTry p={p} /></Own></Section>
    <Section wide><EarlierWords p={p} /></Section>
  </>
}

export const teach: Tab = {
  id: "teach",
  place: "ichor",
  name: "Teach models",
  what: "Set which models handle different kinds of work.",
  icon: "tune",
  who: "owner",
  items: TEACH_ALL_ITEMS,
  now: ({ live }) => {
    const n = rulesFor(undefined, live.settings.find(s => s.id === "main")).length
    return `${n} ${n === 1 ? "rule" : "rules"}`
  },
  View: TeachAll,
}

export const teachHere: Tab = {
  id: "teach",
  place: "god",
  name: "Teach models",
  what: "Set which models handle work for this God.",
  icon: "tune",
  who: "owner",
  items: TEACH_GOD_ITEMS,
  now: ({ p }) => p ? (p.teach?.length ? "Own rules" : "As for all Gods") : undefined,
  View: TeachGod,
}
