// Conversation actions for BotStream.razor (ES module, Blazor interop: attach/detach only).
// Find in transcript (Mod+F, Enter / Shift+Enter, F3, Esc), previous/next user turn (Alt+Shift+Up/Down),
// copy or quote the selected transcript text, browser read-aloud (speechSynthesis), copy a link to one message,
// empty-thread suggestions (fill the composer) and the "N new" count on the Scroll-to-Latest button.
//
// The transcript DOM belongs to Blazor and keeps streaming while these run, so this module never edits it:
// find matches are painted with the CSS Custom Highlight API, and state lives in data-* attributes on the
// .noe-chat root and on the action buttons only (attributes Blazor does not render, or renders once).

const EDITABLE = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';
const CODE_SURFACE = ".monaco-editor, .wterm, .noe-term";
const HIGHLIGHT_ALL = "noe-chat-find";
const HIGHLIGHT_ACTIVE = "noe-chat-find-active";
const MAX_MATCHES = 2000;
const REFRESH_MS = 150;

const roots = new Map();

// ---------------------------------------------------------------------------- pure helpers (exported for tests)

/** Case-insensitive start offsets of <paramref name="query"/> in <paramref name="text"/> (non-overlapping). */
export function findOffsets(text, query, limit = MAX_MATCHES) {
  const hay = String(text ?? "").toLowerCase();
  const needle = String(query ?? "").toLowerCase();
  const result = [];
  if (!needle) return result;
  let from = 0;
  while (result.length < limit) {
    const at = hay.indexOf(needle, from);
    if (at < 0) break;
    result.push(at);
    from = at + needle.length;
  }
  return result;
}

/** "2/7" while matches exist, "No results" for a query without any, "" with no query. */
export function formatCount(active, total, query) {
  if (!String(query ?? "")) return "";
  if (!total) return "No results";
  return `${active + 1}/${total}`;
}

/** Wraps around: steps <paramref name="index"/> by one within [0, total). */
export function stepIndex(index, total, forward) {
  if (total <= 0) return -1;
  if (index < 0) return forward ? 0 : total - 1;
  return (index + (forward ? 1 : -1) + total) % total;
}

/**
 * Index of the turn to jump to. <paramref name="tops"/> are turn offsets relative to the scroll position
 * (negative = above the viewport top). Returns -1 when there is no turn in that direction.
 */
export function turnTarget(tops, forward, slack = 8) {
  if (forward) {
    for (let i = 0; i < tops.length; i++) if (tops[i] > slack) return i;
    return -1;
  }
  for (let i = tops.length - 1; i >= 0; i--) if (tops[i] < -slack) return i;
  return -1;
}

/** Markdown block quote of <paramref name="selection"/>, appended after any existing composer text. */
export function quoteMarkdown(selection, existing = "") {
  const body = String(selection ?? "").replace(/\r\n?/g, "\n").replace(/^\n+|\s+$/g, "");
  if (!body) return String(existing ?? "");
  const quoted = body.split("\n").map(line => (line ? `> ${line}` : ">")).join("\n");
  const before = String(existing ?? "").replace(/\s+$/, "");
  return (before ? `${before}\n\n` : "") + `${quoted}\n\n`;
}

/** Absolute link to one message row: the current page without its query or fragment, plus #anchor. */
export function messageLink(href, anchor) {
  const base = String(href ?? "").replace(/[?#].*$/, "");
  return anchor ? `${base}#${encodeURIComponent(anchor)}` : base;
}

/** Label of the Scroll-to-Latest count ("" hides it; caps at 99+). */
export function newCountLabel(count) {
  return count > 99 ? "99+" : count > 0 ? String(count) : "";
}

/** Collapses whitespace so speech engines don't pause on layout newlines; caps very long replies. */
export function spokenText(text, max = 32000) {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  return value.length > max ? value.slice(0, max) : value;
}

export function isCodeSurface(target) {
  return !!target?.closest?.(CODE_SURFACE);
}

export function isEditable(target) {
  return !!target?.closest?.(EDITABLE);
}

/** Maps a keydown to an action name, or null. <paramref name="findOpen"/> enables F3 stepping. */
export function keyAction(event, mac, findOpen) {
  if (!event || event.isComposing || event.keyCode === 229) return null;
  const key = String(event.key || "").toLowerCase();
  const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (mod && !event.altKey && !event.shiftKey && (key === "f" || event.code === "KeyF")) {
    return isCodeSurface(event.target) ? null : "find";
  }
  if (event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey && (key === "arrowup" || key === "arrowdown")) {
    if (isEditable(event.target) || isCodeSurface(event.target)) return null;
    return key === "arrowup" ? "turn-prev" : "turn-next";
  }
  if (findOpen && key === "f3" && !event.ctrlKey && !event.metaKey && !event.altKey) {
    return event.shiftKey ? "find-prev" : "find-next";
  }
  return null;
}

// ---------------------------------------------------------------------------- DOM helpers

function detectMac() {
  const nav = globalThis.navigator;
  const platform = nav?.userAgentData?.platform || nav?.platform || nav?.userAgent || "";
  return /mac|iphone|ipad|ipod/i.test(platform);
}

function highlightsSupported() {
  return typeof globalThis.Highlight === "function" && !!globalThis.CSS?.highlights;
}

function ttsSupported() {
  return typeof globalThis.speechSynthesis !== "undefined" && typeof globalThis.SpeechSynthesisUtterance === "function";
}

async function copyToClipboard(text) {
  const value = String(text ?? "");
  try {
    if (navigator.clipboard?.writeText && window.isSecureContext) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // Fall through to execCommand.
  }
  const area = document.createElement("textarea");
  area.value = value;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  area.remove();
  return ok;
}

const PART_SELECTORS = {
  stream: ".noe-stream",
  inner: ".noe-stream__inner",
  find: ".noe-chat-find",
  input: ".noe-chat-find__input",
  count: ".noe-chat-find__count",
  selbar: ".noe-chat-selbar",
  status: ".noe-chat-status",
  jump: ".noe-stream__jump",
  jumpCount: ".noe-stream__jumpcount",
};

function getPart(ctx, name) {
  const cached = ctx.parts[name];
  if (cached && cached.isConnected) return cached;
  const found = ctx.root.querySelector(PART_SELECTORS[name]);
  ctx.parts[name] = found;
  return found;
}

function announce(ctx, message) {
  const status = getPart(ctx, "status");
  if (!status) return;
  status.textContent = "";
  // A fresh text node makes repeated identical messages announce again.
  requestAnimationFrame(() => { status.textContent = message; });
  clearTimeout(ctx.statusTimer);
  ctx.statusTimer = setTimeout(() => { status.textContent = ""; }, 2500);
}

// ---------------------------------------------------------------------------- find in transcript

function collectMatches(inner, query) {
  const ranges = [];
  if (!inner || !query) return ranges;
  const walker = document.createTreeWalker(inner, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || parent.closest("[aria-hidden='true'], .noe-bmsg__actions, script, style")) return NodeFilter.FILTER_REJECT;
      return node.nodeValue && node.nodeValue.length >= query.length ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    }
  });
  for (let node = walker.nextNode(); node && ranges.length < MAX_MATCHES; node = walker.nextNode()) {
    for (const at of findOffsets(node.nodeValue, query, MAX_MATCHES - ranges.length)) {
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + query.length);
      ranges.push(range);
    }
  }
  return ranges;
}

function paint(ctx) {
  if (!highlightsSupported()) return;
  const all = new Highlight(...ctx.matches);
  CSS.highlights.set(HIGHLIGHT_ALL, all);
  const active = ctx.matches[ctx.active];
  if (active) CSS.highlights.set(HIGHLIGHT_ACTIVE, new Highlight(active));
  else CSS.highlights.delete(HIGHLIGHT_ACTIVE);
}

function clearPaint() {
  if (!highlightsSupported()) return;
  CSS.highlights.delete(HIGHLIGHT_ALL);
  CSS.highlights.delete(HIGHLIGHT_ACTIVE);
}

function updateCount(ctx) {
  const count = getPart(ctx, "count");
  const find = getPart(ctx, "find");
  const label = formatCount(ctx.active, ctx.matches.length, ctx.query);
  if (count) count.textContent = label;
  find?.toggleAttribute("data-no-results", !!ctx.query && ctx.matches.length === 0);
  ctx.root.querySelectorAll("[data-chat-action='find-prev'], [data-chat-action='find-next']")
    .forEach(button => {
      // BbButton mirrors disabled into aria-disabled and tabindex; keep all three in step.
      const off = ctx.matches.length === 0;
      button.disabled = off;
      button.setAttribute("aria-disabled", off ? "true" : "false");
      button.tabIndex = off ? -1 : 0;
    });
}

function revealActive(ctx) {
  const range = ctx.matches[ctx.active];
  const stream = getPart(ctx, "stream");
  if (!range || !stream) return;
  const rect = range.getBoundingClientRect();
  const box = stream.getBoundingClientRect();
  if (rect.top < box.top + 48 || rect.bottom > box.bottom - 24) {
    stream.scrollTop += rect.top - box.top - box.height / 3;
  }
}

function refreshFind(ctx, keepPosition) {
  const inner = getPart(ctx, "inner");
  const previous = keepPosition ? ctx.matches[ctx.active] : null;
  ctx.matches = collectMatches(inner, ctx.query);
  if (!ctx.matches.length) ctx.active = -1;
  else if (previous) {
    // Keep the active match stable while the stream appends text below it.
    const same = ctx.matches.findIndex(r => r.startContainer === previous.startContainer && r.startOffset === previous.startOffset);
    ctx.active = same >= 0 ? same : Math.min(Math.max(ctx.active, 0), ctx.matches.length - 1);
  } else ctx.active = 0;
  paint(ctx);
  updateCount(ctx);
}

function startFindObserver(ctx) {
  if (ctx.observingFind) return;
  const inner = getPart(ctx, "inner");
  if (!inner || !ctx.observer) return;
  ctx.observer.observe(inner, { childList: true, subtree: true, characterData: true });
  ctx.observingFind = true;
}

function stopFindObserver(ctx) {
  if (!ctx.observingFind) return;
  ctx.observer?.disconnect();
  ctx.observingFind = false;
}

function openFind(ctx) {
  const input = getPart(ctx, "input");
  const find = getPart(ctx, "find");
  if (!ctx.root.hasAttribute("data-find-open")) {
    const active = document.activeElement;
    ctx.returnFocus = active && active !== document.body && !find?.contains(active) ? active : null;
    ctx.root.setAttribute("data-find-open", "");
    ctx.root.querySelector("[data-chat-action='find']")?.setAttribute("aria-expanded", "true");
    startFindObserver(ctx);
  }
  // Prefill with the transcript selection, like browser find.
  const selected = selectionInside(ctx)?.toString().trim();
  if (input && selected && !selected.includes("\n") && selected.length <= 200) {
    input.value = selected;
    onFindInput(ctx);
  }
  input?.focus();
  input?.select();
}

function closeFind(ctx) {
  if (!ctx.root.hasAttribute("data-find-open")) return;
  ctx.root.removeAttribute("data-find-open");
  ctx.root.querySelector("[data-chat-action='find']")?.setAttribute("aria-expanded", "false");
  stopFindObserver(ctx);
  clearTimeout(ctx.refreshTimer);
  ctx.matches = [];
  ctx.active = -1;
  clearPaint();
  const target = ctx.returnFocus?.isConnected ? ctx.returnFocus : ctx.root.querySelector("[data-chat-action='find']");
  ctx.returnFocus = null;
  target?.focus?.({ preventScroll: true });
}

function stepFind(ctx, forward) {
  if (!ctx.matches.length) return;
  ctx.active = stepIndex(ctx.active, ctx.matches.length, forward);
  paint(ctx);
  updateCount(ctx);
  revealActive(ctx);
}

function onFindInput(ctx) {
  const input = getPart(ctx, "input");
  ctx.query = (input?.value ?? "").slice(0, 200);
  refreshFind(ctx, false);
  revealActive(ctx);
}

// ---------------------------------------------------------------------------- turn navigation

function turnNodes(ctx) {
  return [...ctx.root.querySelectorAll(".noe-stream__inner [data-turn]")];
}

function jumpTurn(ctx, forward) {
  const stream = getPart(ctx, "stream");
  const turns = turnNodes(ctx);
  if (!stream || !turns.length) {
    announce(ctx, "No turns yet");
    return;
  }
  const top = stream.getBoundingClientRect().top;
  const index = turnTarget(turns.map(t => t.getBoundingClientRect().top - top), forward);
  if (index < 0) {
    if (forward) {
      stream.scrollTop = stream.scrollHeight;
      announce(ctx, "At the latest turn");
    } else announce(ctx, "At the first turn");
    return;
  }
  const turn = turns[index];
  stream.scrollTop += turn.getBoundingClientRect().top - top - 8;
  turn.focus({ preventScroll: true });
  announce(ctx, `Turn ${index + 1} of ${turns.length}`);
}

// ---------------------------------------------------------------------------- selection: copy and quote

function selectionInside(ctx) {
  const selection = globalThis.getSelection?.();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
  const inner = getPart(ctx, "inner");
  const range = selection.getRangeAt(0);
  if (!inner || !inner.contains(range.commonAncestorContainer)) return null;
  return selection;
}

function hideSelbar(ctx) {
  ctx.root.removeAttribute("data-selection");
}

function syncSelbar(ctx) {
  const selection = selectionInside(ctx);
  const selbar = getPart(ctx, "selbar");
  if (!selection || !selbar || !selection.toString().trim()) {
    if (!selbar?.contains(document.activeElement)) hideSelbar(ctx);
    return;
  }
  ctx.selectionText = selection.toString();
  const rect = selection.getRangeAt(0).getBoundingClientRect();
  const box = ctx.root.getBoundingClientRect();
  const width = selbar.offsetWidth || 160;
  const left = Math.min(Math.max(rect.left - box.left + rect.width / 2 - width / 2, 8), Math.max(box.width - width - 8, 8));
  const above = rect.top - box.top - 44;
  const top = above >= 8 ? above : Math.min(rect.bottom - box.top + 8, box.height - 44);
  selbar.style.setProperty("--noe-selbar-x", `${Math.round(left)}px`);
  selbar.style.setProperty("--noe-selbar-y", `${Math.round(top)}px`);
  ctx.root.setAttribute("data-selection", "");
}

async function copySelection(ctx) {
  const text = selectionInside(ctx)?.toString() || ctx.selectionText;
  if (!text) return;
  const ok = await copyToClipboard(text);
  announce(ctx, ok ? "Copied selection" : "Copy failed");
  hideSelbar(ctx);
}

function composerField() {
  if (typeof document === "undefined") return null;
  // The composer is owned by VoiceComposer.razor; an input event flows through its existing @bind and draft store.
  return document.querySelector("[data-noe-composer] textarea:not([disabled]), textarea.noe-vcomposer__input:not([disabled])");
}

/** Composer text after adding <paramref name="text"/>: appended after a blank line when something is typed already. */
export function composerText(existing, text) {
  const before = String(existing ?? "").replace(/\s+$/, "");
  const added = String(text ?? "");
  return before ? `${before}\n\n${added}` : added;
}

/**
 * Puts text in the Bot composer (after anything already typed) and focuses it. QueuedDrafts calls this to edit a
 * held draft; empty-thread suggestions use it too. Returns false when no composer is on the page.
 */
export function fillComposer(text) {
  const composer = composerField();
  if (!composer) return false;
  composer.value = composerText(composer.value, text);
  composer.dispatchEvent(new Event("input", { bubbles: true }));
  composer.focus();
  composer.setSelectionRange?.(composer.value.length, composer.value.length);
  return true;
}

function suggest(ctx, button) {
  const text = button?.getAttribute("data-suggestion");
  if (!text) return;
  if (fillComposer(text)) announce(ctx, "Suggestion added to the composer");
}

async function shareMessage(ctx, button) {
  const anchor = button?.getAttribute("data-message-anchor");
  if (!anchor) return;
  const ok = await copyToClipboard(messageLink(location.href, anchor));
  announce(ctx, ok ? "Link to message copied" : "Copy failed");
  if (!ok) return;
  button.setAttribute("data-copied", "true");
  clearTimeout(button._noeCopiedTimer);
  button._noeCopiedTimer = setTimeout(() => button.removeAttribute("data-copied"), 1800);
}

/** Opening a copied message link scrolls that row into view and flashes it once. */
function revealHashTarget(ctx) {
  const id = decodeURIComponent(location.hash.slice(1));
  if (!id.startsWith("noe-msg-")) return;
  const row = document.getElementById(id);
  if (!row || !ctx.root.contains(row)) return;
  row.scrollIntoView({ block: "center" });
  row.setAttribute("data-flash", "true");
  setTimeout(() => row.removeAttribute("data-flash"), 2400);
}

// ---------------------------------------------------------------------------- new-message count

function nearBottom(stream) {
  return stream.scrollHeight - stream.scrollTop - stream.clientHeight < 64;
}

/** Shows the "Latest" button only while the reader is away from the end. */
function syncScrolledUp(ctx) {
  const stream = getPart(ctx, "stream");
  if (stream) ctx.root.toggleAttribute("data-scrolled-up", !nearBottom(stream));
}

function paintNewCount(ctx) {
  const count = getPart(ctx, "jumpCount");
  const jump = getPart(ctx, "jump");
  const label = newCountLabel(ctx.unseen);
  if (count && count.textContent !== label) count.textContent = label;
  jump?.toggleAttribute("data-has-new", ctx.unseen > 0);
  jump?.setAttribute("aria-label", ctx.unseen > 0 ? `Scroll to latest message (${ctx.unseen} new)` : "Scroll to latest message");
}

function onRowsAdded(ctx, mutations) {
  let added = 0;
  for (const m of mutations)
    for (const node of m.addedNodes)
      if (node.nodeType === 1 && !node.matches(".noe-stream__activity, .noe-stream__empty")) added++;
  if (!added) return;
  ctx.pendingAdded += added;
  if (ctx.rowRaf) return;
  ctx.rowRaf = requestAnimationFrame(() => {
    ctx.rowRaf = 0;
    const count = ctx.pendingAdded;
    ctx.pendingAdded = 0;
    const stream = getPart(ctx, "stream");
    if (!stream || !count || nearBottom(stream)) return;
    ctx.unseen += count;
    paintNewCount(ctx);
  });
}

async function quoteSelection(ctx) {
  const text = selectionInside(ctx)?.toString() || ctx.selectionText;
  if (!text) return;
  const composer = composerField();
  hideSelbar(ctx);
  globalThis.getSelection?.()?.removeAllRanges();
  if (!composer) {
    const ok = await copyToClipboard(quoteMarkdown(text));
    announce(ctx, ok ? "Quote copied" : "Copy failed");
    return;
  }
  composer.value = quoteMarkdown(text, composer.value);
  composer.dispatchEvent(new Event("input", { bubbles: true }));
  composer.focus();
  composer.setSelectionRange?.(composer.value.length, composer.value.length);
  announce(ctx, "Quoted in composer");
}

// ---------------------------------------------------------------------------- read aloud

function messageText(article) {
  const clone = article.cloneNode(true);
  clone.querySelectorAll(".noe-bmsg__head, audio, pre, [aria-hidden='true']").forEach(n => n.remove());
  return spokenText(clone.textContent);
}

function setSpeaking(button, on) {
  if (!button) return;
  button.setAttribute("aria-pressed", on ? "true" : "false");
  button.setAttribute("aria-label", on ? "Stop reading aloud" : "Read message aloud");
}

function stopSpeaking(ctx) {
  const button = ctx.speaking;
  ctx.speaking = null;
  setSpeaking(button, false);
  if (ttsSupported()) speechSynthesis.cancel();
}

function toggleReadAloud(ctx, button) {
  if (!ttsSupported()) {
    announce(ctx, "Read aloud is not available in this browser");
    return;
  }
  if (ctx.speaking === button) {
    stopSpeaking(ctx);
    return;
  }
  stopSpeaking(ctx);
  const article = button.closest(".noe-bmsg");
  const text = article ? messageText(article) : "";
  if (!text) return;
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = document.documentElement.lang || "en";
  const done = () => {
    if (ctx.speaking === button) {
      ctx.speaking = null;
      setSpeaking(button, false);
    }
  };
  utterance.onend = done;
  utterance.onerror = done;
  ctx.speaking = button;
  setSpeaking(button, true);
  speechSynthesis.resume();
  speechSynthesis.speak(utterance);
}

// ---------------------------------------------------------------------------- wiring

function run(ctx, action, source) {
  switch (action) {
    case "find": return ctx.root.hasAttribute("data-find-open") && source?.closest?.(".noe-chat-tools") ? closeFind(ctx) : openFind(ctx);
    case "find-next": return stepFind(ctx, true);
    case "find-prev": return stepFind(ctx, false);
    case "find-close": return closeFind(ctx);
    case "turn-next": return jumpTurn(ctx, true);
    case "turn-prev": return jumpTurn(ctx, false);
    case "copy-selection": return copySelection(ctx);
    case "quote-selection": return quoteSelection(ctx);
    case "read-aloud": return toggleReadAloud(ctx, source);
    case "share-message": return shareMessage(ctx, source);
    case "suggest": return suggest(ctx, source);
    default: return undefined;
  }
}

/** Wires the .noe-chat root rendered by BotStream.razor. Idempotent. */
export function attach(root) {
  if (!root || roots.has(root)) return;
  const controller = new AbortController();
  const { signal } = controller;
  const ctx = {
    root, controller, mac: detectMac(), query: "", matches: [], active: -1,
    returnFocus: null, refreshTimer: 0, statusTimer: 0, selectionText: "", speaking: null,
    observer: null, observingFind: false, rowObserver: null, resize: null, unseen: 0,
    pendingAdded: 0, rowRaf: 0, scrollRaf: 0, parts: Object.create(null)
  };
  roots.set(root, ctx);

  root.toggleAttribute("data-tts", ttsSupported());
  root.toggleAttribute("data-find-highlights", highlightsSupported());

  root.addEventListener("click", event => {
    const button = event.target.closest?.("[data-chat-action]");
    if (!button || !root.contains(button) || button.disabled) return;
    event.preventDefault();
    button.closest(".noe-turn-actions:popover-open")?.hidePopover();
    run(ctx, button.getAttribute("data-chat-action"), button);
  }, { signal });

  // Keep the transcript selection alive while pressing a selection-bar button.
  getPart(ctx, "selbar")?.addEventListener("pointerdown", event => event.preventDefault(), { signal });

  const input = getPart(ctx, "input");
  const find = getPart(ctx, "find");
  input?.addEventListener("input", () => onFindInput(ctx), { signal });
  find?.addEventListener("keydown", event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && event.target === input) {
      event.preventDefault();
      stepFind(ctx, !event.shiftKey);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeFind(ctx);
    }
  }, { signal });

  document.addEventListener("keydown", event => {
    if (!root.isConnected || event.defaultPrevented) return;
    if (event.key === "Escape" && root.hasAttribute("data-selection")) {
      hideSelbar(ctx);
      return;
    }
    const action = keyAction(event, ctx.mac, root.hasAttribute("data-find-open"));
    if (!action || event.repeat && action === "find") return;
    event.preventDefault();
    run(ctx, action, null);
  }, { signal });

  let selTimer = 0;
  document.addEventListener("selectionchange", () => {
    clearTimeout(selTimer);
    selTimer = setTimeout(() => syncSelbar(ctx), 120);
  }, { signal });
  getPart(ctx, "stream")?.addEventListener("scroll", () => {
    if (ctx.scrollRaf) return;
    ctx.scrollRaf = requestAnimationFrame(() => {
      ctx.scrollRaf = 0;
      if (root.hasAttribute("data-selection")) syncSelbar(ctx);
      syncScrolledUp(ctx);
      const stream = getPart(ctx, "stream");
      if (ctx.unseen && stream && nearBottom(stream)) {
        ctx.unseen = 0;
        paintNewCount(ctx);
      }
    });
  }, { passive: true, signal });

  // Streaming tokens replace text nodes: observe only while Find is open.
  ctx.observer = new MutationObserver(() => {
    if (!root.hasAttribute("data-find-open") || !ctx.query) return;
    clearTimeout(ctx.refreshTimer);
    ctx.refreshTimer = setTimeout(() => refreshFind(ctx, true), REFRESH_MS);
  });
  const inner = getPart(ctx, "inner");
  if (root.hasAttribute("data-find-open")) startFindObserver(ctx);

  // Rows that arrive while the reader is scrolled up feed the Scroll-to-Latest count.
  ctx.rowObserver = new MutationObserver(mutations => onRowsAdded(ctx, mutations));
  if (inner) ctx.rowObserver.observe(inner, { childList: true });

  // The end also moves when the window, the composer or a reply changes size.
  ctx.resize = new ResizeObserver(() => syncScrolledUp(ctx));
  for (const el of [getPart(ctx, "stream"), inner]) if (el) ctx.resize.observe(el);

  if (location.hash) setTimeout(() => { if (roots.get(root) === ctx) revealHashTarget(ctx); }, 300);

  signal.addEventListener("abort", () => {
    clearTimeout(selTimer);
    if (ctx.rowRaf) cancelAnimationFrame(ctx.rowRaf);
    if (ctx.scrollRaf) cancelAnimationFrame(ctx.scrollRaf);
  });
}

export function detach(root) {
  const ctx = root && roots.get(root);
  if (!ctx) return;
  roots.delete(root);
  ctx.controller.abort();
  stopFindObserver(ctx);
  ctx.rowObserver?.disconnect();
  ctx.resize?.disconnect();
  clearTimeout(ctx.refreshTimer);
  clearTimeout(ctx.statusTimer);
  if (ctx.speaking) stopSpeaking(ctx);
  if (ctx.matches.length) clearPaint();
}

/**
 * Shares (or copies) the canonical link for a project view. ProjectViewMenu calls this from its Bb menu item,
 * one interop round trip after the click, while the click's user activation is still valid.
 * Returns the status line to announce ("" when the user cancels the share sheet).
 */
export async function shareLink(path) {
  const { shareProjectLink } = await import("./noe-share-link.js");
  return shareProjectLink(path, location.origin, navigator);
}
