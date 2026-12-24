'use strict'
// The field in which people write messages: Markdown that looks like what it means while it is typed.
//
// `<ichor-editor>` behaves like a text area for everybody else: it has `value`, `selectionStart`, `setSelectionRange`,
// `setRangeText`, `select`, `required` and a `name`, and sends `input`. Its value is always the exact Markdown.
//
// The text itself is one string. The page shows one `div.ln` for each line of it, and the characters in there are those of
// the string, with three exceptions that `size` knows: a chip stands for its whole link (`src`), a widget such as a check
// box stands for nothing (`extra`), and a zero-width space only gives the caret a place. Every change goes through
// `change`, which redraws the lines that are different. Only an input method writes into the page by itself, and `read`
// takes over what it wrote.
{
  const PAD = '\u200b'
  const CHIP = /\[([^\[\]\\\n]{1,200})\]\(ichor:([a-z][a-z0-9-]{0,39})\/([\w%.~!*'-]+)\)/
  const FENCE = /^([ \t]*(?:>[ \t]?)*)(`{3,}|~{3,})[ \t]*([^`\n]*)$/
  const ITEM = /^([ \t]*(?:>[ \t]?)*)(?:([-*+])([ \t]+)(\[[ xX]\](?:[ \t]+|$))?|(\d{1,9})([.)])([ \t]+)(\[[ xX]\](?:[ \t]+|$))?)?/
  // A line that is longer than this stays plain, so that typing stays fast.
  const LONG_LINE = 6000
  const PAUSE = 1000

  // --- What a line means ---

  const mark = text => ({ kind: 'mk', kids: [text] })
  const INLINE = [
    [/\\([!-/:-@[-`{-~])/, m => [mark('\\'), m[1]]],
    [/(`+)([^\n]*?[^`])\1(?!`)/, m => ({ kind: 'code-in', kids: [mark(m[1]), m[2], mark(m[1])] })],
    [CHIP, m => ({ kind: 'chip', src: m[0], label: m[1], sort: m[2], value: decodeURIComponent(m[3]) })],
    [/\[([^[\]\n]+)\]\((\S+?)\)(?!\))/, m => ({ kind: 'link', kids: [mark('['), ...inline(m[1]), mark(`](${m[2]})`)] })],
    [/https?:\/\/[^\s<>()]+/, m => ({ kind: 'link', kids: [m[0]] })],
    [/\*\*(?=\S)([^\n]*?\S)\*\*(?!\*)/, m => ({ kind: 'b', kids: [mark('**'), ...inline(m[1]), mark('**')] })],
    [/(?<!\w)__(?=\S)([^\n]*?\S)__(?!\w)/, m => ({ kind: 'b', kids: [mark('__'), ...inline(m[1]), mark('__')] })],
    [/~~(?=\S)([^\n]*?\S)~~/, m => ({ kind: 's', kids: [mark('~~'), ...inline(m[1]), mark('~~')] })],
    [/\*(?=[^\s*])([^\n]*?[^\s*])\*(?!\*)/, m => ({ kind: 'i', kids: [mark('*'), ...inline(m[1]), mark('*')] })],
    [/(?<!\w)_(?=[^\s_])([^\n]*?[^\s_])_(?!\w)/, m => ({ kind: 'i', kids: [mark('_'), ...inline(m[1]), mark('_')] })],
  ]
  function inline(text) {
    const out = []
    while (text) {
      let first = null, make = null
      for (const [pattern, build] of INLINE) {
        const m = text.match(pattern)
        if (m && (!first || m.index < first.index)) { first = m; make = build }
      }
      if (!first) { out.push(text); break }
      if (first.index) out.push(text.slice(0, first.index))
      let made
      try { made = make(first) } catch { made = first[0] }
      out.push(...[made].flat())
      text = text.slice(first.index + first[0].length)
    }
    return out
  }

  const WORDS = 'as async await break case catch class const continue def default defer do elif else end enum except export extends fails false finally fn for from func function if impl implements import in interface is lambda let loop match module move mut namespace new nil none null package pass priv private protected provide pub public raise return self static struct super switch then this throw trait true try type undefined use using var void where while with yield select insert update delete create table join on and or not echo fi done esac local'
  const KEYWORDS = new Set(WORDS.split(' '))
  const HASH = /^(py|python|sh|bash|zsh|fish|shell|yaml|yml|toml|ruby|rb|perl|r|make|makefile|dockerfile|elixir|nix|conf|ini)$/i
  // `open` says that a comment with /* goes on. It answers the parts, and whether one is still open at the end.
  function colored(text, language, open) {
    const out = []
    if (/^(|text|txt|plain|md|markdown)$/i.test(language)) return [[text], false]
    if (/^(diff|patch)$/i.test(language)) return [[{ kind: text[0] === '+' ? 't-add' : text[0] === '-' ? 't-del' : 't-punct', kids: [text] }], false]
    if (open) {
      const end = text.indexOf('*/')
      if (end < 0) return [[{ kind: 't-com', kids: [text] }], true]
      out.push({ kind: 't-com', kids: [text.slice(0, end + 2)] })
      text = text.slice(end + 2)
    }
    const line = HASH.test(language) ? '#.*' : /^(sql|lua|haskell|hs)$/i.test(language) ? '--.*' : '\\/\\/.*'
    const parts = new RegExp(`(${line}|\\/\\*.*?(?:\\*\\/|$)|<!--.*?(?:-->|$))|("(?:\\\\.|[^"\\\\])*"?|'(?:\\\\.|[^'\\\\])*'?|\`(?:\\\\.|[^\`\\\\])*\`?)|(\\b\\d[\\w.]*)|([A-Za-z_$][\\w$]*)(\\s*\\()?`, 'g')
    let at = 0, still = false
    for (const m of text.matchAll(parts)) {
      const kind = m[1] ? 't-com' : m[2] ? 't-str' : m[3] ? 't-num' : KEYWORDS.has(m[4]) ? 't-kw' : m[5] ? 't-fn' : /^[A-Z]/.test(m[4]) ? 't-type' : ''
      if (!kind) continue
      const own = m[4] ?? m[0]
      if (m.index > at) out.push(text.slice(at, m.index))
      out.push({ kind, kids: [own] })
      at = m.index + own.length
      if (m[1]?.startsWith('/*') && !m[1].endsWith('*/')) still = true
    }
    if (at < text.length) out.push(text.slice(at))
    return [out, still]
  }

  // `fence` is the open code block before this line: its mark, its language, and whether a comment is open in it.
  function parse(text, fence) {
    if (fence) {
      const end = text.match(FENCE)
      if (end && !end[3].trim() && end[2][0] === fence.mark[0] && end[2].length >= fence.mark.length) return { cls: 'fence last', kids: [mark(text)], fence: null }
      const [kids, open] = colored(text, fence.language, fence.open)
      return { cls: 'code-ln', kids, fence: { ...fence, open } }
    }
    const start = text.match(FENCE)
    if (start) {
      const language = start[3].trim().split(/\s/)[0]
      return { cls: 'fence first', kids: [{ kind: 'mk', kids: [start[1] + start[2]] }, text.slice(start[1].length + start[2].length), { kind: 'language', name: language }], fence: { mark: start[2], language, open: false } }
    }
    if (text.length > LONG_LINE) return { cls: '', kids: [text], fence: null }
    if (/^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(text)) return { cls: 'rule', kids: [mark(text)], fence: null }
    const head = text.match(/^(#{1,6}[ \t]+)(.*)$/)
    if (head) return { cls: `h${head[1].trim().length}`, kids: [mark(head[1]), ...inline(head[2])], fence: null }
    const m = text.match(ITEM)
    const quote = m[1].includes('>')
    const kids = []
    let cls = quote ? 'quoted' : ''
    if (m[1]) kids.push(quote ? mark(m[1]) : m[1])
    if (m[2] || m[5]) {
      cls += ' li'
      const box = m[4] ?? m[8]
      if (m[2]) kids.push({ kind: box ? 'mk' : 'dash', kids: [m[2]] }, m[3])
      else kids.push({ kind: 'num', kids: [m[5] + m[6]] }, m[7])
      if (box) {
        const done = box[1] !== ' '
        kids.push({ kind: 'tick', done }, mark(box.slice(0, 3)), box.slice(3))
        if (done) cls += ' ticked'
      }
    }
    kids.push(...inline(text.slice(m[0].length)))
    return { cls, kids: kids.filter(k => k !== ''), fence: null }
  }

  // --- The element ---

  const size = node => {
    if (node.src != null) return node.src.length
    if (node.extra) return 0
    if (node.nodeType === 3) return node.data.includes(PAD) ? node.data.replaceAll(PAD, '').length : node.data.length
    let n = 0
    for (const kid of node.childNodes) n += size(kid)
    return n
  }
  const words = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  const HISTORY = new Map()

  class Editor extends HTMLElement {
    static formAssociated = true
    #own = this.attachInternals()
    #text = ''
    #rows = []
    #at = [0, 0]
    #steps = { past: [], future: [] }
    #group = null
    #writing = false
    #gone = new AbortController()
    #needed = false
    #made = false

    connectedCallback() {
      this.#follow()
      // Asking the browser whether it can be edited would make it work out the style of the whole page.
      if (this.#made) return
      this.#made = true
      if (!this.hasAttribute('contenteditable')) this.setAttribute('contenteditable', 'true')
      this.role = 'textbox'
      this.ariaMultiLine = 'true'
      this.spellcheck = true
      // Datastar must not read anything in the text of a person.
      this.setAttribute('data-ignore', '')
      this.#draw()
      this.addEventListener('beforeinput', e => this.#before(e))
      this.addEventListener('input', e => { if (e.isTrusted && !this.#writing) this.read() })
      this.addEventListener('compositionstart', () => { this.#writing = true })
      this.addEventListener('compositionend', () => {
        this.#writing = false
        this.read()
      })
      this.addEventListener('copy', e => this.#copy(e))
      this.addEventListener('cut', e => { this.#copy(e); this.replace(...this.selection, '', 'delete') })
      // A browser puts the caret at the start when something else than the mouse brings the focus. It belongs where it was.
      this.addEventListener('focus', () => { if (!this.pressed) this.#place(); this.#look() })
      this.addEventListener('blur', () => this.#look())
      this.addEventListener('dragstart', e => { this.#copy(e, e.dataTransfer); this.dragged = this.selection })
      this.addEventListener('dragend', () => { this.dragged = null })
      this.addEventListener('mousedown', e => { if (e.target.closest('.tick, .lang')) e.preventDefault() })
      this.addEventListener('click', e => this.#click(e))
    }
    // What it needs to hear of the page while it is in it.
    #follow() {
      this.#gone.abort()
      this.#gone = new AbortController()
      const { signal } = this.#gone
      addEventListener('pointerdown', e => { this.pressed = this.contains(e.target) }, { capture: true, signal })
      addEventListener('pointerup', () => { this.pressed = false }, { capture: true, signal })
      document.addEventListener('selectionchange', () => {
        if (this.#writing || document.activeElement !== this) return
        const now = this.#live()
        if (!now) return
        this.#at = now
        this.#look()
        this.dispatchEvent(new Event('caret'))
      }, { signal })
    }
    focus(options) {
      if (document.activeElement !== this) this.#place()
      super.focus(options)
    }
    disconnectedCallback() { this.#gone.abort() }

    // --- Like a text area ---

    get name() { return this.getAttribute('name') ?? '' }
    get form() { return this.#own.form }
    get value() { return this.#text }
    // A script that sets the value makes one step that can be undone.
    set value(text) {
      text = `${text}`
      if (text === this.#text) return
      this.#change(text, [text.length, text.length], 'set')
    }
    get required() { return this.#needed }
    set required(yes) { this.#needed = yes; this.#valid() }
    get placeholder() { return this.dataset.hint ?? '' }
    set placeholder(text) { this.dataset.hint = text; this.ariaPlaceholder = text }
    get selection() { return this.#writing ? this.#at : (document.activeElement === this && this.#live()) || this.#at }
    get selectionStart() { return this.selection[0] }
    get selectionEnd() { return this.selection[1] }
    setSelectionRange(from, to = from) {
      this.#at = [from, to].map(n => Math.min(Math.max(n, 0), this.#text.length))
      this.#look()
      if (document.activeElement === this) this.#place()
    }
    select() { this.setSelectionRange(0, this.#text.length) }
    setRangeText(text, from = this.selectionStart, to = this.selectionEnd, where = 'end') {
      const end = from + text.length
      this.#change(this.#text.slice(0, from) + text + this.#text.slice(to), where === 'select' ? [from, end] : [end, end], 'paste')
    }
    get isWriting() { return this.#writing }
    // Spoken words. They are one step of undo, apart from what is typed.
    dictate(text) { const [from, to] = this.selection; this.replace(from, to, text, 'dictate') }
    #valid() {
      const empty = this.#needed && !this.#text.trim()
      this.#own.setValidity(empty ? { valueMissing: true } : {}, empty ? 'Write something first.' : '')
    }

    // --- Changes ---

    // Puts `text` in the place of a range. `how` says what it is, so that undo takes back what belongs together.
    replace(from, to, text, how = 'type', select) {
      this.#change(this.#text.slice(0, from) + text + this.#text.slice(to), select ?? [from + text.length, from + text.length], how)
    }
    // Takes the text of a draft and what can be undone in it, by the name of the draft.
    remember(name, text) {
      if (!HISTORY.has(name)) HISTORY.set(name, { past: [], future: [] })
      this.#steps = HISTORY.get(name)
      this.#text = text
      this.#at = [text.length, text.length]
      this.#group = null
      this.#own.setFormValue(text)
      this.#valid()
      this.#draw()
    }
    #change(text, at, how, told = true) {
      text = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n').replaceAll(PAD, '')
      const now = performance.now(), before = this.selection
      const same = this.#group?.how === how && now - this.#group.at < PAUSE && ['type', 'delete', 'dictate'].includes(how) && this.#group.end === before[1] && before[0] === before[1]
      if (text !== this.#text) {
        if (!same) this.#steps.past.push({ text: this.#text, at: before })
        if (this.#steps.past.length > 300) this.#steps.past.shift()
        this.#steps.future.length = 0
      }
      this.#group = { how, at: now, end: at[1] }
      this.#set(text, at, told)
    }
    #set(text, at, told = true) {
      this.#text = text
      this.#at = at.map(n => Math.min(n, text.length))
      this.#own.setFormValue(text)
      this.#valid()
      this.#draw()
      if (document.activeElement === this) this.#place()
      if (told) this.dispatchEvent(new Event('input', { bubbles: true }))
    }
    step(from, to) {
      const back = this.#steps[from].pop()
      if (!back) return
      this.#steps[to].push({ text: this.#text, at: this.selection })
      this.#group = null
      this.#set(back.text, back.at)
    }
    undo() { this.step('past', 'future') }
    redo() { this.step('future', 'past') }

    // Takes over what an input method, a spell checker or a phone wrote into the page.
    read() {
      const lines = []
      let line = null
      const take = node => {
        if (node.src != null) line += node.src
        else if (node.extra) return
        else if (node.nodeType === 3) line += node.data.replaceAll(PAD, '')
        else if (node.localName === 'br') { if (node.nextSibling) { lines.push(line); line = '' } }
        else for (const kid of node.childNodes) take(kid)
      }
      for (const node of this.childNodes) {
        const block = node.nodeType === 1 && node.localName === 'div'
        if (block || line === null) {
          if (line !== null) lines.push(line)
          line = ''
        }
        take(node)
      }
      if (line !== null) lines.push(line)
      const text = lines.join('\n'), at = this.#live() ?? this.#at
      if (this.#writing) {
        // The page stays as it is until the input method is done. The rows follow then.
        if (text !== this.#text && this.#group?.how !== 'write') {
          this.#steps.past.push({ text: this.#text, at: this.#at })
          this.#steps.future.length = 0
          this.#group = { how: 'write', at: 0, end: -1 }
        }
        this.#text = text
        this.#at = at
        this.#own.setFormValue(text)
        this.#valid()
        this.dispatchEvent(new Event('input', { bubbles: true }))
        return
      }
      this.#rows = []
      if (this.#group?.how === 'write') { this.#group = null; this.#set(text, at) }
      else this.#change(text, at, 'type')
    }

    #before(e) {
      if (this.#writing || e.isComposing || e.inputType.includes('Composition')) {
        // What an input method writes is not ours to stop.
        if (e.inputType === 'insertCompositionText') this.#writing = true
        return
      }
      e.preventDefault()
      let [from, to] = this.selection
      const range = e.getTargetRanges()[0]
      const wide = () => {
        if (from !== to || !range) return false
        const [a, b] = [this.offset(range.startContainer, range.startOffset), this.offset(range.endContainer, range.endOffset)]
        if (a >= b) return false
        ;[from, to] = [a, b]
        return true
      }
      const text = e.data ?? e.dataTransfer?.getData('text/plain') ?? ''
      switch (e.inputType) {
        case 'historyUndo': return this.undo()
        case 'historyRedo': return this.redo()
        case 'formatBold': return this.wrap('**')
        case 'formatItalic': return this.wrap('*')
        case 'insertParagraph': case 'insertLineBreak': return this.newLine()
        case 'insertReplacementText': wide(); return this.replace(from, to, text, 'paste')
        case 'insertFromPaste': case 'insertFromDrop': case 'insertFromYank': return text ? this.replace(from, to, text, 'paste') : undefined
        case 'insertText': {
          if (from !== to && /^[*_~`]$/.test(text) && !this.#text.slice(from, to).includes('\n')) return this.wrap(text === '~' ? '~~' : text)
          return this.replace(from, to, text, 'type')
        }
      }
      if (!e.inputType.startsWith('delete') || e.inputType === 'deleteByDrag') return
      if (from === to) {
        const line = e.inputType.includes('Word') || e.inputType.includes('Line')
        if (!line || !wide()) [from, to] = e.inputType.includes('Forward') ? [from, this.beside(from, 1)] : this.#backwards(from)
      }
      if (from !== to) this.replace(from, to, '', 'delete')
    }
    // The next place for the caret: a chip and a letter with its accents are one step.
    beside(at, by) {
      const chip = this.chipAt(at, by)
      if (chip) return by > 0 ? chip.to : chip.from
      if (by > 0) return at + (words.segment(this.#text.slice(at, at + 64))[Symbol.iterator]().next().value?.segment.length ?? 0)
      const last = [...words.segment(this.#text.slice(Math.max(0, at - 64), at))].pop()
      return at - (last?.segment.length ?? 0)
    }
    #backwards(at) {
      // At the start of a list entry the marker goes first.
      const from = this.#text.lastIndexOf('\n', at - 1) + 1
      const m = this.#text.slice(from).match(ITEM)
      if (!this.codeAt(at) && m[0].trim() && at === from + m[0].length) return [from + (m[2] || m[5] ? m[1].length : 0), at]
      return [this.beside(at, -1), at]
    }
    chipAt(at, by) {
      const from = this.#text.lastIndexOf('\n', at - 1) + 1
      const found = this.#text.slice(from).split('\n', 1)[0].matchAll(new RegExp(CHIP, 'g'))
      for (const m of found) {
        const a = from + m.index, b = a + m[0].length
        if (by > 0 ? a <= at && at < b : a < at && at <= b) return { from: a, to: b }
      }
      return null
    }

    // --- Lists, quotes and code ---

    #line(at) {
      const from = this.#text.lastIndexOf('\n', at - 1) + 1, end = this.#text.indexOf('\n', at)
      return { from, to: end < 0 ? this.#text.length : end, text: this.#text.slice(from, end < 0 ? undefined : end) }
    }
    // The code block around a place: where its first line begins and its last line ends.
    codeAt(at) {
      let from = 0, open = null
      for (const line of this.#text.split('\n')) {
        const m = line.match(FENCE), to = from + line.length
        if (!open && m) open = { from, inner: to + 1, mark: m[2], indent: m[1], first: to }
        else if (open && m && !m[3].trim() && m[2][0] === open.mark[0] && m[2].length >= open.mark.length) {
          if (at > open.first && at <= to) return { ...open, last: from, to, closed: true, onLast: at >= from }
          open = null
        }
        if (!open && at < from) return null
        from = to + 1
      }
      return open && at > open.first ? { ...open, last: this.#text.length, to: this.#text.length, closed: false, onLast: false } : null
    }
    // Enter or Shift+Enter: the next line, with the marker or the indent of this one.
    newLine() {
      const [from, to] = this.selection, text = this.#text
      if (from !== to) return this.replace(from, to, '\n', 'type')
      const line = this.#line(from), code = this.codeAt(from)
      if (code?.onLast) {
        // Whoever closes the block by hand does not need the marks that were put there for it. They would open another one.
        const next = this.#line(Math.min(line.to + 1, text.length))
        const spare = from === line.to && next.from > line.to && next.text.trim() === code.mark && !this.codeAt(next.to + 1)?.closed
        return this.replace(from, spare ? next.to : from, '\n', 'type')
      }
      if (code) {
        // Closing backticks, or two empty lines, end the block.
        const typed = line.text.match(FENCE)
        if (code.closed && typed && !typed[3].trim() && typed[2].startsWith(code.mark)) return this.#leave(line.from, line.to, code)
        const before = this.#line(Math.max(0, line.from - 1))
        if (!line.text.trim() && line.from > code.inner && !before.text.trim() && before.from >= code.inner) return this.#leave(before.from, line.to, code)
        return this.replace(from, from, '\n' + line.text.slice(0, from - line.from).match(/^[ \t]*/)[0], 'type')
      }
      const fence = line.text.match(FENCE)
      if (fence && from === line.to) {
        const rest = this.#text.slice(line.to).split('\n').some(l => l.trim() === fence[2])
        return this.replace(from, from, rest ? `\n${fence[1]}` : `\n${fence[1]}\n${fence[1]}${fence[2]}`, 'type', [from + 1 + fence[1].length, from + 1 + fence[1].length])
      }
      const m = line.text.match(ITEM)
      if (!m[0].trim() || from < line.from + m[0].length) return this.replace(from, from, '\n', 'type')
      if (!line.text.slice(m[0].length).trim()) {
        // Nothing in it: the entry goes one level up, or the list is over.
        if (m[1] && (m[2] || m[5]) && /^[ \t]+$/.test(m[1])) return this.indent(-1)
        const keep = m[2] || m[5] ? m[1] : ''
        return this.replace(line.from, line.to, keep, 'type')
      }
      const box = m[4] ?? m[8] ? '[ ] ' : ''
      const next = m[1] + (m[2] ? m[2] + m[3] + box : m[5] ? Number(m[5]) + 1 + m[6] + m[7] + box : '')
      const at = from + 1 + next.length
      this.#change(numbered(text.slice(0, from) + '\n' + next + text.slice(from), from + 1), [at, at], 'type')
    }
    #leave(from, to, code) {
      let text = this.#text
      const end = code.closed ? code.to : to
      let after = text.slice(end)
      const inner = text.slice(0, from).replace(/\n$/, ''), last = code.closed ? text.slice(code.last, code.to) : code.indent + code.mark
      if (!after.startsWith('\n')) after = '\n' + after
      text = `${inner}\n${last}`
      this.#change(text + after, [text.length + 1, text.length + 1], 'type')
    }
    // Tab and Shift+Tab. False when there is nothing to indent, so that Tab goes to the next control.
    indent(by) {
      const [a, b] = this.selection, first = this.#line(a), last = this.#line(b > a && this.#text[b - 1] === '\n' ? b - 1 : b)
      const code = this.codeAt(a), lines = this.#text.slice(first.from, last.to).split('\n')
      if (code && !code.onLast && a === b && by > 0) { this.replace(a, a, '  ', 'type'); return true }
      if (!code && !lines.every(l => { const m = l.match(ITEM); return m[2] || m[5] })) return false
      const wide = code ? 2 : lines[0].match(ITEM)[5] ? 3 : 2
      let start = 0, all = 0
      const out = lines.map((line, i) => {
        const have = line.match(/^[ \t]*/)[0].length
        const more = by > 0 ? wide : -Math.min(have, have % wide || wide)
        const moved = by > 0 ? ' '.repeat(wide) + line : line.slice(-more)
        if (!i) start = more
        all += more
        // The first entry of a new level begins again.
        return by > 0 && !code ? moved.replace(/^(\s*)\d+([.)])/, '$11$2') : moved
      })
      if (!all) return !!code || by < 0
      const text = this.#text.slice(0, first.from) + out.join('\n') + this.#text.slice(last.to)
      const at = Math.max(first.from, a + start + (out[0].length - lines[0].length - start))
      this.#change(code ? text : numbered(text, first.from), [at, a === b ? at : last.to + out.join('\n').length - lines.join('\n').length], 'format')
      return true
    }
    // Puts marks around the selection, or takes them away when they are there.
    wrap(marks) {
      const [a, b] = this.selection, n = marks.length, text = this.#text, one = marks[0]
      const inner = text.slice(a, b), around = text.slice(a - n, a) === marks && text.slice(b, b + n) === marks
      const count = (from, by) => { let k = 0; while (text[from + k * by] === one) k++; return k }
      const [left, right] = [count(a - 1, -1), count(b, 1)]
      // One star of two is not italic.
      if (around && Math.min(left, right) !== (n === 1 && one === '*' ? 2 : -1)) return this.replace(a - n, b + n, inner, 'format', [a - n, b - n])
      if (inner.length > 2 * n && inner.startsWith(marks) && inner.endsWith(marks) && inner[n] !== one) return this.replace(a, b, inner.slice(n, -n), 'format', [a, b - 2 * n])
      this.replace(a, b, marks + inner + marks, 'format', [a + n, b + n])
    }

    // --- What the page shows ---

    #build(kids, into) {
      let text = false
      const pad = () => into.append(PAD)
      for (const kid of kids) {
        if (typeof kid === 'string') { if (kid) { into.append(kid); text = true } continue }
        if (kid.kind === 'chip') {
          if (!text) pad()
          into.append(ichor.drawChip(kid))
          pad()
          text = true
          continue
        }
        const el = document.createElement(kid.kind === 'tick' || kid.kind === 'language' ? 'button' : 'span')
        if (el.localName === 'button') {
          el.type = 'button'
          el.extra = true
          el.contentEditable = 'false'
          el.tabIndex = -1
          if (kid.kind === 'tick') {
            el.className = 'tick'
            el.dataset.c = 'composer.tick'
            el.role = 'checkbox'
            el.ariaChecked = `${kid.done}`
            el.ariaLabel = 'Done'
          } else {
            el.className = 'lang'
            el.dataset.c = 'composer.language'
            el.title = 'Choose the language'
            el.textContent = kid.name || 'text'
          }
          into.append(el)
          continue
        }
        el.className = kid.kind
        this.#build(kid.kids, el)
        into.append(el)
        text = true
      }
    }
    #draw() {
      const old = this.#rows, rows = []
      let fence = null
      for (const text of this.#text.split('\n')) {
        const key = `${fence ? JSON.stringify(fence) : ''}\n${text}`
        rows.push({ key, text, fence })
        const m = text.match(FENCE)
        if (fence || m) fence = parse(text, fence).fence
      }
      let top = 0, end = 0
      while (top < rows.length && top < old.length && rows[top].key === old[top].key) { rows[top] = old[top]; top++ }
      while (end < rows.length - top && end < old.length - top && rows.at(-1 - end).key === old.at(-1 - end).key) { rows[rows.length - 1 - end] = old.at(-1 - end); end++ }
      const fresh = []
      for (let i = top; i < rows.length - end; i++) {
        const made = parse(rows[i].text, rows[i].fence), el = document.createElement('div')
        el.className = `ln ${made.cls}`.trim()
        el.dir = 'auto'
        this.#build(made.kids, el)
        if (!rows[i].text) el.append(document.createElement('br'))
        rows[i].el = el
        fresh.push(el)
      }
      this.#rows = rows
      if (!old.length) this.replaceChildren(...fresh)
      else {
        const next = end ? rows[rows.length - end].el : null
        for (let i = top; i < old.length - end; i++) old[i].el.remove()
        for (const el of fresh) this.insertBefore(el, next)
      }
      this.toggleAttribute('data-empty', !this.#text)
      this.#look()
    }
    // Draws everything again, for chips that turned out to be gone.
    repaint() { this.#rows = []; this.replaceChildren(); this.#draw(); if (document.activeElement === this) this.#place() }
    // Shows the marks of what the caret is in. A selection changes nothing, so that the text stands still under the mouse.
    #look() {
      const [a, b] = this.#at, here = document.activeElement === this
      if (here && a !== b) return
      let from = 0
      for (const row of this.#rows) {
        const to = from + row.text.length, on = here && a >= from && a <= to
        if (on || row.on) {
          row.el.classList.toggle('on', on)
          for (const el of row.el.querySelectorAll('.b, .i, .s, .link, .code-in, .escape')) {
            const start = from + this.#within(row.el, el), end = start + size(el)
            el.classList.toggle('on', on && a >= start && a <= end)
          }
          row.on = on
        }
        from = to + 1
      }
    }
    #within(row, node) {
      let n = 0
      for (let el = node; el !== row; el = el.parentNode) for (let s = el.previousSibling; s; s = s.previousSibling) n += size(s)
      return n
    }
    // The place in the text of a place in the page.
    offset(node, at) {
      if (node === this) {
        let n = 0
        for (let i = 0; i < at && i < this.#rows.length; i++) n += this.#rows[i].text.length + 1
        return Math.min(n, this.#text.length)
      }
      let row = node
      while (row && row.parentNode !== this) {
        if (row.src != null || row.extra) { node = row.parentNode; at = [...node.childNodes].indexOf(row) + (row.src != null && at ? 1 : 0) }
        row = row.parentNode
      }
      if (!row) return this.#at[0]
      let n = 0
      for (let r = row.previousSibling; r; r = r.previousSibling) n += size(r) + 1
      n += this.#within(row, node)
      if (node.nodeType === 3) return n + node.data.slice(0, at).replaceAll(PAD, '').length
      for (let i = 0; i < at; i++) n += size(node.childNodes[i])
      return n
    }
    #live() {
      const s = getSelection()
      if (!s.rangeCount || !this.contains(s.anchorNode) || !this.contains(s.focusNode)) return null
      const r = s.getRangeAt(0)
      return [this.offset(r.startContainer, r.startOffset), this.offset(r.endContainer, r.endOffset)]
    }
    // The place in the page of a place in the text.
    spot(at) {
      let i = 0
      while (i < this.#rows.length - 1 && at > this.#rows[i].text.length) at -= this.#rows[i++].text.length + 1
      const row = this.#rows[i].el
      let last = null
      const walk = document.createTreeWalker(row, NodeFilter.SHOW_ALL, n => n.parentNode.src != null || n.parentNode.extra ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT)
      while (walk.nextNode()) {
        const node = walk.currentNode
        if (node.src != null) { at -= node.src.length; last = null; continue }
        if (node.nodeType !== 3) continue
        const n = size(node)
        // After a chip the caret goes behind the empty space that waits there.
        if (at <= n && at >= 0) return n === node.data.length ? [node, at] : [node, at ? node.data.length : node.data.lastIndexOf(PAD) + 1]
        at -= n
        last = node
      }
      return last ? [last, last.data.length] : [row, 0]
    }
    #place() {
      const [a, b] = this.#at, start = this.spot(a), end = a === b ? start : this.spot(b)
      const live = getSelection()
      if (live.anchorNode === start[0] && live.anchorOffset === start[1] && live.focusNode === end[0] && live.focusOffset === end[1]) return
      live.setBaseAndExtent(...start, ...end)
      const row = start[0].nodeType === 3 ? start[0].parentElement : start[0]
      const r = row.getBoundingClientRect(), box = this.getBoundingClientRect()
      if (r.bottom > box.bottom || r.top < box.top) row.scrollIntoView({ block: 'nearest' })
    }

    // --- Mouse and clipboard ---

    #click(e) {
      const tick = e.target.closest('.tick'), language = e.target.closest('.lang')
      if (tick) {
        const at = this.offset(tick.parentNode, [...tick.parentNode.childNodes].indexOf(tick)) + 1, keep = this.selection
        this.replace(at, at + 1, this.#text[at] === ' ' ? 'x' : ' ', 'format', keep)
      }
      if (language) this.dispatchEvent(new CustomEvent('language', { detail: { button: language, at: this.offset(language.parentNode, [...language.parentNode.childNodes].indexOf(language)) } }))
    }
    #copy(e, into = e.clipboardData) {
      const [from, to] = this.selection
      if (from === to) return
      if (e.type !== 'dragstart') e.preventDefault()
      ichor.copyWords(into, this.#text.slice(from, to))
    }
  }

  // Gives the entries of a numbered list their numbers again, from the list around `at` on.
  function numbered(text, at) {
    const lines = text.split('\n')
    let i = text.slice(0, at).split('\n').length - 1
    const isItem = l => { const m = l?.match(ITEM); return !!m && !!(m[2] || m[5]) }
    while (i > 0 && isItem(lines[i - 1])) i--
    const levels = []
    for (; i < lines.length && isItem(lines[i]); i++) {
      const m = lines[i].match(ITEM), deep = m[1].length
      while (levels.length && levels.at(-1).deep > deep) levels.pop()
      const level = levels.at(-1)
      if (level?.deep === deep) {
        if (m[5] && level.n != null) { level.n++; lines[i] = m[1] + level.n + lines[i].slice(m[1].length + m[5].length) }
        else level.n = m[5] ? Number(m[5]) : null
      } else levels.push({ deep, n: m[5] ? Number(m[5]) : null })
    }
    return lines.join('\n')
  }

  ichor.CHIP = CHIP
  customElements.define('ichor-editor', Editor)
}
