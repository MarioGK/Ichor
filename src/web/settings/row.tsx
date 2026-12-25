/** One setting row: label, "?", control, honest saving state, "Back to usual" and dangerous-change confirmation. */
import { useEffect, useId, useState, type ReactNode } from "react"
import { Button, Sheet } from "../game/kit.tsx"
import { Help } from "./help.tsx"
import { settingById, type SettingId } from "./list.ts"
import { useSave, type SaveKind, type SaveOutcome, type SaveStatus } from "./save.ts"

export type SettingOption<T extends string = string> = {
  readonly value: T
  readonly label: string
  readonly tip?: string
  readonly disabled?: boolean
}

export type SettingCustomContext<T> = {
  id: string
  labelId: string
  describedById: string
  value: T
  savedValue: T
  saving: boolean
  disabled: boolean
  set: (next: T) => void
  commit: (force?: boolean) => void
  save: (next: T) => void
  confirmAndSave: (next: T) => void
}

type SettingBaseProps = {
  id: SettingId
  /** Optional override for the setting's label (defaults to list.ts `name`). */
  label?: string
  /** Optional plain note shown calmly below the control (never gold). */
  note?: ReactNode
  disabled?: boolean
  /** Plain sentence shown in a confirmation Sheet before applying a dangerous change. */
  confirm?: string
  /** Label for the confirming danger button in the Sheet (defaults to "Confirm"). */
  confirmLabel?: string
  /** Human-readable description of the usual value for "Back to usual (X)". */
  usualLabel?: string
  delayMs?: number
  savedMs?: number
  className?: string
}

export type TextSettingProps = SettingBaseProps & {
  kind: "text"
  value: string
  usual?: string
  send: (value: string) => SaveOutcome | Promise<SaveOutcome>
  confirmWhen?: (next: string, prev: string) => boolean
  placeholder?: string
  inputMode?: "text" | "email" | "url" | "search" | "numeric" | "decimal"
  maxLength?: number
  list?: string
  autoComplete?: string
}

export type LongTextSettingProps = SettingBaseProps & {
  kind: "long"
  value: string
  usual?: string
  send: (value: string) => SaveOutcome | Promise<SaveOutcome>
  confirmWhen?: (next: string, prev: string) => boolean
  placeholder?: string
  rows?: number
  maxLength?: number
}

export type NumberSettingProps = SettingBaseProps & {
  kind: "number"
  value: number
  usual?: number
  unit?: string
  min?: number
  max?: number
  step?: number
  placeholder?: string
  send: (value: number) => SaveOutcome | Promise<SaveOutcome>
  confirmWhen?: (next: number, prev: number) => boolean
}

export type TimeSettingProps = SettingBaseProps & {
  kind: "time"
  value: string
  usual?: string
  send: (value: string) => SaveOutcome | Promise<SaveOutcome>
  confirmWhen?: (next: string, prev: string) => boolean
}

export type ChoiceSettingProps<T extends string = string> = SettingBaseProps & {
  kind: "choice"
  value: T
  usual?: T
  options: readonly SettingOption<T>[]
  send: (value: T) => SaveOutcome | Promise<SaveOutcome>
  confirmWhen?: (next: T, prev: T) => boolean
}

export type ButtonsSettingProps<T extends string = string> = SettingBaseProps & {
  kind: "buttons"
  value: T
  usual?: T
  options: readonly SettingOption<T>[]
  send: (value: T) => SaveOutcome | Promise<SaveOutcome>
  confirmWhen?: (next: T, prev: T) => boolean
}

export type SwitchSettingProps = SettingBaseProps & {
  kind: "switch"
  value: boolean
  usual?: boolean
  onLabel?: string
  offLabel?: string
  send: (value: boolean) => SaveOutcome | Promise<SaveOutcome>
  confirmWhen?: (next: boolean, prev: boolean) => boolean
}

export type ManagedCustomSettingProps<T = unknown> = SettingBaseProps & {
  kind: "custom"
  value: T
  usual?: T
  saveKind?: SaveKind
  send: (value: T) => SaveOutcome | Promise<SaveOutcome>
  confirmWhen?: (next: T, prev: T) => boolean
  children: (ctx: SettingCustomContext<T>) => ReactNode
}

export type FreeCustomSettingProps = SettingBaseProps & {
  kind?: "custom"
  value?: undefined
  send?: undefined
  status?: SaveStatus
  statusLabel?: string
  why?: string
  changed?: boolean
  onRetry?: () => void
  onBack?: () => void
  children: ReactNode | ((ctx: { id: string; labelId: string; describedById: string }) => ReactNode)
}

export type SettingProps<T extends string = string> =
  | TextSettingProps
  | LongTextSettingProps
  | NumberSettingProps
  | TimeSettingProps
  | ChoiceSettingProps<T>
  | ButtonsSettingProps<T>
  | SwitchSettingProps
  | ManagedCustomSettingProps<any>
  | FreeCustomSettingProps

function formatUsual(
  usual: unknown,
  opts?: {
    usualLabel?: string
    unit?: string
    options?: readonly SettingOption<string>[]
    onLabel?: string
    offLabel?: string
  },
): string {
  if (opts?.usualLabel) return opts.usualLabel
  if (typeof usual === "boolean") return usual ? (opts?.onLabel ?? "On") : (opts?.offLabel ?? "Off")
  if (opts?.options) {
    const hit = opts.options.find(o => o.value === usual)
    if (hit) return hit.label
  }
  if (typeof usual === "number") {
    return opts?.unit ? `${usual} ${opts.unit}` : String(usual)
  }
  if (typeof usual === "string") {
    return usual === "" ? "empty" : usual
  }
  return String(usual)
}

function StatusBar({
  status,
  label,
  why,
  canRetry,
  onRetry,
  showBack,
  usualText,
  onBack,
  disabled,
}: {
  status: SaveStatus
  label: string
  why: string
  canRetry: boolean
  onRetry?: () => void
  showBack: boolean
  usualText?: string
  onBack?: () => void
  disabled?: boolean
}) {
  const hasStatus = status !== "idle" && (label || why)
  if (!hasStatus && !showBack) return null

  const text = status === "error"
    ? (why ? `Not saved: ${why}` : "Not saved")
    : label

  return (
    <div className="st-row-foot">
      {hasStatus && (
        <span
          className="st-status"
          data-status={status}
          role={status === "error" ? "alert" : "status"}
          aria-live={status === "error" ? "assertive" : "polite"}
        >
          {text}
        </span>
      )}
      {status === "error" && canRetry && onRetry && (
        <Button kind="quiet" size="sm" onClick={onRetry} disabled={disabled}>
          Try again
        </Button>
      )}
      {showBack && onBack && (
        <Button kind="quiet" size="sm" className="st-usual-btn" onClick={onBack} disabled={disabled}>
          {usualText ? `Back to usual (${usualText})` : "Back to usual"}
        </Button>
      )}
    </div>
  )
}

function ManagedSetting<T>({
  id,
  label,
  note,
  disabled = false,
  confirm,
  confirmLabel,
  usual,
  usualText,
  saveKind,
  value,
  send,
  confirmWhen,
  delayMs,
  savedMs,
  className,
  singleField,
  render,
}: {
  id: SettingId
  label: string
  note?: ReactNode
  disabled?: boolean
  confirm?: string
  confirmLabel?: string
  usual?: T
  usualText?: string
  saveKind: SaveKind
  value: T
  send: (value: T) => SaveOutcome | Promise<SaveOutcome>
  confirmWhen?: (next: T, prev: T) => boolean
  delayMs?: number
  savedMs?: number
  className?: string
  singleField: boolean
  render: (ctx: {
    fieldId: string
    labelId: string
    descId: string
    save: ReturnType<typeof useSave<T>>
    requestSave: (next: T) => void
    requestCommit: () => void
  }) => ReactNode
}) {
  const reactId = useId()
  const fieldId = `st-field-${reactId}`
  const labelId = `st-label-${reactId}`
  const descId = `st-desc-${reactId}`

  // When confirmation is required on number/time, wait for explicit commit instead of opening a sheet mid-typing.
  const effectiveKind: SaveKind = confirm && (saveKind === "number" || saveKind === "time") ? "text" : saveKind

  const save = useSave<T>({
    value,
    usual,
    kind: effectiveKind,
    delayMs,
    savedMs,
    send,
  })

  const [pendingConfirm, setPendingConfirm] = useState<{ next: T } | null>(null)

  const shouldConfirm = (next: T): boolean => {
    if (!confirm) return false
    if (confirmWhen) return confirmWhen(next, save.savedValue)
    return true
  }

  const requestSave = (next: T) => {
    if (disabled) return
    if (shouldConfirm(next)) {
      setPendingConfirm({ next })
      return
    }
    if (effectiveKind === "choice") save.set(next)
    else save.save(next)
  }

  const requestCommit = () => {
    if (disabled) return
    if (confirm && save.value !== save.savedValue && shouldConfirm(save.value)) {
      setPendingConfirm({ next: save.value })
      return
    }
    save.commit()
  }

  const cancelConfirm = () => {
    setPendingConfirm(null)
    if (effectiveKind !== "choice") save.reset()
  }

  const acceptConfirm = () => {
    if (!pendingConfirm) return
    const { next } = pendingConfirm
    setPendingConfirm(null)
    save.save(next)
  }

  return (
    <div className={`st-row${className ? ` ${className}` : ""}`} data-setting={id}>
      <div className="st-row-head">
        {singleField ? (
          <label className="st-row-label" id={labelId} htmlFor={fieldId}>{label}</label>
        ) : (
          <span className="st-row-label" id={labelId}>{label}</span>
        )}
        <Help id={id} name={label} describedById={descId} />
      </div>
      <div className="st-row-control">
        {render({ fieldId, labelId, descId, save, requestSave, requestCommit })}
      </div>
      {note && <div className="st-row-note">{note}</div>}
      <StatusBar
        status={save.status}
        label={save.label}
        why={save.why}
        canRetry={save.canRetry}
        onRetry={save.retry}
        showBack={usual !== undefined && save.changed}
        usualText={usualText}
        onBack={save.back}
        disabled={disabled || save.saving}
      />
      {confirm && (
        <Sheet
          open={pendingConfirm !== null}
          onClose={cancelConfirm}
          title={label}
          tone="bad"
          footer={
            <>
              <Button kind="quiet" onClick={cancelConfirm}>Cancel</Button>
              <Button kind="danger" asksFirst={false} onClick={acceptConfirm}>
                {confirmLabel ?? "Confirm"}
              </Button>
            </>
          }
        >
          <p className="st-confirm-text">{confirm}</p>
        </Sheet>
      )}
    </div>
  )
}

function NumberInput({
  fieldId,
  descId,
  save,
  unit,
  min,
  max,
  step,
  placeholder,
  disabled,
  requestCommit,
}: {
  fieldId: string
  descId: string
  save: ReturnType<typeof useSave<number>>
  unit?: string
  min?: number
  max?: number
  step?: number
  placeholder?: string
  disabled: boolean
  requestCommit: () => void
}) {
  const [raw, setRaw] = useState(() => String(save.value))

  useEffect(() => {
    setRaw(prev => {
      const parsed = Number(prev)
      if (prev.trim() !== "" && Number.isFinite(parsed) && parsed === save.value) return prev
      return String(save.value)
    })
  }, [save.value])

  return (
    <div className="st-num">
      <input
        id={fieldId}
        className="st-input st-num-input"
        type="number"
        inputMode="decimal"
        min={min}
        max={max}
        step={step}
        placeholder={placeholder}
        disabled={disabled}
        aria-describedby={descId}
        value={raw}
        onChange={e => {
          const nextRaw = e.target.value
          setRaw(nextRaw)
          if (nextRaw.trim() !== "") {
            const n = Number(nextRaw)
            if (Number.isFinite(n)) save.set(n)
          }
        }}
        onBlur={() => {
          if (raw.trim() === "" || !Number.isFinite(Number(raw))) {
            setRaw(String(save.savedValue))
            save.reset()
            return
          }
          requestCommit()
        }}
        onKeyDown={e => {
          if (e.key === "Enter") {
            e.preventDefault()
            requestCommit()
          } else if (e.key === "Escape") {
            e.stopPropagation()
            save.reset()
            setRaw(String(save.savedValue))
          }
        }}
      />
      {unit && <span className="st-unit">{unit}</span>}
    </div>
  )
}

/**
 * One setting row bound to `src/web/settings/list.ts`.
 * Carries `data-setting="ID"`, shows the "?" beside (never inside) the label,
 * saves honestly through `useSave`, offers "Back to usual" when changed,
 * and asks for confirmation in a kit Sheet when `confirm` is given.
 */
export function Setting<T extends string = string>(props: SettingProps<T>) {
  const def = settingById[props.id]
  const label = props.label ?? def.name
  const reactId = useId()

  if (props.kind === "text") {
    return (
      <ManagedSetting<string>
        id={props.id}
        label={label}
        note={props.note}
        disabled={props.disabled}
        confirm={props.confirm}
        confirmLabel={props.confirmLabel}
        usual={props.usual}
        usualText={props.usual !== undefined ? formatUsual(props.usual, { usualLabel: props.usualLabel }) : undefined}
        saveKind="text"
        value={props.value}
        send={props.send}
        confirmWhen={props.confirmWhen}
        delayMs={props.delayMs}
        savedMs={props.savedMs}
        className={props.className}
        singleField
        render={({ fieldId, descId, save, requestCommit }) => (
          <input
            id={fieldId}
            className="st-input"
            type="text"
            value={save.value}
            placeholder={props.placeholder}
            inputMode={props.inputMode}
            maxLength={props.maxLength}
            list={props.list}
            autoComplete={props.autoComplete}
            disabled={props.disabled}
            aria-describedby={descId}
            onChange={e => save.set(e.target.value)}
            onBlur={requestCommit}
            onKeyDown={e => {
              if (e.key === "Enter") {
                e.preventDefault()
                requestCommit()
              } else if (e.key === "Escape") {
                e.stopPropagation()
                save.reset()
              }
            }}
          />
        )}
      />
    )
  }

  if (props.kind === "long") {
    return (
      <ManagedSetting<string>
        id={props.id}
        label={label}
        note={props.note}
        disabled={props.disabled}
        confirm={props.confirm}
        confirmLabel={props.confirmLabel}
        usual={props.usual}
        usualText={props.usual !== undefined ? formatUsual(props.usual, { usualLabel: props.usualLabel }) : undefined}
        saveKind="text"
        value={props.value}
        send={props.send}
        confirmWhen={props.confirmWhen}
        delayMs={props.delayMs}
        savedMs={props.savedMs}
        className={props.className}
        singleField
        render={({ fieldId, descId, save, requestCommit }) => (
          <textarea
            id={fieldId}
            className="st-textarea"
            rows={props.rows ?? 4}
            value={save.value}
            placeholder={props.placeholder}
            maxLength={props.maxLength}
            disabled={props.disabled}
            aria-describedby={descId}
            onChange={e => save.set(e.target.value)}
            onBlur={requestCommit}
            onKeyDown={e => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault()
                requestCommit()
              } else if (e.key === "Escape") {
                e.stopPropagation()
                save.reset()
              }
            }}
          />
        )}
      />
    )
  }

  if (props.kind === "number") {
    return (
      <ManagedSetting<number>
        id={props.id}
        label={label}
        note={props.note}
        disabled={props.disabled}
        confirm={props.confirm}
        confirmLabel={props.confirmLabel}
        usual={props.usual}
        usualText={props.usual !== undefined ? formatUsual(props.usual, { usualLabel: props.usualLabel, unit: props.unit }) : undefined}
        saveKind="number"
        value={props.value}
        send={props.send}
        confirmWhen={props.confirmWhen}
        delayMs={props.delayMs}
        savedMs={props.savedMs}
        className={props.className}
        singleField
        render={({ fieldId, descId, save, requestCommit }) => (
          <NumberInput
            fieldId={fieldId}
            descId={descId}
            save={save}
            unit={props.unit}
            min={props.min}
            max={props.max}
            step={props.step}
            placeholder={props.placeholder}
            disabled={Boolean(props.disabled)}
            requestCommit={requestCommit}
          />
        )}
      />
    )
  }

  if (props.kind === "time") {
    return (
      <ManagedSetting<string>
        id={props.id}
        label={label}
        note={props.note}
        disabled={props.disabled}
        confirm={props.confirm}
        confirmLabel={props.confirmLabel}
        usual={props.usual}
        usualText={props.usual !== undefined ? formatUsual(props.usual, { usualLabel: props.usualLabel }) : undefined}
        saveKind="time"
        value={props.value}
        send={props.send}
        confirmWhen={props.confirmWhen}
        delayMs={props.delayMs}
        savedMs={props.savedMs}
        className={props.className}
        singleField
        render={({ fieldId, descId, save, requestCommit }) => (
          <input
            id={fieldId}
            className="st-input st-time-input"
            type="time"
            value={save.value}
            disabled={props.disabled}
            aria-describedby={descId}
            onChange={e => save.set(e.target.value)}
            onBlur={requestCommit}
            onKeyDown={e => {
              if (e.key === "Enter") {
                e.preventDefault()
                requestCommit()
              } else if (e.key === "Escape") {
                e.stopPropagation()
                save.reset()
              }
            }}
          />
        )}
      />
    )
  }

  if (props.kind === "choice") {
    return (
      <ManagedSetting<T>
        id={props.id}
        label={label}
        note={props.note}
        disabled={props.disabled}
        confirm={props.confirm}
        confirmLabel={props.confirmLabel}
        usual={props.usual}
        usualText={props.usual !== undefined ? formatUsual(props.usual, { usualLabel: props.usualLabel, options: props.options }) : undefined}
        saveKind="choice"
        value={props.value}
        send={props.send}
        confirmWhen={props.confirmWhen}
        delayMs={props.delayMs}
        savedMs={props.savedMs}
        className={props.className}
        singleField
        render={({ fieldId, descId, save, requestSave }) => (
          <select
            id={fieldId}
            className="st-select"
            value={save.value}
            disabled={props.disabled}
            aria-describedby={descId}
            onChange={e => requestSave(e.target.value as T)}
          >
            {props.options.map(opt => (
              <option key={opt.value} value={opt.value} disabled={opt.disabled}>
                {opt.label}
              </option>
            ))}
          </select>
        )}
      />
    )
  }

  if (props.kind === "buttons") {
    return (
      <ManagedSetting<T>
        id={props.id}
        label={label}
        note={props.note}
        disabled={props.disabled}
        confirm={props.confirm}
        confirmLabel={props.confirmLabel}
        usual={props.usual}
        usualText={props.usual !== undefined ? formatUsual(props.usual, { usualLabel: props.usualLabel, options: props.options }) : undefined}
        saveKind="choice"
        value={props.value}
        send={props.send}
        confirmWhen={props.confirmWhen}
        delayMs={props.delayMs}
        savedMs={props.savedMs}
        className={props.className}
        singleField={false}
        render={({ labelId, descId, save, requestSave }) => (
          <div className="st-choices" role="group" aria-labelledby={labelId} aria-describedby={descId}>
            {props.options.map(opt => {
              const selected = save.value === opt.value
              return (
                <Button
                  key={opt.value}
                  kind={selected ? "main" : "quiet"}
                  tip={opt.tip}
                  aria-pressed={selected}
                  disabled={props.disabled || opt.disabled}
                  onClick={() => {
                    if (!selected) requestSave(opt.value)
                  }}
                >
                  {opt.label}
                </Button>
              )
            })}
          </div>
        )}
      />
    )
  }

  if (props.kind === "switch") {
    return (
      <ManagedSetting<boolean>
        id={props.id}
        label={label}
        note={props.note}
        disabled={props.disabled}
        confirm={props.confirm}
        confirmLabel={props.confirmLabel}
        usual={props.usual}
        usualText={props.usual !== undefined ? formatUsual(props.usual, { usualLabel: props.usualLabel, onLabel: props.onLabel, offLabel: props.offLabel }) : undefined}
        saveKind="choice"
        value={props.value}
        send={props.send}
        confirmWhen={props.confirmWhen}
        delayMs={props.delayMs}
        savedMs={props.savedMs}
        className={props.className}
        singleField
        render={({ fieldId, labelId, descId, save, requestSave }) => (
          <div className="st-switch-row">
            <button
              id={fieldId}
              type="button"
              role="switch"
              className="st-switch"
              aria-checked={save.value}
              aria-labelledby={labelId}
              aria-describedby={descId}
              disabled={props.disabled}
              onClick={() => requestSave(!save.value)}
            >
              <span className="st-switch-track" aria-hidden="true">
                <span className="st-switch-thumb" />
              </span>
            </button>
            {(props.onLabel || props.offLabel) && (
              <span className="st-switch-state">
                {save.value ? (props.onLabel ?? "On") : (props.offLabel ?? "Off")}
              </span>
            )}
          </div>
        )}
      />
    )
  }

  // Managed free-form group (radio group, checkbox list, seven days, etc.)
  if (props.send) {
    const managed = props as ManagedCustomSettingProps<unknown>
    return (
      <ManagedSetting<unknown>
        id={managed.id}
        label={label}
        note={managed.note}
        disabled={managed.disabled}
        confirm={managed.confirm}
        confirmLabel={managed.confirmLabel}
        usual={managed.usual}
        usualText={managed.usual !== undefined ? formatUsual(managed.usual, { usualLabel: managed.usualLabel }) : undefined}
        saveKind={managed.saveKind ?? "choice"}
        value={managed.value}
        send={managed.send}
        confirmWhen={managed.confirmWhen}
        delayMs={managed.delayMs}
        savedMs={managed.savedMs}
        className={managed.className}
        singleField={false}
        render={({ fieldId, labelId, descId, save, requestSave }) =>
          managed.children({
            id: fieldId,
            labelId,
            describedById: descId,
            value: save.value,
            savedValue: save.savedValue,
            saving: save.saving,
            disabled: Boolean(managed.disabled),
            set: save.set,
            commit: save.commit,
            save: save.save,
            confirmAndSave: requestSave,
          })
        }
      />
    )
  }

  // Free-form unmanaged setting (action buttons, read-only tables, custom forms)
  const free = props as FreeCustomSettingProps
  const fieldId = `st-field-${reactId}`
  const labelId = `st-label-${reactId}`
  const descId = `st-desc-${reactId}`

  return (
    <div className={`st-row${free.className ? ` ${free.className}` : ""}`} data-setting={free.id}>
      <div className="st-row-head">
        <span className="st-row-label" id={labelId}>{label}</span>
        <Help id={free.id} name={label} describedById={descId} />
      </div>
      <div className="st-row-control">
        {typeof free.children === "function"
          ? free.children({ id: fieldId, labelId, describedById: descId })
          : free.children}
      </div>
      {free.note && <div className="st-row-note">{free.note}</div>}
      <StatusBar
        status={free.status ?? "idle"}
        label={free.statusLabel ?? ""}
        why={free.why ?? ""}
        canRetry={Boolean(free.onRetry)}
        onRetry={free.onRetry}
        showBack={Boolean(free.changed && free.onBack)}
        usualText={free.usualLabel}
        onBack={free.onBack}
        disabled={free.disabled}
      />
    </div>
  )
}
