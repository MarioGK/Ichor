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

import { closeHeaderMenu, closePane, setMobileNav } from "./noe-nav.js";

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

let pendingPaletteQuery = null;

export function openPalette() {
  if (!emit("palette")) return;
  pendingPaletteQuery = null;
  const p = document.querySelector("#noe-palette, [data-noe-palette]");
  if (!p) return;
  if (p instanceof HTMLDialogElement) { if (!p.open) p.showModal(); }
  else if (p.hasAttribute("popover")) { if (!p.matches(":popover-open")) p.showPopover(); }
  else p.hidden = false;
  const input = p.querySelector("input, [contenteditable]");
  input?.focus();
  if (input && "select" in input) input.select();
  if (input) selectPaletteItem(input);
}

function selectPaletteItem(input, delta) {
  const palette = input.closest("#noe-palette");
  if (!palette) return;
  const footer = palette.querySelector(".noe-palette__footer");
  const hint = "↑↓ navigate · Enter open · Esc close";
  if (footer && footer.textContent !== hint) footer.textContent = hint;

  const items = [...palette.querySelectorAll("[data-kbd-item]")];
  const results = items.filter(visible);
  const current = results.findIndex((item) => item.classList.contains("is-selected"));
  const index = delta == null || current < 0 ? 0 : Math.max(0, Math.min(results.length - 1, current + delta));
  const selected = results[index];
  for (const item of items) {
    item.classList.remove("is-active");
    item.classList.toggle("is-selected", item === selected);
    item.toggleAttribute("data-kbd-active", item === selected);
    item.setAttribute("aria-selected", String(item === selected));
  }
  if (selected) {
    input.setAttribute("aria-activedescendant", selected.id);
    selected.scrollIntoView({ block: "nearest" });
  } else input.removeAttribute("aria-activedescendant");
  return selected;
}

function openPaletteResult(input) {
  const query = input.value.trim().slice(0, 200);
  // Enter can beat the debounced search. Only activate a result rendered for this query.
  if (query !== input.defaultValue && input.hasAttribute("data-bind")) {
    pendingPaletteQuery = query;
    return;
  }
  pendingPaletteQuery = null;
  const item = selectPaletteItem(input, 0);
  if (!item) return;
  input.closest("dialog").close();
  item.click();
}

document.addEventListener("input", (event) => {
  if (event.target.id === "noe-palette-input") pendingPaletteQuery = null;
});

// Search replaces the result set and footer while focus stays in the search box.
document.addEventListener("datastar-fetch", ({ detail }) => {
  if (detail.type !== "datastar-patch-elements" || detail.argsRaw.selector !== "#noe-palette") return;
  queueMicrotask(() => {
    const input = document.querySelector("#noe-palette[open] #noe-palette-input");
    if (!input) return;
    selectPaletteItem(input);
    if (pendingPaletteQuery === input.defaultValue) openPaletteResult(input);
  });
});

// --- Escape: close the top-most overlay -----------------------------------------------------------------------

export function closeTopOverlay() {
  const dialogs = [...document.querySelectorAll("dialog[open]")];
  const dlg = dialogs[dialogs.length - 1];
  if (dlg) { dlg.close(); return true; }
  let popovers = [];
  try { popovers = [...document.querySelectorAll(":popover-open")]; } catch { /* no Popover API */ }
  const pop = popovers[popovers.length - 1];
  if (pop) {
    if (pop.id === "pane") closePane(pop);
    else pop.hidePopover();
    return true;
  }
  const pane = document.querySelector("#pane.is-open, #pane[data-open]");
  if (pane) { closePane(pane); return true; }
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
  if (pane.classList.contains("is-open") || (pane.hidePopover && pane.matches(":popover-open"))) closePane(pane);
  else if (pane.hasAttribute("popover") && pane.showPopover) pane.showPopover();
  else pane.classList.add("is-open");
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
  if (e.target.id === "noe-palette-input" && !mod && !e.altKey) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      selectPaletteItem(e.target, e.key === "ArrowDown" ? 1 : -1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      openPaletteResult(e.target);
    }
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
