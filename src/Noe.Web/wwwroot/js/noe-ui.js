import { initPreferences } from "./noe-preferences.js";
import "./noe-pwa.js";
import { initSashes } from "./noe-sash.js";
// Noe Blazor UI helpers (ES module, Blazor interop only): Ctrl+K palette shortcut,
// sticky stream scroll, clipboard copy, mobile nav focus trap, composer Enter-to-send + draft persistence,
// Blazor reconnect modal wiring, auto-refresh on new server build, service worker registration and the
// voice bridge onto /js/noe-voice.js (1. Model Audio -> 2. Browser STT -> 3. HomeLab STT proxy).

const DRAFT_PREFIX = "noe-draft:";
const VERSION_ENDPOINT = "/_noe/version";
const VERSION_POLL_MS = 60_000;
const STICKY_THRESHOLD_PX = 96;

let paletteRef = null;
let keyHandlerInstalled = false;
let copyHandlerInstalled = false;

// ---------------------------------------------------------------------------- shortcuts

function onGlobalKeyDown(event) {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
  const shortcuts = event.target?.closest?.("#noe-shortcuts-dialog");
  if (shortcuts) {
    // A search input consumes Escape to clear its value before a native dialog sees it.
    if (event.key === "Escape") {
      event.preventDefault();
      shortcuts.close();
    }
    return;
  }
  const key = event.key;
  if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.target?.matches?.(".noe-sidepane__tab") && ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
    event.preventDefault();
    const tabs = Array.from(event.target.closest('[role="tablist"]').querySelectorAll(".noe-sidepane__tab"));
    const step = event.key === "ArrowLeft" ? -1 : 1;
    const index = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
      : (tabs.indexOf(event.target) + step + tabs.length) % tabs.length;
    tabs[index].focus();
    tabs[index].click();
    return;
  }

  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && (key === "k" || key === "K") && paletteRef) {
    event.preventDefault();
    if (!event.repeat) paletteRef.invokeMethodAsync("OpenCommandPalette").catch(() => {});
    return;
  }
  if (key === "Escape" && !event.defaultPrevented && !event.isComposing) {
    if (document.querySelector("[popover]:popover-open")) return;
    // Dialogs, popovers and menus (BlazorBlueprint overlays, the command palette) close themselves on Escape;
    // closing the shell underneath as well would dismiss two layers at once.
    if (event.target?.closest?.('[role="dialog"], [role="alertdialog"], [role="menu"]')) return;
    if (trap?.container.isConnected && trap.container.matches(".noe-sidepane") && !document.querySelector('[aria-modal="true"]')) {
      trap.container.querySelector(".noe-sidepane__close")?.click();
      return;
    }
    paletteRef?.invokeMethodAsync("CloseOverlays").catch(() => {});
  }
}

/** Called by MainLayout after first render. */
export function init(dotnetRef) {
  initPreferences();
  initSashes();
  paletteRef = dotnetRef ?? null;
  document.body.removeAttribute("data-enhance-nav");
  if (!copyHandlerInstalled) {
    installCopyButtons();
    copyHandlerInstalled = true;
  }
  document.body.dataset.noeInteractive = "true";
  if (!keyHandlerInstalled) {
    document.addEventListener("keydown", onGlobalKeyDown);
    keyHandlerInstalled = true;
  }
}

// ---------------------------------------------------------------------------- clipboard

export async function copyText(text) {
  const value = String(text ?? "");
  try {
    if (navigator.clipboard?.writeText && window.isSecureContext) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // Fall back to a hidden textarea below.
  }
  const area = document.createElement("textarea");
  area.value = value;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  const previousFocus = document.activeElement;
  area.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  area.remove();
  previousFocus?.focus({ preventScroll: true });
  return ok;
}

const markdownCopyTargets = new WeakMap();
const copyFeedback = new WeakMap();

function installCopyButtons() {
  // MarkupString owns these Markdown interiors. Leave Blazor-managed figures
  // alone since they already render their own controls.
  const selector = ".noe-mdcode__text code, .noe-mdcode__text pre, [data-noe-markdown] code, [data-noe-markdown] pre";
  const decorated = new WeakSet();
  function decorate(root) {
    const snippets = [...root.querySelectorAll(selector)];
    if (root.matches?.(selector)) snippets.unshift(root);
    for (const snippet of snippets) {
      if (decorated.has(snippet) || (snippet.tagName === "CODE" && snippet.closest("pre"))) continue;
      decorated.add(snippet);
      const block = snippet.tagName === "PRE";
      const button = document.createElement("button");
      button.type = "button";
      button.className = "noe-btn noe-btn--ghost noe-btn--sm noe-blz-touch noe-copy " +
        (block ? "noe-copy--block" : "noe-copy--inline");
      button.dataset.noeCopy = "";
      button.setAttribute("aria-label", block ? "Copy code block" : "Copy inline code");
      button.title = button.getAttribute("aria-label");
      button.textContent = block ? "Copy" : "⧉";
      markdownCopyTargets.set(button, snippet.querySelector("code") ?? snippet);
      if (block) {
        // Inside the element, so replacing streamed Markdown removes the button with it.
        const code = snippet.querySelector("code");
        if (!code) {
          const wrapped = document.createElement("code");
          wrapped.append(...snippet.childNodes);
          snippet.append(wrapped);
          markdownCopyTargets.set(button, wrapped);
        }
        snippet.append(button);
      } else (snippet.closest("a") ?? snippet).after(button);
    }
  }
  decorate(document);
  new MutationObserver(records => {
    for (const { addedNodes } of records)
      for (const node of addedNodes)
        if (node.nodeType === Node.ELEMENT_NODE && !node.matches(".noe-copy")) decorate(node);
  }).observe(document.body, { childList: true, subtree: true });

  const status = document.createElement("div");
  status.className = "noe-sr-only";
  status.setAttribute("role", "status");
  document.body.append(status);
  document.addEventListener("click", async event => {
    const button = event.target.closest?.("button[data-noe-copy]");
    if (!button) return;
    const id = button.dataset.copyTarget;
    const target = markdownCopyTargets.get(button) ??
      (id ? document.getElementById(id) : button.previousElementSibling);
    if (!target || target.closest("[hidden], [aria-hidden=true], input[type=password]")) return;
    const value = typeof target.noeCopyValue === "function" ? await target.noeCopyValue()
      : target.hasAttribute("data-noe-git-patch") ? [...target.children].map(line => line.textContent).join("\n")
        : target.textContent;
    const copied = value != null && await copyText(value);
    const message = copied ? "Copied" : "Couldn’t copy";
    const label = button.getAttribute("aria-label") ?? "Copy";
    status.textContent = message;
    button.dataset.copyFeedback = message;
    button.title = message;
    clearTimeout(copyFeedback.get(button));
    copyFeedback.set(button, setTimeout(() => {
      delete button.dataset.copyFeedback;
      button.title = label;
    }, 1800));
  });
}

// ---------------------------------------------------------------------------- sticky scroll

const sticky = new WeakMap();

function isNearBottom(el) {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= STICKY_THRESHOLD_PX;
}

export function attachStickyScroll(el) {
  if (!el || sticky.has(el)) return;
  const state = { pinned: true, raf: 0 };
  const onScroll = () => {
    state.pinned = isNearBottom(el);
  };
  const scrollToEnd = () => {
    if (state.raf) return;
    state.raf = requestAnimationFrame(() => {
      state.raf = 0;
      if (state.pinned) el.scrollTop = el.scrollHeight;
    });
  };
  const observer = new MutationObserver(scrollToEnd);
  observer.observe(el, { childList: true, subtree: true, characterData: true });
  const resize = typeof ResizeObserver === "function" ? new ResizeObserver(scrollToEnd) : null;
  resize?.observe(el);
  el.addEventListener("scroll", onScroll, { passive: true });
  sticky.set(el, { observer, resize, onScroll, state });
  el.scrollTop = el.scrollHeight;
}

export function detachStickyScroll(el) {
  const entry = el && sticky.get(el);
  if (!entry) return;
  entry.observer.disconnect();
  entry.resize?.disconnect();
  el.removeEventListener("scroll", entry.onScroll);
  if (entry.state.raf) cancelAnimationFrame(entry.state.raf);
  sticky.delete(el);
}

export function scrollToBottom(el) {
  if (el) el.scrollTop = el.scrollHeight;
}

export function scrollToTop(el) {
  if (el) el.scrollTop = 0;
}

// ---------------------------------------------------------------------------- mobile drawer and project sheet

const mobileShell = globalThis.matchMedia?.("(max-width: 860px)");
let trap = null;
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

// The close control is owned by Blazor. All dismissal paths use the same state change.
function wireDrawer(container, signal) {
  const close = () => container.querySelector(".noe-app__navclose")?.click();
  let start;
  container.addEventListener("touchstart", (event) => {
    start = event.touches.length === 1 ? event.touches[0] : null;
  }, { passive: true, signal });
  container.addEventListener("touchend", (event) => {
    if (!start) return;
    const end = event.changedTouches[0];
    const left = start.clientX - end.clientX;
    const vertical = Math.abs(start.clientY - end.clientY);
    start = null;
    if (left >= 56 && left > vertical * 1.5) close();
  }, { passive: true, signal });
  container.addEventListener("click", (event) => {
    if (event.target.closest("a[href]")) close();
  }, { signal });
}

export function syncSidePane() {
  const pane = document.querySelector(".noe-botpage .noe-sidepane");
  const tab = pane?.querySelector('.noe-sidepane__tab[aria-selected="true"]');
  tab?.scrollIntoView({ block: "nearest", inline: "nearest" });
  if (!pane || !mobileShell?.matches) {
    if (trap?.container.matches(".noe-sidepane")) releaseFocus();
  } else if (trap?.container !== pane) {
    trapFocus(pane, tab);
  } else {
    const focused = document.activeElement;
    if (focused !== tab && pane.contains(focused) && focused.matches(".noe-sidepane__tab")) {
      tab?.focus({ preventScroll: true });
    }
  }
}

export function trapFocus(container, initialFocus) {
  releaseFocus();
  if (!container) return;
  const previous = document.activeElement;
  const controller = new AbortController();
  if (container.id === "noe-app-nav") wireDrawer(container, controller.signal);
  const onKey = (event) => {
    if (event.key !== "Tab") return;
    const items = Array.from(container.querySelectorAll(FOCUSABLE)).filter((n) => n.tabIndex >= 0 && n.offsetParent !== null);
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };
  container.addEventListener("keydown", onKey, { signal: controller.signal });
  trap = { container, controller, previous };
  const firstFocusable = initialFocus ?? container.querySelector('[role="tab"][aria-selected="true"]') ?? container.querySelector(FOCUSABLE);
  firstFocusable?.focus({ preventScroll: true });
}

export function releaseFocus(container) {
  if (!trap || (container && trap.container !== container)) return;
  trap.controller.abort();
  const previous = trap.previous;
  trap = null;
  if (previous && typeof previous.focus === "function" && document.contains(previous)) previous.focus({ preventScroll: true });
}

export function focusElement(el) {
  el?.focus?.({ preventScroll: false });
}

// ---------------------------------------------------------------------------- composer

// A model menu belongs to a single mounted composer. Opening it and filtering the
// current workspace list require no network round trip. Choices still go to Blazor.
export function runChatAction(action) {
  if (["find", "turn-prev", "turn-next"].includes(action))
    document.querySelector(`.noe-botpage [data-chat-action="${action}"]`)?.click();
}

export function openBotPicker(id) {
  document.getElementById(id)?.showPopover();
}

export function closeBotPicker(id) {
  const picker = document.getElementById(id);
  if (!picker?.matches(":popover-open")) return;
  picker.hidePopover();
  if (matchMedia("(pointer: fine)").matches)
    picker.closest("form")?.querySelector("textarea[data-composer-ready]")?.focus({ preventScroll: true });
}

function wireBotPicker(form, signal) {
  const menu = form?.querySelector(".noe-vcomposer__popover--model");
  const button = form?.querySelector(".noe-vcomposer__modelbtn");
  if (!menu || !button) return;
  let search;
  let provider = "all";
  let opener;
  const preferenceScope = menu.querySelector("[data-favorites-scope]")?.dataset.favoritesScope;
  const preferenceKey = preferenceScope ? "noe-model-favorites:" + preferenceScope : null;
  let favorites = new Set();
  try {
    if (preferenceKey) favorites = new Set(JSON.parse(localStorage.getItem(preferenceKey) ?? "[]"));
  } catch { /* Favorites remain available for this tab when storage is disabled. */ }
  const modelKey = row => JSON.stringify([row.dataset.provider, row.dataset.model]);
  function filter() {
    const query = (search?.value ?? "").trim().toLowerCase();
    const terms = query.split(/\s+/);
    const layout = menu.querySelector(".noe-model-layout");
    if (layout) layout.dataset.searching = String(Boolean(query));
    const rail = menu.querySelector(".noe-model-providers");
    if (rail) rail.hidden = Boolean(query);
    let count = 0;
    for (const filterButton of menu.querySelectorAll("[data-model-filter]"))
      filterButton.setAttribute("aria-pressed", String(provider === filterButton.dataset.modelFilter));
    for (const group of menu.querySelectorAll(".noe-model-group")) {
      let visible = false;
      for (const wrapper of group.querySelectorAll(".noe-model-row")) {
        const row = wrapper.querySelector(".noe-vcomposer__pickitem");
        const text = [row.textContent, group.getAttribute("aria-label"), row.dataset.model, row.dataset.provider].join(" ").toLowerCase();
        const favorite = favorites.has(modelKey(row));
        const star = wrapper.querySelector("[data-model-favorite]");
        star.setAttribute("aria-pressed", String(favorite));
        const symbol = favorite ? "★" : "☆";
        if (star.textContent !== symbol) star.textContent = symbol;
        const matchesGroup = Boolean(query) || provider === "all" || (provider === "favorites" && favorite)
          || provider === "provider:" + row.dataset.provider;
        wrapper.hidden = !matchesGroup || !terms.every(term => text.includes(term));
        if (!wrapper.hidden) {
          visible = true;
          count++;
        }
      }
      group.hidden = !visible;
    }
    const empty = menu.querySelector(".noe-vcomposer__modellist .noe-model-empty");
    if (empty) empty.hidden = count > 0;
  }
  function place() {
    const rect = button.getBoundingClientRect();
    // The soft keyboard can shrink the visual viewport without resizing the page.
    const view = window.visualViewport;
    const top = view?.offsetTop ?? 0;
    const bottom = top + (view?.height ?? innerHeight);
    const anchor = form.getBoundingClientRect().top;
    const edge = Math.min(bottom - 10, anchor - top < 340 ? bottom - 10 : anchor - 8);
    const width = menu.getBoundingClientRect().width || Math.min(innerWidth - 20, 360);
    menu.style.left = Math.max(10, Math.min(innerWidth - width - 10, rect.left)) + "px";
    menu.style.bottom = Math.max(0, innerHeight - edge) + "px";
    menu.style.maxHeight = Math.max(0, edge - top - 10) + "px";
  }
  // A Codex refresh can add rows while the picker is open.
  const watchModels = new MutationObserver(() => {
    if (!menu.matches(":popover-open")) return;
    search = menu.querySelector("input[type=search]");
    filter();
  });
  watchModels.observe(menu, { childList: true, subtree: true, characterData: true });
  signal.addEventListener("abort", () => watchModels.disconnect(), { once: true });

  menu.addEventListener("beforetoggle", event => {
    if (event.newState !== "open") return;
    opener = document.activeElement;
    search = menu.querySelector("input[type=search]");
    if (search) search.value = "";
    provider = menu.querySelector(".noe-vcomposer__pickitem[aria-pressed=true]")?.dataset.provider;
    provider = provider ? "provider:" + provider : menu.querySelector("[data-model-filter^='provider:']")?.dataset.modelFilter ?? "all";
    if (Array.from(menu.querySelectorAll("[data-model]:enabled")).some(row => favorites.has(modelKey(row))))
      provider = "favorites";
    menu.scrollTop = 0;
    const list = menu.querySelector(".noe-vcomposer__modellist");
    if (list) list.scrollTop = 0;
    filter();
    place();
  }, { signal });
  menu.addEventListener("toggle", () => {
    if (menu.matches(":popover-open") && matchMedia("(pointer: fine)").matches)
      search?.focus({ preventScroll: true });
  }, { signal });
  const reposition = () => { if (menu.matches(":popover-open")) place(); };
  window.addEventListener("resize", reposition, { signal });
  window.visualViewport?.addEventListener("resize", reposition, { signal });
  window.visualViewport?.addEventListener("scroll", reposition, { signal });
  menu.addEventListener("input", event => { if (event.target === search) filter(); }, { signal });
  menu.addEventListener("click", event => {
    const filterButton = event.target.closest("[data-model-filter]");
    if (filterButton) {
      provider = filterButton.dataset.modelFilter;
      menu.querySelector(".noe-vcomposer__modellist").scrollTop = 0;
      filter();
      return;
    }
    const star = event.target.closest("[data-model-favorite]");
    if (!star) return;
    const key = modelKey(star.parentElement.querySelector("[data-model]"));
    if (!favorites.delete(key)) favorites.add(key);
    try {
      if (preferenceKey) localStorage.setItem(preferenceKey, JSON.stringify([...favorites]));
    } catch { /* Keep the current selection usable with storage disabled. */ }
    filter();
    if (star.closest("[hidden]")) menu.querySelector('[data-model-filter="favorites"]')?.focus();
  }, { signal });
  menu.addEventListener("keydown", event => {
    if (event.isComposing) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Escape" && event.target === search && search.value) {
      event.preventDefault();
      search.value = "";
      filter();
      return;
    }
    if (event.key === "Escape") {
      // The keyboard shortcut can open the picker while focus is in the composer.
      event.preventDefault();
      menu.hidePopover();
      if (opener instanceof HTMLElement && !menu.contains(opener)) opener.focus({ preventScroll: true });
      else button.focus({ preventScroll: true });
      return;
    }
    const rail = menu.querySelector(".noe-model-providers:not([hidden])");
    if (rail && event.target === search && event.key === "ArrowLeft" && !search.value) {
      event.preventDefault();
      rail.querySelector('[aria-pressed="true"]')?.focus();
      return;
    }
    if (rail?.contains(event.target)) {
      const items = Array.from(rail.querySelectorAll("button:enabled, a[href]"));
      const current = items.indexOf(event.target);
      if (event.key === "ArrowRight") {
        event.preventDefault();
        search?.focus({ preventScroll: true });
      } else if (current >= 0 && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        items[(current + step + items.length) % items.length]?.focus();
      }
      return;
    }
    if (event.target.matches("button[data-effort]")) {
      const levels = [...menu.querySelectorAll("button[data-effort]:enabled")];
      const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
      if (step && levels.length) {
        event.preventDefault();
        const next = levels[(levels.indexOf(event.target) + step + levels.length) % levels.length];
        next.focus();
        next.click();
      }
      return;
    }
    if (event.target !== search && !event.target.matches("[data-model]")) return;
    const rows = [...menu.querySelectorAll(".noe-model-group:not([hidden]) .noe-model-row:not([hidden]) .noe-vcomposer__pickitem:enabled")];
    if (event.key === "Enter" && event.target === search) {
      event.preventDefault();
      rows[0]?.click();
    } else if (rows.length && ["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      const current = rows.indexOf(event.target);
      const next = event.key === "ArrowDown" ? current + 1 : current < 0 ? rows.length - 1 : current - 1;
      rows[(next + rows.length) % rows.length].focus();
    }
  }, { signal });
}

// Plain message boxes. Enter sends and Shift+Enter adds a line; with "ctrl" only Ctrl/Cmd+Enter sends. On touch
// keyboards Enter adds a line, because the send button is right there.
globalThis.document?.addEventListener("keydown", (event) => {
  const area = event.target;
  if (event.key !== "Enter" || event.shiftKey || event.altKey || event.isComposing || !area.matches?.("textarea[data-enter-submits]")) return;
  const chord = event.ctrlKey || event.metaKey;
  if (!chord && (area.dataset.enterSubmits === "ctrl" || matchMedia("(pointer: coarse)").matches)) return;
  event.preventDefault();
  if (!event.repeat && area.value.trim()) area.form?.requestSubmit();
});

const composers = new WeakMap();

function draftKey(scope) {
  return DRAFT_PREFIX + (scope || location.pathname);
}

function autosize(area) {
  area.style.height = "auto";
  area.style.height = `${Math.min(area.scrollHeight, Math.round(window.innerHeight * 0.4))}px`;
}

/** Enter sends or steers, Ctrl/Cmd+Enter queues, and Shift+Enter inserts a newline. */
export function bindComposer(area, dotnetRef, scope) {
  if (!area || composers.has(area)) return null;
  const key = draftKey(scope);
  const controller = new AbortController();
  wireBotPicker(area.form, controller.signal);
  const onKey = (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.altKey) return;
    event.preventDefault();
    if (event.repeat || (!area.value.trim() && area.form?.dataset.hasAttachments !== "true")) return;
    dotnetRef?.invokeMethodAsync("SubmitFromKeyboard", area.value, event.ctrlKey || event.metaKey).catch(() => {});
  };
  const onInput = () => {
    // Reflect the local edit on this frame. The server handles the input and
    // submit events in order, rechecking sendability and the model at admission.
    const form = area.form;
    const send = form?.querySelector('button[data-action="send"]');
    if (send && form.dataset.canType === "true")
      send.disabled = !area.value.trim() && form.dataset.hasAttachments !== "true";
    autosize(area);
    try {
      if (area.value) sessionStorage.setItem(key, area.value);
      else sessionStorage.removeItem(key);
    } catch {
      // Ignore storage failures.
    }
  };
  area.addEventListener("keydown", onKey);
  area.addEventListener("input", onInput);
  composers.set(area, { key, onKey, onInput, controller });
  area.dataset.composerReady = "true";
  let draft = null;
  try {
    draft = sessionStorage.getItem(key);
  } catch {
    draft = null;
  }
  requestAnimationFrame(() => autosize(area));
  return draft;
}

export function unbindComposer(area) {
  const entry = area && composers.get(area);
  if (!entry) return;
  entry.controller.abort();
  area.removeEventListener("keydown", entry.onKey);
  area.removeEventListener("input", entry.onInput);
  delete area.dataset.composerReady;
  composers.delete(area);
}

export function clearDraft(scope, submitted) {
  const key = draftKey(scope);
  try {
    const saved = sessionStorage.getItem(key);
    if (submitted === undefined || saved === submitted) sessionStorage.removeItem(key);
  } catch {
    // Ignore storage failures.
  }
  document.querySelectorAll("[data-noe-composer] textarea").forEach((area) => {
    if (composers.get(area)?.key !== key) return;
    if (submitted !== undefined && area.value === submitted) area.value = "";
    autosize(area);
  });
}

function saveComposerDrafts() {
  document.querySelectorAll("[data-noe-composer] textarea").forEach((area) => {
    const key = composers.get(area)?.key;
    if (!key || !area.value) return;
    try {
      sessionStorage.setItem(key, area.value);
    } catch {
      // Ignore storage failures.
    }
  });
}

// ---------------------------------------------------------------------------- voice bridge

let voiceModule;
let voiceSession = null;

async function loadVoice() {
  if (voiceModule !== undefined) return voiceModule;
  try {
    voiceModule = await import("/js/noe-voice.js");
  } catch {
    voiceModule = null;
  }
  return voiceModule;
}

function hasSpeechRecognition() {
  return typeof window.SpeechRecognition === "function" || typeof window.webkitSpeechRecognition === "function";
}

export async function voiceProbe() {
  const voice = await loadVoice();
  let caps = null;
  try {
    caps = voice?.getBrowserCapabilities ? await voice.getBrowserCapabilities() : null;
  } catch {
    caps = null;
  }
  return {
    speechRecognition: Boolean(caps?.speechRecognition ?? caps?.browserStt ?? hasSpeechRecognition()),
    mediaRecorder: Boolean(caps?.mediaRecorder ?? typeof window.MediaRecorder === "function"),
    secureContext: Boolean(window.isSecureContext),
  };
}

function formatElapsed(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  const s = String(total % 60).padStart(2, "0");
  return `${m}:${s}`;
}

function startIndicators(session, meter, timer) {
  const started = performance.now();
  const tick = () => {
    if (voiceSession !== session) return;
    if (timer) timer.textContent = formatElapsed(performance.now() - started);
    if (meter && session.analyser) {
      const data = new Uint8Array(session.analyser.fftSize);
      session.analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) {
        const v = (data[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / data.length);
      session.level = Math.max(rms, session.level * 0.85);
      const pct = Math.min(100, Math.round(session.level * 260));
      meter.style.setProperty("--noe-level", `${pct}%`);
      meter.setAttribute("aria-valuenow", String(pct));
    } else if (meter && typeof session.level === "number") {
      meter.style.setProperty("--noe-level", `${Math.min(100, Math.round(session.level * 100))}%`);
    }
    session.raf = requestAnimationFrame(tick);
  };
  session.raf = requestAnimationFrame(tick);
  session.started = started;
}

function stopIndicators(session) {
  if (session.raf) cancelAnimationFrame(session.raf);
  session.meter?.style.removeProperty("--noe-level");
  if (session.timer) session.timer.textContent = "";
}

async function postJson(url, body) {
  const response = await fetch(url, {
    method: "POST",
    body,
    credentials: "same-origin",
    headers: { "X-Noe-Csrf": "1" },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function normalizeResult(raw, tier, session) {
  if (!raw) return { kind: "none", tier, error: "No audio was captured." };
  if (raw.error) return { kind: "none", tier, error: String(raw.error) };
  const text = raw.text ?? raw.transcript ?? null;
  const snippet = raw.snippet ?? null;
  let playbackUrl = raw.playbackUrl ?? snippet?.playbackUrl ?? null;
  if (!playbackUrl && raw.blob instanceof Blob) playbackUrl = URL.createObjectURL(raw.blob);
  const kind = raw.kind ?? (tier === 1 && playbackUrl ? "audio" : text ? "text" : "none");
  return {
    kind,
    tier: Number(raw.tier ?? tier),
    text,
    playbackUrl,
    snippetId: raw.snippetId ?? snippet?.snippetId ?? null,
    mediaType: raw.mediaType ?? snippet?.mediaType ?? raw.blob?.type ?? null,
    sizeBytes: Number(raw.sizeBytes ?? snippet?.sizeBytes ?? raw.blob?.size ?? 0),
    durationSeconds: raw.durationSeconds ?? snippet?.durationSeconds ?? (session ? (performance.now() - session.started) / 1000 : null),
    error: null,
  };
}

async function startFallbackRecorder(session, options) {
  if (options.tier === 2 && hasSpeechRecognition()) {
    const Ctor = window.SpeechRecognition || window.webkitSpeechRecognition;
    const recognition = new Ctor();
    recognition.lang = navigator.language || "en-US";
    recognition.interimResults = false;
    recognition.continuous = true;
    session.transcript = "";
    recognition.onresult = (event) => {
      for (let i = event.resultIndex; i < event.results.length; i++) {
        if (event.results[i].isFinal) session.transcript += event.results[i][0].transcript + " ";
      }
      session.level = 0.6;
    };
    recognition.onerror = (event) => {
      session.error = event.error || "speech recognition failed";
    };
    session.recognition = recognition;
    recognition.start();
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  session.stream = stream;
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);
    session.audioContext = ctx;
    session.analyser = analyser;
  } catch {
    session.analyser = null;
  }
  if (options.tier !== 2 && typeof window.MediaRecorder === "function") {
    const recorder = new MediaRecorder(stream);
    session.chunks = [];
    recorder.ondataavailable = (event) => {
      if (event.data?.size) session.chunks.push(event.data);
    };
    session.recorder = recorder;
    recorder.start(250);
  }
}

async function stopFallbackRecorder(session, tier) {
  let blob = null;
  if (session.recorder && session.recorder.state !== "inactive") {
    await new Promise((resolve) => {
      session.recorder.addEventListener("stop", resolve, { once: true });
      session.recorder.stop();
    });
    blob = new Blob(session.chunks ?? [], { type: session.recorder.mimeType || "audio/webm" });
  }
  if (session.recognition) {
    await new Promise((resolve) => {
      session.recognition.addEventListener("end", resolve, { once: true });
      try {
        session.recognition.stop();
      } catch {
        resolve();
      }
      setTimeout(resolve, 1500);
    });
  }
  releaseMedia(session);
  if (session.error) return { error: session.error };
  if (tier === 2) return { kind: "text", text: (session.transcript ?? "").trim() };
  if (!blob || blob.size === 0) return { error: "No audio was captured." };
  if (session.maxBytes && blob.size > session.maxBytes) return { error: "Recording is too long; keep it shorter." };
  const form = new FormData();
  form.append("file", blob, `voice-${Date.now()}.webm`);
  if (session.threadId) form.append("threadId", session.threadId);
  if (tier === 1) {
    const snippet = await postJson("/api/voice/snippets", form);
    return { kind: "audio", snippet };
  }
  if (session.proxyAvailable === false) return { error: "proxy_unconfigured" };
  const result = await postJson("/api/voice/transcribe", form);
  return { kind: "text", text: result?.text ?? "" };
}

function releaseMedia(session) {
  session.stream?.getTracks().forEach((track) => track.stop());
  session.audioContext?.close().catch(() => {});
  session.stream = null;
  session.audioContext = null;
}

export async function voiceStart(dotnetRef, options) {
  if (voiceSession) await voiceCancel();
  const opts = options ?? {};
  const tier = Number(opts.tier ?? 0);
  if (tier < 1 || tier > 3) return false;
  const maxAudioBytes = opts.maxAudioBytes ?? opts.maxBytes;
  const session = { tier, dotnetRef, meter: opts.meter, timer: opts.timer, level: 0,
    maxBytes: maxAudioBytes, proxyAvailable: opts.proxyAvailable, threadId: opts.threadId, owner: opts.owner };
  voiceSession = session;
  try {
    const voice = await loadVoice();
    if (voiceSession !== session) return false;
    if (voice?.startRecording) {
      session.external = true;
      const started = await voice.startRecording({
        tier,
        threadId: opts.threadId,
        maxAudioBytes,
        proxyAvailable: opts.proxyAvailable,
        homeLabProxyConfigured: opts.proxyAvailable,
        onLevel: (rms) => {
          session.level = Number(rms) || 0;
        },
        onEnd: (raw) => {
          if (voiceSession !== session) return;
          stopIndicators(session);
          voiceSession = null;
          dotnetRef?.invokeMethodAsync("OnVoiceEnded", normalizeResult(raw, tier, session)).catch(() => {});
        },
      });
      if (!started) {
        if (voiceSession === session) voiceSession = null;
        return false;
      }
    } else {
      await startFallbackRecorder(session, { tier });
    }
    if (voiceSession !== session) { releaseMedia(session); return false; }
    startIndicators(session, session.meter, session.timer);
    return true;
  } catch {
    releaseMedia(session);
    if (voiceSession === session) voiceSession = null;
    return false;
  }
}

export async function voiceStop() {
  const session = voiceSession;
  if (!session) return null;
  voiceSession = null;
  stopIndicators(session);
  try {
    if (session.external) {
      const voice = await loadVoice();
      return normalizeResult(await voice.stopRecording(), session.tier, session);
    }
    return normalizeResult(await stopFallbackRecorder(session, session.tier), session.tier, session);
  } catch (error) {
    releaseMedia(session);
    return { kind: "none", tier: session.tier, error: String(error?.message ?? error ?? "Voice input failed") };
  }
}

export async function voiceCancel(owner) {
  const session = voiceSession;
  if (owner && session?.owner !== owner) return;
  voiceSession = null;
  if (!session) return;
  stopIndicators(session);
  try {
    if (session.external) {
      const voice = await loadVoice();
      await voice?.cancelRecording?.();
    } else {
      if (session.recorder && session.recorder.state !== "inactive") session.recorder.stop();
      session.recognition?.abort?.();
    }
  } catch {
    // Cancellation is best effort.
  }
  releaseMedia(session);
}

// ---------------------------------------------------------------------------- reconnect modal

// Blazor retries itself (reconnect, then resume a paused circuit). These helpers keep the dialog out of the way for
// short blips, retry again when the network or the tab comes back after retries ran out, and reload when the server
// no longer knows the circuit (restart or eviction): drafts are kept in sessionStorage and the server restores the
// pane and transcript from durable UI state, so a reload is cheap.
const RECONNECT_DIALOG_GRACE_MS = 1_200;
const RECONNECT_MAX_RETRIES = 45;
const AUTO_RELOAD_KEY = "noe-auto-reload-at";
const AUTO_RELOAD_MIN_INTERVAL_MS = 20_000;

let reconnectState = "hide";
let reconnectShowTimer = 0;
let reconnectInFlight = null;
let reconnectPoll = 0;
const RECONNECT_POLL_MS = 8_000;

/** Backoff for Blazor's reconnection loop: quick first attempts, then 2-10s; slower while the tab is hidden. */
export function reconnectDelay(previousAttempts) {
  const steps = [0, 300, 700, 1_000, 1_500, 2_000, 2_000, 3_000, 3_000, 5_000];
  const base = previousAttempts < steps.length ? steps[previousAttempts] : previousAttempts < 25 ? 5_000 : 10_000;
  const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
  return hidden ? Math.max(base, 5_000) * 2 : base;
}

/** Reload at most once per interval, so a broken server can't trap the tab in a reload loop. */
function autoReload(reason) {
  saveComposerDrafts();
  let last = 0;
  try {
    last = Number(sessionStorage.getItem(AUTO_RELOAD_KEY) ?? 0);
  } catch {
    last = 0;
  }
  if (Date.now() - last < AUTO_RELOAD_MIN_INTERVAL_MS) return false;
  try {
    sessionStorage.setItem(AUTO_RELOAD_KEY, String(Date.now()));
  } catch {
    // Without storage the interval guard is per page load only; still reload once.
  }
  document.dispatchEvent(new CustomEvent("noe:reload", { detail: { reason } }));
  location.reload();
  return true;
}

/** Reconnect, else resume the paused circuit, else reload. Concurrent callers share one attempt. */
export function retryConnection(reason = "manual") {
  if (reconnectInFlight) return reconnectInFlight;
  const blazor = window.Blazor;
  reconnectInFlight = (async () => {
    try {
      if (blazor?.reconnect && (await blazor.reconnect())) return true;
      if (blazor?.resumeCircuit && (await blazor.resumeCircuit())) return true;
      autoReload(reason);
      return false;
    } catch {
      // Server still unreachable: stay in the failed state and retry on the next online/visible signal.
      return false;
    } finally {
      reconnectInFlight = null;
    }
  })();
  return reconnectInFlight;
}

function onConnectivitySignal(reason) {
  if (reason === "online" || document.visibilityState === "visible") {
    if (["failed", "paused", "rejected", "resume-failed"].includes(reconnectState)) void retryConnection(reason);
  } else {
    saveComposerDrafts();
  }
}

/** After Blazor gave up (failed) or the server paused the circuit, keep trying slowly while the tab is visible. */
function startReconnectPoll() {
  if (reconnectPoll) return;
  reconnectPoll = setInterval(() => {
    if (document.visibilityState === "visible" && navigator.onLine !== false) void retryConnection("poll");
  }, RECONNECT_POLL_MS);
}

function stopReconnectPoll() {
  clearInterval(reconnectPoll);
  reconnectPoll = 0;
}

function showReconnectDialog(modal) {
  if (reconnectShowTimer || modal.open) return;
  reconnectShowTimer = setTimeout(() => {
    reconnectShowTimer = 0;
    if (reconnectState !== "hide" && reconnectState !== "resumed" && !modal.open && typeof modal.showModal === "function") {
      modal.showModal();
    }
  }, reconnectState === "show" || reconnectState === "retrying" ? RECONNECT_DIALOG_GRACE_MS : 0);
}

function hideReconnectDialog(modal) {
  clearTimeout(reconnectShowTimer);
  reconnectShowTimer = 0;
  if (modal.open) modal.close();
}

function wireReconnectModal() {
  const modal = document.getElementById("components-reconnect-modal");
  if (!modal || modal.dataset.noeWired) return;
  modal.dataset.noeWired = "true";
  modal.addEventListener("components-reconnect-state-changed", (event) => {
    const state = event.detail?.state ?? "hide";
    reconnectState = state;
    modal.dataset.state = state;
    document.documentElement.dataset.noeConnection = state === "hide" || state === "resumed" ? "online" : state;
    if (state === "hide" || state === "resumed") {
      stopReconnectPoll();
      hideReconnectDialog(modal);
      checkVersion("reconnect");
      return;
    }
    saveComposerDrafts();
    if (state === "rejected" || state === "resume-failed") {
      // The server no longer has this circuit (restart, eviction): a fresh one restores from durable UI state.
      if (autoReload(state)) return;
      startReconnectPoll();
    } else if (state === "failed" || state === "paused") {
      startReconnectPoll();
      if (state === "paused" && document.visibilityState === "visible" && navigator.onLine !== false) void retryConnection("paused");
    }
    showReconnectDialog(modal);
  });
  modal.addEventListener("click", async (event) => {
    const action = event.target?.closest?.("[data-noe-reconnect]")?.getAttribute("data-noe-reconnect");
    if (!action) return;
    if (action === "retry" || action === "resume") {
      await retryConnection(action);
      return;
    }
    saveComposerDrafts();
    location.reload();
  });
  modal.addEventListener("cancel", (event) => event.preventDefault());
  window.addEventListener("online", () => onConnectivitySignal("online"));
  document.addEventListener("visibilitychange", () => onConnectivitySignal("visibility"));
  window.addEventListener("pagehide", saveComposerDrafts);
}

// ---------------------------------------------------------------------------- auto-refresh on new build

let checking = false;
let reloading = false;

function pageVersion() {
  return document.querySelector('meta[name="noe-build-version"]')?.getAttribute("content") ?? "";
}

function showUpdateBanner() {
  const banner = document.getElementById("noe-update-banner");
  if (banner) banner.hidden = false;
}

function reloadForUpdate() {
  if (reloading) return;
  reloading = true;
  saveComposerDrafts();
  showUpdateBanner();
  setTimeout(() => location.reload(), 600);
}

export async function checkVersion(reason = "poll") {
  const current = pageVersion();
  if (!current || checking || reloading || !navigator.onLine) return false;
  checking = true;
  try {
    const response = await fetch(VERSION_ENDPOINT, { cache: "no-store", credentials: "same-origin", headers: { Accept: "application/json" } });
    if (!response.ok) return false;
    const data = await response.json();
    const version = data?.version ? String(data.version) : "";
    if (version && version !== current) {
      // Fail closed if session storage is unavailable. A stale shell must not reload forever.
      if (sessionStorage.getItem("noe-reloaded-version") === version ||
          sessionStorage.getItem("noe-reloaded-version:" + version)) return false;
      sessionStorage.setItem("noe-reloaded-version", version);
      sessionStorage.setItem("noe-reloaded-version:" + version, "1");
      document.dispatchEvent(new CustomEvent("noe:update", { detail: { from: current, to: version, reason } }));
      reloadForUpdate();
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    checking = false;
  }
}

function startVersionWatcher() {
  if (!pageVersion()) return;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") checkVersion("visible");
  });
  window.addEventListener("online", () => checkVersion("online"));
  setInterval(() => {
    if (document.visibilityState === "visible") checkVersion("poll");
  }, VERSION_POLL_MS);
}

// ---------------------------------------------------------------------------- PWA

function registerServiceWorker() {
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
  const hadController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    // Only reload when a new build takes over an already-controlled page (not on first install).
    if (hadController) checkVersion("controllerchange");
  });
  navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {});
}

// ---------------------------------------------------------------------------- boot

export async function switchWorkspace(workspaceId) {
  const response = await fetch("/auth/workspace", {
    method: "POST", credentials: "same-origin",
    headers: { "X-Noe-Csrf": "1", Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ workspaceId }),
  });
  // The auth endpoint may redirect to the home page after setting the HttpOnly workspace cookie.
  return response.ok && (!response.redirected || response.url === new URL("/", location.href).href);
}

/** Team switcher "Sign out": revokes the session (CSRF header), then loads the sign-in page. */
export async function signOut() {
  try {
    const response = await fetch("/auth/logout", { method: "POST", credentials: "same-origin", headers: { "X-Noe-Csrf": "1" } });
    if (!response.ok) return false;
    setTimeout(() => location.assign("/auth/login"), 0);
    return true;
  } catch {
    return false;
  }
}

async function startBlazor() {
  if (!window.Blazor?.start || !document.querySelector('script[src="_framework/blazor.web.js"][autostart="false"]')) return;
  try {
    await window.Blazor.start({
      circuit: {
        configureSignalR: builder => builder.withUrl("/_blazor", { headers: { "X-Noe-Csrf": "1" } }),
        reconnectionOptions: { maxRetries: RECONNECT_MAX_RETRIES, retryIntervalMilliseconds: reconnectDelay },
      },
    });
  } catch (error) {
    // Starting twice throws. An existing circuit needs no second, headerless negotiation.
    if (!/already (?:been )?started/i.test(error?.message)) throw error;
  }
}

function boot() {
  mobileShell?.addEventListener("change", () => {
    if (!mobileShell.matches) document.querySelector('.noe-app[data-nav-open="true"] .noe-app__navclose')?.click();
    syncSidePane();
  });
  void startBlazor();
  wireReconnectModal();
  startVersionWatcher();
  registerServiceWorker();
  if (!keyHandlerInstalled) {
    document.addEventListener("keydown", onGlobalKeyDown);
    keyHandlerInstalled = true;
  }
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot, { once: true });
  else boot();
}
