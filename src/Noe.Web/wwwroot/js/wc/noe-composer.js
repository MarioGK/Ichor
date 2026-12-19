import { postCommand } from "../noe-nav.js";
import { uuidv7 } from "../noe-uuid.js";

const DEFAULT_UPLOAD_URL = "/api/uploads";
const DRAFT_DEBOUNCE_MS = 250;
const TYPING_THROTTLE_MS = 3000;
const TYPING_IDLE_MS = 5000;
const TYPING_DEBOUNCE_MS = 250;
const MAX_TEXTAREA_HEIGHT = 240;

const DEFAULT_SLASH_COMMANDS = [
  { name: "help", description: "Show available commands and shortcuts" },
  { name: "status", description: "Show current thread and bot status" },
  { name: "aside", description: "Toggle human-only aside mode (does not wake the bot)" },
  { name: "compact", description: "Compact thread context into a handoff summary" },
  { name: "review", description: "Request a review pass on current changes" },
  { name: "diff", description: "Open the diff pane for the latest round" },
  { name: "terminal", description: "Open a sandbox PTY terminal" },
  { name: "swarm", description: "Inspect active subagent swarm progress" },
  { name: "settle", description: "Settle and close the current thread" },
  { name: "archive", description: "Archive this thread" },
  { name: "clear", description: "Clear the current composer draft" },
];

const DELIVERY_MODES = new Set(["steer", "interrupt", "queue", "queued", "send"]);

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isEditableEventTarget(event) {
  const path = typeof event.composedPath === "function" ? event.composedPath() : [event.target];
  for (const node of path) {
    if (!node || typeof node !== "object") continue;
    if (node.isContentEditable) return true;
    const tag = typeof node.tagName === "string" ? node.tagName.toUpperCase() : "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  }
  return false;
}

function safeStorageGet(key) {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function safeStorageSet(key, value) {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    // Storage may be unavailable or full in private contexts.
  }
}

function safeStorageRemove(key) {
  try {
    globalThis.localStorage?.removeItem(key);
  } catch {
    // Ignore storage removal errors.
  }
}

const STYLES = `
:host {
  display: block;
  position: relative;
  font-family: var(--noe-font-sans, "Instrument Sans", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif);
  font-size: var(--noe-text-md, 0.875rem);
  color: var(--noe-text, #ededed);
  box-sizing: border-box;
}

*, *::before, *::after {
  box-sizing: border-box;
}

.composer-shell {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: var(--noe-space-2, 8px);
  width: 100%;
  max-width: var(--noe-chat-max, 820px);
  margin: 0 auto;
}

.queued-row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--noe-space-1, 4px);
}

.queued-row[hidden],
.attachments-row[hidden],
.error-banner[hidden],
.popup[hidden],
.drop-overlay[hidden] {
  display: none;
}

.queued-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 4px 8px;
  border-radius: var(--noe-radius-pill, 999px);
  background: var(--noe-surface-2, #101010);
  border: 1px solid var(--noe-border-strong, #2a2a2a);
  font-size: var(--noe-text-xs, 0.75rem);
  color: var(--noe-text, #ededed);
}

.queued-pill.is-aside {
  border-style: dashed;
  color: var(--noe-text-muted, #9a9a9a);
}

.queued-pill-badge {
  color: var(--noe-status-waiting, #f5a524);
  font-weight: 600;
  text-transform: uppercase;
  font-size: 0.65rem;
  letter-spacing: 0.04em;
}

.queued-pill.is-aside .queued-pill-badge {
  color: var(--noe-text-muted, #9a9a9a);
}

.queued-pill-text {
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.queued-pill-error {
  color: var(--noe-status-failed, #ff4f5e);
  font-size: 0.65rem;
}

.pill-btn {
  appearance: none;
  border: 1px solid var(--noe-border, #1f1f1f);
  background: var(--noe-surface-3, #161616);
  color: var(--noe-text-muted, #9a9a9a);
  border-radius: var(--noe-radius-pill, 999px);
  font: inherit;
  font-size: 0.6875rem;
  padding: 2px 7px;
  cursor: pointer;
  transition: color var(--noe-dur-fast, 120ms) var(--noe-ease, ease),
              border-color var(--noe-dur-fast, 120ms) var(--noe-ease, ease),
              background var(--noe-dur-fast, 120ms) var(--noe-ease, ease);
}

.pill-btn:hover {
  color: var(--noe-text, #ededed);
  border-color: var(--noe-border-strong, #2a2a2a);
}

.pill-btn.primary {
  color: var(--noe-action, #3d9cff);
  border-color: color-mix(in oklab, var(--noe-action, #3d9cff) 45%, transparent);
}

.pill-btn.danger:hover {
  color: var(--noe-status-failed, #ff4f5e);
  border-color: color-mix(in oklab, var(--noe-status-failed, #ff4f5e) 45%, transparent);
}

.box {
  position: relative;
  display: flex;
  flex-direction: column;
  background: var(--noe-surface-2, #101010);
  border: 1px solid var(--noe-border, #1f1f1f);
  border-radius: var(--noe-radius-md, 10px);
  transition: border-color var(--noe-dur-fast, 120ms) var(--noe-ease, ease),
              background var(--noe-dur-fast, 120ms) var(--noe-ease, ease);
}

.box.is-aside {
  background: var(--noe-surface-1, #080808);
  border-style: dashed;
  border-color: var(--noe-border-strong, #2a2a2a);
}

.box:focus-within {
  border-color: var(--noe-action, #3d9cff);
}

.box.is-dragover {
  border-color: var(--noe-action, #3d9cff);
  background: color-mix(in oklab, var(--noe-action, #3d9cff) 8%, var(--noe-surface-2, #101010));
}

.drop-overlay {
  position: absolute;
  inset: 0;
  z-index: 5;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--noe-radius-md, 10px);
  background: color-mix(in oklab, var(--noe-bg, #000000) 80%, transparent);
  color: var(--noe-action, #3d9cff);
  font-size: var(--noe-text-sm, 0.8125rem);
  font-weight: 600;
  pointer-events: none;
}

.aside-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--noe-space-2, 8px);
  padding: 5px var(--noe-space-3, 12px);
  border-bottom: 1px dashed var(--noe-border, #1f1f1f);
  font-size: var(--noe-text-xs, 0.75rem);
  color: var(--noe-text-muted, #9a9a9a);
}

.aside-banner[hidden] {
  display: none;
}

.attachments-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: var(--noe-space-2, 8px) var(--noe-space-3, 12px) 0;
}

.attachment-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 8px;
  border-radius: var(--noe-radius-sm, 6px);
  background: var(--noe-surface-3, #161616);
  border: 1px solid var(--noe-border, #1f1f1f);
  font-size: var(--noe-text-xs, 0.75rem);
  color: var(--noe-text, #ededed);
  max-width: 240px;
}

.attachment-chip.is-error {
  border-color: color-mix(in oklab, var(--noe-status-failed, #ff4f5e) 60%, transparent);
  color: var(--noe-status-failed, #ff4f5e);
}

.attachment-chip.is-uploading {
  color: var(--noe-text-muted, #9a9a9a);
}

.attachment-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.attachment-meta {
  color: var(--noe-text-faint, #5c5c5c);
  flex-shrink: 0;
}

.attachment-remove {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--noe-text-muted, #9a9a9a);
  cursor: pointer;
  padding: 0 2px;
  font: inherit;
  line-height: 1;
}

.attachment-remove:hover {
  color: var(--noe-text, #ededed);
}

textarea.input {
  width: 100%;
  min-height: 44px;
  max-height: ${MAX_TEXTAREA_HEIGHT}px;
  padding: 10px var(--noe-space-3, 12px) 6px;
  border: 0;
  outline: none;
  resize: none;
  background: transparent;
  color: var(--noe-text, #ededed);
  font-family: inherit;
  font-size: var(--noe-text-md, 0.875rem);
  line-height: var(--noe-leading, 1.55);
  overflow-y: auto;
}

textarea.input::placeholder {
  color: var(--noe-text-faint, #5c5c5c);
}

textarea.input:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--noe-space-2, 8px);
  padding: 6px var(--noe-space-2, 8px) 8px var(--noe-space-3, 12px);
  flex-wrap: wrap;
}

.toolbar-left,
.toolbar-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.tool-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 9px;
  border-radius: var(--noe-radius-sm, 6px);
  border: 1px solid var(--noe-border, #1f1f1f);
  background: var(--noe-surface-1, #080808);
  color: var(--noe-text-muted, #9a9a9a);
  font: inherit;
  font-size: var(--noe-text-xs, 0.75rem);
  cursor: pointer;
  transition: color var(--noe-dur-fast, 120ms) var(--noe-ease, ease),
              border-color var(--noe-dur-fast, 120ms) var(--noe-ease, ease),
              background var(--noe-dur-fast, 120ms) var(--noe-ease, ease);
}

.tool-btn:hover:not(:disabled) {
  color: var(--noe-text, #ededed);
  border-color: var(--noe-border-strong, #2a2a2a);
  background: var(--noe-surface-3, #161616);
}

.tool-btn[aria-pressed="true"] {
  color: var(--noe-text, #ededed);
  border-color: var(--noe-border-strong, #2a2a2a);
  background: var(--noe-surface-3, #161616);
}

.tool-btn.aside-toggle[aria-pressed="true"] {
  border-style: dashed;
  color: var(--noe-text, #ededed);
}

.tool-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.mode-group {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: var(--noe-radius-sm, 6px);
  border: 1px solid var(--noe-border, #1f1f1f);
  background: var(--noe-surface-1, #080808);
}

.mode-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--noe-text-muted, #9a9a9a);
  font: inherit;
  font-size: 0.7rem;
  padding: 3px 8px;
  border-radius: 4px;
  cursor: pointer;
  transition: color var(--noe-dur-fast, 120ms) var(--noe-ease, ease),
              background var(--noe-dur-fast, 120ms) var(--noe-ease, ease);
}

.mode-btn:hover:not(:disabled) {
  color: var(--noe-text, #ededed);
  background: var(--noe-surface-3, #161616);
}

.mode-btn.is-interrupt:hover:not(:disabled) {
  color: var(--noe-status-failed, #ff4f5e);
}

.mode-btn.is-queue:hover:not(:disabled) {
  color: var(--noe-status-waiting, #f5a524);
}

.send-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 12px;
  border-radius: var(--noe-radius-sm, 6px);
  border: 1px solid transparent;
  background: var(--noe-action, #3d9cff);
  color: var(--noe-action-contrast, #000000);
  font: inherit;
  font-size: var(--noe-text-xs, 0.75rem);
  font-weight: 600;
  cursor: pointer;
  transition: opacity var(--noe-dur-fast, 120ms) var(--noe-ease, ease),
              transform var(--noe-dur-fast, 120ms) var(--noe-ease, ease);
}

.send-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.hint {
  font-family: var(--noe-font-mono, "JetBrains Mono", ui-monospace, "Cascadia Code", Menlo, Consolas, monospace);
  font-size: var(--noe-text-xs, 0.75rem);
  color: var(--noe-text-muted, #9a9a9a);
  white-space: nowrap;
  text-align: center;
  overflow: hidden;
  text-overflow: ellipsis;
}

@media (max-width: 768px) {
  textarea.input { font-size: 16px; }
  button { min-height: 44px; min-width: 44px; }
  .toolbar-right { flex: 1 1 auto; justify-content: flex-end; }
  .hint { display: none; }
}

.error-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--noe-space-2, 8px);
  padding: 6px 10px;
  border-radius: var(--noe-radius-sm, 6px);
  background: var(--noe-diff-del-bg, rgb(255 79 94 / 0.10));
  border: 1px solid color-mix(in oklab, var(--noe-status-failed, #ff4f5e) 35%, transparent);
  color: var(--noe-status-failed, #ff4f5e);
  font-size: var(--noe-text-xs, 0.75rem);
}

.popup {
  position: absolute;
  left: 0;
  right: 0;
  bottom: calc(100% + 6px);
  z-index: 20;
  max-height: 220px;
  overflow-y: auto;
  background: var(--noe-surface-3, #161616);
  border: 1px solid var(--noe-border-strong, #2a2a2a);
  border-radius: var(--noe-radius-md, 10px);
  padding: 4px;
}

.popup-header {
  padding: 4px 8px;
  font-size: 0.6875rem;
  color: var(--noe-text-faint, #5c5c5c);
  text-transform: uppercase;
  letter-spacing: 0.05em;
}

.popup-item {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--noe-space-3, 12px);
  width: 100%;
  text-align: left;
  appearance: none;
  border: 0;
  border-radius: var(--noe-radius-sm, 6px);
  background: transparent;
  color: var(--noe-text, #ededed);
  font: inherit;
  font-size: var(--noe-text-xs, 0.75rem);
  padding: 6px 8px;
  cursor: pointer;
}

.popup-item:hover,
.popup-item.is-active {
  background: color-mix(in oklab, var(--noe-action, #3d9cff) 18%, transparent);
}

.popup-name {
  font-family: var(--noe-font-mono, "JetBrains Mono", ui-monospace, "Cascadia Code", Menlo, Consolas, monospace);
  font-variant-ligatures: none;
  color: var(--noe-action, #3d9cff);
  font-weight: 600;
  flex-shrink: 0;
}

.popup-desc {
  color: var(--noe-text-muted, #9a9a9a);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.popup-empty {
  padding: 8px;
  font-size: var(--noe-text-xs, 0.75rem);
  color: var(--noe-text-faint, #5c5c5c);
}

:focus-visible {
  outline: var(--noe-focus-width, 2px) solid var(--noe-action, #3d9cff);
  outline-offset: 2px;
}

textarea.input:focus-visible {
  outline: none;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
`;

let sharedStyleSheet;

function applyStyles(root) {
  if (sharedStyleSheet === undefined) {
    try {
      if (typeof CSSStyleSheet === "function" && typeof CSSStyleSheet.prototype.replaceSync === "function") {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(STYLES);
        sharedStyleSheet = sheet;
      } else {
        sharedStyleSheet = null;
      }
    } catch {
      sharedStyleSheet = null;
    }
  }
  if (sharedStyleSheet && "adoptedStyleSheets" in root) {
    try {
      root.adoptedStyleSheets = [sharedStyleSheet];
      return;
    } catch { /* fall back to inline <style> */ }
  }
  const style = document.createElement("style");
  style.textContent = STYLES;
  root.append(style);
}

export class NoeComposerElement extends HTMLElement {
  static get observedAttributes() {
    return ["thread-id", "workspace-id", "placeholder", "upload-url", "disabled", "readonly"];
  }

  constructor() {
    super();
    this._root = this.attachShadow({ mode: "open" });
    this._isComposing = false;
    this._aside = false;
    this._attachments = [];
    this._commands = [...DEFAULT_SLASH_COMMANDS];
    this._mentions = [];
    this._queuesByThread = new Map();
    this._popup = null; // { type: "slash" | "mention", start, end, query, items, activeIndex }
    this._draftTimer = null;
    this._typingDebounceTimer = null;
    this._typingIdleTimer = null;
    this._lastTypingSentAt = 0;
    this._isTypingActive = false;
    this._dragDepth = 0;
    this._uploadControllers = new Set();
    this._sendControllers = new Set();
    this._lastFailedSend = null;
    this._connected = false;
    this._mountedOnce = false;
    this._activeThreadId = "";
    this._activeWorkspaceId = "";

    this._onWindowKeydown = this._handleWindowKeydown.bind(this);
    this._onVisibilityChange = this._handleVisibilityChange.bind(this);
    this._onPageHide = () => this._flushDraft();

    this._buildDom();
  }

  _buildDom() {
    applyStyles(this._root);

    const shell = document.createElement("div");
    shell.className = "composer-shell";
    shell.setAttribute("part", "shell");

    const queuedRow = document.createElement("div");
    queuedRow.className = "queued-row";
    queuedRow.setAttribute("role", "list");
    queuedRow.setAttribute("aria-label", "Queued messages");
    queuedRow.hidden = true;

    const errorBanner = document.createElement("div");
    errorBanner.className = "error-banner";
    errorBanner.setAttribute("role", "alert");
    errorBanner.hidden = true;
    const errorText = document.createElement("span");
    const retryBtn = document.createElement("button");
    retryBtn.type = "button";
    retryBtn.className = "pill-btn";
    retryBtn.textContent = "Retry";
    retryBtn.addEventListener("click", () => {
      if (this._lastFailedSend) {
        const failed = this._lastFailedSend;
        this._clearError();
        this._dispatchAndSubmit(failed);
      }
    });
    const dismissErrBtn = document.createElement("button");
    dismissErrBtn.type = "button";
    dismissErrBtn.className = "pill-btn";
    dismissErrBtn.textContent = "Dismiss";
    dismissErrBtn.addEventListener("click", () => this._clearError());
    const errActions = document.createElement("span");
    errActions.style.display = "inline-flex";
    errActions.style.gap = "4px";
    errActions.append(retryBtn, dismissErrBtn);
    errorBanner.append(errorText, errActions);

    const box = document.createElement("div");
    box.className = "box";
    box.setAttribute("part", "box");

    const popup = document.createElement("div");
    popup.className = "popup";
    popup.setAttribute("role", "listbox");
    popup.id = "noe-composer-popup";
    popup.hidden = true;

    const dropOverlay = document.createElement("div");
    dropOverlay.className = "drop-overlay";
    dropOverlay.hidden = true;
    dropOverlay.textContent = "Drop files to attach";

    const asideBanner = document.createElement("div");
    asideBanner.className = "aside-banner";
    asideBanner.hidden = true;
    const asideLabel = document.createElement("span");
    asideLabel.textContent = "Aside mode — visible to teammates only, never wakes the bot";
    const asideExit = document.createElement("button");
    asideExit.type = "button";
    asideExit.className = "pill-btn";
    asideExit.textContent = "Exit aside";
    asideExit.addEventListener("click", () => this.setAside(false));
    asideBanner.append(asideLabel, asideExit);

    const attachmentsRow = document.createElement("div");
    attachmentsRow.className = "attachments-row";
    attachmentsRow.setAttribute("aria-label", "Attachments");
    attachmentsRow.hidden = true;

    const textarea = document.createElement("textarea");
    textarea.className = "input";
    textarea.setAttribute("part", "input");
    textarea.setAttribute("rows", "1");
    textarea.setAttribute("aria-label", "Message input");
    textarea.setAttribute("aria-autocomplete", "list");
    textarea.setAttribute("aria-expanded", "false");
    textarea.setAttribute("aria-controls", popup.id);
    textarea.spellcheck = true;

    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.multiple = true;
    fileInput.className = "sr-only";
    fileInput.setAttribute("aria-hidden", "true");
    fileInput.tabIndex = -1;

    const toolbar = document.createElement("div");
    toolbar.className = "toolbar";

    const left = document.createElement("div");
    left.className = "toolbar-left";

    const attachBtn = document.createElement("button");
    attachBtn.type = "button";
    attachBtn.className = "tool-btn";
    attachBtn.setAttribute("aria-label", "Attach files");
    attachBtn.textContent = "Attach";
    attachBtn.addEventListener("click", () => {
      if (!this._isInteractionDisabled()) fileInput.click();
    });

    const asideBtn = document.createElement("button");
    asideBtn.type = "button";
    asideBtn.className = "tool-btn aside-toggle";
    asideBtn.setAttribute("aria-pressed", "false");
    asideBtn.setAttribute("aria-label", "Toggle aside mode (human-only chat)");
    asideBtn.title = "Aside: human-only chat that never wakes the bot (shortcut: A)";
    asideBtn.textContent = "Aside";
    asideBtn.addEventListener("click", () => {
      if (!this._isInteractionDisabled()) this.setAside(!this._aside);
    });

    const slashBtn = document.createElement("button");
    slashBtn.type = "button";
    slashBtn.className = "tool-btn";
    slashBtn.setAttribute("aria-label", "Insert slash command");
    slashBtn.textContent = "/";
    slashBtn.addEventListener("click", () => {
      if (this._isInteractionDisabled()) return;
      this._insertTrigger("/");
    });

    const mentionBtn = document.createElement("button");
    mentionBtn.type = "button";
    mentionBtn.className = "tool-btn";
    mentionBtn.setAttribute("aria-label", "Insert mention");
    mentionBtn.textContent = "@";
    mentionBtn.addEventListener("click", () => {
      if (this._isInteractionDisabled()) return;
      this._insertTrigger("@");
    });

    left.append(attachBtn, asideBtn, slashBtn, mentionBtn);

    const right = document.createElement("div");
    right.className = "toolbar-right";

    const modeGroup = document.createElement("div");
    modeGroup.className = "mode-group";
    modeGroup.setAttribute("role", "group");
    modeGroup.setAttribute("aria-label", "Delivery mode");

    const interruptBtn = document.createElement("button");
    interruptBtn.type = "button";
    interruptBtn.className = "mode-btn is-interrupt";
    interruptBtn.title = "Interrupt (Ctrl/Cmd+Enter)";
    interruptBtn.textContent = "Interrupt";
    interruptBtn.addEventListener("click", () => this.submit("interrupt"));

    const queueBtn = document.createElement("button");
    queueBtn.type = "button";
    queueBtn.className = "mode-btn is-queue";
    queueBtn.title = "Queue (Alt+Enter)";
    queueBtn.textContent = "Queue";
    queueBtn.addEventListener("click", () => this.submit("queue"));

    modeGroup.append(interruptBtn, queueBtn);

    const sendBtn = document.createElement("button");
    sendBtn.type = "button";
    sendBtn.className = "send-btn";
    sendBtn.setAttribute("part", "send-button");
    sendBtn.setAttribute("aria-label", "Send message (Steer)");
    sendBtn.textContent = "Steer";
    sendBtn.addEventListener("click", () => this.submit("steer"));

    right.append(modeGroup, sendBtn);
    toolbar.append(left, right);

    box.append(popup, dropOverlay, asideBanner, attachmentsRow, textarea, toolbar, fileInput);

    const hint = document.createElement("div");
    hint.className = "hint";
    hint.textContent = "Enter to send · Shift+Enter for a new line · /commands · @mentions";

    shell.append(queuedRow, errorBanner, box, hint);
    this._root.append(shell);

    this._els = {
      queuedRow,
      errorBanner,
      errorText,
      retryBtn,
      box,
      popup,
      dropOverlay,
      asideBanner,
      attachmentsRow,
      textarea,
      fileInput,
      attachBtn,
      asideBtn,
      slashBtn,
      mentionBtn,
      interruptBtn,
      queueBtn,
      sendBtn,
      modeGroup,
    };

    textarea.addEventListener("compositionstart", () => {
      this._isComposing = true;
    });
    textarea.addEventListener("compositionend", () => {
      this._isComposing = false;
      this._resizeTextarea();
      this._updateTriggers();
      this._scheduleDraftSave();
      this._onTypingActivity();
    });
    textarea.addEventListener("input", () => {
      this._resizeTextarea();
      if (!this._isComposing) {
        this._updateTriggers();
      }
      this._scheduleDraftSave();
      this._onTypingActivity();
      this._syncAsideFromPrefixHint();
      this._updateSendState();
    });
    textarea.addEventListener("keydown", (e) => this._handleKeydown(e));
    textarea.addEventListener("paste", (e) => this._handlePaste(e));
    textarea.addEventListener("blur", () => this._stopTyping());
    textarea.addEventListener("click", () => {
      if (!this._isComposing) this._updateTriggers();
    });

    fileInput.addEventListener("change", () => {
      if (fileInput.files?.length) {
        this.uploadFiles(fileInput.files);
      }
      fileInput.value = "";
    });

    box.addEventListener("dragenter", (e) => {
      if (!this._hasFiles(e.dataTransfer)) return;
      e.preventDefault();
      this._dragDepth++;
      this._els.box.classList.add("is-dragover");
      this._els.dropOverlay.hidden = false;
    });
    box.addEventListener("dragover", (e) => {
      if (!this._hasFiles(e.dataTransfer)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    });
    box.addEventListener("dragleave", (e) => {
      if (!this._hasFiles(e.dataTransfer)) return;
      this._dragDepth = Math.max(0, this._dragDepth - 1);
      if (this._dragDepth === 0) {
        this._els.box.classList.remove("is-dragover");
        this._els.dropOverlay.hidden = true;
      }
    });
    box.addEventListener("drop", (e) => {
      if (!this._hasFiles(e.dataTransfer)) return;
      e.preventDefault();
      this._dragDepth = 0;
      this._els.box.classList.remove("is-dragover");
      this._els.dropOverlay.hidden = true;
      if (!this._isInteractionDisabled() && e.dataTransfer?.files?.length) {
        this.uploadFiles(e.dataTransfer.files);
      }
    });
  }

  get threadId() {
    return this.getAttribute("thread-id") || "";
  }

  set threadId(value) {
    if (value == null) this.removeAttribute("thread-id");
    else this.setAttribute("thread-id", String(value));
  }

  get workspaceId() {
    return this.getAttribute("workspace-id") || "";
  }

  set workspaceId(value) {
    if (value == null) this.removeAttribute("workspace-id");
    else this.setAttribute("workspace-id", String(value));
  }

  get uploadUrl() {
    return this.getAttribute("upload-url") || DEFAULT_UPLOAD_URL;
  }

  get aside() {
    return this._aside;
  }

  set aside(value) {
    this.setAside(Boolean(value));
  }

  get value() {
    return this._els.textarea.value;
  }

  set value(next) {
    this._els.textarea.value = next == null ? "" : String(next);
    this._resizeTextarea();
    this._updateSendState();
    this._scheduleDraftSave();
  }

  get commands() {
    return this._commands;
  }

  set commands(list) {
    this.setCommands(list);
  }

  get mentions() {
    return this._mentions;
  }

  set mentions(list) {
    this.setMentions(list);
  }

  get queuedMessages() {
    return [...this._getQueue(this.threadId)];
  }

  set queuedMessages(items) {
    this.setQueuedMessages(items);
  }

  connectedCallback() {
    this._connected = true;
    globalThis.addEventListener("keydown", this._onWindowKeydown);
    document.addEventListener("visibilitychange", this._onVisibilityChange);
    globalThis.addEventListener("pagehide", this._onPageHide);

    const nextThread = this.threadId;
    const nextWs = this.workspaceId;
    this._activeThreadId = nextThread;
    this._activeWorkspaceId = nextWs;

    this._applyPlaceholder();
    this._applyDisabledState();
    if (!this._mountedOnce || !this._els.textarea.value) {
      this._loadDraft(nextWs, nextThread);
    }
    if (!this._mountedOnce && this.dataset.queuedDrafts) {
      try {
        const drafts = JSON.parse(this.dataset.queuedDrafts);
        if (Array.isArray(drafts)) this.setQueuedMessages(drafts);
      } catch {
        this._showError("Could not restore queued messages.");
      }
    }
    this._mountedOnce = true;
    this._renderAsideState();
    this._renderAttachments();
    this._renderQueue();
    this._resizeTextarea();
    this._updateSendState();
  }

  disconnectedCallback() {
    this._connected = false;
    this._flushDraft();
    this._stopTyping(true);
    globalThis.removeEventListener("keydown", this._onWindowKeydown);
    document.removeEventListener("visibilitychange", this._onVisibilityChange);
    globalThis.removeEventListener("pagehide", this._onPageHide);

    if (this._draftTimer) {
      clearTimeout(this._draftTimer);
      this._draftTimer = null;
    }
    if (this._typingDebounceTimer) {
      clearTimeout(this._typingDebounceTimer);
      this._typingDebounceTimer = null;
    }
    if (this._typingIdleTimer) {
      clearTimeout(this._typingIdleTimer);
      this._typingIdleTimer = null;
    }
    for (const ctrl of this._uploadControllers) {
      ctrl.abort();
    }
    this._uploadControllers.clear();
    for (const ctrl of this._sendControllers) {
      ctrl.abort();
    }
    this._sendControllers.clear();
    this._closePopup();
  }

  attributeChangedCallback(name, oldValue, newValue) {
    if (oldValue === newValue) return;
    if (name === "thread-id" || name === "workspace-id") {
      if (this._connected) {
        this._saveDraftFor(this._activeWorkspaceId, this._activeThreadId);
        this._stopTyping(true);
        this._activeThreadId = this.threadId;
        this._activeWorkspaceId = this.workspaceId;
        this._lastTypingSentAt = 0;
        this._clearError();
        this._closePopup();
        this._loadDraft(this._activeWorkspaceId, this._activeThreadId);
        this._renderQueue();
        this._updateSendState();
      }
      return;
    }
    if (name === "placeholder") {
      this._applyPlaceholder();
    } else if (name === "disabled" || name === "readonly") {
      this._applyDisabledState();
    }
  }

  setAside(active) {
    this._aside = Boolean(active);
    this._renderAsideState();
    this._applyPlaceholder();
    this._updateSendState();
    this._scheduleDraftSave();
    this.dispatchEvent(
      new CustomEvent("noe-aside-change", {
        bubbles: true,
        composed: true,
        detail: { aside: this._aside, threadId: this.threadId },
      }),
    );
  }

  setCommands(list) {
    if (!Array.isArray(list)) {
      this._commands = [...DEFAULT_SLASH_COMMANDS];
    } else {
      this._commands = list
        .filter((item) => item && typeof item.name === "string")
        .map((item) => ({
          name: item.name.replace(/^\//, ""),
          description: typeof item.description === "string" ? item.description : "",
        }));
    }
    if (this._popup?.type === "slash") {
      this._updateTriggers();
    }
  }

  setMentions(list) {
    this._mentions = Array.isArray(list)
      ? list
          .filter((item) => item != null)
          .map((item) =>
            typeof item === "string"
              ? { value: item, label: item, description: "" }
              : {
                  value: String(item.value ?? item.path ?? item.id ?? item.label ?? ""),
                  label: String(item.label ?? item.name ?? item.path ?? item.value ?? ""),
                  description: typeof item.description === "string" ? item.description : String(item.path ?? ""),
                },
          )
      : [];
    if (this._popup?.type === "mention") {
      this._renderMentionPopup(this._popup.start, this._popup.end, this._popup.query);
    }
  }

  setQueuedMessages(items) {
    const threadId = this.threadId;
    const normalized = Array.isArray(items)
      ? items
          .filter((item) => item && typeof item === "object")
          .map((item) => {
            const commandId = String(item.clientCommandId ?? item.messageId ?? item.id ?? uuidv7());
            return {
              clientCommandId: commandId,
              messageId: String(item.messageId ?? commandId),
              threadId: String(item.threadId ?? threadId),
              text: String(item.text ?? item.content ?? ""),
              mode: "queued",
              aside: Boolean(item.aside || item.kind === "aside"),
              kind: item.aside || item.kind === "aside" ? "aside" : "message",
              attachments: Array.isArray(item.attachments) ? item.attachments : [],
              status: String(item.status ?? "queued"),
              error: typeof item.error === "string" ? item.error : "",
            };
          })
      : [];
    this._queuesByThread.set(threadId, normalized.filter((item) => item.threadId === threadId));
    this._renderQueue();
  }

  focus() {
    this._els.textarea.focus();
  }

  clearDraft() {
    this._els.textarea.value = "";
    this._attachments = [];
    this._lastFailedSend = null;
    this._clearError();
    this._closePopup();
    this._renderAttachments();
    this._resizeTextarea();
    this._updateSendState();
    const key = this._draftKey(this.workspaceId, this.threadId);
    if (key) safeStorageRemove(key);
  }

  _isInteractionDisabled() {
    return this.hasAttribute("disabled") || this.hasAttribute("readonly");
  }

  _draftKey(workspaceId, threadId) {
    if (!threadId) return null;
    return workspaceId ? `noe:draft:${workspaceId}:${threadId}` : `noe:draft:${threadId}`;
  }

  _scheduleDraftSave() {
    if (this._draftTimer) clearTimeout(this._draftTimer);
    this._draftTimer = setTimeout(() => {
      this._draftTimer = null;
      this._flushDraft();
    }, DRAFT_DEBOUNCE_MS);
  }

  _flushDraft() {
    this._saveDraftFor(this.workspaceId, this.threadId);
  }

  _saveDraftFor(workspaceId, threadId) {
    const key = this._draftKey(workspaceId, threadId);
    if (!key) return;
    const text = this._els.textarea.value;
    const readyAttachments = this._attachments
      .filter((a) => a.status === "ready" && a.ref)
      .map((a) => a.ref);
    if (!text && readyAttachments.length === 0 && !this._aside) {
      safeStorageRemove(key);
      return;
    }
    safeStorageSet(
      key,
      JSON.stringify({
        text,
        aside: this._aside,
        attachments: readyAttachments,
        updatedAt: Date.now(),
      }),
    );
  }

  _loadDraft(workspaceId, threadId) {
    const key = this._draftKey(workspaceId, threadId);
    if (!key) return;
    const raw = safeStorageGet(key);
    if (!raw) {
      this._els.textarea.value = "";
      this._aside = false;
      this._attachments = [];
      this._renderAsideState();
      this._renderAttachments();
      this._resizeTextarea();
      return;
    }
    try {
      const parsed = JSON.parse(raw);
      this._els.textarea.value = typeof parsed.text === "string" ? parsed.text : "";
      this._aside = Boolean(parsed.aside);
      this._attachments = Array.isArray(parsed.attachments)
        ? parsed.attachments
            .filter((ref) => ref && typeof ref === "object")
            .map((ref) => ({
              localId: uuidv7(),
              name: String(ref.name ?? ref.filename ?? ref.id ?? "attachment"),
              size: Number(ref.size ?? 0),
              status: "ready",
              error: "",
              ref,
              file: null,
            }))
        : [];
    } catch {
      this._els.textarea.value = raw;
      this._aside = false;
      this._attachments = [];
    }
    this._renderAsideState();
    this._renderAttachments();
    this._resizeTextarea();
  }

  _applyPlaceholder() {
    const custom = this.getAttribute("placeholder");
    if (custom) {
      this._els.textarea.placeholder = custom;
      return;
    }
    this._els.textarea.placeholder = this._aside
      ? "Write an aside for teammates (bot won't wake)…"
      : "Message the Project Bot…";
  }

  _applyDisabledState() {
    const disabled = this._isInteractionDisabled();
    this._els.textarea.disabled = disabled;
    this._els.attachBtn.disabled = disabled;
    this._els.asideBtn.disabled = disabled;
    this._els.slashBtn.disabled = disabled;
    this._els.mentionBtn.disabled = disabled;
    this._els.interruptBtn.disabled = disabled;
    this._els.queueBtn.disabled = disabled;
    this._updateSendState();
  }

  _renderAsideState() {
    this._els.box.classList.toggle("is-aside", this._aside);
    this._els.asideBanner.hidden = !this._aside;
    this._els.asideBtn.setAttribute("aria-pressed", String(this._aside));
    this._els.sendBtn.classList.toggle("is-aside", this._aside);
    this._els.sendBtn.textContent = this._aside ? "Send aside" : "Steer";
    this._els.sendBtn.setAttribute(
      "aria-label",
      this._aside ? "Send human-only aside message" : "Send message (Steer)",
    );
    this._els.modeGroup.hidden = this._aside;
  }

  _syncAsideFromPrefixHint() {
    const val = this._els.textarea.value;
    if (/^aside\s+/i.test(val) && !this._aside) {
      this._els.box.classList.add("is-aside");
      this._els.asideBanner.hidden = false;
      this._els.sendBtn.classList.add("is-aside");
      this._els.sendBtn.textContent = "Send aside";
    } else if (!this._aside) {
      this._renderAsideState();
    }
  }

  _updateSendState() {
    const hasText = this._els.textarea.value.trim().length > 0;
    const hasReadyAttachments = this._attachments.some((a) => a.status === "ready");
    const isUploading = this._attachments.some((a) => a.status === "uploading");
    const disabled = this._isInteractionDisabled() || isUploading || (!hasText && !hasReadyAttachments);
    this._els.sendBtn.disabled = disabled;
    this._els.interruptBtn.disabled = disabled;
    this._els.queueBtn.disabled = disabled;
  }

  _resizeTextarea() {
    const ta = this._els.textarea;
    ta.style.height = "auto";
    const next = Math.min(Math.max(ta.scrollHeight, 44), MAX_TEXTAREA_HEIGHT);
    ta.style.height = `${next}px`;
  }

  _handleVisibilityChange() {
    if (document.visibilityState === "hidden") {
      this._flushDraft();
      this._stopTyping(true);
    }
  }

  _handleWindowKeydown(event) {
    if (!this._connected || this._isInteractionDisabled()) return;
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    if (event.key !== "a" && event.key !== "A") return;
    if (isEditableEventTarget(event)) return;
    event.preventDefault();
    this.setAside(!this._aside);
    this._els.textarea.focus();
  }

  _handleKeydown(event) {
    // IME composition safety: never intercept keys while composing.
    if (this._isComposing || event.isComposing || event.keyCode === 229) {
      return;
    }

    if (this._popup && this._handlePopupKeydown(event)) {
      return;
    }

    if (event.key !== "Enter") return;
    if (event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      return; // Shift+Enter inserts a newline.
    }

    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      this.submit("interrupt");
      return;
    }
    if (event.altKey) {
      event.preventDefault();
      this.submit("queue");
      return;
    }
    if (!event.shiftKey) {
      event.preventDefault();
      this.submit("steer");
    }
  }

  _handlePopupKeydown(event) {
    const items = this._popup.items;
    if (!items.length) {
      if (event.key === "Escape") {
        event.preventDefault();
        this._closePopup();
        return true;
      }
      return false;
    }

    if (event.key === "ArrowDown") {
      event.preventDefault();
      this._popup.activeIndex = (this._popup.activeIndex + 1) % items.length;
      this._syncPopupActive();
      return true;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      this._popup.activeIndex = (this._popup.activeIndex - 1 + items.length) % items.length;
      this._syncPopupActive();
      return true;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      this._closePopup();
      return true;
    }
    if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey)) {
      event.preventDefault();
      this._selectPopupItem(this._popup.activeIndex);
      return true;
    }
    return false;
  }

  _insertTrigger(symbol) {
    const ta = this._els.textarea;
    const start = ta.selectionStart ?? ta.value.length;
    const end = ta.selectionEnd ?? ta.value.length;
    const before = ta.value.slice(0, start);
    const after = ta.value.slice(end);
    const needsSpace = before.length > 0 && !/\s$/.test(before);
    const insertion = `${needsSpace ? " " : ""}${symbol}`;
    ta.value = `${before}${insertion}${after}`;
    const caret = before.length + insertion.length;
    ta.focus();
    ta.setSelectionRange(caret, caret);
    this._resizeTextarea();
    this._updateTriggers();
    this._scheduleDraftSave();
    this._updateSendState();
  }

  _updateTriggers() {
    const ta = this._els.textarea;
    const caret = ta.selectionStart ?? ta.value.length;
    const before = ta.value.slice(0, caret);

    const slashMatch = /(?:^|\s)\/([^\s/]*)$/.exec(before);
    if (slashMatch) {
      const query = slashMatch[1];
      const start = caret - query.length - 1;
      const items = this._commands.filter((cmd) => {
        if (!query) return true;
        const q = query.toLowerCase();
        return cmd.name.toLowerCase().includes(q) || cmd.description.toLowerCase().includes(q);
      });
      this._renderSlashPopup(start, caret, query, items);
      return;
    }

    const mentionMatch = /(?:^|\s)@([^\s@]*)$/.exec(before);
    if (mentionMatch) {
      const query = mentionMatch[1];
      const start = caret - query.length - 1;
      const anchorRect = ta.getBoundingClientRect();
      this.dispatchEvent(
        new CustomEvent("noe-mention-trigger", {
          bubbles: true,
          composed: true,
          detail: {
            query,
            range: { start, end: caret },
            threadId: this.threadId,
            anchorRect,
          },
        }),
      );
      this._renderMentionPopup(start, caret, query);
      return;
    }

    if (this._popup) {
      this._closePopup();
    }
  }

  _renderSlashPopup(start, end, query, items) {
    this._popup = { type: "slash", start, end, query, items, activeIndex: 0 };
    const popup = this._els.popup;
    popup.replaceChildren();

    const header = document.createElement("div");
    header.className = "popup-header";
    header.textContent = "Commands";
    popup.append(header);

    if (items.length === 0) {
      const empty = document.createElement("div");
      empty.className = "popup-empty";
      empty.textContent = `No command matches "/${query}"`;
      popup.append(empty);
    } else {
      items.forEach((cmd, idx) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = idx === 0 ? "popup-item is-active" : "popup-item";
        btn.setAttribute("role", "option");
        btn.setAttribute("aria-selected", idx === 0 ? "true" : "false");
        btn.addEventListener("mousedown", (e) => {
          e.preventDefault();
          this._selectPopupItem(idx);
        });

        const name = document.createElement("span");
        name.className = "popup-name";
        name.textContent = `/${cmd.name}`;
        const desc = document.createElement("span");
        desc.className = "popup-desc";
        desc.textContent = cmd.description;
        btn.append(name, desc);
        popup.append(btn);
      });
    }

    popup.hidden = false;
    this._els.textarea.setAttribute("aria-expanded", "true");
  }

  _renderMentionPopup(start, end, query) {
    const q = query.toLowerCase();
    const items = this._mentions.filter((item) => {
      if (!q) return true;
      return (
        item.label.toLowerCase().includes(q) ||
        item.value.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q)
      );
    });
    this._popup = { type: "mention", start, end, query, items, activeIndex: 0 };
    const popup = this._els.popup;
    popup.replaceChildren();

    const header = document.createElement("div");
    header.className = "popup-header";
    header.textContent = "Mentions";
    popup.append(header);

    if (items.length === 0) {
      const empty = document.createElement("div");
      empty.className = "popup-empty";
      empty.textContent = query ? `Searching mentions for "@${query}"…` : "Type to filter mentions";
      popup.append(empty);
    } else {
      items.forEach((item, idx) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = idx === 0 ? "popup-item is-active" : "popup-item";
        btn.setAttribute("role", "option");
        btn.setAttribute("aria-selected", idx === 0 ? "true" : "false");
        btn.addEventListener("mousedown", (e) => {
          e.preventDefault();
          this._selectPopupItem(idx);
        });

        const name = document.createElement("span");
        name.className = "popup-name";
        name.textContent = `@${item.label}`;
        const desc = document.createElement("span");
        desc.className = "popup-desc";
        desc.textContent = item.description;
        btn.append(name, desc);
        popup.append(btn);
      });
    }

    popup.hidden = false;
    this._els.textarea.setAttribute("aria-expanded", "true");
  }

  _syncPopupActive() {
    if (!this._popup) return;
    const buttons = this._els.popup.querySelectorAll(".popup-item");
    buttons.forEach((btn, idx) => {
      const active = idx === this._popup.activeIndex;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
      if (active && typeof btn.scrollIntoView === "function") {
        btn.scrollIntoView({ block: "nearest" });
      }
    });
  }

  _selectPopupItem(index) {
    if (!this._popup) return;
    const item = this._popup.items[index];
    if (!item) return;

    const { type, start, end, query } = this._popup;
    const ta = this._els.textarea;
    const before = ta.value.slice(0, start);
    const after = ta.value.slice(end);

    if (type === "slash") {
      if (item.name === "aside") {
        ta.value = `${before}${after}`.replace(/^\s+/, "");
        this.setAside(true);
      } else if (item.name === "clear") {
        this.clearDraft();
      } else {
        const replacement = `/${item.name} `;
        ta.value = `${before}${replacement}${after}`;
        const caret = before.length + replacement.length;
        ta.setSelectionRange(caret, caret);
      }
      this.dispatchEvent(
        new CustomEvent("noe-slash-command", {
          bubbles: true,
          composed: true,
          detail: { command: item.name, query, threadId: this.threadId },
        }),
      );
    } else if (type === "mention") {
      const replacement = `@${item.value} `;
      ta.value = `${before}${replacement}${after}`;
      const caret = before.length + replacement.length;
      ta.setSelectionRange(caret, caret);
      this.dispatchEvent(
        new CustomEvent("noe-mention-select", {
          bubbles: true,
          composed: true,
          detail: { mention: item, query, threadId: this.threadId },
        }),
      );
    }

    this._closePopup();
    this._resizeTextarea();
    this._scheduleDraftSave();
    this._updateSendState();
    ta.focus();
  }

  _closePopup() {
    const wasMention = this._popup?.type === "mention";
    this._popup = null;
    this._els.popup.hidden = true;
    this._els.popup.replaceChildren();
    this._els.textarea.setAttribute("aria-expanded", "false");
    if (wasMention) {
      this.dispatchEvent(
        new CustomEvent("noe-mention-close", {
          bubbles: true,
          composed: true,
          detail: { threadId: this.threadId },
        }),
      );
    }
  }

  _hasFiles(dataTransfer) {
    if (!dataTransfer) return false;
    if (dataTransfer.files && dataTransfer.files.length > 0) return true;
    if (dataTransfer.types) {
      return Array.from(dataTransfer.types).includes("Files");
    }
    return false;
  }

  _handlePaste(event) {
    if (this._isInteractionDisabled()) return;
    const files = [];
    if (event.clipboardData?.files?.length) {
      files.push(...event.clipboardData.files);
    } else if (event.clipboardData?.items) {
      for (const item of event.clipboardData.items) {
        if (item.kind === "file") {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
    }
    if (files.length > 0) {
      event.preventDefault();
      this.uploadFiles(files);
    }
  }

  async uploadFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    await Promise.all(files.map((file) => this._uploadSingleFile(file)));
  }

  async _uploadSingleFile(file, existingEntry = null) {
    const entry = existingEntry ?? {
      localId: uuidv7(),
      name: file.name || "pasted-file",
      size: file.size || 0,
      status: "uploading",
      error: "",
      ref: null,
      file,
    };
    entry.status = "uploading";
    entry.error = "";
    if (!existingEntry) {
      this._attachments.push(entry);
    }
    this._renderAttachments();
    this._updateSendState();

    const controller = new AbortController();
    this._uploadControllers.add(controller);

    const formData = new FormData();
    formData.append("file", file, entry.name);
    if (this.threadId) {
      formData.append("threadId", this.threadId);
    }

    try {
      const response = await fetch(this.uploadUrl, {
        method: "POST",
        headers: {
          "X-Noe-Csrf": "1",
        },
        body: formData,
        credentials: "same-origin",
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`Upload failed (HTTP ${response.status})`);
      }

      let data = {};
      const contentType = response.headers.get("content-type") || "";
      if (contentType.includes("application/json")) {
        data = await response.json();
      } else {
        const text = (await response.text()).trim();
        data = { id: text };
      }

      const refId = String(data.attachmentId ?? data.id ?? data.ref ?? data.url ?? entry.localId);
      entry.ref = {
        id: refId,
        attachmentId: refId,
        name: String(data.name ?? data.filename ?? entry.name),
        size: Number(data.size ?? entry.size),
        contentType: String(data.contentType ?? file.type ?? "application/octet-stream"),
        url: typeof data.url === "string" ? data.url : undefined,
      };
      entry.status = "ready";
      entry.file = null;
      this.dispatchEvent(
        new CustomEvent("noe-upload", {
          bubbles: true,
          composed: true,
          detail: { attachment: entry.ref, threadId: this.threadId },
        }),
      );
    } catch (err) {
      if (err?.name === "AbortError") {
        this._attachments = this._attachments.filter((a) => a.localId !== entry.localId);
      } else {
        entry.status = "error";
        entry.error = err instanceof Error ? err.message : "Upload failed";
      }
    } finally {
      this._uploadControllers.delete(controller);
      this._renderAttachments();
      this._updateSendState();
      this._scheduleDraftSave();
    }
  }

  _renderAttachments() {
    const row = this._els.attachmentsRow;
    row.replaceChildren();
    if (this._attachments.length === 0) {
      row.hidden = true;
      return;
    }

    for (const att of this._attachments) {
      const chip = document.createElement("span");
      chip.className = "attachment-chip";
      if (att.status === "uploading") chip.classList.add("is-uploading");
      if (att.status === "error") chip.classList.add("is-error");

      const name = document.createElement("span");
      name.className = "attachment-name";
      name.textContent = att.name;

      const meta = document.createElement("span");
      meta.className = "attachment-meta";
      if (att.status === "uploading") {
        meta.textContent = "Uploading…";
      } else if (att.status === "error") {
        meta.textContent = att.error || "Failed";
      } else {
        meta.textContent = formatBytes(att.size);
      }

      chip.append(name, meta);

      if (att.status === "error" && att.file) {
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "attachment-remove";
        retry.setAttribute("aria-label", `Retry uploading ${att.name}`);
        retry.textContent = "↻";
        retry.addEventListener("click", () => this._uploadSingleFile(att.file, att));
        chip.append(retry);
      }

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "attachment-remove";
      remove.setAttribute("aria-label", `Remove ${att.name}`);
      remove.textContent = "×";
      remove.addEventListener("click", () => {
        this._attachments = this._attachments.filter((a) => a.localId !== att.localId);
        this._renderAttachments();
        this._updateSendState();
        this._scheduleDraftSave();
      });

      chip.append(remove);
      row.append(chip);
    }

    row.hidden = false;
  }

  _onTypingActivity() {
    if (!this.threadId || this._isInteractionDisabled()) return;
    if (this._typingIdleTimer) clearTimeout(this._typingIdleTimer);
    this._typingIdleTimer = setTimeout(() => {
      this._typingIdleTimer = null;
      this._stopTyping();
    }, TYPING_IDLE_MS);

    if (this._typingDebounceTimer) clearTimeout(this._typingDebounceTimer);
    this._typingDebounceTimer = setTimeout(() => {
      this._typingDebounceTimer = null;
      const now = Date.now();
      if (now - this._lastTypingSentAt < TYPING_THROTTLE_MS) return;
      if (!this._els.textarea.value.trim()) return;
      this._lastTypingSentAt = now;
      this._isTypingActive = true;
      this._sendTypingPing(true);
    }, TYPING_DEBOUNCE_MS);
  }

  _stopTyping(immediate = false) {
    if (this._typingDebounceTimer) {
      clearTimeout(this._typingDebounceTimer);
      this._typingDebounceTimer = null;
    }
    if (this._typingIdleTimer) {
      clearTimeout(this._typingIdleTimer);
      this._typingIdleTimer = null;
    }
    if (!this._isTypingActive) return;
    this._isTypingActive = false;
    if (immediate || this.threadId) {
      this._sendTypingPing(false);
    }
  }

  _sendTypingPing(typing) {
    const threadId = this.threadId;
    if (!threadId) return;
    const url = `/cmd/threads/${encodeURIComponent(threadId)}/typing`;
    fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Noe-Csrf": "1",
      },
      body: JSON.stringify({
        clientCommandId: uuidv7(),
        typing,
        aside: this._aside,
      }),
      credentials: "same-origin",
      keepalive: !typing,
    }).catch(() => {
      // Typing indicators are best-effort hints.
    });
  }

  _getQueue(threadId) {
    let list = this._queuesByThread.get(threadId);
    if (!list) {
      list = [];
      this._queuesByThread.set(threadId, list);
    }
    return list;
  }

  _renderQueue() {
    const row = this._els.queuedRow;
    row.replaceChildren();
    const queue = this._getQueue(this.threadId);
    if (queue.length === 0) {
      row.hidden = true;
      return;
    }

    for (const item of queue) {
      const pill = document.createElement("div");
      pill.className = item.aside ? "queued-pill is-aside" : "queued-pill";
      pill.setAttribute("role", "listitem");

      const badge = document.createElement("span");
      badge.className = "queued-pill-badge";
      badge.textContent = item.aside ? "Aside · Queued" : "Queued";

      const text = document.createElement("span");
      text.className = "queued-pill-text";
      text.textContent = item.text || `${item.attachments.length} attachment(s)`;
      text.title = item.text;

      pill.append(badge, text);

      if (item.error) {
        const err = document.createElement("span");
        err.className = "queued-pill-error";
        err.textContent = item.error;
        pill.append(err);
      }

      const sendNow = document.createElement("button");
      sendNow.type = "button";
      sendNow.className = "pill-btn primary";
      sendNow.textContent = "Send now";
      sendNow.disabled = item.status !== "queued";
      sendNow.setAttribute("aria-label", "Send queued message now");
      sendNow.addEventListener("click", () => this._sendQueuedNow(item.clientCommandId));

      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "pill-btn";
      edit.textContent = "Edit";
      edit.disabled = item.status !== "queued" && item.status !== "failed";
      edit.setAttribute("aria-label", "Edit queued message");
      edit.addEventListener("click", () => this._editQueued(item.clientCommandId));

      const discard = document.createElement("button");
      discard.type = "button";
      discard.className = "pill-btn danger";
      discard.textContent = "Discard";
      discard.disabled = edit.disabled;
      discard.setAttribute("aria-label", "Discard queued message");
      discard.addEventListener("click", () => this._discardQueued(item.clientCommandId));

      pill.append(sendNow, edit, discard);
      row.append(pill);
    }

    row.hidden = false;
  }

  _sendQueuedNow(commandId) {
    const queue = this._getQueue(this.threadId);
    const item = queue.find((item) => item.clientCommandId === commandId);
    if (item?.status !== "queued") return;
    this._clearError();

    const reusedCommandId = item.clientCommandId || item.messageId || uuidv7();
    const reusedMessageId = item.messageId || reusedCommandId;
    const payload = {
      clientCommandId: reusedCommandId,
      messageId: reusedMessageId,
      threadId: item.threadId || this.threadId,
      text: item.text,
      mode: "send",
      aside: item.aside,
      kind: item.aside ? "aside" : "message",
      attachments: item.attachments,
      createdAt: new Date().toISOString(),
    };

    this.dispatchEvent(
      new CustomEvent("noe-queue-action", {
        bubbles: true,
        composed: true,
        detail: { action: "send-now", item, payload },
      }),
    );

    return this._dispatchAndSubmit(payload);
  }

  _editQueued(commandId) {
    const queue = this._getQueue(this.threadId);
    const idx = queue.findIndex((item) => item.clientCommandId === commandId);
    if (idx < 0) return;
    const [item] = queue.splice(idx, 1);
    this._renderQueue();

    this._els.textarea.value = item.text;
    this._aside = Boolean(item.aside);
    this._attachments = (item.attachments || []).map((ref) => ({
      localId: uuidv7(),
      name: String(ref.name ?? ref.filename ?? ref.id ?? "attachment"),
      size: Number(ref.size ?? 0),
      status: "ready",
      error: "",
      ref,
      file: null,
    }));
    this._renderAsideState();
    this._renderAttachments();
    this._resizeTextarea();
    this._updateSendState();
    this._scheduleDraftSave();
    this._els.textarea.focus();

    this.dispatchEvent(
      new CustomEvent("noe-queue-action", {
        bubbles: true,
        composed: true,
        detail: { action: "edit", item },
      }),
    );
  }

  async _discardQueued(commandId) {
    const queue = this._getQueue(this.threadId);
    const item = queue.find((draft) => draft.clientCommandId === commandId);
    if (!item || (item.status !== "queued" && item.status !== "failed")) return;

    const previous = item.status;
    item.status = "discarding";
    this._renderQueue();
    const thread = encodeURIComponent(item.threadId);
    const draft = encodeURIComponent(item.messageId || commandId);
    const result = await postCommand(`/cmd/threads/${thread}/queue/${draft}/discard`);
    if (!result.ok) {
      item.status = previous;
      item.error = "Discard failed. Try again.";
      this._renderQueue();
      return;
    }

    const index = queue.indexOf(item);
    if (index >= 0) queue.splice(index, 1);
    this._renderQueue();

    this.dispatchEvent(
      new CustomEvent("noe-queue-action", {
        bubbles: true,
        composed: true,
        detail: { action: "discard", item },
      }),
    );
  }

  _showError(message, showRetry = false) {
    this._els.errorText.textContent = message;
    this._els.retryBtn.hidden = !showRetry;
    this._els.errorBanner.hidden = false;
  }

  _clearError() {
    this._els.errorBanner.hidden = true;
    this._els.errorText.textContent = "";
    this._lastFailedSend = null;
  }

  async submit(requestedMode = "steer") {
    if (this._isInteractionDisabled()) return;
    if (this._attachments.some((a) => a.status === "uploading")) {
      this._showError("Please wait for file uploads to finish before sending.");
      return;
    }

    const isQueued = requestedMode === "queue" || requestedMode === "queued";
    const mode = isQueued ? "queued" : DELIVERY_MODES.has(requestedMode) ? requestedMode : "steer";
    let text = this._els.textarea.value;
    let aside = this._aside;

    const prefixMatch = /^aside\s+/i.exec(text);
    if (prefixMatch) {
      aside = true;
      text = text.slice(prefixMatch[0].length);
    }

    const trimmed = text.trim();
    const readyAttachments = this._attachments
      .filter((a) => a.status === "ready" && a.ref)
      .map((a) => a.ref);

    if (!trimmed && readyAttachments.length === 0) return;

    const commandId = uuidv7();
    const payload = {
      clientCommandId: commandId,
      threadId: this.threadId,
      text: trimmed,
      mode,
      aside,
      kind: aside ? "aside" : "message",
      attachments: readyAttachments,
      createdAt: new Date().toISOString(),
    };

    this._stopTyping();
    this._closePopup();
    this._clearError();

    if (isQueued) {
      const queue = this._getQueue(this.threadId);
      queue.push({ ...payload, status: "pending", error: "" });
      this.clearDraft();
    }

    const ok = await this._dispatchAndSubmit(payload);

    if (ok && !isQueued) {
      this.clearDraft();
      if (this._aside && prefixMatch) {
        this._renderAsideState();
      }
    }
  }

  async _dispatchAndSubmit(payload) {
    const enqueue = payload.mode === "queue" || payload.mode === "queued";
    const promote = payload.mode === "send" && !!payload.messageId;
    const queue = enqueue || promote ? this._getQueue(payload.threadId) : null;
    const item = queue?.find((q) => q.clientCommandId === payload.clientCommandId);
    if (queue) {
      if (!item || (promote && item.status !== "queued")) return false;
      item.status = promote ? "sending" : "pending";
      item.error = "";
      this._renderQueue();
    }

    const sendEvent = new CustomEvent("noe-send", {
      bubbles: true,
      composed: true,
      cancelable: true,
      detail: payload,
    });
    const ok = this.dispatchEvent(sendEvent) ? await this._submitPayload(payload) : !queue;
    if (item) {
      if (promote && ok) {
        const index = queue.indexOf(item);
        if (index >= 0) queue.splice(index, 1);
      } else {
        item.status = promote || ok ? "queued" : "failed";
        item.error = ok ? "" : "unsent";
      }
      this._renderQueue();
    }
    return ok;
  }

  async _submitPayload(payload) {
    if (!payload.threadId) {
      this._showError("Missing thread-id on composer.", false);
      return false;
    }

    const controller = new AbortController();
    this._sendControllers.add(controller);

    const url = `/cmd/threads/${encodeURIComponent(payload.threadId)}/messages`;
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Noe-Csrf": "1",
          "Idempotency-Key": payload.clientCommandId,
        },
        body: JSON.stringify({
          clientCommandId: payload.clientCommandId,
          messageId: payload.messageId,
          text: payload.text,
          mode: payload.mode,
          kind: payload.kind,
          aside: payload.aside,
          attachments: payload.attachments,
        }),
        credentials: "same-origin",
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`Send failed (HTTP ${response.status})`);
      }

      this.dispatchEvent(
        new CustomEvent("noe-send-ack", {
          bubbles: true,
          composed: true,
          detail: {
            clientCommandId: payload.clientCommandId,
            messageId: payload.messageId ?? payload.clientCommandId,
            threadId: payload.threadId,
            mode: payload.mode,
            status: response.status,
          },
        }),
      );
      return true;
    } catch (err) {
      if (err?.name === "AbortError") return false;
      const message = err instanceof Error ? err.message : "Failed to send message";
      this._lastFailedSend = payload;
      this._showError(message, true);
      return false;
    } finally {
      this._sendControllers.delete(controller);
    }
  }
}

if (globalThis.customElements && !globalThis.customElements.get("noe-composer")) {
  globalThis.customElements.define("noe-composer", NoeComposerElement);
}
