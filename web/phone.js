// Phone and installed-app behaviors: Web Share API, share_target draft handoff, 2-button configurable swipe actions,
// touch multi-select bar, pull-to-refresh, streaming haptics (<= 320 ms), long-press link/file sheets, camera capture,
// voice dictation & read-aloud bar, QR scanner, external editor URI, paste-as-plain-text, file drag-out & copy,
// folder drop, popout windows, system-wake & low-power mode, and window zoom.
(() => {
  const byId = id => document.getElementById(id)
  const $ = (css, root = document) => root.querySelector(css)
  const $$ = (css, root = document) => [...root.querySelectorAll(css)]

  function toast(text, bad) {
    const box = document.createElement('div')
    box.className = bad ? 'toast bad' : 'toast'
    box.textContent = text
    byId('toasts')?.append(box)
  }

  // --- Haptics (default off; streaming throttled to >= 320 ms) ---

  const STREAM_HAPTIC_MS = 320
  let lastStreamTick = 0
  let lastStreamId = ''
  let lastStreamLen = 0
  let streamSeeded = false

  function hapticsOn() { return document.body?.dataset.haptics === 'on' }
  function haptic(ms = 8, kind = 'action') {
    if (!hapticsOn()) return false
    window.dispatchEvent(new CustomEvent('noe-haptic', { detail: { ms, kind } }))
    if (navigator.userActivation?.hasBeenActive) { try { navigator.vibrate?.(ms) } catch {} }
    return true
  }

  // Hook copyText for haptic feedback when haptics are enabled.
  const origCopy = window.noe?.copyText
  if (origCopy) {
    window.noe.copyText = async text => {
      haptic(10, 'copy')
      return origCopy(text)
    }
  }

  function watchStreamHaptics(root, later) {
    const turns = root.querySelector('#turns')
    if (!turns) return
    streamSeeded = false
    lastStreamId = ''
    lastStreamLen = 0
    const check = () => {
      const live = turns.querySelector('article.live:last-of-type')
      if (!live) { streamSeeded = true; lastStreamId = ''; lastStreamLen = 0; return }
      const id = live.id || 'live', len = (live.textContent || '').length
      if (!streamSeeded) { streamSeeded = true; lastStreamId = id; lastStreamLen = len; return }
      const now = Date.now()
      if (id !== lastStreamId) {
        lastStreamId = id; lastStreamLen = len; lastStreamTick = now
        haptic(6, 'stream')
      } else if (len > lastStreamLen && now - lastStreamTick >= STREAM_HAPTIC_MS) {
        lastStreamLen = len; lastStreamTick = now
        haptic(6, 'stream')
      }
    }
    const obs = new MutationObserver(check)
    obs.observe(turns, { childList: true, subtree: true, characterData: true })
    later.push(() => obs.disconnect())
    check()
  }

  // --- Live updates of phone settings body attributes ---

  document.addEventListener('change', e => {
    const form = e.target.closest?.('form')
    if (!form || location.pathname !== '/settings/phone') return
    const b = document.body?.dataset
    if (!b) return
    if (form.elements.nav_style) b.navStyle = form.elements.nav_style.value
    if (form.elements.rail) b.rail = form.elements.rail.checked ? 'on' : ''
    if (form.elements.haptics) b.haptics = form.elements.haptics.checked ? 'on' : ''
    if (form.elements.text_size) b.textSize = form.elements.text_size.value
    if (form.elements.code_size) b.codeSize = form.elements.code_size.value
    if (form.elements.word_break) b.wordBreak = form.elements.word_break.value
    if (form.elements.system_accent) b.systemAccent = form.elements.system_accent.checked ? 'on' : ''
    if (form.elements.enter_sends) b.enterSends = form.elements.enter_sends.value
    if (form.elements.voice_rate) b.voiceRate = form.elements.voice_rate.value
    if (form.elements.swipe_l1 && form.elements.swipe_l2) b.swipeLeft = `${form.elements.swipe_l1.value},${form.elements.swipe_l2.value}`
    if (form.elements.swipe_r1 && form.elements.swipe_r2) b.swipeRight = `${form.elements.swipe_r1.value},${form.elements.swipe_r2.value}`
    if (form.elements.popout) b.popout = form.elements.popout.checked ? 'on' : ''
    if (form.elements.low_power) b.lowPower = form.elements.low_power.checked ? 'on' : ''
    if (form.elements.editor) b.editor = form.elements.editor.value
    if (form.elements.ssh_host) b.editorHost = form.elements.ssh_host.value.trim()
  })

  // --- Sharing out (navigator.share with clipboard fallback) ---

  async function share({ title = 'Noe', text = '', url = '', fileUrl = '', fileName = '' } = {}) {
    haptic(8, 'share')
    try {
      if (fileUrl && navigator.share && navigator.canShare) {
        const res = await fetch(fileUrl)
        if (res.ok) {
          const blob = await res.blob()
          const file = new File([blob], fileName || 'file', { type: blob.type || 'application/octet-stream' })
          if (navigator.canShare({ files: [file] })) {
            await navigator.share({ title, text, files: [file] })
            return true
          }
        }
      }
      if (navigator.share) {
        const data = { title }
        if (text) data.text = text
        if (url) data.url = url
        await navigator.share(data)
        return true
      }
    } catch (e) {
      if (e?.name === 'AbortError') return false
    }
    const fallback = url || text || location.href
    if (window.noe?.copyText) await window.noe.copyText(fallback)
    else {
      try { await navigator.clipboard.writeText(fallback); toast('Copied.') } catch { toast('Could not share or copy.', true) }
    }
    return false
  }

  // --- Share into Noe (/share) ---

  async function uploadSharedFiles(form) {
    const rows = [...form.querySelectorAll('.share-file-row[data-share-file]')]
    if (!rows.length) return []
    const files = []
    for (const row of rows) {
      const res = await fetch(row.dataset.shareFile)
      if (!res.ok) throw Error(`Could not read ${row.dataset.shareName}`)
      const blob = await res.blob()
      files.push(new File([blob], row.dataset.shareName, { type: row.dataset.shareMime || blob.type }))
    }
    const meta = new URLSearchParams()
    meta.set('bot', form.elements.bot?.value ?? '')
    meta.set('project', form.elements.project?.value ?? '')
    meta.set('model', form.elements.model?.value ?? '')
    meta.set('files', JSON.stringify(files.map(f => ({ name: f.name, mime: f.type, size: f.size }))))
    const ans = await fetch('/attach/new', { method: 'POST', body: meta })
    if (!ans.ok) throw Error('Noe could not accept the files.')
    const { error, ids } = JSON.parse(await ans.text())
    if (error) throw Error(error)
    for (let i = 0; i < files.length; i++) {
      if (typeof noePut === 'function') await noePut(`/put/f/${ids[i]}?path=`, files[i], false, () => {}, undefined)
    }
    return ids
  }

  function initSharePage(root) {
    const form = root.querySelector('#share-form')
    if (!form) return
    const err = form.querySelector('#share-error')
    form.addEventListener('submit', async e => {
      const rows = form.querySelectorAll('.share-file-row[data-share-file]')
      if (!rows.length || form.querySelector('input[name="file"]')) return
      e.preventDefault()
      e.stopImmediatePropagation()
      err.textContent = ''
      try {
        const ids = await uploadSharedFiles(form)
        for (const id of ids) {
          const inp = document.createElement('input')
          inp.type = 'hidden'
          inp.name = 'file'
          inp.value = id
          form.append(inp)
        }
        form.requestSubmit()
      } catch (ex) {
        err.textContent = ex.message || 'Could not upload shared files. Try Retry files.'
      }
    }, true)
  }

  function shareToDraft() {
    const form = byId('share-form')
    if (!form) return
    const project = form.elements.project?.value ?? ''
    const text = form.elements.text?.value ?? ''
    localStorage.setItem(`draft::${project}`, text)
    window.noe?.visit(project ? `/p/${project}` : '/')
  }

  async function shareRetry() {
    const form = byId('share-form')
    if (!form) return
    const err = form.querySelector('#share-error')
    err.textContent = ''
    try {
      const ids = await uploadSharedFiles(form)
      for (const old of form.querySelectorAll('input[name="file"]')) old.remove()
      for (const id of ids) {
        const inp = document.createElement('input')
        inp.type = 'hidden'
        inp.name = 'file'
        inp.value = id
        form.append(inp)
      }
      toast(ids.length ? `${ids.length} file${ids.length === 1 ? '' : 's'} ready.` : 'Nothing to retry.')
    } catch (ex) {
      err.textContent = ex.message || 'Could not upload shared files.'
    }
  }

  // --- Configurable 2-button swipe actions on thread rows (partial swipe shows 2 buttons; full swipe runs 1st) ---

  const SWIPE_META = {
    settle: { label: 'Settle', tone: 'good' },
    snooze: { label: 'Snooze', tone: 'violet' },
    pin: { label: 'Pin', tone: 'blue' },
    archive: { label: 'Archive', tone: 'slate' },
    copy: { label: 'Copy', tone: 'sky' },
    unread: { label: 'Unread', tone: 'blue' },
    delete: { label: 'Delete', tone: 'bad' },
  }

  function swipeActionsFor(dir) {
    const raw = (dir === 'left' ? document.body?.dataset.swipeLeft : document.body?.dataset.swipeRight) || (dir === 'left' ? 'settle,archive' : 'snooze,pin')
    return raw.split(',').map(s => s.trim()).filter(s => s && s !== 'none' && SWIPE_META[s])
  }

  function runSwipeAction(action, row) {
    const id = row.dataset.thread
    if (!id) return
    haptic(12, 'swipe')
    if (action === 'copy') return void window.noe?.copyText?.(location.origin + '/t/' + id)
    if (action === 'delete') return void window.noe?.post?.('/threads/delete', window.noe.side.fieldsFor([id]))
    if (action === 'snooze') {
      const fields = window.noe.side.fieldsFor([id])
      fields.set('zone', Intl.DateTimeFormat().resolvedOptions().timeZone)
      return void window.noe.menu(`/menu/t/${id}/snooze`, row, fields)
    }
    let verb = action
    if (action === 'settle') verb = row.dataset.part === 'settled' ? 'open' : 'settle'
    else if (action === 'pin') verb = row.dataset.part === 'pinned' ? 'unpin' : 'pin'
    else if (action === 'unread') {
      const isNew = ['New answer', 'Woke from snooze'].includes(row.querySelector('.dot')?.title)
      verb = isNew ? 'read' : 'unread'
    }
    window.noe?.side?.act?.(verb, [id])
  }

  let openSwipeRow = null
  function closeSwipe(row = openSwipeRow) {
    if (!row) return
    const link = $('a.row', row)
    if (link) link.style.translate = ''
    delete row.dataset.swipe
    row.removeAttribute('data-far')
    row.querySelector('.swipe-tray')?.remove()
    if (openSwipeRow === row) openSwipeRow = null
  }

  function buildTray(row, dir, actions) {
    row.querySelector('.swipe-tray')?.remove()
    if (!actions.length) return
    const tray = document.createElement('div')
    tray.className = 'swipe-tray ' + dir
    for (const act of actions) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'swipe-btn tone-' + SWIPE_META[act].tone
      btn.dataset.c = 'swipe.act'
      btn.dataset.swipeAct = act
      btn.textContent = act === 'settle' && row.dataset.part === 'settled' ? 'Reopen' : act === 'pin' && row.dataset.part === 'pinned' ? 'Unpin' : SWIPE_META[act].label
      btn.onclick = e => { e.preventDefault(); e.stopPropagation(); closeSwipe(row); runSwipeAction(act, row) }
      tray.append(btn)
    }
    row.prepend(tray)
  }

  let sw = null, swipeJustRan = false
  addEventListener('pointerdown', e => {
    if (e.target.closest?.('.swipe-tray')) return
    if (openSwipeRow && !openSwipeRow.contains(e.target)) closeSwipe()
    if (e.pointerType !== 'touch') return
    const row = e.target.closest?.('#side-list .side-line[data-thread]')
    if (!row || selectMode) return
    sw = { row, x: e.clientX, y: e.clientY, dx: 0, on: false, dir: '', far: false }
  }, { passive: true })

  addEventListener('pointermove', e => {
    if (!sw || e.pointerType !== 'touch') return
    const dx = e.clientX - sw.x, dy = e.clientY - sw.y
    if (!sw.on) {
      if (Math.abs(dy) > 14 && Math.abs(dy) > Math.abs(dx)) { sw = null; return }
      if (Math.abs(dx) < 12) return
      sw.on = true
      if (openSwipeRow && openSwipeRow !== sw.row) closeSwipe()
      sw.row.setPointerCapture?.(e.pointerId)
    }
    const dir = dx < 0 ? 'left' : 'right'
    const actions = swipeActionsFor(dir)
    if (!actions.length) return
    if (sw.dir !== dir) {
      sw.dir = dir
      buildTray(sw.row, dir, actions)
    }
    sw.dx = Math.max(-164, Math.min(164, dx))
    sw.row.dataset.swipe = dir
    const far = Math.abs(sw.dx) >= 104
    if (far && !sw.far) haptic(8, 'swipe-threshold')
    sw.far = far
    sw.row.toggleAttribute('data-far', far)
    const link = $('a.row', sw.row)
    if (link) link.style.translate = `${sw.dx}px`
  }, { passive: true })

  const endSwipe = e => {
    if (!sw) return
    const cur = sw
    sw = null
    if (!cur.on) return
    swipeJustRan = true
    const actions = swipeActionsFor(cur.dir)
    if (e.type === 'pointerup' && Math.abs(cur.dx) >= 104 && actions[0]) {
      closeSwipe(cur.row)
      runSwipeAction(actions[0], cur.row)
    } else if (e.type === 'pointerup' && Math.abs(cur.dx) >= 44 && actions.length) {
      const snap = cur.dir === 'left' ? -(actions.length * 68) : (actions.length * 68)
      const link = $('a.row', cur.row)
      if (link) link.style.translate = `${snap}px`
      cur.row.removeAttribute('data-far')
      openSwipeRow = cur.row
    } else {
      closeSwipe(cur.row)
    }
  }
  addEventListener('pointerup', endSwipe)
  addEventListener('pointercancel', endSwipe)
  addEventListener('click', e => {
    if (swipeJustRan && e.target.closest?.('#side-list') && !e.target.closest?.('.swipe-tray')) {
      swipeJustRan = false
      e.preventDefault()
      e.stopPropagation()
    }
  }, true)

  // --- Multi-select mode & selection action bar ---

  let selectMode = false
  function renderMultiBar() {
    const bar = byId('multi-bar')
    if (!bar) return
    const ids = window.noe?.side?.picked?.() ?? []
    const show = selectMode || ids.length > 0
    bar.hidden = !show
    document.getElementById('side')?.classList.toggle('selecting', selectMode)
    if (!show) return
    const n = ids.length
    bar.innerHTML = ''
    const count = document.createElement('span')
    count.className = 'multi-count small'
    count.textContent = n ? `${n} selected` : 'Tap threads to select'
    const row = document.createElement('div')
    row.className = 'multi-actions'
    const mk = (c, label, fn, danger) => {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = danger ? 'btn danger' : 'btn'
      b.dataset.c = c
      b.disabled = !n && c !== 'multi.cancel'
      b.textContent = label
      b.onclick = () => { haptic(8, 'multi'); fn() }
      return b
    }
    row.append(
      mk('multi.settle', 'Settle', async () => { await window.noe.side.act('settle', ids); setSelectMode(false) }),
      mk('multi.snooze', 'Snooze', () => {
        const fields = window.noe.side.fieldsFor(ids)
        fields.set('zone', Intl.DateTimeFormat().resolvedOptions().timeZone)
        window.noe.menu(`/menu/t/${ids[0]}/snooze`, bar, fields)
      }),
      mk('multi.archive', 'Archive', async () => { await window.noe.side.act('archive', ids); setSelectMode(false) }),
      mk('multi.delete', 'Delete', async () => { await window.noe.post('/threads/delete', window.noe.side.fieldsFor(ids)); setSelectMode(false) }, true),
      mk('multi.cancel', 'Done', () => setSelectMode(false)),
    )
    bar.append(count, row)
  }

  function setSelectMode(on) {
    selectMode = !!on
    if (!selectMode) window.noe?.side?.selectNone?.()
    renderMultiBar()
  }

  function toggleSelect() { setSelectMode(!selectMode) }
  function selectThread(id) {
    selectMode = true
    window.noe?.side?.select?.([id])
    renderMultiBar()
  }

  addEventListener('click', e => {
    if (!selectMode) return
    const row = e.target.closest?.('#side-list .side-line[data-thread]')
    if (!row || e.target.closest('.side-do, input')) return
    e.preventDefault()
    e.stopPropagation()
    haptic(6, 'select')
    window.noe?.side?.togglePicked?.(row.dataset.thread)
    renderMultiBar()
  }, true)

  if (byId('side')) {
    new MutationObserver(renderMultiBar).observe(byId('side'), { subtree: true, attributes: true, attributeFilter: ['class'] })
  }

  // --- Long-press preview for links inside `.md` and file rows (`data-path`) ---

  document.addEventListener('noe-menu', e => {
    const row = e.target.closest?.('[data-menu^="/menu/file/"]')
    if (row?.dataset.path) e.detail.fields.set('path', row.dataset.path)
  })

  let linkTimer = null, linkSwallow = false
  addEventListener('pointerdown', e => {
    linkSwallow = false
    if (e.pointerType !== 'touch') return
    const link = e.target.closest?.('.md a[href]')
    if (!link) return
    const x = e.clientX, y = e.clientY
    linkTimer = setTimeout(() => {
      linkSwallow = true
      haptic(10, 'longpress')
      const box = byId('context-menu')
      if (!box) return
      const href = link.href
      box.innerHTML = ''
      const form = document.createElement('form')
      form.id = 'context-lines'
      form.className = 'context-lines'
      const title = document.createElement('div')
      title.className = 'context-title'
      title.textContent = href
      const mk = (c, label, fn) => {
        const b = document.createElement('button')
        b.type = 'button'; b.className = 'item'; b.role = 'menuitem'; b.dataset.c = c
        b.textContent = label
        b.onclick = () => { box.hidePopover(); fn() }
        return b
      }
      form.append(
        title,
        mk('link.open', 'Open link', () => window.open(href, '_blank', 'noopener,noreferrer')),
        mk('link.copy', 'Copy link', () => window.noe?.copyText?.(href)),
        mk('link.share', 'Share link', () => share({ title: link.textContent || href, url: href })),
      )
      box.append(form)
      box.style.setProperty('--x', Math.max(8, Math.min(x, innerWidth - 240)) + 'px')
      box.style.setProperty('--y', Math.max(8, Math.min(y, innerHeight - 180)) + 'px')
      box.showPopover()
    }, 480)
  }, true)
  for (const t of ['pointermove', 'pointerup', 'pointercancel']) {
    addEventListener(t, () => { clearTimeout(linkTimer); linkTimer = null }, { capture: true, passive: true })
  }
  addEventListener('click', e => {
    if (linkSwallow && e.target.closest?.('.md a[href]')) { linkSwallow = false; e.preventDefault(); e.stopPropagation() }
  }, true)

  // --- Pull to refresh on touch screens ---

  let pull = null
  function pullBox() {
    let el = byId('pull-refresh')
    if (!el) {
      el = document.createElement('div')
      el.id = 'pull-refresh'
      el.className = 'pull-refresh'
      el.setAttribute('role', 'status')
      el.hidden = true
      document.body.append(el)
    }
    return el
  }
  addEventListener('touchstart', e => {
    if (e.touches.length !== 1) return
    const scroller = e.target.closest?.('#main .scroll, #side-list')
    if (!scroller || scroller.scrollTop > 0) return
    pull = { scroller, y: e.touches[0].clientY, x: e.touches[0].clientX, dy: 0 }
  }, { passive: true })
  addEventListener('touchmove', e => {
    if (!pull || e.touches.length !== 1) return
    if (pull.scroller.scrollTop > 0) { pull = null; pullBox().hidden = true; return }
    const dy = e.touches[0].clientY - pull.y
    const dx = Math.abs(e.touches[0].clientX - pull.x)
    if (dy <= 14 || dx > dy) return
    e.preventDefault()
    pull.dy = Math.min(120, dy)
    const box = pullBox()
    box.hidden = false
    box.textContent = pull.dy >= 64 ? 'Release to refresh' : 'Pull to refresh'
    box.style.transform = `translateY(${Math.min(48, pull.dy / 2)}px)`
  }, { passive: false })
  const endPull = async e => {
    if (!pull) return
    const dy = pull.dy
    pull = null
    const box = pullBox()
    if (e.type === 'touchend' && dy >= 64) {
      haptic(10, 'refresh')
      box.textContent = 'Refreshing…'
      await fetch('/phone/refresh', { method: 'POST', body: new URLSearchParams() }).then(r => r.text()).catch(() => {})
      window.noe?.visit?.(location.href)
      setTimeout(() => { box.hidden = true; box.style.transform = '' }, 400)
    } else {
      box.hidden = true
      box.style.transform = ''
    }
  }
  addEventListener('touchend', endPull)
  addEventListener('touchcancel', endPull)

  // --- Camera input in composer ---

  function initComposerExtras(root) {
    const cam = root.querySelector('#camera-attach'), form = root.querySelector('#composer')
    if (cam && form && !cam._bound) {
      cam._bound = true
      cam.onchange = e => {
        const files = e.target.files
        if (files?.length) {
          if (typeof form.attachFiles === 'function') form.attachFiles(files)
          else {
            const pick = form.querySelector('#attach')
            if (pick?.onchange) pick.onchange({ target: { files, value: '' } })
          }
        }
        e.target.value = ''
      }
    }
  }

  // --- Hardware keyboard Return sends vs new line + Paste as plain text (mod+shift+v) ---

  addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing) {
      const area = e.target.closest?.('#composer [name=text]')
      if (area && document.body?.dataset.enterSends === 'newline') {
        e.preventDefault()
        e.stopImmediatePropagation()
        area.setRangeText('\n', area.selectionStart, area.selectionEnd, 'end')
        area.dispatchEvent(new Event('input', { bubbles: true }))
      }
    }
  }, true)

  async function pastePlain() {
    const area = document.querySelector('#composer [name=text]')
    if (!area) return false
    try {
      const text = await navigator.clipboard.readText()
      if (!text) return true
      area.focus()
      area.setRangeText(text, area.selectionStart, area.selectionEnd, 'end')
      area.dispatchEvent(new Event('input', { bubbles: true }))
      toast('Pasted as plain text.')
      return true
    } catch {
      toast('Clipboard access was blocked by the browser.', true)
      return false
    }
  }
  if (window.noe?.commands) window.noe.commands.pastePlain = pastePlain

  // --- Voice dictation & Read aloud bar + Microphone enumeration ---

  let activeRec = null
  function dictate(btn) {
    const area = document.querySelector('#composer [name=text]')
    if (!area) return toast('Open a thread or Home to dictate.', true)
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition
    if (!SR) return toast('This browser has no built-in speech recognition. Use the microphone key on your keyboard.', true)
    if (activeRec) { activeRec.stop(); activeRec = null; btn?.classList.remove('active'); return }
    const rec = new SR()
    rec.lang = navigator.language || 'en-US'
    rec.interimResults = false
    rec.onresult = e => {
      let text = [...e.results].map(r => r[0]?.transcript || '').join(' ').trim()
      const words = (area.form?.dataset.dictionary || '').split('\n').map(w => w.trim()).filter(Boolean)
      for (const word of words) {
        const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        text = text.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'giu'), () => word)
      }
      if (text) {
        const sep = area.value && !/\s$/.test(area.value) ? ' ' : ''
        area.setRangeText(sep + text, area.selectionStart, area.selectionEnd, 'end')
        area.dispatchEvent(new Event('input', { bubbles: true }))
      }
    }
    rec.onend = () => { activeRec = null; btn?.classList.remove('active') }
    rec.onerror = () => { activeRec = null; btn?.classList.remove('active'); toast('Dictation stopped.', true) }
    activeRec = rec
    btn?.classList.add('active')
    rec.start()
  }

  let speakText = '', speakPaused = false
  function speak(text) {
    const bar = byId('voice-bar')
    if (!bar) return
    speakText = (text || '').trim()
    if (!speakText) return
    const rate = Number(document.body?.dataset.voiceRate) || 1
    bar.hidden = false
    bar.innerHTML = ''
    const label = document.createElement('span')
    label.className = 'grow small'
    label.textContent = 'Reading aloud'
    const playBtn = document.createElement('button')
    playBtn.type = 'button'; playBtn.className = 'btn ghost'; playBtn.dataset.c = 'voice.toggle'; playBtn.textContent = 'Pause'
    const speedSel = document.createElement('select')
    speedSel.className = 'quiet'; speedSel.dataset.c = 'voice.speed'; speedSel.setAttribute('aria-label', 'Reading speed')
    for (const r of ['0.75', '1', '1.25', '1.5', '2']) {
      const o = new Option(r + '×', r, false, Number(r) === rate)
      speedSel.add(o)
    }
    const stopBtn = document.createElement('button')
    stopBtn.type = 'button'; stopBtn.className = 'btn ghost'; stopBtn.dataset.c = 'voice.stop'; stopBtn.textContent = 'Stop'

    const startUtter = r => {
      try {
        speechSynthesis?.cancel()
        const u = new SpeechSynthesisUtterance(speakText)
        u.rate = r
        u.onend = () => { bar.hidden = true }
        speechSynthesis?.speak(u)
      } catch {}
    }
    playBtn.onclick = () => {
      speakPaused = !speakPaused
      playBtn.textContent = speakPaused ? 'Play' : 'Pause'
      try { speakPaused ? speechSynthesis?.pause() : speechSynthesis?.resume() } catch {}
    }
    speedSel.onchange = () => {
      document.body.dataset.voiceRate = speedSel.value
      startUtter(Number(speedSel.value) || 1)
    }
    stopBtn.onclick = () => {
      try { speechSynthesis?.cancel() } catch {}
      bar.hidden = true
    }
    bar.append(label, playBtn, speedSel, stopBtn)
    speakPaused = false
    startUtter(rate)
  }

  function cite(text) {
    const area = document.querySelector('#composer [name=text]')
    if (!area) return
    const quoted = text.split('\n').map(l => '> ' + l).join('\n') + '\n\n'
    area.focus()
    area.setRangeText(quoted, area.selectionStart, area.selectionEnd, 'end')
    area.dispatchEvent(new Event('input', { bubbles: true }))
  }

  async function fillMicList(root) {
    const sel = root.querySelector('[data-c="phone.mic"]')
    if (!sel || !navigator.mediaDevices?.enumerateDevices) return
    try {
      const devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput')
      // Sort Bluetooth / CarPlay devices ahead of built-in mics.
      devs.sort((a, b) => (/bluetooth|airpods|carplay|hands-free/i.test(b.label) ? 1 : 0) - (/bluetooth|airpods|carplay|hands-free/i.test(a.label) ? 1 : 0))
      const cur = sel.value
      for (const d of devs) {
        if (!d.deviceId || [...sel.options].some(o => o.value === d.deviceId)) continue
        sel.add(new Option(d.label || `Microphone (${d.deviceId.slice(0, 6)})`, d.deviceId, false, d.deviceId === cur))
      }
    } catch {}
  }

  // --- QR code scanner on /pair ---

  let qrStream = null
  function extractPairCode(raw) {
    const s = (raw || '').trim()
    const m = s.match(/#c=([A-Za-z0-9_-]{4,60})/)
    if (m) return decodeURIComponent(m[1])
    return s.replace(/[^A-Za-z0-9]/g, '').slice(0, 40)
  }

  function applyPairCode(raw) {
    const code = extractPairCode(raw)
    if (!code) return toast('Could not find a pairing code in that link.', true)
    const input = document.querySelector('#pair input[name="code"]')
    if (input) {
      input.value = code
      byId('qr-scanner')?.hidePopover?.()
      stopQrScan()
      input.form?.requestSubmit?.()
    }
  }

  function stopQrScan() {
    if (qrStream) { for (const t of qrStream.getTracks()) t.stop(); qrStream = null }
    const video = byId('qr-video')
    if (video) { video.srcObject = null; video.hidden = true }
  }

  async function startQrScan() {
    const status = byId('qr-status'), video = byId('qr-video')
    if (!navigator.mediaDevices?.getUserMedia) {
      if (status) status.textContent = 'Camera is not available here. Paste the pairing link or code below.'
      return
    }
    try {
      qrStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } })
      if (video) { video.srcObject = qrStream; video.hidden = false; await video.play() }
      if ('BarcodeDetector' in window) {
        const det = new window.BarcodeDetector({ formats: ['qr_code'] })
        if (status) status.textContent = 'Scanning for a QR code…'
        const tick = async () => {
          if (!qrStream || !video?.isConnected) return
          try {
            const found = await det.detect(video)
            if (found[0]?.rawValue) return applyPairCode(found[0].rawValue)
          } catch {}
          requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
      } else if (status) {
        status.textContent = 'Camera active, but this browser has no QR detector. Paste the link below.'
      }
    } catch {
      if (status) status.textContent = 'Could not open the camera. Paste the pairing link or code below.'
    }
  }

  function useQrPaste() {
    const val = byId('qr-paste')?.value || ''
    applyPairCode(val)
  }
  document.addEventListener('toggle', e => { if (e.target.id === 'qr-scanner' && e.newState === 'closed') stopQrScan() }, true)

  // --- File drag-out (DownloadURL), copy file, and folder drop on sidebar ---

  addEventListener('dragstart', e => {
    const row = e.target.closest?.('[data-download-url]')
    if (!row || !e.dataTransfer) return
    const abs = new URL(row.dataset.downloadUrl, location.origin).href
    const name = row.dataset.downloadName || 'file'
    e.dataTransfer.setData('DownloadURL', `application/octet-stream:${name}:${abs}`)
    e.dataTransfer.setData('text/uri-list', abs)
  })

  async function copyFile(rawUrl, name) {
    haptic(8, 'copy')
    try {
      const res = await fetch(rawUrl)
      if (!res.ok) throw Error()
      const blob = await res.blob()
      if (navigator.clipboard?.write && window.ClipboardItem) {
        const type = blob.type && /^image\/png|^text\/plain/.test(blob.type) ? blob.type : 'text/plain'
        const item = type === 'text/plain' ? new Blob([await blob.text()], { type: 'text/plain' }) : blob
        await navigator.clipboard.write([new ClipboardItem({ [type]: item })])
        return toast(`Copied ${name}.`)
      }
    } catch {}
    window.noe?.copyText?.(new URL(rawUrl, location.origin).href)
  }

  // Dropping a folder on the sidebar opens /p?new=<folder>
  addEventListener('drop', e => {
    if (!e.target.closest?.('#side') || e.target.closest?.('.side-line[data-thread]')) return
    const items = [...e.dataTransfer?.items ?? []]
    const dir = items.map(i => i.webkitGetAsEntry?.()).find(en => en?.isDirectory)
    if (!dir) return
    e.preventDefault()
    e.stopPropagation()
    window.noe?.visit?.('/p?new=' + encodeURIComponent(dir.name))
  }, true)

  // --- External editor URI ---

  function openExternal(uri) {
    window.noePhone.lastExternal = uri
    window.dispatchEvent(new CustomEvent('noe-external-editor', { detail: { uri } }))
    const a = document.createElement('a')
    a.href = uri
    a.click()
    toast(`Opening ${uri.split('://')[0]}…`)
  }

  function openEditor(hostName, branch) {
    const ed = document.body?.dataset.editor || 'vscode'
    const host = document.body?.dataset.editorHost || hostName || ''
    const path = branch ? `/${branch}` : '/'
    const uri = ed === 'zed' ? (host ? `zed://ssh/${host}${path}` : `zed://file${path}`)
      : ed === 'jetbrains' ? (host ? `jetbrains://gateway/ssh/environment?h=${host}&p=${path}` : 'jetbrains://gateway')
      : host ? `${ed}://vscode-remote/ssh-remote+${host}${path}` : `${ed}://file${path}`
    openExternal(uri)
  }

  // --- Popout thread window (Labs) ---

  const popoutChannel = 'BroadcastChannel' in window ? new BroadcastChannel('noe-popout') : null
  const popouts = new Map()

  function showPopoutPlaceholder(id) {
    const main = byId('main')
    if (!main || location.pathname !== '/t/' + id) return
    let box = byId('popout-placeholder')
    if (!box) {
      box = document.createElement('div')
      box.id = 'popout-placeholder'
      box.className = 'popout-placeholder card'
      box.innerHTML = '<h2>This thread is open in its own window</h2><p class="muted">Changes stay in sync automatically.</p><div class="line"></div>'
      const line = box.querySelector('.line')
      const focusBtn = document.createElement('button')
      focusBtn.type = 'button'; focusBtn.className = 'btn main'; focusBtn.dataset.c = 'popout.focus'; focusBtn.textContent = 'Focus window'
      focusBtn.onclick = () => { popouts.get(id)?.focus?.(); toast('Focused popout window.') }
      const backBtn = document.createElement('button')
      backBtn.type = 'button'; backBtn.className = 'btn'; backBtn.dataset.c = 'popout.return'; backBtn.textContent = 'Bring back here'
      backBtn.onclick = () => {
        popoutChannel?.postMessage({ type: 'close', id })
        try { popouts.get(id)?.close() } catch {}
        popouts.delete(id)
        box.remove()
        main.classList.remove('is-popped-out')
      }
      line.append(focusBtn, backBtn)
      main.append(box)
    }
    main.classList.add('is-popped-out')
  }

  function popout(id) {
    const url = `/t/${id}?popout=1`
    const win = window.open(url, 'noe-popout-' + id, 'popup,width=900,height=760')
    if (win) popouts.set(id, win)
    showPopoutPlaceholder(id)
  }

  popoutChannel?.addEventListener('message', e => {
    const { type, id } = e.data || {}
    if (type === 'returned' && id) {
      popouts.delete(id)
      byId('popout-placeholder')?.remove()
      byId('main')?.classList.remove('is-popped-out')
    } else if (type === 'close' && document.body?.dataset.popoutWindow === '1' && location.pathname === '/t/' + id) {
      window.close()
    }
  })

  if (document.body?.dataset.popoutWindow === '1') {
    addEventListener('beforeunload', () => {
      const m = location.pathname.match(/^\/t\/([\w-]+)$/)
      if (m) popoutChannel?.postMessage({ type: 'returned', id: m[1] })
    })
  }
  if (window.noe?.commands) {
    window.noe.commands.popout = () => {
      const m = location.pathname.match(/^\/t\/([\w-]+)$/)
      if (!m) return false
      popout(m[1])
      return true
    }
  }

  // --- System wake detection & Low power mode ---

  let lastBeat = Date.now()
  async function onWake(reason) {
    window.dispatchEvent(new CustomEvent('noe-wake', { detail: { reason } }))
    try {
      const res = await fetch('/_noe/livez')
      await res.text()
      if (res.ok) await fetch('/phone/refresh', { method: 'POST', body: new URLSearchParams() }).then(r => r.text()).catch(() => {})
    } catch {}
  }
  addEventListener('online', () => onWake('online'))
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - lastBeat > 15_000) onWake('visible')
    lastBeat = Date.now()
  })
  setInterval(() => {
    const now = Date.now()
    if (now - lastBeat > 20_000) onWake('sleep-resume')
    lastBeat = now
  }, 5000)

  // --- Window zoom (mod+=, mod+-, mod+0 and Settings controls) ---

  function applyZoom(val) {
    const clamped = Math.round(Math.max(0.7, Math.min(1.5, val)) * 100) / 100
    localStorage.setItem('noe-zoom', String(clamped))
    document.documentElement.style.zoom = clamped === 1 ? '' : String(clamped)
    const btn = document.querySelector('[data-c="phone.zoom-reset"]')
    if (btn) btn.textContent = Math.round(clamped * 100) + '%'
    return clamped
  }
  function zoom(delta) {
    const cur = Number(localStorage.getItem('noe-zoom') || '1') || 1
    return applyZoom(delta === 0 ? 1 : cur + delta)
  }
  {
    const saved = Number(localStorage.getItem('noe-zoom') || '1')
    if (saved && saved !== 1) applyZoom(saved)
  }
  addEventListener('keydown', e => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey) return
    if (e.target.closest?.('[data-terminal], .browser-page')) return
    if (e.key === '=' || e.key === '+') { e.preventDefault(); zoom(0.1) }
    else if (e.key === '-') { e.preventDefault(); zoom(-0.1) }
    else if (e.key === '0') { e.preventDefault(); zoom(0) }
  })

  // --- Update active state on bottom phone tabs on SPA navigation ---

  function markPhoneTabs() {
    for (const a of $$('#phone-tabs a.phone-tab')) {
      const to = a.getAttribute('href')
      const on = (to === '/t' && (location.pathname === '/' || location.pathname.startsWith('/t'))) ||
                 (to === '/settings' && location.pathname.startsWith('/settings') && location.pathname !== '/settings/usage') ||
                 (to !== '/t' && to !== '/settings' && location.pathname.startsWith(to))
      if (on) a.setAttribute('aria-current', 'page')
      else a.removeAttribute('aria-current')
    }
  }
  addEventListener('noe-page', markPhoneTabs)

  // --- Register lifecycle hooks ---

  function onMain(root, later) {
    initSharePage(root)
    initComposerExtras(root)
    watchStreamHaptics(root, later)
    fillMicList(root)
    const saved = Number(localStorage.getItem('noe-zoom') || '1')
    const btn = root.querySelector('[data-c="phone.zoom-reset"]')
    if (btn) btn.textContent = Math.round((saved || 1) * 100) + '%'
  }

  if (window.noe) {
    window.noe.share = share
    window.noe.features.main.push(onMain)
  }
  window.noePhone = {
    swipe: true,
    share, shareToDraft, shareRetry,
    haptic, toggleSelect, selectThread, setSelectMode, selecting: () => selectMode,
    dictate, speak, cite,
    startQrScan, useQrPaste, copyFile,
    openExternal, openEditor, popout,
    pastePlain, zoom, onWake,
  }
  const main = byId('main')
  if (main) onMain(main, [])
  markPhoneTabs()
})()
