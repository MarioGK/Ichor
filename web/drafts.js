'use strict'
// Drafts: their files, the copy for other devices, the list in the menu, what was put aside, and links that open a draft.
{
  const { form: composer, field, records, recordsOf, takeRecords, say, kept, keep, post, plain } = noe.composer
  const byId = id => document.getElementById(id)
  const DAY = 86400000
  const changed = area => { if (area.localName === 'textarea') area.dispatchEvent(new Event('input', { bubbles: true })) }
  const nameOf = form => form.dataset.draft + (form.dataset.thread ? '' : (id => id ? ':' + id : '')(new URLSearchParams(location.search).get('draft')))
  const short = (text, n) => { const line = plain(text).replace(/[#>*`_-]+ ?/g, '').replace(/\s+/g, ' ').trim(); return line.length > n ? line.slice(0, n - 1) + '…' : line }
  const make = (tag, set = {}, ...inside) => { const el = Object.assign(document.createElement(tag), set); el.append(...inside); return el }
  const control = (el, name) => { el.dataset.c = name; return el }

  // --- Files in the browser ---

  let opened
  const store = () => opened ??= new Promise((ok, no) => {
    const ask = indexedDB.open('noe', 1)
    ask.onupgradeneeded = () => ask.result.createObjectStore('files')
    ask.onsuccess = () => ok(ask.result)
    ask.onerror = () => no(ask.error)
  })
  async function files(how, ...what) {
    try {
      const db = await store(), work = db.transaction('files', how === 'get' || how === 'getAllKeys' ? 'readonly' : 'readwrite')
      const ask = work.objectStore('files')[how](...what)
      return await new Promise((ok, no) => { ask.onsuccess = () => ok(ask.result); ask.onerror = work.onabort = () => no(ask.error) })
    } catch { return undefined }
  }
  const listOf = form => [...form.querySelectorAll('#images .chip')].map(c => ({ file: c.file, text: c.text, at: c.at ??= Date.now() }))
  // Attaches files again. The ones that are too old were taken out of the browser, and the draft names them.
  function bring(form, list) {
    const old = []
    for (const f of list ?? []) {
      if (Date.now() - f.at > DAY || !f.file) { old.push(f.file?.name ?? f.name); continue }
      form.attachAgain(f.file, f.text)
    }
    if (!old.length) return
    noe.note({ id: 'expired', tone: 'ask', text: `${old.join(', ')} ${old.length === 1 ? 'was' : 'were'} kept for 24 hours and ${old.length === 1 ? 'is' : 'are'} gone.`, actions: [{ control: 'note.attach', text: 'Attach again', run: () => { byId('attach').click(); noe.unnote('expired') } }] })
  }
  // Old files leave, and only their names stay.
  async function tidy() {
    const known = new Set(kept('noe.stash', []).map(s => s.id))
    for (const key of await files('getAllKeys') ?? []) {
      if (key.startsWith('stash:') && !known.has(key)) { await files('delete', key); continue }
      const list = await files('get', key)
      if (list?.some(f => f.file && Date.now() - f.at > DAY)) await files('put', list.map(f => Date.now() - f.at > DAY ? { name: f.file?.name ?? f.name, at: f.at } : f), key)
    }
  }
  tidy()

  function follow(root, later) {
    const form = root?.querySelector('#composer')
    if (!form) return
    const name = nameOf(form), box = form.querySelector('#images')
    let ready = false
    files('get', name).then(list => {
      if (!form.isConnected) return
      if (list?.length && !box.childElementCount) bring(form, list)
      ready = true
    })
    const watch = new MutationObserver(() => {
      if (!ready) return
      const list = listOf(form)
      if (list.length) files('put', list, name)
      else files('delete', name)
      side()
    })
    watch.observe(box, { childList: true })
    later.push(() => watch.disconnect())
    count()
    side()
  }

  // --- The copy for other devices ---

  let wait = 0
  addEventListener('noe-draft', ({ detail: { name, text, chips } }) => {
    clearTimeout(wait)
    // An empty field is told at once, because the message was usually sent.
    wait = setTimeout(async () => {
      const answer = await post('/composer/draft', { name, text, chips: JSON.stringify(chips) }).catch(() => null)
      const kept_ = answer?.ok && (await answer.json()).kept, more = kept(name + ':more', null)
      if (kept_ && more && (localStorage.getItem(name) ?? '') === text) keep(name + ':more', { ...more, at: Date.now(), copied: true })
    }, text ? 1500 : 0)
    side()
  })

  // --- Drafts of new threads in the menu ---

  // The menu shows them, see side.js.
  const side = () => noe.side?.drafts()
  // Forgets a draft, and answers with a function that brings all of it back.
  async function discard({ key }) {
    const text = localStorage.getItem(key), more = localStorage.getItem(key + ':more'), list = await files('get', key)
    const form = composer(), open = form && nameOf(form) === key
    if (open) {
      const area = field(form)
      if (area.replace) area.replace(0, area.value.length, '', 'set')
      else { area.value = ''; changed(area) }
      form.querySelector('#images').replaceChildren()
    }
    localStorage.removeItem(key)
    localStorage.removeItem(key + ':more')
    await files('delete', key)
    post('/composer/draft', { name: key, text: '', chips: '' }).then(a => a.text()).catch(() => {})
    return async () => {
      localStorage.setItem(key, text)
      if (more) localStorage.setItem(key + ':more', more)
      if (list) await files('put', list, key)
      if (open && form.isConnected) {
        field(form).setRangeText(text, 0, field(form).value.length)
        changed(field(form))
        bring(form, list)
      }
    }
  }
  noe.drafts = { discard }
  // "New thread" on a page that has one already puts that one aside in the menu.
  addEventListener('click', e => {
    const form = composer()
    if (!e.target.closest?.('[data-c="side.new"]') || location.pathname !== '/' || !form || !field(form).value.trim() || e.ctrlKey || e.metaKey) return
    const from = nameOf(form)
    if (from === 'draft::') {
      const to = 'draft::' + ':' + Date.now().toString(36)
      const text = field(form).value, more = localStorage.getItem(from + ':more')
      localStorage.setItem(to, text)
      if (more) localStorage.setItem(to + ':more', more)
      const list = listOf(form)
      if (list.length) files('put', list, to)
      post('/composer/draft', { name: to, text, chips: JSON.stringify(recordsOf(text)) }).then(a => a.text()).catch(() => {})
      if (field(form).replace) field(form).replace(0, text.length, '', 'set')
      else { field(form).value = ''; changed(field(form)) }
      form.querySelector('#images').replaceChildren()
      e.preventDefault()
      e.stopImmediatePropagation()
      side()
    }
  }, true)

  // --- Put aside ---

  const STASH = 'noe.stash', MOST = 100
  const stashed = () => kept(STASH, [])
  function count() {
    const button = document.querySelector('[data-c="composer.stashed"]'), n = stashed().length
    if (!button) return
    button.hidden = !n
    button.querySelector('span').textContent = n
    button.title = button.ariaLabel = n === 1 ? '1 draft that you put aside' : `${n} drafts that you put aside`
  }
  noe.stash = async () => {
    const form = composer(), area = field(form), text = area.value, list = listOf(form)
    byId('composer-menu')?.hidePopover()
    const all = stashed()
    if (!text.trim() && !list.length) {
      if (all.length === 1) return restore(all[0])
      if (!all.length) return say('Nothing is put aside.')
      return byId('stash').showPopover()
    }
    if (all.length >= MOST) return say(`You put ${MOST} drafts aside. Take one back or delete one first.`)
    const safe = await post('/composer/check', { text: text + '\n' + JSON.stringify(recordsOf(text)) }).then(a => a.json()).catch(() => null)
    if (safe === null) return say('Noe does not answer. The draft stays here.')
    if (!safe) return say('There is a key in this draft, so it is not put aside. Send it or take the key out.')
    const id = 'stash:' + Date.now().toString(36)
    if (list.length && await files('put', list, id) === undefined) return say('This browser has no room for the files. The draft stays here.')
    keep(STASH, [{ id, text, chips: recordsOf(text), files: list.length, at: Date.now() }, ...all])
    if (area.replace) area.replace(0, text.length, '', 'set')
    else { area.value = ''; changed(area) }
    form.querySelector('#images').replaceChildren()
    count()
    say('The draft is put aside.')
    area.focus()
  }
  async function restore(s) {
    const form = composer(), area = field(form)
    byId('stash').hidePopover()
    takeRecords(s.chips)
    area.setRangeText(s.text, area.selectionStart, area.selectionEnd, 'end')
    changed(area)
    if (s.files) bring(form, await files('get', s.id))
    drop(s)
    area.focus()
  }
  function drop(s) {
    keep(STASH, stashed().filter(x => x.id !== s.id))
    files('delete', s.id)
    count()
    list()
  }
  const ago = at => { const m = Math.round((Date.now() - at) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago` }
  function list() {
    const box = byId('stash-list')
    if (!box) return
    const all = stashed()
    if (!all.length) return byId('stash').matches(':popover-open') && byId('stash').hidePopover()
    box.replaceChildren(...all.map(s => {
      const more = [ago(s.at)]
      if (s.files) more.push(s.files === 1 ? '1 file' : `${s.files} files`)
      const take = control(make('button', { type: 'button', className: 'item grow' }, make('span', { className: 'name', textContent: short(s.text, 90) || 'Only files' }), make('span', { className: 'muted small', textContent: more.join(' · ') })), 'stash.restore')
      take.onclick = () => restore(s)
      const gone = control(make('button', { type: 'button', className: 'btn ghost icon', title: 'Delete', ariaLabel: 'Delete', textContent: '×' }), 'stash.delete')
      gone.onclick = () => drop(s)
      return make('div', { className: 'stash-row' }, take, gone)
    }))
  }
  document.addEventListener('beforetoggle', e => { if (e.target.id === 'stash' && e.newState === 'open') list() }, true)

  // The palette copies links with the prompt, see copy_links.js.
  noe.commands.promptLink = Object.assign(how => noe.copyPromptLink(how || 'basic'), { can: () => !!composer() && !!noe.copyPromptLink })

  // The page before may have closed while its draft was not copied yet.
  noe.features.main.push(root => {
    const form = root?.querySelector('#composer'), name = form && nameOf(form), text = form && field(form).value, more = form && kept(name + ':more', null)
    if (text && more && !more.copied) dispatchEvent(new CustomEvent('noe-draft', { detail: { form, name, text, chips: recordsOf(text) } }))
  })
  for (const f of noe.features.main.slice(-1)) f(byId('main'))
  follow(byId('main'), [])
  side()
  noe.features.main.push(follow)
}
