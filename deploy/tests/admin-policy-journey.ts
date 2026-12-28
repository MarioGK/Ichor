import { runAdminPolicyJourney } from "../admin-policy-journey.ts"

for (const effect of ["party", "fallback"] as const) await runAdminPolicyJourney(effect)
