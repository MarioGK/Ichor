// noe-nav.js: fragment navigation (plan §18.4). Every fragment URL has a full-page twin, so links keep real hrefs.
//
// Two link styles are supported:
//   1. Datastar-driven: <a href="/p/x" data-on:click__prevent="@get('/frag/p/x')">. Datastar fetches and patches
//      #main; this module only pushes the URL (captured before Datastar's handler runs).
//   2. Plain: <a href="/p/x" data-nav [data-frag="/frag/p/x"]>. This module pushes the URL and dispatches
//      `noe-nav` on window; the shell's sink `data-on:noe-nav__window="@get(evt.detail.frag)"` fetches it.
// Back/forward (`popstate`) always goes through the `noe-nav` sink, or falls back to a full load when none exists.

import { uuidv7 } from "./noe-uuid.js";

const SINK_SELECTOR = "[data-on\\:noe-nav__window]";
const NAV_LINK_SELECTOR = "a[data-nav], a[data-on\\:click__prevent], a[data-on\\:click]";

if ("scrollRestoration" in history) history.scrollRestoration = "manual";

const mobile = window.matchMedia("(max-width: 768px)");
const menuSelector = ".noe-mobile-menu-btn[aria-expanded]";
const navSelector = "#project-rail, #workspace-navigation";

export function setMobileNav(open, restoreFocus = true) {
  const shell = document.querySelector(".noe-shell");
  if (!shell) return;
  const trigger = shell.querySelector(menuSelector);
  open = Boolean(open && mobile.matches && trigger);
  for (const el of [document.documentElement, shell]) {
    if (open) el.setAttribute("data-mobile-nav", "open");
    else el.removeAttribute("data-mobile-nav");
  }
  trigger?.setAttribute("aria-expanded", String(open));
  for (const el of shell.querySelectorAll(navSelector)) el.inert = mobile.matches && !open;
  const main = scroller();
  if (main) main.inert = open;
  if (open) shell.querySelector("[data-mobile-nav-close]")?.focus();
  else if (restoreFocus) trigger?.focus();
}

export function closeHeaderMenu(restoreFocus = true) {
  const menu = document.querySelector("details.noe-header-overflow[open]");
  if (!menu) return false;
  menu.open = false;
  if (restoreFocus) menu.querySelector("summary")?.focus();
  return true;
}

// A server-rendered pane may still have the fallback open marker after a native dismissal.
export function closePane(pane = document.getElementById("pane")) {
  if (!pane) return;
  pane.classList.remove("is-open");
  pane.removeAttribute("data-open");
  if (pane.hidePopover && pane.matches(":popover-open")) pane.hidePopover();
}

document.addEventListener("toggle", (event) => {
  if (event.target.id === "pane" && event.newState === "closed") closePane(event.target);
}, true);

document.addEventListener("click", (event) => {
  const target = event.target;
  if (target.closest('[data-noe-pane-close], [popovertarget="pane"][popovertargetaction="hide"]')) {
    closePane();
  }
  const open = document.documentElement.dataset.mobileNav === "open";
  if (target.closest(menuSelector)) {
    setMobileNav(!open);
  } else if (open && target.closest("[data-mobile-nav-close], [data-mobile-nav-backdrop]")) {
    setMobileNav(false);
  } else if (open && target.closest("[data-nav-scope] a, [data-nav-scope] [popovertarget]")) {
    setMobileNav(false, false);
  }
  if (!target.closest(".noe-header-overflow") || target.closest(".noe-header-overflow button")) {
    closeHeaderMenu(false);
  }
}, true);

mobile.addEventListener("change", () => {
  setMobileNav(false, false);
  closeHeaderMenu(false);
});

/** The tab's SSE connection id, from `#noe-sse[data-cid]` or the `cid=` query in its data-init URL. */
export function connectionId() {
  const sse = document.getElementById("noe-sse");
  if (!sse) return "";
  if (sse.dataset.cid) return sse.dataset.cid;
  const m = /[?&]cid=([^&'"\s)]+)/.exec(sse.getAttribute("data-init") || "");
  return m ? decodeURIComponent(m[1]) : "";
}

/** CSRF-safe command POST: same-origin, session cookie, `X-Noe-Csrf: 1`, UUIDv7 `clientCommandId`. Never throws. */
export async function postCommand(path, body = {}, { keepalive = false } = {}) {
  const clientCommandId = body.clientCommandId || uuidv7();
  try {
    const res = await fetch(path, {
      method: "POST",
      credentials: "same-origin",
      keepalive,
      headers: { "Content-Type": "application/json", "X-Noe-Csrf": "1" },
      body: JSON.stringify({ ...body, clientCommandId }),
    });
    return { ok: res.ok, status: res.status, clientCommandId };
  } catch {
    return { ok: false, status: 0, clientCommandId };
  }
}

const scroller = () => document.getElementById("main");

function saveScroll() {
  const main = scroller();
  const state = { ...(history.state || {}), noe: true, sx: scrollX, sy: scrollY, mt: main ? main.scrollTop : 0 };
  history.replaceState(state, "");
}

function waitForMainPatch(apply) {
  // Wait for the fragment patch to land in #main, then apply once (2 s cap).
  const main = scroller();
  if (!main) return requestAnimationFrame(apply);
  let done = false;
  const finish = () => { if (done) return; done = true; mo.disconnect(); clearTimeout(t); requestAnimationFrame(apply); };
  const mo = new MutationObserver(finish);
  mo.observe(main, { childList: true, subtree: true });
  const t = setTimeout(finish, 2_000);
}

function restoreScroll(state) {
  waitForMainPatch(() => {
    const main = scroller();
    if (main) main.scrollTop = state?.mt || 0;
    scrollTo(state?.sx || 0, state?.sy || 0);
  });
}

function decodeHashId(rawHash) {
  if (!rawHash) return "";
  const id = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash;
  if (!id) return "";
  try { return decodeURIComponent(id); } catch { return id; }
}

function scrollToTargetAfterPatch(targetId) {
  if (!targetId) return;
  waitForMainPatch(() => {
    const el = document.getElementById(targetId);
    if (el) el.scrollIntoView({ behavior: "auto" });
  });
}

/** Each sidebar group and the rail can have their own current link, including a thread's parent project. */
export function syncActiveNav(pathname = location.pathname) {
  const path = pathname.replace(/\/+$/, "") || "/";
  for (const link of document.querySelectorAll("[data-nav-scope] a[href]")) {
    // Bot rows link to the bot thread, but represent the project throughout its child routes.
    const href = link.classList.contains("noe-bot-row") ? link.pathname.split("/t/")[0] : link.pathname;
    const target = href.replace(/\/+$/, "") || "/";
    const active = !link.hash && link.origin === location.origin &&
      (target === path || (target !== "/" && path.startsWith(target + "/")));
    link.classList.toggle("is-active", active);
    if (active) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
}

window.navigation?.addEventListener("currententrychange", () => syncActiveNav());
document.addEventListener("datastar-fetch", ({ detail }) => {
  if (detail.type === "datastar-patch-elements" && (!detail.argsRaw.selector ||
      /#(?:main|project-rail|workspace-navigation)\b/.test(detail.argsRaw.selector))) {
    queueMicrotask(() => syncActiveNav());
  }
});

let lastFocus = "";
/** Tells the server which project/thread this tab is focused on so it can retarget the SSE topic set. */
export function reportFocus(path = location.pathname + location.search) {
  if (path === lastFocus) return;
  lastFocus = path;
  const [pathname] = path.split("?", 1);
  const m = /^\/p\/([^/]+)(?:\/t\/([^/]+))?/.exec(pathname);
  postCommand("/cmd/ui/focus", {
    cid: connectionId(),
    path,
    projectSlug: m ? decodeURIComponent(m[1]) : null,
    threadId: m && m[2] ? decodeURIComponent(m[2]) : null,
  });
}

const fragFor = (url, link) => {
  const raw = link?.dataset.frag || "/frag" + (url.pathname === "/" ? "/home" : url.pathname) + url.search;
  const hashIdx = raw.indexOf("#");
  return hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
};

/** Pushes a navigation entry (and optionally asks the sink to fetch its fragment). */
export function navigate(href, { link = null, fetchFragment = true } = {}) {
  const url = new URL(href, location.href);
  if (url.origin !== location.origin) { location.assign(url); return; }
  const frag = fragFor(url, link);
  const scrollTarget = link?.dataset.scrollTarget || decodeHashId(url.hash);
  if (url.href !== location.href) {
    saveScroll();
    history.pushState({ noe: true, frag, sx: 0, sy: 0, mt: 0 }, "", url);
  }
  if (fetchFragment) window.dispatchEvent(new CustomEvent("noe-nav", { detail: { url: url.href, frag } }));
  syncActiveNav(url.pathname);
  reportFocus(url.pathname + url.search);
  const main = scroller();
  if (main) main.scrollTop = 0;
  if (scrollTarget) scrollToTargetAfterPatch(scrollTarget);
}

document.addEventListener("click", (e) => {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = e.target.closest?.(NAV_LINK_SELECTOR);
  if (!a || !a.href || a.target === "_blank" || a.hasAttribute("download") || a.dataset.nav === "off") return;
  const datastarFetches = /@get\(/.test(a.getAttribute("data-on:click__prevent") || a.getAttribute("data-on:click") || "");
  if (!datastarFetches && !a.hasAttribute("data-nav")) return;
  e.preventDefault();
  navigate(a.href, { link: a, fetchFragment: !datastarFetches });
}, true); // capture: runs before Datastar's own click handler

window.addEventListener("popstate", (e) => {
  setMobileNav(false, false);
  closeHeaderMenu(false);
  if (!document.querySelector(SINK_SELECTOR)) { location.reload(); return; }
  const url = new URL(location.href);
  const frag = e.state?.frag || fragFor(url, null);
  window.dispatchEvent(new CustomEvent("noe-nav", { detail: { url: url.href, frag, pop: true } }));
  restoreScroll(e.state);
  syncActiveNav(url.pathname);
  reportFocus(url.pathname + url.search);
});

window.addEventListener("pagehide", saveScroll);

if (!history.state?.noe) history.replaceState({ ...(history.state || {}), noe: true, frag: fragFor(new URL(location.href), null) }, "");
setMobileNav(false, false);
syncActiveNav();
lastFocus = location.pathname + location.search; // the full-page render already set the server-side focus

window.noeNav = { navigate, syncActiveNav, reportFocus, postCommand, connectionId };
