const TRIAGE_STATUSES = [
  { value: "open", label: "Open" },
  { value: "resolved", label: "Resolved" },
  { value: "irrelevant", label: "Irrelevant" },
];

const DEFAULT_COLLAPSE_THRESHOLD = 400;

function generateUuidV7() {
  const bytes = new Uint8Array(16);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const now = BigInt(Date.now());
  bytes[0] = Number((now >> 40n) & 0xffn);
  bytes[1] = Number((now >> 32n) & 0xffn);
  bytes[2] = Number((now >> 24n) & 0xffn);
  bytes[3] = Number((now >> 16n) & 0xffn);
  bytes[4] = Number((now >> 8n) & 0xffn);
  bytes[5] = Number(now & 0xffn);
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function normalizePath(p) {
  if (!p) return "";
  return String(p)
    .trim()
    .split("\t")[0]
    .replace(/^"|"$/g, "")
    .replace(/^[ab]\//, "")
    .replace(/^\.\//, "");
}

function normalizeStatus(status) {
  const s = String(status || "open").toLowerCase();
  if (s === "resolved" || s === "irrelevant") return s;
  return "open";
}

function severityClass(severity) {
  const s = String(severity || "info").toLowerCase();
  if (s === "blocker" || s === "critical" || s === "high" || s === "error") return "is-high";
  if (s === "medium" || s === "warn" || s === "warning") return "is-medium";
  return "is-low";
}

function unescapeInlineScriptText(raw) {
  if (!raw) return "";
  const text = String(raw);
  const trimmed = text.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      // Leave unparseable text untouched rather than corrupting literal escape sequences.
    }
  }
  return text;
}

function parseUnifiedDiff(raw) {
  const text = String(raw || "").replace(/\r\n/g, "\n");
  if (!text.trim()) return [];
  const lines = text.split("\n");
  const files = [];
  let currentFile = null;
  let currentHunk = null;
  let oldLine = 0;
  let newLine = 0;
  let oldRemaining = 0;
  let newRemaining = 0;

  const ensureFile = () => {
    if (!currentFile) {
      currentFile = {
        oldPath: "",
        newPath: "",
        path: "diff",
        status: "modified",
        binary: false,
        additions: 0,
        deletions: 0,
        lineCount: 0,
        hunks: [],
      };
      files.push(currentFile);
    }
    return currentFile;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith("diff --git ")) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      currentFile = {
        oldPath: m ? normalizePath(m[1]) : "",
        newPath: m ? normalizePath(m[2]) : "",
        path: m ? normalizePath(m[2]) : line.slice(11).trim(),
        status: "modified",
        binary: false,
        additions: 0,
        deletions: 0,
        lineCount: 0,
        hunks: [],
      };
      files.push(currentFile);
      currentHunk = null;
      oldRemaining = 0;
      newRemaining = 0;
      continue;
    }

    const inHunk = currentHunk && (oldRemaining > 0 || newRemaining > 0);

    if (!inHunk) {
      if (line.startsWith("new file mode ")) {
        ensureFile().status = "added";
        continue;
      }
      if (line.startsWith("deleted file mode ")) {
        ensureFile().status = "deleted";
        continue;
      }
      if (line.startsWith("rename from ")) {
        const f = ensureFile();
        f.status = "renamed";
        f.oldPath = normalizePath(line.slice(12));
        continue;
      }
      if (line.startsWith("rename to ")) {
        const f = ensureFile();
        f.status = "renamed";
        f.newPath = normalizePath(line.slice(10));
        f.path = f.newPath || f.oldPath;
        continue;
      }
      if (line.startsWith("Binary files ") && line.endsWith(" differ")) {
        ensureFile().binary = true;
        continue;
      }

      if (line.startsWith("--- ")) {
        const f = ensureFile();
        const rawOld = line.slice(4).trim().split("\t")[0];
        if (rawOld === "/dev/null") {
          f.status = "added";
          f.oldPath = "";
        } else {
          f.oldPath = normalizePath(rawOld);
          if (!f.newPath && f.path === "diff") f.path = f.oldPath;
        }
        continue;
      }
      if (line.startsWith("+++ ")) {
        const f = ensureFile();
        const rawNew = line.slice(4).trim().split("\t")[0];
        if (rawNew === "/dev/null") {
          f.status = "deleted";
          f.newPath = "";
          f.path = f.oldPath || f.path;
        } else {
          f.newPath = normalizePath(rawNew);
          f.path = f.newPath;
        }
        continue;
      }

      if (line.startsWith("@@ ")) {
        const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
        if (m) {
          const f = ensureFile();
          oldLine = Number.parseInt(m[1], 10);
          newLine = Number.parseInt(m[3], 10);
          oldRemaining = m[2] === undefined ? 1 : Number.parseInt(m[2], 10);
          newRemaining = m[4] === undefined ? 1 : Number.parseInt(m[4], 10);
          currentHunk = {
            header: line,
            oldStart: oldLine,
            oldCount: oldRemaining,
            newStart: newLine,
            newCount: newRemaining,
            lines: [],
          };
          f.hunks.push(currentHunk);
          continue;
        }
      }
    }

    if (!currentHunk) {
      continue;
    }

    if (line.startsWith("+")) {
      const f = ensureFile();
      f.additions++;
      f.lineCount++;
      if (newRemaining > 0) newRemaining--;
      currentHunk.lines.push({
        type: "add",
        oldLine: null,
        newLine: newLine++,
        content: line.slice(1),
      });
    } else if (line.startsWith("-")) {
      const f = ensureFile();
      f.deletions++;
      f.lineCount++;
      if (oldRemaining > 0) oldRemaining--;
      currentHunk.lines.push({
        type: "del",
        oldLine: oldLine++,
        newLine: null,
        content: line.slice(1),
      });
    } else if (line.startsWith(" ")) {
      const f = ensureFile();
      f.lineCount++;
      if (oldRemaining > 0) oldRemaining--;
      if (newRemaining > 0) newRemaining--;
      currentHunk.lines.push({
        type: "ctx",
        oldLine: oldLine++,
        newLine: newLine++,
        content: line.slice(1),
      });
    } else if (line.startsWith("\\ ")) {
      currentHunk.lines.push({
        type: "meta",
        oldLine: null,
        newLine: null,
        content: line,
      });
    }
  }

  return files;
}

function buildSplitRows(hunkLines) {
  const rows = [];
  let i = 0;
  while (i < hunkLines.length) {
    const entry = hunkLines[i];
    if (entry.type === "ctx" || entry.type === "meta") {
      rows.push({ left: entry, right: entry });
      i++;
      continue;
    }
    const dels = [];
    const adds = [];
    while (i < hunkLines.length && hunkLines[i].type === "del") {
      dels.push(hunkLines[i]);
      i++;
    }
    while (i < hunkLines.length && hunkLines[i].type === "add") {
      adds.push(hunkLines[i]);
      i++;
    }
    const count = Math.max(dels.length, adds.length);
    for (let j = 0; j < count; j++) {
      rows.push({
        left: dels[j] || null,
        right: adds[j] || null,
      });
    }
  }
  return rows;
}

function normalizeFinding(item) {
  const id = String(item.id ?? item.findingId ?? generateUuidV7());
  const path = normalizePath(item.path ?? item.file ?? item.filePath ?? "");
  const newLineRaw = item.newLine ?? (item.side === "old" || item.side === "left" ? null : item.line);
  const oldLineRaw = item.oldLine ?? (item.side === "old" || item.side === "left" ? item.line : null);
  return {
    id,
    path,
    side: item.side === "old" || item.side === "left" ? "old" : "new",
    newLine: Number.isFinite(Number(newLineRaw)) ? Number(newLineRaw) : null,
    oldLine: Number.isFinite(Number(oldLineRaw)) ? Number(oldLineRaw) : null,
    severity: String(item.severity ?? "info"),
    title: String(item.title ?? item.summary ?? "Review finding"),
    body: String(item.body ?? item.message ?? item.description ?? ""),
    role: typeof item.role === "string" ? item.role : "",
    status: normalizeStatus(item.status ?? item.triage),
    pending: false,
    error: "",
  };
}

const STYLES = `
:host {
  display: block;
  width: 100%;
  color: var(--noe-text, #ededed);
  font-family: var(--noe-font-sans, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  font-size: var(--noe-text-sm, 0.8125rem);
  box-sizing: border-box;
}

*, *::before, *::after {
  box-sizing: border-box;
}

.toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--noe-space-2, 8px);
  padding: var(--noe-space-2, 8px) var(--noe-space-3, 12px);
  margin-bottom: var(--noe-space-2, 8px);
  background: var(--noe-surface-1, #080808);
  border: 1px solid var(--noe-border, #1f1f1f);
  border-radius: var(--noe-radius-md, 10px);
}

.toolbar-group {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.stat {
  font-size: var(--noe-text-xs, 0.75rem);
  color: var(--noe-text-muted, #9a9a9a);
  font-family: var(--noe-font-mono, ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace);
}

.stat-add {
  color: var(--noe-diff-add-fg, #2ee59d);
}

.stat-del {
  color: var(--noe-diff-del-fg, #ff4f5e);
}

.stat-findings {
  color: var(--noe-status-waiting, #f5a524);
}

.segmented {
  display: inline-flex;
  padding: 2px;
  border-radius: var(--noe-radius-sm, 6px);
  border: 1px solid var(--noe-border, #1f1f1f);
  background: var(--noe-bg, #000000);
}

.seg-btn,
.btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--noe-text-muted, #9a9a9a);
  font: inherit;
  font-size: var(--noe-text-xs, 0.75rem);
  padding: 3px 9px;
  border-radius: 4px;
  cursor: pointer;
}

.btn {
  border: 1px solid var(--noe-border, #1f1f1f);
  background: var(--noe-surface-2, #101010);
  border-radius: var(--noe-radius-sm, 6px);
}

.seg-btn:hover,
.btn:hover:not(:disabled) {
  color: var(--noe-text, #ededed);
  background: var(--noe-surface-3, #161616);
}

.seg-btn[aria-pressed="true"] {
  background: var(--noe-surface-3, #161616);
  color: var(--noe-text, #ededed);
  font-weight: 600;
}

.files {
  display: flex;
  flex-direction: column;
  gap: var(--noe-space-3, 12px);
}

.file {
  border: 1px solid var(--noe-border, #1f1f1f);
  border-radius: var(--noe-radius-md, 10px);
  background: var(--noe-bg, #000000);
  overflow: hidden;
}

.file-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--noe-space-2, 8px);
  width: 100%;
  padding: 8px 12px;
  border: 0;
  border-bottom: 1px solid var(--noe-border, #1f1f1f);
  background: var(--noe-surface-1, #080808);
  color: var(--noe-text, #ededed);
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.file-header[aria-expanded="false"] {
  border-bottom-color: transparent;
}

.file-header:hover {
  background: var(--noe-surface-2, #101010);
}

.file-title-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.chevron {
  display: inline-block;
  width: 12px;
  color: var(--noe-text-muted, #9a9a9a);
  font-size: 0.7rem;
  transition: transform var(--noe-dur-fast, 120ms) var(--noe-ease, ease);
}

.file-header[aria-expanded="false"] .chevron {
  transform: rotate(-90deg);
}

.file-path {
  font-family: var(--noe-font-mono, ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace);
  font-size: var(--noe-text-xs, 0.75rem);
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-badge {
  padding: 1px 6px;
  border-radius: var(--noe-radius-pill, 999px);
  border: 1px solid var(--noe-border-strong, #2a2a2a);
  color: var(--noe-text-muted, #9a9a9a);
  font-size: 0.6875rem;
  flex-shrink: 0;
}

.file-badge.added {
  color: var(--noe-diff-add-fg, #2ee59d);
  background: var(--noe-diff-add-bg, rgb(46 229 157 / 0.10));
}

.file-badge.deleted {
  color: var(--noe-diff-del-fg, #ff4f5e);
  background: var(--noe-diff-del-bg, rgb(255 79 94 / 0.10));
}

.file-badge.findings {
  color: var(--noe-status-waiting, #f5a524);
  border-color: color-mix(in oklab, var(--noe-status-waiting, #f5a524) 40%, transparent);
}

.file-body {
  overflow-x: auto;
  content-visibility: auto;
  contain-intrinsic-size: auto 240px;
}

.file-body[hidden] {
  display: none;
}

.hunk-header {
  padding: 4px 12px;
  background: var(--noe-surface-2, #101010);
  border-top: 1px solid var(--noe-border, #1f1f1f);
  border-bottom: 1px solid var(--noe-border, #1f1f1f);
  color: var(--noe-text-muted, #9a9a9a);
  font-family: var(--noe-font-mono, ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace);
  font-size: 0.7rem;
  white-space: pre;
}

.hunk-header:first-child {
  border-top: 0;
}

table.diff-table {
  width: 100%;
  border-collapse: collapse;
  font-family: var(--noe-font-mono, ui-monospace, "SF Mono", "JetBrains Mono", "Cascadia Code", Menlo, Consolas, monospace);
  font-size: 0.75rem;
  line-height: 1.5;
  table-layout: fixed;
}

table.diff-table.is-unified .col-ln {
  width: 48px;
}

table.diff-table.is-unified .col-sign {
  width: 22px;
}

table.diff-table.is-split .col-ln {
  width: 44px;
}

table.diff-table.is-split .col-sign {
  width: 18px;
}

td.ln {
  padding: 0 6px;
  text-align: right;
  color: var(--noe-text-faint, #5c5c5c);
  user-select: none;
  vertical-align: top;
  border-right: 1px solid var(--noe-border, #1f1f1f);
}

td.sign {
  padding: 0 4px;
  text-align: center;
  user-select: none;
  vertical-align: top;
}

td.code {
  padding: 0 10px 0 4px;
  white-space: pre-wrap;
  word-break: break-word;
  vertical-align: top;
}

td.split-sep {
  border-left: 1px solid var(--noe-border-strong, #2a2a2a);
}

tr.is-add td,
td.is-add {
  background: var(--noe-diff-add-bg, rgb(46 229 157 / 0.10));
}

tr.is-add td.sign,
td.is-add.sign,
tr.is-add td.ln,
td.is-add.ln {
  color: var(--noe-diff-add-fg, #2ee59d);
}

tr.is-del td,
td.is-del {
  background: var(--noe-diff-del-bg, rgb(255 79 94 / 0.10));
}

tr.is-del td.sign,
td.is-del.sign,
tr.is-del td.ln,
td.is-del.ln {
  color: var(--noe-diff-del-fg, #ff4f5e);
}

tr.is-meta td {
  color: var(--noe-text-faint, #5c5c5c);
  font-style: italic;
}

td.is-empty {
  background: var(--noe-surface-1, #080808);
}

tr.finding-row td {
  padding: 8px 12px;
  background: var(--noe-surface-1, #080808);
  border-top: 1px solid var(--noe-border, #1f1f1f);
  border-bottom: 1px solid var(--noe-border, #1f1f1f);
  font-family: var(--noe-font-sans, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
}

.finding-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: var(--noe-radius-sm, 6px);
  background: var(--noe-surface-2, #101010);
  border: 1px solid var(--noe-border-strong, #2a2a2a);
}

.finding-card.is-resolved,
.finding-card.is-irrelevant {
  opacity: 0.7;
}

.finding-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--noe-space-2, 8px);
  flex-wrap: wrap;
}

.finding-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.sev-badge {
  padding: 1px 6px;
  border-radius: var(--noe-radius-pill, 999px);
  font-size: 0.65rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  border: 1px solid transparent;
}

.sev-badge.is-high {
  color: var(--noe-status-failed, #ff4f5e);
  background: var(--noe-diff-del-bg, rgb(255 79 94 / 0.10));
  border-color: color-mix(in oklab, var(--noe-status-failed, #ff4f5e) 35%, transparent);
}

.sev-badge.is-medium {
  color: var(--noe-status-waiting, #f5a524);
  background: color-mix(in oklab, var(--noe-status-waiting, #f5a524) 12%, transparent);
  border-color: color-mix(in oklab, var(--noe-status-waiting, #f5a524) 35%, transparent);
}

.sev-badge.is-low {
  color: var(--noe-status-working, #3d9cff);
  background: color-mix(in oklab, var(--noe-status-working, #3d9cff) 12%, transparent);
  border-color: color-mix(in oklab, var(--noe-status-working, #3d9cff) 35%, transparent);
}

.finding-title {
  font-weight: 600;
  font-size: var(--noe-text-xs, 0.75rem);
  color: var(--noe-text, #ededed);
}

.finding-body {
  font-size: var(--noe-text-xs, 0.75rem);
  color: var(--noe-text-muted, #9a9a9a);
  line-height: 1.5;
  white-space: pre-wrap;
}

.finding-error {
  font-size: 0.7rem;
  color: var(--noe-status-failed, #ff4f5e);
}

.triage-group {
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  border-radius: var(--noe-radius-sm, 6px);
  border: 1px solid var(--noe-border, #1f1f1f);
  background: var(--noe-bg, #000000);
}

.triage-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--noe-text-muted, #9a9a9a);
  font: inherit;
  font-size: 0.6875rem;
  padding: 2px 8px;
  border-radius: 4px;
  cursor: pointer;
}

.triage-btn:hover:not(:disabled) {
  color: var(--noe-text, #ededed);
  background: var(--noe-surface-3, #161616);
}

.triage-btn[aria-pressed="true"][data-status="open"] {
  background: color-mix(in oklab, var(--noe-status-waiting, #f5a524) 18%, transparent);
  color: var(--noe-status-waiting, #f5a524);
  font-weight: 600;
}

.triage-btn[aria-pressed="true"][data-status="resolved"] {
  background: var(--noe-diff-add-bg, rgb(46 229 157 / 0.10));
  color: var(--noe-verified, #2ee59d);
  font-weight: 600;
}

.triage-btn[aria-pressed="true"][data-status="irrelevant"] {
  background: var(--noe-surface-3, #161616);
  color: var(--noe-text, #ededed);
  font-weight: 600;
}

.triage-btn:disabled {
  opacity: 0.5;
  cursor: wait;
}

.unanchored-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--noe-border, #1f1f1f);
  background: var(--noe-surface-1, #080808);
}

.empty-state {
  padding: var(--noe-space-6, 24px);
  text-align: center;
  border: 1px solid var(--noe-border, #1f1f1f);
  border-radius: var(--noe-radius-md, 10px);
  background: var(--noe-surface-1, #080808);
  color: var(--noe-text-muted, #9a9a9a);
  font-size: var(--noe-text-xs, 0.75rem);
}

.empty-state.is-error {
  color: var(--noe-status-failed, #ff4f5e);
  border-color: color-mix(in oklab, var(--noe-status-failed, #ff4f5e) 40%, transparent);
}

:focus-visible {
  outline: var(--noe-focus-width, 2px) solid var(--noe-focus-ring, var(--noe-accent, #7c5cff));
  outline-offset: 2px;
}
`;

export class NoeDiffElement extends HTMLElement {
  static get observedAttributes() {
    return ["src", "findings-src", "mode", "collapse-threshold"];
  }

  constructor() {
    super();
    this._root = this.attachShadow({ mode: "open" });
    this._rawDiff = "";
    this._files = [];
    this._findings = [];
    this._collapsed = new Set();
    this._hasExplicitDiff = false;
    this._hasExplicitFindings = false;
    this._loading = false;
    this._error = "";
    this._diffController = null;
    this._findingsController = null;
    this._triageControllers = new Set();
    this._scriptObserver = null;
    this._connected = false;

    this._buildDom();
  }

  _buildDom() {
    const style = document.createElement("style");
    style.textContent = STYLES;

    const toolbar = document.createElement("div");
    toolbar.className = "toolbar";
    toolbar.setAttribute("part", "toolbar");

    const stats = document.createElement("div");
    stats.className = "toolbar-group";
    const fileCount = document.createElement("span");
    fileCount.className = "stat";
    const addCount = document.createElement("span");
    addCount.className = "stat stat-add";
    const delCount = document.createElement("span");
    delCount.className = "stat stat-del";
    const findingCount = document.createElement("span");
    findingCount.className = "stat stat-findings";
    stats.append(fileCount, addCount, delCount, findingCount);

    const actions = document.createElement("div");
    actions.className = "toolbar-group";

    const seg = document.createElement("div");
    seg.className = "segmented";
    seg.setAttribute("role", "group");
    seg.setAttribute("aria-label", "Diff view mode");
    const unifiedBtn = document.createElement("button");
    unifiedBtn.type = "button";
    unifiedBtn.className = "seg-btn";
    unifiedBtn.textContent = "Unified";
    unifiedBtn.addEventListener("click", () => {
      this.mode = "unified";
    });
    const splitBtn = document.createElement("button");
    splitBtn.type = "button";
    splitBtn.className = "seg-btn";
    splitBtn.textContent = "Split";
    splitBtn.addEventListener("click", () => {
      this.mode = "split";
    });
    seg.append(unifiedBtn, splitBtn);

    const expandAllBtn = document.createElement("button");
    expandAllBtn.type = "button";
    expandAllBtn.className = "btn";
    expandAllBtn.textContent = "Expand all";
    expandAllBtn.addEventListener("click", () => {
      this._collapsed.clear();
      this._render();
    });

    const collapseAllBtn = document.createElement("button");
    collapseAllBtn.type = "button";
    collapseAllBtn.className = "btn";
    collapseAllBtn.textContent = "Collapse all";
    collapseAllBtn.addEventListener("click", () => {
      for (let i = 0; i < this._files.length; i++) this._collapsed.add(i);
      this._render();
    });

    actions.append(seg, expandAllBtn, collapseAllBtn);
    toolbar.append(stats, actions);

    const content = document.createElement("div");
    content.className = "files";
    content.setAttribute("part", "files");

    this._root.append(style, toolbar, content);
    this._els = {
      fileCount,
      addCount,
      delCount,
      findingCount,
      unifiedBtn,
      splitBtn,
      content,
    };
  }

  get mode() {
    return this.getAttribute("mode") === "split" ? "split" : "unified";
  }

  set mode(value) {
    const next = value === "split" ? "split" : "unified";
    this.setAttribute("mode", next);
  }

  get diff() {
    return this._rawDiff;
  }

  set diff(value) {
    this._hasExplicitDiff = true;
    this._rawDiff = value == null ? "" : String(value);
    this._error = "";
    this._parseAndInitCollapse();
    if (this._connected) this._render();
  }

  get findings() {
    return this._findings;
  }

  set findings(value) {
    this._hasExplicitFindings = true;
    this._findings = Array.isArray(value) ? value.filter(Boolean).map(normalizeFinding) : [];
    if (this._connected) this._render();
  }

  get _collapseThreshold() {
    const n = Number.parseInt(this.getAttribute("collapse-threshold") || "", 10);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_COLLAPSE_THRESHOLD;
  }

  connectedCallback() {
    this._connected = true;
    this._readChildScripts();
    this._attachScriptObserver();

    if (!this._hasExplicitDiff && this.getAttribute("src")) {
      this._fetchDiff(this.getAttribute("src"));
    }
    if (!this._hasExplicitFindings && this.getAttribute("findings-src")) {
      this._fetchFindings(this.getAttribute("findings-src"));
    }
    this._render();
  }

  disconnectedCallback() {
    this._connected = false;
    if (this._diffController) {
      this._diffController.abort();
      this._diffController = null;
    }
    if (this._findingsController) {
      this._findingsController.abort();
      this._findingsController = null;
    }
    for (const ctrl of this._triageControllers) {
      ctrl.abort();
    }
    this._triageControllers.clear();
    if (this._scriptObserver) {
      this._scriptObserver.disconnect();
      this._scriptObserver = null;
    }
  }

  attributeChangedCallback(name, oldValue, newValue) {
    if (oldValue === newValue || !this._connected) return;
    if (name === "mode") {
      this._render();
    } else if (name === "src") {
      if (newValue) this._fetchDiff(newValue);
    } else if (name === "findings-src") {
      if (newValue) this._fetchFindings(newValue);
    }
  }

  setFindings(list) {
    this.findings = list;
  }

  _attachScriptObserver() {
    if (typeof MutationObserver === "undefined" || this._scriptObserver) return;
    this._scriptObserver = new MutationObserver(() => {
      const changed = this._readChildScripts();
      if (changed) this._render();
    });
    this._scriptObserver.observe(this, { childList: true, characterData: true, subtree: true });
  }

  _readChildScripts() {
    let changed = false;
    if (!this._hasExplicitDiff) {
      const diffScript = this.querySelector('script[type="text/plain"]');
      if (diffScript) {
        const next = unescapeInlineScriptText(diffScript.textContent || "");
        if (next !== this._rawDiff) {
          this._rawDiff = next;
          this._parseAndInitCollapse();
          changed = true;
        }
      }
    }
    if (!this._hasExplicitFindings) {
      const findingsScript =
        this.querySelector('script[type="application/json"][data-findings]') ||
        this.querySelector('script[type="application/json"]');
      if (findingsScript && findingsScript.textContent?.trim()) {
        try {
          const parsed = JSON.parse(findingsScript.textContent);
          if (Array.isArray(parsed)) {
            this._findings = parsed.filter(Boolean).map(normalizeFinding);
            changed = true;
          }
        } catch {
          // Ignore malformed inline JSON.
        }
      }
    }
    return changed;
  }

  _parseAndInitCollapse() {
    this._files = parseUnifiedDiff(this._rawDiff);
    this._collapsed.clear();
    const threshold = this._collapseThreshold;
    if (this._files.length > 1) {
      this._files.forEach((f, idx) => {
        if (f.lineCount > threshold) {
          this._collapsed.add(idx);
        }
      });
    }
  }

  async _fetchDiff(url) {
    if (this._diffController) this._diffController.abort();
    const controller = new AbortController();
    this._diffController = controller;
    this._loading = true;
    this._error = "";
    this._render();

    try {
      const response = await fetch(url, {
        credentials: "same-origin",
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`Failed to load diff (HTTP ${response.status})`);
      }
      const ct = response.headers.get("content-type") || "";
      if (ct.includes("application/json")) {
        const data = await response.json();
        this._rawDiff = String(data.diff ?? data.patch ?? "");
        if (Array.isArray(data.findings)) {
          this._findings = data.findings.filter(Boolean).map(normalizeFinding);
        }
      } else {
        this._rawDiff = await response.text();
      }
      this._parseAndInitCollapse();
    } catch (err) {
      if (err?.name === "AbortError") return;
      this._error = err instanceof Error ? err.message : "Failed to load diff";
    } finally {
      if (this._diffController === controller) {
        this._diffController = null;
        this._loading = false;
        this._render();
      }
    }
  }

  async _fetchFindings(url) {
    if (this._findingsController) this._findingsController.abort();
    const controller = new AbortController();
    this._findingsController = controller;
    try {
      const response = await fetch(url, {
        credentials: "same-origin",
        signal: controller.signal,
      });
      if (!response.ok) return;
      const data = await response.json();
      const list = Array.isArray(data) ? data : data.findings;
      if (Array.isArray(list)) {
        this._findings = list.filter(Boolean).map(normalizeFinding);
        this._render();
      }
    } catch {
      // Non-fatal; diff still renders cleanly.
    } finally {
      if (this._findingsController === controller) {
        this._findingsController = null;
      }
    }
  }

  _groupFindingsForFile(file) {
    const matchesPath = (f) => {
      if (!f.path) return false;
      return f.path === file.path || f.path === file.newPath || f.path === file.oldPath;
    };
    const fileFindings = this._findings.filter(matchesPath);
    const byNewLine = new Map();
    const byOldLine = new Map();
    const placed = new Set();

    for (const hunk of file.hunks) {
      for (const ln of hunk.lines) {
        if (ln.newLine != null) byNewLine.set(ln.newLine, true);
        if (ln.oldLine != null) byOldLine.set(ln.oldLine, true);
      }
    }

    const anchoredNew = new Map();
    const anchoredOld = new Map();
    const unanchored = [];

    for (const finding of fileFindings) {
      if (finding.side === "old" && finding.oldLine != null && byOldLine.has(finding.oldLine)) {
        const list = anchoredOld.get(finding.oldLine) || [];
        list.push(finding);
        anchoredOld.set(finding.oldLine, list);
        placed.add(finding.id);
      } else if (finding.newLine != null && byNewLine.has(finding.newLine)) {
        const list = anchoredNew.get(finding.newLine) || [];
        list.push(finding);
        anchoredNew.set(finding.newLine, list);
        placed.add(finding.id);
      } else if (finding.oldLine != null && byOldLine.has(finding.oldLine)) {
        const list = anchoredOld.get(finding.oldLine) || [];
        list.push(finding);
        anchoredOld.set(finding.oldLine, list);
        placed.add(finding.id);
      } else {
        unanchored.push(finding);
        placed.add(finding.id);
      }
    }

    return { fileFindings, anchoredNew, anchoredOld, unanchored, placed };
  }

  _renderFindingCard(finding) {
    const card = document.createElement("div");
    card.className = `finding-card is-${finding.status}`;
    card.setAttribute("data-finding-id", finding.id);

    const top = document.createElement("div");
    top.className = "finding-top";

    const meta = document.createElement("div");
    meta.className = "finding-meta";
    const sev = document.createElement("span");
    sev.className = `sev-badge ${severityClass(finding.severity)}`;
    sev.textContent = finding.severity;
    const title = document.createElement("span");
    title.className = "finding-title";
    title.textContent = finding.title;
    meta.append(sev, title);

    if (finding.role) {
      const role = document.createElement("span");
      role.className = "file-badge";
      role.textContent = finding.role;
      meta.append(role);
    }

    const triageGroup = document.createElement("div");
    triageGroup.className = "triage-group";
    triageGroup.setAttribute("role", "group");
    triageGroup.setAttribute("aria-label", `Triage finding ${finding.title}`);

    for (const opt of TRIAGE_STATUSES) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "triage-btn";
      btn.setAttribute("data-status", opt.value);
      btn.setAttribute("aria-pressed", String(finding.status === opt.value));
      btn.disabled = finding.pending;
      btn.textContent = opt.label;
      btn.addEventListener("click", () => this._triageFinding(finding, opt.value));
      triageGroup.append(btn);
    }

    top.append(meta, triageGroup);
    card.append(top);

    if (finding.body) {
      const body = document.createElement("div");
      body.className = "finding-body";
      body.textContent = finding.body;
      card.append(body);
    }

    if (finding.error) {
      const err = document.createElement("div");
      err.className = "finding-error";
      err.setAttribute("role", "alert");
      err.textContent = finding.error;
      card.append(err);
    }

    return card;
  }

  async _triageFinding(finding, nextStatus) {
    if (finding.pending || finding.status === nextStatus) return;
    const previousStatus = finding.status;
    const clientCommandId = generateUuidV7();

    finding.status = nextStatus;
    finding.pending = true;
    finding.error = "";
    this._render();

    const detail = {
      findingId: finding.id,
      status: nextStatus,
      previousStatus,
      clientCommandId,
      path: finding.path,
      line: finding.side === "old" ? finding.oldLine : finding.newLine,
    };

    const event = new CustomEvent("noe-triage", {
      bubbles: true,
      composed: true,
      cancelable: true,
      detail,
    });

    const shouldPost = this.dispatchEvent(event);
    if (!shouldPost) {
      finding.pending = false;
      this._render();
      return;
    }

    const controller = new AbortController();
    this._triageControllers.add(controller);
    try {
      const response = await fetch(`/cmd/findings/${encodeURIComponent(finding.id)}/triage`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Noe-Csrf": "1",
          "Idempotency-Key": clientCommandId,
        },
        body: JSON.stringify({
          clientCommandId,
          status: nextStatus,
        }),
        credentials: "same-origin",
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`Triage failed (HTTP ${response.status})`);
      }
      finding.pending = false;
      this._render();
    } catch (err) {
      if (err?.name === "AbortError") {
        finding.pending = false;
        return;
      }
      finding.status = previousStatus;
      finding.pending = false;
      finding.error = err instanceof Error ? err.message : "Triage failed";
      this._render();
    } finally {
      this._triageControllers.delete(controller);
    }
  }

  _render() {
    const mode = this.mode;
    this._els.unifiedBtn.setAttribute("aria-pressed", String(mode === "unified"));
    this._els.splitBtn.setAttribute("aria-pressed", String(mode === "split"));

    let totalAdd = 0;
    let totalDel = 0;
    for (const f of this._files) {
      totalAdd += f.additions;
      totalDel += f.deletions;
    }
    const openFindings = this._findings.filter((f) => f.status === "open").length;

    this._els.fileCount.textContent = `${this._files.length} file${this._files.length === 1 ? "" : "s"}`;
    this._els.addCount.textContent = `+${totalAdd}`;
    this._els.delCount.textContent = `-${totalDel}`;
    this._els.findingCount.textContent =
      this._findings.length > 0 ? `${openFindings}/${this._findings.length} findings open` : "";

    const container = this._els.content;
    container.replaceChildren();

    if (this._loading) {
      const el = document.createElement("div");
      el.className = "empty-state";
      el.textContent = "Loading diff…";
      container.append(el);
      return;
    }

    if (this._error) {
      const el = document.createElement("div");
      el.className = "empty-state is-error";
      el.setAttribute("role", "alert");
      el.textContent = this._error;
      container.append(el);
      return;
    }

    if (this._files.length === 0) {
      if (this._findings.length > 0) {
        const box = document.createElement("div");
        box.className = "file";
        const wrap = document.createElement("div");
        wrap.className = "unanchored-box";
        for (const f of this._findings) wrap.append(this._renderFindingCard(f));
        box.append(wrap);
        container.append(box);
        return;
      }
      const el = document.createElement("div");
      el.className = "empty-state";
      el.textContent = "No diff changes to display.";
      container.append(el);
      return;
    }

    const placedIds = new Set();

    this._files.forEach((file, fileIdx) => {
      const section = document.createElement("section");
      section.className = "file";
      const isCollapsed = this._collapsed.has(fileIdx);
      const { fileFindings, anchoredNew, anchoredOld, unanchored, placed } = this._groupFindingsForFile(file);
      for (const id of placed) placedIds.add(id);

      const header = document.createElement("button");
      header.type = "button";
      header.className = "file-header";
      header.setAttribute("aria-expanded", String(!isCollapsed));
      header.addEventListener("click", () => {
        if (this._collapsed.has(fileIdx)) this._collapsed.delete(fileIdx);
        else this._collapsed.add(fileIdx);
        this._render();
      });

      const titleWrap = document.createElement("span");
      titleWrap.className = "file-title-wrap";
      const chev = document.createElement("span");
      chev.className = "chevron";
      chev.textContent = "▾";
      const pathEl = document.createElement("span");
      pathEl.className = "file-path";
      pathEl.textContent =
        file.status === "renamed" && file.oldPath && file.newPath
          ? `${file.oldPath} → ${file.newPath}`
          : file.path;
      titleWrap.append(chev, pathEl);

      if (file.status !== "modified") {
        const badge = document.createElement("span");
        badge.className = `file-badge ${file.status}`;
        badge.textContent = file.status;
        titleWrap.append(badge);
      }

      if (fileFindings.length > 0) {
        const fBadge = document.createElement("span");
        fBadge.className = "file-badge findings";
        fBadge.textContent = `${fileFindings.length} finding${fileFindings.length === 1 ? "" : "s"}`;
        titleWrap.append(fBadge);
      }

      const right = document.createElement("span");
      right.className = "toolbar-group";
      const add = document.createElement("span");
      add.className = "stat stat-add";
      add.textContent = `+${file.additions}`;
      const del = document.createElement("span");
      del.className = "stat stat-del";
      del.textContent = `-${file.deletions}`;
      right.append(add, del);

      header.append(titleWrap, right);
      section.append(header);

      const body = document.createElement("div");
      body.className = "file-body";
      body.hidden = isCollapsed;

      if (!isCollapsed) {
        if (unanchored.length > 0) {
          const box = document.createElement("div");
          box.className = "unanchored-box";
          for (const f of unanchored) box.append(this._renderFindingCard(f));
          body.append(box);
        }

        if (file.binary) {
          const empty = document.createElement("div");
          empty.className = "empty-state";
          empty.textContent = "Binary file changed.";
          body.append(empty);
        } else {
          for (const hunk of file.hunks) {
            const hh = document.createElement("div");
            hh.className = "hunk-header";
            hh.textContent = hunk.header;
            body.append(hh);

            if (mode === "split") {
              body.append(this._renderSplitTable(hunk.lines, anchoredNew, anchoredOld));
            } else {
              body.append(this._renderUnifiedTable(hunk.lines, anchoredNew, anchoredOld));
            }
          }
        }
      }

      section.append(body);
      container.append(section);
    });

    const orphans = this._findings.filter((f) => !placedIds.has(f.id));
    if (orphans.length > 0) {
      const box = document.createElement("section");
      box.className = "file";
      const hdr = document.createElement("div");
      hdr.className = "hunk-header";
      hdr.textContent = `Other review findings (${orphans.length})`;
      const wrap = document.createElement("div");
      wrap.className = "unanchored-box";
      for (const f of orphans) wrap.append(this._renderFindingCard(f));
      box.append(hdr, wrap);
      container.append(box);
    }
  }

  _renderUnifiedTable(lines, anchoredNew, anchoredOld) {
    const table = document.createElement("table");
    table.className = "diff-table is-unified";
    const colgroup = document.createElement("colgroup");
    for (const cls of ["col-ln", "col-ln", "col-sign", "col-code"]) {
      const col = document.createElement("col");
      col.className = cls;
      colgroup.append(col);
    }
    table.append(colgroup);

    const tbody = document.createElement("tbody");
    for (const entry of lines) {
      const tr = document.createElement("tr");
      if (entry.type === "add") tr.className = "is-add";
      else if (entry.type === "del") tr.className = "is-del";
      else if (entry.type === "meta") tr.className = "is-meta";

      const oldTd = document.createElement("td");
      oldTd.className = "ln";
      oldTd.textContent = entry.oldLine == null ? "" : String(entry.oldLine);

      const newTd = document.createElement("td");
      newTd.className = "ln";
      newTd.textContent = entry.newLine == null ? "" : String(entry.newLine);

      const signTd = document.createElement("td");
      signTd.className = "sign";
      signTd.textContent = entry.type === "add" ? "+" : entry.type === "del" ? "−" : " ";

      const codeTd = document.createElement("td");
      codeTd.className = "code";
      codeTd.textContent = entry.content;

      tr.append(oldTd, newTd, signTd, codeTd);
      tbody.append(tr);

      const matching = [
        ...(entry.oldLine != null ? anchoredOld.get(entry.oldLine) || [] : []),
        ...(entry.newLine != null ? anchoredNew.get(entry.newLine) || [] : []),
      ];
      if (matching.length > 0) {
        const fTr = document.createElement("tr");
        fTr.className = "finding-row";
        const fTd = document.createElement("td");
        fTd.colSpan = 4;
        const stack = document.createElement("div");
        stack.style.display = "flex";
        stack.style.flexDirection = "column";
        stack.style.gap = "6px";
        for (const f of matching) stack.append(this._renderFindingCard(f));
        fTd.append(stack);
        fTr.append(fTd);
        tbody.append(fTr);
      }
    }

    table.append(tbody);
    return table;
  }

  _renderSplitTable(lines, anchoredNew, anchoredOld) {
    const table = document.createElement("table");
    table.className = "diff-table is-split";
    const colgroup = document.createElement("colgroup");
    for (const cls of ["col-ln", "col-sign", "col-code", "col-ln", "col-sign", "col-code"]) {
      const col = document.createElement("col");
      col.className = cls;
      colgroup.append(col);
    }
    table.append(colgroup);

    const tbody = document.createElement("tbody");
    const rows = buildSplitRows(lines);
    for (const pair of rows) {
      const tr = document.createElement("tr");
      this._appendSplitSide(tr, pair.left, false);
      this._appendSplitSide(tr, pair.right, true);
      tbody.append(tr);

      const matching = [
        ...(pair.left?.oldLine != null ? anchoredOld.get(pair.left.oldLine) || [] : []),
        ...(pair.right?.newLine != null ? anchoredNew.get(pair.right.newLine) || [] : []),
      ];
      if (matching.length > 0) {
        const fTr = document.createElement("tr");
        fTr.className = "finding-row";
        const fTd = document.createElement("td");
        fTd.colSpan = 6;
        const stack = document.createElement("div");
        stack.style.display = "flex";
        stack.style.flexDirection = "column";
        stack.style.gap = "6px";
        for (const f of matching) stack.append(this._renderFindingCard(f));
        fTd.append(stack);
        fTr.append(fTd);
        tbody.append(fTr);
      }
    }

    table.append(tbody);
    return table;
  }

  _appendSplitSide(tr, entry, isRight) {
    const lnTd = document.createElement("td");
    const signTd = document.createElement("td");
    const codeTd = document.createElement("td");
    lnTd.className = isRight ? "ln split-sep" : "ln";
    signTd.className = "sign";
    codeTd.className = "code";

    if (!entry) {
      lnTd.classList.add("is-empty");
      signTd.classList.add("is-empty");
      codeTd.classList.add("is-empty");
    } else {
      const cls = entry.type === "add" ? "is-add" : entry.type === "del" ? "is-del" : "";
      if (cls) {
        lnTd.classList.add(cls);
        signTd.classList.add(cls);
        codeTd.classList.add(cls);
      }
      const lineNo = isRight ? entry.newLine : entry.oldLine;
      lnTd.textContent = lineNo == null ? "" : String(lineNo);
      signTd.textContent = entry.type === "add" ? "+" : entry.type === "del" ? "−" : " ";
      codeTd.textContent = entry.content;
    }

    tr.append(lnTd, signTd, codeTd);
  }
}

if (globalThis.customElements && !globalThis.customElements.get("noe-diff")) {
  globalThis.customElements.define("noe-diff", NoeDiffElement);
}
