/**
 * Lazy wrappers for the diff viewer so @pierre/diffs never enters Ichor's first page.
 * Shows plain words while loading and offers a retry/reload button if loading fails.
 */
import { Component, Suspense, lazy, useState, type ComponentType, type ReactNode } from "react"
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
  DiffBlockProps,
  DiffFileProps,
  DiffListItem,
  DiffListProps,
  FileDiffMetadata,
  LoadDiffFiles,
  LoadDiffFilesResult,
  SelectedLineRange,
}

type DiffModule = typeof import("./diff.tsx")

let moduleLoader: () => Promise<DiffModule> = () => import("./diff.tsx")

/** Replaces the dynamic importer (used by tests to verify the failure recovery button). */
export function setDiffModuleLoader(loader: () => Promise<DiffModule>) {
  moduleLoader = loader
  resetLazyComponents()
}

let LazyFile = makeLazy("DiffFile")
let LazyList = makeLazy("DiffList")
let LazyBlock = makeLazy("DiffBlock")

function makeLazy<K extends "DiffFile" | "DiffList" | "DiffBlock">(name: K) {
  return lazy(() => moduleLoader().then(m => ({ default: m[name] as ComponentType<any> })))
}

function resetLazyComponents() {
  LazyFile = makeLazy("DiffFile")
  LazyList = makeLazy("DiffList")
  LazyBlock = makeLazy("DiffBlock")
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
          <button type="button" onClick={this.retry}>Try again</button>
          <button type="button" className="quiet" onClick={() => location.reload()}>Reload the page</button>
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
