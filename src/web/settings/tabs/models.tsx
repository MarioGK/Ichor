import { MODEL_ITEMS, ModelSettings } from "../../model-settings.tsx"
import type { Tab } from "../tab.ts"

const said = (m = "") => m.replace(/^[^/]*\//, "").replace(/^claude-/, "").replace(/:.*/, "")
export const models: Tab = { id: "models", place: "god", name: "Models", what: "Which model does which work.", icon: "model", who: "member", items: MODEL_ITEMS, now: ({ p }) => p && `God ${said(p.models.god)}, party ${said(p.models.party)}`, View: ({ p }) => p ? <ModelSettings p={p} /> : null }
