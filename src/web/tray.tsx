/** Composer attachment tray with plain progress, retry, cancel and Mark on every attached picture. */
import { useEffect, useState } from "react"
import { isDisplayableImage, type AttachFile } from "./attach.ts"
import { holds } from "./live.ts"
import { Mark } from "./mark.tsx"
import { openPicture } from "./picture.tsx"
import { Icon, size } from "./ui.tsx"

export function Tray({
  files,
  onDrop,
  onRetry,
  onAttachMarked,
}: {
  files: AttachFile[]
  onDrop: (f: AttachFile) => void
  onRetry: (f: AttachFile) => void
  onAttachMarked: (file: File) => true | string
}) {
  const [marking, setMarking] = useState<{ src: string; name: string; type: string; blob?: File } | null>(null)

  // Keep a live deploy reload from closing the drawing surface while marking an attached picture.
  useEffect(() => {
    if (!marking) return
    const hold = () => true
    holds.add(hold)
    return () => { holds.delete(hold) }
  }, [!!marking])

  if (!files.length && !marking) return null

  const canMark = (f: AttachFile) =>
    !f.error && isDisplayableImage(f.type) && !!(f.preview || f.id)

  const openMark = (f: AttachFile) => {
    const src = f.preview ?? (f.id ? `/media/${encodeURIComponent(f.id)}` : "")
    if (!src) return
    setMarking({ src, name: f.name, type: f.type, blob: f.blob })
  }

  return <>
    {files.length > 0 && <ul className="tray" aria-label="Attached">
      {files.map(f => {
        const markable = canMark(f)
        const imgSrc = !f.error && isDisplayableImage(f.type) ? (f.preview ?? (f.id ? `/media/${encodeURIComponent(f.id)}` : undefined)) : undefined
        const statusText = f.error
          ? f.error
          : !f.ready
            ? (f.label || "Waiting…")
            : f.quiet
              ? `${size(f.size)} · ${f.quiet}`
              : size(f.size)
        const busy = !f.ready && !f.error && (
          f.label === "Making the photo smaller" ||
          f.label === "Looking at the video" ||
          f.label === "Listening to the words"
        )

        const waiting = !f.ready && !f.error && f.label === "Waits for the connection, then goes on"

        return <li key={f.key} data-wrong={f.error ? true : undefined} data-busy={busy || undefined} data-wait={waiting || undefined}>
          {imgSrc ? (
            <button type="button" className="tray-thumb" aria-label={`Open ${f.name}`} onClick={() => openPicture({ src: imgSrc, name: f.name, type: f.type, blob: f.blob, onMark: onAttachMarked })}>
              <img src={imgSrc} alt="" />
            </button>
          ) : f.preview && f.type.startsWith("video/") ? (
            <video src={f.preview} muted playsInline preload="metadata" />
          ) : (
            <span className="kind"><Icon name={f.type.startsWith("audio/") ? "mic" : "file"} /></span>
          )}

          <span className="what">
            <b title={f.name}>{f.name}</b>
            <small className={f.quiet && f.ready && !f.error ? "tray-quiet" : undefined}>{statusText}</small>
          </span>

          <span className="tray-actions">
            {f.error && f.retry && f.source && (
              <button type="button" className="tray-btn" onClick={() => onRetry(f)}>Try again</button>
            )}
            {markable && (
              <button type="button" className="tray-btn" aria-label={`Mark ${f.name}`} onClick={() => openMark(f)}>Mark</button>
            )}
            <button type="button" className="icon-button tray-remove" aria-label={`Remove ${f.name}`} onClick={() => onDrop(f)}>
              <Icon name="close" size={16} />
            </button>
          </span>

          {!f.ready && !f.error && <i style={{ width: `${Math.max(4, Math.min(100, Math.round(f.part * 100)))}%` }} />}
        </li>
      })}
    </ul>}

    {marking && (
      <Mark
        src={marking.src}
        name={marking.name}
        type={marking.type}
        blob={marking.blob}
        onAttach={file => onAttachMarked(file)}
        onClose={() => setMarking(null)}
      />
    )}
  </>
}
