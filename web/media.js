;(() => {
  'use strict'
  const MAX_FILES = 100
  const MAX_IMAGE_BYTES = 10 * 1024 * 1024
  const MAX_IMAGE_TOTAL = 80 * 1024 * 1024
  const MAX_FILE_BYTES = 50 * 1024 * 1024
  const MAX_DIRECT_BYTES = 2 * 1024 * 1024 * 1024
  const MAX_MESSAGE_CHARS = 120_000
  const LONG_TEXT_CHARS = 8000
  const MAX_IMAGE_SIDE = 2000
  const THUMB_VISIBLE = 6

  const SUPPORTED_IMG_MIMES = new Set(['image/gif', 'image/jpeg', 'image/png', 'image/webp'])
  const SUPPORTED_IMG_EXTS = new Set(['gif', 'jpg', 'jpeg', 'png', 'webp'])
  const HEIC_EXTS = new Set(['heic', 'heif'])
  const UNSUPPORTED_IMG_EXTS = new Set(['bmp', 'tif', 'tiff', 'avif', 'ico', 'jxl'])
  const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv'])

  const byId = id => document.getElementById(id)
  const extOf = name => {
    const base = String(name || '').split('/').pop().toLowerCase()
    const dot = base.lastIndexOf('.')
    return dot > 0 ? base.slice(dot + 1) : ''
  }
  const toast = (text, bad = true) => {
    const box = document.createElement('div')
    box.className = bad ? 'toast bad' : 'toast'
    box.textContent = text
    byId('toasts')?.append(box)
  }
  const h = (tag, attrs = {}, ...kids) => {
    const el = document.createElement(tag)
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue
      if (k === 'class') el.className = v
      else if (k === 'text') el.textContent = v
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v)
      else if (k === 'dataset') Object.assign(el.dataset, v)
      else el.setAttribute(k, v === true ? '' : String(v))
    }
    for (const kid of kids) {
      if (kid == null || kid === false) continue
      el.append(typeof kid === 'string' ? document.createTextNode(kid) : kid)
    }
    return el
  }

  function isDirect() {
    if (document.body?.dataset.direct === '1') return true
    const host = location.hostname.toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local') || host.endsWith('.ts.net') ||
      /^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)
  }
  function isHeicFile(file) {
    const mime = (file.type || '').split(';')[0].trim().toLowerCase()
    return mime === 'image/heic' || mime === 'image/heif' || HEIC_EXTS.has(extOf(file.name))
  }
  function classifyFile(file) {
    if (isHeicFile(file)) return 'heic'
    const mime = (file.type || '').split(';')[0].trim().toLowerCase()
    const ext = extOf(file.name)
    if (mime === 'image/svg+xml' || ext === 'svg') return 'file'
    if (SUPPORTED_IMG_MIMES.has(mime) || (mime === '' && SUPPORTED_IMG_EXTS.has(ext)) || mime === 'image/jpg') return 'image'
    if (mime.startsWith('image/') || UNSUPPORTED_IMG_EXTS.has(ext)) return 'unsupported-image'
    return 'file'
  }
  function normalizeImageMime(file) {
    const mime = (file.type || '').split(';')[0].trim().toLowerCase()
    if (SUPPORTED_IMG_MIMES.has(mime)) return file
    const ext = extOf(file.name)
    const mapped = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'png' ? 'image/png' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : mime
    if (!mapped || mapped === file.type) return file
    return new File([file], file.name, { type: mapped, lastModified: file.lastModified })
  }

  // --- Browser HEIC / HEIF conversion to JPEG ---

  async function decodeHeicToJpeg(file) {
    if (!ichor.readHeic || file.size > 128e6) throw Error('Export this photo as JPEG and attach it again.')
    const image = new Image()
    image.src = await ichor.readHeic(new Uint8Array(await file.arrayBuffer()))
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = image.naturalWidth
    canvas.height = image.naturalHeight
    canvas.getContext('2d').drawImage(image, 0, 0)
    const blob = await new Promise(done => canvas.toBlob(done, 'image/jpeg', 0.92))
    if (!blob) throw Error('Export this photo as JPEG and attach it again.')
    return new File([blob], file.name.replace(/\.(heic|heif)$/i, '') + '.jpg', {type:'image/jpeg', lastModified:file.lastModified})
  }

  // --- Automatic image resize & compression ---

  async function prepareImage(file) {
    file = normalizeImageMime(file)
    const keepOriginal = document.body?.dataset.keepOriginal === '1'
    const bmp = await createImageBitmap(file).catch(() => null)
    if (!bmp) throw Error('Cannot open the picture. Export it as JPEG or PNG and attach it again.')
    try {
      if (file.type === 'image/gif' || (keepOriginal && file.size <= MAX_IMAGE_BYTES)) return file
      const longSide = Math.max(bmp.width, bmp.height)
      if (longSide <= MAX_IMAGE_SIDE && file.size <= MAX_IMAGE_BYTES) return file
      const scale = longSide > MAX_IMAGE_SIDE ? MAX_IMAGE_SIDE / longSide : 1
      const w = Math.max(1, Math.round(bmp.width * scale))
      const ht = Math.max(1, Math.round(bmp.height * scale))
      const canvas = document.createElement('canvas')
      canvas.width = w
      canvas.height = ht
      canvas.getContext('2d').drawImage(bmp, 0, 0, w, ht)
      const targetMime = file.type === 'image/png' && file.size <= MAX_IMAGE_BYTES ? 'image/png' : 'image/jpeg'
      let outBlob = null
      for (const q of [0.9, 0.82, 0.72, 0.6, 0.48]) {
        const b = await new Promise(r => canvas.toBlob(r, targetMime, q))
        if (b) { outBlob = b; if (b.size <= MAX_IMAGE_BYTES) break }
        if (targetMime === 'image/png') break
      }
      if (outBlob && outBlob.size > MAX_IMAGE_BYTES) {
        for (const q of [0.82, 0.7, 0.55, 0.42]) {
          const b = await new Promise(r => canvas.toBlob(r, 'image/jpeg', q))
          if (b) { outBlob = b; if (b.size <= MAX_IMAGE_BYTES) break }
        }
      }
      if (!outBlob) return file
      const nextName = outBlob.type === 'image/jpeg' && !/\.jpe?g$/i.test(file.name) ? file.name.replace(/\.[^.]+$/, '') + '.jpg' : file.name
      return new File([outBlob], nextName, { type: outBlob.type, lastModified: file.lastModified })
    } finally {
      bmp.close()
    }
  }

  // --- SVG progress ring helper ---

  function makeProgressRing(label) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('class', 'upload-ring')
    svg.setAttribute('viewBox', '0 0 20 20')
    svg.setAttribute('aria-label', label)
    svg.setAttribute('role', 'progressbar')
    svg.setAttribute('aria-valuemin', '0')
    svg.setAttribute('aria-valuemax', '100')
    svg.setAttribute('aria-valuenow', '0')
    const track = document.createElementNS('http://www.w3.org/2000/svg', 'circle')
    track.setAttribute('cx', '10'); track.setAttribute('cy', '10'); track.setAttribute('r', '7.5'); track.setAttribute('class', 'ring-track')
    const bar = document.createElementNS('http://www.w3.org/2000/svg', 'circle')
    bar.setAttribute('cx', '10'); bar.setAttribute('cy', '10'); bar.setAttribute('r', '7.5'); bar.setAttribute('class', 'ring-fill')
    const circ = 2 * Math.PI * 7.5
    bar.style.strokeDasharray = `${circ}`
    bar.style.strokeDashoffset = `${circ}`
    svg.append(track, bar)
    svg.setProgress = p => {
      const clamped = Math.max(0, Math.min(1, p))
      bar.style.strokeDashoffset = `${circ * (1 - clamped)}`
      svg.setAttribute('aria-valuenow', String(Math.round(clamped * 100)))
    }
    return svg
  }

  // --- Composer attachment intake, early upload queue, thumbnails, draft preview, paste & drop ---

  let pendingRemoveChip = null
  let pasteInlineUntil = 0

  document.addEventListener('keydown', e => {
    const key = (e.key || '').toLowerCase()
    const isV = /^[a-z]$/.test(key) ? key === 'v' : e.code === 'KeyV'
    if (isV && e.shiftKey && !e.altKey && (e.ctrlKey || e.metaKey)) {
      pasteInlineUntil = performance.now() + 800
    }
  }, true)

  function stripMentionsForFile(area, name, chipRef) {
    let val = area.value || ''
    const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (chipRef) {
      val = val.replace(new RegExp(`\\s*\\[[^\\]]*\\]\\(ichor:[^/]+/${esc(encodeURIComponent(chipRef))}\\)`, 'g'), '')
    }
    val = val.replace(new RegExp(`\\s*\\[${esc(name)}\\]\\(ichor:[^)]+\\)`, 'g'), '')
    val = val.replace(new RegExp(`(?:^|\\s)@${esc(name)}(?=\\s|$)`, 'g'), ' ')
    val = val.replace(/  +/g, ' ').trimStart()
    if (area.setRangeText) area.setRangeText(val, 0, area.value.length, 'end')
    else area.value = val
    if (area.localName === 'textarea') area.dispatchEvent(new Event('input', { bubbles: true }))
  }

  function fileMentionedIn(area, name, chipRef) {
    const val = area?.value || ''
    if (!val) return false
    if (chipRef && val.includes(`/${encodeURIComponent(chipRef)})`)) return true
    if (val.includes(`[${name}](ichor:`)) return true
    return new RegExp(`(?:^|\\s)@${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\s|$)`).test(val)
  }

  let recording
  async function record(button) {
    if (recording) { recording.finish(false); return }
    const form = button.closest('form')
    const area = form.querySelector('[name=text]')
    if (!ichor.voice?.capture || !navigator.mediaDevices?.getUserMedia) {
      toast('Use HTTPS and a browser with microphone support, or attach an audio file.')
      return
    }
    if (ichor.voice.now) { toast('Finish dictating before starting a voice message.'); return }
    const original = button.getAttribute('aria-label') || 'Record voice message'
    const session = recording = {form, finish: () => { session.cancel = true }}
    const chunks = []
    let microphone, timer, watch
    const close = () => {
      clearInterval(timer)
      watch?.disconnect()
      microphone?.end()
      if (area) area.required = !form.querySelector('#images .chip')
      button.removeAttribute('aria-pressed')
      button.title = original
      button.setAttribute('aria-label', original)
      if (session === recording) { recording = null; ichor.unnote?.('media-record') }
    }
    try {
      microphone = await ichor.voice.capture(samples => {
        if (recording === session && samples.length) chunks.push(samples)
      }, () => {
        if (recording !== session) return
        session.send = false
        session.finish(false)
        toast('The microphone disconnected. Check the recording before sending.')
      })
      if (!form.isConnected || session.cancel) { close(); return }
      const start = performance.now()
      session.finish = discard => {
        if (recording !== session) return
        close()
        if (discard || !form.isConnected) return
        if (!chunks.length) { toast('No sound recorded. Check your microphone and try again.'); return }
        const stamp = new Date().toTimeString().slice(0,8).replaceAll(':','-')
        const file = new File([ichor.voice.wav(chunks)], `Voice message ${stamp}.wav`, {type:'audio/wav'})
        form.attachFiles([file]).then(added => { if (session.send && added.length && form.isConnected) form.requestSubmit() })
      }
      button.setAttribute('aria-pressed','true')
      if (area) area.required = false
      button.setAttribute('aria-label','Stop recording')
      button.title = 'Stop recording'
      const note = ichor.note({id:'media-record', text:'Recording 0:00', dismiss:false, actions:[
        {control:'media.record-stop', text:'Stop', run:() => session.finish(false)},
        {control:'media.record-discard', text:'Discard', run:() => session.finish(true)},
      ]})
      watch = new MutationObserver(() => { if (!form.isConnected) session.finish(true) })
      watch.observe(document.body,{childList:true,subtree:true})
      timer = setInterval(() => {
        const elapsed = (performance.now() - start) / 1000
        if (note?.firstChild) note.firstChild.textContent = `Recording ${fmtDur(elapsed)}`
        if (elapsed >= 600) session.finish(false)
      }, 1000)
    } catch (err) {
      close()
      toast(err.name === 'NotAllowedError' ? 'Allow microphone access in your browser, then tap Record again.' : 'Check your microphone or attach an audio file instead.')
    }
  }
  addEventListener('pagehide', () => recording?.finish(true))

  // Decode a small set of frames locally. No untrusted video or audio runs on the brain.
  async function filmFrames(src, signal) {
    const video = document.createElement('video')
    video.muted = true
    video.playsInline = true
    const wait = type => new Promise((resolve, reject) => {
      const cleanup = new AbortController(), opts = {once:true, signal:cleanup.signal}
      const finish = fn => { clearTimeout(timer); cleanup.abort(); fn() }
      const failed = () => finish(() => reject(Error('Cannot read this video. Export as MP4 or WebM and try again.')))
      const timer = setTimeout(failed, 12000)
      video.addEventListener(type, () => finish(resolve), opts)
      video.addEventListener('error', failed, opts)
      signal.addEventListener('abort', failed, opts)
      if (signal.aborted) failed()
    })
    try {
      const ready = wait('loadeddata')
      video.src = src
      await ready
      if (!Number.isFinite(video.duration)) {
        const seek = wait('seeked')
        video.currentTime = 1e7
        await seek
      }
      const scale = Math.min(1, 768 / Math.max(video.videoWidth, video.videoHeight))
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale))
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale))
      const frames = []
      for (const fraction of [0.05, 0.5, 0.94]) {
        if (Number.isFinite(video.duration) && video.duration > 0) {
          const seek = wait('seeked')
          video.currentTime = video.duration * fraction
          await seek
        }
        canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height)
        const blob = await new Promise(done => canvas.toBlob(done, 'image/jpeg', 0.8))
        if (!blob) throw Error('Could not read the frames. Try a shorter clip.')
        frames.push(new File([blob], `frame-${frames.length + 1}.jpg`, {type:'image/jpeg'}))
      }
      if (!Number.isFinite(video.duration) || video.duration <= 0) throw Error('Cannot find the video length. Export this clip as MP4 or WebM and try again.')
      return { frames, silent: video.audioTracks?.length === 0 || video.mozHasAudio === false }
    } finally { video.removeAttribute('src'); video.load() }
  }

  // The voice package owns the speech service, user preferences and authentication.
  async function speech(file, thread, stop, film) {
    if (file.size > 64 * 1024 * 1024) throw Error('For transcription, attach a shorter clip under 64 MB.')
    const context = new OfflineAudioContext(1, 1, 16000)
    let audio
    try { audio = await context.decodeAudioData(await file.arrayBuffer()) }
    catch {
      if (film) throw Error('No readable audio track. For speech, attach the audio separately.')
      throw Error('Could not read this recording. Try WAV, MP3 or M4A.')
    }
    if (!ichor.voice?.sendWav) throw Error('Speech is unavailable. Check Settings, Voice.')
    const plan = await ichor.voice.plan()
    if (!plan?.ready || !plan.enabled) throw Error('Enable speech and check the server in Settings, Voice.')
    const words = [], channels = Array.from({length:audio.numberOfChannels}, (_, i) => audio.getChannelData(i))
    for (let start = 0; start < audio.length; start += 320000) {
      stop.signal.throwIfAborted()
      const pcm = new Int16Array(Math.min(320000, audio.length - start))
      for (let i = 0; i < pcm.length; i++) {
        let sample = 0
        for (const channel of channels) sample += channel[start + i]
        pcm[i] = Math.round(Math.max(-1, Math.min(1, sample / channels.length)) * 32767)
      }
      const text = await ichor.voice.sendWav({target:{thread}, stopper:stop}, pcm, {raw:'1'})
      if (text) words.push(text)
    }
    if (!words.length) throw Error('No speech was heard. Check the recording.')
    return words.join(' ')
  }

  function setupComposer(composer) {
    if (composer.dataset.mediaReady) return
    composer.dataset.mediaReady = '1'
    const getArea = () => composer.querySelector('[name=text]')
    const chips = composer.querySelector('#images')
    const pasted = composer.querySelector('#pasted'), pastedText = composer.querySelector('#pasted-text')
    let openPasted = null, sending = false, showAllThumbs = false, uploadChain = Promise.resolve()
    const focusText = () => { if (matchMedia('(pointer:fine)').matches) getArea()?.focus({preventScroll:true}) }

    const makeBtn = (name, label, text) => {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'btn ghost'
      b.dataset.c = name
      b.setAttribute('aria-label', label)
      b.textContent = text
      return b
    }

    function updateThumbOverflow() {
      chips.querySelector('.thumb-more-btn')?.remove()
      const imgChips = [...chips.querySelectorAll('.chip.chip-image')]
      imgChips.forEach((c, idx) => c.classList.toggle('thumb-hidden', !showAllThumbs && idx >= THUMB_VISIBLE))
      if (imgChips.length > THUMB_VISIBLE) {
        const extra = imgChips.length - THUMB_VISIBLE
        const btn = makeBtn('composer.more-images', showAllThumbs ? 'Show fewer images' : `Show ${extra} more images`, showAllThumbs ? 'Less' : `+${extra}`)
        btn.className = 'btn ghost thumb-more-btn'
        btn.onclick = () => { showAllThumbs = !showAllThumbs; updateThumbOverflow() }
        chips.append(btn)
      }
    }

    function describe(chip) {
      const sz = chip.querySelector('.chip-size')
      if (sz) sz.textContent = window.ichorSize(chip.file.size)
    }

    function dropRemote(id) {
      if (!id) return
      fetch(`/media/drop/${encodeURIComponent(id)}`, { method: 'POST' }).catch(() => {})
    }

    function forget(chip) {
      chip.stop?.abort()
      for (const id of chip.frames || []) dropRemote(id)
      chip.frames = []
      const oldId = chip.uploadedId || chip.announcedId
      if (oldId) ichor.unnote?.(`speech-${oldId}`)
      chip.noTranscript = false
      chip.uploading = null
      chip.uploadedId = null
      chip.announcedId = null
      if (oldId) dropRemote(oldId)
      chip.querySelector('input[name=file]')?.remove()
      chip.querySelector('.upload-ring')?.remove()
      chip.querySelector('.chip-retry')?.remove()
      chip.classList.remove('chip-failed')
    }

    function uploadChip(chip) {
      if (!chip.isConnected) return Promise.resolve()
      if (chip.querySelector('input[name=file]')) return Promise.resolve()
      if (chip.uploading) return chip.uploading
      chip.classList.remove('chip-failed')
      chip.querySelector('.chip-retry')?.remove()
      chip.querySelector('.upload-ring')?.remove()
      chip.querySelector('.chip-error')?.remove()
      const ring = makeProgressRing('Uploading ' + chip.file.name)
      chip.prepend(ring)
      const stop = chip.stop = new AbortController()
      const run = uploadChain.then(async () => {
        if (!chip.isConnected || stop.signal.aborted || chip.querySelector('input[name=file]')) return
        try {
          if (chip.prepare) {
            const ready = await chip.prepare()
            if (!chip.isConnected || stop.signal.aborted) return
            if (ready.size > MAX_IMAGE_BYTES) throw Error('Use a picture up to 10 MiB.')
            if (currentImageBytes(chip) + ready.size > MAX_IMAGE_TOTAL) throw Error('Remove a picture to stay under 80 MiB.')
            chip.prepare = null
            if (ready !== chip.file) setFile(chip, ready)
          }
          const thread = composer.dataset.thread || (composer.dataset.draft || '').split(':')[1]
          const movie = chip.dataset.mediaKind === 'video'
          const { frames, silent } = movie ? await filmFrames(chip.objectUrl, stop.signal) : { frames: [] }
          const parts = [chip.file, ...frames]
          const fields = new URLSearchParams()
          for (const key of ['project', 'bot', 'model', 'host']) fields.set(key, composer.elements.namedItem(key)?.value || '')
          fields.set('files', JSON.stringify(parts.map(f => ({ name:f.name, mime:f.type, size:f.size }))))
          fields.set('thread', composer.dataset.reserved || '')
          const answer = await fetch(`/attach/${thread || 'new'}`, { method: 'POST', body: fields, signal: stop.signal })
          if (!answer.ok) throw Error('Ichor did not take the file. Try again.')
          const { error, ids, thread: reserved } = JSON.parse(await answer.text())
          if (error) throw Error(error)
          if (!thread && reserved) composer.dataset.reserved = reserved
          const id = ids[0]
          if (!chip.isConnected || stop.signal.aborted) { ids.forEach(dropRemote); return }
          chip.announcedId = id
          chip.frames = ids.slice(1)
          await window.ichorPut(`/put/f/${id}?path=`, chip.file, false, p => ring.setProgress(p), stop.signal)
          if (!chip.isConnected || stop.signal.aborted) { ids.forEach(dropRemote); return }
          for (const [i, frame] of frames.entries()) await window.ichorPut(`/put/f/${ids[i+1]}?path=`, frame, false, () => {}, stop.signal)
          let transcript = ''
          if ((movie && !silent) || chip.querySelector('audio')) {
            const label = chip.querySelector('.chip-size')
            label.textContent = 'Transcribing…'
            try { transcript = await speech(chip.file, thread, stop, movie) }
            catch (err) {
              if (stop.signal.aborted) return
              chip.noTranscript = true
              ichor.note({ id:`speech-${id}`, tone:'ask', text:`${chip.file.name}: ${err.message} Press Send to keep the original without a transcript.` })
            }
            describe(chip)
          }
          if (chip.snapshot || frames.length || transcript) {
            const body = new URLSearchParams({meta:chip.snapshot ? JSON.stringify(chip.snapshot) : '', frames:JSON.stringify(chip.frames), transcript})
            const response = await fetch(`/media/meta/${id}`, { method:'POST', body, signal:stop.signal })
            if (!response.ok) throw Error('Cannot save the preview. Retry or remove this file.')
            const saved = await response.json()
            if (!saved.saved) throw Error(saved.error || 'Cannot save the preview. Retry or remove this file.')
          }
          if (!chip.isConnected || stop.signal.aborted) { dropRemote(id); return }
          ring.remove()
          chip.uploadedId = id
          const field = h('input', { type: 'hidden', name: 'file', value: id })
          chip.append(field)
        } catch (err) {
          ring.remove()
          if (stop.signal.aborted) return
          for (const id of chip.frames || []) dropRemote(id)
          chip.frames = []
          if (chip.announcedId && !chip.uploadedId) { dropRemote(chip.announcedId); chip.announcedId = null }
          if (!chip.isConnected || err?.name === 'AbortError') return
          chip.classList.add('chip-failed')
          const msg = window.ichorProblem(err)
          chip.title = msg
          chip.append(h('span', { class: 'chip-error', role: 'alert', text: msg }))
          const retry = makeBtn('composer.retry', 'Retry ' + chip.file.name, 'Retry')
          retry.className = 'btn ghost chip-retry'
          retry.onclick = () => { uploadChip(chip).catch(() => {}) }
          chip.insertBefore(retry, chip.querySelector('[data-c="composer.remove"]'))
          throw Error(`${chip.file.name}: ${msg}`)
        } finally {
          if (chip.stop === stop) chip.uploading = null
        }
      })
      uploadChain = run.catch(() => {})
      chip.uploading = run
      return run
    }

    function currentImageBytes(except) {
      let sum = 0
      for (const c of chips.querySelectorAll('.chip')) {
        if (c !== except && !c.prepare && c.file && classifyFile(c.file) === 'image') sum += c.file.size
      }
      return sum
    }

    function doRemoveChip(chip) {
      chip.querySelector('audio')?.pause()
      forget(chip)
      if (chip.objectUrl) URL.revokeObjectURL(chip.objectUrl)
      chip.remove()
      updateThumbOverflow()
      focusText()
    }

    function addOne(rawFile, text, snapshot) {
      const existing = chips.querySelectorAll('.chip').length
      if (existing >= MAX_FILES) { toast(`'${rawFile.name}' was skipped: you can attach up to ${MAX_FILES} files per message.`); return null }
      const kind = classifyFile(rawFile)
      if (kind === 'unsupported-image') {
        toast(`'${rawFile.name}' is not a supported image type. Attach GIF, HEIC, HEIF, JPEG, PNG, or WebP images.`)
        return null
      }
      const file = rawFile
      const finalKind = kind === 'heic' ? 'image' : kind
      if (finalKind !== 'image') {
        const limit = isDirect() ? MAX_DIRECT_BYTES : MAX_FILE_BYTES
        const label = isDirect() ? '2 GiB' : '50 MiB'
        if (file.size > limit) {
          toast(`'${file.name}' is larger than ${label}.`)
          return null
        }
      }

      const chip = h('div', { class: finalKind === 'image' ? 'chip chip-image' : 'chip chip-file' })
      if (finalKind === 'image') chip.prepare = async () => prepareImage(kind === 'heic' ? await decodeHeicToJpeg(file) : file)
      chip.file = file
      chip.snapshot = snapshot || null
      const url = URL.createObjectURL(file)
      chip.objectUrl = url
      chip.dataset.mediaSrc = url
      chip.dataset.mediaName = file.name
      const sound = file.type.startsWith('audio/') || /\.(mp3|m4a|aac|flac|opus|wav|ogg|oga)$/i.test(file.name)
      const video = !sound && (file.type.startsWith('video/') || VIDEO_EXTS.has(extOf(file.name)))
      chip.dataset.mediaKind = finalKind === 'image' ? 'image' : video ? 'video' : 'file'

      if (finalKind === 'image') {
        const img = h('img', { src: url, alt: file.name })
        const openBtn = h('button', {
          type: 'button', class: 'chip-thumb-btn', dataset: { c: 'composer.thumb' }, 'aria-label': 'Preview ' + file.name,
          onclick: () => openLightboxForElement(chip),
        }, img)
        chip.append(openBtn)
      } else if (video) {
        const vid = h('video', { src: url + '#t=0.001', preload: 'metadata', muted: true, playsinline: true, class: 'chip-vid' })
        const openBtn = h('button', {
          type: 'button', class: 'chip-thumb-btn', dataset: { c: 'composer.draft-preview' }, 'aria-label': 'Preview ' + file.name,
          onclick: () => openLightboxForElement(chip),
        }, vid)
        chip.append(openBtn)
      } else if (sound) {
        const audio = h('audio', { src:url, preload:'metadata' })
        const play = makeBtn('composer.play', 'Play ' + file.name, '▶')
        play.onclick = () => audio.paused ? audio.play().catch(() => toast('Cannot play this recording. Try WAV or MP3.')) : audio.pause()
        const redraw = () => {
          play.textContent = audio.paused ? '▶' : '❚❚'
          play.setAttribute('aria-label', (audio.paused ? 'Play ' : 'Pause ') + file.name)
        }
        audio.onplay = audio.onpause = redraw
        chip.append(play, audio)
      }

      const nameEl = h('button', {
        type: 'button', class: 'chip-name-btn', dataset: { c: 'composer.draft-preview' }, title: file.name,
        onclick: () => finalKind === 'image' || video ? openLightboxForElement(chip) : openDraftFilePreview(chip),
      }, h('span', { class: 'chip-name', text: file.name }))
      const sizeEl = h('span', { class: 'chip-size muted small num' })
      chip.append(nameEl, sizeEl)

      if (text !== undefined) {
        chip.text = text
        const edit = makeBtn('composer.edit', 'Edit ' + file.name, 'Edit')
        edit.onclick = () => {
          openPasted = chip
          pastedText.value = chip.text
          pasted.showPopover()
          pastedText.focus()
        }
        chip.append(edit)
      }

      const remove = makeBtn('composer.remove', 'Remove ' + file.name, '×')
      remove.onclick = () => {
        const area = getArea()
        if (fileMentionedIn(area, chip.file.name, chip.chipRef)) {
          pendingRemoveChip = { chip, area, onConfirm: () => { stripMentionsForFile(area, chip.file.name, chip.chipRef); doRemoveChip(chip) } }
          byId('media-remove-dialog')?.showPopover()
        } else {
          doRemoveChip(chip)
        }
      }
      chip.append(remove)
      chips.append(chip)
      describe(chip)
      updateThumbOverflow()
      if (chips.scrollWidth > chips.clientWidth) chips.scrollLeft = chips.scrollWidth

      // Start uploading immediately in the background (early upload).
      uploadChip(chip).catch(() => {})
      return chip
    }

    const attach = async (files, snapshot) => {
      const added = []
      for (const file of files) {
        const c = addOne(file, undefined, snapshot)
        if (c) added.push(c)
      }
      return added
    }

    pastedText?.addEventListener('input', () => {
      if (!openPasted) return
      openPasted.text = pastedText.value
      setFile(openPasted, new File([openPasted.text], openPasted.file.name, { type: 'text/plain' }))
      forget(openPasted)
      describe(openPasted)
      uploadChip(openPasted).catch(() => {})
    })

    new MutationObserver(() => {
      const area = getArea()
      if (area) area.required = recording?.form !== composer && !chips.querySelector('.chip')
    }).observe(chips, { childList: true })

    composer.addEventListener('change', e => {
      if (!['bot', 'project', 'model'].includes(e.target.name) || !composer.dataset.reserved) return
      delete composer.dataset.reserved
      for (const chip of chips.querySelectorAll('.chip')) { forget(chip); uploadChip(chip).catch(() => {}) }
    })

    for (const input of composer.querySelectorAll('#attach,#media-video,#media-gallery')) {
      input.onchange = e => { attach([...e.target.files]); e.target.value = ''; focusText() }
    }
    const folderInput = composer.querySelector('#attach-folder')
    if (folderInput) folderInput.onchange = e => {
      const list = [...e.target.files]
      e.target.value = ''
      if (!list.length) return
      const folderName = (list[0].webkitRelativePath || '').split('/')[0]
      if (folderName) ichor.note?.({ id: 'folder-attach', text: `Attached ${list.length} ${list.length === 1 ? 'file' : 'files'} from folder "${folderName}".` })
      attach(list)
    }

    composer.addEventListener('paste', e => {
      const area = getArea()
      if (!area || !area.contains(e.target) && e.target !== area) return
      const inline = performance.now() < pasteInlineUntil
      pasteInlineUntil = 0
      const text = e.clipboardData?.getData('text') || ''
      if (!text) return
      const byteLen = new TextEncoder().encode(text).byteLength
      const wouldExceed = (area.value?.length || 0) - Math.abs((area.selectionEnd || 0) - (area.selectionStart || 0)) + text.length > MAX_MESSAGE_CHARS
      if (inline) {
        // Explicit Ctrl/Cmd+Shift+V pastes inline as text even when large.
        e.preventDefault()
        e.stopImmediatePropagation()
        const from = area.selectionStart ?? area.value.length, to = area.selectionEnd ?? area.value.length
        area.setRangeText(text, from, to, 'end')
        area.dispatchEvent(new Event('input', { bubbles: true }))
        return
      }
      if (text.length < LONG_TEXT_CHARS && byteLen < 32768 && !wouldExceed) return
      e.preventDefault()
      e.stopImmediatePropagation()
      const taken = new Set([...chips.querySelectorAll('.chip')].map(c => c.file.name))
      let name = 'pasted-text.txt'
      for (let n = 2; taken.has(name); n++) name = `pasted-text-${n}.txt`
      addOne(new File([text], name, { type: 'text/plain' }), text)
      ichor.note?.({ id: 'long-paste', text: `Large paste (${window.ichorSize(byteLen)}) attached as ${name}. Use Ctrl+Shift+V to paste inline.` })
    }, true)

    composer._ichorAttach = attach
    composer.attachFiles = attach
    composer.attachAgain = (file, text) => { addOne(file, text) }
    composer.attachText = (name, text) => {
      const taken = new Set([...chips.querySelectorAll('.chip')].map(c => c.file.name))
      let free = name + '.txt'
      for (let n = 2; taken.has(free); n++) free = `${name} (${n}).txt`
      addOne(new File([text], free, { type: 'text/plain' }), text)
    }
    function setFile(chip, newFile) {
      if (chip.objectUrl) URL.revokeObjectURL(chip.objectUrl)
      chip.file = newFile
      chip.objectUrl = URL.createObjectURL(newFile)
      chip.dataset.mediaSrc = chip.objectUrl
      chip.dataset.mediaName = newFile.name
      const img = chip.querySelector('img')
      if (img) img.src = chip.objectUrl
      const nm = chip.querySelector('.chip-name')
      if (nm) nm.textContent = newFile.name
      describe(chip)
    }
    composer.replaceChipFile = async (chip, newFile) => {
      if (!chip?.isConnected) return
      forget(chip)
      setFile(chip, newFile)
      chip.prepare = () => prepareImage(newFile)
      await uploadChip(chip).catch(() => {})
    }

    composer.addEventListener('submit', async e => {
      if (recording?.form === composer) {
        e.preventDefault()
        e.stopImmediatePropagation()
        recording.send = true
        recording.finish(false)
        return
      }
      const all = [...chips.querySelectorAll('.chip')]
      if (!sending && all.every(c => c.querySelector('input[name=file]'))) {
        for (const chip of all) chip.querySelector('audio')?.pause()
        return
      }
      e.preventDefault()
      e.stopImmediatePropagation()
      if (sending) return
      sending = true
      composer.classList.add('sending')
      // A change after pressing Send must never silently change what gets sent.
      const original = getArea()?.value, versions = all.map(chip => chip.stop)
      const unchanged = () => {
        const current = chips.querySelectorAll('.chip')
        return getArea()?.value === original && current.length === all.length && all.every((chip, i) => current[i] === chip && chip.stop === versions[i])
      }
      const cancel = new AbortController()
      const edit = () => cancel.abort()
      const escape = event => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        event.stopImmediatePropagation()
        edit()
      }
      addEventListener('keydown', escape, { capture:true, signal:cancel.signal })
      ichor.note?.({id:'media-send', text:'Sending when uploads finish…', dismiss:false, actions:[{control:'note.edit', text:'Edit', run:edit}]})
      const edited = new Promise(resolve => cancel.signal.addEventListener('abort', resolve, {once:true}))
      let ok = true
      try {
        for (const chip of all) {
          if (!chip.isConnected) continue
          if (chip.classList.contains('chip-failed')) throw Error(`Retry or remove ${chip.file.name} before sending.`)
          if (chip.querySelector('input[name=file]')) continue
          await Promise.race([uploadChip(chip), edited])
          if (cancel.signal.aborted) { ok = false; break }
          if (chip.isConnected && chip.noTranscript) ok = false
        }
      } catch (err) {
        ok = false
        toast(window.ichorProblem(err))
      }
      const canceled = cancel.signal.aborted
      cancel.abort()
      sending = false
      ichor.unnote?.('media-send')
      composer.classList.remove('sending')
      if (canceled) { focusText(); return }
      const area = getArea()
      if (ok && composer.isConnected && !unchanged()) {
        ichor.note({id:'media-edited', text:'The draft changed while uploading. Press Send when ready.'})
        return
      }
      if (ok && composer.isConnected && ((area?.value || '').trim() || chips.querySelectorAll('.chip').length)) composer.requestSubmit(e.submitter?.form === composer ? e.submitter : undefined)
    }, true)

    composer.addEventListener('sent', () => {
      delete composer.dataset.reserved
      showAllThumbs = false
      ichor.unnote?.('long-paste')
      ichor.unnote?.('folder-attach')
      ichor.unnote?.('media-edited')
      composer.querySelectorAll('[data-note^="speech-"]').forEach(note => note.remove())
    })
  }

  // File pastes belong to the current chat even when focus is on its history or toolbar.
  document.addEventListener('paste', e => {
    const form = byId('composer')
    if (!form?.attachFiles || !e.clipboardData?.files.length || e.defaultPrevented) return
    const area = form.querySelector('[name=text]')
    if (!area?.contains(e.target) && e.target.closest?.('input,textarea,[contenteditable],dialog,[role=dialog]')) return
    if (performance.now() < pasteInlineUntil && e.clipboardData.getData('text')) return
    e.preventDefault()
    e.stopImmediatePropagation()
    form.attachFiles([...e.clipboardData.files])
    area?.focus({preventScroll:true})
  }, true)

  // --- Full-window Drag & Drop overlay ("Drop files to attach") ---

  let dragDepth = 0
  function ensureDropOverlay() {
    let el = byId('drop-overlay')
    if (!el) {
      el = h('div', { id: 'drop-overlay', class: 'drop-overlay', hidden: true, 'aria-hidden': 'true' },
        h('div', { class: 'drop-overlay-card' }, h('b', { text: 'Drop files to attach' }), h('span', { class: 'muted small', text: 'Release anywhere to attach to the message' })),
      )
      document.body.append(el)
    }
    return el
  }
  addEventListener('dragenter', e => {
    if (!e.dataTransfer?.types?.includes('Files') || !byId('composer')) return
    dragDepth++
    ensureDropOverlay().hidden = false
  })
  addEventListener('dragleave', e => {
    if (dragDepth <= 0) return
    dragDepth--
    if (dragDepth === 0) ensureDropOverlay().hidden = true
  })
  addEventListener('dragend', () => { dragDepth = 0; const ov = byId('drop-overlay'); if (ov) ov.hidden = true })

  function handleDrop(e, ichorUpload) {
    dragDepth = 0
    const ov = byId('drop-overlay')
    if (ov) ov.hidden = true
    const folder = byId('shelf-files'), composer = byId('composer')
    if (folder && (!composer || e.target.closest?.('#panel'))) ichorUpload(folder, [...e.dataTransfer.files])
    else composer?._ichorAttach?.([...e.dataTransfer.files])
  }

  // --- Secret reference picker ---

  async function openSecrets() {
    const dlg = byId('attach-secret-dialog'), list = byId('attach-secret-list')
    if (!dlg || !list) return
    list.textContent = 'Loading…'
    dlg.showPopover()
    const ans = await fetch('/media/secrets', { method: 'POST' }).catch(() => null)
    if (!ans?.ok) { list.textContent = 'Could not load secrets.'; return }
    const doc = new DOMParser().parseFromString(await ans.text(), 'text/html')
    const next = doc.getElementById('attach-secret-list')
    if (next) list.replaceWith(next)
  }
  function insertSecret(name) {
    byId('attach-secret-dialog')?.hidePopover()
    const area = byId('composer')?.querySelector('[name=text]')
    if (!area) return
    const from = area.selectionStart ?? area.value.length, to = area.selectionEnd ?? area.value.length
    const ref = `$${name}`
    const before = from && !/\s$/.test(area.value.slice(0, from)) ? ' ' : ''
    area.setRangeText(before + ref + ' ', from, to, 'end')
    area.dispatchEvent(new Event('input', { bubbles: true }))
    area.focus()
  }

  // --- Draft file preview dialog ---

  function openDraftFilePreview(chip) {
    let dlg = byId('media-file-preview')
    if (!dlg) {
      dlg = h('div', { id: 'media-file-preview', class: 'dialog media-file-dialog', popover: 'auto', role: 'dialog', 'aria-label': 'File preview' },
        h('div', { class: 'dialog-head' },
          h('h2', { id: 'media-file-preview-title', class: 'grow', text: 'Preview' }),
          h('button', { type: 'button', class: 'btn ghost icon', dataset: { c: 'media.preview-close' }, 'aria-label': 'Close', text: '×', onclick: () => dlg.hidePopover() }),
        ),
        h('div', { id: 'media-file-preview-body', class: 'media-file-body stack' }),
      )
      document.body.append(dlg)
    }
    byId('media-file-preview-title').textContent = chip.file.name
    const body = byId('media-file-preview-body')
    dlg.showPopover()
    window.ichorRichPreview?.file(body, chip.file)
  }

  // --- Window capture via getDisplayMedia + sound & flash ---

  function showCaptureFlash() {
    if (document.body?.dataset.captureFlash === 'off') return
    const fl = h('div', { class: 'capture-flash', 'aria-hidden': 'true' })
    document.body.append(fl)
    setTimeout(() => fl.remove(), 260)
  }

  async function captureWindow() {
    const composer = byId('composer')
    if (!composer?._ichorAttach) { toast('Open a thread first to attach a capture.'); return }
    if (!navigator.mediaDevices?.getDisplayMedia) { toast('Screen capture is not supported in this browser.'); return }
    let stream
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })
    } catch (err) {
      if (err?.name !== 'AbortError' && err?.name !== 'NotAllowedError') toast('Could not capture window: ' + err.message)
      return
    }
    try {
      const track = stream.getVideoTracks()[0]
      const settings = track?.getSettings?.() || {}
      const video = document.createElement('video')
      video.srcObject = stream
      video.muted = true
      await video.play()
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
      const w = video.videoWidth || settings.width || 1280
      const ht = video.videoHeight || settings.height || 720
      const canvas = document.createElement('canvas')
      canvas.width = w; canvas.height = ht
      canvas.getContext('2d').drawImage(video, 0, 0, w, ht)
      const blob = await new Promise(r => canvas.toBlob(r, 'image/png'))
      if (!blob) throw Error('Empty capture frame')
      showCaptureFlash()
      const label = track?.label || 'Captured window'
      const file = new File([blob], `capture-${Date.now()}.png`, { type: 'image/png' })
      const snapshot = {
        kind: 'snap-shot',
        capturedAt: new Date().toISOString(),
        appName: settings.displaySurface || 'Window',
        windowTitle: label,
        accessibleText: `Captured ${settings.displaySurface || 'window'}: ${label} (${w}x${ht})`,
        accessibility: { format: 'flat-text', text: `Captured ${label} (${w}x${ht})`, truncated: false },
      }
      await composer._ichorAttach([file], snapshot)
    } finally {
      stream.getTracks().forEach(t => t.stop())
    }
  }

  // --- Inline audio waveform player ---

  function drawWaveform(canvas, peaks, ratio) {
    const ctx = canvas.getContext('2d')
    const w = canvas.width, ht = canvas.height
    ctx.clearRect(0, 0, w, ht)
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#e23255'
    const muted = getComputedStyle(document.documentElement).getPropertyValue('--line-bright').trim() || '#56647b'
    if (!peaks) {
      const trackY = Math.round((ht - 4) / 2)
      ctx.fillStyle = muted
      ctx.fillRect(0, trackY, w, 4)
      if (ratio > 0) {
        ctx.fillStyle = accent
        ctx.fillRect(0, trackY, Math.round(w * Math.min(1, ratio)), 4)
      }
      return
    }
    const count = peaks.length, step = w / count, barW = Math.max(2, step - 2)
    for (let i = 0; i < count; i++) {
      const barH = Math.max(4, Math.round(peaks[i] * (ht - 4)))
      ctx.fillStyle = ratio > 0 && (i / count) <= ratio ? accent : muted
      ctx.fillRect(Math.round(i * step), Math.round((ht - barH) / 2), barW, barH)
    }
  }

  function fmtDur(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '0:00'
    const m = Math.floor(sec / 60), s = Math.floor(sec % 60)
    return `${m}:${String(s).padStart(2, '0')}`
  }

  function hydrateAudio(root) {
    for (const box of (root || document).querySelectorAll('.inline-audio:not([data-audio-ready])')) {
      box.dataset.audioReady = '1'
      const src = box.dataset.src, name = box.dataset.name || 'Audio'
      if (!src) continue
      const audio = h('audio', { preload: 'metadata', src })
      let peaks = null
      const canvas = h('canvas', { width: 144, height: 28, class: 'audio-wave', title: 'Seek ' + name,
        role:'slider', tabindex:0, 'aria-label':'Seek ' + name, 'aria-valuemin':0, 'aria-valuemax':100 })
      const timeEl = h('span', { class: 'muted small num audio-time', text: '0:00' })
      const playBtn = h('button', {
        type: 'button', class: 'btn ghost icon audio-play-btn', dataset: { c: 'media.audio-play' }, 'aria-label': 'Play ' + name, text: '▶',
        onclick: () => {
          if (audio.paused) audio.play().catch(() => toast('Cannot play this recording. Download it and try another player.'))
          else audio.pause()
        },
      })
      const nameEl = h('span', { class: 'audio-name small', text: name })
      const redraw = () => {
        const ratio = audio.duration ? audio.currentTime / audio.duration : 0
        drawWaveform(canvas, peaks, ratio)
        canvas.setAttribute('aria-valuenow', String(Math.round(ratio * 100)))
        timeEl.textContent = audio.duration ? `${fmtDur(audio.currentTime)} / ${fmtDur(audio.duration)}` : fmtDur(audio.currentTime)
        canvas.setAttribute('aria-valuetext', timeEl.textContent)
      }
      audio.addEventListener('play', () => { playBtn.textContent = '❚❚'; playBtn.setAttribute('aria-label', 'Pause ' + name) })
      audio.addEventListener('pause', () => { playBtn.textContent = '▶'; playBtn.setAttribute('aria-label', 'Play ' + name) })
      audio.addEventListener('loadedmetadata', redraw)
      audio.addEventListener('timeupdate', redraw)
      audio.addEventListener('ended', redraw)
      canvas.addEventListener('keydown', e => {
        if (!Number.isFinite(audio.duration)) return
        const to = {ArrowLeft:audio.currentTime - 5, ArrowRight:audio.currentTime + 5, Home:0, End:audio.duration}[e.key]
        if (to === undefined) return
        e.preventDefault()
        e.stopPropagation()
        audio.currentTime = Math.min(audio.duration, Math.max(0, to))
      })
      canvas.addEventListener('click', e => {
        if (!Number.isFinite(audio.duration)) return
        const r = canvas.getBoundingClientRect()
        audio.currentTime = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * audio.duration
        redraw()
      })
      box.replaceChildren(playBtn, h('div', { class: 'audio-body' }, nameEl, h('div', { class: 'audio-row' }, canvas, timeEl)), audio)
      redraw()
      // Keep long recordings streaming. Only small clips need a second copy for the waveform.
      audio.addEventListener('loadedmetadata', async () => {
        if (!box.isConnected || !(audio.duration <= 600) || !src.startsWith('/raw/')) return
        const size = Number(new URL(src, location.href).searchParams.get('size'))
        if (!(size > 0 && size <= 24 * 1024 * 1024)) return
        try {
          const response = await fetch(src)
          if (!response.ok || !box.isConnected) return
          const decoded = await new OfflineAudioContext(1, 1, 16000).decodeAudioData(await response.arrayBuffer())
          const data = decoded.getChannelData(0), count = 36, block = Math.max(1, Math.floor(data.length / count))
          const next = []
          for (let i = 0; i < count; i++) {
            let max = 0
            for (let j = 0; j < block; j++) max = Math.max(max, Math.abs(data[i * block + j] || 0))
            next.push(Math.max(0.12, Math.min(1, max)))
          }
          peaks = next
          canvas.dataset.waveform = 'ready'
          redraw()
        } catch {}
      }, {once:true})
    }
  }

  // --- Markdown image loading frame & error fallback ---

  function hydrateMarkdownMedia(root) {
    for (const box of (root || document).querySelectorAll('.md-media.md-image:not([data-md-ready])')) {
      box.dataset.mdReady = '1'
      const img = box.querySelector('img')
      if (!img) continue
      const done = () => { box.classList.remove('loading') }
      const fail = () => {
        box.classList.remove('loading')
        box.classList.add('md-missing')
        const label = box.dataset.mediaName || img.alt || 'Image'
        box.replaceChildren(h('span', { class: 'md-media-error muted small', text: `Image unavailable: ${label}` }))
      }
      if (img.complete) { if (img.naturalWidth) done(); else fail() }
      else {
        img.addEventListener('load', done, { once: true })
        img.addEventListener('error', fail, { once: true })
      }
      img.addEventListener('click', e => {
        if (box.classList.contains('md-missing')) return
        e.preventDefault()
        openLightboxForElement(box)
      })
    }
  }

  // --- Expanded Media Lightbox, Gallery, Zoom/Pan, Drawing Overlay & Snapshot Details ---

  let lbState = null

  function collectGallery(el) {
    const scope = el.closest('.mine, .it, #images, .turn') || el.parentElement || document
    const nodes = [...scope.querySelectorAll('[data-media-src]')].filter(n => !n.classList.contains('md-missing') && n.dataset.mediaKind !== 'file')
    if (!nodes.includes(el)) nodes.unshift(el)
    return {
      items: nodes.map(n => ({
        el: n,
        src: n.dataset.mediaSrc,
        name: n.dataset.mediaName || 'Media',
        kind: n.dataset.mediaKind || 'image',
        viewer: n.dataset.mediaViewer || '',
        path: n.dataset.mediaPath || '',
        snapshotId: n.dataset.snapshotId || '',
        snapshot: n.snapshot || null,
        draftChip: n.classList.contains('chip') ? n : null,
      })),
      index: Math.max(0, nodes.indexOf(el)),
    }
  }

  async function addMediaToChat(item) {
    const composer = byId('composer')
    if (!composer?._ichorAttach) { toast('Open a thread first to attach media.'); return }
    try {
      const resp = await fetch(item.src)
      if (!resp.ok) throw Error('Could not read the media.')
      const blob = await resp.blob()
      const file = new File([blob], item.name || 'image.png', { type: blob.type || 'image/png' })
      await composer._ichorAttach([file], item.snapshot || null)
      toast(`Added ${file.name} to the message.`, false)
    } catch (err) { toast(err.message || 'Could not attach image.') }
  }

  function downloadUrl(url, name) {
    const a = document.createElement('a')
    a.href = url.includes('/raw/') && !url.includes('download=1') ? `${url}${url.includes('?') ? '&' : '?'}download=1` : url
    a.download = name || 'download'
    document.body.append(a); a.click(); a.remove()
  }

  async function copyImageToClipboard(src) {
    try {
      const resp = await fetch(src)
      const blob = await resp.blob()
      let pngBlob = blob
      if (blob.type !== 'image/png') {
        const bmp = await createImageBitmap(blob)
        const c = document.createElement('canvas')
        c.width = bmp.width; c.height = bmp.height
        c.getContext('2d').drawImage(bmp, 0, 0)
        bmp.close()
        pngBlob = await new Promise(r => c.toBlob(r, 'image/png'))
      }
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })])
      toast('Image copied to clipboard.', false)
    } catch {
      toast('Could not copy image to clipboard.')
    }
  }

  function openLightboxForElement(trigger) {
    const holder = trigger.closest?.('[data-media-src]') || trigger
    if (!holder?.dataset.mediaSrc) return
    const { items, index } = collectGallery(holder)
    openLightbox(items, index, document.activeElement)
  }

  function openLightbox(items, startIndex, returnFocus) {
    closeLightbox()
    const overlay = h('div', { id: 'media-lightbox', class: 'media-lightbox', popover: 'manual', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Media viewer', tabindex: '-1' })
    const titleEl = h('span', { class: 'lb-title grow' })
    const countEl = h('span', { class: 'muted small num lb-count' })
    const zoomEl = h('span', { class: 'muted small num lb-zoom', text: '100%' })
    const headActions = h('div', { class: 'line lb-actions' })
    const header = h('div', { class: 'lb-head' }, titleEl, countEl, zoomEl, headActions)
    const stage = h('div', { class: 'lb-stage' })
    const foot = h('div', { class: 'lb-foot' })

    const state = {
      overlay, items, index: startIndex, returnFocus, zoom: 1, panX: 0, panY: 0, drawing: false,
      snapView: 'picture', snapCache: new Map(), drawTool: 'freehand', drawColor: '#e23255', marks: [],
      stage, titleEl, countEl, zoomEl, headActions, foot,
    }
    lbState = state

    const applyTransform = () => {
      const img = stage.querySelector('.lb-img')
      if (!img) return
      zoomEl.textContent = `${Math.round(state.zoom * 100)}%`
      img.style.transform = `translate(${state.panX}px, ${state.panY}px) scale(${state.zoom})`
      stage.classList.toggle('zoomed', state.zoom > 1)
    }
    const setZoom = next => {
      state.zoom = Math.max(1, Math.min(8, next))
      if (state.zoom <= 1) { state.panX = 0; state.panY = 0 }
      applyTransform()
    }
    state.setZoom = setZoom

    async function loadSnapshot(item) {
      if (item.snapshot) return item.snapshot
      if (!item.snapshotId) return null
      if (state.snapCache.has(item.snapshotId)) return state.snapCache.get(item.snapshotId)
      const data = await fetch(`/media/meta/${item.snapshotId}`).then(r => r.ok ? r.json() : null).catch(() => null)
      if (data && data.kind === 'snap-shot') { state.snapCache.set(item.snapshotId, data); return data }
      return null
    }

    async function renderSlide() {
      const item = state.items[state.index]
      if (!item) return
      state.zoom = 1; state.panX = 0; state.panY = 0; state.drawing = false; state.marks = []
      titleEl.textContent = item.name
      countEl.textContent = state.items.length > 1 ? `${state.index + 1} / ${state.items.length}` : ''
      zoomEl.textContent = item.kind === 'image' ? '100%' : ''
      headActions.replaceChildren()
      foot.replaceChildren()

      const snap = await loadSnapshot(item)
      const isImg = item.kind === 'image'

      if (isImg) {
        headActions.append(
          h('button', { type: 'button', class: 'btn ghost icon', dataset: { c: 'media.zoom-out' }, 'aria-label': 'Zoom out', text: '−', onclick: () => setZoom(state.zoom / 1.4) }),
          h('button', { type: 'button', class: 'btn ghost small', dataset: { c: 'media.zoom-fit' }, text: 'Fit', onclick: () => setZoom(1) }),
          h('button', { type: 'button', class: 'btn ghost icon', dataset: { c: 'media.zoom-in' }, 'aria-label': 'Zoom in', text: '+', onclick: () => setZoom(state.zoom * 1.4) }),
          h('button', { type: 'button', class: 'btn ghost small', dataset: { c: 'media.draw' }, text: 'Draw', onclick: () => startDrawing(item) }),
        )
      }
      if (snap) {
        headActions.append(
          h('button', { type: 'button', class: 'btn ghost small', dataset: { c: 'snapshot.view-picture' }, 'aria-pressed': state.snapView === 'picture', text: 'Picture', onclick: () => { state.snapView = 'picture'; renderSlide() } }),
          h('button', { type: 'button', class: 'btn ghost small', dataset: { c: 'snapshot.view-text' }, 'aria-pressed': state.snapView === 'text', text: 'Text', onclick: () => { state.snapView = 'text'; renderSlide() } }),
          h('button', { type: 'button', class: 'btn ghost small', dataset: { c: 'snapshot.view-json' }, 'aria-pressed': state.snapView === 'json', text: 'JSON', onclick: () => { state.snapView = 'json'; renderSlide() } }),
          h('button', {
            type: 'button', class: 'btn ghost small', dataset: { c: 'snapshot.copy' }, text: 'Copy snapshot',
            onclick: async () => {
              const payload = [
                `# ${snap.appName || 'Capture'}: ${snap.windowTitle || item.name}`,
                snap.accessibleText ? `\n## Extracted text\n${snap.accessibleText}` : '',
                snap.accessibility ? `\n## Accessibility JSON\n${JSON.stringify(snap.accessibility, null, 2)}` : '',
              ].filter(Boolean).join('\n')
              await navigator.clipboard.writeText(payload).catch(() => {})
              toast('Snapshot copied.', false)
            },
          }),
        )
      }
      if (isImg && byId('composer')) {
        headActions.append(h('button', { type: 'button', class: 'btn ghost small', dataset: { c: 'media.add-to-chat' }, text: 'Add to chat', onclick: () => addMediaToChat(item) }))
      }
      headActions.append(
        h('button', { type: 'button', class: 'btn ghost small', dataset: { c: 'media.download' }, text: 'Save', onclick: () => downloadUrl(item.src, item.name) }),
        h('button', { type: 'button', class: 'btn ghost icon', dataset: { c: 'media.close' }, 'aria-label': 'Close', text: '×', onclick: closeLightbox }),
      )

      stage.replaceChildren()
      if (state.items.length > 1) {
        stage.append(
          h('button', { type: 'button', class: 'btn ghost lb-nav lb-prev', dataset: { c: 'media.prev' }, 'aria-label': 'Previous', text: '‹', onclick: () => step(-1) }),
          h('button', { type: 'button', class: 'btn ghost lb-nav lb-next', dataset: { c: 'media.next' }, 'aria-label': 'Next', text: '›', onclick: () => step(1) }),
        )
      }

      if (snap && state.snapView === 'text') {
        stage.append(h('pre', { class: 'lb-snap-data', text: snap.accessibleText || 'No extracted text available.' }))
        return
      }
      if (snap && state.snapView === 'json') {
        stage.append(h('pre', { class: 'lb-snap-data', text: JSON.stringify(snap.accessibility || snap, null, 2) }))
        return
      }

      if (item.kind === 'video') {
        const vid = h('video', { class: 'lb-video', controls: true, autoplay: true, playsinline: true, src: item.src, 'aria-label': item.name })
        stage.append(vid)
        if (!overlay.contains(document.activeElement)) overlay.focus({ preventScroll: true })
      } else {
        const img = h('img', { class: 'lb-img', src: item.src, alt: item.name, draggable: false })
        let drag = null, moved = false
        img.addEventListener('pointerdown', e => {
          if (state.drawing || e.button !== 0) return
          moved = false
          if (state.zoom > 1) {
            drag = { x: e.clientX, y: e.clientY, px: state.panX, py: state.panY }
            try { img.setPointerCapture?.(e.pointerId) } catch {}
          }
        })
        img.addEventListener('pointermove', e => {
          if (!drag) return
          const dx = e.clientX - drag.x, dy = e.clientY - drag.y
          if (Math.hypot(dx, dy) > 4) moved = true
          state.panX = drag.px + dx
          state.panY = drag.py + dy
          applyTransform()
        })
        img.addEventListener('pointerup', () => { drag = null })
        img.addEventListener('click', e => {
          if (state.drawing || moved) { moved = false; return }
          e.stopPropagation()
          setZoom(state.zoom > 1.05 ? 1 : 2)
        })
        stage.append(h('div', { class: 'lb-img-wrap' }, img))
        if (!overlay.contains(document.activeElement)) overlay.focus({ preventScroll: true })
      }
    }

    function step(dir) {
      if (state.drawing) return
      state.snapView = 'picture'
      state.index = (state.index + dir + state.items.length) % state.items.length
      renderSlide()
    }
    state.step = step

    // --- Drawing overlay inside the lightbox (`t3.media.draw`) ---

    function startDrawing(item) {
      const wrap = stage.querySelector('.lb-img-wrap'), img = stage.querySelector('.lb-img')
      if (!wrap || !img) return
      state.drawing = true
      state.zoom = 1; state.panX = 0; state.panY = 0
      applyTransform()
      state.drawTool = 'freehand'
      state.drawColor = '#e23255'
      state.marks = []

      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      svg.setAttribute('class', 'draw-svg')
      const syncBox = () => {
        const w = img.naturalWidth || img.clientWidth || 600, ht = img.naturalHeight || img.clientHeight || 400
        svg.setAttribute('viewBox', `0 0 ${w} ${ht}`)
      }
      syncBox()
      wrap.append(svg)

      const toPt = e => {
        const r = svg.getBoundingClientRect()
        const w = img.naturalWidth || r.width, ht = img.naturalHeight || r.height
        return { x: ((e.clientX - r.left) / Math.max(1, r.width)) * w, y: ((e.clientY - r.top) / Math.max(1, r.height)) * ht }
      }

      const redrawSvg = () => {
        svg.replaceChildren()
        for (const m of state.marks) {
          if (m.kind === 'freehand') {
            const d = m.points.map((p, i) => `${i ? 'L' : 'M'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ')
            const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
            path.setAttribute('d', d); path.setAttribute('fill', 'none'); path.setAttribute('stroke', m.color); path.setAttribute('stroke-width', String(m.width)); path.setAttribute('stroke-linecap', 'round'); path.setAttribute('stroke-linejoin', 'round')
            path.dataset.markId = String(m.id)
            svg.append(path)
          } else if (m.kind === 'arrow') {
            const { from, to, color, width } = m
            const angle = Math.atan2(to.y - from.y, to.x - from.x), head = Math.max(width * 4, 14)
            const lx = to.x - head * Math.cos(angle - Math.PI / 7), ly = to.y - head * Math.sin(angle - Math.PI / 7)
            const rx = to.x - head * Math.cos(angle + Math.PI / 7), ry = to.y - head * Math.sin(angle + Math.PI / 7)
            const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
            path.setAttribute('d', `M ${from.x} ${from.y} L ${to.x} ${to.y} M ${lx} ${ly} L ${to.x} ${to.y} L ${rx} ${ry}`)
            path.setAttribute('fill', 'none'); path.setAttribute('stroke', color); path.setAttribute('stroke-width', String(width)); path.setAttribute('stroke-linecap', 'round')
            path.dataset.markId = String(m.id)
            svg.append(path)
          } else if (m.kind === 'text') {
            const t = document.createElementNS('http://www.w3.org/2000/svg', 'text')
            t.setAttribute('x', String(m.x)); t.setAttribute('y', String(m.y)); t.setAttribute('fill', m.color)
            t.setAttribute('font-size', String(m.size)); t.setAttribute('font-weight', '600'); t.setAttribute('font-family', 'system-ui, sans-serif')
            t.textContent = m.text
            t.dataset.markId = String(m.id)
            svg.append(t)
          }
        }
      }

      let active = null, nextMarkId = 1
      const strokeWidth = () => Math.max(3, Math.round((img.naturalWidth || 800) / 180))
      const eraseAt = pt => {
        const tol = strokeWidth() * 4
        const before = state.marks.length
        state.marks = state.marks.filter(m => {
          if (m.kind === 'freehand') return !m.points.some(p => Math.hypot(p.x - pt.x, p.y - pt.y) < tol)
          if (m.kind === 'arrow') return Math.hypot(m.from.x - pt.x, m.from.y - pt.y) >= tol && Math.hypot(m.to.x - pt.x, m.to.y - pt.y) >= tol && Math.hypot((m.from.x + m.to.x) / 2 - pt.x, (m.from.y + m.to.y) / 2 - pt.y) >= tol
          if (m.kind === 'text') return Math.hypot(m.x - pt.x, m.y - pt.y) >= tol * 2
          return true
        })
        if (state.marks.length !== before) redrawSvg()
      }

      const textRow = h('div', { class: 'line draw-text-row', hidden: true })
      const textInput = h('input', { type: 'text', placeholder: 'Label text…', 'aria-label': 'Annotation text', dataset: { c: 'draw.text-input' } })
      let pendingTextPt = null
      const commitText = () => {
        const val = textInput.value.trim()
        if (val && pendingTextPt) {
          state.marks.push({ id: nextMarkId++, kind: 'text', x: pendingTextPt.x, y: pendingTextPt.y, text: val, color: state.drawColor, size: Math.max(18, strokeWidth() * 5) })
          redrawSvg()
        }
        textInput.value = ''
        textRow.hidden = true
        pendingTextPt = null
      }
      textRow.append(textInput, h('button', { type: 'button', class: 'btn main small', dataset: { c: 'draw.text-add' }, text: 'Place', onclick: commitText }))
      textInput.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); commitText() } })

      svg.addEventListener('pointerdown', e => {
        if (e.button !== 0) return
        const pt = toPt(e)
        if (state.drawTool === 'erase') { active = { erase: true }; eraseAt(pt); return }
        if (state.drawTool === 'text') {
          pendingTextPt = pt
          textRow.hidden = false
          textInput.focus()
          return
        }
        try { svg.setPointerCapture?.(e.pointerId) } catch {}
        if (state.drawTool === 'freehand') {
          active = { id: nextMarkId++, kind: 'freehand', color: state.drawColor, width: strokeWidth(), points: [pt] }
          state.marks.push(active)
        } else if (state.drawTool === 'arrow') {
          active = { id: nextMarkId++, kind: 'arrow', color: state.drawColor, width: strokeWidth(), from: pt, to: pt }
          state.marks.push(active)
        }
        redrawSvg()
      })
      svg.addEventListener('pointermove', e => {
        if (!active) return
        const pt = toPt(e)
        if (active.erase) { eraseAt(pt); return }
        if (active.kind === 'freehand') active.points.push(pt)
        else if (active.kind === 'arrow') active.to = pt
        redrawSvg()
      })
      svg.addEventListener('pointerup', () => { active = null })

      const toolBtns = []
      const setTool = t => {
        state.drawTool = t
        toolBtns.forEach(b => b.setAttribute('aria-pressed', b.dataset.tool === t ? 'true' : 'false'))
      }
      state.setDrawTool = setTool
      state.drawUndo = () => { if (state.marks.length) { state.marks.pop(); redrawSvg() } }

      for (const [id, label, key] of [['freehand', 'Draw (D)', 'draw.freehand'], ['arrow', 'Arrow (A)', 'draw.arrow'], ['text', 'Text (T)', 'draw.text'], ['erase', 'Erase (E)', 'draw.erase']]) {
        const b = h('button', { type: 'button', class: 'btn ghost small', dataset: { c: key, tool: id }, 'aria-pressed': id === 'freehand', text: label, onclick: () => setTool(id) })
        toolBtns.push(b)
      }
      const colors = ['#e23255', '#a855f7', '#f59e0b', '#22c55e', '#ffffff', '#000000']
      const swatches = colors.map(col => h('button', {
        type: 'button', class: 'draw-swatch', dataset: { c: 'draw.color', color: col }, 'aria-label': 'Color ' + col, 'aria-pressed': col === state.drawColor,
        style: `background:${col}`,
        onclick: e => {
          state.drawColor = col
          swatches.forEach(s => s.setAttribute('aria-pressed', s === e.currentTarget ? 'true' : 'false'))
        },
      }))

      const finishDraw = async () => {
        if (!textRow.hidden && textInput.value.trim()) commitText()
        const w = img.naturalWidth || img.clientWidth || 600, ht = img.naturalHeight || img.clientHeight || 400
        const canvas = document.createElement('canvas')
        canvas.width = w; canvas.height = ht
        const ctx = canvas.getContext('2d')
        ctx.drawImage(img, 0, 0, w, ht)
        ctx.lineCap = 'round'; ctx.lineJoin = 'round'
        for (const m of state.marks) {
          if (m.kind === 'freehand' && m.points.length) {
            ctx.strokeStyle = m.color; ctx.lineWidth = m.width
            ctx.beginPath()
            m.points.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y))
            ctx.stroke()
          } else if (m.kind === 'arrow') {
            const { from, to, color, width } = m
            const angle = Math.atan2(to.y - from.y, to.x - from.x), head = Math.max(width * 4, 14)
            ctx.strokeStyle = color; ctx.lineWidth = width
            ctx.beginPath()
            ctx.moveTo(from.x, from.y); ctx.lineTo(to.x, to.y)
            ctx.moveTo(to.x - head * Math.cos(angle - Math.PI / 7), to.y - head * Math.sin(angle - Math.PI / 7))
            ctx.lineTo(to.x, to.y)
            ctx.lineTo(to.x - head * Math.cos(angle + Math.PI / 7), to.y - head * Math.sin(angle + Math.PI / 7))
            ctx.stroke()
          } else if (m.kind === 'text') {
            ctx.font = `600 ${m.size}px system-ui, sans-serif`
            ctx.fillStyle = m.color
            ctx.fillText(m.text, m.x, m.y)
          }
        }
        const blob = await new Promise(r => canvas.toBlob(r, 'image/png'))
        if (!blob) { toast('Could not save marked image.'); return }
        const outName = (item.name || 'marked').replace(/\.[^.]+$/, '') + '-marked.png'
        const file = new File([blob], outName, { type: 'image/png' })
        const composer = byId('composer')
        if (item.draftChip && composer?.replaceChipFile) {
          await composer.replaceChipFile(item.draftChip, file)
          toast(`Updated ${outName}.`, false)
        } else if (composer?._ichorAttach) {
          await composer._ichorAttach([file])
          toast(`Added ${outName} to the message.`, false)
        }
        closeLightbox()
      }

      foot.replaceChildren(
        h('div', { class: 'line draw-bar' },
          ...toolBtns,
          h('div', { class: 'line draw-colors' }, ...swatches),
          h('button', { type: 'button', class: 'btn ghost small', dataset: { c: 'draw.undo' }, text: 'Undo', onclick: () => state.drawUndo() }),
          h('button', { type: 'button', class: 'btn ghost small', dataset: { c: 'draw.cancel' }, text: 'Cancel', onclick: () => { state.drawing = false; renderSlide() } }),
          h('button', { type: 'button', class: 'btn main small', dataset: { c: 'draw.done' }, text: 'Done', onclick: finishDraw }),
        ),
        textRow,
      )
    }

    // Ctrl+wheel / trackpad pinch zoom & two-finger touch pinch
    stage.addEventListener('wheel', e => {
      if (!e.ctrlKey || state.drawing) return
      e.preventDefault()
      const factor = Math.exp(-e.deltaY * 0.008)
      setZoom(state.zoom * factor)
    }, { passive: false })

    let pinchDist = 0
    stage.addEventListener('touchstart', e => {
      if (e.touches.length === 2) pinchDist = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY)
    }, { passive: true })
    stage.addEventListener('touchmove', e => {
      if (e.touches.length === 2 && pinchDist > 0 && !state.drawing) {
        e.preventDefault()
        const d = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY)
        setZoom(state.zoom * (d / pinchDist))
        pinchDist = d
      }
    }, { passive: false })

    overlay.addEventListener('click', e => { if (e.target === overlay || e.target === stage) closeLightbox() })
    overlay.append(header, stage, foot)
    document.body.append(overlay)
    try { overlay.showPopover() } catch {}
    overlay.focus({ preventScroll: true })
    renderSlide()
  }

  function closeLightbox() {
    if (!lbState) return
    const { overlay, returnFocus } = lbState
    lbState = null
    try { if (overlay.matches(':popover-open')) overlay.hidePopover() } catch {}
    overlay.remove()
    if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true })
  }

  window.addEventListener('keydown', e => {
    if (lbState) {
      if (e.target?.localName === 'input' || e.target?.localName === 'textarea') {
        if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); e.target.closest('.draw-text-row').hidden = true }
        return
      }
      if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); closeLightbox(); return }
      if (lbState.drawing) {
        const k = e.key.toLowerCase()
        if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); e.stopImmediatePropagation(); lbState.drawUndo?.(); return }
        const map = { d: 'freehand', a: 'arrow', t: 'text', e: 'erase' }
        if (!e.ctrlKey && !e.metaKey && map[k]) { e.preventDefault(); e.stopImmediatePropagation(); lbState.setDrawTool?.(map[k]); return }
        return
      }
      if (e.key === 'ArrowLeft' && lbState.items.length > 1) { e.preventDefault(); e.stopImmediatePropagation(); lbState.step(-1); return }
      if (e.key === 'ArrowRight' && lbState.items.length > 1) { e.preventDefault(); e.stopImmediatePropagation(); lbState.step(1); return }
      if (e.key === '+' || e.key === '=') { e.preventDefault(); e.stopImmediatePropagation(); lbState.setZoom(lbState.zoom * 1.4); return }
      if (e.key === '-') { e.preventDefault(); e.stopImmediatePropagation(); lbState.setZoom(lbState.zoom / 1.4); return }
      if (e.key === '0') { e.preventDefault(); e.stopImmediatePropagation(); lbState.setZoom(1); return }
      return
    }
    if (e.key === 'Escape') {
      const large = document.querySelector('.frame.large')
      if (large) {
        e.preventDefault()
        e.stopImmediatePropagation()
        const btn = large.querySelector('[data-c$=".page.large"]')
        if (btn) toggleFrameLarge(btn)
      }
    }
  }, true)

  // --- Right-click context menu on media (`t3.media.actions`) ---

  function ensureMediaMenu() {
    let menu = byId('media-menu')
    if (!menu) {
      menu = h('div', { id: 'media-menu', class: 'menu context', popover: 'manual', role: 'menu', tabindex: '-1' })
      document.body.append(menu)
      document.addEventListener('click', e => { if (menu.matches(':popover-open') && !menu.contains(e.target)) menu.hidePopover() })
      document.addEventListener('keydown', e => { if (e.key === 'Escape' && menu.matches(':popover-open')) menu.hidePopover() })
    }
    return menu
  }

  document.addEventListener('contextmenu', e => {
    const holder = e.target.closest?.('[data-media-src]')
    if (!holder) return
    e.preventDefault()
    const item = {
      el: holder,
      src: holder.dataset.mediaSrc,
      name: holder.dataset.mediaName || 'Media',
      kind: holder.dataset.mediaKind || 'image',
      viewer: holder.dataset.mediaViewer || '',
      path: holder.dataset.mediaPath || holder.dataset.mediaSrc,
      draftChip: holder.classList.contains('chip') ? holder : null,
    }
    const menu = ensureMediaMenu()
    const hide = () => { if (menu.matches(':popover-open')) menu.hidePopover() }
    const rows = [
      h('button', { type: 'button', class: 'item', dataset: { c: 'media.ctx-save' }, text: 'Save', onclick: () => { hide(); downloadUrl(item.src, item.name) } }),
    ]
    if (item.kind === 'image') {
      rows.push(h('button', { type: 'button', class: 'item', dataset: { c: 'media.ctx-copy-image' }, text: 'Copy image', onclick: () => { hide(); copyImageToClipboard(item.src) } }))
    }
    rows.push(h('button', {
      type: 'button', class: 'item', dataset: { c: 'media.ctx-copy-path' }, text: item.path.startsWith('http') ? 'Copy address' : 'Copy path',
      onclick: async () => { hide(); await navigator.clipboard.writeText(item.path).catch(() => {}); toast('Copied to clipboard.', false) },
    }))
    if (item.viewer) {
      rows.push(h('button', { type: 'button', class: 'item', dataset: { c: 'media.ctx-viewer' }, text: 'Open in file viewer', onclick: () => { hide(); window.ichor?.visit(item.viewer) } }))
    }
    if (item.kind === 'image' && byId('composer')) {
      rows.push(h('button', { type: 'button', class: 'item', dataset: { c: 'media.ctx-attach' }, text: 'Add to chat', onclick: () => { hide(); addMediaToChat(item) } }))
    }
    menu.replaceChildren(...rows)
    menu.style.left = `${Math.min(e.clientX, innerWidth - 200)}px`
    menu.style.top = `${Math.min(e.clientY, innerHeight - 220)}px`
    menu.showPopover()
  })

  // --- Enhance panel `.picture-box` with Ctrl+scroll, keys & drag pan (`t3.media.zoom`) ---

  function enhancePanelPictures(root) {
    for (const box of (root || document).querySelectorAll('.picture-box:not([data-zoom-ready])')) {
      box.dataset.zoomReady = '1'
      box.tabIndex = 0
      const pic = box.closest('.picture')
      box.addEventListener('wheel', e => {
        if (!e.ctrlKey) return
        e.preventDefault()
        window.ichorZoom?.(box, e.deltaY < 0 ? 1.2 : 0.85)
      }, { passive: false })
      box.addEventListener('keydown', e => {
        if (e.key === '+' || e.key === '=') { e.preventDefault(); window.ichorZoom?.(box, 1.25) }
        else if (e.key === '-') { e.preventDefault(); window.ichorZoom?.(box, 0.8) }
        else if (e.key === '0') { e.preventDefault(); window.ichorZoom?.(box, 0) }
      })
      let drag = null
      box.addEventListener('pointerdown', e => {
        if (e.button !== 0 || box.scrollWidth <= box.clientWidth && box.scrollHeight <= box.clientHeight) return
        drag = { x: e.clientX, y: e.clientY, sl: box.scrollLeft, st: box.scrollTop }
        try { box.setPointerCapture?.(e.pointerId) } catch {}
      })
      box.addEventListener('pointermove', e => {
        if (!drag) return
        box.scrollLeft = drag.sl - (e.clientX - drag.x)
        box.scrollTop = drag.st - (e.clientY - drag.y)
      })
      box.addEventListener('pointerup', () => { drag = null })
      if (pic && !pic.querySelector('[data-c="picture.large"]')) {
        const bar = pic.querySelector('.line')
        const img = box.querySelector('img')
        if (bar && img) {
          bar.append(h('button', { type: 'button', class: 'btn ghost small', dataset: { c: 'picture.large' }, text: 'Expand', onclick: () => openLightboxForElement(img) }))
        }
      }
    }
  }

  // --- HTML Render frames: theme sync, large dialog zoom & Escape ---

  function currentFrameTheme() {
    const mode = document.documentElement.dataset.mode || 'dark'
    const appearance = mode === 'light' || (mode === 'system' && matchMedia('(prefers-color-scheme: light)').matches) ? 'light' : 'dark'
    const cs = getComputedStyle(document.documentElement)
    const pick = v => cs.getPropertyValue(v).trim()
    return {
      ichor: 'theme',
      appearance,
      variables: {
        '--background': pick('--card') || (appearance === 'light' ? '#ffffff' : '#0a0c10'),
        '--foreground': pick('--text') || (appearance === 'light' ? '#14181f' : '#f6f8fb'),
        '--muted': pick('--raised'),
        '--muted-foreground': pick('--muted'),
        '--card': pick('--card'),
        '--card-foreground': pick('--text'),
        '--popover': pick('--raised'),
        '--popover-foreground': pick('--text'),
        '--secondary': pick('--active'),
        '--secondary-foreground': pick('--soft'),
        '--border': pick('--line'),
        '--input': pick('--line-strong'),
        '--ring': pick('--accent'),
        '--primary': pick('--accent-deep'),
        '--primary-foreground': pick('--accent-ink'),
        '--accent': pick('--accent'),
        '--accent-foreground': pick('--bg'),
        '--destructive': pick('--bad'),
        '--warning': pick('--ask'),
        '--success': pick('--good'),
        '--info': pick('--sky'),
        '--code-background': pick('--code-bg'),
        '--code-foreground': pick('--code-text'),
      },
    }
  }

  function pushThemeToFrame(iframe) {
    try { iframe?.contentWindow?.postMessage(currentFrameTheme(), '*') } catch {}
  }
  function pushThemeToAllFrames() {
    for (const f of document.querySelectorAll('iframe[data-ichor-frame]')) pushThemeToFrame(f)
  }

  new MutationObserver(pushThemeToAllFrames).observe(document.documentElement, { attributes: true, attributeFilter: ['data-mode', 'style', 'class'] })
  matchMedia('(prefers-color-scheme: light)').addEventListener('change', pushThemeToAllFrames)
  addEventListener('ichor-look', pushThemeToAllFrames)
  // A page that was ready before this script listened hears it now, and every other one when it has loaded.
  pushThemeToAllFrames()
  document.addEventListener('load', e => { if (e.target.matches?.('iframe[data-ichor-frame]')) pushThemeToFrame(e.target) }, true)

  addEventListener('message', event => {
    if (event.origin !== 'null' || !event.data) return
    if (event.data.ichor === 'ready') {
      for (const f of document.querySelectorAll('iframe[data-ichor-frame]')) {
        if (f.contentWindow === event.source) pushThemeToFrame(f)
      }
    } else if (event.data.ichor === 'escape') {
      const large = document.querySelector('.frame.large')
      const btn = large?.querySelector('[data-c$=".page.large"]')
      if (btn) toggleFrameLarge(btn)
    }
  })

  function frameZoom(el, delta) {
    const card = el.closest('.frame'), iframe = card?.querySelector('iframe[data-ichor-frame]')
    if (!iframe) return
    const cur = Number(card.dataset.zoom || 1)
    const next = delta === 0 ? 1 : Math.max(0.5, Math.min(2.5, Math.round((cur + delta) * 100) / 100))
    card.dataset.zoom = String(next)
    iframe.style.transformOrigin = 'top left'
    iframe.style.transform = next === 1 ? '' : `scale(${next})`
    iframe.style.width = next === 1 ? '100%' : `${(100 / next).toFixed(2)}%`
    iframe.style.height = next === 1 ? '' : `${(100 / next).toFixed(2)}%`
    const resetBtn = card.querySelector('[data-c="frame.zoom-reset"] span')
    if (resetBtn) resetBtn.textContent = `${Math.round(next * 100)}%`
  }

  function toggleFrameLarge(el) {
    const card = el.closest('.frame')
    if (!card) return
    const opening = !card.classList.contains('large')
    card.classList.toggle('large', opening)
    if (el.firstElementChild) el.firstElementChild.textContent = opening ? 'Close' : 'Open large'
    if (opening) {
      card.tabIndex = -1
      card.focus({ preventScroll: true })
    } else {
      frameZoom(el, 0)
    }
  }

  // --- Browser panel annotations (`t3.annotate.*`) & browser snapshot (`t3.snapshot.details`) ---

  async function askBrowserInspect(thread, action, fields = {}) {
    const start = await fetch(`/media/browser/${thread}/${action}`, { method: 'POST', body: new URLSearchParams(fields) })
    if (!start.ok) throw Error('Could not reach the browser of this thread.')
    const data = await start.json()
    if (data.error) throw Error(data.error)
    const deadline = performance.now() + 12000
    while (performance.now() < deadline) {
      await new Promise(r => setTimeout(r, 80))
      const ans = await fetch(`/media/browser/${thread}/answer?id=${encodeURIComponent(data.id)}`)
      if (!ans.ok) throw Error('Could not read browser response.')
      const res = await ans.json()
      if (res.waiting) continue
      if (res.error) throw Error(res.error)
      return JSON.parse(res.text || '{}')
    }
    throw Error('The browser did not answer in time.')
  }

  async function captureBrowserSnapshot(el) {
    const section = el.closest('[data-browser]'), thread = section?.dataset.thread
    const composer = byId('composer')
    if (!thread || !composer?._ichorAttach) { toast('Open a page in the browser first.'); return }
    try {
      const res = await askBrowserInspect(thread, 'snapshot')
      if (!res.screenshot) throw Error('No screenshot captured.')
      const bin = atob(res.screenshot), arr = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
      const file = new File([arr], `snapshot-${Date.now()}.jpg`, { type: 'image/jpeg' })
      const snapshot = Object.assign({ kind: 'snap-shot', accessibleText: res.accessibleText || '' }, res.meta || {})
      snapshot.accessibleText = res.accessibleText || snapshot.accessibleText || ''
      showCaptureFlash()
      await composer._ichorAttach([file], snapshot)
      toast('Captured browser snapshot into the message.', false)
    } catch (err) { toast(err.message || 'Could not capture snapshot.') }
  }

  let annState = null

  function toggleBrowserAnnotate(el) {
    const section = el.closest('[data-browser]')
    const ui = section?.querySelector('#browser-annotate')
    const svg = section?.querySelector('.annotate-layer')
    if (!section || !ui || !svg) return
    const active = !section.classList.contains('annotating')
    section.classList.toggle('annotating', active)
    ui.hidden = !active
    svg.toggleAttribute('hidden', !active)
    el.setAttribute('aria-pressed', active ? 'true' : 'false')
    if (!active) { annState = null; svg.replaceChildren(); return }

    const thread = section.dataset.thread
    const pageBox = section.querySelector('.browser-page')
    annState = {
      section, thread, svg, pageBox, tool: 'pick', elements: [], regions: [], strokes: [], styleChanges: [],
      comment: '', activeElement: null, listening: false, recognition: null,
    }

    const toolBtns = []
    const setTool = t => {
      annState.tool = t
      toolBtns.forEach(b => b.setAttribute('aria-pressed', b.dataset.tool === t ? 'true' : 'false'))
    }
    for (const [id, label, c] of [['pick', 'Pick element', 'annotate.pick'], ['region', 'Region', 'annotate.region'], ['draw', 'Draw', 'annotate.draw'], ['erase', 'Erase', 'annotate.erase']]) {
      toolBtns.push(h('button', { type: 'button', class: 'btn ghost small', dataset: { c, tool: id }, 'aria-pressed': id === 'pick', text: label, onclick: () => setTool(id) }))
    }

    const summaryEl = h('div', { class: 'muted small annotate-summary', text: 'Click the page to pick an element, or mark regions and draw.' })
    const styleBox = h('div', { class: 'stack annotate-styles', hidden: true })
    const propInput = h('input', { type: 'text', placeholder: 'CSS property (e.g. color)', 'aria-label': 'CSS property', dataset: { c: 'annotate.style-prop' } })
    const valInput = h('input', { type: 'text', placeholder: 'New value (e.g. #e23255)', 'aria-label': 'CSS value', dataset: { c: 'annotate.style-val' } })
    const styleList = h('div', { class: 'stack small muted' })
    const applyStyleBtn = h('button', { type: 'button', class: 'btn small', dataset: { c: 'annotate.style-apply' }, text: 'Apply style', disabled: true })
    const syncStyleBtn = () => {
      applyStyleBtn.disabled = !(propInput.value.trim() && valInput.value.trim())
      propInput.dataset.len = String(propInput.value.length)
      valInput.dataset.len = String(valInput.value.length)
    }
    propInput.addEventListener('input', syncStyleBtn)
    valInput.addEventListener('input', syncStyleBtn)
    const applyStyle = async () => {
      const target = annState?.activeElement
      const prop = propInput.value.trim(), value = valInput.value.trim()
      if (!target || !prop) return
      try {
        const ch = await askBrowserInspect(thread, 'style', { selector: target.selector, prop, value })
        if (ch.error) throw Error(ch.error)
        annState.styleChanges.push(ch)
        styleList.append(h('div', { text: `${ch.selector}: ${ch.property}: ${ch.previousValue} → ${ch.value}` }))
        valInput.value = ''
        syncStyleBtn()
      } catch (err) { toast(err.message) }
    }
    applyStyleBtn.onclick = applyStyle
    styleBox.append(
      h('div', { class: 'line' }, propInput, valInput, applyStyleBtn),
      styleList,
    )

    const commentInput = h('textarea', { rows: '2', placeholder: 'Comment on marked areas…', 'aria-label': 'Annotation comment', dataset: { c: 'annotate.comment' } })
    commentInput.addEventListener('input', () => {
      if (annState) annState.comment = commentInput.value
      commentInput.dataset.len = String(commentInput.value.length)
    })
    const voiceBtn = h('button', {
      type: 'button', class: 'btn ghost small', dataset: { c: 'annotate.voice' }, 'aria-pressed': 'false', text: 'Dictate',
      onclick: () => toggleAnnotationVoice(voiceBtn, commentInput),
    })
    commentInput.voiceButton = voiceBtn

    const submitAnnotation = async sendNow => {
      if (!annState) return
      const img = section.querySelector('#browser-image')
      if (!annState.elements.length && !annState.regions.length && !annState.strokes.length && !annState.comment.trim()) {
        toast('Pick an element or mark an area first.')
        return
      }
      // Compute bounding box and crop screenshot with drawn marks.
      let croppedFile = null
      if (img?.naturalWidth && !img.hidden) {
        const boxes = [
          ...annState.elements.map(e => e.rect),
          ...annState.regions.map(r => r.rect),
          ...annState.strokes.map(s => s.bounds),
        ].filter(Boolean)
        let x0 = 0, y0 = 0, x1 = img.naturalWidth, y1 = img.naturalHeight
        if (boxes.length) {
          x0 = Math.max(0, Math.min(...boxes.map(b => b.x)) - 20)
          y0 = Math.max(0, Math.min(...boxes.map(b => b.y)) - 20)
          x1 = Math.min(img.naturalWidth, Math.max(...boxes.map(b => b.x + b.width)) + 20)
          y1 = Math.min(img.naturalHeight, Math.max(...boxes.map(b => b.y + b.height)) + 20)
        }
        const cw = Math.max(24, Math.round(x1 - x0)), ch = Math.max(24, Math.round(y1 - y0))
        const canvas = document.createElement('canvas')
        canvas.width = cw; canvas.height = ch
        const ctx = canvas.getContext('2d')
        ctx.drawImage(img, x0, y0, cw, ch, 0, 0, cw, ch)
        ctx.strokeStyle = '#e23255'; ctx.lineWidth = 3
        for (const e of annState.elements) ctx.strokeRect(e.rect.x - x0, e.rect.y - y0, e.rect.width, e.rect.height)
        for (const r of annState.regions) ctx.strokeRect(r.rect.x - x0, r.rect.y - y0, r.rect.width, r.rect.height)
        ctx.strokeStyle = '#f59e0b'; ctx.lineCap = 'round'; ctx.lineJoin = 'round'
        for (const s of annState.strokes) {
          ctx.beginPath()
          s.points.forEach((p, i) => i ? ctx.lineTo(p.x - x0, p.y - y0) : ctx.moveTo(p.x - x0, p.y - y0))
          ctx.stroke()
        }
        const blob = await new Promise(r => canvas.toBlob(r, 'image/png'))
        if (blob) croppedFile = new File([blob], `annotation-${Date.now()}.png`, { type: 'image/png' })
      }
      const singleEl = annState.elements.length === 1 && !annState.regions.length && !annState.strokes.length && !annState.styleChanges.length && !annState.comment.trim()
      const kind = singleEl ? 'element' : 'annotation'
      const label = singleEl
        ? (annState.elements[0].componentName || annState.elements[0].selector || `<${annState.elements[0].tagName}>`)
        : (annState.comment.trim().slice(0, 48) || `Page annotation (${annState.elements.length + annState.regions.length + annState.strokes.length})`)
      const elements = annState.elements.map(e => ({
        page: e.pageUrl, title: e.pageTitle, tag: e.tagName, selector: e.selector, html: e.htmlPreview,
        styles: e.styles, component: e.componentName || '',
        source: e.source ? `${e.source.fileName}:${e.source.lineNumber}:${e.source.columnNumber}` : '',
      }))
      const payload = singleEl ? elements[0] : {
        page: elements[0]?.page || section.querySelector('[name=url]')?.value || '',
        title: elements[0]?.title || '',
        comment: annState.comment.trim(),
        elements,
        marks: [
          ...annState.regions.map(({rect}) => `Area at ${rect.x},${rect.y}, ${rect.width} by ${rect.height}`),
          ...annState.strokes.map(({points}) => `Stroke through ${points.map(p => `${Math.round(p.x)},${Math.round(p.y)}`).join(' ')}`),
        ],
        changes: annState.styleChanges.map(ch => `${ch.selector}: ${ch.property} from ${ch.previousValue} to ${ch.value}`),
      }
      const composer = byId('composer')
      if (croppedFile && composer?._ichorAttach) await composer._ichorAttach([croppedFile])
      window.ichor?.chip?.({ kind, label, value: JSON.stringify(payload, null, 2) })
      toggleBrowserAnnotate(el)
      if (sendNow && composer) composer.requestSubmit()
    }

    ui.replaceChildren(
      h('div', { class: 'line' }, ...toolBtns),
      summaryEl,
      styleBox,
      h('div', { class: 'line' }, commentInput, voiceBtn),
      h('div', { class: 'line' },
        h('button', { type: 'button', class: 'btn small', dataset: { c: 'annotate.attach' }, text: 'Attach', onclick: () => submitAnnotation(false) }),
        h('button', { type: 'button', class: 'btn main small', dataset: { c: 'annotate.send' }, text: 'Send', onclick: () => submitAnnotation(true) }),
      ),
    )

    const redrawLayer = () => {
      const img = section.querySelector('#browser-image')
      const w = img?.naturalWidth || 1280, ht = img?.naturalHeight || 800
      svg.setAttribute('viewBox', `0 0 ${w} ${ht}`)
      svg.replaceChildren()
      annState.elements.forEach((elItem, idx) => {
        const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect')
        r.setAttribute('x', elItem.rect.x); r.setAttribute('y', elItem.rect.y); r.setAttribute('width', elItem.rect.width); r.setAttribute('height', elItem.rect.height)
        r.setAttribute('fill', 'rgba(226,50,85,0.16)'); r.setAttribute('stroke', '#e23255'); r.setAttribute('stroke-width', '5')
        svg.append(r)
        const t = document.createElementNS('http://www.w3.org/2000/svg', 'text')
        t.setAttribute('x', elItem.rect.x + 6); t.setAttribute('y', Math.max(28, elItem.rect.y - 6)); t.setAttribute('fill', '#e23255'); t.setAttribute('font-size', '26'); t.setAttribute('font-weight', '700')
        t.textContent = `#${idx + 1} ${elItem.componentName || elItem.tagName}`
        svg.append(t)
      })
      annState.regions.forEach(reg => {
        const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect')
        r.setAttribute('x', reg.rect.x); r.setAttribute('y', reg.rect.y); r.setAttribute('width', reg.rect.width); r.setAttribute('height', reg.rect.height)
        r.setAttribute('fill', 'rgba(62,207,142,0.14)'); r.setAttribute('stroke', '#3ecf8e'); r.setAttribute('stroke-width', '3')
        svg.append(r)
      })
      annState.strokes.forEach(st => {
        const d = st.points.map((p, i) => `${i ? 'L' : 'M'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ')
        const p = document.createElementNS('http://www.w3.org/2000/svg', 'path')
        p.setAttribute('d', d); p.setAttribute('fill', 'none'); p.setAttribute('stroke', '#f59e0b'); p.setAttribute('stroke-width', '4'); p.setAttribute('stroke-linecap', 'round')
        svg.append(p)
      })
      const parts = []
      if (annState.elements.length) parts.push(`${annState.elements.length} element${annState.elements.length > 1 ? 's' : ''}`)
      if (annState.regions.length) parts.push(`${annState.regions.length} region${annState.regions.length > 1 ? 's' : ''}`)
      if (annState.strokes.length) parts.push(`${annState.strokes.length} stroke${annState.strokes.length > 1 ? 's' : ''}`)
      if (annState.styleChanges.length) parts.push(`${annState.styleChanges.length} style change${annState.styleChanges.length > 1 ? 's' : ''}`)
      summaryEl.textContent = parts.length ? parts.join(' · ') : 'Click the page to pick an element, or mark regions and draw.'
    }

    const toPagePt = e => {
      const img = section.querySelector('#browser-image')
      if (!img?.naturalWidth) return null
      const r = img.getBoundingClientRect()
      return {
        x: Math.max(0, Math.min(img.naturalWidth, Math.round(((e.clientX - r.left) / Math.max(1, r.width)) * img.naturalWidth))),
        y: Math.max(0, Math.min(img.naturalHeight, Math.round(((e.clientY - r.top) / Math.max(1, r.height)) * img.naturalHeight))),
      }
    }

    let dragOp = null
    svg.onpointerdown = async e => {
      if (!annState || e.button !== 0) return
      e.preventDefault(); e.stopPropagation()
      const pt = toPagePt(e)
      if (!pt) return
      if (annState.tool === 'pick') {
        summaryEl.textContent = 'Inspecting element…'
        try {
          const res = await askBrowserInspect(thread, 'pick', { x: pt.x, y: pt.y })
          if (res.element?.error) throw Error(res.element.error)
          annState.elements.push(res.element)
          annState.activeElement = res.element
          styleBox.hidden = false
          redrawLayer()
        } catch (err) { toast(err.message); redrawLayer() }
        return
      }
      if (annState.tool === 'erase') {
        annState.elements = annState.elements.filter(el => !(pt.x >= el.rect.x && pt.x <= el.rect.x + el.rect.width && pt.y >= el.rect.y && pt.y <= el.rect.y + el.rect.height))
        annState.regions = annState.regions.filter(rg => !(pt.x >= rg.rect.x && pt.x <= rg.rect.x + rg.rect.width && pt.y >= rg.rect.y && pt.y <= rg.rect.y + rg.rect.height))
        annState.strokes = annState.strokes.filter(st => !st.points.some(p => Math.hypot(p.x - pt.x, p.y - pt.y) < 25))
        redrawLayer()
        return
      }
      try { svg.setPointerCapture?.(e.pointerId) } catch {}
      if (annState.tool === 'region') {
        const reg = { id: `reg_${Date.now()}`, start: pt, rect: { x: pt.x, y: pt.y, width: 1, height: 1 } }
        annState.regions.push(reg)
        dragOp = { kind: 'region', item: reg }
      } else if (annState.tool === 'draw') {
        const st = { id: `str_${Date.now()}`, points: [pt], bounds: { x: pt.x, y: pt.y, width: 1, height: 1 } }
        annState.strokes.push(st)
        dragOp = { kind: 'draw', item: st }
      }
      redrawLayer()
    }
    svg.onpointermove = e => {
      if (!dragOp || !annState) return
      const pt = toPagePt(e)
      if (!pt) return
      if (dragOp.kind === 'region') {
        const s = dragOp.item.start
        dragOp.item.rect = { x: Math.min(s.x, pt.x), y: Math.min(s.y, pt.y), width: Math.abs(pt.x - s.x), height: Math.abs(pt.y - s.y) }
      } else if (dragOp.kind === 'draw') {
        dragOp.item.points.push(pt)
        const xs = dragOp.item.points.map(p => p.x), ys = dragOp.item.points.map(p => p.y)
        dragOp.item.bounds = { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(1, Math.max(...xs) - Math.min(...xs)), height: Math.max(1, Math.max(...ys) - Math.min(...ys)) }
      }
      redrawLayer()
    }
    svg.onpointerup = () => { dragOp = null }
    redrawLayer()
  }

  function toggleAnnotationVoice(btn, input) {
    if (!ichor.voice?.start) { toast('Set up speech in Settings, Voice, or type a comment.'); return }
    if (ichor.voice.now) { ichor.voice.stop(); return }
    input.focus()
    ichor.voice.start(input)
  }

  // --- Boot & live DOM hydration ---

  function hydrate(root) {
    if (!root) return
    hydrateAudio(root)
    hydrateMarkdownMedia(root)
    enhancePanelPictures(root)
  }

  window.ichorMedia = {
    record,
    setupComposer,
    handleDrop,
    openSecrets,
    insertSecret,
    captureWindow,
    captureBrowserSnapshot,
    toggleBrowserAnnotate,
    openFrom: openLightboxForElement,
    toggleFrameLarge,
    frameZoom,
    confirmRemove: yes => {
      byId('media-remove-dialog')?.hidePopover()
      if (yes && pendingRemoveChip) pendingRemoveChip.onConfirm()
      pendingRemoveChip = null
    },
  }

  // Re-run composer setup if files.js ran before media.js or on SPA navigation.
  function start(root) {
    const form = root?.querySelector('#composer')
    if (form) setupComposer(form)
    hydrate(root)
  }
  const main = byId('main'), panel = byId('panel')
  start(main)
  hydrate(panel)
  window.ichor?.features?.main?.push(start)
  window.ichor?.features?.panel?.push(hydrate)
  new MutationObserver(records => {
    const roots = new Set()
    for (const record of records) for (const node of record.addedNodes) {
      if (node.nodeType === 1 && node.isConnected) roots.add(node.parentElement)
    }
    for (const root of roots) hydrate(root)
  }).observe(document.body, { childList: true, subtree: true })
})()
