/** Lazy host, calm placeholder and error fallback for the Blood Atlas. Keeps the Atlas in its own chunk. */
import { Button } from "../game/kit.tsx"
import { Component, useEffect, useState, type ComponentType, type ReactNode } from "react"
import type { Project } from "../../types.ts"

export type AtlasComponent = ComponentType<{ project: Project }>
export type AtlasLoader = () => Promise<{ default: AtlasComponent }>

let loaded: AtlasComponent | undefined
let pending: Promise<AtlasComponent> | undefined

function loadModule(load: AtlasLoader): Promise<AtlasComponent> {
  if (loaded) return Promise.resolve(loaded)
  if (!pending) {
    pending = load().then(
      mod => {
        loaded = mod.default
        pending = undefined
        return mod.default
      },
      err => {
        // Never cache a failed load so a new try loads again.
        pending = undefined
        throw err
      },
    )
  }
  return pending
}

/** Calm fallback when the Atlas chunk fails to load or throws while drawing. */
export function AtlasFallback({ projectId, onRetry }: { projectId: string; onRetry?: () => void }) {
  return <main className="atlas-fallback" role="alert">
    <div className="hello">
      <h2>The map did not load</h2>
      <p>This can happen after a new version or with a weak connection.</p>
      <div className="orders">
        <Button kind="main" type="button" className="go" onClick={() => location.reload()}>Reload</Button>
        {onRetry && <Button feelKind={false} type="button" onClick={onRetry}>Try again</Button>}
        <a className="button" href={`#w/${projectId}/chat`}>Open chat</a>
      </div>
    </div>
  </main>
}

/** Calm placeholder of the same size while the Atlas script loads the first time. */
export function AtlasPlaceholder({ project }: { project: Project }) {
  return <main className="atlas-placeholder" aria-busy="true" aria-label={`Loading ${project.name} map`}>
    <header className="bar-top">
      <div className="who">
        <h1>{project.name}</h1>
        <small>Opening the map</small>
      </div>
    </header>
  </main>
}

class AtlasErrorBoundary extends Component<
  { projectId: string; resetKey: number; onRetry: () => void; children: ReactNode },
  { broken: boolean }
> {
  override state = { broken: false }

  static getDerivedStateFromError() {
    return { broken: true }
  }

  override componentDidUpdate(prev: { projectId: string; resetKey: number }) {
    if (this.state.broken && (prev.projectId !== this.props.projectId || prev.resetKey !== this.props.resetKey)) {
      this.setState({ broken: false })
    }
  }

  override render() {
    if (this.state.broken) {
      return <AtlasFallback projectId={this.props.projectId} onRetry={this.props.onRetry} />
    }
    return this.props.children
  }
}

export function AtlasHost({ project, load }: { project: Project; load: AtlasLoader }) {
  const [comp, setComp] = useState<AtlasComponent | undefined>(() => loaded)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (comp) return
    let alive = true
    setFailed(false)
    loadModule(load).then(
      c => { if (alive) setComp(() => c) },
      () => { if (alive) setFailed(true) },
    )
    return () => { alive = false }
  }, [comp, load, attempt])

  const retry = () => {
    setFailed(false)
    setAttempt(n => n + 1)
  }

  if (failed) return <AtlasFallback projectId={project.id} onRetry={retry} />
  if (!comp) return <AtlasPlaceholder project={project} />
  const AtlasView = comp
  return <AtlasErrorBoundary projectId={project.id} resetKey={attempt} onRetry={retry}>
    <AtlasView project={project} />
  </AtlasErrorBoundary>
}
