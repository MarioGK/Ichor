/** All three candidate design looks, assembled for comparison and routing. */
import { look as first } from "./first/look.ts"
import { look as second } from "./second/look.ts"
import { look as third } from "./third/look.ts"
import type { Look } from "./types.ts"

export const LOOKS: readonly Look[] = [first, second, third]
