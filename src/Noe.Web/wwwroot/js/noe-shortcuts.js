// Noe global keyboard shortcuts (ES module, Blazor interop only), imported by CommandPalette.razor.
// Bindings come from CommandPaletteCatalog.KeyBindings (single source of truth); this module only matches keys and
// calls back into .NET with the binding id. Ctrl/Cmd+K stays in /js/noe-ui.js and is never bound here.
//
// Key syntax: "mod+p" (Cmd on macOS, Ctrl elsewhere), "alt+1", "mod+shift+x", "?" and "g h" (two-key chord).

const CHORD_TIMEOUT_MS = 1200;
const RECENTS_PREFIX = "noe-palette-recents:";
const EDITABLE = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';
const CODE_SURFACE = ".monaco-editor, .xterm, .noe-term";
const SYMBOL_CODES = {
  "[": "BracketLeft",
  "]": "BracketRight",
  ",": "Comma",
  ".": "Period",
  "/": "Slash",
  ";": "Semicolon",
  "`": "Backquote",
  "-": "Minus",
  "=": "Equal"
};

let dotnet = null;
let bindings = [];
let chordBindings = new Map();
let installed = false;
let pendingChord = null;
let chordTimer = 0;
let chordHint = null;

export function detectMac(nav = globalThis.navigator) {
  const platform = nav?.userAgentData?.platform || nav?.platform || nav?.userAgent || "";
  return /mac|iphone|ipad|ipod/i.test(platform);
}

const isMac = detectMac();

/** Parses "mod+shift+p" into a normalized key spec. */
export function parseKeySpec(spec, mac = isMac) {
  const parts = String(spec).toLowerCase().split("+");
  let key = parts.pop();
  if (key === "" && parts.length && parts[parts.length - 1] === "") {
    parts.pop();
    key = "+";
  }
  const result = { key, ctrl: false, meta: false, alt: false, shift: false };
  for (const part of parts) {
    if (part === "mod") result[mac ? "meta" : "ctrl"] = true;
    else if (part === "ctrl" || part === "control") result.ctrl = true;
    else if (part === "meta" || part === "cmd") result.meta = true;
    else if (part === "alt" || part === "option") result.alt = true;
    else if (part === "shift") result.shift = true;
  }
  return result;
}

/** Parses a binding's keys into one or two specs (chord). */
export function parseBinding(keys, mac = isMac) {
  return String(keys).trim().split(/\s+/).map(chunk => parseKeySpec(chunk, mac));
}

function keyMatches(spec, event) {
  const key = String(event.key || "").toLowerCase();
  if (key === spec.key) return true;
  const code = event.code || "";
  if (/^[a-z]$/.test(spec.key)) return code === `Key${spec.key.toUpperCase()}`;
  if (/^[0-9]$/.test(spec.key)) return code === `Digit${spec.key}` || code === `Numpad${spec.key}`;
  if (spec.key === "?") return key === "?";
  // Physical-key fallback only with Ctrl/Cmd/Alt, where layouts and macOS Option rewrite event.key ("/" must not match "?").
  return hasModifier(spec) && SYMBOL_CODES[spec.key] !== undefined && code === SYMBOL_CODES[spec.key];
}

/** True when the keyboard event matches the spec exactly (modifiers included). */
export function matchesSpec(spec, event) {
  if (!keyMatches(spec, event)) return false;
  if (!!event.ctrlKey !== spec.ctrl || !!event.metaKey !== spec.meta || !!event.altKey !== spec.alt) return false;
  // Shifted symbols ("?", ":") need Shift to type, so a spec without explicit Shift ignores it for non-letters.
  const printableSymbol = spec.key.length === 1 && !/^[a-z0-9]$/.test(spec.key);
  if (!printableSymbol && !!event.shiftKey !== spec.shift) return false;
  return true;
}

function closestFrom(target, selector) {
  return target && typeof target.closest === "function" ? target.closest(selector) : null;
}

export function isEditableTarget(target) {
  return !!closestFrom(target, EDITABLE) || !!target?.isContentEditable;
}

export function isCodeSurface(target) {
  return !!closestFrom(target, CODE_SURFACE);
}

function hasModifier(spec) {
  return spec.ctrl || spec.meta || spec.alt;
}

/** Finds the binding a single (non-chord) key event triggers, honoring focus rules. */
export function resolveBinding(event, list = bindings) {
  const target = event.target;
  const editable = isEditableTarget(target);
  const code = isCodeSurface(target);
  for (const binding of list) {
    if (binding.specs.length !== 1) continue;
    const spec = binding.specs[0];
    if (!matchesSpec(spec, event)) continue;
    // Monaco and terminals own their own keymaps; never steal keys from them.
    if (code) continue;
    if (editable && !(binding.allowInEditable && hasModifier(spec))) continue;
    return binding;
  }
  return null;
}

function compile(list) {
  return (Array.isArray(list) ? list : [])
    .map(b => ({
      id: String(b.id ?? b.Id ?? ""),
      keys: String(b.keys ?? b.Keys ?? ""),
      allowInEditable: !!(b.allowInEditable ?? b.AllowInEditable),
      specs: parseBinding(b.keys ?? b.Keys ?? "")
    }))
    .filter(b => b.id && b.keys && b.specs.length > 0 && b.specs.length <= 2)
    // Ctrl/Cmd+K is owned by noe-ui.js.
    .filter(b => !(b.specs.length === 1 && b.specs[0].key === "k" && (b.specs[0].ctrl || b.specs[0].meta) && !b.specs[0].alt));
}

function indexChords(list) {
  const map = new Map();
  for (const binding of list) {
    if (binding.specs.length !== 2) continue;
    const lead = binding.specs[0].key;
    if (!map.has(lead)) map.set(lead, []);
    map.get(lead).push(binding);
  }
  return map;
}

function cancelChord() {
  pendingChord = null;
  if (chordTimer) clearTimeout(chordTimer);
  chordTimer = 0;
  if (chordHint) {
    chordHint.remove();
    chordHint = null;
  }
}

function showChordHint(lead) {
  if (typeof document === "undefined" || !document.body) return;
  chordHint?.remove();
  chordHint = document.createElement("div");
  chordHint.className = "noe-shortcut-chord";
  chordHint.setAttribute("role", "status");
  chordHint.setAttribute("aria-live", "polite");
  const kbd = document.createElement("kbd");
  kbd.className = "noe-kbd";
  kbd.textContent = lead.toUpperCase();
  chordHint.append(kbd, document.createTextNode(" then…"));
  document.body.append(chordHint);
}

function run(id) {
  if (id === "nav.back") {
    globalThis.history?.back();
    return;
  }
  if (id === "nav.forward") {
    globalThis.history?.forward();
    return;
  }
  dotnet?.invokeMethodAsync("RunShortcut", id).catch(() => {});
}

// Follow the rendered order, including personal pins, filters and hidden threads.
// Using the actual links also preserves the normal read marker and drawer behavior.
function workerLink(id) {
  const current = document.querySelector('.noe-inbox-project a[aria-current="page"]');
  const links = [...(current?.closest(".noe-inbox-project").querySelectorAll(".noe-thread-row a[href]") ?? [])];
  if (!links.length) return null;
  const index = links.indexOf(current);
  if (id === "worker.next") return links[(index + 1) % links.length];
  if (id === "worker.prev") return links[index <= 0 ? links.length - 1 : index - 1];
  return links[Number(id.slice("worker.".length)) - 1];
}

function dispatchBinding(binding, event) {
  const id = binding.id;
  if (id === "bot.model") {
    const button = document.querySelector(".noe-botpage .noe-vcomposer__modelbtn");
    if (!button?.getClientRects().length || document.querySelector('[aria-modal="true"]')) return null;
    event.preventDefault();
    button.click();
    return id;
  }
  if (id.startsWith("worker.") || id.startsWith("panel.")) {
    if (!document.querySelector(".noe-botpage") || document.querySelector('[aria-modal="true"]')) return null;
    if (id !== "panel.toggle") {
      const target = id === "panel.expand" ? document.querySelector(".noe-sidepane__expand") : workerLink(id);
      if (!target) return null;
      event.preventDefault();
      target.click();
      return id;
    }
  }
  event.preventDefault();
  run(id);
  return id;
}

/** Global keydown handler (exported for tests). Returns the triggered binding id, or null. */
export function handleKeyDown(event) {
  if (!dotnet || event.defaultPrevented || event.isComposing || event.keyCode === 229) return null;

  if (closestFrom(event.target, "#noe-shortcuts-dialog")) {
    cancelChord();
    return null;
  }

  if (pendingChord) {
    const candidates = chordBindings.get(pendingChord) ?? [];
    cancelChord();
    if (event.key === "Escape" || isEditableTarget(event.target) || isCodeSurface(event.target)) return null;
    const hit = candidates.find(b => matchesSpec(b.specs[1], event));
    if (hit && !event.repeat) return dispatchBinding(hit, event);
    // Unknown follow-up: fall through so the key still does its normal job.
  }

  if (event.repeat) return null;

  const binding = resolveBinding(event);
  if (binding) {
    return dispatchBinding(binding, event);
  }

  const target = event.target;
  const lead = String(event.key || "").toLowerCase();
  if (!event.ctrlKey && !event.metaKey && !event.altKey && chordBindings.has(lead)
      && !isEditableTarget(target) && !isCodeSurface(target)) {
    pendingChord = lead;
    showChordHint(lead);
    chordTimer = setTimeout(cancelChord, CHORD_TIMEOUT_MS);
    return null;
  }
  return null;
}

/**
 * Installs the global handler. Returns whether the platform is macOS so .NET can render ⌘ labels.
 * Re-calling replaces the .NET reference and bindings (one palette per circuit).
 */
export function init(dotnetRef, keyBindings, scope = null) {
  dotnet = dotnetRef ?? null;
  defaultBindings = (keyBindings ?? []).map(binding => ({
    id: binding.id ?? binding.Id,
    keys: binding.keys ?? binding.Keys,
    allowInEditable: binding.allowInEditable ?? binding.AllowInEditable
  }));
  preferenceScope = scope;
  applyShortcuts(scope);
  if (!installed && typeof document !== "undefined") {
    document.addEventListener("keydown", handleKeyDown);
    installed = true;
  }
  if (typeof document !== "undefined") document.body.dataset.noeShortcutsReady = "true";
  return isMac;
}

export function dispose(dotnetRef) {
  if (dotnetRef && dotnet !== dotnetRef) return;
  cancelChord();
  dotnet = null;
  if (typeof document !== "undefined") delete document.body.dataset.noeShortcutsReady;
  bindings = [];
  chordBindings = new Map();
  if (installed && typeof document !== "undefined") {
    document.removeEventListener("keydown", handleKeyDown);
    installed = false;
  }
}

// ---------------------------------------------------------------------------- palette input helpers

const LIST_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown"]);

/** Keeps the caret still on list navigation keys so Blazor's @onkeydown can move the selection. */
export function attachInput(input) {
  if (!input || input.__noeShortcuts) return;
  const onKey = event => {
    if (LIST_KEYS.has(event.key) && !event.altKey) event.preventDefault();
    if (event.key === "Enter") event.preventDefault();
  };
  input.addEventListener("keydown", onKey);
  input.__noeShortcuts = onKey;
}

/** Focuses the input and places the caret after any scope prefix. */
export function focusInput(input) {
  if (!input) return;
  attachInput(input);
  input.focus({ preventScroll: true });
  const end = input.value?.length ?? 0;
  try {
    input.setSelectionRange(end, end);
  } catch {
    // type=search may refuse selection APIs in some engines.
  }
}

export function revealOption(id) {
  if (typeof document === "undefined") return;
  document.getElementById(id)?.scrollIntoView({ block: "nearest" });
}

export function openInNewTab(href) {
  globalThis.open?.(href, "_blank", "noopener");
}

// ---------------------------------------------------------------------------- recents

function storage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readRecents(workspaceId) {
  const raw = storage()?.getItem(RECENTS_PREFIX + (workspaceId || "local"));
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter(r => r && typeof r.href === "string" && r.href.startsWith("/") && typeof r.label === "string")
          .slice(0, 8)
          .map(r => ({ href: r.href, label: r.label, category: String(r.category ?? "Recent") }))
      : [];
  } catch {
    return [];
  }
}

export function writeRecents(workspaceId, recents) {
  try {
    storage()?.setItem(RECENTS_PREFIX + (workspaceId || "local"), JSON.stringify((recents ?? []).slice(0, 8)));
  } catch {
    // Quota or private mode: recents are best effort.
  }
}

export function historyGo(delta) {
  globalThis.history?.go(Number(delta) || 0);
}

// Browser-local shortcuts belong to the signed-in viewer.
let defaultBindings = [];
let preferenceScope = null;

export function getShortcutOverrides(scope) {
  if (!scope) return {};
  try {
    const value = JSON.parse(storage()?.getItem("noe-keybindings:" + scope) ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function applyShortcuts(scope) {
  const overrides = getShortcutOverrides(scope);
  bindings = compile(defaultBindings.map(binding => ({
    ...binding,
    keys: overrides[binding.id] ?? binding.keys
  })));
  chordBindings = indexChords(bindings);
  cancelChord();
}

export function setShortcutScope(scope) {
  if (preferenceScope === scope) return;
  preferenceScope = scope;
  applyShortcuts(scope);
}

export function saveShortcut(scope, id, keys) {
  if (!scope) return "Sign in to save personal shortcuts.";
  const action = defaultBindings.find(binding => binding.id === id);
  if (!action) return "This shortcut cannot be edited.";
  const overrides = getShortcutOverrides(scope);
  if (keys === null) {
    const defaultSpec = JSON.stringify(parseBinding(action.keys));
    if (defaultBindings.some(other => other.id !== id
        && JSON.stringify(parseBinding(overrides[other.id] ?? other.keys)) === defaultSpec))
      return "That default combination is assigned to another action.";
    delete overrides[id];
  } else {
    const normalized = keys.trim().toLowerCase().replace(/\s+/g, " ");
    if (!/^(?:(?:mod|alt)\+(?:shift\+)?(?:[a-z0-9]|arrow(?:up|down|left|right))|[a-z] [a-z])$/.test(normalized)
        || normalized === "mod+k")
      return "Use Ctrl/Cmd or Alt with a letter, digit or arrow, or use two letters separated by a space. Ctrl/Cmd+K is reserved.";
    const spec = JSON.stringify(parseBinding(normalized));
    if (defaultBindings.some(other => other.id !== id
        && JSON.stringify(parseBinding(overrides[other.id] ?? other.keys)) === spec))
      return "That combination is already assigned.";
    overrides[id] = normalized;
  }
  return writeShortcutOverrides(scope, overrides);
}

export function resetShortcuts(scope) {
  if (!scope) return "Sign in to reset personal shortcuts.";
  return writeShortcutOverrides(scope, {});
}

function writeShortcutOverrides(scope, overrides) {
  try {
    const target = storage();
    if (!target) return "Browser storage is unavailable.";
    target.setItem("noe-keybindings:" + scope, JSON.stringify(overrides));
    if (scope === preferenceScope) applyShortcuts(scope);
    return "";
  } catch {
    return "The browser could not save your shortcuts.";
  }
}


export function openShortcutsDialog() {
  const dialog = document.getElementById("noe-shortcuts-dialog");
  if (dialog && !dialog.open) dialog.showModal();
}
