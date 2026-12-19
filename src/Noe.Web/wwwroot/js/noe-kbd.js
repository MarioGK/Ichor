// noe-kbd.js: global keyboard shortcuts (plan §20.7).
//   Cmd/Ctrl+K   command palette            (works everywhere, including text fields)
//   Escape       close top dialog / popover / drawer (works everywhere)
//   j / k        next / previous item in the active list ([data-kbd-list] > [data-kbd-item])
//   Alt+1..9     jump to the Nth project in the rail ([data-project-rail] a[href])
//   [            toggle sidebar   (html[data-sidebar="collapsed"], persisted)
//   ]            toggle side pane (#pane popover)
// Plain-key shortcuts are suppressed while focus is in INPUT / TEXTAREA / SELECT / [contenteditable],
// including inside Web Component shadow roots, and during IME composition.
// Each action also dispatches `noe-kbd` on window ({ detail: { action } }) so components can react or override.

import { closeHeaderMenu, setMobileNav } from "./noe-nav.js";

const SIDEBAR_KEY = "noe:sidebar";
const root = document.documentElement;

function deepActive() {
  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el;
}

function isTextField(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag !== "INPUT") return false;
  return !/^(button|checkbox|radio|range|color|file|image|reset|submit)$/i.test(el.type);
}

const visible = (el) => !!el && el.getClientRects().length > 0;

function emit(action, extra) {
  const ev = new CustomEvent("noe-kbd", { detail: { action, ...extra }, cancelable: true });
  return window.dispatchEvent(ev); // false when a listener called preventDefault (it handled the action)
}

// --- Command palette ------------------------------------------------------------------------------------------

export function openPalette() {
  if (!emit("palette")) return;
  const p = document.querySelector("#noe-palette, [data-noe-palette]");
  if (!p) return;
  if (p instanceof HTMLDialogElement) { if (!p.open) p.showModal(); }
  else if (p.hasAttribute("popover")) { if (!p.matches(":popover-open")) p.showPopover(); }
  else p.hidden = false;
  const input = p.querySelector("input, [contenteditable]");
  input?.focus();
  if (input && "select" in input) input.select();
}

// --- Escape: close the top-most overlay -----------------------------------------------------------------------

export function closeTopOverlay() {
  const dialogs = [...document.querySelectorAll("dialog[open]")];
  const dlg = dialogs[dialogs.length - 1];
  if (dlg) { dlg.close(); return true; }
  let popovers = [];
  try { popovers = [...document.querySelectorAll(":popover-open")]; } catch { /* no Popover API */ }
  const pop = popovers[popovers.length - 1];
  if (pop) { pop.hidePopover(); return true; }
  if (closeHeaderMenu()) return true;
  if (root.dataset.mobileNav === "open") {
    setMobileNav(false);
    return true;
  }
  const drawer = document.querySelector("[data-drawer][data-open]");
  if (drawer) { drawer.removeAttribute("data-open"); return true; }
  return false;
}

// --- j / k list navigation ------------------------------------------------------------------------------------

function activeList() {
  const scope = [...document.querySelectorAll("dialog[open]")].pop() || document;
  const lists = [...scope.querySelectorAll("[data-kbd-list]")].filter(visible);
  const focused = deepActive();
  return lists.find((l) => l.contains(focused)) || lists.find((l) => l.hasAttribute("data-kbd-primary")) || lists[0];
}

export function moveSelection(delta) {
  const list = activeList();
  if (!list) return;
  const items = [...list.querySelectorAll("[data-kbd-item]")].filter(visible);
  if (!items.length) return;
  const cur = items.findIndex((i) => i.hasAttribute("data-kbd-active") || i.contains(deepActive()));
  const next = items[cur < 0 ? (delta > 0 ? 0 : items.length - 1) : Math.max(0, Math.min(items.length - 1, cur + delta))];
  for (const i of items) if (i !== next) { i.removeAttribute("data-kbd-active"); i.removeAttribute("aria-selected"); }
  next.setAttribute("data-kbd-active", "");
  next.setAttribute("aria-selected", "true");
  if (!next.matches("a[href], button, [tabindex]")) next.setAttribute("tabindex", "-1");
  next.focus({ preventScroll: true });
  next.scrollIntoView({ block: "nearest" });
}

// --- Project rail / sidebar / pane ----------------------------------------------------------------------------

export function jumpToProject(n) {
  const links = [...document.querySelectorAll("[data-project-rail] a[href]")];
  links[n - 1]?.click();
}

export function toggleSidebar(force) {
  if (window.matchMedia("(max-width: 768px)").matches) {
    setMobileNav(force == null ? root.dataset.mobileNav !== "open" : !force);
    return;
  }
  const collapsed = force ?? root.getAttribute("data-sidebar") !== "collapsed";
  root.setAttribute("data-sidebar", collapsed ? "collapsed" : "expanded");
  try { localStorage.setItem(SIDEBAR_KEY, collapsed ? "collapsed" : "expanded"); } catch { /* ignore */ }
}

export function togglePane() {
  const pane = document.getElementById("pane");
  if (!pane) return;
  if (pane.hasAttribute("popover") && "togglePopover" in pane) pane.togglePopover();
  else pane.toggleAttribute("data-open");
}

try {
  const s = localStorage.getItem(SIDEBAR_KEY);
  if (s && !root.hasAttribute("data-sidebar")) root.setAttribute("data-sidebar", s);
} catch { /* ignore */ }

// --- Dispatcher -----------------------------------------------------------------------------------------------

document.addEventListener("keydown", (e) => {
  if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
  const mod = e.metaKey || e.ctrlKey;

  if (mod && !e.altKey && !e.shiftKey && (e.key === "k" || e.key === "K")) {
    e.preventDefault();
    openPalette();
    return;
  }
  if (e.key === "Escape" && !mod && !e.altKey) {
    if (emit("escape") && closeTopOverlay()) e.preventDefault();
    return;
  }
  if (isTextField(deepActive()) || isTextField(e.composedPath?.()[0])) return;

  if (e.altKey && !mod && /^Digit[1-9]$/.test(e.code)) {
    e.preventDefault();
    const n = Number(e.code.slice(5));
    if (emit("project", { n })) jumpToProject(n);
    return;
  }
  if (mod || e.altKey) return;

  switch (e.key) {
    case "j": e.preventDefault(); if (emit("next")) moveSelection(1); break;
    case "k": e.preventDefault(); if (emit("prev")) moveSelection(-1); break;
    case "[": if (e.repeat) return; e.preventDefault(); if (emit("sidebar")) toggleSidebar(); break;
    case "]": if (e.repeat) return; e.preventDefault(); if (emit("pane")) togglePane(); break;
  }
});

window.noeKbd = { openPalette, closeTopOverlay, moveSelection, jumpToProject, toggleSidebar, togglePane };
