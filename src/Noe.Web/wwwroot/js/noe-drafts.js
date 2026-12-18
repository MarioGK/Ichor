// noe-drafts.js: localStorage composer drafts (replaces Datastar Pro `data-persist`; plan §18.6 H22).
// Key: `noe:draft:{workspace}:{threadId}` → JSON { text, mode, at, pending? }.
// - writes are debounced 200 ms per thread and flushed on pagehide / hidden;
// - a draft is capped at 64 KB of UTF-8 (truncated on a code-point boundary);
// - at most 50 drafts are kept, least-recently-updated pruned first;
// - typed secrets never go through this module.

const PREFIX = "noe:draft:";
const DEBOUNCE_MS = 200;
const MAX_BYTES = 64 * 1024;
const MAX_DRAFTS = 50;
export const DELIVERY_MODES = Object.freeze(["steer", "interrupt", "queue"]);

const store = (() => {
  try {
    const s = window.localStorage;
    const probe = "noe:probe";
    s.setItem(probe, "1");
    s.removeItem(probe);
    return s;
  } catch {
    return null; // storage disabled (private mode, policy): drafts become no-ops
  }
})();

const pending = new Map(); // key → { timer, value }
const enc = new TextEncoder();

function workspace() {
  const d = document.documentElement.dataset;
  return d.workspace || document.body?.dataset.workspace || "default";
}

const keyFor = (threadId) => `${PREFIX}${workspace()}:${threadId}`;

/** Truncates to at most MAX_BYTES of UTF-8 without splitting a code point. */
export function capText(text) {
  text = String(text ?? "");
  if (text.length * 3 <= MAX_BYTES || enc.encode(text).length <= MAX_BYTES) return text;
  let lo = 0, hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (enc.encode(text.slice(0, mid)).length <= MAX_BYTES) lo = mid; else hi = mid - 1;
  }
  const c = text.charCodeAt(lo - 1);
  if (c >= 0xd800 && c <= 0xdbff) lo--; // don't end on a lone high surrogate
  return text.slice(0, lo);
}

function readEntry(key) {
  if (!store) return null;
  try {
    const v = JSON.parse(store.getItem(key) || "null");
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

function allDraftKeys() {
  const keys = [];
  for (let i = 0; i < store.length; i++) {
    const k = store.key(i);
    if (k && k.startsWith(PREFIX)) keys.push(k);
  }
  return keys;
}

function prune(keep, max = MAX_DRAFTS) {
  const entries = allDraftKeys().map((k) => ({ k, at: readEntry(k)?.at || 0 }));
  if (entries.length <= max) return;
  entries.sort((a, b) => a.at - b.at);
  for (const { k } of entries.slice(0, entries.length - max)) if (k !== keep) store.removeItem(k);
}

function write(key, value) {
  if (!store) return;
  // An entry with nothing worth keeping (no text, no pending send, default mode) is removed.
  if (!value.text && !value.pending && (value.mode || "steer") === "steer") { store.removeItem(key); return; }
  const json = JSON.stringify(value);
  try {
    store.setItem(key, json);
  } catch {
    // Quota exceeded: drop the oldest half of the drafts and retry once.
    try { prune(key, Math.floor(MAX_DRAFTS / 2)); store.setItem(key, json); } catch { /* give up silently */ }
  }
  prune(key);
}

/** @returns {{text: string, mode: string, at: number, pending?: string} | null} */
export function loadDraft(threadId) {
  if (!threadId) return null;
  const key = keyFor(threadId);
  const p = pending.get(key);
  if (p) return p.value;
  const e = readEntry(key);
  if (!e) return null;
  return { text: String(e.text || ""), mode: DELIVERY_MODES.includes(e.mode) ? e.mode : "steer", at: e.at || 0, pending: e.pending };
}

/** Debounced save of `{ text?, mode? }`; fields not given keep their stored value. */
export function saveDraft(threadId, { text, mode } = {}) {
  if (!threadId || !store) return;
  const key = keyFor(threadId);
  const prev = pending.get(key)?.value || loadDraft(threadId) || { text: "", mode: "steer" };
  const value = {
    text: text === undefined ? prev.text : capText(text),
    mode: DELIVERY_MODES.includes(mode) ? mode : prev.mode || "steer",
    at: Date.now(),
  };
  if (prev.pending) value.pending = prev.pending;
  const p = pending.get(key);
  if (p) clearTimeout(p.timer);
  pending.set(key, { value, timer: setTimeout(() => { pending.delete(key); write(key, value); }, DEBOUNCE_MS) });
}

/** Persists the delivery mode (Steer / Interrupt / Queue) for a thread. */
export function saveDeliveryMode(threadId, mode) {
  saveDraft(threadId, { mode });
}

/** Records the clientCommandId of a sent draft: it is cleared when the server acknowledges that command. */
export function markDraftSent(threadId, clientCommandId) {
  if (!threadId || !store) return;
  flushDrafts();
  const key = keyFor(threadId);
  const e = loadDraft(threadId) || { text: "", mode: "steer" };
  write(key, { ...e, at: Date.now(), pending: clientCommandId });
}

/** Removes the stored draft (and any pending write) for a thread. Keeps the delivery mode preference. */
export function clearDraft(threadId) {
  if (!threadId || !store) return;
  const key = keyFor(threadId);
  const p = pending.get(key);
  if (p) { clearTimeout(p.timer); pending.delete(key); }
  write(key, { text: "", mode: readEntry(key)?.mode || "steer", at: Date.now() });
}

/** Writes every pending debounced draft immediately. */
export function flushDrafts() {
  for (const [key, p] of pending) {
    clearTimeout(p.timer);
    write(key, p.value);
  }
  pending.clear();
}

// Clear drafts whose send was acknowledged: the server (or a Web Component) dispatches
// `new CustomEvent('noe-ack', { detail: { clientCommandId } })` on window.
window.addEventListener("noe-ack", (e) => {
  const id = e.detail?.clientCommandId;
  if (!id || !store) return;
  flushDrafts();
  for (const k of allDraftKeys()) {
    const v = readEntry(k);
    if (v?.pending !== id) continue;
    write(k, { text: "", mode: v.mode || "steer", at: Date.now() });
  }
});

window.addEventListener("pagehide", flushDrafts);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushDrafts(); });

window.noeDrafts = { loadDraft, saveDraft, saveDeliveryMode, markDraftSent, clearDraft, flushDrafts };
