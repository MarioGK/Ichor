const DEFAULT_STICK_THRESHOLD = 80;
const DEFAULT_TOP_THRESHOLD = 120;
const HISTORY_COOLDOWN_MS = 800;
const TICK_DEBOUNCE_MS = 120;
const HUMAN_SELECTOR = [
  '[data-role="human"]',
  '[data-role="user"]',
  '[data-sender-role="human"]',
  '[data-message-role="user"]',
  '[data-human="true"]',
  ".noe-msg-human",
  ".noe-msg-user",
].join(",");

function prefersReducedMotion() {
  return (
    typeof globalThis.matchMedia === "function" &&
    globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function summarizeSnippet(el) {
  const explicit = el.getAttribute("data-tick-label") || el.getAttribute("data-label") || "";
  if (explicit) return explicit.slice(0, 80);
  const raw = (el.textContent || "").replace(/\s+/g, " ").trim();
  if (!raw) return "Message";
  return raw.length > 72 ? `${raw.slice(0, 72)}…` : raw;
}

const STYLES = `
:host {
  display: flex;
  flex-direction: column;
  position: relative;
  flex: 1 1 0;
  min-height: 0;
  overflow: hidden;
  box-sizing: border-box;
  font-family: var(--noe-font-sans, "Instrument Sans", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif);
}

*, *::before, *::after {
  box-sizing: border-box;
}

.scroller {
  flex: 1 1 0;
  min-height: 0;
  width: 100%;
  overflow-y: auto;
  overflow-x: hidden;
  overflow-anchor: auto;
  padding-left: 22px;
  scrollbar-gutter: stable;
}

@media (max-width: 640px) {
  .scroller {
    padding-left: 0;
    scrollbar-gutter: auto;
  }
  .ticks-rail {
    display: none;
  }
}

.scroller:focus-visible {
  outline: var(--noe-focus-width, 2px) solid var(--noe-action, #3d9cff);
  outline-offset: -2px;
}

::slotted(*) {
  overflow-anchor: auto;
}

.ticks-rail {
  position: absolute;
  left: 4px;
  top: 12px;
  bottom: 12px;
  width: 14px;
  z-index: 6;
  pointer-events: none;
}

.tick-btn {
  position: absolute;
  left: 0;
  transform: translateY(-50%);
  width: 10px;
  height: 4px;
  padding: 0;
  border: 0;
  border-radius: var(--noe-radius-pill, 999px);
  background: var(--noe-text-faint, #5c5c5c);
  opacity: 0.72;
  cursor: pointer;
  pointer-events: auto;
  transition: opacity var(--noe-dur-fast, 120ms) var(--noe-ease, ease),
              background var(--noe-dur-fast, 120ms) var(--noe-ease, ease);
}

.tick-btn::before {
  content: "";
  position: absolute;
  inset: -5px -4px;
}

.tick-btn:hover,
.tick-btn:focus-visible,
.tick-btn.is-active {
  opacity: 1;
  background: var(--noe-action, #3d9cff);
}

.tick-tooltip {
  position: absolute;
  left: 22px;
  z-index: 10;
  max-width: 240px;
  padding: 6px 9px;
  border-radius: var(--noe-radius-sm, 6px);
  background: var(--noe-surface-3, #161616);
  border: 1px solid var(--noe-border-strong, #2a2a2a);
  color: var(--noe-text, #ededed);
  font-size: var(--noe-text-xs, 0.75rem);
  line-height: 1.35;
  pointer-events: none;
  transform: translateY(-50%);
  white-space: normal;
  word-break: break-word;
}

.tick-tooltip[hidden] {
  display: none;
}

.tick-time {
  display: block;
  margin-top: 2px;
  font-size: 0.65rem;
  color: var(--noe-text-faint, #5c5c5c);
  font-family: var(--noe-font-mono, "JetBrains Mono", ui-monospace, "Cascadia Code", Menlo, Consolas, monospace);
  font-variant-ligatures: none;
}

.jump-latest {
  position: absolute;
  right: 12px;
  bottom: 12px;
  width: max-content;
  white-space: nowrap;
  z-index: 8;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 10px;
  border-radius: var(--noe-radius-pill, 999px);
  border: 1px solid var(--noe-border-strong, #2a2a2a);
  background: var(--noe-surface-3, #161616);
  color: var(--noe-text, #ededed);
  font: inherit;
  font-size: var(--noe-text-xs, 0.75rem);
  font-weight: 600;
  cursor: pointer;
  opacity: 0;
  transform: translateY(8px);
  pointer-events: none;
  transition: opacity var(--noe-dur-fast, 120ms) var(--noe-ease, ease),
              transform var(--noe-dur-fast, 120ms) var(--noe-ease, ease),
              border-color var(--noe-dur-fast, 120ms) var(--noe-ease, ease);
}

.jump-latest.is-visible {
  opacity: 1;
  transform: translateY(0);
  pointer-events: auto;
}

@media (max-width: 640px) {
  .scroller:has(+ .jump-latest.is-visible) {
    margin-bottom: 52px;
  }
}

.jump-latest:hover {
  border-color: var(--noe-action, #3d9cff);
}

.unread-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--noe-action, #3d9cff);
}

.unread-dot[hidden] {
  display: none;
}

.unread-count {
  color: var(--noe-action, #3d9cff);
  font-family: var(--noe-font-mono, "JetBrains Mono", ui-monospace, "Cascadia Code", Menlo, Consolas, monospace);
  font-variant-ligatures: none;
  font-size: 0.7rem;
}

.unread-count[hidden] {
  display: none;
}

@media (prefers-reduced-motion: reduce) {
  .tick-btn,
  .jump-latest {
    transition: none;
  }
}

:focus-visible {
  outline: var(--noe-focus-width, 2px) solid var(--noe-action, #3d9cff);
  outline-offset: 2px;
}
`;

let sharedStyleSheet;

function applyStyles(root) {
  if (sharedStyleSheet === undefined) {
    try {
      if (typeof CSSStyleSheet === "function" && typeof CSSStyleSheet.prototype.replaceSync === "function") {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(STYLES);
        sharedStyleSheet = sheet;
      } else {
        sharedStyleSheet = null;
      }
    } catch {
      sharedStyleSheet = null;
    }
  }
  if (sharedStyleSheet && "adoptedStyleSheets" in root) {
    try {
      root.adoptedStyleSheets = [sharedStyleSheet];
      return;
    } catch { /* fall back to inline <style> */ }
  }
  const style = document.createElement("style");
  style.textContent = STYLES;
  root.append(style);
}

export class NoeStreamScrollElement extends HTMLElement {
  static get observedAttributes() {
    return ["stick-threshold", "top-threshold", "thread-id", "label"];
  }

  constructor() {
    super();
    this._root = this.attachShadow({ mode: "open" });
    this._stickToBottom = true;
    this._unreadCount = 0;
    this._explicitTicks = null;
    this._tickEntries = [];
    this._heightMap = new WeakMap();
    this._observedElements = new WeakSet();
    this._mutationObserver = null;
    this._resizeObserver = null;
    this._syncRaf = 0;
    this._scrollRaf = 0;
    this._tickTimer = null;
    this._pendingPrependAnchor = null;
    this._wantAnchorOnScroll = false;
    this._pendingAddedNodes = new Set();
    this._pendingRemovedNodes = false;
    this._pendingAttrMutation = false;
    this._lastScrollHeight = 0;
    this._lastScrollTop = 0;
    this._lastHistoryEmit = 0;
    this._connected = false;
    this._activeTickIdx = -1;

    this._buildDom();
  }

  _buildDom() {
    applyStyles(this._root);

    const scroller = document.createElement("div");
    scroller.className = "scroller";
    scroller.setAttribute("part", "scroller");
    scroller.setAttribute("role", "region");
    scroller.setAttribute("aria-label", this.getAttribute("label") || "Conversation stream");
    scroller.tabIndex = 0;

    const slot = document.createElement("slot");
    scroller.append(slot);

    const rail = document.createElement("div");
    rail.className = "ticks-rail";
    rail.setAttribute("part", "ticks");
    rail.setAttribute("role", "navigation");
    rail.setAttribute("aria-label", "Human message jump ticks");

    const tooltip = document.createElement("div");
    tooltip.className = "tick-tooltip";
    tooltip.setAttribute("role", "tooltip");
    tooltip.hidden = true;
    const tooltipText = document.createElement("span");
    const tooltipTime = document.createElement("span");
    tooltipTime.className = "tick-time";
    tooltip.append(tooltipText, tooltipTime);

    const jumpBtn = document.createElement("button");
    jumpBtn.type = "button";
    jumpBtn.className = "jump-latest";
    jumpBtn.setAttribute("part", "jump-latest");
    jumpBtn.setAttribute("aria-label", "Jump to latest messages");

    const dot = document.createElement("span");
    dot.className = "unread-dot";
    dot.hidden = true;
    const label = document.createElement("span");
    label.textContent = "↓ Latest";
    const count = document.createElement("span");
    count.className = "unread-count";
    count.hidden = true;
    jumpBtn.append(dot, label, count);

    jumpBtn.addEventListener("click", () => {
      this.scrollToBottom(true);
    });

    scroller.addEventListener("scroll", () => this._scheduleScroll(), { passive: true });
    scroller.addEventListener(
      "wheel",
      (e) => {
        if (e.deltaY < 0) {
          this._wantAnchorOnScroll = true;
          this._scheduleScroll();
        }
      },
      { passive: true },
    );

    slot.addEventListener("slotchange", () => {
      this._observeSlottedSubtree();
      this._scheduleSync(false);
      this._scheduleTickRefresh();
    });

    this._root.append(rail, tooltip, scroller, jumpBtn);
    this._els = {
      scroller,
      slot,
      rail,
      tooltip,
      tooltipText,
      tooltipTime,
      jumpBtn,
      dot,
      count,
    };
  }

  get stickThreshold() {
    const n = Number.parseFloat(this.getAttribute("stick-threshold") || "");
    return Number.isFinite(n) && n >= 0 ? n : DEFAULT_STICK_THRESHOLD;
  }

  get topThreshold() {
    const n = Number.parseFloat(this.getAttribute("top-threshold") || "");
    return Number.isFinite(n) && n >= 0 ? n : DEFAULT_TOP_THRESHOLD;
  }

  get threadId() {
    return this.getAttribute("thread-id") || "";
  }

  get isStuckToBottom() {
    return this._stickToBottom;
  }

  get ticks() {
    return this._explicitTicks;
  }

  set ticks(list) {
    this.setTicks(list);
  }

  getMeasuredHeight(el) {
    return this._heightMap.get(el) ?? 0;
  }

  setTicks(list) {
    this._explicitTicks = Array.isArray(list) ? list : null;
    if (this._connected) {
      this._refreshTicks();
    }
  }

  connectedCallback() {
    this._connected = true;
    this._els.scroller.setAttribute("aria-label", this.getAttribute("label") || "Conversation stream");
    this._attachObservers();
    this._observeSlottedSubtree();
    this._lastScrollHeight = this._els.scroller.scrollHeight;
    if (this._stickToBottom) {
      this.scrollToBottom(false);
    }
    this._updateJumpButton();
    this._refreshTicks();
  }

  disconnectedCallback() {
    this._connected = false;
    if (this._mutationObserver) {
      this._mutationObserver.disconnect();
      this._mutationObserver = null;
    }
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }
    this._observedElements = new WeakSet();
    if (this._syncRaf) {
      cancelAnimationFrame(this._syncRaf);
      this._syncRaf = 0;
    }
    if (this._scrollRaf) {
      cancelAnimationFrame(this._scrollRaf);
      this._scrollRaf = 0;
    }
    if (this._tickTimer) {
      clearTimeout(this._tickTimer);
      this._tickTimer = null;
    }
    this._pendingAddedNodes.clear();
    this._pendingRemovedNodes = false;
    this._pendingAttrMutation = false;
    this._wantAnchorOnScroll = false;
  }

  attributeChangedCallback(name, oldValue, newValue) {
    if (oldValue === newValue) return;
    if (name === "label") {
      this._els.scroller.setAttribute("aria-label", newValue || "Conversation stream");
    } else if (name === "thread-id" && this._connected) {
      this._unreadCount = 0;
      this._stickToBottom = true;
      this._lastHistoryEmit = 0;
      this._pendingPrependAnchor = null;
      this._hideTooltip();
      this._updateJumpButton();
      this._scheduleSync(true);
      this._scheduleTickRefresh();
    } else if (name === "stick-threshold" && this._connected) {
      this._scheduleScroll();
    }
  }

  _distanceFromBottom() {
    const s = this._els.scroller;
    return Math.max(0, s.scrollHeight - s.scrollTop - s.clientHeight);
  }

  _attachObservers() {
    if (typeof MutationObserver !== "undefined" && !this._mutationObserver) {
      this._mutationObserver = new MutationObserver((mutations) => {
        for (const m of mutations) {
          if (m.type === "childList") {
            if (m.addedNodes.length > 0) {
              for (const node of m.addedNodes) {
                if (node.nodeType === 1) {
                  this._pendingAddedNodes.add(node);
                }
              }
            }
            if (m.removedNodes.length > 0) {
              this._pendingRemovedNodes = true;
            }
          } else if (m.type === "attributes") {
            this._pendingAttrMutation = true;
          }
        }
        this._scheduleSync(false);
      });

      this._mutationObserver.observe(this, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: [
          "data-role",
          "data-sender-role",
          "data-message-role",
          "data-human",
          "data-tick-label",
          "data-label",
          "data-timestamp",
        ],
      });
    }

    if (typeof ResizeObserver !== "undefined" && !this._resizeObserver) {
      this._resizeObserver = new ResizeObserver((entries) => {
        for (const entry of entries) {
          if (entry.target !== this._els.scroller) {
            this._heightMap.set(entry.target, entry.contentRect.height);
          }
        }
        this._scheduleSync(false);
        this._scheduleTickRefresh();
      });
      this._resizeObserver.observe(this._els.scroller);
    }
  }

  _flushPendingMutations() {
    let addedRows = 0;
    let tickRelevant = this._pendingRemovedNodes || this._pendingAttrMutation;
    this._pendingRemovedNodes = false;
    this._pendingAttrMutation = false;

    if (this._pendingAddedNodes.size > 0) {
      const nodes = this._pendingAddedNodes;
      this._pendingAddedNodes = new Set();
      for (const node of nodes) {
        if (!node.isConnected) continue;
        const parent = node.parentElement;
        if (parent === this || parent?.parentElement === this) {
          addedRows++;
          this._observeElement(node);
        }
        if (!tickRelevant) {
          if (
            node.matches?.(HUMAN_SELECTOR) ||
            (node.childElementCount > 0 && node.querySelector?.(HUMAN_SELECTOR))
          ) {
            tickRelevant = true;
          }
        }
      }
    }

    if (!this._stickToBottom && addedRows > 0) {
      this._unreadCount += addedRows;
    }
    if (tickRelevant) {
      this._scheduleTickRefresh();
    }
  }

  _observeElement(el) {
    if (!this._resizeObserver || !el || el.nodeType !== 1) return;
    if (this._observedElements.has(el)) return;
    this._observedElements.add(el);
    this._resizeObserver.observe(el);
  }

  _observeSlottedSubtree() {
    if (!this._resizeObserver) return;
    const assigned = this._els.slot.assignedElements({ flatten: true });
    for (const el of assigned) {
      this._observeElement(el);
      if (el.children) {
        for (const child of el.children) {
          this._observeElement(child);
        }
      }
    }
  }

  _captureAnchor(containerRect = null, scrollTop = null) {
    const s = this._els.scroller;
    const sRect = containerRect ?? s.getBoundingClientRect();
    const viewTop = scrollTop ?? s.scrollTop;
    const candidates = this._getMessageElements();
    for (const el of candidates) {
      const eRect = el.getBoundingClientRect();
      if (eRect.bottom >= sRect.top) {
        this._pendingPrependAnchor = { el, top: eRect.top - sRect.top + viewTop };
        return;
      }
    }
    this._pendingPrependAnchor = null;
  }

  _offsetTopInScroller(el, containerRect = null, scrollTop = null) {
    const s = this._els.scroller;
    const sRect = containerRect ?? s.getBoundingClientRect();
    const sTop = scrollTop ?? s.scrollTop;
    return el.getBoundingClientRect().top - sRect.top + sTop;
  }

  _scheduleSync(forceBottom) {
    if (forceBottom) this._stickToBottom = true;
    if (this._syncRaf) return;
    this._syncRaf = requestAnimationFrame(() => {
      this._syncRaf = 0;
      if (!this._connected) return;
      this._flushPendingMutations();

      const s = this._els.scroller;
      // Read phase: gather all layout metrics before mutating scrollTop or DOM state.
      const scrollHeight = s.scrollHeight;
      const clientHeight = s.clientHeight;
      const scrollTop = s.scrollTop;
      let nextScrollTop = scrollTop;
      let nextAnchorTop = null;

      if (this._stickToBottom) {
        nextScrollTop = scrollHeight;
      } else if (this._pendingPrependAnchor && this._pendingPrependAnchor.el.isConnected) {
        const sRect = s.getBoundingClientRect();
        const nextTop = this._offsetTopInScroller(this._pendingPrependAnchor.el, sRect, scrollTop);
        const delta = nextTop - this._pendingPrependAnchor.top;
        if (delta > 1) {
          nextScrollTop = scrollTop + delta;
        }
        nextAnchorTop = nextTop;
      }

      // Write phase: apply scroll and UI updates with no subsequent layout reads.
      if (this._stickToBottom) {
        if (nextScrollTop !== scrollTop) s.scrollTop = nextScrollTop;
        this._unreadCount = 0;
        this._pendingPrependAnchor = null;
      } else if (nextAnchorTop !== null) {
        if (nextScrollTop !== scrollTop) s.scrollTop = nextScrollTop;
        this._pendingPrependAnchor.top = nextAnchorTop;
      }

      const clampedTop = Math.min(nextScrollTop, Math.max(0, scrollHeight - clientHeight));
      this._lastScrollHeight = scrollHeight;
      this._lastScrollTop = clampedTop;
      this._updateJumpButton(scrollHeight, clientHeight);
      this._updateActiveTick(clampedTop, clientHeight, scrollHeight);
    });
  }

  _scheduleScroll() {
    if (this._scrollRaf) return;
    this._scrollRaf = requestAnimationFrame(() => {
      this._scrollRaf = 0;
      if (!this._connected) return;
      this._handleScroll();
    });
  }

  _handleScroll() {
    const s = this._els.scroller;
    // Read phase: batch all geometry reads before DOM writes or event dispatch.
    const scrollHeight = s.scrollHeight;
    const clientHeight = s.clientHeight;
    const scrollTop = s.scrollTop;
    const dist = Math.max(0, scrollHeight - scrollTop - clientHeight);
    const stickThreshold = this.stickThreshold;
    const prevStick = this._stickToBottom;
    const nextStick = dist <= stickThreshold;
    const scrolledUp = scrollTop < this._lastScrollTop;
    const wantAnchor = this._wantAnchorOnScroll;
    this._wantAnchorOnScroll = false;

    if (!nextStick && (scrolledUp || (wantAnchor && dist > stickThreshold * 0.25))) {
      const sRect = s.getBoundingClientRect();
      this._captureAnchor(sRect, scrollTop);
    }

    let historyDetail = null;
    if (
      scrollTop <= this.topThreshold &&
      scrolledUp &&
      scrollHeight > clientHeight + 20
    ) {
      const now = Date.now();
      if (now - this._lastHistoryEmit > HISTORY_COOLDOWN_MS) {
        this._lastHistoryEmit = now;
        const firstMsg = this._getMessageElements()[0];
        historyDetail = {
          threadId: this.threadId,
          scrollTop,
          firstMessageId: firstMsg?.id || firstMsg?.getAttribute("data-seq") || "",
        };
      }
    }

    // Write phase: update state, DOM classes, and dispatch events.
    this._stickToBottom = nextStick;
    if (nextStick) {
      this._unreadCount = 0;
      this._pendingPrependAnchor = null;
    }

    this._lastScrollTop = scrollTop;
    this._updateJumpButton(scrollHeight, clientHeight);
    this._updateActiveTick(scrollTop, clientHeight, scrollHeight);

    if (prevStick !== nextStick) {
      this.dispatchEvent(
        new CustomEvent("noe-stick-change", {
          bubbles: true,
          composed: true,
          detail: { stuck: nextStick, distanceFromBottom: dist, threadId: this.threadId },
        }),
      );
    }

    if (historyDetail) {
      this.dispatchEvent(
        new CustomEvent("noe-load-history", {
          bubbles: true,
          composed: true,
          detail: historyDetail,
        }),
      );
    }
  }

  _updateJumpButton(scrollHeight = null, clientHeight = null) {
    const sH = scrollHeight ?? this._els.scroller.scrollHeight;
    const cH = clientHeight ?? this._els.scroller.clientHeight;
    const visible = !this._stickToBottom && sH > cH + 8;
    this._els.jumpBtn.classList.toggle("is-visible", visible);
    this._els.jumpBtn.disabled = !visible;
    const hasUnread = visible && this._unreadCount > 0;
    this._els.dot.hidden = !hasUnread;
    this._els.count.hidden = !hasUnread;
    if (hasUnread) {
      this._els.count.textContent = this._unreadCount > 99 ? "99+" : String(this._unreadCount);
    }
  }

  scrollToBottom(smooth = true) {
    const s = this._els.scroller;
    this._stickToBottom = true;
    this._unreadCount = 0;
    this._pendingPrependAnchor = null;
    const behavior = smooth && !prefersReducedMotion() ? "smooth" : "auto";
    if (typeof s.scrollTo === "function") {
      s.scrollTo({ top: s.scrollHeight, behavior });
    } else {
      s.scrollTop = s.scrollHeight;
    }
    this._updateJumpButton();
  }

  scrollToElement(target, smooth = true) {
    if (!target) return;
    const s = this._els.scroller;
    const top = Math.max(0, this._offsetTopInScroller(target) - 24);
    const distFromBottom = s.scrollHeight - top - s.clientHeight;
    if (distFromBottom > this.stickThreshold) {
      this._stickToBottom = false;
    }
    const behavior = smooth && !prefersReducedMotion() ? "smooth" : "auto";
    if (typeof s.scrollTo === "function") {
      s.scrollTo({ top, behavior });
    } else {
      s.scrollTop = top;
    }
    this._updateJumpButton();
  }

  _getMessageElements() {
    const assigned = this._els.slot.assignedElements({ flatten: true });
    if (assigned.length === 1 && assigned[0].children.length > 0 && !assigned[0].matches(HUMAN_SELECTOR)) {
      return Array.from(assigned[0].children);
    }
    return assigned;
  }

  _scheduleTickRefresh() {
    if (this._tickTimer) return;
    this._tickTimer = setTimeout(() => {
      this._tickTimer = null;
      this._refreshTicks();
    }, TICK_DEBOUNCE_MS);
  }

  refreshTicks() {
    this._refreshTicks();
  }

  _refreshTicks() {
    const s = this._els.scroller;
    // Read phase: measure scroller geometry once before building or mutating the ticks rail.
    const scrollH = Math.max(s.scrollHeight, 1);
    const clientH = s.clientHeight;
    const scrollTop = s.scrollTop;
    let sRect = null;
    const getScrollerRect = () => (sRect ??= s.getBoundingClientRect());
    const entries = [];

    if (Array.isArray(this._explicitTicks)) {
      this._explicitTicks.forEach((tick, idx) => {
        if (!tick) return;
        const findById = (rawId) => {
          const safe = String(rawId).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
          return this.querySelector(`[id="${safe}"]`);
        };
        const target =
          (tick.selector && this.querySelector(tick.selector)) ||
          (tick.id && findById(tick.id)) ||
          null;
        const ratio =
          typeof tick.ratio === "number" && Number.isFinite(tick.ratio)
            ? Math.max(0, Math.min(1, tick.ratio))
            : target
              ? Math.max(0, Math.min(1, this._offsetTopInScroller(target, getScrollerRect(), scrollTop) / scrollH))
              : this._explicitTicks.length > 1
                ? idx / (this._explicitTicks.length - 1)
                : 0.5;
        entries.push({
          target,
          id: String(tick.id ?? ""),
          label: String(tick.label ?? tick.snippet ?? (target ? summarizeSnippet(target) : "Human message")),
          timestamp: String(tick.timestamp ?? ""),
          ratio,
        });
      });
    } else {
      const nodes = Array.from(this.querySelectorAll(HUMAN_SELECTOR));
      if (nodes.length > 0) {
        const containerRect = getScrollerRect();
        nodes.forEach((node) => {
          const offset = this._offsetTopInScroller(node, containerRect, scrollTop);
          const ratio = Math.max(0, Math.min(1, offset / scrollH));
          entries.push({
            target: node,
            id: node.id || node.getAttribute("data-message-id") || "",
            label: summarizeSnippet(node),
            timestamp: node.getAttribute("data-timestamp") || "",
            ratio,
          });
        });
      }
    }

    // Write phase: single DocumentFragment insertion, zero follow-up layout reads.
    const rail = this._els.rail;
    const frag = document.createDocumentFragment();
    this._tickEntries = [];
    this._activeTickIdx = -1;
    this._hideTooltip();

    entries.forEach((entry, idx) => {
      const pct = (entry.ratio * 96 + 2).toFixed(2);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tick-btn";
      btn.style.top = `${pct}%`;
      btn.setAttribute("aria-label", `Jump to: ${entry.label}`);

      const show = () => this._showTooltip(entry, pct);
      const hide = () => this._hideTooltip();
      btn.addEventListener("mouseenter", show);
      btn.addEventListener("focus", show);
      btn.addEventListener("mouseleave", hide);
      btn.addEventListener("blur", hide);
      btn.addEventListener("click", () => {
        if (entry.target) {
          this.scrollToElement(entry.target, true);
        } else {
          const sTop = entry.ratio * Math.max(0, s.scrollHeight - s.clientHeight);
          this._stickToBottom = s.scrollHeight - sTop - s.clientHeight <= this.stickThreshold;
          const behavior = prefersReducedMotion() ? "auto" : "smooth";
          if (typeof s.scrollTo === "function") s.scrollTo({ top: sTop, behavior });
          else s.scrollTop = sTop;
        }
        this.dispatchEvent(
          new CustomEvent("noe-jump", {
            bubbles: true,
            composed: true,
            detail: { index: idx, id: entry.id, label: entry.label, target: entry.target },
          }),
        );
      });

      frag.append(btn);
      this._tickEntries.push({ entry, btn });
    });

    rail.replaceChildren(frag);
    this._updateActiveTick(scrollTop, clientH, scrollH);
  }

  _updateActiveTick(scrollTop = null, clientHeight = null, scrollHeight = null) {
    if (this._tickEntries.length === 0) return;
    const s = this._els.scroller;
    const sTop = scrollTop ?? s.scrollTop;
    const cH = clientHeight ?? s.clientHeight;
    const sH = scrollHeight ?? s.scrollHeight;
    const viewMid = sTop + cH * 0.35;
    const ratio = sH > 0 ? viewMid / sH : 0;
    let bestIdx = 0;
    let bestDiff = Infinity;
    this._tickEntries.forEach(({ entry }, idx) => {
      const diff = Math.abs(entry.ratio - ratio);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = idx;
      }
    });
    if (bestIdx === this._activeTickIdx) return;
    this._activeTickIdx = bestIdx;
    this._tickEntries.forEach(({ btn }, idx) => {
      btn.classList.toggle("is-active", idx === bestIdx);
    });
  }

  _showTooltip(entry, pct) {
    this._els.tooltipText.textContent = entry.label;
    this._els.tooltipTime.textContent = entry.timestamp;
    this._els.tooltipTime.hidden = !entry.timestamp;
    const clampedPct = Math.max(8, Math.min(92, Number.parseFloat(pct) || 50));
    this._els.tooltip.style.top = `${clampedPct}%`;
    this._els.tooltip.hidden = false;
  }

  _hideTooltip() {
    this._els.tooltip.hidden = true;
  }
}

if (globalThis.customElements && !globalThis.customElements.get("noe-stream-scroll")) {
  globalThis.customElements.define("noe-stream-scroll", NoeStreamScrollElement);
}
