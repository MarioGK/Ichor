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
  display: block;
  position: relative;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  box-sizing: border-box;
  font-family: var(--noe-font-sans, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
}

*, *::before, *::after {
  box-sizing: border-box;
}

.scroller {
  height: 100%;
  width: 100%;
  overflow-y: auto;
  overflow-x: hidden;
  overflow-anchor: auto;
  padding-left: 22px;
  scrollbar-gutter: stable;
}

.scroller:focus-visible {
  outline: var(--noe-focus-width, 2px) solid var(--noe-focus-ring, var(--noe-accent, #7c5cff));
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
  transition: width var(--noe-dur-fast, 120ms) var(--noe-ease, ease),
              height var(--noe-dur-fast, 120ms) var(--noe-ease, ease),
              opacity var(--noe-dur-fast, 120ms) var(--noe-ease, ease),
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
  width: 14px;
  height: 5px;
  opacity: 1;
  background: var(--noe-accent, #7c5cff);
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
  font-family: var(--noe-font-mono, ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace);
}

.jump-latest {
  position: absolute;
  right: 20px;
  bottom: 16px;
  z-index: 8;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 13px;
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

.jump-latest:hover {
  border-color: var(--noe-accent, #7c5cff);
}

.unread-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--noe-accent, #7c5cff);
}

.unread-dot[hidden] {
  display: none;
}

.unread-count {
  color: var(--noe-accent, #7c5cff);
  font-family: var(--noe-font-mono, ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace);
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
  outline: var(--noe-focus-width, 2px) solid var(--noe-focus-ring, var(--noe-accent, #7c5cff));
  outline-offset: 2px;
}
`;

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
    this._tickTimer = null;
    this._pendingPrependAnchor = null;
    this._lastScrollHeight = 0;
    this._lastScrollTop = 0;
    this._lastHistoryEmit = 0;
    this._connected = false;
    this._activeTickIdx = -1;

    this._buildDom();
  }

  _buildDom() {
    const style = document.createElement("style");
    style.textContent = STYLES;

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
    label.textContent = "↓ Jump to latest";
    const count = document.createElement("span");
    count.className = "unread-count";
    count.hidden = true;
    jumpBtn.append(dot, label, count);

    jumpBtn.addEventListener("click", () => {
      this.scrollToBottom(true);
    });

    scroller.addEventListener("scroll", () => this._handleScroll(), { passive: true });
    scroller.addEventListener(
      "wheel",
      (e) => {
        if (e.deltaY < 0 && this._distanceFromBottom() > this.stickThreshold * 0.25) {
          this._captureAnchor();
        }
      },
      { passive: true },
    );

    slot.addEventListener("slotchange", () => {
      this._observeSlottedSubtree();
      this._scheduleSync(false);
      this._scheduleTickRefresh();
    });

    this._root.append(style, rail, tooltip, scroller, jumpBtn);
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
    if (this._tickTimer) {
      clearTimeout(this._tickTimer);
      this._tickTimer = null;
    }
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
      this._handleScroll();
    }
  }

  _distanceFromBottom() {
    const s = this._els.scroller;
    return Math.max(0, s.scrollHeight - s.scrollTop - s.clientHeight);
  }

  _attachObservers() {
    if (typeof MutationObserver !== "undefined" && !this._mutationObserver) {
      this._mutationObserver = new MutationObserver((mutations) => {
        let addedRows = 0;
        let tickRelevant = false;
        for (const m of mutations) {
          if (m.type === "childList") {
            if (m.addedNodes.length > 0) {
              for (const node of m.addedNodes) {
                if (node.nodeType === 1) {
                  addedRows++;
                  this._observeElement(node);
                  if (node.matches?.(HUMAN_SELECTOR) || node.querySelector?.(HUMAN_SELECTOR)) {
                    tickRelevant = true;
                  }
                }
              }
            }
            if (m.removedNodes.length > 0) {
              tickRelevant = true;
            }
          } else if (m.type === "attributes") {
            tickRelevant = true;
          }
        }

        if (!this._stickToBottom && addedRows > 0) {
          this._unreadCount += addedRows;
          this._updateJumpButton();
        }
        this._scheduleSync(false);
        if (tickRelevant) {
          this._scheduleTickRefresh();
        }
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
          "class",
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

  _captureAnchor() {
    const s = this._els.scroller;
    const viewTop = s.scrollTop;
    const candidates = this._getMessageElements();
    for (const el of candidates) {
      const top = this._offsetTopInScroller(el);
      if (top + el.offsetHeight >= viewTop) {
        this._pendingPrependAnchor = { el, top };
        return;
      }
    }
    this._pendingPrependAnchor = null;
  }

  _offsetTopInScroller(el) {
    const sRect = this._els.scroller.getBoundingClientRect();
    const eRect = el.getBoundingClientRect();
    return eRect.top - sRect.top + this._els.scroller.scrollTop;
  }

  _scheduleSync(forceBottom) {
    if (forceBottom) this._stickToBottom = true;
    if (this._syncRaf) return;
    this._syncRaf = requestAnimationFrame(() => {
      this._syncRaf = 0;
      if (!this._connected) return;
      const s = this._els.scroller;
      if (this._stickToBottom) {
        s.scrollTop = s.scrollHeight;
        this._unreadCount = 0;
        this._pendingPrependAnchor = null;
      } else if (this._pendingPrependAnchor && this._pendingPrependAnchor.el.isConnected) {
        const nextTop = this._offsetTopInScroller(this._pendingPrependAnchor.el);
        const delta = nextTop - this._pendingPrependAnchor.top;
        if (Math.abs(delta) > 1 && delta > 0) {
          s.scrollTop += delta;
        }
        this._pendingPrependAnchor.top = this._offsetTopInScroller(this._pendingPrependAnchor.el);
      }
      this._lastScrollHeight = s.scrollHeight;
      this._lastScrollTop = s.scrollTop;
      this._updateJumpButton();
      this._updateActiveTick();
    });
  }

  _handleScroll() {
    const s = this._els.scroller;
    const dist = this._distanceFromBottom();
    const prevStick = this._stickToBottom;
    const nextStick = dist <= this.stickThreshold;

    this._stickToBottom = nextStick;
    if (nextStick) {
      this._unreadCount = 0;
      this._pendingPrependAnchor = null;
    } else if (s.scrollTop < this._lastScrollTop) {
      this._captureAnchor();
    }

    if (prevStick !== nextStick) {
      this.dispatchEvent(
        new CustomEvent("noe-stick-change", {
          bubbles: true,
          composed: true,
          detail: { stuck: nextStick, distanceFromBottom: dist, threadId: this.threadId },
        }),
      );
    }

    if (
      s.scrollTop <= this.topThreshold &&
      s.scrollTop < this._lastScrollTop &&
      s.scrollHeight > s.clientHeight + 20
    ) {
      const now = Date.now();
      if (now - this._lastHistoryEmit > HISTORY_COOLDOWN_MS) {
        this._lastHistoryEmit = now;
        const firstMsg = this._getMessageElements()[0];
        this.dispatchEvent(
          new CustomEvent("noe-load-history", {
            bubbles: true,
            composed: true,
            detail: {
              threadId: this.threadId,
              scrollTop: s.scrollTop,
              firstMessageId: firstMsg?.id || firstMsg?.getAttribute("data-seq") || "",
            },
          }),
        );
      }
    }

    this._lastScrollTop = s.scrollTop;
    this._updateJumpButton();
    this._updateActiveTick();
  }

  _updateJumpButton() {
    const visible = !this._stickToBottom && this._els.scroller.scrollHeight > this._els.scroller.clientHeight + 8;
    this._els.jumpBtn.classList.toggle("is-visible", visible);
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
    const rail = this._els.rail;
    rail.replaceChildren();
    this._tickEntries = [];
    this._hideTooltip();

    const s = this._els.scroller;
    const scrollH = Math.max(s.scrollHeight, 1);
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
              ? Math.max(0, Math.min(1, this._offsetTopInScroller(target) / scrollH))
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
      nodes.forEach((node) => {
        const offset = this._offsetTopInScroller(node);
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

      rail.append(btn);
      this._tickEntries.push({ entry, btn });
    });

    this._updateActiveTick();
  }

  _updateActiveTick() {
    if (this._tickEntries.length === 0) return;
    const s = this._els.scroller;
    const viewMid = s.scrollTop + s.clientHeight * 0.35;
    const ratio = s.scrollHeight > 0 ? viewMid / s.scrollHeight : 0;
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
