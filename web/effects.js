'use strict'
// Effects and their sound: particles, the shapes of the brand and a deep sound, without a library and without a file to load.
//
//   ichor.effects.moment(name, detail)   something happened. It plays when there is a scene for it, and does nothing otherwise
//   ichor.effects.sample(element)        shows the bloom on an element, for the settings
//   ichor.effects.played                 what this window has played, with its pictures and how long they took
//
// One plays at a time. It lies on a canvas over the page that takes no clicks, leaves out the field in which somebody writes,
// ends when the page is hidden, and leaves nothing running. With less motion there is one picture that stands still, and words.
{
  const root = document.documentElement, TAU = Math.PI * 2
  const R = (a = 1, b) => b === undefined ? Math.random() * a : a + Math.random() * (b - a)
  const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x))
  const span = (t, a, b) => clamp((t - a) / (b - a))
  const lerp = (a, b, k) => a + (b - a) * k
  const out3 = k => 1 - (1 - k) ** 3
  const inout = k => k < .5 ? 4 * k ** 3 : 1 - (-2 * k + 2) ** 3 / 2
  const back = k => 1 + 2.7 * (k - 1) ** 3 + 1.7 * (k - 1) ** 2

  // --- What the person chose ---

  const POWER = { none: 0, calm: .4, strong: 1, wild: 2.2 }
  const strength = () => root.dataset.effects in POWER ? root.dataset.effects : 'strong'
  const less = matchMedia('(prefers-reduced-motion: reduce)')
  const stands = () => less.matches || root.dataset.motion === 'less'
  // Sound belongs to this device. `settled` says that somebody used the choices on the card of a delivery.
  const mine = { sound: false, volume: 70, settled: false }
  try { Object.assign(mine, JSON.parse(localStorage.getItem('ichor-effects') ?? '{}')) } catch { /* Then the usual holds. */ }
  function keep(change) {
    Object.assign(mine, change)
    localStorage.setItem('ichor-effects', JSON.stringify(mine))
    if (loud) loud.gain.value = loudness()
    tell()
  }
  addEventListener('storage', e => { if (e.key === 'ichor-effects' && e.newValue) { Object.assign(mine, JSON.parse(e.newValue)); tell() } })

  // --- Sound: warm distortion, a short dark room, a limiter and a soft edge against crackling ---

  let audio, bus, room, loud, hiss, resting
  const loudness = () => (mine.volume / 100) ** 1.6
  const curves = new Map()
  function curve(k) {
    if (!curves.has(k)) curves.set(k, Float32Array.from({ length: 2049 }, (_, i) => Math.tanh((i / 1024 - 1) * k)))
    return curves.get(k)
  }
  function chain() {
    audio = new AudioContext()
    const limit = audio.createDynamicsCompressor(), out = audio.createGain(), soft = audio.createWaveShaper()
    limit.threshold.value = -9; limit.ratio.value = 12; limit.attack.value = .002; limit.release.value = .16; out.gain.value = .5
    soft.curve = curve(2.2); soft.oversample = '4x'
    loud = audio.createGain(); loud.gain.value = loudness()
    bus = audio.createGain(); bus.connect(limit); limit.connect(out).connect(soft).connect(loud).connect(audio.destination)
    const n = audio.sampleRate * 1.9 | 0, ir = audio.createBuffer(2, n, audio.sampleRate)
    for (let ch = 0; ch < 2; ch++) { const d = ir.getChannelData(ch); let low = 0; for (let i = 0; i < n; i++) { low += ((Math.random() * 2 - 1) - low) * .16; d[i] = low * (1 - i / n) ** 2.6 * 3 } }
    const wet = audio.createGain(); room = audio.createConvolver(); room.buffer = ir; wet.gain.value = .5; room.connect(wet).connect(bus)
    // One piece of noise for all, so that nothing is made while an effect moves.
    hiss = audio.createBuffer(1, audio.sampleRate * 2, audio.sampleRate)
    const d = hiss.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1
  }
  // A browser lets a page sound only after a tap or a key. The first one after each loading opens the way.
  function unlock() {
    if (!mine.sound) return
    if (!audio) chain()
    if (audio.state === 'suspended' && !document.hidden) audio.resume().catch(() => {})
    rest()
  }
  for (const name of ['pointerup', 'keydown']) addEventListener(name, () => { if (mine.sound && !audio) unlock() }, { capture: true, passive: true })
  // Between effects the sound card sleeps.
  function rest() { clearTimeout(resting); resting = setTimeout(() => { if (!now) audio?.suspend() }, 5000) }

  // Each effect has a way of its own to the bus, so that it can end as a whole.
  function player(vol) {
    const to = audio.createGain(); to.gain.value = vol; to.connect(bus); to.connect(room)
    // The hit in the stomach: a deep tone that falls. The distortion gives it upper tones, so small speakers of a phone have it too.
    function sub(at, from, end, len, v = .9, dirt = 3.2) {
      const o = audio.createOscillator(), g = audio.createGain(), w = audio.createWaveShaper(), f = audio.createBiquadFilter()
      o.type = 'sine'; o.frequency.setValueAtTime(from, at); o.frequency.exponentialRampToValueAtTime(end, at + len * .45)
      g.gain.setValueAtTime(0, at); g.gain.linearRampToValueAtTime(v, at + .006); g.gain.setValueAtTime(v, at + len * .12); g.gain.exponentialRampToValueAtTime(.0001, at + len)
      w.curve = curve(dirt); f.type = 'lowpass'; f.frequency.value = 420
      o.connect(g).connect(w).connect(f).connect(to); o.start(at); o.stop(at + len + .05)
    }
    function tone(at, f, len, v, end = f, cut = 0, attack = .008) {
      const o = audio.createOscillator(), g = audio.createGain(), low = audio.createBiquadFilter()
      o.type = 'sawtooth'; o.frequency.setValueAtTime(f, at); o.frequency.exponentialRampToValueAtTime(end, at + len)
      g.gain.setValueAtTime(0, at); g.gain.linearRampToValueAtTime(v, at + attack); g.gain.exponentialRampToValueAtTime(.0001, at + len)
      low.type = 'lowpass'; low.frequency.setValueAtTime(cut, at); low.frequency.exponentialRampToValueAtTime(cut * .35, at + len)
      o.connect(g).connect(low).connect(to); o.start(at); o.stop(at + len + .02)
    }
    function noise(at, len, freq, v, end = freq, kind = 'bandpass', up = false) {
      const s = audio.createBufferSource(), f = audio.createBiquadFilter(), g = audio.createGain()
      f.type = kind; f.frequency.setValueAtTime(freq, at); f.frequency.exponentialRampToValueAtTime(end, at + len); f.Q.value = .7
      g.gain.setValueCurveAtTime(Float32Array.from({ length: 65 }, (_, i) => v * (up ? i / 64 : 1 - i / 64) ** 2), at, len)
      s.buffer = hiss; s.connect(f).connect(g).connect(to); s.start(at, R(.5), len)
    }
    const SOUNDS = {
      rise(at) { tone(at, 38, .95, .22, 96, 260, .5); noise(at, .95, 140, .32, 900, 'bandpass', true) },
      chime(at) {
        sub(at, 118, 36, 1.7, 1); noise(at, .35, 150, .7, 60, 'lowpass')
        for (const f of [55, 82.4, 110, 164.8, 220]) { tone(at, f, 2.4, .05, f, 900, .03); tone(at, f * 1.004, 2.4, .035, f * 1.004, 900, .03) }
      },
      boom(at) { sub(at, 140, 29, 2.1, 1, 4.5); sub(at + .02, 70, 24, 2.4, .7); noise(at, .7, 190, .95, 45, 'lowpass'); noise(at, .05, 2600, .22) },
      thud(at) { sub(at, 125, 40, .42, 1); noise(at, .1, 260, .7, 90, 'lowpass') },
    }
    return {
      play: (name, wait = 0) => SOUNDS[name](audio.currentTime + .01 + wait),
      end() { to.gain.setTargetAtTime(0, audio.currentTime, .03); setTimeout(() => to.disconnect(), 300) },
    }
  }

  // --- Shapes of the brand ---

  function silver(c, x0, y0, x1, y1) {
    const g = c.createLinearGradient(x0, y0, x1, y1)
    g.addColorStop(0, '#fbfcfd'); g.addColorStop(.35, '#b4b9c1'); g.addColorStop(.62, '#6c717a'); g.addColorStop(1, '#d9dce1')
    return g
  }
  // `open` moves the wings together from the sides.
  function blades(c, x, y, s, open = 1, alpha = 1) {
    if (alpha <= 0) return
    for (const side of [1, -1]) {
      c.save(); c.globalAlpha *= alpha; c.translate(x - side * (1 - open) * s * 1.6, y); c.rotate(side * (1 - open) * -1.1); c.scale(s, s)
      stamp(c, side > 0 ? 'left' : 'right', 0, 0, 1.15); c.restore()
    }
  }
  // The paths of web/ichor/icon.svg, the left half. The mark is as large as two units.
  const MARK = Object.fromEntries(Object.entries({
    wing: 'M164 64C102 108 70 176 70 244C70 306 98 358 148 390C186 376 224 402 249 452L249 406C249 388 240 372 224 360C178 328 158 296 176 270C138 232 124 184 132 134C137 104 148 82 164 64Z',
    bevel: 'M148 92C110 136 94 188 96 244C98 292 118 334 152 362C186 352 218 374 242 424L242 404C242 388 234 374 220 364C174 330 154 296 170 270C134 232 120 184 128 134C133 114 140 102 148 92Z',
    edge: 'M176 270C158 296 178 328 224 360C234 367 241 376 245 385C239 374 231 365 220 357C176 325 157 296 173 271Z',
    drop: 'M256 76C284 146 314 194 314 248C314 300 288 338 256 364C224 338 198 300 198 248C198 194 228 146 256 76Z',
    shine: 'M244 126C225 168 213 206 215 244C218 220 229 182 246 140Z',
    petal: 'M144 150C138 218 164 288 220 334C234 346 246 356 256 364C244 302 222 240 184 190C169 170 156 158 144 150Z',
    heart: 'M256 256C272 290 274 328 256 364C238 328 240 290 256 256Z',
    vein: 'M256 364C235 330 218 286 198 244C220 276 239 310 256 344C273 310 292 276 314 244C294 286 277 330 256 364Z',
  }).map(([name, d]) => [name, new Path2D(d)]))
  function shades(g, list) { for (const [at, color] of list) g.addColorStop(at, color); return g }
  function ofMark(c, side = 1) { c.scale(side / 190, 1 / 190); c.translate(-256, -258) }
  function forge(c, side) {
    c.scale(1 / 1.15, 1 / 1.15); ofMark(c, side)
    c.fillStyle = shades(c.createLinearGradient(72, 64, 248, 452), [[0, '#fff'], [.32, '#dde2eb'], [.68, '#9aa3b2'], [1, '#606978']]); c.fill(MARK.wing)
    c.globalAlpha = .52; c.fillStyle = shades(c.createLinearGradient(114, 126, 244, 444), [[0, 'rgba(255,255,255,.72)'], [.48, 'rgba(108,118,135,.65)'], [1, 'rgba(44,50,61,.88)']]); c.fill(MARK.bevel)
    c.globalAlpha = .45; c.fillStyle = '#ff3b4e'; c.fill(MARK.edge); c.globalAlpha = 1
  }
  // The side petals unfold around the foot of the flower.
  function petals(c, open) {
    c.save(); ofMark(c)
    c.fillStyle = shades(c.createRadialGradient(256, 301, 0, 256, 272, 173), [[0, '#ff3b4e'], [.44, '#d41328'], [.82, '#690512'], [1, '#380208']]); c.fill(MARK.drop)
    c.fillStyle = 'rgba(255,194,201,.48)'; c.fill(MARK.shine)
    const red = shades(c.createLinearGradient(142, 150, 256, 364), [[0, '#7a0715'], [.44, '#c41125'], [.82, '#ff2b40'], [1, '#ff6675']])
    for (const side of [1, -1]) {
      c.save(); c.translate(256, 364); c.scale(side, 1); c.rotate((1 - open) * .55); c.translate(-256, -364)
      c.fillStyle = red; c.fill(MARK.petal); c.restore()
    }
    c.fillStyle = shades(c.createRadialGradient(256, 338, 0, 256, 338, 52), [[0, 'rgba(255,133,145,.95)'], [.48, 'rgba(255,36,56,.62)'], [1, 'rgba(255,36,56,0)']]); c.fill(MARK.heart)
    c.fillStyle = 'rgba(255,84,102,.58)'; c.fill(MARK.vein)
    c.restore()
  }
  function petalPath(c, w) { c.beginPath(); c.moveTo(0, .62); c.bezierCurveTo(-w, .2, -w, -.42, 0, -1); c.bezierCurveTo(w, -.42, w, .2, 0, .62); c.closePath() }
  function halo(c, x, y, r, color) {
    const g = c.createRadialGradient(x, y, 0, x, y, r); g.addColorStop(0, color); g.addColorStop(1, color.replace(/[\d.]+\)$/, '0)'))
    c.fillStyle = g; c.beginPath(); c.arc(x, y, r, 0, TAU); c.fill()
  }
  function bloom(c, x, y, s, open = 1, alpha = 1, glow = 1) {
    if (s <= 0 || alpha <= 0) return
    c.save(); c.globalAlpha *= alpha; c.translate(x, y)
    c.save(); c.globalCompositeOperation = 'lighter'; c.globalAlpha *= clamp(glow); stamp(c, 'glow', 0, s * .2, s * 1.6); c.restore()
    c.scale(s, s)
    if (open >= 1) stamp(c, 'flower', 0, 0, 1.15); else petals(c, open)
    c.restore()
  }
  function ring(c, x, y, r, w, color) { if (r > 0 && w > 0) { c.beginPath(); c.arc(x, y, r, 0, TAU); c.lineWidth = w; c.strokeStyle = color; c.stroke() } }

  // The painted portrait of a leader from web/leaders, in its silver frame. Without a picture there is the first letter.
  const faces = new Map()
  function face(url) {
    if (url && !faces.has(url)) { const i = new Image(); i.src = url; faces.set(url, i) }
    return faces.get(url)
  }
  function portrait(c, who, x, y, s) {
    const img = face(who.face), ready = img?.complete && img.naturalWidth
    c.save(); c.translate(x, y)
    c.beginPath(); c.roundRect(-s / 2, -s / 2, s, s, s * .26); c.save(); c.clip(); c.fillStyle = '#23262c'; c.fill()
    if (ready) c.drawImage(img, -s / 2, -s / 2, s, s)
    c.restore()
    if (!ready) { c.fillStyle = '#d9dee5'; c.font = `600 ${s * .45}px ${getComputedStyle(document.body).fontFamily}`; c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillText((who.leader || '?')[0], 0, 0) }
    c.lineWidth = 1.2; c.strokeStyle = silver(c, -s / 2, -s / 2, s / 2, s / 2); c.stroke()
    c.restore()
  }

  // --- Particles ---

  // What there are many of is painted once and then only stamped. Each one is drawn from -1 to 1.
  const STAMPS = {
    left: c => forge(c, 1), right: c => forge(c, -1), flower: c => { c.scale(1 / 1.15, 1 / 1.15); petals(c, 1) },
    glow: c => halo(c, 0, 0, 1, 'rgba(255,30,60,.42)'),
    ember: c => { halo(c, 0, 0, 1, 'rgba(255,38,66,.7)'); c.fillStyle = '#ff6474'; c.beginPath(); c.arc(0, 0, .16, 0, TAU); c.fill() },
    hot: c => { halo(c, 0, 0, 1, 'rgba(255,190,160,.75)'); c.fillStyle = '#ffd9d2'; c.beginPath(); c.arc(0, 0, .16, 0, TAU); c.fill() },
    dust: c => halo(c, 0, 0, 1, 'rgba(170,174,184,.17)'),
    bright: c => leaf(c, '#e01a38'),
    dark: c => leaf(c, '#8f0a20'),
    shard: c => { c.scale(.45, .45); c.beginPath(); c.moveTo(0, -2.1); c.quadraticCurveTo(.95, -.3, .2, 1.5); c.lineTo(-.25, 1.1); c.quadraticCurveTo(-.35, -.5, 0, -2.1); c.fillStyle = silver(c, -.6, -2, .7, 1.4); c.fill() },
  }
  function leaf(c, color) { c.scale(.92, .92); petalPath(c, .6); c.fillStyle = color; c.fill(); c.lineWidth = .09; c.strokeStyle = 'rgba(255,150,160,.6)'; c.stroke() }
  const stamps = new Map()
  const LARGE = { left: 448, right: 448, flower: 448, glow: 256 }
  function stamp(c, name, x, y, sx, sy = sx) {
    let p = stamps.get(name)
    if (!p) {
      p = document.createElement('canvas'); p.width = p.height = LARGE[name] ?? 64
      const own = p.getContext('2d'); own.translate(p.width / 2, p.width / 2); own.scale(p.width / 2, p.width / 2); STAMPS[name](own)
      stamps.set(name, p)
    }
    c?.drawImage(p, x - sx, y - sy, sx * 2, sy * 2)
  }

  // --- The scenes ---

  // All places are in units around the middle of the stage. `s.half` is half its size and `s.seal` where the seal is.
  const SCENES = {
    // The flower opens, the blades close around it with the deep hit, and it goes home into the seal of the card.
    bloom: {
      length: 3.5, still: 2.3, home: 2.5,
      score: [[.1, 'rise'], [1.05, 'chime'], [1.55, 'boom']],
      tick(s) {
        s.once('open', 1.05, () => { s.burst('petal', 0, 0, 26, 60, 210, { g: 70, drag: .955, life: 2.2, size: 7, sway: 60 }); s.burst('spark', 0, 0, 34, 90, 330, { drag: .93, life: .8, size: 2.4 }) })
        s.once('close', 1.55, () => { s.shake(5); s.burst('spark', 0, 72, 30, 60, 280, { a0: -2.7, a1: -.4, g: 420, life: .8, size: 2, white: true }); s.burst('ember', 0, 0, 16, 20, 80, { g: -26, life: 1.8, size: 2 }) })
      },
      draw(s, c) {
        // With words to read it stays open a little longer.
        const t = s.t, back_ = this.home + s.hold, grow = back(span(t, .95, 1.5)), home = inout(span(t, back_, back_ + .65)), gone = 1 - span(home, .8, 1)
        const veil = span(t, .7, 1.1) * (1 - home)
        if (veil > 0) { c.fillStyle = `rgba(0,0,0,${.78 * veil})`; c.beginPath(); c.roundRect(-s.half[0], -s.half[1], s.half[0] * 2, s.half[1] * 2, s.round); c.fill() }
        const x = lerp(0, s.seal[0], home), y = lerp(s.up, s.seal[1], home), z = lerp(62, s.seal[2], home)
        if (t > .95) { bloom(c, x, y, z * 1.12 * grow, .3 + .7 * out3(span(t, 1.1, 1.8)), gone, .7 + .3 * Math.sin(t * 4)); blades(c, x, y, z * 1.12, out3(span(t, 1.18, 1.55)), span(t, 1.15, 1.35) * gone) }
        const q = span(t, 1.55, 2.2); if (t > 1.55) ring(c, 0, s.up, 40 + 150 * out3(q), 2.5 * (1 - q), 'rgba(235,238,245,.7)')
        const n = Math.min(5, s.who.length), lit = span(t, 1.5, 1.8) * (1 - span(home, 0, .3))
        if (n && lit > 0) { c.save(); c.globalAlpha = lit; for (let i = 0; i < n; i++) portrait(c, s.who[i], (i - (n - 1) / 2) * 34, s.up + 94, 28); c.restore() }
      },
    },
  }

  // Where the others will play and what calls them. They wait for the owner, so none of them has a scene, and nothing plays.
  // `party`, `notice`, `back`, `asks`, `judge` and `level` come with the event `guild` below, `word` when a message has reached
  // the god, and `start` when the app opens. `task` (a task is done) and `leader` (somebody joins) are for `ichor.effects.moment`.
  const places = {
    bloom: d => cardOf(d.id) ?? pageOf(d.id) ?? rowOf(d.id), party: d => cardOf(d.id), task: d => cardOf(d.id), back: d => cardOf(d.id), judge: d => cardOf(d.id),
    notice: d => rowOf(d.id), asks: d => cardOf(d.id) ?? godPlace(), word: () => godPlace(), start: () => middle(), level: d => elementPlace(d.face), leader: d => elementPlace(d.face),
  }

  // --- Places ---

  // The part of an element that can be seen, without what its scrolling frames cut off.
  function seen(el) {
    if (!el?.isConnected || !el.checkVisibility({ visibilityProperty: true })) return null
    const r = el.getBoundingClientRect()
    let top = Math.max(0, r.top), bottom = Math.min(innerHeight, r.bottom)
    for (let e = el.parentElement; e && e !== document.body; e = e.parentElement) {
      if (getComputedStyle(e).overflowY === 'visible') continue
      const f = e.getBoundingClientRect(); top = Math.max(top, f.top); bottom = Math.min(bottom, f.bottom)
    }
    return bottom - top >= Math.min(r.height * .6, 140) && r.width > 0 && r.right > 0 && r.left < innerWidth ? r : null
  }
  // `find` looks again for each picture, because a live update can put a new element there.
  function placeOf(find, more = {}) {
    const el = find()
    return seen(el) ? { find, ...more } : null
  }
  const cardOf = id => placeOf(() => document.querySelector(`.quest-card[data-quest="${CSS.escape(id ?? '')}"]`), { card: id, seal: '.g-way > b' })
  const rowOf = id => placeOf(() => [...document.querySelectorAll(`.g-row[href$="/m/${CSS.escape(id ?? '')}"]`)].find(seen), { small: true, seal: '.g-person' })
  const pageOf = id => placeOf(() => document.querySelector(`#guild-quest[data-quest="${CSS.escape(id ?? '')}"] > header`))
  const godPlace = () => placeOf(() => document.querySelector('#head .g-god'), { small: true })
  const elementPlace = el => el instanceof Element ? placeOf(() => el, { small: true }) : null
  const middle = () => placeOf(() => document.getElementById('main'), { middle: true })

  // The answer of the god that takes a delivery pushes its card just out of sight. The chat goes up to it and back again, but
  // only for somebody who follows the end of the chat, and never while they mark words.
  const chat = () => document.getElementById('scroll')
  const cardIn = id => chat()?.querySelector(`.quest-card[data-quest="${CSS.escape(id ?? '')}"]`)
  function near(id) {
    const card = cardIn(id), box = chat()
    if (!card || seen(card) || !card.checkVisibility() || !getSelection().isCollapsed) return false
    const above = box.getBoundingClientRect().top - card.getBoundingClientRect().top
    return box.scrollHeight - box.scrollTop - box.clientHeight < 80 && above > 0 && above < box.clientHeight * 2
  }
  let came = null, stripFor = ''
  // The smooth way of the browser does not begin while text is being written. Whoever scrolls takes over at once.
  function glide(box, top) {
    if (stands()) { box.scrollTop = top; return Promise.resolve() }
    return new Promise(done => {
      const from = box.scrollTop, begun = performance.now()
      let free = false
      const stop = () => { free = true }
      for (const name of ['wheel', 'touchmove', 'keydown']) addEventListener(name, stop, { once: true, passive: true, capture: true })
      const move = () => {
        const k = clamp((performance.now() - begun) / 380)
        if (!free) box.scrollTop = lerp(from, top, inout(k))
        if (!free && k < 1 && box.isConnected) return requestAnimationFrame(move)
        for (const name of ['wheel', 'touchmove', 'keydown']) removeEventListener(name, stop, { capture: true })
        done()
      }
      move()
    })
  }
  async function bring(id) {
    const box = chat(), card = cardIn(id)
    const top = Math.max(0, Math.round(box.scrollTop + card.getBoundingClientRect().top - box.getBoundingClientRect().top - 24))
    await glide(box, top)
  }
  // The god can still write while its card blooms. Then the chat stands still until the bloom is over.
  function hold(id) {
    const box = chat()
    if (!cardIn(id) || box.scrollHeight - box.scrollTop - box.clientHeight >= 80) return
    came = { box }
    ichor.holdChat?.(true)
  }
  async function goBack() {
    const c = came; came = null
    if (!c?.box.isConnected) return
    // Who moved meanwhile stays there, and so do the choices under the first card.
    if (Math.abs(c.box.scrollTop - c.top) < 4 && !stripFor) await glide(c.box, c.box.scrollHeight - c.box.clientHeight)
    if (!came) ichor.holdChat?.(false)
  }

  // --- The stage ---

  let now = null
  class Stage {
    constructor(name, place, more) {
      Object.assign(this, { name, scene: SCENES[name], place, who: more.who ?? [], id: more.id ?? '', t: 0, p: [], done: new Set(), hold: more.words ? 1.6 : 0, frames: [], ratio: Math.min(2, devicePixelRatio || 1) })
      this.power = POWER[more.power ?? strength()] * (place.small ? .45 : 1)
      this.box = document.createElement('div'); this.box.id = 'effect'; this.box.dataset.name = name; this.box.toggleAttribute('data-small', !!place.small)
      this.canvas = this.box.appendChild(document.createElement('canvas')); this.canvas.setAttribute('aria-hidden', 'true')
      this.c = this.canvas.getContext('2d')
      if (more.words) { this.words = this.box.appendChild(document.createElement('p')); this.words.setAttribute('role', 'status'); this.words.textContent = more.words }
      // Outside of <body>, so that neither the size of the text nor a live update touches it.
      root.append(this.box)
      if (!this.measure()) return
      const r = this.rect, side = 96 * this.k
      this.left = Math.max(0, r.left - side) - r.left; this.right = Math.min(innerWidth, r.right + side) - r.left
      this.top = -Math.min(100 * this.k, r.top); this.size()
    }
    // Where the element is now. False when it is gone.
    measure() {
      const el = this.place.find(), all = seen(el)
      if (!all) return false
      let r = all
      if (this.place.middle) { const w = Math.min(420, all.width - 32), h = Math.min(290, all.height - 32); r = new DOMRect(all.left + (all.width - w) / 2, all.top + (all.height - h) * .42, w, h) }
      this.rect = r
      this.k = this.place.small ? clamp(r.height / 140, .3, .5) : clamp(Math.min(r.width / 300, r.height / 165), .7, 1.4)
      const k = this.k, cx = r.left + r.width / 2, cy = r.top + r.height / 2
      this.mid = [cx, cy]; this.half = [r.width / 2 / k, r.height / 2 / k]; this.round = this.place.middle ? 24 / k : (parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0) * (document.body.currentCSSZoom ?? 1) / k
      this.up = this.who.length || this.words ? -26 : 0
      const s = this.place.seal && el.querySelector(this.place.seal)?.getBoundingClientRect()
      this.seal = s?.width ? [(s.left + s.width / 2 - cx) / k, (s.top + s.height / 2 - cy) / k, s.height * .42 / k] : [0, this.up, 30]
      return true
    }
    size() {
      const w = this.right - this.left, h = this.rect.height - this.top + 150 * this.k
      this.canvas.style.width = `${w}px`; this.canvas.style.height = `${h}px`
      this.canvas.width = Math.round(w * this.ratio); this.canvas.height = Math.round(h * this.ratio)
    }
    once(key, at, fn) { if (this.t >= at && !this.done.has(key)) { this.done.add(key); fn() } }
    shake(px) { if (!this.place.middle) this.place.find()?.animate([0, 1, -.8, .5, -.3, 0].map((x, i) => ({ translate: `${x * px * this.k * .5}px ${(i % 2 ? -1 : 1) * x * px * this.k * .4}px` })), { duration: 280 }) }
    burst(kind, x, y, n, v0, v1, o) {
      y += this.up
      n = Math.max(1, Math.round(n * this.power))
      for (let i = 0; i < n; i++) {
        const a = o.a0 === undefined ? R(TAU) : R(o.a0, o.a1), v = R(v0, v1)
        this.p.push({ kind, g: 0, drag: .98, sway: 0, ...o, x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, age: 0, life: R(o.life * .6, o.life * 1.2), size: R(o.size * .6, o.size * 1.4), rot: R(TAU), vr: R(-9, 9), hue: R() })
      }
    }
    step(dt) {
      this.t += dt
      this.scene.tick(this)
      const alive = []
      for (const p of this.p) {
        p.age += dt
        if (p.age >= p.life) continue
        const d = p.drag ** (dt * 60); p.vx = p.vx * d + Math.sin(p.age * 5 + p.hue * 9) * p.sway * dt; p.vy = p.vy * d + p.g * dt
        p.x += p.vx * dt; p.y += p.vy * dt; p.rot += p.vr * dt
        alive.push(p)
      }
      this.p = alive
    }
    particles() {
      const c = this.c
      for (const p of this.p) {
        const k = p.age / p.life
        c.save(); c.globalAlpha = clamp(k < .12 ? k / .12 : 1 - ((k - .12) / .88) ** 2)
        if (p.kind === 'spark') {
          c.globalCompositeOperation = 'lighter'; c.lineCap = 'round'; c.lineWidth = p.size * .55
          c.strokeStyle = p.white || p.hue > .75 ? '#ffe9e4' : p.hue > .4 ? '#ff5a6c' : '#e01535'
          c.beginPath(); c.moveTo(p.x, p.y); c.lineTo(p.x - p.vx * .045, p.y - p.vy * .045); c.stroke()
        } else if (p.kind === 'ember') { c.globalCompositeOperation = 'lighter'; stamp(c, p.hue > .6 ? 'hot' : 'ember', p.x, p.y, p.size * 3.2) }
        else if (p.kind === 'dust') stamp(c, 'dust', p.x, p.y, p.size * (2 + 5 * k))
        else if (p.kind === 'shard') { c.translate(p.x, p.y); c.rotate(p.rot); stamp(c, 'shard', 0, 0, p.size * 2.2, p.size * 2.2 * (.35 + .65 * Math.abs(Math.cos(p.rot * 1.7 + p.hue * 6)))) }
        else { c.translate(p.x, p.y); c.rotate(p.rot); stamp(c, p.hue > .5 ? 'bright' : 'dark', 0, 0, p.size * 1.09 * (.35 + .65 * Math.abs(Math.sin(p.rot + p.hue * 6))), p.size * 1.09) }
        c.restore()
      }
    }
    draw() {
      const c = this.c, k = this.k * this.ratio, r = this.rect, x = r.left + this.left, y = r.top + this.top
      this.canvas.style.transform = `translate(${x}px, ${y}px)`
      c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, this.canvas.width, this.canvas.height)
      c.setTransform(k, 0, 0, k, (this.mid[0] - x) * this.ratio, (this.mid[1] - y) * this.ratio)
      this.scene.draw(this, c); this.particles()
      // Nothing lies over the field in which somebody writes.
      const field = document.activeElement?.closest('input:not([type=checkbox], [type=radio], [type=range]), textarea, select, [contenteditable]')
      if (field) {
        const f = (field.closest('.composer') ?? field).getBoundingClientRect()
        c.setTransform(this.ratio, 0, 0, this.ratio, 0, 0); c.clearRect(f.left - x - 4, f.top - y - 4, f.width + 8, f.height + 8)
      }
      if (this.words) {
        this.words.style.transform = `translate(-50%, 0) translate(${this.mid[0]}px, ${Math.min(innerHeight - 48, this.mid[1] + (this.up + (this.who.length ? 116 : 84)) * this.k)}px)`
        this.words.style.opacity = this.stands ? 1 : span(this.t, 1.5, 1.8) * (1 - span(this.t, this.scene.home + this.hold, this.scene.home + this.hold + .3))
      }
    }
    // One picture that stands still.
    show() {
      this.stands = true; this.t = this.scene.still
      this.draw()
      this.ending = setTimeout(() => this.end(), 3200)
      // The picture does not run after the card.
      addEventListener('scroll', this.leave = () => this.end(), { capture: true, once: true, passive: true })
    }
    run() {
      // The sound is laid out ahead on its own clock. When the browser still waits for a tap there is none.
      if (mine.sound && audio) {
        const begun = performance.now(), start = () => {
          const late = (performance.now() - begun) / 1000
          if (now !== this || late > .5) return
          this.player = player(this.place.small ? .6 : 1)
          for (const [at, name] of this.scene.score) if (at >= late) this.player.play(name, at - late)
        }
        if (audio.state === 'running') start(); else audio.resume().then(start, () => {})
      }
      let last = performance.now()
      const loop = at => {
        const ms = at - last; last = at
        if (!this.measure()) return this.end()
        if (ms > 0) this.frames.push(ms)
        // The time is the real one, so picture and sound stay together. The steps for the particles are small.
        for (let left = Math.min(Math.max(0, ms), 250) / 1000; left > 1e-4; left -= 1 / 60) this.step(Math.min(left, 1 / 60))
        this.ease(); this.draw()
        if (this.t > this.scene.length + this.hold && !this.p.length) this.end()
        else this.next = requestAnimationFrame(loop)
      }
      this.next = requestAnimationFrame(loop)
    }
    // A device that cannot keep up gets fewer points, and then fewer particles, before anybody sees it stutter.
    ease() {
      if (this.frames.length < (this.eased ?? 0) + 12) return
      const some = this.frames.slice(-10), ms = some.reduce((a, b) => a + b) / 10
      if (ms < 21 || (this.ratio <= 1 && this.power <= .4)) return
      this.eased = this.frames.length
      if (this.ratio > 1) { this.ratio = Math.max(1, this.ratio * .7); this.size() }
      else { this.power *= .6; this.p = this.p.filter((_, i) => i % 3) }
    }
    end() {
      if (now !== this) return
      now = null
      cancelAnimationFrame(this.next); clearTimeout(this.ending); this.player && this.t < this.scene.length && this.player.end()
      if (this.leave) removeEventListener('scroll', this.leave, true)
      this.box.remove()
      const f = this.frames.slice(1).sort((a, b) => a - b)
      played.push({ name: this.name, id: this.id, small: !!this.place.small, still: !!this.stands, sound: !!this.player, pictures: f.length, middle: f[f.length >> 1] ?? 0, slow: f[Math.floor(f.length * .95)] ?? 0, ratio: this.ratio })
      if (audio) rest()
      if (this.place.card) offer(this.place.card)
      goBack()
      go()
    }
  }
  const played = []

  function play(name, place, more = {}) {
    if (now || document.hidden || !place || !SCENES[name] || !POWER[more.power ?? strength()]) return false
    const s = new Stage(name, place, more)
    if (!s.rect) { s.box.remove(); return false }
    now = s
    // Everything is painted before it moves.
    for (const name in STAMPS) stamp(null, name)
    if (stands()) s.show(); else s.run()
    return true
  }

  // --- What was delivered ---

  // `live` has the quests that were delivered while somebody looks, `opened` says that a page came that may have older ones, and `owed` is what
  // Ichor has already given to this window.
  const live = new Set(), asked = new Set()
  let opened = true, owed = [], asking = false
  const delivered = () => [...document.querySelectorAll('.quest-card[data-look="delivered"], #guild-quest[data-look="delivered"], .g-row[data-look="delivered"]')].map(e => e.dataset.quest ?? e.getAttribute('href').split('/').at(-1))
  async function go() {
    if (now || asking || document.hidden) return
    if (!owed.length) {
      const fresh = opened && delivered().some(id => !asked.has(id))
      const here = [...live].filter(id => places.bloom({ id }) || near(id))
      if (!fresh && !here.length) { opened = false; return }
      asking = true
      try {
        const answer = await fetch('/effects/due', { method: 'POST', body: new URLSearchParams({ quest: here[0] ?? '' }) })
        if (!answer.ok) return
        owed = (await answer.json()).quests
        for (const id of [...delivered(), ...live]) asked.add(id)
        for (const q of owed) if (!live.has(q.id)) q.away = true
        opened = false; live.clear()
      } catch { return } finally { asking = false }
    }
    if (!owed.length || document.hidden || now) return
    // Several become one, on the newest that can be seen. Without any it is in the middle of the page.
    const all = owed, on = all.find(q => cardOf(q.id) || near(q.id)) ?? all.find(q => places.bloom(q)) ?? all[0]
    owed = []
    const away = all.some(q => q.away), many = all.length > 1
    const words = many ? `${all.length} quests ${away ? 'were delivered while you were away' : 'are delivered'}` : away ? 'Delivered while you were away' : stands() ? 'Delivered' : ''
    const who = many ? all.filter((q, i) => all.findIndex(o => o.leader === q.leader) === i) : []
    await Promise.race([Promise.all(who.slice(0, 5).map(q => face(q.face)?.decode?.().catch(() => {}))), new Promise(done => setTimeout(done, 800))])
    const far = near(on.id)
    hold(on.id)
    if (far) { asking = true; try { await bring(on.id) } finally { asking = false } }
    if (came) came.top = came.box.scrollTop
    if (!play('bloom', places.bloom(on) ?? middle(), { id: on.id, words, who })) { goBack(); if (document.hidden) owed = all }
  }

  function moment(name, detail = {}) {
    if (name === 'bloom') { live.add(detail.id); setTimeout(go, 150); return true }
    return SCENES[name] ? play(name, places[name]?.(detail), detail) : false
  }
  addEventListener('guild', ({ detail: d }) => {
    if (d.what === 'level') return moment('level', d)
    if (d.what !== 'quest') return
    if (d.look === 'delivered') moment('bloom', d)
    else if (d.look === 'forming') moment('party', d)
    else if (d.look === 'given') moment('notice', d)
    else if (d.look === 'asks') moment('asks', d)
    else if (d.look === 'trial') moment('judge', d)
    else if (d.look === 'running' && d.was === 'trial') moment('back', d)
  })
  document.addEventListener('datastar-fetch', ({ detail: d }) => { if (d.type === 'finished' && d.el?.matches?.('form.composer') && document.querySelector('#head .g-god')) moment('word') })
  // The board hears of every quest of the workspace, also of those without a card on this page. Its rows send no event.
  let soon
  const board = new MutationObserver(() => {
    clearTimeout(soon)
    soon = setTimeout(() => { if (opened) return; for (const id of delivered()) if (!asked.has(id)) live.add(id); if (live.size) go() }, 300)
  })
  function watchBoard() { board.disconnect(); const el = document.getElementById('guild-board'); if (el) board.observe(el, { childList: true, subtree: true, attributeFilter: ['data-look'] }) }
  watchBoard()
  addEventListener('ichor-page', () => { opened = true; came = null; now?.end(); watchBoard(); setTimeout(go, 250) })
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { now?.end(); audio?.suspend() } else setTimeout(go, 250)
  })
  // A card that was out of sight comes into view.
  let later
  addEventListener('scroll', () => { if (live.size) { clearTimeout(later); later = setTimeout(go, 200) } }, { capture: true, passive: true })
  setTimeout(() => { moment('start'); go() }, 600)

  // --- The choices ---

  // Under the card of the first delivery, until somebody used them. A live update of the turn takes away what it does not
  // know, so they come back as long as they are wanted.
  let strip
  function offer(id) {
    if (mine.settled) return
    stripFor = id
    strip ??= Object.assign(document.createElement('div'), {
      id: 'effects-strip', innerHTML: `<button type="button" class="btn" data-c="effects.strip-sound"></button><span role="group" aria-label="Strength of the effects">${
        [['none', 'Off'], ['calm', 'Calm'], ['strong', 'Strong'], ['wild', 'Wild']].map(([v, word]) => `<button type="button" class="btn ghost" data-c="effects.strength" data-strength="${v}">${word}</button>`).join('')
      }</span><button type="button" class="btn ghost" data-c="effects.strip-done">Done</button>`,
    })
    put(); tell()
  }
  const watch = new MutationObserver(put)
  function put() {
    const card = stripFor && !mine.settled && document.querySelector(`.quest-card[data-quest="${CSS.escape(stripFor)}"]`)
    if (!card) { strip?.remove(); watch.disconnect(); stripFor = ''; return }
    if (card.nextElementSibling !== strip) card.after(strip)
    watch.observe(card.parentElement, { childList: true })
  }
  function tell() {
    for (const el of document.querySelectorAll('[data-effects-set]')) {
      if (el.type === 'checkbox') el.checked = mine.sound
      else { el.value = mine.volume; el.parentElement.querySelector('output').textContent = `${mine.volume}%` }
    }
    if (!strip) return
    const sound = strip.querySelector('[data-c="effects.strip-sound"]')
    sound.textContent = mine.sound ? 'Sound is on' : 'Turn the sound on'; sound.setAttribute('aria-pressed', mine.sound)
    for (const b of strip.querySelectorAll('[data-strength]')) b.setAttribute('aria-pressed', b.dataset.strength === strength())
  }
  function sound(on) {
    keep({ sound: on })
    if (!on) { audio?.suspend(); return }
    unlock()
    // One hit, so that everybody hears what they turned on.
    audio.resume().then(() => { const p = player(1); p.play('thud'); setTimeout(p.end, 2500) }, () => {})
  }
  const sample = (el, power) => { now?.end(); return play('bloom', placeOf(() => el?.isConnected ? el : null), { power }) }
  addEventListener('input', e => { if (e.target.dataset?.effectsSet === 'volume') keep({ volume: +e.target.value }) })
  addEventListener('change', e => { if (e.target.dataset?.effectsSet === 'sound') sound(e.target.checked) })
  addEventListener('click', async e => {
    const b = e.target.closest?.('#effects-strip button')
    if (!b) return
    if (b.dataset.c === 'effects.strip-done') { keep({ settled: true }); put() }
    else if (b.dataset.c === 'effects.strip-sound') sound(!mine.sound)
    else {
      const id = stripFor
      await ichor.look.choose('look.effects', b.dataset.strength)
      tell()
      sample(document.querySelector(`.quest-card[data-quest="${CSS.escape(id)}"]`))
    }
  })
  addEventListener('ichor-look', () => { tell(); if (now && !POWER[strength()]) now.end() })
  addEventListener('ichor-page', tell)
  tell()

  ichor.effects = { moment, sample, played, get playing() { return now?.name ?? '' }, get sounds() { return mine.sound && audio?.state === 'running' } }
}
