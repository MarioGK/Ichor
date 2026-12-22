// Noe PTY terminal for Blazor (ES module). Requests a single-use ticket from POST /cmd/pty/tickets, streams the
// PTY over the authenticated /ws/pty/{sandboxId}/{ptyId}?ticket=... WebSocket, renders a compact ANSI screen in
// JetBrains Mono, forwards keyboard / paste input, reports resizes ({type:"resize",cols,rows}) through a
// ResizeObserver and tears everything down cleanly. Owns only the empty host element Blazor gives it.

const TICKET_ENDPOINT = "/cmd/pty/tickets";
const AUTH_CLOSE_CODES = new Set([1008, 4401, 4403]);
const MAX_LINES = 5000;
const MAX_RECONNECTS = 5;
const MIN_COLS = 20;
const MAX_COLS = 400;
const MIN_ROWS = 5;
const MAX_ROWS = 200;

const PALETTE = [
  "#1f1f1f", "#ff4f5e", "#2ee59d", "#f5a524", "#3d9cff", "#22d3ee", "#22d3ee", "#d4d4d4",
  "#6e7681", "#ff6b78", "#5cf0b4", "#ffc56b", "#7cc4ff", "#67e8f9", "#5eead4", "#ffffff",
];

let nextId = 1;
const terminals = new Map();

function blankLine() {
  return [];
}

// Convert sRGB to the two chromatic Oklab axes. Neutral grays have no hue.
function terminalColor(r, g, b) {
  const rgb = `rgb(${r},${g},${b})`;
  if (r === g && g === b) return rgb;
  const linear = v => v <= 10 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4;
  const red = linear(r), green = linear(g), blue = linear(b);
  const l = Math.cbrt(0.4122214708 * red + 0.5363325363 * green + 0.0514459929 * blue);
  const m = Math.cbrt(0.2119034982 * red + 0.6806995451 * green + 0.1073969566 * blue);
  const s = Math.cbrt(0.0883024619 * red + 0.2817188376 * green + 0.6299787005 * blue);
  const a = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
  const axisB = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
  const hue = (Math.atan2(axisB, a) * 180 / Math.PI + 360) % 360;
  return hue >= 270 && hue <= 330 ? "#3d9cff" : rgb;
}

function color256(n) {
  if (n < 16) return PALETTE[n];
  if (n >= 232) {
    const v = 8 + (n - 232) * 10;
    return `rgb(${v},${v},${v})`;
  }
  const i = n - 16;
  const scale = [0, 95, 135, 175, 215, 255];
  return terminalColor(scale[Math.floor(i / 36)], scale[Math.floor(i / 6) % 6], scale[i % 6]);
}

class Screen {
  constructor() {
    this.lines = [blankLine()];
    this.row = 0;
    this.col = 0;
    this.rows = 24;
    this.cols = 80;
    this.style = {};
    this.dirty = new Set([0]);
    this.trimmed = 0;
  }

  get top() {
    return Math.max(0, this.lines.length - this.rows);
  }

  ensureRow(row) {
    while (this.lines.length <= row) {
      this.lines.push(blankLine());
      this.dirty.add(this.lines.length - 1);
    }
  }

  putChar(ch) {
    if (this.col >= this.cols) {
      this.newline();
      this.col = 0;
    }
    this.ensureRow(this.row);
    const line = this.lines[this.row];
    while (line.length < this.col) line.push({ ch: " ", s: null });
    line[this.col] = { ch, s: this.styleKey() };
    this.col++;
    this.dirty.add(this.row);
  }

  styleKey() {
    const s = this.style;
    return s.fg || s.bg || s.bold || s.dim || s.italic || s.underline || s.inverse ? { ...s } : null;
  }

  newline() {
    this.row++;
    this.ensureRow(this.row);
    if (this.lines.length > MAX_LINES) {
      const drop = this.lines.length - MAX_LINES;
      this.lines.splice(0, drop);
      this.row -= drop;
      this.trimmed += drop;
      // Rows moved up: keep pointing at the same lines. render() removes the matching elements.
      const moved = new Set();
      for (const i of this.dirty) if (i >= drop) moved.add(i - drop);
      this.dirty = moved;
    }
  }

  eraseLine(mode) {
    this.ensureRow(this.row);
    const line = this.lines[this.row];
    if (mode === 2) line.length = 0;
    else if (mode === 1) for (let i = 0; i <= this.col && i < line.length; i++) line[i] = { ch: " ", s: null };
    else line.length = Math.min(line.length, this.col);
    this.dirty.add(this.row);
  }

  eraseDisplay(mode) {
    if (mode === 2 || mode === 3) {
      const top = this.top;
      for (let r = top; r < this.lines.length; r++) {
        this.lines[r] = blankLine();
        this.dirty.add(r);
      }
      this.row = top;
      this.col = 0;
      return;
    }
    this.eraseLine(0);
    for (let r = this.row + 1; r < this.lines.length; r++) {
      this.lines[r] = blankLine();
      this.dirty.add(r);
    }
  }

  moveTo(row, col) {
    this.row = this.top + Math.max(0, Math.min(this.rows - 1, row));
    this.col = Math.max(0, Math.min(this.cols - 1, col));
    this.ensureRow(this.row);
  }

  sgr(params) {
    const p = params.length ? params : [0];
    for (let i = 0; i < p.length; i++) {
      const n = p[i];
      if (n === 0) this.style = {};
      else if (n === 1) this.style.bold = true;
      else if (n === 2) this.style.dim = true;
      else if (n === 3) this.style.italic = true;
      else if (n === 4) this.style.underline = true;
      else if (n === 7) this.style.inverse = true;
      else if (n === 22) this.style.bold = this.style.dim = false;
      else if (n === 23) this.style.italic = false;
      else if (n === 24) this.style.underline = false;
      else if (n === 27) this.style.inverse = false;
      else if (n >= 30 && n <= 37) this.style.fg = PALETTE[n - 30];
      else if (n >= 90 && n <= 97) this.style.fg = PALETTE[n - 90 + 8];
      else if (n >= 40 && n <= 47) this.style.bg = PALETTE[n - 40];
      else if (n >= 100 && n <= 107) this.style.bg = PALETTE[n - 100 + 8];
      else if (n === 39) this.style.fg = undefined;
      else if (n === 49) this.style.bg = undefined;
      else if ((n === 38 || n === 48) && p[i + 1] === 5) {
        const c = color256(p[i + 2] ?? 0);
        if (n === 38) this.style.fg = c;
        else this.style.bg = c;
        i += 2;
      } else if ((n === 38 || n === 48) && p[i + 1] === 2) {
        const c = terminalColor(p[i + 2] ?? 0, p[i + 3] ?? 0, p[i + 4] ?? 0);
        if (n === 38) this.style.fg = c;
        else this.style.bg = c;
        i += 4;
      }
    }
  }
}

class Parser {
  constructor(screen) {
    this.screen = screen;
    this.state = "text";
    this.buffer = "";
  }

  feed(text) {
    const s = this.screen;
    for (const ch of text) {
      if (this.state === "esc") {
        if (ch === "[") {
          this.state = "csi";
          this.buffer = "";
        } else if (ch === "]") {
          this.state = "osc";
          this.buffer = "";
        } else {
          this.state = "text";
        }
        continue;
      }
      if (this.state === "csi") {
        if ((ch >= "0" && ch <= "9") || ch === ";" || ch === "?" || ch === ">") {
          this.buffer += ch;
          continue;
        }
        this.csi(ch, this.buffer);
        this.state = "text";
        continue;
      }
      if (this.state === "osc") {
        if (ch === "\u0007") this.state = "text";
        else if (ch === "\u001b") this.state = "osc-esc";
        continue;
      }
      if (this.state === "osc-esc") {
        this.state = "text";
        continue;
      }
      switch (ch) {
        case "\u001b":
          this.state = "esc";
          break;
        case "\r":
          s.col = 0;
          break;
        case "\n":
          s.newline();
          break;
        case "\b":
          s.col = Math.max(0, s.col - 1);
          break;
        case "\t":
          s.col = Math.min(s.cols - 1, (Math.floor(s.col / 8) + 1) * 8);
          break;
        case "\u0007":
          break;
        default:
          if (ch >= " ") s.putChar(ch);
      }
    }
  }

  csi(final, raw) {
    const s = this.screen;
    if (raw.startsWith("?") || raw.startsWith(">")) return;
    const params = raw.length ? raw.split(";").map((v) => (v === "" ? 0 : Number(v))) : [];
    const n = params[0] || 1;
    switch (final) {
      case "m":
        s.sgr(params);
        break;
      case "K":
        s.eraseLine(params[0] || 0);
        break;
      case "J":
        s.eraseDisplay(params[0] || 0);
        break;
      case "H":
      case "f":
        s.moveTo((params[0] || 1) - 1, (params[1] || 1) - 1);
        break;
      case "A":
        s.row = Math.max(s.top, s.row - n);
        break;
      case "B":
        s.row = Math.min(s.top + s.rows - 1, s.row + n);
        s.ensureRow(s.row);
        break;
      case "C":
        s.col = Math.min(s.cols - 1, s.col + n);
        break;
      case "D":
        s.col = Math.max(0, s.col - n);
        break;
      case "G":
        s.col = Math.max(0, Math.min(s.cols - 1, n - 1));
        break;
      default:
        break;
    }
  }
}

function renderLine(el, line) {
  const frag = document.createDocumentFragment();
  let run = "";
  let runStyle = null;
  const flush = () => {
    if (!run) return;
    if (!runStyle) frag.append(run);
    else {
      const span = document.createElement("span");
      const fg = runStyle.inverse ? runStyle.bg || "var(--noe-bg)" : runStyle.fg;
      const bg = runStyle.inverse ? runStyle.fg || "var(--noe-text)" : runStyle.bg;
      if (fg) span.style.color = fg;
      if (bg) span.style.backgroundColor = bg;
      if (runStyle.bold) span.style.fontWeight = "700";
      if (runStyle.dim) span.style.opacity = "0.7";
      if (runStyle.italic) span.style.fontStyle = "italic";
      if (runStyle.underline) span.style.textDecoration = "underline";
      span.textContent = run;
      frag.append(span);
    }
    run = "";
  };
  for (const cell of line) {
    const style = cell?.s ?? null;
    if (style !== runStyle && JSON.stringify(style) !== JSON.stringify(runStyle)) {
      flush();
      runStyle = style;
    }
    run += cell?.ch ?? " ";
  }
  flush();
  if (!frag.childNodes.length) frag.append("\u200b");
  el.replaceChildren(frag);
}

function keyToSequence(event) {
  const map = {
    Enter: "\r",
    Backspace: "\u007f",
    Tab: "\t",
    Escape: "\u001b",
    ArrowUp: "\u001b[A",
    ArrowDown: "\u001b[B",
    ArrowRight: "\u001b[C",
    ArrowLeft: "\u001b[D",
    Home: "\u001b[H",
    End: "\u001b[F",
    Delete: "\u001b[3~",
    PageUp: "\u001b[5~",
    PageDown: "\u001b[6~",
    Insert: "\u001b[2~",
  };
  if (map[event.key]) return event.shiftKey && event.key === "Tab" ? "\u001b[Z" : map[event.key];
  if (event.ctrlKey && !event.altKey && !event.metaKey && event.key.length === 1) {
    const code = event.key.toUpperCase().charCodeAt(0);
    if (code >= 64 && code <= 95) return String.fromCharCode(code - 64);
  }
  if (event.altKey && event.key.length === 1) return `\u001b${event.key}`;
  if (!event.ctrlKey && !event.metaKey && event.key.length === 1) return event.key;
  return null;
}

class Terminal {
  constructor(host, dotnetRef, opts) {
    this.host = host;
    this.dotnetRef = dotnetRef;
    this.opts = opts;
    this.screen = new Screen();
    this.parser = new Parser(this.screen);
    this.decoder = new TextDecoder();
    this.ws = null;
    this.attempts = 0;
    this.closedByUser = false;
    this.raf = 0;
    this.lineEls = [];
    this.lastSize = "";
    this.build();
  }

  build() {
    const view = document.createElement("div");
    view.className = "noe-term__view";
    const pre = document.createElement("pre");
    pre.className = "noe-term__screen";
    const probe = document.createElement("span");
    probe.className = "noe-term__probe";
    probe.textContent = "MMMMMMMMMM";
    probe.setAttribute("aria-hidden", "true");
    view.append(pre, probe);
    this.host.replaceChildren(view);
    this.view = view;
    this.pre = pre;
    this.host.noeCopyValue = () => {
      const selection = window.getSelection();
      if (selection && this.host.contains(selection.anchorNode) && this.host.contains(selection.focusNode)) {
        const text = selection.toString();
        if (text) return text;
      }
      return this.lineEls.map(line => line.textContent).join("\n");
    };
    this.probe = probe;
    this.onKey = (event) => this.handleKey(event);
    this.onPaste = (event) => {
      const text = event.clipboardData?.getData("text");
      if (text) {
        event.preventDefault();
        this.send(text.replace(/\r?\n/g, "\r"));
      }
    };
    this.onClick = () => this.host.focus({ preventScroll: true });
    this.host.addEventListener("keydown", this.onKey);
    this.host.addEventListener("paste", this.onPaste);
    this.host.addEventListener("click", this.onClick);
    if (typeof ResizeObserver === "function") {
      this.resizeObserver = new ResizeObserver(() => this.measure());
      this.resizeObserver.observe(this.host);
    }
    this.measure();
  }

  status(value) {
    this.dotnetRef?.invokeMethodAsync("OnTerminalStatus", value).catch(() => {});
  }

  measure() {
    const rect = this.view.getBoundingClientRect();
    const probe = this.probe.getBoundingClientRect();
    const charW = probe.width / 10 || 8;
    const lineH = probe.height || 18;
    const cols = Math.max(MIN_COLS, Math.min(MAX_COLS, Math.floor((rect.width - 16) / charW)));
    const rows = Math.max(MIN_ROWS, Math.min(MAX_ROWS, Math.floor((rect.height - 12) / lineH)));
    this.screen.cols = cols;
    this.screen.rows = rows;
    const size = `${cols}x${rows}`;
    if (size !== this.lastSize) {
      this.lastSize = size;
      this.sendControl({ type: "resize", cols, rows });
    }
  }

  async connect() {
    this.closedByUser = false;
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
    if (this.closedByUser) return;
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
      this.measure();
    });
    ws.addEventListener("message", (event) => this.receive(event.data));
    ws.addEventListener("close", (event) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.closedByUser) return;
      if (AUTH_CLOSE_CODES.has(event.code)) {
        this.status("error");
        return;
      }
      this.status("closed");
      this.scheduleReconnect();
    });
  }

  scheduleReconnect() {
    if (this.closedByUser || this.attempts >= MAX_RECONNECTS) return;
    const delay = Math.min(15000, 500 * 2 ** this.attempts++);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  receive(data) {
    let text = "";
    if (typeof data === "string") text = data;
    else if (data instanceof ArrayBuffer) text = this.decoder.decode(new Uint8Array(data), { stream: true });
    else if (ArrayBuffer.isView(data)) text = this.decoder.decode(data, { stream: true });
    if (!text) return;
    this.parser.feed(text);
    this.schedule();
  }

  write(text) {
    this.parser.feed(String(text ?? ""));
    this.schedule();
  }

  schedule() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.render();
    });
  }

  render() {
    const s = this.screen;
    if (s.trimmed) {
      for (const el of this.lineEls.splice(0, s.trimmed)) el.remove();
      s.trimmed = 0;
    }
    if (this.lineEls.length > s.lines.length) {
      for (const el of this.lineEls.splice(s.lines.length)) el.remove();
    }
    const pinned = this.view.scrollHeight - this.view.scrollTop - this.view.clientHeight < 32;
    for (let i = 0; i < s.lines.length; i++) {
      let el = this.lineEls[i];
      if (!el) {
        el = document.createElement("div");
        el.className = "noe-term__line";
        this.pre.append(el);
        this.lineEls[i] = el;
        s.dirty.add(i);
      }
      if (s.dirty.has(i)) renderLine(el, s.lines[i]);
    }
    s.dirty.clear();
    if (pinned) this.view.scrollTop = this.view.scrollHeight;
  }

  handleKey(event) {
    if (this.opts.readOnly) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c" && window.getSelection()?.toString()) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v") return;
    const seq = keyToSequence(event);
    if (seq === null) return;
    event.preventDefault();
    this.send(seq);
  }

  send(text) {
    if (this.opts.readOnly || !this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(String(text));
    return true;
  }

  sendControl(frame) {
    if (this.opts.readOnly || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(frame));
  }

  close() {
    this.closedByUser = true;
    clearTimeout(this.retryTimer);
    if (this.raf) cancelAnimationFrame(this.raf);
    this.resizeObserver?.disconnect();
    this.host.removeEventListener("keydown", this.onKey);
    this.host.removeEventListener("paste", this.onPaste);
    this.host.removeEventListener("click", this.onClick);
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
    this.host.replaceChildren();
  }
}

/** Mounts a terminal into an empty host and connects. Returns a terminal id. */
export function connect(host, dotnetRef, options) {
  if (!host) return null;
  const opts = { sandboxId: "", ptyId: "", readOnly: false, ...(options ?? {}) };
  const id = `noe-term-${nextId++}`;
  const terminal = new Terminal(host, dotnetRef, opts);
  terminals.set(id, terminal);
  if (opts.sandboxId && opts.ptyId) terminal.connect();
  return id;
}

export function reconnect(id) {
  const terminal = terminals.get(id);
  if (!terminal) return;
  terminal.attempts = 0;
  const ws = terminal.ws;
  terminal.ws = null;
  try {
    ws?.close(1000, "reconnect");
  } catch {
    // Ignore.
  }
  terminal.connect();
}

export function write(id, text) {
  terminals.get(id)?.write(text);
}

export function sendInput(id, text) {
  return terminals.get(id)?.send(text) ?? false;
}

export function disconnect(id) {
  const terminal = terminals.get(id);
  if (!terminal) return;
  terminals.delete(id);
  terminal.close();
}
