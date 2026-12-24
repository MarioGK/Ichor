'use strict'
// The live connections of a page, what a person sees when they are gone, and why.
//
// An element with `data-live="/live?..."` gets a stream of the brain for as long as it is in the page. Datastar would give
// up after ten tries and tell nobody, so this file reads the streams itself and hands each change to Datastar.
//
// After a lost connection the next try comes after 250 ms, then after 1 s, and each time twice as long up to 5 minutes. It
// comes at once when the network or the window is back, when the computer wakes up, and when somebody uses the page.
//
//   noe.connection          what is known: lost, tries, next, cause
//   noe.retry()             tries now
//   noe.diagnose({host})    opens the explanation, with the way to a server when it is named
//   `noe-lost` and `noe-back` are events of the window.
//
// It is the first script of the page, so it also says so when the others do not start.
{
  const byId = id => document.getElementById(id)
  const FIRST = 250, SECOND = 1000, MOST = 300_000, QUIET = 40_000, ANSWER = 10_000, STEADY = 5000
  const noe = window.noe ??= {}
  const lines = new Map()
  const now = { lost: 0, tries: 0, next: 0, status: 0, error: '', id: '', heard: Date.now(), skew: 0, files: '', timer: 0 }
  noe.connection = now

  // Datastar listens to this event only once it has started. What comes earlier waits.
  let started = false, early = []
  const hand = detail => { started ? document.dispatchEvent(new CustomEvent('datastar-fetch', { detail })) : early.push(detail) }
  document.addEventListener('datastar-ready', () => {
    started = true
    for (const detail of early.splice(0)) hand(detail)
  }, { once: true })

  class Line {
    constructor(el) { this.el = el; this.url = el.dataset.live; this.on = false; this.since = 0; this.heard = 0 }
    close() { this.stop?.abort(); this.on = false }
    async open() {
      this.close()
      const stop = this.stop = new AbortController(), id = Math.random().toString(16).slice(2, 14).padEnd(12, '0')
      const late = setTimeout(() => stop.abort(Error('No answer in 10 seconds')), ANSWER)
      try {
        const answer = await fetch(this.url, { headers: { Accept: 'text/event-stream', 'X-Request-Id': id }, signal: stop.signal, cache: 'no-store' })
        if (this.stop !== stop || !this.el.isConnected) return
        clearTimeout(late)
        now.id = id
        if (!answer.ok || !answer.headers.get('Content-Type')?.startsWith('text/event-stream')) {
          throw Object.assign(Error(`Noe answered with status ${answer.status}`), { status: answer.status })
        }
        const date = Date.parse(answer.headers.get('Date') ?? '')
        if (date) now.skew = Math.round((Date.now() - date) / 1000)
        now.files = answer.headers.get('Noe-Files') ?? now.files
        this.on = true
        this.since = this.heard = now.heard = Date.now()
        settled()
        await this.read(answer.body.getReader())
        throw Error('Noe ended the connection')
      } catch (error) {
        clearTimeout(late)
        // Somebody closed it here, or another try has taken its place.
        if (this.stop !== stop || (stop.signal.aborted && !(stop.signal.reason instanceof Error && stop.signal.reason.name === 'Error'))) return
        const lived = this.on ? Date.now() - this.since : 0
        this.on = false
        failed(stop.signal.aborted ? stop.signal.reason : error, lived, id)
      }
    }
    async read(reader) {
      const words = new TextDecoder()
      let left = '', event = '', data = []
      for (;;) {
        const { done, value } = await reader.read()
        if (done || this.stop.signal.aborted) return
        this.heard = now.heard = Date.now()
        const all = (left + words.decode(value, { stream: true })).split('\n')
        left = all.pop()
        for (const line of all) {
          if (line.startsWith('event:')) event = line.slice(6).trim()
          else if (line.startsWith('data:')) data.push(line.slice(line[5] === ' ' ? 6 : 5))
          else if (!line) {
            if (event.startsWith('datastar') && data.length && this.el.isConnected) this.take(event, data)
            event = ''
            data = []
          }
        }
      }
    }
    // Each line of the data has a name in front, such as `elements`.
    take(type, data) {
      const parts = {}
      for (const line of data) {
        const cut = line.indexOf(' ')
        ;(parts[line.slice(0, cut)] ??= []).push(line.slice(cut + 1))
      }
      hand({ type, el: this.el, argsRaw: Object.fromEntries(Object.entries(parts).map(([name, list]) => [name, list.join('\n')])) })
      dispatchEvent(new CustomEvent('noe-drawn'))
    }
  }

  // Opens the streams of the page and ends those of parts that left it.
  function look() {
    for (const [el, line] of lines) if (!el.isConnected || el.dataset.live !== line.url) { line.close(); lines.delete(el) }
    for (const el of document.querySelectorAll('[data-live]')) {
      if (lines.has(el)) continue
      const line = new Line(el)
      lines.set(el, line)
      // While Noe is away the next try takes this one along.
      if (!now.lost) line.open()
    }
    if (lines.size) {
      place()
      // A failed stream can disappear on navigation while the others are still connected.
      if (now.lost && [...lines.values()].every(line => line.on)) settled()
    }
  }

  function failed(error, lived, id) {
    Object.assign(now, { status: error.status ?? 0, error: `${error.message ?? error}`, id: id ?? now.id })
    if (lived > STEADY) now.tries = 0
    if (now.status === 401 || now.status === 403) noe.copies?.forget()
    if (!now.lost) {
      now.lost = Date.now()
      dispatchEvent(new CustomEvent('noe-lost'))
    }
    if (now.timer) return draw()
    const wait = now.tries ? Math.min(SECOND * 2 ** (now.tries - 1), MOST) : FIRST
    now.next = Date.now() + wait
    now.timer = setTimeout(retry, wait)
    draw()
  }
  function retry() {
    clearTimeout(now.timer)
    now.timer = 0
    now.next = 0
    now.tries++
    now.tried = Date.now()
    if ([...lines.values()].every(line => line.on)) return settled()
    for (const line of lines.values()) if (!line.on) line.open()
    draw()
  }
  function settled() {
    if ([...lines.values()].some(line => !line.on)) return
    clearTimeout(now.timer)
    Object.assign(now, { timer: 0, next: 0, status: 0, error: '' })
    const was = now.lost
    now.lost = 0
    draw()
    if (was) dispatchEvent(new CustomEvent('noe-back', { detail: { away: Date.now() - was } }))
    versions()
  }
  noe.retry = retry

  // Somebody or something says that it may work again.
  const sooner = () => { if (now.lost && now.timer && Date.now() - (now.tried ?? 0) > 1000) retry() }
  addEventListener('online', () => { if (now.lost) retry() })
  // An open stream says nothing when the network goes, so waiting for its silence would take most of a minute.
  addEventListener('offline', () => { for (const line of lines.values()) if (line.on) line.stop.abort(Error('The network is gone')) })
  addEventListener('focus', () => { awake(); sooner() })
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { awake(); sooner() } })
  addEventListener('pageshow', e => { if (e.persisted) for (const line of lines.values()) line.open() })
  for (const use of ['pointerdown', 'keydown']) addEventListener(use, () => { if (now.lost && Date.now() - (now.tried ?? 0) > 5000) sooner() }, { capture: true, passive: true })

  // Noe says something every 15 seconds. A stream that is silent for longer is dead, also when nobody told the browser, as
  // after a night with the lid closed.
  function awake() {
    for (const line of lines.values()) if (line.on && Date.now() - line.heard > QUIET) line.stop.abort(Error('Noe says nothing any more'))
  }
  let beat = Date.now()
  setInterval(() => {
    const slept = Date.now() - beat > 20_000
    beat = Date.now()
    awake()
    if (slept) sooner()
    if (now.lost) draw()
  }, 1000)

  // --- What a person sees ---

  const el = (name, attrs = {}, ...inside) => {
    const x = document.createElement(name)
    for (const [key, value] of Object.entries(attrs)) key === 'run' ? x.onclick = value : value != null && x.setAttribute(key, value)
    x.append(...inside.filter(i => i != null))
    return x
  }
  const button = (control, text, run, look = 'btn ghost') => el('button', { type: 'button', class: look, 'data-c': control, run }, text)
  noe.el = el
  noe.el.button = button

  const seconds = n => n >= 90 ? `${Math.round(n / 60)} minutes` : n === 1 ? '1 second' : `${n} seconds`
  const clock = at => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

  // Why it does not work, in words, and what helps. The first that is true counts.
  function cause() {
    const host = location.host
    if (!navigator.onLine) return ['offline', 'This device has no network.', 'Turn on Wi-Fi or mobile data. Noe comes back by itself.', 0]
    if (now.status === 401) return ['signed-out', 'You are signed out here.', 'The session has ended or somebody ended it. Sign in again.', 1]
    if (now.status === 403) return ['refused', 'This device may not see this page any more.', 'Ask the owner of this Noe, or open another page.', 1]
    if (now.status >= 502 && now.status <= 504) return ['restarting', 'Noe is starting again.', 'The way to it works, and Noe itself does not run yet. After an update that takes less than a minute.', 1]
    if (now.status) return ['wrong', `Noe answers with an error (${now.status}).`, 'Reload the page. When it stays, copy the details for whoever runs this Noe.', 1]
    if (/10 seconds/.test(now.error)) return ['timeout', 'Noe does not answer in time.', 'The network is slow, or Noe is very busy. It tries again by itself.', 1]
    if (now.error) return ['unreachable', 'Noe cannot be reached.', `The address ${host} does not resolve, or nothing answers there. Look whether other pages open, and whether a VPN is needed.`, 1]
    if (Math.abs(now.skew) > 300) return ['clock', 'The clock of this device is wrong.', `It is ${seconds(Math.abs(now.skew))} ${now.skew > 0 ? 'ahead' : 'behind'}. Times and sign-ins need the right time.`, 0]
    if (now.files && now.files !== document.body.dataset.files) return ['old-page', 'This page is older than Noe.', 'Reload it. What you wrote stays.', 0]
    return ['', '', '', -1]
  }
  noe.connection.why = cause

  // The page of an MCP server has the id `connection`.
  const strip = el('div', { id: 'connection-strip', role: 'status', hidden: '' })
  function place() {
    const main = byId('main')
    if (main && strip.parentElement !== main) main.firstElementChild ? main.firstElementChild.after(strip) : main.prepend(strip)
  }
  let drawn = ''
  function draw() {
    if (!lines.size) return
    place()
    const root = document.documentElement
    if (!now.lost) {
      delete root.dataset.connection
      strip.hidden = true
      drawn = ''
      return refresh()
    }
    root.dataset.connection = 'lost'
    // A moment without connection is nothing that anybody has to know.
    if (Date.now() - now.lost < 1500 && !document.body.dataset.kept) return
    const [kind, what] = cause(), left = Math.max(0, Math.ceil((now.next - Date.now()) / 1000))
    const copy = document.body.dataset.kept ? ` You see a copy from ${clock(+document.body.dataset.kept)}.` : ''
    const waits = noe.letters?.count() ?? 0
    const more = kind === 'signed-out' ? '' : now.next ? `Next try in ${seconds(left)}.` : 'Trying…'
    const queue = waits ? ` ${waits === 1 ? '1 message waits' : `${waits} messages wait`} here.` : ''
    if (drawn !== kind) {
      drawn = kind
      strip.replaceChildren(
        el('span', { class: 'dot bad', role: 'img', 'aria-label': 'Not connected', title: 'Not connected' }),
        el('span', { class: 'grow' }, el('b', {}, what), ' ', el('span', { class: 'connection-more', 'aria-live': 'off' })),
        kind === 'signed-out' ? button('connection.sign-in', 'Sign in', () => location.assign('/auth/login')) : button('connection.retry', 'Retry now', retry),
        button('connection.why', 'Details', () => noe.diagnose()),
      )
    }
    const text = more + copy + queue, at = strip.querySelector('.connection-more')
    if (at.textContent !== text) at.textContent = text
    strip.hidden = false
    refresh()
  }

  // A click that Datastar could not send is tried again by it for a while. When it gives up, somebody has to know.
  document.addEventListener('datastar-fetch', e => {
    if (e.detail.type !== 'retries-failed') return
    const name = (e.detail.el?.innerText || e.detail.el?.title || '').trim().split('\n')[0].slice(0, 60)
    byId('toasts')?.append(el('div', { class: 'toast bad' }, name ? `Noe did not answer, so “${name}” was not done.` : 'Noe did not answer, so the last click was not done.'))
  })

  // --- The page is older than Noe ---

  const kept = key => { try { return localStorage.getItem(key) } catch { return null } }
  function versions() {
    const mine = document.body.dataset.files, pair = `${mine}>${now.files}`
    if (!now.files || !mine || now.files === mine || kept('noe-version-seen') === pair) return
    if (byId('version-note')) return
    const note = el('div', { id: 'version-note', class: 'cnote', role: 'status' },
      el('span', { class: 'grow' }, 'Noe was updated. This page is the older side, so reload it. What you wrote stays.'),
      button('version.reload', 'Reload', () => location.reload()),
      button('version.dismiss', '×', () => { try { localStorage.setItem('noe-version-seen', pair) } catch {} note.remove() }, 'btn ghost icon'))
    note.lastChild.title = note.lastChild.ariaLabel = 'Not now'
    ;(byId('composer-notes') ?? byId('main'))?.prepend(note)
  }
  // A script or style of an old version is gone: the page loads itself again, once.
  addEventListener('error', e => {
    const from = e.target?.src ?? e.target?.href
    if (!from || !from.includes('/web/') || !['SCRIPT', 'LINK'].includes(e.target.tagName)) return
    let again = false
    try { again = sessionStorage.getItem('noe-again') !== from; sessionStorage.setItem('noe-again', from) } catch {}
    if (again && navigator.onLine && !document.body?.dataset.kept) location.reload()
    else broken(`${from.split('?')[0]} did not load`)
  }, true)

  // --- Why it does not work ---

  let asked = {}, answer = null
  const WAY = ['good', 'bad', 'idle']
  // The steps from this device to a provider. The first that is bad is where it breaks.
  function steps() {
    const [kind, what, help, at] = cause(), list = []
    const first = kind && at === 0
    list.push({ name: 'This device', tone: first ? 'bad' : 'good', words: first ? what : 'It has a network and its clock is right.', help: first ? help : '' })
    const second = kind && at === 1
    list.push({ name: `Noe at ${location.host}`, tone: second ? 'bad' : first && now.lost ? 'idle' : 'good', words: second ? what : first && now.lost ? 'Nobody knows before the step above works.' : `It answers. Last heard ${ago(now.heard)}.`, help: second ? help : '' })
    for (const s of now.lost ? [] : answer?.steps ?? []) list.push(s)
    if (now.lost && (answer?.steps?.length || asked.host)) list.push({ name: answer?.steps?.[0]?.name ?? 'The server', tone: 'idle', words: 'Nobody knows before Noe answers.', help: '' })
    return list
  }
  const ago = at => { const s = Math.round((Date.now() - at) / 1000); return s < 2 ? 'just now' : `${seconds(s)} ago` }
  function report() {
    const [kind, what] = cause(), list = steps(), bad = list.find(s => s.tone === 'bad')
    return [
      `Noe connection, ${new Date().toISOString()}`,
      `Cause: ${bad ? `${bad.name}: ${bad.words}` : 'none, everything answers'}${kind ? ` (${kind})` : ''}`,
      `HTTP status: ${now.status || 'none'}`,
      `Attempts: ${now.tries}`,
      `Next try: ${now.next ? new Date(now.next).toISOString() : 'none'}`,
      `Route: ${location.origin}${answer?.route ? ` → ${answer.route}` : ''}`,
      `Version of this page: ${document.body.dataset.files ?? 'unknown'}`,
      `Version of Noe: ${answer?.version ?? 'unknown'}${now.files ? ` (files ${now.files})` : ''}`,
      ...(answer?.server ? [`Version of the server: ${answer.server}`] : []),
      `Error: ${now.error || what || 'none'}`,
      `Trace: ${now.id || 'none'}`,
      `Browser: ${navigator.userAgent}`,
    ].join('\n')
  }
  const box = () => byId('connection-dialog')
  function refresh() {
    const list = box()?.matches(':popover-open') && box().querySelector('.way')
    if (!list) return
    const all = steps(), bad = all.findIndex(s => s.tone === 'bad'), text = JSON.stringify(all)
    if (list.dataset.drawn === text) return
    list.dataset.drawn = text
    list.replaceChildren(...all.map((s, i) => el('li', { class: `way-step ${WAY.includes(s.tone) ? s.tone : 'idle'}`, ...(i === bad ? { 'data-first': '' } : {}) },
      el('span', { class: `dot ${s.tone}`, role: 'img', 'aria-label': { good: 'Works', bad: 'Does not work', idle: 'Unknown' }[s.tone] ?? 'Unknown' }),
      el('div', { class: 'grow' }, el('b', {}, s.name), el('p', { class: 'muted' }, s.words), s.help ? el('p', {}, s.help) : null))))
  }
  async function ask() {
    answer = null
    if (!now.lost) {
      const got = await fetch('/connection/look', { method: 'POST', body: new URLSearchParams(asked), signal: AbortSignal.timeout(ANSWER) }).catch(() => null)
      if (got?.ok) {
        answer = await got.json()
        if (answer.at) now.skew = Math.round((Date.now() - answer.at) / 1000)
        if (answer.files) now.files = answer.files
      }
    }
    refresh()
  }
  noe.diagnose = (about = {}) => {
    asked = about
    if (!box()) {
      const close = button('connection.close', '×', () => box().hidePopover(), 'btn ghost icon')
      close.title = close.ariaLabel = 'Close'
      document.body.append(el('div', { id: 'connection-dialog', popover: 'auto', class: 'dialog', role: 'dialog', 'aria-label': 'The connection', 'data-ignore-morph': '' },
        el('div', { class: 'dialog-head' }, el('h2', {}, 'The connection'), close),
        el('ol', { class: 'way' }),
        el('div', { class: 'form-foot' },
          button('connection.copy', 'Copy details', async e => {
            const at = e.currentTarget
            try { await navigator.clipboard.writeText(report()); at.textContent = 'Copied' } catch { at.textContent = 'The browser does not allow to copy' }
            setTimeout(() => { at.textContent = 'Copy details' }, 2000)
          }),
          button('connection.reload', 'Reload', () => location.reload()),
          button('connection.again', 'Retry now', () => { now.lost ? retry() : ask() }, 'btn main'))))
    }
    box().querySelector('.way').removeAttribute('data-drawn')
    box().showPopover()
    refresh()
    ask()
  }
  noe.connection.report = report

  // --- The page does not start, or a part of it breaks ---

  function broken(text, again) {
    if (byId('broken')) return
    const said = [text, location.origin + location.pathname, navigator.userAgent, `page ${document.body?.dataset.files ?? 'unknown'}`, navigator.onLine ? 'online' : 'offline'].join('\n')
    const main = byId('main') ?? document.body
    const card = el('div', { id: 'broken', class: 'broken', role: 'alert' },
      el('h1', {}, again ? 'Something went wrong' : 'Noe did not start'),
      el('p', { class: 'muted' }, navigator.onLine ? 'What you wrote is kept in this browser.' : 'This device has no network. What you wrote is kept in this browser.'),
      el('pre', { class: 'broken-text' }, text),
      el('p', { class: 'small muted' }, 'The details can have names of files in them. Look before you send them to somebody.'),
      el('p', { class: 'small muted' }, 'Whoever runs this Noe can ask it with ', el('code', {}, `curl -sS ${location.origin}/_noe/version`), ' or ',
        el('a', { href: 'https://github.com/MarioGK/Noe/issues/new', target: '_blank', rel: 'noreferrer', 'data-c': 'broken.report' }, 'report a bug'), '.'),
      el('div', { class: 'line' },
        again ? button('broken.again', 'Try again', () => { card.remove(); again() }, 'btn main') : null,
        button('broken.reload', again ? 'Reload Noe' : 'Reload', () => location.reload(), again ? 'btn' : 'btn main'),
        button('broken.copy', 'Copy the error', async e => {
          const at = e.currentTarget
          try { await navigator.clipboard.writeText(said); at.textContent = 'Copied' } catch { at.textContent = 'The browser does not allow to copy' }
        }, 'btn')))
    if (again) main.replaceChildren(card)
    else main.prepend(card)
  }
  noe.broken = broken
  // Before Datastar runs nothing on the page works, so an error until then is an error of the start.
  const fails = e => { if (!started && !e.target?.tagName) broken(`${e.error?.stack ?? e.reason?.stack ?? e.message ?? e.reason}`) }
  addEventListener('error', fails)
  addEventListener('unhandledrejection', fails)

  // Parts loaded after navigation, such as the terminal drawer, can own a stream too.
  noe.connection.refresh = look
  addEventListener('noe-page', look)
  look()
}
