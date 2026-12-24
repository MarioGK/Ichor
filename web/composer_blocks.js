'use strict'
// What the editor offers besides writing: the language of a code block, the text of a file in the message, the text of a
// skill for editing, and files that somebody drags from the panel.
{
  const { form: composer, field, say, post } = ichor.composer
  const byId = id => document.getElementById(id)
  const changed = area => { if (area.localName === 'textarea') area.dispatchEvent(new Event('input', { bubbles: true })) }
  const LANGUAGES = 'Bash sh, Blood blood, C c, C++ cpp, C# csharp, Clojure clojure, CMake cmake, CSS css, CSV csv, Dart dart, Diff diff, Dockerfile dockerfile, Elixir elixir, Elm elm, Erlang erlang, F# fsharp, Fish fish, Go go, GraphQL graphql, Haskell haskell, HCL hcl, HTML html, INI ini, Java java, JavaScript js, JSON json, JSX jsx, Julia julia, Kotlin kotlin, LaTeX latex, Lua lua, Makefile makefile, Markdown md, Mermaid mermaid, Nix nix, Objective-C objc, OCaml ocaml, Perl perl, PHP php, Plain text text, PowerShell powershell, Protobuf proto, Python py, R r, Ruby rb, Rust rs, Scala scala, SCSS scss, SQL sql, Svelte svelte, Swift swift, TOML toml, TSX tsx, TypeScript ts, Vue vue, XML xml, YAML yaml, Zig zig, Zsh zsh'
    .split(', ').map(x => { const cut = x.lastIndexOf(' '); return [x.slice(0, cut), x.slice(cut + 1)] })

  // --- The language of a code block ---

  const box = document.createElement('div')
  box.id = 'languages'
  box.className = 'menu languages'
  box.popover = 'auto'
  box.innerHTML = '<input type="search" data-c="language.search" placeholder="Search languages" aria-label="Search languages" autocomplete="off"><div class="language-list" role="listbox" aria-label="Languages"></div>'
  const search = box.firstChild, list = box.lastChild
  let at = 0, area = null
  function fill() {
    const term = search.value.trim().toLowerCase(), found = LANGUAGES.filter(([name, id]) => name.toLowerCase().includes(term) || id.startsWith(term))
    list.replaceChildren(...found.map(([name, id], i) => {
      const o = document.createElement('div')
      o.className = 'item'
      o.role = 'option'
      o.ariaSelected = `${i === 0}`
      o.dataset.c = 'language.pick'
      o.dataset.id = id
      o.textContent = name
      return o
    }))
    if (!found.length) list.textContent = 'No matching languages.'
  }
  const take = id => {
    // The rest of the line after the marks is the language.
    const line = area.value.slice(at).split('\n', 1)[0], cut = line.match(/^[\s>]*(`{3,}|~{3,})[ \t]*/)[0].length
    box.hidePopover()
    area.setRangeText(id, at + cut, at + line.length, 'end')
    area.focus()
  }
  search.oninput = fill
  search.onkeydown = e => {
    const all = [...list.children], on = all.findIndex(o => o.ariaSelected === 'true')
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const next = all[(on + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length]
      if (all[on]) all[on].ariaSelected = 'false'
      if (next) { next.ariaSelected = 'true'; next.scrollIntoView({ block: 'nearest' }) }
    } else if (e.key === 'Enter') { e.preventDefault(); if (all[on]?.dataset.id) take(all[on].dataset.id) }
  }
  list.onclick = e => { const o = e.target.closest('[data-id]'); if (o) take(o.dataset.id) }
  document.addEventListener('language', e => {
    area = e.target
    at = area.value.lastIndexOf('\n', e.detail.at - 1) + 1
    if (!box.isConnected) document.body.append(box)
    search.value = ''
    fill()
    box.showPopover()
    const r = e.detail.button.getBoundingClientRect()
    box.style.cssText = `position-area: none; margin: 0; inset: auto; top: ${Math.min(r.bottom + 4, innerHeight - 300)}px; left: ${Math.max(8, Math.min(r.right - 230, innerWidth - 240))}px`
    search.focus()
  }, true)

  // --- The text of a file or a skill ---

  const MOST = 256 * 1024
  const SECRET = /(^|\/)(\.env(\..*)?|\.netrc|\.npmrc|\.pgpass|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|secrets?(\.[\w.]+)?|.*\.(pem|key|p12|pfx|keystore))$/i
  // The text as it is at this moment. A mention alone lets the model read the file later.
  ichor.fileText = async path => {
    if (SECRET.test(path)) return say(`${path} looks like a file with secrets, so its text stays out of the message.`)
    const answer = await fetch(`/raw/t/${composer().dataset.thread}?path=${encodeURIComponent(path)}`).catch(() => null)
    if (!answer?.ok) { await answer?.text().catch(() => ''); return say(`${path} could not be read.`) }
    const bytes = new Uint8Array(await answer.arrayBuffer())
    if (bytes.length > MOST) return say(`${path} is larger than 256 KiB. Mention it, and the model reads what it needs.`)
    if (bytes.includes(0)) return say(`${path} is not a text file.`)
    const text = new TextDecoder().decode(bytes)
    const safe = await post('/composer/check', { text }).then(a => a.json()).catch(() => false)
    if (!safe) return say(`There is a key in ${path}, so its text stays out of the message.`)
    return text
  }
  ichor.skillText = async name => {
    const answer = await post('/composer/skill', { name, thread: composer()?.dataset.thread ?? '', project: composer()?.elements.project?.value ?? '' }).catch(() => null), said = answer?.ok ? await answer.json() : null
    if (!said || said.error) { say(said?.error || 'The skill could not be read. Your message did not change.'); return null }
    if (!said.file) return said.text
    const whole = (await ichor.fileText(said.file))?.replaceAll('\r\n', '\n')
    if (whole === undefined) return null
    const head = whole.startsWith('---\n') ? whole.match(/^---\n[^]*?\n---[^\n]*(\n|$)/)?.[0] : '', text = whole.slice(head?.length).trim()
    if (head === undefined || !text) { say(`The skill ${name} is cut off. Your message did not change.`); return null }
    return text
  }

  // --- Dragging files from the panel ---

  const OWN = 'application/x-ichor'
  document.addEventListener('dragstart', e => {
    const link = e.target.closest?.('#panel a[href*="path="]')
    if (!link || !composer()) return
    const to = new URL(link.href, location.href), path = to.searchParams.get('path')
    if (!path || to.searchParams.get('panel') !== 'files') return
    const kind = to.searchParams.get('mode') === 'list' ? 'folder' : 'file'
    e.dataTransfer.setData(OWN, JSON.stringify({ text: ichor.chipText({ kind, label: path.split('/').pop(), value: path }), chips: [] }))
    e.dataTransfer.effectAllowed = 'copy'
  })
  const own = e => [...e.dataTransfer?.types ?? []].includes(OWN)
  document.addEventListener('dragover', e => { if (own(e) && e.target.closest?.('#composer')) { e.preventDefault(); e.dataTransfer.dropEffect = field(composer()).dragged ? 'move' : 'copy' } }, true)
  document.addEventListener('drop', e => {
    const form = own(e) && e.target.closest?.('#composer')
    if (!form) return
    e.preventDefault()
    e.stopImmediatePropagation()
    let what
    try { what = JSON.parse(e.dataTransfer.getData(OWN)) } catch { return }
    ichor.composer.takeRecords(what.chips)
    const area = field(form), spot = document.caretPositionFromPoint?.(e.clientX, e.clientY) ?? null
    let to = spot && area.offset && area.contains(spot.offsetNode) ? area.offset(spot.offsetNode, spot.offset) : area.selectionEnd
    // Moving inside of the field takes the text away from its old place.
    const from = area.dragged
    if (from) {
      if (to >= from[0] && to <= from[1]) return
      const text = area.value.slice(...from), rest = area.value.slice(0, from[0]) + area.value.slice(from[1])
      if (to > from[1]) to -= from[1] - from[0]
      area.replace(0, area.value.length, rest.slice(0, to) + text + rest.slice(to), 'paste', [to, to + text.length])
      area.dragged = null
    } else ichor.composer.put(area, to, to, what.text)
    area.focus()
  }, true)

  // --- Dragging links of threads ---

  // The rows of the side list have their own dragging in `side.js`. Every other link of a thread, for example in the list of
  // all threads, can go to another window. There this Ichor makes a chip of it. Another Ichor cannot read the thread, so its
  // text travels along and becomes a file. It must be there when the drag starts, so a press that lasts asks for it.
  const THREAD = 'application/x-ichor-thread'
  const threadOf = e => e.target.closest?.('a[href*="/t/th_"]')
  const written = new Map()
  let press = 0
  const read = id => { if (!written.has(id)) written.set(id, fetch(`/t/${id}/transcript`).then(async a => { const text = await a.text(); written.set(id, a.ok ? text : '') }).catch(() => written.delete(id))) }
  const idOf = link => new URL(link.href).pathname.match(/th_[\w-]+/)[0]
  document.addEventListener('pointerdown', e => {
    const link = threadOf(e)
    clearTimeout(press)
    if (!link || e.pointerType !== 'mouse' || e.button) return
    // What a slow answer brought for the last drag of the same thread is there for the next one.
    const id = idOf(link)
    for (const other of written.keys()) if (other !== id) written.delete(other)
    press = setTimeout(read, 90, id)
  })
  document.addEventListener('pointerup', () => clearTimeout(press))
  document.addEventListener('dragstart', e => {
    const link = threadOf(e)
    if (!link) return
    const id = idOf(link), text = written.get(id), title = (link.querySelector('.name') ?? link).innerText.trim().split('\n')[0]
    e.dataTransfer.setData(THREAD, JSON.stringify({ from: location.origin, id, title, text: typeof text === 'string' ? text : '' }))
  })
  const thread = e => [...e.dataTransfer?.types ?? []].includes(THREAD)
  document.addEventListener('dragover', e => { if (thread(e) && e.target.closest?.('#composer')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy' } }, true)
  document.addEventListener('drop', e => {
    const form = thread(e) && e.target.closest?.('#composer')
    if (!form) return
    e.preventDefault()
    e.stopImmediatePropagation()
    let what
    try { what = JSON.parse(e.dataTransfer.getData(THREAD)) } catch { return }
    if (what.from === location.origin) ichor.chip({ kind: 'thread', label: what.title, value: what.id })
    else if (what.text) form.attachFiles([new File([what.text], `${what.title.replace(/[^\p{L}\p{N} _-]/gu, '').trim() || what.id}.txt`, { type: 'text/plain' })])
    else say('The text of that thread did not arrive in time. Drag it once more.')
    field(form).focus()
  }, true)
}
