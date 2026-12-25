/* ==========================================================================
   ICHOR — Shared Chrome (4 Tabs), Theme, Keyboard-Safe Dock, and FX
   4 Tabs only: Atlas, God, Heroes, Trophies. No Judge tab, no Citadel tab.
   ========================================================================== */

(function () {
  "use strict";

  var TABS = [
    { id: "atlas", label: "Atlas", href: "index.html", icon: "M12 2L22 12L12 22L2 12Z M12 7v10 M7 12h10" },
    { id: "god", label: "God", href: "index.html#god", icon: "M4 5h16v11h-8l-5 4v-4H4z" },
    { id: "heroes", label: "Heroes", href: "heroes.html", icon: "M12 2l8 4v6c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10V6z" },
    { id: "trophies", label: "Trophies", href: "trophies.html", icon: "M7 4h10v6a5 5 0 0 1-10 0V4z M12 15v5 M8 20h8 M4 6h3v3H4z M17 6h3v3h-3z" }
  ];

  function initTheme() {
    var q = new URLSearchParams(location.search).get("theme");
    var saved = null;
    try { saved = localStorage.getItem("ichor-game-theme"); } catch (e) {}
    if (q === "light" || q === "dark") document.documentElement.setAttribute("data-theme", q);
    else if (saved === "light" || saved === "dark") document.documentElement.setAttribute("data-theme", saved);
  }

  function isLight() {
    var a = document.documentElement.getAttribute("data-theme");
    if (a === "light") return true;
    if (a === "dark") return false;
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches;
  }

  function toggleTheme() {
    var next = isLight() ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", next);
    try { localStorage.setItem("ichor-game-theme", next); } catch (e) {}
    window.dispatchEvent(new CustomEvent("game-theme-change", { detail: { theme: next } }));
  }

  // Keep wish bar cleanly above virtual keyboard on iOS / Android
  function bindKeyboardSafeDock() {
    if (!window.visualViewport) return;
    function sync() {
      var vv = window.visualViewport;
      var kb = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      document.documentElement.style.setProperty("--kb-offset", kb > 60 ? kb + "px" : "0px");
    }
    window.visualViewport.addEventListener("resize", sync);
    window.visualViewport.addEventListener("scroll", sync);
  }

  function renderChrome(activeId, opts) {
    opts = opts || {};
    var st = window.GAME_DATA.loadState();
    var needsN = st.quests.filter(function (q) { return q.needs; }).length;
    var heroChoice = st.sableSkill ? 0 : 1;

    var deskHtml = TABS.map(function (t) {
      var badge = "";
      if (t.id === "atlas" && needsN > 0) badge = '<span class="pip-gold">' + needsN + "</span>";
      if (t.id === "heroes" && heroChoice > 0) badge = '<span class="pip-gold">' + heroChoice + "</span>";
      if (t.id === "god" && opts.onGodClick) {
        return (
          '<button type="button" class="nav-link" data-nav-god="true"' +
          (activeId === "god" ? ' aria-current="page"' : "") +
          '><svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + t.icon + '"/></svg>' +
          "<span>" + t.label + "</span></button>"
        );
      }
      return (
        '<a class="nav-link" href="' + t.href + '"' +
        (t.id === activeId ? ' aria-current="page"' : "") +
        '><svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + t.icon + '"/></svg>' +
        "<span>" + t.label + "</span>" + badge + "</a>"
      );
    }).join("");

    var topbar = document.getElementById("topbar");
    if (topbar) {
      topbar.innerHTML =
        '<a class="brand-link" href="index.html">' +
        window.GAME_DATA.ichorMarkSvg(26) +
        '<span><span class="brand-name">Lantern</span><span class="brand-sub">lantern.example.invalid</span></span>' +
        "</a>" +
        '<nav class="nav-desk" aria-label="Main">' + deskHtml + "</nav>" +
        '<div class="topbar-right">' +
        '<button type="button" id="theme-btn" class="btn btn-quiet btn-sm" aria-label="Switch light or dark theme">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a9 9 0 1 0 9 9 7 7 0 0 1-9-9z"/></svg>' +
        "<span>" + (isLight() ? "Dark" : "Light") + "</span></button>" +
        "</div>";

      document.getElementById("theme-btn").addEventListener("click", function () {
        toggleTheme();
        this.querySelector("span").textContent = isLight() ? "Dark" : "Light";
      });
    }

    var tabbar = document.getElementById("tabbar");
    if (tabbar) {
      tabbar.innerHTML = TABS.map(function (t) {
        var badge = "";
        if (t.id === "atlas" && needsN > 0) badge = '<span class="pip-gold">' + needsN + "</span>";
        if (t.id === "heroes" && heroChoice > 0) badge = '<span class="pip-gold">' + heroChoice + "</span>";
        if (t.id === "god" && opts.onGodClick) {
          return (
            '<button type="button" data-nav-god="true" aria-pressed="' + (activeId === "god") + '">' +
            '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + t.icon + '"/></svg>' +
            "<span>" + t.label + "</span></button>"
          );
        }
        return (
          '<a href="' + t.href + '"' +
          (t.id === activeId ? ' aria-current="page"' : "") +
          '><svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + t.icon + '"/></svg>' +
          "<span>" + t.label + "</span>" + badge + "</a>"
        );
      }).join("");
    }

    if (opts.onGodClick) {
      document.querySelectorAll("[data-nav-god]").forEach(function (el) {
        el.addEventListener("click", opts.onGodClick);
      });
    }
  }

  var toastTimer = null;
  function toast(msg) {
    var el = document.getElementById("toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "toast";
      el.className = "toast";
      el.setAttribute("role", "status");
      el.setAttribute("aria-live", "polite");
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.setAttribute("data-show", "true");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.removeAttribute("data-show"); }, 3000);
  }

  function createFx(canvas) {
    if (!canvas) return { burst: function () {} };
    var ctx = canvas.getContext("2d");
    var pts = [];
    var raf = null;

    function resize() {
      var r = canvas.getBoundingClientRect();
      var dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.round(r.width * dpr));
      canvas.height = Math.max(1, Math.round(r.height * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function step() {
      var r = canvas.getBoundingClientRect();
      ctx.clearRect(0, 0, r.width, r.height);
      var alive = [];
      for (var i = 0; i < pts.length; i++) {
        var p = pts[i];
        p.life -= 0.032;
        if (p.life <= 0) continue;
        p.x += p.vx;
        p.y += p.vy;
        p.vx *= 0.93;
        p.vy *= 0.93;
        ctx.save();
        ctx.globalAlpha = Math.max(0, p.life);
        ctx.translate(p.x, p.y);
        ctx.rotate(Math.PI / 4);
        ctx.fillStyle = p.color;
        var sz = p.size * (0.45 + p.life * 0.55);
        ctx.fillRect(-sz / 2, -sz / 2, sz, sz);
        ctx.restore();
        alive.push(p);
      }
      pts = alive;
      raf = pts.length ? requestAnimationFrame(step) : null;
    }

    return {
      burst: function (x, y, color) {
        if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
        resize();
        for (var i = 0; i < 16; i++) {
          var ang = (Math.PI * 2 * i) / 16;
          var spd = 1.6 + (i % 3) * 1.2;
          pts.push({
            x: x, y: y,
            vx: Math.cos(ang) * spd, vy: Math.sin(ang) * spd,
            size: 4 + (i % 3), life: 0.9,
            color: i % 3 === 0 ? "#edf0f7" : (color || "#ff4f61")
          });
        }
        if (!raf) raf = requestAnimationFrame(step);
      }
    };
  }

  initTheme();
  bindKeyboardSafeDock();

  window.GAME_UI = {
    renderChrome: renderChrome,
    isLight: isLight,
    toggleTheme: toggleTheme,
    toast: toast,
    createFx: createFx
  };
})();
