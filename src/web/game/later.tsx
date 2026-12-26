/** Pages that are not needed at once. Each is a file of its own, so that the first page stays light. */
import { useEffect, useState, type ComponentType } from "react"
import { Button, Skeleton } from "./kit.tsx"

export type Later<P> = ComponentType<P> & { load: () => Promise<unknown> }

/** A page that loads when it is first shown, or before by `loadRest`. Once it is there it shows without any wait. */
export function later<P extends object>(get: () => Promise<ComponentType<P>>, as: "main" | "div" = "main"): Later<P> {
  let ready: ComponentType<P> | undefined, pending: Promise<unknown> | undefined
  // A failed try is forgotten, so that the next one asks again.
  const load = () => pending ??= get().then(c => { ready = c }, e => { pending = undefined; throw e })
  const Page = (props: P) => {
    const [state, setState] = useState<"wait" | "slow" | "failed">("wait")
    const [round, setRound] = useState(0)
    const missing = !ready
    useEffect(() => {
      if (!missing) return
      let here = true
      const slow = setTimeout(() => { if (here) setState("slow") }, 400)
      load().then(() => { if (here) setRound(n => n + 1) }, () => { if (here) setState("failed") }).finally(() => clearTimeout(slow))
      return () => { here = false; clearTimeout(slow) }
    }, [missing, round])
    if (ready) { const C = ready; return <C {...props} /> }
    const Box = as
    return <Box className="gk-later" role={state === "failed" ? "alert" : "status"}>
      {state === "slow" && <><p>Opening…</p><Skeleton lines={6} /></>}
      {state === "failed" && <>
        <p>This page did not load. It can happen after a new version, or with a weak connection.</p>
        <div>
          <Button kind="main" onClick={() => { setState("wait"); setRound(n => n + 1) }}>Try again</Button>
          <Button kind="quiet" onClick={() => location.reload()}>Reload</Button>
        </div>
      </>}
    </Box>
  }
  return Object.assign(Page, { load })
}

/** A part that lies over the page. It shows nothing until its file is there, and tries again with the next connection. */
export function quiet<P extends object>(get: () => Promise<ComponentType<P>>): Later<P> {
  let ready: ComponentType<P> | undefined, pending: Promise<unknown> | undefined
  const load = () => pending ??= get().then(c => { ready = c }, e => { pending = undefined; throw e })
  const Part = (props: P) => {
    const [, setRound] = useState(0)
    useEffect(() => {
      let here = true
      const fetch = () => { if (!ready) load().then(() => { if (here) setRound(n => n + 1) }, () => {}) }
      fetch()
      addEventListener("online", fetch)
      return () => { here = false; removeEventListener("online", fetch) }
    }, [])
    if (!ready) return null
    const C = ready
    return <C {...props} />
  }
  return Object.assign(Part, { load })
}

/** Fetches the other pages one after the other while nothing else is to do. Not when somebody saves data. */
export function loadRest(pages: readonly { load: () => Promise<unknown> }[]): () => void {
  if ((navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData) return () => {}
  let stop = false
  const idle = (f: () => void) => typeof requestIdleCallback === "function" ? requestIdleCallback(f, { timeout: 2000 }) : setTimeout(f, 200)
  const next = (i: number) => { const p = pages[i]; if (p && !stop) idle(() => { p.load().catch(() => {}).then(() => next(i + 1)) }) }
  const wait = setTimeout(() => next(0), 600)
  return () => { stop = true; clearTimeout(wait) }
}
