import { FLASH_ANGEL } from "../src/model-sets.ts"
import { catalogMod, serversMod, store, TRIAL_CAPABILITIES } from "./trial-kit.ts"
import { need } from "./trial-root.ts"

// Each trial runs in its own process. Supply beta's catalog and project permission
// at the transport boundary, leaving placement, Git and T3 thread calls intact.
export async function flashBeta(project: string) {
  const beta = store.get("server", "beta-gods")!
  const providers = TRIAL_CAPABILITIES.providers.map(p => p.providerInstanceId !== "opencode" ? p : {
    ...p, models: [{ id: FLASH_ANGEL.slice("opencode/".length), label: "DeepSeek V4.1 Flash" }],
  })
  const previous = serversMod.byAgent.run
  serversMod.byAgent.run = async (s, script, env, ...rest) => {
    if (env.SEARCHES) {
      const result = s.id === beta.id ? { providers } : TRIAL_CAPABILITIES
      return { ok: true, out: `@ichor-cap-begin\n${JSON.stringify({ result })}\n@ichor-cap-end`, err: "" }
    }
    if (s.id === beta.id && env.INSTANCE) {
      const enabled = env.ID === project && providers.some(p => p.providerInstanceId === env.INSTANCE)
      return { ok: true, out: enabled ? "enabled" : "disabled", err: "" }
    }
    return previous?.(s, script, env, ...rest)
  }
  const list = await catalogMod.refreshModels()
  need(list.models.find(m => m.key === FLASH_ANGEL)?.servers.some(s => s.id === beta.id && s.listed && s.can),
    "Trial beta did not list Flash")
  return beta
}
