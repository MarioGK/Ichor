// noe-watchdog.js: client watchdog for the multiplexed `/sse/app` Datastar stream (plan §18.5).
// Fixes Datastar #1073 (no reconnect after a clean server close) and #1203 (silent TCP death after mobile deep sleep).
//
// Contract with the shell (NoeShell.razor):
//   <div id="noe-sse" data-init="@get('/sse/app?cid=…')" data-on:noe-reconnect__window="@get('/sse/app?cid=…')"></div>
//   <span hidden data-effect="$_hb; window.noeBeat && window.noeBeat()"></span>
// The server pushes `datastar-patch-signals {"_hb": <ms>}` every 15 s.
//
// Datastar 1.0.5 facts (verified against wwwroot/js/datastar-1.0.5.js):
//   - `datastar-fetch` CustomEvents are dispatched on `document`, detail = { type, el, argsRaw };
//     type ∈ started | finished | error | retrying | retries-failed.
//   - `@get` closes the stream while the document is hidden and re-opens it on visible WITHOUT a new `started` event.
//   - A replacing `@get` from the same element aborts the previous one; the old request then emits `finished`
//     after the new one emitted `started`, so open streams are reference-counted below.

const HB_MS = 15_000;          // server heartbeat cadence
const STALE_MS = 35_000;       // > 2 missed heartbeats
const CHECK_MS = 5_000;        // watchdog tick
const PROBE_MS = HB_MS + 2_000; // grace window for a beat after resume
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
const SSE_ID = "noe-sse";

const root = document.documentElement;
let last = Date.now();
let attempt = 0;
let timer = 0;
let probe = 0;
let open = 0;          // in-flight `/sse/app` requests from #noe-sse (started − finished)
let state = "";

function setState(next) {
  if (state === next) return;
  state = next;
  root.setAttribute("data-connection-state", next);
  window.dispatchEvent(new CustomEvent("noe-connection", { detail: next }));
}

function backoffDelay() {
  const cap = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** attempt);
  return cap / 2 + Math.random() * (cap / 2); // "equal jitter": [cap/2, cap)
}

function fire(why) {
  timer = 0;
  if (!navigator.onLine) { setState("offline"); return; }
  attempt++;
  last = Date.now(); // give the new stream a full STALE window before the next tick declares it dead
  window.dispatchEvent(new CustomEvent("noe-reconnect", { detail: why }));
}

/** Schedules one reconnect; repeated calls while one is pending are coalesced. */
function reconnect(why, { now = false } = {}) {
  if (!navigator.onLine) { setState("offline"); return; }
  setState("reconnecting");
  if (timer) {
    if (!now) return;
    clearTimeout(timer);
  }
  timer = setTimeout(fire, now ? Math.random() * 250 : backoffDelay(), why);
}

function isStale() {
  return Date.now() - last > STALE_MS;
}

/** Called by the `_hb` data-effect on every heartbeat (and any other sign of life). */
export function beat() {
  last = Date.now();
  attempt = 0;
  if (timer) { clearTimeout(timer); timer = 0; }
  if (probe) { clearTimeout(probe); probe = 0; }
  setState(navigator.onLine ? "live" : "offline");
}

export function connectionState() {
  return state;
}

/** Forces an immediate reconnect (e.g. from a "Reconnect now" button). */
export function reconnectNow(why = "manual") {
  attempt = 0;
  reconnect(why, { now: true });
}

window.noeBeat = beat;
window.noeReconnect = reconnectNow;

if (!root.hasAttribute("data-connection-state")) setState(navigator.onLine ? "live" : "offline");
else state = root.getAttribute("data-connection-state");

document.addEventListener("datastar-fetch", (e) => {
  const el = e.detail?.el;
  if (!el || el.id !== SSE_ID) return; // ignore short-lived /frag/* and /cmd/* requests
  switch (e.detail.type) {
    case "started":
      open++;
      break;
    case "error":
    case "retrying":
    case "retries-failed":
      setState(navigator.onLine ? "reconnecting" : "offline");
      break;
    case "finished":
      open = Math.max(0, open - 1);
      // A clean server close (#1073) or exhausted retries leaves no open stream: reopen with backoff.
      // An aborted predecessor finishes while its replacement is open, so `open` stays > 0 and nothing happens.
      if (open === 0) reconnect("finished");
      break;
  }
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") {
    if (probe) { clearTimeout(probe); probe = 0; }
    return;
  }
  // Resume from (mobile) deep sleep (#1203): the socket may be dead without any error.
  if (isStale()) { reconnectNow("resume"); return; }
  const resumedAt = Date.now();
  if (probe) clearTimeout(probe);
  probe = setTimeout(() => {
    probe = 0;
    if (last < resumedAt && document.visibilityState === "visible") reconnectNow("resume-probe");
  }, PROBE_MS);
});

window.addEventListener("online", () => reconnectNow("online"));
window.addEventListener("offline", () => setState("offline"));

setInterval(() => {
  if (document.visibilityState !== "visible") return;
  if (!navigator.onLine) { setState("offline"); return; }
  if (isStale()) reconnect("stale");
}, CHECK_MS);
