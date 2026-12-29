/** The owner's dictionary loads only in Voice. Unsubmitted edits stay in this tab's memory. */
import { useState, type FormEvent } from "react"
import { looksSecret } from "../../secret.ts"
import { fold, type Word } from "../../words.ts"
import { Button, Dialog, Field } from "../game/kit.tsx"
import { change, useLiveSlice, useOwner, type Answer } from "../live.ts"
import { injectStyleOnce } from "../style-once.ts"
import { Icon } from "../ui.tsx"
import { Own, Section } from "./row.tsx"
import { VOICE as S } from "./tabs/voice.tsx"
import { Unfinished, useUnfinished } from "./unfinished.tsx"
import css from "./voice-page.css" with { type: "text" }

injectStyleOnce("voice-page", css)

type Draft = { word: string; heard: string }
type Edit = Draft & { previous: Word }
const blank: Draft = { word: "", heard: "" }
const literal = { autoComplete: "off", autoCorrect: "off", autoCapitalize: "off", spellCheck: false }

function alternatives(heard: string[], query: string) {
  if (heard.length <= 2) return heard.join(", ")
  const match = query && heard.find(h => fold(h).includes(query))
  return `${match || heard[0]} and ${heard.length - 1} more`
}

function Dictionary({ words }: { words: Word[] }) {
  const [draft, setDraft] = useUnfinished<Draft | undefined>("editing:add", undefined)
  const [edit, setEdit] = useUnfinished<Edit | undefined>("editing:word", undefined)
  const [busy, setBusy] = useUnfinished<"add" | "edit" | "remove" | undefined>("pending", undefined)
  const [error, setError] = useUnfinished("error", "")
  const [status, setStatus] = useUnfinished("status", "")
  const [remove, setRemove] = useState<Word>()
  const [search, setSearch] = useState("")
  const query = fold(search)
  const shown = query ? words.filter(w => [w.word, ...w.heard].some(s => fold(s).includes(query))) : words

  function reset() {
    setError("")
    setStatus("")
  }
  function close() {
    if (busy) return
    reset()
    setEdit(undefined)
    setRemove(undefined)
  }

  async function submit(action: "add" | "edit" | "remove", send: () => Promise<Answer>, message: string) {
    if (busy) return
    reset()
    setBusy(action)
    const answer = await send()
    setBusy(undefined)
    if (!answer.ok) return setError(answer.offline ? "No reply. Check the saved list when you reconnect, then try again." : answer.why)
    if (action === "add") {
      setDraft(undefined)
      setSearch("")
    }
    setEdit(undefined)
    setRemove(undefined)
    setStatus(message)
  }

  function form(editing?: Edit) {
    const fields = editing ?? draft ?? blank
    const word = fields.word.trim()
    const existing = words.find(w => fold(w.word) === fold(word))
    const full = words.length >= 200 && !existing && !editing
    const kind = editing ? "edit" : "add"
    const update = (next: Partial<Draft>) => {
      reset()
      const value = { ...fields, ...next }
      if (editing) setEdit({ ...editing, ...next })
      else setDraft(value.word || value.heard ? value : undefined)
    }
    const save = (e: FormEvent) => {
      e.preventDefault()
      if (busy || full) return
      if (!fold(word)) return setError("Enter a spelling to save.")
      const heard = editing && fields.heard === editing.previous.heard.join(", ") ? editing.previous.heard
        : fields.heard.split(/[,;\n]+/).map(part => part.trim()).filter(Boolean)
      if (looksSecret(word) || looksSecret(fields.heard) || heard.some(looksSecret))
        return setError("Keep passwords and keys out of the dictionary.")
      if (heard.length > 20 || heard.some(h => h.length > 80))
        return setError("Use up to 20 alternatives, each 80 characters or fewer.")
      if (editing) {
        const previous = editing.previous
        if (existing && fold(previous.word) !== fold(existing.word)) return setError("That spelling is already saved.")
        return submit(kind, () => change("word", { word, heard, was: previous.word, expected: previous, replace: true }), "Changes saved.")
      }
      if (existing && !heard.some(h => fold(h) !== fold(word) && !existing.heard.some(a => fold(a) === fold(h))))
        return setError("That spelling is already saved. Edit the entry or add a new alternative.")
      return submit(kind, () => change("word.add", { word, heard, expected: existing ?? null }), existing ? "Alternatives saved." : "Word added.")
    }
    return <form className={`voice-form voice-word-${kind}`} onSubmit={save}>
      <Field label="Correct spelling">
        <input {...literal} value={fields.word} maxLength={80} required placeholder="VelaNova"
          disabled={!!busy} onChange={e => update({ word: e.target.value })} />
      </Field>
      <Field label="Heard as (optional)" hint="Separate alternatives with commas.">
        {editing ? <textarea {...literal} value={fields.heard} rows={editing.previous.heard.length > 2 ? 4 : 2}
          disabled={!!busy} onChange={e => update({ heard: e.target.value })} />
          : <input {...literal} value={fields.heard} placeholder="vela nova, villa nova"
            disabled={!!busy} onChange={e => update({ heard: e.target.value })} />}
      </Field>
      {full && <p className="voice-note">You’ve saved 200 words. Remove one before adding another.</p>}
      {error && !remove && !!editing === !!edit && <p role="alert">{error}</p>}
      <div className="voice-form-actions">
        {editing && <Button disabled={!!busy} onClick={close}>Cancel</Button>}
        <Button full={!editing} kind="main" className="go" type="submit" disabled={!!busy || full} loading={busy === kind}
          icon={<Icon name={editing ? "check" : "plus"} size={16} />}>
          {editing ? "Save changes" : existing ? "Add alternatives" : "Add word"}
        </Button>
      </div>
      {!editing && status && <p role="status" className="voice-note">{status}</p>}
    </form>
  }

  return <Section who="owner" wide><Own s={S.words} side={<span className="voice-count">{words.length} / 200</span>}>
    <div className="voice-words-block">
      <div className="voice-entry">
        {form()}
        {words.length < 200 && <div className="voice-chat-hint">
          <Icon name="chat" size={18} />
          <div><b>Ask your God in private chat</b>
            <p>“Add VelaNova to my voice dictionary.”</p>
          </div>
        </div>}
      </div>
      <div className="voice-saved">
        <h4>Saved words</h4>
        {words.length > 0 && <div className="voice-search">
          <Icon name="search" size={17} />
          <input {...literal} aria-label="Search saved words and alternatives" placeholder="Search words or alternatives"
            inputMode="search" value={search} onChange={e => setSearch(e.target.value)} />
          {search && <Button aria-label="Clear search" icon={<Icon name="close" size={16} />} onClick={() => setSearch("")}>{null}</Button>}
        </div>}
        {shown.length > 0 ? <ul className="voice-words-list">
          {shown.map(w => <li className="voice-word-row" key={w.word}>
            <div className="voice-word-text">
              <b>{w.word}</b>
              {!!w.heard.length && <small>Heard as {alternatives(w.heard, query)}</small>}
            </div>
            <Button disabled={!!busy} aria-label={`Edit ${w.word}`} title="Edit" icon={<Icon name="edit" size={18} />}
              onClick={() => { reset(); setEdit({ word: w.word, heard: w.heard.join(", "), previous: w }) }}>{null}</Button>
            <Button disabled={!!busy} aria-label={`Remove ${w.word}`} title="Remove" icon={<Icon name="trash" size={18} />}
              onClick={() => { reset(); setRemove(w) }}>{null}</Button>
          </li>)}
        </ul> : <p className="voice-note" role="status">{words.length ? "No matching words. Try another spelling." : "Your first saved word will appear here."}</p>}
      </div>
    </div>
    {edit && <Dialog open title="Edit word" onClose={close}>{form(edit)}</Dialog>}
    {remove && <Dialog open title="Remove word?" onClose={close} footer={<div className="voice-form-actions">
      <Button disabled={!!busy} onClick={close}>Cancel</Button>
      <Button kind="danger" disabled={!!busy} loading={busy === "remove"} asksFirst={false}
        onClick={() => void submit("remove", () => change("word.gone", { word: remove.word, expected: remove }), "Word removed.")}>Remove word</Button>
    </div>}>
      <div className="voice-remove">
        <p>Remove <b>{remove.word}</b>{remove.heard.length ? " and its alternatives" : ""} from dictation for all your Gods?</p>
        {error && <p role="alert">{error}</p>}
      </div>
    </Dialog>}
  </Own></Section>
}

export function VoicePage() {
  const owner = useOwner()
  const { account, words, speech } = useLiveSlice(s => ({
    account: s.me?.id, words: s.settings.find(x => x.id === "main")?.words, speech: s.speech,
  }))
  if (!owner || !speech) return null
  return <Unfinished key={account} scope="voice"><Dictionary words={words ?? []} /></Unfinished>
}
