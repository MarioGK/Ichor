'use strict'
// Quoting an answer: marking text in it, a comment on the quote, the way back to the passage, and replying to a whole
// answer. A quote is a chip of the kind `cite`. Its value is JSON: the thread, the item, the text and the comment.
{
  const { form: composer, field, records, say, plain } = ichor.composer
  const byId = id => document.getElementById(id)
  const MOST_TEXT = 8000
  const changed = area => { if (area.localName === 'textarea') area.dispatchEvent(new Event('input', { bubbles: true })) }
  const make = (tag, set = {}, ...inside) => { const el = Object.assign(document.createElement(tag), set); el.append(...inside); return el }
  const control = (el, name) => { el.dataset.c = name; return el }
  const thread = () => location.pathname.match(/^\/t\/(th_[\w-]+)/)?.[1]

  // --- Marking text ---

  // What is marked in one answer or plan.
  function marked() {
    const s = getSelection()
    if (!s.rangeCount || s.isCollapsed || !composer()) return null
    const range = s.getRangeAt(0), of = n => (n.nodeType === 1 ? n : n.parentElement)?.closest('#scroll .it[id^="i-"]')
    const item = of(range.startContainer), text = s.toString().trim()
    if (!item || item !== of(range.endContainer) || !text || !item.querySelector('.md')) return null
    return { item: item.id.slice(2), text: text.slice(0, MOST_TEXT), range, long: text.length > MOST_TEXT }
  }
  // Tab goes from the marked text to the buttons of the toolbar, see views.js. A button that gets the focus can take the
  // mark away, so it is kept.
  let held = null
  addEventListener('keydown', e => {
    const bar = byId('sel-toolbar')
    if (!bar || bar.hidden) return
    if (e.key === 'Tab' && !bar.contains(document.activeElement)) { e.preventDefault(); e.stopImmediatePropagation(); held = marked(); bar.querySelector('[data-c="selection.cite"]').focus() }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); bar.hidden = true }
  }, true)

  // The palette takes the selection away, and its command still needs it.
  let last = null
  // The key can arrive before the browser dispatches selectionchange.
  byId('palette')?.addEventListener('beforetoggle', e => {
    if (e.newState === 'open') last = marked()
  })
  document.addEventListener('selectionchange', () => {
    const now = marked()
    if (now) last = now
    else if (!byId('palette')?.matches(':popover-open')) last = null
  })

  const labelOf = q => {
    const text = q.text.replace(/\s+/g, ' '), short = text.length > 48 ? text.slice(0, 47) + '…' : text
    return `“${short}”${q.comment ? ' · ' + (q.comment.length > 48 ? q.comment.slice(0, 47) + '…' : q.comment).replace(/\s+/g, ' ') : ''}`
  }
  const chipOf = q => ({ kind: 'cite', label: labelOf(q), value: JSON.stringify(q, null, 1) })
  function take() {
    const m = marked() ?? held ?? last
    held = last = null
    if (byId('sel-toolbar')) byId('sel-toolbar').hidden = true
    if (!m) return null
    getSelection().removeAllRanges()
    if (m.long) say('Only the first 8,000 characters are quoted.')
    return { thread: thread(), item: m.item, text: m.text, comment: '' }
  }
  ichor.cite = () => {
    const q = take()
    if (!q || !ichor.chip(chipOf(q))) return
    const all = composer().querySelectorAll('.chp[data-kind=cite]')
    write([...all].find(c => records.get(c.dataset.value)?.value === chipOf(q).value) ?? all[all.length - 1])
  }
  ichor.commands.cite = Object.assign(() => ichor.cite(), { can: () => !!(marked() ?? last) })

  // --- The comment ---

  const quoteOf = value => { try { return JSON.parse(records.get(value)?.value ?? value) } catch { return null } }
  // A small field above the chip. Leaving it with words in it asks first.
  function write(chip) {
    const q = quoteOf(chip?.dataset.value)
    if (!q) return
    byId('cite-note')?.remove()
    let id = chip.dataset.value, done = false
    const text = control(make('textarea', { rows: 2, value: q.comment, maxLength: MOST_TEXT, placeholder: 'Comment on this quote', ariaLabel: 'Comment on this quote' }), 'quote.comment')
    const save = control(make('button', { type: 'button', className: 'btn main', textContent: 'Save' }), 'quote.save')
    const no = control(make('button', { type: 'button', className: 'btn ghost', textContent: 'Cancel' }), 'quote.cancel')
    const box = make('div', { id: 'cite-note', className: 'dialog cite-note', popover: 'manual', role: 'dialog', ariaLabel: 'Comment on this quote' }, make('div', { className: 'muted small cite-text', textContent: q.text }), text, make('div', { className: 'line' }, make('span', { className: 'grow muted small', textContent: 'Enter saves, Ctrl+Enter sends' }), no, save))
    const close = () => { done = true; box.remove(); field(composer())?.focus() }
    const keep = send => {
      const area = field(composer()), old = [...area.value.matchAll(new RegExp(ichor.CHIP, 'g'))].find(m => m[2] === 'cite' && decodeURIComponent(m[3]) === id)
      const next = ichor.chipText(chipOf({ ...q, comment: text.value.trim() }))
      done = true
      if (old) { area.setRangeText(next, old.index, old.index + old[0].length, 'end'); area.setSelectionRange(area.value.length); changed(area) }
      close()
      if (send) composer().requestSubmit()
    }
    const leave = () => { if (done) return; if (text.value.trim() === q.comment || confirm('Discard your comment?')) close(); else text.focus() }
    save.onclick = () => keep(false)
    no.onclick = leave
    text.onkeydown = e => {
      if (e.isComposing) return
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); e.stopPropagation(); keep(e.ctrlKey || e.metaKey) }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); leave() }
    }
    box.addEventListener('focusout', e => { if (!box.contains(e.relatedTarget) && document.hasFocus()) setTimeout(() => { if (box.isConnected && !box.contains(document.activeElement)) leave() }) })
    byId('main').append(box)
    box.showPopover()
    text.focus()
    text.setSelectionRange(text.value.length, text.value.length)
  }

  // --- The way back ---

  addEventListener('click', e => {
    const chip = e.target.closest?.('.chp[data-kind=cite]')
    if (!chip) return
    e.preventDefault()
    e.stopImmediatePropagation()
    if (e.target.closest('.chp-edit')) return write(chip)
    find(chip)
  }, true)
  async function find(chip) {
    let q = quoteOf(chip.dataset.value)
    if (!q?.item) q = await ichor.composer.post('/composer/value', { kind: 'cite', value: chip.dataset.value }).then(a => a.json()).then(v => JSON.parse(v)).catch(() => null)
    if (!q?.item) return say('This quote is no longer available.')
    if (show(q)) return
    // An older turn, or another thread. The address loads it.
    waits = q
    ichor.visit(`/t/${q.thread}?at=${encodeURIComponent(q.item)}#i-${encodeURIComponent(q.item)}`)
  }
  let waits = null
  addEventListener('ichor-page', () => {
    const q = waits
    waits = null
    if (q && !show(q)) say('This passage is gone. The conversation went another way.')
  })
  // Finds the words whatever spaces are between them, because the page has other ones than the marked text.
  function show(q) {
    const item = byId('i-' + q.item)
    if (!item) return false
    for (const d of item.querySelectorAll('details')) d.open = true
    const walk = document.createTreeWalker(item, NodeFilter.SHOW_TEXT), at = []
    let all = ''
    while (walk.nextNode()) for (let i = 0; i < walk.currentNode.data.length; i++) { const c = walk.currentNode.data[i]; if (/\S/.test(c)) { all += c; at.push([walk.currentNode, i]) } }
    const want = q.text.replace(/\s+/g, ''), from = all.indexOf(want)
    if (from < 0) {
      item.scrollIntoView({ block: 'center' })
      say('The text changed since it was quoted.')
      return true
    }
    const range = document.createRange()
    range.setStart(...at[from])
    range.setEnd(at[from + want.length - 1][0], at[from + want.length - 1][1] + 1)
    range.startContainer.parentElement.scrollIntoView({ block: 'center' })
    item.dataset.cited = ''
    if (window.Highlight) CSS.highlights.set('cited', new Highlight(range))
    setTimeout(() => { delete item.dataset.cited; CSS.highlights?.delete('cited') }, 6000)
    return true
  }

  // --- Replying to an answer ---

  // Only the beginning and the id go along. The model reads the rest when it needs it.
  addEventListener('click', e => {
    const button = e.target.closest?.('[data-c="message.reply"]'), form = composer()
    if (!button || !form) return
    const item = button.closest('.it'), words = item.querySelector('.md').innerText.replace(/\s+/g, ' ').trim(), start = words.length > 60 ? words.slice(0, 59) + '…' : words
    form.reply = { kind: 'reply', label: start, value: item.id.slice(2) }
    ichor.note({ id: 'reply', text: `Replying to “${start}”`, dismiss: false, actions: [{ control: 'composer.no-reply', text: 'Cancel reply', run: () => { form.reply = null; ichor.unnote('reply'); field(form).focus() } }] })
    field(form).focus()
  })
  addEventListener('ichor-sent', ({ detail: { form } }) => { form.reply = null; ichor.unnote('reply') })
}
