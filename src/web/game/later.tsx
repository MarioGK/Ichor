/** Pages that are not needed at once. Each is a file of its own, so that the first page stays light. */
import { Component, useEffect, useState, type ComponentType, type ReactNode } from "react"
import { shouldPrefetch } from "../net-budget.ts"
import { Button, Skeleton } from "./kit.tsx"

export type Later<P> = ComponentType<P> & { load: () => Promise<unknown> }

type BoxTag = "main" | "div"

function LaterFallback({ as: Box }: { as: BoxTag }) {
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 400)
    return () => clearTimeout(timer)
  }, [])
  return (
    <Box className="gk-later" role="status">
      {slow && <><p>Opening…</p><Skeleton lines={6} /></>}
    </Box>
  )
}

class LaterErrorBoundary extends Component<
  { as: BoxTag; failed?: boolean; onRetry: () => void; children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  override render() {
    if (!this.state.failed && !this.props.failed) return this.props.children
    const Box = this.props.as
    return (
      <Box className="gk-later" role="alert">
        <p>This page did not load. It can happen after a new version, or with a weak connection.</p>
        <div>
          <Button kind="main" onClick={this.props.onRetry}>Try again</Button>
          <Button kind="quiet" onClick={() => location.reload()}>Reload</Button>
        </div>
      </Box>
    )
  }
}

/** A page that loads when it is first shown, or before by `loadRest`. Once it is there it shows without any wait. */
export function later<P extends object>(get: () => Promise<ComponentType<P>>, as: BoxTag = "main"): Later<P> {
  let ready: ComponentType<P> | undefined, pending: Promise<ComponentType<P>> | undefined
  // A failed try is forgotten, so that the next one asks again.
  const load = () => pending ??= Promise.resolve().then(get).then(c => (ready = c), e => { pending = undefined; throw e })

  const Page = (props: P) => {
    const [round, setRound] = useState(0)
    const [loaded, setLoaded] = useState<ComponentType<P> | undefined>(() => ready)
    const [failed, setFailed] = useState(false)
    const Comp = loaded ?? ready

    // Keep the boundary in place through live updates. Paint the component as soon as
    // its import finishes, without an extra fallback delay or a second mount.
    useEffect(() => {
      if (loaded || failed) return
      if (ready) {
        setLoaded(() => ready)
        return
      }
      let active = true
      load().then(
        c => { if (active) setLoaded(() => c) },
        () => { if (active) setFailed(true) },
      )
      return () => { active = false }
    }, [loaded, failed, round])

    const retry = () => {
      setFailed(false)
      setRound(n => n + 1)
    }
    return (
      <LaterErrorBoundary key={round} as={as} failed={failed} onRetry={retry}>
        {Comp ? <Comp {...props} /> : <LaterFallback as={as} />}
      </LaterErrorBoundary>
    )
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

/** Fetches the other pages one after the other while nothing else is to do. Skipped on constrained/mobile-unknown/hidden/save-data connections. */
export function loadRest(pages: readonly { load: () => Promise<unknown> }[]): () => void {
  if (!shouldPrefetch()) return () => {}
  let stop = false
  const idle = (f: () => void) => typeof requestIdleCallback === "function" ? requestIdleCallback(f, { timeout: 2000 }) : setTimeout(f, 200)
  const next = (i: number) => {
    const p = pages[i]
    if (!p || stop || !shouldPrefetch()) return
    idle(() => {
      if (stop || !shouldPrefetch()) return
      p.load().catch(() => {}).then(() => next(i + 1))
    })
  }
  const wait = setTimeout(() => next(0), 600)
  return () => { stop = true; clearTimeout(wait) }
}
