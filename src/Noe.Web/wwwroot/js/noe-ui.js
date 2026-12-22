import { initPreferences } from "./noe-preferences.js";
import "./noe-pwa.js";
import { initSashes } from "./noe-sash.js";
import { bindComposer, unbindComposer, clearDraft, saveComposerDrafts, openBotPicker, closeBotPicker } from "./noe-composer.js";
export { bindComposer, unbindComposer, clearDraft, openBotPicker, closeBotPicker };
// Noe Blazor UI helpers (ES module, Blazor interop only): Ctrl+K palette shortcut,
// sticky stream scroll, clipboard copy, mobile nav focus trap, composer Enter-to-send + draft persistence,
// Blazor reconnect modal wiring, auto-refresh on new server build, service worker registration and the
// voice bridge onto /js/noe-voice.js (1. Model Audio -> 2. Browser STT -> 3. HomeLab STT proxy).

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
  const mdRootSelector = ".noe-mdcode__text, [data-noe-markdown]";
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
  const pendingNodes = new Set();
  let decorateRaf = 0;
  function flushDecorate() {
    decorateRaf = 0;
    for (const node of pendingNodes) {
      if (node.isConnected) decorate(node);
    }
    pendingNodes.clear();
  }
  new MutationObserver(records => {
    for (const record of records) {
      const target = record.target;
      const inMarkdown = target.nodeType === Node.ELEMENT_NODE && Boolean(target.closest?.(mdRootSelector));
      for (const node of record.addedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        if (node.classList?.contains("noe-copy")) continue;
        // Fast skip for streaming token spans/breaks with no code descendants.
        if (inMarkdown) {
          const tag = node.tagName;
          if (tag !== "CODE" && tag !== "PRE" && node.childElementCount === 0) continue;
        } else if (node.childElementCount === 0 && !node.matches?.(mdRootSelector)) {
          continue;
        } else if (!node.matches?.(mdRootSelector) && !node.querySelector?.(mdRootSelector)) {
          continue;
        }
        pendingNodes.add(node);
      }
    }
    if (pendingNodes.size && !decorateRaf) decorateRaf = requestAnimationFrame(flushDecorate);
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
  const state = { pinned: true, raf: 0, top: 0, input: -1e9 };
  // Only a reader moving up lets go of the end. Scroll events also fire when rows arrive, a row is replaced by a
  // shorter one or the view gets smaller (the checklist or the worker strip appears); those must keep following.
  const onScroll = () => {
    if (isNearBottom(el)) state.pinned = true;
    else if (el.scrollTop < state.top && (!state.raf || performance.now() - state.input < 600)) state.pinned = false;
    state.top = el.scrollTop;
  };
  const input = new AbortController();
  for (const type of ["wheel", "touchmove", "pointerdown", "keydown"])
    el.addEventListener(type, () => { state.input = performance.now(); }, { passive: true, signal: input.signal });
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
  sticky.set(el, { observer, resize, onScroll, scrollToEnd, input, state });
  el.scrollTop = el.scrollHeight;
}

export function detachStickyScroll(el) {
  const entry = el && sticky.get(el);
  if (!entry) return;
  entry.observer.disconnect();
  entry.resize?.disconnect();
  el.removeEventListener("scroll", entry.onScroll);
  entry.input.abort();
  if (entry.state.raf) cancelAnimationFrame(entry.state.raf);
  sticky.delete(el);
}

/** Older rows are about to appear above: keep what the reader sees in place once they do. */
export function holdPosition(el) {
  const anchor = el?.querySelector(".noe-stream__inner")?.lastElementChild;
  if (!anchor) return;
  const height = el.scrollHeight;
  const top = anchor.getBoundingClientRect().top;
  const observer = new MutationObserver(() => {
    if (el.scrollHeight - height < 100) return;
    observer.disconnect();
    el.scrollTop += anchor.getBoundingClientRect().top - top;
  });
  observer.observe(el, { childList: true, subtree: true });
  setTimeout(() => observer.disconnect(), 10000);
}

export function scrollToBottom(el) {
  if (el) el.scrollTop = el.scrollHeight;
}

/** Your own message was sent: go to the end and follow the reply, even after reading further up. */
export function followLatest() {
  for (const el of document.querySelectorAll(".noe-stream")) {
    const entry = sticky.get(el);
    if (!entry) continue;
    entry.state.pinned = true;
    entry.scrollToEnd();
  }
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

// ---------------------------------------------------------------------------- chat & voice bridge

export function runChatAction(action) {
  if (["find", "turn-prev", "turn-next"].includes(action))
    document.querySelector(`.noe-botpage [data-chat-action="${action}"]`)?.click();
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

let voiceModule;

async function loadVoice() {
  if (voiceModule !== undefined) return voiceModule;
  try {
    voiceModule = await import("/js/noe-voice.js");
  } catch {
    voiceModule = null;
  }
  return voiceModule;
}

export async function voiceProbe() {
  const voice = await loadVoice();
  if (voice?.voiceProbe) return voice.voiceProbe();
  return {
    speechRecognition: typeof window.SpeechRecognition === "function" || typeof window.webkitSpeechRecognition === "function",
    mediaRecorder: typeof window.MediaRecorder === "function",
    secureContext: Boolean(window.isSecureContext),
  };
}

export async function voiceStart(dotnetRef, options) {
  const voice = await loadVoice();
  return voice?.voiceStart ? voice.voiceStart(dotnetRef, options) : false;
}

export async function voiceStop() {
  const voice = await loadVoice();
  return voice?.voiceStop ? voice.voiceStop() : null;
}

export async function voiceCancel(owner) {
  const voice = await loadVoice();
  if (voice?.voiceCancel) await voice.voiceCancel(owner);
}

// ---------------------------------------------------------------------------- reconnect modal

// Blazor retries itself (reconnect, then resume a paused circuit). These helpers keep the dialog out of the way for
// short blips, retry again when the network or the tab comes back after retries ran out, and reload when the server
// no longer knows the circuit (restart or eviction): drafts are kept in sessionStorage and the server restores the
// pane and transcript from durable UI state, so a reload is cheap.
const RECONNECT_DIALOG_GRACE_MS = 1_200;
const RECONNECT_MAX_RETRIES = 90;
const STARTUP_GRACE_MS = 8_000;

let reconnectState = "hide";
let reconnectShowTimer = 0;
let reconnectInFlight = null;
let reconnectPoll = 0;
const RECONNECT_POLL_MS = 5_000;

/**
 * Backoff for Blazor's reconnection loop. A deployment takes the server away for up to a minute, so a visible tab
 * tries about every 1.5s for that long, then every 5s; a hidden tab every 10s. Jitter spreads the tabs out.
 */
export function reconnectDelay(previousAttempts) {
  if (previousAttempts === 0) return 0;
  const steps = [0, 300, 700, 1_000];
  const base = previousAttempts < steps.length ? steps[previousAttempts] : previousAttempts < 60 ? 1_500 : 5_000;
  const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
  return Math.round((hidden ? 10_000 : base) * (0.75 + Math.random() / 2));
}

/** Reload once the server is ready. App.razor owns this, so every cause shares one reload. */
function autoReload(reason) {
  saveComposerDrafts();
  void window.noeRecovery?.reload(reason);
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
      autoReload(state);
      return;
    }
    if (state === "failed" || state === "paused") {
      startReconnectPoll();
      if (state === "paused" && document.visibilityState === "visible" && navigator.onLine !== false) void retryConnection("paused");
    }
    showReconnectDialog(modal);
  });
  modal.addEventListener("click", async (event) => {
    const action = event.target?.closest?.("[data-noe-reconnect]")?.getAttribute("data-noe-reconnect");
    // App.razor handles "reload", which must work without this module. Drafts are saved on pagehide.
    if (action === "retry" || action === "resume") await retryConnection(action);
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
  setTimeout(() => autoReload("update"), 600);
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

/** Blazor retries a lost connection but not the first one, which would leave a prerendered page that ignores clicks. */
function recoverFirstConnection(builder) {
  const build = builder.build.bind(builder);
  builder.build = () => {
    const connection = build();
    const start = connection.start.bind(connection);
    connection.start = async () => {
      try {
        await start();
      } catch (error) {
        if (document.body.dataset.noeInteractive !== "true") autoReload("startup");
        throw error;
      }
    };
    return connection;
  };
  return builder;
}

/** Some startup failures inside Blazor only surface as unhandled rejections. Act when the page is still not live after one. */
function watchStartup() {
  window.addEventListener("unhandledrejection", () => {
    setTimeout(() => {
      if (document.body.dataset.noeInteractive !== "true") autoReload("startup");
    }, STARTUP_GRACE_MS);
  }, { once: true });
}

async function startBlazor() {
  if (!window.Blazor?.start || !document.querySelector('script[src="_framework/blazor.web.js"][autostart="false"]')) return;
  try {
    await window.Blazor.start({
      circuit: {
        configureSignalR: builder => recoverFirstConnection(builder.withUrl("/_blazor", { headers: { "X-Noe-Csrf": "1" } })),
        reconnectionOptions: { maxRetries: RECONNECT_MAX_RETRIES, retryIntervalMilliseconds: reconnectDelay },
      },
    });
  } catch (error) {
    // Starting twice throws. An existing circuit needs no second, headerless negotiation.
    if (/already (?:been )?started/i.test(error?.message)) return;
    autoReload("startup");
    throw error;
  }
}

function boot() {
  mobileShell?.addEventListener("change", () => {
    if (!mobileShell.matches) document.querySelector('.noe-app[data-nav-open="true"] .noe-app__navclose')?.click();
    syncSidePane();
  });
  watchStartup();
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
