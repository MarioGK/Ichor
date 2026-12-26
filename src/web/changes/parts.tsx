/**
 * Small shared UI parts for the changes view: forged icons and before/after image diff panels.
 */
import { useEffect, useState } from "react"
import { Button } from "../game/kit.tsx"
import { Icon, type IconName } from "../icons.tsx"
import { formatBytes } from "./helpers.ts"
import type { ChangeFile } from "./types.ts"

const SMALL_ICON_MAP: Record<
  "chev" | "folder" | "diamond" | "copy" | "check" | "up" | "down" | "close",
  IconName
> = {
  chev: "down",
  folder: "folder",
  diamond: "now",
  copy: "copy",
  check: "check",
  up: "up",
  down: "down",
  close: "close",
}

export function SmallIcon({ kind }: { kind: keyof typeof SMALL_ICON_MAP }) {
  return <Icon name={SMALL_ICON_MAP[kind]} size={14} className="chg-icon" />
}

function ImageSide({
  label,
  src,
  alt,
  emptyText,
  bytes,
}: {
  label: string
  src?: string
  alt: string
  emptyText?: string
  bytes?: number
}) {
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null)
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    setDims(null)
    setFailed(false)
  }, [src])

  const metaParts: string[] = []
  if (dims) metaParts.push(`${dims.w} × ${dims.h}`)
  if (bytes !== undefined) metaParts.push(formatBytes(bytes))

  return (
    <figure className="chg-img-pane">
      <figcaption className="chg-img-cap">
        <span className="chg-img-label">{label}</span>
        {metaParts.length > 0 && <span className="chg-img-meta">{metaParts.join(" · ")}</span>}
      </figcaption>
      {emptyText ? (
        <div className="chg-img-empty">{emptyText}</div>
      ) : failed ? (
        <div className="chg-img-empty">
          <span>Could not load this picture.</span>
          <Button
            kind="quiet"
            feelKind={false}
            type="button"
            className="quiet"
            onClick={() => {
              setFailed(false)
              setRetry(n => n + 1)
            }}
          >
            Try again
          </Button>
        </div>
      ) : (
        <div className="chg-img-frame">
          <img
            key={`${src ?? ""}:${retry}`}
            src={src}
            alt={alt}
            loading="lazy"
            decoding="async"
            onLoad={e => {
              const img = e.currentTarget
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                setDims({ w: img.naturalWidth, h: img.naturalHeight })
              }
            }}
            onError={() => setFailed(true)}
          />
        </div>
      )}
    </figure>
  )
}

export function ImageDiff({
  file,
  oldUrl,
  newUrl,
}: {
  file: ChangeFile
  oldUrl?: string
  newUrl?: string
}) {
  const isAdded = file.state === "added"
  const isDeleted = file.state === "deleted"
  return (
    <div className="chg-images">
      <ImageSide
        label="Before"
        src={isAdded ? undefined : oldUrl}
        alt={`Before: ${file.old ?? file.path}`}
        emptyText={isAdded ? "Added — there was no earlier picture." : undefined}
        bytes={isDeleted ? file.size : undefined}
      />
      <ImageSide
        label="After"
        src={isDeleted ? undefined : newUrl}
        alt={`After: ${file.path}`}
        emptyText={isDeleted ? "Deleted — this picture was removed." : undefined}
        bytes={!isDeleted ? file.size : undefined}
      />
    </div>
  )
}
