'use strict'
// Reads an answer aloud. The words come from the page itself, so what is read can be marked while it is spoken. A voice of
// this device speaks them here, and every other one sends sounds with the time of each word, one part after the other.
{
  const byId = id => document.getElementById(id)
  const post = (url, fields) => fetch(url, { method: 'POST', body: new URLSearchParams(fields) })
  const PART = 320, FIRST = 140
  let plan = null, now = null
  addEventListener('ichor-voice-plan', e => { plan = e.detail; document.documentElement.toggleAttribute('data-read', plan.read !== 'off') })

  // --- Formulas as words ---

  const SIGNS = { '\\times': 'times', '\\cdot': 'times', '\\div': 'divided by', '\\pm': 'plus or minus', '\\leq': 'is at most', '\\le': 'is at most', '\\geq': 'is at least', '\\ge': 'is at least', '\\neq': 'is not equal to', '\\ne': 'is not equal to', '\\approx': 'is about', '\\infty': 'infinity', '\\sum': 'the sum', '\\prod': 'the product', '\\int': 'the integral', '\\partial': 'partial', '\\to': 'to', '\\rightarrow': 'to', '\\in': 'in', '=': 'equals', '+': 'plus', '-': 'minus', '−': 'minus', '<': 'is less than', '>': 'is greater than', '*': 'times', '/': 'over' }
  function group(tex, at) {
    while (tex[at] === ' ') at++
    if (tex[at] === '\\') { const m = tex.slice(at).match(/^\\[a-zA-Z]+/); return [m?.[0] ?? '', at + (m?.[0].length ?? 1)] }
    if (tex[at] !== '{') return [tex[at] ?? '', at + 1]
    let deep = 0
    for (let i = at; i < tex.length; i++) { if (tex[i] === '{') deep++; else if (tex[i] === '}' && !--deep) return [tex.slice(at + 1, i), i + 1] }
    return [tex.slice(at + 1), tex.length]
  }
  ichor.formulaWords = tex => {
    const out = []
    for (let i = 0; i < tex.length;) {
      const c = tex[i], command = c === '\\' ? tex.slice(i).match(/^\\([a-zA-Z]+|.)/)?.[0] : ''
      if (command === '\\frac' || command === '\\dfrac' || command === '\\tfrac') { const [a, x] = group(tex, i + command.length), [b, y] = group(tex, x); out.push(ichor.formulaWords(a), 'over', ichor.formulaWords(b)); i = y }
      else if (command === '\\sqrt') { const [a, x] = group(tex, i + 5); out.push('the square root of', ichor.formulaWords(a)); i = x }
      else if (command === '\\text' || command === '\\mathrm' || command === '\\operatorname') { const [a, x] = group(tex, i + command.length); out.push(a); i = x }
      else if (command) { out.push(SIGNS[command] ?? (/^\\[a-zA-Z]/.test(command) && !/^\\(left|right|quad|big|Big|displaystyle)$/.test(command) ? command.slice(1) : '')); i += command.length }
      else if (c === '^') { const [a, x] = group(tex, i + 1); out.push(a === '2' ? 'squared' : a === '3' ? 'cubed' : `to the power of ${ichor.formulaWords(a)}`); i = x }
      else if (c === '_') { const [a, x] = group(tex, i + 1); out.push(`sub ${ichor.formulaWords(a)}`); i = x }
      else if (/[\d.]/.test(c)) { const m = tex.slice(i).match(/^[\d.,]*\d|^./)[0]; out.push(m); i += m.length }
      else { if (SIGNS[c]) out.push(SIGNS[c]); else if (/\p{L}/u.test(c)) out.push(c); i++ }
    }
    return out.filter(Boolean).join(' ')
  }
  const mathmlWords = node => {
    if (node.nodeType === 3) return node.data.trim()
    if (node.nodeType !== 1) return ''
    const tag = node.localName, kids = [...node.children]
    if (tag === 'msup' && kids.length >= 2) { const b = mathmlWords(kids[1]); return `${mathmlWords(kids[0])} ${b === '2' ? 'squared' : b === '3' ? 'cubed' : `to the power of ${b}`}` }
    if (tag === 'msub' && kids.length >= 2) return `${mathmlWords(kids[0])} sub ${mathmlWords(kids[1])}`
    if (tag === 'mfrac' && kids.length >= 2) return `${mathmlWords(kids[0])} over ${mathmlWords(kids[1])}`
    if (tag === 'msqrt') return `the square root of ${kids.map(mathmlWords).filter(Boolean).join(' ')}`
    if (tag === 'mroot' && kids.length >= 2) return `${mathmlWords(kids[1])} root of ${mathmlWords(kids[0])}`
    if (tag === 'mo') { const t = node.textContent.trim(); return SIGNS[t] ?? t }
    if (tag === 'mi' || tag === 'mn' || tag === 'mtext') return node.textContent.trim()
    return kids.map(mathmlWords).filter(Boolean).join(' ')
  }

  // --- The words of an answer ---

  const BLOCKS = 'p, li, h1, h2, h3, h4, h5, h6, td, th, blockquote, pre, dt, dd, summary, figcaption'
  const HIDDEN = 'button, script, style, svg, .copy, [aria-hidden=true], [hidden], select, input'
  // Each word knows where it stands. `say` is what is spoken, which for a formula is more than the sign on the page.
  function wordsOf(root) {
    const out = []
    const walk = node => {
      if (node.nodeType === 3) {
        const block = node.parentElement.closest(BLOCKS) ?? root
        // A formula that the page shows as text stands between dollar signs.
        for (const m of node.data.matchAll(/\$\$([^$]+)\$\$|\$(?=\S)([^$\n]*[^\s$])\$(?!\d)|\S+/g)) {
          const tex = m[1] ?? m[2], range = { node, from: m.index, to: m.index + m[0].length, block }
          const last = out.at(-1)
          // A word can be cut by a mark such as bold, and is still one word.
          if (!tex && last && last.block === block && last.glued && m.index === 0) { last.say += m[0]; last.parts.push(range); last.glued = range.to === node.data.length; continue }
          out.push({ say: tex ? ichor.formulaWords(tex) : m[0], parts: [range], block, glued: !tex && range.to === node.data.length })
        }
        if (/^\s/.test(node.data) || !node.data) { const last = out.at(-1); if (last && last.parts.at(-1).node !== node) last.glued = false }
        return
      }
      if (node.nodeType !== 1 || node.matches(HIDDEN)) return
      if (node.matches('pre') && !plan.code) return
      const tex = node.dataset?.tex ?? node.getAttribute?.('data-math') ?? (node.localName === 'math' ? node.querySelector('annotation')?.textContent ?? null : null)
      if (tex != null) { out.push({ say: ichor.formulaWords(tex), parts: [{ element: node }], block: node.closest(BLOCKS) ?? root }); return }
      if (node.localName === 'math') { out.push({ say: mathmlWords(node), parts: [{ element: node }], block: node.closest(BLOCKS) ?? root }); return }
      if (node.localName === 'br') { if (out.length) out.at(-1).glued = false; return }
      for (const child of node.childNodes) walk(child)
    }
    for (const md of root.querySelectorAll('.md')) if (!md.parentElement.closest('.md')) walk(md)
    return out.filter(w => /[\p{L}\p{N}]/u.test(w.say))
  }
  // Parts end with a sentence or a paragraph. The first one is short, so that the voice begins soon.
  function partsOf(words, from) {
    const out = []
    let part = [], size = 0
    for (let i = from; i < words.length; i++) {
      const w = words[i], next = words[i + 1], over = !next || next.block !== w.block
      part.push(i)
      size += w.say.length + 1
      const most = out.length ? PART : FIRST
      if (!next || (size >= most * .4 && (over || /[.!?:;。！？][)\]"'”’]*$/.test(w.say))) || size >= most * 2) { out.push(part); part = []; size = 0 }
    }
    return out
  }
  const textOf = (words, part) => part.map(i => {
    const w = words[i], next = words[i + 1]
    // The voice rests at the end of a paragraph also when it has no sign there.
    return w.say.trim().replace(/\s+/g, ' ') + ((!next || next.block !== w.block) && /[\p{L}\p{N})]$/u.test(w.say) ? '.' : '')
  })

  // --- The player ---

  const button = (control, label, run) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'btn ghost'
    b.dataset.c = control
    b.textContent = label
    b.onclick = run
    return b
  }
  function bar() {
    let box = byId('read-bar')
    if (!now) return box?.remove()
    if (!box) {
      box = document.createElement('div')
      box.id = 'read-bar'
      box.setAttribute('role', 'group')
      box.setAttribute('aria-label', 'Reading aloud')
      const speed = document.createElement('select')
      speed.className = 'quiet'
      speed.dataset.c = 'read.speed'
      speed.setAttribute('aria-label', 'Speed')
      const speeds = [75, 100, 125, 150]
      if (!speeds.includes(plan.speed)) speeds.push(plan.speed)
      for (const s of speeds.sort((a, b) => a - b)) speed.add(new Option(`${s / 100}×`, s))
      speed.value = plan.speed
      speed.onchange = () => pace(+speed.value)
      const status = document.createElement('span')
      status.className = 'muted small grow'
      status.setAttribute('role', 'status')
      box.append(button('read.pause', 'Pause', toggle), status, button('read.jump', 'Show the word', jump), speed, button('read.stop', 'Stop', stop))
    }
    const place = byId('composer')
    if (place) { if (place.previousSibling !== box) place.before(box) } else if (!box.isConnected) byId('main').append(box)
    box.querySelector('[data-c="read.pause"]').textContent = now.paused ? 'Go on' : 'Pause'
    box.querySelector('[role=status]').textContent = now.error || (now.waiting ? 'Getting the voice…' : now.paused ? 'Paused' : 'Reading')
    box.classList.toggle('bad', !!now.error)
    box.querySelector('[data-c="read.jump"]').hidden = now.at == null
  }
  const marks = () => { for (const b of document.querySelectorAll('[data-c="message.read"]')) { const on = !!now && b.closest('article')?.id === now.id; b.classList.toggle('on', on); b.setAttribute('aria-pressed', `${on}`); b.title = b.ariaLabel = on ? 'Stop reading' : 'Read aloud' } }

  function rangeOf(word) {
    const r = document.createRange(), a = word.parts[0], b = word.parts.at(-1)
    if (a.element) { r.selectNode(a.element); return r }
    r.setStart(a.node, a.from)
    r.setEnd(b.node, Math.min(b.to, b.node.data.length))
    return r
  }
  // The word and its paragraph are marked without touching the page.
  function show(i) {
    if (!now || now.at === i) return
    now.at = i
    const w = now.words[i]
    if (!w.parts[0].element && !w.parts[0].node.isConnected) { const again = byId(now.id); if (!again) return; const fresh = wordsOf(again); if (fresh.length < now.words.length) return; now.words = fresh; return show2(i) }
    show2(i)
  }
  function show2(i) {
    const w = now.words[i], word = rangeOf(w)
    if (window.Highlight && CSS.highlights) {
      const all = document.createRange()
      all.selectNodeContents(w.block)
      CSS.highlights.set('ichor-reads', new Highlight(all))
      CSS.highlights.set('ichor-word', new Highlight(word))
    }
    if (byId('read-bar')?.querySelector('[data-c="read.jump"]').hidden) bar()
    if (now.follow) reveal(word)
  }
  function reveal(range, always) {
    const box = byId('scroll') ?? document.querySelector('#main .scroll')
    if (!box) return
    const r = range.getBoundingClientRect(), b = box.getBoundingClientRect()
    if (!always && r.top > b.top + 40 && r.bottom < b.bottom - 60) return
    box.scrollTo({ top: box.scrollTop + r.top - b.top - b.height / 3, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' })
  }
  function jump() { if (!now || now.at == null) return; now.follow = true; reveal(rangeOf(now.words[now.at]), true) }
  for (const kind of ['wheel', 'touchmove']) addEventListener(kind, e => { if (now && e.target.closest?.('.scroll')) now.follow = false }, { passive: true })
  addEventListener('keydown', e => { if (now && ['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown'].includes(e.key) && !e.target.closest?.('ichor-editor, textarea, input, select')) now.follow = false })

  function stop() {
    if (!now) return
    const old = now
    now = null
    old.over.abort()
    old.audio?.pause()
    if (old.system) speechSynthesis.cancel()
    CSS.highlights?.delete('ichor-word')
    CSS.highlights?.delete('ichor-reads')
    bar()
    marks()
  }
  function toggle() {
    if (!now) return
    if (now.error) { const { id, at } = now; return read(id, at ?? 0) }
    now.paused = !now.paused
    if (now.system) now.paused ? speechSynthesis.pause() : speechSynthesis.resume()
    else if (now.paused) now.audio.pause()
    else if (now.sound) now.audio.play().catch(() => {})
    bar()
  }
  function pace(speed) {
    plan.speed = speed
    post('/settings/voice/speed', { speed }).catch(() => {})
    if (!now) return
    if (now.system) return read(now.id, now.at ?? 0)
    if (now.sound) now.audio.playbackRate = rate(now.sound)
  }
  // A sound has the speed that was asked for, or not. The rest of the way the player does.
  const rate = s => Math.min(4, Math.max(.25, plan.speed / (s.paced ? s.speed : 100)))

  async function fetchPart(run, k) {
    const part = run.parts[k]
    if (!part) return null
    const speed = plan.speed
    run.sounds[k] ??= post('/voice/say', { text: textOf(run.words, part).join(' ') }).then(a => a.ok ? a.json() : { error: 'Ichor did not take the text.' }).catch(() => ({ error: 'Ichor does not answer.' })).then(s => ({ ...s, speed }))
    return run.sounds[k]
  }

  function read(id, from = 0) {
    stop()
    const root = byId(id)
    if (!root || !plan || plan.read === 'off') return
    const words = wordsOf(root)
    if (!words.length) return ichor.say?.('There is nothing to read in this answer.')
    now = { id, words, parts: partsOf(words, from), sounds: [], follow: true, waiting: true, paused: false, over: new AbortController(), system: plan.read === 'system' }
    bar()
    marks()
    now.system ? speakHere(now, 0) : play(now, 0)
  }

  async function play(run, k) {
    if (now !== run) return
    if (k >= run.parts.length) return stop()
    run.waiting = true
    bar()
    const s = await fetchPart(run, k)
    if (now !== run) return
    if (s.error) { run.error = s.error; run.paused = true; return bar() }
    run.sound = s
    const audio = run.audio ??= new Audio()
    audio.preservesPitch = true
    audio.src = s.sound
    const part = run.parts[k]
    audio.onended = () => play(run, k + 1)
    audio.onerror = () => { if (now !== run) return; run.error = 'The sound could not be played.'; run.paused = true; bar() }
    audio.onplaying = () => { if (now !== run) return; run.waiting = false; bar(); fetchPart(run, k + 1); step() }
    audio.playbackRate = rate(s)
    const step = () => {
      if (now !== run || run.sound !== s || audio.paused || audio.ended) return
      // Estimated words are spread over the sound as long as it really is.
      const long = !s.exact && isFinite(audio.duration) && audio.duration > 0 && s.millis ? s.millis / (audio.duration * 1000) : 1
      const t = audio.currentTime * 1000 * long
      // One word of the page can be several in the text, such as a formula.
      let i = s.words.findIndex(w => t < w.to)
      if (i < 0) i = s.words.length - 1
      let seen = 0
      for (const p of part) { seen += run.words[p].say.trim().split(/\s+/).length; if (i < seen) { show(p); break } }
      requestAnimationFrame(step)
    }
    if (!run.paused) audio.play().catch(e => { if (now === run && e.name === 'NotAllowedError') { run.paused = true; bar() } })
  }

  // The voices of the device.
  const voices = () => new Promise(done => {
    const have = window.speechSynthesis?.getVoices() ?? []
    if (have.length || !window.speechSynthesis) return done(have)
    speechSynthesis.onvoiceschanged = () => done(speechSynthesis.getVoices())
    setTimeout(() => done(speechSynthesis.getVoices()), 1500)
  })
  ichor.deviceVoices = voices
  const deviceVoice = () => localStorage.getItem('ichor.read.voice') ?? ''
  async function speakHere(run, k) {
    const have = await voices()
    if (now !== run) return
    if (!have.length) { run.error = 'This device has no voice for the browser. Choose another one in Settings, Voice.'; run.paused = true; return bar() }
    if (k >= run.parts.length) return stop()
    const part = run.parts[k], said = textOf(run.words, part), u = new SpeechSynthesisUtterance(said.join(' '))
    u.voice = have.find(v => v.voiceURI === deviceVoice()) ?? null
    u.lang = u.voice?.lang ?? (plan.read_language || document.documentElement.lang || navigator.language)
    u.rate = plan.speed / 100
    u.onstart = () => { if (now === run) { run.waiting = false; bar(); show(part[0]) } }
    u.onboundary = e => { if (now !== run || e.name === 'sentence') return; let at = 0; for (let i = 0; i < said.length; i++) { at += said[i].length + 1; if (e.charIndex < at) return show(part[i]) } }
    u.onend = () => speakHere(run, k + 1)
    u.onerror = e => { if (now !== run || e.error === 'interrupted' || e.error === 'canceled') return; run.error = 'The voice of this device stopped.'; run.paused = true; bar() }
    speechSynthesis.speak(u)
  }

  // --- From a word ---

  function wordAt(run, node, at) { return run.words.findIndex(w => w.parts.some(p => p.element ? p.element.contains(node) : p.node === node && at >= p.from && at <= p.to)) }
  addEventListener('click', e => {
    if (!now || e.defaultPrevented || e.button || !getSelection().isCollapsed || e.target.closest('a, button, input, select, summary, .chp')) return
    const root = byId(now.id)
    if (!root?.contains(e.target)) return
    const spot = document.caretPositionFromPoint?.(e.clientX, e.clientY), old = spot ? null : document.caretRangeFromPoint?.(e.clientX, e.clientY)
    const node = spot?.offsetNode ?? old?.startContainer, i = node ? wordAt(now, node, spot?.offset ?? old.startOffset) : -1
    if (i >= 0) read(now.id, i)
  })
  let offer = null
  document.addEventListener('selectionchange', () => {
    clearTimeout(offer?.due)
    const due = setTimeout(() => {
      byId('read-from')?.remove()
      const s = getSelection()
      if (!plan || plan.read === 'off' || !s.rangeCount || s.isCollapsed || !s.toString().trim()) return
      const r = s.getRangeAt(0), article = (r.startContainer.nodeType === 1 ? r.startContainer : r.startContainer.parentElement)?.closest('article.it:not(.live)')
      if (!article?.id || !article.querySelector('[data-c="message.read"]')) return
      const b = button('read.from-here', 'Read from here', () => {
        const words = wordsOf(article), i = words.findIndex(w => { const x = rangeOf(w); return x.compareBoundaryPoints(Range.START_TO_END, r) > 0 })
        s.removeAllRanges()
        b.remove()
        read(article.id, Math.max(0, i))
      })
      b.id = 'read-from'
      b.onpointerdown = e => e.preventDefault()
      const tb = byId('sel-toolbar')
      if (tb && !tb.hidden) {
        b.className = 'btn ghost'
        tb.append(b)
        const left = parseFloat(tb.style.left) || 8
        tb.style.left = `${Math.max(8, Math.min(left, innerWidth - tb.offsetWidth - 8))}px`
      } else {
        b.className = 'btn'
        const at = r.getBoundingClientRect()
        b.style.left = `${Math.max(8, Math.min(innerWidth - 150, at.left))}px`
        b.style.top = `${at.top > 54 ? at.top - 40 : at.bottom + 8}px`
        document.body.append(b)
      }
    }, 180)
    offer = { due }
  })
  addEventListener('scroll', () => byId('read-from')?.remove(), true)

  Object.defineProperty(ichor, 'reading', { get: () => now })
  ichor.readAloud = el => { const id = el.closest('article')?.id; if (!id) return; now?.id === id ? stop() : read(id) }
  // A voice is heard before it is chosen for good.
  ichor.readSample = async el => {
    const status = byId('voice-sample'), text = 'This is how I sound when I read an answer to you.'
    status.textContent = 'Getting the voice…'
    if (plan?.read === 'system') {
      const have = await voices()
      if (!have.length) { status.textContent = 'This device has no voice for the browser.'; return }
      const u = new SpeechSynthesisUtterance(text)
      u.voice = have.find(v => v.voiceURI === deviceVoice()) ?? null
      u.rate = plan.speed / 100
      u.onend = () => { status.textContent = 'That was it.' }
      status.textContent = 'Speaking…'
      return speechSynthesis.speak(u)
    }
    el.disabled = true
    const s = await post('/voice/say', { text }).then(a => a.json()).catch(() => ({ error: 'Ichor does not answer.' }))
    el.disabled = false
    if (s.error) { status.textContent = s.error; return }
    const audio = new Audio(s.sound)
    audio.playbackRate = rate({ ...s, speed: plan?.speed ?? 100 })
    audio.onended = () => { status.textContent = `That was it. ${s.exact ? 'The words have exact times.' : 'The times of the words are estimated.'}` }
    status.textContent = 'Speaking…'
    audio.play().catch(() => { status.textContent = 'This browser did not play the sound.' })
  }
  addEventListener('ichor-page', () => { if (now && !byId(now.id)) stop(); else if (now) bar(); marks() })
}
