const INSTALL_EVENT = "noe-pwa-install-change";
const boundCards = new WeakSet();
const boundMenuItems = new WeakSet();

let deferredPrompt = null;
let installedByEvent = false;
let initialized = false;

function matchesDisplayMode(mode) {
  try {
    return typeof window !== "undefined" && typeof window.matchMedia === "function"
      && window.matchMedia(`(display-mode: ${mode})`).matches;
  } catch {
    return false;
  }
}

function currentDisplayMode() {
  if (matchesDisplayMode("window-controls-overlay")) return "window-controls-overlay";
  if (matchesDisplayMode("standalone")) return "standalone";
  if (typeof navigator !== "undefined" && navigator.standalone === true) return "standalone";
  return "browser";
}

function isStandalone() {
  return installedByEvent || currentDisplayMode() !== "browser";
}

function isIosSafari() {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  const isIos = /iPhone|iPad|iPod/i.test(ua)
    || (navigator.platform === "MacIntel" && (navigator.maxTouchPoints || 0) > 1);
  if (!isIos) return false;
  const isSafari = /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo/i.test(ua);
  return isSafari;
}

function syncDocumentAttributes() {
  if (typeof document === "undefined" || !document.documentElement) return;
  const root = document.documentElement;
  const installed = isStandalone();
  const canPrompt = Boolean(deferredPrompt) && !installed;
  root.dataset.pwaInstalled = installed ? "true" : "false";
  root.dataset.pwaInstallable = canPrompt ? "true" : "false";
}

function notify() {
  syncDocumentAttributes();
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new Event(INSTALL_EVENT));
  }
}

export function initPwaInstall() {
  if (initialized || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  initialized = true;

  window.addEventListener("beforeinstallprompt", event => {
    event.preventDefault();
    deferredPrompt = event;
    notify();
  });

  window.addEventListener("appinstalled", () => {
    deferredPrompt = null;
    installedByEvent = true;
    notify();
  });

  if (typeof window.matchMedia === "function") {
    for (const mode of ["standalone", "window-controls-overlay"]) {
      const mq = window.matchMedia(`(display-mode: ${mode})`);
      mq.addEventListener?.("change", notify);
    }
  }

  syncDocumentAttributes();
}

export function getInstallState() {
  initPwaInstall();
  const displayMode = currentDisplayMode();
  const installed = isStandalone();
  const canPrompt = Boolean(deferredPrompt) && !installed;
  return {
    installed,
    canPrompt,
    isIosSafari: isIosSafari(),
    displayMode,
  };
}

export async function promptInstall() {
  initPwaInstall();
  if (!deferredPrompt || isStandalone()) return "unavailable";

  const promptEvent = deferredPrompt;
  deferredPrompt = null;
  notify();

  try {
    await promptEvent.prompt();
    const choice = await promptEvent.userChoice;
    if (choice?.outcome === "accepted") {
      installedByEvent = true;
      notify();
      return "accepted";
    }
    return "dismissed";
  } catch {
    return "unavailable";
  }
}

export function bindInstallCard(host, status) {
  const button = host?.querySelector("button");
  const label = button?.querySelector("[data-label]") ?? button;
  initPwaInstall();
  if (!button || !status || boundCards.has(button)) return;
  boundCards.add(button);

  const sync = () => {
    const state = getInstallState();
    if (state.installed) {
      status.textContent = "Noe is installed on this device.";
      label.textContent = "Installed";
      button.disabled = true;
      button.hidden = false;
      return;
    }

    if (state.canPrompt) {
      status.textContent = "Ready to install on this device.";
      label.textContent = "Install Noe";
      button.disabled = false;
      button.hidden = false;
      return;
    }

    if (state.isIosSafari) {
      status.textContent = "In Safari, tap Share and choose Add to Home Screen to install Noe.";
      button.disabled = true;
      button.hidden = true;
      return;
    }

    status.textContent = "Use your browser’s install icon or app menu (Install app / Add to Dock) to install Noe.";
    label.textContent = "Install Noe";
    button.disabled = true;
    button.hidden = false;
  };

  button.addEventListener("click", async () => {
    button.disabled = true;
    const outcome = await promptInstall();
    sync();
    if (outcome === "dismissed") {
      status.textContent = "Install dismissed. You can install Noe anytime from your browser menu.";
    }
  });

  window.addEventListener?.(INSTALL_EVENT, sync);
  sync();
}

export function bindInstallMenuItem(button) {
  initPwaInstall();
  if (!button || boundMenuItems.has(button)) return;
  boundMenuItems.add(button);

  const sync = () => {
    const state = getInstallState();
    button.hidden = !(state.canPrompt && !state.installed);
    button.disabled = false;
  };

  button.addEventListener("click", async () => {
    button.disabled = true;
    await promptInstall();
    sync();
  });

  window.addEventListener?.(INSTALL_EVENT, sync);
  sync();
}

initPwaInstall();
