// Noe PTY terminal for Blazor (ES module). xterm.js draws the screen; this module requests a single-use ticket from
// POST /cmd/pty/tickets, streams the PTY over the authenticated /ws/pty/{sandboxId}/{ptyId}?ticket=... WebSocket,
// reports resizes ({type:"resize",cols,rows}) and tears everything down cleanly. Owns only the empty host element Blazor
// gives it. xterm.js is vendored in /js/xterm and loads with the first terminal, so other pages do not pay for it.

import { readPreferences } from "./noe-preferences.js";

const RUNTIME = "/js/xterm/";
const TICKET_ENDPOINT = "/cmd/pty/tickets";
const AUTH_CLOSE_CODES = new Set([1008, 4401, 4403]);
const SCROLLBACK = 10_000;
const MAX_RECONNECTS = 5;
const MIN_COLS = 20;
const MAX_COLS = 400;
const MIN_ROWS = 5;
const MAX_ROWS = 200;

const ANSI = [
  "#3b3b42", "#ff6370", "#35d99a", "#f5b14c", "#57a8ff", "#2fc7dd", "#38d3e6", "#d6d6db",
  "#7d7d88", "#ff8a94", "#6cecb8", "#ffcb7d", "#8ac4ff", "#7be0ef", "#86ecf5", "#ffffff",
];
const ANSI_NAMES = [
  "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
  "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite",
];

let nextId = 1;
let runtime;
const terminals = new Map();

function loadRuntime() {
  runtime ??= Promise.all(["xterm", "addon-fit", "addon-search", "addon-web-links", "addon-unicode11"].map((name) => import(`${RUNTIME}${name}.js`)))
    .then((modules) => Object.assign({}, ...modules))
    .catch((error) => {
      runtime = undefined;
      throw error;
    });
  return runtime;
}

const hex = (r, g, b) => `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;

// Convert sRGB to the two chromatic Oklab axes, and move violet hues of the 256-color cube to the product blue.
function cubeColor(r, g, b) {
  if (r === g && g === b) return hex(r, g, b);
  const linear = (v) => (v <= 10 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4);
  const red = linear(r), green = linear(g), blue = linear(b);
  const l = Math.cbrt(0.4122214708 * red + 0.5363325363 * green + 0.0514459929 * blue);
  const m = Math.cbrt(0.2119034982 * red + 0.6806995451 * green + 0.1073969566 * blue);
  const s = Math.cbrt(0.0883024619 * red + 0.2817188376 * green + 0.6299787005 * blue);
  const a = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
  const axisB = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
  const hue = ((Math.atan2(axisB, a) * 180) / Math.PI + 360) % 360;
  return hue >= 270 && hue <= 330 ? "#57a8ff" : hex(r, g, b);
}

function extendedAnsi() {
  const scale = [0, 95, 135, 175, 215, 255];
  const colors = [];
  for (const r of scale) for (const g of scale) for (const b of scale) colors.push(cubeColor(r, g, b));
  for (let i = 0; i < 24; i++) colors.push(hex(8 + i * 10, 8 + i * 10, 8 + i * 10));
  return colors;
}

function theme(host) {
  const css = getComputedStyle(host);
  const token = (name, fallback) => css.getPropertyValue(name).trim() || fallback;
  const background = token("--noe-rail", "#0c0c0e");
  const accent = token("--noe-action", "#3d9cff");
  return {
    background,
    foreground: token("--noe-text", "#f4f4f6"),
    cursor: accent,
    cursorAccent: background,
    selectionBackground: `${accent}55`,
    selectionInactiveBackground: `${accent}33`,
    scrollbarSliderBackground: "#ffffff1f",
    scrollbarSliderHoverBackground: "#ffffff38",
    scrollbarSliderActiveBackground: "#ffffff4d",
    overviewRulerBorder: "#00000000",
    ...Object.fromEntries(ANSI_NAMES.map((name, i) => [name, ANSI[i]])),
    extendedAnsi: extendedAnsi(),
  };
}

const FIND_COLORS = {
  decorations: {
    matchBackground: "#5c4a1f",
    matchOverviewRuler: "#f5b14c",
    activeMatchBackground: "#a87412",
    activeMatchColorOverviewRuler: "#ffcb7d",
  },
};

const KEYS = {
  Escape: "\u001b", Tab: "\t", ArrowUp: "\u001b[A", ArrowDown: "\u001b[B", ArrowRight: "\u001b[C", ArrowLeft: "\u001b[D",
};

const fontSize = () => Number(readPreferences().fontSize) || 13;

document.addEventListener("noe-editor-font-size", ({ detail }) => {
  for (const terminal of terminals.values()) terminal.setFontSize(detail);
});

class NoeTerminal {
  constructor(host, dotnetRef, opts) {
    this.host = host;
    this.dotnetRef = dotnetRef;
    this.opts = opts;
    this.ws = null;
    this.attempts = 0;
    this.closed = false;
    this.lastSize = "";
    this.ctrl = false;
    this.pending = "";
    this.listeners = new AbortController();
  }

  async open() {
    const [lib] = await Promise.all([loadRuntime(), document.fonts?.load(`${fontSize()}px "JetBrains Mono"`).catch(() => {})]);
    if (this.closed) return;
    const term = new lib.Terminal({
      allowProposedApi: true,
      cursorBlink: !this.opts.readOnly && !matchMedia("(prefers-reduced-motion: reduce)").matches,
      cursorStyle: "bar",
      cursorWidth: 2,
      cursorInactiveStyle: this.opts.readOnly ? "none" : "outline",
      disableStdin: Boolean(this.opts.readOnly),
      drawBoldTextInBrightColors: false,
      fontFamily: getComputedStyle(this.host).getPropertyValue("--noe-font-mono") || "monospace",
      fontSize: fontSize(),
      fontWeightBold: "600",
      lineHeight: 1.25,
      macOptionIsMeta: true,
      minimumContrastRatio: 4.5,
      overviewRuler: { width: 10 },
      rightClickSelectsWord: true,
      scrollback: SCROLLBACK,
      theme: theme(this.host),
    });
    this.term = term;
    this.fit = new lib.FitAddon();
    this.search = new lib.SearchAddon();
    term.loadAddon(this.fit);
    term.loadAddon(this.search);
    term.loadAddon(new lib.Unicode11Addon());
    term.unicode.activeVersion = "11";
    term.loadAddon(new lib.WebLinksAddon((_, uri) => window.open(uri, "_blank", "noopener,noreferrer")));
    this.host.replaceChildren();
    term.open(this.host);
    term.textarea?.setAttribute("aria-label", this.opts.readOnly ? "Terminal output" : "Terminal input");

    term.onData((data) => this.input(data));
    term.onBinary((data) => this.sendBytes(Uint8Array.from(data, (ch) => ch.charCodeAt(0))));
    term.onResize(() => this.reportSize());
    term.attachCustomKeyEventHandler((event) => this.handleKey(event));
    this.search.onDidChangeResults(({ resultIndex, resultCount }) => this.notify("OnFindResults", resultIndex, resultCount));

    this.host.noeCopyValue = () => term.getSelection() || this.allText();
    this.resizeObserver = new ResizeObserver(() => this.scheduleFit());
    this.resizeObserver.observe(this.host);
    this.wireTouchKeys();
    this.refit();

    if (this.opts.sample) {
      term.write(this.opts.sample);
      this.status("sample");
    } else if (this.opts.sandboxId && this.opts.ptyId) {
      this.connect();
    }
  }

  // Esc, Tab, Ctrl and the arrows for phones and tablets, whose keyboards lack them (TerminalPane.razor).
  wireTouchKeys() {
    const bar = this.host.closest(".noe-term")?.querySelector("[data-term-keys]");
    if (!bar) return;
    const { signal } = this.listeners;
    this.ctrlKey = bar.querySelector('[data-key="Control"]');
    bar.addEventListener("pointerdown", (event) => event.preventDefault(), { signal }); // Keep the on-screen keyboard open.
    bar.addEventListener("click", (event) => {
      const key = event.target.closest("[data-key]")?.dataset.key;
      if (!key) return;
      if (key === "Control") this.setCtrl(!this.ctrl);
      else {
        const arrow = key.startsWith("Arrow") && this.term.modes.applicationCursorKeysMode;
        this.input(arrow ? KEYS[key].replace("[", "O") : (KEYS[key] ?? key));
      }
      this.term.focus();
    }, { signal });
  }

  setCtrl(on) {
    this.ctrl = on;
    this.ctrlKey?.setAttribute("aria-pressed", String(on));
  }

  handleKey(event) {
    if (event.type !== "keydown") return true;
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    if (mod && key === "f" && (event.shiftKey || event.metaKey)) {
      event.preventDefault();
      this.notify("OnFindRequested");
      return false;
    }
    if (mod && key === "c" && (event.shiftKey || this.term.hasSelection())) {
      event.preventDefault();
      const text = this.term.getSelection();
      if (text) navigator.clipboard?.writeText(text).catch(() => {});
      return false;
    }
    // Let the browser raise its paste event: xterm.js handles it, with bracketed paste.
    if (mod && key === "v") return false;
    return true;
  }

  notify(method, ...args) {
    this.dotnetRef?.invokeMethodAsync(method, ...args).catch(() => {});
  }

  status(value) {
    this.notify("OnTerminalStatus", value);
  }

  scheduleFit() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.refit();
    });
  }

  refit() {
    if (!this.term || !this.host.clientWidth || !this.host.clientHeight) return;
    const size = this.fit.proposeDimensions();
    if (!size || Number.isNaN(size.cols) || Number.isNaN(size.rows)) return;
    const cols = Math.max(MIN_COLS, Math.min(MAX_COLS, size.cols));
    const rows = Math.max(MIN_ROWS, Math.min(MAX_ROWS, size.rows));
    if (cols !== this.term.cols || rows !== this.term.rows) this.term.resize(cols, rows);
    this.reportSize();
  }

  reportSize() {
    const { cols, rows } = this.term;
    const size = `${cols}x${rows}`;
    if (size === this.lastSize || this.opts.readOnly || this.ws?.readyState !== WebSocket.OPEN) return;
    this.lastSize = size;
    this.ws.send(JSON.stringify({ type: "resize", cols, rows }));
  }

  setFontSize(size) {
    if (!this.term) return;
    this.term.options.fontSize = size;
    this.refit();
  }

  allText() {
    const buffer = this.term.buffer.active;
    let text = "";
    for (let i = 0; i < buffer.length; i++) {
      const line = buffer.getLine(i);
      text += (i && !line.isWrapped ? "\n" : "") + line.translateToString(!buffer.getLine(i + 1)?.isWrapped);
    }
    return text.trimEnd();
  }

  async connect() {
    this.status("connecting");
    let ticket;
    try {
      const response = await fetch(TICKET_ENDPOINT, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-Noe-Csrf": "1" },
        body: JSON.stringify({ sandboxId: this.opts.sandboxId, ptyId: this.opts.ptyId, readOnly: Boolean(this.opts.readOnly) }),
      });
      if (!response.ok) throw new Error(`ticket ${response.status}`);
      ticket = await response.json();
    } catch {
      this.status("error");
      this.scheduleReconnect();
      return;
    }
    if (this.closed) return;
    const path = ticket.wsPath || `/ws/pty/${encodeURIComponent(this.opts.sandboxId)}/${encodeURIComponent(this.opts.ptyId)}`;
    const scheme = location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${scheme}//${location.host}${path}${path.includes("?") ? "&" : "?"}ticket=${encodeURIComponent(ticket.ticket)}`;
    let ws;
    try {
      ws = new WebSocket(url);
    } catch {
      this.status("error");
      this.scheduleReconnect();
      return;
    }
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.addEventListener("open", () => {
      this.attempts = 0;
      this.lastSize = "";
      this.status("open");
      this.refit();
    });
    ws.addEventListener("message", ({ data }) => this.term?.write(typeof data === "string" ? data : new Uint8Array(data)));
    ws.addEventListener("close", (event) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.closed) return;
      if (AUTH_CLOSE_CODES.has(event.code)) {
        this.status("error");
        return;
      }
      this.status("closed");
      this.scheduleReconnect();
    });
  }

  scheduleReconnect() {
    if (this.closed || this.attempts >= MAX_RECONNECTS) return;
    const delay = Math.min(15000, 500 * 2 ** this.attempts++);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  reconnect() {
    clearTimeout(this.retryTimer);
    this.attempts = 0;
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close(1000, "reconnect");
    } catch {
      // Already closing.
    }
    this.connect();
  }

  input(data) {
    if (this.ctrl && data.length === 1) {
      const code = data.toUpperCase().charCodeAt(0);
      if (code >= 64 && code <= 95) data = String.fromCharCode(code - 64);
      this.setCtrl(false);
    }
    return this.send(data);
  }

  send(text) {
    if (this.opts.readOnly || this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(String(text));
    return true;
  }

  sendBytes(bytes) {
    if (!this.opts.readOnly && this.ws?.readyState === WebSocket.OPEN) this.ws.send(bytes);
  }

  close() {
    this.closed = true;
    clearTimeout(this.retryTimer);
    if (this.raf) cancelAnimationFrame(this.raf);
    this.resizeObserver?.disconnect();
    this.listeners.abort();
    const ws = this.ws;
    this.ws = null;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      try {
        ws.close(1000, "closed");
      } catch {
        // Already closing.
      }
    }
    delete this.host.noeCopyValue;
    this.term?.dispose();
    this.host.replaceChildren();
  }
}

/** Mounts a terminal into an empty host and connects. Returns a terminal id. */
export async function connect(host, dotnetRef, options) {
  if (!host) return null;
  const id = `noe-term-${nextId++}`;
  const terminal = new NoeTerminal(host, dotnetRef, { sandboxId: "", ptyId: "", readOnly: false, sample: null, ...(options ?? {}) });
  terminals.set(id, terminal);
  try {
    await terminal.open();
  } catch (error) {
    console.error("The terminal could not start.", error);
    terminal.status("error");
  }
  return id;
}

export function reconnect(id) {
  const terminal = terminals.get(id);
  if (terminal?.term) terminal.reconnect();
}

export function write(id, text) {
  terminals.get(id)?.term?.write(String(text ?? ""));
}

export function sendInput(id, text) {
  return terminals.get(id)?.send(text) ?? false;
}

export function clear(id) {
  const terminal = terminals.get(id);
  terminal?.term?.clear();
  terminal?.term?.focus();
}

/** Finds text. `direction` is 1 for the next match, -1 for the previous one and 0 while typing. */
export function find(id, text, direction) {
  const search = terminals.get(id)?.search;
  if (!search) return;
  if (!text) search.clearDecorations();
  else if (direction < 0) search.findPrevious(text, FIND_COLORS);
  else search.findNext(text, { ...FIND_COLORS, incremental: !direction });
}

export function endFind(id) {
  const terminal = terminals.get(id);
  terminal?.search?.clearDecorations();
  terminal?.term?.focus();
}

export function disconnect(id) {
  const terminal = terminals.get(id);
  if (!terminal) return;
  terminals.delete(id);
  terminal.close();
}
