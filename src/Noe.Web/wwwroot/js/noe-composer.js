// Composer textarea binding, draft persistence, autosize, and model picker popover wiring.
// Leaf module shared by noe-ui.js and noe-voice.js to avoid circular imports.

const DRAFT_PREFIX = "noe-draft:";
const DRAFT_SAVE_DEBOUNCE_MS = 250;

export function openBotPicker(id) {
  document.getElementById(id)?.showPopover();
}

export function closeBotPicker(id) {
  const picker = document.getElementById(id);
  if (!picker?.matches(":popover-open")) return;
  picker.hidePopover();
  if (matchMedia("(pointer: fine)").matches)
    picker.closest("form")?.querySelector("textarea[data-composer-ready]")?.focus({ preventScroll: true });
}

function wireBotPicker(form, signal) {
  const menu = form?.querySelector(".noe-vcomposer__popover--model");
  const button = form?.querySelector(".noe-vcomposer__modelbtn");
  if (!menu || !button) return;
  let search;
  let provider = "all";
  let opener;
  const preferenceScope = menu.querySelector("[data-favorites-scope]")?.dataset.favoritesScope;
  const preferenceKey = preferenceScope ? "noe-model-favorites:" + preferenceScope : null;
  let favorites = new Set();
  try {
    if (preferenceKey) favorites = new Set(JSON.parse(localStorage.getItem(preferenceKey) ?? "[]"));
  } catch { /* Favorites remain available for this tab when storage is disabled. */ }
  const modelKey = row => JSON.stringify([row.dataset.provider, row.dataset.model]);
  function filter() {
    const query = (search?.value ?? "").trim().toLowerCase();
    const terms = query.split(/\s+/);
    const layout = menu.querySelector(".noe-model-layout");
    if (layout) layout.dataset.searching = String(Boolean(query));
    const rail = menu.querySelector(".noe-model-providers");
    if (rail) rail.hidden = Boolean(query);
    let count = 0;
    for (const filterButton of menu.querySelectorAll("[data-model-filter]"))
      filterButton.setAttribute("aria-pressed", String(provider === filterButton.dataset.modelFilter));
    for (const group of menu.querySelectorAll(".noe-model-group")) {
      let visible = false;
      for (const wrapper of group.querySelectorAll(".noe-model-row")) {
        const row = wrapper.querySelector(".noe-vcomposer__pickitem");
        const text = [row.textContent, group.getAttribute("aria-label"), row.dataset.model, row.dataset.provider].join(" ").toLowerCase();
        const favorite = favorites.has(modelKey(row));
        const star = wrapper.querySelector("[data-model-favorite]");
        star.setAttribute("aria-pressed", String(favorite));
        const symbol = favorite ? "★" : "☆";
        if (star.textContent !== symbol) star.textContent = symbol;
        const matchesGroup = Boolean(query) || provider === "all" || (provider === "favorites" && favorite)
          || provider === "provider:" + row.dataset.provider;
        wrapper.hidden = !matchesGroup || !terms.every(term => text.includes(term));
        if (!wrapper.hidden) {
          visible = true;
          count++;
        }
      }
      group.hidden = !visible;
    }
    const empty = menu.querySelector(".noe-vcomposer__modellist .noe-model-empty");
    if (empty) empty.hidden = count > 0;
  }
  function place() {
    const rect = button.getBoundingClientRect();
    // The soft keyboard can shrink the visual viewport without resizing the page.
    const view = window.visualViewport;
    const top = view?.offsetTop ?? 0;
    const bottom = top + (view?.height ?? innerHeight);
    const anchor = form.getBoundingClientRect().top;
    const edge = Math.min(bottom - 10, anchor - top < 340 ? bottom - 10 : anchor - 8);
    const width = menu.getBoundingClientRect().width || Math.min(innerWidth - 20, 360);
    menu.style.left = Math.max(10, Math.min(innerWidth - width - 10, rect.left)) + "px";
    menu.style.bottom = Math.max(0, innerHeight - edge) + "px";
    menu.style.maxHeight = Math.max(0, edge - top - 10) + "px";
  }
  // A Codex refresh can add rows while the picker is open.
  const watchModels = new MutationObserver(() => {
    if (!menu.matches(":popover-open")) return;
    search = menu.querySelector("input[type=search]");
    filter();
  });
  watchModels.observe(menu, { childList: true, subtree: true, characterData: true });
  signal.addEventListener("abort", () => watchModels.disconnect(), { once: true });

  menu.addEventListener("beforetoggle", event => {
    if (event.newState !== "open") return;
    opener = document.activeElement;
    search = menu.querySelector("input[type=search]");
    if (search) search.value = "";
    provider = menu.querySelector(".noe-vcomposer__pickitem[aria-pressed=true]")?.dataset.provider;
    provider = provider ? "provider:" + provider : menu.querySelector("[data-model-filter^='provider:']")?.dataset.modelFilter ?? "all";
    if (Array.from(menu.querySelectorAll("[data-model]:enabled")).some(row => favorites.has(modelKey(row))))
      provider = "favorites";
    menu.scrollTop = 0;
    const list = menu.querySelector(".noe-vcomposer__modellist");
    if (list) list.scrollTop = 0;
    filter();
    place();
  }, { signal });
  menu.addEventListener("toggle", () => {
    if (menu.matches(":popover-open") && matchMedia("(pointer: fine)").matches)
      search?.focus({ preventScroll: true });
  }, { signal });
  const reposition = () => { if (menu.matches(":popover-open")) place(); };
  window.addEventListener("resize", reposition, { signal });
  window.visualViewport?.addEventListener("resize", reposition, { signal });
  window.visualViewport?.addEventListener("scroll", reposition, { signal });
  menu.addEventListener("input", event => { if (event.target === search) filter(); }, { signal });
  menu.addEventListener("click", event => {
    const filterButton = event.target.closest("[data-model-filter]");
    if (filterButton) {
      provider = filterButton.dataset.modelFilter;
      menu.querySelector(".noe-vcomposer__modellist").scrollTop = 0;
      filter();
      return;
    }
    const star = event.target.closest("[data-model-favorite]");
    if (!star) return;
    const key = modelKey(star.parentElement.querySelector("[data-model]"));
    if (!favorites.delete(key)) favorites.add(key);
    try {
      if (preferenceKey) localStorage.setItem(preferenceKey, JSON.stringify([...favorites]));
    } catch { /* Keep the current selection usable with storage disabled. */ }
    filter();
    if (star.closest("[hidden]")) menu.querySelector('[data-model-filter="favorites"]')?.focus();
  }, { signal });
  menu.addEventListener("keydown", event => {
    if (event.isComposing) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Escape" && event.target === search && search.value) {
      event.preventDefault();
      search.value = "";
      filter();
      return;
    }
    if (event.key === "Escape") {
      // The keyboard shortcut can open the picker while focus is in the composer.
      event.preventDefault();
      menu.hidePopover();
      if (opener instanceof HTMLElement && !menu.contains(opener)) opener.focus({ preventScroll: true });
      else button.focus({ preventScroll: true });
      return;
    }
    const rail = menu.querySelector(".noe-model-providers:not([hidden])");
    if (rail && event.target === search && event.key === "ArrowLeft" && !search.value) {
      event.preventDefault();
      rail.querySelector('[aria-pressed="true"]')?.focus();
      return;
    }
    if (rail?.contains(event.target)) {
      const items = Array.from(rail.querySelectorAll("button:enabled, a[href]"));
      const current = items.indexOf(event.target);
      if (event.key === "ArrowRight") {
        event.preventDefault();
        search?.focus({ preventScroll: true });
      } else if (current >= 0 && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        items[(current + step + items.length) % items.length]?.focus();
      }
      return;
    }
    if (event.target.matches("button[data-effort]")) {
      const levels = [...menu.querySelectorAll("button[data-effort]:enabled")];
      const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
      if (step && levels.length) {
        event.preventDefault();
        const next = levels[(levels.indexOf(event.target) + step + levels.length) % levels.length];
        next.focus();
        next.click();
      }
      return;
    }
    if (event.target !== search && !event.target.matches("[data-model]")) return;
    const rows = [...menu.querySelectorAll(".noe-model-group:not([hidden]) .noe-model-row:not([hidden]) .noe-vcomposer__pickitem:enabled")];
    if (event.key === "Enter" && event.target === search) {
      event.preventDefault();
      rows[0]?.click();
    } else if (rows.length && ["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      const current = rows.indexOf(event.target);
      const next = event.key === "ArrowDown" ? current + 1 : current < 0 ? rows.length - 1 : current - 1;
      rows[(next + rows.length) % rows.length].focus();
    }
  }, { signal });
}

const composers = new WeakMap();

// The server-rendered box is replaced when the page becomes interactive. Remember what was typed into it until then.
let early = null;
function rememberEarly(area) {
  if (!composers.has(area)) early = { path: location.pathname, value: area.value, caret: area.selectionStart };
}
document.querySelectorAll("[data-noe-composer] textarea").forEach(area => {
  if (area.value !== area.defaultValue) rememberEarly(area);
});
document.addEventListener("input", event => {
  if (event.target.matches?.("[data-noe-composer] textarea")) rememberEarly(event.target);
}, true);

const editable = element => element?.matches("input, textarea, select, [contenteditable]") === true;

// Between the two boxes the page has focus. These keys are still the message, not page shortcuts.
document.addEventListener("keydown", event => {
  if (!early || early.path !== location.pathname || editable(event.target) || event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.key.length !== 1 && event.key !== "Backspace") return;
  event.preventDefault();
  event.stopImmediatePropagation();
  const typed = event.key.length === 1 ? event.key : "";
  const before = early.value.slice(0, typed ? early.caret : Math.max(0, early.caret - 1));
  early.value = before + typed + early.value.slice(early.caret);
  early.caret = before.length + typed.length;
}, true);

/** Puts the remembered text into the interactive box and reports it like any other edit. */
function replayEarly(area) {
  const typed = early;
  early = null;
  if (!typed || typed.path !== location.pathname) return false;
  area.value = typed.value;
  area.setSelectionRange(typed.caret, typed.caret);
  if (!editable(document.activeElement)) {
    area.focus({ preventScroll: true });
    // The router focuses the page heading once the page is ready. The writer keeps the box.
    document.addEventListener("focusin", event => {
      if (event.target.matches("h1")) area.focus({ preventScroll: true });
    }, { signal: AbortSignal.timeout(1500) });
  }
  // BbTextarea listens a little later than this; it then defines its own value property (text-input.js).
  const deadline = performance.now() + 3000;
  const report = () => {
    if (!area.isConnected) return;
    if (Object.hasOwn(area, "value") || performance.now() > deadline) area.dispatchEvent(new Event("input", { bubbles: true }));
    else requestAnimationFrame(report);
  };
  report();
  return true;
}

function draftKey(scope) {
  return DRAFT_PREFIX + (scope || location.pathname);
}

function autosize(area) {
  area.style.height = "auto";
  area.style.height = `${Math.min(area.scrollHeight, Math.round(window.innerHeight * 0.4))}px`;
}

function scheduleAutosize(area, entry) {
  if (entry.sizeRaf) return;
  entry.sizeRaf = requestAnimationFrame(() => {
    entry.sizeRaf = 0;
    autosize(area);
  });
}

function persistDraftNow(key, value) {
  try {
    if (value) sessionStorage.setItem(key, value);
    else sessionStorage.removeItem(key);
  } catch {
    // Ignore storage failures.
  }
}

/** Enter sends or steers, Ctrl/Cmd+Enter queues, and Shift+Enter inserts a newline. */
export function bindComposer(area, dotnetRef, scope) {
  if (!area || composers.has(area)) return null;
  const key = draftKey(scope);
  const controller = new AbortController();
  wireBotPicker(area.form, controller.signal);
  const entry = { key, onKey: null, onInput: null, controller, sizeRaf: 0, saveTimer: 0 };
  const onKey = (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.altKey) return;
    event.preventDefault();
    if (event.repeat || (!area.value.trim() && area.form?.dataset.hasAttachments !== "true")) return;
    clearTimeout(entry.saveTimer);
    entry.saveTimer = 0;
    persistDraftNow(key, area.value);
    dotnetRef?.invokeMethodAsync("SubmitFromKeyboard", area.value, event.ctrlKey || event.metaKey).catch(() => {});
  };
  const onInput = () => {
    // Reflect the local edit on this frame. The server handles the input and
    // submit events in order, rechecking sendability and the model at admission.
    const form = area.form;
    const send = form?.querySelector('button[data-action="send"]');
    if (send && form.dataset.canType === "true")
      send.disabled = !area.value.trim() && form.dataset.hasAttachments !== "true";
    scheduleAutosize(area, entry);
    clearTimeout(entry.saveTimer);
    entry.saveTimer = setTimeout(() => {
      entry.saveTimer = 0;
      persistDraftNow(key, area.value);
    }, DRAFT_SAVE_DEBOUNCE_MS);
  };
  entry.onKey = onKey;
  entry.onInput = onInput;
  area.addEventListener("keydown", onKey);
  area.addEventListener("input", onInput);
  composers.set(area, entry);
  area.dataset.composerReady = "true";
  if (replayEarly(area)) return null;
  let draft = null;
  try {
    draft = sessionStorage.getItem(key);
  } catch {
    draft = null;
  }
  scheduleAutosize(area, entry);
  return draft;
}

export function unbindComposer(area) {
  const entry = area && composers.get(area);
  if (!entry) return;
  if (entry.sizeRaf) cancelAnimationFrame(entry.sizeRaf);
  if (entry.saveTimer) {
    clearTimeout(entry.saveTimer);
    persistDraftNow(entry.key, area.value);
  }
  entry.controller.abort();
  area.removeEventListener("keydown", entry.onKey);
  area.removeEventListener("input", entry.onInput);
  delete area.dataset.composerReady;
  composers.delete(area);
}

export function clearDraft(scope, submitted) {
  const key = draftKey(scope);
  let matchedLive = false;
  let clearedEmpty = false;
  let hasNewerDraft = false;
  document.querySelectorAll("[data-noe-composer] textarea").forEach((area) => {
    const entry = composers.get(area);
    if (entry?.key !== key) return;
    if (submitted === undefined || area.value === submitted) {
      matchedLive = true;
      clearTimeout(entry.saveTimer);
      entry.saveTimer = 0;
      area.value = "";
      scheduleAutosize(area, entry);
    } else if (area.value) {
      hasNewerDraft = true;
    } else {
      clearedEmpty = true;
      clearTimeout(entry.saveTimer);
      entry.saveTimer = 0;
      scheduleAutosize(area, entry);
    }
  });
  if (hasNewerDraft) return;
  try {
    const saved = sessionStorage.getItem(key);
    if (submitted === undefined || matchedLive || clearedEmpty || saved === submitted) sessionStorage.removeItem(key);
  } catch {
    // Ignore storage failures.
  }
}

export function saveComposerDrafts() {
  document.querySelectorAll("[data-noe-composer] textarea").forEach((area) => {
    const entry = composers.get(area);
    if (!entry) return;
    if (entry.saveTimer) {
      clearTimeout(entry.saveTimer);
      entry.saveTimer = 0;
    }
    if (!area.value) return;
    persistDraftNow(entry.key, area.value);
  });
}
