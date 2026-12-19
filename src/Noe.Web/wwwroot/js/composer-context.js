// Composer context (ComposerContext.razor): keyboard for the @file / slash / stash menus and the per-project
// prompt stash in localStorage. The keydown listener runs in the capture phase on the composer form, so while a
// menu shows options, Enter / Tab / arrows / Escape reach the menu instead of the composer's Enter-to-send.

const STASH_PREFIX = "noe-prompt-stash:v1:";
const MAX_ENTRIES = 20;
const bindings = new WeakMap();

function openMenu(root) {
  return root.querySelector('[data-noe-ctx-menu="open"]');
}

function isComposerField(target, form) {
  return target instanceof HTMLElement && form.contains(target) && target.matches("textarea, [role='textbox']");
}

export function bind(root, dotnetRef) {
  const form = root?.closest("form");
  if (!form || bindings.has(root)) return false;

  const onKey = (event) => {
    if (event.isComposing || !isComposerField(event.target, form)) return;

    const mod = event.ctrlKey || event.metaKey;
    if (mod && !event.altKey && !event.shiftKey && (event.key === "s" || event.key === "S")) {
      event.preventDefault();
      event.stopPropagation();
      dotnetRef.invokeMethodAsync("OnStashShortcut").catch(() => {});
      return;
    }

    const menu = openMenu(root);
    if (!menu || mod || event.altKey) return;
    const hasOptions = !!menu.querySelector('[role="option"]');
    const key = event.key;
    const navigational =
      key === "Escape" ||
      (hasOptions && (key === "ArrowDown" || key === "ArrowUp" || key === "Tab" || (key === "Enter" && !event.shiftKey)));
    if (!navigational) return;
    // Tab only means "attach" in the file menu; elsewhere let focus move normally.
    if (key === "Tab" && (event.shiftKey || menu.dataset.kind !== "file")) return;

    event.preventDefault();
    event.stopPropagation();
    dotnetRef
      .invokeMethodAsync("OnMenuKey", key)
      .then(() => requestAnimationFrame(() => openMenu(root)?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" })))
      .catch(() => {});
  };

  form.addEventListener("keydown", onKey, true);
  bindings.set(root, { form, onKey });
  return true;
}

export function unbind(root) {
  const entry = root && bindings.get(root);
  if (!entry) return;
  entry.form.removeEventListener("keydown", entry.onKey, true);
  bindings.delete(root);
}

export function loadStash(scope) {
  try {
    const raw = localStorage.getItem(STASH_PREFIX + scope);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(0, MAX_ENTRIES) : [];
  } catch {
    return [];
  }
}

export function saveStash(scope, entries) {
  try {
    const key = STASH_PREFIX + scope;
    if (!entries || entries.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(entries.slice(0, MAX_ENTRIES)));
    return true;
  } catch {
    return false;
  }
}
