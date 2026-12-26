import { readFileSync } from "node:fs"

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8")
export const recoveryStyle = read("./web/design/tokens.css") + read("./web/design/recovery.css")

/** Inline at delivery so the installed worker needs no cached files or network. */
export function serviceWorkerSource() {
  return read("./web/sw.js").replace("/* recovery style */", () =>
    recoveryStyle.replaceAll("\\", "\\\\").replaceAll("`", "\\`").replaceAll("${", "\\${"))
}
