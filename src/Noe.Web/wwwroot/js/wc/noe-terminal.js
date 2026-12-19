const MAX_FALLBACK_LINES = 2000;
const MIN_COLS = 20;
const MAX_COLS = 400;
const MIN_ROWS = 5;
const MAX_ROWS = 160;
const MAX_BACKOFF_MS = 15_000;
const DEFAULT_MAX_RECONNECT = 5;
const AUTH_CLOSE_CODES = new Set([1008, 4001, 4003, 4401, 4403]);

const ANSI_16_FG = {
  30: "#5c5c5c",
  31: "#ff4f5e",
  32: "#2ee59d",
  33: "#ffe14d",
  34: "#3d9cff",
  35: "var(--noe-action, #3d9cff)",
  36: "#22d3ee",
  37: "#ededed",
  90: "#6e7681",
  91: "#ff7280",
  92: "#5ef0b6",
  93: "#ffeb85",
  94: "#70b8ff",
  95: "var(--noe-action, #3d9cff)",
  96: "#5de6fa",
  97: "#ffffff",
};

const ANSI_16_BG = {
  40: "#000000",
  41: "rgb(255 79 94 / 0.28)",
  42: "rgb(46 229 157 / 0.24)",
  43: "rgb(255 225 77 / 0.24)",
  44: "rgb(61 156 255 / 0.28)",
  45: "color-mix(in srgb, var(--noe-action, #3d9cff) 28%, transparent)",
  46: "rgb(34 211 238 / 0.24)",
  47: "rgb(237 237 237 / 0.24)",
  100: "#1f1f1f",
  101: "rgb(255 79 94 / 0.42)",
  102: "rgb(46 229 157 / 0.36)",
  103: "rgb(255 225 77 / 0.36)",
  104: "rgb(61 156 255 / 0.42)",
  105: "color-mix(in srgb, var(--noe-action, #3d9cff) 42%, transparent)",
  106: "rgb(34 211 238 / 0.36)",
  107: "rgb(237 237 237 / 0.36)",
};

function ansi256ToCss(n) {
  const idx = Math.max(0, Math.min(255, Math.floor(n)));
  if (idx < 16) {
    const map = [
      "#000000", "#ff4f5e", "#2ee59d", "#ffe14d", "#3d9cff", "var(--noe-action, #3d9cff)", "#22d3ee", "#ededed",
      "#6e7681", "#ff7280", "#5ef0b6", "#ffeb85", "#70b8ff", "var(--noe-action, #3d9cff)", "#5de6fa", "#ffffff",
    ];
    return map[idx];
  }
  if (idx >= 232) {
    const v = 8 + (idx - 232) * 10;
    return `rgb(${v} ${v} ${v})`;
  }
  const c = idx - 16;
  const r = Math.floor(c / 36);
  const g = Math.floor((c % 36) / 6);
  const b = c % 6;
  const steps = [0, 95, 135, 175, 215, 255];
  return `rgb(${steps[r]} ${steps[g]} ${steps[b]})`;
}

function clampByte(n) {
  return Math.max(0, Math.min(255, Math.floor(Number(n) || 0)));
}

function defaultSgrState() {
  return {
    fg: null,
    bg: null,
    bold: false,
    dim: false,
    italic: false,
    underline: false,
    inverse: false,
  };
}

function cloneSgrState(s) {
  return { ...s };
}

function sgrEqual(a, b) {
  return (
    a.fg === b.fg &&
    a.bg === b.bg &&
    a.bold === b.bold &&
    a.dim === b.dim &&
    a.italic === b.italic &&
    a.underline === b.underline &&
    a.inverse === b.inverse
  );
}

function applySgrCodes(state, paramStr) {
  const raw = paramStr ? paramStr.split(";").map((p) => (p === "" ? 0 : Number.parseInt(p, 10))) : [0];
  let i = 0;
  while (i < raw.length) {
    const code = Number.isFinite(raw[i]) ? raw[i] : 0;
    if (code === 0) {
      Object.assign(state, defaultSgrState());
    } else if (code === 1) {
      state.bold = true;
    } else if (code === 2) {
      state.dim = true;
    } else if (code === 3) {
      state.italic = true;
    } else if (code === 4) {
      state.underline = true;
    } else if (code === 7) {
      state.inverse = true;
    } else if (code === 22) {
      state.bold = false;
      state.dim = false;
    } else if (code === 23) {
      state.italic = false;
    } else if (code === 24) {
      state.underline = false;
    } else if (code === 27) {
      state.inverse = false;
    } else if (code === 39) {
      state.fg = null;
    } else if (code === 49) {
      state.bg = null;
    } else if (ANSI_16_FG[code]) {
      state.fg = ANSI_16_FG[code];
    } else if (ANSI_16_BG[code]) {
      state.bg = ANSI_16_BG[code];
    } else if ((code === 38 || code === 48) && i + 1 < raw.length) {
      const target = code === 38 ? "fg" : "bg";
      const mode = raw[i + 1];
      if (mode === 5 && i + 2 < raw.length) {
        state[target] = ansi256ToCss(raw[i + 2]);
        i += 2;
      } else if (mode === 2 && i + 4 < raw.length) {
        state[target] = `rgb(${clampByte(raw[i + 2])} ${clampByte(raw[i + 3])} ${clampByte(raw[i + 4])})`;
        i += 4;
      }
    }
    i++;
  }
}

function createStyledNode(text, state) {
  if (!text) return null;
  const plain =
    !state.fg &&
    !state.bg &&
    !state.bold &&
    !state.dim &&
    !state.italic &&
    !state.underline &&
    !state.inverse;
  if (plain) return document.createTextNode(text);
  const span = document.createElement("span");
  span.textContent = text;
  if (state.inverse) {
    span.style.color = state.bg || "var(--noe-bg, #000000)";
    span.style.backgroundColor = state.fg || "var(--noe-text, #ededed)";
  } else {
    if (state.fg) span.style.color = state.fg;
    if (state.bg) span.style.backgroundColor = state.bg;
  }
  if (state.bold) span.style.fontWeight = "700";
  if (state.dim) span.style.opacity = "0.65";
  if (state.italic) span.style.fontStyle = "italic";
  if (state.underline) span.style.textDecoration = "underline";
  return span;
}

const STYLES = `
:host {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 240px;
  background: var(--noe-bg, #000000);
  border: 1px solid var(--noe-border, #1f1f1f);
  border-radius: var(--noe-radius-md, 10px);
  overflow: hidden;
  color: var(--noe-text, #ededed);
  font-family: var(--noe-font-sans, "Instrument Sans", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif);
  box-sizing: border-box;
}

*, *::before, *::after {
  box-sizing: border-box;
}

.header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--noe-space-2, 8px);
  height: 36px;
  padding: 0 var(--noe-space-3, 12px);
  background: var(--noe-surface-1, #080808);
  border-bottom: 1px solid var(--noe-border, #1f1f1f);
  font-size: var(--noe-text-xs, 0.75rem);
  flex-shrink: 0;
}

.header-left,
.header-right {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.status-dot {
  width: 8px;
  height: 8px;
  border-radius: 999px;
  background: var(--noe-status-idle, #6e7681);
  border: 1.5px solid transparent;
  flex-shrink: 0;
}

.status-dot[data-status="connected"] {
  background: var(--noe-verified, #2ee59d);
}

.status-dot[data-status="connecting"],
.status-dot[data-status="reconnecting"] {
  background: transparent;
  border-color: var(--noe-status-waiting, #f5a524);
}

.status-dot[data-status="error"] {
  background: var(--noe-status-failed, #ff4f5e);
  border-radius: 2px;
}

.title {
  font-family: var(--noe-font-mono, "JetBrains Mono", ui-monospace, "Cascadia Code", Menlo, Consolas, monospace);
  font-variant-ligatures: none;
  color: var(--noe-text, #ededed);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.badge {
  padding: 1px 6px;
  border-radius: var(--noe-radius-pill, 999px);
  border: 1px solid var(--noe-border, #1f1f1f);
  background: var(--noe-surface-2, #101010);
  color: var(--noe-text-muted, #9a9a9a);
  font-size: 0.6875rem;
  white-space: nowrap;
}

.btn {
  appearance: none;
  border: 1px solid var(--noe-border, #1f1f1f);
  background: var(--noe-surface-2, #101010);
  color: var(--noe-text-muted, #9a9a9a);
  border-radius: var(--noe-radius-sm, 6px);
  font: inherit;
  font-size: 0.7rem;
  padding: 3px 8px;
  cursor: pointer;
}

.btn:hover:not(:disabled) {
  color: var(--noe-text, #ededed);
  border-color: var(--noe-border-strong, #2a2a2a);
  background: var(--noe-surface-3, #161616);
}

.btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.viewport {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  width: 100%;
  background: var(--noe-bg, #000000);
  overflow: hidden;
}

.xterm-host {
  width: 100%;
  height: 100%;
  padding: 6px;
}

.xterm-host[hidden],
.fallback-wrap[hidden],
.stdin-bar[hidden] {
  display: none;
}

.fallback-wrap {
  display: flex;
  flex-direction: column;
  height: 100%;
  width: 100%;
}

pre.fallback-screen {
  flex: 1 1 auto;
  min-height: 0;
  margin: 0;
  padding: 10px 12px;
  overflow: auto;
  background: var(--noe-bg, #000000);
  color: var(--noe-text, #ededed);
  font-family: var(--noe-font-mono, "JetBrains Mono", ui-monospace, "Cascadia Code", Menlo, Consolas, monospace);
  font-variant-ligatures: none;
  font-size: var(--noe-text-xs, 0.75rem);
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-all;
}

.line-truncated {
  color: var(--noe-text-faint, #5c5c5c);
  font-style: italic;
}

.stdin-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  background: var(--noe-surface-1, #080808);
  border-top: 1px solid var(--noe-border, #1f1f1f);
  flex-shrink: 0;
}

.prompt-sigil {
  color: var(--noe-action, #3d9cff);
  font-family: var(--noe-font-mono, "JetBrains Mono", ui-monospace, "Cascadia Code", Menlo, Consolas, monospace);
  font-variant-ligatures: none;
  font-size: var(--noe-text-xs, 0.75rem);
  font-weight: 700;
  user-select: none;
}

.stdin-input {
  flex: 1 1 auto;
  min-width: 0;
  height: 28px;
  padding: 0 8px;
  border-radius: var(--noe-radius-sm, 6px);
  border: 1px solid var(--noe-border, #1f1f1f);
  background: var(--noe-surface-2, #101010);
  color: var(--noe-text, #ededed);
  font-family: var(--noe-font-mono, "JetBrains Mono", ui-monospace, "Cascadia Code", Menlo, Consolas, monospace);
  font-variant-ligatures: none;
  font-size: var(--noe-text-xs, 0.75rem);
}

.stdin-input:focus-visible {
  outline: var(--noe-focus-width, 2px) solid var(--noe-action, #3d9cff);
  outline-offset: 1px;
}

.measure-probe {
  position: absolute;
  visibility: hidden;
  pointer-events: none;
  white-space: pre;
  font-family: var(--noe-font-mono, "JetBrains Mono", ui-monospace, "Cascadia Code", Menlo, Consolas, monospace);
  font-variant-ligatures: none;
  font-size: var(--noe-text-xs, 0.75rem);
  line-height: 1.45;
  top: -9999px;
  left: -9999px;
}

:focus-visible {
  outline: var(--noe-focus-width, 2px) solid var(--noe-action, #3d9cff);
  outline-offset: 2px;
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

export class NoeTerminalElement extends HTMLElement {
  static get observedAttributes() {
    return ["sandbox-id", "pty-id", "thread-id", "ticket", "ws-base", "readonly", "max-reconnect"];
  }

  constructor() {
    super();
    this._root = this.attachShadow({ mode: "open" });
    this._ws = null;
    this._xterm = null;
    this._fitAddon = null;
    this._xtermDisposables = [];
    this._decoder = new TextDecoder("utf-8", { fatal: false });
    this._resizeObserver = null;
    this._resizeRaf = 0;
    this._reconnectTimer = null;
    this._reconnectAttempts = 0;
    this._intentionalClose = false;
    this._status = "idle";
    this._lastCols = 0;
    this._lastRows = 0;
    this._connected = false;
    this._onTheme = () => {
      if (this._xterm) this._xterm.options.theme = this._terminalTheme();
    };
    this._sgr = defaultSgrState();
    this._escBuffer = "";
    this._lineNodes = [];
    this._currentLineEl = null;
    this._currentSegments = [];
    this._truncated = false;
    this._history = [];
    this._historyIdx = -1;

    this._buildDom();
  }

  _buildDom() {
    applyStyles(this._root);

    const header = document.createElement("div");
    header.className = "header";
    header.setAttribute("part", "header");

    const hLeft = document.createElement("div");
    hLeft.className = "header-left";
    const statusDot = document.createElement("span");
    statusDot.className = "status-dot";
    statusDot.setAttribute("data-status", "idle");
    const title = document.createElement("span");
    title.className = "title";
    title.textContent = "Terminal";
    const statusText = document.createElement("span");
    statusText.className = "badge";
    statusText.textContent = "idle";
    const modeBadge = document.createElement("span");
    modeBadge.className = "badge";
    modeBadge.textContent = "fallback";
    hLeft.append(statusDot, title, statusText, modeBadge);

    const hRight = document.createElement("div");
    hRight.className = "header-right";
    const roBadge = document.createElement("span");
    roBadge.className = "badge";
    roBadge.textContent = "read-only";
    roBadge.hidden = true;
    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "btn";
    clearBtn.textContent = "Clear";
    clearBtn.addEventListener("click", () => this.clear());
    const reconnectBtn = document.createElement("button");
    reconnectBtn.type = "button";
    reconnectBtn.className = "btn";
    reconnectBtn.textContent = "Reconnect";
    reconnectBtn.addEventListener("click", () => this.connect(true));
    hRight.append(roBadge, clearBtn, reconnectBtn);
    header.append(hLeft, hRight);

    const viewport = document.createElement("div");
    viewport.className = "viewport";
    viewport.setAttribute("part", "viewport");

    const xtermHost = document.createElement("div");
    xtermHost.className = "xterm-host";
    xtermHost.hidden = true;

    const fallbackWrap = document.createElement("div");
    fallbackWrap.className = "fallback-wrap";

    const screen = document.createElement("pre");
    screen.className = "fallback-screen";
    screen.setAttribute("role", "log");
    screen.setAttribute("aria-label", "Terminal output");
    screen.setAttribute("aria-live", "off");

    const stdinBar = document.createElement("form");
    stdinBar.className = "stdin-bar";
    const sigil = document.createElement("span");
    sigil.className = "prompt-sigil";
    sigil.textContent = "$";
    const stdinInput = document.createElement("input");
    stdinInput.type = "text";
    stdinInput.className = "stdin-input";
    stdinInput.setAttribute("aria-label", "Terminal input");
    stdinInput.autocomplete = "off";
    stdinInput.spellcheck = false;
    stdinInput.placeholder = "Type command and press Enter…";
    stdinInput.addEventListener("keydown", (e) => {
      if (e.key === "ArrowUp") {
        if (this._history.length === 0) return;
        e.preventDefault();
        if (this._historyIdx < this._history.length - 1) {
          this._historyIdx++;
        }
        stdinInput.value = this._history[this._history.length - 1 - this._historyIdx] ?? "";
      } else if (e.key === "ArrowDown") {
        if (this._historyIdx <= 0) {
          this._historyIdx = -1;
          stdinInput.value = "";
          return;
        }
        e.preventDefault();
        this._historyIdx--;
        stdinInput.value = this._history[this._history.length - 1 - this._historyIdx] ?? "";
      }
    });

    const sigintBtn = document.createElement("button");
    sigintBtn.type = "button";
    sigintBtn.className = "btn";
    sigintBtn.title = "Send SIGINT (Ctrl+C)";
    sigintBtn.textContent = "^C";
    sigintBtn.addEventListener("click", () => this.sendInput("\x03"));

    const sendBtn = document.createElement("button");
    sendBtn.type = "submit";
    sendBtn.className = "btn";
    sendBtn.textContent = "Send";

    stdinBar.addEventListener("submit", (e) => {
      e.preventDefault();
      if (this.hasAttribute("readonly")) return;
      const cmd = stdinInput.value;
      if (cmd) {
        this._history.push(cmd);
        if (this._history.length > 100) this._history.shift();
      }
      this._historyIdx = -1;
      stdinInput.value = "";
      this.sendInput(`${cmd}\n`);
    });

    stdinBar.append(sigil, stdinInput, sigintBtn, sendBtn);
    fallbackWrap.append(screen, stdinBar);

    const probe = document.createElement("span");
    probe.className = "measure-probe";
    probe.textContent = "0123456789";

    viewport.append(xtermHost, fallbackWrap, probe);
    this._root.append(header, viewport);

    this._els = {
      statusDot,
      title,
      statusText,
      modeBadge,
      roBadge,
      reconnectBtn,
      viewport,
      xtermHost,
      fallbackWrap,
      screen,
      stdinBar,
      stdinInput,
      probe,
    };
  }

  get sandboxId() {
    return this.getAttribute("sandbox-id") || "";
  }

  set sandboxId(v) {
    if (v == null) this.removeAttribute("sandbox-id");
    else this.setAttribute("sandbox-id", String(v));
  }

  get ptyId() {
    return this.getAttribute("pty-id") || "";
  }

  set ptyId(v) {
    if (v == null) this.removeAttribute("pty-id");
    else this.setAttribute("pty-id", String(v));
  }

  get threadId() {
    return this.getAttribute("thread-id") || "";
  }

  set threadId(v) {
    if (v == null) this.removeAttribute("thread-id");
    else this.setAttribute("thread-id", String(v));
  }

  get ticket() {
    return this.getAttribute("ticket") || "";
  }

  set ticket(v) {
    if (v == null) this.removeAttribute("ticket");
    else this.setAttribute("ticket", String(v));
  }

  get status() {
    return this._status;
  }

  get _maxReconnect() {
    const parsed = Number.parseInt(this.getAttribute("max-reconnect") || "", 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_MAX_RECONNECT;
  }

  connectedCallback() {
    this._connected = true;
    this._applyReadonly();
    this._updateTitle();
    this._initRenderer();
    this._attachResizeObserver();
    window.addEventListener("noe-theme", this._onTheme);
    document.fonts?.ready.then(() => {
      if (!this._connected) return;
      this._xterm?.refresh(0, this._xterm.rows - 1);
      this.resize(true);
    });
    this.connect(true);
  }

  disconnectedCallback() {
    this._connected = false;
    window.removeEventListener("noe-theme", this._onTheme);
    this.disconnect();
    this._detachResizeObserver();
    if (this._resizeRaf) {
      cancelAnimationFrame(this._resizeRaf);
      this._resizeRaf = 0;
    }
    this._disposeXterm();
  }

  attributeChangedCallback(name, oldValue, newValue) {
    if (oldValue === newValue || this._consumingTicket) return;
    if (name === "readonly") {
      this._applyReadonly();
      if (this._xterm && this._xterm.options) {
        this._xterm.options.disableStdin = this.hasAttribute("readonly");
      }
      return;
    }
    if (name === "sandbox-id" || name === "pty-id" || name === "thread-id" || name === "ticket" || name === "ws-base") {
      this._updateTitle();
      if (this._connected) {
        this._resetSessionAndReconnect();
      }
    }
  }

  _requestTicket() {
    const controller = new AbortController();
    this._ticketRequest = controller;
    this._setStatus("connecting", "requesting ticket");
    const readOnly = this.hasAttribute("readonly");
    this.dispatchEvent(new CustomEvent("noe-pty-ticket-request", {
      bubbles: true,
      composed: true,
      detail: {
        sandboxId: this.sandboxId,
        ptyId: this.ptyId,
        threadId: this.threadId,
        mode: readOnly ? "readonly" : "interactive",
        readOnly,
        signal: controller.signal,
        respond: (result) => {
          if (controller.signal.aborted || !this._connected) return;
          this._ticketRequest = null;
          if (!result?.ticket) {
            this._setStatus("error", "ticket unavailable");
            return;
          }
          if (result.readOnly) this.setAttribute("readonly", "");
          this._openSocket(result.ticket);
        },
      },
    }));
  }

  _applyReadonly() {
    const ro = this.hasAttribute("readonly");
    this._els.roBadge.hidden = !ro;
    this._els.stdinBar.hidden = ro || Boolean(this._xterm);
    this._els.stdinInput.disabled = ro;
  }

  _updateTitle() {
    if (this.sandboxId && this.ptyId) {
      this._els.title.textContent = `${this.sandboxId} / ${this.ptyId}`;
    } else if (this.ptyId) {
      this._els.title.textContent = this.ptyId;
    } else {
      this._els.title.textContent = "Terminal";
    }
  }

  _setStatus(status, labelOverride = null, extra = {}) {
    this._status = status;
    this._els.statusDot.setAttribute("data-status", status);
    this._els.statusText.textContent = labelOverride || status;
    this.dispatchEvent(
      new CustomEvent("noe-terminal-status", {
        bubbles: true,
        composed: true,
        detail: {
          status,
          sandboxId: this.sandboxId,
          ptyId: this.ptyId,
          threadId: this.threadId,
          mode: this._xterm ? "xterm" : "fallback",
          ...extra,
        },
      }),
    );
  }

  _terminalTheme() {
    const style = getComputedStyle(this);
    const token = (name, fallback) => style.getPropertyValue(name).trim() || fallback;
    const action = token("--noe-action", "#3d9cff");
    return {
      background: token("--noe-bg", "#000000"),
      foreground: token("--noe-text", "#ededed"),
      cursor: action,
      selectionBackground: /^#[a-f0-9]{6}$/i.test(action) ? action + "59" : action,
      black: "#000000",
      red: "#ff4f5e",
      green: "#2ee59d",
      yellow: "#ffe14d",
      blue: "#3d9cff",
      magenta: action,
      cyan: "#22d3ee",
      white: "#ededed",
      brightBlack: "#6e7681",
      brightRed: "#ff7280",
      brightGreen: "#5ef0b6",
      brightYellow: "#ffeb85",
      brightBlue: "#70b8ff",
      brightMagenta: action,
      brightCyan: "#5de6fa",
      brightWhite: "#ffffff",
    };
  }

  _initRenderer() {
    if (this._xterm) return;
    const TerminalCtor = globalThis.Terminal;
    if (typeof TerminalCtor === "function") {
      try {
        const term = new TerminalCtor({
          cursorBlink: !this.hasAttribute("readonly"),
          disableStdin: this.hasAttribute("readonly"),
          convertEol: false,
          scrollback: 2000,
          fontFamily:
            getComputedStyle(this).getPropertyValue("--noe-font-mono").trim() ||
            '"JetBrains Mono", ui-monospace, "Cascadia Code", Menlo, Consolas, monospace',
          fontSize: 12,
          theme: this._terminalTheme(),
        });

        const FitCtor = globalThis.FitAddon?.FitAddon;
        if (typeof FitCtor === "function") {
          this._fitAddon = new FitCtor();
          term.loadAddon(this._fitAddon);
        }

        this._els.fallbackWrap.hidden = true;
        this._els.xtermHost.hidden = false;
        term.open(this._els.xtermHost);
        if (this._fitAddon) {
          this._fitAddon.fit();
        }

        const onDataSub = term.onData((data) => {
          if (!this.hasAttribute("readonly")) {
            this.sendInput(data);
          }
        });
        const onResizeSub = term.onResize(({ cols, rows }) => {
          this._sendResize(cols, rows);
        });
        this._xtermDisposables.push(onDataSub, onResizeSub);
        this._xterm = term;
        this._els.modeBadge.textContent = "xterm.js";
        return;
      } catch {
        this._disposeXterm();
      }
    }

    this._els.xtermHost.hidden = true;
    this._els.fallbackWrap.hidden = false;
    this._els.modeBadge.textContent = "ANSI fallback";
    this._applyReadonly();
  }

  _disposeXterm() {
    for (const d of this._xtermDisposables) {
      try {
        d?.dispose?.();
      } catch {
        // Ignore disposal errors.
      }
    }
    this._xtermDisposables = [];
    this._fitAddon = null;
    if (this._xterm) {
      try {
        this._xterm.dispose();
      } catch {
        // Ignore disposal errors.
      }
      this._xterm = null;
    }
    this._els.xtermHost.replaceChildren();
  }

  _buildWsUrl(value) {
    let base = this.getAttribute("ws-base") || "";
    if (!base) {
      const loc = globalThis.location;
      const proto = loc?.protocol === "https:" ? "wss:" : "ws:";
      const host = loc?.host || "localhost";
      base = `${proto}//${host}`;
    } else {
      base = base.replace(/\/+$/, "");
      if (!/^wss?:\/\//i.test(base)) {
        const loc = globalThis.location;
        const proto = loc?.protocol === "https:" ? "wss:" : "ws:";
        base = `${proto}//${base}`;
      }
    }
    const sandbox = encodeURIComponent(this.sandboxId);
    const pty = encodeURIComponent(this.ptyId);
    const ticket = encodeURIComponent(value);
    return `${base}/ws/pty/${sandbox}/${pty}?ticket=${ticket}`;
  }

  _resetSessionAndReconnect() {
    this.disconnect();
    this._decoder = new TextDecoder("utf-8", { fatal: false });
    this._escBuffer = "";
    this._lastCols = 0;
    this._lastRows = 0;
    this._reconnectAttempts = 0;
    this.clear();
    this.connect(true);
  }

  connect(resetAttempts = false) {
    if (!this._connected) return;
    if (resetAttempts) this._reconnectAttempts = 0;
    this._ticketRequest?.abort();
    this._clearReconnectTimer();
    this._closeSocketOnly(1000, "reconnect");
    this._intentionalClose = false;
    if (!this.sandboxId || !this.ptyId) {
      this._setStatus("idle", "awaiting session");
      return;
    }

    // Tickets are single-use. Consume an SSR ticket once, then request a fresh one per attempt.
    const ticket = this.ticket;
    if (!ticket) {
      this._requestTicket();
      return;
    }
    this._consumingTicket = true;
    this.removeAttribute("ticket");
    this._consumingTicket = false;
    this._openSocket(ticket);
  }

  _openSocket(ticket) {
    const url = this._buildWsUrl(ticket);
    this._setStatus("connecting", this._reconnectAttempts ? "reconnecting" : "connecting");

    let ws;
    try {
      ws = new WebSocket(url);
    } catch {
      this._setStatus("error", "connect failed");
      return;
    }

    ws.binaryType = "arraybuffer";
    this._ws = ws;
    let opened = false;

    ws.addEventListener("open", () => {
      if (this._ws !== ws) return;
      opened = true;
      this._reconnectAttempts = 0;
      this._setStatus("connected", "connected");
      if (!this.hasAttribute("readonly")) {
        this.resize(true);
      }
    });

    ws.addEventListener("message", (event) => {
      if (this._ws !== ws) return;
      this._handleMessage(event.data);
    });

    ws.addEventListener("error", () => {
      if (this._ws !== ws) return;
      this._setStatus("error", "socket error");
    });

    ws.addEventListener("close", (event) => {
      if (this._ws !== ws) return;
      this._ws = null;
      if (this._intentionalClose || !this._connected) {
        this._setStatus("idle", "closed", { code: event.code, reason: event.reason });
        return;
      }

      const preOpenAuthReject = !opened && event.code === 1006;
      if (AUTH_CLOSE_CODES.has(event.code) || preOpenAuthReject) {
        this._setStatus("error", "auth rejected", { code: event.code, reason: event.reason });
        if (this._reconnectAttempts < this._maxReconnect) this._scheduleReconnect(event.code, event.reason);
        return;
      }

      if (event.code === 1000) {
        this._setStatus("idle", "exited", { code: event.code, reason: event.reason });
        return;
      }

      if (this._reconnectAttempts < this._maxReconnect) {
        this._scheduleReconnect(event.code, event.reason);
      } else {
        this._setStatus("error", "disconnected", { code: event.code, reason: event.reason });
      }
    });
  }

  disconnect() {
    this._ticketRequest?.abort();
    this._ticketRequest = null;
    this._intentionalClose = true;
    this._clearReconnectTimer();
    this._closeSocketOnly(1000, "teardown");
    if (this._connected) {
      this._setStatus("idle", "disconnected");
    }
  }

  _closeSocketOnly(code, reason) {
    const prev = this._ws;
    this._ws = null;
    if (!prev) return;
    try {
      if (prev.readyState === WebSocket.OPEN || prev.readyState === WebSocket.CONNECTING) {
        prev.close(code, reason);
      }
    } catch {
      // Ignore close errors during teardown.
    }
  }

  _clearReconnectTimer() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _scheduleReconnect(code, reason) {
    const attempt = ++this._reconnectAttempts;
    const exp = Math.min(500 * 2 ** (attempt - 1), MAX_BACKOFF_MS);
    const delay = Math.round(exp + Math.random() * 250);
    this._setStatus("reconnecting", `retrying (${attempt}/${this._maxReconnect})`, { code, reason, delayMs: delay });
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (this._connected && !this._intentionalClose) {
        this.connect(false);
      }
    }, delay);
  }

  _handleMessage(data) {
    if (typeof data === "string") {
      this.write(data);
      return;
    }
    if (data instanceof ArrayBuffer) {
      const text = this._decoder.decode(new Uint8Array(data), { stream: true });
      if (text) this.write(text);
      return;
    }
    if (ArrayBuffer.isView(data)) {
      const text = this._decoder.decode(data, { stream: true });
      if (text) this.write(text);
      return;
    }
    if (typeof Blob !== "undefined" && data instanceof Blob) {
      data.arrayBuffer().then((buf) => {
        if (!this._connected) return;
        const text = this._decoder.decode(new Uint8Array(buf), { stream: true });
        if (text) this.write(text);
      }).catch(() => {});
    }
  }

  sendInput(data) {
    if (this.hasAttribute("readonly")) return false;
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN) return false;
    const str = String(data);
    this._ws.send(str);
    return true;
  }

  _sendResize(cols, rows, force = false) {
    if (this.hasAttribute("readonly")) return;
    const c = Math.max(MIN_COLS, Math.min(MAX_COLS, Math.floor(cols || 0)));
    const r = Math.max(MIN_ROWS, Math.min(MAX_ROWS, Math.floor(rows || 0)));
    if (!force && c === this._lastCols && r === this._lastRows) return;
    this._lastCols = c;
    this._lastRows = r;
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN) return;
    this._ws.send(JSON.stringify({ type: "resize", cols: c, rows: r }));
  }

  _measureFallbackGrid() {
    const screen = this._els.screen;
    const probeRect = this._els.probe.getBoundingClientRect();
    const screenRect = screen.getBoundingClientRect();
    const charW = probeRect.width > 0 ? probeRect.width / 10 : 7.2;
    const lineH = probeRect.height > 0 ? probeRect.height : 17.4;
    const usableW = Math.max(0, screenRect.width - 24);
    const usableH = Math.max(0, screenRect.height - 20);
    const cols = Math.floor(usableW / charW);
    const rows = Math.floor(usableH / lineH);
    return { cols, rows };
  }

  resize(force = false) {
    if (this._xterm) {
      if (this._fitAddon) {
        try {
          this._fitAddon.fit();
        } catch {
          // Ignore fit errors when hidden.
        }
      }
      if (!this.hasAttribute("readonly")) {
        this._sendResize(this._xterm.cols, this._xterm.rows, force);
      }
      return;
    }
    if (this.hasAttribute("readonly")) return;
    const { cols, rows } = this._measureFallbackGrid();
    if (cols > 0 && rows > 0) {
      this._sendResize(cols, rows, force);
    }
  }

  _attachResizeObserver() {
    if (typeof ResizeObserver === "undefined" || this._resizeObserver) return;
    this._resizeObserver = new ResizeObserver(() => {
      if (this._resizeRaf) cancelAnimationFrame(this._resizeRaf);
      this._resizeRaf = requestAnimationFrame(() => {
        this._resizeRaf = 0;
        this.resize(false);
      });
    });
    this._resizeObserver.observe(this._els.viewport);
  }

  _detachResizeObserver() {
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }
  }

  clear() {
    if (this._xterm) {
      this._xterm.clear();
      return;
    }
    this._sgr = defaultSgrState();
    this._escBuffer = "";
    this._lineNodes = [];
    this._currentLineEl = null;
    this._currentSegments = [];
    this._truncated = false;
    this._els.screen.replaceChildren();
  }

  write(data) {
    const text = String(data ?? "");
    if (!text) return;
    if (this._xterm) {
      this._xterm.write(text);
      return;
    }
    this._writeAnsiFallback(text);
  }

  _writeAnsiFallback(chunk) {
    const screen = this._els.screen;
    const stickBottom = screen.scrollHeight - screen.scrollTop - screen.clientHeight <= 48;

    const input = this._escBuffer + chunk;
    this._escBuffer = "";

    let i = 0;
    let textBuf = "";
    const flushText = () => {
      if (!textBuf) return;
      this._appendFallbackText(textBuf);
      textBuf = "";
    };

    while (i < input.length) {
      const ch = input[i];
      if (ch === "\x1b") {
        flushText();
        const next = input[i + 1];
        if (next === undefined) {
          this._escBuffer = input.slice(i);
          break;
        }
        if (next === "[") {
          // CSI sequence: ESC [ params finalByte
          let j = i + 2;
          while (j < input.length && input.charCodeAt(j) >= 0x20 && input.charCodeAt(j) <= 0x3f) {
            j++;
          }
          if (j >= input.length) {
            this._escBuffer = input.slice(i);
            break;
          }
          const params = input.slice(i + 2, j);
          const final = input[j];
          if (final === "m") {
            applySgrCodes(this._sgr, params);
          } else if (final === "J" && (params === "2" || params === "3")) {
            this.clear();
          }
          i = j + 1;
          continue;
        }
        if (next === "]") {
          // OSC sequence: terminated by BEL (\x07) or ST (ESC \)
          let j = i + 2;
          let found = -1;
          while (j < input.length) {
            if (input[j] === "\x07") {
              found = j + 1;
              break;
            }
            if (input[j] === "\x1b" && input[j + 1] === "\\") {
              found = j + 2;
              break;
            }
            j++;
          }
          if (found === -1) {
            if (input.length - i < 2048) {
              this._escBuffer = input.slice(i);
            }
            break;
          }
          i = found;
          continue;
        }
        if (next === "P" || next === "_" || next === "^") {
          // DCS / APC / PM string terminated by ST
          const endIdx = input.indexOf("\x1b\\", i + 2);
          if (endIdx === -1) {
            if (input.length - i < 2048) this._escBuffer = input.slice(i);
            break;
          }
          i = endIdx + 2;
          continue;
        }
        // Other 2-byte ESC sequence (ignored safely).
        i += 2;
        continue;
      }

      if (ch === "\n") {
        flushText();
        this._finishFallbackLine();
        i++;
        continue;
      }
      if (ch === "\r") {
        flushText();
        if (input[i + 1] === "\n") {
          this._finishFallbackLine();
          i += 2;
        } else {
          this._resetCurrentFallbackLine();
          i++;
        }
        continue;
      }
      if (ch === "\b") {
        flushText();
        this._backspaceFallbackLine();
        i++;
        continue;
      }
      const code = ch.charCodeAt(0);
      if (code < 0x20 && ch !== "\t") {
        i++;
        continue;
      }
      textBuf += ch;
      i++;
    }

    flushText();
    this._renderCurrentLine();

    if (stickBottom) {
      screen.scrollTop = screen.scrollHeight;
    }
  }

  _ensureCurrentLine() {
    if (this._currentLineEl) return;
    const div = document.createElement("div");
    this._currentLineEl = div;
    this._currentSegments = [];
    this._lineNodes.push(div);
    this._els.screen.append(div);
    this._trimFallbackLines();
  }

  _trimFallbackLines() {
    while (this._lineNodes.length > MAX_FALLBACK_LINES) {
      const oldest = this._lineNodes.shift();
      if (oldest && oldest.parentNode) {
        oldest.parentNode.removeChild(oldest);
      }
      if (!this._truncated) {
        this._truncated = true;
        const marker = document.createElement("div");
        marker.className = "line-truncated";
        marker.textContent = "… earlier terminal output truncated …";
        this._els.screen.prepend(marker);
      }
    }
  }

  _appendFallbackText(text) {
    this._ensureCurrentLine();
    const last = this._currentSegments[this._currentSegments.length - 1];
    if (last && sgrEqual(last.state, this._sgr)) {
      last.text += text;
    } else {
      this._currentSegments.push({ text, state: cloneSgrState(this._sgr) });
    }
  }

  _backspaceFallbackLine() {
    if (this._currentSegments.length === 0) return;
    const last = this._currentSegments[this._currentSegments.length - 1];
    if (last.text.length > 1) {
      last.text = last.text.slice(0, -1);
    } else {
      this._currentSegments.pop();
    }
  }

  _resetCurrentFallbackLine() {
    this._ensureCurrentLine();
    this._currentSegments = [];
  }

  _finishFallbackLine() {
    this._ensureCurrentLine();
    this._renderCurrentLine();
    this._currentLineEl = null;
    this._currentSegments = [];
    this._ensureCurrentLine();
  }

  _renderCurrentLine() {
    if (!this._currentLineEl) return;
    const frag = document.createDocumentFragment();
    for (const seg of this._currentSegments) {
      const node = createStyledNode(seg.text, seg.state);
      if (node) frag.append(node);
    }
    this._currentLineEl.replaceChildren(frag);
  }
}

if (globalThis.customElements && !globalThis.customElements.get("noe-terminal")) {
  globalThis.customElements.define("noe-terminal", NoeTerminalElement);
}
