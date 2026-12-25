/** The picture of a God. */
import { useEffect, useId, useRef, useState, type ChangeEvent } from "react"
import type { LogoFile, Project } from "../../types.ts"
import { holds, order } from "../live.ts"
import { Icon, Sigil, size, WorkspaceLogo, workspaceSigil } from "../ui.tsx"
import { Own, Section } from "./row.tsx"
import type { Named } from "./tab.ts"

function describeLogoFile(f: LogoFile) {
  return f.w && f.h ? `${f.w} × ${f.h}, ${size(f.size)}` : size(f.size)
}

const MAX_LOGO_BYTES = 1024 * 1024

/** The picture of a God: found by itself, one of the repository, an own one, or the sigil. */
export function LogoSection({ p, s }: { p: Project; s: Named }) {
  const groupName = useId()
  const fileRef = useRef<HTMLInputElement>(null)
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState("")

  useEffect(() => {
    if (!uploading) return
    const hold = () => true
    holds.add(hold)
    return () => { holds.delete(hold) }
  }, [uploading])

  const logo = p.logo
  const pick = logo?.pick ?? "auto"
  const show = logo?.show
  const found = logo?.found
  const own = logo?.own
  const looked = logo?.mark !== undefined || logo?.at !== undefined

  const others = (logo?.list ?? []).filter(f => f.id !== found?.id || (pick === "file" && show?.id === f.id))
  if (pick === "file" && show && !others.some(f => f.id === show.id)) {
    others.unshift(show)
  }

  const choose = (nextPick: "auto" | "file" | "own" | "none", file?: string) => {
    setUploadError("")
    order("logo", { project: p.id, pick: nextPick, ...(file && { file }) })
  }

  async function onFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ""
    if (!file) return
    setUploadError("")
    if (file.size === 0) { setUploadError("That file is empty."); return }
    if (file.size > MAX_LOGO_BYTES) { setUploadError("A logo may be at most 1 MB."); return }
    setUploading(true)
    try {
      const res = await fetch(`/logo/${encodeURIComponent(p.id)}`, { method: "POST", body: file })
      if (!res.ok) {
        const data = await res.json().catch(() => null) as { wrong?: unknown } | null
        setUploadError(typeof data?.wrong === "string" && data.wrong ? data.wrong : "That picture could not be used as a logo.")
      }
    } catch {
      setUploadError("Could not reach Ichor to upload the picture. Try again.")
    } finally {
      setUploading(false)
    }
  }

  const summary = !looked
    ? "Ichor has not looked in this repository for a logo yet. Until then, the sigil stays. A choice of yours stays until you change it."
    : !found
      ? others.length
        ? "Nothing sure was found in the repository, so the sigil stays. You can choose one of the pictures below or upload your own. A choice of yours stays until you change it."
        : "Nothing sure was found in the repository, so the sigil stays. You can upload your own picture. A choice of yours stays until you change it."
      : "Ichor found a logo in the repository. A choice of yours stays until you change it."

  return <Section title="Picture"><Own s={s}><div className="logo-section">
    <p className="dim">{summary}</p>
    <div className="logo-previews" role="group" aria-label="Preview of what is shown now">
      <div className="logo-preview" data-ground="dark">
        <WorkspaceLogo projectId={p.id} logoId={show?.id} size={48} surface="dark" />
        <div><b>{p.name}</b><small>As shown in Ichor</small></div>
      </div>
    </div>

    <fieldset className="logo-choices">
      <legend>Choose a logo</legend>

      <label className="logo-choice" data-selected={pick === "auto" || undefined}>
        <input type="radio" name={groupName} value="auto" checked={pick === "auto"} onChange={() => choose("auto")} />
        <WorkspaceLogo projectId={p.id} logoId={found?.id} size={36} surface="plate" />
        <span className="logo-choice-text">
          <b>Found by itself</b>
          <small>{found ? `${found.path ?? "Repository picture"} (${describeLogoFile(found)})` : looked ? "Nothing sure found — keeps the sigil" : "Has not looked yet — keeps the sigil"}</small>
        </span>
      </label>

      {others.map(f => <label key={f.id} className="logo-choice" data-selected={(pick === "file" && show?.id === f.id) || undefined}>
        <input type="radio" name={groupName} value={`file:${f.id}`} checked={pick === "file" && show?.id === f.id} onChange={() => choose("file", f.id)} />
        <WorkspaceLogo projectId={p.id} logoId={f.id} size={36} surface="plate" />
        <span className="logo-choice-text">
          <b>{f.path ?? "Repository picture"}</b>
          <small>{describeLogoFile(f)}</small>
        </span>
      </label>)}

      <div className="logo-choice-own" data-selected={pick === "own" || undefined}>
        <label className="logo-choice logo-choice-own-radio" data-disabled={!own || undefined}>
          <input
            type="radio"
            name={groupName}
            value="own"
            checked={pick === "own"}
            disabled={!own}
            aria-label={own ? "Own picture" : "Own picture (upload a picture first)"}
            onChange={() => { if (own) choose("own") }}
          />
          {own
            ? <WorkspaceLogo projectId={p.id} logoId={own.id} size={36} surface="plate" />
            : <span className="logo-placeholder" aria-hidden="true"><Icon name="file" size={18} /></span>}
          <span className="logo-choice-text">
            <b>Own picture</b>
            <small>{own ? `Uploaded picture (${describeLogoFile(own)})` : "PNG, JPEG, WebP, GIF, ICO or SVG, at most 1 MB"}</small>
          </span>
        </label>
        <div className="logo-upload-bar">
          <input
            ref={fileRef}
            className="sr-only"
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif,image/x-icon,image/vnd.microsoft.icon,image/svg+xml,.png,.jpg,.jpeg,.webp,.gif,.ico,.svg"
            aria-label="Upload an own picture"
            onChange={e => void onFile(e)}
          />
          <button type="button" disabled={uploading} onClick={() => fileRef.current?.click()}>
            {uploading ? "Uploading…" : own ? "Replace picture" : "Upload a picture"}
          </button>
        </div>
      </div>

      <label className="logo-choice" data-selected={pick === "none" || undefined}>
        <input type="radio" name={groupName} value="none" checked={pick === "none"} onChange={() => choose("none")} />
        <Sigil kind="workspace" src={workspaceSigil(p.id)} size={36} />
        <span className="logo-choice-text">
          <b>No picture</b>
          <small>Always show the sigil</small>
        </span>
      </label>
    </fieldset>

    {uploadError && <p className="why" role="alert">{uploadError}</p>}
  </div></Own></Section>
}
