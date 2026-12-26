/* War Table interactive controls (zero dependencies, CSP-safe, persists user input). */
(() => {
  const STORE_PREFIX = "wt-first:"

  function save(key, val) {
    try {
      sessionStorage.setItem(STORE_PREFIX + key, val)
    } catch {}
  }

  function load(key) {
    try {
      return sessionStorage.getItem(STORE_PREFIX + key)
    } catch {
      return null
    }
  }

  function nowTime() {
    const d = new Date()
    const hh = String(d.getHours()).padStart(2, "0")
    const mm = String(d.getMinutes()).padStart(2, "0")
    return hh + ":" + mm
  }

  // 1. Persist every typed field so what one wrote is never lost on the page
  for (const el of document.querySelectorAll("[data-persist]")) {
    const key = el.getAttribute("data-persist")
    if (!key) continue
    const saved = load(key)
    if (saved !== null && "value" in el) {
      el.value = saved
    }
    el.addEventListener("input", () => {
      if ("value" in el) save(key, el.value)
    })
  }

  // 2. Start page: Map city selection -> updates Sector Readout
  const cityBtns = Array.from(document.querySelectorAll("[data-city-btn]"))
  const readout = document.querySelector("[data-city-readout]")
  if (cityBtns.length && readout) {
    const rTone = readout.querySelector("[data-readout-tone]")
    const rName = readout.querySelector("[data-readout-name]")
    const rQuests = readout.querySelector("[data-readout-quests]")
    const rNote = readout.querySelector("[data-readout-note]")
    const toneLabels = { you: "YOU", run: "RUN", bad: "STOPPED", wait: "WAIT", done: "LIVE" }

    for (const btn of cityBtns) {
      btn.addEventListener("click", () => {
        for (const other of cityBtns) {
          const on = other === btn
          other.classList.toggle("is-selected", on)
          other.setAttribute("aria-pressed", on ? "true" : "false")
        }
        const tone = btn.getAttribute("data-city-tone") || "wait"
        if (rTone) {
          rTone.className = "wt-tag is-" + tone
          rTone.textContent = toneLabels[tone] || "WAIT"
        }
        if (rName) rName.textContent = btn.getAttribute("data-city-name") || ""
        if (rQuests) rQuests.textContent = btn.getAttribute("data-city-quests") || ""
        if (rNote) rNote.textContent = btn.getAttribute("data-city-note") || ""
      })
    }
  }

  // 3. Start page: Wish form & one-tap Ship / Retry buttons
  const wishForm = document.querySelector("[data-wish-form]")
  const wishLog = document.querySelector("[data-wish-log]")
  if (wishForm && wishLog) {
    const wishInput = wishForm.querySelector("input[name='wish']")
    wishForm.addEventListener("submit", e => {
      e.preventDefault()
      if (!wishInput) return
      const text = wishInput.value.trim()
      if (!text) return
      const row = document.createElement("div")
      row.className = "wt-wish-item"
      row.textContent = "QUEUED " + nowTime() + " · " + text
      wishLog.prepend(row)
      wishInput.value = ""
      save("wish-start", "")
    })
  }

  for (const btn of document.querySelectorAll("[data-ship-btn]")) {
    btn.addEventListener("click", () => {
      const qid = btn.getAttribute("data-ship-btn") || ""
      btn.textContent = "QUEUED " + qid
      btn.classList.remove("wt-btn-gold")
      btn.classList.add("wt-btn-steel")
    })
  }

  for (const btn of document.querySelectorAll("[data-retry-btn]")) {
    btn.addEventListener("click", () => {
      const qid = btn.getAttribute("data-retry-btn") || ""
      btn.textContent = "RETRYING " + qid
      btn.classList.remove("wt-btn-art")
      btn.classList.add("wt-btn-steel")
    })
  }

  // 4. Choice buttons (Start, Chat, Quest) — lock selection and append chat reply if on chat
  const chatStream = document.querySelector("[data-chat-stream]")

  function appendChatMessage(who, role, text) {
    if (!chatStream) return
    const art = document.createElement("article")
    art.className = "wt-msg is-from-you"

    const head = document.createElement("div")
    head.className = "wt-msg-head"

    const nameEl = document.createElement("span")
    nameEl.className = "wt-msg-who"
    nameEl.textContent = who

    const roleEl = document.createElement("span")
    roleEl.className = "wt-msg-role"
    roleEl.textContent = role

    const timeEl = document.createElement("time")
    timeEl.className = "wt-msg-at"
    timeEl.textContent = nowTime()

    head.append(nameEl, roleEl, timeEl)

    const p = document.createElement("p")
    p.className = "wt-msg-text"
    p.textContent = text

    art.append(head, p)
    chatStream.append(art)
  }

  for (const group of document.querySelectorAll("[data-choice-group]")) {
    const btns = Array.from(group.querySelectorAll("[data-choice-btn]"))
    const ack = group.querySelector("[data-choice-ack]") || group.parentElement?.querySelector("[data-choice-ack]")
    for (const btn of btns) {
      btn.addEventListener("click", () => {
        for (const other of btns) {
          other.classList.remove("is-picked", "is-gold")
          other.setAttribute("aria-pressed", "false")
        }
        btn.classList.add("is-picked")
        btn.setAttribute("aria-pressed", "true")
        const label = btn.getAttribute("data-choice-label") || btn.textContent || ""
        if (ack) {
          ack.textContent = "LOCKED IN: " + label
          ack.hidden = false
        }
        if (btn.getAttribute("data-choice-reply") === "1" && label) {
          appendChatMessage("You", "OWNER", "Choice for #42: " + label)
        }
      })
    }
  }

  // 5. Chat page: live message composer
  const chatForm = document.querySelector("[data-chat-form]")
  if (chatForm && chatStream) {
    const chatInput = chatForm.querySelector("input[name='message']")
    chatForm.addEventListener("submit", e => {
      e.preventDefault()
      if (!chatInput) return
      const text = chatInput.value.trim()
      if (!text) return
      appendChatMessage("You", "OWNER", text)
      chatInput.value = ""
      save("chat-draft", "")
      chatInput.focus()
    })
  }

  // 6. Board page: working tone + city filter
  const boardToneBtns = Array.from(document.querySelectorAll("[data-board-tone]"))
  const boardCitySel = document.querySelector("[data-board-city]")
  const boardGroups = Array.from(document.querySelectorAll("[data-board-group]"))
  const boardRows = Array.from(document.querySelectorAll("[data-quest-row]"))
  const boardSummary = document.querySelector("[data-board-summary]")
  const boardEmpty = document.querySelector("[data-board-empty]")

  if (boardToneBtns.length && boardRows.length) {
    let activeTone = "all"
    let activeCity = "all"

    const applyBoardFilter = () => {
      let visibleTotal = 0
      for (const row of boardRows) {
        const toneOk = activeTone === "all" || row.getAttribute("data-tone") === activeTone
        const cityOk = activeCity === "all" || row.getAttribute("data-city") === activeCity
        const show = toneOk && cityOk
        row.hidden = !show
        if (show) visibleTotal += 1
      }
      for (const grp of boardGroups) {
        const rows = Array.from(grp.querySelectorAll("[data-quest-row]"))
        const count = rows.filter(r => !r.hidden).length
        grp.hidden = count === 0
        const cntEl = grp.querySelector("[data-group-count]")
        if (cntEl) cntEl.textContent = String(count)
      }
      if (boardSummary) {
        boardSummary.textContent = "Showing " + visibleTotal + " of " + boardRows.length + " quests"
      }
      if (boardEmpty) {
        boardEmpty.hidden = visibleTotal > 0
      }
    }

    for (const btn of boardToneBtns) {
      btn.addEventListener("click", () => {
        activeTone = btn.getAttribute("data-board-tone") || "all"
        for (const other of boardToneBtns) {
          const on = other === btn
          other.classList.toggle("is-active", on)
          other.setAttribute("aria-pressed", on ? "true" : "false")
        }
        applyBoardFilter()
      })
    }

    if (boardCitySel) {
      boardCitySel.addEventListener("change", () => {
        activeCity = boardCitySel.value || "all"
        applyBoardFilter()
      })
    }
  }

  // 7. Settings page: search, group filter, switches, segmented choices, steppers, live save status
  const setStatus = document.querySelector("[data-set-status]")
  const markSaved = msg => {
    if (setStatus) setStatus.textContent = msg || "SAVED " + nowTime()
  }

  for (const sw of document.querySelectorAll("[data-setting-switch]")) {
    sw.addEventListener("click", () => {
      const next = sw.getAttribute("aria-checked") !== "true"
      sw.setAttribute("aria-checked", next ? "true" : "false")
      sw.classList.toggle("is-on", next)
      const lbl = sw.querySelector("[data-switch-label]")
      if (lbl) lbl.textContent = next ? "ON" : "OFF"
      markSaved("SAVED · " + (next ? "ON" : "OFF"))
    })
  }

  for (const segGroup of document.querySelectorAll("[data-setting-choice]")) {
    const btns = Array.from(segGroup.querySelectorAll("[data-seg-val]"))
    for (const btn of btns) {
      btn.addEventListener("click", () => {
        for (const other of btns) {
          const on = other === btn
          other.classList.toggle("is-active", on)
          other.setAttribute("aria-pressed", on ? "true" : "false")
        }
        markSaved("SAVED · " + (btn.getAttribute("data-seg-val") || ""))
      })
    }
  }

  for (const step of document.querySelectorAll("[data-step-for]")) {
    step.addEventListener("click", () => {
      const targetId = step.getAttribute("data-step-for")
      const dir = Number(step.getAttribute("data-step-dir") || "0")
      const input = targetId ? document.getElementById(targetId) : null
      if (!input || !("value" in input)) return
      const cur = Number(input.value || "0")
      const next = Math.max(1, cur + dir)
      input.value = String(next)
      const persistKey = input.getAttribute("data-persist")
      if (persistKey) save(persistKey, input.value)
      markSaved("SAVED · " + next)
    })
  }

  for (const inp of document.querySelectorAll("[data-setting-input]")) {
    inp.addEventListener("change", () => markSaved("SAVED " + nowTime()))
  }

  const setSearch = document.querySelector("[data-set-search]")
  const setGroupBtns = Array.from(document.querySelectorAll("[data-set-group-btn]"))
  const setRows = Array.from(document.querySelectorAll("[data-set-row]"))
  const setSections = Array.from(document.querySelectorAll("[data-set-section]"))
  const setEmpty = document.querySelector("[data-set-empty]")

  if (setRows.length) {
    let activeGroup = "all"
    const applySetFilter = () => {
      const q = (setSearch && "value" in setSearch ? setSearch.value : "").trim().toLowerCase()
      let shown = 0
      for (const row of setRows) {
        const grpOk = activeGroup === "all" || row.getAttribute("data-set-group") === activeGroup
        const txtOk = !q || (row.getAttribute("data-set-hay") || "").includes(q)
        const ok = grpOk && txtOk
        row.hidden = !ok
        if (ok) shown += 1
      }
      for (const sec of setSections) {
        const rows = Array.from(sec.querySelectorAll("[data-set-row]"))
        sec.hidden = !rows.some(r => !r.hidden)
      }
      if (setEmpty) setEmpty.hidden = shown > 0
    }

    if (setSearch) setSearch.addEventListener("input", applySetFilter)
    for (const btn of setGroupBtns) {
      btn.addEventListener("click", () => {
        activeGroup = btn.getAttribute("data-set-group-btn") || "all"
        for (const other of setGroupBtns) {
          const on = other === btn
          other.classList.toggle("is-active", on)
          other.setAttribute("aria-pressed", on ? "true" : "false")
        }
        applySetFilter()
      })
    }
    applySetFilter()
  }

  // 8. Teach Models page: update primary/backup rules & 1-field 1-tap Add Example
  const teachStatus = document.querySelector("[data-teach-status]")

  function paintJobCard(jobId) {
    const card = document.querySelector('[data-job-card="' + jobId + '"]')
    const sel = document.querySelector('[data-job-primary="' + jobId + '"]')
    if (!card || !sel) return false
    const isOften = sel.value === "deepseek"
    card.classList.toggle("is-often", isOften)
    card.classList.toggle("is-needed", !isOften)
    const badge = card.querySelector("[data-job-cadence]")
    if (badge) {
      badge.className = "wt-cost-badge " + (isOften ? "is-cost-low" : "is-cost-high")
      badge.textContent = isOften ? "OFTEN · LOW COST" : "ONLY WHEN NEEDED"
    }
    return true
  }

  function updateJobCard(jobId) {
    if (paintJobCard(jobId) && teachStatus) teachStatus.textContent = "RULE UPDATED " + nowTime()
  }

  for (const sel of document.querySelectorAll("[data-job-primary], [data-job-backup]")) {
    const id = sel.getAttribute("data-job-primary") || sel.getAttribute("data-job-backup")
    if (!id) continue
    const key = "job-" + id + (sel.hasAttribute("data-job-primary") ? "-primary" : "-backup")
    const saved = load(key)
    if (saved !== null && Array.from(sel.options).some(o => o.value === saved)) {
      sel.value = saved
      paintJobCard(id)
    }
    sel.addEventListener("change", () => {
      save(key, sel.value)
      updateJobCard(id)
    })
  }

  function renumberExamples(jobId, list) {
    const items = Array.from(list.querySelectorAll(".wt-ex-item"))
    items.forEach((li, i) => {
      const idxEl = li.querySelector(".wt-ex-idx")
      if (idxEl) idxEl.textContent = String(i + 1).padStart(2, "0")
    })
    const cnt = document.querySelector('[data-ex-count="' + jobId + '"]')
    if (cnt) cnt.textContent = String(items.length)
  }

  // Only the examples one added are kept; the built-in ones come with the page.
  function saveAdded(jobId, list) {
    const texts = Array.from(list.querySelectorAll("li[data-added] .wt-ex-txt")).map(el => el.textContent || "")
    save("added-ex-" + jobId, JSON.stringify(texts))
  }

  function appendExample(jobId, list, text) {
    const li = document.createElement("li")
    li.className = "wt-ex-item"
    li.setAttribute("data-added", "")

    const idx = document.createElement("span")
    idx.className = "wt-ex-idx"

    const txt = document.createElement("span")
    txt.className = "wt-ex-txt"
    txt.textContent = text

    const del = document.createElement("button")
    del.type = "button"
    del.className = "wt-ex-del"
    del.setAttribute("aria-label", "Remove example")
    del.textContent = "×"
    del.addEventListener("click", () => {
      li.remove()
      renumberExamples(jobId, list)
      saveAdded(jobId, list)
    })

    li.append(idx, txt, del)
    list.append(li)
    renumberExamples(jobId, list)
  }

  for (const form of document.querySelectorAll("[data-ex-form]")) {
    const jobId = form.getAttribute("data-ex-form")
    if (!jobId) continue
    const list = document.querySelector('[data-ex-list="' + jobId + '"]')
    const input = form.querySelector("input")
    if (!list || !input) continue

    try {
      const prior = JSON.parse(load("added-ex-" + jobId) || "[]")
      if (Array.isArray(prior)) {
        for (const item of prior) {
          if (typeof item === "string" && item.trim()) appendExample(jobId, list, item)
        }
      }
    } catch {
      // Ignore malformed stored examples.
    }

    form.addEventListener("submit", e => {
      e.preventDefault()
      const text = input.value.trim()
      if (!text) return

      appendExample(jobId, list, text)
      saveAdded(jobId, list)
      input.value = ""
      save("ex-" + jobId, "")
      if (teachStatus) teachStatus.textContent = "EXAMPLE ADDED " + nowTime()
    })
  }

  // 9. System page: Accessible ARIA Tabs (click + arrow keys)
  for (const root of document.querySelectorAll("[data-tabs]")) {
    const tabs = Array.from(root.querySelectorAll('[role="tab"]'))
    const panels = Array.from(root.querySelectorAll('[role="tabpanel"]'))
    const activate = idx => {
      tabs.forEach((tab, i) => {
        const on = i === idx
        tab.classList.toggle("is-active", on)
        tab.setAttribute("aria-selected", on ? "true" : "false")
        tab.setAttribute("tabindex", on ? "0" : "-1")
      })
      panels.forEach((panel, i) => {
        panel.hidden = i !== idx
      })
    }
    tabs.forEach((tab, idx) => {
      tab.addEventListener("click", () => activate(idx))
      tab.addEventListener("keydown", e => {
        if (e.key === "ArrowRight") {
          e.preventDefault()
          const next = (idx + 1) % tabs.length
          activate(next)
          tabs[next]?.focus()
        } else if (e.key === "ArrowLeft") {
          e.preventDefault()
          const prev = (idx - 1 + tabs.length) % tabs.length
          activate(prev)
          tabs[prev]?.focus()
        } else if (e.key === "Home") {
          e.preventDefault()
          activate(0)
          tabs[0]?.focus()
        } else if (e.key === "End") {
          e.preventDefault()
          activate(tabs.length - 1)
          tabs[tabs.length - 1]?.focus()
        }
      })
    })
  }

  // 10. System page: Mechanical Snap Demo
  const snapTrigger = document.querySelector("[data-snap-trigger]")
  const snapTarget = document.querySelector("[data-snap-target]")
  if (snapTrigger && snapTarget) {
    snapTrigger.addEventListener("click", () => {
      snapTarget.classList.toggle("is-snapped")
    })
  }

  // 11. System page: Accessible Dialog (focus moves in, traps Tab, Escape closes, returns focus)
  let activeDialog = null
  let dialogOpener = null

  function focusables(container) {
    return Array.from(
      container.querySelectorAll('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'),
    )
  }

  function closeDialog() {
    if (!activeDialog) return
    activeDialog.hidden = true
    const back = dialogOpener
    activeDialog = null
    dialogOpener = null
    if (back && typeof back.focus === "function") back.focus()
  }

  for (const opener of document.querySelectorAll("[data-dialog-open]")) {
    opener.addEventListener("click", () => {
      const id = opener.getAttribute("data-dialog-open")
      const dlg = id ? document.getElementById(id) : null
      if (!dlg) return
      dialogOpener = opener
      activeDialog = dlg
      dlg.hidden = false
      const items = focusables(dlg)
      if (items[0]) items[0].focus()
    })
  }

  for (const closer of document.querySelectorAll("[data-dialog-close]")) {
    closer.addEventListener("click", closeDialog)
  }

  for (const confirmBtn of document.querySelectorAll("[data-dialog-confirm]")) {
    confirmBtn.addEventListener("click", () => {
      if (dialogOpener) {
        dialogOpener.textContent = "SHIPPED #41"
      }
      closeDialog()
    })
  }

  document.addEventListener("click", e => {
    if (activeDialog && e.target === activeDialog) {
      closeDialog()
    }
  })

  document.addEventListener("keydown", e => {
    if (!activeDialog) return
    if (e.key === "Escape") {
      e.preventDefault()
      closeDialog()
      return
    }
    if (e.key === "Tab") {
      const items = focusables(activeDialog)
      if (!items.length) return
      const first = items[0]
      const last = items[items.length - 1]
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        first.focus()
      }
    }
  })
})()
