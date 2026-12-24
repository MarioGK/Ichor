'use strict'
// Dictation through the STT proxy. One recording at a time belongs to a field and goes on when its page leaves.
// Records 16 kHz mono 16-bit PCM with voice_worklet.js, cuts longer speech at pauses into small WAV pieces (<= 768 KiB
// pass-through on the proxy) so text appears while speaking, and inserts the result at the caret without sending.
{
  const byId = id => document.getElementById(id)
  const RATE = 16000
  // Keep every WAV strictly under 768 KiB (786,432 bytes - 44 header = 393,194 samples -> 23 s = 368,000 samples).
  const MAX_CHUNK = 23 * RATE
  const MIN_LIVE_CHUNK = 2 * RATE
  // A message to somebody may be longer than words for a field. Both go to the speech service in pieces of MAX_CHUNK.
  const MESSAGE_SECONDS = 600
  const PAUSE_SAMPLES = Math.round(0.45 * RATE)
  const SILENCE_LEVEL = 0.012
  const post = (url, fields) => fetch(url, { method: 'POST', body: new URLSearchParams(fields ?? {}) })
  const icon = d => `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`
  const MIC = 'M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3zM19 10v2a7 7 0 0 1-14 0v-2M12 19v3', STOP = 'M6 6h12v12H6z', SEND = 'M12 19V5M5 12l7-7 7 7', CROSS = 'M18 6 6 18M6 6l12 12', PLAY = 'M8 5v14l11-7z', PAUSE = 'M9 5v14M15 5v14'
  const script = document.currentScript.src

  let plan = null, asking = null, rec = null, starting = null, lastLatencyMs = 0
  const readPlan = again => {
    // Sign-in and pairing pages share the scripts, but have no signed-in workspace.
    if (!byId('voice-bar')) return Promise.resolve(null)
    if (plan && !again) return Promise.resolve(plan)
    asking ??= post('/voice/plan').then(a => a.ok ? a.json() : null).catch(() => null).then(p => {
      asking = null
      if (p) { plan = p; dispatchEvent(new CustomEvent('ichor-voice-plan', { detail: p })) }
      return plan
    })
    return asking
  }

  // --- Microphones ---

  const kept = () => { try { return JSON.parse(localStorage.getItem('ichor.voice.mics')) ?? [] } catch { return [] } }
  async function microphones() {
    const all = (await navigator.mediaDevices?.enumerateDevices?.() ?? []).filter(d => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications')
    return all.map((d, i) => ({ id: d.deviceId, label: d.label || `Microphone ${i + 1}` }))
  }
  async function ranked() {
    const here = await microphones(), order = kept(), out = []
    for (const k of order) { const d = here.find(d => d.id === k.id) ?? here.find(d => d.label === k.label); out.push(d ? { ...d, here: true } : { ...k, here: false }) }
    for (const d of here) if (!out.some(o => o.id === d.id)) out.push({ ...d, here: true })
    return out
  }
  const rank = list => localStorage.setItem('ichor.voice.mics', JSON.stringify(list.map(({ id, label }) => ({ id, label }))))
  async function openMicrophone() {
    if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(Error(), { name: 'Insecure' })
    const first = kept().length ? (await ranked()).find(d => d.here)?.id : ''
    const audio = { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    try { return await navigator.mediaDevices.getUserMedia({ audio: first ? { ...audio, deviceId: { exact: first } } : audio }) }
    catch (e) { if (first && e.name === 'OverconstrainedError') return navigator.mediaDevices.getUserMedia({ audio }); throw e }
  }

  async function capture(hear, lost) {
    const stream = await openMicrophone(), context = new AudioContext()
    const end = () => { for (const t of stream.getTracks()) { t.onended = null; t.stop() } context.close().catch(() => {}) }
    try {
      await context.audioWorklet.addModule(script.replace('voice.js', 'voice_worklet.js'))
      const node = new AudioWorkletNode(context, 'ichor-capture', { numberOfOutputs: 0 })
      node.port.onmessage = e => hear(e.data.samples, e.data.level)
      context.createMediaStreamSource(stream).connect(node)
      await context.resume()
      for (const t of stream.getTracks()) t.onended = lost
      return { end, label: stream.getAudioTracks()[0]?.label ?? '' }
    } catch (e) { end(); throw e }
  }

  function wavFromPcm(samples) {
    const n = samples.length, out = new DataView(new ArrayBuffer(44 + n * 2))
    const word = (at, text) => [...text].forEach((c, i) => out.setUint8(at + i, c.charCodeAt(0)))
    word(0, 'RIFF'); out.setUint32(4, 36 + n * 2, true); word(8, 'WAVEfmt '); out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, 1, true)
    out.setUint32(24, RATE, true); out.setUint32(28, RATE * 2, true); out.setUint16(32, 2, true); out.setUint16(34, 16, true); word(36, 'data'); out.setUint32(40, n * 2, true)
    let at = 44
    for (let i = 0; i < n; i++) { out.setInt16(at, samples[i], true); at += 2 }
    return new Blob([out.buffer], { type: 'audio/wav' })
  }
  function wav(chunks) {
    const n = chunks.reduce((s, c) => s + c.length, 0), all = new Int16Array(n)
    let at = 0
    for (const c of chunks) { all.set(c, at); at += c.length }
    return wavFromPcm(all)
  }
  function sliceSamples(chunks, from, to) {
    const out = new Int16Array(Math.max(0, to - from))
    let at = 0, pos = 0
    for (const c of chunks) {
      const end = pos + c.length
      if (end > from && pos < to) {
        const s = Math.max(0, from - pos), e = Math.min(c.length, to - pos)
        out.set(c.subarray(s, e), at)
        at += e - s
      }
      pos = end
      if (pos >= to) break
    }
    return out
  }
  // Trims leading and trailing silence, returning null when the slice has no speech.
  function trimSilence(pcm, filterSilence) {
    if (!pcm.length) return null
    if (!filterSilence) return pcm
    const win = 320, pad = 1600
    let first = -1, last = -1
    for (let i = 0; i < pcm.length; i += win) {
      let sum = 0
      const end = Math.min(pcm.length, i + win)
      for (let j = i; j < end; j++) { const v = pcm[j] / 32768; sum += v * v }
      if (Math.sqrt(sum / (end - i)) >= SILENCE_LEVEL) {
        if (first < 0) first = i
        last = end
      }
    }
    if (first < 0) return null
    return pcm.subarray(Math.max(0, first - pad), Math.min(pcm.length, last + pad))
  }
  // Splits a long unsent span into <= MAX_CHUNK pieces, cutting at the quietest window near the limit.
  function splitPieces(pcm) {
    if (pcm.length <= MAX_CHUNK) return [pcm]
    const out = []
    let at = 0
    while (at < pcm.length) {
      if (pcm.length - at <= MAX_CHUNK) { out.push(pcm.subarray(at)); break }
      let best = at + MAX_CHUNK, bestRms = Infinity
      const searchFrom = at + Math.floor(MAX_CHUNK * 0.7), win = 1600
      for (let i = searchFrom; i + win <= at + MAX_CHUNK; i += 800) {
        let sum = 0
        for (let j = i; j < i + win; j++) { const v = pcm[j] / 32768; sum += v * v }
        const rms = sum / win
        if (rms < bestRms) { bestRms = rms; best = i + Math.floor(win / 2) }
      }
      out.push(pcm.subarray(at, best))
      at = best
    }
    return out
  }

  // --- The fields ---

  const composerField = () => document.querySelector('#composer [name=text]')
  const draftKey = form => form ? form.dataset.draft + (form.dataset.thread ? '' : (id => id ? ':' + id : '')(new URLSearchParams(location.search).get('draft'))) : ''
  const OTHERS = '#main:not([data-area="/settings"]) textarea, #panel textarea'
  const others = () => [...document.querySelectorAll(OTHERS)].filter(t => t.spellcheck && !t.classList.contains('code') && !t.closest('#composer') && t.getAttribute('spellcheck') !== 'false')
  function targetOf(field) {
    const form = field.closest('#composer')
    if (form) return { key: draftKey(form), form: true, thread: form.dataset.thread, project: form.elements.project?.value ?? '', title: form.dataset.thread ? document.title.replace(/ · Ichor$/, '') : 'New thread', url: location.pathname + location.search, caret: [field.selectionStart, field.selectionEnd] }
    return { key: `${location.pathname}#${field.dataset.c}#${field.id}`, form: false, element: field, name: field.dataset.c, title: field.getAttribute('aria-label') || document.title.replace(/ · Ichor$/, ''), url: location.pathname + location.search, project: byId('main')?.dataset.project ?? '' }
  }
  function fieldOf(target) {
    if (target.form) { const f = byId('composer'); return draftKey(f) === target.key ? f.elements.text : null }
    if (target.element.isConnected) return target.element
    return location.pathname === target.key.split('#')[0] ? others().find(t => t.dataset.c === target.name) ?? null : null
  }
  const apart = (text, before, after) => (before && !/[\s([{"'“‘]$/.test(before) ? ' ' : '') + text + (after && !/^[\s.,;:!?)\]}]/.test(after) ? ' ' : '')
  function insert(target, text) {
    const field = fieldOf(target)
    if (field) {
      const [from, to] = [field.selectionStart, field.selectionEnd], all = field.value
      const words = apart(text, all.slice(0, from), all.slice(to))
      field.setRangeText(words, from, to, 'end')
      if (field.localName === 'textarea') field.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    }
    if (!target.form) return false
    const all = localStorage.getItem(target.key) ?? '', [from, to] = target.caret.map(n => Math.min(n, all.length))
    localStorage.setItem(target.key, all.slice(0, from) + apart(text, all.slice(0, from), all.slice(to)) + all.slice(to))
    try {
      const more = JSON.parse(localStorage.getItem(target.key + ':more')) ?? {}
      localStorage.setItem(target.key + ':more', JSON.stringify({ ...more, at: Date.now(), updatedAt: Date.now(), copied: false }))
    } catch {}
    return true
  }

  // --- What a person sees ---

  const FAULTS = {
    blocked: ['Mic blocked', 'This browser does not let Ichor use the microphone. Allow it in the settings of the page.', 'again'],
    insecure: ['No secure page', 'A browser only records on a page with HTTPS or on localhost.', ''],
    missing: ['No mic found', 'Connect a microphone and try again.', 'again'],
    mic: ['Mic failed', 'The microphone could not be opened. Another program may use it.', 'again'],
    unplugged: ['Mic disconnected', 'The microphone went away. What you said until then is still here.', 'retry'],
    silent: ['No speech heard', 'Nothing was understood in this recording. Look at the microphone in Settings, Voice.', 'again'],
    line: ['Connection lost', 'Ichor could not reach the speech service. Your recording is still here.', 'retry'],
    writing: ['Transcription failed', '', 'retry'],
    settings: ['Voice input unavailable', '', 'settings'],
    field: ['Draft unavailable', 'The field for this text is gone.', ''],
  }
  const button = (control, label, d, run, words) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = words ? 'btn' : 'btn ghost icon'
    b.dataset.c = control
    if (d) b.innerHTML = icon(d)
    if (words) b.append(Object.assign(document.createElement('span'), { textContent: words }))
    if (!words || label !== words) b.title = b.ariaLabel = label
    b.onpointerdown = e => e.preventDefault()
    b.onclick = e => { e.preventDefault(); run() }
    return b
  }
  const clock = s => `${Math.floor(s / 60)}:${`${Math.floor(s % 60)}`.padStart(2, '0')}`

  let bar = null
  function draw() {
    const field = rec && fieldOf(rec.target)
    for (const b of document.querySelectorAll('[data-c="voice.field"]')) {
      const own = rec?.phase === 'recording' && field && (b.field?.() ?? null) === field
      if (b.classList.contains('on') !== own || !b.firstChild) {
        b.classList.toggle('on', own)
        b.innerHTML = icon(own ? STOP : MIC)
        b.title = b.ariaLabel = own ? 'Stop dictating' : 'Dictate'
        delete b.dataset.keys
      }
    }
    if (!rec) { bar?.remove(); bar = null; return }
    const away = !field, state = `${rec.phase} ${away} ${rec.fault?.kind ?? ''} ${rec.send}`
    if (!bar) { bar = document.createElement('div'); bar.setAttribute('role', 'group'); bar.setAttribute('aria-label', 'Dictation') }
    if (bar.state !== state) { bar.state = state; fill(away) }
    if (away) { if (bar.parentNode !== document.body) document.body.append(bar) }
    else if (rec.target.form) { const foot = field.form.querySelector('.composer-foot'); if (bar.nextSibling !== foot) foot.before(bar) }
    else { const after = field.voiceButton ?? field; if (bar.previousSibling !== after) after.after(bar) }
  }
  function fill(away) {
    bar.className = `dictate-bar ${rec.phase}${away ? ' away' : ''}`
    bar.replaceChildren()
    const status = Object.assign(document.createElement('span'), { className: 'voice-status' })
    status.setAttribute('role', 'status')
    if (rec.phase === 'error') {
      const [title, more, way] = FAULTS[rec.fault.kind], words = rec.fault.text || more
      status.append(Object.assign(document.createElement('b'), { textContent: title }), ' ', words)
      bar.append(status)
      if (way === 'retry') bar.append(button('voice.retry', 'Retry transcription', '', () => { rec.phase = 'writing'; draw(); finish() }, 'Retry transcription'))
      if (way === 'retry' || way === 'again') bar.append(button('voice.again', 'Record again', '', () => { const { target, mute } = rec; clear(); begin(target, mute) }, 'Record again'))
      if (way === 'settings') bar.append(button('voice.settings', 'Settings', '', () => { clear(); ichor.visit('/settings/voice') }, 'Settings'))
      bar.append(button('voice.dismiss', 'Dismiss', CROSS, clear))
      return
    }
    if (away) {
      const link = Object.assign(document.createElement('a'), { href: rec.target.url, textContent: rec.target.title, className: 'voice-where' })
      link.dataset.c = 'voice.where'
      bar.append(link)
    }
    if (['recording', 'starting', 'held'].includes(rec.phase)) {
      if (!away) bar.append(button('voice.cancel', 'Throw the recording away', CROSS, cancel))
      const meter = document.createElement('canvas')
      meter.className = 'voice-meter'
      meter.setAttribute('role', 'meter')
      meter.setAttribute('aria-label', 'Level of the microphone')
      meter.setAttribute('aria-valuemin', '0')
      meter.setAttribute('aria-valuemax', '100')
      bar.append(meter, Object.assign(document.createElement('span'), { className: 'voice-time num' }))
      if (rec.phase === 'held') listen(meter)
      else if (rec.target.form && !away) bar.append(button('voice.hold', 'Stop and listen', STOP, hold))
      // At the writing field nobody has to choose before speaking: the same recording becomes a message or text.
      const chat = rec.target.form && !away
      if (!chat || !rec.mute) bar.append(button('voice.stop', chat ? (rec.raw ? 'Attach' : 'As text') : 'Stop', '', stop, chat ? (rec.raw ? 'Attach' : 'As text') : 'Stop'))
      if (chat) {
        const send = button('voice.send', 'Send', SEND, message, 'Send')
        send.classList.add('main')
        bar.append(send)
      }
      if (!away) bar.append(Object.assign(document.createElement('div'), { className: 'voice-live' }))
      paint()
      return
    }
    bar.append(Object.assign(document.createElement('span'), { className: 'dot busy' }))
    status.append(rec.phase === 'cleaning' ? 'Cleaning up…' : rec.raw ? 'Saving…' : rec.send ? 'Writing down, then sending…' : 'Writing down…')
    bar.append(status)
    if (rec.phase === 'cleaning') bar.append(button('voice.skip', 'Use the text as it is', '', () => rec.skip?.(), 'Skip'))
    bar.append(button('voice.cancel', 'Discard the recording', CROSS, cancel))
  }
  // What was recorded, to be heard before it goes anywhere. The meter becomes the line of how far it has played.
  function listen(meter) {
    const mine = rec
    mine.sound ??= new Audio(URL.createObjectURL(wav(mine.chunks)))
    const sound = mine.sound, all = mine.count / RATE
    const line = Object.assign(document.createElement('input'), { type: 'range', min: 0, max: all, step: 0.1, value: sound.currentTime, className: 'voice-seek' })
    line.dataset.c = 'voice.seek'
    line.ariaLabel = 'Place in the recording'
    line.oninput = () => { sound.currentTime = +line.value }
    meter.replaceWith(line)
    const play = button('voice.play', 'Play the recording', PLAY, () => sound.paused ? sound.play().catch(() => ichor.say?.('The browser does not play the recording.')) : sound.pause())
    line.before(play)
    const time = bar.querySelector('.voice-time')
    const show = () => {
      play.innerHTML = icon(sound.paused ? PLAY : PAUSE)
      play.title = play.ariaLabel = sound.paused ? 'Play the recording' : 'Pause the recording'
      line.value = sound.currentTime
      time.textContent = `${clock(sound.currentTime)} / ${clock(all)}`
    }
    sound.onplay = sound.onpause = sound.ontimeupdate = sound.onended = show
    show()
  }
  function silence(mine) {
    if (!mine?.sound) return
    mine.sound.pause()
    URL.revokeObjectURL(mine.sound.src)
    mine.sound = null
  }
  function paint() {
    if (!rec || rec.phase !== 'recording' || !bar?.isConnected) { if (rec?.phase === 'starting') requestAnimationFrame(paint); return }
    const box = bar.querySelector('.voice-meter')
    if (box) {
      const wide = Math.round(box.clientWidth * devicePixelRatio), high = Math.round(box.clientHeight * devicePixelRatio), step = 4 * devicePixelRatio
      if (box.width !== wide) box.width = wide
      if (box.height !== high) box.height = high
      const pen = box.getContext('2d')
      pen.clearRect(0, 0, wide, high)
      pen.fillStyle = getComputedStyle(box).color
      for (let i = 0; i * step < wide; i++) {
        const level = rec.levels.at(-1 - i) ?? 0, tall = Math.max(2 * devicePixelRatio, Math.min(1, Math.sqrt(level) * 1.9) * high)
        pen.fillRect(wide - (i + 1) * step, (high - tall) / 2, step / 2, tall)
      }
      box.setAttribute('aria-valuenow', `${Math.min(100, Math.round(Math.sqrt(rec.levels.at(-1) ?? 0) * 190))}`)
      bar.querySelector('.voice-time').textContent = `${clock(rec.count / RATE)} / ${clock(longest(rec.target))}`
      const live = bar.querySelector('.voice-live')
      if (live && live.said !== rec.sure + '|' + rec.maybe) {
        live.said = rec.sure + '|' + rec.maybe
        live.replaceChildren(...rec.sure ? [rec.sure, ' '] : [], ...rec.maybe ? [Object.assign(document.createElement('i'), { textContent: rec.maybe })] : [])
      }
    }
    requestAnimationFrame(paint)
  }

  // --- Recording & fast pause-chunked streaming ---

  function clear() { if (starting) { starting.cancelled = true; starting = null } rec?.mic?.end(); silence(rec); rec = null; draw() }
  function cancel() {
    if (starting) { starting.cancelled = true; starting = null }
    if (!rec) return
    rec.stopper.abort()
    clear()
  }
  function fault(kind, text) {
    if (!rec) return
    rec.mic?.end()
    rec.mic = null
    rec.phase = 'error'
    rec.fault = { kind, text }
    rec.send = false
    draw()
  }
  const longest = target => target.form ? Math.max(plan.seconds, MESSAGE_SECONDS) : plan.seconds
  const listens = target => plan.raw && target.form && plan.audio.includes(byId('composer')?.elements.model?.value)

  async function start(field) {
    if ((rec && rec.phase !== 'error') || starting) return
    const token = starting = { cancelled: false, stopped: false }
    const now = await readPlan(true)
    if (starting !== token) return
    starting = null
    if (token.cancelled) return
    if (!now) return ichor.say?.('Ichor does not answer. Try again in a moment.')
    const target = targetOf(field)
    clear()
    // Without a speech service there is no text, but a voice message is still possible.
    const mute = !listens(target) && (!now.ready || !now.enabled)
    if (mute && !target.form) {
      rec = { target, phase: 'error', chunks: [], count: 0, sent: 0, levels: [], sure: '', maybe: '', stopper: new AbortController() }
      return fault('settings', 'No speech service is configured yet. Add its address in Settings, Voice.')
    }
    if (token.stopped) return
    return begin(target, mute)
  }
  async function begin(target, mute = false) {
    const mine = rec = {
      target, mute, phase: 'starting', chunks: [], count: 0, sent: 0, committed: 0,
      levels: [], sure: '', maybe: '', speechInChunk: false, quietSamples: 0,
      queue: Promise.resolve(), inFlight: 0, send: false, raw: listens(target),
      stopper: new AbortController(), stopAt: 0,
    }
    draw()
    try {
      const mic = await capture((samples, level) => {
        if (rec !== mine || mine.phase !== 'recording') return
        mine.chunks.push(samples)
        mine.count += samples.length
        mine.levels.push(level)
        if (mine.levels.length > 600) mine.levels.shift()
        if (level >= SILENCE_LEVEL) { mine.speechInChunk = true; mine.quietSamples = 0 }
        else { mine.quietSamples += samples.length }
        if (mine.count >= longest(target) * RATE) return target.form && !plan.send ? hold() : stop()
        if (!mine.raw && !mine.mute && plan.live && mine.inFlight === 0) {
          const unsent = mine.count - mine.sent
          const atPause = mine.speechInChunk && unsent >= MIN_LIVE_CHUNK && mine.quietSamples >= PAUSE_SAMPLES
          const atLimit = unsent >= MAX_CHUNK
          if (atPause || atLimit) {
            const from = mine.sent, to = mine.count
            mine.sent = to
            mine.speechInChunk = false
            mine.quietSamples = 0
            mine.maybe = '…'
            queueChunk(mine, from, to, false)
          }
        }
      }, () => { if (rec === mine && mine.phase === 'recording') fault('unplugged') })
      if (rec !== mine) return mic.end()
      mine.mic = mic
    } catch (e) {
      if (rec !== mine) return
      return fault({ NotAllowedError: 'blocked', SecurityError: 'blocked', NotFoundError: 'missing', Insecure: 'insecure' }[e.name] ?? 'mic')
    }
    mine.phase = 'recording'
    draw()
    if (mine.over === 'message') message()
    else if (mine.over) stop()
  }

  // Sends one WAV piece (<= 768 KiB) to /voice/hear.
  async function sendWav(mine, pcm, extra = {}) {
    const trimmed = trimSilence(pcm, plan.silence && !extra.raw)
    if (!trimmed) return ''
    const t = mine.target ?? {}
    const where = new URLSearchParams({ thread: t.thread ?? '', project: t.project ?? '', ...extra })
    const answer = await fetch(`/voice/hear?${where}`, {
      method: 'POST', headers: { 'Content-Type': 'audio/wav' },
      body: wavFromPcm(trimmed), signal: mine.stopper.signal,
    })
    if (!answer.ok) throw Object.assign(Error('Ichor did not take the recording.'), { said: true })
    const a = await answer.json()
    if (a.error) throw Object.assign(Error(a.error), { said: true })
    return (a.text ?? '').trim()
  }

  function queueChunk(mine, from, to, strict) {
    mine.inFlight++
    mine.queue = mine.queue.then(async () => {
      if (rec !== mine) return
      const pcm = sliceSamples(mine.chunks, from, to)
      try {
        for (const part of splitPieces(pcm)) {
          if (rec !== mine) return
          const text = await sendWav(mine, part)
          if (rec !== mine) return
          if (text) mine.sure = mine.sure ? `${mine.sure} ${text}` : text
        }
        mine.committed = Math.max(mine.committed, to)
        mine.maybe = ''
      } catch (e) {
        if (strict) throw e
        // On a transient live error, keep committed pointer back so finish() retries from there.
        mine.maybe = ''
      } finally {
        mine.inFlight--
      }
    })
  }

  // Somebody wants to listen first, the recording is as long as it may be, or there is no text to make of it. It waits for
  // the choice.
  function hold() {
    if (rec?.phase !== 'recording') return
    rec.mic?.end()
    rec.mic = null
    rec.phase = 'held'
    draw()
  }
  // A voice message: the sound goes out at once, and gets its text while it is on its way, like every other sound.
  function message() {
    if (!rec) return
    if (rec.phase === 'starting') { rec.over = 'message'; return }
    if (rec.phase !== 'recording' && rec.phase !== 'held') return
    rec.mic?.end()
    rec.mic = null
    if (!rec.count) return fault('silent')
    silence(rec)
    rec.stopper.abort()
    rec.send = true
    keepSound(rec, 'Voice message')
  }

  function stop() {
    if (starting) { starting.stopped = true; return }
    if (!rec) return
    if (rec.phase === 'starting') { rec.over = true; return }
    if (rec.phase !== 'recording' && rec.phase !== 'held') return
    if (rec.mute) return hold()
    silence(rec)
    rec.stopAt = performance.now()
    rec.mic?.end()
    rec.mic = null
    if (plan.send && rec.target.form) rec.send = true
    rec.phase = 'writing'
    draw()
    return finish()
  }

  async function finish() {
    const mine = rec
    if (!mine.count) return fault('silent')
    if (mine.raw) return keepSound(mine)
    if (!mine.stopAt) mine.stopAt = performance.now()
    let text = ''
    try {
      await mine.queue
      if (rec !== mine) return
      // Send everything not yet committed (either the tail after live pauses, or the whole recording on retry / non-live).
      const from = mine.failed ? 0 : mine.committed
      if (mine.failed) { mine.sure = ''; mine.committed = 0; mine.failed = false }
      const tail = sliceSamples(mine.chunks, from, mine.count)
      for (const part of splitPieces(tail)) {
        if (rec !== mine) return
        const pieceText = await sendWav(mine, part)
        if (rec !== mine) return
        if (pieceText) mine.sure = mine.sure ? `${mine.sure} ${pieceText}` : pieceText
      }
      mine.committed = mine.count
      text = mine.sure.trim()
    } catch (e) {
      if (rec !== mine || e.name === 'AbortError') return
      mine.failed = true
      if (!e.said) return fault('line')
      return fault(/Settings, Voice/.test(e.message) ? 'settings' : /not be reached|busy|connection/i.test(e.message) ? 'line' : 'writing', e.message)
    }
    if (rec !== mine) return
    if (!text) return fault('silent')
    if (plan.clean) text = await clean(mine, text)
    if (rec !== mine || !text) return
    const { target, send, stopAt } = mine
    if (!insert(target, text)) { navigator.clipboard?.writeText(text).catch(() => {}); return fault('field', `The field is gone. The text is in the clipboard: ${text}`) }
    lastLatencyMs = Math.round(performance.now() - stopAt)
    clear()
    if (send) go(target)
  }

  async function clean(mine, text) {
    mine.phase = 'cleaning'
    draw()
    const field = fieldOf(mine.target), all = field?.value ?? '', from = field?.selectionStart ?? 0, to = field?.selectionEnd ?? 0
    const skipped = new Promise(done => { mine.skip = () => done({ text }) })
    const asked = post(`/voice/clean?${new URLSearchParams({ thread: mine.target.thread ?? '', project: mine.target.project ?? '' })}`, { text, before: all.slice(Math.max(0, from - 1024), from), after: all.slice(to, to + 1024) }).then(a => a.json()).catch(() => ({ error: 'Ichor does not answer.' }))
    const a = await Promise.race([skipped, asked])
    if (a.error) ichor.say?.(`The text was not cleaned up. ${a.error} It is here as it was heard.`)
    return a.error ? text : a.text
  }

  async function keepSound(mine, kind = 'Recording') {
    const field = fieldOf(mine.target)
    if (!field) return fault('field', 'Open the thread again to keep the recording.')
    const name = `${kind} ${new Date().toTimeString().slice(0, 8).replaceAll(':', '-')}.wav`, form = field.form
    const file = new File([wav(mine.chunks)], name, { type: 'audio/wav' })
    const { target, send } = mine
    clear()
    const added = await form.attachFiles?.([file])
    if (send && added?.length) go(target)
  }
  function go(target) { requestAnimationFrame(() => { const form = byId('composer'); if (draftKey(form) === target.key) form.requestSubmit() }) }

  function sendAfter(e, form) {
    if (!rec || rec.phase === 'error' || !rec.target.form || rec.target.key !== draftKey(form)) return
    e.preventDefault()
    e.stopImmediatePropagation()
    if (rec.mute) return message()
    rec.send = true
    if (rec.phase === 'recording' || rec.phase === 'held') stop()
    else draw()
  }
  document.addEventListener('submit', e => { if (e.target.id === 'composer') sendAfter(e, e.target) }, true)
  document.addEventListener('invalid', e => { const form = e.target.form ?? e.target.closest?.('form'); if (form?.id === 'composer') sendAfter(e, form) }, true)

  // --- The shortcut ---

  const busyField = () => { const now = document.activeElement; return others().includes(now) ? now : composerField() ?? others()[0] }
  function press(field) { if (rec && rec.phase !== 'error') stop(); else start(field) }
  let held = null
  function dictate(_, event) {
    const mode = plan?.mode ?? 'auto', on = rec && rec.phase !== 'error'
    if (on) { if (mode !== 'hold') stop(); return true }
    const field = busyField()
    if (!field) return false
    held = { at: performance.now(), code: event?.code, mode }
    start(field)
    return true
  }
  dictate.can = () => available() && !!(busyField() || rec)
  const letGo = e => {
    if (!held || (e?.type === 'keyup' && e.code !== held.code && !['Control', 'Meta', 'Shift'].includes(e.key))) return
    const { at, mode } = held
    held = null
    if (mode === 'hold' || (mode === 'auto' && performance.now() - at >= 300)) stop()
  }
  addEventListener('keyup', letGo, true)
  addEventListener('blur', letGo)
  addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !rec || e.isComposing || document.querySelector(':popover-open')) return
    e.preventDefault()
    e.stopImmediatePropagation()
    cancel()
  }, true)

  // --- The page ---

  const available = () => !plan || plan.enabled || plan.raw
  function buttons() {
    for (const t of others()) {
      if (!available()) { t.voiceButton?.remove(); t.voiceButton = null; continue }
      if (t.voiceButton?.isConnected && t.nextElementSibling === t.voiceButton) continue
      if (t.nextElementSibling?.dataset?.c === 'voice.field') t.nextElementSibling.remove()
      t.voiceButton = button('voice.field', 'Dictate', '', () => { t.focus(); press(t) })
      t.voiceButton.classList.add('voice-field')
      t.voiceButton.field = () => t
      t.after(t.voiceButton)
    }
    draw()
  }
  let due = 0
  const plansChange = () => { if (!due) due = setTimeout(() => { due = 0; buttons() }, 60) }
  addEventListener('ichor-voice-plan', buttons)
  addEventListener('ichor-page', () => { buttons(); readPlan(true) })
  document.addEventListener('DOMContentLoaded', () => {
    ichor.commands.dictate = dictate
    buttons()
    readPlan()
    new MutationObserver(list => { if (list.some(m => [...m.addedNodes, ...m.removedNodes].some(n => n.nodeType === 1 && !n.classList?.contains('dictate-bar')))) plansChange() }).observe(document.body, { childList: true, subtree: true })
  })
  addEventListener('beforeunload', e => { if (rec?.phase === 'recording' || rec?.phase === 'held') e.preventDefault() })

  ichor.voice = {
    start, stop, cancel, capture, message,
    speak: () => { const field = composerField(); if (!field) return; field.focus({ preventScroll: true }); press(field) },
    wav, wavFromPcm, ranked, rank, sendWav,
    plan: readPlan,
    get currentPlan() { return plan },
    get now() { return rec },
    get lastLatencyMs() { return lastLatencyMs },
  }
}
