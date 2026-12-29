/** Isolated Ichor for technical-hold-page.ts. ICHOR_EMPTY starts no clock, so this runs the real task step of the held task. */
import { taskStep } from "../src/engine/part.ts"
await import("../src/main.ts")
setInterval(() => void taskStep("q103", "t11"), 250)
