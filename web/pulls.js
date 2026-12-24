// Pull requests: what a page of them needs beyond Datastar.

// --- What came of something ---

// The brain answers a click at once and hears from the forge later. Then it changes `#forge-said`, which names the form.
// All went well: the form is emptied and its dialog closes. Otherwise the reason stands in the form.
let pullSaid = Number(sessionStorage.getItem('noe-forge-said') || 0)
function pullsHear() {
  const box = document.getElementById('forge-said'), n = Number(box?.dataset.n || 0)
  if (!n || n === pullSaid) return
  pullSaid = n
  sessionStorage.setItem('noe-forge-said', n)
  const { form: name, good } = box.dataset, text = box.textContent
  const form = name && document.getElementById('form-' + name), note = form?.querySelector('.wrong')
  dispatchEvent(new CustomEvent('noe-forge-said', { detail: { name, good: !!good, text } }))
  if (form && !good) { if (note) note.textContent = text; form.closest('details')?.setAttribute('open', ''); return }
  if (form) {
    if (note) note.textContent = ''
    form.reset()
    form.closest('[popover]')?.hidePopover()
  }
  if (!text) return
  const toast = document.createElement('div')
  toast.className = good ? 'toast' : 'toast bad'
  toast.textContent = text
  document.getElementById('toasts').append(toast)
}

noe.onMain((root, later) => {
  const box = root.querySelector('#forge-said')
  if (!box) return
  const seen = new MutationObserver(pullsHear)
  seen.observe(box.parentElement, { childList: true, subtree: false, attributes: true, attributeFilter: ['data-n'] })
  seen.observe(box, { attributes: true, attributeFilter: ['data-n'] })
  later.push(() => seen.disconnect())
})

// --- The list ---

// While Shift is held, each row shows what can be done with it at once. Pulling over rows marks them, and letting go closes
// them all. Escape lets them be.
noe.onMain((root, later) => {
  const list = root.querySelector('.pl-page')
  if (!list) return
  let from = null, marked = new Set()
  const clear = () => { for (const r of marked) r.classList.remove('pl-marked'); marked.clear(); from = null }
  const hold = on => { list.classList.toggle('pl-hold', on); if (!on) clear() }
  const down = e => {
    if (e.key === 'Shift' && !e.target.closest?.('input, textarea, select, [contenteditable]')) hold(true)
    if (e.key === 'Escape' && from) { e.preventDefault(); e.stopPropagation(); clear() }
  }
  const up = e => { if (e.key === 'Shift') hold(false) }
  const row = e => document.elementFromPoint(e.clientX, e.clientY)?.closest('.pl-row')
  const press = e => {
    if (!list.classList.contains('pl-hold') || e.button || e.target.closest('button')) return
    from = row(e)
    if (from) e.preventDefault()
  }
  const move = e => {
    const at = from && row(e)
    if (!at || (at === from && !marked.size)) return
    for (const r of [from, at]) if (r.querySelector('[data-c="pulls.close"]')) { marked.add(r); r.classList.add('pl-marked') }
  }
  const let_go = () => {
    const all = [...marked]
    clear()
    for (const r of all) r.querySelector('[data-c="pulls.close"]')?.click()
    if (all.length) addEventListener('click', stop, { capture: true, once: true })
    setTimeout(() => removeEventListener('click', stop, { capture: true }))
  }
  const stop = e => { if (e.isTrusted) { e.preventDefault(); e.stopPropagation() } }
  const away = () => hold(false)
  addEventListener('keydown', down, true)
  addEventListener('keyup', up)
  addEventListener('blur', away)
  list.addEventListener('pointerdown', press)
  addEventListener('pointermove', move)
  addEventListener('pointerup', let_go)
  later.push(() => {
    removeEventListener('keydown', down, true); removeEventListener('keyup', up); removeEventListener('blur', away)
    removeEventListener('pointermove', move); removeEventListener('pointerup', let_go)
  })
})

// Empty fields say nothing, so they do not get into the address.
document.addEventListener('formdata', e => {
  if (e.target.getAttribute('action') !== '/pulls') return
  for (const [name, value] of [...e.formData]) if (!value) e.formData.delete(name)
})

// --- One pull request ---

const pullToast = (text, good = true) => {
  const box = document.createElement('div')
  box.className = good ? 'toast' : 'toast bad'
  box.textContent = text
  document.getElementById('toasts').append(box)
}
const pullPost = (url, fields) => fetch(url, { method: 'POST', body: new URLSearchParams(fields) })

// A click copies what the control names.
document.addEventListener('click', async e => {
  const el = e.target.closest?.('[data-copy]')
  if (!el) return
  el.closest('[popover]')?.hidePopover()
  try { await navigator.clipboard.writeText(el.dataset.copy); pullToast('Copied: ' + el.dataset.copy) }
  catch { pullToast('The browser does not let Noe copy this.', false) }
})

// Write and Preview.
noe.pullPreview = async (button, word) => {
  const box = button.closest('.pr-words'), area = box.querySelector('textarea'), view = box.querySelector('.pr-preview')
  const show = view.hidden
  button.querySelector('span').textContent = show ? 'Write' : 'Preview'
  view.hidden = !show
  area.hidden = show
  if (!show) return area.focus()
  view.textContent = 'Drawing…'
  const answer = await pullPost(`/pulls/see/${word}/preview`, { text: area.value })
  view.innerHTML = answer.ok ? await answer.text() : 'The preview could not be drawn.'
}

// The pickers for labels and people ask when they open. One finds among what is there, the other asks the forge too.
document.addEventListener('toggle', e => {
  const what = { 'pull-labels-pick': 'labels', 'pull-people-pick': 'people' }[e.target.id]
  if (!what || e.newState !== 'open') return
  pullPost(`/pulls/see/${document.querySelector('[data-pull]').dataset.pull}/${what}`, { term: '' })
  e.target.querySelector('[data-pick]')?.focus()
}, true)
let pullAsking
document.addEventListener('input', e => {
  const field = e.target.closest?.('[data-pick]')
  if (!field) return
  const word = field.value.trim().toLowerCase()
  for (const row of field.closest('form').querySelectorAll('[data-word]')) row.hidden = !row.dataset.word.includes(word) && !row.querySelector('input').checked
  if (field.dataset.pick !== 'ask') return
  clearTimeout(pullAsking)
  pullAsking = setTimeout(() => pullPost(`/pulls/see/${document.querySelector('[data-pull]').dataset.pull}/people`, { term: word }), 300)
})

// People behind an @ and numbers behind a # or a !, while somebody writes. The answers come into #pull-matches.
let pullWriting = null
const pullWordAt = area => area.value.slice(0, area.selectionStart).match(/(?:^|[\s(])([@#!][\w.\-\/]{0,60})$/)?.[1]
function pullOffer() {
  const box = document.getElementById('pull-matches'), area = pullWriting
  if (!box) return
  const word = area?.isConnected && document.activeElement === area ? pullWordAt(area) : null
  const list = box.querySelectorAll('button')
  if (!word || !list.length || box.dataset.for !== word) { box.hidden = true; return }
  // It belongs to the field, also when that is in a dialog, which lies above everything else.
  const home = area.closest('[popover]') ?? document.getElementById('pull-extra')
  if (box.parentElement !== home) home.append(box)
  const at = area.getBoundingClientRect(), base = area.closest('[popover]')?.getBoundingClientRect()
  box.style.left = at.left - (base?.left ?? 0) + 'px'
  box.style.top = at.bottom - (base?.top ?? 0) + (area.closest('[popover]')?.scrollTop ?? 0) + 4 + 'px'
  box.hidden = false
}
document.addEventListener('input', e => {
  const area = e.target.closest?.('textarea[data-complete]')
  if (!area) return
  pullWriting = area
  const word = pullWordAt(area)
  pullOffer()
  clearTimeout(pullAsking)
  if (word && word.length > 1) pullAsking = setTimeout(() => pullPost(`/pulls/see/${area.dataset.complete}/match`, { word }), 180)
})
function pullTake(button) {
  const area = pullWriting, word = pullWordAt(area)
  area.setRangeText(button.dataset.word + ' ', area.selectionStart - word.length, area.selectionStart, 'end')
  area.focus()
  document.getElementById('pull-matches').hidden = true
}
document.addEventListener('mousedown', e => { if (e.target.closest?.('#pull-matches')) e.preventDefault() })
document.addEventListener('click', e => { const b = e.target.closest?.('#pull-matches button'); if (b) pullTake(b) })
document.addEventListener('keydown', e => {
  const box = document.getElementById('pull-matches')
  if (!box || box.hidden || e.target !== pullWriting) return
  const list = [...box.querySelectorAll('button')], on = list.findIndex(b => b.classList.contains('on'))
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    list[on]?.classList.remove('on')
    list[(on + (e.key === 'ArrowDown' ? 1 : list.length - 1) + (on < 0 && e.key === 'ArrowUp' ? 1 : 0)) % list.length].classList.add('on')
  } else if (e.key === 'Enter' || e.key === 'Tab') pullTake(list[on] ?? list[0])
  else if (e.key === 'Escape') { box.hidden = true; e.stopPropagation() }
  else return
  e.preventDefault()
}, true)
document.addEventListener('focusout', e => { if (e.target === pullWriting) setTimeout(pullOffer, 100) })
noe.onMain((root, later) => {
  const extra = root.querySelector('#pull-extra')
  if (!extra) return
  const seen = new MutationObserver(pullOffer)
  seen.observe(extra, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-for'] })
  later.push(() => seen.disconnect())
})

// --- The changes ---

// A click on a line opens a field below it. Pulling over lines, or a click with Shift, takes several. With the keyboard:
// the arrows move a mark, with Shift they take more lines, and Enter opens the field.
noe.onMain((root, later) => {
  let from = null, to = null, pulling = false
  const place = () => root.querySelector('#pull-files')
  const facts = line => { const [file, side, number] = line.id.split(':'); return { file, side, number: Number(number) } }
  const clear = () => { for (const l of root.querySelectorAll('.dl.pr-on')) l.classList.remove('pr-on') }
  const lines = file => [...file.querySelectorAll('.pr-lines .dl[id]')].filter(l => l.checkVisibility())
  function mark() {
    clear()
    if (!from) return
    const a = facts(from), b = facts(to ?? from)
    const [low, high] = [Math.min(a.number, b.number), Math.max(a.number, b.number)]
    for (const l of lines(from.closest('.pr-file'))) { const f = facts(l); if (f.side === a.side && f.number >= low && f.number <= high) l.classList.add('pr-on') }
  }
  function close() { root.querySelector('#pull-write')?.remove(); from = to = null; clear() }
  function write() {
    root.querySelector('#pull-write')?.remove()
    const a = facts(from), b = facts(to ?? from), file = from.closest('.pr-file')
    const start = Math.min(a.number, b.number), line = Math.max(a.number, b.number)
    const last = a.number > b.number ? from : to ?? from
    const form = document.createElement('form')
    form.id = 'pull-write'
    form.className = 'form pr-slot'
    form.innerHTML = `<div class="small muted"></div><div class="pr-words"><textarea name="text" rows="3" required maxlength="65536" data-c="pull.line-text" aria-label="Comment on the line"></textarea></div>
      <div class="form-foot"><button type="button" class="btn ghost" data-c="pull.line-cancel">Cancel</button><button class="btn main" data-c="pull.line-save">Add to the review</button></div>`
    form.firstChild.textContent = start === line ? `Line ${line}` : `Lines ${start} to ${line}`
    const area = form.querySelector('textarea')
    area.dataset.complete = place().dataset.word
    form.querySelector('[type=button]').onclick = () => { close(); file.querySelector('summary, .pr-lines')?.focus() }
    form.onkeydown = e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) form.requestSubmit(); if (e.key === 'Escape' && !area.value) close() }
    form.onsubmit = async e => {
      e.preventDefault()
      const answer = await pullPost(`/pulls/desk/${place().dataset.word}/note`, { path: file.dataset.path, old_path: file.dataset.old, side: a.side, line, start, text: area.value })
      if (answer.ok) close(); else pullToast('The draft could not be kept. Try again.', false)
    }
    last.after(form)
    area.focus()
  }
  const line = e => { const l = e.target.closest?.('.pr-lines .dl[id]'); return l && place()?.dataset.may ? l : null }
  const down = e => {
    const l = line(e)
    if (!l || e.button || !e.target.closest('i')) return
    e.preventDefault()
    if (e.shiftKey && from && place().dataset.range && l.closest('.pr-file') === from.closest('.pr-file') && facts(l).side === facts(from).side) { to = l; mark(); write(); return }
    from = l; to = null; pulling = true; mark()
  }
  const move = e => {
    const l = pulling && line(e)
    if (!l || !place().dataset.range || l.closest('.pr-file') !== from.closest('.pr-file') || facts(l).side !== facts(from).side) return
    to = l; mark()
  }
  const up = () => { if (!pulling) return; pulling = false; write() }
  // Marking text to copy it is no click.
  const click = e => {
    const l = line(e)
    if (!l || e.target.closest('i') || !getSelection().isCollapsed) return
    from = l; to = null; mark(); write()
  }
  const key = e => {
    const file = e.target.closest?.('.pr-lines')
    if (!file || e.target !== file || !place()?.dataset.may) return
    const all = lines(file), at = all.indexOf(to ?? from)
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const next = all[Math.max(0, Math.min(all.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))]
      if (e.shiftKey && from && place().dataset.range && facts(next).side === facts(from).side) to = next
      else { from = next; to = null }
      mark()
      next.scrollIntoView({ block: 'nearest' })
    } else if (e.key === 'Enter' && from) write()
    else return
    e.preventDefault()
  }
  root.addEventListener('mousedown', down)
  root.addEventListener('mouseover', move)
  root.addEventListener('click', click)
  addEventListener('mouseup', up)
  root.addEventListener('keydown', key)
  later.push(() => removeEventListener('mouseup', up))
})

// Finds a text in the changes that are loaded, and loads the others for that. Enter goes to the next place.
noe.onMain((root, later) => {
  let hits = [], at = -1, asked = false, wait
  function find(field) {
    const word = field.value.trim().toLowerCase(), count = root.querySelector('#pull-hits')
    for (const l of root.querySelectorAll('.dl.pr-hit, .dl.pr-here')) l.classList.remove('pr-hit', 'pr-here')
    hits = word ? [...root.querySelectorAll('.pr-lines .news .dl, .pr-lines .chg:not(.same) .olds .dl')].filter(l => l.lastChild.textContent.toLowerCase().includes(word)) : []
    for (const l of hits) l.classList.add('pr-hit')
    const label = word ? (hits.length === 1 ? '1 place' : `${hits.length} places`) : ''
    if (count.textContent !== label) count.textContent = label
    if (at >= hits.length) at = -1
  }
  const input = e => {
    const field = e.target.closest?.('[data-c="pull.find"]')
    if (!field) return
    if (!asked) { asked = true; fetch(field.dataset.more, { method: 'POST' }) }
    at = -1
    find(field)
  }
  const key = e => {
    if (e.key !== 'Enter' || !e.target.matches?.('[data-c="pull.find"]') || !hits.length) return
    e.preventDefault()
    hits[at]?.classList.remove('pr-here')
    at = (at + (e.shiftKey ? hits.length - 1 : 1) + (at < 0 && e.shiftKey ? 1 : 0)) % hits.length
    hits[at].closest('details').open = true
    hits[at].classList.add('pr-here')
    hits[at].scrollIntoView({ block: 'center' })
  }
  root.addEventListener('input', input)
  root.addEventListener('keydown', key)
  const tab = root.querySelector('.pr-page')
  if (!tab) return
  const more = new MutationObserver(() => { clearTimeout(wait); wait = setTimeout(() => { const f = root.querySelector('[data-c="pull.find"]'); if (f?.value) find(f) }, 120) })
  more.observe(tab, { childList: true, subtree: true })
  later.push(() => more.disconnect())
})

// --- Links to pull requests ---

// They open in Noe, unless somebody switched that off or holds the key for a new tab. Resting on one shows what it is.
let pullPlaces
const pullKnown = async () => pullPlaces ??= await fetch('/pulls/see/hosts', { method: 'POST' }).then(r => r.ok ? r.json() : { hosts: [], inside: false }).catch(() => ({ hosts: [], inside: false }))
const pullLink = href => { try { const u = new URL(href); const m = u.pathname.match(/^\/(.+?)\/(?:pull|pulls)\/(\d+)(?:\/|$)/); return m && { host: u.host + '', path: `${u.host}/${m[1]}/${m[2]}` } } catch { return null } }
document.addEventListener('click', e => {
  const a = e.target.closest?.('a[href]')
  if (!a || a.dataset.outside !== undefined || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
  const to = pullLink(a.href)
  if (!to || !pullPlaces?.inside || !pullPlaces.hosts.includes(to.host)) return
  e.preventDefault()
  noe.visit('/pulls/' + to.path)
})
noe.pullLinks = inside => { if (pullPlaces) pullPlaces.inside = inside }
let pullCard, pullRest
const pullCardAway = () => { clearTimeout(pullRest); pullCard?.remove(); pullCard = null }
document.addEventListener('pointerover', e => {
  const a = e.target.closest?.('a[href]')
  if (pullCard && !e.target.closest?.('.pr-card')) pullCardAway()
  const to = a && a.dataset.outside === undefined && pullLink(a.href)
  if (!to) return
  pullKnown().then(known => {
    if (!known.hosts.includes(to.host)) return
    clearTimeout(pullRest)
    pullRest = setTimeout(async () => {
      const show = async () => {
        const answer = await pullPost('/pulls/see/card', { at: to.path })
        const html = answer.ok ? await answer.text() : ''
        if (!html || !a.matches(':hover')) return true
        pullCard?.remove()
        pullCard = Object.assign(document.createElement('div'), { className: 'pr-card', innerHTML: html })
        const r = a.getBoundingClientRect()
        document.body.append(pullCard)
        pullCard.style.left = Math.min(r.left, innerWidth - pullCard.offsetWidth - 8) + 'px'
        pullCard.style.top = (r.bottom + pullCard.offsetHeight + 8 > innerHeight ? r.top - pullCard.offsetHeight - 6 : r.bottom + 6) + 'px'
        return !pullCard.querySelector('[data-wait]')
      }
      for (let i = 0; i < 20 && a.matches(':hover') && !await show(); i++) await new Promise(done => setTimeout(done, 300))
    }, 350)
  })
}, { passive: true })
addEventListener('noe-page', pullCardAway)
if (document.body.dataset.workspace !== undefined) pullKnown()

// --- Reading without a connection ---

// On devices where somebody wants that, every pull request that they open is kept with its tabs, and so is each list. The
// service worker shows the copies while Noe does not answer.
const pullKeeps = () => localStorage.getItem('noe-keep-pulls') === '1'
async function pullKeep(part) {
  if (!part.isConnected || !pullKeeps()) return
  const path = location.pathname, here = path + location.search
  const word = part.closest('.pr-scroll[data-pull]')?.dataset.pull
  if (word && !document.querySelector('#pull-head .pr-state')) return
  const box = await caches.open('noe-pulls')
  if (word) await pullPost(`/pulls/see/${word}/more?limit=300&commit=`, {})
  const all = word ? ['', '?tab=time', '?tab=code', '?tab=guide'].map(tab => path + tab) : [here]
  for (const url of all) {
    // Such a request marks nothing as seen.
    const answer = await fetch(url, { cache: 'no-store', headers: { 'Noe-Early': '1', 'Noe-Copy': '1' } })
    if (!answer.ok || answer.redirected || !pullKeeps()) return
    const html = await answer.clone().text()
    if (word && (!html.includes('class="pr-state ') || (url.endsWith('?tab=code') && !html.includes('id="pull-files"')))) return
    await box.put(url, answer)
  }
  for (const el of document.querySelectorAll('link[rel=stylesheet], link[rel=icon], script[src]')) {
    const url = new URL(el.href || el.src)
    if (url.origin !== location.origin || !url.pathname.startsWith('/web/')) continue
    if (!await box.match(url.pathname)) { const file = await fetch(url); if (file.ok) await box.put(url.pathname, file) }
  }
  // The oldest go first when there are many.
  const kept = (await box.keys()).filter(r => new URL(r.url).pathname.startsWith('/pulls'))
  for (const r of kept.slice(0, Math.max(0, kept.length - 200))) await box.delete(r)
  if (part.isConnected && pullKeeps()) document.documentElement.dataset.pullsKept = here
}
noe.onMain((root, later) => {
  const part = root.querySelector('#pull-list, #pull-tab')
  if (!part || !pullKeeps() || document.querySelector('.pr-offline')) return
  let wait
  const soon = () => { clearTimeout(wait); wait = setTimeout(() => pullKeep(root.querySelector('#pull-list, #pull-tab') ?? part).catch(() => {}), 1500) }
  const seen = new MutationObserver(soon)
  seen.observe(part.parentElement, { childList: true, subtree: true })
  soon()
  later.push(() => { clearTimeout(wait); seen.disconnect() })
})
noe.onMain(root => {
  const box = root.querySelector('#pulls-keep')
  if (!box) return
  box.checked = pullKeeps()
  box.addEventListener('change', async e => {
    e.stopPropagation()
    if (box.checked) {
      localStorage.setItem('noe-keep-pulls', '1')
      await navigator.serviceWorker?.register('/web/sw.js', { scope: '/', updateViaCache: 'none' })
      pullToast('Pull requests that you open are kept on this device.')
    } else {
      localStorage.removeItem('noe-keep-pulls')
      await caches.delete('noe-pulls')
      pullToast('The copies are gone.')
    }
  })
})
// Whoever signs out leaves nothing behind.
document.addEventListener('click', e => { if (e.target.closest?.('[data-c="settings.logout"]')) { caches.delete('noe-pulls'); localStorage.removeItem('noe-keep-pulls') } }, true)
