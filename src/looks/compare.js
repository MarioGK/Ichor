/* Interactive controller for /looks comparison page (no inline scripts). */
(() => {
  const root = document.querySelector(".cmp-root");
  if (!root) return;

  const pageBtns = [...root.querySelectorAll(".cmp-page-btn[data-page]")];
  const modeBtns = [...root.querySelectorAll(".cmp-mode-btn[data-mode]")];
  const jumpBtns = [...root.querySelectorAll(".cmp-jump-btn[data-jump]")];
  const cards = [...root.querySelectorAll(".cmp-card[data-look]")];
  const rail = root.querySelector(".cmp-rail");
  const head = root.querySelector(".cmp-head");

  const validPages = new Set(pageBtns.map(b => b.getAttribute("data-page")));
  const pageLabels = new Map(pageBtns.map(b => [b.getAttribute("data-page"), b.getAttribute("data-label") || b.textContent.trim()]));

  const reducedMotion = () =>
    typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function setPage(page, updateUrl) {
    if (!validPages.has(page)) return;
    root.setAttribute("data-page", page);
    const label = pageLabels.get(page) || page;

    for (const btn of pageBtns) {
      btn.setAttribute("aria-pressed", btn.getAttribute("data-page") === page ? "true" : "false");
    }

    for (const card of cards) {
      const id = card.getAttribute("data-look");
      const word = card.getAttribute("data-word") || id;
      const name = card.getAttribute("data-name") || "";
      const href = `/looks/${id}/${page}`;
      const frame = card.querySelector(".cmp-frame");
      if (frame) {
        if (frame.getAttribute("src") !== href) frame.setAttribute("src", href);
        frame.setAttribute("title", `${word} look, ${name}: ${label}`);
      }
      const tryLink = card.querySelector(".cmp-try");
      if (tryLink) tryLink.setAttribute("href", href);
    }

    if (updateUrl) {
      try {
        const nextUrl = page === "start" ? "/looks" : `/looks?page=${encodeURIComponent(page)}`;
        window.history.replaceState(null, "", nextUrl);
      } catch {}
    }
  }

  function setMode(mode) {
    if (mode !== "phone" && mode !== "desktop") return;
    root.setAttribute("data-mode", mode);
    for (const btn of modeBtns) {
      btn.setAttribute("aria-pressed", btn.getAttribute("data-mode") === mode ? "true" : "false");
    }
    syncScale();
  }

  function setActiveJump(id) {
    for (const btn of jumpBtns) {
      btn.setAttribute("aria-pressed", btn.getAttribute("data-jump") === id ? "true" : "false");
    }
  }

  function jumpTo(id) {
    const card = cards.find(c => c.getAttribute("data-look") === id);
    if (!card || !rail) return;
    setActiveJump(id);
    const pad = parseFloat(getComputedStyle(rail).paddingLeft) || 0;
    rail.scrollTo({
      left: Math.max(0, card.offsetLeft - pad),
      behavior: reducedMotion() ? "auto" : "smooth",
    });
  }

  function syncScale() {
    const wide = window.innerWidth >= 1024;
    const mode = wide ? root.getAttribute("data-mode") || "phone" : "phone";

    if (mode === "desktop") {
      for (const card of cards) {
        const stage = card.querySelector(".cmp-stage");
        if (!stage) continue;
        const avail = Math.max(200, stage.clientWidth - 2);
        const s = Math.min(1, avail / 1440);
        stage.style.setProperty("--desk-s", s.toFixed(4));
      }
      return;
    }

    if (wide) {
      const headH = head ? head.getBoundingClientRect().height : 112;
      let maxCardHeadH = 0;
      let minStageW = Infinity;
      for (const card of cards) {
        const ch = card.querySelector(".cmp-card-head");
        const st = card.querySelector(".cmp-stage");
        if (ch) maxCardHeadH = Math.max(maxCardHeadH, ch.getBoundingClientRect().height);
        if (st && st.clientWidth > 0) minStageW = Math.min(minStageW, st.clientWidth - 2);
      }
      const availH = Math.max(300, window.innerHeight - headH - maxCardHeadH - 48);
      const byH = availH / 844;
      const byW = Number.isFinite(minStageW) ? minStageW / 390 : 0.72;
      const s = Math.max(0.35, Math.min(0.74, byH, byW));
      root.style.setProperty("--phone-s", s.toFixed(4));
      for (const card of cards) {
        const st = card.querySelector(".cmp-stage");
        if (st) st.style.removeProperty("--phone-s");
      }
    } else {
      root.style.removeProperty("--phone-s");
      for (const card of cards) {
        const st = card.querySelector(".cmp-stage");
        if (!st || st.clientWidth <= 0) continue;
        const maxS = (st.clientWidth - 2) / 390;
        const s = Math.max(0.5, Math.min(0.74, maxS));
        st.style.setProperty("--phone-s", s.toFixed(4));
      }
    }
  }

  for (const btn of pageBtns) {
    btn.addEventListener("click", () => {
      const page = btn.getAttribute("data-page");
      if (page) setPage(page, true);
    });
  }

  for (const btn of modeBtns) {
    btn.addEventListener("click", () => {
      const mode = btn.getAttribute("data-mode");
      if (mode) setMode(mode);
    });
  }

  for (const btn of jumpBtns) {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-jump");
      if (id) jumpTo(id);
    });
  }

  if (rail) {
    let scrollTimer = 0;
    rail.addEventListener(
      "scroll",
      () => {
        if (scrollTimer) return;
        scrollTimer = window.setTimeout(() => {
          scrollTimer = 0;
          if (window.innerWidth >= 1024) return;
          const center = rail.scrollLeft + rail.clientWidth / 2;
          let bestId = "";
          let bestDist = Infinity;
          for (const card of cards) {
            const c = card.offsetLeft + card.offsetWidth / 2;
            const d = Math.abs(c - center);
            if (d < bestDist) {
              bestDist = d;
              bestId = card.getAttribute("data-look") || "";
            }
          }
          if (bestId) setActiveJump(bestId);
        }, 60);
      },
      { passive: true },
    );
  }

  const initialPage = new URLSearchParams(window.location.search).get("page");
  if (initialPage && validPages.has(initialPage) && initialPage !== "start") {
    setPage(initialPage, false);
  }

  syncScale();
  if (typeof ResizeObserver === "function") {
    const ro = new ResizeObserver(() => syncScale());
    ro.observe(root);
  }
  window.addEventListener("resize", syncScale, { passive: true });
})();
