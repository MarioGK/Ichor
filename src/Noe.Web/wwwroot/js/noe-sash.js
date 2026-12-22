// Draggable dividers. Any element with data-noe-sash="--css-variable" resizes the element that
// data-sash-target selects (closest ancestor or sibling) by setting that variable on the page; the CSS decides how to use it.
// data-sash-edge="right" means the target sits right of the divider. Arrow keys resize, double-click resets. Sizes are kept
// per browser. One set of listeners serves every divider, so Blazor can add and remove them freely.
const STORAGE_KEY = "noe-sashes";
const STEP = 24;

function stored() {
  try {
    const sizes = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
    return sizes && typeof sizes === "object" ? sizes : {};
  } catch {
    return {};
  }
}

function apply(name, size, save) {
  const root = document.documentElement;
  if (size === null) root.style.removeProperty(name);
  else root.style.setProperty(name, `${size}px`);
  if (!save) return;
  const sizes = stored();
  if (size === null) delete sizes[name];
  else sizes[name] = size;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(sizes));
  } catch {
    // Private mode: the size still holds until the page closes.
  }
}

function targetOf(sash) {
  const selector = sash.dataset.sashTarget;
  return sash.parentElement?.closest(selector) ?? sash.parentElement?.querySelector(selector);
}

export function clampSize(size, min, max) {
  return Math.round(Math.min(Number(max) || 2000, Math.max(Number(min) || 120, size)));
}

function resize(sash, size, save) {
  const next = clampSize(size, sash.dataset.sashMin, sash.dataset.sashMax);
  apply(sash.dataset.noeSash, next, save);
  sash.setAttribute("aria-valuenow", String(next));
}

export function initSashes() {
  if (typeof document === "undefined" || document.noeSashes) return;
  document.noeSashes = true;
  for (const [name, size] of Object.entries(stored())) {
    if (name.startsWith("--noe-") && Number.isFinite(size)) apply(name, size, false);
  }

  document.addEventListener("pointerdown", (event) => {
    const sash = event.button === 0 ? event.target?.closest?.("[data-noe-sash]") : null;
    const target = sash && targetOf(sash);
    if (!target) return;
    event.preventDefault();
    sash.focus({ preventScroll: true });
    const from = event.clientX;
    const width = target.getBoundingClientRect().width;
    const direction = sash.dataset.sashEdge === "right" ? -1 : 1;
    let size = width;
    let frame = 0;
    const move = (e) => {
      size = width + (e.clientX - from) * direction;
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        resize(sash, size, false);
      });
    };
    const end = () => {
      cancelAnimationFrame(frame);
      sash.removeEventListener("pointermove", move);
      delete document.documentElement.dataset.noeResizing;
      if (size !== width) resize(sash, size, true);
    };
    // Capture keeps the drag alive over the editor, which would otherwise swallow the moves.
    sash.setPointerCapture(event.pointerId);
    document.documentElement.dataset.noeResizing = "true";
    sash.addEventListener("pointermove", move);
    sash.addEventListener("lostpointercapture", end, { once: true });
  });

  document.addEventListener("dblclick", (event) => {
    const sash = event.target?.closest?.("[data-noe-sash]");
    if (sash) apply(sash.dataset.noeSash, null, true);
  });

  document.addEventListener("keydown", (event) => {
    const sash = event.target?.matches?.("[data-noe-sash]") ? event.target : null;
    const target = sash && targetOf(sash);
    if (!target || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
    event.preventDefault();
    const direction = (event.key === "ArrowRight" ? 1 : -1) * (sash.dataset.sashEdge === "right" ? -1 : 1);
    resize(sash, target.getBoundingClientRect().width + STEP * direction, true);
  });
}
