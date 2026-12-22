const preferenceKey = "noe.inbox-notifications";
const notificationTag = "noe-inbox";
const preferenceChange = "noe-inbox-notification-preference";
const initialized = new WeakSet();
let previousScope;
let seen = new Set();
let currentCount = 0;

function optedIn() {
  try {
    return localStorage.getItem(preferenceKey) === "enabled";
  } catch {
    return false;
  }
}

function updateBadge() {
  const count = optedIn() ? currentCount : 0;
  const result = count > 0 ? navigator.setAppBadge?.(count) : navigator.clearAppBadge?.();
  result?.catch(() => {});
}

function notificationSupported() {
  return window.isSecureContext && "Notification" in window &&
    "ServiceWorkerRegistration" in window && "showNotification" in ServiceWorkerRegistration.prototype;
}

function notificationRegistration() {
  return navigator.serviceWorker?.getRegistration("/");
}

export function bindPreferences(host, status) {
  const button = host?.querySelector("button");
  const label = button?.querySelector("[data-label]") ?? button;
  if (!button || initialized.has(button)) return;
  initialized.add(button);
  const sync = () => {
    const enabled = optedIn();
    const supported = notificationSupported();
    const blocked = supported && Notification.permission === "denied";
    button.disabled = !enabled && (!supported || blocked);
    label.textContent = enabled ? "Turn off alerts" : "Enable alerts";
    status.textContent = !supported ? "This browser does not support Noe alerts."
      : blocked ? "Notifications are blocked in your browser settings."
      : enabled && Notification.permission === "granted" ? "Alerts are on for this device."
      : "Alerts are off.";
  };

  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      if (optedIn()) {
        localStorage.removeItem(preferenceKey);
        const registration = await notificationRegistration();
        for (const alert of await registration?.getNotifications({ tag: notificationTag }) ?? [])
          alert.close();
      } else if (notificationSupported()) {
        // Call from the native click handler before Blazor or any awaited work.
        if (await Notification.requestPermission() === "granted")
          localStorage.setItem(preferenceKey, "enabled");
      }
      window.dispatchEvent(new Event(preferenceChange));
      sync();
    } catch {
      sync();
      status.textContent = "Could not save the alert setting on this device.";
    }
  });
  sync();
}

window.addEventListener(preferenceChange, updateBadge);
window.addEventListener("storage", event => {
  if (event.key === preferenceKey || event.key === null) updateBadge();
});

export async function syncInbox(scope, ids) {
  if (scope !== previousScope) {
    previousScope = scope;
    seen = new Set(ids);
    currentCount = ids.length;
    updateBadge();
    return;
  }

  const additions = ids.filter(id => !seen.has(id));
  for (const id of ids) seen.add(id);
  if (currentCount !== ids.length) {
    currentCount = ids.length;
    updateBadge();
  }
  if (!additions.length || !scope || !document.hidden || !optedIn() ||
      !notificationSupported() || Notification.permission !== "granted") return;

  // The browser lock serializes duplicate deliveries from other tabs when available.
  const announce = async () => {
    const registration = await notificationRegistration();
    if (!registration?.active || scope !== previousScope || !document.hidden || !optedIn()) return;
    const deliveredKey = "noe.inbox-alerts." + scope;
    const delivered = JSON.parse(localStorage.getItem(deliveredKey) ?? "[]");
    const fresh = additions.filter(id => !delivered.includes(id));
    if (!fresh.length) return;
    await registration.showNotification("Noe", {
      body: "A new request needs your attention.",
      tag: notificationTag,
      icon: "/icons/icon-192.png",
      data: { url: "/#needs-you" }
    });
    localStorage.setItem(deliveredKey, JSON.stringify([...delivered, ...fresh].slice(-128)));
  };
  try {
    if (navigator.locks) await navigator.locks.request(notificationTag, announce);
    else await announce();
  } catch {
    // Badge updates and Inbox navigation still work if notification delivery fails.
  }
}
