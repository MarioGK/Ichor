import { readPreferences } from "./noe-preferences.js";
// Self-hosted Monaco Editor 0.58.0 bridge for Blazor (ES module). Loads the AMD build from /vendor/monaco/vs
// (zero CDN), defines the OLED theme (JetBrains Mono, blue / teal / amber / emerald syntax, no
// violet), and exposes editor, diff editor and colorize helpers with Ctrl+S save, word wrap, dirty tracking,
// ResizeObserver layout, content-sized editors, crash-safe unsaved drafts (per draft key, kept in sessionStorage so a
// file switch, tab change or reload never loses typing) and clean disposal.

const VS_BASE = "/vendor/monaco/vs";
const FONT_FAMILY = '"JetBrains Mono", ui-monospace, "Cascadia Code", Menlo, Consolas, monospace';
const VALUE_CHUNK_SIZE = 20000;
const LANGUAGES = new Set([
  "csharp", "markdown", "razor", "json", "yaml", "typescript", "javascript", "sql", "shell", "dockerfile", "css", "html", "plaintext",
  "bat", "cpp", "dart", "go", "graphql", "hcl", "ini", "java", "kotlin", "less", "lua", "php", "powershell", "protobuf", "python",
  "ruby", "rust", "scala", "scss", "swift", "xml",
]);
/** An editor at least this wide shows the minimap. */
const MINIMAP_WIDTH = 860;
/** A code workspace narrower than this shows either its files or the editor. */
const NARROW_WORKBENCH = 600;

let monacoPromise = null;
let themesDefined = false;
let nextId = 1;
let nextReadToken = 1;
const editors = new Map();
const diffs = new Map();
if (typeof document !== "undefined") {
  document.addEventListener("noe-editor-font-size", ({ detail: fontSize }) => {
    for (const { editor } of editors.values()) editor.updateOptions({ fontSize });
    for (const { editor } of diffs.values()) editor.updateOptions({ fontSize });
  });
  document.addEventListener("noe-diff-preferences", ({ detail }) => {
    for (const entry of diffs.values()) {
      const options = diffPreferences(detail);
      if (entry.layout !== detail.diffLayout) {
        options.renderSideBySide = detail.diffLayout !== "inline";
        entry.layout = detail.diffLayout;
      }
      entry.editor.updateOptions(options);
    }
  });
}
const valueReads = new Map();
const colorized = new WeakMap();
const drafts = new Map();
/** Cursor, selection and scroll position per draft key, so switching between open files returns to the same place. */
const viewStates = new Map();
const workbenches = new Map();
const DRAFT_STORAGE_PREFIX = "noe-draft:";
const DRAFT_PERSIST_DELAY = 500;

// ---------------------------------------------------------------------------- unsaved drafts

function draftStorage() {
  try {
    return window.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function readDraft(key) {
  if (!key) return null;
  if (drafts.has(key)) return drafts.get(key);
  const raw = draftStorage()?.getItem(DRAFT_STORAGE_PREFIX + key);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed?.text !== "string" || typeof parsed?.base !== "string") return null;
    drafts.set(key, parsed);
    return parsed;
  } catch {
    return null;
  }
}

function writeDraft(key, text, base) {
  if (!key) return;
  const draft = { text, base, at: Date.now() };
  drafts.set(key, draft);
  try {
    draftStorage()?.setItem(DRAFT_STORAGE_PREFIX + key, JSON.stringify(draft));
  } catch {
    // Quota or privacy mode: the in-memory copy still survives file and tab switches.
  }
}

function clearDraft(key) {
  if (!key) return;
  drafts.delete(key);
  try {
    draftStorage()?.removeItem(DRAFT_STORAGE_PREFIX + key);
  } catch {
    // Ignore storage failures.
  }
}

function flushDraft(entry) {
  if (entry.draftTimer) {
    clearTimeout(entry.draftTimer);
    entry.draftTimer = 0;
  }
  if (!entry.draftKey) return;
  if (entry.dirty) {
    entry.pendingConflict = false;
    writeDraft(entry.draftKey, entry.model.getValue(), entry.baseText);
  } else if (!entry.pendingConflict) {
    // An unanswered conflict prompt keeps the older draft until the user restores or discards it.
    clearDraft(entry.draftKey);
  }
}

function scheduleDraft(entry) {
  if (!entry.draftKey) return;
  if (entry.draftTimer) clearTimeout(entry.draftTimer);
  entry.draftTimer = setTimeout(() => {
    entry.draftTimer = 0;
    flushDraft(entry);
  }, DRAFT_PERSIST_DELAY);
}

function replaceModelText(entry, text, source) {
  const model = entry.model;
  entry.editor.pushUndoStop();
  entry.editor.executeEdits(source, [{ range: model.getFullModelRange(), text: String(text ?? ""), forceMoveMarkers: true }]);
  entry.editor.pushUndoStop();
}

/** Lists draft keys that start with prefix (memory and sessionStorage), without the prefix. */
export function listDrafts(prefix) {
  const head = String(prefix ?? "");
  const keys = new Set();
  for (const key of drafts.keys()) if (key.startsWith(head)) keys.add(key);
  const storage = draftStorage();
  if (storage) {
    for (let i = 0; i < storage.length; i++) {
      const name = storage.key(i);
      if (name?.startsWith(DRAFT_STORAGE_PREFIX + head)) keys.add(name.slice(DRAFT_STORAGE_PREFIX.length));
    }
  }
  return Array.from(keys, (key) => key.slice(head.length));
}

/** Applies the stored draft for an editor (after a conflict prompt). */
export function restoreDraft(id) {
  const entry = editors.get(id);
  const draft = entry ? readDraft(entry.draftKey) : null;
  if (!entry || !draft) return false;
  entry.pendingConflict = false;
  replaceModelText(entry, draft.text, "noe-draft");
  return true;
}

/** Drops the stored draft and, when the editor holds it, returns the text to the last saved baseline. */
export function discardDraft(id, revert) {
  const entry = editors.get(id);
  if (!entry) return false;
  entry.pendingConflict = false;
  clearDraft(entry.draftKey);
  if (revert && entry.model.getValue() !== entry.baseText) {
    entry.model.setValue(entry.baseText);
    markSaved(id);
  }
  return true;
}

function language(id) {
  const value = String(id ?? "plaintext").toLowerCase();
  return LANGUAGES.has(value) ? value : "plaintext";
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[data-noe-monaco-loader]`);
    if (existing) {
      if (typeof window.require?.config === "function") resolve();
      else existing.addEventListener("load", () => resolve(), { once: true });
      return;
    }
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.dataset.noeMonacoLoader = "true";
    script.addEventListener("load", () => resolve(), { once: true });
    script.addEventListener("error", () => reject(new Error("Monaco loader failed to load")), { once: true });
    document.head.appendChild(script);
  });
}

/** Loads Monaco once from the vendored AMD build. Resolves to window.monaco. */
export function ensureMonaco() {
  if (window.monaco?.editor) {
    defineThemes(window.monaco);
    return Promise.resolve(window.monaco);
  }
  if (monacoPromise) return monacoPromise;
  // Workers stay same-origin. editor.main.js installs its own local blob-wrapped worker factory on load; this
  // environment is the pre-load fallback and keeps every URL under /vendor/monaco/vs.
  window.MonacoEnvironment = window.MonacoEnvironment ?? {
    baseUrl: VS_BASE,
    getWorkerUrl: () => `${VS_BASE}/assets/editor.worker-Dpo8bqBT.js`,
  };
  monacoPromise = loadScript(`${VS_BASE}/loader.js`)
    .then(
      () =>
        new Promise((resolve, reject) => {
          const amdRequire = window.require;
          amdRequire.config({ paths: { vs: VS_BASE } });
          amdRequire(["vs/editor/editor.main"], () => {
            const monaco = window.monaco;
            if (!monaco?.editor) {
              reject(new Error("Monaco did not initialize"));
              return;
            }
            defineThemes(monaco);
            // colorize() relies on the active theme's token stylesheet, so install it before first use.
            monaco.editor.setTheme("noe-oled");
            resolve(monaco);
          }, reject);
        }),
    )
    .catch((error) => {
      monacoPromise = null;
      throw error;
    });
  return monacoPromise;
}

function defineThemes(monaco) {
  if (themesDefined) return;
  themesDefined = true;
  // OLED: graphite canvas, crisp blue keywords, teal types, amber strings, emerald numbers. Hues 270-330 banned.
  monaco.editor.defineTheme("noe-oled", {
    base: "vs-dark",
    inherit: true,
    rules: [
      { token: "", foreground: "ededed", background: "111113" },
      { token: "comment", foreground: "8b929c", fontStyle: "italic" },
      { token: "keyword", foreground: "3d9cff" },
      { token: "keyword.flow", foreground: "3d9cff" },
      { token: "keyword.control", foreground: "3d9cff" },
      { token: "keyword.json", foreground: "3d9cff" },
      { token: "keyword.md", foreground: "3d9cff", fontStyle: "bold" },
      { token: "storage", foreground: "3d9cff" },
      { token: "type", foreground: "2dd4bf" },
      { token: "type.identifier", foreground: "2dd4bf" },
      { token: "namespace", foreground: "5eead4" },
      { token: "identifier", foreground: "ededed" },
      { token: "function", foreground: "7cc4ff" },
      { token: "string", foreground: "f5a524" },
      { token: "string.escape", foreground: "ffc56b" },
      { token: "string.link", foreground: "22d3ee", fontStyle: "underline" },
      { token: "string.key.json", foreground: "7cc4ff" },
      { token: "string.value.json", foreground: "f5a524" },
      { token: "number", foreground: "2ee59d" },
      { token: "constant", foreground: "2ee59d" },
      { token: "regexp", foreground: "ff8a3d" },
      { token: "annotation", foreground: "22d3ee" },
      { token: "attribute.name", foreground: "22d3ee" },
      { token: "attribute.value", foreground: "f5a524" },
      { token: "tag", foreground: "3d9cff" },
      { token: "metatag", foreground: "22d3ee" },
      { token: "delimiter", foreground: "9a9a9a" },
      { token: "delimiter.bracket", foreground: "b5b5b5" },
      { token: "operator", foreground: "b5b5b5" },
      { token: "predefined", foreground: "2dd4bf" },
      { token: "variable", foreground: "a3e635" },
      { token: "variable.predefined", foreground: "2dd4bf" },
      { token: "emphasis", fontStyle: "italic" },
      { token: "strong", fontStyle: "bold" },
      { token: "header", foreground: "3d9cff", fontStyle: "bold" },
      { token: "invalid", foreground: "ff4f5e" },
    ],
    colors: {
      "editor.background": "#111113",
      "editor.foreground": "#eeeef0",
      "editorLineNumber.foreground": "#6b6b75",
      "editorLineNumber.activeForeground": "#9a9a9a",
      "editorCursor.foreground": "#3d9cff",
      "editor.selectionBackground": "#3d9cff40",
      "editor.inactiveSelectionBackground": "#3d9cff22",
      "editor.lineHighlightBackground": "#18181b",
      "editor.lineHighlightBorder": "#00000000",
      "editorIndentGuide.background1": "#25252a",
      "editorIndentGuide.activeBackground1": "#414147",
      "editorWhitespace.foreground": "#414147",
      "editorWidget.background": "#202023",
      "editorWidget.border": "#414147",
      "editorSuggestWidget.background": "#202023",
      "editorSuggestWidget.border": "#414147",
      "editorSuggestWidget.selectedBackground": "#3d9cff2e",
      "editorHoverWidget.background": "#202023",
      "editorHoverWidget.border": "#414147",
      "editorGutter.background": "#111113",
      "editorBracketMatch.background": "#3d9cff26",
      "editorBracketMatch.border": "#3d9cff",
      "editorBracketHighlight.foreground1": "#3d9cff",
      "editorBracketHighlight.foreground2": "#f5a524",
      "editorBracketHighlight.foreground3": "#2ee59d",
      "editorBracketHighlight.foreground4": "#22d3ee",
      "editorBracketHighlight.foreground5": "#ff8a3d",
      "editorBracketHighlight.foreground6": "#a3e635",
      "minimap.background": "#111113",
      "scrollbarSlider.background": "#26262680",
      "scrollbarSlider.hoverBackground": "#3a3a3a99",
      "scrollbarSlider.activeBackground": "#3a3a3acc",
      "diffEditor.insertedTextBackground": "#2ee59d26",
      "diffEditor.removedTextBackground": "#ff4f5e26",
      "diffEditor.insertedLineBackground": "#2ee59d12",
      "diffEditor.removedLineBackground": "#ff4f5e12",
      "diffEditor.diagonalFill": "#1f1f1f",
      "focusBorder": "#3d9cff",
    },
  });}

function baseOptions(opts) {
  return {
    theme: "noe-oled",
    fontFamily: FONT_FAMILY,
    fontSize: Number(readPreferences().fontSize),
    lineHeight: 20,
    fontLigatures: true,
    automaticLayout: false,
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    smoothScrolling: true,
    renderLineHighlight: "line",
    bracketPairColorization: { enabled: true },
    guides: { bracketPairs: false, indentation: true },
    padding: { top: 10, bottom: 10 },
    tabSize: 4,
    wordWrap: opts.wordWrap ? "on" : "off",
    readOnly: Boolean(opts.readOnly),
    ariaLabel: opts.ariaLabel ?? "Code editor",
    stickyScroll: { enabled: false },
    fixedOverflowWidgets: true,
    // Narrow side-pane friendly: slim gutter, indented soft wraps, no overview-ruler noise.
    wrappingIndent: "indent",
    lineNumbers: opts.sourceLines ? line => String(opts.sourceLines[line - 1] ?? "") : "on",
    lineNumbersMinChars: 3,
    lineDecorationsWidth: 8,
    showFoldingControls: "mouseover",
    overviewRulerLanes: 0,
    overviewRulerBorder: false,
    hideCursorInOverviewRuler: true,
    renderLineHighlightOnlyWhenFocus: true,
    scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, useShadows: false, alwaysConsumeMouseWheel: false },
    ...(opts.workbench ? {
      stickyScroll: { enabled: true, maxLineCount: 3 },
      guides: { bracketPairs: "active", indentation: true },
      cursorSmoothCaretAnimation: "on",
      occurrencesHighlight: "singleFile",
      mouseWheelZoom: true,
      padding: { top: 6, bottom: 6 },
    } : null),
  };
}

/** Fills the status bar's "Ln 3, Col 5 (12 selected)". It changes on every key press, so it never goes through the server. */
function trackPosition(host, editor, sourceLines) {
  const label = host.closest(".noe-monaco")?.querySelector("[data-editor-position]");
  if (!label) return null;
  const update = () => {
    const selection = editor.getSelection();
    const at = editor.getPosition();
    if (!at) return;
    const selected = selection && !selection.isEmpty() ? editor.getModel()?.getValueLengthInRange(selection) ?? 0 : 0;
    label.textContent = `Ln ${sourceLines?.[at.lineNumber - 1] ?? at.lineNumber}, Col ${at.column}${selected ? ` (${selected} selected)` : ""}`;
  };
  update();
  return editor.onDidChangeCursorSelection(update);
}

export function goToLine(id, line) {
  const editor = editors.get(id)?.editor;
  if (!editor || !(line > 0)) return;
  editor.setPosition({ lineNumber: line, column: 1 });
  editor.revealLineInCenter(line);
  editor.focus();
}

function observeSize(host, layout) {
  if (typeof ResizeObserver !== "function") return null;
  let raf = 0;
  const observer = new ResizeObserver(() => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      layout();
    });
  });
  observer.observe(host);
  return observer;
}

/**
 * Creates an editor in an empty, JS-owned host element. Returns an editor id or null when Monaco is unavailable.
 * options.draftKey keeps unsaved text across disposal; options.autoHeight ({ min, max }) sizes the surface to content.
 */
export async function createEditor(host, dotnetRef, options) {
  if (!host) return null;
  const opts = options ?? {};
  let monaco;
  try {
    monaco = await ensureMonaco();
  } catch {
    return null;
  }
  const lang = language(opts.language);
  const initial = String(opts.value ?? "");
  const model = monaco.editor.createModel(initial, lang);
  const editor = monaco.editor.create(host, { ...baseOptions(opts), model, placeholder: opts.placeholder ?? "" });
  const id = `noe-ed-${nextId++}`;
  const entry = {
    editor,
    model,
    dotnetRef,
    savedVersion: model.getAlternativeVersionId(),
    dirty: false,
    wordWrap: Boolean(opts.wordWrap),
    draftKey: opts.draftKey ? String(opts.draftKey) : null,
    baseText: initial,
    draftTimer: 0,
    pendingConflict: false,
  };
  const layout = () => {
    editor.layout();
    const minimap = Boolean(opts.workbench) && host.clientWidth >= MINIMAP_WIDTH;
    if (minimap !== entry.minimap) {
      entry.minimap = minimap;
      editor.updateOptions({ minimap: { enabled: minimap, renderCharacters: false, maxColumn: 90 } });
    }
  };
  entry.resize = observeSize(host, layout);
  entry.position = trackPosition(host, editor, opts.sourceLines);
  entry.change = model.onDidChangeContent(() => {
    const dirty = model.getAlternativeVersionId() !== entry.savedVersion;
    if (dirty !== entry.dirty) {
      entry.dirty = dirty;
      dotnetRef?.invokeMethodAsync("OnMonacoDirty", dirty).catch(() => {});
    }
    scheduleDraft(entry);
  });
  if (opts.autoHeight && host.parentElement) {
    const surface = host.parentElement;
    const min = Math.max(60, Number(opts.autoHeight.min) || 120);
    const max = Math.max(min, Number(opts.autoHeight.max) || 480);
    const fit = () => {
      const next = Math.min(max, Math.max(min, Math.ceil(editor.getContentHeight())));
      if (surface.style.height !== `${next}px`) {
        surface.style.height = `${next}px`;
        editor.layout();
      }
    };
    entry.contentSize = editor.onDidContentSizeChange(fit);
    fit();
  }
  // addAction, not addCommand: with several editors on the page a command runs for the last one created, not the focused one.
  editor.addAction({
    id: "noe.save", label: "Save", keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS],
    run: () => {
      if (editor.getOption(monaco.editor.EditorOption.readOnly)) return;
      dotnetRef?.invokeMethodAsync("NotifySaveRequested").catch(() => {});
    }
  });
  editor.addAction({
    id: "noe.wrap", label: "Toggle Word Wrap", keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.KeyZ],
    run: () => {
      setWordWrap(id, !entry.wordWrap);
      dotnetRef?.invokeMethodAsync("OnMonacoWrapChanged", entry.wordWrap).catch(() => {});
    }
  });
  entry.copyTarget = host.parentElement?.querySelector(".noe-monaco__fallback code");
  if (entry.copyTarget) entry.copyTarget.noeCopyValue = () => entry.model.getValue();
  editors.set(id, entry);
  layout();

  // Bring back unsaved typing from an earlier editor for the same draft key.
  // Coming back to an open tab needs no notice; typing recovered after a reload does.
  const sameVisit = drafts.has(entry.draftKey);
  const draft = readDraft(entry.draftKey);
  if (draft && !opts.readOnly) {
    if (draft.text === initial) clearDraft(entry.draftKey);
    else if (draft.base === initial) {
      replaceModelText(entry, draft.text, "noe-draft");
      if (!sameVisit) dotnetRef?.invokeMethodAsync("OnMonacoDraft", "restored").catch(() => {});
    } else {
      entry.pendingConflict = true;
      dotnetRef?.invokeMethodAsync("OnMonacoDraft", "conflict").catch(() => {});
    }
  }
  if (opts.focus) editor.focus();
  if (opts.line) goToLine(id, opts.line);
  else if (viewStates.has(entry.draftKey)) editor.restoreViewState(viewStates.get(entry.draftKey));
  return id;
}

/** Replaces the whole document as one undoable edit (templates, snippets) and focuses the editor. */
export function replaceAll(id, text) {
  const entry = editors.get(id);
  if (!entry) return false;
  replaceModelText(entry, text, "noe-template");
  entry.editor.focus();
  return true;
}

/** Runs a built-in editor action such as "actions.find" or "editor.action.formatDocument". */
export function runAction(id, actionId) {
  const entry = editors.get(id);
  if (!entry) return false;
  entry.editor.focus();
  const action = entry.editor.getAction(String(actionId ?? ""));
  if (!action) return false;
  action.run().catch(() => {});
  return true;
}

export function getValue(id) {
  return editors.get(id)?.model.getValue() ?? null;
}

export function beginValueRead(id) {
  const entry = editors.get(id);
  if (!entry) return null;
  const text = entry.model.getValue();
  const versionId = entry.model.getAlternativeVersionId();
  const token = `noe-read-${nextReadToken++}`;
  valueReads.set(token, { id, text, versionId });
  return {
    token,
    totalLength: text.length,
    chunkSize: VALUE_CHUNK_SIZE,
    versionId,
  };
}

export function readValueChunk(id, token, offset, length) {
  const read = valueReads.get(token);
  if (!read || read.id !== id) return null;
  const start = Math.max(0, Number(offset) || 0);
  const count = Math.max(0, Math.min(Number(length) || 0, VALUE_CHUNK_SIZE));
  return read.text.slice(start, start + count);
}

export function endValueRead(id, token) {
  const read = valueReads.get(token);
  if (read && read.id === id) valueReads.delete(token);
}

export function setValue(id, value) {
  const entry = editors.get(id);
  if (!entry) return;
  const text = String(value ?? "");
  if (entry.model.getValue() !== text) entry.model.setValue(text);
  entry.baseText = text;
  markSaved(id);
}

export function markSaved(id, savedText) {
  const entry = editors.get(id);
  if (!entry || (savedText !== undefined && entry.model.getValue() !== savedText)) return false;
  entry.savedVersion = entry.model.getAlternativeVersionId();
  entry.baseText = entry.model.getValue();
  if (entry.draftTimer) clearTimeout(entry.draftTimer);
  entry.draftTimer = 0;
  clearDraft(entry.draftKey);
  if (entry.dirty) {
    entry.dirty = false;
    entry.dotnetRef?.invokeMethodAsync("OnMonacoDirty", false).catch(() => {});
  }
  return true;
}

export function markSavedVersion(id, versionId) {
  const entry = editors.get(id);
  if (!entry) return false;
  if (versionId !== undefined && versionId !== null && entry.model.getAlternativeVersionId() !== versionId) {
    return false;
  }
  entry.savedVersion = entry.model.getAlternativeVersionId();
  entry.baseText = entry.model.getValue();
  if (entry.draftTimer) clearTimeout(entry.draftTimer);
  entry.draftTimer = 0;
  clearDraft(entry.draftKey);
  if (entry.dirty) {
    entry.dirty = false;
    entry.dotnetRef?.invokeMethodAsync("OnMonacoDirty", false).catch(() => {});
  }
  return true;
}

export function setLanguage(id, lang) {
  const entry = editors.get(id);
  if (entry && window.monaco) window.monaco.editor.setModelLanguage(entry.model, language(lang));
}

export function setWordWrap(id, enabled) {
  const entry = editors.get(id);
  if (!entry) return;
  entry.wordWrap = Boolean(enabled);
  entry.editor.updateOptions({ wordWrap: entry.wordWrap ? "on" : "off" });
}

export function setReadOnly(id, readOnly) {
  editors.get(id)?.editor.updateOptions({ readOnly: Boolean(readOnly) });
}

export function focus(id) {
  editors.get(id)?.editor.focus();
}

export function disposeEditor(id) {
  if (diffs.has(id)) disposeDiff(id);
  else dispose(id);
}

export function dispose(id) {
  for (const [token, read] of valueReads) {
    if (read.id === id) valueReads.delete(token);
  }
  const entry = editors.get(id);
  if (!entry) return;
  editors.delete(id);
  if (entry.copyTarget) delete entry.copyTarget.noeCopyValue;
  flushDraft(entry);
  if (entry.draftKey) viewStates.set(entry.draftKey, entry.editor.saveViewState());
  entry.resize?.disconnect();
  entry.position?.dispose();
  entry.change?.dispose();
  entry.contentSize?.dispose();
  entry.editor.dispose();
  entry.model.dispose();
}

// ---------------------------------------------------------------------------- code workspace (CodeWorkspace.razor)

function workbenchCommand(event) {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return null;
  const key = event.key.toLowerCase();
  if (key === "p" && !event.shiftKey) return "files";
  if (key === "b" && !event.shiftKey) return "explorer";
  return key === "f" && event.shiftKey ? "search" : null;
}

/** Arrow keys in the file tree: up and down move, right opens a folder, left closes it. */
function moveInTree(root, event) {
  const from = event.target;
  const filter = from.closest?.(".noe-ide__filter");
  if (!filter && !from.matches?.(".noe-ide__row")) return false;
  const rows = [...root.querySelectorAll(".noe-ide__row")];
  const at = rows.indexOf(from);
  if (event.key === "ArrowDown") rows[at + 1]?.focus();
  else if (event.key === "ArrowUp" && !filter) (rows[at - 1] ?? root.querySelector(".noe-ide__filter input"))?.focus();
  else if (from.ariaExpanded === "false" && event.key === "ArrowRight") from.click();
  else if (from.ariaExpanded === "true" && event.key === "ArrowLeft") from.click();
  else return false;
  return true;
}

/** Wires the workspace's keyboard shortcuts and tells the component when it gets narrow or wide. */
export function attachWorkbench(root, dotnetRef) {
  if (!root) return null;
  const id = `noe-wb-${nextId++}`;
  const listening = new AbortController();
  root.addEventListener("keydown", (event) => {
    const command = workbenchCommand(event);
    if (command) dotnetRef.invokeMethodAsync("OnWorkbenchCommand", command).catch(() => {});
    else if (!moveInTree(root, event)) return;
    event.preventDefault();
    event.stopPropagation();
  }, { capture: true, signal: listening.signal });
  // Middle-click closes a tab; without this the browser starts auto-scrolling instead.
  root.addEventListener("mousedown", (event) => {
    if (event.button === 1 && event.target.closest?.(".noe-ide__tab")) event.preventDefault();
  }, { signal: listening.signal });
  let narrow = null;
  const measure = () => {
    const width = root.clientWidth;
    if (!width || narrow === width < NARROW_WORKBENCH) return;
    narrow = width < NARROW_WORKBENCH;
    dotnetRef.invokeMethodAsync("OnWorkbenchNarrow", narrow).catch(() => {});
  };
  const resize = observeSize(root, measure);
  measure();
  workbenches.set(id, { root, detach: () => { listening.abort(); resize?.disconnect(); } });
  return id;
}

export function detachWorkbench(id) {
  workbenches.get(id)?.detach();
  workbenches.delete(id);
}

export function focusIn(id, selector) {
  const element = workbenches.get(id)?.root.querySelector(selector);
  element?.focus();
  element?.select?.();
}

/** Scrolls the open file into view in the tree and in the tabs. */
export function revealCurrent(id) {
  for (const element of workbenches.get(id)?.root.querySelectorAll('[aria-current="true"]') ?? []) {
    element.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}

// ---------------------------------------------------------------------------- diff editor

function diffPreferences(prefs) {
  return {
    useInlineViewWhenSpaceIsLimited: prefs.diffLayout === "auto",
    ignoreTrimWhitespace: prefs.diffWhitespace === "ignore",
    diffWordWrap: prefs.diffWrap,
    hideUnchangedRegions: {
      enabled: prefs.diffUnchanged === "hide",
      contextLineCount: 3,
      minimumLineCount: 6,
    },
  };
}

/** Creates a DiffEditor (side-by-side or inline) with full syntax highlighting. Returns a diff id or null. */
export async function createDiffEditor(host, options) {
  if (!host) return null;
  const opts = options ?? {};
  let monaco;
  try {
    monaco = await ensureMonaco();
  } catch {
    return null;
  }
  const lang = language(opts.language);
  const original = monaco.editor.createModel(String(opts.original ?? ""), lang);
  const modified = monaco.editor.createModel(String(opts.modified ?? ""), lang);
  const prefs = readPreferences();
  const editor = monaco.editor.createDiffEditor(host, {
    ...baseOptions({ ...opts, readOnly: opts.readOnly !== false }),
    ...diffPreferences(prefs),
    renderSideBySide: prefs.diffLayout === "auto" ? opts.renderSideBySide !== false : prefs.diffLayout === "split",
    renderOverviewRuler: true,
    originalEditable: false,
    enableSplitViewResizing: true,
  });
  editor.setModel({ original, modified });
  const id = `noe-diff-${nextId++}`;
  const entry = { editor, original, modified, layout: prefs.diffLayout };
  const fallback = host.parentElement?.querySelector(".noe-monaco__fallback--diff");
  entry.copyTargets = [
    [fallback?.querySelector('[aria-label="Original"]'), original],
    [fallback?.querySelector('[aria-label="Modified"]'), modified],
  ];
  for (const [target, model] of entry.copyTargets) {
    if (target) target.noeCopyValue = () => model.getValue();
  }
  entry.resize = observeSize(host, () => editor.layout());
  diffs.set(id, entry);
  editor.layout();
  return id;
}

export function updateDiff(id, originalText, modifiedText, lang) {
  const entry = diffs.get(id);
  if (!entry || !window.monaco) return;
  const resolved = language(lang);
  window.monaco.editor.setModelLanguage(entry.original, resolved);
  window.monaco.editor.setModelLanguage(entry.modified, resolved);
  if (entry.original.getValue() !== originalText) entry.original.setValue(String(originalText ?? ""));
  if (entry.modified.getValue() !== modifiedText) entry.modified.setValue(String(modifiedText ?? ""));
}

export function setDiffLayout(id, sideBySide) {
  diffs.get(id)?.editor.updateOptions({ renderSideBySide: Boolean(sideBySide) });
}

export function disposeDiff(id) {
  const entry = diffs.get(id);
  if (!entry) return;
  diffs.delete(id);
  for (const [target] of entry.copyTargets) {
    if (target) delete target.noeCopyValue;
  }
  entry.resize?.disconnect();
  entry.editor.dispose();
  entry.original.dispose();
  entry.modified.dispose();
}

// ---------------------------------------------------------------------------- colorize (chat code blocks)

/**
 * Colorizes every fenced block under root. Blazor renders an empty, JS-owned [data-noe-colorize] container next to
 * the plain <pre class="noe-codeblock__source">; we fill only the container so Blazor's DOM is never mutated.
 */
export async function colorizeWithin(root) {
  if (!root) return;
  const targets = root.querySelectorAll("[data-noe-colorize]");
  if (targets.length === 0) return;
  let monaco;
  try {
    monaco = await ensureMonaco();
  } catch {
    return;
  }
  for (const target of targets) {
    const source = target.parentElement?.querySelector(".noe-codeblock__source code");
    if (!source) continue;
    const text = source.textContent ?? "";
    const lang = language(target.getAttribute("data-noe-colorize"));
    const key = `${lang}\u0000${text}`;
    if (colorized.get(target) === key) continue;
    colorized.set(target, key);
    try {
      const html = await monaco.editor.colorize(text, lang, { tabSize: 4 });
      if (colorized.get(target) !== key) continue;
      const pre = document.createElement("pre");
      pre.className = "noe-codeblock__pre";
      pre.innerHTML = html;
      target.replaceChildren(pre);
    } catch {
      colorized.delete(target);
    }
  }
}

// ---------------------------------------------------------------------------- small focus helper

/** Focuses a text input and places the caret after its current value. */
export function focusEnd(element) {
  if (!element?.focus) return;
  element.focus();
  const length = element.value?.length ?? 0;
  try {
    element.setSelectionRange?.(length, length);
  } catch {
    // Some input types do not support selection ranges.
  }
}
