/** Card for beta, the container running Ichor itself. Shown on the Servers page without adding beta to the worker pool. */
import type { OwnUse } from "../../own-use.ts"
import { useLive, useOwn } from "../live.ts"
import { span } from "../ui.tsx"
import { Meter, useClock } from "./kit.tsx"
import "./own-server.css"

const STALE_MS = 15_000
const MB = 1024 * 1024
const GB = 1024 * MB

export function formatBytes(bytes: number): string {
  const b = Math.max(0, Number.isFinite(bytes) ? bytes : 0)
  if (b >= GB) {
    const gb = b / GB
    return Math.abs(gb - Math.round(gb)) < 0.05 ? `${Math.round(gb)} GB` : `${gb.toFixed(1)} GB`
  }
  return `${Math.round(b / MB)} MB`
}

function formatCores(cores: number): string {
  const c = Math.max(0, Number.isFinite(cores) ? cores : 0)
  return Math.abs(c - Math.round(c)) < 0.01 ? String(Math.round(c)) : c.toFixed(1)
}

export function OwnServerCard({ own, now: propNow }: { own?: OwnUse | null; now?: number }) {
  const liveOwn = useOwn()
  /** The server that is kept for the Gods. */
  const gods = useLive().server.find(s => s.only === "gods")?.id
  const data = own !== undefined ? own : liveOwn
  const now = useClock(propNow)

  if (!data) return null

  const age = Math.max(0, now - data.at)
  const stale = age > STALE_MS
  const cpuRatio = data.busy !== undefined && data.cores > 0 ? data.busy / data.cores : 0
  const memRatio = data.maxBytes > 0 ? data.usedBytes / data.maxBytes : 0
  const cacheBytes = Math.max(0, data.usedBytes - data.fixedBytes)
  const bigCache = cacheBytes > 0 && (cacheBytes >= data.maxBytes * 0.15 || cacheBytes >= data.usedBytes * 0.3)
  const leftBytes = Math.max(0, data.maxBytes - data.fixedBytes)

  return (
    <article
      className="sv-machine sv-own"
      data-own="true"
      data-short={!stale && data.short ? "true" : undefined}
      data-stale={stale ? "true" : undefined}
    >
      <div className="sv-mhead">
        <div className="sv-mhead-left">
          <h3 className="sv-mname">
            <span>{data.name}</span>
          </h3>
          <span className="sv-own-sub">Runs Ichor itself</span>
        </div>
        <span
          className="sv-mstate"
          data-away={!stale && data.short ? "true" : undefined}
        >
          {stale ? "Numbers are old" : data.short ? "Memory short" : "Live"}
        </span>
      </div>

      {stale ? (
        <p className="sv-m-meta">
          These numbers are old (last heard {span(age)} ago).
        </p>
      ) : (
        <div className="sv-meters">
          {data.busy === undefined ? (
            <div
              className="gk-meter"
              data-tone="calm"
              data-size="sm"
              data-measuring="true"
              role="progressbar"
              aria-label="CPU is being measured"
            >
              <div className="gk-meter-head">
                <span>CPU · being measured</span>
              </div>
              <div className="gk-meter-track" />
            </div>
          ) : (
            <Meter
              label={`CPU · ${data.busy.toFixed(1)} / ${formatCores(data.cores)}`}
              value={cpuRatio}
              tone={cpuRatio > 0.85 ? "run" : "calm"}
              size="sm"
              showPercent
            />
          )}
          <Meter
            label={`Memory · ${formatBytes(data.usedBytes)} of ${formatBytes(data.maxBytes)}`}
            value={memRatio}
            tone={data.short ? "bad" : "calm"}
            size="sm"
            showPercent
          />
        </div>
      )}

      {!stale && data.short && (
        <p className="sv-m-error" role="alert">
          Ichor's memory is short: {formatBytes(leftBytes)} left. When it is full, Ichor stops and starts again.
        </p>
      )}

      {!stale && bigCache && (
        <p className="sv-m-meta">
          Includes {formatBytes(cacheBytes)} of cache, freed when needed.
        </p>
      )}

      <p className="sv-m-meta">
        {gods ? `The Gods have a machine of their own beside it: ${gods}.` : "No agents work here."} Only Ichor's own share is shown, not the whole Mac.
      </p>
    </article>
  )
}
