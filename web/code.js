// The editor of the files panel. CodeMirror (`codemirror.js`, see THIRD_PARTY_NOTICES.md) takes the place of the text field
// of the form. The field stays and always has the same text, so saving works as with any form (`files.js`).
//
// Text that is not saved is kept in this browser under `ichor-draft:<place>:<path>`, with the mark of the text that it began
// with. So it survives a reload, and Ichor knows whether the file has changed since.
{
  const { el, icon, menu, say, copy, read, write, command } = ichor.parts
  let library
  const load = () => library ??= new Promise((done, bad) => {
    const script = document.createElement('script')
    script.src = `/web/codemirror.js?v=${document.body.dataset.files}`
    script.onload = () => done(ichorCode)
    script.onerror = () => { library = null; script.remove(); bad(Error('The editor could not be loaded.')) }
    document.head.append(script)
  })

  const LANGUAGES = {
    '': 'Plain text', cpp: 'C and C++', csharp: 'C#', css: 'CSS', cmake: 'CMake', dart: 'Dart', diff: 'Diff', dockerfile: 'Dockerfile', go: 'Go', haskell: 'Haskell', html: 'HTML', ini: 'INI', java: 'Java', javascript: 'JavaScript', json: 'JSON',
    kotlin: 'Kotlin', lua: 'Lua', markdown: 'Markdown', nginx: 'Nginx', perl: 'Perl', php: 'PHP', powershell: 'PowerShell', protobuf: 'Protobuf', python: 'Python', r: 'R', ruby: 'Ruby', rust: 'Rust', scala: 'Scala', shell: 'Shell', sql: 'SQL', swift: 'Swift', toml: 'TOML', typescript: 'TypeScript', xml: 'XML', yaml: 'YAML',
  }
  // Blood reads best with the colors of Rust.
  const ENDINGS = {
    cpp: 'c h cc cpp cxx hpp hh ino m mm', csharp: 'cs razor', css: 'css scss less', cmake: 'cmake', dart: 'dart', diff: 'diff patch', dockerfile: 'dockerfile containerfile', go: 'go', haskell: 'hs', html: 'html htm vue svelte', ini: 'ini conf cfg properties env editorconfig', java: 'java',
    javascript: 'js mjs cjs jsx', json: 'json jsonc json5 geojson webmanifest ipynb lock', kotlin: 'kt kts', lua: 'lua', markdown: 'md markdown mdx', perl: 'pl pm', php: 'php', powershell: 'ps1', protobuf: 'proto', python: 'py pyi', r: 'r', ruby: 'rb gemfile rakefile', rust: 'rs blood', scala: 'scala',
    shell: 'sh bash zsh fish bashrc profile makefile justfile', sql: 'sql', swift: 'swift', toml: 'toml', typescript: 'ts tsx mts cts', xml: 'xml svg xsl plist csproj', yaml: 'yml yaml',
  }
  function languageOf(path, first) {
    const name = path.split('/').pop().toLowerCase(), end = name.split('.').pop()
    for (const [id, all] of Object.entries(ENDINGS)) if (all.split(' ').includes(end)) return id
    const run = first.match(/^#!.*\b(python|node|ruby|perl|bash|sh|zsh)/)?.[1]
    return { python: 'python', node: 'javascript', ruby: 'ruby', perl: 'perl', bash: 'shell', sh: 'shell', zsh: 'shell' }[run] ?? ''
  }

  const SIZES = [12, 13, 14, 15, 16, 18, 20]
  const size = () => read('ichor-code-size', 0)
  const showSize = () => { if (size()) document.documentElement.style.setProperty('--editor-size', size() + 'px'); else document.documentElement.style.removeProperty('--editor-size') }
  showSize()
  // The choice of the look for all long lines, until somebody said something else for files with the button or Alt+Z.
  const wraps = () => read('ichor-code-wrap', null) ?? document.documentElement.dataset.wrap !== 'off'

  let now = null       // the editor that is on the page
  let kept = null      // where the cursor was before the file was loaded again
  const setups = new WeakMap()

  // --- Searching: one bar for code, for drawn Markdown and for PDF ---

  // `target` has find(text, {case, word, regex}) and go(step), which both return [number, count], replace(text, all) when
  // it can be changed, and stop().
  function findBar(target, start = '') {
    const ways = { case: false, word: false, regex: false }
    const count = el('span', { class: 'muted small num', role: 'status' })
    const tell = ([n, all]) => { count.textContent = !field.value ? '' : all ? `${n} of ${all}` : 'Nothing found'; field.classList.toggle('none', !!field.value && !all) }
    const find = () => tell(target.find(field.value, ways))
    const field = el('input', { c: 'file-find.text', 'aria-label': 'Find in this file', placeholder: 'Find', autocomplete: 'off', spellcheck: 'false', value: start })
    field.addEventListener('input', find)
    const way = (key, words, title) => target.ways && el('button', { c: 'file-find.' + key, class: 'btn ghost icon', 'aria-pressed': 'false', title, 'aria-label': title, onclick: e => { ways[key] = !ways[key]; e.currentTarget.setAttribute('aria-pressed', ways[key]); find() } }, words)
    const step = n => tell(target.go(n))
    const bar = el('div', { class: 'file-find-bar', role: 'search' },
      el('div', { class: 'find-line' }, field, count, way('case', 'Aa', 'Same capital letters'), way('word', 'ab', 'Whole words'), way('regex', '.*', 'Regular expression'),
        el('button', { c: 'file-find.before', class: 'btn ghost icon', title: 'Match before (Shift+Enter)', 'aria-label': 'Match before', onclick: () => step(-1) }, '↑'),
        el('button', { c: 'file-find.next', class: 'btn ghost icon', title: 'Next match (Enter)', 'aria-label': 'Next match', onclick: () => step(1) }, '↓'),
        el('button', { c: 'file-find.close', class: 'btn ghost icon', title: 'Close (Escape)', 'aria-label': 'Close the search', onclick: () => target.stop() }, icon('x'))))
    if (target.replace) {
      const other = el('input', { c: 'file-find.other', name: 'find-other', 'aria-label': 'Replace with', placeholder: 'Replace with', autocomplete: 'off', spellcheck: 'false' })
      const swap = all => { target.replace(other.value, all); find() }
      other.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); swap(false) } })
      bar.append(el('div', { class: 'find-line' }, other, el('button', { c: 'file-find.replace', class: 'btn', onclick: () => swap(false) }, 'Replace'), el('button', { c: 'file-find.replace-all', class: 'btn', onclick: () => swap(true) }, 'All')))
    }
    bar.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); target.stop() }
      if (e.key === 'Enter' && e.target === field) { e.preventDefault(); step(e.shiftKey ? -1 : 1) }
    })
    bar.start = () => { field.focus(); field.select(); find() }
    return bar
  }

  // Matches in the text of a drawn page. The browser marks them, and nothing in the page changes.
  function pageTarget(root, close) {
    let found = [], at = 0
    const paint = () => {
      if (!window.CSS?.highlights) return
      CSS.highlights.set('ichor-found', new Highlight(...found))
      CSS.highlights.set('ichor-found-now', new Highlight(...(found[at] ? [found[at]] : [])))
    }
    const show = () => { paint(); found[at]?.startContainer.parentElement.scrollIntoView({ block: 'center' }); return [found.length ? at + 1 : 0, found.length] }
    return {
      find(text) {
        found = []
        at = 0
        const want = text.toLowerCase()
        if (want) {
          // Words can lie in several elements, so the text of all of them is searched as one.
          const nodes = [], walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
          let all = ''
          while (walk.nextNode()) { nodes.push([all.length, walk.currentNode]); all += walk.currentNode.data }
          const low = all.toLowerCase()
          if (low.length === all.length) {
            const spot = i => { let a = 0, b = nodes.length - 1; while (a < b) { const m = (a + b + 1) >> 1; if (nodes[m][0] <= i) a = m; else b = m - 1 } return [nodes[a][1], i - nodes[a][0]] }
            for (let i = low.indexOf(want); i >= 0 && found.length < 5000; i = low.indexOf(want, i + want.length)) {
              const range = new Range(), end = spot(i + want.length - 1)
              range.setStart(...spot(i))
              range.setEnd(end[0], end[1] + 1)
              found.push(range)
            }
          }
        }
        return show()
      },
      go(step) { at = found.length ? (at + step + found.length) % found.length : 0; return show() },
      stop() { found = []; paint(); close() },
    }
  }

  function codeTarget(view, lib) {
    const all = () => {
      const out = [], q = lib.getSearchQuery(view.state)
      if (q.valid && q.search) for (const c = q.getCursor(view.state); out.length < 10000;) { const n = c.next(); if (n.done) break; out.push(n.value) }
      return out
    }
    const tell = () => { const list = all(), at = view.state.selection.main.from; return [list.findIndex(m => m.from === at) + 1, list.length] }
    let ways = {}, text = ''
    const set = replace => view.dispatch({ effects: lib.setSearchQuery.of(new lib.SearchQuery({ search: text, caseSensitive: ways.case, wholeWord: ways.word, regexp: ways.regex, literal: !ways.regex, replace })) })
    return {
      ways: true,
      find(want, how) {
        text = want
        ways = how
        set('')
        const near = all(), from = view.state.selection.main.from, hit = near.find(m => m.from >= from) ?? near[0]
        if (hit) view.dispatch({ selection: { anchor: hit.from, head: hit.to }, effects: lib.EditorView.scrollIntoView(hit.from, { y: 'center' }) })
        return tell()
      },
      go(step) { if (text) (step > 0 ? lib.findNext : lib.findPrevious)(view); return tell() },
      ...(view.state.readOnly ? {} : { replace(other, every) { set(other); (every ? lib.replaceAll : lib.replaceNext)(view) } }),
      stop() { lib.closeSearchPanel(view); view.focus() },
    }
  }

  // --- The editor ---

  // The same colors as in messages, see `kit/markdown.blood`.
  const colorsOf = ({ tags, tagHighlighter }) => tagHighlighter([
    { tag: [tags.keyword, tags.modifier, tags.operatorKeyword, tags.controlKeyword, tags.definitionKeyword, tags.moduleKeyword, tags.self], class: 't-kw' },
    { tag: [tags.string, tags.special(tags.string), tags.regexp, tags.character, tags.attributeValue], class: 't-str' }, { tag: tags.comment, class: 't-com' },
    { tag: [tags.number, tags.bool, tags.null, tags.atom, tags.constant(tags.name)], class: 't-num' }, { tag: [tags.typeName, tags.className, tags.namespace, tags.tagName], class: 't-type' },
    { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.macroName, tags.heading], class: 't-fn' }, { tag: [tags.propertyName, tags.attributeName, tags.labelName], class: 't-prop' },
    { tag: [tags.punctuation, tags.operator, tags.meta, tags.processingInstruction], class: 't-punct' }, { tag: tags.inserted, class: 't-add' }, { tag: tags.deleted, class: 't-del' },
    { tag: tags.link, class: 't-link' }, { tag: tags.strong, class: 't-strong' }, { tag: tags.emphasis, class: 't-em' },
  ])

  function makeView(lib, host, { text, path, fixed, line, to, column, label, changed, moved, save }) {
    const { EditorView, EditorState, keymap, Compartment } = lib
    const language = new Compartment(), wrap = new Compartment()
    const colors = colorsOf(lib)
    const id = languageOf(path, text.slice(0, 200))
    const speak = name => lib.languages[name] ? lib.languages[name]() : []
    const step = text.match(/^( +|\t)\S/m)?.[1] ?? '  '
    let bar
    const own = [
      { key: 'Mod-f', run: () => { find(); return true } }, { key: 'Mod-Alt-f', run: () => { find(); return true } }, { key: 'Ctrl-g', run: () => { goLine(); return true } }, { key: 'F1', run: () => { listCommands(); return true } },
      { key: 'Alt-z', run: () => { toggleWrap(); return true } }, { key: 'Mod-s', run: () => { save?.(); return true } }, { key: 'Mod-Alt-ArrowUp', run: lib.addCursorAbove }, { key: 'Mod-Alt-ArrowDown', run: lib.addCursorBelow },
    ]
    const mark = lib.Decoration.line({ class: 'cm-here' })
    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: text,
        extensions: [
          lib.Prec.highest(keymap.of(own)), lib.lineNumbers(), lib.foldGutter(), lib.highlightSpecialChars(), lib.history(), lib.drawSelection(), lib.dropCursor(), EditorState.allowMultipleSelections.of(true),
          lib.indentOnInput(), lib.indentUnit.of(step === '\t' ? '\t' : step.length > 8 ? '  ' : step), lib.syntaxHighlighting(colors), lib.bracketMatching(), lib.closeBrackets(), lib.rectangularSelection(), lib.crosshairCursor(),
          lib.highlightActiveLine(), lib.highlightActiveLineGutter(), lib.highlightSelectionMatches(), lib.search({ top: true, createPanel: () => ({ dom: bar = findBar(codeTarget(view, lib), pickedText()), top: true }) }),
          keymap.of([...lib.closeBracketsKeymap, ...lib.defaultKeymap, ...lib.searchKeymap.filter(k => !['Mod-f', 'Mod-Alt-g', 'Alt-g'].includes(k.key)), ...lib.historyKeymap, ...lib.foldKeymap, lib.indentWithTab]),
          language.of(speak(id)), wrap.of(wraps() ? EditorView.lineWrapping : []), EditorState.readOnly.of(!!fixed), EditorView.contentAttributes.of({ 'aria-label': label, 'data-c': 'files.text' }),
          EditorView.decorations.of(v => {
            const n = v.state.field(here)
            if (!n) return lib.Decoration.none
            const all = []
            for (let i = n[0]; i <= Math.min(n[1], v.state.doc.lines, n[0] + 2000); i++) all.push(mark.range(v.state.doc.line(i).from))
            return lib.Decoration.set(all)
          }),
          lib.EditorView.updateListener.of(u => { if (u.docChanged) changed?.(u.state.doc.toString()); if (u.docChanged || u.selectionSet) moved?.(u.state) }),
        ].concat(lib.Prec.lowest(here = lib.StateField.define({ create: s => line && line <= s.doc.lines ? [line, Math.max(line, to || line)] : null, update: (n, tr) => tr.docChanged ? null : n }))),
      }),
    })
    var here
    function pickedText() { const s = view.state.selection.main; return s.empty || s.to - s.from > 200 ? '' : view.state.sliceDoc(s.from, s.to) }
    function find() { lib.openSearchPanel(view); if (bar) { const p = pickedText(); if (p && !p.includes('\n')) bar.querySelector('input').value = p; bar.start() } }
    function toggleWrap() {
      const on = setup.wraps = !setup.wraps
      write('ichor-code-wrap', on)
      view.dispatch({ effects: wrap.reconfigure(on ? EditorView.lineWrapping : []) })
      setup.tell?.()
    }
    function goLine() {
      const field = el('input', { c: 'editor.line-number', name: 'line-number', type: 'text', inputmode: 'numeric', 'aria-label': 'Line, or line:column', placeholder: `Line 1 to ${view.state.doc.lines}` })
      const box = menu(host.closest('form, .viewer')?.querySelector('[data-c="editor.line"]') ?? host, [], 'Go to line')
      box.append(field)
      field.focus()
      field.addEventListener('keydown', e => {
        if (e.key !== 'Enter') return
        e.preventDefault()
        const [n, column] = field.value.split(/[:,]/).map(Number)
        box.hidePopover()
        if (n >= 1) jump(Math.min(n, view.state.doc.lines), column)
      })
    }
    function jump(n, column = 1) {
      const l = view.state.doc.line(n), at = Math.min(l.from + Math.max(0, (column || 1) - 1), l.to)
      view.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: 'center' }) })
      view.focus()
    }
    // Everything that the editor can do, with its keys.
    function listCommands() {
      const mod = ichor.parts.isMac ? '⌘' : 'Ctrl+'
      const list = [
        ['Find and replace', mod + 'F', find], ['Go to line', 'Ctrl+G', goLine], ['Wrap long lines', 'Alt+Z', toggleWrap], ['Undo', mod + 'Z', () => lib.undo(view)], ['Redo', mod + 'Y', () => lib.redo(view)],
        ['Comment on or off', mod + '/', () => lib.toggleComment(view)], ['Move line up', 'Alt+↑', () => lib.moveLineUp(view)], ['Move line down', 'Alt+↓', () => lib.moveLineDown(view)], ['Copy line down', 'Shift+Alt+↓', () => lib.copyLineDown(view)],
        ['Delete line', mod + 'Shift+K', () => lib.deleteLine(view)], ['Select next match', mod + 'D', () => lib.selectNextOccurrence(view)], ['Select all matches', mod + 'Shift+L', () => lib.selectSelectionMatches(view)],
        ['Cursor above', mod + 'Alt+↑', () => lib.addCursorAbove(view)], ['Cursor below', mod + 'Alt+↓', () => lib.addCursorBelow(view)], ['Indent more', 'Tab', () => lib.indentMore(view)], ['Indent less', 'Shift+Tab', () => lib.indentLess(view)],
        ['Fold everything', mod + 'Alt+[', () => lib.foldAll(view)], ['Unfold everything', mod + 'Alt+]', () => lib.unfoldAll(view)], ['Remove spaces at the ends of lines', '', () => lib.deleteTrailingWhitespace(view)], ['Select everything', mod + 'A', () => lib.selectAll(view)],
        ...(save ? [['Save', mod + 'S', save]] : []), ['Copy the whole text', '', () => copy(view.state.doc.toString(), 'The text is copied.')],
      ]
      byId('editor-commands')?.remove()
      const field = el('input', { c: 'editor.command-search', 'aria-label': 'Find a command', placeholder: 'Command of the editor', autocomplete: 'off' })
      const rows = list.map(([words, keys, run]) => el('button', { c: 'editor.command', class: 'item', onclick: () => { box.hidePopover(); view.focus(); run() } }, el('span', { class: 'grow' }, words), keys ? el('kbd', {}, keys) : null))
      const box = el('div', { id: 'editor-commands', class: 'dialog finder', popover: 'auto', role: 'dialog', 'aria-label': 'Commands of the editor' }, field, el('div', { class: 'stack' }, ...rows))
      const filter = () => { for (const [i, r] of rows.entries()) r.hidden = !list[i][0].toLowerCase().includes(field.value.trim().toLowerCase()) }
      field.addEventListener('input', filter)
      box.addEventListener('keydown', e => {
        const seen = rows.filter(r => !r.hidden), i = seen.indexOf(document.activeElement)
        if (e.key === 'Enter' && document.activeElement === field) { e.preventDefault(); seen[0]?.click() }
        if (e.key === 'ArrowDown') { e.preventDefault(); seen[Math.min(i + 1, seen.length - 1)]?.focus() }
        if (e.key === 'ArrowUp') { e.preventDefault(); if (i <= 0) field.focus(); else seen[i - 1].focus() }
      })
      box.addEventListener('toggle', e => { if (e.newState === 'closed') setTimeout(() => box.remove()) })
      document.body.append(box)
      box.showPopover()
      field.focus()
    }
    // Other scripts can use the editor like a text field.
    Object.defineProperties(view.contentDOM, {
      name: { value: 'text' }, value: {
        get: () => view.state.doc.toString(),
        set: text => { if (!fixed) view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } }) },
      },
      select: { value: () => { view.focus(); lib.selectAll(view) } },
    })
    const setup = {
      view, find, goLine, toggleWrap, listCommands, jump, language: id,
      wraps: wraps(), speak: name => view.dispatch({ effects: language.reconfigure(speak(name)) }),
    }
    if (line && line <= view.state.doc.lines) {
      const row = view.state.doc.line(line), anchor = Math.min(row.to, row.from + Math.max(0, (column || 1) - 1))
      view.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: 'center' }) })
    }
    return setup
  }

  // The bar below: where the cursor is, wrapping, the language, and the rest in a menu.
  function status(setup, path) {
    const spot = el('button', { c: 'editor.line', class: 'btn ghost', title: 'Go to line (Ctrl+G)', onclick: () => setup.goLine() }, 'Ln 1, Col 1')
    const wrap = el('button', { c: 'editor.wrap', class: 'btn ghost', title: 'Wrap long lines (Alt+Z)', onclick: () => setup.toggleWrap() })
    const list = el('select', { c: 'editor.language', 'aria-label': 'Language', title: 'Language' }, ...Object.entries(LANGUAGES).map(([id, words]) => new Option(words, id, false, id === setup.language)))
    list.addEventListener('change', () => { setup.speak(list.value); list.dataset.shown = list.value })
    const more = el('button', { c: 'editor.more', class: 'btn ghost icon', title: 'More of the editor', 'aria-label': 'More of the editor', 'aria-haspopup': 'menu', onclick: e => {
      const at = SIZES.indexOf(size() || 13), to = n => { write('ichor-code-size', SIZES[n]); showSize(); setup.view.requestMeasure() }
      menu(e.currentTarget, [
        ['editor.find', 'Find and replace', setup.find], ['editor.commands', 'All commands (F1)', setup.listCommands], [],
        ['editor.larger', `Larger text (${size() || 13} px)`, () => to(at + 1), null, at === SIZES.length - 1], ['editor.smaller', 'Smaller text', () => to(at - 1), null, at === 0], [],
        ['editor.copy', 'Copy the text', () => copy(setup.view.state.doc.toString(), 'The text is copied.')], ['editor.copy-path', 'Copy path', () => copy(path, 'The path is copied.')],
      ], 'More of the editor')
    } }, icon('more'))
    setup.tell = () => {
      const state = setup.view.state, head = state.selection.main.head, line = state.doc.lineAt(head), many = state.selection.ranges.length
      spot.textContent = many > 1 ? `${many} cursors` : `Ln ${line.number}, Col ${head - line.from + 1}`
      wrap.textContent = setup.wraps ? 'Wrap on' : 'Wrap off'
      wrap.setAttribute('aria-pressed', setup.wraps)
    }
    setup.tell()
    return el('div', { class: 'editor-status' }, spot, wrap, list, more)
  }

  // --- The form around it: drafts, saving, and a file that changed meanwhile ---

  const draftKey = form => 'ichor-draft:' + form.dataset.draft
  const wasOf = form => form.querySelector('[name=was]')?.value ?? ''
  const clean = text => text.replace(/\r\n?/g, '\n')
  let full = false
  function keepDraft(form, text) {
    const key = draftKey(form), had = localStorage.getItem(key) !== null
    if (text === form.base) localStorage.removeItem(key)
    else {
      try { localStorage.setItem(key, JSON.stringify({ text, was: wasOf(form) })) } catch {
        if (!full) say('The browser has no room to keep text that is not saved.', true)
        full = true
      }
    }
    if (had !== (localStorage.getItem(key) !== null)) ichor.tabs?.draw()
  }
  function notice(form, words, buttons) {
    const box = form.querySelector('#shelf-choice')
    if (!box) return
    box.className = words ? 'line notice' : ''
    box.replaceChildren(...(words ? [el('span', { class: 'grow' }, words), ...buttons.map(([c, text, run]) => el('button', { c, class: 'btn', onclick: run }, text))] : []))
  }
  const setText = (form, text) => {
    const { view } = setups.get(form)
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } })
    view.focus()
  }

  // Save belongs to the file while its editor has focus, including immediately after recovering a draft.
  ichor.early.push(e => {
    if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 's') return false
    const form = e.target.closest?.('form[data-edit]')
    if (!form || !setups.has(form)) return false
    if (!form.stuck && !('fixed' in form.dataset)) form.requestSubmit()
    return true
  })

  window.ichorEdit = async form => {
    if (form.made) return
    form.made = true
    const area = form.querySelector('textarea'), path = form.dataset.path, fixed = 'fixed' in form.dataset
    form.base = clean(area.value)
    if (now && !now.view.dom.isConnected) { now.view.destroy(); now = null }
    let lib
    try { lib = await load() } catch (e) { say(e.message, true); return }
    if (!form.isConnected) return
    const host = el('div', { class: 'editor-host' })
    area.before(host)
    let draft = null
    if (!fixed) { try { draft = JSON.parse(localStorage.getItem(draftKey(form))) } catch { /* Not readable is the same as none. */ } }
    if (draft?.text === form.base) { localStorage.removeItem(draftKey(form)); draft = null }
    // The draft belongs to the text that is there now, so writing simply goes on.
    const goesOn = draft && draft.was === wasOf(form)
    const [line, to] = (form.dataset.line || '0').split('-').map(Number)
    let setup
    setup = makeView(lib, host, {
      text: goesOn ? draft.text : form.base, path, fixed, line: kept?.key === form.dataset.draft ? 0 : line, to, column: Number(form.dataset.column), label: path,
      changed(text) { area.value = text; keepDraft(form, text); area.dispatchEvent(new Event('input', { bubbles: true })) },
      moved: () => setup?.tell?.(),
      save: fixed ? null : () => form.requestSubmit(),
    })
    now = setup
    setups.set(form, setup)
    if (goesOn) area.value = draft.text
    area.hidden = true
    area.removeAttribute('data-c')
    form.querySelector('.editor-foot').prepend(status(setup, path))
    if (kept?.key === form.dataset.draft) {
      setup.view.dispatch({ selection: { anchor: Math.min(kept.head, setup.view.state.doc.length) } })
      setup.view.scrollDOM.scrollTop = kept.top
      if (kept.focus) setup.view.focus()
    }
    kept = null
    if (goesOn) notice(form, 'Your text from before is back. It is not saved yet.', [
      ['files.draft-drop', 'Drop it', () => { notice(form); setText(form, form.base) }], ['files.draft-keep', 'Keep it', () => { notice(form); if ('autosave' in form.dataset) form.requestSubmit() }],
    ])
    else if (draft) {
      form.stuck = true
      notice(form, 'You have text here that was never saved, and the file changed since.', [
        ['files.draft-use', 'Use my text', () => { form.stuck = false; notice(form); setText(form, draft.text) }], ['files.draft-drop', 'Drop my text', () => { form.stuck = false; localStorage.removeItem(draftKey(form)); notice(form); ichor.tabs?.draw() }],
      ])
    }
  }
  // `files.js` says when a save is over.
  document.addEventListener('ichor-saved', e => {
    const form = e.target, good = e.detail
    form.stuck = !!form.querySelector('#shelf-choice')?.childElementCount
    if (!good) return
    form.stuck = false
    form.base = clean(form.sent ?? '')
    keepDraft(form, clean(form.querySelector('textarea').value))
  })
  const formOf = at => at.closest('form[data-edit]')
  function again(form) {
    const view = setups.get(form)?.view
    if (view) kept = { key: form.dataset.draft, head: view.state.selection.main.head, top: view.scrollDOM.scrollTop, focus: view.hasFocus }
    const shelf = form.closest('[data-shelf]')
    // A morph of the existing form would retain its old model and discard the editor DOM.
    if (shelf) {
      form.replaceWith(el('p', {class: 'muted'}, 'Loading…'))
      shelf.dispatchEvent(new Event('refresh'))
    }
  }
  // Without the mark of the old text the server writes in any case.
  ichorEdit.mine = at => { const form = formOf(at); form.stuck = false; form.querySelector('[name=was]').value = ''; form.requestSubmit() }
  ichorEdit.theirs = at => { const form = formOf(at); clearTimeout(form.pause); localStorage.removeItem(draftKey(form)); ichor.tabs?.draw(); again(form) }
  ichorEdit.line = () => { const v = now?.view; return v?.dom.isConnected ? v.state.doc.lineAt(v.state.selection.main.head).number : 0 }
  // The file on the server has another time or size. It can be what this window just wrote.
  ichorEdit.changed = async () => {
    const form = document.querySelector('#desk form[data-edit]')
    if (!form?.made || form.saving || form.stuck) return
    const answer = await fetch(document.querySelector('#desk').dataset.raw + encodeURIComponent(form.dataset.path) + '&source=1').catch(() => null)
    if (!answer?.ok) return
    const text = clean(await answer.text())
    if (!form.isConnected || form.saving || text === form.base || text === clean(form.sent ?? '\0')) return
    if (form.querySelector('textarea').value === form.base) return again(form)
    form.stuck = true
    clearTimeout(form.pause)
    notice(form, 'This file was changed while you wrote. Your text is still here.', [['files.mine', 'Save mine', e => ichorEdit.mine(e.currentTarget)], ['files.theirs', 'Load the file', e => ichorEdit.theirs(e.currentTarget)]])
  }

  // Long files are only for reading. `viewers.js` brings the text.
  ichorEdit.show = async (box, text, path) => {
    const lib = await load()
    const host = el('div', { class: 'editor-host' })
    box.replaceChildren(host)
    let setup
    setup = makeView(lib, host, { text, path, fixed: true, line: Number(new URLSearchParams(location.search).get('line')) || 0, label: path, moved: () => setup?.tell?.() })
    now = setup
    box.append(el('div', { class: 'form-foot editor-foot' }, status(setup, path)))
    return setup
  }
  ichorEdit.findBar = findBar
  // Whole lines of the open file, for a comment or a quote (`diffs.js`).
  ichorEdit.picked = () => {
    const view = now?.view, box = view?.dom.closest('#panel form[data-edit]')
    if (!box || !view.hasFocus || view.state.selection.ranges.length > 1 || box.querySelector('.file-find-bar')) return null
    const { from, to, empty } = view.state.selection.main
    if (empty) return null
    const first = view.state.doc.lineAt(from), last = view.state.doc.lineAt(to > from && view.state.doc.lineAt(to).from === to ? to - 1 : to), at = view.coordsAtPos(to) ?? view.dom.getBoundingClientRect()
    return { box, path: box.dataset.path, from: first.number, to: last.number, code: view.state.sliceDoc(first.from, last.to), rect: at }
  }
  ichorEdit.mark = (from, to) => {
    const view = now?.view
    if (!view?.dom.isConnected || to > view.state.doc.lines) return false
    view.focus()
    view.dispatch({ selection: { anchor: view.state.doc.line(from).from, head: view.state.doc.line(to).to }, effects: ichorCode.EditorView.scrollIntoView(view.state.doc.line(from).from, { y: 'center' }) })
    return true
  }
  ichorEdit.library = load
  ichorEdit.languageOf = languageOf
  ichorEdit.colors = () => colorsOf(ichorCode)

  // --- Finding in what is open ---

  let inPanel = false
  for (const what of ['pointerdown', 'focusin']) addEventListener(what, e => { inPanel = !!e.target.closest?.('#panel, #over') }, true)
  function findHere() {
    const view = byId('over-view') ?? byId('shelf-view'), pages = view?.querySelector('.pdf')
    const active = setups.get(view?.querySelector('form[data-edit]')) ?? now
    if (active && view?.contains(active.view.dom)) return active.find()
    if (pages?.findIn) return pages.findIn()
    const root = view?.querySelector('.md, .book-page, .document, .notebook')
    if (!root) return false
    view.querySelector('.file-find-bar')?.remove()
    const bar = findBar(pageTarget(root, () => bar.remove()), String(getSelection()).slice(0, 100))
    view.prepend(bar)
    bar.start()
  }
  ichor.fileFocus = () => inPanel && !!(byId('desk') ?? byId('over'))
  command('findInFile', () => ichor.fileFocus(), findHere)
}
