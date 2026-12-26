/* Night Chronicle interactive behaviors — zero dependencies, draft persistence, accessible focus. */
(() => {
  const store = {
    get(key) {
      try {
        return localStorage.getItem(key)
      } catch {
        return null
      }
    },
    set(key, val) {
      try {
        localStorage.setItem(key, val)
      } catch {
        // Ignore storage errors in restricted contexts.
      }
    },
  }

  const nowTime = () => {
    const d = new Date()
    const hh = String(d.getHours()).padStart(2, "0")
    const mm = String(d.getMinutes()).padStart(2, "0")
    return `${hh}:${mm}`
  }

  const savedBanner = (msg) => {
    const el = document.querySelector("[data-settings-saved]")
    if (el) el.textContent = msg
  }

  // 1. Restore and persist all [data-persist] form fields so nothing written is ever lost.
  document.querySelectorAll("[data-persist]").forEach((el) => {
    const key = el.getAttribute("data-persist")
    if (!key) return
    const prev = store.get(key)
    if (prev !== null && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement)) {
      el.value = prev
    }
    const save = () => {
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
        store.set(key, el.value)
        if (el.hasAttribute("data-setting-input")) savedBanner("Saved")
      }
    }
    el.addEventListener("input", save)
    el.addEventListener("change", save)
  })

  // Restore persisted switches and choice radios on Settings.
  document.querySelectorAll("[data-persist-switch]").forEach((btn) => {
    const key = btn.getAttribute("data-persist-switch")
    const prev = key ? store.get(key) : null
    if (prev === "true" || prev === "false") {
      btn.setAttribute("aria-checked", prev)
      const lbl = btn.querySelector("[data-switch-label]")
      if (lbl) lbl.textContent = prev === "true" ? "On" : "Off"
    }
  })

  document.querySelectorAll("[data-persist-choice]").forEach((group) => {
    const key = group.getAttribute("data-persist-choice")
    const prev = key ? store.get(key) : null
    if (prev !== null) {
      group.querySelectorAll("[data-choice-val]").forEach((btn) => {
        btn.setAttribute("aria-checked", btn.getAttribute("data-choice-val") === prev ? "true" : "false")
      })
    }
  })

  // 2. Atlas city inspector (start page).
  const cities = Array.from(document.querySelectorAll("[data-city-id]"))
  if (cities.length) {
    const nameEl = document.querySelector("[data-atlas-name]")
    const descEl = document.querySelector("[data-atlas-desc]")
    cities.forEach((btn) => {
      btn.addEventListener("click", () => {
        cities.forEach((b) => b.setAttribute("aria-pressed", b === btn ? "true" : "false"))
        if (nameEl) nameEl.textContent = btn.getAttribute("data-city-name") || ""
        if (descEl) descEl.textContent = btn.getAttribute("data-city-note") || ""
      })
    })
  }

  // 3. Inline wish composer (start page).
  const wishForm = document.querySelector("[data-wish-form]")
  if (wishForm) {
    const input = wishForm.querySelector("input[name='wish']")
    const log = document.querySelector("[data-wish-log]")
    wishForm.addEventListener("submit", (ev) => {
      ev.preventDefault()
      if (!(input instanceof HTMLInputElement)) return
      const text = input.value.trim()
      if (!text) return
      if (log) {
        const line = document.createElement("p")
        line.className = "ch-wish-item ch-ink-enter"
        line.textContent = `Noted for Lantern (${nowTime()}): ${text}`
        log.prepend(line)
      }
      input.value = ""
      const key = input.getAttribute("data-persist")
      if (key) store.set(key, "")
    })
  }

  // 4. Ship live / Try again buttons.
  document.addEventListener("click", (ev) => {
    const target = ev.target instanceof Element ? ev.target.closest("button") : null
    if (!target) return

    if (target.hasAttribute("data-ship-quest")) {
      const n = target.getAttribute("data-ship-quest")
      target.setAttribute("aria-pressed", "true")
      const span = target.querySelector("span")
      if (span) span.textContent = `Shipping #${n}`
      target.disabled = true
      return
    }

    if (target.hasAttribute("data-retry-quest")) {
      const n = target.getAttribute("data-retry-quest")
      const span = target.querySelector("span")
      if (span) span.textContent = `Retrying #${n}`
      target.disabled = true
      return
    }

    // 5. Open question choices (chat & quest pages).
    if (target.hasAttribute("data-ask-choice")) {
      const choice = target.getAttribute("data-ask-choice") || ""
      const container = target.closest(".ch-ask, .ch-prose")
      if (container) {
        container.querySelectorAll("[data-ask-choice]").forEach((b) => {
          b.setAttribute("aria-pressed", b === target ? "true" : "false")
        })
        const status = container.querySelector("[data-ask-status]")
        if (status) status.textContent = `Chosen: ${choice}. Lantern will continue with this.`
      }
      const stream = document.querySelector("[data-chat-stream]")
      if (stream) {
        appendMessage(stream, "you", "You", choice)
      }
      return
    }

    // 6. Settings switches.
    if (target.hasAttribute("data-setting-switch")) {
      const next = target.getAttribute("aria-checked") === "true" ? "false" : "true"
      target.setAttribute("aria-checked", next)
      const lbl = target.querySelector("[data-switch-label]")
      if (lbl) lbl.textContent = next === "true" ? "On" : "Off"
      const key = target.getAttribute("data-persist-switch")
      if (key) store.set(key, next)
      savedBanner("Saved")
      return
    }

    // 7. Settings choice radios.
    if (target.hasAttribute("data-choice-val")) {
      const group = target.closest("[data-setting-choice]")
      if (!group) return
      const val = target.getAttribute("data-choice-val") || ""
      group.querySelectorAll("[data-choice-val]").forEach((b) => {
        b.setAttribute("aria-checked", b === target ? "true" : "false")
      })
      const key = group.getAttribute("data-persist-choice")
      if (key) store.set(key, val)
      savedBanner("Saved")
      return
    }

    // 8. Teach model rhythm toggle.
    if (target.hasAttribute("data-toggle-use")) {
      const next = target.getAttribute("aria-pressed") !== "true"
      target.setAttribute("aria-pressed", next ? "true" : "false")
      target.textContent = next ? "Use often" : "Only when needed"
      return
    }

    // 9. Remove an example on Teach.
    if (target.hasAttribute("data-remove-example")) {
      const item = target.closest(".ch-example")
      const list = target.closest("[data-examples-list]")
      if (item && list) {
        const jobId = list.getAttribute("data-examples-list")
        item.remove()
        updateExampleCount(jobId, list)
        saveExamples(jobId, list)
      }
      return
    }

    // 10. Replay slow ink on System page.
    if (target.hasAttribute("data-replay-ink")) {
      const demo = document.querySelector("[data-ink-demo]")
      if (demo) {
        demo.classList.remove("ch-ink-enter")
        void demo.getBoundingClientRect()
        demo.classList.add("ch-ink-enter")
      }
      return
    }
  })

  function appendMessage(stream, from, name, text) {
    const art = document.createElement("article")
    art.className = "ch-msg ch-ink-enter"
    art.setAttribute("data-from", from)

    const head = document.createElement("header")
    head.className = "ch-msg-meta"
    const who = document.createElement("span")
    who.className = "ch-msg-who"
    who.textContent = name
    const at = document.createElement("time")
    at.className = "ch-num ch-msg-at"
    at.textContent = nowTime()
    head.append(who, at)

    const body = document.createElement("div")
    body.className = "ch-msg-body"
    const p = document.createElement("p")
    p.className = "ch-msg-text"
    p.textContent = text
    body.append(p)

    art.append(head, body)
    stream.append(art)
  }

  // Chat composer submit.
  const chatForm = document.querySelector("[data-chat-form]")
  if (chatForm) {
    const field = chatForm.querySelector("textarea[name='message']")
    const stream = document.querySelector("[data-chat-stream]")
    chatForm.addEventListener("submit", (ev) => {
      ev.preventDefault()
      if (!(field instanceof HTMLTextAreaElement) || !stream) return
      const text = field.value.trim()
      if (!text) return
      appendMessage(stream, "you", "You", text)
      field.value = ""
      const key = field.getAttribute("data-persist")
      if (key) store.set(key, "")
      field.focus()
    })
  }

  // Board filter tabs.
  const boardTabs = Array.from(document.querySelectorAll("[data-board-filter]"))
  if (boardTabs.length) {
    const groups = Array.from(document.querySelectorAll("[data-group-tone]"))
    const applyFilter = (tone) => {
      boardTabs.forEach((t) => {
        t.setAttribute("aria-selected", t.getAttribute("data-board-filter") === tone ? "true" : "false")
      })
      groups.forEach((g) => {
        const match = tone === "all" || g.getAttribute("data-group-tone") === tone
        g.toggleAttribute("hidden", !match)
      })
    }
    boardTabs.forEach((tab) => {
      tab.addEventListener("click", () => {
        applyFilter(tab.getAttribute("data-board-filter") || "all")
      })
    })
  }

  // Settings live search filter.
  const setSearch = document.querySelector("[data-settings-search]")
  if (setSearch instanceof HTMLInputElement) {
    const rows = Array.from(document.querySelectorAll("[data-setting-row]"))
    const groups = Array.from(document.querySelectorAll("[data-setting-group]"))
    const empty = document.querySelector("[data-settings-empty]")
    const clearBtn = document.querySelector("[data-clear-search]")

    const applySearch = () => {
      const q = setSearch.value.trim().toLowerCase()
      let visible = 0
      rows.forEach((row) => {
        const hay = row.getAttribute("data-search-hay") || ""
        const hit = !q || hay.includes(q)
        row.toggleAttribute("hidden", !hit)
        if (hit) visible++
      })
      groups.forEach((g) => {
        const any = g.querySelector("[data-setting-row]:not([hidden])")
        g.toggleAttribute("hidden", !any)
      })
      if (empty) empty.toggleAttribute("hidden", visible > 0)
    }

    setSearch.addEventListener("input", applySearch)
    if (clearBtn) {
      clearBtn.addEventListener("click", () => {
        setSearch.value = ""
        const key = setSearch.getAttribute("data-persist")
        if (key) store.set(key, "")
        applySearch()
        setSearch.focus()
      })
    }
    applySearch()
  }

  // Teach page: one-field, one-tap example adding (persisted in localStorage).
  function updateExampleCount(jobId, list) {
    if (!jobId) return
    const countEl = document.querySelector(`[data-example-count="${jobId}"]`)
    if (countEl) countEl.textContent = `(${list.querySelectorAll(".ch-example").length})`
  }

  function saveExamples(jobId, list) {
    if (!jobId) return
    const items = Array.from(list.querySelectorAll(".ch-example-text")).map((el) => el.textContent || "")
    store.set(`second:examples:${jobId}`, JSON.stringify(items))
  }

  function buildExampleNode(text, closeSvg) {
    const li = document.createElement("li")
    li.className = "ch-example ch-ink-enter"

    const dash = document.createElement("span")
    dash.className = "ch-example-dash"
    dash.setAttribute("aria-hidden", "true")
    dash.textContent = "—"

    const body = document.createElement("span")
    body.className = "ch-example-text"
    body.textContent = text

    const rm = document.createElement("button")
    rm.type = "button"
    rm.className = "ch-icon-btn"
    rm.setAttribute("data-remove-example", "")
    rm.setAttribute("aria-label", "Remove example")
    if (closeSvg) rm.append(closeSvg.cloneNode(true))
    else rm.textContent = "×"

    li.append(dash, body, rm)
    return li
  }

  const closeIconSample = document.querySelector(".ch-example .ch-icon-btn svg")

  document.querySelectorAll("[data-examples-list]").forEach((list) => {
    const jobId = list.getAttribute("data-examples-list")
    if (!jobId) return
    const saved = store.get(`second:examples:${jobId}`)
    if (!saved) return
    try {
      const items = JSON.parse(saved)
      if (Array.isArray(items)) {
        list.textContent = ""
        items.forEach((text) => {
          if (typeof text === "string" && text.trim()) {
            list.append(buildExampleNode(text, closeIconSample))
          }
        })
        updateExampleCount(jobId, list)
      }
    } catch {
      // Ignore malformed stored examples.
    }
  })

  document.querySelectorAll("[data-example-form]").forEach((form) => {
    const jobId = form.getAttribute("data-example-form")
    const input = form.querySelector("input[type='text']")
    const list = jobId ? document.querySelector(`[data-examples-list="${jobId}"]`) : null
    form.addEventListener("submit", (ev) => {
      ev.preventDefault()
      if (!(input instanceof HTMLInputElement) || !list) return
      const text = input.value.trim()
      if (!text) return

      list.append(buildExampleNode(text, closeIconSample))
      updateExampleCount(jobId, list)
      saveExamples(jobId, list)

      input.value = ""
      const key = input.getAttribute("data-persist")
      if (key) store.set(key, "")
      input.focus()
    })
  })

  // System page: accessible tabs with click + arrow keys.
  document.querySelectorAll("[data-tabs]").forEach((wrap) => {
    const tabs = Array.from(wrap.querySelectorAll("[data-tab-btn]"))
    const panels = Array.from(wrap.querySelectorAll("[data-tab-panel]"))
    const select = (idx, moveFocus) => {
      tabs.forEach((t, i) => {
        const active = i === idx
        t.setAttribute("aria-selected", active ? "true" : "false")
        t.setAttribute("tabindex", active ? "0" : "-1")
        if (active && moveFocus && t instanceof HTMLElement) t.focus()
      })
      panels.forEach((p, i) => {
        p.toggleAttribute("hidden", i !== idx)
      })
    }
    tabs.forEach((t, i) => {
      t.addEventListener("click", () => select(i, false))
      t.addEventListener("keydown", (ev) => {
        if (ev.key === "ArrowRight") {
          ev.preventDefault()
          select((i + 1) % tabs.length, true)
        } else if (ev.key === "ArrowLeft") {
          ev.preventDefault()
          select((i - 1 + tabs.length) % tabs.length, true)
        }
      })
    })
  })

  // System page: accessible dialog (focus enters, traps Tab, Escape closes, focus returns).
  let activeDialog = null
  let returnFocusTo = null

  const getFocusable = (root) =>
    Array.from(
      root.querySelectorAll("button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])"),
    ).filter((el) => el instanceof HTMLElement)

  const closeDialog = () => {
    if (!activeDialog) return
    activeDialog.setAttribute("hidden", "")
    activeDialog = null
    if (returnFocusTo instanceof HTMLElement) {
      returnFocusTo.focus()
      returnFocusTo = null
    }
  }

  document.querySelectorAll("[data-open-dialog]").forEach((trigger) => {
    trigger.addEventListener("click", () => {
      const id = trigger.getAttribute("data-open-dialog")
      const dlg = id ? document.getElementById(id) : null
      if (!dlg) return
      returnFocusTo = trigger
      activeDialog = dlg
      dlg.removeAttribute("hidden")
      const focusables = getFocusable(dlg)
      if (focusables[0]) focusables[0].focus()
    })
  })

  document.addEventListener("click", (ev) => {
    if (!activeDialog) return
    const t = ev.target
    if (t === activeDialog) {
      closeDialog()
      return
    }
    const closeBtn = t instanceof Element ? t.closest("[data-close-dialog]") : null
    if (closeBtn) {
      closeDialog()
      return
    }
    const confirmBtn = t instanceof Element ? t.closest("[data-confirm-dialog]") : null
    if (confirmBtn) {
      const res = document.querySelector("[data-dialog-result]")
      if (res) res.textContent = "Confirmed: quest #41 marked to go live."
      closeDialog()
    }
  })

  document.addEventListener("keydown", (ev) => {
    if (!activeDialog) return
    if (ev.key === "Escape") {
      ev.preventDefault()
      closeDialog()
      return
    }
    if (ev.key === "Tab") {
      const focusables = getFocusable(activeDialog)
      if (!focusables.length) return
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      if (ev.shiftKey && document.activeElement === first) {
        ev.preventDefault()
        last.focus()
      } else if (!ev.shiftKey && document.activeElement === last) {
        ev.preventDefault()
        first.focus()
      }
    }
  })
})()
