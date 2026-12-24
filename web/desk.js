// The Files tab of a thread: the tree, the menus of files, going to a file by its name, searching in all files, and the
// window that shows a file over the chat. Everything here comes from servers: names and lines are only set as text.
{
  const { el, icon, fileIcon, leaf, menu, say, copy, sash, read, write, command } = noe.parts
  const desk = () => byId('desk')
  const thread = () => location.pathname.match(/^\/t\/([^/]+)/)?.[1]
  const wide = () => { const d = desk(); return !!d && d.offsetWidth >= 620 }
  const pageOf = (mode, path) => `?panel=files&mode=${mode}&path=${encodeURIComponent(path)}`
  const rawOf = path => `/raw/t/${thread()}?path=${encodeURIComponent(path)}`

  // Asks the server of this thread. `fields` is a list of pairs, because a name can come more than once.
  async function ask(what, fields = [], path = '') {
    const answer = await fetch(`/shelf/t/${thread()}/${what}?path=${encodeURIComponent(path)}`, { method: 'POST', body: new URLSearchParams(fields) })
    if (!answer.ok) throw Error('Noe does not answer. Try again in a moment.')
    const { error, answer: found } = await answer.json()
    if (error) throw Error(error)
    return found
  }

  // --- The tree ---

  const openKey = () => 'noe-tree:' + thread()
  let open = new Set(), shown = new Map(), stamps = new Map(), chosen = '', treeOf = ''
  const joined = (folder, name) => folder ? folder + '/' + name : name
  const above = path => path.split('/').slice(0, -1)

  // Every folder on the way to a path is open.
  function reveal(path) {
    const parts = above(path)
    for (let i = 1; i <= parts.length; i++) open.add(parts.slice(0, i).join('/'))
  }
  const remember = () => write(openKey(), [...open].slice(-300))

  async function loadFolders(folders) {
    if (!folders.length) return
    for (const twig of await ask('tree', folders.map(f => ['folder', f]))) {
      if (twig.error) { shown.delete(twig.path); open.delete(twig.path) } else { shown.set(twig.path, twig.entries); stamps.set(twig.path, twig.stamp) }
    }
  }
  // Open folders below a folder that is closed or gone are not asked for.
  function wanted() {
    const out = ['']
    for (const f of open) {
      let ok = true
      const parts = above(f)
      for (let i = 1; i <= parts.length; i++) {
        const up = parts.slice(0, i).join('/')
        if (!open.has(up) && ![...open].some(o => o.startsWith(up + '/') && f.startsWith(o + '/'))) ok = ok && joinedAway(up)
      }
      if (ok) out.push(f)
    }
    return out.slice(0, 200)
  }
  // `src/main/java` is one row, so `src` itself has no row that could be open.
  const joinedAway = path => ![...shown].some(([f, list]) => list.some(e => e.folder && joined(f, e.name) === path))

  async function refresh() {
    const box = byId('tree')
    if (!box || !thread()) return
    try {
      await loadFolders(wanted())
      drawTree()
    } catch (e) {
      box.replaceChildren(el('p', { class: 'wrong' }, e.message), el('button', { c: 'files.again', class: 'btn', onclick: refresh }, 'Try again'))
    }
  }

  function rows(folder, depth) {
    const out = []
    for (const e of shown.get(folder) ?? []) {
      const path = joined(folder, e.name), isOpen = e.folder && open.has(path)
      const link = el('a', {
        c: 'files.open', class: 'item', href: pageOf(e.folder ? 'list' : 'view', path), role: 'treeitem', 'aria-expanded': e.folder ? String(isOpen) : null, title: path, draggable: 'false',
        'aria-current': !e.folder && path === desk()?.dataset.path ? 'page' : null, tabindex: '-1',
      }, el('i', { class: 'turn' }, e.folder ? icon('right') : null), fileIcon(e.name, e.folder), el('span', { class: 'name' }, e.name))
      if (e.mark && e.mark !== 'ignored') link.append(el('b', { class: 'mark ' + e.mark, title: e.folder ? 'Something in here is changed' : e.mark === 'new' ? 'New' : 'Changed', 'aria-label': e.mark === 'new' ? 'New' : 'Changed' }, e.folder ? '•' : e.mark === 'new' ? 'A' : 'M'))
      const row = el('div', { class: 'tree-row' + (e.mark === 'ignored' ? ' ignored' : '') + (path === chosen ? ' chosen' : ''), 'data-path': path, 'data-folder': e.folder ? '1' : null, style: `--depth: ${depth}` },
        link, el('button', { c: 'files.more', class: 'btn ghost icon', 'aria-label': 'What to do with ' + e.name, title: 'What to do with it', 'aria-haspopup': 'menu', onclick: v => noeFileMenu(v.currentTarget, path, !!e.folder), tabindex: '-1' }, icon('more')))
      if (!e.folder) {
        row.dataset.downloadUrl = rawOf(path) + '&download=1'
        row.dataset.downloadName = e.name
        row.dataset.menu = '/menu/file/' + thread()
        // Drag the icon out to the desktop. The rest of the row can be dropped on the composer.
        link.querySelector('svg:last-of-type')?.setAttribute('draggable', 'true')
      }
      out.push(row)
      if (isOpen) out.push(...rows(path, depth + 1))
    }
    return out
  }
  function drawTree() {
    const box = byId('tree')
    if (!box) return
    const focus = box.contains(document.activeElement) ? document.activeElement.closest('.tree-row')?.dataset.path : null
    const top = box.scrollTop
    const list = rows('', 0)
    if (!list.length) box.replaceChildren(el('p', { class: 'muted' }, 'This folder is empty. Drop files here, or make a new one.'))
    else box.replaceChildren(...list)
    box.scrollTop = top
    const first = box.querySelector('.tree-row > [aria-current]') ?? box.querySelector('.tree-row > .item')
    if (first) first.tabIndex = 0
    if (focus != null) box.querySelector(`[data-path="${CSS.escape(focus)}"] > .item`)?.focus({ preventScroll: true })
    const all = byId('desk-all')
    if (all) all.title = all.ariaLabel = open.size ? 'Close all folders' : 'Open all folders here'
  }

  // The chosen folder is the one that gets new files and uploads.
  function choose(path) {
    chosen = path
    const files = byId('shelf-files')
    if (files) files.dataset.folder = path
    for (const [id, what] of [['shelf-new', 'file']]) {
      const form = byId(id)?.querySelector('form')
      form?.setAttribute('data-on:submit__prevent', `@post(${JSON.stringify(`/shelf/t/${thread()}/${what}?path=${encodeURIComponent(path)}`)}, {contentType: 'form'})`)
    }
    byId('shelf-new')?.querySelector('[data-c="shelf.make-folder"]')?.setAttribute('data-on:click', `@post(${JSON.stringify(`/shelf/t/${thread()}/folder?path=${encodeURIComponent(path)}`)}, {contentType: 'form'})`)
    const note = byId('shelf-where')
    if (note) note.textContent = path ? 'In ' + path : ''
    byId('desk')?.querySelector('[data-c="shelf.pack"]')?.setAttribute('href', rawOf(path) + '&pack=1')
  }
  async function toggleFolder(path, only) {
    if (open.has(path) && only !== true) { open.delete(path) } else if (only !== false) { open.add(path) }
    remember()
    choose(path)
    if (desk().classList.contains('only-tree')) history.replaceState(history.state, '', pageOf('list', path))
    if (open.has(path) && !shown.has(path)) { try { await loadFolders([path]) } catch (e) { say(e.message, true) } }
    drawTree()
  }

  function tree(root) {
    const box = root.querySelector('#tree')
    if (!box) return
    if (treeOf !== thread()) {
      treeOf = thread()
      open = new Set(read(openKey(), []))
      shown = new Map()
      stamps = new Map()
    }
    const d = desk(), path = d.dataset.path
    if (d.dataset.mode === 'list') { chosen = path; if (path) { reveal(path); open.add(path) } } else if (path && !path.startsWith('/')) { reveal(path); chosen = above(path).join('/') }
    choose(chosen)
    if (shown.size) drawTree()
    refresh().then(() => box.querySelector('[aria-current], .chosen')?.scrollIntoView({ block: 'nearest' }))

    box.addEventListener('click', e => {
      const row = e.target.closest('.tree-row')
      if (!row || e.target.closest('button') || e.metaKey || e.ctrlKey || e.shiftKey) return
      if (row.dataset.folder) { e.preventDefault(); e.stopPropagation(); toggleFolder(row.dataset.path) }
    })
    box.addEventListener('dblclick', e => { const row = e.target.closest('.tree-row'); if (row && !row.dataset.folder) noe.tabs.keep('file:' + row.dataset.path) })
    box.addEventListener('contextmenu', e => {
      const row = e.target.closest('.tree-row')
      if (!row || e.pointerType === 'touch') return
      e.preventDefault()
      e.stopPropagation()
      noeFileMenu({ x: e.clientX, y: e.clientY }, row.dataset.path, !!row.dataset.folder)
    })
    box.addEventListener('keydown', e => {
      const link = e.target.closest('.tree-row > .item')
      if (!link) return
      const all = [...box.querySelectorAll('.tree-row > .item')], i = all.indexOf(link), row = link.parentElement
      const go = to => { if (to) { e.preventDefault(); to.tabIndex = 0; to.focus() } }
      if (e.key === 'ArrowDown') go(all[i + 1])
      else if (e.key === 'ArrowUp') go(all[i - 1])
      else if (e.key === 'Home') go(all[0])
      else if (e.key === 'End') go(all[all.length - 1])
      else if (e.key === 'ArrowRight' && row.dataset.folder) { e.preventDefault(); if (!open.has(row.dataset.path)) toggleFolder(row.dataset.path); else all[i + 1]?.focus() }
      else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        if (row.dataset.folder && open.has(row.dataset.path)) toggleFolder(row.dataset.path)
        else box.querySelector(`[data-path="${CSS.escape(above(row.dataset.path).join('/'))}"] > .item`)?.focus()
      } else if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) { e.preventDefault(); noeFileMenu(link, row.dataset.path, !!row.dataset.folder) }
    })
    box.addEventListener('pointerdown', dragRow)

    const bar = d.querySelector('.sash')
    const width = px => { d.style.setProperty('--tree', Math.round(Math.min(Math.max(px, 150), Math.min(520, d.offsetWidth - 260))) + 'px') }
    if (read('noe-tree-width', 0)) width(read('noe-tree-width', 0))
    if (bar) sash(bar, {
      size: () => d.querySelector('.desk-tree').offsetWidth, sign: 1,
      set: (px, keep) => { width(px); if (keep) write('noe-tree-width', parseInt(d.style.getPropertyValue('--tree'))) },
      back: () => { localStorage.removeItem('noe-tree-width'); d.style.removeProperty('--tree') },
    })
    d.classList.toggle('no-tree', read('noe-tree-off', false))
  }

  // A row that is dropped on the message becomes a mention.
  function dragRow(e) {
    const row = e.target.closest('.tree-row')
    if (!row || e.button || e.target.closest('button') || e.pointerType === 'touch') return
    let ghost = null
    const area = m => document.elementsFromPoint(m.clientX, m.clientY).map(x => x.closest('#composer')).find(Boolean)
    const move = m => {
      if (!ghost && Math.hypot(m.clientX - e.clientX, m.clientY - e.clientY) < 8) return
      if (!ghost) {
        ghost = el('div', { class: 'drag-ghost' }, fileIcon(row.dataset.path, !!row.dataset.folder), leaf(row.dataset.path))
        document.body.append(ghost)
      }
      ghost.style.transform = `translate(${m.clientX + 12}px, ${m.clientY + 8}px)`
      byId('composer')?.classList.toggle('drop-here', !!area(m))
    }
    const end = m => {
      for (const n of ['pointermove', 'pointerup', 'pointercancel']) removeEventListener(n, n === 'pointermove' ? move : end)
      byId('composer')?.classList.remove('drop-here')
      if (!ghost) return
      ghost.remove()
      const quiet = c => { c.preventDefault(); c.stopPropagation() }
      addEventListener('click', quiet, { capture: true, once: true })
      setTimeout(() => removeEventListener('click', quiet, true))
      if (m.type === 'pointerup' && area(m)) intoMessage(row.dataset.path, !!row.dataset.folder)
    }
    addEventListener('pointermove', move)
    addEventListener('pointerup', end)
    addEventListener('pointercancel', end)
  }
  // A file in a message is a chip, see `brain/chips.blood`.
  const chip = (path, folder) => ({ kind: folder ? 'folder' : 'file', label: leaf(path), value: path })
  const intoMessage = (path, folder) => { noe.chip(chip(path, folder)) }

  // --- What to do with a file ---

  const openIn = () => { try { return JSON.parse(desk()?.dataset.openIn ?? '{}') } catch { return {} } }
  // The link that opens a path on a server in an editor on this computer.
  function editorLink(way, id, ssh, full, line, folder) {
    const path = full.split('/').map(encodeURIComponent).join('/')
    const [user, host] = ssh.includes('@') ? ssh.split('@') : ['', ssh]
    if (ssh === 'here') {
      if (way === 'code') return `${id}://file${path}${line ? ':' + line : ''}`
      if (way === 'zed') return `zed://file${path}${line ? ':' + line : ''}`
      return `${id}://open?${new URLSearchParams({ file: full, ...(line ? { line } : {}) })}`
    }
    if (way === 'code') return `${id}://vscode-remote/ssh-remote+${encodeURIComponent(ssh)}${path}${folder ? '?windowId=_blank' : `:${line || 1}:1`}`
    if (way === 'zed') return `zed://ssh/${user ? encodeURIComponent(user) + '@' : ''}${encodeURIComponent(host)}${path}${line ? ':' + line : ''}`
    return `jetbrains://gateway/ssh/environment?${new URLSearchParams({ h: host, ...(user ? { u: user } : {}), launchIde: 'true', ideHint: way, projectHint: full })}`
  }
  async function openWith(editor, path, folder) {
    const { ssh } = openIn()
    try {
      const full = await ask('where', [], path)
      const line = noeEdit.line?.() ?? 0
      const link = editorLink(editor.way, editor.id, ssh, full, folder ? 0 : line, folder)
      // The browser asks which program it should start. The page itself stays.
      const a = el('a', { href: link, id: 'noe-open-in' })
      byId('noe-open-in')?.remove()
      a.hidden = true
      document.body.append(a)
      dispatchEvent(new CustomEvent('noe-open-in', { detail: link }))
      a.click()
    } catch (e) { say(e.message, true) }
  }
  const setUp = () => noe.visit('/settings/files')
  function favorite() {
    if (!desk()) return false
    const { ssh, editors } = openIn()
    if (!ssh || !editors?.length) { say('Choose your editors, and write how this server is reached.'); return setUp() }
    const d = desk(), folder = d.dataset.mode === 'list'
    openWith(editors[0], d.dataset.path, folder)
  }

  const CAN_COPY = /\.(png|jpe?g|gif|webp|svg|avif|bmp|ico)$/i
  // A picture becomes a PNG, because that is what a clipboard takes. Text is copied as text.
  async function copyFile(path) {
    const png = async () => {
      const blob = await (await fetch(rawOf(path))).blob()
      if (blob.type === 'image/png') return blob
      const picture = new Image()
      picture.src = await new Promise((done, bad) => { const r = new FileReader(); r.onload = () => done(r.result); r.onerror = bad; r.readAsDataURL(blob) })
      await picture.decode()
      const board = el('canvas', { width: picture.naturalWidth || 300, height: picture.naturalHeight || 300 })
      board.getContext('2d').drawImage(picture, 0, 0)
      return new Promise(done => board.toBlob(done, 'image/png'))
    }
    try {
      if (CAN_COPY.test(path)) {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': png() })])
        return say('The picture is copied.')
      }
      const info = await ask('peek', [], path)
      if (info.size > 5e6) throw Error('This file is too large for the clipboard. Download it.')
      const bytes = await (await fetch(rawOf(path) + '&source=1')).arrayBuffer()
      let text
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { throw Error('A web page can only copy text and pictures. Download this file.') }
      await navigator.clipboard.writeText(text)
      say('The text of the file is copied.')
    } catch (e) { say(e.message, true) }
  }
  async function share(path) {
    try {
      const file = new File([await (await fetch(rawOf(path) + '&download=1')).blob()], leaf(path))
      const typed = new File([file], file.name, { type: CAN_COPY.test(path) ? `image/${path.split('.').pop().toLowerCase().replace('jpg', 'jpeg')}` : /\.pdf$/i.test(path) ? 'application/pdf' : 'text/plain' })
      if (!navigator.canShare?.({ files: [typed] })) throw Error('This browser cannot share this file. Download it.')
      await navigator.share({ files: [typed], title: file.name })
    } catch (e) { if (e.name !== 'AbortError') say(e.message, true) }
  }
  const go = (mode, path) => noe.visit(pageOf(mode, path))
  const save = url => { const a = el('a', { href: url, download: '' }); document.body.append(a); a.click(); a.remove() }
  const PREVIEWS = /\.(md|markdown|html?|svg|json|csv|tsv|mmd|mermaid|ipynb|geojson)$/i

  window.noeFileMenu = (at, path, folder) => {
    const own = path === desk()?.dataset.path && !desk().classList.contains('only-tree')
    const outside = path.startsWith('/')
    const { ssh, editors } = openIn()
    const items = []
    if (!folder && !own) {
      items.push(['file.open-tab', 'Open in a new tab', async () => { await go('view', path); noe.tabs.keep('file:' + path) }])
      if (PREVIEWS.test(path)) items.push(['file.code', 'Open the code', () => go('read', path)])
    }
    if (!outside) {
      if (ssh && editors?.length) for (const e of editors) items.push(['file.open-in', 'Open in ' + e.name, () => openWith(e, path, folder)])
      else items.push(['file.set-up', 'Open in an editor…', setUp])
      if (own) items.push(['file.reveal', 'Show in the tree', () => { reveal(path); remember(); go('list', above(path).join('/')) }])
    }
    items.push([])
    items.push(['file.add', 'Add to the message', () => intoMessage(path, folder)], ['file.mention', 'Copy mention', () => copy(noe.chipText(chip(path, folder)), 'The mention is copied.')],
      ['file.path', outside ? 'Copy path' : 'Copy path in the folder', () => copy(path, 'The path is copied.')])
    if (!outside) items.push(['file.full-path', 'Copy whole path', async () => { try { await copy(await ask('where', [], path), 'The path is copied.') } catch (e) { say(e.message, true) } }])
    if (!folder) items.push(['file.copy', 'Copy file', () => copyFile(path)])
    items.push([])
    if (!folder && navigator.share) items.push(['file.share', 'Share', () => share(path)])
    items.push(['file.download', folder ? 'Download as an archive' : 'Download', () => save(rawOf(path) + (folder ? '&pack=1' : '&download=1'))])
    if (!outside) items.push(['files.manage', 'Rename, move or delete', () => noe.visit(pageOf('manage', path) + (folder ? '&folder=1' : ''))])
    menu(at, items, 'What to do with ' + leaf(path))
  }

  // The names beside a part of the path.
  document.addEventListener('click', async e => {
    const at = e.target.closest?.('.crumbs .beside')
    if (!at) return
    const folder = at.dataset.folder
    try {
      if (!shown.has(folder)) await loadFolders([folder])
      const list = shown.get(folder) ?? []
      menu(at, list.slice(0, 300).map(x => ['files.sibling', x.name, () => go(x.folder ? 'list' : 'view', joined(folder, x.name)), null]), 'Files beside this one')
      byId('noe-menu')?.querySelectorAll('.item').forEach((b, i) => b.prepend(fileIcon(list[i].name, list[i].folder)))
    } catch (problem) { say(problem.message, true) }
  })

  // --- What changes on the server shows here ---

  // Only while somebody looks at files. One small question for all open folders and the open file.
  const LOOK_MS = 2500
  let looking = false
  async function look() {
    const d = desk()
    if (!d || looking || document.hidden || !thread() || !d.getClientRects().length) return
    looking = true
    try {
      const folders = wanted(), file = ['list', 'search', 'manage', 'sent'].includes(d.dataset.mode) ? '' : d.dataset.path
      const marks = await ask('stamps', [...folders.map(f => ['folder', f]), ...(file ? [['open', file]] : [])])
      if (desk() !== d) return
      if (folders.some((f, i) => stamps.has(f) && stamps.get(f) !== marks[i])) {
        // Another file can also change what Git says about the folders above.
        await loadFolders(folders)
        drawTree()
      }
      if (file) {
        const mark = marks[folders.length]
        if (d.seen != null && d.seen !== mark) fileChanged(d, mark)
        d.seen = mark
      }
    } catch { /* The next look comes soon. */ } finally { looking = false }
  }
  function fileChanged(d, mark) {
    if (!mark) return
    if (d.querySelector('form[data-edit]')) noeEdit.changed()
    else d.querySelector('[data-shelf]')?.dispatchEvent(new Event('refresh'))
  }
  setInterval(look, LOOK_MS)
  document.addEventListener('visibilitychange', look)

  // --- Go to a file, and search in all files ---

  const finder = { mode: 'names', case: false, word: false, regex: false }
  let asked = 0, pause
  function openFinder(mode) {
    if (!thread() || !byId('panel-toggle')?.dataset.open) return false
    finder.mode = mode
    byId('finder')?.remove()
    const toggle = (key, words, title) => el('button', { c: 'finder.' + key, class: 'btn ghost', title, 'aria-label': title, 'aria-pressed': String(finder[key]), onclick: e => { finder[key] = !finder[key]; e.currentTarget.setAttribute('aria-pressed', finder[key]); find() } }, words)
    const pick = (m, words) => el('button', { c: 'finder.' + m, class: 'btn ghost', 'aria-pressed': String(finder.mode === m), onclick: () => openFinder(m) }, words)
    const text = el('input', { c: 'finder.text', name: 'text', autocomplete: 'off', spellcheck: 'false', 'aria-label': mode === 'names' ? 'Name of a file' : 'Text in files', placeholder: mode === 'names' ? 'Go to a file' : 'Search in all files', value: byId('finder-text')?.value ?? '' })
    const box = el('div', { id: 'finder', class: 'dialog finder', popover: 'auto', role: 'dialog', 'aria-label': 'Find in files' },
      text, el('div', { class: 'line finder-ways' }, pick('names', 'Names'), pick('lines', 'Text'), el('span', { class: 'grow' }), ...(mode === 'lines' ? [toggle('case', 'Aa', 'Same capital letters'), toggle('word', 'ab|', 'Whole words'), toggle('regex', '.*', 'Regular expression')] : [])),
      el('div', { id: 'finds', class: 'stack', role: 'listbox', 'aria-label': 'Results' }), el('p', { id: 'finds-note', class: 'muted small', role: 'status' }))
    document.body.append(box)
    box.addEventListener('toggle', e => { if (e.newState === 'closed') setTimeout(() => box.remove()) })
    box.showPopover()
    text.focus()
    text.addEventListener('input', () => { clearTimeout(pause); pause = setTimeout(find, mode === 'names' ? 60 : 200) })
    box.addEventListener('keydown', e => {
      const all = [...box.querySelectorAll('.find')], i = all.indexOf(document.activeElement)
      if (e.key === 'Enter' && document.activeElement === text) { e.preventDefault(); findNow().then(() => box.querySelector('.find')?.click()) }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
      e.preventDefault()
      const to = i + (e.key === 'ArrowDown' ? 1 : -1)
      if (to < 0) text.focus()
      else all[Math.min(to, all.length - 1)]?.focus()
    })
    find()
  }
  const find = () => { findNow() }
  async function findNow() {
    clearTimeout(pause)
    const mine = ++asked, text = byId('finder')?.querySelector('input').value ?? '', list = byId('finds'), note = byId('finds-note')
    if (!list) return
    try {
      if (finder.mode === 'names') {
        const names = await ask('names', [['text', text]])
        if (mine !== asked || !list.isConnected) return
        list.replaceChildren(...names.map(n => result(pageOf('view', n), n, [fileIcon(n), letters(leaf(n), text), el('small', { class: 'muted' }, above(n).join('/'))])))
        note.textContent = names.length ? '' : 'No file has these letters in its name.'
        return
      }
      if (!text.trim()) { list.replaceChildren(); note.textContent = ''; return }
      const { hits, more } = await ask('lines', [['text', text], ...['case', 'word', 'regex'].filter(k => finder[k]).map(k => [k, '1'])])
      if (mine !== asked || !list.isConnected) return
      let last = ''
      const out = []
      for (const h of hits) {
        if (h.path !== last) { last = h.path; out.push(el('div', { class: 'find-file' }, fileIcon(h.path), el('b', {}, h.path))) }
        out.push(result(`${pageOf('read', h.path)}&line=${h.line}`, `${h.path}:${h.line}`, [el('span', { class: 'num muted' }, String(h.line)), matches(h.text, text)]))
      }
      list.replaceChildren(...out)
      note.textContent = !hits.length ? 'Nothing was found.' : `${hits.length}${more ? ' of more' : ''} ${hits.length === 1 ? 'line' : 'lines'} in ${new Set(hits.map(h => h.path)).size} files`
    } catch (e) { if (mine === asked && list.isConnected) { list.replaceChildren(); note.textContent = e.message } }
  }
  const result = (href, label, inner) => el('a', { c: 'finder.hit', class: 'item find', href, title: label, role: 'option', onclick: () => byId('finder')?.hidePopover() }, ...inner)
  // The letters that fit are marked, one after the other.
  function letters(name, want) {
    const out = el('span', { class: 'name' })
    const left = [...want.toLowerCase().replace(/\s/g, '')]
    for (const c of name) {
      if (left.length && c.toLowerCase() === left[0]) { left.shift(); out.append(el('mark', {}, c)) } else out.append(c)
    }
    return out
  }
  function matches(line, want) {
    const out = el('span', { class: 'found' })
    let look
    try {
      const source = finder.regex ? want : want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      look = new RegExp(finder.word ? `\\b(?:${source})\\b` : source, finder.case ? 'g' : 'gi')
    } catch { out.textContent = line; return out }
    // A long line begins shortly before its first match.
    const first = line.search(look)
    let at = first > 60 ? first - 40 : 0
    if (at) out.append('…')
    look.lastIndex = at
    for (let m, n = 0; n < 50 && (m = look.exec(line)); n++) {
      if (!m[0]) { look.lastIndex++; continue }
      out.append(line.slice(at, m.index), el('mark', {}, m[0]))
      at = m.index + m[0].length
    }
    out.append(line.slice(at))
    return out
  }

  // --- A file over the chat ---

  function openOver(link) {
    const q = new URLSearchParams(new URL(link.href).search), path = q.get('path')
    byId('over')?.remove()
    const url = `/shelf/t/${thread()}/look?` + new URLSearchParams({path, mode: 'view', line: q.get('line') ?? 0, to: q.get('to') ?? 0, column: q.get('column') ?? 0, over: 1})
    const box = el('div', { id: 'over', class: 'dialog over', popover: 'auto', role: 'dialog', 'aria-label': path },
      el('div', { class: 'dialog-head' }, el('h2', { class: 'over-path' }, path), el('button', { c: 'over.close', class: 'btn ghost icon', 'aria-label': 'Close', title: 'Close', onclick: () => box.hidePopover() }, icon('x'))),
      el('div', { 'data-init': `@post(${JSON.stringify(url).replaceAll('$', '\\u0024').replaceAll('@', '\\u0040')})` }, el('div', { id: 'over-view' }, 'Loading…')))
    document.body.append(box)
    box.addEventListener('toggle', e => { if (e.newState === 'closed') setTimeout(() => box.remove()) })
    box.showPopover()
    box.addEventListener('click', e => { if (e.target.closest('a[data-c="over.panel"]')) box.hidePopover() })
  }
  addEventListener('click', e => {
    if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || document.documentElement.dataset.files !== 'dialog') return
    const link = e.target.closest?.('#main .md a[href], #scroll .hit-line[href]')
    if (!link || !thread()) return
    const url = new URL(link.href, location.href)
    if (url.origin !== location.origin || url.pathname !== location.pathname || url.searchParams.get('panel') !== 'files' || !url.searchParams.get('path')) return
    e.preventDefault()
    e.stopPropagation()
    openOver(link)
  }, true)

  // --- Keys ---

  function toggleTree() {
    const d = desk()
    if (!d || d.classList.contains('only-tree')) return false
    // In a narrow panel the tree takes the place of the file.
    if (!wide()) return noe.visit(pageOf('list', above(d.dataset.path).join('/')))
    write('noe-tree-off', d.classList.toggle('no-tree'))
  }
  const onThread = () => !!thread() && !!byId('panel-toggle')?.dataset.open
  command('goToFile', onThread, () => openFinder('names'))
  command('searchFiles', onThread, () => openFinder('lines'))
  // Without the files beside the conversation it opens them first, because they know the server and the editors.
  command('openInEditor', () => (desk() ? !desk().dataset.path.startsWith('/') : onThread()), async () => {
    if (!desk()) await noe.visit('?panel=files')
    return favorite()
  })
  window.noeDesk = { toggle: toggleTree, refresh, ask, fold: async () => {
    if (open.size) open.clear()
    else for (const e of shown.get('') ?? []) if (e.folder && e.mark !== 'ignored') open.add(e.name)
    remember()
    await refresh()
  }, finder: openFinder }
  // Uploads and new files ask the tree to look again.
  document.addEventListener('refresh', e => { if (e.target.closest?.('#desk')) refresh() }, true)

  noe.features.panel.push(tree)
  tree(byId('panel') ?? document)
}
