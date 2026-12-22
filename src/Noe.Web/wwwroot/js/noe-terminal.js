// Noe PTY terminal for Blazor (ES module), powered by Vercel's @wterm/dom + Zig WASM core.
// Requests a single-use ticket from POST /cmd/pty/tickets in parallel with loading wterm, connects immediately
// to /ws/pty/{sandboxId}/{ptyId}?ticket=...&cols=C&rows=R, renders with wterm's hybrid WebGL2 + DOM engine
// (GPU speed during bursts, native DOM selection/search/accessibility), and tears everything down cleanly.

import { readPreferences } from "./noe-preferences.js";

const WTERM_VERSION = "0.6.1";
const WTERM_JS = `/js/wterm/wterm.js?v=${WTERM_VERSION}`;
const WTERM_WASM = `/js/wterm/wterm.wasm?v=${WTERM_VERSION}`;
const TICKET_ENDPOINT = "/cmd/pty/tickets";
const AUTH_CLOSE_CODES = new Set([1008, 4401, 4403]);
const SCROLLBACK = 10_000;
const MAX_RECONNECTS = 9;
const MIN_COLS = 20;
const MAX_COLS = 400;
const MIN_ROWS = 5;
const MAX_ROWS = 200;

const KEYS = {
  Escape: "\u001b",
  Tab: "\t",
  ArrowUp: "\u001b[A",
  ArrowDown: "\u001b[B",
  ArrowRight: "\u001b[C",
  ArrowLeft: "\u001b[D",
};

let nextId = 1;
let runtimePromise;
let wasmPreloadStarted = false;
const terminals = new Map();

function loadRuntime() {
  runtimePromise ??= import(WTERM_JS).catch((error) => {
    runtimePromise = undefined;
    throw error;
  });
  return runtimePromise;
}

/** Preloads wterm.js and begins fetching wterm.wasm so opening the Terminal tab is instant. */
export function warm() {
  loadRuntime().catch(() => {});
  if (!wasmPreloadStarted && typeof document !== "undefined") {
    wasmPreloadStarted = true;
    const link = document.createElement("link");
    link.rel = "preload";
    link.as = "fetch";
    link.href = WTERM_WASM;
    link.crossOrigin = "anonymous";
    document.head?.appendChild(link);
  }
}

const fontSize = () => Number(readPreferences().fontSize) || 13;

function clampCols(n) {
  return Math.max(MIN_COLS, Math.min(MAX_COLS, Math.floor(n || 80)));
}

function clampRows(n) {
  return Math.max(MIN_ROWS, Math.min(MAX_ROWS, Math.floor(n || 24)));
}

function estimateGrid(host, sizePx) {
  const width = Math.max(0, (host?.clientWidth || 0) - 24);
  const height = Math.max(0, (host?.clientHeight || 0) - 16);
  if (!width || !height) return { cols: 80, rows: 24 };
  const charWidth = sizePx * 0.602;
  const rowHeight = Math.max(12, Math.ceil(sizePx * 1.28));
  return {
    cols: clampCols(width / charWidth),
    rows: clampRows(height / rowHeight),
  };
}

function parseOsc7Directory(uri) {
  if (!uri) return "";
  try {
    const parsed = new URL(uri);
    if (parsed.protocol === "file:") return decodeURIComponent(parsed.pathname);
  } catch {
    // Ignore malformed OSC 7 URIs.
  }
  return "";
}

document.addEventListener("noe-editor-font-size", ({ detail }) => {
  for (const terminal of terminals.values()) terminal.setFontSize(detail);
});

class NoeTerminal {
  constructor(host, dotnetRef, opts) {
    this.host = host;
    this.dotnetRef = dotnetRef;
    this.opts = opts;
    this.term = null;
    this.surface = null;
    this.ws = null;
    this.attempts = 0;
    this.closed = false;
    this.active = opts.active !== false;
    this.hasOutput = false;
    this.lastSize = "";
    this.ctrl = false;
    this.earlyChunks = [];
    this.listeners = new AbortController();
  }

  async open() {
    const size = fontSize();
    const initial = estimateGrid(this.host, size);
    const isLive = !this.opts.sample && Boolean(this.opts.sandboxId && this.opts.ptyId);

    // Start ticket + WebSocket handshake IMMEDIATELY in parallel with loading wterm.js + WASM.
    if (isLive) {
      this.connect(initial.cols, initial.rows);
    }

    const { WTerm } = await loadRuntime();
    if (this.closed) return;

    const surface = document.createElement("div");
    surface.className = "noe-term__surface";
    surface.style.setProperty("--term-font-size", `${size}px`);
    this.host.replaceChildren(surface);
    this.surface = surface;

    const term = new WTerm(surface, {
      cols: initial.cols,
      rows: initial.rows,
      wasmUrl: WTERM_WASM,
      scrollbackLines: SCROLLBACK,
      autoResize: true,
      renderer: "webgl",
      cursorBlink: !this.opts.readOnly && !matchMedia("(prefers-reduced-motion: reduce)").matches,
      renderingPaused: !this.active,
      onData: (data) => this.input(data),
      onBinary: (bytes) => this.sendBytes(bytes),
      onResize: (cols, rows) => this.reportSize(cols, rows),
      onTitle: (title) => {
        if (title) this.notify("OnTerminalTitle", title);
      },
      onWorkingDirectory: (uri) => {
        const path = parseOsc7Directory(uri);
        if (path) this.notify("OnWorkingDirectory", path);
      },
      onSearchChange: (state) => this.notify("OnFindResults", state.activeIndex, state.count),
    });

    await term.init();
    if (this.closed) {
      term.destroy();
      return;
    }

    this.term = term;
    const textarea = surface.querySelector("textarea");
    if (textarea) {
      textarea.setAttribute("aria-label", this.opts.readOnly ? "Terminal output" : "Terminal input");
      if (this.opts.readOnly) textarea.readOnly = true;
    }

    const { signal } = this.listeners;
    surface.addEventListener("keydown", (event) => this.handleKey(event), { capture: true, signal });
    this.wireTouchKeys();

    this.host.noeCopyValue = async () => {
      const selected = term.getSelectionText();
      if (selected) return selected;
      try {
        return (await term.readText()).trimEnd();
      } catch {
        return "";
      }
    };

    // Flush any PTY bytes that arrived while wterm was initializing.
    if (this.earlyChunks.length > 0) {
      for (const chunk of this.earlyChunks) this.writeChunk(chunk);
      this.earlyChunks.length = 0;
    }

    term.fit();
    this.reportSize(term.cols, term.rows);

    // Re-measure once web fonts settle without delaying initial terminal render.
    document.fonts?.ready?.then(() => {
      if (!this.closed && this.term && this.active) {
        this.term.fit();
        this.reportSize(this.term.cols, this.term.rows);
      }
    }).catch(() => {});

    if (this.opts.sample) {
      this.writeChunk(this.opts.sample);
      this.status("sample");
    } else if (this.active && !this.opts.readOnly) {
      term.focus();
    }
  }

  writeChunk(chunk) {
    if (!this.term) {
      this.earlyChunks.push(chunk);
      return;
    }
    if (!this.hasOutput) {
      this.hasOutput = true;
      this.host.dataset.ready = "true";
      this.notify("OnTerminalReady");
    }
    this.term.write(chunk);
  }

  // Esc, Tab, Ctrl and the arrows for phones and tablets, whose keyboards lack them (TerminalPane.razor).
  wireTouchKeys() {
    const bar = this.host.closest(".noe-term")?.querySelector("[data-term-keys]");
    if (!bar) return;
    const { signal } = this.listeners;
    this.ctrlKey = bar.querySelector('[data-key="Control"]');
    bar.addEventListener("pointerdown", (event) => event.preventDefault(), { signal });
    bar.addEventListener("click", (event) => {
      const key = event.target.closest("[data-key]")?.dataset.key;
      if (!key) return;
      if (key === "Control") this.setCtrl(!this.ctrl);
      else {
        const appKeys = Boolean(this.term?.bridge?.cursorKeysApp?.());
        const arrow = key.startsWith("Arrow") && appKeys;
        this.input(arrow ? KEYS[key].replace("[", "O") : (KEYS[key] ?? key));
      }
      this.term?.focus();
    }, { signal });
  }

  setCtrl(on) {
    this.ctrl = on;
    this.ctrlKey?.setAttribute("aria-pressed", String(on));
  }

  handleKey(event) {
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    if (mod && key === "f" && (event.shiftKey || event.metaKey)) {
      event.preventDefault();
      event.stopPropagation();
      this.notify("OnFindRequested");
      return;
    }
    if (mod && key === "c" && (event.shiftKey || Boolean(this.term?.getSelectionText()))) {
      const text = this.term?.getSelectionText();
      if (text) {
        event.preventDefault();
        event.stopPropagation();
        navigator.clipboard?.writeText(text).catch(() => {});
      }
      return;
    }
    if (event.metaKey && !event.ctrlKey && !event.altKey && key === "k") {
      event.preventDefault();
      event.stopPropagation();
      this.clear();
    }
  }

  notify(method, ...args) {
    this.dotnetRef?.invokeMethodAsync(method, ...args).catch(() => {});
  }

  status(value) {
    this.notify("OnTerminalStatus", value);
  }

  setActive(active) {
    this.active = Boolean(active);
    if (!this.term) return;
    this.term.setRenderingPaused(!this.active);
    if (this.active) {
      requestAnimationFrame(() => {
        if (this.closed || !this.term || !this.active) return;
        this.term.fit();
        this.reportSize(this.term.cols, this.term.rows);
        if (!this.opts.readOnly) this.term.focus();
      });
    }
  }

  focus() {
    if (!this.closed && this.term && !this.opts.readOnly) {
      this.term.fit();
      this.term.focus();
    }
  }

  reportSize(rawCols, rawRows) {
    if (!this.term) return;
    const cols = clampCols(rawCols ?? this.term.cols);
    const rows = clampRows(rawRows ?? this.term.rows);
    const size = `${cols}x${rows}`;
    if (size === this.lastSize || this.opts.readOnly || this.ws?.readyState !== WebSocket.OPEN) return;
    this.lastSize = size;
    this.ws.send(JSON.stringify({ type: "resize", cols, rows }));
  }

  setFontSize(size) {
    if (!this.surface || !this.term) return;
    this.surface.style.setProperty("--term-font-size", `${Number(size) || 13}px`);
    this.term.fit();
    this.reportSize(this.term.cols, this.term.rows);
  }

  clear() {
    if (!this.term) return;
    this.term.write("\x1b[3J\x1b[2J\x1b[H");
    if (!this.opts.readOnly) this.term.focus();
  }

  async connect(initialCols, initialRows) {
    this.status("connecting");
    let ticket;
    try {
      const response = await fetch(TICKET_ENDPOINT, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-Noe-Csrf": "1" },
        body: JSON.stringify({
          sandboxId: this.opts.sandboxId,
          ptyId: this.opts.ptyId,
          readOnly: Boolean(this.opts.readOnly),
        }),
      });
      if (!response.ok) throw new Error(`ticket ${response.status}`);
      ticket = await response.json();
    } catch {
      this.status("error");
      this.scheduleReconnect();
      return;
    }
    if (this.closed) return;

    const cols = clampCols(this.term?.cols ?? initialCols);
    const rows = clampRows(this.term?.rows ?? initialRows);
    const path = ticket.wsPath || `/ws/pty/${encodeURIComponent(this.opts.sandboxId)}/${encodeURIComponent(this.opts.ptyId)}`;
    const scheme = location.protocol === "https:" ? "wss:" : "ws:";
    const sep = path.includes("?") ? "&" : "?";
    const url = `${scheme}//${location.host}${path}${sep}ticket=${encodeURIComponent(ticket.ticket)}&cols=${cols}&rows=${rows}`;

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
    this.lastSize = `${cols}x${rows}`;

    ws.addEventListener("open", () => {
      if (this.ws !== ws) return;
      this.status("open");
      if (this.term) {
        this.term.fit();
        this.reportSize(this.term.cols, this.term.rows);
        if (this.active && !this.opts.readOnly) this.term.focus();
      }
    });

    let first = true;
    ws.addEventListener("message", ({ data }) => {
      if (this.ws !== ws) return;
      if (first) {
        first = false;
        this.attempts = 0;
        // The server sends what the terminal wrote before, so an old copy of it has to go.
        this.earlyChunks.length = 0;
        if (this.hasOutput) this.writeChunk("\x1bc");
      }
      this.writeChunk(typeof data === "string" ? data : new Uint8Array(data));
    });

    ws.addEventListener("close", (event) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.closed) return;
      if (AUTH_CLOSE_CODES.has(event.code)) {
        this.status("error");
        return;
      }
      this.status("closed");
      if (event.code !== 1000) this.scheduleReconnect();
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
    this.hasOutput = false;
    delete this.host.dataset.ready;
    this.connect();
  }

  input(data) {
    if (this.opts.readOnly) return false;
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
    delete this.host.dataset.ready;
    this.term?.destroy();
    this.term = null;
    this.surface = null;
    this.host.replaceChildren();
  }
}

/** Mounts a terminal into an empty host and connects. Returns a terminal id. */
export async function connect(host, dotnetRef, options) {
  if (!host) return null;
  const id = `noe-term-${nextId++}`;
  const terminal = new NoeTerminal(host, dotnetRef, {
    sandboxId: "",
    ptyId: "",
    readOnly: false,
    sample: null,
    active: true,
    ...(options ?? {}),
  });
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
  terminals.get(id)?.reconnect();
}

export function write(id, text) {
  terminals.get(id)?.writeChunk(String(text ?? ""));
}

export function sendInput(id, text) {
  return terminals.get(id)?.send(text) ?? false;
}

export function clear(id) {
  terminals.get(id)?.clear();
}

export function focus(id) {
  terminals.get(id)?.focus();
}

export function setActive(id, active) {
  terminals.get(id)?.setActive(active);
}

/** Finds text. `direction` is 1 for the next match, -1 for the previous one and 0 while typing. */
export function find(id, text, direction) {
  const term = terminals.get(id)?.term;
  if (!term) return;
  if (!text) {
    term.clearSearch();
    return;
  }
  if (direction === 0) {
    term.search(text);
  } else if (direction < 0) {
    term.findPrevious();
  } else {
    term.findNext();
  }
}

export function endFind(id) {
  const terminal = terminals.get(id);
  terminal?.term?.clearSearch();
  if (terminal && !terminal.opts.readOnly) terminal.term?.focus();
}

export function disconnect(id) {
  const terminal = terminals.get(id);
  if (!terminal) return;
  terminals.delete(id);
  terminal.close();
}
