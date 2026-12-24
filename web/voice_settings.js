'use strict'
// What only the browser knows for Settings, Voice: ranked microphones, 10 s loopback test, raw transcription test,
// and device voices for reading aloud.
{
  const byId = id => document.getElementById(id)
  const make = (name, about = {}, ...inside) => { const el = Object.assign(document.createElement(name), about); el.append(...inside); return el }
  const button = (control, label, run, look = 'btn') => { const b = make('button', { type: 'button', className: look, textContent: label, onclick: run }); b.dataset.c = control; return b }

  async function mics(box) {
    const list = await ichor.voice.ranked()
    const rows = list.map((d, i) => {
      const row = make('div', { className: 'voice-row' }, make('div', { className: 'grow' }, make('div', { className: 'strong', textContent: `${i + 1}. ${d.label}` }), make('div', { className: 'muted small', textContent: d.here ? (list.findIndex(x => x.here) === i ? 'This one is used' : 'Connected') : 'Not connected' })))
      if (i) { const up = button('voice.mic-up', 'Move up', () => { const all = [...list]; all.splice(i - 1, 0, ...all.splice(i, 1)); ichor.voice.rank(all); mics(box) }); up.setAttribute('aria-label', `Move ${d.label} up`); row.append(up) }
      if (!d.here) row.append(button('voice.mic-forget', 'Forget', () => { ichor.voice.rank(list.filter(x => x !== d)); mics(box) }))
      return row
    })
    if (!rows.length || list.some(d => !d.label || /^Microphone \d+$/.test(d.label))) rows.push(make('div', { className: 'line' }, make('span', { className: 'muted small grow', textContent: 'The browser names the microphones after you allowed it to use one.' }), button('voice.mic-allow', 'Allow the microphone', async () => {
      try { (await ichor.voice.capture(() => {}, () => {})).end() } catch { said(box, 'This browser does not let Ichor use a microphone.') }
      mics(box)
    })))
    let tests = box.querySelector('.voice-tests')
    if (!tests) {
      const meter = make('meter', { min: 0, max: 1, value: 0 })
      meter.setAttribute('aria-label', 'Level')
      const status = make('span', { className: 'small grow' })
      status.setAttribute('role', 'status')
      tests = make('div', { className: 'voice-tests line' }, button('voice.mic-test', 'Test microphone', () => testMic(box)), button('voice.model-test', 'Test model', () => testModel(box)), meter, status)
    }
    box.replaceChildren(...rows, tests)
  }
  const said = (box, text) => { const s = box.querySelector('[role=status]'); if (s) s.textContent = text }

  let running = null
  async function record(box, control, seconds) {
    if (running) { running(); return null }
    const b = box.querySelector(`[data-c="${control}"]`), label = b.textContent, meter = box.querySelector('meter'), chunks = []
    let mic, loud = 0
    const over = new Promise(done => { running = done })
    try {
      let count = 0
      mic = await ichor.voice.capture((samples, level) => {
        chunks.push(samples)
        count += samples.length
        meter.value = Math.min(1, Math.sqrt(level) * 1.9)
        loud = Math.max(loud, level)
        said(box, `${control === 'voice.mic-test' ? 'Say something' : 'Speak'}, ${Math.ceil(seconds - count / 16000)} s`)
        if (count >= seconds * 16000) running?.()
      }, () => running?.())
      b.textContent = 'Stop'
      await over
    } catch (e) { said(box, e.name === 'NotAllowedError' ? 'This browser does not let Ichor use the microphone.' : 'No microphone could be opened.'); return null }
    finally { mic?.end(); running = null; b.textContent = label; meter.value = 0 }
    return { chunks, loud, label: mic.label }
  }
  async function testMic(box) {
    const r = await record(box, 'voice.mic-test', 10)
    if (!r) return
    if (r.loud < .002) return said(box, `${r.label || 'The microphone'} hears nothing. Is it muted?`)
    said(box, `You hear ${r.label || 'the microphone'} now.`)
    const audio = new Audio(URL.createObjectURL(ichor.voice.wav(r.chunks)))
    audio.onended = () => { URL.revokeObjectURL(audio.src); said(box, 'The microphone works.') }
    audio.play().catch(() => said(box, 'The microphone works, but this browser did not play the sound.'))
  }
  async function testModel(box) {
    const plan = await ichor.voice.plan(true)
    if (!plan?.ready) return said(box, 'Configure the speech service above first.')
    const r = await record(box, 'voice.model-test', 10)
    if (!r) return
    said(box, 'Writing down…')
    const n = r.chunks.reduce((s, c) => s + c.length, 0), pcm = new Int16Array(n)
    let at = 0
    for (const c of r.chunks) { pcm.set(c, at); at += c.length }
    const stub = { target: {}, stopper: new AbortController() }
    try {
      const begin = performance.now(), text = await ichor.voice.sendWav(stub, pcm, { raw: 1 })
      said(box, text ? `“${text}” in ${((performance.now() - begin) / 1000).toFixed(1)} s` : 'No speech heard')
    } catch (e) { said(box, e.message) }
  }

  async function deviceVoices(root) {
    const list = root.querySelector('[data-c="voice.read-voice"]')
    if (!list || root.querySelector('[data-c="voice.read"]')?.value !== 'system') return
    for (const v of await ichor.deviceVoices()) list.add(new Option(`${v.name} (${v.lang})`, v.voiceURI))
    list.value = localStorage.getItem('ichor.read.voice') ?? ''
    list.addEventListener('change', e => { e.stopPropagation(); localStorage.setItem('ichor.read.voice', list.value) })
  }

  function open(root, ending) {
    if (!root?.querySelector('#voice-page')) return
    const box = byId('voice-mics')
    mics(box)
    deviceVoices(root)
    const change = () => mics(box)
    navigator.mediaDevices?.addEventListener?.('devicechange', change)
    ending.push(() => { navigator.mediaDevices?.removeEventListener?.('devicechange', change); running?.() })
    fetch('/settings/voice/look', { method: 'POST', body: new URLSearchParams() }).catch(() => {})
  }
  document.addEventListener('DOMContentLoaded', () => open(byId('main'), []))
  ichor.features.main.push(open)
}
