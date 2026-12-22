import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

function createEnvironment({ standalone = false, userAgent = "Mozilla/5.0 Chrome/136.0.0.0", platform = "Linux x86_64", maxTouchPoints = 0 } = {}) {
  const listeners = new Map();
  let isStandalone = standalone;
  const mediaListeners = new Set();

  const windowObj = {
    isSecureContext: true,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    dispatchEvent(event) {
      for (const fn of listeners.get(event.type) ?? []) fn(event);
      return true;
    },
    matchMedia(query) {
      return {
        get matches() {
          return isStandalone && query.includes("standalone");
        },
        addEventListener(_, fn) {
          mediaListeners.add(fn);
        },
      };
    },
  };

  const documentObj = {
    documentElement: { dataset: {} },
  };

  const navigatorObj = {
    userAgent,
    platform,
    maxTouchPoints,
    standalone: false,
  };

  return {
    windowObj,
    documentObj,
    navigatorObj,
    setStandalone(value) {
      isStandalone = value;
      for (const fn of mediaListeners) fn();
    },
  };
}

function makeButton() {
  const clickHandlers = [];
  return {
    textContent: "",
    disabled: false,
    hidden: false,
    addEventListener(type, fn) {
      if (type === "click") clickHandlers.push(fn);
    },
    async click() {
      for (const fn of clickHandlers) await fn();
    },
    querySelector: () => null,
  };
}

// Settings hands over the element around the button, as PwaInstallCard.razor does.
const cardWith = button => ({ querySelector: selector => selector === "button" ? button : null });

async function loadPwaModule(env) {
  globalThis.window = env.windowObj;
  globalThis.document = env.documentObj;
  Object.defineProperty(globalThis, "navigator", { value: env.navigatorObj, configurable: true });
  const code = await readFile(new URL("../src/Noe.Web/wwwroot/js/noe-pwa.js", import.meta.url));
  const tag = `?t=${Date.now()}-${Math.random()}`;
  return import(`data:text/javascript;base64,${code.toString("base64")}#${tag}`);
}

// 1. Desktop Chromium flow: beforeinstallprompt -> promptInstall -> accepted -> installed
{
  const env = createEnvironment();
  const pwa = await loadPwaModule(env);
  const cardBtn = makeButton();
  const status = { textContent: "" };
  const menuBtn = makeButton();

  pwa.bindInstallCard(cardWith(cardBtn), status);
  pwa.bindInstallMenuItem(menuBtn);

  assert.equal(cardBtn.disabled, true);
  assert.equal(menuBtn.hidden, true);
  assert.equal(env.documentObj.documentElement.dataset.pwaInstallable, "false");

  let prevented = false;
  let prompted = false;
  env.windowObj.dispatchEvent({
    type: "beforeinstallprompt",
    preventDefault() { prevented = true; },
    async prompt() { prompted = true; },
    userChoice: Promise.resolve({ outcome: "accepted" }),
  });

  assert.equal(prevented, true);
  assert.equal(cardBtn.disabled, false);
  assert.equal(cardBtn.textContent, "Install Noe");
  assert.equal(menuBtn.hidden, false);
  assert.equal(env.documentObj.documentElement.dataset.pwaInstallable, "true");

  await cardBtn.click();
  assert.equal(prompted, true);
  assert.equal(cardBtn.disabled, true);
  assert.equal(cardBtn.textContent, "Installed");
  assert.equal(menuBtn.hidden, true);
  assert.match(status.textContent, /installed/i);
  assert.equal(env.documentObj.documentElement.dataset.pwaInstalled, "true");
}

// 2. Dismissed prompt resets state cleanly without claiming installed
{
  const env = createEnvironment();
  const pwa = await loadPwaModule(env);
  const cardBtn = makeButton();
  const status = { textContent: "" };
  pwa.bindInstallCard(cardWith(cardBtn), status);

  env.windowObj.dispatchEvent({
    type: "beforeinstallprompt",
    preventDefault() {},
    async prompt() {},
    userChoice: Promise.resolve({ outcome: "dismissed" }),
  });

  await cardBtn.click();
  assert.equal(cardBtn.disabled, true);
  assert.match(status.textContent, /dismissed/i);
  assert.equal(pwa.getInstallState().installed, false);
}

// 3. iOS Safari shows Share -> Add to Home Screen guidance and hides prompt button
{
  const env = createEnvironment({
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    platform: "iPhone",
    maxTouchPoints: 5,
  });
  const pwa = await loadPwaModule(env);
  const cardBtn = makeButton();
  const status = { textContent: "" };
  pwa.bindInstallCard(cardWith(cardBtn), status);

  assert.equal(cardBtn.hidden, true);
  assert.match(status.textContent, /Add to Home Screen/i);
}

// 4. Standalone mode reports installed immediately
{
  const env = createEnvironment({ standalone: true });
  const pwa = await loadPwaModule(env);
  const state = pwa.getInstallState();
  assert.equal(state.installed, true);
  assert.equal(state.displayMode, "standalone");
}

// 5. Auth page script registers /sw.js with root scope even without password inputs (e.g. /auth/workspaces)
{
  const registrations = [];
  const authScript = await readFile(new URL("../src/Noe.Web/wwwroot/js/noe-auth.js", import.meta.url), "utf8");
  vm.runInNewContext(authScript, {
    window: { isSecureContext: true, addEventListener() {} },
    document: { querySelector: () => null, getElementById: () => null },
    navigator: {
      serviceWorker: {
        register: async (scriptUrl, options) => {
          registrations.push({ scriptUrl, scope: options?.scope });
          return {};
        },
      },
    },
  });
  assert.deepEqual(registrations, [{ scriptUrl: "/sw.js", scope: "/" }]);
}

console.log("PWA install state and auth SW registration checks passed");
