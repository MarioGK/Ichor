import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const recorded = [];
const stored = new Map();
const window = new EventTarget();
window.isSecureContext = true;
window.Notification = globalThis.Notification = {
  permission: "granted",
  requestPermission: async () => "granted"
};
window.ServiceWorkerRegistration = globalThis.ServiceWorkerRegistration = class {
  active = true;
  async showNotification(title, options) {
    recorded.push({ title, ...options });
  }
};
const registration = new ServiceWorkerRegistration();
Object.defineProperty(globalThis, "navigator", {
  value: {
    serviceWorker: { getRegistration: async () => registration },
    setAppBadge: async count => recorded.push(count),
    clearAppBadge: async () => recorded.push(0),
    locks: { request: async (_, callback) => callback() }
  },
  configurable: true
});
globalThis.localStorage = {
  getItem: key => stored.get(key) ?? null,
  setItem: (key, value) => stored.set(key, value)
};
globalThis.window = window;
globalThis.document = { hidden: true };

const code = await readFile(new URL("../src/Noe.Web/wwwroot/js/inbox-notifications.js", import.meta.url));
const { syncInbox } = await import("data:text/javascript;base64," + code.toString("base64"));

await syncInbox("workspace/user", ["initial"]);
assert.deepEqual(recorded.splice(0), [0]);

stored.set("noe.inbox-notifications", "enabled");
await syncInbox("workspace/user", ["initial", "private-id"]);
assert.equal(recorded.shift(), 2);
assert.equal(recorded[0].data.url, "/#needs-you");
assert.doesNotMatch(JSON.stringify(recorded.splice(0)), /private-id/);

await syncInbox("workspace/user", ["private-id", "initial"]);
assert.deepEqual(recorded, []);

document.hidden = false;
await syncInbox("workspace/user", ["initial", "private-id", "foreground"]);
assert.deepEqual(recorded.splice(0), [3]);

document.hidden = true;
await syncInbox("other/user", ["existing"]);
assert.deepEqual(recorded.splice(0), [1]);
await syncInbox(null, []);
assert.deepEqual(recorded.splice(0), [0]);
