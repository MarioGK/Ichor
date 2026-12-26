/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { scenario } from "../trial-kit.ts"
import { runSilentBuilder } from "../trial-help.ts"

await scenario("a pause is no end: silent builder with in-between text parks uncommitted work for next try", c => runSilentBuilder(c, "text"))
