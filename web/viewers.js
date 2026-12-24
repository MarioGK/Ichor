// Previews that a script draws: archives, databases, fonts, notebooks, rich text, photos, PDF and long files. Office files
// and books are in `office.js`, which is only loaded for them.
//
// Files come from strangers. A viewer makes its own elements, sets everything it finds as text, and never follows an address
// that a file names. Pictures are shown from data of the file only.
{
  const { el, icon, fileIcon, leaf, menu, say } = ichor.parts
  const MB = 1e6
  const sizeText = n => n < 1000 ? `${n} B` : n < MB ? `${Math.ceil(n / 1000)} kB` : `${(n / MB).toFixed(1)} MB`
  const quiet = (words, wrong) => el('p', { class: wrong ? 'wrong' : 'muted', role: 'status' }, words)

  // The bytes of a file. Above `free` a person is asked first, and above `most` it is not loaded at all.
  async function bytesOf(box, src, { free = 50 * MB, most = 256 * MB, size = 0, inside = '' } = {}) {
    if (!size && !inside) size = await sizeOf(src)
    if (size > most) throw Error(`This file has ${sizeText(size)}. Ichor shows files of this kind up to ${sizeText(most)}. Download it.`)
    if (size > free) await loadAnyway(box, size)
    const answer = await fetch(src + (inside ? '&inside=' + encodeURIComponent(inside) : ''))
    if (!answer.ok) throw Error(answer.status === 503 ? await answer.text() : 'The file could not be loaded.')
    const reader = answer.body.getReader(), parts = []
    let have = 0
    const bar = size > 5 * MB ? el('progress', { max: '1', 'aria-label': 'Loading' }) : null
    if (bar) box.replaceChildren(quiet('Loading…'), bar)
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        have += value.length
        if (have > most) throw Error('This file is too large to show.')
        parts.push(value)
        if (bar) bar.value = have / size
      }
    } catch (e) {
      await reader.cancel().catch(() => {})
      throw /too large/.test(e.message) ? e : Error(inside ? 'This file cannot be opened. It can be too large, locked or damaged.' : 'The file could not be loaded.')
    }
    return new Uint8Array(await new Blob(parts).arrayBuffer())
  }
  async function sizeOf(src) {
    const url = new URL(src, location.href), [, , kind, id] = url.pathname.split('/')
    if (kind !== 't') return Number(url.searchParams.get('size')) || 0
    const answer = await fetch(`/shelf/${kind}/${id}/peek?path=${encodeURIComponent(url.searchParams.get('path'))}`, { method: 'POST' })
    return answer.ok ? (await answer.json()).answer?.size ?? 0 : 0
  }
  const loadAnyway = (box, size) => new Promise(done => {
    box.replaceChildren(el('div', { class: 'empty' }, el('b', {}, `This file has ${sizeText(size)}`), el('p', {}, 'It comes from another machine, so loading it can take a while.'), el('button', { c: 'viewer.load', class: 'btn', onclick: () => { box.replaceChildren(quiet('Loading…')); done() } }, 'Load anyway')))
  })
  // Asks for a password until `open` takes it. `open` returns nothing when it was wrong.
  const askPassword = (box, open) => new Promise((done, bad) => {
    const field = el('input', { c: 'viewer.password', type: 'password', name: 'password', 'aria-label': 'Password of the file', placeholder: 'Password', autocomplete: 'off' })
    const wrong = el('span', { class: 'wrong', role: 'alert' })
    field.addEventListener('input', () => { wrong.textContent = '' })
    const button = el('button', { c: 'viewer.unlock', class: 'btn main', type: 'submit' }, 'Open')
    const form = el('form', { class: 'empty', onsubmit: async e => {
      e.preventDefault()
      e.stopPropagation()
      button.disabled = true
      wrong.textContent = ''
      try {
        const found = await open(field.value)
        if (found) { box.replaceChildren(quiet('Loading…')); return done(found) }
        wrong.textContent = 'This password does not fit.'
      } catch (problem) { bad(problem) }
      button.disabled = false
    } }, el('b', {}, 'This file is locked'), el('p', {}, 'The password stays in this browser.'), el('div', { class: 'line' }, field, button), wrong)
    box.replaceChildren(form)
    field.focus()
  })
  async function pictureFrom(bytes, type) {
    if (!/^image\/(png|jpeg|gif|webp|bmp|svg\+xml|avif)$/.test(type)) return null
    const reader = new FileReader()
    return new Promise((done, bad) => { reader.onload = () => done(reader.result); reader.onerror = bad; reader.readAsDataURL(new Blob([bytes], { type })) })
  }
  const TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml', avif: 'image/avif' }
  const typeOf = name => TYPES[name.split('.').pop().toLowerCase()] ?? ''
  const script = name => new Promise((done, bad) => {
    if (document.querySelector(`script[data-name="${name}"]`)?.dataset.ready) return done()
    const s = document.querySelector(`script[data-name="${name}"]`) ?? el('script', { 'data-name': name, src: `/web/${name}?v=${document.body.dataset.files}` })
    s.addEventListener('load', () => { s.dataset.ready = '1'; done() })
    s.addEventListener('error', () => { s.remove(); bad(Error('A part of Ichor could not be loaded. Reload the page.')) })
    if (!s.isConnected) document.head.append(s)
  })
  const ask = async (src, what, fields = []) => {
    const url = new URL(src, location.href), [, , kind, id] = url.pathname.split('/')
    const answer = await fetch(`/shelf/${kind}/${id}/${what}?path=${encodeURIComponent(url.searchParams.get('path') ?? '')}`, { method: 'POST', body: new URLSearchParams(fields) })
    if (!answer.ok) throw Error('Ichor does not answer. Try again in a moment.')
    const { error, answer: found } = await answer.json()
    if (error) throw Error(error)
    return found
  }

  const views = {}

  // --- Archives ---

  views.archive = async (box, { src, name }) => {
    let found
    try { found = await ask(src, 'inside') } catch (e) {
      if (name.toLowerCase().endsWith('.zip') && /password|locked/i.test(e.message) && window.ichorRichPreview?.open) {
        box.dataset.kind = 'zip'
        delete box.dataset.ready
        return window.ichorRichPreview.open(box)
      }
      throw e
    }
    const folders = new Map([['', new Map()]])
    // The names in an archive are only words here. Those that would lead out of it are shown as they are.
    for (const f of found) {
      const parts = f.name.split('/').filter(p => p && p !== '.')
      let at = ''
      for (const [i, p] of parts.entries()) {
        const path = at ? at + '/' + p : p, folder = i < parts.length - 1 || f.folder
        if (!folders.has(at)) folders.set(at, new Map())
        const had = folders.get(at).get(p)
        if (!had) folders.get(at).set(p, { name: p, path, folder, size: folder ? 0 : f.size, at: f.at, full: f.name })
        if (folder && !folders.has(path)) folders.set(path, new Map())
        at = path
      }
    }
    const total = found.filter(f => !f.folder), sum = total.reduce((a, f) => a + f.size, 0)
    const list = el('div', { class: 'list' }), way = el('div', { class: 'crumbs' }), one = el('div', { class: 'stack' })
    const go = folder => {
      one.replaceChildren()
      list.hidden = false
      const parts = folder ? folder.split('/') : []
      way.replaceChildren(el('button', { c: 'archive.root', class: 'btn ghost', onclick: () => go('') }, name),
        ...parts.flatMap((p, i) => [el('span', { class: 'muted' }, '/'), el('button', { c: 'archive.up', class: 'btn ghost', onclick: () => go(parts.slice(0, i + 1).join('/')) }, p)]))
      const rows = [...folders.get(folder).values()].sort((a, b) => b.folder - a.folder || a.name.localeCompare(b.name))
      list.replaceChildren(...rows.slice(0, 2000).map(r => el('button', { c: 'archive.open', class: 'item', onclick: () => r.folder ? go(r.path) : show(r) }, fileIcon(r.name, r.folder), el('span', { class: 'grow' }, r.name),
        r.at ? el('span', { class: 'muted small num' }, new Date(r.at * 1000).toLocaleDateString()) : null, r.folder ? null : el('span', { class: 'muted small num' }, sizeText(r.size)))))
      if (!rows.length) list.replaceChildren(quiet('This folder is empty.'))
      if (rows.length > 2000) list.append(quiet(`${rows.length - 2000} more names are not shown.`))
    }
    const show = async r => {
      list.hidden = true
      way.append(el('span', { class: 'muted' }, '/'), el('span', { class: 'here' }, r.name))
      one.replaceChildren(quiet('Loading…'))
      const save = el('a', { c: 'archive.download', class: 'btn', href: `${src}&inside=${encodeURIComponent(r.full)}&download=1` }, 'Download this file')
      try {
        if (r.size > 10 * 1024 * 1024) throw Error('Files in an archive open up to 10 MB. Download the archive.')
        let bytes
        try { bytes = await bytesOf(one, src, { inside: r.full, most: 11 * MB }) } catch (e) {
          // A file with a password is unlocked in the browser. Every other problem is said here.
          if (!name.toLowerCase().endsWith('.zip') || !window.ichorRichPreview?.open) throw e
          box.dataset.kind = 'zip'
          delete box.dataset.ready
          return window.ichorRichPreview.open(box)
        }
        const type = typeOf(r.name)
        if (type) {
          const img = el('img', { src: await pictureFrom(bytes, type), alt: r.name })
          one.replaceChildren(el('div', { class: 'picture-box' }, img), save)
        } else {
          let text
          try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { throw Error('This file is no text and no picture, so there is nothing to show.') }
          const part = el('div', { class: 'code inner-code' })
          one.replaceChildren(part, save)
          await ichorEdit.show(part, text, r.name)
        }
      } catch (e) {
        one.replaceChildren(quiet(e.message, true), ...(r.size > 10 * 1024 * 1024 ? [] : [save]))
      }
    }
    box.replaceChildren(el('p', { class: 'muted small' }, `${total.length} ${total.length === 1 ? 'file' : 'files'}, ${sizeText(sum)} unpacked`), way, list, one)
    go('')
  }

  // --- SQLite databases ---

  views.base = async (box, { src }) => {
    let from = 0, table = ''
    const draw = async () => {
      const found = await ask(src, 'rows', [['table', table], ['from', from]])
      if (!found.tables.length) return box.replaceChildren(quiet('This database has no tables.'))
      table = found.table
      const pick = el('select', { c: 'base.table', name: 'table', 'aria-label': 'Table' }, ...found.tables.map(t => new Option(t, t, t === table, t === table)))
      pick.addEventListener('change', () => { table = pick.value; from = 0; again() })
      const last = Math.min(from + found.rows.length, found.total)
      const step = by => { from = Math.max(0, from + by); again() }
      box.replaceChildren(
        el('div', { class: 'line' }, pick, el('span', { class: 'grow muted small num', role: 'status' }, found.total ? `Rows ${from + 1} to ${last} of ${found.total.toLocaleString('en')}` : 'No rows'),
          el('button', { c: 'base.before', class: 'btn', disabled: !from, onclick: () => step(-50) }, 'Before'), el('button', { c: 'base.next', class: 'btn', disabled: last >= found.total, onclick: () => step(50) }, 'Next')),
        grid(found.columns, found.rows, from), el('p', { class: 'muted small' }, 'Only for reading. At most 50 columns and 100 tables are shown.'))
    }
    const again = () => draw().catch(e => box.replaceChildren(quiet(e.message, true)))
    await draw()
  }
  function grid(columns, rows, from = 0) {
    const cell = (tag, text) => el(tag, { title: text.length > 40 ? text.slice(0, 1000) : null }, text)
    return el('div', { class: 'grid-box', tabindex: '0' }, el('table', { class: 'grid-table' },
      el('thead', {}, el('tr', {}, el('th', {}, ''), ...columns.map(c => cell('th', c)))),
      el('tbody', {}, ...rows.map((r, i) => el('tr', {}, el('th', {}, String(from + i + 1)), ...r.map(c => cell('td', c)))))))
  }

  // --- Fonts ---

  views.font = async (box, { src, name, size }) => {
    if (size > 10 * MB) throw Error('Ichor shows fonts up to 10 MB. Download this one.')
    const bytes = await bytesOf(box, src, { size, most: 10 * MB })
    const face = new FontFace('ichor-sample', bytes.buffer)
    try { await face.load() } catch { throw Error('This is not a font that the browser can read.') }
    for (const old of document.fonts) if (old.family === 'ichor-sample') document.fonts.delete(old)
    document.fonts.add(face)
    const words = 'The quick brown fox jumps over the lazy dog'
    const own = el('input', { c: 'font.text', 'aria-label': 'Your own text', value: words })
    const lines = [48, 32, 24, 18, 14].map(px => el('p', { style: `font: ${px}px/1.35 ichor-sample` }, words))
    own.addEventListener('input', () => { for (const l of lines) l.textContent = own.value || words })
    box.replaceChildren(own, el('div', { class: 'card font-sample' }, ...lines, el('p', { style: 'font: 22px/1.6 ichor-sample' }, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ abcdefghijklmnopqrstuvwxyz 0123456789 .,:;!?&@#%()[]{}+-=/')), el('p', { class: 'muted small' }, name))
  }

  // --- Jupyter notebooks ---

  const inOne = x => Array.isArray(x) ? x.join('') : typeof x === 'string' ? x : ''
  views.notebook = async (box, { src, size }) => {
    let book
    try { book = JSON.parse(new TextDecoder().decode(await bytesOf(box, src, { size, free: 8 * MB, most: 64 * MB }))) } catch (e) { throw e instanceof SyntaxError ? Error('This is not a readable notebook.') : e }
    if (book.nbformat !== 4 || !Array.isArray(book.cells)) throw Error('Ichor shows notebooks of version 4. Look at the code of this one.')
    const cells = book.cells.slice(0, 500), language = String(book.metadata?.language_info?.name ?? book.metadata?.kernelspec?.language ?? 'python')
    const words = cells.filter(c => c.cell_type === 'markdown').map(c => inOne(c.source))
    // The brain makes the same safe HTML of Markdown as for a message.
    const answer = words.length ? await fetch('/words', { method: 'POST', body: new URLSearchParams(words.map(w => ['text', w])) }) : null
    const drawn = answer?.ok ? await answer.json() : []
    const out = el('div', { class: 'notebook' })
    let n = 0
    for (const cell of cells) {
      if (cell.cell_type === 'markdown') {
        const part = el('section', { class: 'md' })
        const html = drawn[n]
        if (html == null) part.textContent = words[n]; else part.innerHTML = html
        // A notebook of a stranger loads nothing and leads nowhere.
        for (const img of part.querySelectorAll('img')) img.replaceWith(el('span', { class: 'muted' }, img.alt || 'Picture'))
        for (const a of part.querySelectorAll('a')) a.replaceWith(el('span', { title: a.getAttribute('href') }, ...a.childNodes))
        n++
        out.append(part)
        continue
      }
      const count = cell.execution_count
      const code = el('section', { class: 'cell' }, el('span', { class: 'cell-count muted small num' }, cell.cell_type === 'code' ? `In [${Number.isInteger(count) ? count : ' '}]` : ''), el('pre', { class: 'out' }, ...await painted(inOne(cell.source), cell.cell_type === 'code' ? language : '')))
      out.append(code)
      for (const o of (Array.isArray(cell.outputs) ? cell.outputs : []).slice(0, 50)) {
        const shown = await output(o)
        if (shown) out.append(el('section', { class: 'cell' }, el('span', { class: 'cell-count muted small num' }, Number.isInteger(o.execution_count) ? `Out [${o.execution_count}]` : ''), shown))
      }
    }
    box.replaceChildren(out)
    if (book.cells.length > 500) box.append(quiet(`Only the first 500 of ${book.cells.length} cells are shown.`))
  }
  async function output(o) {
    const plain = text => el('pre', { class: 'out' }, text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').slice(0, 200000))
    if (o.output_type === 'stream') return plain(inOne(o.text))
    if (o.output_type === 'error') { const p = plain(inOne(o.traceback?.join?.('\n')) || `${o.ename}: ${o.evalue}`); p.classList.add('wrong'); return p }
    const data = o.data ?? {}
    for (const type of ['image/png', 'image/jpeg', 'image/gif', 'image/webp']) {
      if (!data[type]) continue
      const text = inOne(data[type]).replace(/\s/g, '')
      if (/^[A-Za-z0-9+/=]+$/.test(text)) return el('img', { src: `data:${type};base64,${text}`, alt: inOne(data['text/plain']) || 'Picture' })
    }
    // As an image a drawing cannot run anything.
    if (data['image/svg+xml']) return el('img', { src: await pictureFrom(new TextEncoder().encode(inOne(data['image/svg+xml'])), 'image/svg+xml'), alt: 'Drawing' })
    if (data['text/html']) {
      const table = tableOf(inOne(data['text/html']))
      if (table) return table
    }
    const text = inOne(data['text/plain']) || (data['application/json'] ? JSON.stringify(data['application/json'], null, 2) : '')
    return text ? plain(text) : null
  }
  // The first table of an HTML text, with only its words.
  function tableOf(html) {
    const table = new DOMParser().parseFromString(html, 'text/html').querySelector('table')
    if (!table) return null
    return el('div', { class: 'grid-box' }, el('table', { class: 'grid-table' }, ...[...table.rows].slice(0, 1000).map(r => el('tr', {}, ...[...r.cells].slice(0, 100).map(c => el(c.localName === 'th' ? 'th' : 'td', {}, c.textContent.trim()))))))
  }
  async function painted(text, language) {
    try {
      await ichorEdit.library()
      const make = ichorCode.languages[{ python3: 'python', ipython: 'python', js: 'javascript', bash: 'shell' }[language] ?? language.toLowerCase()]
      if (!make || text.length > 50000) return [text]
      const out = []
      ichorCode.highlightCode(text, make().language.parser.parse(text), ichorEdit.colors(), (part, css) => out.push(css ? el('span', { class: css }, part) : part), () => out.push('\n'))
      return out
    } catch { return [text] }
  }

  // --- Rich text ---

  // RTF is a row of control words. Only text, paragraphs, and bold, italic and underlined words are taken over.
  views.rich = async (box, { src, size }) => {
    const bytes = await bytesOf(box, src, { size, free: 8 * MB, most: 32 * MB })
    const text = new TextDecoder('latin1').decode(bytes)
    if (!text.startsWith('{\\rtf')) throw Error('This is not a readable RTF file.')
    const page = text.match(/\\ansicpg(\d+)/)?.[1]
    let decoder
    try { decoder = new TextDecoder(page && page !== '1252' ? 'windows-' + page : 'windows-1252') } catch { decoder = new TextDecoder('windows-1252') }
    const SKIP = /^(fonttbl|colortbl|stylesheet|info|pict|object|header|footer|headerl|headerr|footerl|footerr|generator|themedata|datastore|listtable|listoverridetable|rsidtbl|xmlnstbl|fldinst|latentstyles|colorschememapping|filetbl|revtbl|pgdsctbl)$/
    const SIGNS = { par: '\n', line: '\n', tab: '\t', cell: '\t', row: '\n', emdash: '—', endash: '–', bullet: '•', lquote: '‘', rquote: '’', ldblquote: '“', rdblquote: '”', emspace: ' ', enspace: ' ', '~': '\u00a0', _: '-', '-': '' }
    const root = el('div', { class: 'document' })
    let pages = 1, sheet = el('div', { class: 'sheet-page' }), line = el('p'), state = { skip: false, b: false, i: false, ul: false, uc: 1, fs: 24 }, drop = 0, codes = []
    const stack = []
    sheet.append(line)
    root.append(sheet)
    const put = words => {
      if (state.skip || !words) return
      for (const [n, part] of words.split('\n').entries()) {
        if (n) { line = el('p'); sheet.append(line) }
        if (!part) continue
        const css = [state.b && 'font-weight: 600', state.i && 'font-style: italic', state.ul && 'text-decoration: underline', state.fs !== 24 && `font-size: ${Math.min(Math.max(state.fs / 24, .6), 3)}em`].filter(Boolean).join('; ')
        line.append(css ? el('span', { style: css }, part) : part)
      }
    }
    const flush = () => { if (codes.length) { put(decoder.decode(new Uint8Array(codes))); codes = [] } }
    const token = /\\'([0-9a-fA-F]{2})|\\([a-zA-Z]+)(-?\d+)? ?|\\([^a-zA-Z])|([{}])|([^\\{}\r\n]+)/g
    for (let m; (m = token.exec(text));) {
      if (m[1]) { if (drop) drop--; else codes.push(parseInt(m[1], 16)); continue }
      if (m[6]) {
        const words = drop ? m[6].slice(drop) : m[6]
        drop = Math.max(0, drop - m[6].length)
        for (let i = 0; i < words.length; i++) codes.push(words.charCodeAt(i))
        continue
      }
      flush()
      if (m[5] === '{') { stack.push({ ...state }); if (stack.length > 1000) throw Error('This RTF file is too deep to show.') }
      else if (m[5] === '}') { state = stack.pop() ?? state; drop = 0 }
      else if (m[4]) { if (m[4] === '*') state.skip = true; else put('\\{}'.includes(m[4]) ? m[4] : SIGNS[m[4]] ?? '') }
      else {
        const word = m[2], n = m[3] === undefined ? null : Number(m[3])
        if (SKIP.test(word)) state.skip = true
        else if (word === 'bin') token.lastIndex += Math.max(0, n ?? 0)
        else if (word === 'u') { put(String.fromCharCode(n < 0 ? n + 65536 : n)); drop = state.uc }
        else if (word === 'uc') state.uc = Math.min(n ?? 1, 10)
        else if (word === 'b' || word === 'i' || word === 'ul') state[word] = n !== 0
        else if (word === 'ulnone') state.ul = false
        else if (word === 'fs') state.fs = n || 24
        else if (word === 'plain') Object.assign(state, { b: false, i: false, ul: false, fs: 24 })
        else if (word === 'page' || (word === 'pagebb' && n !== 0 && sheet.textContent)) {
          if (!state.skip) { if (++pages > 500) break; sheet = el('div', { class: 'sheet-page' }, line = el('p')); root.append(sheet) }
        }
        else if (word in SIGNS) put(SIGNS[word])
      }
    }
    flush()
    box.replaceChildren(root)
    if (pages > 500) box.append(quiet('Only the first 500 pages are shown.'))
  }

  // --- Photos that a browser does not know ---

  views.photo = async (box, { src, name, size }) => {
    const bytes = await bytesOf(box, src, { size, free: 50 * MB, most: 128 * MB })
    let url = null
    if (/\.tiff?$/i.test(name)) url = await tiff(bytes)
    else url = await heic(bytes)
    const tools = el('div', { class: 'line' }, ...[['picture.fit', 'Fit', 0], ['picture.full', '100%', 1], ['picture.larger', 'Larger', 1.5], ['picture.smaller', 'Smaller', 0.5]].map(([c, words, by]) => el('button', { c, class: 'btn ghost', onclick: e => ichorZoom(e.currentTarget, by) }, words)), el('span', { class: 'muted small num', role: 'status' }))
    box.replaceChildren(el('div', { class: 'picture' }, tools, el('div', { class: 'picture-box' }, el('img', { src: url, alt: name }))))
  }
  const board = (w, h) => { const c = el('canvas'); c.width = w; c.height = h; return c }
  // Safari reads HEIC itself. Everywhere else the decoder is only loaded for such a photo.
  async function heic(bytes) {
    const own = new Image()
    own.src = await new Promise(done => { const r = new FileReader(); r.onload = () => done(r.result); r.readAsDataURL(new Blob([bytes], { type: 'image/heic' })) })
    try { await own.decode(); return own.src } catch { /* The browser cannot read it. */ }
    const worker = new Worker('/web/heif-1.23.7/worker.js', { type: 'module' })
    try {
      const { picture, error } = await new Promise((done, bad) => {
        worker.onmessage = e => done(e.data)
        worker.onerror = () => bad(Error('This photo cannot be read here. Download it.'))
        worker.postMessage(bytes)
      })
      if (error) throw Error(error)
      const c = board(picture.width, picture.height)
      c.getContext('2d').putImageData(picture, 0, 0)
      return c.toDataURL('image/png')
    } finally { worker.terminate() }
  }
  // The first picture of a TIFF: plain, PackBits, LZW and Deflate, gray, palette, RGB and CMYK with 1 to 16 bits.
  async function tiff(bytes) {
    const bad = why => Error(why ?? 'This TIFF is damaged or of a kind that Ichor cannot read.')
    const view = new DataView(bytes.buffer), little = view.getUint16(0) === 0x4949
    if (bytes.length < 16 || view.getUint16(2, little) !== 42) throw bad()
    const at = view.getUint32(4, little)
    if (at + 2 > bytes.length) throw bad()
    const tags = new Map(), count = view.getUint16(at, little)
    const needed = new Set([256, 257, 258, 259, 262, 273, 277, 278, 279, 284, 317, 320, 322, 323, 324, 325, 338])
    let entries = 0
    if (count > 500 || at + 2 + count * 12 > bytes.length) throw bad()
    for (let i = 0; i < count; i++) {
      const e = at + 2 + i * 12, type = view.getUint16(e + 2, little), n = view.getUint32(e + 4, little), wide = { 1: 1, 3: 2, 4: 4 }[type]
      const tag = view.getUint16(e, little)
      if (!wide || !needed.has(tag)) continue
      entries += n
      if (entries > 1_000_000 || tags.has(tag)) throw bad()
      const from = n * wide > 4 ? view.getUint32(e + 8, little) : e + 8
      if (from + n * wide > bytes.length) throw bad()
      tags.set(tag, Array.from({ length: n }, (_, k) => wide === 1 ? view.getUint8(from + k) : wide === 2 ? view.getUint16(from + k * 2, little) : view.getUint32(from + k * 4, little)))
    }
    const one = (tag, usual) => tags.get(tag)?.[0] ?? usual
    const w = one(256, 0), h = one(257, 0), depth = one(258, 1), press = one(259, 1), kind = one(262, 1), samples = one(277, 1), predictor = one(317, 1), planes = one(284, 1)
    if (!(w > 0 && h > 0) || w > 16384 || h > 16384 || w * h > 32e6) throw bad('Ichor shows pictures of up to 32 megapixels. Download this one.')
    if (![1, 2, 4, 8, 16].includes(depth) || planes !== 1 || !samples || samples > 8 || ![0, 1, 2, 3, 5].includes(kind)) throw bad()
    const tiled = tags.has(322), tw = tiled ? one(322) : w, th = tiled ? one(323) : Math.min(one(278, h), h)
    const starts = tags.get(tiled ? 324 : 273), sizes = tags.get(tiled ? 325 : 279)
    if (!starts || !sizes || !(tw > 0 && th > 0) || tw * th > 64e6) throw bad()
    const rowBytes = Math.ceil(tw * samples * depth / 8), most = rowBytes * th
    const across = Math.ceil(w / tw), tiles = across * Math.ceil(h / th)
    if (tiles !== starts.length || tiles !== sizes.length || most * tiles > 256 * MB) throw bad()
    const out = new Uint8ClampedArray(w * h * 4), palette = tags.get(320)
    for (const [n, start] of starts.entries()) {
      const left = (n % across) * tw, top = Math.floor(n / across) * th
      if (top >= h) break
      if (!sizes[n] || start + sizes[n] > bytes.length) throw bad()
      const raw = bytes.subarray(start, start + sizes[n])
      const data = press === 1 ? raw : press === 32773 ? packBits(raw, most) : press === 5 ? lzw(raw, most) : press === 8 || press === 32946 ? await inflate(raw, most, 'deflate') : null
      if (!data) throw bad('This TIFF is packed in a way that Ichor cannot read.')
      const wide = depth === 16 ? 2 : 1
      const value = (row, i) => {
        const p = row * rowBytes
        if (depth === 8) return data[p + i] ?? 0
        if (depth === 16) return data[p + i * 2 + (little ? 1 : 0)] ?? 0
        const bit = i * depth
        return ((data[p + (bit >> 3)] ?? 0) >> (8 - depth - (bit & 7))) & ((1 << depth) - 1)
      }
      if (predictor === 2 && depth >= 8) {
        for (let y = 0; y < th; y++) for (let i = samples; i < tw * samples; i++) {
          const p = y * rowBytes + i * wide, q = p - samples * wide
          if (wide === 1) data[p] = data[p] + data[q]
          else { const hi = little ? 1 : 0, lo = 1 - hi, sum = (data[p + hi] << 8 | data[p + lo]) + (data[q + hi] << 8 | data[q + lo]); data[p + hi] = sum >> 8; data[p + lo] = sum }
        }
      }
      const top8 = depth < 8 ? 255 / ((1 << depth) - 1) : 1
      for (let y = 0; y < th && top + y < h; y++) for (let x = 0; x < tw && left + x < w; x++) {
        const to = ((top + y) * w + left + x) * 4, i = x * samples, a = value(y, i)
        let r = a, g = a, b = a, o = 255
        if (kind === 3) { const n = 1 << depth; r = (palette?.[a] ?? 0) >> 8; g = (palette?.[n + a] ?? 0) >> 8; b = (palette?.[2 * n + a] ?? 0) >> 8 }
        else if (kind === 2) { g = value(y, i + 1); b = value(y, i + 2); if (samples > 3) o = value(y, i + 3) }
        else if (kind === 5) { const k = 255 - value(y, i + 3); r = (255 - a) * k / 255; g = (255 - value(y, i + 1)) * k / 255; b = (255 - value(y, i + 2)) * k / 255 }
        else { r = g = b = kind === 0 ? 255 - a * top8 : a * top8 }
        out[to] = r; out[to + 1] = g; out[to + 2] = b; out[to + 3] = o
      }
    }
    const c = board(w, h)
    c.getContext('2d').putImageData(new ImageData(out, w, h), 0, 0)
    return c.toDataURL('image/png')
  }
  function packBits(raw, most) {
    const out = new Uint8Array(most)
    let to = 0
    for (let i = 0; i < raw.length && to < most;) {
      const n = raw[i++] << 24 >> 24
      if (n >= 0) { out.set(raw.subarray(i, i + Math.min(n + 1, most - to)), to); i += n + 1; to += n + 1 } else if (n !== -128) { out.fill(raw[i++], to, to + 1 - n); to += 1 - n }
    }
    return out
  }
  function lzw(raw, most) {
    const out = new Uint8Array(most), from = new Int32Array(4097), len = new Int32Array(4097)
    let to = 0, bits = 9, next = 258, bit = 0, last = -1, lastLen = 0
    while (to < most && bit + bits <= raw.length * 8) {
      const p = bit >> 3, code = (((raw[p] << 16) | ((raw[p + 1] ?? 0) << 8) | (raw[p + 2] ?? 0)) >> (24 - bits - (bit & 7))) & ((1 << bits) - 1)
      bit += bits
      if (code === 257) break
      if (code === 256) { bits = 9; next = 258; last = -1; continue }
      const start = to
      if (code < 256) out[to++] = code
      else {
        const known = code < next, n = known ? len[code] : lastLen + 1, src = known ? from[code] : last
        if ((!known && (code !== next || last < 0)) || n <= 0) throw Error('This TIFF is damaged.')
        for (let k = 0; k < n && to < most; k++) out[to++] = out[src + k]
      }
      if (last >= 0 && next < 4096) { from[next] = last; len[next] = lastLen + 1; next++ }
      if (next === 511 || next === 1023 || next === 2047) bits = next === 511 ? 10 : next === 1023 ? 11 : 12
      last = start
      lastLen = to - start
    }
    return out
  }
  // Unpacks at most `most` bytes.
  async function inflate(raw, most, how) {
    const reader = new Blob([raw]).stream().pipeThrough(new DecompressionStream(how)).getReader(), parts = []
    let have = 0
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      have += value.length
      parts.push(value)
      if (have > most) { reader.cancel().catch(() => {}); throw Error('A part of this file is too large when it is unpacked.') }
    }
    return new Uint8Array(await new Blob(parts).arrayBuffer())
  }

  // --- Long files ---

  views.long = async (box, { src, name }) => {
    box.classList.add('whole')
    const size = await sizeOf(src)
    const bytes = await bytesOf(box, src + '&source=1', { size, free: 50 * MB, most: 256 * 1024 * 1024 })
    if (bytes.subarray(0, 512).includes(0)) throw Error('This file is not text.')
    const about = el('p', { class: 'muted small' }, `${sizeText(bytes.length)}. Files of this size are only for reading.`)
    const part = el('div', { class: 'code editor-form' })
    // Many short lines cost more in the editor's index than the text itself.
    let lines = 1
    const small = bytes.length <= 64 * 1024 * 1024
    if (small) for (let i = bytes.indexOf(10); i >= 0 && lines <= 500000; i = bytes.indexOf(10, i + 1)) lines++
    if (small && lines <= 500000) {
      box.replaceChildren(about, part)
      await ichorEdit.show(part, new TextDecoder().decode(bytes), name)
      return
    }
    box.replaceChildren(about, part)
    const lib = await ichorEdit.library(), language = lib.languages[ichorEdit.languageOf(name, '')]?.()
    longLines(part, bytes, language?.language?.parser ?? language?.parser)
  }
  // Only the places of the lines are kept beside the bytes, and only the lines in view are turned into text.
  function longLines(part, bytes, parser) {
    const ROW = 20, MOST_ROWS = 5_000_000, HIGHEST = 30_000_000
    let starts = new Uint32Array(1 << 20), count = 1
    for (let i = bytes.indexOf(10); i >= 0 && count < MOST_ROWS; i = bytes.indexOf(10, i + 1)) {
      if (count === starts.length) { const more = new Uint32Array(starts.length * 2); more.set(starts); starts = more }
      starts[count++] = i + 1
    }
    const high = Math.min(count * ROW, HIGHEST), colors = ichorEdit.colors()
    const real = () => Math.max(0, count * ROW - view.clientHeight)
    const scale = () => real() / Math.max(1, high - view.clientHeight) || 1
    const body = el('div', { class: 'long-body', style: `height: ${high}px` }), view = el('div', { class: 'long-box', tabindex: '0', 'aria-label': 'Text' }, body), decoder = new TextDecoder()
    const wrap = el('button', { c: 'long.wrap', class: 'btn ghost', 'aria-pressed': 'false', onclick: e => { const on = view.classList.toggle('wraps'); e.currentTarget.setAttribute('aria-pressed', on); first = -1; draw() } }, 'Wrap')
    const line = el('input', { c: 'long.line', name: 'line-number', inputmode: 'numeric', 'aria-label': 'Go to line', placeholder: 'Go to line' })
    line.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); view.scrollTop = Math.floor((Math.min(Math.max(Number(line.value) || 1, 1), count) - 1) * ROW / scale()) } })
    let first = -1
    const draw = () => {
      const from = Math.max(0, Math.floor(Math.min(view.scrollTop * scale(), real()) / ROW))
      if (from === first) return
      first = from
      const rows = []
      for (let i = from; i < Math.min(count, from + Math.ceil(view.clientHeight / ROW) + 4); i++) {
        const end = i + 1 < count ? starts[i + 1] - 1 : (count === MOST_ROWS ? bytes.indexOf(10, starts[i]) : -1)
        const text = decoder.decode(bytes.subarray(starts[i], Math.min(end < 0 ? bytes.length : end, starts[i] + 4000)))
        const code = el('code')
        if (parser) ichorCode.highlightCode(text, parser.parse(text), colors, (part, css) => code.append(css ? el('span', { class: css }, part) : part), () => {})
        else code.textContent = text
        rows.push(el('div', { class: 'long-row' }, el('span', { class: 'num' }, String(i + 1)), code))
      }
      const layer = el('div', { class: 'long-layer', style: `top: ${Math.min(view.scrollTop, high - rows.length * ROW)}px` }, ...rows)
      body.replaceChildren(layer)
    }
    view.addEventListener('scroll', () => requestAnimationFrame(draw), { passive: true })
    new ResizeObserver(() => { first = -1; draw() }).observe(view)
    part.append(view, el('div', { class: 'form-foot editor-foot' }, el('span', { class: 'muted num' }, `${count.toLocaleString('en')} lines`), line, wrap))
    draw()
  }

  // --- PDF ---

  const PDF = '/web/pdf-6.5.438/'
  let pdfjs
  const loadPdf = async () => {
    pdfjs ??= await import(`/web/pdf-6.5.438/pdf.js`).then(lib => { lib.GlobalWorkerOptions.workerSrc = `/web/pdf-6.5.438/worker.js`; return lib })
    return pdfjs
  }
  views.pdf = async (box, { src, size }) => {
    box.classList.add('whole')
    const lib = await loadPdf(), bytes = await bytesOf(box, src, { size, free: 50 * MB, most: 256 * MB })
    // Scripts in a PDF never run: pdf.js needs another file for that, which Ichor does not have.
    const open = async password => {
      const task = lib.getDocument({ data: bytes.slice(), password, isEvalSupported: false, enableXfa: false, wasmUrl: PDF, standardFontDataUrl: PDF, cMapUrl: PDF, cMapPacked: true })
      try { return await task.promise } catch (e) { await task.destroy(); throw e }
    }
    let doc
    try { doc = await open() } catch (e) {
      if (e.name !== 'PasswordException') throw Error('This PDF is damaged or cannot be read.')
      doc = await askPassword(box, async words => { try { return await open(words) } catch (problem) { if (problem.name === 'PasswordException') return null; throw problem } })
    }
    if (doc.numPages > 2000) {
      await doc.loadingTask.destroy()
      throw Error('Ichor shows PDFs with up to 2,000 pages. Open this one by itself.')
    }
    const sizes = [], room = el('div', { class: 'pdf-pages' }), scroller = el('div', { class: 'pdf-box', tabindex: '0', 'aria-label': 'Pages' }, room)
    const first = await doc.getPage(1), usual = first.getViewport({ scale: 1 })
    for (let i = 0; i < doc.numPages; i++) sizes.push({ w: usual.width, h: usual.height })
    let zoom = 0, scale = 1, found = [], at = 0, words = []
    const sheets = sizes.map((_, i) => el('div', { class: 'pdf-page', 'data-page': i + 1 }))
    room.append(...sheets)
    const page = el('span', { class: 'muted small num', role: 'status' })
    const now = () => {
      if (scroller.scrollTop <= 0) return 0
      if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1) return sheets.length - 1
      const mid = scroller.scrollTop + scroller.clientHeight / 2
      const i = sheets.findIndex(s => s.offsetTop + s.offsetHeight > mid)
      return i < 0 ? sheets.length - 1 : i
    }
    const tell = () => { page.textContent = `Page ${now() + 1} of ${doc.numPages}, ${Math.round(scale * 100)}%` }
    const fit = () => Math.max(.1, (scroller.clientWidth - 24) / Math.max(...sizes.slice(0, 50).map(s => s.w)))
    let laid = false
    function lay() {
      const i = laid ? now() : 0, part = sheets[i].offsetHeight ? (scroller.scrollTop - sheets[i].offsetTop) / sheets[i].offsetHeight : 0
      scale = zoom || Math.min(fit(), 3)
      for (const [k, s] of sheets.entries()) { s.style.width = sizes[k].w * scale + 'px'; s.style.height = sizes[k].h * scale + 'px'; s.dataset.drawn = '' }
      scroller.scrollTop = laid ? sheets[i].offsetTop + part * sheets[i].offsetHeight : 0
      laid = true
      draw()
    }
    async function drawPage(i) {
      const sheet = sheets[i], mark = String(scale)
      if (sheet.dataset.drawn === mark) return
      sheet.dataset.drawn = mark
      const p = await doc.getPage(i + 1), own = p.getViewport({ scale: 1 })
      if (own.width !== sizes[i].w || own.height !== sizes[i].h) { sizes[i] = { w: own.width, h: own.height }; sheet.style.width = own.width * scale + 'px'; sheet.style.height = own.height * scale + 'px' }
      const view = p.getViewport({ scale }), dense = Math.min(devicePixelRatio || 1, 2, Math.sqrt(16e6 / (view.width * view.height)))
      const c = board(Math.floor(view.width * dense), Math.floor(view.height * dense))
      try { await p.render({ canvas: c, viewport: view, transform: [dense, 0, 0, dense, 0, 0] }).promise } catch { return }
      if (sheet.dataset.drawn !== mark || !sheet.isConnected) return
      const layer = el('div', { class: 'textLayer' })
      layer.style.setProperty('--scale-factor', scale)
      layer.style.setProperty('--total-scale-factor', scale)
      sheet.replaceChildren(c, layer)
      const text = new lib.TextLayer({ textContentSource: p.streamTextContent(), container: layer, viewport: view })
      await text.render()
      const annotations = await p.getAnnotations()
      // A new zoom or search may have replaced the page while its text was being laid out.
      if (!layer.isConnected || sheet.dataset.drawn !== mark) return
      marks(i, text)
      for (const a of annotations) {
        if (a.subtype !== 'Link' || !(a.url || a.dest)) continue
        const [x1, y1] = view.convertToViewportPoint(a.rect[0], a.rect[1]), [x2, y2] = view.convertToViewportPoint(a.rect[2], a.rect[3]), place = `left: ${Math.min(x1, x2)}px; top: ${Math.min(y1, y2)}px; width: ${Math.abs(x2 - x1)}px; height: ${Math.abs(y2 - y1)}px`
        // Only addresses of the web, in a tab of their own.
        if (a.url && /^https?:\/\//i.test(a.url)) sheet.append(el('a', { c: 'pdf.link', class: 'pdf-link', style: place, href: a.url, target: '_blank', rel: 'noopener noreferrer', title: a.url, 'aria-label': a.url }))
        else if (a.dest) sheet.append(el('button', { c: 'pdf.jump', class: 'pdf-link', style: place, 'aria-label': 'Go to the place in this file', onclick: async () => {
          const dest = typeof a.dest === 'string' ? await doc.getDestination(a.dest) : a.dest
          if (dest) go(typeof dest[0] === 'object' ? await doc.getPageIndex(dest[0]) : dest[0])
        } }))
      }
    }
    function marks(i, text) {
      for (const m of found) {
        if (m.page !== i) continue
        const node = text.textDivs[m.item]?.firstChild
        if (!node || node.nodeType !== 3) continue
        const range = new Range()
        range.setStart(node, Math.min(m.from, node.length))
        range.setEnd(node, Math.min(m.to, node.length))
        m.range = range
      }
      paint()
    }
    function paint() {
      if (!window.CSS?.highlights) return
      const all = found.map(m => m.range).filter(r => r?.startContainer.isConnected)
      CSS.highlights.set('ichor-found', new Highlight(...all))
      CSS.highlights.set('ichor-found-now', new Highlight(...(found[at]?.range ? [found[at].range] : [])))
    }
    let planned = false
    function draw() {
      if (planned) return
      planned = true
      requestAnimationFrame(() => {
        planned = false
        if (!scroller.isConnected) return
        const top = scroller.scrollTop - scroller.clientHeight, end = scroller.scrollTop + 2 * scroller.clientHeight
        for (const [i, s] of sheets.entries()) {
          if (s.offsetTop + s.offsetHeight >= top && s.offsetTop <= end) drawPage(i).catch(() => {
            if (s.isConnected && !s.childElementCount) s.append(quiet('This page could not be drawn.', true))
          })
          // Pages that are far away give their memory back.
          else if (s.dataset.drawn && (s.offsetTop + s.offsetHeight < top - 4000 || s.offsetTop > end + 4000)) { s.replaceChildren(); s.dataset.drawn = '' }
        }
        tell()
      })
    }
    const go = i => { scroller.scrollTop = sheets[Math.min(Math.max(i, 0), sheets.length - 1)].offsetTop - 6 }
    const zoomTo = z => { zoom = z && Math.min(Math.max(z, .25), 3); lay() }
    const button = (c, sign, words, run) => el('button', { c, class: 'btn ghost', title: words, 'aria-label': words, onclick: run }, sign)
    const root = el('div', { class: 'pdf' })
    root.findIn = () => {
      root.querySelector('.file-find-bar')?.remove()
      let turn = 0
      const bar = ichorEdit.findBar({
        find: text => { search(text, ++turn); return [found.length ? at + 1 : 0, found.length] },
        go: step => { if (found.length) { at = (at + step + found.length) % found.length; show() } return [found.length ? at + 1 : 0, found.length] },
        stop: () => { turn++; found = []; paint(); bar.remove() },
      })
      const search = async (text, mine) => {
        const want = text.toLowerCase(), hits = []
        if (want) for (let i = 0; i < doc.numPages && hits.length < 5000; i++) {
          words[i] ??= (await (await doc.getPage(i + 1)).getTextContent()).items.map(x => x.str ?? '')
          if (mine !== turn) return
          for (const [n, t] of words[i].entries()) for (let k = t.toLowerCase().indexOf(want); k >= 0; k = t.toLowerCase().indexOf(want, k + want.length)) hits.push({ page: i, item: n, from: k, to: k + want.length })
        }
        if (mine !== turn) return
        found = hits
        at = Math.max(0, found.findIndex(m => m.page >= now()))
        bar.querySelector('[role=status]').textContent = !want ? '' : found.length ? `${at + 1} of ${found.length}` : 'Nothing found'
        for (const s of sheets) s.dataset.drawn = ''
        show()
      }
      const show = () => {
        const m = found[at]
        if (m) {
          if (m.range?.startContainer.isConnected) {
            const r = m.range.getBoundingClientRect()
            scroller.scrollTop += r.top - scroller.getBoundingClientRect().top - scroller.clientHeight / 4
          } else go(m.page)
        }
        draw()
        paint()
      }
      root.prepend(bar)
      bar.start()
    }
    root.append(el('div', { class: 'line pdf-tools' }, button('pdf.before', '↑', 'Page before', () => go(now() - 1)), button('pdf.next', '↓', 'Next page', () => go(now() + 1)), page, el('span', { class: 'grow' }),
      button('pdf.find', 'Find', 'Find in the PDF', root.findIn), button('pdf.smaller', '−', 'Smaller', () => zoomTo(scale / 1.25)), button('pdf.larger', '+', 'Larger', () => zoomTo(scale * 1.25)), button('pdf.width', 'Fit', 'Fit the width', () => zoomTo(0)),
      el('a', { c: 'files.alone', class: 'btn ghost', href: src, target: '_blank', rel: 'noopener', title: 'Open by itself' }, 'Alone')), scroller)
    box.replaceChildren(root)
    let width = 0
    const size2 = new ResizeObserver(() => { if (!scroller.isConnected) { size2.disconnect(); doc.loadingTask.destroy(); return } if (!zoom && scroller.clientWidth !== width) { width = scroller.clientWidth; lay() } else draw() })
    size2.observe(scroller)
    scroller.addEventListener('scroll', draw, { passive: true })
    scroller.addEventListener('wheel', e => { if (e.ctrlKey) { e.preventDefault(); zoomTo(scale * Math.exp(-e.deltaY / 300)) } }, { passive: false })
    lay()
  }

  // --- Zoom of pictures with the wheel, two fingers, and moving a large one ---

  document.addEventListener('load', e => {
    const image = e.target
    if (image.matches?.('.picture-box > img') && image.naturalWidth * image.naturalHeight > 32e6) {
      image.closest('.picture').replaceChildren(quiet('Ichor shows pictures of up to 32 megapixels. Download this one.', true))
    }
  }, true)

  // The point under the pointer stays where it is.
  function zoomAt(frame, by, x, y) {
    const img = frame.querySelector('img')
    if (!img?.naturalWidth) return
    const was = img.getBoundingClientRect(), rx = (x - was.left) / was.width, ry = (y - was.top) / was.height
    ichorZoom(img, by)
    const now = img.getBoundingClientRect()
    frame.scrollLeft += now.left + rx * now.width - x
    frame.scrollTop += now.top + ry * now.height - y
  }
  document.addEventListener('wheel', e => {
    const frame = e.target.closest?.('.picture .picture-box')
    // A turn of the wheel zooms, and with Shift it moves to the side as everywhere.
    if (!frame || e.shiftKey) return
    e.preventDefault()
    zoomAt(frame, Math.exp(-Math.max(-60, Math.min(60, e.deltaY)) / (e.ctrlKey ? 60 : 300)), e.clientX, e.clientY)
  }, { passive: false })
  const fingers = new Map()
  let apart = 0
  document.addEventListener('pointerdown', e => {
    const frame = e.target.closest?.('.picture .picture-box')
    if (!frame || e.button) return
    e.preventDefault()
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY, frame })
    apart = 0
  })
  document.addEventListener('dragstart', e => { if (e.target.closest?.('.picture-box')) e.preventDefault() })
  addEventListener('pointermove', e => {
    const f = fingers.get(e.pointerId)
    if (!f) return
    if (fingers.size === 1) { f.frame.scrollLeft -= e.clientX - f.x; f.frame.scrollTop -= e.clientY - f.y }
    f.x = e.clientX
    f.y = e.clientY
    if (fingers.size !== 2) return
    const [a, b] = [...fingers.values()], now = Math.hypot(a.x - b.x, a.y - b.y)
    if (apart > 0 && now > 0) zoomAt(f.frame, now / apart, (a.x + b.x) / 2, (a.y + b.y) / 2)
    apart = now
  })
  for (const over of ['pointerup', 'pointercancel']) addEventListener(over, e => { fingers.delete(e.pointerId); apart = 0 })

  // --- Where each kind starts ---

  window.ichorView = async box => {
    if (box.dataset.ready) return
    box.dataset.ready = '1'
    const { viewer, src, name, size } = box.dataset
    try {
      if (viewer === 'office' || viewer === 'book') await script('office.js')
      await (views[viewer] ?? ichor.viewers[viewer])(box, { src, name, size: Number(size) })
    } catch (e) {
      console.info(e)
      box.replaceChildren(el('div', { class: 'empty' }, el('b', {}, 'This cannot be shown'), el('p', {}, e.message || 'The file cannot be read.')))
    }
  }
  ichor.viewers = {}
  ichor.readHeic = heic
  ichor.viewing = { bytesOf, askPassword, pictureFrom, typeOf, inflate, grid, quiet, sizeText, board }
}
