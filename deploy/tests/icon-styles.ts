import assert from "node:assert/strict"
import { iconStyles, renderIconStyles } from "../icon-styles.ts"

const css = await renderIconStyles()
assert.equal(await iconStyles.text(), css, "Run bun deploy/icon-styles.ts to refresh the scoped Tailwind CSS")
assert.doesNotMatch(css, /(?:^|\n)(?:\*|:root|html|body|svg|button)\s*[{,:]/, "Global reset leaked into icon styles")
console.log("Scoped Tailwind icon styles are current.")
