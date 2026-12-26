(() => {
  "use strict";

  const reducedMotion = () =>
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const storeGet = key => {
    try {
      return window.sessionStorage.getItem(key);
    } catch {
      return null;
    }
  };

  const storeSet = (key, val) => {
    try {
      window.sessionStorage.setItem(key, val);
    } catch {
      // Ignore storage failures in restricted contexts.
    }
  };

  const land = el => {
    if (!el || reducedMotion()) return;
    el.classList.remove("lr-land-in");
    void el.offsetWidth;
    el.classList.add("lr-land-in");
  };

  const nowClock = () => {
    const d = new Date();
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `${hh}:${mm}`;
  };

  // --- 1. Forged Sheet Stops (tap, keyboard, and vertical drag on handle) ---
  const app = document.querySelector(".lr-app");
  const sheetToggle = document.querySelector("[data-sheet-toggle]");
  const sheetLabel = document.querySelector("[data-sheet-label]");
  if (app && sheetToggle) {
    const isMap = app.getAttribute("data-map-page") === "true";
    const stops = isMap ? ["mid", "full", "peek"] : ["mid", "full"];
    const labels = {
      mid: isMap ? "Realm sheet · tap to expand" : "Sheet · tap to expand",
      full: "Full sheet · tap to show realm",
      peek: "Wide atlas · tap to raise sheet",
    };

    const setStop = next => {
      app.setAttribute("data-stop", next);
      sheetToggle.setAttribute("aria-expanded", next === "full" ? "true" : "false");
      if (sheetLabel) sheetLabel.textContent = labels[next] || labels.mid;
      const sheet = document.getElementById("lr-sheet");
      if (sheet) land(sheet);
    };

    const cycleStop = dir => {
      const cur = app.getAttribute("data-stop") || "mid";
      const idx = Math.max(0, stops.indexOf(cur));
      const next = stops[(idx + dir + stops.length) % stops.length];
      setStop(next);
    };

    sheetToggle.addEventListener("click", () => cycleStop(1));
    sheetToggle.addEventListener("keydown", e => {
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setStop("full");
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setStop(isMap ? "peek" : "mid");
      }
    });

    let dragY = null;
    sheetToggle.addEventListener("pointerdown", e => {
      dragY = e.clientY;
    });
    sheetToggle.addEventListener("pointerup", e => {
      if (dragY === null) return;
      const dy = e.clientY - dragY;
      dragY = null;
      if (dy < -28) setStop("full");
      else if (dy > 28) setStop(isMap ? "peek" : "mid");
    });
    sheetToggle.addEventListener("pointercancel", () => {
      dragY = null;
    });
  }

  // --- 2. Realm Atlas City Selection ---
  const cityBtns = [...document.querySelectorAll("[data-city-btn]")];
  const readout = document.querySelector("[data-city-readout]");
  if (cityBtns.length && readout) {
    const rName = readout.querySelector("[data-readout-name]");
    const rNote = readout.querySelector("[data-readout-note]");
    const roads = [...document.querySelectorAll("[data-road-city]")];

    const selectCity = btn => {
      const id = btn.getAttribute("data-city-btn");
      const name = btn.getAttribute("data-city-name") || "";
      const note = btn.getAttribute("data-city-note") || "";
      const count = btn.getAttribute("data-city-count") || "0";
      const tone = btn.getAttribute("data-tone") || "wait";

      for (const b of cityBtns) {
        const active = b === btn;
        b.classList.toggle("is-active", active);
        b.setAttribute("aria-pressed", active ? "true" : "false");
      }
      for (const road of roads) {
        road.classList.toggle("is-active", road.getAttribute("data-road-city") === id);
      }
      readout.setAttribute("data-tone", tone);
      if (rName) rName.textContent = `${name} · ${count} quests`;
      if (rNote) rNote.textContent = note;
      land(readout);
    };

    for (const btn of cityBtns) {
      btn.addEventListener("click", () => selectCity(btn));
    }
  }

  // --- 3. Draft Preservation (what one wrote is never lost on the page) ---
  for (const form of document.querySelectorAll("form[data-draft-key]")) {
    const key = form.getAttribute("data-draft-key");
    const field = form.querySelector("input[type='text'], textarea");
    if (!key || !field) continue;
    const saved = storeGet(key);
    if (saved && !field.value) field.value = saved;
    field.addEventListener("input", () => storeSet(key, field.value));
  }

  // --- 4. Start Page Wish Composer ---
  const wishForm = document.querySelector("[data-wish-form]");
  const wishFeed = document.querySelector("[data-wish-feed]");
  if (wishForm && wishFeed) {
    wishForm.addEventListener("submit", e => {
      e.preventDefault();
      const input = wishForm.querySelector("input[name='wish']");
      if (!input) return;
      const text = input.value.trim();
      if (!text) {
        input.focus();
        return;
      }
      const card = document.createElement("article");
      card.className = "lr-piece";
      card.setAttribute("data-tone", "run");
      const top = document.createElement("strong");
      top.textContent = `Wish sent · ${nowClock()}`;
      const body = document.createElement("p");
      body.className = "lr-qcard-plain";
      body.textContent = text;
      card.append(top, body);
      wishFeed.prepend(card);
      land(card);
      input.value = "";
      const key = wishForm.getAttribute("data-draft-key");
      if (key) storeSet(key, "");
    });
  }

  // --- 5. Chat Choices & Composer ---
  const chatStream = document.querySelector("[data-chat-stream]");
  const msgCount = document.querySelector("[data-msg-count]");

  const appendChatMessage = (from, name, role, text) => {
    if (!chatStream) return;
    const art = document.createElement("article");
    art.className = "lr-msg";
    art.setAttribute("data-from", from);

    const head = document.createElement("header");
    head.className = "lr-msg-head";
    const dot = document.createElement("span");
    dot.className = "lr-msg-you-dot";
    dot.setAttribute("aria-hidden", "true");
    dot.textContent = from === "you" ? "Y" : "L";
    const strong = document.createElement("strong");
    strong.className = "lr-msg-name";
    strong.textContent = name;
    const roleEl = document.createElement("span");
    roleEl.className = "lr-msg-role";
    roleEl.textContent = role;
    const time = document.createElement("time");
    time.className = "lr-msg-at lr-num";
    time.textContent = nowClock();
    head.append(dot, strong, roleEl, time);

    const p = document.createElement("p");
    p.className = "lr-msg-text";
    p.textContent = text;

    art.append(head, p);
    chatStream.append(art);
    land(art);
    if (msgCount) {
      msgCount.textContent = `${chatStream.querySelectorAll(".lr-msg").length} messages`;
    }
  };

  const chatForm = document.querySelector("[data-chat-form]");
  if (chatForm && chatStream) {
    chatForm.addEventListener("submit", e => {
      e.preventDefault();
      const input = chatForm.querySelector("input[name='message']");
      if (!input) return;
      const text = input.value.trim();
      if (!text) {
        input.focus();
        return;
      }
      appendChatMessage("you", "You", "Owner", text);
      input.value = "";
      const key = chatForm.getAttribute("data-draft-key");
      if (key) storeSet(key, "");
    });
  }

  const choiceBtns = [...document.querySelectorAll("[data-choice-btn]")];
  const choiceStatus = document.querySelector("[data-choice-status]");
  if (choiceBtns.length) {
    for (const btn of choiceBtns) {
      btn.addEventListener("click", () => {
        const picked = btn.getAttribute("data-choice") || btn.textContent || "";
        for (const b of choiceBtns) {
          const isPicked = b === btn;
          b.classList.toggle("lr-btn-gold", isPicked);
          b.classList.toggle("lr-btn-steel", !isPicked);
          b.setAttribute("aria-pressed", isPicked ? "true" : "false");
        }
        if (choiceStatus) {
          choiceStatus.textContent = `Chosen: ${picked}. Maren is updating #42.`;
        }
        appendChatMessage("you", "You", "Owner", picked);
      });
    }
  }

  // --- 6. Quest 1-Tap Accent Rule Action ---
  const approveBtn = document.querySelector("[data-quest-approve]");
  const questStatus = document.querySelector("[data-quest-status]");
  if (approveBtn && questStatus) {
    approveBtn.addEventListener("click", () => {
      const rule = approveBtn.getAttribute("data-quest-approve") || "Approved";
      questStatus.textContent = `Set to "${rule}". Maren is re-running check 4 before the Angel.`;
      approveBtn.setAttribute("aria-pressed", "true");
      land(questStatus);
    });
  }

  // --- 7. Board Filter ---
  const filterBtns = [...document.querySelectorAll("[data-board-filter]")];
  const boardGroups = [...document.querySelectorAll("[data-group-tone]")];
  const boardStatus = document.querySelector("[data-board-status]");
  if (filterBtns.length && boardGroups.length) {
    const applyFilter = key => {
      let visibleCount = 0;
      for (const group of boardGroups) {
        const match = key === "all" || group.getAttribute("data-group-tone") === key;
        group.hidden = !match;
        if (match) visibleCount += group.querySelectorAll(".lr-qcard").length;
      }
      for (const btn of filterBtns) {
        const active = btn.getAttribute("data-board-filter") === key;
        btn.classList.toggle("is-active", active);
        btn.setAttribute("aria-pressed", active ? "true" : "false");
      }
      if (boardStatus) {
        boardStatus.textContent =
          key === "all"
            ? `Showing all ${visibleCount} quests`
            : `Showing ${visibleCount} ${key === "you" ? "waiting on you" : key} quest${visibleCount === 1 ? "" : "s"}`;
      }
    };

    for (const btn of filterBtns) {
      btn.addEventListener("click", () => applyFilter(btn.getAttribute("data-board-filter") || "all"));
    }
  }

  // --- 8. Switches (Settings & System) ---
  const markSaved = el => {
    const row = el.closest("[data-setting-row]");
    const badge = row ? row.querySelector("[data-saved-badge]") : null;
    if (badge) {
      badge.textContent = "Saved";
      land(badge);
    }
  };

  for (const sw of document.querySelectorAll("[data-setting-switch]")) {
    const key = sw.getAttribute("data-setting-key");
    const saved = key ? storeGet(`lr-sw-${key}`) : null;
    if (saved === "true" || saved === "false") {
      sw.setAttribute("aria-checked", saved);
      const lbl = sw.querySelector("[data-switch-text]");
      if (lbl) lbl.textContent = saved === "true" ? "On" : "Off";
    }
    sw.addEventListener("click", () => {
      const next = sw.getAttribute("aria-checked") !== "true";
      sw.setAttribute("aria-checked", next ? "true" : "false");
      const lbl = sw.querySelector("[data-switch-text]");
      if (lbl) lbl.textContent = next ? "On" : "Off";
      if (key) storeSet(`lr-sw-${key}`, String(next));
      markSaved(sw);
    });
  }

  // --- 9. Settings: Segmented Choices, Number Steppers, Text Inputs & Live Search ---
  for (const group of document.querySelectorAll("[data-setting-choice]")) {
    const btns = [...group.querySelectorAll("[data-seg-opt]")];
    const key = group.getAttribute("data-setting-key");
    const setVal = val => {
      for (const b of btns) {
        const active = b.getAttribute("data-seg-opt") === val;
        b.classList.toggle("is-active", active);
        b.setAttribute("aria-pressed", active ? "true" : "false");
      }
    };
    const saved = key ? storeGet(`lr-ch-${key}`) : null;
    if (saved) setVal(saved);
    for (const b of btns) {
      b.addEventListener("click", () => {
        const val = b.getAttribute("data-seg-opt") || "";
        setVal(val);
        if (key) storeSet(`lr-ch-${key}`, val);
        markSaved(group);
      });
    }
  }

  for (const box of document.querySelectorAll("[data-setting-number]")) {
    const input = box.querySelector("input[type='number']");
    const key = box.getAttribute("data-setting-key");
    if (!input) continue;
    const saved = key ? storeGet(`lr-num-${key}`) : null;
    if (saved !== null) input.value = saved;
    const persist = () => {
      if (key) storeSet(`lr-num-${key}`, input.value);
      markSaved(box);
    };
    input.addEventListener("input", persist);
    for (const stepBtn of box.querySelectorAll("[data-step]")) {
      stepBtn.addEventListener("click", () => {
        const delta = Number(stepBtn.getAttribute("data-step") || "0");
        const cur = Number(input.value || "0");
        input.value = String(Math.max(0, cur + delta));
        persist();
      });
    }
  }

  for (const textInput of document.querySelectorAll("[data-setting-text]")) {
    const key = textInput.getAttribute("data-setting-key");
    const saved = key ? storeGet(`lr-txt-${key}`) : null;
    if (saved !== null) textInput.value = saved;
    textInput.addEventListener("input", () => {
      if (key) storeSet(`lr-txt-${key}`, textInput.value);
      markSaved(textInput);
    });
  }

  const setSearch = document.querySelector("[data-settings-search]");
  const setClear = document.querySelector("[data-settings-clear]");
  const setEmpty = document.querySelector("[data-settings-empty]");
  if (setSearch) {
    const rows = [...document.querySelectorAll("[data-setting-row]")];
    const groups = [...document.querySelectorAll("[data-setting-group]")];
    const filterSettings = () => {
      const q = setSearch.value.trim().toLowerCase();
      if (setClear) setClear.hidden = !q;
      let shown = 0;
      for (const row of rows) {
        const hay = row.getAttribute("data-search") || "";
        const ok = !q || hay.includes(q);
        row.hidden = !ok;
        if (ok) shown++;
      }
      for (const group of groups) {
        const hasVisible = [...group.querySelectorAll("[data-setting-row]")].some(r => !r.hidden);
        group.hidden = !hasVisible;
      }
      if (setEmpty) setEmpty.hidden = shown > 0;
    };
    setSearch.addEventListener("input", filterSettings);
    if (setClear) {
      setClear.addEventListener("click", () => {
        setSearch.value = "";
        filterSettings();
        setSearch.focus();
      });
    }
  }

  // --- 10. Teach Page: Add Example (1 field + 1 tap) & Model Reassignment ---
  for (const form of document.querySelectorAll("[data-example-form]")) {
    const jobId = form.getAttribute("data-example-form");
    const list = jobId ? document.querySelector(`[data-ex-list="${jobId}"]`) : null;
    const card = form.closest("[data-job-card]");
    const countEl = card ? card.querySelector("[data-ex-count]") : null;
    const statusEl = card ? card.querySelector("[data-ex-status]") : null;
    if (!jobId || !list) continue;

    const exStoreKey = `lr-third-added-ex-${jobId}`;
    const appendExample = (text, animate) => {
      const li = document.createElement("li");
      li.className = "lr-ex-item";
      li.textContent = text;
      list.append(li);
      if (animate) land(li);
      if (countEl) {
        const n = list.querySelectorAll("li").length;
        countEl.textContent = `${n} example${n === 1 ? "" : "s"}`;
      }
    };

    try {
      const prior = JSON.parse(storeGet(exStoreKey) || "[]");
      if (Array.isArray(prior)) {
        for (const item of prior) {
          if (typeof item === "string" && item.trim()) appendExample(item, false);
        }
      }
    } catch {
      // Ignore malformed stored array.
    }

    form.addEventListener("submit", e => {
      e.preventDefault();
      const input = form.querySelector("input[name='example']");
      if (!input) return;
      const text = input.value.trim();
      if (!text) {
        input.focus();
        return;
      }
      appendExample(text, true);
      try {
        const prior = JSON.parse(storeGet(exStoreKey) || "[]");
        const next = Array.isArray(prior) ? [...prior, text] : [text];
        storeSet(exStoreKey, JSON.stringify(next));
      } catch {
        storeSet(exStoreKey, JSON.stringify([text]));
      }
      input.value = "";
      const draftKey = form.getAttribute("data-draft-key");
      if (draftKey) storeSet(draftKey, "");
      if (statusEl) {
        statusEl.textContent = "Lantern learned this example.";
        land(statusEl);
      }
    });
  }

  for (const card of document.querySelectorAll("[data-job-card]")) {
    const primary = card.querySelector("[data-job-primary]");
    const backup = card.querySelector("[data-job-backup]");
    const summary = card.querySelector("[data-job-summary]");
    const cadence = card.querySelector("[data-job-cadence]");
    if (!primary || !backup) continue;
    const syncJob = () => {
      const pText = (primary.options[primary.selectedIndex]?.textContent || "").split(" (")[0];
      const bText = (backup.options[backup.selectedIndex]?.textContent || "").split(" (")[0];
      if (summary) summary.textContent = `${pText} first · ${bText} takes over`;
      const often = primary.value === "deepseek";
      card.setAttribute("data-use", often ? "often" : "needed");
      if (cadence) {
        cadence.setAttribute("data-use", often ? "often" : "needed");
        cadence.textContent = often ? "Use often" : "When needed";
      }
    };
    const keep = (select, attr, kind) => {
      const key = `lr-third-job-${select.getAttribute(attr)}-${kind}`;
      const saved = storeGet(key);
      if (saved !== null && [...select.options].some(o => o.value === saved)) {
        select.value = saved;
        syncJob();
      }
      select.addEventListener("change", () => {
        storeSet(key, select.value);
        syncJob();
      });
    };
    keep(primary, "data-job-primary", "primary");
    keep(backup, "data-job-backup", "backup");
  }

  // --- 11. System Tabs (click + arrow keys) ---
  for (const tabRoot of document.querySelectorAll("[data-tabs]")) {
    const tabs = [...tabRoot.querySelectorAll("[role='tab']")];
    const panels = [...tabRoot.querySelectorAll("[role='tabpanel']")];

    const activate = tab => {
      const key = tab.getAttribute("data-tab");
      for (const t of tabs) {
        const on = t === tab;
        t.classList.toggle("is-active", on);
        t.setAttribute("aria-selected", on ? "true" : "false");
        t.tabIndex = on ? 0 : -1;
      }
      for (const p of panels) {
        const on = p.getAttribute("data-tabpanel") === key;
        p.hidden = !on;
        if (on) land(p);
      }
    };

    for (const tab of tabs) {
      tab.addEventListener("click", () => activate(tab));
      tab.addEventListener("keydown", e => {
        const i = tabs.indexOf(tab);
        if (e.key === "ArrowRight") {
          e.preventDefault();
          const next = tabs[(i + 1) % tabs.length];
          activate(next);
          next.focus();
        } else if (e.key === "ArrowLeft") {
          e.preventDefault();
          const prev = tabs[(i - 1 + tabs.length) % tabs.length];
          activate(prev);
          prev.focus();
        } else if (e.key === "Home") {
          e.preventDefault();
          activate(tabs[0]);
          tabs[0].focus();
        } else if (e.key === "End") {
          e.preventDefault();
          const last = tabs[tabs.length - 1];
          activate(last);
          last.focus();
        }
      });
    }
  }

  // --- 12. System Accessible Dialog (focus trap, Escape closes, focus returns) ---
  let activeDialog = null;
  let returnFocus = null;

  const focusables = root =>
    [...root.querySelectorAll("a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])")].filter(
      el => !el.hidden,
    );

  const closeDialog = () => {
    if (!activeDialog) return;
    activeDialog.hidden = true;
    const prev = returnFocus;
    activeDialog = null;
    returnFocus = null;
    if (prev && typeof prev.focus === "function") prev.focus();
  };

  for (const opener of document.querySelectorAll("[data-dialog-open]")) {
    opener.addEventListener("click", () => {
      const id = opener.getAttribute("data-dialog-open");
      const dlg = id ? document.getElementById(id) : null;
      if (!dlg) return;
      returnFocus = opener;
      activeDialog = dlg;
      dlg.hidden = false;
      const box = dlg.querySelector(".lr-modal");
      if (box) land(box);
      const list = focusables(dlg);
      if (list[0]) list[0].focus();
    });
  }

  for (const dlg of document.querySelectorAll("[role='dialog']")) {
    dlg.addEventListener("click", e => {
      if (e.target === dlg) closeDialog();
    });
    for (const closer of dlg.querySelectorAll("[data-dialog-close], [data-dialog-confirm]")) {
      closer.addEventListener("click", closeDialog);
    }
  }

  document.addEventListener("keydown", e => {
    if (!activeDialog) return;
    if (e.key === "Escape") {
      e.preventDefault();
      closeDialog();
      return;
    }
    if (e.key === "Tab") {
      const list = focusables(activeDialog);
      if (!list.length) return;
      const first = list[0];
      const last = list[list.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  });

  // --- 13. System Movement Demo ---
  const moveBtn = document.querySelector("[data-motion-demo]");
  const moveTarget = document.querySelector("[data-motion-target]");
  if (moveBtn && moveTarget) {
    moveBtn.addEventListener("click", () => land(moveTarget));
  }
})();
