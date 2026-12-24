// Phone and installed-app behaviors: Web Share API, share_target draft handoff, workspace navigation,
// streaming haptics, long-press link/file sheets, camera capture,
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
      if ((id !== lastStreamId || len > lastStreamLen) && now - lastStreamTick >= STREAM_HAPTIC_MS) {
        lastStreamId = id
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
    if (form.elements.haptics) b.haptics = form.elements.haptics.checked ? 'on' : ''
    if (form.elements.text_size) b.textSize = form.elements.text_size.value
    if (form.elements.code_size) b.codeSize = form.elements.code_size.value
    if (form.elements.word_break) b.wordBreak = form.elements.word_break.value
    if (form.elements.system_accent) b.systemAccent = form.elements.system_accent.checked ? 'on' : ''
    if (form.elements.enter_sends) b.enterSends = form.elements.enter_sends.value
    if (form.elements.voice_rate) b.voiceRate = form.elements.voice_rate.value
    if (form.elements.popout) b.popout = form.elements.popout.checked ? 'on' : ''
    if (form.elements.low_power) b.lowPower = form.elements.low_power.checked ? 'on' : ''
    if (form.elements.editor) b.editor = form.elements.editor.value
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

  async function sharedFiles(root) {
    return Promise.all($$('[data-share-file]', root).map(async row => {
      const r = await fetch(row.dataset.shareFile)
      if (!r.ok) throw Error(`Could not load ${row.dataset.shareName}.`)
      const blob = await r.blob()
      return new File([blob], row.dataset.shareName, { type: blob.type })
    }))
  }

  async function shareRetry() {
    try { toast(`${(await sharedFiles(byId('share-form'))).length} files ready.`) }
    catch (e) { byId('share-error').textContent = e.message }
  }

  async function initSharePage(root) {
    const data = root.querySelector('#incoming-share')
    if (!data || data.dataset.loading) return
    data.dataset.loading = '1'
    try {
      const files = await sharedFiles(data)
      const form = root.querySelector('#composer'), field = form?.querySelector('[name=text]')
      if (!root.isConnected) return
      if (!field || !form.attachFiles) throw Error('The composer is unavailable.')
      if (form.querySelectorAll('#images .chip').length + files.length > 20) throw Error('Remove some attachments before adding these files.')
      field.value = [field.value, data.dataset.text].filter(Boolean).join('\n\n')
      field.dispatchEvent(new Event('input', { bubbles: true }))
      form.attachFiles(files)
      const url = new URL(location.href)
      url.searchParams.delete('shared')
      history.replaceState(history.state, '', url)
      data.remove()
      await fetch('/share/used/' + data.dataset.id, { method: 'POST' }).then(r => r.text())
    } catch (e) { toast(`${e.message} Reload to retry.`, true) }
  }

  const narrow = matchMedia('(max-width: 860px)')
  function viewport() {
    const v = window.visualViewport
    if (!v || !narrow.matches || v.scale !== 1) {
      document.documentElement.style.removeProperty('--phone-height')
      return
    }
    document.documentElement.style.setProperty('--phone-height', `${v.height}px`)
  }
  window.visualViewport?.addEventListener('resize', viewport)
  narrow.addEventListener('change', viewport)
  viewport()

  // The same button receives the edge gesture from moving.js.
  addEventListener('click', e => {
    if (!narrow.matches || !e.target.closest?.('[data-c="side.open"]') || !byId('side')) return
    e.preventDefault()
    e.stopImmediatePropagation()
    haptic(8, 'back')
    noe.visit('/')
  }, true)

  // A sheet only drags from its heading. Scrolling the file list or the terminal stays local.
  let sheet
  addEventListener('touchstart', e => {
    const heading = e.target.closest?.('#panel .panel-head, #context-menu .context-title, .dialog[popover] > header')
    sheet = narrow.matches && e.touches.length === 1 && heading && !e.target.closest('button, a, input')
      ? { el: heading.closest('#panel, [popover]'), y: e.touches[0].clientY, dy: 0 } : null
  }, { passive: true })
  addEventListener('touchmove', e => {
    if (!sheet || e.touches.length !== 1) return
    sheet.dy = Math.max(0, e.touches[0].clientY - sheet.y)
    if (sheet.dy > 6 && e.cancelable) e.preventDefault()
    sheet.el.style.translate = `0 ${sheet.dy}px`
  }, { passive: false })
  function releaseSheet(e) {
    if (!sheet) return
    const { el, dy } = sheet
    sheet = null
    el.style.removeProperty('translate')
    if (e.type !== 'touchend' || dy < 66) return
    if (el.id === 'panel') byId('panel-toggle')?.click()
    else if (el.matches(':popover-open')) el.hidePopover()
    haptic(8, 'dismiss')
  }
  addEventListener('touchend', releaseSheet)
  addEventListener('touchcancel', releaseSheet)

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
    const path = branch ? `/${branch}` : '/'
    const uri = ed === 'jetbrains' ? 'jetbrains://gateway' : `${ed}://file${path}`
    openExternal(uri)
  }

  // --- Separate window ---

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
    share, shareRetry, haptic,
    dictate, speak, cite,
    startQrScan, useQrPaste, copyFile,
    openExternal, openEditor, popout,
    pastePlain, zoom, onWake,
  }
  const main = byId('main')
  if (main) onMain(main, [])
})()
