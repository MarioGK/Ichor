import type { QuestEta } from "../src/status.ts"

export type PrintedEta = { id: string; eta?: QuestEta }

/** Wait for stdout before reporting what was printed, including on the last watch poll. */
export async function printWithEtas(output: string, estimates: PrintedEta[], url: string, key: string, path = "") {
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(output + "\n", error => error ? reject(error) : resolve())
  })
  const scope = path.includes("?") ? path.slice(path.indexOf("?")) : ""
  await Promise.all(estimates.map(async ({ id, eta }) => {
    if (!id || !eta?.known || !eta.text) return
    const shown = eta.presentation
    if (shown && (shown.quest !== id || (shown.middleMin === undefined && shown.upperMin === undefined))) return
    // Older servers may supply only known and text. The receiver verifies the exact full forecast.
    try {
      const response = await fetch(url + "/api/eta/seen" + scope, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "X-Ichor-CLI": "1" },
        body: JSON.stringify({ quest: id, form: "full", text: eta.text }),
        signal: AbortSignal.timeout(1_000),
        redirect: "error",
      })
      await response.body?.cancel()
    } catch {
      // A missed acknowledgement must never fail the command or retry a stale forecast.
    }
  }))
}
