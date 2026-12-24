'use strict'
// What people do with changes: how they look, folding, finding, comments that wait in the message, and links to commits.
// `brain/diff_view.blood` draws them. The page has the choices of the person as words in `data-diff` of its body.
{
  const byId = id => document.getElementById(id)
  const words = () => new Set((document.body.dataset.diff ?? '').split(' ').filter(Boolean))
  const has = word => words().has(word)
  function set(word, on) {
    const all = words()
    on ? all.add(word) : all.delete(word)
    document.body.dataset.diff = [...all].join(' ')
  }
  const tell = (name, value) => fetch(`/diffs/${name}/${value}`, { method: 'POST' })
  const show = () => {
    for (const b of document.querySelectorAll('.patch-bar [data-c$=".split"]')) b.setAttribute('aria-pressed', has('split'))
    for (const s of document.querySelectorAll('[data-c="diffs.layout"]')) s.value = has('split') ? 'split' : has('auto') ? 'auto' : 'stacked'
  }
  let waits = false
  // A comment that somebody writes stands in the changes, so they are drawn again after it.
  function again() {
    waits = !!document.querySelector('#diff-place .note-box')
    if (!waits) byId('diff-place')?.dispatchEvent(new Event('refresh'))
  }

  // --- Choices ---

  function layout(value) {
    set('split', value === 'split')
    set('auto', value === 'auto')
    show()
    return tell('layout', value)
  }
  async function turn(name, on) {
    if (name === 'split') return layout(has('split') ? 'stacked' : 'split')
    set(name, on)
    for (const box of document.querySelectorAll(`[data-c="diffs.${name}"]`)) box.checked = on
    await tell(name, on ? 'on' : 'off')
    if (['calm', 'whole', 'fold'].includes(name)) again()
  }
  const files = () => [...document.querySelectorAll('#diff details.file')]
  const fold = shut => { for (const f of files()) f.open = !shut }

  async function copy(el, text) {
    await navigator.clipboard.writeText(text)
    const label = el.querySelector('span') ?? el, was = label.textContent
    label.textContent = 'Copied'
    setTimeout(() => { label.textContent = was }, 1500)
  }

  // --- Finding ---

  let found = [], at = -1, inside = false
  // The lines that can be seen when their file is open: context stands twice in the page.
  const lines = file => [...file.querySelectorAll('.dl > code')].filter(c => !c.closest('.same > .olds') || document.body.matches('[data-diff~=split]'))
  function clear() {
    found = []
    at = -1
    CSS.highlights?.delete('diff-find')
    CSS.highlights?.delete('diff-now')
  }
  function search() {
    const field = byId('diff-find')?.querySelector('input'), term = field?.value.toLowerCase() ?? ''
    clear()
    if (term) {
      for (const file of files()) {
        let hits = 0
        for (const code of lines(file)) {
          const text = code.textContent.toLowerCase()
          for (let i = text.indexOf(term); i >= 0; i = text.indexOf(term, i + term.length)) {
            const range = document.createRange(), walk = document.createTreeWalker(code, NodeFilter.SHOW_TEXT)
            let seen = 0, open = false
            while (walk.nextNode()) {
              const size = walk.currentNode.data.length
              if (!open && i < seen + size) { range.setStart(walk.currentNode, i - seen); open = true }
              if (open && i + term.length <= seen + size) { range.setEnd(walk.currentNode, i + term.length - seen); break }
              seen += size
            }
            found.push(range)
            hits++
          }
        }
        if (hits) file.open = true
      }
      if (CSS.highlights && found.length) CSS.highlights.set('diff-find', new Highlight(...found))
    }
    byId('diff-found').textContent = term ? (found.length ? `${found.length} found` : 'Nothing found') : ''
  }
  function next(by) {
    if (!found.length) return
    at = (at + by + found.length) % found.length
    if (at < 0) at = found.length - 1
    const range = found[at]
    CSS.highlights?.set('diff-now', new Highlight(range))
    const line = range.startContainer.parentElement.closest('.dl')
    line.closest('details.file').open = true
    line.scrollIntoView({ block: 'center' })
    byId('diff-found').textContent = `${at + 1} of ${found.length}`
  }
  function find(open = true) {
    const bar = byId('diff-find')
    if (!bar) return false
    bar.hidden = !open
    const field = bar.querySelector('input')
    if (!open) { field.value = ''; clear(); return true }
    field.focus()
    field.select()
    return true
  }
  document.addEventListener('input', e => { if (e.target.matches?.('#diff-find input')) search() })
  document.addEventListener('keydown', e => {
    if (!e.target.matches?.('#diff-find input')) return
    if (e.key === 'Enter') { e.preventDefault(); next(e.shiftKey ? -1 : 1) }
    if (e.key === 'Escape') { e.preventDefault(); find(false) }
  })
  for (const event of ['pointerdown', 'focusin']) document.addEventListener(event, e => { inside = !!e.target.closest?.('#changes') }, true)
  if (window.noe.commands) {
    noe.commands.findInDiff = () => find()
    noe.commands.findInDiff.can = () => inside && !!byId('diff')
  }

  // --- Files ---

  function jump(id) {
    const file = byId(id)
    if (!file) return
    file.open = true
    file.scrollIntoView({ block: 'start' })
  }
  document.addEventListener('click', e => {
    const to = e.target.closest?.('#changes a.tree-file')
    if (to) { e.preventDefault(); jump(to.hash.slice(1)); return }
    const more = e.target.closest?.('[popovertarget="diff-file"]')
    if (!more) return
    const menu = byId('diff-file'), path = more.dataset.path, folder = path.split('/').slice(0, -1).join('/')
    const repo = new URLSearchParams(location.search).get('repo'), start = repo ? repo + '/' : ''
    menu.dataset.path = start + path
    menu.querySelector('[data-c="changes.open"]').href = menu.dataset.page + encodeURIComponent(start + path)
    menu.querySelector('[data-c="changes.open"]').hidden = !!more.dataset.gone
    menu.querySelector('[data-c="changes.reveal"]').href = menu.dataset.list + encodeURIComponent(start + folder)
  }, true)

  // --- Comments on lines ---

  const NOTE_TEXT = 16000, NOTE_CODE = 32000
  const placeOf = n => n.from === n.to ? `line ${n.from}` : `lines ${n.from} to ${n.to}`
  const make = (name, attrs = {}, ...inner) => {
    const el = document.createElement(name)
    for (const [k, v] of Object.entries(attrs)) k === 'text' ? el.textContent = v : el.setAttribute(k, v)
    el.append(...inner)
    return el
  }

  // A comment is a chip in the message, so it stays with the draft. Its parts are kept beside it, to change it later.
  const kept = () => { try { return JSON.parse(localStorage.getItem('noe-notes') ?? '{}') } catch { return {} } }
  const keep = (id, n) => localStorage.setItem('noe-notes', JSON.stringify(Object.fromEntries([...Object.entries(kept()), [id, n]].slice(-200))))
  function chipOf(n) {
    let fence = '```'
    while (n.code.includes(fence)) fence += '`'
    const side = n.side === 'old' ? ', as it was before the change' : ''
    const value = `${n.path}, ${placeOf(n)}${side}\n${fence}${n.side ? 'diff' : ''}\n${n.code.slice(0, NOTE_CODE)}\n${fence}\n${n.text.slice(0, NOTE_TEXT)}`
    const words = n.text.replace(/\s+/g, ' ')
    return { kind: 'review', label: `${n.path.split('/').pop()}:${n.from}${n.to === n.from ? '' : '-' + n.to} ${words.length > 40 ? words.slice(0, 40) + '…' : words}`, value }
  }
  const idOf = text => text.match(/\(noe:review\/(ch_[a-z0-9]+)\)/)?.[1]
  function addNote(n) {
    // The value has a line break in it, so it is always a record with an id of its own.
    const text = noe.chipText(chipOf(n)), area = document.querySelector('#composer [name=text]')
    if (!area) return false
    keep(idOf(text), n)
    const at = area.value.length, space = at && !/\s$/.test(area.value) ? ' ' : ''
    area.setRangeText(space + text + ' ', at, at, 'end')
    if (area.localName === 'textarea') area.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  }
  // A click on such a chip in the draft changes it. In a sent message it shows what was written.
  document.addEventListener('click', e => {
    const chip = e.target.closest?.('#composer .chp[data-kind=review]'), n = chip && kept()[chip.dataset.value]
    if (!n) return
    e.preventDefault()
    e.stopImmediatePropagation()
    const dialog = byId('note-edit'), text = dialog.querySelector('textarea'), area = document.querySelector('#composer [name=text]')
    let id = chip.dataset.value
    dialog.querySelector('.note-place').textContent = `${n.path}, ${placeOf(n)}`
    text.value = n.text
    const change = () => {
      const old = area.value.match(new RegExp(`\\[[^\\]]*\\]\\(noe:review/${id}\\)`)), next = { ...n, text: text.value.trim() }
      if (!old) return
      const now = next.text ? noe.chipText(chipOf(next)) : ''
      if (now) { id = idOf(now); keep(id, next) }
      area.setRangeText(now, old.index, old.index + old[0].length, 'end')
      if (area.localName === 'textarea') area.dispatchEvent(new Event('input', { bubbles: true }))
    }
    // An empty box takes the comment away when it closes, and not while somebody writes it anew.
    text.oninput = () => { if (text.value.trim()) change() }
    dialog.ontoggle = t => { if (t.newState === 'closed' && !text.value.trim()) change() }
    dialog.showPopover()
    text.focus()
  }, true)

  // The box for one comment, below the lines that it is about.
  function write(n, after, focus = true) {
    document.querySelector('.note-box')?.remove()
    const area = make('textarea', { rows: 3, 'data-c': 'changes.comment', 'aria-label': `Comment on ${n.path}, ${placeOf(n)}`, placeholder: 'What should change here?' })
    const add = make('button', { type: 'submit', class: 'btn main', 'data-c': 'changes.add' }, make('span', { text: 'Add to message' }))
    // There is nothing to add before somebody has written something.
    add.disabled = true
    area.oninput = () => { add.disabled = !area.value.trim() }
    const no = make('button', { type: 'button', class: 'btn ghost', 'data-c': 'changes.comment-cancel' }, make('span', { text: 'Cancel' }))
    const box = make('form', { class: 'note-box' }, make('div', { class: 'muted small note-place', text: `${n.path}, ${placeOf(n)}` }), area, make('div', { class: 'line' }, make('span', { class: 'grow' }), no, add))
    const done = () => {
      box.remove()
      for (const l of document.querySelectorAll('.dl.picked')) l.classList.remove('picked')
      if (waits) again()
    }
    no.onclick = done
    box.onsubmit = e => {
      e.preventDefault()
      e.stopPropagation()
      if (!area.value.trim()) return area.focus()
      if (!addNote({ ...n, text: area.value.trim() })) return
      done()
    }
    box.onkeydown = e => {
      if (e.key === 'Escape') { e.preventDefault(); done() }
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); box.requestSubmit() }
    }
    after.after(box)
    if (focus) area.focus()
    box.scrollIntoView({ block: 'nearest' })
  }

  // `path:side:number`
  const spot = line => {
    const [, path, side, n] = line.id.match(/^(.*):(old|new):(\d+)$/) ?? []
    return path && { path: path.replaceAll('%20', ' '), side, n: +n, column: line.closest('.olds, .news'), file: line.closest('.file') }
  }
  // Every line of the file from one to the other, in the order of the page.
  function between(a, b) {
    const file = a.closest('.file')
    const all = [...file.querySelectorAll('.dl[id]')].filter(l => !l.closest('.same > .olds') || spot(a).side === 'old')
    const i = all.indexOf(a), j = all.indexOf(b)
    if (i < 0 || j < 0) return [a]
    return all.slice(Math.min(i, j), Math.max(i, j) + 1)
  }
  function comment(a, b, focus) {
    const range = between(a, b), last = range.at(-1)
    const side = range.some(l => spot(l).side === 'new') ? 'new' : 'old'
    const numbers = range.map(spot).filter(s => s.side === side).map(s => s.n)
    for (const l of document.querySelectorAll('.dl.picked')) l.classList.remove('picked')
    for (const l of range) l.classList.add('picked')
    const code = range.map(l => (l.matches('.add') ? '+' : l.matches('.del') ? '-' : ' ') + l.querySelector('code').textContent).join('\n')
    const repo = new URLSearchParams(location.search).get('repo')
    write({ path: (repo ? repo + '/' : '') + spot(a).path, side, from: Math.min(...numbers), to: Math.max(...numbers), code }, last, focus)
  }

  let first = null, latest = null
  const lineAt = e => {
    const line = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('#changes .dl[id]')
    return line && first && line.closest('.file') === first.closest('.file') ? line : null
  }
  document.addEventListener('pointerdown', e => {
    first = latest = null
    if (e.button || e.pointerType === 'touch') return
    const line = e.target.closest?.('#changes .dl[id]')
    if (!line) return
    first = latest = line
    // The numbers select lines, and the code selects text as everywhere.
    if (e.target.localName === 'i') e.preventDefault()
  })
  document.addEventListener('pointermove', e => {
    if (!first || !e.buttons) return
    const line = lineAt(e)
    if (!line || line === latest) return
    latest = line
    for (const l of document.querySelectorAll('.dl.picked')) l.classList.remove('picked')
    for (const l of between(first, line)) l.classList.add('picked')
  })
  document.addEventListener('pointerup', e => {
    if (!first) return
    const from = first, to = lineAt(e) ?? latest
    first = latest = null
    // Text inside of one line is marked to copy it.
    if (from === to && getSelection().toString()) return
    comment(from, to, from === to || !getSelection().toString())
  })
  document.addEventListener('click', e => {
    if (e.pointerType !== 'touch') return
    const line = e.target.closest?.('#changes .dl[id]')
    if (line) comment(line, line, true)
  })
  // With keys: the arrows go from line to line, Shift takes more of them, and Enter writes.
  let held = null
  document.addEventListener('keydown', e => {
    const box = e.target.closest?.('#changes .hunks')
    if (!box || e.target !== box || !['ArrowDown', 'ArrowUp', 'Enter'].includes(e.key) || e.ctrlKey || e.metaKey || e.altKey) return
    const all = [...box.querySelectorAll('.dl[id]')].filter(l => l.checkVisibility())
    const now = box.querySelector('.dl.at'), i = all.indexOf(now)
    e.preventDefault()
    if (e.key === 'Enter') { if (now) comment(held?.isConnected ? held : now, now, true); return }
    const to = all[Math.min(Math.max(i + (e.key === 'ArrowDown' ? 1 : -1), 0), all.length - 1)]
    now?.classList.remove('at')
    to?.classList.add('at')
    to?.scrollIntoView({ block: 'nearest' })
    if (!e.shiftKey) held = to
    for (const l of box.querySelectorAll('.dl.picked')) l.classList.remove('picked')
    if (to && held?.isConnected) for (const l of between(held, to)) l.classList.add('picked')
  })

  // --- Lines of a file in the tab Files ---

  const bar = make('div', { id: 'pick-bar', class: 'menu', popover: 'manual', role: 'toolbar', 'aria-label': 'For the marked lines' })
  function picked() {
    const s = getSelection()
    if (!s.rangeCount || s.isCollapsed) return null
    const range = s.getRangeAt(0), code = range.commonAncestorContainer
    const box = (code.nodeType === 1 ? code : code.parentElement).closest('#panel .code[data-path]')
    if (!box) return null
    const all = [...box.querySelectorAll('.cl')], marked = all.filter(l => range.intersectsNode(l))
    if (!marked.length) return null
    return { box, path: box.dataset.path, side: '', from: all.indexOf(marked[0]) + 1, to: all.indexOf(marked.at(-1)) + 1, code: marked.map(l => l.textContent).join('\n'), rect: range.getBoundingClientRect() }
  }
  function offer() {
    const p = byId('composer') && picked()
    if (!p) { if (bar.isConnected && bar.matches(':popover-open')) bar.hidePopover(); return }
    if (!bar.isConnected) {
      const comment = make('button', { type: 'button', class: 'item', 'data-c': 'files.comment' }, make('span', { text: 'Comment' }))
      const quote = make('button', { type: 'button', class: 'item', 'data-c': 'files.quote' }, make('span', { text: 'Quote in the message' }))
      // The marked text must stay marked while the button is pressed.
      bar.onpointerdown = e => e.preventDefault()
      comment.onclick = () => {
        const { box, rect, ...n } = picked()
        bar.hidePopover()
        write(n, box)
      }
      quote.onclick = () => {
        const n = picked()
        bar.hidePopover()
        noe.chip({ kind: 'quote', label: `${n.path.split('/').pop()}:${n.from}${n.to === n.from ? '' : '-' + n.to}`, value: `${n.path}, ${placeOf(n)}\n\n${n.code}` })
      }
      bar.append(comment, quote)
      document.body.append(bar)
    }
    if (!bar.matches(':popover-open')) bar.showPopover()
    bar.style.cssText = `position-area: none; margin: 0; inset: auto; top: ${Math.min(p.rect.bottom + 6, innerHeight - 90)}px; left: ${Math.min(p.rect.left, innerWidth - 210)}px`
  }
  document.addEventListener('pointerup', () => setTimeout(offer))
  document.addEventListener('keyup', e => { if (e.shiftKey || e.key === 'Shift') offer() })
  addEventListener('noe-page', () => { if (bar.isConnected && bar.matches(':popover-open')) bar.hidePopover() })

  // --- News of a thread ---

  let touched = false, own = false, panel = null
  const tab = () => document.querySelector('#panel [aria-current=page][data-c^="panel."]')?.dataset.c ?? ''
  addEventListener('noe-page', () => {
    const now = location.pathname + ' ' + tab()
    if (panel !== null && panel !== now && !own && panel.split(' ')[0] === location.pathname) touched = true
    if (panel?.split(' ')[0] !== location.pathname) touched = false
    own = false
    panel = now
    show()
  })
  document.addEventListener('sent', () => { touched = false }, true)
  function news({ turn, files, lines, opens }) {
    again()
    if (!turn || touched || !has('open') || innerWidth < 1100) return
    const to = opens || (files >= 3 || lines >= 50 ? 'changes&view=turn:' + turn : '')
    if (!to) return
    own = true
    noe.visit('?panel=' + to)
  }

  // A link to a commit of this project opens it here. With Ctrl or in a new tab it goes where it says.
  document.addEventListener('click', e => {
    if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    const link = e.target.closest?.('#main .md a[href]'), repo = byId('diff-stamp')?.dataset.repo
    const [, where, commit] = link?.href.match(/^https?:\/\/[^/]+\/(.+?)\/(?:-\/)?commits?\/([0-9a-f]{7,40})\/?(?:[?#].*)?$/) ?? []
    if (!commit || !repo || !('/' + where.toLowerCase()).endsWith('/' + repo.toLowerCase())) return
    e.preventDefault()
    e.stopImmediatePropagation()
    noe.visit('?panel=changes&view=commit:' + commit)
  }, true)

  noe.diffs = { turn, layout, fold, copy, find, next, news, again }
  panel = location.pathname + ' ' + tab()
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', show)
  else show()
  // The buttons say what is chosen as soon as the changes are drawn.
  new MutationObserver(() => { if (document.querySelector('.patch-bar [data-c$=".split"]:not([aria-pressed])')) show() }).observe(document.body, { childList: true, subtree: true })
}
