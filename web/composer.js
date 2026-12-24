'use strict'
// The composer around its field: chips, the list after `@`, `/`, `$`, `#` and `:`, drafts, and sending.
//
// Other features join here:
//   ichor.chip({kind, label, value})   adds a chip where the caret is. True when there is a composer. `brain/chips.blood` has the kinds.
//   ichor.slash.<name> = form => …  what a command of `slash_commands` does.
//   ichor.note({id, text, tone, actions, dismiss})   a notice on top of the composer. `ichor.unnote(id)` takes it away.
//   #composer-extra                  a place in the row below the text for small controls.
{
  const MOST = 120000
  const SHORT_VALUE = 300
  const byId = id => document.getElementById(id)
  const composer = () => byId('composer')
  const field = form => form?.elements.text
  const coded = text => encodeURIComponent(text).replace(/[()'*!]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
  const post = (url, fields) => fetch(url, { method: 'POST', body: new URLSearchParams(fields) })
  const kept = (key, usual = null) => { try { return JSON.parse(localStorage.getItem(key)) ?? usual } catch { return usual } }
  const keep = (key, value) => { try { value == null ? localStorage.removeItem(key) : localStorage.setItem(key, JSON.stringify(value)) } catch { say('This browser has no room left for drafts.') } }

  function say(text, bad) {
    const box = document.createElement('div')
    box.className = bad ? 'toast bad' : 'toast'
    box.textContent = text
    byId('toasts')?.append(box)
  }

  // --- Chips ---

  // Long values by their id, until the message with them is sent. Undo can bring a chip back, so nothing leaves early.
  const records = new Map()
  const everyChip = text => [...text.matchAll(new RegExp(ichor.CHIP, 'g'))]
  const recordsOf = text => everyChip(text).map(m => records.get(decodeURIComponent(m[3]))).filter(Boolean)
  const takeRecords = list => { for (const r of list ?? []) if (/^ch_[a-z0-9]+$/.test(r.id)) records.set(r.id, r) }

  ichor.chipText = ({ kind, label, value }) => {
    const clean = `${label || kind}`.replace(/\s+/g, ' ').trim().replaceAll('[', '(').replaceAll(']', ')').replaceAll('\\', '/')
    let link = `${value}`
    if (link.length > SHORT_VALUE || link.includes('\n')) {
      const id = 'ch_' + [...crypto.getRandomValues(new Uint8Array(12))].map(b => b.toString(16).padStart(2, '0')).join('')
      records.set(id, { id, kind, label: clean.slice(0, 200), value: link })
      link = id
    }
    return `[${clean.slice(0, 200)}](ichor:${kind}/${coded(link)})`
  }
  ichor.chip = what => {
    const form = composer(), area = field(form)
    if (!area) { say('Open a thread first. A chip goes into its message.'); return false }
    if (everyChip(area.value).length >= 200) { say('A message takes up to 200 chips.'); return false }
    put(area, area.selectionStart, area.selectionEnd, ichor.chipText(what))
    return true
  }
  // Puts something into the text with a space on both sides.
  function put(area, from, to, text) {
    const before = from && !/\s$/.test(area.value.slice(0, from)) ? ' ' : '', after = /^\s/.test(area.value.slice(to)) ? '' : ' '
    area.setRangeText(before + text + after, from, to, 'end')
    if (area.localName === 'textarea') area.dispatchEvent(new Event('input', { bubbles: true }))
    area.focus()
  }

  function signOf(kind) {
    const sign = byId('chip-signs')?.content.querySelector(`[data-kind="${CSS.escape(kind)}"]`)
    return { icon: sign?.firstElementChild.cloneNode(true), name: sign?.title }
  }
  // The chip in the editor. The one in a sent message comes from the brain.
  ichor.drawChip = ({ src, label, sort, value }) => {
    const el = document.createElement('span'), { icon, name } = signOf(sort), text = document.createElement('span')
    const gone = !icon || (/^ch_/.test(value) && !records.has(value) && ichor.lost?.has(value))
    el.className = gone ? 'chp gone' : 'chp'
    el.src = src
    el.contentEditable = 'false'
    el.draggable = true
    el.dataset.c = 'composer.chip'
    el.dataset.kind = sort
    el.dataset.value = value
    el.role = 'button'
    el.tabIndex = -1
    el.title = gone ? 'This context is no longer available' : sort === 'file' || sort === 'folder' ? value : name
    text.textContent = label
    if (icon) el.append(icon)
    el.append(text)
    if (sort === 'cite' && !gone) {
      const edit = document.createElement('button')
      edit.type = 'button'
      edit.className = 'chp-edit'
      edit.dataset.c = 'composer.cite-edit'
      edit.tabIndex = -1
      edit.title = edit.ariaLabel = 'Comment on this quote'
      edit.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.5 5.5l4 4"/><path class="blade" d="M17.3 2l4.7 4.7L9 19.7 2 22l2.3-7zM15.7 5.9 6 15.6l-.8 3.2 3.2-.8 9.7-9.7z"/></svg>'
      el.append(edit)
    }
    return el
  }
  // A click shows what is behind a chip, in a draft and in a sent message.
  document.addEventListener('click', async e => {
    const chip = e.target.closest?.('.chp')
    if (!chip) return
    e.preventDefault()
    const { kind, value } = chip.dataset, record = records.get(value)
    const thread = composer()?.dataset.thread ?? ''
    const answer = await post('/composer/chip', { kind, value: record?.value ?? value, label: chip.textContent, thread }).catch(() => null)
    if (!answer?.ok) return say('Ichor does not answer. Try again in a moment.', true)
    byId('chip-card')?.remove()
    const page = new DOMParser().parseFromString(await answer.text(), 'text/html')
    const card = page.body.firstElementChild
    byId('main').append(card)
    card.addEventListener('toggle', t => { if (t.newState === 'closed') card.remove() })
    card.showPopover()
  })

  // --- Copy and paste ---

  const OWN = 'application/x-ichor'
  const plain = text => text.replace(new RegExp(ichor.CHIP, 'g'), '$1')
  ichor.copyWords = (into, text) => {
    into.setData('text/plain', plain(text))
    into.setData(OWN, JSON.stringify({ text, chips: recordsOf(text) }))
  }
  // From a sent message its chips and files come along.
  document.addEventListener('copy', e => {
    const s = getSelection()
    if (e.defaultPrevented || !s.rangeCount || s.isCollapsed) return
    const part = s.getRangeAt(0).cloneContents(), chips = [...part.querySelectorAll('.chp')], files = [...part.querySelectorAll('[data-file]')]
    if (!chips.length && !files.length) return
    // What only a screen reader says, and the buttons, are no part of the words.
    for (const el of part.querySelectorAll('.only-heard, .msg-acts, [data-file]')) el.remove()
    const lines = document.createElement('div')
    lines.style.cssText = 'position:fixed;left:-9999px;white-space:pre-wrap'
    lines.append(part)
    document.body.append(lines)
    const words = lines.innerText.trim()
    for (const c of chips) c.replaceChildren(ichor.chipLink(c))
    const text = lines.innerText.trim()
    lines.remove()
    e.preventDefault()
    e.clipboardData.setData('text/plain', words)
    e.clipboardData.setData(OWN, JSON.stringify({ text, chips: recordsOf(text), files: files.map(f => ({ id: f.dataset.file, name: f.title })) }))
  })
  ichor.chipLink = chip => `[${chip.textContent.replaceAll('[', '(').replaceAll(']', ')')}](ichor:${chip.dataset.kind}/${coded(chip.dataset.value)})`

  async function paste(e) {
    const area = e.target.closest?.('#composer [name=text]')
    if (!area || e.defaultPrevented || area.form?.dataset.roomSuggest) return
    const own = e.clipboardData.getData(OWN)
    if (own) {
      let what
      try { what = JSON.parse(own) } catch { return }
      e.preventDefault()
      takeRecords(what.chips)
      if (what.text) area.setRangeText(what.text, area.selectionStart, area.selectionEnd, 'end')
      if (area.localName === 'textarea') area.dispatchEvent(new Event('input', { bubbles: true }))
      missing(area)
      for (const f of what.files ?? []) {
        const answer = await fetch(`/raw/f/${f.id}?path=`).catch(() => null)
        if (!answer?.ok) { await answer?.text().catch(() => ''); say(`${f.name} could not be fetched again. ${answer?.status === 404 ? 'It is no longer there.' : 'Its server does not answer.'}`, true); continue }
        const bytes = await answer.blob()
        area.form.attachFiles([new File([bytes], f.name, { type: bytes.type })])
      }
      return
    }
    const link = e.clipboardData.getData('text').trim(), m = link.match(/^(https?:\/\/[^/\s]+)\/t\/(th_[\w-]+)(?:[?#]\S*)?$/)
    if (!m || m[1] !== location.origin) return
    e.preventDefault()
    const [from, to] = [area.selectionStart, area.selectionEnd]
    const title = await post('/composer/title', { id: m[2] }).then(a => a.ok ? a.json() : '').catch(() => '')
    if (title) put(area, from, to, ichor.chipText({ kind: 'thread', label: title, value: m[2] }))
    else area.setRangeText(link, from, to, 'end')
  }
  // `files.js` looks first: it turns files and long texts into files of the message.
  document.addEventListener('paste', paste)

  // --- The list of suggestions ---

  const TRIGGERS = [
    ['/', /^\/([\w:-]*)$/, true],
    ['/', /(?:^|\s)\/([\w:-]*)$/, false],
    ['@', /(?:^|[\s(])@([^\s@]*)$/, false],
    ['$', /(?:^|[\s(])\$([a-zA-Z][\w-]*|)$/, false],
    ['#', /(?:^|[\s(])#([\w-]*)$/, false],
    [':', /(?:^|\s):([a-zA-Z][\w-]*)$/, false],
  ]
  function wanted(area) {
    if (area.selectionStart !== area.selectionEnd || area.codeAt?.(area.selectionStart)) return null
    const text = area.value.slice(0, area.selectionStart)
    for (const [sign, pattern, start] of TRIGGERS) {
      const m = text.match(pattern)
      if (m) return { sign, word: m[1], start, from: text.length - m[1].length - 1, to: text.length }
    }
    return null
  }

  class Menu {
    constructor(form) {
      this.form = form
      this.box = form.querySelector('#suggest')
      this.area = field(form)
      this.asked = 0
      this.box.addEventListener('mousedown', e => e.preventDefault())
      this.box.addEventListener('click', e => { const o = e.target.closest('[role=option]'); if (o) this.take(o, !!e.target.closest('[data-c="composer.contents"]')) })
      this.box.addEventListener('pointermove', e => { const o = e.target.closest('[role=option]'); if (o && o !== this.on) this.mark(o) })
    }
    get open() { return this.box.matches(':popover-open') }
    show(yes) {
      if (yes !== this.open) this.box.togglePopover(yes)
      this.area.setAttribute('aria-expanded', `${yes}`)
    }
    get options() { return [...this.box.querySelectorAll('[role=option]')] }
    mark(option) {
      this.on?.setAttribute('aria-selected', 'false')
      this.on = option
      if (!option) return this.area.removeAttribute('aria-activedescendant')
      option.setAttribute('aria-selected', 'true')
      option.scrollIntoView({ block: 'nearest' })
      this.area.setAttribute('aria-activedescendant', option.id)
    }
    close() {
      clearTimeout(this.wait)
      this.asked++
      if (this.box.isConnected) this.show(false)
      this.box.replaceChildren()
      this.want = null
      this.on = null
      this.area.removeAttribute('aria-activedescendant')
    }
    // Looks at the text in front of the caret. Escape keeps the list closed until another sign is typed.
    look() {
      const want = wanted(this.area)
      if (!want) { this.shut = null; if (this.open || this.want) this.close(); return }
      if (this.shut === want.from) return
      this.shut = null
      if (this.want && JSON.stringify(this.want) === JSON.stringify(want)) return
      this.want = want
      this.box.ariaBusy = 'true'
      clearTimeout(this.wait)
      this.wait = setTimeout(() => this.ask(), want.sign === '#' && want.word ? 180 : this.open ? 40 : 0)
    }
    async ask() {
      const want = this.want, mine = ++this.asked
      if (!want) return
      const e = this.form.elements
      const answer = await post(this.form.dataset.roomSuggest || '/composer/suggest', {
        model: e.namedItem('god-model')?.value ?? '',
        sign: want.sign, word: want.word, start: want.start ? '1' : '0', thread: this.form.dataset.thread, project: e.project?.value ?? '', bot: e.bot?.value ?? '',
      }).catch(() => null), html = await answer?.text().catch(() => '')
      if (mine !== this.asked) return
      if (!answer?.ok) return this.close()
      this.box.innerHTML = html
      this.drawn = want
      const again = this.box.querySelector('[data-again]'), options = this.options
      this.box.ariaBusy = `${!!again}`
      // A word that is no name of anything is just text.
      if (!options.length && !again && (want.sign !== '@' || want.word.length > 20) && !this.box.querySelector('[role=group]')) {
        this.show(false)
        return
      }
      this.show(true)
      this.mark(options[0] ?? null)
      if (again) this.wait = setTimeout(() => this.ask(), 250)
    }
    async take(option, contents) {
      const { from, to } = this.want, { kind, value, label, put: text, does: run } = option.dataset
      this.close()
      this.area.focus()
      if (run) {
        put0(this.area, from, to, '')
        const [name, rest] = run.split(':')
        return ichor.slash[name]?.(this.form, rest)
      }
      if (option.dataset.expand) {
        const whole = await ichor.skillText(option.dataset.expand)
        if (whole != null) put0(this.area, from, to, whole)
        return
      }
      if (contents) {
        const whole = await ichor.fileText(value)
        if (whole != null) put0(this.area, from, to, ichor.chipText({ kind: 'contents', label, value: `${value}\n\n${whole}` }) + ' ')
        return
      }
      put0(this.area, from, to, text ?? ichor.chipText({ kind, label, value }) + ' ')
    }
    key(e) {
      if (!this.open) return false
      const list = this.options, at = list.indexOf(this.on)
      const picks = (e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey
      if (e.key === 'Escape') { this.shut = this.want.from; this.close(); return true }
      // The list still belongs to a shorter word. The choice waits for the right one.
      const contents = e.key === 'Enter' && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && this.want?.sign === '@' && !!this.form.dataset.thread
      if ((picks || contents) && this.drawn !== this.want) {
        clearTimeout(this.wait)
        this.ask().then(() => {
          if (this.open && this.on && (picks || this.on.dataset.kind === 'file')) this.take(this.on, contents)
          else if (contents) this.area.newLine?.()
        })
        return true
      }
      if (!list.length) return false
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { this.mark(list[(at + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length]); return true }
      if (picks && this.on) { this.take(this.on); return true }
      if (contents && this.on?.dataset.kind === 'file') { this.take(this.on, true); return true }
      return false
    }
  }
  function put0(area, from, to, text) {
    area.setRangeText(text, from, to, 'end')
    if (area.localName === 'textarea') area.dispatchEvent(new Event('input', { bubbles: true }))
  }

  ichor.slash = {
    async fork(form) { apply(await post(`/t/${form.dataset.thread}/fork`, { done: '1' }).catch(() => null)) },
    'usage-limits'() { ichor.visit('/settings/usage') },
  }

  // --- Notices ---

  // Everything that a person should know before they write is one stack, with the same form.
  ichor.note = ({ id, text, tone = '', actions = [], dismiss = true }) => {
    const box = composer()?.querySelector('#composer-notes')
    if (!box) return
    const row = document.createElement('div'), words = document.createElement('span')
    row.className = `cnote ${tone}`.trim()
    row.dataset.note = id
    row.role = tone === 'bad' ? 'alert' : 'status'
    words.className = 'grow'
    words.textContent = text
    row.append(words)
    for (const a of actions) {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'btn ghost'
      b.dataset.c = a.control
      b.textContent = a.text
      b.onclick = a.run
      row.append(b)
    }
    if (dismiss) {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'btn ghost icon'
      b.dataset.c = 'note.dismiss'
      b.title = b.ariaLabel = 'Dismiss'
      b.textContent = '×'
      b.onclick = () => row.remove()
      row.append(b)
    }
    const old = box.querySelector(`[data-note="${CSS.escape(id)}"]`)
    if (old) old.replaceWith(row)
    else box.append(row)
    return row
  }
  ichor.unnote = id => composer()?.querySelector(`#composer-notes [data-note="${CSS.escape(id)}"]`)?.remove()
  // The brain draws notices too and takes them away when they are over. Until then a dismissed one stays out of sight.
  const hidden = new Set()
  ichor.hideNote = el => { hidden.add(el.closest('[data-note]').dataset.note); quiet() }
  function quiet() {
    const all = [...document.querySelectorAll('#session-note [data-note]')]
    for (const n of all) if (hidden.has(n.dataset.note) && !n.hidden) n.hidden = true
    for (const key of hidden) if (!all.some(n => n.dataset.note === key)) hidden.delete(key)
  }

  // --- Sending ---

  // Does what Datastar does with an answer of the brain: HTML goes to the place that it names.
  async function apply(answer) {
    if (!answer?.ok) { say(answer ? 'Ichor did not take this. Reload the page and try again.' : 'Ichor does not answer. Try again in a moment.', true); return '' }
    const html = answer.status === 204 ? '' : await answer.text(), to = answer.headers.get('datastar-selector')
    const parts = [...new DOMParser().parseFromString(html, 'text/html').body.children]
    for (const part of parts) {
      if (to) document.querySelector(to)?.append(part)
      else byId(part.id)?.replaceWith(part)
    }
    return html
  }
  ichor.apply = apply

  const way = (form, value) => { if (form.elements.way) form.elements.way.value = value }
  // The page of a new thread can hold several drafts. The address names the ones that wait in the menu.
  const drafts = form => form.dataset.draft + (form.dataset.thread ? '' : (id => id ? ':' + id : '')(new URLSearchParams(location.search).get('draft')))
  const isAccepted = html => html.includes('id="sent"')

  // The message as it will look, until the stored one takes its place.
  function sending(form, text) {
    const busy = !!document.querySelector('#head [data-c="thread.stop"]') && !form.elements.waiting, box = byId(busy ? 'queue' : 'turns')
    if (!box) return null
    const row = document.createElement('div'), words = document.createElement('div'), state = document.createElement('div')
    row.className = busy ? 'queued line sending-now' : 'sending-now'
    words.className = busy ? 'grow' : 'plain'
    words.textContent = plain(text)
    state.className = 'muted small'
    state.role = 'status'
    state.textContent = 'Sending…'
    row.append(words, state)
    box.append(row)
    const scroll = byId('scroll')
    if (scroll && !busy) scroll.scrollTop = scroll.scrollHeight
    return row
  }

  // In a thread the message appears at once and the field is free for the next one. A new thread opens when it is there.
  async function send(form, button, queue = false) {
    const area = field(form), text = area.value
    if (form.busy || length(form)) return
    if (ichor.away && !queue) return
    form.elements.chips.value = JSON.stringify(recordsOf(text))
    const body = new URLSearchParams(new FormData(form, button?.form === form ? button : undefined))
    if (form.reply) body.set('text', ichor.chipText(form.reply) + '\n\n' + text)
    const box = form.querySelector('#images'), files = [...box.children]
    const aside = !!form.elements.aside.value, fresh = !!form.elements.fresh.value
    // randomUUID requires HTTPS, but a private LAN installation can also serve plain HTTP.
    body.set('once', crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join(''))
    function keepHere(taken) {
      if (files.length || !text.trim() || !ichor.letters?.take(form, body)) return false
      form.taken = taken
      form.dispatchEvent(new Event('sent'))
      ichor.unnote('failed')
      dispatchEvent(new CustomEvent('ichor-sent', { detail: { form, aside, fresh, text } }))
      return true
    }
    if (queue) {
      if (!keepHere(false)) ichor.note({ id: 'failed', tone: 'bad', text: files.length ? 'Wait for a connection to send files.' : 'Could not save the message here. Your draft is still in the field.' })
      return
    }
    const row = form.dataset.thread ? sending(form, text) : null
    form.busy = true
    form.classList.toggle('waits', !row)
    if (row) {
      area.setRangeText('', 0, area.value.length)
      if (area.localName === 'textarea') area.dispatchEvent(new Event('input', { bubbles: true }))
      box.replaceChildren()
    }
    const answer = await fetch(form.dataset.post, { method: 'POST', body, signal: AbortSignal.timeout(30_000) }).catch(() => null)
    form.busy = false
    form.classList.remove('waits')
    way(form, '')
    const html = answer?.ok ? await answer.clone().text().catch(() => null) : ''
    if (html !== null && isAccepted(html)) {
      form.taken = !!row
      ichor.unnote('failed')
      dispatchEvent(new CustomEvent('ichor-sent', { detail: { form, aside, fresh, text } }))
      // The live connection brings the stored message. It takes this one away, or makes the stored one out of it.
      if (row) setTimeout(() => { if (row.classList.contains('sending-now')) row.remove() }, 4000)
      await apply(answer)
      return
    }
    row?.remove()
    // A gateway can disconnect after the headers. A retry has the original receipt.
    if ((!answer || html === null || [429, 502, 503, 504].includes(answer.status)) && keepHere(!!row)) return
    if (row) back(form, area, text, files, html === null ? null : answer)
    else if (!answer || html === null) ichor.note({ id: 'failed', tone: 'bad', text: 'This message was not sent, because Ichor does not answer. It is still here.' })
    if (answer && html !== null) await apply(answer)
  }
  // The message comes back into the field, unless somebody writes the next one already.
  function back(form, area, text, files, answer) {
    const free = !area.value && !form.querySelector('#images').childElementCount && form.isConnected
    if (free) {
      area.setRangeText(text, 0, 0)
      if (area.localName === 'textarea') area.dispatchEvent(new Event('input', { bubbles: true }))
      form.querySelector('#images').append(...files)
      if (!answer) ichor.note({ id: 'failed', tone: 'bad', text: 'This message was not sent, because Ichor does not answer. It is in the field again.' })
      return
    }
    ichor.note({ id: 'failed', tone: 'bad', text: 'Your last message was not sent. What you write now stays here.', actions: [{ control: 'note.copy', text: 'Copy message', run: async e => {
      await navigator.clipboard.writeText(text)
      e.target.textContent = 'Copied'
    } }] })
  }
  function length(form) {
    const over = field(form).value.length - MOST
    if (over > 0) ichor.note({ id: 'length', tone: 'bad', text: `This message is ${over.toLocaleString('en')} characters too long. It may have 120,000.`, dismiss: false })
    else ichor.unnote('length')
    form.over = over > 0
    ready(form)
    return over > 0
  }

  // Whether the button can be used: not without a connection, and not for a message that is too long.
  function ready(form) {
    const button = form?.querySelector('[data-c="composer.send"]')
    if (!button) return
    button.disabled = form.over || !!ichor.away
    button.title = ichor.away ? 'Not connected' : ''
  }

  // --- The keys ---

  // Settings, Composer: Enter sends, or only while there is one line, or never.
  const entersSend = form => document.documentElement.dataset.sendModifier !== 'yes' && form.dataset.enter !== 'mod' && !(form.dataset.enter === 'lines' && field(form).value.includes('\n'))
  const fine = matchMedia('(pointer: fine)')
  // With selected text these keys format it. This is asked before the shortcuts of Ichor, which use some of them too.
  addEventListener('keydown', e => {
    const area = e.target
    if (area.localName !== 'ichor-editor' || e.isComposing || !(e.ctrlKey || e.metaKey) || e.altKey || area.selectionStart === area.selectionEnd) return
    const key = e.key.toLowerCase(), marks = e.shiftKey ? { x: '~~' }[key] : { b: '**', i: '*', e: '`' }[key]
    if (!marks) return
    e.preventDefault()
    e.stopImmediatePropagation()
    area.wrap(marks)
  }, true)
  function keys(e, form, menu) {
    const area = e.currentTarget, rich = area.localName === 'ichor-editor'
    if (e.isComposing || e.keyCode === 229 || area.isWriting) return
    if (menu.key(e)) { e.preventDefault(); e.stopPropagation(); return }
    const mod = e.ctrlKey || e.metaKey, key = e.key.toLowerCase()
    if (rich && mod && !e.altKey) {
      if (key === 'z') { e.preventDefault(); return e.shiftKey ? area.redo() : area.undo() }
      if (key === 'y') { e.preventDefault(); return area.redo() }
    }
    if (rich && e.key === 'Tab' && !mod && !e.altKey) { if (area.indent(e.shiftKey ? -1 : 1)) e.preventDefault(); return }
    if (rich && !mod && !e.altKey && !e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && area.selectionStart === area.selectionEnd) {
      // A chip is one step for the caret.
      const chip = area.chipAt(area.selectionStart, e.key === 'ArrowRight' ? 1 : -1)
      if (chip) { e.preventDefault(); return area.setSelectionRange(e.key === 'ArrowRight' ? chip.to : chip.from) }
    }
    if (e.key !== 'Enter') return
    // A key that is held down sends nothing.
    if (e.repeat) return e.preventDefault()
    if (e.shiftKey && !mod) return
    if (!mod && !entersSend(form)) return
    if (!mod && (!fine.matches || (rich && (area.codeAt(area.selectionStart) || /^[ \t]*(`{3,}|~{3,})[^`\n]*$/.test(area.value.slice(area.value.lastIndexOf('\n', area.selectionStart - 1) + 1).split('\n')[0]))))) return
    e.preventDefault()
    // Where Ctrl+Enter is the way to send, Shift makes it the other one of waiting and steering.
    way(form, mod && (entersSend(form) || e.shiftKey) ? 'other' : '')
    form.requestSubmit()
  }

  // --- The page ---

  function start(root, later) {
    const form = root?.querySelector('#composer')
    if (!form) return
    let area = form.querySelector('textarea[name=text]')
    const name = drafts(form), own = area.value
    if (localStorage.getItem('ichor.rich') !== 'off') {
      const rich = document.createElement('ichor-editor')
      for (const a of area.attributes) if (!['rows', 'placeholder', 'required'].includes(a.name)) rich.setAttribute(a.name, a.value)
      // Before it is on the page this costs nothing.
      rich.setAttribute('contenteditable', 'true')
      rich.placeholder = area.placeholder
      if (!fine.matches) rich.removeAttribute('autofocus')
      const waits = document.activeElement === area || (document.activeElement === document.body && rich.hasAttribute('autofocus'))
      area.replaceWith(rich)
      area = rich
      if (waits) ichor.laidOut(() => rich.focus({ preventScroll: true }))
    }
    area.required = true
    area.setAttribute('aria-autocomplete', 'list')
    area.setAttribute('aria-controls', 'suggest')
    area.setAttribute('aria-expanded', 'false')
    const more = kept(name + ':more', {})
    takeRecords(more.chips)
    // A link with a text for a new draft goes before what was written here earlier.
    const words = new URLSearchParams(location.search), linked = (words.has('prompt') && !!own) || (words.has('draft') && !!form.dataset.thread)
    let text = linked ? own : localStorage.getItem(name) || own
    // Another device can have a newer draft, or has sent the one that this device still remembers.
    const other = form.dataset.kept ? JSON.parse(form.dataset.kept) : null
    if (!linked && other && other.at > (more.at ?? 0) + 2000) {
      text = other.text
      try { takeRecords(JSON.parse(other.chips || '[]')) } catch { /* Its chips say that they are gone. */ }
      localStorage.setItem(name, text)
      keep(name + ':more', { ...more, at: other.at, copied: true })
    } else if (!other && more.copied && !own) {
      text = ''
      localStorage.removeItem(name)
    }
    if (area.remember) area.remember(name, text)
    else area.value = text
    const applyFields = obj => {
      for (const [key, value] of Object.entries(obj ?? {})) {
        const el = form.elements[key]
        if (!el) continue
        if (el.localName === 'select' && [...el.options].some(o => o.value === value)) el.value = value
        else if (el.type === 'checkbox') el.checked = value === 'on'
        else if (el.localName === 'input' && el.type === 'text') el.value = value
      }
    }
    applyFields(more.fields)
    const menu = new Menu(form)
    let typing = false
    const FIELD_KEYS = ['bot', 'project']
    const save = () => {
      if (area.value) localStorage.setItem(name, area.value)
      else localStorage.removeItem(name)
      const fields = {}
      for (const key of FIELD_KEYS) {
        const el = form.elements[key]
        if (!el) continue
        if (el.localName === 'select' || (el.localName === 'input' && el.type === 'text')) fields[key] = el.value
        else if (el.type === 'checkbox') fields[key] = el.checked ? 'on' : 'off'
      }
      const chips = recordsOf(area.value)
      const before = kept(name + ':more', {}), files = [...form.querySelectorAll('#images .fchip, #images .chip')].map(c => c.file?.name).filter(Boolean)
      keep(name + ':more', area.value || files.length || !form.dataset.thread ? { ...before, chips, fields, files, at: Date.now(), updatedAt: Date.now(), copied: false } : null)
      dispatchEvent(new CustomEvent('ichor-draft', { detail: { form, name, text: area.value, chips } }))
    }
    const onStorage = e => {
      if (!form.isConnected) return
      if (e.key === name) {
        const next = e.newValue || ''
        if (next !== area.value) {
          if (area.replace) area.replace(0, area.value.length, next, 'set')
          else area.value = next
        }
      } else if (e.key === name + ':more') {
        const nextMore = kept(name + ':more', {})
        takeRecords(nextMore.chips)
        applyFields(nextMore.fields)
      }
    }
    window.addEventListener('storage', onStorage)
    area.addEventListener('input', () => { save(); length(form); typing = true; menu.look(); typing = false })
    area.addEventListener('caret', () => { if (menu.open) menu.look() })
    area.addEventListener('blur', () => menu.close())
    area.addEventListener('keydown', e => keys(e, form, menu))
    form.addEventListener('change', save)
    form.addEventListener('submit', e => {
      e.preventDefault()
      e.stopPropagation()
      send(form, e.submitter)
    })
    form.addEventListener('sent', () => {
      // The field was emptied when the message left, and may have the next one by now.
      if (form.taken) { form.taken = false; return }
      if (area.remember) area.replace(0, area.value.length, '', 'set')
      else area.value = ''
      localStorage.removeItem(name)
      keep(name + ':more', null)
      form.querySelector('#images').replaceChildren()
      menu.close()
    })
    later.push(() => { menu.close(); window.removeEventListener('storage', onStorage) })
    length(form)
    missing(area)
  }
  // Chips whose long value this browser does not have: the brain knows the ones that were sent, and the others are gone.
  ichor.lost = new Set()
  async function missing(area) {
    const ids = [...new Set(everyChip(area.value).map(m => decodeURIComponent(m[3])).filter(id => /^ch_/.test(id) && !records.has(id) && !ichor.lost.has(id)))]
    if (!ids.length) return
    const gone = await post('/composer/lost', { ids: ids.join(' ') }).then(a => a.json()).catch(() => [])
    for (const id of gone) ichor.lost.add(id)
    if (gone.length) area.repaint?.()
  }
  ichor.composer = { apply, form: composer, field, records, recordsOf, takeRecords, say, kept, keep, post, ready, entersSend, put, plain, fine, queue: form => send(form, null, true) }
  start(byId('main'), [])
  ichor.features.main.push(start)
  const notes = (root, later) => {
    const box = root?.querySelector('#session-note')
    if (!box) return
    const watch = new MutationObserver(quiet)
    watch.observe(box, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] })
    later.push(() => watch.disconnect())
    quiet()
  }
  notes(byId('main'), [])
  ichor.features.main.push(notes)
}
