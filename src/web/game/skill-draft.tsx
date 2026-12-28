/**
 * Reusable private editor for turning proven work into a shared skill draft.
 * Draft creation, editing and saving stay private; only explicit acceptance of
 * the saved, reviewed revision sends { action: "accept", source, revision }.
 */
import { useCallback, useEffect, useRef, useState } from "react"
import { change, useConnectionState, useLiveStore, useMe } from "../live.ts"
import { Button, Field, Glyph, Plate, pushToast, Sheet, Skeleton, Tag } from "./kit.tsx"
import css from "./skill-draft.css" with { type: "text" }

export type SkillDraftSource = { kind: "quest"; id: string } | { kind: "hero"; id: string }
export type SkillDraftStatus = "draft" | "accepting" | "accepted"
export type SkillDraft = {
  source: SkillDraftSource
  revision: string
  name: string
  text: string
  status: SkillDraftStatus
}

type LocalUnsaved = {
  name: string
  text: string
  baseRevision?: string
}

function storageKey(ownerId: string, source: SkillDraftSource) {
  return JSON.stringify(["skill-draft", ownerId, source.kind, source.id])
}

function readLocal(key: string): LocalUnsaved | undefined {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return undefined
    const parsed = JSON.parse(raw) as Partial<LocalUnsaved>
    if (typeof parsed.name === "string" && typeof parsed.text === "string") {
      return {
        name: parsed.name,
        text: parsed.text,
        ...(typeof parsed.baseRevision === "string" ? { baseRevision: parsed.baseRevision } : {}),
      }
    }
  } catch {}
  return undefined
}

function writeLocal(key: string, value?: LocalUnsaved) {
  try {
    if (value) localStorage.setItem(key, JSON.stringify(value))
    else localStorage.removeItem(key)
  } catch {}
}

function parseDraft(output: string | undefined, source: SkillDraftSource): SkillDraft | undefined {
  if (!output) return undefined
  try {
    const raw = JSON.parse(output) as Partial<SkillDraft>
    if (
      !raw ||
      typeof raw !== "object" ||
      !raw.source ||
      raw.source.kind !== source.kind ||
      raw.source.id !== source.id ||
      typeof raw.revision !== "string" ||
      typeof raw.name !== "string" ||
      typeof raw.text !== "string" ||
      (raw.status !== "draft" && raw.status !== "accepting" && raw.status !== "accepted")
    ) {
      return undefined
    }
    return {
      source: { kind: raw.source.kind, id: raw.source.id },
      revision: raw.revision,
      name: raw.name,
      text: raw.text,
      status: raw.status,
    }
  } catch {
    return undefined
  }
}

function skillPath(name: string) {
  const clean = name.trim() || "<name>"
  return `skills/${clean}/SKILL.md`
}

function isConflictMessage(why: string) {
  return /\b(conflict|stale|revision|outdated|changed|newer)\b/i.test(why)
}

export function SkillDraftEditor({
  source,
  open,
  onClose,
}: {
  source: SkillDraftSource
  open: boolean
  onClose: () => void
}) {
  const me = useMe()
  const isTrying = Boolean(me && "trying" in me && (me as { trying?: unknown }).trying)
  const ownerId = me?.role === "owner" && !isTrying ? me.id : ""
  const connState = useConnectionState()
  const connected = connState === "open"
  const hellos = useLiveStore(s => s.hellos)

  if (!open || !ownerId) return null

  return (
    <SkillDraftSheet
      key={`${ownerId}:${source.kind}:${source.id}`}
      ownerId={ownerId}
      source={source}
      connected={connected}
      hellos={hellos}
      onClose={onClose}
    />
  )
}

function SkillDraftSheet({
  ownerId,
  source,
  connected,
  hellos,
  onClose,
}: {
  ownerId: string
  source: SkillDraftSource
  connected: boolean
  hellos: number
  onClose: () => void
}) {
  const key = storageKey(ownerId, source)
  const [saved, setSaved] = useState<SkillDraft | undefined>()
  const [draftName, setDraftName] = useState(() => readLocal(key)?.name ?? "")
  const [draftText, setDraftText] = useState(() => readLocal(key)?.text ?? "")
  const [hasLocalUnsaved, setHasLocalUnsaved] = useState(() => Boolean(readLocal(key)))
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<"open" | "save" | "cancel" | "accept" | undefined>()
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [conflict, setConflict] = useState(false)
  const [uncertainAccept, setUncertainAccept] = useState(false)

  const seqRef = useRef(0)
  const activeRef = useRef(true)
  const dirtyRef = useRef(false)
  const savedRef = useRef(saved)
  const sourceRef = useRef(source)
  const keyRef = useRef(key)
  savedRef.current = saved
  sourceRef.current = source
  keyRef.current = key

  useEffect(() => {
    activeRef.current = true
    return () => { activeRef.current = false }
  }, [])

  const isDirty = saved ? draftName !== saved.name || draftText !== saved.text : hasLocalUnsaved
  dirtyRef.current = isDirty

  const persistUnsaved = useCallback((name: string, text: string, baseRevision?: string) => {
    writeLocal(keyRef.current, { name, text, baseRevision })
    setHasLocalUnsaved(true)
  }, [])

  const clearUnsaved = useCallback(() => {
    writeLocal(keyRef.current, undefined)
    setHasLocalUnsaved(false)
  }, [])

  const runOpen = useCallback(async (opts?: { silent?: boolean; forceUseServer?: boolean }) => {
    const seq = ++seqRef.current
    const reqSource = sourceRef.current
    if (!opts?.silent) setBusy("open")
    setError("")
    const res = await change("skills.draft", { action: "open", source: reqSource })
    if (!activeRef.current || seq !== seqRef.current) return
    if (sourceRef.current.kind !== reqSource.kind || sourceRef.current.id !== reqSource.id) return

    setLoading(false)
    setBusy(undefined)

    if (!res.ok) {
      setError(res.why || "Could not open skill draft.")
      return
    }

    const next = parseDraft(res.output, reqSource)
    if (!next) {
      setError("Received an invalid skill draft reply.")
      return
    }

    const local = readLocal(keyRef.current)
    setSaved(next)

    if (next.status === "accepted") {
      setUncertainAccept(false)
      setConflict(false)
      setDraftName(next.name)
      setDraftText(next.text)
      clearUnsaved()
      setNotice("Skill accepted and shared to your library.")
      return
    }

    if (next.status === "accepting") {
      setUncertainAccept(true)
      setNotice("Acceptance is still in progress. Check status without resubmitting.")
    } else {
      setUncertainAccept(false)
    }

    if (opts?.forceUseServer) {
      setDraftName(next.name)
      setDraftText(next.text)
      setConflict(false)
      clearUnsaved()
      setNotice("Loaded the latest saved draft.")
      return
    }

    if (local && (local.name !== next.name || local.text !== next.text)) {
      setDraftName(local.name)
      setDraftText(local.text)
      setHasLocalUnsaved(true)
      if (local.baseRevision && local.baseRevision !== next.revision) {
        setConflict(true)
        setNotice("Your unsaved edits were kept. A newer saved revision exists.")
      } else {
        setNotice("Recovered your unsaved edits.")
      }
      return
    }

    if (dirtyRef.current && !opts?.forceUseServer) {
      setConflict(prev => prev || Boolean(local?.baseRevision && local.baseRevision !== next.revision))
      return
    }

    setDraftName(next.name)
    setDraftText(next.text)
    clearUnsaved()
    setConflict(false)
  }, [clearUnsaved])

  // Open on mount and check status on reconnect without resubmitting accept or clobbering edits.
  const openedHelloRef = useRef(-1)
  useEffect(() => {
    if (!connected) {
      if (savedRef.current) setLoading(false)
      return
    }
    if (openedHelloRef.current === hellos) return
    openedHelloRef.current = hellos
    void runOpen({ silent: Boolean(savedRef.current) })
  }, [connected, hellos, runOpen])

  const onNameChange = (value: string) => {
    setDraftName(value)
    setError("")
    setNotice("")
    if (saved) {
      if (value !== saved.name || draftText !== saved.text) {
        persistUnsaved(value, draftText, saved.revision)
      } else {
        clearUnsaved()
      }
    } else {
      persistUnsaved(value, draftText)
    }
  }

  const onTextChange = (value: string) => {
    setDraftText(value)
    setError("")
    setNotice("")
    if (saved) {
      if (draftName !== saved.name || value !== saved.text) {
        persistUnsaved(draftName, value, saved.revision)
      } else {
        clearUnsaved()
      }
    } else {
      persistUnsaved(draftName, value)
    }
  }

  const handleSave = async () => {
    if (busy || !saved || saved.status !== "draft") return
    const trimmedName = draftName.trim()
    if (!trimmedName) {
      setError("Enter a skill name before saving.")
      return
    }
    const seq = ++seqRef.current
    const reqSource = sourceRef.current
    const sentName = draftName
    const sentText = draftText
    setBusy("save")
    setError("")
    setNotice("")

    const res = await change("skills.draft", {
      action: "save",
      source: reqSource,
      revision: saved.revision,
      name: sentName,
      text: sentText,
    })

    if (!activeRef.current || seq !== seqRef.current) return
    if (sourceRef.current.kind !== reqSource.kind || sourceRef.current.id !== reqSource.id) return
    setBusy(undefined)

    if (!res.ok) {
      persistUnsaved(sentName, sentText, saved.revision)
      const why = res.why || "Could not save draft. Your edits were kept."
      setError(why)
      if (isConflictMessage(why)) setConflict(true)
      return
    }

    const next = parseDraft(res.output, reqSource)
    if (!next) {
      persistUnsaved(sentName, sentText, saved.revision)
      setError("Received an invalid reply after saving. Your edits were kept.")
      return
    }

    setSaved(next)
    setConflict(false)
    if (draftName === sentName && draftText === sentText) {
      setDraftName(next.name)
      setDraftText(next.text)
      clearUnsaved()
      setNotice("Saved privately. Review the full skill below before accepting.")
    } else {
      persistUnsaved(draftName, draftText, next.revision)
      setNotice("Saved an earlier version. Save again to review your latest edits.")
    }
  }

  const handleCancel = async () => {
    if (busy) return
    const seq = ++seqRef.current
    const reqSource = sourceRef.current
    setBusy("cancel")
    setError("")
    setNotice("")

    const res = await change("skills.draft", {
      action: "cancel",
      source: reqSource,
      ...(saved ? { revision: saved.revision } : {}),
    })

    if (!activeRef.current || seq !== seqRef.current) return
    if (sourceRef.current.kind !== reqSource.kind || sourceRef.current.id !== reqSource.id) return
    setBusy(undefined)

    if (!res.ok) {
      setError(res.why || "Could not cancel draft. Nothing was shared.")
      return
    }

    clearUnsaved()
    pushToast("Skill draft cancelled. Nothing was shared.", { tone: "calm" })
    onClose()
  }

  const handleAccept = async () => {
    if (busy || !saved || saved.status !== "draft" || isDirty || conflict || uncertainAccept) return
    const seq = ++seqRef.current
    const reqSource = sourceRef.current
    const reviewedRevision = saved.revision
    setBusy("accept")
    setError("")
    setNotice("")

    const res = await change("skills.draft", {
      action: "accept",
      source: reqSource,
      revision: reviewedRevision,
    })

    if (!activeRef.current || seq !== seqRef.current) return
    if (sourceRef.current.kind !== reqSource.kind || sourceRef.current.id !== reqSource.id) return
    setBusy(undefined)

    if (!res.ok) {
      if (res.offline) {
        setUncertainAccept(true)
        setError("Connection was interrupted while accepting. Check status before trying again.")
        void runOpen({ silent: true })
        return
      }
      const why = res.why || "Could not accept this revision."
      setError(why)
      if (isConflictMessage(why)) setConflict(true)
      return
    }

    const next = parseDraft(res.output, reqSource)
    if (!next) {
      setUncertainAccept(true)
      setError("Could not confirm acceptance. Check status without resubmitting.")
      return
    }

    setSaved(next)
    if (next.status === "accepting") {
      setUncertainAccept(true)
      setNotice("Acceptance is still in progress. Check status without resubmitting.")
      return
    }

    if (next.status === "accepted") {
      setUncertainAccept(false)
      setConflict(false)
      clearUnsaved()
      setNotice("Accepted and shared to your skill library.")
      pushToast("Skill accepted and shared.", { tone: "done" })
    }
  }

  const isAccepted = saved?.status === "accepted"
  const isAccepting = saved?.status === "accepting" || uncertainAccept
  const canEdit = Boolean(saved && saved.status === "draft" && !isAccepting)
  const canSave = Boolean(canEdit && connected && !busy && draftName.trim())
  const canAccept = Boolean(
    connected &&
    !busy &&
    saved &&
    saved.status === "draft" &&
    !isAccepting &&
    !isDirty &&
    !conflict &&
    saved.name.trim() &&
    saved.text.trim(),
  )
  const canCancel = Boolean(connected && !busy && saved && !isAccepted && !isAccepting)
  const returnOnly = !loading && !saved

  const previewName = saved && !isDirty ? saved.name : draftName
  const previewText = saved && !isDirty ? saved.text : draftText
  const statusTone = returnOnly
    ? error ? "bad" : "wait"
    : isAccepted ? "done" : isAccepting ? "wait" : conflict || isDirty ? "you" : "calm"
  const statusLabel = returnOnly
    ? error ? "Cannot make skill" : "Offline"
    : isAccepted
      ? "Accepted & shared"
      : isAccepting
        ? "Checking acceptance"
        : conflict
          ? "Revision changed"
          : isDirty
            ? "Unsaved changes"
            : "Private draft"

  return (
    <>
      <style>{css}</style>
      <Sheet
        open={true}
        onClose={onClose}
        title="Make skill"
        subtitle="Private draft until you accept the reviewed revision"
        tone={statusTone}
        footer={
          <div className="sd-footer">
            <div className="sd-footer-left">
              {canCancel && (
                <Button kind="quiet" disabled={Boolean(busy)} loading={busy === "cancel"} onClick={() => void handleCancel()}>
                  Cancel
                </Button>
              )}
              {isAccepting && (
                <Button kind="quiet" disabled={!connected || Boolean(busy)} loading={busy === "open"} onClick={() => void runOpen()}>
                  Check status
                </Button>
              )}
              {isAccepted && (
                <Button kind="main" onClick={onClose}>
                  Done
                </Button>
              )}
              {returnOnly && (
                <Button kind="main" onClick={onClose}>
                  {source.kind === "hero" ? "Back to Hero" : "Close"}
                </Button>
              )}
            </div>
            {canEdit && (
              <Button kind="quiet" disabled={!canSave} loading={busy === "save"} onClick={() => void handleSave()}>
                Save draft
              </Button>
            )}
            {!isAccepted && !returnOnly && (
              <Button
                kind="you"
                disabled={!canAccept}
                loading={busy === "accept"}
                onClick={() => void handleAccept()}
              >
                Accept and share
              </Button>
            )}
          </div>
        }
      >
        <div className="sd-body" data-skill-draft="" data-status={saved?.status ?? (loading ? "loading" : "error")} data-dirty={isDirty || undefined}>
          <div className="sd-meta">
            <Tag tone={statusTone} size="sm" shape={isAccepted ? "check" : "dot"}>
              {statusLabel}
            </Tag>
            {saved && <span className="sd-meta-note gk-mono">Rev {saved.revision}</span>}
          </div>

          {!connected && (
            <Plate tone="wait" cut="sm" className="sd-notice" role="status">
              <p>Ichor is offline right now. Your edits stay safe here until the connection returns.</p>
            </Plate>
          )}

          {error && (
            <Plate tone="bad" cut="sm" className="sd-notice" role="alert">
              <p>{error}</p>
              <div className="sd-notice-actions">
                {conflict && (
                  <Button kind="quiet" size="sm" disabled={!connected || Boolean(busy)} onClick={() => void runOpen({ forceUseServer: true })}>
                    Load latest saved
                  </Button>
                )}
                {(uncertainAccept || isAccepting) && (
                  <Button kind="quiet" size="sm" disabled={!connected || Boolean(busy)} onClick={() => void runOpen()}>
                    Check status
                  </Button>
                )}
              </div>
            </Plate>
          )}

          {notice && !error && (
            <Plate tone={isAccepted ? "done" : "calm"} cut="sm" className="sd-notice" role="status">
              <p>{notice}</p>
            </Plate>
          )}

          {loading && !saved ? (
            <Skeleton lines={6} />
          ) : saved ? (
            <>
              <Field
                label="Skill name"
                hint="Lowercase letters, numbers and dashes. Kept private until you accept."
              >
                <input
                  type="text"
                  name="skill-name"
                  value={draftName}
                  disabled={!canEdit || busy === "save" || busy === "accept"}
                  onChange={e => onNameChange(e.currentTarget.value)}
                  placeholder="my-reusable-skill"
                  autoComplete="off"
                  spellCheck={false}
                />
              </Field>

              <Field
                label="SKILL.md"
                hint={isDirty ? "Editing invalidates review. Save draft to review the exact text before accepting." : "Includes front matter, steps, when to use them and verification."}
              >
                <textarea
                  name="skill-text"
                  className="sd-textarea"
                  value={draftText}
                  disabled={!canEdit || busy === "save" || busy === "accept"}
                  onChange={e => onTextChange(e.currentTarget.value)}
                  rows={10}
                  spellCheck={false}
                />
              </Field>

              <Plate tone={isDirty ? "you" : "calm"} cut="sm" className="sd-preview-plate" as="section" aria-label="Exact sharing preview">
                <div className="sd-preview-head">
                  <h3 className="sd-preview-title">What will be shared</h3>
                  {isDirty && (
                    <Tag tone="you" size="sm" shape="none">Save to review</Tag>
                  )}
                </div>
                <div className="sd-facts">
                  <div className="sd-fact">
                    <span className="sd-fact-label">Saved library path</span>
                    <span className="sd-path" data-skill-path="">{skillPath(previewName)}</span>
                  </div>
                  <div className="sd-fact">
                    <span className="sd-fact-label">Audience</span>
                    <span className="sd-fact-val" data-skill-audience="">All owned and rented servers</span>
                  </div>
                </div>
                <pre className="sd-preview" data-skill-preview="" tabIndex={0} aria-label="Full SKILL.md preview">
                  {previewText || "(empty)"}
                </pre>
              </Plate>

              {isDirty && (
                <p className="sd-meta-note" role="status">
                  <Glyph name="info" size={14} /> Editing invalidates review. Save draft before accepting and sharing.
                </p>
              )}
            </>
          ) : null}
        </div>
      </Sheet>
    </>
  )
}
