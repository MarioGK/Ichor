// noe.js: client entry point, loaded by NoeShell.razor after datastar-1.0.5.js (plan §18.4).
// No build step, no npm runtime dependencies: plain ES modules served by MapStaticAssets.

import "./noe-watchdog.js";
import "./noe-nav.js";
import "./noe-drafts.js";
import "./noe-kbd.js";
import { uuidv7 } from "./noe-uuid.js";
import { postCommand, connectionId } from "./noe-nav.js";

export { uuidv7 };

// --- Web Components: lazy-load each custom element only when its tag enters the DOM. -------------------------
const WC_LOADERS = {
  "noe-composer": () => import("./wc/noe-composer.js"),
  "noe-stream-scroll": () => import("./wc/noe-stream-scroll.js"),
  "noe-diff": () => import("./wc/noe-diff.js"),
  "noe-terminal": () => import("./wc/noe-terminal.js"),
};
const pendingWcTags = new Set(Object.keys(WC_LOADERS));
let pendingWcSelector = [...pendingWcTags].join(",");
let wcObserver = null;

function loadWcTag(tag) {
  if (!pendingWcTags.delete(tag)) return;
  pendingWcSelector = [...pendingWcTags].join(",");
  WC_LOADERS[tag]()
    .then(() => {
      if (pendingWcTags.size === 0 && wcObserver) {
        wcObserver.disconnect();
        wcObserver = null;
      }
    })
    .catch((err) => {
      pendingWcTags.add(tag);
      pendingWcSelector = [...pendingWcTags].join(",");
      console.warn(`noe: ${tag} unavailable`, err?.message ?? err);
    });
}

function scanForWebComponents(rootNode) {
  if (!rootNode || pendingWcTags.size === 0) return;
  if (rootNode.nodeType === 1 && pendingWcTags.has(rootNode.localName)) {
    loadWcTag(rootNode.localName);
    if (pendingWcTags.size === 0) return;
  }
  if (rootNode.childElementCount === 0) return;
  for (const el of rootNode.querySelectorAll(pendingWcSelector)) {
    loadWcTag(el.localName);
    if (pendingWcTags.size === 0) break;
  }
}

scanForWebComponents(document);
if (pendingWcTags.size > 0 && typeof MutationObserver !== "undefined" && document.documentElement) {
  wcObserver = new MutationObserver((mutations) => {
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (node.nodeType === 1) {
          scanForWebComponents(node);
          if (pendingWcTags.size === 0) return;
        }
      }
    }
  });
  wcObserver.observe(document.documentElement, { childList: true, subtree: true });
}

// --- Theme: `oled` (default) ↔ `light`, persisted in localStorage ----------------------------------------------

const THEME_KEY = "noe:theme";
const THEMES = ["oled", "light"];
const THEME_COLOR = { oled: "#000000", light: "#ffffff" };
const root = document.documentElement;

export function getTheme() {
  const t = root.getAttribute("data-theme");
  return THEMES.includes(t) ? t : "oled";
}

export function setTheme(theme) {
  if (!THEMES.includes(theme)) theme = "oled";
  root.setAttribute("data-theme", theme);
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", THEME_COLOR[theme]);
  try { localStorage.setItem(THEME_KEY, theme); } catch { /* storage disabled */ }
  window.dispatchEvent(new CustomEvent("noe-theme", { detail: theme }));
  return theme;
}

export function toggleTheme() {
  return setTheme(getTheme() === "oled" ? "light" : "oled");
}

try {
  const saved = localStorage.getItem(THEME_KEY);
  if (THEMES.includes(saved) && saved !== root.getAttribute("data-theme")) setTheme(saved);
} catch { /* storage disabled */ }

document.addEventListener("click", (e) => {
  const btn = e.target.closest?.("[data-noe-theme-toggle]");
  if (!btn) return;
  const explicit = btn.getAttribute("data-theme-value") || btn.getAttribute("data-theme-choice");
  if (THEMES.includes(explicit)) setTheme(explicit);
  else toggleTheme();
});

// --- Service worker & Web Push subscription (plan §18.9) ---------------------------------------------------

function isSecureOrLoopback() {
  const { protocol, hostname } = window.location;
  return (
    protocol === "https:" ||
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]"
  );
}

let swRegistrationPromise = null;

function ensureServiceWorkerRegistered() {
  if (!("serviceWorker" in navigator) || !isSecureOrLoopback()) {
    return Promise.resolve(null);
  }
  if (!swRegistrationPromise) {
    swRegistrationPromise = Promise.resolve()
      .then(() => navigator.serviceWorker.register("/sw.js"))
      .catch((err) => {
        console.warn("noe: service worker registration failed", err?.message ?? err);
        swRegistrationPromise = null;
        return null;
      });
  }
  return swRegistrationPromise;
}

function registerServiceWorker() {
  void ensureServiceWorkerRegistered();
}

function waitForServiceWorkerReady(timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("Service worker ready timed out"));
    }, timeoutMs);
    Promise.resolve(navigator.serviceWorker.ready).then(
      (reg) => {
        clearTimeout(timer);
        resolve(reg);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

if (document.readyState === "complete") registerServiceWorker();
else window.addEventListener("load", registerServiceWorker, { once: true });

function base64UrlToUint8Array(base64Url) {
  const padding = "=".repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = (base64Url + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function readCsrfHeaderValue() {
  const meta = document.querySelector('meta[name="noe-csrf"]')?.getAttribute("content");
  if (meta) return meta;
  const match = /(?:^|;\s*)noe_csrf=([^;]+)/.exec(document.cookie || "");
  if (match) return decodeURIComponent(match[1]);
  return "1";
}

let pushSubscribeInFlight = false;

async function subscribeToWebPush(button) {
  if (pushSubscribeInFlight) return;
  if (
    typeof Notification === "undefined" ||
    !("serviceWorker" in navigator) ||
    !("PushManager" in window) ||
    !isSecureOrLoopback()
  ) {
    return;
  }

  pushSubscribeInFlight = true;
  if (button) button.disabled = true;
  try {
    const permission = await Notification.requestPermission();
    if (permission !== "granted") return;

    const registration = await ensureServiceWorkerRegistered();
    if (!registration) return;

    const reg = await waitForServiceWorkerReady();
    const keyRes = await fetch("/api/push/vapid-public-key", { credentials: "same-origin" });
    if (!keyRes.ok) return;
    const keyBody = await keyRes.json();
    if (!keyBody?.publicKey) return;

    const applicationServerKey = base64UrlToUint8Array(keyBody.publicKey);
    const subscription = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey,
    });

    await fetch("/cmd/push/subscribe", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        "X-Noe-Csrf": readCsrfHeaderValue(),
      },
      body: JSON.stringify(subscription.toJSON()),
    });
  } catch (err) {
    console.warn("noe: push subscription failed", err?.message ?? err);
  } finally {
    pushSubscribeInFlight = false;
    if (button) button.disabled = false;
  }
}

document.addEventListener("click", (e) => {
  const btn = e.target.closest?.("[data-noe-push-subscribe]");
  if (btn) subscribeToWebPush(btn);
});

// --- Desktop-active heartbeat: POST /cmd/ui/heartbeat at most once per 60 s, only while visible --------------
// Feeds "desktop active within 3 min" push escalation (plan §18.9); activity resets the "idle" flag.

const HEARTBEAT_MS = 60_000;
let lastBeatSent = 0;
let lastActivity = Date.now();

function heartbeat() {
  if (document.visibilityState !== "visible") return;
  const now = Date.now();
  if (now - lastBeatSent < HEARTBEAT_MS) return;
  lastBeatSent = now;
  postCommand("/cmd/ui/heartbeat", {
    cid: connectionId(),
    focused: document.hasFocus(),
    idleMs: now - lastActivity,
  });
}

const onActivity = () => { lastActivity = Date.now(); heartbeat(); };
for (const type of ["pointerdown", "keydown", "wheel", "touchstart"]) {
  window.addEventListener(type, onActivity, { passive: true, capture: true });
}
window.addEventListener("focus", heartbeat);
document.addEventListener("visibilitychange", heartbeat);
setInterval(heartbeat, HEARTBEAT_MS);
heartbeat();

window.noe = Object.assign(window.noe || {}, { uuidv7, setTheme, getTheme, toggleTheme, postCommand });
