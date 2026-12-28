/**
 * Lazy wrappers for the diff viewer and ChangesView so neither changes.tsx nor @pierre/diffs
 * ever enters Ichor's first page. Shows plain words while loading and offers a retry/reload button
 * if loading fails (for example when a new version of Ichor went live while the page stayed open).
 */
import { Button } from "./game/kit.tsx"
import { Component, Suspense, lazy, useState, type ComponentType, type ReactNode } from "react"
import type { ChangesViewProps } from "./changes.tsx"
import type {
  DiffBlockProps,
  DiffFileProps,
  DiffListItem,
  DiffListProps,
  FileDiffMetadata,
  LoadDiffFiles,
  LoadDiffFilesResult,
  SelectedLineRange,
} from "./diff.tsx"

export type {
  ChangesViewProps,
  DiffBlockProps,
  DiffFileProps,
  DiffListItem,
  DiffListProps,
  FileDiffMetadata,
  LoadDiffFiles,
  LoadDiffFilesResult,
  SelectedLineRange,
}

/** Small inline `+12 -3` count with tabular numbers and plain-English screen-reader text. */
export function ChangeCount({
  added,
  removed,
  className,
}: {
  added: number
  removed: number
  className?: string
}) {
  if (added <= 0 && removed <= 0) return null
  const labelParts: string[] = []
  if (added > 0) labelParts.push(`${added.toLocaleString()} ${added === 1 ? "line" : "lines"} added`)
  if (removed > 0) labelParts.push(`${removed.toLocaleString()} ${removed === 1 ? "line" : "lines"} removed`)
  return (
    <span
      className={className ? `chg-count ${className}` : "chg-count"}
      aria-label={labelParts.join(", ")}
    >
      {added > 0 && <span className="chg-add">+{added.toLocaleString()}</span>}
      {removed > 0 && <span className="chg-del">-{removed.toLocaleString()}</span>}
    </span>
  )
}

type DiffModule = typeof import("./diff.tsx")
type ChangesModule = typeof import("./changes.tsx")

let moduleLoader: () => Promise<DiffModule> = () => import("./diff.tsx")
let changesLoader: () => Promise<ChangesModule> = () => import("./changes.tsx")

/** Replaces the dynamic importer (used by tests to verify the failure recovery button). */
export function setDiffModuleLoader(loader: () => Promise<DiffModule>) {
  moduleLoader = loader
  resetLazyComponents()
}

/** Replaces the dynamic ChangesView importer (used by tests to verify stale-version recovery). */
export function setChangesModuleLoader(loader: () => Promise<ChangesModule>) {
  changesLoader = loader
  resetLazyComponents()
}

export async function highlightFence(code: string, language: string) {
  return (await moduleLoader()).highlightFence(code, language)
}

let LazyFile = makeLazy("DiffFile")
let LazyList = makeLazy("DiffList")
let LazyBlock = makeLazy("DiffBlock")
let LazyChanges = makeLazyChanges()

function makeLazy<K extends "DiffFile" | "DiffList" | "DiffBlock">(name: K) {
  return lazy(() => moduleLoader().then(m => ({ default: m[name] as ComponentType<any> })))
}

function makeLazyChanges() {
  return lazy(() => changesLoader().then(m => ({ default: m.ChangesView as ComponentType<ChangesViewProps> })))
}

function resetLazyComponents() {
  LazyFile = makeLazy("DiffFile")
  LazyList = makeLazy("DiffList")
  LazyBlock = makeLazy("DiffBlock")
  LazyChanges = makeLazyChanges()
}

class DiffBoundary extends Component<
  { children: ReactNode; onRetry: () => void },
  { failed: boolean }
> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  retry = () => {
    resetLazyComponents()
    this.setState({ failed: false })
    this.props.onRetry()
  }

  render() {
    if (!this.state.failed) return this.props.children
    return (
      <div className="boxed stack" role="alert">
        <p>Could not load the diff view. A new version of Ichor may be live.</p>
        <div className="orders">
          <Button feelKind={false} type="button" onClick={this.retry}>Try again</Button>
          <Button kind="quiet" feelKind={false} type="button" className="quiet" onClick={() => location.reload()}>Reload the page</Button>
        </div>
      </div>
    )
  }
}

function LazyWrap<P extends object>({
  pick,
  props,
  label = "Loading changes…",
}: {
  pick: () => ComponentType<P>
  props: P
  label?: string
}) {
  const [attempt, setAttempt] = useState(0)
  const Inner = pick()
  return (
    <DiffBoundary key={attempt} onRetry={() => setAttempt(n => n + 1)}>
      <Suspense fallback={<div className="boxed dim" role="status">{label}</div>}>
        <Inner {...props} />
      </Suspense>
    </DiffBoundary>
  )
}

export function DiffFile(props: DiffFileProps) {
  return <LazyWrap pick={() => LazyFile} props={props} />
}

export function DiffList(props: DiffListProps) {
  return <LazyWrap pick={() => LazyList} props={props} />
}

export function DiffBlock(props: DiffBlockProps) {
  return <LazyWrap pick={() => LazyBlock} props={props} label="Loading diff…" />
}

export function LazyChangesView(props: ChangesViewProps) {
  return <LazyWrap pick={() => LazyChanges} props={props} label="Loading changes…" />
}
